/**
 * v0.6.3 transcript regression: a board-owned state directory, windowed
 * tail/before pages, the file-identity read cache and the Sidecar request
 * deadline that also covers the response body.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  MAX_TRANSCRIPT_PAGE,
  TRANSCRIPT_DIR_NAME,
  TranscriptStore,
  transcriptBeforePage,
  transcriptTailPage,
} from "../src/external/transcripts";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge";
import { TeamError } from "../src/types";

const REDACT = (text: string): string => text;

/** The subset of the UI client surface these tests exercise. */
interface ToolResultLike {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: { type: string; text?: string }[];
}

interface BridgeLike {
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<ToolResultLike>;
  sendHostPrompt(text: string): Promise<boolean>;
}

interface TransportOptionsLike {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

type TransportFactory = (options?: TransportOptionsLike) => BridgeLike;

// The UI transport is a browser module, so it is bundled and evaluated instead
// of imported: the Node-only tsconfig must not type-check DOM globals.
let createSidecarHttpTransport: TransportFactory | null = null;

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agent-team-v063-transcript-"));
  const { outputFiles } = await build({
    stdin: {
      resolveDir: path.resolve(import.meta.dirname, "../ui"),
      contents: 'export { createSidecarHttpTransport } from "./host-transport.ts";',
      loader: "ts",
    },
    platform: "node",
    target: "node22",
    format: "cjs",
    bundle: true,
    write: false,
  });
  const code = outputFiles[0]?.text;
  if (code === undefined) throw new Error("the host-transport bundle is empty");
  const holder: { exports: Record<string, unknown> } = { exports: {} };
  const wrapper = "(function (module, exports, require) {\n" + code + "\n})";
  const load = new Script(wrapper).runInThisContext() as (
    module: typeof holder,
    exports: Record<string, unknown>,
    require: NodeJS.Require,
  ) => void;
  load(holder, holder.exports, createRequire(import.meta.url));
  const factory = holder.exports.createSidecarHttpTransport;
  if (typeof factory !== "function") throw new Error("the host-transport bundle has no createSidecarHttpTransport");
  createSidecarHttpTransport = factory as TransportFactory;
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workspace(): string {
  const dir = path.join(root, randomUUID());
  return dir;
}

function userMessage(text: string): unknown {
  return { role: "user", content: text, timestamp: "2025-01-01T00:00:00.000Z" };
}

async function fill(store: TranscriptStore, count: number): Promise<void> {
  const messages = Array.from({ length: count }, (_, index) => userMessage("记录 " + index));
  for (let start = 0; start < messages.length; start += 10) store.append(messages.slice(start, start + 10));
  await store.flush();
}

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function indexes(page: { entries: readonly { index: number }[] }): number[] {
  return page.entries.map((entry) => entry.index);
}

describe("TranscriptStore state directory (P2-08)", () => {
  it("writes the transcript under a custom state directory inside the workspace", async () => {
    const dir = workspace();
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT, ".state-custom");
    await fill(store, 3);
    expect(store.stateDir).toBe(path.resolve(dir, ".state-custom"));
    expect(store.directory).toBe(path.join(path.resolve(dir, ".state-custom"), "default", TRANSCRIPT_DIR_NAME));
    expect(store.filePath.startsWith(store.directory)).toBe(true);
    const page = await store.readTail(10);
    expect(indexes(page)).toEqual([0, 1, 2]);
    const raw = await readFile(store.filePath, "utf8");
    expect(raw).toContain("记录 0");
    expect(raw).toContain("记录 2");
  });

  it("keeps the default and the custom state directory fully isolated", async () => {
    const dir = workspace();
    const custom = new TranscriptStore(dir, "default", "ext:agent", REDACT, ".state-custom");
    const standard = new TranscriptStore(dir, "default", "ext:agent", REDACT);
    await fill(custom, 4);
    await fill(standard, 1);
    expect(custom.filePath).not.toBe(standard.filePath);
    expect(standard.stateDir).toBe(path.join(path.resolve(dir), ".agent-team"));
    expect(indexes(await custom.readTail(10))).toEqual([0, 1, 2, 3]);
    expect(indexes(await standard.readTail(10))).toEqual([0]);
    // The same member id in the same board never resolves to one shared file.
    expect(await readFile(standard.filePath, "utf8")).toBeDefined();
  });

  it("accepts an absolute state directory that stays inside the workspace", async () => {
    const dir = workspace();
    const absolute = path.join(dir, "nested", ".state");
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT, absolute);
    await fill(store, 1);
    expect(store.stateDir).toBe(path.resolve(absolute));
    expect(indexes(await store.readTail(5))).toEqual([0]);
  });

  it("refuses a state directory that escapes the workspace or is empty", async () => {
    const dir = workspace();
    const escaping = [
      ["..", "state_dir must stay inside workspace_root"],
      [".", "state_dir must stay inside workspace_root"],
      [path.join(root, "outside-" + randomUUID()), "state_dir must stay inside workspace_root"],
      ["", "state_dir must be a workspace-relative directory"],
    ] as const;
    for (const [stateDir, message] of escaping) {
      const failure = capture(() => new TranscriptStore(dir, "default", "ext:agent", REDACT, stateDir));
      expect(failure, stateDir).toBeInstanceOf(TeamError);
      expect((failure as TeamError).code).toBe("TEAM_INVALID_ARGUMENT");
      expect((failure as TeamError).message).toBe(message);
    }
  });
});

describe("TranscriptStore windowed pages (P2-14 server side)", () => {
  async function hundred(): Promise<{ store: TranscriptStore; dir: string }> {
    const dir = workspace();
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT);
    await fill(store, 100);
    return { store, dir };
  }

  it("reads the newest window without walking the log from the start", async () => {
    const { store } = await hundred();
    const page = await store.readTail(40);
    expect(page.entries).toHaveLength(40);
    expect(indexes(page)[0]).toBe(60);
    expect(indexes(page).at(-1)).toBe(99);
    expect(page.first_index).toBe(0);
    expect(page.latest_index).toBe(99);
    expect(page.has_older).toBe(true);
    expect(page.has_more).toBe(false);
    expect(page.next_index).toBe(99);
  });

  it("walks backwards page by page and stops at the first index", async () => {
    const { store } = await hundred();
    const page = await store.readBefore(60, 20);
    expect(indexes(page)).toEqual(Array.from({ length: 20 }, (_, offset) => 40 + offset));
    expect(page.first_index).toBe(0);
    expect(page.latest_index).toBe(99);
    expect(page.has_older).toBe(true);
    expect(page.has_more).toBe(true);
    expect(page.next_index).toBe(59);

    const empty = await store.readBefore(0, 20);
    expect(empty.entries).toEqual([]);
    expect(empty.next_index).toBe(-1);
    expect(empty.has_more).toBe(false);
    expect(empty.has_older).toBe(false);
    expect(empty.first_index).toBe(0);
    expect(empty.latest_index).toBe(99);
  });

  it("caps the page size and still advances forward on read()", async () => {
    const { store } = await hundred();
    const capped = await store.readTail(500);
    expect(capped.entries).toHaveLength(MAX_TRANSCRIPT_PAGE);
    expect(capped.entries).toHaveLength(100);
    const forward = await store.read(-1, 10);
    expect(indexes(forward)).toEqual(Array.from({ length: 10 }, (_, offset) => offset));
    expect(forward.has_more).toBe(true);
    expect(forward.has_older).toBe(false);
    const middle = await store.read(49, 10);
    expect(indexes(middle)).toEqual(Array.from({ length: 10 }, (_, offset) => 50 + offset));
    expect(await store.nextIndex()).toBe(100);
  });
});

describe("TranscriptStore read cache and rotation", () => {
  it("serves an unchanged file from the identity cache and sees every append", async () => {
    const dir = workspace();
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT);
    await fill(store, 20);
    const first = await store.readTail(5);
    expect(indexes(first)).toEqual([15, 16, 17, 18, 19]);
    const cached = await store.readTail(5);
    expect(cached).toEqual(first);
    store.append([userMessage("新增记录")]);
    await store.flush();
    const grown = await store.readTail(2);
    expect(indexes(grown)).toEqual([19, 20]);
    expect(await store.nextIndex()).toBe(21);
  });

  it("picks up a line another writer appended to the same file", async () => {
    const dir = workspace();
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT);
    await fill(store, 2);
    expect(indexes(await store.readTail(2))).toEqual([0, 1]);
    const line = JSON.stringify({ index: 2, role: "user", at: "", blocks: [{ kind: "text", text: "外部写入" }] }) + "\n";
    await appendFile(store.filePath, line, "utf8");
    const page = await store.readTail(2);
    expect(indexes(page)).toEqual([1, 2]);
    expect(page.entries.at(-1)?.blocks[0]?.text).toBe("外部写入");
    expect(await store.nextIndex()).toBe(3);
  });

  it("re-reads a replaced file instead of serving the old window", async () => {
    const dir = workspace();
    const store = new TranscriptStore(dir, "default", "ext:agent", REDACT);
    await fill(store, 30);
    expect(indexes(await store.readTail(5))).toEqual([25, 26, 27, 28, 29]);
    const kept = Array.from({ length: 5 }, (_, index) => (
      JSON.stringify({ index, role: "user", at: "", blocks: [{ kind: "text", text: "轮换 " + index }] })
    )).join("\n") + "\n";
    await writeFile(store.filePath, kept, "utf8");
    const page = await store.readTail(40);
    expect(indexes(page)).toEqual([0, 1, 2, 3, 4]);
    expect(page.latest_index).toBe(4);
    expect(page.first_index).toBe(0);
    expect(page.has_older).toBe(false);
    expect(await store.nextIndex()).toBe(5);
  });
});

describe("Live transcript pages (P2-14 streaming)", () => {
  function liveMessages(count: number): unknown[] {
    return Array.from({ length: count }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: "live " + index,
      timestamp: "2025-01-01T00:00:00.000Z",
    }));
  }

  it("returns the newest window with absolute indexes from the rotation base", () => {
    const page = transcriptTailPage(liveMessages(6), REDACT, 2, 10);
    expect(page.entries.map((entry) => entry.index)).toEqual([14, 15]);
    expect(page.first_index).toBe(10);
    expect(page.latest_index).toBe(15);
    expect(page.has_older).toBe(true);
  });

  it("walks backwards from a live tail without leaving the base interval", () => {
    const page = transcriptBeforePage(liveMessages(6), REDACT, 12, 4, 10);
    expect(page.entries.map((entry) => entry.index)).toEqual([10, 11]);
    expect(page.first_index).toBe(10);
    expect(page.latest_index).toBe(15);
    expect(page.has_older).toBe(false);
  });

  it("clamps the live window to the shared transport page limit", () => {
    const page = transcriptTailPage(liveMessages(MAX_TRANSCRIPT_PAGE + 20), REDACT);
    expect(page.entries).toHaveLength(MAX_TRANSCRIPT_PAGE);
  });
});

describe("Sidecar bridge transcript paging (P2-08/P2-14)", () => {
  function pageIndexes(page: Record<string, unknown>): number[] {
    const entries = page.entries;
    if (!Array.isArray(entries)) return [];
    return entries.map((entry) => (
      typeof entry === "object" && entry !== null && typeof (entry as { index?: unknown }).index === "number"
        ? (entry as { index: number }).index : -1
    ));
  }

  async function fixture(): Promise<{ dir: string; home: string; member: string }> {
    const dir = workspace();
    const home = path.join(dir, "home");
    await mkdir(home, { recursive: true });
    await fill(new TranscriptStore(dir, "board-a", "ext:agent", REDACT, ".scratch"), 12);
    await fill(new TranscriptStore(dir, "board-a", "ext:agent", REDACT), 2);
    return { dir, home, member: "ext:agent" };
  }

  function bridgeOn(home: string, stateDir: string) {
    return createSidecarWebBridge({ stateDir, home, env: { AGENT_TEAM_WORKSPACE_ROOT: path.dirname(home) } });
  }

  it("serves tail, before and legacy after windows from the configured state directory", async () => {
    const { dir, home, member } = await fixture();
    const bridge = bridgeOn(home, ".scratch");
    try {
      const base = { workspace_root: dir, board_id: "board-a", member_id: member };
      const tail = await bridge.handleTool("team_ui_member_transcript", { ...base, tail: true, limit: 5 });
      expect(pageIndexes(tail)).toEqual([7, 8, 9, 10, 11]);
      expect(tail).toMatchObject({ first_index: 0, latest_index: 11, has_older: true, has_more: false });
      const middle = await bridge.handleTool("team_ui_member_transcript", { ...base, before_index: 7, limit: 5 });
      expect(pageIndexes(middle)).toEqual([2, 3, 4, 5, 6]);
      const oldest = await bridge.handleTool("team_ui_member_transcript", { ...base, before_index: 2, limit: 5 });
      expect(pageIndexes(oldest)).toEqual([0, 1]);
      expect(oldest).toMatchObject({ first_index: 0, latest_index: 11, has_older: false });
      const after = await bridge.handleTool("team_ui_member_transcript", { ...base, after_index: 9, limit: 5 });
      expect(pageIndexes(after)).toEqual([10, 11]);
    } finally {
      await bridge.close();
    }
  });

  it("keeps the same member isolated between the default and configured directory", async () => {
    const { dir, home, member } = await fixture();
    const custom = bridgeOn(home, ".scratch");
    const standard = bridgeOn(home, ".agent-team");
    try {
      const args = { workspace_root: dir, board_id: "board-a", member_id: member, tail: true, limit: 20 };
      const customPage = await custom.handleTool("team_ui_member_transcript", args);
      const standardPage = await standard.handleTool("team_ui_member_transcript", args);
      expect(pageIndexes(customPage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      expect(pageIndexes(standardPage)).toEqual([0, 1]);
    } finally {
      await custom.close();
      await standard.close();
    }
  });

  it("sees another writer append on the next tail read instead of the stale cache", async () => {
    const { dir, home, member } = await fixture();
    const bridge = bridgeOn(home, ".scratch");
    try {
      const args = { workspace_root: dir, board_id: "board-a", member_id: member, tail: true, limit: 5 };
      expect(pageIndexes(await bridge.handleTool("team_ui_member_transcript", args))).toEqual([7, 8, 9, 10, 11]);
      const writer = new TranscriptStore(dir, "board-a", "ext:agent", REDACT, ".scratch");
      writer.append([userMessage("记录 12")]);
      await writer.flush();
      expect(pageIndexes(await bridge.handleTool("team_ui_member_transcript", args))).toEqual([8, 9, 10, 11, 12]);
    } finally {
      await bridge.close();
    }
  });

  it("rejects ambiguous window arguments before touching the store", async () => {
    const { dir, home, member } = await fixture();
    const bridge = bridgeOn(home, ".scratch");
    try {
      const base = { workspace_root: dir, board_id: "board-a", member_id: member };
      await expect(bridge.handleTool("team_ui_member_transcript", { ...base, tail: true, before_index: 3 }))
        .rejects.toMatchObject({
          code: "TEAM_INVALID_ARGUMENT",
          message: "tail cannot be combined with before_index or after_index",
        });
      await expect(bridge.handleTool("team_ui_member_transcript", { ...base, before_index: 3, after_index: 2 }))
        .rejects.toMatchObject({
          code: "TEAM_INVALID_ARGUMENT",
          message: "before_index cannot be combined with after_index",
        });
      await expect(bridge.handleTool("team_ui_member_transcript", { ...base, before_index: -1 }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    } finally {
      await bridge.close();
    }
  });
});

type FetchMock = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

function bridgeWith(fetchMock: FetchMock): BridgeLike {
  if (createSidecarHttpTransport === null) throw new Error("the host-transport bundle did not load");
  return createSidecarHttpTransport({ baseUrl: "http://127.0.0.1:9", fetchImpl: fetchMock as unknown as typeof fetch });
}

function textResponse(text: () => string | Promise<string>): Response {
  return { text } as unknown as Response;
}

describe("Sidecar transport deadline (P2-11)", () => {
  it("sends the page token only to the same Sidecar instance", async () => {
    const origin = "http://127.0.0.1:9";
    const token = "a".repeat(64);
    vi.stubGlobal("window", {
      location: { origin, search: "" },
      document: { querySelector: (selector: string) => selector === 'meta[name="agent-team-token"]' ? { content: token } : null },
    });
    try {
      const seen: RequestInit[] = [];
      const fetchImpl: typeof fetch = async (_url, init) => {
        seen.push(init ?? {});
        return textResponse(() => JSON.stringify({ ok: true, result: {} }));
      };
      await createSidecarHttpTransport!({ fetchImpl }).callTool("team_ui_bootstrap");
      await createSidecarHttpTransport!({ baseUrl: "http://127.0.0.1:10", fetchImpl }).callTool("team_ui_bootstrap");
      expect(seen.map(init => new Headers(init.headers).get("X-Agent-Team-Token"))).toEqual([token, null]);
      expect(seen[0]?.redirect).toBe("error");
      expect(seen[0]?.referrerPolicy).toBe("same-origin");
      expect(String(seen[0]?.body).includes(token)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("times out while the response body never finishes and aborts the fetch", async () => {
    const seen: RequestInit[] = [];
    const bridge = bridgeWith(async (_url, init) => {
      seen.push(init ?? {});
      return textResponse(() => new Promise<string>(() => undefined));
    });
    const started = Date.now();
    const result = await bridge.callTool("team_status", {}, { timeout: 30 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: "TEAM_UNAVAILABLE", message: "The Sidecar request timed out." } });
    const signal = seen[0]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect((signal as AbortSignal).aborted).toBe(true);
  });

  it("times out while the headers never arrive", async () => {
    const bridge = bridgeWith(() => new Promise<Response>(() => undefined));
    const result = await bridge.callTool("team_status", {}, { timeout: 30 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { message: "The Sidecar request timed out." } });
  });

  it("reports an external cancel instead of the timeout message", async () => {
    const bridge = bridgeWith(() => new Promise<Response>(() => undefined));
    const controller = new AbortController();
    const pending = bridge.callTool("team_status", {}, { signal: controller.signal });
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "TEAM_UNAVAILABLE", message: "The Sidecar request was cancelled." },
    });
  });

  it("rejects an unreadable body instead of hanging on it", async () => {
    const bridge = bridgeWith(async () => textResponse(async () => "<html>not json</html>"));
    const result = await bridge.callTool("team_status");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "TEAM_INTERNAL_ERROR", message: "The Sidecar returned an unreadable response." },
    });
  });

  it("posts the tool name, arguments and workspace context to /api/tool", async () => {
    let url = "";
    let body: unknown = undefined;
    const bridge = bridgeWith(async (requestUrl, init) => {
      url = String(requestUrl);
      body = JSON.parse(String(init?.body ?? "null")) as unknown;
      return textResponse(async () => JSON.stringify({ ok: true, result: { members: [] } }));
    });
    const result = await bridge.callTool("team_status", { board_id: "default" });
    expect(url).toBe("http://127.0.0.1:9/api/tool");
    expect(body).toMatchObject({ name: "team_status", arguments: { board_id: "default" } });
    expect((body as { context: { workspace_roots: unknown[] } }).context.workspace_roots).toEqual([]);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ members: [] });
    expect(result.content?.[0]?.text).toBe(JSON.stringify({ members: [] }));
  });

  it("passes a Sidecar tool failure through with its code", async () => {
    const bridge = bridgeWith(async () => textResponse(async () => JSON.stringify({
      ok: false,
      error: { code: "TEAM_NOT_FOUND", message: "member is missing", details: { member_id: "ext:ghost" } },
    })));
    const result = await bridge.callTool("team_status");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: "TEAM_NOT_FOUND", message: "member is missing", details: { member_id: "ext:ghost" } },
    });
  });

  it("rejects an empty tool name before reaching the Sidecar", async () => {
    let calls = 0;
    const bridge = bridgeWith(async () => { calls += 1; return textResponse(async () => "{}"); });
    const result = await bridge.callTool("   ");
    expect(calls).toBe(0);
    expect(result.structuredContent).toMatchObject({ error: { code: "TEAM_INVALID_ARGUMENT" } });
  });
});

interface FakeHostWindow {
  parent?: FakeHostWindow;
  top?: FakeHostWindow;
  postMessage?: (message: unknown, targetOrigin?: string) => void;
  location?: { origin: string; protocol: string; hostname: string; search: string };
  document?: { querySelector?: (selector: string) => unknown };
  sidecar?: Record<string, unknown>;
}

describe("Host prompt relay needs a real host (P2-08)", () => {
  const unreachable = async (): Promise<Response> => { throw new Error("unexpected fetch"); };
  function frame(posted: unknown[], extra: Partial<FakeHostWindow> = {}): FakeHostWindow {
    return {
      location: { origin: "http://127.0.0.1:9", protocol: "http:", hostname: "127.0.0.1", search: "" },
      document: { querySelector: () => null },
      postMessage: (message: unknown) => { posted.push(message); },
      ...extra,
    };
  }
  it("fails without self-posting from a hostless top-level window", async () => {
    const posted: unknown[] = [];
    const view = frame(posted);
    view.parent = view;
    view.top = view;
    vi.stubGlobal("window", view);
    try {
      const bridge = bridgeWith(unreachable);
      expect(await bridge.sendHostPrompt("请转达给 Lead")).toBe(false);
      expect(await bridge.sendHostPrompt("   ")).toBe(false);
      expect(posted).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
  it("fails without self-posting when the host API rejects", async () => {
    const posted: unknown[] = [];
    const view = frame(posted, { sidecar: { agent: { sendMessage: async () => { throw new Error("host offline"); } } } });
    view.parent = view;
    view.top = view;
    vi.stubGlobal("window", view);
    try {
      expect(await bridgeWith(unreachable).sendHostPrompt("请转达给 Lead")).toBe(false);
      expect(posted).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
  it("uses the injected host API without touching the parent frame", async () => {
    const posted: unknown[] = [];
    const sent: string[] = [];
    const view = frame(posted, { sidecar: { agent: { sendMessage: async (value: string) => { sent.push(value); return true; } } } });
    view.parent = view;
    view.top = view;
    vi.stubGlobal("window", view);
    try {
      expect(await bridgeWith(unreachable).sendHostPrompt("  请转达给 Lead  ")).toBe(true);
      expect(sent).toEqual(["请转达给 Lead"]);
      expect(posted).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
  describe.each(["top-level", "embedded"] as const)("%s Sidecar host refusal", (placement) => {
    it.each([
      { kind: "synchronous", reply: () => false },
      { kind: "asynchronous", reply: async () => false },
    ])("treats $kind false as terminal without posting the prompt again", async ({ reply }) => {
      const posted: unknown[] = [];
      const parentPosted: unknown[] = [];
      const sendMessage = vi.fn((_text: string) => reply());
      const view = frame(posted, { sidecar: { agent: { sendMessage } } });
      view.parent = view.top = placement === "embedded" ? frame(parentPosted) : view;
      vi.stubGlobal("window", view);
      try {
        const ok = await bridgeWith(unreachable).sendHostPrompt("  请转达给 Lead  ");
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith("请转达给 Lead");
        expect(posted).toEqual([]);
        expect(parentPosted).toEqual([]);
        expect(ok).toBe(false);
      } finally { vi.unstubAllGlobals(); }
    });
  });

  it.each([
    { kind: "void", reply: (): void => {} },
    { kind: "async undefined", reply: async () => undefined },
    { kind: "true", reply: () => true },
  ])("accepts a $kind result from the host API without parent fallback", async ({ reply }) => {
    const posted: unknown[] = [];
    const parentPosted: unknown[] = [];
    const sendMessage = vi.fn((_text: string) => reply());
    const view = frame(posted, { sidecar: { agent: { sendMessage } } });
    view.parent = view.top = frame(parentPosted);
    vi.stubGlobal("window", view);
    try {
      expect(await bridgeWith(unreachable).sendHostPrompt("  请转达给 Lead  ")).toBe(true);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith("请转达给 Lead");
      expect(posted).toEqual([]);
      expect(parentPosted).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { kind: "synchronous exception", reply: () => { throw new Error("host offline"); } },
    { kind: "rejected promise", reply: async () => { throw new Error("host offline"); } },
  ])("preserves the embedded fallback on a $kind", async ({ reply }) => {
    const posted: unknown[] = [];
    const parentPost = vi.fn();
    const sendMessage = vi.fn((_text: string) => reply());
    const view = frame(posted, { sidecar: { agent: { sendMessage } } });
    view.parent = view.top = { postMessage: parentPost };
    vi.stubGlobal("window", view);
    try {
      expect(await bridgeWith(unreachable).sendHostPrompt("请转达给 Lead")).toBe(true);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith("请转达给 Lead");
      expect(posted).toEqual([]);
      expect(parentPost).toHaveBeenCalledExactlyOnceWith({ type: "send-message", text: "请转达给 Lead" }, "*");
    } finally { vi.unstubAllGlobals(); }
  });

  it("still hands the prompt to a supported embedded parent frame", async () => {
    const parentPosted: unknown[] = [];
    const posted: unknown[] = [];
    const parent = frame(parentPosted);
    const view = frame(posted);
    view.parent = parent;
    view.top = parent;
    vi.stubGlobal("window", view);
    try {
      expect(await bridgeWith(unreachable).sendHostPrompt("请转达给 Lead")).toBe(true);
      expect(posted).toEqual([]);
      expect(parentPosted).toHaveLength(1);
      expect(parentPosted[0]).toMatchObject({ type: "send-message", text: "请转达给 Lead" });
    } finally { vi.unstubAllGlobals(); }
  });
});

import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MAX_TRANSCRIPT_HISTORY,
  MAX_TRANSCRIPT_PAGE,
  TRANSCRIPT_DIR_NAME,
  TranscriptStore,
  transcriptEntries,
  transcriptPage,
  type TranscriptPage,
} from "../src/external/transcripts";
import { TeamError } from "../src/types";

/**
 * Redacts the credentials and private values the runtime would never persist.
 * The patterns are deliberately narrow; the point of the store is that every
 * string passes through a redactor exactly once.
 */
const SENSITIVE: readonly (readonly [RegExp, string])[] = [
  [/(sk-[A-Za-z0-9]{8,})/gu, "[key]"],
  [/(Bearer\s+)[A-Za-z0-9._\-]+/gu, "$1[token]"],
  [/(?<=\bpassword=)[^\s]+/gu, "[secret]"],
];

function redact(text: string): string {
  let output = text;
  for (const [pattern, replacement] of SENSITIVE) output = output.replace(pattern, replacement);
  return output;
}

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agent-team-transcripts-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workspace(): string {
  return path.join(root, randomUUID());
}

function userMessage(text: string): unknown {
  return { role: "user", content: text, timestamp: "2025-01-01T00:00:00.000Z" };
}

function failsWith(error: unknown, code: string): boolean {
  return error instanceof TeamError && error.code === code;
}

describe("transcriptEntries", () => {
  it("normalizes messages and drops steering, unknown roles and empty system notes", () => {
    const entries = transcriptEntries(
      [
        { role: "custom", content: "queued steering" },
        userMessage("hello"),
        { role: "system", content: "instructions", toolsAdded: [{ name: "x" }] },
        { role: "system", content: "" },
        "not a message",
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan" },
            { type: "text", text: "answer" },
            { type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } },
            { type: "image", data: "base64", mimeType: "image/png" },
          ],
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read_file",
          content: [{ type: "text", text: "file body" }],
          isError: false,
        },
      ],
      redact,
    );

    expect(entries.map((entry) => entry.index)).toEqual([0, 1, 2, 3]);
    expect(entries.map((entry) => entry.role)).toEqual(["user", "system", "assistant", "toolResult"]);
    expect(entries[1]?.blocks).toEqual([{ kind: "text", text: "instructions" }]);
    expect(entries[2]?.blocks.map((block) => block.kind)).toEqual(["thinking", "text", "tool_call"]);
    expect(entries[2]?.blocks[2]).toEqual({ kind: "tool_call", text: "{\"path\":\"a.ts\"}", tool: "read_file", id: "call-1" });
    expect(entries[3]?.blocks).toEqual([{ kind: "tool_result", text: "file body", tool: "read_file", id: "call-1" }]);
  });

  it("redacts before it truncates, so a long secret never leaks its head", () => {
    const secret = `sk-${"a".repeat(6000)}`;
    const [entry] = transcriptEntries([userMessage(secret)], redact);
    const block = entry?.blocks[0];
    expect(block?.text).toBe("[key]");
    expect(block?.truncated).toBeUndefined();
  });

  it("keeps a 9,000-character text whole and flags the cut only past the 16,384 text tier", () => {
    const [shorter] = transcriptEntries([userMessage("x".repeat(9000))], redact);
    expect(shorter?.blocks[0]?.text.length).toBe(9000);
    expect(shorter?.blocks[0]?.truncated).toBeUndefined();
    const [entry] = transcriptEntries([userMessage("x".repeat(20_000))], redact);
    const block = entry?.blocks[0];
    expect(block?.text.length).toBe(16384);
    expect(block?.truncated).toBe(true);
  });

  it("fails closed when the redactor throws or does not return a string", () => {
    const throwing = transcriptEntries([userMessage("secret")], () => {
      throw new Error("broken");
    });
    expect(throwing[0]?.blocks[0]?.text).toBe("[redacted]");
    const notString = transcriptEntries([userMessage("secret")], (() => 42) as unknown as (text: string) => string);
    expect(notString[0]?.blocks[0]?.text).toBe("[redacted]");
  });

  it("rejects an after_index that is not -1 or a non-negative integer", () => {
    expect(() => transcriptPage([userMessage("a")], redact, -2)).toThrow(TeamError);
    expect(() => transcriptPage([userMessage("a")], redact, 1.5)).toThrow(TeamError);
    expect(() => transcriptPage([userMessage("a")], redact, undefined, 0)).toThrow(TeamError);
  });

  it("windows a conversation with the same cursor as a stored page", () => {
    const messages = [userMessage("a"), userMessage("b"), userMessage("c")];
    const page = transcriptPage(messages, redact, undefined, 2);
    expect(page.entries.map((entry) => entry.index)).toEqual([0, 1]);
    expect(page.next_index).toBe(1);
    expect(page.has_more).toBe(true);
    const next = transcriptPage(messages, redact, page.next_index, 2);
    expect(next.entries.map((entry) => entry.index)).toEqual([2]);
    expect(next.next_index).toBe(2);
    expect(next.has_more).toBe(false);
  });

  it("caps a limit above the largest page", () => {
    const messages = Array.from({ length: MAX_TRANSCRIPT_PAGE + 5 }, (_, i) => userMessage(`m${i}`));
    const page = transcriptPage(messages, redact, undefined, 10_000);
    expect(page.entries).toHaveLength(MAX_TRANSCRIPT_PAGE);
    expect(page.has_more).toBe(true);
  });
});

describe("TranscriptStore", () => {
  it("writes nothing outside <workspace>/.agent-team/<board>/transcripts", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("hello")]);
    await store.flush();
    const expectedDir = path.join(workspaceRoot, ".agent-team", "board-a", TRANSCRIPT_DIR_NAME);
    expect(path.dirname(store.filePath)).toBe(expectedDir);
    expect(store.directory).toBe(expectedDir);
  });

  it("persists entries that a fresh store reads after a restart", async () => {
    const workspaceRoot = workspace();
    const first = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    first.append([userMessage("first"), userMessage("second")]);
    await first.flush();

    const restarted = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const page = await restarted.read();
    expect(page.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["first", "second"]);
    expect(page.next_index).toBe(1);
    expect(page.has_more).toBe(false);
  });

  it("never persists a secret, even if the caller later redacts it", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("my key is sk-abcdefghijklmnop and password=hunter2")]);
    await store.flush();

    const raw = await readFile(store.filePath, "utf8");
    expect(raw).not.toContain("sk-abcdefghijklmnop");
    expect(raw).not.toContain("hunter2");
    expect(raw).toContain("[key]");
    expect(raw).toContain("password=[secret]");
  });

  it("keeps no provider ids, signatures, images or metadata", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan", thinkingSignature: "sig-from-model" },
          { type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } },
          { type: "image", data: "BASE64IMAGE", mimeType: "image/png" },
        ],
        responseId: "resp-12345",
        usage: { input: 3, output: 4 },
      },
    ]);
    await store.flush();

    const raw = await readFile(store.filePath, "utf8");
    expect(raw).toContain("plan");
    expect(raw).toContain("read_file");
    expect(raw).not.toContain("sig-from-model");
    expect(raw).not.toContain("resp-12345");
    expect(raw).not.toContain("BASE64IMAGE");
    expect(raw).not.toContain("usage");
  });

  it("redacts again on every read, even if the redactor got stricter", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("public")]);
    await store.flush();
    const strict = (): string => "[redacted]";
    const page = await new TranscriptStore(workspaceRoot, "board-a", "alice", strict).read();
    expect(page.entries[0]?.blocks[0]?.text).toBe("[redacted]");
  });

  it("serializes concurrent appends into complete JSONL lines", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const writers = Array.from({ length: 40 }, (_, i) => {
      const index = i;
      store.append([userMessage(`line ${index}`)]);
    });
    void writers;
    await store.flush();

    const page = await store.read(undefined, MAX_TRANSCRIPT_PAGE);
    expect(page.entries.map((entry) => entry.blocks[0]?.text)).toEqual(
      Array.from({ length: 40 }, (_, i) => `line ${i}`),
    );
    const raw = await readFile(store.filePath, "utf8");
    for (const line of raw.split("\n")) {
      if (line.length === 0) continue;
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("pages with a cursor and keeps an empty page at the cursor", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("a"), userMessage("b"), userMessage("c")]);
    await store.flush();

    const first = await store.read(undefined, 2);
    expect(first.entries.map((entry) => entry.index)).toEqual([0, 1]);
    expect(first.has_more).toBe(true);
    const last = await store.read(first.next_index, 2);
    expect(last.entries.map((entry) => entry.index)).toEqual([2]);
    expect(last.has_more).toBe(false);
    const none = await store.read(last.next_index, 2);
    expect(none.entries).toEqual([]);
    expect(none.next_index).toBe(2);
    expect(none.has_more).toBe(false);
  });

  it("starts at index -1 in an empty store", async () => {
    const store = new TranscriptStore(workspace(), "board-a", "alice", redact);
    const empty = { entries: [], next_index: -1, has_more: false, first_index: -1, latest_index: -1, has_older: false };
    const page = await store.read();
    expect(page).toEqual(empty);
    expect(await store.readTail()).toEqual(empty);
    expect(await store.readBefore(0)).toEqual(empty);
    expect(await store.nextIndex()).toBe(0);
    store.append([]);
    await store.flush();
    expect(await store.read()).toEqual(empty);
  });

  it("gives two members with hostile names distinct files", () => {
    const workspaceRoot = workspace();
    const sneaky = new TranscriptStore(workspaceRoot, "board-a", "../../alice", redact);
    const plain = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const device = new TranscriptStore(workspaceRoot, "board-a", "CON", redact);
    expect(sneaky.filePath).not.toBe(plain.filePath);
    expect(device.filePath).not.toBe(plain.filePath);
    expect(path.dirname(sneaky.filePath)).toBe(path.dirname(plain.filePath));
    expect(path.resolve(sneaky.filePath).startsWith(path.resolve(path.dirname(plain.filePath)) + path.sep)).toBe(true);
  });

  it("keeps a read error out of the log line and reports no entries", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    await mkdir(path.dirname(store.filePath), { recursive: true });
    await writeFile(store.filePath, "not-json\n");
    const page = await store.read();
    expect(page).toEqual({ entries: [], next_index: -1, has_more: false, first_index: -1, latest_index: -1, has_older: false });
  });

  it("isolates two boards that hold the same member name", async () => {
    const workspaceRoot = workspace();
    const first = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const second = new TranscriptStore(workspaceRoot, "board-b", "alice", redact);
    first.append([userMessage("in board a")]);
    second.append([userMessage("in board b")]);
    await Promise.all([first.flush(), second.flush()]);

    expect(first.filePath).not.toBe(second.filePath);
    expect((await first.read()).entries.map((entry) => entry.blocks[0]?.text)).toEqual(["in board a"]);
    expect((await second.read()).entries.map((entry) => entry.blocks[0]?.text)).toEqual(["in board b"]);
  });

  it("rejects a board id that would escape the board directory", () => {
    expect(() => new TranscriptStore(workspace(), "../escape", "alice", redact)).toThrow(TeamError);
    expect(() => new TranscriptStore(workspace(), "", "alice", redact)).toThrow(TeamError);
  });

  it("refuses to follow or link a transcript file", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    await mkdir(path.dirname(store.filePath), { recursive: true });
    const victim = path.join(root, `${randomUUID()}.txt`);
    await writeFile(victim, "untouched");
    try {
      await symlink(victim, store.filePath, "file");
    } catch {
      return;
    }
    store.append([userMessage("secret")]);
    await expect(store.flush()).rejects.toSatisfy((error: unknown) => failsWith(error, "TEAM_STATE_CORRUPT"));
    expect(await readFile(victim, "utf8")).toBe("untouched");
  });

  it("refuses a hard-linked transcript file", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    await mkdir(path.dirname(store.filePath), { recursive: true });
    const twin = path.join(root, `${randomUUID()}.jsonl`);
    await writeFile(twin, "other");
    try {
      await link(twin, store.filePath);
    } catch {
      return;
    }
    store.append([userMessage("secret")]);
    await expect(store.flush()).rejects.toSatisfy((error: unknown) => failsWith(error, "TEAM_STATE_CORRUPT"));
    expect(await readFile(twin, "utf8")).toBe("other");
  });

  it("survives a torn trailing line and oversized records", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("kept"), userMessage("y".repeat(20_000))]);
    await store.flush();
    const raw = await readFile(store.filePath, "utf8");
    await writeFile(store.filePath, `${raw}{"role":"user","blocks":[`, "utf8");

    const restarted = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const page = await restarted.read();
    expect(page.entries.length).toBe(2);
    expect(page.entries[0]?.blocks[0]?.text).toBe("kept");
    expect(page.entries[0]?.blocks[0]?.truncated).toBeUndefined();
    expect(page.entries[1]?.blocks[0]?.text.length).toBe(16384);
    expect(page.entries[1]?.blocks[0]?.truncated).toBe(true);
  });

  it("still records the entries that were written after a successful batch", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    for (let batch = 0; batch < 8; batch += 1) {
      store.append([userMessage(`batch ${batch}`)]);
      await store.flush();
    }
    const cold = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const page: TranscriptPage = await cold.read();
    expect(page.entries.map((entry) => entry.blocks[0]?.text)).toEqual(
      Array.from({ length: 8 }, (_, batch) => `batch ${batch}`),
    );
  });

describe("TranscriptStore hardening", () => {
  it("accepts an epoch-millisecond timestamp and surfaces an aborted turn", () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([
      { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "error", errorMessage: "upstream refused sk-abc123456789", timestamp: 1735689600000 },
      { role: "user", content: "after", timestamp: 1735689600000 },
    ]);
    return store.read().then((page) => {
      const assistant = page.entries[0];
      expect(assistant?.at).toBe("2025-01-01T00:00:00.000Z");
      expect(assistant?.blocks.map((block) => block.text)).toEqual(["partial", "[error] upstream refused [key]"]);
      expect(page.entries[1]?.at).toBe("2025-01-01T00:00:00.000Z");
    });
  });

  it("never joins a torn trailing line to the next append", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("first")]);
    await store.flush();
    const file = store.filePath;
    const torn = JSON.stringify({ index: 1, role: "user", blocks: [{ kind: "text", text: "tor" }] });
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, torn.slice(0, torn.length - 12), "utf8");
    store.append([userMessage("second")]);
    await store.flush();
    const warm = await store.read();
    expect(warm.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["first", "second"]);
    expect(warm.entries.map((entry) => entry.index)).toEqual([0, 1]);
    const cold = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    expect(cold.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["first", "second"]);
  });

  it("keeps the cursor and the stored indices stable across normal appends", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("one"), userMessage("two")]);
    await store.flush();
    const first = await store.read(undefined, 1);
    expect(first.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["one"]);
    store.append([userMessage("three")]);
    await store.flush();
    const second = await store.read(first.next_index, 10);
    expect(second.entries.map((entry) => [entry.index, entry.blocks[0]?.text])).toEqual([[1, "two"], [2, "three"]]);
    expect(second.has_more).toBe(false);
  });

  it("drops a link swapped in after a check instead of following it", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append([userMessage("first")]);
    await store.flush();
    const outside = path.join(workspaceRoot, randomUUID(), "outside.jsonl");
    await mkdir(path.dirname(outside), { recursive: true });
    await writeFile(outside, "", "utf8");
    await rm(store.filePath);
    // Hard links exercise the same private-file invariant without Windows symlink privileges.
    await link(outside, store.filePath);
    await expect(store.read()).resolves.toMatchObject({ entries: [] });
    store.append([userMessage("second")]);
    await expect(store.flush()).rejects.toSatisfy((error: unknown) => failsWith(error, "TEAM_STATE_CORRUPT"));
    expect(await readFile(outside, "utf8")).toBe("");
    await rm(store.filePath);
    store.append([userMessage("third")]);
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it("reports the first write failure and still writes the later batches", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const { mkdir: makeDir } = await import("node:fs/promises");
    // A directory in place of the file makes the first batch fail.
    await makeDir(path.dirname(store.filePath), { recursive: true });
    await makeDir(store.filePath, { recursive: true });
    store.append([userMessage("lost")]);
    await expect(store.flush()).rejects.toSatisfy((error: unknown) => failsWith(error, "TEAM_STATE_CORRUPT"));
    const { rmdir } = await import("node:fs/promises");
    await rmdir(store.filePath);
    store.append([userMessage("kept")]);
    await expect(store.flush()).resolves.toBeUndefined();
    const page = await store.read();
    expect(page.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["kept"]);
  });

  it("caps stored history without renumbering existing cursors", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    for (let batch = 0; batch < 12; batch += 1) {
      store.append(Array.from({ length: 200 }, (_, step) => userMessage(`m${batch}-${step}`)));
      await store.flush();
    }
    const cold = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const entries: { index: number; text: string }[] = [];
    let afterIndex: number | undefined;
    for (;;) {
      const page: TranscriptPage = await cold.read(afterIndex, MAX_TRANSCRIPT_PAGE);
      for (const entry of page.entries) entries.push({ index: entry.index, text: entry.blocks[0]?.text ?? "" });
      if (!page.has_more) break;
      afterIndex = page.next_index;
    }
    const stored = await readFile(cold.filePath, "utf8");
    const lines = stored.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_HISTORY);
    expect(entries.length).toBe(lines.length);
    expect(entries.map((entry) => entry.index)).toEqual(entries.map((_, at) => 2400 - entries.length + at));
    expect(entries.at(-1)?.text).toBe("m11-199");
    expect(await cold.nextIndex()).toBe(2400);
    expect((await cold.read(2398, 2)).entries.map((entry) => entry.index)).toEqual([2399]);
  });
});
});

describe("P-1 tiered transcript retention", () => {
  const assistant = (content: unknown[]) => ({ role: "assistant", content });
  const toolResult = (text: string) => ({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read_file",
    content: [{ type: "text", text }],
    isError: false,
  });

  it("keeps text and thinking blocks whole up to 16,384 and cuts at 16,385", () => {
    for (const size of [4097, 16384]) {
      const [textEntry] = transcriptEntries([userMessage("x".repeat(size))], redact);
      expect(textEntry?.blocks[0]?.text.length).toBe(size);
      expect(textEntry?.blocks[0]?.truncated).toBeUndefined();
      const [thinkingEntry] = transcriptEntries(
        [assistant([{ type: "thinking", thinking: "t".repeat(size) }])],
        redact,
      );
      expect(thinkingEntry?.blocks[0]?.kind).toBe("thinking");
      expect(thinkingEntry?.blocks[0]?.text.length).toBe(size);
      expect(thinkingEntry?.blocks[0]?.truncated).toBeUndefined();
    }
    const [cutText] = transcriptEntries([userMessage("x".repeat(16385))], redact);
    expect(cutText?.blocks[0]?.text.length).toBe(16384);
    expect(cutText?.blocks[0]?.truncated).toBe(true);
    const [cutThinking] = transcriptEntries(
      [assistant([{ type: "thinking", thinking: "t".repeat(16385) }])],
      redact,
    );
    expect(cutThinking?.blocks[0]?.text.length).toBe(16384);
    expect(cutThinking?.blocks[0]?.truncated).toBe(true);
  });

  it("keeps tool calls and tool results at the 4,096 tier even next to long text", () => {
    const argumentsText = JSON.stringify("x".repeat(4095));
    expect(argumentsText.length).toBe(4097);
    const [entry] = transcriptEntries(
      [
        assistant([
          { type: "thinking", thinking: "t".repeat(5000) },
          { type: "text", text: "a".repeat(9000) },
          { type: "toolCall", id: "call-1", name: "read_file", arguments: "x".repeat(4095) },
        ]),
      ],
      redact,
    );
    const blocks = entry?.blocks ?? [];
    expect(blocks.map((block) => block.kind)).toEqual(["thinking", "text", "tool_call"]);
    expect(blocks[0]?.text.length).toBe(5000);
    expect(blocks[0]?.truncated).toBeUndefined();
    expect(blocks[1]?.text.length).toBe(9000);
    expect(blocks[1]?.truncated).toBeUndefined();
    expect(blocks[2]?.text.length).toBe(4096);
    expect(blocks[2]?.text).toBe(argumentsText.slice(0, 4096));
    expect(blocks[2]?.truncated).toBe(true);
    const result = transcriptEntries([toolResult("r".repeat(4097))], redact)[0]?.blocks[0];
    expect(result?.kind).toBe("tool_result");
    expect(result?.text.length).toBe(4096);
    expect(result?.truncated).toBe(true);
  });

  it("redacts a long text or tool output before cutting it at its tier", () => {
    const text = "a".repeat(16380) + "sk-" + "SECRETVALUE0123456789" + "b".repeat(100);
    const [textEntry] = transcriptEntries([userMessage(text)], redact);
    const textBlock = textEntry?.blocks[0];
    expect(textBlock?.text.length).toBe(16384);
    expect(textBlock?.truncated).toBe(true);
    expect(textBlock?.text.includes("SECRETVALUE")).toBe(false);
    expect(textBlock?.text).not.toMatch(/sk-[A-Za-z0-9]/u);

    // The old 4,092 tool sample only exposed "pass" in a raw 4,096 slice.
    const legacy = "x".repeat(4092) + "password=hunter2" + "y".repeat(5000);
    expect(legacy.slice(0, 4096)).toBe("x".repeat(4092) + "pass");

    // These windows expose the complete replacement at the 4,096 boundary.
    const output = "x".repeat(4078) + " password=hunter2" + " ".repeat(5000);
    const toolBlock = transcriptEntries([toolResult(output)], redact)[0]?.blocks[0];
    expect(toolBlock?.text).toBe("x".repeat(4078) + " password=[secret]");
    expect(toolBlock?.text.length).toBe(4096);
    expect(toolBlock?.truncated).toBe(true);
    expect(redact(output).charAt(4096)).toBe(" ");

    const secret = "x".repeat(4091) + "sk-TOOLSAMPLE0123456789" + ".".repeat(100);
    const expected = "x".repeat(4091) + "[key]";
    const skBlock = transcriptEntries([toolResult(secret)], redact)[0]?.blocks[0];
    expect(skBlock?.text).toBe(expected);
    expect(skBlock?.text?.length).toBe(4096);
    expect(skBlock?.truncated).toBe(true);
    expect(redact(secret).charAt(4096)).toBe(".");
    // Truncate-first (even if redacted afterwards) and no redaction both leak "sk-TO".
    for (const leaked of [redact(secret.slice(0, 4096)), secret.slice(0, 4096)]) {
      expect(leaked).toBe("x".repeat(4091) + "sk-TO");
      expect(leaked).not.toBe(expected);
    }
  });

  it("round-trips Chinese mixed blocks through disk and a fresh store unchanged", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const thinking = "思".repeat(9000);
    const answer = "答".repeat(9000);
    store.append([
      assistant([
        { type: "thinking", thinking },
        { type: "text", text: answer },
        { type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "笔记.md" } },
      ]),
      toolResult("结".repeat(5000)),
    ]);
    await store.flush();
    const raw = await readFile(store.filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBe(2);
    for (const line of lines) expect(Buffer.byteLength(line, "utf8")).toBeLessThan(128 * 1024);

    const cold = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const page = await cold.read();
    expect(page.entries.length).toBe(2);
    const blocks = page.entries[0]?.blocks ?? [];
    expect(blocks.map((block) => block.kind)).toEqual(["thinking", "text", "tool_call"]);
    expect(blocks[0]?.text).toBe(thinking);
    expect(blocks[0]?.truncated).toBeUndefined();
    expect(blocks[1]?.text).toBe(answer);
    expect(blocks[1]?.truncated).toBeUndefined();
    expect(blocks[2]?.tool).toBe("read_file");
    expect(blocks[2]?.truncated).toBeUndefined();
    const result = page.entries[1]?.blocks[0];
    expect(result?.kind).toBe("tool_result");
    expect(result?.text).toBe("结".repeat(4096));
    expect(result?.text.length).toBe(4096);
    expect(result?.truncated).toBe(true);
  });

  it("keeps legacy 4,096-character truncation flags on cold read and on append", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    await mkdir(path.dirname(store.filePath), { recursive: true });
    const legacy = [
      {
        index: 0,
        role: "assistant",
        at: "2025-01-01T00:00:00.000Z",
        blocks: [
          { kind: "thinking", text: "思".repeat(4096), truncated: true },
          { kind: "text", text: "文".repeat(4096), truncated: true },
          { kind: "tool_result", text: "r".repeat(4096), tool: "read_file", id: "call-1", truncated: true },
        ],
      },
      {
        index: 1,
        role: "user",
        at: "2025-01-01T00:00:00.000Z",
        blocks: [{ kind: "text", text: "短的旧截断标记", truncated: true }],
      },
    ];
    await writeFile(store.filePath, `${legacy.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
    const cold = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const before = await cold.read();
    expect(before.entries.length).toBe(2);
    expect(before.entries[0]?.blocks.map((block) => block.text.length)).toEqual([4096, 4096, 4096]);
    expect(before.entries[0]?.blocks.every((block) => block.truncated === true)).toBe(true);
    expect(before.entries[1]?.blocks[0]?.text).toBe("短的旧截断标记");
    expect(before.entries[1]?.blocks[0]?.truncated).toBe(true);
    cold.append([userMessage("新".repeat(9000))]);
    await cold.flush();
    const after = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    expect(after.entries.map((entry) => entry.index)).toEqual([0, 1, 2]);
    expect(after.entries[0]?.blocks[0]?.truncated).toBe(true);
    expect(after.entries[2]?.blocks[0]?.text.length).toBe(9000);
    expect(after.entries[2]?.blocks[0]?.truncated).toBeUndefined();
  });

  it("cuts live pages and stored history to the same tiered blocks", async () => {
    const workspaceRoot = workspace();
    const messages = [
      userMessage("问".repeat(9000)),
      assistant([
        { type: "thinking", thinking: "t".repeat(16385) },
        { type: "text", text: "a".repeat(16385) },
        { type: "toolCall", id: "call-1", name: "read_file", arguments: "x".repeat(4095) },
      ]),
      toolResult("r".repeat(5000)),
    ];
    const live = transcriptPage(messages, redact);
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    store.append(messages);
    await store.flush();
    const cold = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    const shape = (page: TranscriptPage) =>
      page.entries.map((entry) => ({
        index: entry.index,
        role: entry.role,
        blocks: entry.blocks.map((block) => ({ kind: block.kind, text: block.text, truncated: block.truncated ?? false })),
      }));
    expect(shape(cold)).toEqual(shape(live));
    expect(live.entries[0]?.blocks[0]?.text.length).toBe(9000);
    expect(live.entries[0]?.blocks[0]?.truncated).toBeUndefined();
    const liveAssistant = live.entries[1]?.blocks ?? [];
    expect(liveAssistant[0]?.text.length).toBe(16384);
    expect(liveAssistant[0]?.truncated).toBe(true);
    expect(liveAssistant[1]?.text.length).toBe(16384);
    expect(liveAssistant[1]?.truncated).toBe(true);
    expect(liveAssistant[2]?.text.length).toBe(4096);
    expect(liveAssistant[2]?.truncated).toBe(true);
    expect(live.entries[2]?.blocks[0]?.text.length).toBe(4096);
    expect(live.entries[2]?.blocks[0]?.truncated).toBe(true);
  });

  it("still caps one entry at 64 blocks and marks the omission as truncated", () => {
    const content = Array.from({ length: 65 }, (_, index) => ({ type: "text", text: `块${index}` }));
    const blocks = transcriptEntries([assistant(content)], redact)[0]?.blocks ?? [];
    expect(blocks.length).toBe(64);
    expect(blocks[0]?.text).toBe("块0");
    expect(blocks[62]?.text).toBe("块62");
    expect(blocks[63]).toEqual({ kind: "text", text: "[extra blocks omitted]", truncated: true });
  });

  it("stores a multi-block entry above the old 32 KiB line limit up to 128 KiB without shortening it", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const content = Array.from({ length: 4 }, () => ({ type: "text", text: "a".repeat(16000) }));
    store.append([assistant(content)]);
    await store.flush();
    const raw = await readFile(store.filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBe(1);
    const bytes = Buffer.byteLength(lines[0] ?? "", "utf8");
    expect(bytes).toBeGreaterThan(32 * 1024);
    expect(bytes).toBeLessThan(128 * 1024);
    const parsed = JSON.parse(lines[0] ?? "{}") as { blocks?: { text: string }[] };
    expect(parsed.blocks?.length).toBe(4);
    expect(parsed.blocks?.some((block) => block.text === "[entry shortened for storage]")).toBe(false);

    const cold = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    const blocks = cold.entries[0]?.blocks ?? [];
    expect(blocks.map((block) => block.text.length)).toEqual([16000, 16000, 16000, 16000]);
    expect(blocks.every((block) => block.truncated === undefined)).toBe(true);
  });

  it("shortens a single JSONL line above 128 KiB explicitly instead of dropping the entry", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    const content = Array.from({ length: 12 }, () => ({ type: "text", text: "b".repeat(16000) }));
    store.append([assistant(content)]);
    await store.flush();
    const raw = await readFile(store.filePath, "utf8");
    const lines = raw.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBe(1);
    expect(Buffer.byteLength(lines[0] ?? "", "utf8")).toBeLessThan(128 * 1024);
    const parsed = JSON.parse(lines[0] ?? "{}") as { blocks?: { kind: string; text: string; truncated?: boolean }[] };
    expect(parsed.blocks?.at(-1)).toEqual({ kind: "text", text: "[entry shortened for storage]", truncated: true });

    const cold = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    const blocks = cold.entries[0]?.blocks ?? [];
    expect(blocks.length).toBe(7);
    expect(blocks.at(-1)?.text).toBe("[entry shortened for storage]");
    expect(blocks.every((block) => block.truncated === true)).toBe(true);
    expect(blocks[0]?.text.length).toBe(480);
  });

  it("skips an overlong stored line on read but accepts one between 32 KiB and 128 KiB", async () => {
    const workspaceRoot = workspace();
    const store = new TranscriptStore(workspaceRoot, "board-a", "alice", redact);
    await mkdir(path.dirname(store.filePath), { recursive: true });
    const at = "2025-01-01T00:00:00.000Z";
    const overlong = JSON.stringify({
      index: 0,
      role: "user",
      at,
      blocks: [{ kind: "text", text: "超".repeat(44000) }],
    });
    const accepted = JSON.stringify({
      index: 1,
      role: "user",
      at,
      blocks: [{ kind: "text", text: "中".repeat(13000) }],
    });
    expect(Buffer.byteLength(overlong, "utf8")).toBeGreaterThanOrEqual(128 * 1024);
    expect(Buffer.byteLength(accepted, "utf8")).toBeGreaterThan(32 * 1024);
    expect(Buffer.byteLength(accepted, "utf8")).toBeLessThan(128 * 1024);
    await writeFile(store.filePath, `${overlong}\n${accepted}\n`, "utf8");
    const cold = await new TranscriptStore(workspaceRoot, "board-a", "alice", redact).read();
    expect(cold.entries.length).toBe(1);
    expect(cold.entries[0]?.index).toBe(1);
    expect(cold.entries[0]?.blocks[0]?.text).toBe("中".repeat(13000));
    expect(cold.entries[0]?.blocks[0]?.truncated).toBeUndefined();
  });
});
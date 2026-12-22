import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import { NATIVE_BINDINGS_FILE_NAME } from "../src/activity.js";
import { TranscriptStore, type TranscriptPage } from "../src/external/transcripts.js";
import * as runtime from "../src/runtime-control.js";
import { resolveRuntimePolicy } from "../src/runtime-policy.js";
import { createSidecarWebBridge, type SidecarWebBridge } from "../src/sidecar-web-bridge.js";
import { TaskBoard } from "../src/task-board.js";
import { validateExternal as sharedValidator } from "../src/tools/shared.js";
import { uiScopeArgs } from "../src/tools/ui-common.js";
import { uiAvatarUploadArgs } from "../src/tools/ui-tools.js";
import { validateExternal } from "../src/tools/validate.js";
import { avatarUploadArgs } from "../src/ui/avatar-upload-schema.js";
import * as recovery from "../src/ui/board-recovery.js";
import { ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS } from "../src/ui/contract.js";
import * as snapshots from "../src/ui/snapshot.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const identity = (text: string): string => text;
const stamp = "2025-02-01T00:00:00.000Z";
const roots: string[] = [];
const bridges: SidecarWebBridge[] = [];

async function fixture(stateDir = ".agent-team") {
  const top = await fs.mkdtemp(join(tmpdir(), "bridge-batch3-"));
  roots.push(top);
  const workspace = await fs.realpath(top);
  const home = join(workspace, "home");
  const brainDir = join(home, "brain");
  await fs.mkdir(home);
  const env = { AGENT_TEAM_WORKSPACE_ROOT: workspace };
  const bridge = createSidecarWebBridge({ home, env, brainDir, stateDir });
  bridges.push(bridge);
  return { workspace, home, brainDir, env, bridge };
}

async function write(path: string, body: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, body, { mode: 0o600 });
}

const line = (index: number, text: string): string => JSON.stringify({
  index, role: "user", at: stamp, blocks: [{ kind: "text", text }],
}) + "\n";

const entryTexts = (result: Record<string, unknown> | TranscriptPage): string[] =>
  (result.entries as TranscriptPage["entries"]).map((entry) => entry.blocks[0]!.text);

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

afterEach(async () => {
  try {
    await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5 })));
  }
});

describe("Sidecar Web bridge Batch 3", () => {
  it("bundles without MCP SDK or UI tool dispatch modules", async () => {
    const result = await build({
      absWorkingDir: repo, entryPoints: ["mcp-server/src/sidecar-web-bridge.ts"],
      outfile: "web-bridge.cjs", bundle: true, platform: "node", target: "node22", format: "cjs", write: false, metafile: true,
    });
    const inputs = Object.keys(result.metafile.inputs).map((path) => path.replaceAll("\\", "/"));
    expect(inputs.filter((path) => /(?:^|\/)tools\/(?:ui-tools|ui-controls|ui-common|shared)\.ts$/u.test(path)
      || /(?:^|\/)node_modules\/@modelcontextprotocol\/sdk(?:\/|$)/u.test(path))).toEqual([]);
    expect(inputs).toEqual(expect.arrayContaining([
      "mcp-server/src/tools/validate.ts", "mcp-server/src/ui/avatar-upload-schema.ts",
    ]));
    console.info(`[Sidecar bundle] ${result.outputFiles[0]!.contents.byteLength} bytes, ${inputs.length} inputs`);
  });

  it("retains the MCP upload export and validates the same strict payload in Sidecar", async () => {
    const { workspace, bridge } = await fixture();
    const png = (await fs.readFile(join(repo, "mcp-server/src/assets/avatar-packs/chibi-doll/kimi.png"))).toString("base64");
    const upload = {
      pack_id: "test-pack", avatar_key: "test-avatar", label: "Fixture avatar", accent: "#aa9911",
      display_mode: "portrait", rendering: "smooth", png,
    };
    // Independent copy of the pre-extraction MCP descriptor, including required
    // token, scope default, PNG bounds and nested strict-state sheet fields.
    const legacyPng = z.string().min(4).max(AVATAR_PACK_LIMITS.pngBase64Chars).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
    const legacy = uiScopeArgs.extend({
      pack_id: z.string().regex(AVATAR_PACK_ID_PATTERN), pack_name: z.string().min(1).max(128).optional(),
      avatar_key: z.string().regex(AVATAR_KEY_PATTERN), label: z.string().min(1).max(128),
      accent: z.string().regex(/^#[0-9a-f]{6}$/iu), display_mode: z.enum(["portrait", "sprite"]),
      rendering: z.enum(["smooth", "pixelated"]), png: legacyPng, pixelate: z.boolean().optional(),
      sprites: z.partialRecord(z.enum(ACTIVITY_STATES), z.strictObject({
        png: legacyPng, frames: z.int().min(2).max(16), fps: z.number().min(1).max(30),
      })).optional(),
    });
    expect(sharedValidator).toBe(validateExternal);
    expect(z.toJSONSchema(uiAvatarUploadArgs, { io: "input" })).toStrictEqual(z.toJSONSchema(legacy, { io: "input" }));
    expect(uiAvatarUploadArgs.safeParse(upload).success).toBe(false);
    expect(uiAvatarUploadArgs.parse({ ...upload, view_token: "v".repeat(43) })).toEqual({
      ...upload, scope: "global", view_token: "v".repeat(43),
    });
    expect(avatarUploadArgs.parse(upload)).toEqual({ ...upload, scope: "global" });
    const args = { ...upload, workspace_root: workspace, board_id: "fixture", view_token: "unused", scope: "workspace" };
    await expect(bridge.handleTool("team_ui_avatar_upload", args)).resolves.toMatchObject({ ok: true });
    await expect(bridge.handleTool("team_ui_avatar_pack_get", {
      workspace_root: workspace, pack_id: upload.pack_id, pack_scope: "workspace",
    })).resolves.toMatchObject({ avatars: { [upload.avatar_key]: { label: upload.label, accent: upload.accent } } });
    for (const bad of [{ unexpected: true }, { accent: "red" }, { png: "a!b=" },
      { sprites: { not_a_state: { png, frames: 2, fps: 10 } } },
      { sprites: { thinking: { png, frames: 1, fps: 10 } } },
      { sprites: { thinking: { png, frames: 2, fps: 10, spare: true } } }]) {
      expect(legacy.omit({ view_token: true }).safeParse({ ...upload, ...bad }).success).toBe(false);
      await expect(bridge.handleTool("team_ui_avatar_upload", { ...args, ...bad })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    }
  });

  it("hashes the cached prefix and reads only the appended tail, then applies rotated model and Web credentials to every page", async () => {
    const { workspace, home, bridge } = await fixture(".scratch");
    const config = join(home, ".gemini", "config", "agent-team");
    // Deliberate test markers without a recognizable credential shape. Only the
    // explicit config makes them redactable, even in an unchanged transcript.
    const modelMarker = ["model", "rotation", "fixture"].join(" ");
    const webMarker = ["web", "rotation", "fixture"].join(" ");
    const configure = async (model: string, web: string) => {
      await write(join(config, "models.json"), JSON.stringify({ models: { fixture: {
        protocol: "openai-completions", baseUrl: "https://model.example.test/v1", modelId: "fixture-model", apiKey: model,
      } } }));
      await write(join(config, "web-tools.json"), JSON.stringify({ search: [{
        kind: "search", id: "fixture", displayName: "Fixture search", endpoint: "https://search.example.test/find",
        method: "POST", authType: "bearer", resultsPath: "results", apiKey: web,
      }] }));
    };
    await configure(modelMarker.replace("rotation", "previous"), webMarker.replace("rotation", "previous"));
    const args = { workspace_root: workspace, board_id: "fixture", member_id: "ext:reader" };
    const store = new TranscriptStore(workspace, args.board_id, args.member_id, identity, ".scratch");
    const prefix = "z".repeat(16 * 1024 - "[redacted]".length);
    const seed = Array.from({ length: 350 }, (_, i) => line(i, "base ".repeat(180))).join("") + line(350, prefix + modelMarker);
    const tail = line(351, webMarker);
    await write(store.filePath, seed);
    const opener = await fs.open(store.filePath, "r");
    type PositionalRead = (buffer: Buffer, offset: number, length: number, position: number) =>
      Promise<{ bytesRead: number; buffer: Buffer }>;
    const prototype: { read: PositionalRead } = Object.getPrototypeOf(opener);
    await opener.close();
    const read = prototype.read;
    const fileReads: Array<[position: number, bytes: number]> = [];
    vi.spyOn(prototype, "read").mockImplementation(async function (this: typeof opener, ...params) {
      const result = await read.call(this, ...params);
      fileReads.push([params[3], result.bytesRead]);
      return result;
    });
    const page = (window: Record<string, unknown>) => bridge.handleTool("team_ui_member_transcript", { ...args, ...window });
    const seedBytes = Buffer.byteLength(seed);
    const tailBytes = Buffer.byteLength(tail);
    const [initialText] = entryTexts(await page({ tail: true, limit: 1 }));
    expect(initialText?.length).toBe(16 * 1024);
    expect(initialText?.slice(prefix.length)).toBe(modelMarker.slice(0, "[redacted]".length));
    expect(fileReads).toEqual([[0, seedBytes]]);
    await fs.appendFile(store.filePath, tail);
    fileReads.length = 0;
    expect(entryTexts(await page({ tail: true, limit: 1 }))).toEqual([webMarker]);
    expect(fileReads.length).toBeGreaterThan(2);
    expect(fileReads[0]![0]).toBe(0);
    expect(fileReads.slice(0, -1).reduce((sum, [, bytes]) => sum + bytes, 0)).toBe(seedBytes);
    expect(fileReads.at(-1)).toEqual([seedBytes, tailBytes]);

    const before = await fs.stat(store.filePath, { bigint: true });
    await configure(modelMarker, webMarker);
    for (const window of [{ tail: true }, { after_index: 349 }, { before_index: 352 }]) {
      fileReads.length = 0;
      const current = await page({ ...window, limit: 2 });
      const [modelText, webText] = entryTexts(current);
      expect(modelText?.startsWith(prefix)).toBe(true);
      expect(modelText?.slice(prefix.length)).toBe("[redacted]");
      expect(webText).toBe("[redacted]");
      expect(current).toMatchObject({ first_index: 0, latest_index: 351 });
      expect(fileReads.length).toBeGreaterThan(1);
      expect(fileReads.reduce((sum, [, bytes]) => sum + bytes, 0)).toBe(seedBytes + tailBytes);
      Object.assign((current.entries as TranscriptPage["entries"])[0]!.blocks[0]!, { text: "mutation" });
    }
    const after = await fs.stat(store.filePath, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    console.info(`[Sidecar transcript] verified ${seedBytes} prefix bytes, parsed ${tailBytes} appended bytes; rotation over unchanged transcript verified in 3 page modes`);
  });

  it("uses the default redactor only when no override is passed and never caches returned objects", async () => {
    const { workspace } = await fixture();
    const store = new TranscriptStore(workspace, "fixture", "ext:reader", (text) => text.replaceAll("first", "default"));
    await write(store.filePath, line(0, "first second"));
    const override = (text: string) => text.replaceAll("second", "override");
    const page = await store.read(undefined, undefined, override);
    expect(entryTexts(page)).toEqual(["first override"]);
    Object.assign(page.entries[0]!.blocks[0]!, { text: "mutation" });
    expect(entryTexts(await store.readTail())).toEqual(["default second"]);
    expect(entryTexts(await store.readBefore(1, undefined, override))).toEqual(["first override"]);
  });

  it("bounds transcript stores at 32, refreshes hits, and clears them on close", async () => {
    const { workspace, bridge } = await fixture();
    const read = vi.spyOn(TranscriptStore.prototype, "readTail");
    const request = (member: number, root = workspace) => bridge.handleTool("team_ui_member_transcript", {
      workspace_root: root, board_id: "fixture", member_id: `ext:reader-${member}`, tail: true,
    });
    for (let member = 0; member < 32; member += 1) await request(member);
    const [first, second] = read.mock.contexts;
    await request(0, process.platform === "win32" ? workspace.toUpperCase() : workspace);
    expect(read.mock.contexts.at(-1)).toBe(first);
    await request(32);
    await request(1);
    expect(read.mock.contexts.at(-1)).not.toBe(second);
    await bridge.close();
    await request(0);
    expect(read.mock.contexts.at(-1)).not.toBe(first);
  });

  it("evicts true LRU boards without closing a borrowed journal and drains pending closes", async () => {
    const { workspace, bridge } = await fixture();
    const borrower = gate();
    const evictedClose = gate();
    const started: string[] = [];
    const finished: string[] = [];
    const close = TaskBoard.prototype.close;
    vi.spyOn(TaskBoard.prototype, "close").mockImplementation(async function (this: TaskBoard) {
      started.push(this.boardId);
      if (this.boardId === "b-2") await evictedClose.promise;
      await close.call(this);
      finished.push(this.boardId);
      if (this.boardId === "b-2") throw new Error("simulated advisory close failure");
    });
    const readPage = snapshots.readTaskListPage;
    vi.spyOn(snapshots, "readTaskListPage").mockImplementation(async (board, args, env) => {
      if (board.boardId === "b-1") await borrower.promise;
      return readPage(board, args, env);
    });
    const transcript = (i: number) => bridge.handleTool("team_ui_member_transcript", {
      workspace_root: workspace, board_id: `b-${i}`, member_id: "ext:reader", tail: true,
    });
    // Deliberately let the first board request perform a real journal read only
    // after cache eviction. A premature close would mask the expected error.
    const active = bridge.handleTool("team_ui_get_snapshot", {
      workspace_root: workspace, board_id: "b-1", task_list: { id: "task-1", revision: 1, field: "write_scopes", offset: 0 },
    });
    const activeResult = active.catch((error: unknown) => error);
    try {
      await transcript(0);
      for (let i = 2; i < 64; i += 1) await transcript(i);
      await transcript(0);
      await transcript(64);
      expect(started).toEqual([]);
      await transcript(65);
      expect(started).toEqual(["b-2"]);
      let closed = false;
      const shutdown = bridge.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);
      expect(started).toEqual(["b-2"]);
      borrower.release();
      expect(await activeResult).toMatchObject({ code: "TEAM_TASK_NOT_FOUND" });
      expect(started).toContain("b-1");
      expect(closed).toBe(false);
      expect(finished).not.toContain("b-2");
      evictedClose.release();
      await shutdown;
      expect(started).toHaveLength(66);
      expect(new Set(started)).toEqual(new Set(Array.from({ length: 66 }, (_, i) => `b-${i}`)));
      expect(finished).toHaveLength(66);
      await bridge.close();
      expect(started).toHaveLength(66);
    } finally {
      borrower.release();
      evictedClose.release();
      await activeResult;
    }
  });

  it("starts all four snapshot branches before any is released and preserves archive/native/runtime output", async () => {
    const { workspace, home, brainDir, env, bridge } = await fixture();
    const boardId = "fixture";
    const board = new TaskBoard({ workspaceRoot: workspace, boardId });
    const built = await snapshots.buildUiSnapshot(board, env).finally(() => board.close());
    const release = gate();
    const entered = new Set<string>();
    const enter = async (branch: string) => { entered.add(branch); await release.promise; };
    const archivedAt = "2025-01-02T03:04:05.000Z";
    const conversation = "3f1c2b9e-7d4a-4c61-9b2e-5a6f70819243";
    const memberId = "native:fixture";
    const bindings = join(workspace, ".agent-team", NATIVE_BINDINGS_FILE_NAME);
    await write(bindings, JSON.stringify({ bindings: [{ board_id: boardId, member_id: memberId, conversation_id: conversation }] }));
    await write(join(brainDir, conversation, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ role: "user", text: "Native fixture", at: stamp }) + "\n");
    vi.spyOn(snapshots, "buildUiSnapshot").mockImplementation(async () => { await enter("snapshot"); return structuredClone(built); });
    const archive = vi.spyOn(recovery, "isBoardArchived")
      .mockImplementation(async () => { await enter("archive"); return { archived: true, archivedAt }; });
    const runtimeProbe = vi.spyOn(runtime, "probeRuntimeBoardMembers")
      .mockImplementation(async () => { await enter("runtime"); return { connected: true, members: [] }; });
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
      if (args[0] === bindings) await enter("native");
      return lstat(...args);
    }) as typeof lstat);
    syncBuiltinESMExports();
    const args = { workspace_root: workspace, board_id: boardId };
    const pending = bridge.handleTool("team_ui_get_snapshot", args);
    const settled = pending.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(entered).toEqual(new Set(["snapshot", "archive", "native", "runtime"])));
      release.release();
      const result = await pending;
      expect(result).toEqual({
        ...built, archived: true, archived_at: archivedAt, runtime_connected: true,
        continue_turn_increment: resolveRuntimePolicy({ workspaceRoot: workspace, home }).continueTurnIncrement,
        native_activity: [{ member_id: memberId, conversation_id: conversation, role: "worker", available: true,
          updated_at: expect.any(String), entries: [{ kind: "user", text: "Native fixture", at: stamp }] }],
      });
      archive.mockRejectedValueOnce(new Error("marker unavailable"));
      const { archived_at: _archivedAt, ...withoutArchiveTime } = result;
      await expect(bridge.handleTool("team_ui_get_snapshot", args)).resolves.toEqual({ ...withoutArchiveTime, archived: false });
      const failure = new Error("runtime probe failed");
      runtimeProbe.mockRejectedValueOnce(failure);
      await expect(bridge.handleTool("team_ui_get_snapshot", args)).rejects.toBe(failure);
      const snapshotFailure = new Error("board snapshot failed");
      vi.mocked(snapshots.buildUiSnapshot).mockRejectedValueOnce(snapshotFailure);
      runtimeProbe.mockRejectedValueOnce(failure);
      await expect(bridge.handleTool("team_ui_get_snapshot", args)).rejects.toBe(snapshotFailure);
    } finally {
      release.release();
      await settled;
    }
  });
});

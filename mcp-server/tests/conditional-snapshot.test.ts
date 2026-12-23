import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_FILE_NAME, NATIVE_BINDINGS_FILE_NAME, bindNativeMember, recordActivityMessage, updateBoardActivity } from "../src/activity.js";
import { TaskBoard } from "../src/task-board.js";
import { EXECUTION_SCHEMA, EXECUTION_TTL_MS, executionDirectory, writeExecutionSnapshot } from "../src/external/execution-registry.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiTools } from "../src/tools/ui-tools.js";
import { BOARD_ARCHIVE_FILE, archiveBoard } from "../src/ui/board-recovery.js";
import { rememberActiveWorkspace } from "../src/ui/active-workspace.js";
import { SnapshotPolling } from "../ui/snapshot-poll.js";
const reader = "../ui/snapshot-reader.js";
const { readSnapshotUnchanged } = await import(reader) as { readSnapshotUnchanged(value: object, since: string): unknown };

const signal = new AbortController().signal;
const viewTtl = 30 * 60_000;
const clock = () => vi.spyOn(Date, "now").mockReturnValue(Date.now());
let home: string;
let root: string;
let board: TaskBoard;
let env: NodeJS.ProcessEnv;
let host = true;
let runtime: ToolContext["currentRuntime"];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "conditional-snapshot-"));
  const workspaceRoot = join(root, "workspace");
  home = join(root, "home");
  await Promise.all([mkdir(workspaceRoot), mkdir(home)]);
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, home);
  vi.stubEnv("AGENT_TEAM_WORKSPACE_ROOT", workspaceRoot);
  env = {};
  host = true;
  runtime = undefined;
  board = new TaskBoard({ workspaceRoot, boardId: "fixture" });
  await board.initializeForOpen();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await board.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
});

function api() {
  const context = {
    stateDir: ".agent-team", providerEnv: env,
    server: { getClientCapabilities: () => host ? { extensions: { "io.modelcontextprotocol/ui": {} } } : undefined },
    boardFor: async () => board,
    appWorkspace: (path: string) => path, hostRoots: async () => ({ kind: "rootless" }),
    assertActive: (request: AbortSignal) => request.throwIfAborted(),
    get currentRuntime() { return runtime; },
  } as unknown as ToolContext;
  const { dispatchUiTool } = registerUiTools(context);
  const bound = { workspace_root: board.workspaceRoot, board_id: board.boardId };
  const open = async () => (await dispatchUiTool("team_ui_open", bound, signal))._meta?.view_token as string;
  const get = async (token?: string, since?: unknown): Promise<Record<string, unknown>> => {
    const result = await dispatchUiTool("team_ui_get_snapshot", {
      ...(token === undefined ? bound : { view_token: token }), ...(since === undefined ? {} : { since_version: since }),
    }, signal);
    const text = result.content[0];
    return result.structuredContent ?? JSON.parse(text?.type === "text" ? text.text : "{}");
  };
  return { open, get };
}

function version(snapshot: Record<string, unknown>): string {
  expect(snapshot.version).toMatch(/^[A-Za-z0-9_-]+$/u);
  return snapshot.version as string;
}

const activityPath = () => join(board.stateDir, board.boardId, ACTIVITY_FILE_NAME);
const bindNative = () => bindNativeMember(board, { memberId: "native-worker", role: "worker",
  conversationId: "00000000-0000-4000-8000-000000000097" });

describe("conditional MCP App snapshot", () => {
  it("renews the authenticated view before a hit, skips projection, and never shares versions across views", async () => {
    const { open, get } = api();
    const token = await open();
    const t = clock();
    const now = Date.now();
    const spy = vi.spyOn(board, "readSnapshot");
    const old = version(await get(token));
    t.mockReturnValue(now + viewTtl - 1000);
    expect(await get(token, old)).toEqual({ unchanged: true, version: old, nextRefreshMs: 5_000 });
    t.mockReturnValue(now + viewTtl + 1000);
    expect(await get(token, old)).toEqual({ unchanged: true, version: old, nextRefreshMs: 5_000 });
    expect(spy).toHaveBeenCalledTimes(1);
    const other = await open();
    expect(await get(other, old)).toMatchObject({ board_id: board.boardId, tasks: [] });
    await expect(get("A".repeat(43), old)).rejects.toMatchObject({ code: "TEAM_UI_VIEW_EXPIRED" });
    t.mockReturnValue(now + viewTtl * 2 + 1001);
    await expect(get(token, old)).rejects.toMatchObject({ code: "TEAM_UI_VIEW_EXPIRED" });
  });

  it("keeps legacy and unbound reads full and rejects invalid conditional schema", async () => {
    const { open, get } = api();
    const token = await open();
    const first = await get(token);
    const old = version(first);
    expect(await get(token)).toMatchObject({ board_id: board.boardId, tasks: [] });
    await expect(get(token, "")).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    host = false;
    expect(await get()).not.toHaveProperty("version");
    expect(await get(undefined, old)).toMatchObject({ board_id: board.boardId, tasks: [] });
    await expect(get(token, old)).rejects.toMatchObject({ code: "TEAM_UI_VIEW_EXPIRED" });
  });

  it("invalidates durable task, activity, native binding, archive, and runtime policy changes", async () => {
    const { open, get } = api();
    const token = await open();
    let since = version(await get(token));
    const changed = async () => {
      const reply = await get(token, since);
      expect(reply).not.toHaveProperty("unchanged");
      const next = version(reply);
      expect(next).not.toBe(since);
      since = next;
      expect(await get(token, since)).toEqual({ unchanged: true, version: since, nextRefreshMs: 5_000 });
      return reply;
    };
    const peer = new TaskBoard({ workspaceRoot: board.workspaceRoot, boardId: board.boardId });
    try { await peer.createTask({ subject: "New task", description: "From another projection" }); }
    finally { await peer.close(); }
    expect(await changed()).toMatchObject({ tasks: [expect.objectContaining({ subject: "New task" })] });
    await bindNative();
    expect(await changed()).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ id: "native-worker" })]) });
    const bindings = join(board.stateDir, NATIVE_BINDINGS_FILE_NAME);
    const bytes = await readFile(bindings, "utf8");
    const newId = "00000000-0000-4000-8000-000000000098";
    await writeFile(bindings, bytes.replace("00000000-0000-4000-8000-000000000097", newId));
    expect(await changed()).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ conversation_id: newId })]) });
    await archiveBoard(board.workspaceRoot, board.stateDir, board.boardId, true);
    expect(await changed()).toMatchObject({ archived: true });
    await writeFile(join(board.stateDir, "runtime-policy.json"), JSON.stringify({ continueTurnIncrement: 51 }));
    expect(await changed()).toMatchObject({ continue_turn_increment: 51 });
    await writeFile(join(board.stateDir, board.boardId, BOARD_ARCHIVE_FILE), "{");
    expect(await get(token, since)).not.toHaveProperty("unchanged");
    await writeFile(activityPath(), "{");
    expect(await get(token, since)).not.toHaveProperty("version");
  });

  it("does not issue a reusable version when a peer appends after the projection read", async () => {
    const { open, get } = api();
    const token = await open();
    const old = version(await get(token));
    const peer = new TaskBoard({ workspaceRoot: board.workspaceRoot, boardId: board.boardId });
    try {
      const readProjection = board.readSnapshot.bind(board);
      const interleaved = vi.spyOn(board, "readSnapshot").mockImplementationOnce(async () => {
        const projection = await readProjection();
        // The first revision read and real projection read have completed, but
        // the final revision fence cannot run until this callback returns.
        await peer.createTask({ subject: "Peer append", description: "Written before the final revision fence" });
        return projection;
      });
      const raced = await get(token); // Request a full read even though the last version was valid.
      expect(interleaved).toHaveBeenCalledOnce();
      expect(raced).toMatchObject({ tasks: [] });
      expect(raced).not.toHaveProperty("version");
      expect(raced).not.toHaveProperty("unchanged");

      const fresh = await get(token, old);
      expect(fresh).toMatchObject({ tasks: [expect.objectContaining({ subject: "Peer append" })] });
      expect(fresh).not.toHaveProperty("unchanged");
      const next = version(fresh);
      expect(next).not.toBe(old);
      expect(await get(token, next)).toEqual({ unchanged: true, version: next, nextRefreshMs: 5_000 });
    } finally { await peer.close(); }
  });

  it("rechecks the redaction rules on the same bytes after model ENV, Web config, and parse failure", async () => {
    const { open, get } = api();
    const token = await open();
    const secret = "literal-key-present-in-history";
    const second = "second-fixture-credential";
    const config = join(home, ".gemini", "config", "agent-team");
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "models.json"), JSON.stringify({ models: { worker: {
      protocol: "openai-completions", baseUrl: "https://example.test/v1", modelId: "worker", apiKeyEnv: "WORKER_TEST_KEY",
    } } }));
    env.WORKER_TEST_KEY = "placeholder-credential";
    await board.createTask({ subject: "Inspect " + secret + " and " + second, description: "Work" });
    const full = await get(token);
    expect(JSON.stringify(full)).toContain(secret);
    env.WORKER_TEST_KEY = secret;
    const redacted = await get(token, version(full));
    expect(JSON.stringify(redacted)).not.toContain(secret);
    await writeFile(join(config, "web-tools.json"), JSON.stringify({ search: [{ kind: "search", id: "fixture",
      displayName: "Fixture search", endpoint: "https://search.example.test/find", method: "POST",
      authType: "bearer", resultsPath: "results", apiKey: second }] }));
    const web = await get(token, version(redacted));
    expect(web).not.toHaveProperty("unchanged");
    expect(JSON.stringify(web)).not.toContain(second);
    version(web);
    await writeFile(join(config, "models.json"), "{");
    expect(await get(token, web.version)).not.toHaveProperty("version");
  });

  it("never takes the fast path with a live runtime, a held review, or a changed rootless workspace", async () => {
    const { open, get } = api();
    const token = await open();
    const first = version(await get(token));
    runtime = Promise.resolve({ status: async () => ({ members: [] }) }) as unknown as ToolContext["currentRuntime"];
    expect(await get(token, first)).toMatchObject({ runtime_connected: true });
    expect(await get(token, first)).not.toHaveProperty("version");
    runtime = undefined;
    const fresh = version(await get(token));
    vi.stubEnv("AGENT_TEAM_WORKSPACE_ROOT", undefined);
    const other = join(root, "other");
    await mkdir(other);
    await rememberActiveWorkspace(other, { home });
    expect(await get(token, fresh)).toMatchObject({ workspace_changed: true });
    vi.stubEnv("AGENT_TEAM_WORKSPACE_ROOT", board.workspaceRoot);
    const reviewable = await board.createTask({ subject: "Review", description: "Work", reviewModel: "reviewer" });
    const claimed = await board.updateTask({ taskId: reviewable.id, expectedRevision: reviewable.revision, action: "claim", caller: "author", callerRole: "member" });
    const held = await board.updateTask({ taskId: claimed.id, expectedRevision: claimed.revision, action: "complete", caller: "author", callerRole: "member" });
    const pending = await get(token, fresh);
    expect(pending).not.toHaveProperty("version");
    expect(pending).toMatchObject({ tasks: [expect.objectContaining({ review_status: "in_review", review_eligibility: "unknown" })] });
    const t = clock();
    const now = Date.now();
    const at = new Date(now).toISOString();
    await writeExecutionSnapshot(executionDirectory(join(board.stateDir, board.boardId)), {
      schema: EXECUTION_SCHEMA, board_key: "fixture", board_id: board.boardId, workspace_root: board.workspaceRoot,
      state_root: board.stateDir, member_id: "ext:reviewer", instance_id: "peer-reviewer", pid: process.pid,
      generation: now, status: "running", started_at: at, heartbeat_at: at, workspace_mode: "inherit",
      review_task_id: held.id, review_task_revision: held.revision,
    });
    expect(await get(token, fresh)).toMatchObject({ tasks: [expect.objectContaining({ review_eligibility: "active" })] });
    t.mockReturnValue(now + EXECUTION_TTL_MS + 1);
    expect(await get(token, fresh)).toMatchObject({ tasks: [expect.objectContaining({ review_eligibility: "unknown" })] });
  });

  it.each([
    ["completion", 4_000, "completed"],
    ["native staleness", 300_001, "coding"],
  ] as const)("forces a full snapshot near %s and refreshes exactly at the activity deadline", async (_, boundary, state) => {
    const { open, get } = api();
    const token = await open();
    const t = clock();
    const start = Date.now();
    const at = new Date(start).toISOString();
    await updateBoardActivity(board, doc => { doc.members.push({ member_id: "native:worker", label: "Worker", kind: "native", role: "worker",
      state, state_at: at, updated_at: at, logs: [] }); });
    const full = await get(token);
    expect(full.nextRefreshMs).toBe(Math.min(boundary, 5_000));
    const since = version(full);
    t.mockReturnValue(start + boundary - 2000);
    expect(await get(token, since)).toEqual({ unchanged: true, version: since, nextRefreshMs: 2000 });
    t.mockReturnValue(start + boundary - 350);
    const imminent = await get(token, since);
    expect(imminent).not.toHaveProperty("unchanged");
    expect(imminent.nextRefreshMs).toBe(350);
    t.mockReturnValue(start + boundary);
    expect(await get(token, imminent.version)).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ id: "native:worker", state: "idle" })]) });
  });

  it("finds journal-only completion windows, including approved plan highlights", async () => {
    const { open, get } = api();
    const token = await open();
    const draft = await board.proposePlan({ tasks: [{ key: "A", subject: "Task", description: "Work" }] });
    await board.decidePlan({ expectedRevision: draft.revision, decision: "approve", caller: "lead", callerRole: "lead" });
    const approvedAt = Date.parse((await board.readSnapshot()).updated_at!);
    vi.useFakeTimers({ toFake: ["Date"] }); // Keep journal I/O timers real.
    try {
      vi.setSystemTime(approvedAt + 3900);
      const approved = await get(token);
      expect(approved).toMatchObject({ nextRefreshMs: 101, nodes: expect.arrayContaining([expect.objectContaining({ id: "lead", state: "completed" })]) });
      vi.setSystemTime(approvedAt + 4001);
      expect(await get(token, approved.version)).not.toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ id: "lead", state: "completed" })]) });
      // Stamp claim and completion at the same instant after the plan highlight expires.
      const task = (await board.readSnapshot()).tasks[0]!;
      const claimed = await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "lead", callerRole: "lead" });
      await board.updateTask({ taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "lead", callerRole: "lead" });
      const completedAt = Date.parse((await board.readSnapshot()).tasks[0]!.updated_at);
      vi.setSystemTime(completedAt + 3950);
      expect(await get(token)).toMatchObject({ nextRefreshMs: 51 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reprojects the final visible message edge after its inclusive five-second window", async () => {
    const { open, get } = api();
    const token = await open();
    await bindNative();
    const t = clock();
    const start = Date.now();
    await recordActivityMessage(board, { from: "lead", to: "native-worker", at: new Date(start).toISOString() });
    const full = await get(token);
    expect(full).toMatchObject({ edges: expect.arrayContaining([expect.objectContaining({ kind: "message" })]), nextRefreshMs: 5_000 });
    t.mockReturnValue(start + 4900);
    const imminent = await get(token, version(full));
    expect(imminent).not.toHaveProperty("unchanged");
    expect(imminent.nextRefreshMs).toBe(101);
    t.mockReturnValue(start + 5001);
    expect(await get(token, imminent.version)).not.toMatchObject({ edges: expect.arrayContaining([expect.objectContaining({ kind: "message" })]) });
  });
});

describe("snapshot poll policy", () => {
  it("tops out at 5s and restarts at 800ms after change, interaction or reset", () => {
    const poll = new SnapshotPolling();
    expect(poll.version).toBeUndefined();
    expect(poll.delay(0)).toBe(800);
    const reply = { version: "v1", nextRefreshMs: 5_000 };
    poll.success(reply, 0);
    expect(poll.delay(0)).toBe(800);
    for (const delay of [1600, 3200, 5000, 5000]) {
      poll.success({ ...reply, unchanged: true }, 0);
      expect(poll.delay(0)).toBe(delay);
    }
    poll.activate();
    expect(poll.delay(0)).toBe(800);
    poll.success({ ...reply, unchanged: true }, 0);
    expect(poll.delay(0)).toBe(800);
    poll.success({ version: "v2", nextRefreshMs: 5_000 }, 0);
    expect(poll.delay(0)).toBe(800);
    poll.failure();
    expect(poll.version).toBeUndefined();
    poll.reset();
    expect(poll.delay(0)).toBe(800);
  });

  it("discards even a near-future success deadline when the version is lost", () => {
    const poll = new SnapshotPolling();
    poll.success({ version: "v1", nextRefreshMs: 250 }, 1_000);
    expect(poll.delay(1_200)).toBe(50);
    poll.failure();
    expect(poll.version).toBeUndefined();
    expect(poll.delay(1_200)).toBe(1_200);
    expect(poll.delay(1_251)).toBe(1_200);
  });

  it.each([{}, { version: "v1" }, { nextRefreshMs: 200 }, { version: "v2", nextRefreshMs: 5 },
    { version: "v1", nextRefreshMs: -1 }, { version: "v1", nextRefreshMs: 5001 }])("rejects malformed conditional replies (%j)", fields => {
    expect(readSnapshotUnchanged({ unchanged: true, ...fields }, "v1")).toBeUndefined();
    expect(readSnapshotUnchanged({ unchanged: true, version: "v1", nextRefreshMs: 2 }, "v1"))
      .toEqual({ unchanged: true, version: "v1", nextRefreshMs: 2 });
  });
});

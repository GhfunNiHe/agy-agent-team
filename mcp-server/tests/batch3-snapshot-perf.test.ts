import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as activity from "../src/activity.js";
import { ACTIVITY_FILE_NAME, NATIVE_BINDINGS_FILE_NAME } from "../src/activity.js";
import * as modelConfig from "../src/external/config.js";
import { conservativeRedact as sharedConservativeRedact } from "../src/external/redaction-shapes.js";
import * as webConfig from "../src/external/web-config.js";
import { TaskBoard } from "../src/task-board.js";
import { TeamError, type TaskBoardSnapshot } from "../src/types.js";
import { buildUiSnapshot, conservativeRedact } from "../src/ui/snapshot.js";

afterEach(() => vi.restoreAllMocks());

const boardId = "snapshot-perf";
const at = "2026-01-02T03:04:05.000Z";
const later = "2026-01-02T03:04:06.000Z";
const conversation = "3f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b";
const budget = 600 * 1024;
const workerId = (index: number) => `native:worker-${String(index).padStart(2, "0")}`;

function rawTask(index: number) {
  return {
    id: `task-${index + 1}`, revision: 2, status: "in_progress", owner: workerId(index % 63),
    subject: `Task ${index + 1} · 校验🙂`, updated_at: at, ready: false,
    blocked_by: index === 0 ? [] : ["task-1"], write_scopes: [`src/module-${index}/file.ts`],
    write_scope_overlaps: [], author_output: "# Evidence\n\n  - \"demo\"\\case\t\ud800 end",
  };
}

function fixture(tasks: object[], fields: Partial<TaskBoardSnapshot> = {}) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agy-snapshot-perf-"));
  const board = new TaskBoard({ workspaceRoot, boardId });
  onTestFinished(async () => {
    await board.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  const read = vi.spyOn(board, "readSnapshot").mockResolvedValue({
    board_id: boardId, tasks: tasks as TaskBoardSnapshot["tasks"], events: [], plan: null, updated_at: at, ...fields,
  });
  const boardDir = join(board.stateDir, boardId);
  mkdirSync(boardDir, { recursive: true });
  return { board, boardDir, read };
}

function standardBoard() {
  const tasks = Array.from({ length: 256 }, (_, i) => rawTask(i));
  const { board, boardDir } = fixture(tasks.slice().reverse());
  writeFileSync(join(boardDir, ACTIVITY_FILE_NAME), JSON.stringify({
    version: 1, board_id: boardId, updated_at: later, messages: [],
    members: Array.from({ length: 63 }, (_, i) => ({
      member_id: workerId(i), kind: "native", role: "worker", label: `Worker ${i}`,
      state: "idle", state_at: at, updated_at: at, created_at: at,
      logs: [{ at, state: "coding", label: `Working on module ${i}` }],
    })).reverse(),
  }));
  writeFileSync(join(board.stateDir, NATIVE_BINDINGS_FILE_NAME), JSON.stringify({ bindings: [
    { member_id: workerId(0), role: "worker", conversation_id: conversation, board_id: boardId },
    { member_id: "lead", role: "lead", conversation_id: "7c2b3d4e-5f60-4a1b-9c2d-3e4f5a6b7c8d", board_id: boardId },
  ] }));
  return { board, tasks };
}

it("projects every field of a 256-task, 64-node board in deterministic order", async () => {
  const { board, tasks } = standardBoard();
  const workers = Array.from({ length: 63 }, (_, i) => {
    const id = workerId(i);
    return {
      id, label: `Worker ${i}`, kind: "native", state: "idle", avatar_key: "default",
      task_ids: tasks.filter(task => task.owner === id).map(task => task.id),
      logs: [{ at, state: "coding", label: `Working on module ${i}` }],
      can_message: false, can_kill: false, native_role: "worker", created_at: at, updated_at: at,
      ...(i === 0 ? { conversation_id: conversation } : {}),
    };
  });
  const stringify = vi.spyOn(JSON, "stringify");
  const snapshot = await buildUiSnapshot(board, {});
  const countedSnapshotSections = stringify.mock.calls.some(([value]) => value === snapshot.tasks || value === snapshot.nodes || value === snapshot);
  stringify.mockRestore();
  expect(countedSnapshotSections).toBe(false);
  expect(snapshot).toStrictEqual({
    board_id: boardId, task_count: 256, updatedAt: later,
    nodes: [{ id: "lead", label: "Team Lead", kind: "lead", state: "idle", avatar_key: "default", task_ids: [],
      logs: [], can_message: false, can_kill: false }, ...workers],
    edges: workers.map(({ id }) => ({ id: `team:lead:${id}`, from: "lead", to: id, kind: "team" })),
    tasks: tasks.map(({ id, subject, status, revision, owner, ready, blocked_by, write_scopes, author_output }) => ({
      id, subject, status, revision, owner, ready, blocked_by, write_scopes,
      review_eligibility: "not_required", has_overlap: false, output: author_output,
    })),
    events: workers.map(({ id, logs: [log] }) => ({
      id: `log:${id}:${at}:0`, at, label: log!.label, task_id: undefined, member_id: id, kind: undefined,
    })),
    totals: { total_tokens: 0, share_basis: "tokens" },
    all_completed: false, interrupted_count: 0, blocked_verify_count: 0, blocked_budget_count: 0,
  });
  expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThanOrEqual(budget);
});

it("measures 256-task snapshot construction after warmup without a flaky time threshold", async () => {
  const { board } = standardBoard();
  for (let i = 0; i < 10; i++) await buildUiSnapshot(board, {});
  const samples: number[] = [];
  let snapshot;
  for (let i = 0; i < 50; i++) {
    const start = performance.now();
    snapshot = await buildUiSnapshot(board, {});
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  expect(snapshot?.tasks).toHaveLength(256);
  expect(snapshot?.nodes).toHaveLength(64);
  console.info(`256 tasks / 64 nodes · n=${samples.length} · p50=${samples[25]!.toFixed(2)}ms · p95=${samples[47]!.toFixed(2)}ms`);
});

it("starts optional reads before the board resolves and still propagates authoritative failures", async () => {
  const { board, read } = fixture([]);
  let release!: (snapshot: TaskBoardSnapshot) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const activityRead = vi.spyOn(activity, "readBoardActivity").mockRejectedValue(new Error("fixture activity failure"));
  const build = buildUiSnapshot(board, {});
  try {
    expect(activityRead).toHaveBeenCalledOnce();
  } finally {
    release({ board_id: boardId, updated_at: null, tasks: [], plan: null, events: [] });
  }
  await expect(build).resolves.toMatchObject({ task_count: 0, updatedAt: "1970-01-01T00:00:00.000Z", events: [] });
  const failure = new TeamError("TEAM_STATE_CORRUPT", "fixture journal failure");
  read.mockRejectedValueOnce(failure);
  await expect(buildUiSnapshot(board, {})).rejects.toBe(failure);
});

// Deliberately synthetic; include the differences in word boundaries,
// thresholds, ASCII case sensitivity and Unicode-folded assignments.
const fields = [
  ["sk-" + "ant-" + "abcdefgh", "[redacted]"],
  ["embeddedsk-" + "abcdefgh_", "embedded[redacted]"],
  ["AIza" + "A".repeat(20), "[redacted]"],
  ["ghp_" + "b".repeat(20), "[redacted]"],
  ...["gho_", "ghu_", "ghs_", "ghr_"].map(prefix => [prefix + "b".repeat(20), "[redacted]"] as const),
  ["xBeArEr " + "abcdefgh", "xBeArEr [redacted]"],
  ["Bearer " + "abcd1234", "Bearer [redacted]"],
  ["api_key=" + "x", "api_key=[redacted]"],
  ["password=" + "x", "password=[redacted]"],
  ["Paßword=fixture", "Paßword=fixture"],
  ["paſsword=" + "z", "paſsword=[redacted]"],
  ["access token: " + "x?", "access token: [redacted]"],
  ["api Key=" + "!", "api Key=[redacted]"],
  ["token=" + "x", "token=[redacted]"],
  ["sk-abcdefghsk-" + "ant-abcdefgh", "[redacted][redacted]"],
  ["aiza" + "A".repeat(20), "aiza" + "A".repeat(20)],
  ["api_key=,", "api_key=,"],
] as const;

it("re-exports the shared conservative credential redactor from the snapshot module", () => {
  expect(conservativeRedact).toBe(sharedConservativeRedact);
});

it.each(fields)("keeps ordered conservative rules unchanged (fixture %#)", (input, output) => {
  expect(conservativeRedact(input)).toBe(output);
});

it.each(["normal", "broken models", "broken web", "both broken", "model throws", "model non-string", "web throws", "web non-string"] as const)(
  "redacts credential forms and surviving custom sources with %s configuration",
  async (mode) => {
    const modelValue = "made-up model" + " fixture!";
    const webValue = "made-up web" + " fixture!";
    const testModel = mode === "normal" || mode === "broken web" || mode === "web throws" || mode === "web non-string";
    const testWeb = mode === "normal" || mode === "broken models" || mode === "model throws" || mode === "model non-string";
    // The nested sk-ant fixture has different expected formatting once the
    // upstream boundary-based rules also run; cover its ordering directly above.
    const samples: (readonly [string, string])[] = fields.filter(([input]) => !input.startsWith("sk-abcdefghsk-"));
    if (testModel) samples.push([`model ${modelValue} here`, "model [redacted] here"]);
    if (testWeb) {
      samples.push([`web ${webValue} here`, "web [redacted] here"]);
      samples.push([`encoded ${encodeURIComponent(webValue)} here`, "encoded [redacted] here"]);
    }
    const { board } = fixture(samples.map(([input], i) => ({
      ...rawTask(i), subject: input, author_output: `# Delivery\n${input}`,
    })));
    writeFileSync(join(board.stateDir, "models.json"), mode === "broken models" || mode === "both broken" ? "{ invalid" : JSON.stringify({
      models: { fixture: { protocol: "openai-completions", modelId: "fixture", baseUrl: "https://models.example.test/v1", apiKey: modelValue } },
    }), { mode: 0o600 });
    writeFileSync(join(board.stateDir, "web-tools.json"), mode === "broken web" || mode === "both broken" ? "{ invalid" : JSON.stringify({
      search: [{ kind: "search", id: "fixture", displayName: "Fixture search", endpoint: "https://search.example.test/find",
        method: "POST", authType: "bearer", resultsPath: "data.matches", apiKey: webValue }],
    }), { mode: 0o600 });
    const faulty = (): string => {
      if (mode.endsWith("throws")) throw new Error("fixture redactor failure");
      return 42 as unknown as string;
    };
    if (mode === "model throws" || mode === "model non-string") {
      const registry = modelConfig.loadModelRegistry(board.workspaceRoot, { env: {} });
      vi.spyOn(modelConfig, "loadModelRegistry").mockReturnValue({ ...registry, redact: faulty });
    }
    if (mode === "web throws" || mode === "web non-string") {
      vi.spyOn(webConfig, "createWebRedactor").mockReturnValue(faulty);
    }
    const snapshot = await buildUiSnapshot(board, {});
    expect(snapshot.tasks.map(task => [task.subject, task.output])).toEqual(
      samples.map(([, output]) => [output, `# Delivery\n${output}`]),
    );
  },
);

it("uses the conservative rules alone when neither credential source can be initialized", async () => {
  const { board } = fixture(fields.map(([subject], i) => ({ ...rawTask(i), subject })));
  const unavailable = () => { throw new Error("fixture configuration failure"); };
  vi.spyOn(modelConfig, "loadModelRegistry").mockImplementation(unavailable);
  vi.spyOn(webConfig, "createWebRedactor").mockImplementation(unavailable);
  const snapshot = await buildUiSnapshot(board, {});
  expect(snapshot.tasks.map(task => task.subject)).toEqual(fields.map(([, expected]) => expected));
});

it("sees an unshaped dynamic key registered after the snapshot redactor is loaded, before clipping", async () => {
  const value = "late fixture" + " credential!";
  const prefix = "中".repeat(150) + "🙂".repeat(12) + " ";
  const { board, read } = fixture([]);
  const path = join(board.workspaceRoot, "test-models.json");
  writeFileSync(path, JSON.stringify({ models: { fixture: {
    protocol: "openai-completions", baseUrl: "https://models.example.test/v1", modelId: "fixture", apiKeyEnv: "AGY_TEST_MODEL_ENV",
  } } }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {};
  const registry = modelConfig.loadModelRegistry(board.workspaceRoot, { env, globalConfigPath: path });
  vi.spyOn(modelConfig, "loadModelRegistry").mockReturnValue(registry);
  read.mockImplementationOnce(async () => {
    env.AGY_TEST_MODEL_ENV = value;
    registry.getApiKey("fixture");
    return { board_id: boardId, updated_at: at, plan: null, events: [], tasks: [
      { ...rawTask(0), subject: prefix + value + "中🙂" } as unknown as TaskBoardSnapshot["tasks"][number],
    ] };
  });
  const snapshot = await buildUiSnapshot(board, env);
  expect(snapshot.tasks[0]?.subject).toBe(prefix + "[redacted]...");
  expect(JSON.stringify(snapshot).includes(value.slice(0, 6))).toBe(false);
});

const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

it("uses exact wire bytes at the budget boundary, including JSON escapes and lone surrogates", async () => {
  const tasks = Array.from({ length: 256 }, (_, i) => ({ ...rawTask(i), owner: null, author_output: undefined as string | undefined }));
  const { board } = fixture(tasks);
  let remaining = budget - wireBytes(await buildUiSnapshot(board, {}));
  for (const task of tasks) {
    if (remaining <= 0) break;
    // One comma, the quoted output key, colon and two value quotes.
    const width = Math.min(2_820, remaining - 12);
    expect(width).toBeGreaterThan(0);
    task.author_output = "\ud800".repeat(Math.floor(width / 6)) + "x".repeat(width % 6);
    remaining -= width + 12;
  }
  expect(remaining).toBe(0);
  const boundary = await buildUiSnapshot(board, {});
  expect(wireBytes(boundary)).toBe(budget);
  expect(boundary.tasks[0]?.output).toBe(tasks[0]!.author_output);
  tasks[0]!.author_output += "x";
  const overflow = await buildUiSnapshot(board, {});
  expect(wireBytes(overflow)).toBeLessThanOrEqual(budget);
  expect(overflow.tasks[0]).not.toHaveProperty("output");
  expect(overflow.tasks.map(task => task.id)).toEqual(boundary.tasks.map(task => task.id));
});

it("spills task lists before touching delivery evidence or topology", async () => {
  const scopes = Array.from({ length: 13 }, (_, i) => `src/${"中".repeat(44)}-${i}.ts`);
  const deps = Array.from({ length: 64 }, (_, i) => `task-${i + 1}`);
  const { board } = fixture(Array.from({ length: 256 }, (_, i) => ({
    ...rawTask(i), write_scopes: scopes, blocked_by: deps,
    artifact_paths: ["src/result.txt", "src/proof.md"],
    review_history: [1, 2].map(round => ({ round, at, status: "passed", verdict: "approved" })),
  })));
  const stringify = vi.spyOn(JSON, "stringify");
  const result = await buildUiSnapshot(board, {});
  const calls = stringify.mock.calls.map(([value]) => value);
  stringify.mockRestore();
  expect(calls.filter(value => value === result.nodes)).toHaveLength(1);
  expect(calls.filter(value => value === result.tasks)).toHaveLength(2);
  expect(calls).not.toContain(result);
  expect(wireBytes(result)).toBeLessThanOrEqual(budget);
  expect(result.tasks).toHaveLength(256);
  expect(result.nodes).toHaveLength(64);
  expect(result.tasks[0]).toMatchObject({
    output: rawTask(0).author_output, artifact_paths: ["src/result.txt", "src/proof.md"],
    write_scopes: scopes.slice(0, 8), blocked_by: deps.slice(0, 32), write_scopes_total: 13, blocked_by_total: 64,
    review_history: [{ round: 2, at, status: "passed", verdict: "approved" }],
  });
});

it("drops heavy evidence, then preserves one complete artifact before reducing logs or topology", async () => {
  const artifact_paths = Array.from({ length: 8 }, (_, i) => `src/${"中".repeat(185)}-${i}.txt`);
  const { board } = fixture(Array.from({ length: 256 }, (_, i) => ({
    ...rawTask(i), artifact_paths, author_output: "\ud800".repeat(480),
  })));
  const result = await buildUiSnapshot(board, {});
  expect(wireBytes(result)).toBeLessThanOrEqual(budget);
  expect(result.tasks).toHaveLength(256);
  expect(result.nodes).toHaveLength(64);
  expect(result.nodes.find(node => node.id === workerId(0))?.logs).toHaveLength(5);
  expect(result.tasks.every(task => task.output === undefined && task.artifact_paths?.[0] === artifact_paths[0]
    && task.artifact_paths?.length === 1)).toBe(true);
});

it("keeps the old deep stage priority and caps unusually escaped surviving sections too", async () => {
  const escaped = "\ud800";
  const plan = {
    status: "draft", revision: 3, updated_at: at,
    tasks: Array.from({ length: 256 }, (_, i) => ({ key: `preview-${i}`, subject: escaped.repeat(200), write_scopes: ["src/plan.ts"] })),
  } as unknown as TaskBoardSnapshot["plan"];
  const { board } = fixture(Array.from({ length: 256 }, (_, i) => ({
    ...rawTask(i), owner: `native:deep-${i % 127}`, subject: escaped.repeat(200), review_model: escaped.repeat(250),
    write_scopes: Array.from({ length: 9 }, (_, n) => n + escaped.repeat(127)),
    artifact_paths: ["src/optional.txt"], review_output: "evidence", status_reason: escaped.repeat(63),
  })), { plan });
  const result = await buildUiSnapshot(board, {});
  expect(wireBytes(result)).toBeLessThanOrEqual(budget);
  expect(result.task_count).toBe(256);
  expect(result.tasks.map(task => task.id)).toEqual(Array.from({ length: 128 }, (_, i) => `task-${i + 129}`));
  expect(result.tasks[0]).toMatchObject({ write_scopes: ["0" + escaped.repeat(84) + "..."], write_scopes_total: 9 });
  expect(result.tasks[0]).not.toHaveProperty("review_output");
  expect(result.tasks[0]).not.toHaveProperty("artifact_paths");
  expect(result.nodes).toHaveLength(64);
  expect(result.nodes.every(node => node.logs.length === 0)).toBe(true);
  expect(result.events).toEqual([]);
  expect(result.edges).toEqual([]);
  expect(result.plan).toStrictEqual({ status: "draft", revision: 3, task_count: 256, draft_truncated: true });
});

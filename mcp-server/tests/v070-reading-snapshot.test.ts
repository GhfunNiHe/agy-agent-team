import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskBoard } from "../src/task-board.js";
import type { UiSnapshot } from "../src/ui/contract.js";
import { buildUiSnapshot, readPlanDetail } from "../src/ui/snapshot.js";

let readSnapshot: (value: unknown) => UiSnapshot;
beforeAll(async () => {
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, "../ui/snapshot-reader.ts")],
    platform: "browser", target: "es2022", bundle: true, globalName: "Reader", format: "iife", write: false,
  });
  readSnapshot = new Script(result.outputFiles[0]!.text + "\nReader.readSnapshot;").runInNewContext();
});

describe("reading data on the wire", () => {
  it("retains zero prompt usage, rejecting invalid turns and never inferring a budget from cumulative totals", () => {
    const node = { id: "ext:member", label: "member", kind: "external", turn_count: 100 };
    const read = (turns_used?: unknown, max_turns?: unknown) =>
      readSnapshot({ board_id: "test", nodes: [{ ...node, turns_used, max_turns }] }).nodes[0];
    expect(read(0, 5)).toMatchObject({ turns_used: 0, max_turns: 5 });
    expect(read(12, 12)).toMatchObject({ turns_used: 12, max_turns: 12 });
    expect(read()).not.toHaveProperty("turns_used");
    for (const invalid of [-1, "1", 0.5, Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(read(invalid, invalid)).not.toHaveProperty("turns_used");
      expect(read(invalid, invalid)).not.toHaveProperty("max_turns");
    }
    expect(read(0, 0)).not.toHaveProperty("max_turns");
  });

  it("keeps live cumulative turns and Leader limits independent of a new prompt window", () => {
    const node = { id: "ext:member", label: "member", kind: "external", turns_used: 0, max_turns: 20 };
    const read = (evidence: Record<string, unknown> = {}) =>
      readSnapshot({ board_id: "test", nodes: [{ ...node, ...evidence }] }).nodes[0];
    const live = {
      turn_count: 25, auto_continue_count: 1, max_auto_continues: 2,
      auto_continue_max_total_turns: 26, allow_leader_auto_continue: true,
    };
    expect(read(live)).toMatchObject({ turns_used: 0, max_turns: 20, ...live });
    expect(read({ ...live, turn_count: 0, auto_continue_count: 0, max_auto_continues: 0, allow_leader_auto_continue: false }))
      .toMatchObject({ turn_count: 0, auto_continue_count: 0, max_auto_continues: 0, allow_leader_auto_continue: false });

    const legacy = read();
    expect(legacy).toMatchObject({ turns_used: 0, max_turns: 20 });
    const malformed = read({
      turn_count: Number.MAX_SAFE_INTEGER + 1, auto_continue_count: -1, max_auto_continues: 1.5,
      auto_continue_max_total_turns: 0, allow_leader_auto_continue: "false",
    });
    for (const field of Object.keys(live)) {
      expect(legacy).not.toHaveProperty(field);
      expect(malformed).not.toHaveProperty(field);
    }
  });

  it("preserves optional Markdown bodies and keeps legacy rounds without text", () => {
    const text = "# review\n\n- evidence\n  - detail";
    const entry = { round: 1, status: "passed", verdict: "approved" };
    const wire = readSnapshot({ board_id: "test",
      tasks: [{ id: "task-1", subject: "one", review_history: [entry, { ...entry, round: 2, text }] }],
      plan: { status: "draft", description: "# Plan", draft_tasks: [{ subject: "one", description: text }] },
    });
    expect(wire.plan).toMatchObject({ description: "# Plan", draft_tasks: [{ description: text }] });
    expect(wire.tasks[0]?.review_history?.[0]).not.toHaveProperty("text");
    expect(wire.tasks[0]?.review_history?.[1]).toMatchObject({ round: 2, text });
  });
});

describe("bounded and redacted reading projections", () => {
  let board: TaskBoard;
  beforeEach(() => {
    board = new TaskBoard({ workspaceRoot: mkdtempSync(join(tmpdir(), "agy-reading-")), boardId: "test" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await board.close();
    rmSync(board.workspaceRoot, { recursive: true, force: true });
  });

  it("keeps the polling preview light and preserves Markdown layout after redaction", async () => {
    await board.createTask({ subject: "test", description: "private task", caller: "lead" });
    const raw = await board.readSnapshot();
    const secret = "sk-ant-abcdef0123456789";
    const author = "# Delivery\n\n- step\n  - nested\n\n```ts\n\tfoo();\n```\n";
    const task = { ...raw.tasks[0]!, output: "legacy combined output",
      author_output: author + secret + "\n" + "😀".repeat(700),
      review_output: "APPROVED\n\n> ok", verify_summary: "passed\n```\n  npm test\n```",
      review_history: [{ round: 1, at: raw.tasks[0]!.updated_at, status: "passed" as const,
        verdict: "approved" as const, text: "full private review" }],
    };
    vi.spyOn(board, "readSnapshot").mockResolvedValue({ ...raw, tasks: [task] });
    const json = JSON.stringify(await buildUiSnapshot(board, {}));
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(600 * 1024);
    for (const omitted of [secret, "legacy combined output", "full private review", "private task"]) {
      expect(json).not.toContain(omitted);
    }
    const preview = readSnapshot(JSON.parse(json)).tasks[0]!;
    expect(preview.output).toContain(author + "[redacted]\n");
    expect(preview.output).toMatch(/😀\.\.\.$/u);
    expect(Buffer.byteLength(preview.output!)).toBeLessThanOrEqual(1536 + 3);
    expect(preview.review_output).toBe(task.review_output);
    expect(preview.verify_summary).toBe(task.verify_summary);
    expect(preview.review_history?.[0]).toMatchObject({ round: 1, verdict: "approved" });
  });

  it("pages whole redacted tasks in order under the byte budget, never in a polling snapshot", async () => {
    const secret = "private-credential-for-fixture";
    const env = { DEEPSEEK_API_KEY: secret };
    const tasks = Array.from({ length: 10 }, (_, i) => ({
      key: `task-${i}`, subject: `step ${i}`,
      description: `# ${i}\n\n- ${secret}\n  - sk-ant-abcdef0123456789\n` + "正".repeat(10_000),
    }));
    const { revision } = await board.proposePlan({ tasks });
    const preview = await buildUiSnapshot(board, env);
    expect(preview.plan?.draft_tasks?.[0]).not.toHaveProperty("description");
    expect(JSON.stringify(preview)).not.toContain(secret);
    const first = await readPlanDetail(board, { revision, offset: 0 }, env);
    expect(first).toMatchObject({ revision, offset: 0, total: 10 });
    expect(first).not.toHaveProperty("description");
    expect(first.draft_tasks.length).toBeGreaterThan(0);
    expect(first.draft_tasks.length).toBeLessThan(10);
    const offset = first.draft_tasks.length;
    expect(first.next_offset).toBe(offset);
    const last = await readPlanDetail(board, { revision, offset }, env);
    expect(last).toMatchObject({ revision, offset, total: 10, next_offset: null });
    for (const page of [first, last]) {
      const json = JSON.stringify(page);
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(256 * 1024);
      expect(json).not.toContain(secret);
      expect(json).not.toContain("sk-ant-abcdef0123456789");
    }
    expect([...first.draft_tasks, ...last.draft_tasks]).toEqual(tasks.map(({ key, subject, description }) => ({
      key, subject, blocked_by: [], write_scopes: [], verify_cmd: null, verify_timeout_seconds: null,
      review_model: null, max_review_rounds: null, task_id: null,
      description: description.replace(secret, "[redacted]").replace("sk-ant-abcdef0123456789", "[redacted]"),
    })));
  });

  it("validates revisions, offsets and draft state before returning any text", async () => {
    const page = (revision: unknown, offset: unknown) => readPlanDetail(board, { revision, offset }, {});
    await expect(page(1, 0)).rejects.toMatchObject({ code: "TEAM_PLAN_NOT_FOUND" });
    const plan = await board.proposePlan({ tasks: [{ key: "one", subject: "test", description: "body" }] });
    const { revision } = plan;
    for (const invalid of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(page(invalid, 0)).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
      await expect(page(revision, invalid)).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    }
    await expect(page(revision, 1)).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    const rejected = await board.decidePlan({ expectedRevision: revision, decision: "reject", caller: "lead", callerRole: "lead" });
    await expect(page(revision, 0)).rejects.toMatchObject({ code: "TEAM_PLAN_STALE_REVISION" });
    await expect(page(rejected.revision, 0)).rejects.toMatchObject({ code: "TEAM_PLAN_ALREADY_DECIDED" });
  });

  it("only projects an explicit plan body, redacted on the first page", async () => {
    const plan = await board.proposePlan({ tasks: Array.from({ length: 33 }, (_, i) => ({
      key: `task-${i}`, subject: "test", description: `body ${i}`,
    })) });
    const supplied = { ...plan, description: "# Goal\n\npassword=abcdefghij" };
    vi.spyOn(board, "getPlan").mockResolvedValue(supplied);
    const first = await readPlanDetail(board, { revision: plan.revision, offset: 0 }, {});
    expect(first).toMatchObject({ revision: plan.revision, offset: 0, total: 33, next_offset: 32 });
    expect(first.description).toBe("# Goal\n\npassword=[redacted]");
    expect(first.draft_tasks).toHaveLength(32);
    const last = await readPlanDetail(board, { revision: plan.revision, offset: 32 }, {});
    expect(last).not.toHaveProperty("description");
    expect(last).toEqual({ revision: plan.revision, offset: 32, total: 33, next_offset: null, draft_tasks: [{
      key: "task-32", subject: "test", description: "body 32", blocked_by: [], write_scopes: [],
      verify_cmd: null, verify_timeout_seconds: null, review_model: null, max_review_rounds: null, task_id: null,
    }] });
  });
});

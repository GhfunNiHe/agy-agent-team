import { ZH_CN } from "../ui/i18n/locales/zh-CN.js";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateBoardActivity } from "../src/activity.js";
import { TaskBoard } from "../src/task-board.js";
import { cleanupCompletedBoards } from "../src/ui/board-recovery.js";
import { buildUiSnapshot, readTaskListPage } from "../src/ui/snapshot.js";
import type { UiSnapshot } from "../src/ui/contract.js";
import { planDecisionSourceLabel, planDecisionSourceOf, reviewHistorySourceLabel, reviewHistorySourceOf, reviewRows } from "../ui/review-sections.js";

const UI_DIR = resolve(import.meta.dirname, "../ui");
const DRAWER_TS = readFileSync(join(UI_DIR, "drawer-view.ts"), "utf8");
const REVIEW_TS = readFileSync(join(UI_DIR, "review-sections.ts"), "utf8");
const SETTINGS_TS = readFileSync(join(UI_DIR, "settings-view.ts"), "utf8");
const SNAPSHOT_READER_TS = readFileSync(join(UI_DIR, "snapshot-reader.ts"), "utf8");
const SNAPSHOT_TS = readFileSync(resolve(import.meta.dirname, "../src/ui/snapshot.ts"), "utf8");

let readSnapshot: (value: unknown) => UiSnapshot;
let notices: Record<"budgetNotice" | "verifyNotice", (now: UiSnapshot, prev: UiSnapshot) => string>;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: 'export * from "./snapshot-reader.ts"; export * from "./attention.ts";' },
    platform: "browser", target: "es2022", bundle: true, globalName: "Reader", format: "iife", write: false,
  });
  const api = new Script(outputFiles[0]!.text + "\nReader;").runInNewContext();
  readSnapshot = api.readSnapshot;
  notices = api;
});

it.each([1, 10, 30])("uses the active member increment %i and never offers turns for other exhausted limits", step => {
  const prior = readSnapshot({ board_id: "board", nodes: [], tasks: [] });
  const sample = { id: "ext:w", label: "w", kind: "external", state: "blocked", can_continue: true,
    continue_turn_increment: step, budget_exhausted: ["turns"], block_reason: "budget_limit_reached" };
  const current = (node: unknown) => readSnapshot({ board_id: "board", nodes: [node], continue_turn_increment: 7 });
  expect(notices.budgetNotice(current(sample), prior)).toContain(`增加 ${step} 轮`);
  expect(notices.budgetNotice(current({ ...sample, can_continue: false }), prior)).not.toContain("增加");
  for (const [d, label] of [["cost", "费用"], ["tokens", "Token"]]) {
    const text = notices.budgetNotice(current({ ...sample, budget_exhausted: [d, "turns"] }), prior);
    expect(text).toContain(label!);
    expect(text).not.toContain("增加");
  }
});

it.each([1, 3, 5])("reports the real consecutive verify failure count %i", count => {
  const prior = readSnapshot({ board_id: "board", nodes: [], tasks: [] });
  const snap = readSnapshot({ board_id: "board", tasks: [{ id: "task-1", subject: "check", status: "blocked",
    status_reason: "verify_cmd_failed", verify_failures: count }] });
  expect(notices.verifyNotice(snap, prior)).toContain(`失败 ${count} 次`);
});

describe("v0.6.3: real persisted state → wire JSON → browser reader", () => {
  let board: TaskBoard;
  beforeEach(() => {
    board = new TaskBoard({ workspaceRoot: mkdtempSync(join(tmpdir(), "agy-v063-ui-")), boardId: "test" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await board.close();
    rmSync(board.workspaceRoot, { recursive: true, force: true });
  });
  const roundtrip = async () => {
    const json = JSON.stringify(await buildUiSnapshot(board, {}));
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(600 * 1024);
    return readSnapshot(JSON.parse(json));
  };

  it("retains 33 assigned tasks, 33 dependencies and the ninth write scope", async () => {
    const tasks = Array.from({ length: 33 }, (_, i) => ({ key: `k${i}`, subject: `s${i}`, description: "work" }));
    const writeScopes = Array.from({ length: 9 }, (_, i) => `src/path-${i}`);
    await board.proposePlan({ tasks: [...tasks, { key: "last", subject: "depends", description: "work",
      writeScopes, blockedBy: tasks.map(t => t.key) }] }, true);
    for (let id = 1; id <= tasks.length; ++id) {
      await board.updateTask({ taskId: `task-${id}`, action: "claim", caller: "worker", expectedRevision: 1 });
    }
    const snap = await roundtrip();
    const ids = tasks.map((_, i) => `task-${i + 1}`);
    expect(snap.nodes.find(n => n.task_ids.length)?.task_ids).toEqual(ids);
    expect(snap.tasks.at(-1)).toMatchObject({ id: "task-34", blocked_by: ids, write_scopes: writeScopes });
    expect(snap.tasks[0]?.write_scopes_total).toBeUndefined();
    expect(snap.tasks[0]?.write_scopes).toEqual([]);
  });

  it("keeps a 256-task board selectable and pages a redacted spill without mixing revisions", async () => {
    const scopes = Array.from({ length: 289 }, (_, i) => `src/f${i}.ts`);
    const tasks = Array.from({ length: 256 }, (_, i) => ({ key: `k${i}`, subject: `s${i}`, description: "demo" }));
    await board.proposePlan({ tasks: [...tasks.slice(0, 255), { ...tasks[255]!, writeScopes: scopes,
      blockedBy: tasks.slice(0, 255).map(t => t.key) }] }, true);
    const snap = await roundtrip();
    expect(snap.tasks).toHaveLength(256);
    const last = snap.tasks.at(-1)!;
    expect(last.blocked_by.at(-1)).toBe("task-255");
    expect(last.write_scopes_total).toBe(scopes.length);
    expect(last.write_scopes).toEqual(scopes.slice(0, 256));
    const req = { id: last.id, revision: last.revision, field: "write_scopes", offset: last.write_scopes.length };
    const page = await readTaskListPage(board, req, {});
    expect(page.items).toEqual(scopes.slice(256, 288));
    expect((await readTaskListPage(board, { ...req, offset: 288 }, {})).items).toEqual([scopes.at(-1)]);
    await expect(readTaskListPage(board, { ...req, field: "output" }, {})).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    await board.updateTask({ taskId: last.id, caller: "lead", callerRole: "lead", action: "edit",
      expectedRevision: last.revision, subject: "changed" });
    await expect(readTaskListPage(board, req, {})).rejects.toMatchObject({ code: "TEAM_TASK_STALE_REVISION" });
  });

  it("accounts for old request aliases, tiny shares and mixed prices after an idle switch", async () => {
    const at = new Date().toISOString();
    const rows = Array.from({ length: 10 }, (_, i) => {
      const input_tokens = i ? 1 : 9988;
      return { model_alias: `a6api/old-${i}`, protocol: "openai-completions", requests: 1, input_tokens,
        output_tokens: 0, cache_read_tokens: i ? 0 : 2, cache_write_tokens: i ? 0 : 1,
        total_tokens: input_tokens + (i ? 0 : 3), priced: i === 0, ...(i ? {} : { cost_usd: 2 }) };
    });
    await updateBoardActivity(board, doc => {
      doc.members.push({ kind: "external", role: "worker", member_id: "ext:w", label: "w", state: "idle",
        state_at: at, updated_at: at, logs: [], model_alias: "a6api/new", cost_usd: 2, usage_by_model: rows,
        usage: { input_tokens: 9997, output_tokens: 0, cache_read_tokens: 2, cache_write_tokens: 1 } });
    });
    const snap = await roundtrip();
    expect(snap.nodes.find(n => n.id === "ext:w")).toMatchObject({ cost_partial: true, model_alias: "a6api/new" });
    expect(snap.totals).toMatchObject({ cost_partial: true, share_basis: "tokens", total_tokens: 10000, cost_usd: 2 });
    const models = snap.totals!.by_model!;
    expect(models).toHaveLength(10);
    expect(models.at(-1)?.share_pct).toBeCloseTo(0.01, 6);
    expect(models[0]).toMatchObject({ alias: "a6api/old-0", total_tokens: 9991, cost_usd: 2 });
    expect(models.reduce((n, row) => n + row.share_pct, 0)).toBeCloseTo(100, 8);
    expect(models.some(row => row.alias === "a6api/new")).toBe(false);
  });

  it("derives the only completion event and cleanup eligibility from the accepted journal revision", async () => {
    const created = await board.createTask({ subject: "deliver", description: "acceptance", reviewModel: "audit" });
    const args = { taskId: created.id, caller: "author" };
    const claim = await board.updateTask({ ...args, action: "claim", expectedRevision: created.revision });
    const submit = await board.updateTask({ ...args, action: "complete", expectedRevision: claim.revision, output: "evidence" });
    const restart = async () => {
      const { workspaceRoot, boardId } = board;
      await board.close();
      board = new TaskBoard({ workspaceRoot, boardId });
      return (await board.readSnapshot()).events.filter(e => e.type === "complete");
    };
    const cleanup = () => cleanupCompletedBoards(board.workspaceRoot, board.stateDir, new AbortController().signal);
    expect(await restart()).toEqual([]);
    expect((await roundtrip()).all_completed).toBe(false);
    expect(await cleanup()).toEqual({ archived: [], skipped: [board.boardId] });
    const accepted = await board.updateTask({ taskId: created.id, caller: "lead", callerRole: "lead", action: "review",
      expectedRevision: submit.revision, reviewVerdict: "approved", reviewOutput: "inspected" });
    expect(await restart()).toMatchObject([{ revision: accepted.revision, task_id: created.id, owner: "author" }]);
    const result = await roundtrip();
    expect(result.all_completed).toBe(true);
    expect(result.tasks[0]).toMatchObject({ accepted: true, output: "evidence", review_output: "inspected", review_attempts: 1 });
    expect(result.totals?.rework_count ?? 0).toBe(0);
    expect(await cleanup()).toEqual({ archived: [board.boardId], skipped: [] });
  });

  it("replays held completions without declaring victory and counts rework rather than review attempts", async () => {
    const task = await board.createTask({ subject: "proposal", description: "work", caller: "lead" });
    const raw = await board.readSnapshot();
    const base = { ...raw.tasks[0]!, owner: "author", status: "completed" as const, review_model: "review",
      output: "author proof", review_rounds: 1, review_status: "in_review" as const };
    const reader = vi.spyOn(board, "readSnapshot");
    reader.mockResolvedValue({ ...raw, tasks: [base], events: [{ type: "complete", task_id: task.id, owner: "author",
      at: base.updated_at, revision: 2 }] });
    const held = await roundtrip();
    expect(held.all_completed).toBe(false);
    expect(held.events?.some(event => event.kind === "complete")).toBe(false);
    expect(held.tasks[0]).toMatchObject({ accepted: false, status: "blocked", status_reason: "review_pending" });
    const accepted = { ...base, review_status: "passed" as const, review_verdict: "approved" as const,
      review_output: "APPROVED: checked", accepted: true, review_attempts: 1 };
    reader.mockResolvedValue({ ...raw, tasks: [accepted] });
    const passed = await roundtrip();
    expect(passed.all_completed).toBe(true);
    expect(passed.totals?.rework_count ?? 0).toBe(0);
    expect(passed.tasks[0]).toMatchObject({ output: base.output, review_output: accepted.review_output });
    reader.mockResolvedValue({ ...raw, tasks: [{ ...accepted, review_attempts: 2, review_rework_count: 1,
      verify_attempts: 3, verify_total_failures: 1, verify_failures: 0 }] });
    expect((await roundtrip()).totals?.rework_count).toBe(2);
  });

  it("keeps the draft preview fields an approver reads in the plan drawer across persistence", async () => {
    await board.proposePlan({
      tasks: [
        { key: "setup", subject: "Scaffold board", description: "work", writeScopes: ["src/ui"] },
        { key: "wire", subject: "Wire drawer", description: "work", blockedBy: ["setup"],
          writeScopes: ["mcp-server/ui/drawer-view.ts"], verifyCmd: "node --test",
          reviewModel: "a6api/reviewer", maxReviewRounds: 2 },
      ],
    });
    const snap = await roundtrip();
    expect(snap.plan).toMatchObject({ status: "draft", revision: 1, task_count: 2 });
    expect(snap.plan?.draft_truncated).toBeUndefined();
    expect(snap.plan?.draft_tasks?.[0]).toMatchObject({ key: "setup", subject: "Scaffold board", write_scopes: ["src/ui"] });
    expect(snap.plan?.draft_tasks?.[0]?.blocked_by).toBeUndefined();
    expect(snap.plan?.draft_tasks?.[0]?.verify_cmd).toBeUndefined();
    expect(snap.plan?.draft_tasks?.[1]).toMatchObject({
      key: "wire", subject: "Wire drawer", blocked_by: ["setup"],
      write_scopes: ["mcp-server/ui/drawer-view.ts"], verify_cmd: "node --test",
      review_model: "a6api/reviewer", max_review_rounds: 2,
    });
  });

  it("keeps explicit key prefixes and repeated titles through preview and approval", async () => {
    await board.proposePlan({
      tasks: [
        { key: "A1", subject: "Fix parser edge case", description: "work" },
        { key: "B2", subject: "B2 · Keep explicit key prefix", description: "work", blockedBy: ["A1"] },
        { key: "C1", subject: "Shared title", description: "work", blockedBy: ["A1"] },
        { key: "C2", subject: "Shared title", description: "work", blockedBy: ["B2", "C1"] },
      ],
    });
    const preview = await roundtrip();
    expect(preview.plan).toMatchObject({ status: "draft", revision: 1, task_count: 4 });
    const drafts = preview.plan?.draft_tasks ?? [];
    expect(drafts.map(({ key, subject }) => [key, subject])).toEqual([
      ["A1", "Fix parser edge case"],
      ["B2", "B2 · Keep explicit key prefix"],
      ["C1", "Shared title"],
      ["C2", "Shared title"],
    ]);
    expect(drafts.map(({ blocked_by }) => blocked_by)).toEqual([undefined, ["A1"], ["A1"], ["B2", "C1"]]);

    const approved = await board.decidePlan({
      expectedRevision: preview.plan!.revision, decision: "approve", caller: "lead", callerRole: "lead",
    });
    expect(approved).toMatchObject({ status: "approved", revision: 2 });
    expect(approved.tasks.map(({ key, task_id }) => [key, task_id])).toEqual([
      ["A1", "task-1"], ["B2", "task-2"], ["C1", "task-3"], ["C2", "task-4"],
    ]);
    const listed = await board.listTasks();
    expect(listed.total).toBe(4);
    expect(listed.tasks.map(({ id, subject, blocked_by, ready }) => [id, subject, blocked_by, ready])).toEqual([
      ["task-1", "Fix parser edge case", [], true],
      ["task-2", "B2 · Keep explicit key prefix", ["task-1"], false],
      ["task-3", "Shared title", ["task-1"], false],
      ["task-4", "Shared title", ["task-2", "task-3"], false],
    ]);
  });

  it("reads legacy previews, keeps the fields it knows and carries the omission flag", () => {
    const legacy = readSnapshot({ board_id: "b-legacy", plan: { status: "draft", revision: 2, task_count: 1,
      draft_tasks: [{ subject: "Old draft" }] } });
    expect(legacy.plan?.draft_tasks).toEqual([{ subject: "Old draft" }]);
    expect(legacy.plan?.draft_truncated).toBeUndefined();
    const truncated = readSnapshot({ board_id: "b-big", plan: { status: "draft", revision: 3, task_count: 40,
      draft_truncated: true,
      draft_tasks: [{ subject: "Only one", key: "k", blocked_by: ["k0"], write_scopes: ["src"],
        verify_cmd: "node --test", review_model: "a6api/r", max_review_rounds: 1 }] } });
    expect(truncated.plan?.draft_truncated).toBe(true);
    expect(truncated.plan?.draft_tasks?.[0]).toEqual({ subject: "Only one", key: "k", blocked_by: ["k0"],
      write_scopes: ["src"], verify_cmd: "node --test", review_model: "a6api/r", max_review_rounds: 1 });
  });

  it("renders the complete plan detail with safe DOM APIs and gates approval on the loaded revision", () => {
    expect(DRAWER_TS).toContain('subject.textContent = task.key ? task.key + " · " + task.subject : task.subject;');
    expect(DRAWER_TS).toContain('t("drawer.appendTask.chip", { blockedBy: task.blocked_by.join(", ") })');
    expect(ZH_CN["drawer.appendTask.chip"]).toBe("依赖：{blockedBy}");
    expect(DRAWER_TS).toContain('t("drawer.appendTask.note3", { verifyCmd: task.verify_cmd })');
    expect(ZH_CN["drawer.appendTask.note3"]).toBe("验证：{verifyCmd}");
    expect(DRAWER_TS).toContain('t("drawer.appendTask.push", { reviewModel: task.review_model })');
    expect(ZH_CN["drawer.appendTask.push"]).toBe("模型 {reviewModel}");
    expect(DRAWER_TS).toContain('t("drawer.appendTask.push4", { maxReviewRounds: task.max_review_rounds })');
    expect(ZH_CN["drawer.appendTask.push4"]).toBe("最多 {maxReviewRounds} 轮");
    expect(DRAWER_TS).toContain("plan.draft_truncated === true");
    expect(DRAWER_TS).toContain('t("drawer.buildPlanDetail.previewNote")');
    expect(ZH_CN["drawer.buildPlanDetail.previewNote"]).toBe("快照预览已省略部分内容，正在从服务端加载完整草案；加载完成前不能批准。");
    expect(DRAWER_TS).toContain('t("drawer.buildPlanDetail.note")');
    expect(ZH_CN["drawer.buildPlanDetail.note"]).toBe("计划已决定，不再接受批准或驳回。批准计划仅创建待领取任务，不会自动开始执行。");
    expect(DRAWER_TS).toContain('t("drawer.buildPlanDetail.reloadDraft")');
    expect(ZH_CN["drawer.buildPlanDetail.reloadDraft"]).toBe("重新加载完整草案");
    expect(DRAWER_TS).toContain('callServerTool("team_ui_get_snapshot"');
    expect(DRAWER_TS).toContain("plan_detail: { revision, offset }");
    expect(DRAWER_TS).toContain('callServerTool("team_ui_plan_decide"');
    expect(DRAWER_TS).toContain("expected_revision: expected");
    expect(DRAWER_TS).toContain("next_offset");
    expect(DRAWER_TS).toContain("TEAM_PLAN_STALE_REVISION");
    expect(DRAWER_TS).not.toContain("请返回 Lead 对话确认审批");
    expect(DRAWER_TS).toContain('t("drawer.buildPlanDetail.revisionAndTaskCount", { revision: plan.revision, taskCount: formatNumber(plan.task_count) })');
    expect(ZH_CN["drawer.buildPlanDetail.revisionAndTaskCount"]).toBe("v{revision} · {taskCount} 项任务");
    expect(DRAWER_TS).not.toContain("innerHTML");
    expect(DRAWER_TS).not.toContain("outerHTML");
    expect(DRAWER_TS).not.toContain("eval(");
    expect(DRAWER_TS).not.toContain("new Function");
  });

  it("renders manual verdict controls only when the server confirms this revision is manual_required", () => {
    expect(DRAWER_TS).toContain("reviewEligibilityOf(task.review_eligibility)");
    expect(DRAWER_TS).toContain('eligibility === "manual_required"');
    expect(DRAWER_TS).toContain('callServerTool("team_ui_task_review"');
    expect(DRAWER_TS).toContain("review_verdict: verdict");
    expect(DRAWER_TS).toContain("expected_revision: revision");
    expect(REVIEW_TS).toContain('t("review.reviewEligibilityHint.copy")');
    expect(REVIEW_TS).toContain('t("review.reviewEligibilityHint.copy2")');
    expect(ZH_CN["review.reviewEligibilityHint.copy"]).toBe("自动审阅进行中：服务端确认存在活跃的审阅实例。当前仅可读取审阅记录，不能提交人工判词。");
    expect(ZH_CN["review.reviewEligibilityHint.copy2"]).toBe("审阅状态未知：服务端无法确认自动审阅已经结束。当前仅可读取审阅记录，不能提交人工判词；请等待或刷新。");
    expect(DRAWER_TS).toContain("reviewEligibilityHint(eligibility)");
    expect(SETTINGS_TS).toContain('t("settings.approval.floorConstraint")');
    expect(ZH_CN["settings.approval.floorConstraint"]).toContain("全局 strict 是审批下限");
    expect(SETTINGS_TS).toContain('t("settings.approval.failedClosed")');
    expect(ZH_CN["settings.approval.failedClosed"]).toContain("配置错误：审批配置读取失败或值无效，已按 strict 处理");
    expect(SETTINGS_TS).toContain('t("settings.approval.envInvalid")');
    expect(ZH_CN["settings.approval.envInvalid"]).toContain("可信宿主 env 覆盖");
    expect(SETTINGS_TS).toContain("block.replaceChildren(current, scopes, controls, hint)");
    expect(DRAWER_TS).not.toContain("请由 Lead 核对独立审阅结果后记录判词");
    expect(DRAWER_TS).not.toContain("若审阅者已断线");
  });

  it("keeps the server review eligibility and source only for recognized values", () => {
    const snap = readSnapshot({ board_id: "b-review", tasks: [
      { id: "a", subject: "manual", review_eligibility: "manual_required", review_source: "independent_reviewer", review_hint: "server hint" },
      { id: "b", subject: "active", review_eligibility: "active", review_source: "model" },
      { id: "c", subject: "bogus", review_eligibility: "human_maybe", review_source: "human", review_hint: 7 },
      { id: "d", subject: "not required", review_eligibility: "not_required", review_source: "legacy_unknown" },
    ] });
    const [a, b, c, d] = snap.tasks;
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(c).toBeDefined();
    expect(d).toBeDefined();
    if (!a || !b || !c || !d) throw new Error("expected four review-eligibility tasks");
    // review_hint is an extra reader capability field, not part of the UiTask contract.
    const hintOf = (task: object): unknown => Reflect.get(task, "review_hint");
    expect(a.review_eligibility).toBe("manual_required");
    expect(a.review_source).toBe("independent_reviewer");
    expect(hintOf(a)).toBe("server hint");
    expect(b.review_eligibility).toBe("active");
    expect(b.review_source).toBe("model");
    expect(hintOf(b)).toBeUndefined();
    expect(c.review_eligibility).toBeUndefined();
    expect(c.review_source).toBeUndefined();
    expect(hintOf(c)).toBeUndefined();
    expect(d.review_eligibility).toBe("not_required");
    expect(d.review_source).toBe("legacy_unknown");
    const unknown = readSnapshot({ board_id: "b-review", tasks: [{ id: "e", subject: "unknown", review_eligibility: "unknown" }] });
    const [unknownTask] = unknown.tasks;
    expect(unknownTask).toBeDefined();
    if (!unknownTask) throw new Error("expected one unknown review-eligibility task");
    expect(unknownTask.review_eligibility).toBe("unknown");
  });

  it("strips the optional preview fields when the wire snapshot exceeds its budget", async () => {
    expect(SNAPSHOT_TS).toContain("snapshot.plan.draft_truncated = true");
    expect(SNAPSHOT_TS).toContain('for (const field of ["write_scopes", "blocked_by", "verify_cmd", "review_model", "max_review_rounds"] as const)');
    expect(SNAPSHOT_TS).toContain("planView.draft_truncated = true");

    // P2-3: a complete draft task with empty write_scopes keeps write_scopes: [] and does NOT claim omission.
    await board.proposePlan({
      tasks: [{ key: "unscoped", subject: "Inspect only", description: "read only" }],
    });
    const clean = await roundtrip();
    expect(clean.plan?.draft_truncated).toBeUndefined();
    expect(clean.plan?.draft_tasks?.[0]).toEqual({ key: "unscoped", subject: "Inspect only", write_scopes: [] });

    // Overlong verify_cmd triggers draft_truncated: true across persistence and readSnapshot.
    const overlongBoard = new TaskBoard({ workspaceRoot: mkdtempSync(join(tmpdir(), "agy-v063-ui-trunc-")), boardId: "trunc" });
    try {
      await overlongBoard.proposePlan({
        tasks: [{
          key: "long-verify",
          subject: "Verify long command",
          description: "work",
          verifyCmd: "echo " + "x".repeat(600),
          writeScopes: ["src/a.ts"],
        }],
      });
      const truncJson = JSON.stringify(await buildUiSnapshot(overlongBoard, {}));
      const truncSnap = readSnapshot(JSON.parse(truncJson));
      expect(truncSnap.plan?.draft_truncated).toBe(true);
      expect(truncSnap.plan?.draft_tasks?.[0]?.verify_cmd).toBeDefined();
    } finally {
      await overlongBoard.close();
      rmSync(overlongBoard.workspaceRoot, { recursive: true, force: true });
    }

    // Real >600 KiB payload triggers fitSnapshot degradation: strips draft preview fields and sets draft_truncated: true.
    const hugeBoard = new TaskBoard({ workspaceRoot: mkdtempSync(join(tmpdir(), "agy-v063-ui-huge-")), boardId: "huge" });
    try {
      const scopes = Array.from({ length: 30 }, (_, i) => `src/dir-${i}/nested-module/file-${i}.ts`);
      const tasks = Array.from({ length: 200 }, (_, i) => ({
        key: `k-${i}`,
        subject: `Task ${i} with padded subject ${"s".repeat(120)}`,
        description: "d",
        writeScopes: scopes,
        verifyCmd: "npm test -- " + "v".repeat(160),
        reviewModel: "a6api/reviewer",
        maxReviewRounds: 2,
      }));
      await hugeBoard.proposePlan({ tasks });
      // Add persisted member activity (128 members × 10 logs + 16 usage_by_model rows) so snapshot exceeds 600 KiB.
      const at = new Date().toISOString();
      await updateBoardActivity(hugeBoard, (doc) => {
        for (let m = 0; m < 128; m += 1) {
          doc.members.push({
            kind: "external",
            role: "worker",
            member_id: `ext:member-${m}-${"x".repeat(40)}`,
            label: `worker-${m}-${"y".repeat(30)}`,
            state: "idle",
            state_at: at,
            updated_at: at,
            logs: Array.from({ length: 10 }, (_, l) => ({
              at,
              state: "coding" as const,
              label: `Turn ${l} executing step ${"z".repeat(130)}`,
            })),
            usage_by_model: Array.from({ length: 16 }, (_, u) => ({
              model_alias: `provider-${m}/model-variant-long-${u}`,
              protocol: "openai-completions",
              requests: 1,
              input_tokens: 100,
              output_tokens: 50,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              total_tokens: 150,
              priced: true,
              cost_usd: 0.01,
            })),
          });
        }
      });
      const rawSnap = await buildUiSnapshot(hugeBoard, {});
      const wireJson = JSON.stringify(rawSnap);
      expect(Buffer.byteLength(wireJson)).toBeLessThanOrEqual(600 * 1024);
      const parsed = readSnapshot(JSON.parse(wireJson));
      expect(parsed.plan?.draft_truncated).toBe(true);
      expect(parsed.plan?.draft_tasks?.some((t) => t.write_scopes === undefined)).toBe(true);
    } finally {
      await hugeBoard.close();
      rmSync(hugeBoard.workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe("SEC-002A: audit provenance channels for review history and plan decisions", () => {
  it("keeps every review-history row's stamped channel and normalizes old or foreign values to legacy_unknown", () => {
    const snap = readSnapshot({ board_id: "board-provenance", tasks: [{ id: "task-provenance", subject: "provenance",
      review_history: [
        { round: 1, status: "passed", verdict: "approved", source: "ui", model: "reviewer-1", at: "2026-12-19T00:00:00Z" },
        { round: 2, status: "changes_requested", verdict: "changes_requested", source: "model" },
        { round: 3, status: "passed", verdict: "approved", source: "independent_reviewer" },
        { round: 4, status: "passed", verdict: "approved", source: "legacy_unknown" },
        { round: 5, status: "passed", verdict: "approved" },
        { round: 6, status: "passed", verdict: "approved", source: "automatic_policy" },
        { round: 7, status: "passed", verdict: "approved", source: "human" },
        { round: 8, status: "passed", verdict: "approved", source: null },
      ] }] });
    const task = snap.tasks[0]!;
    expect(task.review_history?.map(entry => entry.source)).toEqual([
      "ui", "model", "independent_reviewer", "legacy_unknown", "legacy_unknown", "legacy_unknown", "legacy_unknown", "legacy_unknown",
    ]);
    const rows = reviewRows(task);
    expect(rows.map(row => row.detail)).toEqual([
      "状态：通过 · 判词：通过 · 模型：reviewer-1 · 来源：看板 UI 通道",
      "状态：退回返工 · 判词：退回返工 · 来源：模型判词",
      "状态：通过 · 判词：通过 · 来源：独立 reviewer",
      "状态：通过 · 判词：通过 · 来源：历史记录（来源未知）",
      "状态：通过 · 判词：通过 · 来源：历史记录（来源未知）",
      "状态：通过 · 判词：通过 · 来源：历史记录（来源未知）",
      "状态：通过 · 判词：通过 · 来源：历史记录（来源未知）",
      "状态：通过 · 判词：通过 · 来源：历史记录（来源未知）",
    ]);
    for (const row of rows) {
      expect(row.detail).toMatch(/来源：/u);
      expect(row.detail).not.toMatch(/自然人|身份|本人|已认证/u);
    }
  });

  it("keeps a decided plan's decision_source in the plan channel enum and labels old or foreign values", () => {
    const cases: Array<[unknown, string]> = [
      ["ui", "ui"], ["model", "model"], ["automatic_policy", "automatic_policy"], ["legacy_unknown", "legacy_unknown"],
      [undefined, "legacy_unknown"], [null, "legacy_unknown"], ["independent_reviewer", "legacy_unknown"], ["human", "legacy_unknown"],
    ];
    const labels: Record<string, string> = {
      ui: "来源：看板 UI 通道", model: "来源：模型判词", automatic_policy: "来源：自动审批策略",
      legacy_unknown: "来源：历史记录（来源未知）",
    };
    for (const status of ["approved", "rejected"] as const) {
      for (const [source, expected] of cases) {
        const plan = readSnapshot({ board_id: "board-plan-source", plan: {
          status, revision: 2, task_count: 0, ...(source === undefined ? {} : { decision_source: source }),
        } }).plan;
        expect(plan?.decision_source).toBe(expected);
        expect(planDecisionSourceLabel(plan?.decision_source)).toBe(labels[expected]);
      }
    }
    const draft = readSnapshot({ board_id: "board-plan-source", plan: { status: "draft", revision: 1, task_count: 1,
      decision_source: "ui", draft_tasks: [{ subject: "draft" }] } }).plan;
    expect(draft?.decision_source).toBeUndefined();
  });

  it("labels provenance by channel only and maps cross-domain values to legacy_unknown", () => {
    expect(reviewHistorySourceLabel("ui")).toBe("来源：看板 UI 通道");
    expect(reviewHistorySourceLabel("model")).toBe("来源：模型判词");
    expect(reviewHistorySourceLabel("independent_reviewer")).toBe("来源：独立 reviewer");
    expect(reviewHistorySourceLabel("legacy_unknown")).toBe("来源：历史记录（来源未知）");
    expect(reviewHistorySourceLabel("automatic_policy")).toBe("来源：历史记录（来源未知）");
    expect(planDecisionSourceLabel("automatic_policy")).toBe("来源：自动审批策略");
    expect(planDecisionSourceLabel("independent_reviewer")).toBe("来源：历史记录（来源未知）");
    expect(planDecisionSourceLabel(undefined)).toBe("来源：历史记录（来源未知）");
    expect(reviewHistorySourceOf("automatic_policy")).toBe("legacy_unknown");
    expect(planDecisionSourceOf("independent_reviewer")).toBe("legacy_unknown");
    expect(reviewHistorySourceOf(undefined)).toBe("legacy_unknown");
    expect(planDecisionSourceOf(undefined)).toBe("legacy_unknown");
    for (const label of ["来源：看板 UI 通道", "来源：模型判词", "来源：自动审批策略", "来源：独立 reviewer", "来源：历史记录（来源未知）"]) {
      expect(label).not.toMatch(/自然人|身份|本人|已认证/u);
    }
  });

  it("wires both provenance labels into the drawer and reads them from the snapshot reader", () => {
    expect(REVIEW_TS).toContain("export type ReviewHistorySource");
    expect(REVIEW_TS).toContain("export type PlanDecisionSource");
    expect(REVIEW_TS).toContain("export function reviewHistorySourceOf");
    expect(REVIEW_TS).toContain("export function planDecisionSourceOf");
    expect(REVIEW_TS).toContain('automatic_policy: "review.automaticPolicy"');
    expect(ZH_CN["review.automaticPolicy"]).toBe("来源：自动审批策略");
    expect(SNAPSHOT_READER_TS).toContain("reviewHistorySourceOf(entry.source)");
    expect(SNAPSHOT_READER_TS).toContain("planDecisionSourceOf(plan.decision_source)");
    expect(DRAWER_TS).toContain("planDecisionSourceLabel(plan.decision_source)");
    expect(DRAWER_TS).toContain("reviewHistorySourceOf(row.source)");
    expect(DRAWER_TS).toContain('sourceLabel.classList.add("plan-decision-source")');
  });
});

describe("v0.6.3: Windows smoke teardown", () => {
  const cleanup = "../../scripts/smoke-cleanup.mjs";
  it("reports both the original assertion and the locked path, and continues teardown", async () => {
    const { finishFixture } = await import(cleanup);
    const primary = new Error("fixture assertion failed");
    const busy = new Error("EBUSY: fixture profile");
    const finalStep = vi.fn();
    const failure = await finishFixture(primary, [["profile", () => { throw busy; }], ["last", finalStep]])
      .catch((error: AggregateError) => error);
    expect(finalStep).toHaveBeenCalledOnce();
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.cause).toBe(primary);
    expect(failure.errors[0]).toBe(primary);
    expect(failure.errors[1].cause).toBe(busy);
    expect(failure.errors[1].message).toContain("EBUSY");
  });

  it("closes the actual CDP browser after the Windows compatibility launcher has already exited", async () => {
    const { closeFixtureBrowser } = await import(cleanup);
    const launcher = { pid: 1, exitCode: 0, signalCode: null, kill: vi.fn() };
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, close: vi.fn() });
    const send = vi.fn(async () => { socket.emit("close"); });
    await closeFixtureBrowser(launcher, socket, send);
    expect(send).toHaveBeenCalledWith("Browser.close");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(launcher.kill).not.toHaveBeenCalled();
  });

  it("listens for close before the browser can exit during the CDP send", async () => {
    const { closeFixtureBrowser } = await import(cleanup);
    const browser = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill: vi.fn() });
    const socket = { readyState: WebSocket.OPEN, close: vi.fn() };
    await closeFixtureBrowser(browser, socket, async (method: string) => {
      expect(method).toBe("Browser.close");
      browser.emit("close");
      throw new Error("already closed");
    });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(browser.kill).not.toHaveBeenCalled();
  });
});

describe("P2-3: board task list truncation notice", () => {
  it("passes snapshot.task_count from main.ts and renders a safe read-only truncation notice only when capped", async () => {
    const boardViewTs = readFileSync(join(import.meta.dirname, "../ui/board-view.ts"), "utf8");
    const mainTs = readFileSync(join(import.meta.dirname, "../ui/main.ts"), "utf8");

    expect(mainTs).toContain("taskCount: state.snapshot.task_count");
    expect(boardViewTs).toContain('truncated.id = "board-truncated"');
    expect(boardViewTs).toContain('truncated.setAttribute("role", "status")');
    expect(boardViewTs).toContain("const total = state.taskCount ?? state.tasks.length;");
    expect(boardViewTs).toContain("const capped = total > state.tasks.length;");
    expect(boardViewTs).toContain("truncated.hidden = !capped;");
    expect(boardViewTs).toContain('t("board.list.capped", { shown: state.tasks.length, total })');
    expect(boardViewTs).not.toContain("innerHTML");
    expect(boardViewTs).not.toContain("outerHTML");

    // Snapshot reader preserves task_count > tasks.length so board-view can detect truncation.
    const cappedSnap = readSnapshot({
      board_id: "capped-board",
      task_count: 300,
      tasks: [{ id: "task-1", subject: "First", status: "pending", revision: 1 }],
    });
    expect(cappedSnap.tasks).toHaveLength(1);
    expect(cappedSnap.task_count).toBe(300);

    const uncappedSnap = readSnapshot({
      board_id: "normal-board",
      task_count: 1,
      tasks: [{ id: "task-1", subject: "Only", status: "pending", revision: 1 }],
    });
    expect(uncappedSnap.tasks).toHaveLength(1);
    expect(uncappedSnap.task_count).toBe(1);

    // Exercise real createTaskBoardView DOM transitions: capped -> uncapped.
    const { outputFiles } = await build({
      stdin: { resolveDir: UI_DIR, contents: 'export * from "./board-view.ts";' },
      platform: "browser", target: "es2022", bundle: true, globalName: "BoardViewMod", format: "iife", write: false,
    });
    class FakeEl {
      id = "";
      className = "";
      textContent = "";
      title = "";
      hidden = false;
      type = "";
      dataset: Record<string, string> = {};
      style: { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void; [key: string]: unknown } = {
        setProperty(k: string, v: string) { this[k] = v; },
        removeProperty(k: string) { delete this[k]; },
      };
      attrs = new Map<string, string>();
      children: FakeEl[] = [];
      parentNode: FakeEl | null = null;
      readonly tagName: string;
      ownerDocument: unknown = null;
      readonly classList = {
        toggle: () => false,
        add: () => {},
        remove: () => {},
        contains: () => false,
      };
      constructor(tag: string, ownerDoc: unknown = null) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = ownerDoc;
      }
      setAttribute(name: string, value: string) { this.attrs.set(name, value); }
      getAttribute(name: string) { return this.attrs.get(name) ?? null; }
      closest() { return null; }
      addEventListener() {}
      removeEventListener() {}
      append(...nodes: Array<FakeEl | string>) {
        for (const node of nodes) {
          if (typeof node === "string") continue;
          if (node.parentNode) node.remove();
          node.parentNode = this;
          this.children.push(node);
        }
      }
      replaceChildren(...nodes: FakeEl[]) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
      }
      insertBefore(node: FakeEl, ref: FakeEl | null) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        return node;
      }
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      }
      querySelectorAll() { return []; }
      getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 }; }
      focus() {}
      get firstChild(): FakeEl | null { return this.children[0] ?? null; }
      get childNodes(): FakeEl[] { return this.children; }
      get nextSibling(): FakeEl | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.children.indexOf(this);
        return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
      }
      get offsetWidth() { return 100; }
      get offsetLeft() { return 0; }
    }
    const fakeDoc: {
      activeElement: FakeEl | null;
      documentElement: FakeEl;
      createElement: (tag: string) => FakeEl;
      createElementNS: (_ns: string, tag: string) => FakeEl;
    } = {
      activeElement: null,
      documentElement: new FakeEl("html"),
      createElement: (tag: string) => new FakeEl(tag, fakeDoc),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag, fakeDoc),
    };
    fakeDoc.documentElement.ownerDocument = fakeDoc;
    const fakeWin: Record<string, unknown> = {
      document: fakeDoc,
      HTMLElement: FakeEl,
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ getPropertyValue: () => "0" }),
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame: () => {},
      matchMedia: () => ({ matches: false }),
      AbortController,
    };
    fakeWin.window = fakeWin;
    fakeWin.globalThis = fakeWin;
    const boardMod = new Script(outputFiles[0]!.text + "\nBoardViewMod;").runInNewContext(fakeWin) as {
      createTaskBoardView: (opts: Record<string, unknown>) => {
        render: (s: Record<string, unknown>) => void;
        dispose: () => void;
      };
    };
    const boardEl = new FakeEl("div", fakeDoc);
    const filtersEl = new FakeEl("div", fakeDoc);
    const layoutToggle = new FakeEl("button", fakeDoc);
    const focusRow = new FakeEl("div", fakeDoc);
    const focusLabel = new FakeEl("span", fakeDoc);
    const clearFocus = new FakeEl("button", fakeDoc);
    const view = boardMod.createTaskBoardView({
      board: boardEl,
      filters: filtersEl,
      layoutToggle,
      focusRow,
      focusLabel,
      clearFocus,
      avatarFor: () => undefined,
      onSelectTask: () => {},
      onSelectMember: () => {},
      onClearFocus: () => {},
      onContextAction: () => {},
    });
    const sampleTask = {
      id: "task-1", revision: 1, subject: "First", status: "pending", owner: null,
      blocked_by: [], ready: true, write_scopes: [],
    };
    view.render({ tasks: [sampleTask], nodes: [], focusedMemberId: null, focusedTaskId: null, taskCount: 300 });
    const notice = boardEl.children.find((child) => child.id === "board-truncated");
    expect(notice).toBeDefined();
    expect(notice!.hidden).toBe(false);
    expect(notice!.textContent).toBe("当前仅展示 1 / 共 300 项任务（已达看板单次展示上限）");

    view.render({ tasks: [sampleTask], nodes: [], focusedMemberId: null, focusedTaskId: null, taskCount: 1 });
    expect(notice!.hidden).toBe(true);
    expect(notice!.textContent).toBe("");
    view.dispose();
  });
});

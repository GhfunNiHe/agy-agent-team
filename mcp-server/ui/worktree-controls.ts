import type { UiTask } from "../src/ui/contract.js";
import { findTaskOwner, isExternalOwnerNode } from "./board-view.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { actionButton, el, note } from "./view-utils.js";
import type { ViewContext } from "./view-context.js";
import {
  confirmationIssue, nextOperation, operationApplies, targetKey, worktreeTarget,
  type MergeStrategy, type WorktreeTarget,
} from "./worktree-intent.js";

type Busy = "idle" | "checking" | "merging";

interface ArmedConfirmation {
  target: WorktreeTarget;
  confirmationId: string | null;
  expiresAt: string | null;
}

interface Controls {
  wrap: HTMLElement;
  status: HTMLElement;
  strategy: HTMLSelectElement;
  checkBtn: HTMLButtonElement;
  mergeBtn: HTMLButtonElement;
  armed: ArmedConfirmation | null;
  busy: Busy;
  lastHead: string | null;
  refresh(): void;
}

// P2-16: the toolbar can outlive the drawer body that hosted it. Keeping the same
// node per task preserves the chosen strategy and any pending confirmation across a
// snapshot repaint, while the identity checks below still invalidate stale actions.
const controlsByContext = new WeakMap<ViewContext, { scope: string; items: Map<string, Controls> }>();

function worktreeScope(state: ViewContext["state"]): string {
  return JSON.stringify([state.workspaceRoot ?? "", state.boardId ?? "", state.sessionGeneration ?? 0]);
}

function liveToken(ctx: ViewContext, workspaceRoot: string, boardId: string, generation: number, memberId: string, taskId: string): string | null {
  const { state } = ctx;
  if (state.destroyed || state.showManualWorktreeMerge !== true) return null;
  if ((state.workspaceRoot ?? "") !== workspaceRoot || state.boardId !== boardId || (state.sessionGeneration ?? 0) !== generation) return null;
  const current = ctx.findTask(taskId);
  if (!current || current.owner !== memberId) return null;
  if (!isExternalOwnerNode(findTaskOwner(current, state.snapshot?.nodes ?? []) ?? undefined, memberId)) return null;
  return state.token ?? null;
}

/** A timed-out merge call must be verified, never retried or force-rolled back. */
function timeoutFailure(error: unknown): boolean {
  const record = readRecord(error);
  const details = readRecord(record?.details);
  if (record?.timed_out === true || record?.timeout === true || details?.timed_out === true || details?.timeout === true) {
    return true;
  }
  const code = readString(record?.code);
  const name = readString(record?.name) || (error instanceof Error ? error.name : "");
  if (/timeout|timed.?out/iu.test(code) || /timeout|timed.?out/iu.test(name)) return true;
  const message = readString(record?.message) || (error instanceof Error ? error.message : "");
  return /timeout|timed out|超时/iu.test(message);
}

/** True when a rejected merge error explicitly reports an uncertain or timed-out outcome. */
function uncertainFailure(error: unknown): boolean {
  const record = readRecord(error);
  const details = readRecord(record?.details);
  if (readString(record?.outcome) === "uncertain" || readString(details?.outcome) === "uncertain") {
    return true;
  }
  return timeoutFailure(error);
}

const UNCERTAIN_GUIDANCE = "请先核实主工作区 HEAD、暂存区与工作区（git status）及合入标记（MERGE_HEAD / SQUASH_MSG），切勿自动重试或强制回滚。";

function formatUncertainMergeMessage(detail?: string): string {
  const base = detail?.trim() ?? "";
  if (base === "") return "合入结果待核实：" + UNCERTAIN_GUIDANCE;
  let message = base.includes("合入结果待核实") ? base : "合入结果待核实：" + base;
  if (!message.includes("HEAD") || !message.includes("git status") || !message.includes("MERGE_HEAD") || !message.includes("切勿自动重试或强制回滚")) {
    message = message + " " + UNCERTAIN_GUIDANCE;
  }
  return message;
}

export function createManualWorktreeControls(ctx: ViewContext, task: UiTask): HTMLElement | null {
  const { state } = ctx;
  if (state.destroyed || state.showManualWorktreeMerge !== true) return null;
  if (state.standaloneMember) return null;
  const memberId = task.owner;
  if (!memberId) return null;
  if (!isExternalOwnerNode(findTaskOwner(task, state.snapshot?.nodes ?? []) ?? undefined, memberId)) return null;
  const workspaceRoot = state.workspaceRoot ?? "";
  const generation = state.sessionGeneration ?? 0;
  const scope = worktreeScope(state);
  let cache = controlsByContext.get(ctx);
  if (!cache) {
    cache = { scope, items: new Map() };
    controlsByContext.set(ctx, cache);
  }
  if (cache.scope !== scope) {
    cache.items.clear();
    cache.scope = scope;
  }
  const key = scope + ":" + task.id + ":" + memberId;
  const existing = cache.items.get(key);
  if (existing) {
    if (liveToken(ctx, workspaceRoot, state.boardId, generation, memberId, task.id) === null) {
      cache.items.delete(key);
      return null;
    }
    existing.refresh();
    return existing.wrap;
  }
  const controls = build(ctx, workspaceRoot, state.boardId, generation, memberId, task.id);
  cache.items.set(key, controls);
  return controls.wrap;
}

function build(ctx: ViewContext, workspaceRoot: string, boardId: string, generation: number, memberId: string, taskId: string): Controls {
  const { state } = ctx;
  const status = note("并行 Worktree 冲突预检与安全合入（不删除分支）。");
  status.dataset.role = "worktree-status";
  const strategy = el("select", "member-model-select") as HTMLSelectElement;
  strategy.setAttribute("aria-label", "合入策略");
  strategy.dataset.draftKey = "worktree-strategy:" + taskId;
  for (const [value, label] of [["squash", "Squash 合入"], ["merge", "Merge 合入"]] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    strategy.append(option);
  }
  const checkBtn = actionButton("冲突预检", () => void runCheck(true), "btn btn-ghost");
  const mergeBtn = actionButton("合入主工作区", () => void runMerge(), "btn btn-gold");
  const wrap = el("div", "worktree-actions");
  wrap.dataset.worktreeKey = boardId + ":" + taskId;
  const row = el("div", "retry-row");
  row.append(checkBtn, strategy, mergeBtn);
  wrap.append(row, status);

  let operationId = 0;
  const controls: Controls = {
    wrap, status, strategy, checkBtn, mergeBtn, armed: null, busy: "idle", lastHead: null,
    refresh: () => refreshConfirmation(),
  };

  function strategyValue(): MergeStrategy {
    return controls.strategy.value === "merge" ? "merge" : "squash";
  }

  function currentTarget(): WorktreeTarget | null {
    // A toolbar from another workspace, board or session generation must never report or act on this snapshot.
    if ((state.workspaceRoot ?? "") !== workspaceRoot || state.boardId !== boardId || (state.sessionGeneration ?? 0) !== generation) return null;
    const current = ctx.findTask(taskId);
    if (!current || current.owner !== memberId) return null;
    return worktreeTarget(boardId, memberId, current, strategyValue(), {
      worktreeHead: controls.lastHead,
      confirmationId: controls.armed?.confirmationId ?? null,
    });
  }

  function disarm(): void {
    controls.armed = null;
    if (controls.busy === "idle") controls.mergeBtn.textContent = "合入主工作区";
  }

  // The confirmation is bound to the pre-checked revision/owner/strategy/head and expires.
  function refreshConfirmation(): void {
    const armed = controls.armed;
    if (!armed) return;
    const current = currentTarget();
    if (!current) { disarm(); controls.status.textContent = "任务或负责人已变更，请重新预检。"; return; }
    const issue = confirmationIssue(armed.target, current, armed.expiresAt);
    if (issue !== null) {
      disarm();
      controls.status.textContent = issue;
    }
  }

  function setBusy(next: Busy): void {
    controls.busy = next;
    const idle = next === "idle";
    controls.checkBtn.disabled = !idle;
    controls.mergeBtn.disabled = !idle;
    controls.strategy.disabled = !idle;
    controls.checkBtn.textContent = next === "checking" ? "预检中…" : "冲突预检";
    if (next === "merging") controls.mergeBtn.textContent = "合入中…";
    else if (controls.armed) controls.mergeBtn.textContent = "再次点击确认合入";
    else controls.mergeBtn.textContent = "合入主工作区";
  }

  function busy(): Busy {
    return controls.busy;
  }

  function checkSummary(payload: Record<string, unknown>): string {
    const conflicts = Array.isArray(payload.conflict_files) ? payload.conflict_files : [];
    const outOfScope = Array.isArray(payload.out_of_scope_files) ? payload.out_of_scope_files : [];
    const changed = Array.isArray(payload.changed_files) ? payload.changed_files : [];
    const message = readString(payload.message) || (payload.can_merge === true ? "无冲突，可安全合入。" : "存在冲突或越界变更。");
    return [
      message,
      changed.length > 0 ? "净变更 " + changed.length + " 个文件" : "",
      conflicts.length > 0 ? "冲突文件：" + conflicts.join(", ") : "",
      outOfScope.length > 0 ? "越界文件：" + outOfScope.join(", ") : "",
    ].filter(Boolean).join(" · ");
  }

  function reportStaleOwner(): void {
    const current = ctx.findTask(taskId);
    if (current && current.owner !== memberId) controls.status.textContent = "任务或负责人已变更，请重新预检。";
  }

  async function runCheck(arm: boolean): Promise<void> {
    const token = liveToken(ctx, workspaceRoot, boardId, generation, memberId, taskId);
    if (!token) { reportStaleOwner(); return; }
    if (controls.busy !== "idle") return;
    // Clear any prior armed confirmation before reading targetKey so a failed re-check
    // can never leave a stale confirmation armed or break operationApplies matching.
    disarm();
    const target = currentTarget();
    if (!target) { controls.status.textContent = "任务或负责人已变更，无法预检。"; return; }
    const stamp = nextOperation(operationId, "check", targetKey(target));
    operationId = stamp.id;
    setBusy("checking");
    controls.status.textContent = "正在执行只读冲突预检（merge-tree）…";
    let applied = false;
    try {
      const result = await ctx.callServerTool("team_ui_worktree_check", {
        view_token: token, member_id: memberId, task_id: taskId, strategy: target.strategy,
      }, { timeout: 10_000 });
      const payload = payloadOf(result);
      const now = currentTarget();
      applied = now !== null && operationApplies(stamp, operationId, targetKey(now));
      if (!applied) return;
      if (result.isError || !payload) {
        controls.status.textContent = readString(readRecord(payload?.error)?.message) || "冲突预检失败。";
        disarm();
        return;
      }
      controls.lastHead = readString(payload.worktree_head) || controls.lastHead;
      const ok = payload.ok !== false;
      const canMerge = payload.can_merge === true;
      const scoped = payload.scoped !== false;
      const summary = checkSummary(payload);
      const confirmationId = readString(payload.confirmation_id) || null;
      if (arm && ok && canMerge && confirmationId !== null) {
        const expiresAt = readString(payload.confirmation_expires_at) || null;
        const latest = currentTarget();
        if (!latest) { disarm(); controls.status.textContent = "任务或负责人已变更，请重新预检。"; return; }
        controls.armed = {
          target: worktreeTarget(boardId, memberId, { id: latest.taskId, revision: latest.revision, owner: latest.owner }, strategyValue(), {
            worktreeHead: controls.lastHead, confirmationId,
          }),
          confirmationId, expiresAt,
        };
        controls.status.textContent = summary + " · 预检已绑定，再次点击合入主工作区（确认一次性有效）。";
        setBusy("idle");
      } else if (arm && ok && canMerge) {
        // A mergeable scoped task must come back with a one-shot token; arming without
        // one would only produce a guaranteed missing-confirmation rejection.
        disarm();
        controls.status.textContent = summary + " · 服务端未返回一次性确认，本次预检未绑定合入。";
        setBusy("idle");
      } else {
        disarm();
        // An unscoped task is not a conflict: the server already explains that a
        // human must merge, so do not imply the pre-check itself failed.
        controls.status.textContent = summary + (arm && scoped ? " · 预检未通过，未进入合入确认。" : "");
        setBusy("idle");
      }
    } catch {
      const now = currentTarget();
      applied = now !== null && operationApplies(stamp, operationId, targetKey(now));
      if (applied) { controls.status.textContent = "冲突预检失败。"; disarm(); }
    } finally {
      if (busy() === "checking") setBusy("idle");
      if (!applied && controls.busy === "idle" && controls.status.textContent === "正在执行只读冲突预检（merge-tree）…") {
        controls.status.textContent = "任务或策略已变更，本次预检结果已丢弃。";
      }
    }
  }

  async function runMerge(): Promise<void> {
    const token = liveToken(ctx, workspaceRoot, boardId, generation, memberId, taskId);
    if (!token) { reportStaleOwner(); return; }
    if (controls.busy !== "idle") return;
    if (!controls.armed) {
      // First press always re-runs the read-only pre-check; only a clean result arms the merge.
      await runCheck(true);
      return;
    }
    const current = currentTarget();
    if (!current) { disarm(); controls.status.textContent = "任务或负责人已变更，请重新预检。"; return; }
    const issue = confirmationIssue(controls.armed.target, current, controls.armed.expiresAt);
    if (issue !== null) { disarm(); controls.status.textContent = issue; return; }
    const confirmation = controls.armed;
    controls.armed = null; // One-shot: both success and failure consume the confirmation.
    const stamp = nextOperation(operationId, "merge", targetKey(current));
    operationId = stamp.id;
    setBusy("merging");
    controls.status.textContent = "正在合入主工作区…";
    try {
      const params: Record<string, unknown> = {
        view_token: token, member_id: memberId, task_id: taskId,
        strategy: current.strategy, confirmed: true,
      };
      if (confirmation.confirmationId !== null) params.confirmation_id = confirmation.confirmationId;
      const result = await ctx.callServerTool("team_ui_worktree_merge", params, { timeout: 20_000 });
      const latest = currentTarget();
      if (latest === null || !operationApplies(stamp, operationId, targetKey(latest))) {
        controls.status.textContent = "任务或策略已变更，本次合入结果未应用到当前界面。";
        return;
      }
      const payload = payloadOf(result);
      if (result.isError || !payload || payload.merged !== true) {
        const error = readRecord(payload?.error);
        const details = readRecord(error?.details);
        const confirmationState = readString(details?.confirmation);
        const failureOutcome = readString(details?.outcome);
        let message = readString(error?.message) || readString(payload?.message) || "Worktree 合入失败。";
        if (confirmationState === "stale") {
          message = "预检绑定已失效（任务/负责人/策略/提交已变化），请重新执行冲突预检后再合入。";
        } else if (confirmationState === "expired") {
          message = "预检确认已过期或已被使用，请重新执行冲突预检后再合入。";
        } else if (confirmationState === "missing") {
          message = "缺少一次性预检确认，请先执行冲突预检后再合入。";
        } else if (
          failureOutcome === "uncertain"
          || details?.timed_out === true
          || timeoutFailure(error)
          || timeoutFailure(payload)
        ) {
          message = formatUncertainMergeMessage(message);
        } else if (failureOutcome === "failed" && !message.includes("失败")) {
          message = "合入失败：" + message;
        }
        controls.status.textContent = message;
        ctx.showToast(message, "error");
      } else {
        const outcome = readString(payload.outcome);
        const rawMessage = readString(payload.message);
        let message: string;
        if (outcome === "staged") {
          message = rawMessage
            ? (rawMessage.includes("已暂存") ? rawMessage : "已暂存（尚未提交）：" + rawMessage)
            : "已暂存到主工作区（尚未提交），请检查 git status 后提交。";
        } else if (outcome === "committed") {
          message = rawMessage || "Worktree 已合入主工作区并提交。";
        } else {
          message = rawMessage || "Worktree 已安全合入主工作区。";
        }
        controls.status.textContent = message;
        ctx.showToast(message, "ok");
      }
    } catch (error) {
      const latest = currentTarget();
      if (latest === null || !operationApplies(stamp, operationId, targetKey(latest))) {
        controls.status.textContent = "任务或策略已变更，本次合入结果未应用到当前界面。";
        return;
      }
      const record = readRecord(error);
      const rawMessage = readString(record?.message) || (error instanceof Error ? error.message : "");
      const message = uncertainFailure(error)
        ? formatUncertainMergeMessage(timeoutFailure(error) ? (rawMessage || "请求超时。") : rawMessage)
        : "Worktree 合入失败。";
      controls.status.textContent = message;
      ctx.showToast(message, "error");
    } finally {
      if (busy() === "merging") setBusy("idle");
    }
  }

  // Changing the merge strategy invalidates the previous pre-check confirmation.
  strategy.addEventListener("change", () => {
    controls.armed = null;
    if (controls.busy === "idle") controls.mergeBtn.textContent = "合入主工作区";
    controls.status.textContent = "已切换合入策略，请重新执行冲突预检并再次确认合入。";
  });

  return controls;
}

import { backendMessage } from "./snapshot-reader.js";
import { setReaderCopy } from "./reading-mode.js";
import { t } from "./i18n/index.js";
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
type StatusKind = "notice" | "checking_preflight";
type FailureKind = "timeout" | "uncertain" | "failed";

interface ArmedConfirmation {
  target: WorktreeTarget;
  confirmationId: string | null;
  expiresAt: string | null;
}

interface Controls {
  wrap: HTMLElement;
  status: HTMLElement;
  statusKind: StatusKind;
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

const TIMEOUT_CODE_RE = /timeout|timed.?out/iu;
const UNVERIFIED_MERGE_RE = /合入结果待核实|\bmerge outcome (?:unverified|requires verification)\b/iu;
const UNKNOWN_MERGE_RE = /合入结果状态未知|\bmerge (?:outcome|state) (?:is )?unknown\b/iu;

/** Classify a merge failure before formatting its display message. */
function mergeFailureKind(...records: Array<Record<string, unknown> | null>): FailureKind | null {
  const evidence = records.flatMap(record => [readRecord(record?.details), record]);
  const timedOut = evidence.some(record => record?.timed_out === true || record?.timeout === true
    || TIMEOUT_CODE_RE.test(readString(record?.code)) || TIMEOUT_CODE_RE.test(readString(record?.name))
    || record?.outcome === "timed_out" || record?.outcome === "timeout");
  if (timedOut) return "timeout";
  if (evidence.some(record => record?.outcome === "uncertain" || /(?:^|[_-])uncertain$/iu.test(readString(record?.code)))) {
    return "uncertain";
  }
  if (evidence.some(record => record?.outcome === "failed")) return "failed";

  // Legacy hosts/transports may report only a human-readable error.
  const messages = evidence.map(record => readString(record?.message));
  if (!evidence.some(record => record?.timed_out === false || record?.timeout === false)
    && messages.some(message => /timeout|timed out|超时/iu.test(message))) return "timeout";
  if (messages.some(message => UNVERIFIED_MERGE_RE.test(message) || UNKNOWN_MERGE_RE.test(message))) return "uncertain";
  return null;
}

function formatUncertainMergeMessage(detail?: string): string {
  const base = detail?.trim() ?? "";
  const guidance = t("worktree.merge.uncertainGuidance");
  // Legacy and localized responses may already include the heading or full guidance.
  const hasHeading = UNVERIFIED_MERGE_RE.test(base) || UNKNOWN_MERGE_RE.test(base);
  const uncertainGuidanceApplied = ["HEAD", "git status", "MERGE_HEAD"].every(part => base.includes(part))
    && /切勿自动重试或强制回滚|\bdo not (?:auto-retry|retry automatically) or force[- ]rollback\b/iu.test(base);
  if (uncertainGuidanceApplied) return base;
  if (!base) return t("worktree.merge.formatUncertainMergeMessage.copy", { detail: guidance });
  const message = hasHeading ? base : t("worktree.merge.formatUncertainMergeMessage.copy", { detail: base });
  return message + " " + guidance;
}

function mergeSuccessKind(payload: Record<string, unknown>): "staged" | "committed" | null {
  if (payload.outcome === "staged" || payload.outcome === "committed") return payload.outcome;
  if (payload.staged === true) return "staged";
  if (payload.committed === true) return "committed";
  // Older success payloads did not distinguish the outcome; display their text as-is.
  return null;
}

function formatStagedMergeMessage(message: string): string {
  if (!message) return t("worktree.merge.formatStagedMergeMessage.copy");
  // Older and localized hosts may already identify the staged-only outcome.
  return /\bstaged\b|已暂存|已将改动 squash 暂存/iu.test(message) ? message : t("worktree.merge.formatStagedMergeMessage.copy2", { message });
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
  const status = setReaderCopy(note(""), null, () => t("worktree.merge.build.status"));
  status.dataset.role = "worktree-status";
  const strategy = el("select", "member-model-select") as HTMLSelectElement;
  setReaderCopy(strategy, "aria-label", () => t("worktree.merge.build.setAttribute"));
  strategy.dataset.draftKey = "worktree-strategy:" + taskId;
  for (const [value, label] of [["squash", "worktree.merge.build.strategyOption"], ["merge", "worktree.merge.build.strategyOption2"]] as const) {
    const option = document.createElement("option");
    option.value = value;
    setReaderCopy(option, null, () => t(label));
    strategy.append(option);
  }
  const checkBtn = actionButton(t("worktree.merge.build.checkBtn"), () => void runCheck(true), "btn btn-ghost");
  const mergeBtn = actionButton(t("worktree.merge.build.mergeBtn"), () => void runMerge(), "btn btn-gold");
  const wrap = el("div", "worktree-actions");
  wrap.dataset.worktreeKey = boardId + ":" + taskId;
  const row = el("div", "retry-row");
  row.append(checkBtn, strategy, mergeBtn);
  wrap.append(row, status);

  let operationId = 0;
  const controls: Controls = {
    wrap, status, statusKind: "notice", strategy, checkBtn, mergeBtn, armed: null, busy: "idle", lastHead: null,
    refresh: () => refreshConfirmation(),
  };

  function setStatus(message: () => string, kind: StatusKind = "notice"): void {
    controls.statusKind = kind;
    setReaderCopy(controls.status, null, message);
  }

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
    setBusy(controls.busy);
  }

  // The confirmation is bound to the pre-checked revision/owner/strategy/head and expires.
  function refreshConfirmation(): void {
    const armed = controls.armed;
    if (!armed) return;
    const current = currentTarget();
    if (!current) { disarm(); setStatus(() => t("worktree.merge.refreshConfirmation.setStatus")); return; }
    const issue = confirmationIssue(armed.target, current, armed.expiresAt);
    if (issue !== null) {
      disarm();
      setStatus(() => confirmationIssue(armed.target, current, armed.expiresAt) ?? issue);
    }
  }

  function setBusy(next: Busy): void {
    controls.busy = next;
    const idle = next === "idle";
    controls.checkBtn.disabled = !idle;
    controls.mergeBtn.disabled = !idle;
    controls.strategy.disabled = !idle;
    setReaderCopy(controls.checkBtn, null, () => t(controls.busy === "checking" ? "worktree.merge.setBusy.checkBtnTextContent" : "worktree.merge.build.checkBtn"));
    setReaderCopy(controls.mergeBtn, null, () => t(controls.busy === "merging" ? "worktree.merge.setBusy.mergeBtnTextContent"
      : controls.armed ? "worktree.merge.setBusy.mergeBtnTextContent2" : "worktree.merge.build.mergeBtn"));
  }

  function busy(): Busy {
    return controls.busy;
  }

  function checkSummary(payload: Record<string, unknown>): string {
    const conflicts = Array.isArray(payload.conflict_files) ? payload.conflict_files : [];
    const outOfScope = Array.isArray(payload.out_of_scope_files) ? payload.out_of_scope_files : [];
    const changed = Array.isArray(payload.changed_files) ? payload.changed_files : [];
    const message = backendMessage(payload) || (payload.can_merge === true ? t("worktree.merge.checkSummary.message") : t("worktree.merge.checkSummary.message2"));
    return [
      message,
      changed.length > 0 ? t("worktree.merge.checkSummary.copy", { changedCount: changed.length }) : "",
      conflicts.length > 0 ? t("worktree.merge.checkSummary.copy2", { conflicts: conflicts.join(", ") }) : "",
      outOfScope.length > 0 ? t("worktree.merge.checkSummary.copy3", { outOfScope: outOfScope.join(", ") }) : "",
    ].filter(Boolean).join(" · ");
  }

  function reportStaleOwner(): void {
    const current = ctx.findTask(taskId);
    if (current && current.owner !== memberId) setStatus(() => t("worktree.merge.refreshConfirmation.setStatus"));
  }

  async function runCheck(arm: boolean): Promise<void> {
    const token = liveToken(ctx, workspaceRoot, boardId, generation, memberId, taskId);
    if (!token) { reportStaleOwner(); return; }
    if (controls.busy !== "idle") return;
    // Clear any prior armed confirmation before reading targetKey so a failed re-check
    // can never leave a stale confirmation armed or break operationApplies matching.
    disarm();
    const target = currentTarget();
    if (!target) { setStatus(() => t("worktree.merge.runCheck.setStatus")); return; }
    const stamp = nextOperation(operationId, "check", targetKey(target));
    operationId = stamp.id;
    setBusy("checking");
    setStatus(() => t("worktree.merge.runCheck.setStatus2"), "checking_preflight");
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
        setStatus(() => backendMessage(payload?.error, t("worktree.merge.runCheck.setStatus3")));
        disarm();
        return;
      }
      controls.lastHead = readString(payload.worktree_head) || controls.lastHead;
      const ok = payload.ok !== false;
      const canMerge = payload.can_merge === true;
      const scoped = payload.scoped !== false;
      const summary = () => checkSummary(payload);
      const confirmationId = readString(payload.confirmation_id) || null;
      if (arm && ok && canMerge && confirmationId !== null) {
        const expiresAt = readString(payload.confirmation_expires_at) || null;
        const latest = currentTarget();
        if (!latest) { disarm(); setStatus(() => t("worktree.merge.refreshConfirmation.setStatus")); return; }
        controls.armed = {
          target: worktreeTarget(boardId, memberId, { id: latest.taskId, revision: latest.revision, owner: latest.owner }, strategyValue(), {
            worktreeHead: controls.lastHead, confirmationId,
          }),
          confirmationId, expiresAt,
        };
        setStatus(() => t("worktree.merge.runCheck.setStatus4", { summary: summary() }));
        setBusy("idle");
      } else if (arm && ok && canMerge) {
        // A mergeable scoped task must come back with a one-shot token; arming without
        // one would only produce a guaranteed missing-confirmation rejection.
        disarm();
        setStatus(() => t("worktree.merge.runCheck.setStatus5", { summary: summary() }));
        setBusy("idle");
      } else {
        disarm();
        // An unscoped task is not a conflict: the server already explains that a
        // human must merge, so do not imply the pre-check itself failed.
        setStatus(() => arm && scoped ? t("worktree.merge.runCheck.setStatus6", { summary: summary() }) : summary());
        setBusy("idle");
      }
    } catch {
      const now = currentTarget();
      applied = now !== null && operationApplies(stamp, operationId, targetKey(now));
      if (applied) { setStatus(() => t("worktree.merge.runCheck.setStatus3")); disarm(); }
    } finally {
      if (busy() === "checking") setBusy("idle");
      if (!applied && controls.busy === "idle" && controls.statusKind === "checking_preflight") {
        setStatus(() => t("worktree.merge.runCheck.setStatus7"));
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
    if (!current) { disarm(); setStatus(() => t("worktree.merge.refreshConfirmation.setStatus")); return; }
    const issue = confirmationIssue(controls.armed.target, current, controls.armed.expiresAt);
    if (issue !== null) {
      const { target, expiresAt } = controls.armed;
      disarm();
      setStatus(() => confirmationIssue(target, current, expiresAt) ?? issue);
      return;
    }
    const confirmation = controls.armed;
    controls.armed = null; // One-shot: both success and failure consume the confirmation.
    const stamp = nextOperation(operationId, "merge", targetKey(current));
    operationId = stamp.id;
    setBusy("merging");
    setStatus(() => t("worktree.merge.runMerge.setStatus"));
    try {
      const params: Record<string, unknown> = {
        view_token: token, member_id: memberId, task_id: taskId,
        strategy: current.strategy, confirmed: true,
      };
      if (confirmation.confirmationId !== null) params.confirmation_id = confirmation.confirmationId;
      const result = await ctx.callServerTool("team_ui_worktree_merge", params, { timeout: 20_000 });
      const latest = currentTarget();
      if (latest === null || !operationApplies(stamp, operationId, targetKey(latest))) {
        setStatus(() => t("worktree.merge.runMerge.setStatus2"));
        return;
      }
      const payload = payloadOf(result);
      if (result.isError || !payload || payload.merged !== true) {
        const error = readRecord(payload?.error);
        const details = readRecord(error?.details);
        const confirmationState = readString(details?.confirmation);
        const failure = mergeFailureKind(error, payload);
        const messageCopy = (): string => {
          const rawMessage = backendMessage(error, backendMessage(payload));
          let message = rawMessage || t("worktree.merge.runMerge.message");
          if (confirmationState === "stale") {
            message = t("worktree.merge.runMerge.message2");
          } else if (confirmationState === "expired") {
            message = t("worktree.merge.runMerge.message3");
          } else if (confirmationState === "missing") {
            message = t("worktree.merge.runMerge.message4");
          } else if (failure === "timeout" || failure === "uncertain") {
            message = formatUncertainMergeMessage(rawMessage || (failure === "timeout" ? t("worktree.merge.runMerge.message5") : ""));
          } else if (failure === "failed" && !/fail|失败/iu.test(message)) {
            // Keep the heading without duplicating an already localized error.
            message = t("worktree.merge.runMerge.message6", { message });
          }
          return message;
        };
        setStatus(messageCopy);
        ctx.showToast(messageCopy(), "error");
      } else {
        const rawMessage = () => backendMessage(payload);
        const outcome = mergeSuccessKind(payload);
        const message = () => outcome === "staged"
          ? formatStagedMergeMessage(rawMessage())
          : rawMessage() || (outcome === "committed" ? t("worktree.merge.runMerge.message7") : t("worktree.merge.runMerge.message8"));
        setStatus(message);
        ctx.showToast(message(), "ok");
      }
    } catch (error) {
      const latest = currentTarget();
      if (latest === null || !operationApplies(stamp, operationId, targetKey(latest))) {
        setStatus(() => t("worktree.merge.runMerge.setStatus2"));
        return;
      }
      const record = readRecord(error);
      const rawMessage = () => backendMessage(record);
      const failure = mergeFailureKind(record);
      const message = () => failure === "timeout" || failure === "uncertain"
        ? formatUncertainMergeMessage(rawMessage() || (failure === "timeout" ? t("worktree.merge.runMerge.message5") : ""))
        : t("worktree.merge.runMerge.message");
      setStatus(message);
      ctx.showToast(message(), "error");
    } finally {
      if (busy() === "merging") setBusy("idle");
    }
  }

  setBusy("idle");

  // Changing the merge strategy invalidates the previous pre-check confirmation.
  strategy.addEventListener("change", () => {
    controls.armed = null;
    setBusy(controls.busy);
    setStatus(() => t("worktree.merge.build.setStatus"));
  });

  return controls;
}

import { mergeArtifactPaths, normalizeReplacementArtifactPaths } from "../task-view.js";
import { DEFAULT_VERIFY_MAX_FAILURES, TeamError, type ArtifactWorkspaceMode, type CompactTaskView, type DeletedTaskReceipt } from "../types.js";
import type { TaskBoard } from "../task-board.js";
import type { Redactor } from "./config.js";
import { runVerifyOnce } from "./verify-lease.js";
import type { VerifyCommandOutcome } from "./verify-gate.js";

/**
 * P1-02: one completion service for every channel.
 *
 * The MCP board tools, the `--board` CLI and the external teammate tools used to
 * have their own completion code: verify here, update the journal there, wake a
 * reviewer only in the runtime. That divergence is how a reviewed task could be
 * published as completed without ever reaching a reviewer, and how two callers
 * completing the same revision both ran the verify command (P2-21). Completion is
 * one operation: validate handoff evidence, run the single leased verify attempt,
 * record the strike, settle the completion transition and report whether the
 * completed task still needs a verdict. Channels differ only in the hooks they
 * attach afterwards (automated review, wake queue) - never in the gate itself.
 */

export interface CompletionGateOptions {
  readonly board: TaskBoard;
  readonly taskId: string;
  readonly expectedRevision: number;
  readonly caller: string;
  readonly callerRole?: "lead" | "member";
  /** Author delivery note, already sanitized by the channel. */
  readonly output?: string;
  /** Normalized workspace-relative artifact references. */
  readonly artifactPaths?: readonly string[];
  /**
   * P1-4 (R17): replace the current artifact set instead of merging into it.
   * Requires a non-empty artifactPaths list; the gate refuses an empty clear.
   */
  readonly replaceArtifactPaths?: boolean;
  /** P1-4 (R17): workspace the references came from; unknown is never guessed. */
  readonly artifactWorkspaceMode?: ArtifactWorkspaceMode;
  /** Consecutive verify failures that block the task; resolved from runtime policy by the channel. */
  readonly verifyMaxFailures?: number;
  /** Workspace override for verify (external member sandbox); defaults to the board workspace. */
  readonly workspacePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly redact: Redactor;
  readonly signal?: AbortSignal;
  /** Called after the failure strike blocked the task. */
  readonly onVerifyBlocked?: (taskId: string, summary: string) => void | Promise<void>;
  /** Called after the completion transition landed (verify passed or none declared). */
  readonly onTaskCompleted?: (taskId: string, summary: string, revision: number, reviewRequired: boolean) => void | Promise<void>;
}

export interface CompletionGateResult {
  readonly task: CompactTaskView;
  readonly verifyOutcome?: VerifyCommandOutcome;
  /** True when the completed task is under review and cannot be accepted yet. */
  readonly reviewRequired: boolean;
}

/** Board rule: a configured reviewer with a non-zero round budget gates acceptance. */
export function viewRequiresReview(view: CompactTaskView): boolean {
  return view.review_model !== undefined && view.max_review_rounds !== 0;
}

/** updateTask only returns a receipt for the delete action; completion always yields a task view. */
function settledView(result: CompactTaskView | DeletedTaskReceipt): CompactTaskView {
  if (!("status" in result)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "completion unexpectedly returned a deleted task receipt");
  }
  return result;
}

/** Small counts read naturally in prose and keep the historical "three failures" wording. */
function smallCount(value: number): string {
  switch (value) {
    case 1:
      return "one";
    case 2:
      return "two";
    case 3:
      return "three";
    case 4:
      return "four";
    case 5:
      return "five";
    default:
      return String(value);
  }
}

function verifyHint(failures: number, maxFailures: number, blocked: boolean): string {
  if (blocked) {
    return `The task is blocked after ${smallCount(failures)} consecutive verify failures (limit ${smallCount(maxFailures)}); report the failure to Lead.`;
  }
  const remaining = Math.max(maxFailures - failures, 1);
  return `Fix the failure and complete again; ${remaining} more consecutive failure(s) block the task.`;
}

export async function completeTaskWithGate(options: CompletionGateOptions): Promise<CompletionGateResult> {
  const { board } = options;
  const caller = options.caller.trim();
  const callerRole = options.callerRole;
  // P2-1: validate and read in one journal transaction, before any verify or
  // write. This enforces the native complete-branch order (revision, then
  // permission, then in-progress) and accepts either legacy owner identity.
  const snapshot = await board.getCompletionSnapshot({
    taskId: options.taskId,
    expectedRevision: options.expectedRevision,
    caller,
    ...(callerRole === undefined ? {} : { callerRole }),
  });
  const { task, verifyDependencyBaseline } = snapshot;
  // Invalid handoffs must not run verification or record a verification failure.
  // P1-4 (R17): merging still fails closed on overflow; an explicit replacement has
  // to name 1-8 paths and can never clear the recorded set by omission.
  if (options.replaceArtifactPaths === true) {
    normalizeReplacementArtifactPaths(options.artifactPaths);
  } else {
    mergeArtifactPaths(task.artifact_paths, options.artifactPaths ?? []);
  }
  // Resolve the effective policy once: verify strikes and a task that declares a
  // reviewer without its own round cap both depend on it. maxReviewRounds=0
  // means "accept immediately", so completion must not park it in_review.
  const runtimePolicy = await import("../runtime-policy.js");
  const resolvedPolicy = runtimePolicy.resolveRuntimePolicy({ workspaceRoot: board.workspaceRoot });
  const verifyMaxFailures = options.verifyMaxFailures ?? resolvedPolicy.verifyMaxConsecutiveFailures;
  const effectiveMaxReviewRounds = task.review_model === undefined
    ? undefined
    : task.max_review_rounds ?? resolvedPolicy.maxReviewRounds;
  const base = {
    taskId: options.taskId,
    expectedRevision: options.expectedRevision,
    caller,
    ...(callerRole === undefined ? {} : { callerRole }),
    ...(options.output === undefined ? {} : { output: options.output }),
    ...(options.artifactPaths === undefined ? {} : { artifactPaths: [...options.artifactPaths] }),
    ...(options.replaceArtifactPaths === undefined ? {} : { replaceArtifactPaths: options.replaceArtifactPaths }),
    ...(options.artifactWorkspaceMode === undefined ? {} : { artifactWorkspaceMode: options.artifactWorkspaceMode }),
    ...(effectiveMaxReviewRounds === undefined ? {} : { effectiveMaxReviewRounds }),
  };
  const verifyCmd = task.verify_cmd;
  // Only the runtime supplies the hook that starts a reviewer. The snapshot
  // above has already rejected stale, unauthorized and inactive requests.
  if (effectiveMaxReviewRounds !== undefined && effectiveMaxReviewRounds > 0 && !options.onTaskCompleted) {
    throw new TeamError("TEAM_REVIEW_EXECUTOR_UNAVAILABLE",
      `任务 ${task.id}@${task.revision} 需要自动审阅，当前入口没有可用的审阅执行器，任务仍在进行中。` +
      '请先读取最新版本，用 team_task_update(action="edit")（CLI 用 --board progress）只保存未登记的进展和产物路径。' +
      "不要重复调用 complete，也不要换入口重试。保存失败也要停止，把任务 ID、最新版本、产物路径和失败原因交给 Lead 接管。",
      { task_id: task.id, current_revision: task.revision, retryable: false });
  }
  if (verifyCmd === undefined) {
    const updated = settledView(await board.updateTask({ ...base, action: "complete" }));
    const summary = options.output !== undefined && options.output.trim().length > 0 ? options.output : "completed";
    await options.onTaskCompleted?.(task.id, summary, updated.revision, viewRequiresReview(updated));
    return { task: updated, reviewRequired: viewRequiresReview(updated) };
  }
  const outcome = await runVerifyOnce({
    command: verifyCmd,
    workspaceRoot: options.workspacePath ?? board.workspaceRoot,
    stateDir: board.stateDir,
    boardId: board.boardId,
    taskId: task.id,
    revision: task.revision,
    ...(verifyDependencyBaseline === undefined ? {} : { dependencyBaseline: verifyDependencyBaseline }),
    attempt: (task.verify_failures ?? 0) + 1,
    ...(task.verify_timeout_seconds === undefined ? {} : { timeoutSeconds: task.verify_timeout_seconds }),
    redact: options.redact,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (outcome.aborted || options.signal?.aborted === true) {
    throw options.signal?.reason ?? new Error("verify_cmd aborted");
  }
  const verifyGuard = verifyDependencyBaseline === undefined
    ? {}
    : { expectedVerifyDependencyBaseline: verifyDependencyBaseline };
  if (!outcome.passed) {
    const recorded = await board.recordVerifyFailure({
      ...verifyGuard,
      taskId: task.id,
      expectedRevision: options.expectedRevision,
      caller,
      ...(callerRole === undefined ? {} : { callerRole }),
      output: outcome.summary,
      summary: outcome.summary,
      maxFailures: verifyMaxFailures,
    });
    if (recorded.blocked) await options.onVerifyBlocked?.(task.id, outcome.summary);
    throw new TeamError("TEAM_TASK_BLOCKED", `verify_cmd failed for ${task.id}: ${outcome.summary}`, {
      task_id: task.id,
      exit_code: outcome.exitCode,
      verify_failures: recorded.failures,
      blocked: recorded.blocked,
      current_revision: recorded.task.revision,
      output: outcome.output,
      hint: verifyHint(recorded.failures, verifyMaxFailures, recorded.blocked),
      ...(outcome.spillPath === undefined ? {} : { spill_path: outcome.spillPath }),
    });
  }
  const authorNote = options.output !== undefined && options.output.trim().length > 0 ? options.output : undefined;
  const merged = authorNote === undefined
    ? outcome.summary
    : `${authorNote}\n${outcome.summary}`;
  const updated = settledView(await board.updateTask({
    ...base,
    ...verifyGuard,
    action: "complete",
    output: options.redact(merged),
    verifyAttempts: (task.verify_attempts ?? 0) + 1,
    verifySummary: options.redact(outcome.summary),
    ...(authorNote === undefined ? {} : { authorOutput: options.redact(authorNote) }),
  }));
  await options.onTaskCompleted?.(task.id, outcome.summary, updated.revision, viewRequiresReview(updated));
  return { task: updated, verifyOutcome: outcome, reviewRequired: viewRequiresReview(updated) };
}

/** Default failure limit for channels without a runtime policy. */
export const COMPLETION_GATE_DEFAULT_MAX_FAILURES = DEFAULT_VERIFY_MAX_FAILURES;

import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

import { TASK_STATUS_REASONS, TeamError, type CompactTaskView } from "../types.js";
import type { WakeKind } from "../wake-queue.js";
import type { RuntimeDelivery } from "./runtime-delivery.js";
import { errorMessageOf } from "./runtime-errors.js";
import type { RuntimeMembers } from "./runtime-members.js";
import type { RuntimeRecovery } from "./runtime-recovery.js";
import { countToolCalls, reviewReply } from "./runtime-messages.js";
import type { RuntimeRuns } from "./runtime-runs.js";
import { collectTaskRefs, MAX_SUMMARY_LENGTH, MEMBER_ID_PREFIX, nowIso } from "./runtime-state.js";
import type { MemberRecord } from "./runtime-state.js";
import { budgetExceededByTurns, budgetExceededByUsage } from "./runtime-usage.js";

type ReviewReply = ReturnType<typeof reviewReply>;

interface RuntimeReviewDeps {
  readonly delivery: Pick<RuntimeDelivery, "deliverMessage">;
  readonly members: Pick<RuntimeMembers, "spawnReviewer" | "terminateMember" | "isTerminating">;
  readonly runs: Pick<RuntimeRuns, "captureRunEpoch">;
  readonly recovery: Pick<RuntimeRecovery, "acquireRecoveryLock" | "executionSnapshots">;
  queueWake(
    record: Pick<MemberRecord, "state" | "memberId" | "redact"> & { killed?: boolean },
    kind: WakeKind, text: string,
  ): Promise<void>;
  deliverReviewRework: RuntimeDelivery["deliverReviewRework"];
  retireReviewer(reviewer: MemberRecord): Promise<void>;
}

// Existing reviewer identities bind execution evidence to one round and revision.
export function reviewerName(taskId: string, round: number, revision: number): string {
  return `rev-${taskId.replace(/[^a-z0-9]/giu, "")}-r${round}-v${revision}`;
}

/** Explains whether the exhausted submission can still be reviewed manually. */
export function exhaustedReviewReason(taskId: string, revision: number, currentRounds: number): string {
  return `Automated review rounds for ${taskId}@${revision} are exhausted. ` + (currentRounds < 10
    ? "Lead can review this submission manually."
    : "The 10-round review limit has been reached; Lead must use action=reopen to start a new review cycle.");
}

/** Owns the in-process submission and verdict/retirement gates for automated review. */
export class RuntimeReview {
  private readonly finalizedReviews = new WeakSet<MemberRecord>();
  private readonly submittedReviewEpoch = new WeakMap<MemberRecord, number>();
  private readonly deps: RuntimeReviewDeps;

  constructor(deps: RuntimeReviewDeps) {
    this.deps = deps;
  }

  isReviewFinalized(reviewer: MemberRecord): boolean {
    return this.finalizedReviews.has(reviewer);
  }

  async onTaskCompleted(
    record: MemberRecord, taskId: string, summary: string, revision: number, reviewRequired: boolean,
  ): Promise<void> {
    // P1-02: "completed" never means "accepted" when an independent verdict is due.
    if (reviewRequired) this.submittedReviewEpoch.set(record, this.deps.runs.captureRunEpoch(record));
    await this.deps.queueWake(record, reviewRequired ? "message" : "completed", reviewRequired
      ? `Submitted ${taskId}@${revision} for independent review (not accepted yet): ${summary}`
      : "Completed " + taskId + ": " + summary);
    const gate = await this.triggerAutomatedReviewIfConfigured(record, taskId, revision);
    if (gate === "not_required" && record.autoClaim) await this.tryAutoClaimNextTask(record);
  }

  noteReviewTurnEnd(record: MemberRecord, event: Extract<AgentEvent, { type: "turn_end" }>): void {
    const message = event.message;
    // Queued messages can start another turn before agent_end. Keep failures
    // for the entire review, but ignore prose accompanying a real tool call.
    if (record.reviewTaskId && message.role === "assistant") {
      const toolCalls = countToolCalls(message);
      // Anthropic maps pause_turn to stop, but the reply still needs continuation.
      const normal = message.rawStopReason !== "pause_turn" &&
        (message.stopReason === "stop" || (message.stopReason === "toolUse" && toolCalls > 0));
      if (!normal || message.errorMessage || event.toolResults.length !== toolCalls) record.reviewEvidenceFailed = true;
    }
  }

  noteReviewToolEnd(record: MemberRecord, event: Pick<Extract<AgentEvent, { type: "tool_execution_end" }>, "isError">): void {
    if (record.reviewTaskId && event.isError) record.reviewEvidenceFailed = true;
  }

  noteReviewAgentEnd(record: MemberRecord, last: AssistantMessage | null, messages: readonly AgentMessage[]): void {
    // An agent can become idle after a deferred or tool-only answer. Only a
    // normal final reply is a verdict; intermediate tool turns are not final.
    if (record.reviewTaskId) {
      if (last?.stopReason !== "stop" || last.rawStopReason === "pause_turn" || messages.at(-1) !== last ||
          countToolCalls(last) > 0 || last.errorMessage) {
        record.reviewEvidenceFailed = true;
      } else if (!record.reviewEvidenceFailed) {
        record.reviewReply = reviewReply(last, record.redact);
      }
    }
  }

  /**
   * A normal idle completion still has to tell the truth about acceptance: tasks
   * this member completed that wait for an independent verdict are completed but
   * not accepted, and the wake names them instead of implying the work shipped.
   */
  async queueRunCompletedWake(record: MemberRecord): Promise<void> {
    const submitted = this.submittedReviewEpoch.get(record) === this.deps.runs.captureRunEpoch(record);
    const summary = record.lastSummary ?? "External teammate finished its turn.";
    let gate = submitted ? "Author turn ended; see the independent review for acceptance." : "";
    try {
      const { claimed, pendingReview } = await record.board.readMemberWork(record.memberId);
      if (claimed) gate = "Turn ended with work still in progress; check the task board.";
      if (pendingReview.length > 0) {
        gate = `Awaiting independent review (not accepted): ${pendingReview
          .map((task) => `${task.id}@${task.revision}`).join(", ")}.`;
      }
    } catch {
      gate = "Turn ended; acceptance unknown. Check the task board.";
    }
    // Put the gate before the bounded summary so a long author note cannot hide it.
    await this.deps.queueWake(record, gate ? "message" : "completed", gate ? `${gate} ${summary}` : summary);
  }

  /**
   * M2.1: Opt-in Self-Claim — after completing a task (and passing verify_cmd),
   * automatically claim the next ready, unowned pending task that fits the member's
   * read_only & tool permissions, and queue a follow-up prompt.
   */
  async tryAutoClaimNextTask(record: MemberRecord): Promise<void> {
    if (record.killed || record.budgetReached) return;
    if (budgetExceededByTurns(record) || budgetExceededByUsage(record)) return;
    try {
      // Enumerate every matching page: the first 20 rows may all be ineligible,
      // while a claimable task sits on a later page.
      const refs = await collectTaskRefs(record.board, { status: "pending", unowned: true, ready: true });
      for (const ref of refs) {
        const fresh = await record.board.getTask({ taskId: ref.id }).catch(() => null);
        if (fresh === null || fresh.status !== "pending" || fresh.owner !== null) continue;
        const candidate = fresh;
        // Respect read_only constraint: read-only members must not claim write-scoped implementation tasks.
        if (record.readOnly && candidate.write_scopes.length > 0) continue;
        // Respect tool whitelist: if a task has write_scopes, member must have at least one write tool.
        if (candidate.write_scopes.length > 0 && !record.allowedTools.some((t) => t === "write_file" || t === "edit_file")) {
          continue;
        }
        let claimed: CompactTaskView;
        try {
          const claimResult = await record.board.updateTask({
            taskId: candidate.id,
            expectedRevision: candidate.revision,
            action: "claim",
            caller: record.memberId,
            callerRole: "member",
          });
          if ("deleted" in claimResult) continue;
          claimed = claimResult;
        } catch (claimError) {
          // R16: only a definite claim-race loss may move on to the next candidate;
          // unfinished_dependencies or other errors enter re-read confirmation.
          const code = claimError instanceof TeamError ? claimError.code : undefined;
          const blockedReason = claimError instanceof TeamError ? claimError.details?.reason : undefined;
          const raceLost = code === "TEAM_TASK_STALE_REVISION"
            || code === "TEAM_TASK_NOT_FOUND"
            || (code === "TEAM_TASK_BLOCKED" && blockedReason === "claim_requires_pending");
          if (raceLost) continue;
          // R16: an unconfirmed write may have landed. Re-read before doing anything
          // else so this member can never claim a second task by accident.
          const reread = await record.board.getTask({ taskId: candidate.id }).catch(() => null);
          if (reread !== null && reread.status === "in_progress" && reread.owner === record.memberId) {
            claimed = reread;
          } else if (reread !== null && reread.status === "in_progress") {
            continue;
          } else {
            await this.deps.queueWake(
              record,
              "error",
              `Auto-claim stopped: the claim of ${candidate.id} could not be confirmed (${errorMessageOf(claimError)}); Lead must check the board.`,
            ).catch(() => undefined);
            return;
          }
        }
        record.runFile?.append({
          ts: nowIso(),
          member_id: record.memberId,
          event: "auto_claimed",
          task_id: claimed.id,
          write_scopes: claimed.write_scopes,
        });
        const scopeNote = claimed.write_scopes.length > 0
          ? `Write scopes locked to: ${claimed.write_scopes.join(", ")}.`
          : "No write_scopes declared (read-only/coordination task).";
        const followUp = `[Auto-Claimed Next Ready Task: ${claimed.id}]\nSubject: ${claimed.subject}\n${scopeNote}\nProceed with ${claimed.id} and call team_task_update(action="complete") when finished.`;
        try {
          await this.deps.delivery.deliverMessage(record.board, { memberId: record.memberId, message: followUp, deliveryMode: "follow_up" }, "lead");
        } catch (error) {
          // The claim and the prompt are one action: if the prompt cannot be delivered,
          // never leave the task silently owned/in_progress. Interrupt it observably and
          // wake the Lead, then stop claiming more work for this turn.
          const interruptOutcome = await record.board.markTaskInterrupted({
            taskId: claimed.id,
            reason: "auto_claim_delivery_failed",
            expectedOwner: record.memberId,
            expectedRevision: claimed.revision,
          }).then(
            (task) => ({ ok: true as const, task }),
            (interruptError: unknown) => ({ ok: false as const, error: interruptError }),
          );
          const compensation = !interruptOutcome.ok
            ? `the interrupt could not be confirmed (${errorMessageOf(interruptOutcome.error)})`
            : interruptOutcome.task === null
              ? "the interrupt was not confirmed because the ownership or revision changed"
              : "the task is interrupted";
          await this.deps.queueWake(
            record,
            "error",
            `Auto-claimed ${claimed.id} but could not deliver it: ${errorMessageOf(error)}; ${compensation}, Lead must check the board.`,
          ).catch(() => undefined);
        }
        return;
      }
    } catch {
      // Never fail completion because auto-claim lookup failed.
    }
  }

  /**
   * M2.4: Fresh-Context Review Gate — when a task declaring `review_model` completes,
   * automatically spawn a fresh, read-only reviewer member.
   */
  private async triggerAutomatedReviewIfConfigured(
    worker: MemberRecord,
    taskId: string,
    completedRevision: number,
  ): Promise<"not_required" | "deferred"> {
    let reviewRevision: number | undefined;
    let release: (() => Promise<void>) | null = null;
    try {
      const submitted = await worker.board.getTask({ taskId });
      if (submitted.status !== "completed" || submitted.revision !== completedRevision || submitted.owner !== worker.memberId) {
        return "deferred";
      }
      if (!submitted.review_model || (submitted.max_review_rounds ?? worker.policy.maxReviewRounds) <= 0) return "not_required";
      // Serialize startup with recovery/redispatch. A missing local member is
      // not enough to establish that another process did not take this round.
      release = await this.deps.recovery.acquireRecoveryLock(worker.state, true);
      if (release === null) return "deferred";
      const task = await worker.board.getTask({ taskId });
      if (task.status !== "completed" || task.revision !== completedRevision || task.owner !== worker.memberId) {
        return "deferred";
      }
      const maxRounds = Math.min(3, task.max_review_rounds ?? worker.policy.maxReviewRounds);
      if (!task.review_model) return "not_required";
      // A zero round budget is persisted as max_review_rounds=0 by the completion
      // gate, so such a task is accepted there and never parked in_review. Never
      // fabricate a verdict here: no reviewer ran.
      if (maxRounds <= 0) return "not_required";
      // Match redispatch. Equality still allows the final review of a fix.
      const currentRounds = task.review_rounds ?? 0;
      if (currentRounds > maxRounds) {
        if (task.review_status !== "in_review") {
          // Legacy submissions have no in_review reservation to settle.
          await this.deps.queueWake(worker, "error",
            `Review of ${taskId}@${completedRevision} is pending after ${currentRounds} rounds. Lead must inspect and use action=reopen to start a new cycle.`);
          return "deferred";
        }
        const reason = exhaustedReviewReason(taskId, completedRevision, currentRounds);
        // This hold does not consume a verdict round. Passing the current round
        // explicitly keeps the next manual round available (up to the hard cap).
        const held = await worker.board.recordReviewOutcome({
          taskId, expectedRevision: completedRevision, reviewStatus: "changes_requested",
          reviewRounds: currentRounds, reviewOutput: reason, blockReason: TASK_STATUS_REASONS.reviewMaxRoundsExceeded,
          manualReviewRequired: true, appendHistory: false,
        });
        if (held) await this.deps.queueWake(worker, "error", reason);
        return "deferred";
      }
      const name = reviewerName(taskId, currentRounds + 1, task.revision);
      const memberId = MEMBER_ID_PREFIX + name;
      const evidence = await this.deps.recovery.executionSnapshots(worker.state);
      if (evidence.degraded || worker.state.members.has(memberId)
        || [...evidence.snapshots.values()].some((snapshot) => snapshot.review_task_id === taskId
          && (snapshot.review_task_revision === task.revision
            || (snapshot.review_task_revision === undefined && snapshot.member_id === memberId)))) return "deferred";

      // The journal CAS reserves this completion, not the task id. A manual reopen
      // can start a new review even while the old reviewer is still streaming.
      // v0.6.3 (P1-02): completion itself now reserves review_status=in_review in the
      // same journal transition, so a normal completion must not be re-recorded (that
      // would double count review attempts). Pre-upgrade journal states still get the
      // explicit reservation here.
      const inReviewTask = task.review_status === "in_review"
        ? task
        : await worker.board.recordReviewOutcome({
            taskId,
            reviewStatus: "in_review",
            expectedRevision: completedRevision,
          });
      if (inReviewTask === null) return "deferred";
      reviewRevision = inReviewTask.revision;
      const round = currentRounds + 1;
      await this.deps.members.spawnReviewer(worker.board, inReviewTask, worker.redact, {
        name: reviewerName(taskId, round, reviewRevision),
        modelAlias: task.review_model,
        rolePrompt: "Independent read-only code reviewer (fresh context).",
        readOnly: true,
        contextMode: "fresh",
        reviewTaskId: task.id,
        reviewWorkerId: worker.memberId,
        reviewTaskRevision: reviewRevision,
        ...(worker.toolWorkspaceRoot ? { toolWorkspaceRoot: worker.toolWorkspaceRoot } : {}),
        ...(worker.injectedStreamFn ? { streamFn: worker.injectedStreamFn } : {}),
      });
    } catch (error) {
      if (error instanceof TeamError && error.code === "TEAM_TASK_STALE_REVISION") return "deferred";
      // A duplicate member or a failed liveness publication is ambiguous;
      // leave the submission unknown instead of granting a manual fallback.
      const uncertain = error instanceof TeamError && (error.code === "TEAM_EXTERNAL_MEMBER_EXISTS"
        || (error.code === "TEAM_CONFLICT" && error.details.reason === "execution-evidence-unavailable"));
      const reason = `Review of ${taskId}@${completedRevision} could not start. Lead must inspect the submission and reviewer evidence. `
        + "Wait and refresh if the board has not confirmed that manual review is available.";
      if (reviewRevision !== undefined && !uncertain) {
        try {
          const held = await worker.board.recordReviewOutcome({
            taskId, expectedRevision: reviewRevision, reviewStatus: "changes_requested",
            reviewVerdict: "invalid", reviewOutput: reason, blockReason: TASK_STATUS_REASONS.reviewFailed,
            manualReviewRequired: true,
          });
          if (!held) return "deferred";
        } catch (writeError) {
          if (writeError instanceof TeamError && writeError.code === "TEAM_TASK_STALE_REVISION") return "deferred";
          // Persistence is uncertain; still alert Lead, never resubmit.
        }
      }
      await this.deps.queueWake(worker, "error", `${reason} ${errorMessageOf(error)}`);
    } finally {
      await release?.();
    }
    return "deferred";
  }

  /** Processes the verdict of an automated fresh-context reviewer once it settles idle. */
  async finalizeAutomatedReview(reviewer: MemberRecord): Promise<void> {
    const taskId = reviewer.reviewTaskId;
    const expectedRevision = reviewer.reviewTaskRevision;
    if (!taskId || expectedRevision === undefined) return;
    // One reviewer settles exactly once. A kill and an idle settle may race, and a
    // second transition would reopen or block a task whose verdict already landed.
    if (this.finalizedReviews.has(reviewer)) return;
    this.finalizedReviews.add(reviewer);
    const state = reviewer.state;
    // This settlement owns the outcome even if kill retires its reviewer mid-write.
    const taskNotice = { state, memberId: reviewer.memberId, redact: reviewer.redact };
    try {
      const task = await reviewer.board.getTask({ taskId });
      if (task.status !== "completed" || task.review_status !== "in_review" || task.revision !== expectedRevision) return;
      const parsed: ReviewReply = reviewer.status === "idle" && !reviewer.reviewEvidenceFailed && reviewer.reviewReply
        ? reviewer.reviewReply
        : { verdict: "invalid", reason: "reviewer_failed", text: "" };
      const currentRounds = task.review_rounds ?? 0;
      const maxRounds = Math.min(3, task.max_review_rounds ?? reviewer.policy.maxReviewRounds);
      const reviewerModel = reviewer.modelAlias;

      if (parsed.verdict === "approved") {
        const finalStatus = currentRounds > 0 ? "caught_and_fixed" : "passed";
        // The author's delivery note stays in task.output; the verdict is stored apart (P1-03).
        const result = await reviewer.board.recordReviewOutcome({
          taskId,
          reviewStatus: finalStatus,
          expectedRevision,
          reviewVerdict: "approved",
          reviewRounds: currentRounds + 1,
          reviewOutput: parsed.text,
          model: reviewerModel,
        });
        if (result === null) return;
        await this.deps.queueWake(taskNotice, "completed", `Review approved ${taskId} (${result.review_status ?? "passed"}).`);
        const workerId = reviewer.reviewWorkerId;
        const worker = workerId ? state.members.get(workerId) : undefined;
        if (worker && worker.autoClaim && !worker.killed && !worker.budgetReached) {
          await this.tryAutoClaimNextTask(worker);
        }
        return;
      }

      if (parsed.verdict === "changes_requested" && currentRounds < maxRounds) {
        const nextRound = currentRounds + 1;
        const workerId = reviewer.reviewWorkerId;
        const worker = workerId ? state.members.get(workerId) : undefined;
        // P1-04: rework is a durable handoff, not a best-effort P2P chat. Without a live
        // author there is nobody to deliver to: keep the completed task blocked with an
        // explicit reason instead of reopening it into an ownerless pending state.
        if (!workerId || !worker || worker.killed || worker.agent === null) {
          const held = await reviewer.board.recordReviewOutcome({
            taskId,
            reviewStatus: "changes_requested",
            expectedRevision,
            reviewVerdict: "changes_requested",
            reviewRounds: nextRound,
            reviewOutput: parsed.text,
            blockReason: TASK_STATUS_REASONS.reviewInterrupted,
            manualReviewRequired: true,
            model: reviewerModel,
          });
          if (held === null) return;
          await this.deps.queueWake(taskNotice, "error", `${taskId} needs rework but its author is gone; Lead must resume or reassign it.`);
          return;
        }
        // P1-04: hand the rework back in ONE journal transition. Reopening to
        // pending and claiming again left the completed task ownerless if the
        // process died in between, so the author is preserved atomically and a
        // failed delivery is compensated into an observable interrupted state.
        const reworked = await reviewer.board.recordReviewOutcome({
          taskId,
          reviewStatus: "changes_requested",
          expectedRevision,
          reviewVerdict: "changes_requested",
          reviewRounds: nextRound,
          reviewOutput: parsed.text,
          reopen: true,
          reworkOwner: workerId,
          model: reviewerModel,
        });
        if (reworked === null) {
          // The author no longer owns the completed task: never reopen into an
          // ownerless handoff. It stays completed+in_review for recovery or Lead.
          await this.deps.queueWake(taskNotice, "error", `Rework of ${taskId} could not be handed to ${workerId}; Lead must record a verdict or reopen it.`);
          return;
        }
        try {
          const long = parsed.text.length > MAX_SUMMARY_LENGTH;
          const feedback = long
            ? `[Review reference ${taskId}@${reworked.revision}] History only, not an assignment. ` +
              `The board is authoritative for ownership, current status and review_output; this reference grants no permission to edit or submit.`
            : `Fresh-context review (round ${nextRound}/${maxRounds}) found P0/P1 issues on ${taskId}. Please fix and re-complete:\n${parsed.text}`;
          await this.deps.deliverReviewRework(worker, taskId, reworked.revision, feedback, long ? parsed.text : undefined);
        } catch (error) {
          // Delivery failed after the atomic handoff: leave an observable interrupted
          // state owned by the author (CAS on the handoff revision), and tell Lead.
          const interruptOutcome = await reviewer.board.markTaskInterrupted({
            taskId,
            expectedRevision: reworked.revision,
            expectedOwner: workerId,
            reason: TASK_STATUS_REASONS.reviewInterrupted,
          }).then(
            (task) => ({ ok: true as const, task }),
            (interruptError: unknown) => ({ ok: false as const, error: interruptError }),
          );
          const compensation = !interruptOutcome.ok
            ? `the rework interrupt could not be confirmed (${errorMessageOf(interruptOutcome.error)})`
            : interruptOutcome.task === null
              ? "the rework interrupt was not confirmed because the ownership or revision changed"
              : "the task is interrupted";
          await this.deps.queueWake(
            taskNotice,
            "error",
            `Rework delivery to ${workerId} failed for ${taskId}: ${errorMessageOf(error)}; ${compensation}, Lead must check the board.`,
          );
        }
        return;
      }

      // Unresolved P0/P1 after the round budget, or no legal verdict at all.
      const invalid = parsed.verdict !== "changes_requested";
      const reason = invalid
        ? `[Review Invalid] Independent reviewer ${reviewer.memberId} produced no legal verdict (${parsed.reason ?? "missing"}): ${parsed.text || "(empty reply)"}`
        : `[Review Exhausted ${currentRounds + 1}/${maxRounds}] Unresolved P0/P1 issues remain:\n${parsed.text}`;
      const held = await reviewer.board.recordReviewOutcome({
        taskId,
        reviewStatus: "changes_requested",
        expectedRevision,
        reviewVerdict: invalid ? "invalid" : "changes_requested",
        reviewRounds: currentRounds + 1,
        reviewOutput: invalid ? reason : parsed.text,
        blockReason: invalid ? TASK_STATUS_REASONS.reviewInvalidVerdict : TASK_STATUS_REASONS.reviewMaxRoundsExceeded,
        manualReviewRequired: true,
        model: reviewerModel,
      });
      // The persisted task owns this alert even after its reviewer was killed.
      if (held) await this.deps.queueWake(taskNotice,
        "error", `${taskId} requires Lead decision: ${reason.slice(0, 300)}`);
    } catch (error) {
      if (error instanceof TeamError && error.code === "TEAM_TASK_STALE_REVISION") {
        // Task was reopened or modified while the reviewer was running; drop the stale verdict.
        return;
      }
      if (error instanceof TeamError && error.code === "TEAM_TASK_PERSISTENCE_UNCONFIRMED" && error.details.applied === true) {
        // The event is already appended. Do not retry or report that it was never written.
        const phase = error.details.durable === true ? "verification failed after sync" : "durability unconfirmed";
        await this.deps.queueWake(taskNotice, "error", `Review of ${taskId} appended, ${phase}. Lead must check the board.`);
        return;
      }
      await this.deps.queueWake(taskNotice, "error", `Could not record review of ${taskId}: ${errorMessageOf(error)}`);
    } finally {
      delete reviewer.reviewReply;
      // P2-03: a one-shot reviewer must not keep borrowing the author's workspace lease
      // (or a live agent handle) after its verdict is final.
      await this.deps.retireReviewer(reviewer);
    }
  }

  /** Releases a one-shot reviewer: abort, flush its record and free the borrowed workspace lease. */
  async retireReviewer(reviewer: MemberRecord): Promise<void> {
    if (reviewer.killed || reviewer.killPromise !== null || this.deps.members.isTerminating(reviewer)) return;
    try {
      await this.deps.members.terminateMember(reviewer);
    } catch {
      // Disposal is best effort; the verdict above is already durable.
    }
  }
}

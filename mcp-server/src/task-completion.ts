/**
 * Acceptance and review-verdict rules shared by the task board, the MCP/CLI
 * completion paths, the external-member bridge and the runtime review loop.
 *
 * v0.6.3 (P1-02/P1-03/P1-09): a completed task is NOT accepted merely because
 * its author called complete. Acceptance is a board predicate: the exact
 * accepted content revision must carry a valid independent verdict, and any
 * later substantive mutation invalidates it until an explicit reopen.
 */
import { createHash } from "node:crypto";
import {
  MAX_OUTPUT_LENGTH,
  MAX_REVIEW_HISTORY,
  REVIEW_BLOCKING_REASONS,
  TASK_STATUS_REASONS,
  type ReviewEligibility,
  type ReviewHistoryEntry,
  type TaskReviewStatus,
  type TaskReviewVerdict,
  type TeamTask,
} from "./types.js";

/** Only a task with a configured reviewer and a non-zero round cap needs review. */
export function reviewRequired(task: Pick<TeamTask, "reviewModel" | "maxReviewRounds">): boolean {
  if (task.reviewModel === undefined) return false;
  return (task.maxReviewRounds ?? 1) !== 0;
}

/**
 * Canonical fingerprint of everything an acceptance verdict covers: subject,
 * description, write scopes, author output, artifact paths and the verify
 * command. Display-only metadata (owner, timestamps) is excluded on purpose.
 */
export function taskEvidenceDigest(
  task: Pick<TeamTask, "subject" | "description" | "writeScopes" | "output" | "artifact_paths" | "verifyCmd" | "verifyTimeoutSeconds">,
): string {
  const canonical = JSON.stringify({
    subject: task.subject,
    description: task.description,
    write_scopes: [...task.writeScopes],
    output: task.output ?? null,
    artifact_paths: task.artifact_paths === undefined ? null : [...task.artifact_paths],
    verify_cmd: task.verifyCmd ?? null,
    verify_timeout_seconds: task.verifyTimeoutSeconds ?? null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * Board acceptance predicate (P1-02): dependencies and downstream delivery may
 * only treat a task as done when this returns true. Legacy journals written
 * before v0.6.3 carry a passed/caught_and_fixed badge without a bound revision;
 * they stay accepted so an upgrade never deadlocks an existing board.
 */
export function isTaskAccepted(
  task: Pick<TeamTask, "status" | "revision" | "reviewModel" | "maxReviewRounds" | "reviewStatus" | "reviewVerdict" | "reviewAcceptedRevision" | "reviewEvidenceDigest" | "subject" | "description" | "writeScopes" | "output" | "artifact_paths" | "verifyCmd" | "verifyTimeoutSeconds">,
): boolean {
  if (task.status !== "completed") return false;
  if (!reviewRequired(task)) return true;
  const verdictAccepted = task.reviewStatus === "passed" || task.reviewStatus === "caught_and_fixed" || task.reviewVerdict === "approved";
  if (!verdictAccepted) return false;
  if (task.reviewAcceptedRevision === undefined) return true;
  if (task.reviewAcceptedRevision !== task.revision) return false;
  if (task.reviewEvidenceDigest === undefined) return true;
  return task.reviewEvidenceDigest === taskEvidenceDigest(task);
}

/**
 * Why a completed task is still held (not accepted), or null when it is not
 * held. Mirrors ui/snapshot.ts review_pending but with precise machine states.
 */
export function acceptanceState(
  task: Pick<TeamTask, "status" | "revision" | "reviewModel" | "maxReviewRounds" | "reviewStatus" | "reviewVerdict" | "reviewAcceptedRevision" | "reviewEvidenceDigest" | "subject" | "description" | "writeScopes" | "output" | "artifact_paths" | "verifyCmd" | "verifyTimeoutSeconds">,
): "not_required" | "accepted" | "awaiting_review" | "in_review" | "changes_requested" | "invalid" {
  if (task.status !== "completed") return "awaiting_review";
  if (!reviewRequired(task)) return "not_required";
  if (isTaskAccepted(task)) return "accepted";
  if (task.reviewStatus === "in_review") return "in_review";
  if (task.reviewStatus === "changes_requested") return "changes_requested";
  if (task.reviewVerdict === "invalid") return "invalid";
  return "awaiting_review";
}

/** True when the status reason means an unfinished review/verify gate. */
export function isReviewBlockingReason(reason: string | undefined): boolean {
  return reason !== undefined && REVIEW_BLOCKING_REASONS.includes(reason);
}

/** Only runtime-confirmed terminal review holds, never verify failures. */
export function isManualReviewReason(reason: string | undefined): boolean {
  return reason === TASK_STATUS_REASONS.reviewFailed || reason === TASK_STATUS_REASONS.reviewInterrupted
    || reason === TASK_STATUS_REASONS.reviewInvalidVerdict || reason === TASK_STATUS_REASONS.reviewMaxRoundsExceeded;
}

export function nextManualReviewRound(task: TeamTask): number {
  // Startup/liveness failures can append a history row without advancing the
  // automated rework counter. A manual verdict still consumes its own round.
  const lastTerminalRound = task.reviewManualRevision === task.revision ? task.reviewHistory?.at(-1)?.round ?? 0 : 0;
  return Math.max(task.reviewRounds ?? 0, lastTerminalRound) + 1;
}

/** Journal authority. Lack of an active runtime/heartbeat is never evidence of termination. */
export function storedReviewEligibility(task: TeamTask): Exclude<ReviewEligibility, "active"> {
  if (!reviewRequired(task) || isTaskAccepted(task)) return "not_required";
  if (task.status === "completed") return "unknown";
  if (task.status !== "blocked" || !isManualReviewReason(task.statusReason)) return "not_required";
  if (task.reviewManualRevision !== task.revision || task.reviewStatus !== "changes_requested") return "unknown";
  return nextManualReviewRound(task) <= 10 ? "manual_required" : "not_required";
}

export interface ReviewVerdictParse {
  verdict: TaskReviewVerdict;
  /** Machine-readable parse failure for invalid verdicts. */
  reason?: string;
  /** The verdict line as the reviewer wrote it (trimmed, markers preserved). */
  headline: string;
}

// Match a single trimmed line, both at the opening and when checking for conflicts.
const APPROVAL_LINE = /^APPROVED\s*:(.*)$/iu;
const CHANGES_LINE = /^CHANGES_REQUESTED(?:\s*\(\s*(?:P0\/P1|P0|P1)\s*\))?\s*:(.*)$/iu;

/**
 * P1-03: a verdict must be the literal opening line, not something that merely
 * contains the word. Quoted (`> APPROVED`), fenced (```), headed (`## APP...`)
 * and bulleted openings are prose about a verdict; accepting them lets a reviewer
 * quote its own instructions and release a task. The prompt forbids all of them.
 */
function decoratedVerdictReason(line: string): string | undefined {
  if (/^>/u.test(line)) return "quoted_verdict";
  if (/^(?:```|~~~)/u.test(line)) return "fenced_verdict";
  if (/^#{1,6}\s/u.test(line)) return "heading_verdict";
  if (/^(?:[-*+]|\d+[.)])\s+/u.test(line)) return "list_verdict";
  return undefined;
}

/**
 * Strict verdict parser (P1-03). The reviewer must start its final reply with
 * exactly `APPROVED:` or `CHANGES_REQUESTED (P0/P1):` (the severity group is
 * optional). Everything else - empty or truncated replies, tool failures,
 * contradictory markers, a plain refusal, Chinese prose or a bare "P1" note -
 * is an invalid verdict that must never release the task.
 */
export function parseReviewVerdict(
  reply: string | undefined,
  options: { reviewerFailed?: boolean; truncated?: boolean } = {},
): ReviewVerdictParse {
  if (options.reviewerFailed === true) return { verdict: "invalid", reason: "reviewer_failed", headline: "" };
  const text = reply ?? "";
  if (text.length > MAX_OUTPUT_LENGTH || options.truncated === true) return { verdict: "invalid", reason: "truncated_reply", headline: "" };
  const lines = text.split(/\r\n?|[\n\u2028\u2029]/u).map(line => line.trim());
  const headline = lines.find(line => line.length > 0) ?? "";
  if (headline.length === 0) return { verdict: "invalid", reason: "empty_reply", headline: "" };
  const decorated = decoratedVerdictReason(headline);
  if (decorated !== undefined) return { verdict: "invalid", reason: decorated, headline };
  if (/^APPROVED\b/iu.test(headline)) {
    const match = APPROVAL_LINE.exec(headline);
    if (match === null) return { verdict: "invalid", reason: "approval_not_explicit", headline };
    const body = (match[1] ?? "").trim();
    // A bare `APPROVED:` (or punctuation only) carries no verification evidence.
    if (!/[\p{L}\p{N}]/u.test(body)) return { verdict: "invalid", reason: "empty_approval_summary", headline };
    if (lines.some(line => CHANGES_LINE.test(line))) return { verdict: "invalid", reason: "contradictory_verdict", headline };
    return { verdict: "approved", headline };
  }
  if (/^CHANGES_REQUESTED\b/iu.test(headline)) {
    const match = CHANGES_LINE.exec(headline);
    if (match === null) return { verdict: "invalid", reason: "changes_requested_not_explicit", headline };
    const body = (match[1] ?? "").trim();
    if (!/[\p{L}\p{N}]/u.test(body)) return { verdict: "invalid", reason: "empty_changes_requested_summary", headline };
    if (lines.some(line => APPROVAL_LINE.test(line))) return { verdict: "invalid", reason: "contradictory_verdict", headline };
    return { verdict: "changes_requested", headline };
  }
  return { verdict: "invalid", reason: "missing_explicit_verdict", headline };
}

/** Append one attempt to the bounded review history (newest last). */
export function appendReviewHistory(
  existing: readonly ReviewHistoryEntry[] | undefined,
  entry: ReviewHistoryEntry,
): ReviewHistoryEntry[] {
  const rows = existing === undefined ? [] : [...existing];
  rows.push(entry);
  return rows.length > MAX_REVIEW_HISTORY ? rows.slice(rows.length - MAX_REVIEW_HISTORY) : rows;
}

/** Round number for the next review attempt. */
export function nextReviewRound(task: Pick<TeamTask, "reviewAttempts" | "reviewHistory" | "reviewRounds">): number {
  const attempts = task.reviewAttempts ?? 0;
  const history = task.reviewHistory?.length ?? 0;
  const rounds = (task.reviewRounds ?? 0) + 1;
  return Math.max(attempts, history, rounds, 1);
}

/** Round number for the verdict row recorded by a review outcome. */
export function reviewOutcomeRound(
  task: Pick<TeamTask, "reviewAttempts" | "reviewHistory" | "reviewRounds">,
  nextRounds: number | undefined,
): number {
  if (task.reviewAttempts !== undefined) return Math.max(1, task.reviewAttempts);
  if (task.reviewHistory !== undefined && task.reviewHistory.length > 0) return Math.max(1, task.reviewHistory[task.reviewHistory.length - 1]?.round ?? 1);
  return Math.max(1, nextRounds ?? 1);
}

/** Fields applied atomically when an author completes a task under review. */
export interface BeginReviewFields {
  reviewStatus: TaskReviewStatus;
  reviewAttempts: number;
  reviewVerdict?: undefined;
  reviewAcceptedRevision?: undefined;
  reviewEvidenceDigest?: undefined;
}

export function beginReviewFields(task: TeamTask): Partial<TeamTask> {
  if (!reviewRequired(task)) return {};
  return {
    reviewStatus: "in_review",
    reviewAttempts: (task.reviewAttempts ?? 0) + 1,
    reviewVerdict: undefined,
    reviewAcceptedRevision: undefined,
    reviewEvidenceDigest: undefined,
  };
}

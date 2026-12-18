/**
 * Shared domain types and small validators for the Agent Team task board.
 *
 * Phase 1 persists every task mutation as a full task snapshot in an append-only
 * JSONL journal. The types here are the single source of truth for the on-disk
 * shape and for the compact MCP tool output shape.
 */

export type TaskStatus = "pending" | "in_progress" | "completed" | "blocked" | "interrupted" | "deleted";

export type TaskAction =
  | "claim"
  | "release"
  | "edit"
  | "set_dependencies"
  | "complete"
  | "review"
  | "reopen"
  | "reassign"
  | "delete";

export type TeamErrorCode =
  | "TEAM_TASK_NOT_FOUND"
  | "TEAM_TASK_STALE_REVISION"
  | "TEAM_TASK_BLOCKED"
  | "TEAM_REVIEW_EXECUTOR_UNAVAILABLE"
  | "TEAM_TASK_ACCEPTED_LOCKED"
  | "TEAM_TASK_LIMIT_EXCEEDED"
  | "TEAM_TASK_CYCLE_DETECTED"
  | "TEAM_INVALID_WRITE_SCOPE"
  | "TEAM_UNAUTHORIZED"
  | "TEAM_TASK_PERSISTENCE_UNCONFIRMED"
  | "TEAM_STATE_CORRUPT"
  | "TEAM_INVALID_ARGUMENT"
  | "TEAM_PROVIDER_REQUEST_FAILED"
  | "TEAM_CONFLICT"
  | "TEAM_RUNTIME_UNAVAILABLE"
  | "TEAM_INTERNAL_ERROR"
  | "TEAM_UI_VIEW_EXPIRED"
  | "TEAM_EXTERNAL_MODEL_NOT_FOUND"
  | "TEAM_EXTERNAL_MEMBER_NOT_FOUND"
  | "TEAM_EXTERNAL_MEMBER_EXISTS"
  | "TEAM_EXTERNAL_MEMBER_KILLED"
  | "TEAM_EXTERNAL_RUNTIME_CLOSED"
  | "TEAM_EXTERNAL_TOOL_UNAUTHORIZED"
  | "TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE"
  | "TEAM_PLAN_NOT_FOUND"
  | "TEAM_PLAN_STALE_REVISION"
  | "TEAM_PLAN_ALREADY_DECIDED"
  | "TEAM_PLAN_ALREADY_EXISTS"
  | "TEAM_PLAN_NOT_APPROVED"
  | "TEAM_PLAN_DUPLICATE_KEY"
  | "TEAM_PLAN_UNKNOWN_DEPENDENCY"
  | "TEAM_PLAN_CYCLE_DETECTED"
  | "TEAM_PLAN_LIMIT_EXCEEDED";

export type TaskReviewStatus =
  | "pending"
  | "in_review"
  | "changes_requested"
  | "passed"
  | "caught_and_fixed";

/**
 * The independent reviewer's explicit conclusion. A completed task is only
 * accepted when a verdict was parsed from the reviewer's reply (P1-03); a
 * missing, contradictory, truncated or failed reply is "invalid" and never
 * grants acceptance.
 */
export type TaskReviewVerdict = "approved" | "changes_requested" | "invalid";

/** Server-stamped route provenance, not authentication of a natural person. */
export type DecisionSource = "ui" | "model" | "automatic_policy" | "independent_reviewer" | "legacy_unknown";
export type PlanDecisionSource = Exclude<DecisionSource, "independent_reviewer">;
export type ReviewDecisionSource = Exclude<DecisionSource, "automatic_policy">;
export type ReviewEligibility = "not_required" | "active" | "unknown" | "manual_required";
export function isDecisionSource(value: unknown): value is DecisionSource {
  return value === "ui" || value === "model" || value === "automatic_policy"
    || value === "independent_reviewer" || value === "legacy_unknown";
}

/** One immutable row per review attempt, retained across rework for audit. */
export interface ReviewHistoryEntry {
  /** 1-based review attempt number. */
  round: number;
  /** Board review status recorded for this attempt. */
  status: TaskReviewStatus;
  verdict: TaskReviewVerdict;
  /** This attempt’s bounded rationale. Older journal rows only have metadata. */
  text?: string;
  /** Reviewer model alias, when the attempt was automated. */
  model?: string;
  /** Missing on historical journal rows; never infer authorship from a model alias. */
  source?: ReviewDecisionSource;
  /** ISO-8601 timestamp of the verdict. */
  at: string;
}

/**
 * P1-4 (R17): where a registered artifact reference came from. A member running
 * in an isolated worktree registers a reference, never the file itself, so this
 * is provenance metadata only and must never be read as a transfer or a merge.
 */
export type ArtifactWorkspaceMode = "worktree" | "main" | "unknown";

/** Bounded number of superseded artifact sets kept for audit (P1-4 / R17). */
export const MAX_ARTIFACT_HISTORY = 8;

/**
 * P1-4 (R17): reference-only semantics of every registered artifact path. Stored
 * next to the provenance so a reader can never mistake registration for delivery.
 */
export const ARTIFACT_REFERENCE_NOTE =
  "artifact_paths are workspace-relative references only: registering a path neither transfers a file nor means the file was merged into the workspace";

/** Provenance of one currently registered artifact reference (P1-4 / R17). */
export interface ArtifactSource {
  /** Workspace-relative reference; registering it never transfers a file. */
  path: string;
  /** Member that registered the reference (the task owner or the caller). */
  recorded_by: string;
  /** Task revision the reference was registered on. */
  revision: number;
  /** Workspace the reference came from; "unknown" is reported, never guessed. */
  workspace_mode: ArtifactWorkspaceMode;
  /** ISO-8601 timestamp of the registration. */
  recorded_at: string;
}

/** One artifact set that is no longer current, retained read-only (P1-4 / R17). */
export interface ArtifactHistoryEntry {
  /** The superseded reference list, in registration order. */
  artifact_paths: string[];
  /**
   * Member that had registered every path in the superseded list, or null when
   * paths came from multiple members or from a legacy journal without provenance.
   */
  recorded_by: string | null;
  /**
   * Task revision the superseded list belonged to, or null when paths came from
   * multiple revisions or from a legacy journal without provenance.
   */
  revision: number | null;
  /** Workspace the superseded list came from; "unknown" when mixed or unrecorded. */
  workspace_mode: ArtifactWorkspaceMode;
  /** ISO-8601 timestamp the list stopped being current. */
  recorded_at: string;
  /** Why the list stopped being current: explicit replacement or reopen. */
  reason: "replaced" | "reopened";
  /** Per-path preserved provenance for every path whose source was known. */
  sources?: ArtifactSource[];
}

export interface TeamTask {
  /** Monotonic, never reused: task-1, task-2, ... */
  id: string;
  /** Starts at 1 and increments by exactly one on every accepted update. */
  revision: number;
  subject: string;
  description: string;
  status: TaskStatus;
  ownerId: string | null;
  ownerName: string | null;
  /** Dependencies must exist, must not be deleted, and must not form a cycle. */
  blockedBy: string[];
  /** Normalized workspace-relative path prefixes. */
  writeScopes: string[];
  /** Completion evidence or handoff progress. */
  output?: string;
  /** Author's original delivery note when output also carries verify evidence. */
  authorOutput?: string;
  /** Canonical workspace-relative artifact references; never file contents. */
  artifact_paths?: string[];
  /** P1-4 (R17): provenance of each currently registered artifact reference. */
  artifactSources?: ArtifactSource[];
  /** P1-4 (R17): bounded trail of superseded artifact sets (audit only). */
  artifactHistory?: ArtifactHistoryEntry[];
  /** Previous owner/progress retained by the latest claim or reassign. */
  handoff?: TaskHandoff;
  /** Optional deterministic verification command executed before completion. */
  verifyCmd?: string;
  /** Optional timeout for verifyCmd in seconds (default 60). */
  verifyTimeoutSeconds?: number;
  /** Consecutive verify_cmd failures recorded for this task. */
  verifyFailures?: number;
  /** Optional model alias (from models.json) for automatic fresh-context review. */
  reviewModel?: string;
  /** Optional max automated review rework rounds (default from runtimePolicy, cap 3). */
  maxReviewRounds?: number;
  /** Number of review rework rounds already requested for this task. */
  reviewRounds?: number;
  /** Automated review gate status for UI badges. */
  reviewStatus?: TaskReviewStatus;
  /** Explicit independent verdict parsed from the latest valid review reply. */
  reviewVerdict?: TaskReviewVerdict;
  reviewSource?: ReviewDecisionSource;
  /** Revision on which the runtime durably proved a terminal automated outcome. */
  reviewManualRevision?: number;
  /** Reviewer verdict text, stored separately from the author's output (P1-03). */
  reviewOutput?: string;
  /** Bounded trail of review attempts; rework rounds are auditable after edits. */
  reviewHistory?: ReviewHistoryEntry[];
  /** Number of review attempts ever started for this task. */
  reviewAttempts?: number;
  /** Number of changes_requested verdicts (actual rework), never first-pass reviews. */
  reviewReworkCount?: number;
  /** Content revision the current acceptance verdict was bound to (P1-09). */
  reviewAcceptedRevision?: number;
  /** sha256/16 of the accepted content baseline; any substantive edit invalidates it. */
  reviewEvidenceDigest?: string;
  /** Number of verify_cmd attempts started for this task. */
  verifyAttempts?: number;
  /** Cumulative failed verify_cmd executions (never reset by a success). */
  verifyTotalFailures?: number;
  /** Latest verify_cmd result summary, success or failure. */
  verifySummary?: string;
  /** Short machine-readable reason when status is blocked or interrupted. */
  statusReason?: string;
  /** ISO-8601 timestamp. */
  createdAt: string;
  /** ISO-8601 timestamp. */
  updatedAt: string;
}

/** Full task snapshot stored in a v1 event or an approved plan batch. */
export type TaskRecord = TeamTask;

export interface TaskOverlapWarning {
  taskId: string;
  owner: string | null;
  overlappingScopes: string[];
}

export interface CompactTaskView {
  id: string;
  revision: number;
  subject: string;
  description?: string;
  status: Exclude<TaskStatus, "deleted">;
  owner: string | null;
  blocked_by: string[];
  ready: boolean;
  write_scopes: string[];
  write_scope_overlaps?: TaskOverlapWarning[];
  output?: string;
  artifact_paths?: string[];
  /** P1-4 (R17): per-reference provenance (member, revision, workspace kind). */
  artifact_sources?: ArtifactSource[];
  /** P1-4 (R17): bounded trail of replaced/reopened artifact sets. */
  artifact_history?: ArtifactHistoryEntry[];
  /** P1-4 (R17): registration is a reference, never a transfer or a merge. */
  artifact_reference_note?: string;
  /** Previous ownership and progress retained across release or reassignment. */
  handoff?: TaskHandoff;
  /** Optional deterministic verification command run before completion. */
  verify_cmd?: string;
  /** Optional timeout for verify_cmd in seconds. */
  verify_timeout_seconds?: number;
  /** Consecutive verify_cmd failure counter. */
  verify_failures?: number;
  /** Optional review model alias for fresh-context automated review. */
  review_model?: string;
  /** Optional max review rework rounds (0-3). */
  max_review_rounds?: number;
  /** Number of review rework rounds already triggered. */
  review_rounds?: number;
  /** Automated review gate badge state. */
  review_status?: TaskReviewStatus;
  /** Server-side review availability; only manual_required permits an operator verdict. */
  review_eligibility?: ReviewEligibility;
  review_source?: ReviewDecisionSource;
  /** True only when the board accepted this exact revision (P1-02/P1-09). */
  accepted?: boolean;
  /** Reviewer verdict text; never the author's completion output. */
  review_output?: string;
  /** Bounded review attempt trail (newest last). */
  review_history?: ReviewHistoryEntry[];
  /** Latest verify_cmd summary, success or failure. */
  verify_summary?: string;
  /** Author delivery note without the appended verify evidence (P1-03). */
  author_output?: string;
  review_verdict?: TaskReviewVerdict;
  review_attempts?: number;
  review_rework_count?: number;
  review_accepted_revision?: number;
  review_evidence_digest?: string;
  verify_attempts?: number;
  verify_total_failures?: number;
  /** Machine-readable reason when blocked or interrupted. */
  status_reason?: string;
}

/**
 * R14: the one list item a model reads. It keeps every routing/ownership signal
 * (id, revision, status, owner, dependencies, readiness, write scopes, overlap
 * warnings, acceptance, review/verify counters, artifact references) and replaces
 * long evidence text with a bounded summary. Full detail stays reachable through
 * `team_task_get`, and the internal `CompactTaskView` list page is unchanged for
 * the UI snapshot, hooks and every other in-process caller.
 */
export interface TaskListModelTaskView {
  id: string;
  revision: number;
  subject: string;
  status: Exclude<TaskStatus, "deleted">;
  owner: string | null;
  blocked_by: string[];
  ready: boolean;
  write_scopes: string[];
  write_scope_overlaps?: TaskOverlapWarning[];
  accepted?: boolean;
  status_reason?: string;
  review_status?: TaskReviewStatus;
  review_verdict?: TaskReviewVerdict;
  review_source?: ReviewDecisionSource;
  review_rounds?: number;
  max_review_rounds?: number;
  review_model?: string;
  verify_cmd?: string;
  verify_timeout_seconds?: number;
  verify_failures?: number;
  verify_attempts?: number;
  verify_total_failures?: number;
  /** Artifact references only; never file contents. */
  artifact_paths?: string[];
  /** Bounded summary of the delivery output, marked when truncated. */
  output?: string;
  /** Bounded summary of the author note, marked when truncated. */
  author_output?: string;
  /** Bounded summary of the reviewer rationale, marked when truncated. */
  review_output?: string;
  /** Bounded summary of the latest verify_cmd result, marked when truncated. */
  verify_summary?: string;
  /** Handoff identity with a bounded progress summary; the trail itself is dropped. */
  handoff?: TaskHandoff;
}

/** One page of the model-facing task list: identical pagination contract. */
export interface TaskListModelView {
  tasks: TaskListModelTaskView[];
  total: number;
  next_cursor: number | null;
}

export interface TaskHandoff {
  /** Owner displayed before the handoff; null when the task was unowned. */
  from_owner: string | null;
  /** Bounded progress that was retained across the handoff. */
  from_output?: string;
}

export type PlanStatus = "draft" | "approved" | "rejected";

export type PlanDecision = "approve" | "reject";

/**
 * One board plan revision. A plan is proposed as a draft, then approved or
 * rejected exactly once; a rejected plan may be replaced by a new draft. Plan
 * tasks are only materialized as journal tasks by an approved batch.
 */
export interface TeamPlan {
  /** Monotonic per board: 1 for the first draft, +1 for every later revision. */
  revision: number;
  status: PlanStatus;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  /** Recorded caller, evidence only; never treated as authentication. */
  decidedBy: string | null;
  decision: PlanDecision | null;
  decisionSource?: PlanDecisionSource;
  tasks: TeamPlanTask[];
}

export interface TeamPlanTask {
  /** Case-insensitive unique plan-local key; blockedBy uses the same keys. */
  key: string;
  subject: string;
  description: string;
  /** Plan keys; must exist in the same plan and never form a cycle. */
  blockedBy: string[];
  writeScopes: string[];
  /** Optional deterministic verification command materialized onto the task. */
  verifyCmd?: string;
  /** Optional verify_cmd timeout in seconds. */
  verifyTimeoutSeconds?: number;
  reviewModel?: string;
  maxReviewRounds?: number;
  /** Assigned atomically when the plan is approved; null while draft/rejected. */
  taskId: string | null;
}

export interface TeamPlanTaskView {
  key: string;
  subject: string;
  description: string;
  blocked_by: string[];
  write_scopes: string[];
  verify_cmd?: string;
  verify_timeout_seconds?: number;
  review_model?: string;
  max_review_rounds?: number;
  task_id: string | null;
}

export interface TeamPlanView {
  status: PlanStatus;
  revision: number;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision: PlanDecision | null;
  decision_source: PlanDecisionSource | null;
  tasks: TeamPlanTaskView[];
}

/**
 * R14: one materialized plan task inside a successful approval receipt. The full
 * `description` is omitted on purpose — it is already the task body, so the model
 * reads it from `team_plan_get` (draft) or `team_task_get` (materialized task).
 */
export interface TeamPlanTaskReceipt {
  key: string;
  task_id: string | null;
  subject: string;
  /** Present only when the draft declared dependencies. */
  blocked_by?: string[];
  /** Present only when the draft declared advisory scopes. */
  write_scopes?: string[];
  verify_cmd?: string;
  verify_timeout_seconds?: number;
  review_model?: string;
  max_review_rounds?: number;
}

/**
 * R14: the approval receipt returned by `team_plan_decide` (approve) and by an
 * auto-approved `team_plan_propose`. Draft and rejected plans keep the complete
 * `TeamPlanView`, so an approver still reviews the full text before deciding.
 */
export interface TeamPlanReceipt {
  status: PlanStatus;
  revision: number;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  decided_by: string | null;
  decision: PlanDecision | null;
  decision_source: PlanDecisionSource | null;
  tasks: TeamPlanTaskReceipt[];
  /** How to read the omitted task descriptions. */
  note: string;
}

export interface TaskTransition {
  task_id: string;
  type: "claim" | "release" | "complete" | "reopen" | "reassign" | "block" | "interrupt" | "resume";
  revision: number;
  at: string;
  owner: string | null;
}

export interface TaskBoardSnapshot {
  board_id: string;
  /** Active tasks only, ascending task number, with per-task activity time. */
  tasks: Array<CompactTaskView & { updated_at: string }>;
  events: readonly TaskTransition[];
  plan: TeamPlanView | null;
  /** Latest task/plan update, or null when the board is empty. */
  updated_at: string | null;
}

export interface DeletedTaskReceipt {
  deleted: true;
  id: string;
  revision: number;
}

export interface ProjectionCorruption {
  line: number;
  reason: string;
}

export type TeamErrorDetails = Readonly<Record<string, unknown>>;

/**
 * Every expected failure is a TeamError; the MCP layer serializes the code and
 * details into one compact JSON line. Unexpected host errors are mapped at the
 * boundary and never leak a non-JSON payload to the protocol.
 */
export class TeamError extends Error {
  readonly code: TeamErrorCode;
  readonly details: TeamErrorDetails;

  constructor(code: TeamErrorCode, message: string, details: TeamErrorDetails = {}) {
    super(message);
    this.name = "TeamError";
    this.code = code;
    this.details = details;
  }
}

export function isTeamError(value: unknown): value is TeamError {
  return value instanceof TeamError;
}

export const DEFAULT_BOARD_ID = "default";
export const DEFAULT_STATE_DIR = ".agent-team";
export const DEFAULT_MAX_TASKS = 256;
export const MAX_SUBJECT_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 16384;
export const MAX_OUTPUT_LENGTH = 16384;
export const MAX_LIST_LIMIT = 100;
export const DEFAULT_LIST_LIMIT = 50;
/**
 * R14: longest model-facing list summary, counted in Unicode code points so an
 * emoji surrogate pair is never split. Shorter text is returned unchanged.
 */
export const MAX_LIST_SUMMARY_CHARS = 160;
/** Appended to a summary that had to be shortened; states the omission. */
export const LIST_SUMMARY_TRUNCATION_MARKER = "…[truncated]";
export const MAX_WRITE_SCOPE_LENGTH = 1024;
export const MAX_ARTIFACT_PATHS = 8;
export const MAX_ARTIFACT_PATH_LENGTH = 240;
export const MAX_REVIEW_MODEL_LENGTH = 128;
export const MAX_OWNER_LENGTH = 512;
export const MAX_PLAN_KEY_LENGTH = 64;
export const MAX_VERIFY_CMD_LENGTH = 2048;
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 60;
export const MAX_VERIFY_TIMEOUT_SECONDS = 300;
export const DEFAULT_VERIFY_MAX_FAILURES = 3;
export const MAX_STATUS_REASON_LENGTH = 200;
/** Largest number of review attempts retained in a task's review history. */
export const MAX_REVIEW_HISTORY = 8;
/** Upper bound for the retained verify_cmd summary. */
export const MAX_VERIFY_SUMMARY_LENGTH = 4096;

/**
 * Machine-readable status reasons shared with the runtime recovery loop
 * (lifecycle63). Keep these stable: they are persisted in the journal and
 * matched by the resume/recovery code.
 */
export const TASK_STATUS_REASONS = {
  verifyFailed: "verify_cmd_failed",
  reviewFailed: "review_failed",
  reviewMaxRoundsExceeded: "review_max_rounds_exceeded",
  reviewInvalidVerdict: "review_invalid_verdict",
  reviewInterrupted: "review_interrupted",
  runtimeDisconnected: "runtime_disconnected",
  memberKilled: "member_killed",
  budgetExhausted: "budget_exhausted",
  maxRoundsExceeded: "max_rounds_exceeded",
  contextCompactionFailed: "context_compaction_failed",
} as const;

/** Status reasons that represent an unfinished review/verify gate, not a pause. */
export const REVIEW_BLOCKING_REASONS: readonly string[] = [
  TASK_STATUS_REASONS.verifyFailed,
  TASK_STATUS_REASONS.reviewFailed,
  TASK_STATUS_REASONS.reviewMaxRoundsExceeded,
  TASK_STATUS_REASONS.reviewInvalidVerdict,
  TASK_STATUS_REASONS.reviewInterrupted,
];

/** Keep one draft plan JSON well under the 1 MiB MCP transport cap (400 KiB). */
export const MAX_PLAN_PAYLOAD_BYTES = 400 * 1024;

const TASK_ID_PATTERN = /^task-([1-9]\d*)$/u;

export function isTaskId(value: unknown): value is string {
  return typeof value === "string" && TASK_ID_PATTERN.test(value);
}

export function taskIdNumber(id: string): number {
  const match = TASK_ID_PATTERN.exec(id);
  const digits = match?.[1];
  if (digits === undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "task_id must use the form task-<n>", {
      field: "task_id",
      task_id: id,
    });
  }
  const number = Number(digits);
  if (!Number.isSafeInteger(number)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "task_id is outside the safe integer range", {
      field: "task_id",
      task_id: id,
    });
  }
  return number;
}

export function formatTaskId(number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "task number must be a positive safe integer", {
      field: "task_id",
      number,
    });
  }
  return `task-${number}`;
}

const BOARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/**
 * Board ids become one path segment under the state directory, so they must be
 * conservative on every supported platform. Windows device names are rejected even
 * on POSIX to keep a board directory portable across machines.
 */
export function normalizeBoardId(value: unknown): string {
  if (value === undefined) return DEFAULT_BOARD_ID;
  if (typeof value !== "string") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "board_id must be a string", {
      field: "board_id",
      value,
    });
  }
  if (!BOARD_ID_PATTERN.test(value) || value.endsWith(".") || WINDOWS_RESERVED_NAME.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "board_id contains unsafe path characters", {
      field: "board_id",
      value,
    });
  }
  return value;
}

import {
  MAX_ARTIFACT_HISTORY,
  MAX_ARTIFACT_PATHS,
  MAX_DESCRIPTION_LENGTH,
  MAX_OUTPUT_LENGTH,
  MAX_OWNER_LENGTH,
  MAX_REVIEW_HISTORY,
  MAX_STATUS_REASON_LENGTH,
  MAX_VERIFY_SUMMARY_LENGTH,
  MAX_SUBJECT_LENGTH,
  TeamError,
  isDecisionSource,
  isTaskId,
  taskIdNumber,
  type ArtifactHistoryEntry,
  type ArtifactSource,
  type ArtifactWorkspaceMode,
  type PlanDecision,
  type PlanDecisionSource,
  type PlanStatus,
  type ReviewDecisionSource,
  type ReviewHistoryEntry,
  type TaskHandoff,
  type TaskReviewStatus,
  type TaskReviewVerdict,
  type TaskStatus,
  type TaskTransition,
  type TeamPlan,
  type TeamPlanTask,
  type TeamTask,
} from "./types.js";
import {
  PlanGraphError,
  assertPlanTaskGraph,
  assertTaskGraphCandidate,
  normalizeArtifactPaths,
  normalizeMaxReviewRounds,
  normalizePlanKey,
  normalizeReviewModel,
  normalizeVerifyCmd,
  normalizeVerifyTimeoutSeconds,
  normalizeWriteScopes,
  TaskGraphError,
} from "./task-view.js";
import { isManualReviewReason, isTaskAccepted, storedReviewEligibility, taskEvidenceDigest } from "./task-completion.js";

const STATUSES: readonly TaskStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
  "interrupted",
  "deleted",
];

/**
 * A blocked or interrupted task keeps its owner so a verify failure or a lost
 * runtime can be resumed without a new claim; only pending and deleted are
 * ownerless.
 */
const ALLOWED_STATUS_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["pending", "in_progress", "completed", "deleted"],
  in_progress: ["in_progress", "pending", "completed", "blocked", "interrupted", "deleted"],
  blocked: ["blocked", "in_progress", "pending", "deleted"],
  interrupted: ["interrupted", "in_progress", "pending", "deleted"],
  // P1-04: a completed task can also return directly to its author as in_progress;
  // that atomic rework handoff must never pass through an ownerless pending state.
  completed: ["completed", "in_progress", "pending", "blocked", "deleted"],
  deleted: [],
};

interface ParsedTaskEvent {
  kind: "task";
  at: string;
  task: Record<string, unknown>;
}

interface ParsedPlanEvent {
  kind: "plan";
  at: string;
  plan: Record<string, unknown>;
  taskBatch: Record<string, unknown>[];
}

type ParsedJournalEvent = ParsedTaskEvent | ParsedPlanEvent;

interface BoardState {
  tasks: ReadonlyMap<string, TeamTask>;
  nextTaskNumber: number;
}

class InvalidJournalLine extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "InvalidJournalLine";
  }
}

function invalid(reason: string): never {
  throw new InvalidJournalLine(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    invalid(`${field} must be an ISO timestamp`);
  }
  return value;
}

function checkText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(`${field} must be a non-empty string`);
  }
  if (value !== value.trim()) invalid(`${field} must be trimmed`);
  if (value.length > maxLength) invalid(`${field} is too long`);
  return value;
}

function checkHandoff(value: unknown): TaskHandoff {
  if (!isRecord(value)) invalid("handoff must be an object");
  const fromOwner = checkOwner(value.from_owner, "handoff.from_owner");
  const result: TaskHandoff = { from_owner: fromOwner };
  if (value.from_output !== undefined) {
    if (typeof value.from_output !== "string") invalid("handoff.from_output must be a string");
    if (value.from_output.length > MAX_OUTPUT_LENGTH) invalid("handoff.from_output is too long");
    result.from_output = value.from_output;
  }
  return result;
}

function checkOwner(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    invalid(`${field} must be null or a non-empty string`);
  }
  if (value.length > MAX_OWNER_LENGTH) invalid(`${field} is too long`);
  return value;
}

/** Journal values are always stored normalized; a legacy line without the field stays valid. */
function checkVerifyCmd(value: unknown): string {
  let normalized: string | undefined;
  try {
    normalized = normalizeVerifyCmd(value, "verifyCmd");
  } catch (error) {
    if (error instanceof TeamError) invalid(error.message);
    invalid("verifyCmd is invalid");
  }
  if (normalized === undefined || normalized !== value) {
    invalid("verifyCmd must be a normalized, non-empty command");
  }
  return normalized;
}

function checkVerifyTimeoutSeconds(value: unknown): number {
  let normalized: number | undefined;
  try {
    normalized = normalizeVerifyTimeoutSeconds(value, "verifyTimeoutSeconds");
  } catch (error) {
    if (error instanceof TeamError) invalid(error.message);
    invalid("verifyTimeoutSeconds is invalid");
  }
  if (normalized === undefined || normalized !== value) {
    invalid("verifyTimeoutSeconds must be a bounded integer");
  }
  return normalized;
}

function checkVerifyFailures(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid("verifyFailures must be a non-negative integer");
  }
  return value;
}

function checkStatusReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    invalid("statusReason must be a non-empty string");
  }
  if (value !== value.trim()) invalid("statusReason must be trimmed");
  if (value.length > MAX_STATUS_REASON_LENGTH) invalid("statusReason is too long");
  if (/[\u0000-\u001f\u007f]/u.test(value)) invalid("statusReason contains control characters");
  return value;
}

const ARTIFACT_WORKSPACE_MODES: readonly ArtifactWorkspaceMode[] = ["worktree", "main", "unknown"];

function checkArtifactWorkspaceMode(value: unknown, field: string): ArtifactWorkspaceMode {
  if (typeof value !== "string" || !(ARTIFACT_WORKSPACE_MODES as readonly string[]).includes(value)) {
    invalid(`${field} is invalid`);
  }
  return value as ArtifactWorkspaceMode;
}

function checkCanonicalArtifactPaths(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  let normalized: string[];
  try {
    normalized = normalizeArtifactPaths(value);
  } catch (error) {
    if (error instanceof TeamError) invalid(error.message);
    invalid(`${field} is invalid`);
  }
  if (normalized.length !== value.length || normalized.some((item, index) => item !== value[index])) {
    invalid(`${field} must contain unique canonical artifact paths`);
  }
  return normalized;
}

function checkArtifactSource(value: unknown, field: string, maxRevision: number): ArtifactSource {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(`${field} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const normalizedPaths = checkCanonicalArtifactPaths([raw.path], `${field}.path`);
  const recordedBy = checkOwner(raw.recorded_by, `${field}.recorded_by`);
  if (recordedBy === null) invalid(`${field}.recorded_by must be a non-empty string`);
  const rev = checkNonNegativeInteger(raw.revision, `${field}.revision`, maxRevision);
  if (rev < 1) invalid(`${field}.revision must be positive`);
  const workspaceMode = checkArtifactWorkspaceMode(raw.workspace_mode, `${field}.workspace_mode`);
  const recordedAt = checkIso(raw.recorded_at, `${field}.recorded_at`);
  return {
    path: normalizedPaths[0]!,
    recorded_by: recordedBy,
    revision: rev,
    workspace_mode: workspaceMode,
    recorded_at: recordedAt,
  };
}

function checkArtifactSources(value: unknown, maxRevision: number): ArtifactSource[] {
  if (!Array.isArray(value) || value.length > MAX_ARTIFACT_PATHS) {
    invalid("artifactSources must be a bounded array");
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const source = checkArtifactSource(item, `artifactSources[${index}]`, maxRevision);
    if (seen.has(source.path)) invalid(`artifactSources[${index}] duplicates path ${source.path}`);
    seen.add(source.path);
    return source;
  });
}

function checkArtifactHistory(value: unknown, maxRevision: number): ArtifactHistoryEntry[] {
  if (!Array.isArray(value) || value.length > MAX_ARTIFACT_HISTORY) {
    invalid("artifactHistory must be a bounded array");
  }
  return value.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      invalid(`artifactHistory[${index}] must be an object`);
    }
    const raw = item as Record<string, unknown>;
    const artifactPaths = checkCanonicalArtifactPaths(raw.artifact_paths, `artifactHistory[${index}].artifact_paths`);
    if (artifactPaths.length === 0) invalid(`artifactHistory[${index}].artifact_paths must not be empty`);
    const recordedBy = raw.recorded_by === null
      ? null
      : checkOwner(raw.recorded_by, `artifactHistory[${index}].recorded_by`);
    const rev = raw.revision === null
      ? null
      : checkNonNegativeInteger(raw.revision, `artifactHistory[${index}].revision`, maxRevision);
    if (rev !== null && rev < 1) invalid(`artifactHistory[${index}].revision must be positive`);
    const workspaceMode = checkArtifactWorkspaceMode(raw.workspace_mode, `artifactHistory[${index}].workspace_mode`);
    const recordedAt = checkIso(raw.recorded_at, `artifactHistory[${index}].recorded_at`);
    if (raw.reason !== "replaced" && raw.reason !== "reopened") {
      invalid(`artifactHistory[${index}].reason is invalid`);
    }
    const sources = raw.sources === undefined
      ? undefined
      : checkArtifactSources(raw.sources, maxRevision);
    return {
      artifact_paths: artifactPaths,
      recorded_by: recordedBy,
      revision: rev,
      workspace_mode: workspaceMode,
      recorded_at: recordedAt,
      reason: raw.reason,
      ...(sources === undefined || sources.length === 0 ? {} : { sources }),
    };
  });
}

const REVIEW_STATUSES: readonly TaskReviewStatus[] = [
  "pending",
  "in_review",
  "changes_requested",
  "passed",
  "caught_and_fixed",
];

function checkReviewSettings(raw: Record<string, unknown>): Pick<TeamTask, "reviewModel" | "maxReviewRounds"> {
  const reviewModel = normalizeReviewModel(raw.reviewModel, "reviewModel");
  const maxReviewRounds = normalizeMaxReviewRounds(raw.maxReviewRounds, "maxReviewRounds");
  return {
    ...(reviewModel === undefined ? {} : { reviewModel }),
    ...(maxReviewRounds === undefined ? {} : { maxReviewRounds }),
  };
}

function checkReviewRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 10) {
    invalid("reviewRounds must be a non-negative integer");
  }
  return value;
}

function checkReviewStatus(value: unknown): TaskReviewStatus {
  if (typeof value !== "string" || !(REVIEW_STATUSES as readonly string[]).includes(value)) {
    invalid("reviewStatus is invalid");
  }
  return value as TaskReviewStatus;
}

const REVIEW_VERDICTS: readonly TaskReviewVerdict[] = ["approved", "changes_requested", "invalid"];

function checkReviewVerdict(value: unknown): TaskReviewVerdict {
  if (typeof value !== "string" || !(REVIEW_VERDICTS as readonly string[]).includes(value)) {
    invalid("reviewVerdict is invalid");
  }
  return value as TaskReviewVerdict;
}

function checkNonNegativeInteger(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    invalid(`${field} must be a non-negative integer`);
  }
  return value;
}

function checkReviewHistory(value: unknown): ReviewHistoryEntry[] {
  if (!Array.isArray(value)) invalid("reviewHistory must be an array");
  if (value.length > MAX_REVIEW_HISTORY) invalid("reviewHistory is too long");
  const rows: ReviewHistoryEntry[] = [];
  let lastRound = 0;
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) invalid(`reviewHistory[${index}] must be an object`);
    const round = checkNonNegativeInteger(item.round, `reviewHistory[${index}].round`, 10);
    if (round < 1) invalid(`reviewHistory[${index}].round must be positive`);
    // A manual reopen starts a fresh review cycle whose rounds restart at 1,
    // so history rows are ordered by cycle rather than strictly increasing.
    if (round <= lastRound && round !== 1) invalid("reviewHistory rounds must increase within a review cycle");
    lastRound = round;
    const status = checkReviewStatus(item.status);
    const verdict = checkReviewVerdict(item.verdict);
    const text = item.text;
    if (text !== undefined && (typeof text !== "string" || text.length > MAX_OUTPUT_LENGTH)) {
      invalid(`reviewHistory[${index}].text is invalid`);
    }
    let model: string | undefined;
    if (item.model !== undefined) {
      if (typeof item.model !== "string" || item.model !== item.model.trim() || item.model.length === 0 || item.model.length > 128) {
        invalid(`reviewHistory[${index}].model is invalid`);
      }
      model = item.model;
    }
    const at = checkIso(item.at, `reviewHistory[${index}].at`);
    const source = item.source;
    if (source !== undefined && (!isDecisionSource(source) || source === "automatic_policy")) {
      invalid(`reviewHistory[${index}].source is invalid`);
    }
    rows.push({
      round, status, verdict,
      ...(text === undefined ? {} : { text }),
      ...(model === undefined ? {} : { model }),
      ...(source === undefined ? {} : { source }),
      at,
    });
  }
  return rows;
}

// Validated tasks and plans contain only acyclic JSON values and never change
// in place. Freeze the new value once before sharing it with readers and forks.
function freezeProjectionValue<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeProjectionValue(child);
    Object.freeze(value);
  }
  return value;
}

function readonlyTaskMap(map: Map<string, TeamTask>): ReadonlyMap<string, TeamTask> {
  const view: ReadonlyMap<string, TeamTask> = {
    get size() { return map.size; },
    get: map.get.bind(map),
    has: map.has.bind(map),
    entries: map.entries.bind(map),
    keys: map.keys.bind(map),
    values: map.values.bind(map),
    [Symbol.iterator]: map[Symbol.iterator].bind(map),
    forEach(callback, thisArg) {
      map.forEach((task, id) => callback.call(thisArg, task, id, view));
    },
  };
  return Object.freeze(view);
}

export class TaskProjection {
  readonly boardId: string;
  private taskMap = new Map<string, TeamTask>();
  private taskMapShared = false;
  private taskMapView: ReadonlyMap<string, TeamTask> | undefined;
  private readonly transitions: TaskTransition[] = [];
  private nextTaskNumberValue = 1;
  private linesAppliedValue = 0;
  private corruptionValue: { line: number; reason: string } | null = null;
  private planValue: TeamPlan | null = null;

  constructor(boardId: string) {
    this.boardId = boardId;
  }

  get tasks(): ReadonlyMap<string, TeamTask> {
    this.taskMapShared = true;
    return this.taskMapView ??= readonlyTaskMap(this.taskMap);
  }

  /** A detached, caller-owned timeline, including independently mutable events. */
  get taskTransitions(): TaskTransition[] {
    return this.transitions.map((event) => ({ ...event }));
  }

  get plan(): TeamPlan | null {
    return this.planValue;
  }

  get nextTaskNumber(): number {
    return this.nextTaskNumberValue;
  }

  get linesApplied(): number {
    return this.linesAppliedValue;
  }

  get corruption(): { line: number; reason: string } | null {
    return this.corruptionValue;
  }

  /** Fork for dry-run validation. Only the first task change copies the map. */
  clone(): TaskProjection {
    const copy = new TaskProjection(this.boardId);
    this.taskMapShared = true;
    copy.taskMap = this.taskMap;
    copy.taskMapShared = true;
    copy.taskMapView = this.taskMapView;
    // Only the private arrays mutate; events are detached when exposed.
    copy.transitions.push(...this.transitions);
    copy.nextTaskNumberValue = this.nextTaskNumberValue;
    copy.linesAppliedValue = this.linesAppliedValue;
    copy.corruptionValue = this.corruptionValue === null ? null : { ...this.corruptionValue };
    copy.planValue = this.planValue;
    return copy;
  }

  /**
   * Apply one complete JSONL event. A malformed line poisons the projection:
   * the previous state is kept, the line is counted as corrupt, and every later
   * mutation throws TEAM_STATE_CORRUPT.
   */
  applyLine(line: string): void {
    if (this.corruptionValue !== null) {
      throw new TeamError(
        "TEAM_STATE_CORRUPT",
        `journal is corrupt at line ${this.corruptionValue.line}: ${this.corruptionValue.reason}`,
        { line: this.corruptionValue.line, reason: this.corruptionValue.reason },
      );
    }
    const lineNumber = this.linesAppliedValue + 1;
    try {
      const event = this.parseEvent(line);
      if (event.kind === "task") {
        if (this.planValue !== null && this.planValue.status !== "approved") {
          invalid("task mutation before plan approval");
        }
        const candidate = this.validateTask(event.task, this.state());
        this.commit(candidate.task, candidate.previous, candidate.graphChanged);
        this.recordTransition(event.at, candidate.task, candidate.previous);
      } else {
        const candidate = this.validatePlan(event.plan, event.taskBatch, this.state());
        this.commitPlan(candidate.plan, candidate.tasks);
      }
      this.linesAppliedValue = lineNumber;
    } catch (error) {
      if (error instanceof TeamError && error.code === "TEAM_STATE_CORRUPT") throw error;
      const reason = this.reasonFor(error);
      this.corruptionValue = { line: lineNumber, reason };
      throw new TeamError(
        "TEAM_STATE_CORRUPT",
        `journal line ${lineNumber} is corrupt: ${reason}`,
        { line: lineNumber, reason },
      );
    }
  }

  // Derive metadata from validated revisions, including on restart. No new
  // journal format and no retention of task text in the timeline.
  private recordTransition(at: string, task: TeamTask, previous?: TeamTask): void {
    if (previous === undefined) return;
    let type: TaskTransition["type"];
    // A submission under review is not a completion. Derive the event from
    // the acceptance edge so a later verdict has the same effect on replay.
    if (isTaskAccepted(task) && !isTaskAccepted(previous)) type = "complete";
    else if (task.status === "blocked" && previous.status !== "blocked") type = "block";
    else if (task.status === "interrupted" && previous.status !== "interrupted") type = "interrupt";
    else if (
      task.status === "in_progress"
      && (previous.status === "blocked" || previous.status === "interrupted")
    ) type = "resume";
    else if (
      task.status === "pending"
      && (previous.status === "completed" || previous.status === "blocked" || previous.status === "interrupted")
    ) type = "reopen";
    else if (task.status === "pending" && previous.status === "in_progress") type = "release";
    else if (task.status === "in_progress" && previous.status === "completed") type = "reopen";
    else if (task.status === "in_progress" && previous.status !== "in_progress") type = "claim";
    else if (task.status === "in_progress" && previous.ownerId !== task.ownerId) type = "reassign";
    else return;
    this.transitions.push({ task_id: task.id, type, revision: task.revision, at, owner: task.ownerId ?? previous.ownerId });
    if (this.transitions.length > 80) this.transitions.shift();
  }

  private reasonFor(error: unknown): string {
    if (error instanceof TaskGraphError) return error.message;
    if (error instanceof Error && error.message.length > 0) return error.message;
    return "invalid journal event";
  }

  private parseEvent(line: string): ParsedJournalEvent {
    if (typeof line !== "string") invalid("journal line must be a string");
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      invalid("journal line is not valid JSON");
    }
    if (!isRecord(raw)) invalid("journal event must be an object");
    if (raw.v === 1) {
      if (raw.type !== "task") invalid("v1 journal event type must be task");
      checkIso(raw.at, "at");
      if (!isRecord(raw.task)) invalid("journal event task must be an object");
      return { kind: "task", at: raw.at as string, task: raw.task };
    }
    if (raw.v === 2) {
      if (raw.type !== "plan") invalid("v2 journal event type must be plan");
      checkIso(raw.at, "at");
      if (!isRecord(raw.plan)) invalid("journal event plan must be an object");
      if (!Array.isArray(raw.taskBatch)) invalid("journal event taskBatch must be an array");
      return {
        kind: "plan",
        at: raw.at as string,
        plan: raw.plan,
        taskBatch: raw.taskBatch as Record<string, unknown>[],
      };
    }
    invalid("journal event version must be 1 or 2");
  }

  private validateTask(raw: Record<string, unknown>, state: BoardState): {
    task: TeamTask;
    previous: TeamTask | undefined;
    graphChanged: boolean;
  } {
    if (typeof raw.id !== "string" || !isTaskId(raw.id)) invalid("task id must match task-<n>");
    if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) {
      invalid("task revision must be a positive integer");
    }
    const revision = raw.revision as number;
    const subject = checkText(raw.subject, "subject", MAX_SUBJECT_LENGTH);
    const description = checkText(raw.description, "description", MAX_DESCRIPTION_LENGTH);
    if (typeof raw.status !== "string" || !(STATUSES as readonly string[]).includes(raw.status)) {
      invalid("task status is invalid");
    }
    const status = raw.status as TaskStatus;
    const ownerId = checkOwner(raw.ownerId, "ownerId");
    const ownerName = checkOwner(raw.ownerName, "ownerName");
    if ((ownerId === null) !== (ownerName === null)) invalid("ownerId and ownerName must agree on nullability");
    if ((status === "pending" || status === "deleted") && ownerId !== null) {
      invalid(`${status} tasks must not have an owner`);
    }
    if (status !== "pending" && status !== "deleted" && ownerId === null) {
      invalid(`${status} tasks must have an owner`);
    }

    if (!Array.isArray(raw.blockedBy)) invalid("blockedBy must be an array");
    const blockedBy: string[] = [];
    const seenBlockers = new Set<string>();
    for (const blockerId of raw.blockedBy) {
      if (typeof blockerId !== "string" || !isTaskId(blockerId)) invalid("blockedBy entries must be task ids");
      if (seenBlockers.has(blockerId)) invalid("blockedBy entries must be unique");
      seenBlockers.add(blockerId);
      blockedBy.push(blockerId);
    }

    if (!Array.isArray(raw.writeScopes)) invalid("writeScopes must be an array");
    let writeScopes: string[];
    try {
      writeScopes = normalizeWriteScopes(raw.writeScopes as string[]);
    } catch (error) {
      invalid(error instanceof Error ? error.message : "writeScopes are invalid");
    }
    if (writeScopes.length !== raw.writeScopes.length) invalid("writeScopes entries must be unique");
    for (let index = 0; index < writeScopes.length; index += 1) {
      if (writeScopes[index] !== raw.writeScopes[index]) invalid("writeScopes must be normalized");
    }

    let output: string | undefined;
    if (raw.output !== undefined) {
      if (typeof raw.output !== "string") invalid("output must be a string");
      if (raw.output.length > MAX_OUTPUT_LENGTH) invalid("output is too long");
      output = raw.output;
    }

    const artifactPaths = normalizeArtifactPaths(raw.artifact_paths);
    if (raw.artifact_paths !== undefined) {
      const stored = raw.artifact_paths;
      if (
        !Array.isArray(stored) || stored.length !== artifactPaths.length ||
        artifactPaths.some((path, index) => path !== stored[index])
      ) {
        invalid("artifact_paths must be normalized and unique");
      }
    }

    // Optional verification metadata: a legacy line that omits every field stays valid.
    let verifyCmd: string | undefined;
    if (raw.verifyCmd !== undefined) verifyCmd = checkVerifyCmd(raw.verifyCmd);
    let verifyTimeoutSeconds: number | undefined;
    if (raw.verifyTimeoutSeconds !== undefined) {
      verifyTimeoutSeconds = checkVerifyTimeoutSeconds(raw.verifyTimeoutSeconds);
    }
    let verifyFailures: number | undefined;
    if (raw.verifyFailures !== undefined) {
      const checked = checkVerifyFailures(raw.verifyFailures);
      verifyFailures = checked === 0 ? undefined : checked;
    }
    let statusReason: string | undefined;
    if (raw.statusReason !== undefined) {
      statusReason = checkStatusReason(raw.statusReason);
      if (status !== "blocked" && status !== "interrupted") {
        invalid("statusReason is only allowed on a blocked or interrupted task");
      }
    }
    const reviewSettings = checkReviewSettings(raw);
    const reviewRounds = raw.reviewRounds === undefined ? undefined : checkReviewRounds(raw.reviewRounds);
    let reviewStatus: TaskReviewStatus | undefined;
    if (raw.reviewStatus !== undefined) reviewStatus = checkReviewStatus(raw.reviewStatus);
    // v0.6.3 acceptance evidence. Every field is optional so pre-0.6.3 journal
    // lines stay replayable; once present the values must stay internally
    // consistent or the line is corrupt.
    let reviewVerdict: TaskReviewVerdict | undefined;
    if (raw.reviewVerdict !== undefined) reviewVerdict = checkReviewVerdict(raw.reviewVerdict);
    let reviewSource: ReviewDecisionSource | undefined;
    if (raw.reviewSource !== undefined) {
      if (!isDecisionSource(raw.reviewSource) || raw.reviewSource === "automatic_policy") invalid("reviewSource is invalid");
      reviewSource = raw.reviewSource;
    }
    let reviewManualRevision: number | undefined;
    if (raw.reviewManualRevision !== undefined) {
      reviewManualRevision = checkNonNegativeInteger(raw.reviewManualRevision, "reviewManualRevision", revision);
      if (reviewManualRevision < 1) invalid("reviewManualRevision must be positive");
    }
    let reviewOutput: string | undefined;
    if (raw.reviewOutput !== undefined) {
      if (typeof raw.reviewOutput !== "string") invalid("reviewOutput must be a string");
      if (raw.reviewOutput.length > MAX_OUTPUT_LENGTH) invalid("reviewOutput is too long");
      reviewOutput = raw.reviewOutput;
    }
    let authorOutput: string | undefined;
    if (raw.authorOutput !== undefined) {
      if (typeof raw.authorOutput !== "string") invalid("authorOutput must be a string");
      if (raw.authorOutput.length > MAX_OUTPUT_LENGTH) invalid("authorOutput is too long");
      authorOutput = raw.authorOutput;
    }
    const reviewHistory = raw.reviewHistory === undefined ? undefined : checkReviewHistory(raw.reviewHistory);
    const reviewAttempts = raw.reviewAttempts === undefined
      ? undefined
      : checkNonNegativeInteger(raw.reviewAttempts, "reviewAttempts", 100);
    const reviewReworkCount = raw.reviewReworkCount === undefined
      ? undefined
      : checkNonNegativeInteger(raw.reviewReworkCount, "reviewReworkCount", 100);
    const verifyAttempts = raw.verifyAttempts === undefined
      ? undefined
      : checkNonNegativeInteger(raw.verifyAttempts, "verifyAttempts", 1000);
    const verifyTotalFailures = raw.verifyTotalFailures === undefined
      ? undefined
      : checkNonNegativeInteger(raw.verifyTotalFailures, "verifyTotalFailures", 1000);
    let verifySummary: string | undefined;
    if (raw.verifySummary !== undefined) {
      if (typeof raw.verifySummary !== "string") invalid("verifySummary must be a string");
      if (raw.verifySummary.length > MAX_VERIFY_SUMMARY_LENGTH) invalid("verifySummary is too long");
      verifySummary = raw.verifySummary;
    }
    let reviewAcceptedRevision: number | undefined;
    if (raw.reviewAcceptedRevision !== undefined) {
      reviewAcceptedRevision = checkNonNegativeInteger(raw.reviewAcceptedRevision, "reviewAcceptedRevision", revision);
      if (reviewAcceptedRevision < 1) invalid("reviewAcceptedRevision must be positive");
      if (reviewAcceptedRevision > revision) invalid("reviewAcceptedRevision cannot be ahead of the task revision");
      if (reviewStatus !== "passed" && reviewStatus !== "caught_and_fixed") {
        invalid("reviewAcceptedRevision requires a passed review");
      }
    }
    let reviewEvidenceDigest: string | undefined;
    if (raw.reviewEvidenceDigest !== undefined) {
      if (typeof raw.reviewEvidenceDigest !== "string" || !/^[0-9a-f]{16}$/u.test(raw.reviewEvidenceDigest)) {
        invalid("reviewEvidenceDigest must be 16 lowercase hex characters");
      }
      reviewEvidenceDigest = raw.reviewEvidenceDigest;
    }
    if (reviewVerdict === "approved" && reviewStatus !== "passed" && reviewStatus !== "caught_and_fixed") {
      invalid("an approved reviewVerdict requires a passed review");
    }

    const createdAt = checkIso(raw.createdAt, "createdAt");
    const updatedAt = checkIso(raw.updatedAt, "updatedAt");

    const previous = state.tasks.get(raw.id);
    if (reviewManualRevision === revision && (previous?.status !== "completed" || previous.reviewStatus !== "in_review"
      || status !== "blocked" || !isManualReviewReason(statusReason) || reviewStatus !== "changes_requested"
      || reviewSource !== "independent_reviewer" || reviewVerdict === undefined || reviewVerdict === "approved")) {
      invalid("reviewManualRevision requires a terminal independent review of the previous submission");
    }
    if (previous === undefined) {
      if (revision !== 1) invalid("a new task must start at revision 1");
      if (status !== "pending") invalid("a new task must start pending");
      if (taskIdNumber(raw.id) !== state.nextTaskNumber) {
        invalid(`task id ${raw.id} does not match the next task number`);
      }
    } else {
      if (revision !== previous.revision + 1) {
        invalid("task revision must be exactly the previous revision plus one");
      }
      if (status === "deleted" && previous.status === "deleted") invalid("deleted tasks are terminal");
      const manualAcceptance = previous.status === "blocked" && status === "completed"
        && storedReviewEligibility(previous) === "manual_required" && reviewVerdict === "approved"
        && (reviewSource === "ui" || reviewSource === "model") && reviewAcceptedRevision === revision
        && reviewEvidenceDigest === taskEvidenceDigest(previous);
      if (!manualAcceptance && !ALLOWED_STATUS_TRANSITIONS[previous.status].includes(status)) {
        invalid(`status transition ${previous.status} -> ${status} is not allowed`);
      }
      if (previous.createdAt !== createdAt) invalid("createdAt must not change");
      if (previous.id !== raw.id) invalid("task id must not change");
    }

    for (const blockerId of blockedBy) {
      if (blockerId === raw.id) invalid("a task must not depend on itself");
      const blocker = state.tasks.get(blockerId);
      if (blocker === undefined || blocker.status === "deleted") {
        invalid(`blocker ${blockerId} does not exist`);
      }
    }

    if (status === "deleted") {
      for (const dependent of state.tasks.values()) {
        if (dependent.status !== "deleted" && dependent.blockedBy.includes(raw.id)) {
          invalid(`cannot delete ${raw.id} while ${dependent.id} depends on it`);
        }
      }
    }

    let handoff: TaskHandoff | undefined;
    if (raw.handoff !== undefined) handoff = checkHandoff(raw.handoff);

    const artifactSources = raw.artifactSources === undefined ? undefined : checkArtifactSources(raw.artifactSources, revision);
    const artifactHistory = raw.artifactHistory === undefined ? undefined : checkArtifactHistory(raw.artifactHistory, revision);

    const task: TeamTask = {
      id: raw.id,
      revision,
      subject,
      description,
      status,
      ownerId,
      ownerName,
      blockedBy,
      writeScopes,
      createdAt,
      updatedAt,
      ...(output === undefined ? {} : { output }),
      ...(authorOutput === undefined ? {} : { authorOutput }),
      ...(artifactPaths.length === 0 ? {} : { artifact_paths: artifactPaths }),
      ...(artifactSources === undefined || artifactSources.length === 0 ? {} : { artifactSources }),
      ...(artifactHistory === undefined || artifactHistory.length === 0 ? {} : { artifactHistory }),
      ...(handoff === undefined ? {} : { handoff }),
      ...(verifyCmd === undefined ? {} : { verifyCmd }),
      ...(verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds }),
      ...(verifyFailures === undefined ? {} : { verifyFailures }),
      ...reviewSettings,
      ...(reviewRounds === undefined ? {} : { reviewRounds }),
      ...(reviewStatus === undefined ? {} : { reviewStatus }),
      ...(reviewVerdict === undefined ? {} : { reviewVerdict }),
      ...(reviewVerdict === undefined || reviewSource === undefined ? {} : { reviewSource }),
      ...(reviewManualRevision === undefined ? {} : { reviewManualRevision }),
      ...(reviewOutput === undefined ? {} : { reviewOutput }),
      ...(reviewHistory === undefined ? {} : { reviewHistory }),
      ...(reviewAttempts === undefined ? {} : { reviewAttempts }),
      ...(reviewReworkCount === undefined ? {} : { reviewReworkCount }),
      ...(reviewAcceptedRevision === undefined ? {} : { reviewAcceptedRevision }),
      ...(reviewEvidenceDigest === undefined ? {} : { reviewEvidenceDigest }),
      ...(verifyAttempts === undefined ? {} : { verifyAttempts }),
      ...(verifyTotalFailures === undefined ? {} : { verifyTotalFailures }),
      ...(verifySummary === undefined ? {} : { verifySummary }),
      ...(statusReason === undefined ? {} : { statusReason }),
    };

    const graphChanged =
      previous === undefined ||
      blockedBy.length !== previous.blockedBy.length ||
      blockedBy.some((blockerId, index) => blockerId !== previous.blockedBy[index]);
    if (graphChanged && status !== "deleted") {
      const map = new Map(state.tasks);
      map.set(task.id, task);
      assertTaskGraphCandidate([...map.values()], task);
    }
    return { task, previous, graphChanged };
  }

  private state(): BoardState {
    return { tasks: this.taskMap, nextTaskNumber: this.nextTaskNumberValue };
  }

  private commit(task: TeamTask, previous: TeamTask | undefined, graphChanged: boolean): void {
    void graphChanged;
    if (this.taskMapShared) {
      this.taskMap = new Map(this.taskMap);
      this.taskMapShared = false;
      this.taskMapView = undefined;
    }
    this.taskMap.set(task.id, freezeProjectionValue(task));
    if (previous === undefined) this.nextTaskNumberValue += 1;
  }

  private commitPlan(plan: TeamPlan, tasks: readonly TeamTask[]): void {
    for (const task of tasks) this.commit(task, undefined, true);
    this.planValue = freezeProjectionValue(plan);
  }

  private checkPlanKey(value: unknown, field: string): string {
    try {
      return normalizePlanKey(value, field);
    } catch (error) {
      if (error instanceof TeamError) invalid(error.message);
      throw error;
    }
  }

  private validatePlan(
    raw: Record<string, unknown>,
    taskBatch: readonly Record<string, unknown>[],
    state: BoardState,
  ): { plan: TeamPlan; tasks: TeamTask[] } {
    if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) {
      invalid("plan revision must be a positive integer");
    }
    const revision = raw.revision as number;
    if (raw.status !== "draft" && raw.status !== "approved" && raw.status !== "rejected") {
      invalid("plan status is invalid");
    }
    const status = raw.status as PlanStatus;
    const createdAt = checkIso(raw.createdAt, "plan createdAt");
    const updatedAt = checkIso(raw.updatedAt, "plan updatedAt");
    const decidedAt = raw.decidedAt === null ? null : checkIso(raw.decidedAt, "plan decidedAt");
    const decidedBy =
      raw.decidedBy === null ? null : checkText(raw.decidedBy, "plan decidedBy", MAX_OWNER_LENGTH);
    if (raw.decision !== null && raw.decision !== "approve" && raw.decision !== "reject") {
      invalid("plan decision is invalid");
    }
    const decision = raw.decision as PlanDecision | null;
    let decisionSource: PlanDecisionSource | undefined;
    if (raw.decisionSource !== undefined) {
      if (!isDecisionSource(raw.decisionSource) || raw.decisionSource === "independent_reviewer") invalid("plan decisionSource is invalid");
      decisionSource = raw.decisionSource;
    }

    if (status === "draft") {
      if (decidedAt !== null || decidedBy !== null || decision !== null || decisionSource !== undefined) {
        invalid("a draft plan must not carry a decision");
      }
    } else if (status === "approved") {
      if (decidedAt === null || decidedBy === null || decision !== "approve") {
        invalid("an approved plan must carry an approve decision");
      }
    } else if (decidedAt === null || decidedBy === null || decision !== "reject") {
      invalid("a rejected plan must carry a reject decision");
    }

    const previousPlan = this.planValue;
    if (previousPlan === null) {
      if (state.nextTaskNumber !== 1) invalid("the first plan requires a new board with no task history");
      if (revision !== 1) invalid("the first plan must be revision 1");
      if (status !== "draft") invalid("the first plan must be a draft");
    } else {
      if (previousPlan.status === "approved") invalid("the approved plan is final");
      if (revision !== previousPlan.revision + 1) {
        invalid("plan revision must be exactly the previous revision plus one");
      }
      if (previousPlan.status === "draft" && status === "draft") {
        invalid("a draft plan must be decided before it can be replaced");
      }
      if (previousPlan.status === "rejected" && status !== "draft") {
        invalid("a rejected plan may only be followed by a new draft");
      }
      if (previousPlan.status === "draft" && createdAt !== previousPlan.createdAt) {
        invalid("deciding a draft plan must not change its creation time");
      }
    }

    if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
      invalid("plan tasks must be a non-empty array");
    }

    const planTasks: TeamPlanTask[] = (raw.tasks as unknown[]).map((value, index) => {
      if (!isRecord(value)) invalid(`plan task ${index} must be an object`);
      const key = this.checkPlanKey(value.key, `plan.tasks[${index}].key`);
      const subject = checkText(value.subject, `plan.tasks[${index}].subject`, MAX_SUBJECT_LENGTH);
      const description = checkText(
        value.description,
        `plan.tasks[${index}].description`,
        MAX_DESCRIPTION_LENGTH,
      );
      if (!Array.isArray(value.blockedBy)) invalid(`plan.tasks[${index}].blockedBy must be an array`);
      const blockedBy = (value.blockedBy as unknown[]).map((dependency, depIndex) =>
        this.checkPlanKey(dependency, `plan.tasks[${index}].blockedBy[${depIndex}]`),
      );
      if (!Array.isArray(value.writeScopes)) invalid(`plan.tasks[${index}].writeScopes must be an array`);
      let writeScopes: string[];
      try {
        writeScopes = normalizeWriteScopes(value.writeScopes as string[]);
      } catch (error) {
        invalid(error instanceof Error ? error.message : "plan writeScopes are invalid");
      }
      if (writeScopes.length !== value.writeScopes.length) invalid("plan writeScopes entries must be unique");
      for (let scopeIndex = 0; scopeIndex < writeScopes.length; scopeIndex += 1) {
        if (writeScopes[scopeIndex] !== value.writeScopes[scopeIndex]) invalid("plan writeScopes must be normalized");
      }
      const taskIdValue = value.taskId;
      if (status !== "approved") {
        if (taskIdValue !== null) invalid("only an approved plan may carry task ids");
      } else if (typeof taskIdValue !== "string" || !isTaskId(taskIdValue)) {
        invalid(`plan.tasks[${index}].taskId must use the form task-<n>`);
      }
      let verifyCmd: string | undefined;
      if (value.verifyCmd !== undefined) verifyCmd = checkVerifyCmd(value.verifyCmd);
      let verifyTimeoutSeconds: number | undefined;
      if (value.verifyTimeoutSeconds !== undefined) {
        verifyTimeoutSeconds = checkVerifyTimeoutSeconds(value.verifyTimeoutSeconds);
      }
      return {
        key,
        subject,
        description,
        blockedBy,
        writeScopes,
        ...(verifyCmd === undefined ? {} : { verifyCmd }),
        ...(verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds }),
        ...checkReviewSettings(value),
        taskId: taskIdValue === null ? null : (taskIdValue as string),
      };
    });

    try {
      assertPlanTaskGraph(planTasks);
    } catch (error) {
      if (error instanceof PlanGraphError) invalid(error.message);
      invalid(error instanceof Error ? error.message : "plan tasks are invalid");
    }

    if (previousPlan !== null && previousPlan.status === "draft") {
      const unchanged =
        previousPlan.tasks.length === planTasks.length &&
        previousPlan.tasks.every((before, taskIndex) => {
          const after = planTasks[taskIndex];
          if (after === undefined) return false;
          if (
            before.key !== after.key ||
            before.subject !== after.subject ||
            before.description !== after.description ||
            before.blockedBy.join("\u0000") !== after.blockedBy.join("\u0000") ||
            before.verifyCmd !== after.verifyCmd ||
            before.verifyTimeoutSeconds !== after.verifyTimeoutSeconds ||
            before.reviewModel !== after.reviewModel ||
            before.maxReviewRounds !== after.maxReviewRounds
          ) {
            return false;
          }
          return (
            before.writeScopes.length === after.writeScopes.length &&
            before.writeScopes.every((scope, scopeIndex) => scope === after.writeScopes[scopeIndex])
          );
        });
      if (!unchanged) invalid("deciding a draft plan must not change its tasks");
    }

    const materialized: TeamTask[] = [];
    const simulatedTasks = new Map<string, TeamTask>();
    state.tasks.forEach((task, taskId) => simulatedTasks.set(taskId, task));
    const simulated: { tasks: Map<string, TeamTask>; nextTaskNumber: number } = {
      tasks: simulatedTasks,
      nextTaskNumber: state.nextTaskNumber,
    };
    if (status === "approved") {
      if (taskBatch.length !== planTasks.length) {
        invalid("an approved plan must materialize every plan task");
      }
      const byLowerKey = new Map(planTasks.map((task) => [task.key.toLowerCase(), task]));
      for (let index = 0; index < taskBatch.length; index += 1) {
        const taskRaw = taskBatch[index];
        const planTask = planTasks[index];
        if (!isRecord(taskRaw) || planTask === undefined) {
          invalid(`plan task ${index} is missing its materialized task`);
        }
        const rawBlockers = taskRaw.blockedBy;
        if (!Array.isArray(rawBlockers)) invalid(`plan task ${index} blockedBy must be an array`);
        if (rawBlockers.some((blocker) => typeof blocker !== "string" || !isTaskId(blocker))) {
          invalid(`plan task ${index} blockedBy must contain task ids`);
        }
        if (new Set(rawBlockers).size !== rawBlockers.length) {
          invalid(`plan task ${index} blockedBy must not repeat dependencies`);
        }
        const candidate = this.validateTask({ ...taskRaw, blockedBy: [] }, simulated);
        if (candidate.previous !== undefined) {
          invalid(`plan materialized task ${candidate.task.id} already exists`);
        }
        if (candidate.task.id !== planTask.taskId) invalid("materialized task ids do not match the plan");
        if (candidate.task.subject !== planTask.subject || candidate.task.description !== planTask.description) {
          invalid("materialized task content does not match the plan");
        }
        const sameScopes =
          candidate.task.writeScopes.length === planTask.writeScopes.length &&
          candidate.task.writeScopes.every((scope, scopeIndex) => scope === planTask.writeScopes[scopeIndex]);
        if (!sameScopes) invalid("materialized writeScopes do not match the plan");
        if (
          candidate.task.verifyCmd !== planTask.verifyCmd ||
          candidate.task.verifyTimeoutSeconds !== planTask.verifyTimeoutSeconds
        ) {
          invalid("materialized verify settings do not match the plan");
        }
        if (
          candidate.task.reviewModel !== planTask.reviewModel ||
          candidate.task.maxReviewRounds !== planTask.maxReviewRounds
        ) {
          invalid("materialized review settings do not match the plan");
        }
        const expectedBlockers: string[] = [];
        for (const dependency of planTask.blockedBy) {
          const target = byLowerKey.get(dependency.toLowerCase());
          if (target === undefined || target.taskId === null) {
            invalid(`plan dependency ${dependency} is not materialized`);
          }
          expectedBlockers.push(target.taskId);
        }
        const actualBlockers = rawBlockers as string[];
        if (
          expectedBlockers.length !== actualBlockers.length ||
          expectedBlockers.some((blockerId, blockerIndex) => blockerId !== actualBlockers[blockerIndex])
        ) {
          invalid("materialized dependencies do not match the plan");
        }
        const materializedTask: TeamTask = { ...candidate.task, blockedBy: expectedBlockers };
        simulated.tasks.set(materializedTask.id, materializedTask);
        simulated.nextTaskNumber += 1;
        materialized.push(materializedTask);
      }
    } else if (taskBatch.length !== 0) {
      invalid("only an approved plan may create tasks");
    }

    return {
      plan: { revision, status, createdAt, updatedAt, decidedAt, decidedBy, decision,
        ...(decisionSource === undefined ? {} : { decisionSource }), tasks: planTasks },
      tasks: materialized,
    };
  }
}


export { TaskProjection as Projection };

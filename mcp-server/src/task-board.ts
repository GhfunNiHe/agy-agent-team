import * as nodeFs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_LIST_LIMIT,
  DEFAULT_MAX_TASKS,
  DEFAULT_STATE_DIR,
  DEFAULT_VERIFY_MAX_FAILURES,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIST_LIMIT,
  MAX_OUTPUT_LENGTH,
  MAX_PLAN_PAYLOAD_BYTES,
  MAX_REVIEW_MODEL_LENGTH,
  MAX_STATUS_REASON_LENGTH,
  MAX_SUBJECT_LENGTH,
  MAX_VERIFY_SUMMARY_LENGTH,
  TASK_STATUS_REASONS,
  TeamError,
  formatTaskId,
  isTaskId,
  normalizeBoardId,
  taskIdNumber,
  type CompactTaskView,
  type DeletedTaskReceipt,
  type ArtifactHistoryEntry,
  type ArtifactSource,
  type ArtifactWorkspaceMode,
  type PlanDecisionSource,
  type ReviewDecisionSource,
  type TaskAction,
  type TaskBoardSnapshot,
  type TaskReviewStatus,
  type TaskReviewVerdict,
  type TaskStatus,
  type TeamPlan,
  type TeamPlanView,
  type TeamTask,
} from "./types.js";
import {
  appendReviewHistory,
  isManualReviewReason,
  isReviewBlockingReason,
  isTaskAccepted,
  nextManualReviewRound,
  storedReviewEligibility,
  taskEvidenceDigest,
} from "./task-completion.js";
import { TaskJournal, type JournalFs, type JournalTransaction } from "./journal.js";
import {
  TaskGraphError,
  assertTaskGraphCandidate,
  displayOwner,
  normalizeActor,
  normalizeArtifactPaths,
  normalizeArtifactWorkspaceMode,
  normalizeReplacementArtifactPaths,
  appendArtifactHistory,
  buildArtifactHistoryEntry,
  createTaskViewIndex,
  mergeArtifactPaths,
  recordArtifactSources,
  normalizeMaxReviewRounds,
  normalizePlanTasks,
  normalizeReviewModel,
  normalizeVerifyCmd,
  normalizeVerifyTimeoutSeconds,
  normalizeWriteScopes,
  requiredText,
  taskReady,
  toCompactTaskView,
  toDeletedTaskReceipt,
  toIndexedCompactTaskView,
  toPlanView,
} from "./task-view.js";

export interface TaskBoardOptions {
  workspaceRoot: string;
  boardId?: string;
  stateDir?: string;
  maxTasks?: number;
  now?: () => Date;
  fs?: JournalFs;
}

export interface CreateTaskInput {
  subject: string;
  description: string;
  blockedBy?: readonly string[];
  writeScopes?: readonly string[];
  caller?: string;
  /** Optional deterministic verification command run before completion. */
  verifyCmd?: string;
  /** Optional timeout for verifyCmd in seconds. */
  verifyTimeoutSeconds?: number;
  /** Optional review model alias for automated fresh-context review. */
  reviewModel?: string;
  /** Optional max automated review rework rounds (0-3). */
  maxReviewRounds?: number;
}

export interface GetTaskInput {
  taskId: string;
  /** Internal UI detail read only; the caller must redact before transport. */
  includeReviewText?: boolean;
}

/** Raw owner identities needed by the completion gate; CompactTaskView.owner is display-only. */
export interface CompletionTaskSnapshot {
  task: CompactTaskView;
  ownerId: string | null;
  ownerName: string | null;
  /** Direct dependency state from the same transaction, when verification has dependencies. */
  verifyDependencyBaseline?: string;
}

export interface CompletionPreconditionsInput {
  taskId: string;
  expectedRevision: number;
  caller: string;
  callerRole?: "lead" | "member";
}

export interface ListTasksInput {
  status?: TaskStatus;
  owner?: string;
  unowned?: boolean;
  ready?: boolean;
  /** Filter by projected review badge (recovery scans for in_review tasks). */
  reviewStatus?: TaskReviewStatus;
  cursor?: number;
  /** Keyset cursor: return only tasks whose taskIdNumber is strictly greater. */
  afterTaskNumber?: number;
  limit?: number;
}

export interface TaskListResult {
  tasks: CompactTaskView[];
  total: number;
  next_cursor: number | null;
  /** Present only for keyset pages; null when there is no later task. */
  next_after_task_number?: number | null;
}

export interface UpdateTaskInput {
  taskId: string;
  expectedRevision: number;
  action: TaskAction;
  caller: string;
  callerRole?: "lead" | "member";
  owner?: string;
  subject?: string;
  description?: string;
  blockedBy?: readonly string[];
  writeScopes?: readonly string[];
  output?: string;
  /** Merge new workspace-relative artifact references into the current task. */
  artifactPaths?: string[];
  /**
   * P1-4 (R17): explicitly replace the current artifact set instead of merging it.
   * Requires a non-empty `artifactPaths`; an empty replacement never clears.
   */
  replaceArtifactPaths?: boolean;
  /** P1-4 (R17): workspace the references came from; unknown is never guessed. */
  artifactWorkspaceMode?: ArtifactWorkspaceMode;
  /** Lead-only on edit: change or clear ("") the deterministic verify command. */
  verifyCmd?: string;
  /** Lead-only on edit: change or clear the verify_cmd timeout. */
  verifyTimeoutSeconds?: number;
  /** Lead-only verdict for action "review". */
  reviewVerdict?: Exclude<TaskReviewVerdict, "invalid">;
  /** Reviewer verdict text recorded by a manual review; never the author's output. */
  reviewOutput?: string;
  /** Internal transport provenance and policy check, never client arguments. */
  reviewDecision?: BoardDecisionAuthorization;
  /** INTERNAL (not an MCP input): review round cap normalized against runtime policy on completion. */
  effectiveMaxReviewRounds?: number;
  /** INTERNAL: only settle verification if its dependency baseline still matches under the lock. */
  expectedVerifyDependencyBaseline?: string;
  /** INTERNAL (not an MCP input): successful verify evidence, written by the completion gate. */
  verifyAttempts?: number;
  verifyTotalFailures?: number;
  verifySummary?: string;
  /** INTERNAL (not an MCP input): author note kept apart from appended verify evidence. */
  authorOutput?: string;
}

export interface PlanTaskDraft {
  key: string;
  subject: string;
  description: string;
  blockedBy?: readonly string[];
  writeScopes?: readonly string[];
  verifyCmd?: string;
  verifyTimeoutSeconds?: number;
  reviewModel?: string;
  maxReviewRounds?: number;
}

export interface RecordVerifyFailureInput {
  taskId: string;
  expectedRevision: number;
  caller: string;
  callerRole?: "lead" | "member";
  /** Gate-supplied guard; a failure against changed dependencies must not count as a strike. */
  expectedVerifyDependencyBaseline?: string;
  /** Bounded failure output retained as the task output. */
  output?: string;
  /** Human-readable summary of the failed verify run (kept apart from the author output). */
  summary?: string;
  /** Consecutive failures that block the task; defaults to DEFAULT_VERIFY_MAX_FAILURES. */
  maxFailures?: number;
}

export interface MarkTaskBlockedInput {
  taskId: string;
  reason: string;
  output?: string;
  /** Optional owner guard: skip the transition if the task is no longer owned by this actor. */
  expectedOwner?: string;
  /** Optional CAS guard: skip the transition when the task moved on since it was scanned. */
  expectedRevision?: number;
}

export interface MarkTaskInterruptedInput {
  taskId: string;
  reason?: string;
  /** Optional owner guard: skip the transition if the task is no longer owned by this actor. */
  expectedOwner?: string;
  /** Optional CAS guard: skip the transition when the task moved on since it was scanned. */
  expectedRevision?: number;
}

export interface ResumeTaskInput {
  taskId: string;
  caller?: string;
  /** Optional guards: return null instead of resuming a different lifecycle. */
  expectedOwner?: string;
  expectedRevision?: number;
  expectedStatusReason?: string;
}

export interface RecordVerifyFailureResult {
  task: CompactTaskView;
  blocked: boolean;
  failures: number;
}

export interface ProposePlanInput {
  tasks: readonly PlanTaskDraft[];
}

export interface DecidePlanInput {
  expectedRevision: number;
  decision: "approve" | "reject";
  caller: string;
  callerRole: "lead" | "member";
  authorization?: BoardDecisionAuthorization;
}

export interface BoardDecisionAuthorization {
  source: "ui" | "model";
  /** Resolves current policy under the same journal lock as the decision. */
  check: () => void;
}

const TASK_ACTIONS: readonly TaskAction[] = [
  "claim",
  "release",
  "edit",
  "set_dependencies",
  "complete",
  "review",
  "reopen",
  "reassign",
  "delete",
];

function invalidArgument(message: string, details: Record<string, unknown> = {}): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function verifyDependencyBaseline(tx: JournalTransaction, task: TeamTask): string | undefined {
  if (task.blockedBy.length === 0) return undefined;
  return JSON.stringify(task.blockedBy.map((id) => {
    const dependency = tx.getTask(id);
    return dependency === undefined
      ? [id, null]
      : [id, dependency.revision, dependency.status, isTaskAccepted(dependency)];
  }));
}

function isErrno(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function normalizeTaskIdValue(value: unknown, field: string): string {
  if (typeof value !== "string" || !isTaskId(value)) {
    invalidArgument(`${field} must use the form task-<n>`, { field, task_id: value });
  }
  return value;
}

function normalizeBlockedByValue(values: unknown): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) invalidArgument("blocked_by must be an array", { field: "blocked_by" });
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !isTaskId(value)) {
      invalidArgument("blocked_by entries must use the form task-<n>", { field: "blocked_by", task_id: value });
    }
    if (seen.has(value)) invalidArgument("blocked_by entries must be unique", { field: "blocked_by", task_id: value });
    seen.add(value);
    result.push(value);
  }
  return result;
}

function normalizeExpectedRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    invalidArgument("expected_revision must be a positive integer", { field: "expected_revision" });
  }
  return value as number;
}

function normalizeAction(value: unknown): TaskAction {
  if (typeof value !== "string" || !(TASK_ACTIONS as readonly string[]).includes(value)) {
    invalidArgument("action is invalid", { field: "action", value });
  }
  return value as TaskAction;
}

function normalizeCallerRole(value: unknown): "lead" | "member" {
  if (value === undefined) return "member";
  if (value === "lead" || value === "member") return value;
  return invalidArgument("caller_role must be lead or member", { field: "caller_role", value });
}

function normalizeStatusFilter(value: unknown): TaskStatus | undefined {
  if (value === undefined) return undefined;
  if (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "blocked" ||
    value === "interrupted" ||
    value === "deleted"
  ) {
    return value;
  }
  return invalidArgument("status is invalid", { field: "status", value });
}

function normalizeReviewStatusFilter(value: unknown): TaskReviewStatus | undefined {
  if (value === undefined) return undefined;
  if (
    value === "pending" ||
    value === "in_review" ||
    value === "changes_requested" ||
    value === "passed" ||
    value === "caught_and_fixed"
  ) {
    return value;
  }
  return invalidArgument("review_status is invalid", { field: "review_status", value });
}

function normalizeMaxFailures(value: unknown): number {
  if (value === undefined) return DEFAULT_VERIFY_MAX_FAILURES;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    invalidArgument("max_failures must be a positive integer", { field: "max_failures" });
  }
  return value as number;
}

function normalizeLimitValue(value: unknown): number {
  if (value === undefined) return DEFAULT_LIST_LIMIT;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_LIST_LIMIT) {
    invalidArgument(`limit must be an integer between 1 and ${MAX_LIST_LIMIT}`, {
      field: "limit",
      max: MAX_LIST_LIMIT,
    });
  }
  return value as number;
}

function normalizeCursorValue(value: unknown): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    invalidArgument("cursor must be a non-negative integer", { field: "cursor" });
  }
  return value as number;
}

function normalizeAfterTaskNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    invalidArgument("after_task_number must be a non-negative integer", { field: "after_task_number" });
  }
  return value as number;
}

function normalizeOutputValue(value: unknown): string | undefined {
  if (typeof value !== "string") invalidArgument("output must be a string", { field: "output" });
  const trimmed = value.trim();
  if (trimmed.length > MAX_OUTPUT_LENGTH) {
    invalidArgument(`output must be at most ${MAX_OUTPUT_LENGTH} characters`, {
      field: "output",
      max_length: MAX_OUTPUT_LENGTH,
    });
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") invalidArgument(`${field} must be a boolean`, { field });
  return value;
}

function realWorkspaceRoot(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || !path.isAbsolute(value)) {
    invalidArgument("workspace_root must be an absolute path", { field: "workspace_root" });
  }
  try {
    const stat = nodeFs.statSync(value);
    if (!stat.isDirectory()) invalidArgument("workspace_root must be a directory", { field: "workspace_root" });
    return nodeFs.realpathSync(value);
  } catch (error) {
    if (error instanceof TeamError) throw error;
    invalidArgument("workspace_root does not exist or is not accessible", {
      field: "workspace_root",
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function lstatOrNull(filePath: string): nodeFs.Stats | null {
  try {
    return nodeFs.lstatSync(filePath);
  } catch (error) {
    if (isErrno(error) === "ENOENT") return null;
    invalidArgument("path could not be inspected safely", {
      path: filePath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function assertSafeExistingDirectoryComponents(root: string, target: string): void {
  const relative = path.relative(root, target);
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return;
    if (stat.isSymbolicLink()) {
      invalidArgument("state_dir must not traverse a symbolic link", { field: "state_dir", path: current });
    }
    if (!stat.isDirectory()) {
      invalidArgument("state_dir must contain only directories", { field: "state_dir", path: current });
    }
  }
}

export function resolveStateDir(root: string, value: unknown): string {
  const stateDirValue = value === undefined ? DEFAULT_STATE_DIR : value;
  if (typeof stateDirValue !== "string" || stateDirValue.trim().length === 0) {
    invalidArgument("state_dir must be a non-empty string", { field: "state_dir" });
  }
  const resolved = path.resolve(root, stateDirValue);
  const relative = path.relative(root, resolved);
  if (relative.length === 0 || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    invalidArgument("state_dir must stay inside workspace_root", { field: "state_dir" });
  }
  assertSafeExistingDirectoryComponents(root, resolved);
  return resolved;
}

function validateBoardPaths(stateDir: string, boardId: string): void {
  const boardDir = path.join(stateDir, boardId);
  const boardStat = lstatOrNull(boardDir);
  if (boardStat !== null) {
    if (boardStat.isSymbolicLink()) {
      invalidArgument("board directory must not be a symbolic link", { field: "board_id", path: boardDir });
    }
    if (!boardStat.isDirectory()) {
      invalidArgument("board directory must be a directory", { field: "board_id", path: boardDir });
    }
  }
  const journalPath = path.join(boardDir, "journal.jsonl");
  const journalStat = lstatOrNull(journalPath);
  if (journalStat !== null) {
    if (journalStat.isSymbolicLink()) {
      invalidArgument("journal must not be a symbolic link", { field: "state_dir", path: journalPath });
    }
    if (!journalStat.isFile()) {
      invalidArgument("journal must be a regular file", { field: "state_dir", path: journalPath });
    }
  }
}

function normalizeMaxTasks(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_TASKS;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    invalidArgument("max_tasks must be a positive integer", { field: "max_tasks" });
  }
  return value as number;
}

export class TaskBoard {
  readonly workspaceRoot: string;
  readonly boardId: string;
  readonly stateDir: string;
  readonly maxTasks: number;
  private readonly now: () => Date;
  private readonly journal: TaskJournal;
  private closed = false;

  constructor(options: TaskBoardOptions) {
    if (options === null || typeof options !== "object") {
      invalidArgument("task board options must be an object", { field: "options" });
    }
    this.workspaceRoot = realWorkspaceRoot(options.workspaceRoot);
    this.boardId = normalizeBoardId(options.boardId);
    this.stateDir = resolveStateDir(this.workspaceRoot, options.stateDir);
    this.maxTasks = normalizeMaxTasks(options.maxTasks);
    if (options.now !== undefined && typeof options.now !== "function") {
      invalidArgument("now must be a function", { field: "now" });
    }
    this.now = options.now ?? (() => new Date());
    validateBoardPaths(this.stateDir, this.boardId);
    this.journal = new TaskJournal({
      workspaceRoot: this.workspaceRoot,
      stateDir: this.stateDir,
      boardId: this.boardId,
      ...(options.fs === undefined ? {} : { fs: options.fs }),
    });
  }

  async createTask(input: CreateTaskInput): Promise<CompactTaskView> {
    if (input === null || typeof input !== "object") {
      invalidArgument("createTask input must be an object", { field: "input" });
    }
    const subject = requiredText(input.subject, "subject", MAX_SUBJECT_LENGTH);
    const description = requiredText(input.description, "description", MAX_DESCRIPTION_LENGTH);
    const blockedBy = normalizeBlockedByValue(input.blockedBy);
    const writeScopes = normalizeWriteScopes(input.writeScopes ?? []);
    const verifyCmd = normalizeVerifyCmd(input.verifyCmd, "verify_cmd");
    const verifyTimeoutSeconds = normalizeVerifyTimeoutSeconds(
      input.verifyTimeoutSeconds,
      "verify_timeout_seconds",
    );
    const reviewModel = normalizeReviewModel(input.reviewModel, "review_model");
    const maxReviewRounds = normalizeMaxReviewRounds(input.maxReviewRounds);
    if (input.caller !== undefined) normalizeActor(input.caller, "caller");

    let affectedTaskId: string | undefined;
    let affectedRevision: number | undefined;
    try {
      return await this.journal.transact((tx) => {
        this.assertExecutionApprovedIn(tx);
        const activeTasks = tx.activeTaskCount;
        if (activeTasks >= this.maxTasks) {
          throw new TeamError(
            "TEAM_TASK_LIMIT_EXCEEDED",
            `the board already has ${activeTasks} active tasks (max ${this.maxTasks})`,
            { max_tasks: this.maxTasks, active_tasks: activeTasks },
          );
        }
        const taskId = formatTaskId(tx.nextTaskId);
        this.assertDependenciesExist(tx, taskId, blockedBy, "blocked_by");
        const timestamp = this.timestamp();
        const task: TeamTask = {
          id: taskId,
          revision: 1,
          subject,
          description,
          status: "pending",
          ownerId: null,
          ownerName: null,
          blockedBy: [...blockedBy],
          writeScopes: [...writeScopes],
          ...(verifyCmd === undefined ? {} : { verifyCmd }),
          ...(verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds }),
          ...(reviewModel === undefined ? {} : { reviewModel }),
          ...(maxReviewRounds === undefined ? {} : { maxReviewRounds }),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        this.assertGraph([...tx.tasks.values()], task);
        affectedTaskId = task.id;
        affectedRevision = task.revision;
        tx.append(this.serializeEvent(timestamp, task));
        return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
      });
    } catch (error) {
      throw this.persistenceFailure(error, affectedTaskId, affectedRevision);
    }
  }

  /** One consistent read for runtime decisions. Does not page or compute the UI overlap graph. */
  async readMemberWork(memberId: string) {
    const owner = normalizeActor(memberId, "owner");
    return this.journal.transact((tx) => {
      const scopes = new Set<string>();
      const pendingReview: Array<{ id: string; revision: number }> = [];
      let claimed = false;
      for (const task of tx.tasks.values()) {
        if (task.ownerId !== owner && task.ownerName !== owner) continue;
        if (task.status === "in_progress") {
          claimed = true;
          for (const scope of task.writeScopes) scopes.add(scope);
        } else if (task.status === "completed" && !isTaskAccepted(task)) {
          pendingReview.push({ id: task.id, revision: task.revision });
        }
      }
      return { claimed, scopes: [...scopes], pendingReview };
    });
  }

  async getTask(input: GetTaskInput): Promise<CompactTaskView> {
    if (input === null || typeof input !== "object") {
      invalidArgument("getTask input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    return this.journal.transact((tx) => {
      const task = tx.getTask(taskId);
      if (task === undefined) {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} does not exist`, { task_id: taskId });
      }
      if (task.status === "deleted") {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} was deleted`, {
          task_id: taskId,
          reason: "deleted",
        });
      }
      return toCompactTaskView(task, [...tx.tasks.values()], {
        includeDescription: true,
        includeReviewText: input.includeReviewText === true,
      });
    });
  }

  async listTasks(input: ListTasksInput = {}): Promise<TaskListResult> {
    if (input === null || typeof input !== "object") {
      invalidArgument("listTasks input must be an object", { field: "input" });
    }
    const status = normalizeStatusFilter(input.status);
    const reviewStatusFilter = normalizeReviewStatusFilter(input.reviewStatus);
    const owner = input.owner === undefined ? undefined : normalizeActor(input.owner, "owner");
    const unowned = normalizeBoolean(input.unowned, "unowned");
    const ready = normalizeBoolean(input.ready, "ready");
    if (owner !== undefined && unowned !== undefined) {
      invalidArgument("owner and unowned are mutually exclusive", { fields: ["owner", "unowned"] });
    }
    const cursor = normalizeCursorValue(input.cursor);
    const afterTaskNumber = normalizeAfterTaskNumber(input.afterTaskNumber);
    if (afterTaskNumber !== undefined && input.cursor !== undefined) {
      invalidArgument("cursor and after_task_number are mutually exclusive", {
        fields: ["cursor", "after_task_number"],
      });
    }
    const limit = normalizeLimitValue(input.limit);

    return this.journal.read((tx) => {
      const allTasks = [...tx.tasks.values()];
      const filtered = allTasks
        .filter((task) => {
          if (task.status === "deleted") return false;
          if (status !== undefined && task.status !== status) return false;
          if (reviewStatusFilter !== undefined && task.reviewStatus !== reviewStatusFilter) return false;
          if (owner !== undefined && task.ownerId !== owner && task.ownerName !== owner) return false;
          if (unowned !== undefined && unowned !== (task.ownerId === null)) return false;
          if (ready !== undefined && ready !== (task.status === "pending" && taskReady(tx.tasks, task))) return false;
          return true;
        })
        .sort((left, right) => taskIdNumber(left.id) - taskIdNumber(right.id));
      const total = filtered.length;
      // Offset pages cannot safely resume while an earlier task leaves the
      // filter; keyset pages resume after the last numeric id instead.
      const remaining = afterTaskNumber === undefined
        ? undefined
        : filtered.filter((task) => taskIdNumber(task.id) > afterTaskNumber);
      const page = remaining === undefined ? filtered.slice(cursor, cursor + limit) : remaining.slice(0, limit);
      const index = createTaskViewIndex(allTasks);
      const views = page.map((task) => {
        const view = toIndexedCompactTaskView(task, index);
        // Keep the legacy output and omit only a duplicate author note on list pages.
        if (view.author_output && (view.output === view.author_output || view.output?.startsWith(view.author_output + "\n"))) {
          delete view.author_output;
        }
        return view;
      });
      if (remaining === undefined) {
        return {
          tasks: views,
          total,
          next_cursor: cursor + limit < total ? cursor + limit : null,
        };
      }
      const last = page[page.length - 1];
      return {
        tasks: views,
        total,
        next_cursor: null,
        next_after_task_number: remaining.length > limit && last !== undefined ? taskIdNumber(last.id) : null,
      };
    });
  }

  /**
   * P2-1: one read-only snapshot for the completion gate. It enforces the
   * complete branch's revision, permission and in-progress preconditions in
   * the same order as updateTask. Capture dependencies without requiring them
   * to be accepted here: verification still precedes the dependency block.
   * Legacy journals may carry distinct ownerId and ownerName values; calling
   * assertPermission here accepts either identity (CompactTaskView.owner is
   * display-only and must not decide completion authority).
   */
  async getCompletionSnapshot(input: CompletionPreconditionsInput): Promise<CompletionTaskSnapshot> {
    if (input === null || typeof input !== "object") {
      invalidArgument("completion snapshot input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
    const caller = normalizeActor(input.caller, "caller");
    const callerRole = normalizeCallerRole(input.callerRole);
    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined) {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} does not exist`, { task_id: taskId });
      }
      if (existing.revision !== expectedRevision) {
        throw new TeamError("TEAM_TASK_STALE_REVISION", `task ${taskId} is at revision ${existing.revision}`, {
          task_id: taskId,
          expected_revision: expectedRevision,
          current_revision: existing.revision,
        });
      }
      if (existing.status === "deleted") {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} was deleted`, {
          task_id: taskId,
          reason: "deleted",
        });
      }
      this.assertPermission(existing, caller, callerRole, "complete");
      if (existing.status !== "in_progress") {
        this.blocked(existing, "complete_requires_in_progress");
      }
      const baseline = existing.verifyCmd === undefined ? undefined : verifyDependencyBaseline(tx, existing);
      return {
        task: toCompactTaskView(existing, [...tx.tasks.values()], { includeDescription: true }),
        ownerId: existing.ownerId,
        ownerName: existing.ownerName,
        ...(baseline === undefined ? {} : { verifyDependencyBaseline: baseline }),
      };
    });
  }

  async updateTask(input: UpdateTaskInput): Promise<CompactTaskView | DeletedTaskReceipt> {
    if (input === null || typeof input !== "object") {
      invalidArgument("updateTask input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
    const action = normalizeAction(input.action);
    const caller = normalizeActor(input.caller, "caller");
    const callerRole = normalizeCallerRole(input.callerRole);
    // P1-4 (R17): merging stays the default and still fails closed on overflow;
    // only an explicit replace on edit/complete may drop the current set, and it must name paths.
    const replaceArtifactPaths = input.replaceArtifactPaths === true;
    if (replaceArtifactPaths && action !== "edit" && action !== "complete") {
      invalidArgument("replace_artifact_paths is only allowed for edit or complete", {
        field: "replace_artifact_paths",
        action,
      });
    }
    const artifactPaths = replaceArtifactPaths
      ? normalizeReplacementArtifactPaths(input.artifactPaths)
      : normalizeArtifactPaths(input.artifactPaths);

    let reviewVerdictValue: Exclude<TaskReviewVerdict, "invalid"> | undefined;
    let reviewOutputValue: string | undefined;
    if (action === "review") {
      if (input.reviewVerdict !== "approved" && input.reviewVerdict !== "changes_requested") {
        invalidArgument("review requires review_verdict approved or changes_requested", { field: "review_verdict" });
      }
      reviewVerdictValue = input.reviewVerdict;
      reviewOutputValue = input.reviewOutput === undefined ? undefined : normalizeOutputValue(input.reviewOutput);
      // P1-09: a verdict is evidence about the delivered artifact, never a way
      // to add or replace delivery artifacts.
      if (artifactPaths.length > 0) {
        invalidArgument("review must not change artifact_paths", { field: "artifact_paths" });
      }
    }
    let subject: string | undefined;
    let description: string | undefined;
    let writeScopes: string[] | undefined;
    let blockedBy: string[] | undefined;
    let owner: string | undefined;
    let output: string | undefined;
    let hasOutput = false;
    let verifyCmdValue: string | undefined;
    let hasVerifyCmd = false;
    let verifyTimeoutValue: number | undefined;
    let hasVerifyTimeout = false;
    // INTERNAL completion evidence (never exposed as MCP/CLI input): the gate
    // normalizes the effective review budget and records the successful verify run.
    let effectiveMaxReviewRoundsValue: number | undefined;
    let verifyAttemptsValue: number | undefined;
    let verifyTotalFailuresValue: number | undefined;
    let verifySummaryValue: string | undefined;
    let hasAuthorOutput = false;
    let authorOutputValue: string | undefined;
    if (action === "edit") {
      if (input.subject !== undefined) subject = requiredText(input.subject, "subject", MAX_SUBJECT_LENGTH);
      if (input.description !== undefined) description = requiredText(input.description, "description", MAX_DESCRIPTION_LENGTH);
      if (input.writeScopes !== undefined) writeScopes = normalizeWriteScopes(input.writeScopes);
      hasOutput = input.output !== undefined;
      if (hasOutput) output = normalizeOutputValue(input.output);
      hasVerifyCmd = input.verifyCmd !== undefined;
      if (hasVerifyCmd) verifyCmdValue = normalizeVerifyCmd(input.verifyCmd, "verify_cmd");
      hasVerifyTimeout = input.verifyTimeoutSeconds !== undefined;
      if (hasVerifyTimeout) {
        verifyTimeoutValue = normalizeVerifyTimeoutSeconds(input.verifyTimeoutSeconds, "verify_timeout_seconds");
      }
      if (
        subject === undefined &&
        description === undefined &&
        writeScopes === undefined &&
        artifactPaths.length === 0 &&
        !hasOutput &&
        !hasVerifyCmd &&
        !hasVerifyTimeout
      ) {
        invalidArgument("edit requires subject, description, write_scopes, output, artifact_paths, verify_cmd, or verify_timeout_seconds", {
          field: "action",
        });
      }
    } else if (action === "set_dependencies") {
      if (input.blockedBy === undefined) {
        invalidArgument("set_dependencies requires blocked_by", { field: "blocked_by" });
      }
      blockedBy = normalizeBlockedByValue(input.blockedBy);
    } else if (action === "reassign") {
      if (input.owner !== undefined) owner = normalizeActor(input.owner, "owner");
    } else if (action === "complete") {
      if (input.output !== undefined) {
        hasOutput = true;
        output = normalizeOutputValue(input.output);
      }
      if (input.effectiveMaxReviewRounds !== undefined) {
        if (
          !Number.isInteger(input.effectiveMaxReviewRounds) ||
          input.effectiveMaxReviewRounds < 0 ||
          input.effectiveMaxReviewRounds > 3
        ) {
          invalidArgument("effectiveMaxReviewRounds must be an integer between 0 and 3", { field: "effectiveMaxReviewRounds" });
        }
        effectiveMaxReviewRoundsValue = input.effectiveMaxReviewRounds;
      }
      for (const [field, value] of [["verifyAttempts", input.verifyAttempts], ["verifyTotalFailures", input.verifyTotalFailures]] as const) {
        if (value === undefined) continue;
        if (!Number.isInteger(value) || value < 0 || value > 1000) {
          invalidArgument(field + " must be an integer between 0 and 1000", { field });
        }
        if (field === "verifyAttempts") verifyAttemptsValue = value;
        else verifyTotalFailuresValue = value;
      }
      if (input.verifySummary !== undefined) {
        verifySummaryValue = input.verifySummary.slice(0, MAX_VERIFY_SUMMARY_LENGTH);
      }
      if (input.authorOutput !== undefined) {
        hasAuthorOutput = true;
        authorOutputValue = normalizeOutputValue(input.authorOutput);
      }
    }

    let affectedRevision = expectedRevision;
    try {
      return await this.journal.transact((tx) => {
        this.assertExecutionApprovedIn(tx);
        const existing = tx.getTask(taskId);
        if (existing === undefined) {
          throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} does not exist`, { task_id: taskId });
        }
        if (existing.revision !== expectedRevision) {
          throw new TeamError("TEAM_TASK_STALE_REVISION", `task ${taskId} is at revision ${existing.revision}`, {
            task_id: taskId,
            expected_revision: expectedRevision,
            current_revision: existing.revision,
          });
        }
        if (existing.status === "deleted") {
          throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} was deleted`, {
            task_id: taskId,
            reason: "deleted",
          });
        }

        this.assertPermission(existing, caller, callerRole, action, writeScopes);
        if (action === "review" && callerRole !== "lead") {
          this.requireLead(existing, caller, action, "recording a review verdict is a lead-only action");
        }
        if ((hasVerifyCmd || hasVerifyTimeout) && callerRole !== "lead") {
          this.requireLead(existing, caller, action, "changing a task's verify settings is a lead-only action");
        }

        // Delivery and its dependencies are frozen until an explicit reopen,
        // including when automatic review was disabled for this submission.
        if (existing.status === "completed" && (action === "edit" || action === "set_dependencies")) {
          throw new TeamError(
            "TEAM_TASK_ACCEPTED_LOCKED",
            `task ${existing.id} is completed. Reopen it before changing content or dependencies.`,
            { task_id: existing.id, review_status: existing.reviewStatus ?? null },
          );
        }

        // Merge under the same CAS lock. Reject overflow rather than discarding
        // evidence; an explicit replacement swaps the set and keeps the superseded
        // one in bounded, read-only history (P1-4 / R17).
        const priorSources: readonly ArtifactSource[] = existing.artifactSources ?? [];
        const priorHistory: readonly ArtifactHistoryEntry[] = existing.artifactHistory ?? [];
        const nextArtifacts = replaceArtifactPaths
          ? [...artifactPaths]
          : mergeArtifactPaths(existing.artifact_paths, artifactPaths);
        let nextArtifactHistory: readonly ArtifactHistoryEntry[] = priorHistory;
        let nextStatus: TaskStatus = existing.status;
        let nextOwnerId = existing.ownerId;
        let nextOwnerName = existing.ownerName;
        let nextSubject = existing.subject;
        let nextDescription = existing.description;
        let nextBlockedBy = [...existing.blockedBy];
        let nextWriteScopes = [...existing.writeScopes];
        let nextOutput = existing.output;
        let nextHandoff = existing.handoff;
        let nextVerifyCmd = existing.verifyCmd;
        let nextVerifyTimeout = existing.verifyTimeoutSeconds;
        let nextVerifyFailures = existing.verifyFailures;
        let nextStatusReason = existing.statusReason;
        let nextReviewRounds = existing.reviewRounds;
        let nextReviewStatus = existing.reviewStatus;
        let nextReviewVerdict = existing.reviewVerdict;
        let nextReviewSource = existing.reviewSource;
        let nextReviewOutput = existing.reviewOutput;
        let nextReviewHistory = existing.reviewHistory;
        let nextReviewAttempts = existing.reviewAttempts;
        let nextReviewReworkCount = existing.reviewReworkCount;
        let nextReviewAcceptedRevision = existing.reviewAcceptedRevision;
        let nextReviewEvidenceDigest = existing.reviewEvidenceDigest;
        let nextVerifyAttempts = existing.verifyAttempts;
        let nextVerifyTotalFailures = existing.verifyTotalFailures;
        let nextVerifySummary = existing.verifySummary;
        let nextAuthorOutput = existing.authorOutput;
        let nextMaxReviewRounds = existing.maxReviewRounds;

        if (action === "claim") {
          if (existing.status !== "pending") {
            this.blocked(existing, "claim_requires_pending", {
              unfinished_dependencies: existing.blockedBy.filter((id) => {
                const dependency = tx.getTask(id);
                return dependency !== undefined && !isTaskAccepted(dependency);
              }),
            });
          }
          this.assertDependenciesCompleted(tx, existing);
          nextStatus = "in_progress";
          nextOwnerId = caller;
          nextOwnerName = caller;
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
        } else if (action === "release") {
          if (
            existing.status !== "in_progress" &&
            existing.status !== "blocked" &&
            existing.status !== "interrupted"
          ) {
            this.blocked(existing, "release_requires_active");
          }
          nextStatus = "pending";
          nextOwnerId = null;
          nextOwnerName = null;
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
          // Releasing a blocked task starts a fresh lifecycle (same rule as reopen):
          // a task blocked by the review round limit must not re-block on its next
          // completion, and the UI must not keep showing the stale verdict. Releasing
          // an in-progress task keeps the bounded automatic rework counter instead,
          // because that task never left the review cycle.
          if (existing.status === "blocked") {
            nextReviewStatus = undefined;
            nextReviewVerdict = undefined;
            nextReviewOutput = undefined;
            nextReviewAcceptedRevision = undefined;
            nextReviewEvidenceDigest = undefined;
            if (
              existing.reviewModel !== undefined ||
              existing.reviewStatus !== undefined ||
              existing.reviewRounds !== undefined ||
              existing.reviewHistory !== undefined
            ) {
              nextReviewRounds = 0;
            }
          }
        } else if (action === "complete") {
          if (existing.status !== "in_progress") {
            this.blocked(existing, "complete_requires_in_progress");
          }
          this.assertDependenciesCompleted(tx, existing);
          this.assertVerifyDependencyBaseline(tx, existing, input.expectedVerifyDependencyBaseline);
          nextStatus = "completed";
          if (hasOutput) nextOutput = output;
          if (hasAuthorOutput) nextAuthorOutput = authorOutputValue;
          else if (hasOutput && verifySummaryValue === undefined) nextAuthorOutput = output;
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
          // Successful verify evidence survives the completion write, so a later
          // success replaces the previous failure summary instead of going silent.
          if (verifyAttemptsValue !== undefined) nextVerifyAttempts = verifyAttemptsValue;
          if (verifyTotalFailuresValue !== undefined) nextVerifyTotalFailures = verifyTotalFailuresValue;
          nextVerifySummary = verifySummaryValue;
          // Policy normalization: a reviewer configured with a zero round budget
          // accepts immediately instead of parking the task in_review forever.
          if (effectiveMaxReviewRoundsValue !== undefined) nextMaxReviewRounds = effectiveMaxReviewRoundsValue;
          const effectiveMaxReviewRounds = effectiveMaxReviewRoundsValue ?? existing.maxReviewRounds;
          // P1-02: completion is a claim, not acceptance. Reviewed tasks stay
          // completed but hold an in_review badge, so dependents, merges and
          // wake notifications cannot observe them as done before a verdict.
          if (existing.reviewModel !== undefined && effectiveMaxReviewRounds !== 0) {
            nextReviewStatus = "in_review";
            nextReviewVerdict = undefined;
            nextReviewSource = undefined;
            nextReviewOutput = undefined;
            nextReviewAcceptedRevision = undefined;
            nextReviewEvidenceDigest = undefined;
          }
        } else if (action === "review") {
          const authorization = input.reviewDecision;
          authorization?.check();
          // Public UI/model routes never infer eligibility from an absent local
          // reviewer or from a caller flag. Keep in-process historical callers
          // separate from the externally reachable decision service.
          const eligibility = storedReviewEligibility(existing);
          if (authorization !== undefined && eligibility !== "manual_required") {
            throw new TeamError(eligibility === "unknown" ? "TEAM_CONFLICT" : "TEAM_TASK_BLOCKED",
              eligibility === "unknown"
                ? "The independent reviewer is active or its termination is unconfirmed. This revision cannot be reviewed manually."
                : "This revision is not eligible for manual review. Check the task state and review round limit.",
              { task_id: taskId, review_eligibility: eligibility });
          }
          if (authorization === undefined && existing.status !== "completed") {
            this.blocked(existing, "review_requires_completed");
          }
          if (isTaskAccepted(existing)) {
            this.blocked(existing, "review_requires_pending_acceptance");
          }
          const verdict = reviewVerdictValue as Exclude<TaskReviewVerdict, "invalid">;
          const round = nextManualReviewRound(existing);
          if (round > 10) {
            invalidArgument("review limit of 10 rounds reached; use action=reopen to start a new review cycle", { field: "review_rounds", max: 10 });
          }
          nextReviewRounds = round;
          nextReviewAttempts = (existing.reviewAttempts ?? 0) + 1;
          nextReviewVerdict = verdict;
          nextReviewSource = authorization?.source ?? "legacy_unknown";
          nextReviewOutput = reviewOutputValue;
          nextReviewHistory = appendReviewHistory(existing.reviewHistory, {
            round,
            status: verdict === "approved" ? (existing.reviewRounds !== undefined && existing.reviewRounds > 0 ? "caught_and_fixed" : "passed") : "changes_requested",
            verdict,
            source: nextReviewSource,
            ...(reviewOutputValue === undefined ? {} : { text: reviewOutputValue }),
            at: this.timestamp(),
          });
          nextStatusReason = undefined;
          if (verdict === "approved") {
            this.assertDependenciesCompleted(tx, existing);
            nextStatus = "completed";
            // Acceptance binds to the revision that was actually reviewed; a later
            // substantive edit invalidates it until the Lead records a new verdict.
            nextReviewStatus = existing.reviewRounds !== undefined && existing.reviewRounds > 0 ? "caught_and_fixed" : "passed";
            nextReviewAcceptedRevision = existing.revision + 1;
            nextReviewEvidenceDigest = taskEvidenceDigest(existing);
          } else {
            nextStatus = "pending";
            nextOwnerId = null;
            nextOwnerName = null;
            nextReviewStatus = "changes_requested";
            nextReviewReworkCount = (existing.reviewReworkCount ?? 0) + 1;
            nextVerifyFailures = undefined;
          }
        } else if (action === "reopen") {
          if (
            existing.status !== "completed" &&
            existing.status !== "blocked" &&
            existing.status !== "interrupted"
          ) {
            this.blocked(existing, "reopen_requires_finished_or_stalled");
          }
          nextStatus = "pending";
          nextOwnerId = null;
          nextOwnerName = null;
          nextOutput = undefined;
          nextHandoff = undefined;
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
          nextVerifySummary = undefined;
          nextReviewStatus = undefined;
          nextReviewVerdict = undefined;
          nextReviewOutput = undefined;
          nextAuthorOutput = undefined;
          nextReviewAcceptedRevision = undefined;
          nextReviewEvidenceDigest = undefined;
          // P1-4 (R17): a reopen starts a new round but must not lose the previous
          // round's references, so snapshot them into the bounded audit trail with
          // their original per-path provenance. The current list stays until replaced.
          if (existing.artifact_paths !== undefined && existing.artifact_paths.length > 0) {
            nextArtifactHistory = appendArtifactHistory(
              nextArtifactHistory,
              buildArtifactHistoryEntry(existing.artifact_paths, priorSources, "reopened", this.timestamp()),
            );
          }
          // A manual reopen starts a fresh review cycle. Automated rework uses
          // recordReviewOutcome instead, preserving the bounded round counter.
          if (existing.reviewModel !== undefined || existing.reviewStatus !== undefined || existing.reviewRounds !== undefined || existing.reviewHistory !== undefined) {
            nextReviewRounds = 0;
          }
        } else if (action === "edit") {
          if (subject !== undefined) nextSubject = subject;
          if (description !== undefined) nextDescription = description;
          if (writeScopes !== undefined) nextWriteScopes = [...writeScopes];
          if (hasOutput) {
            nextOutput = output;
            nextAuthorOutput = output;
          }
          if (hasVerifyCmd) nextVerifyCmd = verifyCmdValue;
          if (hasVerifyTimeout) nextVerifyTimeout = verifyTimeoutValue;
        } else if (action === "set_dependencies") {
          nextBlockedBy = [...(blockedBy ?? [])];
          this.assertDependenciesExist(tx, existing.id, nextBlockedBy, "blocked_by");
        } else if (action === "reassign") {
          if (
            existing.status !== "pending" &&
            existing.status !== "in_progress" &&
            existing.status !== "blocked" &&
            existing.status !== "interrupted"
          ) {
            this.blocked(existing, "reassign_requires_active");
          }
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
          if (owner === undefined) {
            nextStatus = "pending";
            nextOwnerId = null;
            nextOwnerName = null;
          } else {
            this.assertDependenciesCompleted(tx, existing);
            nextStatus = "in_progress";
            nextOwnerId = owner;
            nextOwnerName = owner;
          }
          if (existing.status === "blocked") {
            nextReviewStatus = undefined;
            nextReviewVerdict = undefined;
            nextReviewOutput = undefined;
            nextReviewAcceptedRevision = undefined;
            nextReviewEvidenceDigest = undefined;
            if (
              existing.reviewModel !== undefined ||
              existing.reviewStatus !== undefined ||
              existing.reviewRounds !== undefined ||
              existing.reviewHistory !== undefined
            ) {
              nextReviewRounds = 0;
            }
          }
        } else if (action === "delete") {
          const dependents = [...tx.tasks.values()]
            .filter((task) => task.status !== "deleted" && task.id !== existing.id && task.blockedBy.includes(existing.id))
            .map((task) => task.id);
          if (dependents.length > 0) {
            this.blocked(existing, "has_dependents", { dependents });
          }
          nextStatus = "deleted";
          nextOwnerId = null;
          nextOwnerName = null;
          nextStatusReason = undefined;
          nextVerifyFailures = undefined;
        }

        if (action === "claim" || action === "reassign" || action === "release") {
          const fromOwner = displayOwner(existing);
          if (fromOwner !== null || (existing.handoff === undefined && existing.output !== undefined)) {
            nextHandoff = {
              from_owner: fromOwner,
              ...(existing.output === undefined ? {} : { from_output: existing.output }),
            };
          }
        } else if (action === "delete") {
          nextHandoff = undefined;
        }

        const timestamp = this.timestamp();
        // P1-4 (R17): provenance is stamped on every registration. A replaced set is
        // retained read-only in the bounded history so old rounds stay auditable, and
        // a legacy list without provenance is never retro-attributed on a no-op update.
        if (replaceArtifactPaths && existing.artifact_paths !== undefined && existing.artifact_paths.length > 0) {
          nextArtifactHistory = appendArtifactHistory(
            nextArtifactHistory,
            buildArtifactHistoryEntry(existing.artifact_paths, priorSources, "replaced", timestamp),
          );
        }
        let currentArtifactSources: readonly ArtifactSource[] = priorSources;
        if (nextArtifacts.length === 0) {
          currentArtifactSources = [];
        } else if (artifactPaths.length > 0) {
          currentArtifactSources = recordArtifactSources(nextArtifacts, {
            existing: priorSources,
            existingPaths: existing.artifact_paths,
            incomingPaths: artifactPaths,
            replace: replaceArtifactPaths,
            recordedBy: caller,
            revision: existing.revision + 1,
            workspaceMode: normalizeArtifactWorkspaceMode(input.artifactWorkspaceMode),
            at: timestamp,
          });
        }
        const task: TeamTask = {
          id: existing.id,
          revision: existing.revision + 1,
          subject: nextSubject,
          description: nextDescription,
          status: nextStatus,
          ownerId: nextOwnerId,
          ownerName: nextOwnerName,
          blockedBy: nextBlockedBy,
          writeScopes: nextWriteScopes,
          createdAt: existing.createdAt,
          updatedAt: timestamp,
          ...(nextOutput === undefined ? {} : { output: nextOutput }),
          ...(nextArtifacts.length === 0 ? {} : { artifact_paths: nextArtifacts }),
          ...(currentArtifactSources.length === 0 ? {} : { artifactSources: [...currentArtifactSources] }),
          ...(nextArtifactHistory.length === 0 ? {} : { artifactHistory: [...nextArtifactHistory] }),
          ...(nextHandoff === undefined ? {} : { handoff: nextHandoff }),
          ...(nextVerifyCmd === undefined ? {} : { verifyCmd: nextVerifyCmd }),
          ...(nextVerifyTimeout === undefined ? {} : { verifyTimeoutSeconds: nextVerifyTimeout }),
          ...(nextVerifyFailures === undefined ? {} : { verifyFailures: nextVerifyFailures }),
          ...(existing.reviewModel === undefined ? {} : { reviewModel: existing.reviewModel }),
          ...(nextMaxReviewRounds === undefined ? {} : { maxReviewRounds: nextMaxReviewRounds }),
          ...(nextReviewRounds === undefined ? {} : { reviewRounds: nextReviewRounds }),
          ...(nextReviewStatus === undefined ? {} : { reviewStatus: nextReviewStatus }),
          ...(nextReviewVerdict === undefined ? {} : { reviewVerdict: nextReviewVerdict }),
          ...(nextReviewVerdict === undefined || nextReviewSource === undefined ? {} : { reviewSource: nextReviewSource }),
          ...(nextReviewOutput === undefined ? {} : { reviewOutput: nextReviewOutput }),
          ...(nextReviewHistory === undefined ? {} : { reviewHistory: nextReviewHistory }),
          ...(nextReviewAttempts === undefined ? {} : { reviewAttempts: nextReviewAttempts }),
          ...(nextReviewReworkCount === undefined ? {} : { reviewReworkCount: nextReviewReworkCount }),
          ...(nextReviewAcceptedRevision === undefined ? {} : { reviewAcceptedRevision: nextReviewAcceptedRevision }),
          ...(nextReviewEvidenceDigest === undefined ? {} : { reviewEvidenceDigest: nextReviewEvidenceDigest }),
          ...(nextVerifyAttempts === undefined ? {} : { verifyAttempts: nextVerifyAttempts }),
          ...(nextVerifyTotalFailures === undefined ? {} : { verifyTotalFailures: nextVerifyTotalFailures }),
          ...(nextVerifySummary === undefined ? {} : { verifySummary: nextVerifySummary }),
          ...(nextAuthorOutput === undefined ? {} : { authorOutput: nextAuthorOutput }),
          ...(nextStatusReason === undefined ? {} : { statusReason: nextStatusReason }),
        };
        if (action === "set_dependencies") {
          this.assertGraph([...tx.tasks.values()], task);
        }
        affectedRevision = task.revision;
        tx.append(this.serializeEvent(timestamp, task));
        if (action === "delete") return toDeletedTaskReceipt(task);
        return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
      });
    } catch (error) {
      throw this.persistenceFailure(error, taskId, affectedRevision);
    }
  }

  /** Record a draft on a new board or after rejection, with optional automatic approval. */
  async proposePlan(input: ProposePlanInput, autoApprove: boolean | (() => boolean) = false): Promise<TeamPlanView> {
    if (input === null || typeof input !== "object") {
      invalidArgument("proposePlan input must be an object", { field: "input" });
    }
    const planTasks = normalizePlanTasks(input.tasks);
    const payloadBytes = Buffer.byteLength(JSON.stringify({ tasks: planTasks }), "utf8");
    if (payloadBytes > MAX_PLAN_PAYLOAD_BYTES) {
      throw new TeamError("TEAM_PLAN_LIMIT_EXCEEDED", "the plan payload is too large", {
        max_bytes: MAX_PLAN_PAYLOAD_BYTES,
        bytes: payloadBytes,
      });
    }
    try {
      return await this.journal.transact((tx) => {
        if (tx.plan !== null && tx.plan.status === "approved") {
          throw new TeamError("TEAM_PLAN_ALREADY_DECIDED", "the approved plan is final", {
            plan_revision: tx.plan.revision,
            plan_status: tx.plan.status,
          });
        }
        if (tx.plan !== null && tx.plan.status === "draft") {
          throw new TeamError("TEAM_PLAN_ALREADY_EXISTS", "the board already has a draft plan", {
            plan_revision: tx.plan.revision,
          });
        }
        if (tx.plan === null && tx.nextTaskId !== 1) {
          throw new TeamError("TEAM_INVALID_ARGUMENT", "Propose the first plan on a new board with no task history.", {
            reason: "plan_requires_new_board",
          });
        }
        if (planTasks.length > this.maxTasks) {
          throw new TeamError(
            "TEAM_PLAN_LIMIT_EXCEEDED",
            `approving this plan would exceed the ${this.maxTasks} active task limit`,
            {
              max_tasks: this.maxTasks,
              active_tasks: tx.activeTaskCount,
              plan_tasks: planTasks.length,
            },
          );
        }
        const timestamp = this.timestamp();
        const plan: TeamPlan = {
          revision: tx.plan === null ? 1 : tx.plan.revision + 1,
          status: "draft",
          createdAt: timestamp,
          updatedAt: timestamp,
          decidedAt: null,
          decidedBy: null,
          decision: null,
          tasks: planTasks,
        };
        tx.append(this.serializePlanEvent(timestamp, plan, []));
        const automatic = typeof autoApprove === "function" ? autoApprove() : autoApprove;
        return automatic ? this.approveDraft(tx, plan, "lead (auto)", timestamp, "automatic_policy") : toPlanView(plan);
      });
    } catch (error) {
      throw this.persistenceFailure(error);
    }
  }

  /** Materialize an explicitly opened board for discovery, without appending an event. */
  initializeForOpen(): Promise<void> {
    return this.journal.transact(() => {});
  }

  async getPlan(): Promise<TeamPlanView | null> {
    return this.journal.read(({ plan }) => (plan === null ? null : toPlanView(plan)));
  }

  /** Approve (materialize every task) or reject the current draft plan once. */
  async decidePlan(input: DecidePlanInput): Promise<TeamPlanView> {
    if (input === null || typeof input !== "object") {
      invalidArgument("decidePlan input must be an object", { field: "input" });
    }
    const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
    const decision = input.decision;
    if (decision !== "approve" && decision !== "reject") {
      invalidArgument("decision must be approve or reject", { field: "decision", value: decision });
    }
    const caller = normalizeActor(input.caller, "caller");
    const callerRole = normalizeCallerRole(input.callerRole);
    if (callerRole !== "lead") {
      throw new TeamError("TEAM_UNAUTHORIZED", "only a lead may decide a plan", {
        caller,
        required_role: "lead",
      });
    }
    try {
      return await this.journal.transact((tx) => {
        input.authorization?.check();
        const plan = tx.plan;
        if (plan === null) {
          throw new TeamError("TEAM_PLAN_NOT_FOUND", "the board has no plan", {});
        }
        if (plan.revision !== expectedRevision) {
          throw new TeamError("TEAM_PLAN_STALE_REVISION", `the plan is at revision ${plan.revision}`, {
            expected_revision: expectedRevision,
            current_revision: plan.revision,
          });
        }
        if (plan.status !== "draft") {
          throw new TeamError("TEAM_PLAN_ALREADY_DECIDED", `the plan is already ${plan.status}`, {
            plan_revision: plan.revision,
            plan_status: plan.status,
          });
        }
        const timestamp = this.timestamp();
        if (decision === "reject") {
          const rejected: TeamPlan = {
            revision: plan.revision + 1,
            status: "rejected",
            createdAt: plan.createdAt,
            updatedAt: timestamp,
            decidedAt: timestamp,
            decidedBy: caller,
            decision: "reject",
            decisionSource: input.authorization?.source ?? "legacy_unknown",
            tasks: plan.tasks,
          };
          tx.append(this.serializePlanEvent(timestamp, rejected, []));
          return toPlanView(rejected);
        }

        return this.approveDraft(tx, plan, caller, timestamp, input.authorization?.source ?? "legacy_unknown");
      });
    } catch (error) {
      throw this.persistenceFailure(error);
    }
  }

  private approveDraft(
    tx: JournalTransaction, plan: TeamPlan, caller: string, timestamp: string, decisionSource: PlanDecisionSource,
  ): TeamPlanView {
    if (tx.activeTaskCount + plan.tasks.length > this.maxTasks) {
      throw new TeamError(
        "TEAM_PLAN_LIMIT_EXCEEDED",
        `approving this plan would exceed the ${this.maxTasks} active task limit`,
        {
          max_tasks: this.maxTasks,
          active_tasks: tx.activeTaskCount,
          plan_tasks: plan.tasks.length,
        },
      );
    }

    const idByKey = new Map<string, string>();
    let nextNumber = tx.nextTaskId;
    for (const planTask of plan.tasks) {
      idByKey.set(planTask.key, formatTaskId(nextNumber));
      nextNumber += 1;
    }
    const batch: TeamTask[] = [];
    for (const planTask of plan.tasks) {
      const taskId = idByKey.get(planTask.key);
      if (taskId === undefined) {
        throw new TeamError("TEAM_STATE_CORRUPT", "plan task id mapping is incomplete", {
          key: planTask.key,
        });
      }
      const blockers: string[] = [];
      for (const dependency of planTask.blockedBy) {
        const blockerId = idByKey.get(dependency);
        if (blockerId === undefined) {
          throw new TeamError(
            "TEAM_STATE_CORRUPT",
            `plan dependency ${dependency} has no materialized task`,
            { key: planTask.key, dependency },
          );
        }
        blockers.push(blockerId);
      }
      batch.push({
        id: taskId,
        revision: 1,
        subject: planTask.subject,
        description: planTask.description,
        status: "pending",
        ownerId: null,
        ownerName: null,
        blockedBy: blockers,
        writeScopes: [...planTask.writeScopes],
        ...(planTask.verifyCmd === undefined ? {} : { verifyCmd: planTask.verifyCmd }),
        ...(planTask.verifyTimeoutSeconds === undefined
          ? {}
          : { verifyTimeoutSeconds: planTask.verifyTimeoutSeconds }),
        ...(planTask.reviewModel === undefined ? {} : { reviewModel: planTask.reviewModel }),
        ...(planTask.maxReviewRounds === undefined ? {} : { maxReviewRounds: planTask.maxReviewRounds }),
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    const lastTask = batch[batch.length - 1];
    if (lastTask !== undefined) this.assertGraph([...tx.tasks.values(), ...batch], lastTask);
    const approvedTasks = plan.tasks.map((planTask) => {
      const taskId = idByKey.get(planTask.key);
      if (taskId === undefined) {
        throw new TeamError("TEAM_STATE_CORRUPT", "plan task id mapping is incomplete", {
          key: planTask.key,
        });
      }
      return { ...planTask, taskId };
    });
    const approved: TeamPlan = {
      revision: plan.revision + 1,
      status: "approved",
      createdAt: plan.createdAt,
      updatedAt: timestamp,
      decidedAt: timestamp,
      decidedBy: caller,
      decision: "approve",
      decisionSource,
      tasks: approvedTasks,
    };
    tx.append(this.serializePlanEvent(timestamp, approved, batch));
    return toPlanView(approved);
  }

  /** Spawn/native_bind must call this before launching an external member. */
  async assertExecutionApproved(): Promise<void> {
    await this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
    });
  }

  readSnapshotRevision(): Promise<number | undefined> {
    return this.journal.readRevision();
  }

  /** Stable snapshot for UI: active tasks, the current plan and its last update. */
  async readSnapshot(): Promise<TaskBoardSnapshot> {
    return this.journal.read((tx) => {
      const allTasks = [...tx.tasks.values()];
      const index = createTaskViewIndex(allTasks);
      let updatedAt: string | null = null;
      for (const task of allTasks) {
        if (task.status === "deleted") continue;
        if (updatedAt === null || task.updatedAt > updatedAt) updatedAt = task.updatedAt;
      }
      if (tx.plan !== null && (updatedAt === null || tx.plan.updatedAt > updatedAt)) {
        updatedAt = tx.plan.updatedAt;
      }
      const tasks = allTasks
        .filter((task) => task.status !== "deleted")
        .sort((left, right) => taskIdNumber(left.id) - taskIdNumber(right.id))
        .map((task) => ({
          ...toIndexedCompactTaskView(task, index),
          updated_at: task.updatedAt,
        }));
      return {
        board_id: this.boardId,
        tasks,
        plan: tx.plan === null ? null : toPlanView(tx.plan),
        events: tx.taskTransitions,
        updated_at: updatedAt,
      };
    });
  }

  /**
   * Record one failed verify_cmd run. The task stays in_progress until the
   * consecutive failure count reaches maxFailures, then it becomes blocked with
   * a machine-readable statusReason so nothing is silently retried.
   */
  async recordVerifyFailure(input: RecordVerifyFailureInput): Promise<RecordVerifyFailureResult> {
    if (input === null || typeof input !== "object") {
      invalidArgument("recordVerifyFailure input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
    const caller = normalizeActor(input.caller, "caller");
    const maxFailures = normalizeMaxFailures(input.maxFailures);
    const hasOutput = input.output !== undefined;
    const failureOutput = hasOutput ? normalizeOutputValue(input.output) : undefined;
    const verifySummary = input.summary === undefined
      ? failureOutput
      : input.summary.slice(0, MAX_VERIFY_SUMMARY_LENGTH);

    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined || existing.status === "deleted") {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `task ${taskId} does not exist`, { task_id: taskId });
      }
      if (existing.revision !== expectedRevision) {
        throw new TeamError("TEAM_TASK_STALE_REVISION", `task ${taskId} is at revision ${existing.revision}`, {
          task_id: taskId,
          expected_revision: expectedRevision,
          current_revision: existing.revision,
        });
      }
      if (existing.status !== "in_progress") {
        this.blocked(existing, "verify_requires_in_progress");
      }
      // callerRole is the authority for role checks; a member whose display name
      // happens to start with "lead" must never inherit Lead-only permissions.
      const isLead = input.callerRole === "lead";
      if (existing.ownerId !== caller && existing.ownerName !== caller && !isLead) {
        throw new TeamError("TEAM_UNAUTHORIZED", `caller is not allowed to record a verify failure for task ${taskId}`, {
          task_id: taskId,
          action: "verify_failure",
          caller,
          required: "owner_or_lead",
        });
      }

      this.assertVerifyDependencyBaseline(tx, existing, input.expectedVerifyDependencyBaseline);
      const failures = (existing.verifyFailures ?? 0) + 1;
      const shouldBlock = failures >= maxFailures;
      const timestamp = this.timestamp();
      const task: TeamTask = {
        ...existing,
        revision: existing.revision + 1,
        status: shouldBlock ? "blocked" : "in_progress",
        verifyFailures: failures,
        verifyAttempts: (existing.verifyAttempts ?? 0) + 1,
        verifyTotalFailures: (existing.verifyTotalFailures ?? 0) + 1,
        ...(verifySummary === undefined ? {} : { verifySummary }),
        updatedAt: timestamp,
        ...(hasOutput && failureOutput !== undefined ? { output: failureOutput } : {}),
      };
      if (shouldBlock) task.statusReason = TASK_STATUS_REASONS.verifyFailed;
      else delete task.statusReason;
      tx.append(this.serializeEvent(timestamp, task));
      return {
        task: toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true }),
        blocked: shouldBlock,
        failures,
      };
    });
  }

  /** Block an in-progress task without failing it; no-op for other statuses. */
  async markTaskBlocked(input: MarkTaskBlockedInput): Promise<CompactTaskView | null> {
    if (input === null || typeof input !== "object") {
      invalidArgument("markTaskBlocked input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const reason = requiredText(input.reason, "reason", MAX_STATUS_REASON_LENGTH);
    const hasOutput = input.output !== undefined;
    const blockedOutput = hasOutput ? normalizeOutputValue(input.output) : undefined;
    const expectedOwner = input.expectedOwner === undefined ? undefined : normalizeActor(input.expectedOwner, "expected_owner");

    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined || existing.status !== "in_progress") return null;
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) return null;
      if (expectedOwner !== undefined && existing.ownerId !== expectedOwner && existing.ownerName !== expectedOwner) {
        return null;
      }
      const timestamp = this.timestamp();
      const task: TeamTask = {
        ...existing,
        revision: existing.revision + 1,
        status: "blocked",
        statusReason: reason,
        updatedAt: timestamp,
        ...(hasOutput && blockedOutput !== undefined ? { output: blockedOutput } : {}),
      };
      tx.append(this.serializeEvent(timestamp, task));
      return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
    });
  }

  /** Mark an in-progress task interrupted (its runtime disconnected); no-op otherwise. */
  async markTaskInterrupted(input: MarkTaskInterruptedInput): Promise<CompactTaskView | null> {
    if (input === null || typeof input !== "object") {
      invalidArgument("markTaskInterrupted input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const reason = input.reason === undefined
      ? "runtime_disconnected"
      : requiredText(input.reason, "reason", MAX_STATUS_REASON_LENGTH);
    const expectedOwner = input.expectedOwner === undefined ? undefined : normalizeActor(input.expectedOwner, "expected_owner");

    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined || existing.status !== "in_progress") return null;
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) return null;
      if (expectedOwner !== undefined && existing.ownerId !== expectedOwner && existing.ownerName !== expectedOwner) {
        return null;
      }
      const timestamp = this.timestamp();
      const task: TeamTask = {
        ...existing,
        revision: existing.revision + 1,
        status: "interrupted",
        statusReason: reason,
        updatedAt: timestamp,
      };
      tx.append(this.serializeEvent(timestamp, task));
      return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
    });
  }

  /**
   * Return a blocked or interrupted task to in_progress.
   *
   * Recovery scans pass owner/revision/statusReason guards: a mismatch returns
   * null instead of resuming a lifecycle somebody else already moved on. Guarded
   * resumes refuse to paper over a verify/review block (those need rework or a
   * Lead decision, not a silent retry). A runtime pause is not a successful
   * verification and must never reset a consecutive failure counter.
   * Unguarded legacy callers may still retry a plain verify failure, but a review
   * block (interrupted verdict, exhausted rounds, invalid reviewer) is refused:
   * silently resuming it would make the task assignable while still unaccepted.
   */
  async resumeTask(input: ResumeTaskInput): Promise<CompactTaskView | null> {
    if (input === null || typeof input !== "object") {
      invalidArgument("resumeTask input must be an object", { field: "input" });
    }
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const caller = input.caller === undefined ? undefined : normalizeActor(input.caller, "caller");
    const expectedRevision = input.expectedRevision === undefined
      ? undefined
      : normalizeExpectedRevision(input.expectedRevision);
    const expectedOwner = input.expectedOwner === undefined ? undefined : normalizeActor(input.expectedOwner, "expected_owner");
    const expectedStatusReason = input.expectedStatusReason === undefined
      ? undefined
      : requiredText(input.expectedStatusReason, "expected_status_reason", MAX_STATUS_REASON_LENGTH);
    const guarded = expectedRevision !== undefined || expectedOwner !== undefined || expectedStatusReason !== undefined;

    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined) return null;
      if (caller !== undefined && existing.ownerId !== caller && existing.ownerName !== caller) return null;
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) return null;
      if (expectedOwner !== undefined && existing.ownerId !== expectedOwner && existing.ownerName !== expectedOwner) {
        return null;
      }
      if (expectedStatusReason !== undefined && existing.statusReason !== expectedStatusReason) return null;
      if (existing.status !== "blocked" && existing.status !== "interrupted") return null;
      // P1-04: review/verify blocks are decisions, not retryable pauses. Guarded recovery
      // refuses all of them; a legacy unguarded caller keeps only the pre-v0.6.3 verify retry.
      if (isReviewBlockingReason(existing.statusReason)) {
        const verifyOnly = existing.statusReason === TASK_STATUS_REASONS.verifyFailed;
        if (guarded || !verifyOnly) return null;
      }
      this.assertDependenciesCompleted(tx, existing);
      const timestamp = this.timestamp();
      const task: TeamTask = {
        ...existing,
        revision: existing.revision + 1,
        status: "in_progress",
        updatedAt: timestamp,
      };
      delete task.statusReason;
      if (!guarded && existing.statusReason === TASK_STATUS_REASONS.verifyFailed) {
        delete task.verifyFailures;
      }
      tx.append(this.serializeEvent(timestamp, task));
      return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
    });
  }

  /**
   * Records an automated review gate transition (v0.5.0 M2):
   * - `in_review`: marks the completed task as currently under fresh-context review.
   * - `passed` / `caught_and_fixed`: lights up the review badge on the completed task.
   * - `changes_requested`: increments `reviewRounds` and optionally reopens the task to `pending` for rework.
   */
  async recordReviewOutcome(input: {
    taskId: string;
    reviewStatus: TaskReviewStatus;
    expectedRevision: number;
    /** Explicit verdict recorded on the task; inferred from reviewStatus when omitted. */
    reviewVerdict?: TaskReviewVerdict;
    /** Reviewer rationale. Stored separately: the author output is never overwritten by a verdict. */
    reviewOutput?: string;
    /** Legacy alias for reviewOutput (pre-v0.6.3 callers). */
    output?: string;
    /** Model alias of the reviewer, recorded on the history row only. */
    model?: string;
    reviewRounds?: number;
    reopen?: boolean;
    /**
     * Atomically hand rework back to this author instead of reopening to `pending`.
     * The owner must still match the completed task; a mismatch leaves the task
     * untouched and returns null so the caller can escalate. This makes the
     * rework handoff one journal transition: a crash can never lose the owner.
     */
    reworkOwner?: string;
    blockReason?: string;
    /** Only confirmed terminal runtime outcomes can hand off to an operator. */
    manualReviewRequired?: boolean;
    /** An exhausted-review hold can hand off without recording another attempt or verdict round. */
    appendHistory?: boolean;
  }): Promise<CompactTaskView | null> {
    const taskId = normalizeTaskIdValue(input.taskId, "task_id");
    const expectedRevision = normalizeExpectedRevision(input.expectedRevision);
    const rawReviewOutput = input.reviewOutput ?? input.output;
    const reviewOutput = rawReviewOutput === undefined ? undefined : rawReviewOutput.slice(0, MAX_OUTPUT_LENGTH);
    const model = input.model?.trim().slice(0, MAX_REVIEW_MODEL_LENGTH);
    const reworkOwner = input.reworkOwner === undefined ? undefined : normalizeActor(input.reworkOwner, "rework_owner");
    return this.journal.transact((tx) => {
      this.assertExecutionApprovedIn(tx);
      const existing = tx.getTask(taskId);
      if (existing === undefined || existing.status === "deleted") return null;
      if (existing.revision !== expectedRevision) {
        throw new TeamError("TEAM_TASK_STALE_REVISION", `task ${taskId} is at revision ${existing.revision}`, {
          task_id: taskId,
          expected_revision: expectedRevision,
          current_revision: existing.revision,
        });
      }
      if (existing.status !== "completed") this.blocked(existing, "review_requires_completed");
      if (input.reviewRounds !== undefined &&
        (!Number.isSafeInteger(input.reviewRounds) || input.reviewRounds < 0 || input.reviewRounds > 10)) {
        invalidArgument("review_rounds must be an integer between 0 and 10", { field: "review_rounds", max: 10 });
      }
      const reopen = input.reopen === true;
      const blockReason = input.blockReason?.trim();
      const appendHistory = input.appendHistory !== false;
      const verdict: TaskReviewVerdict | undefined = input.reviewVerdict ?? (
        input.reviewStatus === "passed" || input.reviewStatus === "caught_and_fixed"
          ? "approved"
          : input.reviewStatus === "changes_requested" ? "changes_requested" : undefined
      );
      if (!appendHistory) {
        const effectiveMax = existing.maxReviewRounds === undefined ? 1 : Math.min(3, existing.maxReviewRounds);
        if (input.manualReviewRequired !== true || blockReason !== TASK_STATUS_REASONS.reviewMaxRoundsExceeded
          || input.reviewStatus !== "changes_requested" || verdict !== "changes_requested"
          || effectiveMax <= 0 || existing.reviewRounds === undefined || existing.reviewRounds <= effectiveMax
          || (input.reviewRounds !== undefined && input.reviewRounds !== existing.reviewRounds)) {
          invalidArgument("only an exhausted manual review hold with unchanged rounds may skip review history", { field: "append_history" });
        }
      }
      if ((reopen && blockReason) || ((reopen || blockReason) && input.reviewStatus !== "changes_requested")) {
        invalidArgument("only changes_requested may reopen or block a task, not both", { field: "review_status" });
      }
      if (input.manualReviewRequired === true && (existing.reviewStatus !== "in_review" || isTaskAccepted(existing)
        || !isManualReviewReason(blockReason) || input.reviewStatus !== "changes_requested")) {
        invalidArgument("manual review requires a confirmed terminal independent review", { field: "review_status" });
      }
      if (reworkOwner !== undefined && (!reopen || input.reviewStatus !== "changes_requested")) {
        invalidArgument("rework_owner is only valid for a changes_requested reopen", { field: "rework_owner" });
      }
      if (reworkOwner !== undefined && existing.ownerId !== reworkOwner && existing.ownerName !== reworkOwner) {
        // The author moved on while the review ran: do not reopen into a state
        // where an unrelated owner is silently responsible for the rework.
        return null;
      }
      const timestamp = this.timestamp();
      const nextRounds = appendHistory ? input.reviewRounds ?? existing.reviewRounds : existing.reviewRounds;
      const atomicRework = reworkOwner !== undefined;
      const task: TeamTask = {
        ...existing,
        revision: existing.revision + 1,
        status: atomicRework ? "in_progress" : reopen ? "pending" : blockReason ? "blocked" : existing.status,
        ownerId: reopen && !atomicRework ? null : existing.ownerId,
        ownerName: reopen && !atomicRework ? null : existing.ownerName,
        reviewStatus: input.reviewStatus,
        ...(blockReason ? { statusReason: blockReason.slice(0, MAX_STATUS_REASON_LENGTH) } : {}),
        ...(nextRounds === undefined ? {} : { reviewRounds: nextRounds }),
        ...(reviewOutput === undefined ? {} : { reviewOutput }),
        updatedAt: timestamp,
      };
      if (verdict !== undefined) {
        task.reviewVerdict = verdict;
        task.reviewSource = "independent_reviewer";
      }
      if (appendHistory) {
        const lastHistoryRoundWithinCycle = (() => {
          const history = existing.reviewHistory ?? [];
          for (let index = history.length - 1; index >= 0; index -= 1) {
            const round = history[index]?.round ?? 0;
            if (round > 0) return round;
          }
          return 0;
        })();
        const lastHistoryEntry = existing.reviewHistory?.[existing.reviewHistory.length - 1];
        const continuesCurrentCycle = lastHistoryEntry !== undefined
          && lastHistoryEntry.status === existing.reviewStatus
          && lastHistoryEntry.verdict === existing.reviewVerdict;
        const historyRound = input.reviewRounds !== undefined
          ? Math.max(1, input.reviewRounds)
          : existing.reviewRounds === 0 && !continuesCurrentCycle
            ? 1
            : Math.max(1, (existing.reviewRounds ?? 0) + 1, lastHistoryRoundWithinCycle + 1);
        if (historyRound > 10) {
          invalidArgument("review history round exceeds the supported maximum of 10", { field: "review_rounds", max: 10 });
        }
        if (verdict !== undefined) {
          task.reviewHistory = appendReviewHistory(existing.reviewHistory, {
            round: historyRound,
            status: input.reviewStatus,
            verdict,
            source: "independent_reviewer",
            ...(reviewOutput === undefined ? {} : { text: reviewOutput }),
            ...(model === undefined || model.length === 0 ? {} : { model }),
            at: timestamp,
          });
        }
      }
      if (input.manualReviewRequired === true) task.reviewManualRevision = task.revision;
      else delete task.reviewManualRevision;
      // Neither a reservation nor a hold without a new reviewer is an attempt.
      if (appendHistory && input.reviewStatus !== "in_review") {
        task.reviewAttempts = (existing.reviewAttempts ?? 0) + 1;
      }
      if (verdict === "approved") {
        task.reviewAcceptedRevision = existing.revision + 1;
        task.reviewEvidenceDigest = taskEvidenceDigest(existing);
      } else {
        delete task.reviewAcceptedRevision;
        delete task.reviewEvidenceDigest;
      }
      if (reopen) {
        delete task.statusReason;
        delete task.verifyFailures;
        task.reviewReworkCount = (existing.reviewReworkCount ?? 0) + 1;
      }
      tx.append(this.serializeEvent(timestamp, task));
      return toCompactTaskView(task, [...tx.tasks.values(), task], { includeDescription: true });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.journal.close();
  }

  private assertExecutionApprovedIn(tx: JournalTransaction): void {
    const plan = tx.plan;
    if (plan !== null && plan.status !== "approved") {
      throw new TeamError("TEAM_PLAN_NOT_APPROVED", `the ${plan.status} plan has not been approved`, {
        plan_revision: plan.revision,
        plan_status: plan.status,
      });
    }
  }

  private serializePlanEvent(at: string, plan: TeamPlan, taskBatch: readonly TeamTask[]): string {
    return JSON.stringify({ v: 2, type: "plan", at, plan, taskBatch });
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      invalidArgument("now() must return a valid Date", { field: "now" });
    }
    return value.toISOString();
  }

  private serializeEvent(at: string, task: TeamTask): string {
    return JSON.stringify({ v: 1, type: "task", at, task });
  }

  private assertPermission(
    task: TeamTask,
    caller: string,
    callerRole: "lead" | "member",
    action: TaskAction,
    writeScopes?: readonly string[],
  ): void {
    if (action === "claim" || callerRole === "lead") return;
    if (action === "reassign") {
      this.requireLead(task, caller, action, "reassigning a task is a lead-only action");
    }
    if (action === "delete") {
      this.requireLead(task, caller, action, "deleting a task is a lead-only action");
    }
    if (action === "set_dependencies") {
      this.requireLead(task, caller, action, "changing a task's blocked_by is a lead-only action");
    }
    if (task.ownerId !== caller && task.ownerName !== caller) {
      throw new TeamError("TEAM_UNAUTHORIZED", `caller is not allowed to ${action} task ${task.id}`, {
        task_id: task.id,
        action,
        caller,
        required: "owner_or_lead",
      });
    }
    if (writeScopes !== undefined && (
      writeScopes.length !== task.writeScopes.length ||
      writeScopes.some((scope, index) => scope !== task.writeScopes[index])
    )) {
      this.requireLead(task, caller, action, "changing a task's write_scopes is a lead-only action");
    }
  }

  private requireLead(
    task: TeamTask,
    caller: string,
    action: TaskAction,
    message: string,
  ): never {
    throw new TeamError("TEAM_UNAUTHORIZED", message, {
      task_id: task.id,
      action,
      caller,
      required_role: "lead",
    });
  }

  private blocked(task: TeamTask, reason: string, details: Record<string, unknown> = {}): never {
    throw new TeamError("TEAM_TASK_BLOCKED", `task ${task.id} cannot be updated: ${reason}`, {
      task_id: task.id,
      status: task.status,
      reason,
      ...details,
    });
  }

  private assertVerifyDependencyBaseline(tx: JournalTransaction, task: TeamTask, expected: string | undefined): void {
    if (expected !== undefined && verifyDependencyBaseline(tx, task) !== expected) {
      this.blocked(task, "verify_dependencies_changed", { current_revision: task.revision });
    }
  }

  private assertDependenciesCompleted(tx: JournalTransaction, task: TeamTask): void {
    const unfinished = task.blockedBy.filter((taskId) => {
      const dependency = tx.getTask(taskId);
      return dependency !== undefined && !isTaskAccepted(dependency);
    });
    if (unfinished.length > 0) {
      this.blocked(task, "unfinished_dependencies", { unfinished_dependencies: unfinished });
    }
  }

  private assertDependenciesExist(
    tx: JournalTransaction,
    taskId: string,
    dependencies: readonly string[],
    field: string,
  ): void {
    for (const dependencyId of dependencies) {
      if (dependencyId === taskId) {
        throw new TeamError("TEAM_TASK_CYCLE_DETECTED", `task ${taskId} cannot depend on itself`, {
          task_id: taskId,
          cycle: [taskId, taskId],
        });
      }
      const dependency = tx.getTask(dependencyId);
      if (dependency === undefined || dependency.status === "deleted") {
        throw new TeamError("TEAM_TASK_NOT_FOUND", `blocked_by task ${dependencyId} does not exist`, {
          task_id: dependencyId,
          field,
          dependency: dependencyId,
        });
      }
    }
  }

  private assertGraph(tasks: readonly TeamTask[], candidate: TeamTask): void {
    try {
      assertTaskGraphCandidate(tasks, candidate);
    } catch (error) {
      if (error instanceof TaskGraphError) {
        if (error.violation === "missing") {
          throw new TeamError("TEAM_TASK_NOT_FOUND", error.message, {
            task_id: candidate.id,
            dependency: error.blockerId,
          });
        }
        if (error.violation === "duplicate") {
          throw new TeamError("TEAM_INVALID_ARGUMENT", error.message, {
            task_id: candidate.id,
            field: "blocked_by",
            dependency: error.blockerId,
          });
        }
        throw new TeamError("TEAM_TASK_CYCLE_DETECTED", error.message, {
          task_id: candidate.id,
          cycle: error.cycle ?? [],
        });
      }
      throw error;
    }
  }

  private persistenceFailure(error: unknown, taskId?: string, revision?: number): never {
    if (error instanceof TeamError) {
      if (error.code !== "TEAM_TASK_PERSISTENCE_UNCONFIRMED") throw error;
      const details: Record<string, unknown> = { ...error.details };
      if (taskId !== undefined) details.task_id = taskId;
      if (revision !== undefined) details.revision = revision;
      throw new TeamError(error.code, error.message, details);
    }
    throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "task operation failed unexpectedly", {
      ...(taskId === undefined ? {} : { task_id: taskId }),
      ...(revision === undefined ? {} : { revision }),
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

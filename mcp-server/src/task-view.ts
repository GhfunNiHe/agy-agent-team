import {
  ARTIFACT_REFERENCE_NOTE,
  LIST_SUMMARY_TRUNCATION_MARKER,
  MAX_ARTIFACT_HISTORY,
  MAX_ARTIFACT_PATH_LENGTH,
  MAX_ARTIFACT_PATHS,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIST_SUMMARY_CHARS,
  MAX_OWNER_LENGTH,
  MAX_PLAN_KEY_LENGTH,
  MAX_REVIEW_MODEL_LENGTH,
  MAX_SUBJECT_LENGTH,
  MAX_VERIFY_CMD_LENGTH,
  MAX_VERIFY_TIMEOUT_SECONDS,
  MAX_WRITE_SCOPE_LENGTH,
  TeamError,
  taskIdNumber,
  type ArtifactHistoryEntry,
  type ArtifactSource,
  type ArtifactWorkspaceMode,
  type CompactTaskView,
  type DeletedTaskReceipt,
  type PlanStatus,
  type TaskHandoff,
  type TaskListModelTaskView,
  type TaskListModelView,
  type TaskOverlapWarning,
  type TaskStatus,
  type TeamPlan,
  type TeamPlanReceipt,
  type TeamPlanTask,
  type TeamPlanTaskReceipt,
  type TeamPlanTaskView,
  type TeamPlanView,
  type TeamTask,
} from "./types.js";
import { isTaskAccepted, storedReviewEligibility } from "./task-completion.js";

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const WINDOWS_INVALID_SEGMENT_CHARACTERS = /[<>:"|?*\u0000-\u001f\u007f]/u;

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === "pending" || value === "in_progress" || value === "completed" ||
    value === "blocked" || value === "interrupted" || value === "deleted";
}

export function normalizeVerifyCmd(value: unknown, field = "verify_cmd"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > MAX_VERIFY_CMD_LENGTH) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be at most ${MAX_VERIFY_CMD_LENGTH} characters`, {
      field,
      max_length: MAX_VERIFY_CMD_LENGTH,
    });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(trimmed)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} contains control characters`, { field });
  }
  return trimmed;
}

export function normalizeVerifyTimeoutSeconds(value: unknown, field = "verify_timeout_seconds"): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_VERIFY_TIMEOUT_SECONDS) {
    throw new TeamError(
      "TEAM_INVALID_ARGUMENT",
      `${field} must be an integer between 1 and ${MAX_VERIFY_TIMEOUT_SECONDS}`,
      { field, max: MAX_VERIFY_TIMEOUT_SECONDS },
    );
  }
  return value;
}

export function normalizeReviewModel(value: unknown, field = "review_model"): string | undefined {
  if (value === undefined) return undefined;
  const alias = requiredText(value, field, MAX_REVIEW_MODEL_LENGTH);
  if (value !== alias || /[\p{Cc}\u2028\u2029]/u.test(alias)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be trimmed and contain no control characters`, { field });
  }
  return alias;
}

export function normalizeMaxReviewRounds(value: unknown, field = "max_review_rounds"): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 3) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be an integer between 0 and 3`, { field });
  }
  return value;
}

/** Trimmed, bounded, non-empty text. */
export function requiredText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must not be empty`, { field });
  }
  if (trimmed.length > maxLength) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be at most ${maxLength} characters`, {
      field,
      max_length: maxLength,
      length: trimmed.length,
    });
  }
  return trimmed;
}

/** A caller / owner token is just trimmed text. */
export function normalizeActor(value: unknown, field = "caller"): string {
  return requiredText(value, field, MAX_OWNER_LENGTH);
}

/**
 * Write scopes use forward slashes, no leading `./`, no trailing slash, and no
 * empty/`.`/`..` segments. The extra Windows checks keep a scope portable across
 * a mixed-OS team: a scope accepted on POSIX must also be writable on Windows.
 */
export function normalizeWriteScope(value: unknown): string {
  if (typeof value !== "string") {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope must be a string", { scope: value });
  }
  let normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);

  if (normalized.length === 0) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope must not be empty", { scope: value });
  }
  if (normalized.length > MAX_WRITE_SCOPE_LENGTH) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope is too long", {
      scope: value,
      max_length: MAX_WRITE_SCOPE_LENGTH,
    });
  }
  if (normalized.startsWith("/")) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope must be relative to the workspace", { scope: value });
  }
  if (/^[A-Za-z]:/u.test(normalized)) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope must not contain a drive letter", { scope: value });
  }
  for (const segment of normalized.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope contains an empty or traversing segment", {
        scope: value,
        segment,
      });
    }
    if (WINDOWS_INVALID_SEGMENT_CHARACTERS.test(segment)) {
      throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope contains characters that are invalid on Windows", {
        scope: value,
        segment,
      });
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope segments must not end with a dot or space", {
        scope: value,
        segment,
      });
    }
    if (WINDOWS_RESERVED_NAME.test(segment)) {
      throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write scope uses a reserved Windows device name", {
        scope: value,
        segment,
      });
    }
  }
  return normalized;
}

export function normalizeWriteScopes(values: readonly string[]): string[] {
  if (!Array.isArray(values)) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", "write_scopes must be an array", { value: values });
  }
  const normalized = values.map((value) => normalizeWriteScope(value));
  return [...new Set(normalized)];
}

/**
 * References only: artifacts may still be in a worker worktree. Validate the
 * portable relative path without touching the filesystem or resolving links.
 */
export function normalizeArtifactPaths(value: unknown): string[] {
  if (value === undefined) return [];
  const field = "artifact_paths";
  if (!Array.isArray(value) || value.length > MAX_ARTIFACT_PATHS) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be an array of at most ${MAX_ARTIFACT_PATHS} paths`, {
      field, max: MAX_ARTIFACT_PATHS,
    });
  }
  const paths = new Set<string>();
  for (const [index, path] of value.entries()) {
    if (
      typeof path !== "string" || path.length === 0 || path.length > MAX_ARTIFACT_PATH_LENGTH ||
      path !== path.trim() || /[\p{Cc}\u2028\u2029]/u.test(path) || /[\\/]$/u.test(path)
    ) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", `${field}[${index}] must be a non-empty file path of at most ${MAX_ARTIFACT_PATH_LENGTH} characters`, {
        field, index, max_length: MAX_ARTIFACT_PATH_LENGTH,
      });
    }
    try {
      // Includes drive-relative, UNC, parent segments and Windows device names.
      paths.add(normalizeWriteScope(path));
    } catch (error) {
      if (!(error instanceof TeamError)) throw error;
      throw new TeamError("TEAM_INVALID_ARGUMENT", `${field}[${index}] must be a safe workspace-relative path`, {
        field, index,
      });
    }
  }
  return [...paths];
}

/** Reject overflow instead of silently discarding earlier handoff references. */
export function mergeArtifactPaths(existing: readonly string[] | undefined, incoming: readonly string[]): string[] {
  return normalizeArtifactPaths([...new Set([...(existing ?? []), ...incoming])]);
}

/**
 * P1-4 (R17): explicit replacement. Only an explicit `replace_artifact_paths: true`
 * may drop the current set, and it still has to name 1..MAX_ARTIFACT_PATHS unique
 * relative paths. A missing or empty replacement list is a caller error, never a
 * silent clear of the previous round's references.
 */
export function normalizeReplacementArtifactPaths(value: readonly string[] | undefined): string[] {
  const paths = normalizeArtifactPaths(value);
  if (paths.length === 0) {
    throw new TeamError(
      "TEAM_INVALID_ARGUMENT",
      `replace_artifact_paths requires 1-${MAX_ARTIFACT_PATHS} artifact_paths; an empty replacement never clears the task silently`,
      { field: "artifact_paths", replace_artifact_paths: true, min: 1, max: MAX_ARTIFACT_PATHS },
    );
  }
  return paths;
}

/** P1-4 (R17): an unknown workspace kind is reported as unknown, never guessed. */
export function normalizeArtifactWorkspaceMode(value: unknown): ArtifactWorkspaceMode {
  return value === "worktree" || value === "main" ? value : "unknown";
}

/**
 * P1-4 (R17): provenance for the current artifact set.
 *
 * - On an explicit replacement (`replace: true`), every path in the new set is
 *   stamped with the current caller, revision and workspace kind.
 * - On a normal merge (`replace !== true`), any path that already had provenance
 *   keeps its original source, newly added paths in `incomingPaths` are stamped,
 *   and pre-existing legacy paths that had no recorded provenance stay unattributed
 *   rather than being retroactively credited to the later caller.
 */
export function recordArtifactSources(
  paths: readonly string[],
  options: {
    readonly existing?: readonly ArtifactSource[];
    readonly existingPaths?: readonly string[];
    readonly incomingPaths?: readonly string[];
    readonly replace?: boolean;
    readonly recordedBy: string;
    readonly revision: number;
    readonly workspaceMode: ArtifactWorkspaceMode;
    readonly at: string;
  },
): ArtifactSource[] {
  if (options.replace === true) {
    return paths.map((path) => ({
      path,
      recorded_by: options.recordedBy,
      revision: options.revision,
      workspace_mode: options.workspaceMode,
      recorded_at: options.at,
    }));
  }
  const known = new Map<string, ArtifactSource>();
  for (const source of options.existing ?? []) known.set(source.path, source);
  const alreadyPresent = new Set(options.existingPaths ?? []);
  const incoming = options.incomingPaths === undefined ? null : new Set(options.incomingPaths);
  const result: ArtifactSource[] = [];
  for (const path of paths) {
    const prior = known.get(path);
    if (prior !== undefined) {
      result.push(prior);
      continue;
    }
    if (alreadyPresent.has(path) || (incoming !== null && !incoming.has(path))) {
      // Legacy path that predated provenance tracking: never fabricate a later caller,
      // even if a default merge re-submits the existing path alongside new ones.
      continue;
    }
    result.push({
      path,
      recorded_by: options.recordedBy,
      revision: options.revision,
      workspace_mode: options.workspaceMode,
      recorded_at: options.at,
    });
  }
  return result;
}

/**
 * P1-4 (R17): build a history snapshot for a superseded artifact list without
 * misattributing mixed-owner, mixed-revision, mixed-workspace or legacy paths.
 */
export function buildArtifactHistoryEntry(
  existingPaths: readonly string[],
  priorSources: readonly ArtifactSource[],
  reason: "replaced" | "reopened",
  recordedAt: string,
): ArtifactHistoryEntry {
  const byPath = new Map<string, ArtifactSource>();
  for (const source of priorSources) byPath.set(source.path, source);
  const preservedSources: ArtifactSource[] = [];
  for (const path of existingPaths) {
    const source = byPath.get(path);
    if (source !== undefined) preservedSources.push({ ...source });
  }
  const allKnown = preservedSources.length === existingPaths.length && preservedSources.length > 0;
  const distinctOwners = new Set(preservedSources.map((source) => source.recorded_by));
  const distinctRevisions = new Set(preservedSources.map((source) => source.revision));
  const distinctModes = new Set(preservedSources.map((source) => source.workspace_mode));
  return {
    artifact_paths: [...existingPaths],
    recorded_by: allKnown && distinctOwners.size === 1 ? preservedSources[0]!.recorded_by : null,
    revision: allKnown && distinctRevisions.size === 1 ? preservedSources[0]!.revision : null,
    workspace_mode: allKnown && distinctModes.size === 1 ? preservedSources[0]!.workspace_mode : "unknown",
    recorded_at: recordedAt,
    reason,
    ...(preservedSources.length > 0 ? { sources: preservedSources } : {}),
  };
}

/** P1-4 (R17): bounded trail of superseded artifact sets; the oldest entry drops first. */
export function appendArtifactHistory(
  history: readonly ArtifactHistoryEntry[] | undefined,
  entry: ArtifactHistoryEntry,
): ArtifactHistoryEntry[] {
  const next = [...(history ?? []), entry];
  return next.length > MAX_ARTIFACT_HISTORY ? next.slice(next.length - MAX_ARTIFACT_HISTORY) : next;
}

export function writeScopesOverlap(left: string, right: string): boolean {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function displayOwner(task: TeamTask): string | null {
  return task.ownerName ?? task.ownerId;
}

/**
 * A task is dependency-ready when every blocker is completed AND accepted.
 * v0.6.3 (P1-02): a completed-but-unreviewed or review-rejected task must never
 * unblock downstream work just because its author called complete.
 */
export function taskReady(tasks: ReadonlyMap<string, TeamTask>, task: TeamTask): boolean {
  return task.blockedBy.every((taskId) => {
    const blocker = tasks.get(taskId);
    return blocker !== undefined && isTaskAccepted(blocker);
  });
}

export function collectWriteScopeOverlaps(
  task: TeamTask,
  tasks: readonly TeamTask[],
): TaskOverlapWarning[] {
  if (task.status !== "pending" && task.status !== "in_progress") return [];
  const warnings: TaskOverlapWarning[] = [];
  for (const other of tasks) {
    if (other.id === task.id || other.status !== "in_progress") continue;
    const overlappingScopes = other.writeScopes.filter((otherScope) =>
      task.writeScopes.some((selfScope) => writeScopesOverlap(otherScope, selfScope)),
    );
    if (overlappingScopes.length === 0) continue;
    warnings.push({
      taskId: other.id,
      owner: displayOwner(other),
      overlappingScopes: [...new Set(overlappingScopes)],
    });
  }
  warnings.sort((left, right) => taskIdNumber(left.taskId) - taskIdNumber(right.taskId));
  return warnings;
}

interface IndexedScopeTask {
  task: TeamTask;
  order: number;
  scopes: readonly { path: string; original: string }[];
}

export interface TaskViewIndex {
  readonly tasksById: ReadonlyMap<string, TeamTask>;
  overlapsFor(task: TeamTask): TaskOverlapWarning[];
}

/** Build once for a batch of views over the same board state, not just its visible page. */
export function createTaskViewIndex(tasks: readonly TeamTask[]): TaskViewIndex {
  const tasksById = new Map<string, TeamTask>();
  const tasksByPath = new Map<string, IndexedScopeTask[]>();
  for (const [order, task] of tasks.entries()) {
    tasksById.set(task.id, task);
    if (task.status !== "in_progress" || task.writeScopes.length === 0) continue;
    const scopes = [...new Set(task.writeScopes)].map((original) => ({ path: original.toLowerCase(), original }));
    const candidate = { task, order, scopes };
    // Keep every task that declares a path, but post each candidate only once per folded path.
    for (const path of new Set(scopes.map((scope) => scope.path))) {
      const postings = tasksByPath.get(path);
      if (postings === undefined) tasksByPath.set(path, [candidate]);
      else postings.push(candidate);
    }
  }
  const sortedPaths = [...tasksByPath.keys()].sort();

  return {
    tasksById,
    overlapsFor(task) {
      if (task.status !== "pending" && task.status !== "in_progress") return [];
      const matchingPaths = new Set<string>();
      for (const path of new Set(task.writeScopes.map((scope) => scope.toLowerCase()))) {
        if (tasksByPath.has(path)) matchingPaths.add(path);
        for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
          const ancestor = path.slice(0, slash);
          if (tasksByPath.has(ancestor)) matchingPaths.add(ancestor);
        }
        // All descendants occupy a contiguous range in the sorted, slash-delimited index.
        const prefix = `${path}/`;
        let lo = 0;
        let hi = sortedPaths.length;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (sortedPaths[mid]! < prefix) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < sortedPaths.length; i += 1) {
          const descendant = sortedPaths[i]!;
          if (!descendant.startsWith(prefix)) break;
          matchingPaths.add(descendant);
        }
      }
      const matchingTasks = new Set<IndexedScopeTask>();
      for (const path of matchingPaths) {
        for (const candidate of tasksByPath.get(path)!) {
          if (candidate.task.id !== task.id) matchingTasks.add(candidate);
        }
      }
      return [...matchingTasks]
        .sort((left, right) => taskIdNumber(left.task.id) - taskIdNumber(right.task.id) || left.order - right.order)
        .map(({ task: other, scopes }) => {
          const overlappingScopes: string[] = [];
          // Use the counterpart's original spelling and declaration order, not index order.
          for (const { path, original } of scopes) {
            if (matchingPaths.has(path)) overlappingScopes.push(original);
          }
          return { taskId: other.id, owner: displayOwner(other), overlappingScopes };
        });
    },
  };
}

export interface CompactTaskViewOptions {
  includeDescription?: boolean;
  /** Keep previous rationales out of ordinary tool responses, lists and snapshots. */
  includeReviewText?: boolean;
  /** Attach a freshly computed previous owner/progress to a claim or reassign result. */
  handoff?: TaskHandoff;
}

export function toCompactTaskView(
  task: TeamTask,
  tasks: readonly TeamTask[],
  options: CompactTaskViewOptions = {},
): CompactTaskView {
  return toIndexedCompactTaskView(task, {
    get tasksById() {
      return new Map(tasks.map((candidate) => [candidate.id, candidate] as const));
    },
    overlapsFor: (candidate) => collectWriteScopeOverlaps(candidate, tasks),
  }, options);
}

export function toIndexedCompactTaskView(
  task: TeamTask,
  index: TaskViewIndex,
  options: CompactTaskViewOptions = {},
): CompactTaskView {
  if (task.status === "deleted") {
    throw new TeamError("TEAM_TASK_NOT_FOUND", "deleted tasks have no compact view", {
      task_id: task.id,
      reason: "deleted",
    });
  }
  const taskMap = index.tasksById;
  const view: CompactTaskView = {
    id: task.id,
    revision: task.revision,
    subject: task.subject,
    status: task.status,
    owner: displayOwner(task),
    blocked_by: [...task.blockedBy],
    ready: task.status === "pending" && taskReady(taskMap, task),
    write_scopes: [...task.writeScopes],
  };
  if (options.includeDescription === true && task.description !== undefined) {
    view.description = task.description;
  }
  const overlaps = index.overlapsFor(task);
  if (overlaps.length > 0) view.write_scope_overlaps = overlaps;
  if (task.output !== undefined) view.output = task.output;
  // P1-03: keep the author note readable even when output also carries verify evidence.
  if (task.authorOutput !== undefined) view.author_output = task.authorOutput;
  if (task.artifact_paths?.length) view.artifact_paths = [...task.artifact_paths];
  // P1-4 (R17): a registered path is a reference, not a transferred or merged file,
  // so the view always carries its provenance and that caveat next to the list.
  if (task.artifactSources !== undefined && task.artifactSources.length > 0) {
    view.artifact_sources = task.artifactSources.map((source) => ({ ...source }));
  }
  if (task.artifactHistory !== undefined && task.artifactHistory.length > 0) {
    view.artifact_history = task.artifactHistory.map((entry) => ({
      ...entry,
      artifact_paths: [...entry.artifact_paths],
      ...(entry.sources === undefined ? {} : { sources: entry.sources.map((source) => ({ ...source })) }),
    }));
  }
  if (view.artifact_paths !== undefined || view.artifact_history !== undefined) {
    view.artifact_reference_note = ARTIFACT_REFERENCE_NOTE;
  }
  const handoff = options.handoff ?? task.handoff;
  if (handoff !== undefined) view.handoff = { ...handoff };
  if (task.verifyCmd !== undefined) view.verify_cmd = task.verifyCmd;
  if (task.verifyTimeoutSeconds !== undefined) view.verify_timeout_seconds = task.verifyTimeoutSeconds;
  if (task.verifyFailures !== undefined && task.verifyFailures > 0) view.verify_failures = task.verifyFailures;
  if (task.reviewModel !== undefined) view.review_model = task.reviewModel;
  if (task.maxReviewRounds !== undefined) view.max_review_rounds = task.maxReviewRounds;
  if (task.reviewRounds !== undefined) view.review_rounds = task.reviewRounds;
  if (task.reviewStatus !== undefined) view.review_status = task.reviewStatus;
  // v0.6.3 acceptance evidence: only a completed task can be accepted, and the
  // board never infers acceptance from output or from status alone.
  if (task.status === "completed" || task.reviewStatus !== undefined) view.accepted = isTaskAccepted(task);
  const eligibility = storedReviewEligibility(task);
  if (eligibility !== "not_required" || task.reviewManualRevision === task.revision) view.review_eligibility = eligibility;
  if (task.reviewVerdict !== undefined) {
    view.review_verdict = task.reviewVerdict;
    view.review_source = task.reviewSource ?? "legacy_unknown";
  }
  if (task.reviewOutput !== undefined) view.review_output = task.reviewOutput;
  if (task.reviewHistory !== undefined && task.reviewHistory.length > 0) {
    view.review_history = task.reviewHistory.map(({ text, ...entry }) => ({
      ...entry, source: entry.source ?? "legacy_unknown",
      ...(options.includeReviewText === true && text !== undefined ? { text } : {}),
    }));
  }
  if (task.verifySummary !== undefined) view.verify_summary = task.verifySummary;
  if (task.reviewAttempts !== undefined && task.reviewAttempts > 0) view.review_attempts = task.reviewAttempts;
  if (task.reviewReworkCount !== undefined && task.reviewReworkCount > 0) view.review_rework_count = task.reviewReworkCount;
  if (task.reviewAcceptedRevision !== undefined) view.review_accepted_revision = task.reviewAcceptedRevision;
  if (task.reviewEvidenceDigest !== undefined) view.review_evidence_digest = task.reviewEvidenceDigest;
  if (task.verifyAttempts !== undefined && task.verifyAttempts > 0) view.verify_attempts = task.verifyAttempts;
  if (task.verifyTotalFailures !== undefined && task.verifyTotalFailures > 0) view.verify_total_failures = task.verifyTotalFailures;
  if (task.statusReason !== undefined) view.status_reason = task.statusReason;
  return view;
}

/**
 * R14: shorten long evidence text for one model-facing list item.
 *
 * The bound counts Unicode code points, so a surrogate pair (emoji, astral
 * character) is never split; a multi-byte Chinese string is shortened by
 * characters, not bytes. Text within the bound is returned unchanged, which keeps
 * every short output the tests and members already rely on byte-identical.
 */
export function boundedListSummary(value: string, max = MAX_LIST_SUMMARY_CHARS): string {
  const points = Array.from(value);
  if (points.length <= max) return value;
  return `${points.slice(0, max).join("")}${LIST_SUMMARY_TRUNCATION_MARKER}`;
}

function boundedHandoff(handoff: TaskHandoff): TaskHandoff {
  return handoff.from_output === undefined
    ? { from_owner: handoff.from_owner }
    : { from_owner: handoff.from_owner, from_output: boundedListSummary(handoff.from_output) };
}

/**
 * R14: project one internal `CompactTaskView` into the model-facing list item.
 *
 * Routing and ownership signals are kept verbatim; only long evidence text is
 * bounded and the review trail is dropped (the counters stay). `team_task_get`
 * remains the lossless read for one task.
 */
export function toModelTaskListItem(view: CompactTaskView): TaskListModelTaskView {
  const item: TaskListModelTaskView = {
    id: view.id,
    revision: view.revision,
    subject: view.subject,
    status: view.status,
    owner: view.owner,
    blocked_by: [...view.blocked_by],
    ready: view.ready,
    write_scopes: [...view.write_scopes],
  };
  if (view.write_scope_overlaps !== undefined) {
    item.write_scope_overlaps = view.write_scope_overlaps.map((warning) => ({
      taskId: warning.taskId,
      owner: warning.owner,
      overlappingScopes: [...warning.overlappingScopes],
    }));
  }
  if (view.accepted !== undefined) item.accepted = view.accepted;
  if (view.status_reason !== undefined) item.status_reason = view.status_reason;
  if (view.review_status !== undefined) item.review_status = view.review_status;
  if (view.review_verdict !== undefined) item.review_verdict = view.review_verdict;
  if (view.review_source !== undefined) item.review_source = view.review_source;
  if (view.review_rounds !== undefined) item.review_rounds = view.review_rounds;
  if (view.max_review_rounds !== undefined) item.max_review_rounds = view.max_review_rounds;
  if (view.review_model !== undefined) item.review_model = view.review_model;
  if (view.verify_cmd !== undefined) item.verify_cmd = view.verify_cmd;
  if (view.verify_timeout_seconds !== undefined) item.verify_timeout_seconds = view.verify_timeout_seconds;
  if (view.verify_failures !== undefined) item.verify_failures = view.verify_failures;
  if (view.verify_attempts !== undefined) item.verify_attempts = view.verify_attempts;
  if (view.verify_total_failures !== undefined) item.verify_total_failures = view.verify_total_failures;
  if (view.artifact_paths !== undefined) item.artifact_paths = [...view.artifact_paths];
  if (view.output !== undefined) item.output = boundedListSummary(view.output);
  if (view.author_output !== undefined) item.author_output = boundedListSummary(view.author_output);
  if (view.review_output !== undefined) item.review_output = boundedListSummary(view.review_output);
  if (view.verify_summary !== undefined) item.verify_summary = boundedListSummary(view.verify_summary);
  if (view.handoff !== undefined) item.handoff = boundedHandoff(view.handoff);
  return item;
}

/** The page shape `TaskBoard.listTasks` returns; kept structural to avoid a cycle. */
export interface TaskListPageLike {
  readonly tasks: readonly CompactTaskView[];
  readonly total: number;
  readonly next_cursor: number | null;
}

/**
 * R14: the single pure projection shared by the MCP stdio `team_task_list` tool
 * and the in-process external-member bridge. Pagination is passed through
 * unchanged, so `total`, `next_cursor` and the cursor contract stay identical.
 */
export function toModelTaskListPage(page: TaskListPageLike): TaskListModelView {
  return {
    tasks: page.tasks.map((task) => toModelTaskListItem(task)),
    total: page.total,
    next_cursor: page.next_cursor,
  };
}

export function toDeletedTaskReceipt(task: TeamTask): DeletedTaskReceipt {
  return { deleted: true, id: task.id, revision: task.revision };
}

export type TaskGraphViolation = "missing" | "duplicate" | "cycle";

/**
 * Structural DAG validation shared by journal replay and every dependency write.
 * Missing references are kept distinct from duplicates so the caller can map them
 * to TEAM_TASK_NOT_FOUND and TEAM_INVALID_ARGUMENT respectively.
 */
export class TaskGraphError extends Error {
  readonly violation: TaskGraphViolation;
  readonly taskId: string;
  readonly blockerId?: string;
  readonly cycle?: string[];

  constructor(
    violation: TaskGraphViolation,
    taskId: string,
    options: { blockerId?: string; cycle?: string[] } = {},
  ) {
    const suffix =
      violation === "missing"
        ? ` references missing dependency ${options.blockerId ?? "<unknown>"}`
        : violation === "duplicate"
          ? ` has a duplicate dependency ${options.blockerId ?? "<unknown>"}`
          : ` participates in a dependency cycle (${(options.cycle ?? []).join(" -> ")})`;
    super(`task ${taskId}${suffix}`);
    this.name = "TaskGraphError";
    this.violation = violation;
    this.taskId = taskId;
    this.blockerId = options.blockerId;
    this.cycle = options.cycle;
  }
}

export function assertTaskGraphCandidate(tasks: readonly TeamTask[], candidate: TeamTask): void {
  const byId = new Map<string, TeamTask>();
  for (const task of tasks) byId.set(task.id, task);
  byId.set(candidate.id, candidate);

  for (const task of byId.values()) {
    if (task.status === "deleted") continue;
    const seen = new Set<string>();
    for (const blockerId of task.blockedBy) {
      if (seen.has(blockerId)) {
        throw new TaskGraphError("duplicate", task.id, { blockerId });
      }
      seen.add(blockerId);
      if (blockerId === task.id) {
        throw new TaskGraphError("cycle", task.id, { cycle: [task.id, task.id] });
      }
      const blocker = byId.get(blockerId);
      if (blocker === undefined || blocker.status === "deleted") {
        throw new TaskGraphError("missing", task.id, { blockerId });
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (taskId: string): void => {
    if (visited.has(taskId)) return;
    if (visiting.has(taskId)) {
      const start = stack.indexOf(taskId);
      const cycle = [...stack.slice(start), taskId];
      throw new TaskGraphError("cycle", taskId, { cycle });
    }
    visiting.add(taskId);
    stack.push(taskId);
    const task = byId.get(taskId);
    if (task !== undefined && task.status !== "deleted") {
      for (const blockerId of task.blockedBy) visit(blockerId);
    }
    stack.pop();
    visiting.delete(taskId);
    visited.add(taskId);
  };

  for (const taskId of byId.keys()) visit(taskId);
}

const PLAN_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** Plan-local key: trimmed, bounded, and conservative enough for any host. */
export function normalizePlanKey(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} must not be empty`, { field });
  }
  if (trimmed.length > MAX_PLAN_KEY_LENGTH) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${field} is too long`, {
      field,
      max_length: MAX_PLAN_KEY_LENGTH,
    });
  }
  if (!PLAN_KEY_PATTERN.test(trimmed)) {
    throw new TeamError(
      "TEAM_INVALID_ARGUMENT",
      `${field} may only use letters, digits, dot, dash or underscore`,
      { field },
    );
  }
  return trimmed;
}

export type PlanGraphViolation = "duplicate" | "duplicate_dependency" | "unknown" | "cycle";

/** Structural draft-DAG failure kept distinct from TeamError so callers can map it. */
export class PlanGraphError extends Error {
  readonly violation: PlanGraphViolation;
  readonly key: string;
  readonly detail?: string;
  readonly cycle?: string[];

  constructor(
    violation: PlanGraphViolation,
    key: string,
    options: { detail?: string; cycle?: string[] } = {},
  ) {
    const suffix =
      violation === "duplicate"
        ? "has a case-insensitive duplicate key"
        : violation === "duplicate_dependency"
          ? `repeats dependency ${options.detail ?? "<unknown>"}`
          : violation === "unknown"
            ? `references unknown plan key ${options.detail ?? "<unknown>"}`
            : `participates in a plan cycle (${(options.cycle ?? []).join(" -> ")})`;
    super(`plan task ${key} ${suffix}`);
    this.name = "PlanGraphError";
    this.violation = violation;
    this.key = key;
    this.detail = options.detail;
    this.cycle = options.cycle;
  }
}

/** Validate the whole plan DAG before it is stored or materialized. */
export function assertPlanTaskGraph(tasks: readonly TeamPlanTask[]): void {
  const canonicalKeys = new Map<string, string>();
  const byKey = new Map<string, TeamPlanTask>();
  for (const task of tasks) {
    const lower = task.key.toLowerCase();
    if (canonicalKeys.has(lower)) throw new PlanGraphError("duplicate", task.key);
    canonicalKeys.set(lower, task.key);
    byKey.set(task.key, task);
  }
  for (const task of tasks) {
    const seen = new Set<string>();
    for (const dependency of task.blockedBy) {
      const lower = dependency.toLowerCase();
      const canonical = canonicalKeys.get(lower);
      if (canonical === undefined) throw new PlanGraphError("unknown", task.key, { detail: dependency });
      if (seen.has(lower)) throw new PlanGraphError("duplicate_dependency", task.key, { detail: dependency });
      seen.add(lower);
      if (canonical === task.key) throw new PlanGraphError("cycle", task.key, { cycle: [task.key, task.key] });
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    if (visiting.has(key)) {
      const start = stack.indexOf(key);
      const cycle = [...stack.slice(start), key];
      throw new PlanGraphError("cycle", key, { cycle });
    }
    visiting.add(key);
    stack.push(key);
    const task = byKey.get(key);
    if (task !== undefined) {
      for (const dependency of task.blockedBy) visit(dependency);
    }
    stack.pop();
    visiting.delete(key);
    visited.add(key);
  };
  for (const task of tasks) visit(task.key);
}

export interface PlanTaskDraftInput {
  key: unknown;
  subject: unknown;
  description: unknown;
  blockedBy?: unknown;
  writeScopes?: unknown;
  verifyCmd?: unknown;
  verifyTimeoutSeconds?: unknown;
  reviewModel?: unknown;
  maxReviewRounds?: unknown;
}

/**
 * Normalize one draft plan: bounded keys, subjects, descriptions, write scopes,
 * case-insensitive duplicate keys, and a dependency-free draft DAG.
 */
export function normalizePlanTasks(values: unknown): TeamPlanTask[] {
  if (!Array.isArray(values)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "plan tasks must be an array", { field: "tasks" });
  }
  if (values.length === 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "plan tasks must not be empty", { field: "tasks" });
  }
  const drafts = values.map((value: unknown, index: number) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", `plan task ${index} must be an object`, {
        field: "tasks",
        index,
      });
    }
    const record = value as Record<string, unknown>;
    const key = normalizePlanKey(record.key, `tasks[${index}].key`);
    const subject = requiredText(record.subject, `tasks[${index}].subject`, MAX_SUBJECT_LENGTH);
    const description = requiredText(record.description, `tasks[${index}].description`, MAX_DESCRIPTION_LENGTH);
    const blockedByValue = record.blockedBy ?? [];
    if (!Array.isArray(blockedByValue)) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", `tasks[${index}].blocked_by must be an array`, {
        field: "blocked_by",
        index,
      });
    }
    const blockedBy = blockedByValue.map((dependency: unknown, depIndex: number) =>
      normalizePlanKey(dependency, `tasks[${index}].blocked_by[${depIndex}]`),
    );
    if (record.writeScopes !== undefined && !Array.isArray(record.writeScopes)) {
      throw new TeamError("TEAM_INVALID_WRITE_SCOPE", `tasks[${index}].write_scopes must be an array`);
    }
    const writeScopes = normalizeWriteScopes((record.writeScopes ?? []) as string[]);
    const verifyCmd = normalizeVerifyCmd(record.verifyCmd, `tasks[${index}].verify_cmd`);
    const verifyTimeoutSeconds = normalizeVerifyTimeoutSeconds(
      record.verifyTimeoutSeconds,
      `tasks[${index}].verify_timeout_seconds`,
    );
    const reviewModel = normalizeReviewModel(record.reviewModel, `tasks[${index}].review_model`);
    const maxReviewRounds = normalizeMaxReviewRounds(record.maxReviewRounds, `tasks[${index}].max_review_rounds`);
    return { key, subject, description, blockedBy, writeScopes, verifyCmd, verifyTimeoutSeconds, reviewModel, maxReviewRounds };
  });

  const canonicalKeys = new Map<string, string>();
  for (const draft of drafts) {
    const lower = draft.key.toLowerCase();
    if (canonicalKeys.has(lower)) {
      throw new TeamError("TEAM_PLAN_DUPLICATE_KEY", `plan task key ${draft.key} is duplicated`, {
        key: draft.key,
      });
    }
    canonicalKeys.set(lower, draft.key);
  }

  const tasks: TeamPlanTask[] = drafts.map((draft) => ({
    key: draft.key,
    subject: draft.subject,
    description: draft.description,
    blockedBy: draft.blockedBy.map((dependency) => canonicalKeys.get(dependency.toLowerCase()) ?? dependency),
    writeScopes: draft.writeScopes,
    ...(draft.verifyCmd === undefined ? {} : { verifyCmd: draft.verifyCmd }),
    ...(draft.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: draft.verifyTimeoutSeconds }),
    ...(draft.reviewModel === undefined ? {} : { reviewModel: draft.reviewModel }),
    ...(draft.maxReviewRounds === undefined ? {} : { maxReviewRounds: draft.maxReviewRounds }),
    taskId: null,
  }));

  try {
    assertPlanTaskGraph(tasks);
  } catch (error) {
    if (!(error instanceof PlanGraphError)) throw error;
    if (error.violation === "duplicate") {
      throw new TeamError("TEAM_PLAN_DUPLICATE_KEY", error.message, { key: error.key });
    }
    if (error.violation === "duplicate_dependency") {
      throw new TeamError("TEAM_INVALID_ARGUMENT", error.message, {
        field: "blocked_by",
        key: error.key,
        dependency: error.detail,
      });
    }
    if (error.violation === "unknown") {
      throw new TeamError("TEAM_PLAN_UNKNOWN_DEPENDENCY", error.message, {
        key: error.key,
        dependency: error.detail,
      });
    }
    throw new TeamError("TEAM_PLAN_CYCLE_DETECTED", error.message, { cycle: error.cycle ?? [] });
  }
  return tasks;
}

export function isPlanStatus(value: unknown): value is PlanStatus {
  return value === "draft" || value === "approved" || value === "rejected";
}

export function toPlanTaskView(task: TeamPlanTask): TeamPlanTaskView {
  return {
    key: task.key,
    subject: task.subject,
    description: task.description,
    blocked_by: [...task.blockedBy],
    write_scopes: [...task.writeScopes],
    ...(task.verifyCmd === undefined ? {} : { verify_cmd: task.verifyCmd }),
    ...(task.verifyTimeoutSeconds === undefined ? {} : { verify_timeout_seconds: task.verifyTimeoutSeconds }),
    ...(task.reviewModel === undefined ? {} : { review_model: task.reviewModel }),
    ...(task.maxReviewRounds === undefined ? {} : { max_review_rounds: task.maxReviewRounds }),
    task_id: task.taskId,
  };
}

export function toPlanView(plan: TeamPlan): TeamPlanView {
  return {
    status: plan.status,
    revision: plan.revision,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    decided_at: plan.decidedAt,
    decided_by: plan.decidedBy,
    decision: plan.decision,
    decision_source: plan.decision === null ? null : plan.decisionSource ?? "legacy_unknown",
    tasks: plan.tasks.map((task) => toPlanTaskView(task)),
  };
}

/** Tells the model where the omitted approval text can still be read. */
export const PLAN_RECEIPT_NOTE =
  "Approval receipt: task descriptions are omitted. Read the full draft with team_plan_get, " +
  "or one materialized task with team_task_get.";

/**
 * R14: one materialized plan task inside an approval receipt. `description` is
 * dropped on purpose (it is now the task body); every other non-empty draft
 * setting is kept so the approver can confirm what was materialized.
 */
export function toPlanTaskReceipt(task: TeamPlanTaskView): TeamPlanTaskReceipt {
  const receipt: TeamPlanTaskReceipt = {
    key: task.key,
    task_id: task.task_id,
    subject: task.subject,
  };
  if (task.blocked_by.length > 0) receipt.blocked_by = [...task.blocked_by];
  if (task.write_scopes.length > 0) receipt.write_scopes = [...task.write_scopes];
  if (task.verify_cmd !== undefined) receipt.verify_cmd = task.verify_cmd;
  if (task.verify_timeout_seconds !== undefined) receipt.verify_timeout_seconds = task.verify_timeout_seconds;
  if (task.review_model !== undefined) receipt.review_model = task.review_model;
  if (task.max_review_rounds !== undefined) receipt.max_review_rounds = task.max_review_rounds;
  return receipt;
}

/**
 * R14: the successful-approval receipt. Only an approved plan is projected: a
 * draft or rejected plan still returns the complete `TeamPlanView`, because that
 * is what a human or Lead must read before deciding.
 */
export function toPlanReceipt(plan: TeamPlanView): TeamPlanReceipt {
  return {
    status: plan.status,
    revision: plan.revision,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    decided_at: plan.decided_at,
    decided_by: plan.decided_by,
    decision: plan.decision,
    decision_source: plan.decision_source,
    tasks: plan.tasks.map((task) => toPlanTaskReceipt(task)),
    note: PLAN_RECEIPT_NOTE,
  };
}

/** Convenience constants re-exported for callers that only import task-view. */
export { MAX_DESCRIPTION_LENGTH, MAX_SUBJECT_LENGTH };

/**
 * Parallel Worktree Conflict Preflight, Confirmed Merge & Safe GC (v0.5.0 M2).
 *
 * Security & Windows invariants:
 * - Every Git child process runs with `shell: false`, explicit argv, scrubbed `GIT_*`
 *   environment, `GIT_NO_LAZY_FETCH=1`, empty `core.hooksPath`, disabled filters/fsmonitor,
 *   and bounded timeouts (3s for read-only preflight, 15s for confirmed merge).
 * - Conflict preflight (`checkWorktreeMergeConflicts`) is strictly read-only and uses
 *   `git merge-tree --write-tree` with zero side effects on either worktree.
 * - Confirmed merge (`mergeWorktreeIntoWorkspace`) runs in the main workspace root
 *   (avoiding Windows linked-worktree `.git` sandbox friction), validates write_scopes,
 *   and NEVER deletes any Git branch.
 * - Task mode (`task` binding) additionally binds a preflight to one board task
 *   revision/owner and requires a one-shot confirmation id at merge time; an empty
 *   write_scopes list is refused because it would accept every changed file. The
 *   repository-level manual entry (no task binding, explicit worktree path) stays
 *   available to a human operator and is never inferred from a task.
 * - Safe GC (`gcStaleWorktrees`) removes only released, clean, merged plugin checkouts.
 *   Unverifiable registrations are retained and repository-wide prune is forbidden.
 *   A squash merge creates no ancestry link, so the fail-closed GC keeps that
 *   checkout and the merge result reports the manual removal step instead.
 */
import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import * as nodeFs from "node:fs";
import * as path from "node:path";

import { redactCredentialShapes } from "./external/config.js";
import { TeamError } from "./types.js";
import { uiI18n, type UiI18nDescriptor } from "./ui/display-helpers.js";
import { isBoardArtifactRelativePath } from "./write-scope-policy.js";
import {
  consumeWorktreeConfirmation,
  issueWorktreeConfirmation,
  type WorktreeConfirmationRecord,
} from "./worktree-confirmation.js";
import { acquireWorktreeMergeLock } from "./worktree-merge-lock.js";

export const WORKTREE_PREFLIGHT_TIMEOUT_MS = 3_000;
export const WORKTREE_MERGE_TIMEOUT_MS = 15_000;
const MAX_GIT_BUFFER_BYTES = 2 * 1024 * 1024;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

const SAFE_GIT_FLAGS: readonly string[] = Object.freeze([
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "core.quotepath=false",
  "-c", "color.ui=false",
  "-c", "core.hooksPath=",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.clean=",
  "-c", "filter.lfs.process=",
]);

/**
 * Task-scoped merge binding. A task merge may only be requested for the exact
 * board task revision and owner the preflight was issued for; changing the owner
 * (reassign) or the task revision invalidates the frozen confirmation.
 */
export interface WorktreeTaskBinding {
  /** Main workspace root the task merge must target (canonicalized when frozen). */
  readonly workspaceRoot: string;
  /** Board state directory that owns the task; two boards in one repo may not swap tokens. */
  readonly stateDir: string;
  readonly boardId: string;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly owner: string;
  readonly memberId: string;
  /** Member generation (created_at, ms) under which the runtime lease was observed. */
  readonly leaseCreatedAt: number;
}

type WorktreeMessage = { message: string; message_i18n: UiI18nDescriptor };

/** Reject incomplete or internally inconsistent task bindings before any Git work. */
function validateTaskBinding(binding: WorktreeTaskBinding | undefined): WorktreeMessage | null {
  if (binding === undefined) return null;
  if (!binding.workspaceRoot || !binding.stateDir
    || !binding.boardId || !binding.taskId || !binding.owner || !binding.memberId
    || !Number.isInteger(binding.taskRevision) || binding.taskRevision < 1
    || !Number.isSafeInteger(binding.leaseCreatedAt) || binding.leaseCreatedAt < 1) {
    return { message: "任务级 worktree 合入缺少完整的任务归属信息（仓库/state/board/task/revision/owner/lease）。", message_i18n: uiI18n("backend.worktree.bindingIncomplete") };
  }
  if (binding.owner !== binding.memberId) {
    return { message: "任务级 worktree 合入的成员与任务 owner 不一致，请刷新任务后重试。", message_i18n: uiI18n("backend.worktree.bindingOwnerMismatch") };
  }
  return null;
}

/** The binding must describe the exact repository this call is allowed to mutate. */
function validateTaskBindingForRepo(
  binding: WorktreeTaskBinding | undefined,
  root: string,
): WorktreeMessage | null {
  const failure = validateTaskBinding(binding);
  if (failure !== null || binding === undefined) return failure;
  if (canonicalFsPath(binding.workspaceRoot) !== canonicalFsPath(root)) {
    return { message: "任务级 worktree 合入绑定的仓库与本次操作的仓库不一致，请刷新后重试。", message_i18n: uiI18n("backend.worktree.bindingRepoMismatch") };
  }
  return null;
}

export interface WorktreeCheckOptions {
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly writeScopes?: readonly string[];
  /**
   * Current board id. Files below .agent-team/artifacts/<boardId>/ are handoff
   * artifacts (SKILL.md) rather than source changes and are not out of scope.
   */
  readonly artifactBoardId?: string;
  readonly timeoutMs?: number;
  readonly redact?: (text: string) => string;
  /** Task mode: bind the preflight to one task revision/owner so the confirmation cannot be replayed. */
  readonly task?: WorktreeTaskBinding;
  /** Merge strategy the confirmation is issued for; changing it invalidates the confirmation. */
  readonly strategy?: "squash" | "merge";
}

export interface WorktreeCheckResult {
  readonly ok: boolean;
  readonly available: boolean;
  readonly can_merge: boolean;
  readonly has_conflicts: boolean;
  readonly conflict_files: string[];
  readonly changed_files: string[];
  readonly out_of_scope_files: string[];
  readonly main_dirty: boolean;
  readonly worktree_dirty: boolean;
  readonly worktree_head: string | null;
  readonly main_head: string | null;
  readonly message: string;
  readonly message_i18n?: UiI18nDescriptor;
  /** True when write_scopes were supplied and out-of-scope enforcement is active. */
  readonly scoped: boolean;
  /** Three-dot (merge-base) change list, kept for explanation only; may include already-consumed changes. */
  readonly historical_changed_files: string[];
  /** Net committed files relative to mainHead when merge-tree succeeded without conflicts (excludes dirty files). */
  readonly committed_changed_files?: string[];
  /** One-shot confirmation for a task-scoped merge; only present when the preflight is clean and mergeable. */
  readonly confirmation_id?: string;
  readonly confirmation_expires_at?: string;
}

/**
 * R19: one structured vocabulary for a confirmed merge result. `committed` means
 * the main workspace now owns the change as a commit, `staged` means the change
 * only sits in the index of the main workspace. Failures never reuse a result:
 * `failed` is a definite non-timeout failure and `uncertain` means Git timed out
 * and the main workspace must be verified read-only before anything else.
 */
export type WorktreeMergeOutcome = "committed" | "staged" | "failed" | "uncertain";

export interface WorktreeMergeOptions {
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly strategy: "squash" | "merge";
  readonly confirmed: boolean;
  readonly writeScopes?: readonly string[];
  /** Current board id; exempts that board's artifact files from write_scopes. */
  readonly artifactBoardId?: string;
  readonly commitMessage?: string;
  readonly redact?: (text: string) => string;
  /** Task mode: the merge must present the confirmation issued for this exact binding. */
  readonly task?: WorktreeTaskBinding;
  /** One-shot confirmation id returned by the matching can_merge preflight. */
  readonly confirmationId?: string;
  /**
   * Last-moment authority check awaited immediately before Git mutates the main
   * worktree. The UI passes a callback that re-reads the task acceptance, owner,
   * revision and the runtime live worktree lease, so an acceptance/reassign/lease
   * change after the preflight invalidates the merge instead of slipping through.
   */
  readonly revalidate?: () => Promise<void>;
  /**
   * Test-only Git runner. Production callers never set it, so the merge strictly
   * uses `runSafeGit` with the default `WORKTREE_MERGE_TIMEOUT_MS` (15s) and never
   * an extended timeout. An injected runner makes the timeout branch deterministic
   * without relaxing either the timeout or the read-only verification.
   */
  readonly gitRunner?: WorktreeGitRunner;
}

export interface WorktreeMergeResult {
  readonly merged: boolean;
  readonly strategy: "squash" | "merge";
  /**
   * R19: `committed` only when the main workspace holds the change as a commit;
   * `staged` when the change is merely staged and still needs a manual commit.
   */
  readonly outcome: "committed" | "staged";
  /** True only when the change was committed (merge commit or squash commit). */
  readonly committed: boolean;
  /** True only when the change was left staged in the main index, uncommitted. */
  readonly staged: boolean;
  /** True when a requested squash commit failed; the change stays staged. */
  readonly commit_failed?: boolean;
  readonly changed_files: string[];
  readonly message: string;
  readonly message_i18n?: UiI18nDescriptor;
  /**
   * True when the merge left no Git ancestry link from the worktree HEAD to the
   * workspace HEAD (squash), so the fail-closed GC below will keep the worktree
   * until a human confirms the squash commit and removes it manually.
   */
  readonly manual_cleanup_required: boolean;
  /** Redacted source path for display, never an executable command. */
  readonly worktree_path: string;
}

export interface WorktreeGcOptions {
  readonly workspaceRoot: string;
  readonly dryRun?: boolean;
  /** Optional explicit list of worktree paths currently referenced by active/paused members. */
  readonly activeWorktreePaths?: readonly string[];
  readonly redact?: (text: string) => string;
}

export interface WorktreeGcResult {
  /** A verified worktree was actually removed, not merely previewed. */
  readonly pruned: boolean;
  readonly removed_paths: string[];
  readonly skipped_paths: string[];
  readonly message: string;
  readonly message_i18n?: UiI18nDescriptor;
}

export interface GitExecResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Git child runner signature; the merge uses `runSafeGit` unless a test injects one. */
export type WorktreeGitRunner = (
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<GitExecResult>;

function scrubGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^git_/iu.test(key)) continue;
    env[key] = value;
  }
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

function sanitizeText(text: string, redact?: (s: string) => string): string {
  const shaped = redactCredentialShapes(text);
  if (!redact) return shaped;
  try {
    return redact(shaped);
  } catch {
    return "[redacted]";
  }
}

function runSafeGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...SAFE_GIT_FLAGS, ...args],
      {
        cwd,
        env: scrubGitEnv(),
        shell: false,
        timeout: timeoutMs,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
        windowsHide: true,
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (!error) {
          resolve({ ok: true, exitCode: 0, timedOut: false, stdout, stderr });
          return;
        }
        const timedOut = Boolean((error as { killed?: boolean }).killed);
        const exitCode = typeof error.code === "number" ? error.code : null;
        resolve({ ok: false, exitCode, timedOut, stdout: stdout ?? "", stderr: stderr ?? error.message });
      },
    );
  });
}

function normalizeRelPath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function isWithinWriteScopes(relPath: string, writeScopes: readonly string[]): boolean {
  if (writeScopes.length === 0) return true;
  // Git emits forward slashes on every platform; a literal backslash in a
  // POSIX filename is data, not a path separator.
  for (const rawScope of writeScopes) {
    const scope = normalizeRelPath(rawScope);
    if (scope.length === 0 || scope === ".") return true;
    if (relPath === scope || relPath.startsWith(`${scope}/`)) return true;
  }
  return false;
}

function parseConflictFilesFromMergeTree(stdout: string): string[] {
  const conflicts: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    // `git merge-tree --write-tree` prints lines like:
    // CONFLICT (content): Merge conflict in src/app.ts
    const match = /Merge conflict in (.+)$/u.exec(line) ?? /CONFLICT \([^)]+\): .*? ([^\s]+)$/u.exec(line);
    if (match?.[1]) {
      conflicts.push(normalizeRelPath(match[1].trim()));
    }
  }
  return [...new Set(conflicts)];
}

function canonicalFsPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let real = resolved;
  try {
    real = nodeFs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** NUL-delimited paths remain unambiguous even with spaces, tabs or newlines. */
function worktreeEntries(stdout: string): Array<{ wt: string; fields: string[] }> {
  const entries: Array<{ wt: string; fields: string[] }> = [];
  for (const block of stdout.split("\0\0")) {
    const [line, ...fields] = block.split("\0");
    if (!line?.startsWith("worktree ")) continue;
    const wt = line.slice("worktree ".length);
    if (path.isAbsolute(wt)) entries.push({ wt: path.resolve(wt), fields });
  }
  return entries;
}

/**
 * Verifies that `wt` is a real, non-symlink directory registered as a linked
 * worktree of `root` via `git worktree list --porcelain` (and not `root` itself).
 */
async function assertRegisteredLinkedWorktree(
  root: string,
  wt: string,
  timeoutMs: number,
): Promise<{ ok: true } | ({ ok: false } & WorktreeMessage)> {
  try {
    const st = nodeFs.lstatSync(wt);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, message: "指定的 worktree_path 不是有效的真实目录。", message_i18n: uiI18n("backend.worktree.invalidDirectory") };
    }
  } catch {
    return { ok: false, message: "主工作区或 worktree 目录不存在。", message_i18n: uiI18n("backend.worktree.missingDirectory") };
  }

  const rootCanon = canonicalFsPath(root);
  const wtCanon = canonicalFsPath(wt);
  if (wtCanon === rootCanon) {
    return { ok: false, message: "指定的 worktree_path 不能与主工作区目录相同。", message_i18n: uiI18n("backend.worktree.sameDirectory") };
  }

  const listRes = await runSafeGit(root, ["worktree", "list", "--porcelain", "-z"], timeoutMs);
  if (!listRes.ok) {
    return { ok: false, message: "无法列出主工作区已注册的 Git worktree。", message_i18n: uiI18n("backend.worktree.listFailed") };
  }

  const registered = worktreeEntries(listRes.stdout).some(({ wt: listed, fields }) =>
    canonicalFsPath(listed) === wtCanon && !fields.some((field) => field.startsWith("prunable")));
  if (!registered) {
    return { ok: false, message: "指定的 worktree_path 不是当前主工作区已注册的 linked worktree。", message_i18n: uiI18n("backend.worktree.notRegistered") };
  }
  return { ok: true };
}

/**
 * Read-only conflict preflight between `workspaceRoot` (HEAD) and `worktreePath` (HEAD).
 * Uses `git merge-tree --write-tree` with 3s timeout and scrubbed `GIT_*` env.
 */
export async function checkWorktreeMergeConflicts(
  options: WorktreeCheckOptions,
): Promise<WorktreeCheckResult> {
  const timeoutMs = options.timeoutMs ?? WORKTREE_PREFLIGHT_TIMEOUT_MS;
  const redact = options.redact;
  const root = path.resolve(options.workspaceRoot);
  const wt = path.resolve(options.worktreePath);
  const binding = options.task;
  const scopes = options.writeScopes ?? [];
  const scoped = scopes.length > 0;

  // Every stage defaults to refusal. Only a completed, clean preflight below
  // can turn on can_merge; a failed query must never mean an empty result.
  const failed: WorktreeCheckResult = {
    ok: false, available: false, can_merge: false, has_conflicts: false,
    conflict_files: [], changed_files: [], out_of_scope_files: [],
    main_dirty: false, worktree_dirty: false, worktree_head: null, main_head: null,
    scoped, historical_changed_files: [],
    message: "主工作区或 worktree 目录不存在。",
  };
  const bindingFailure = validateTaskBindingForRepo(binding, root);
  if (bindingFailure !== null) return { ...failed, ...bindingFailure };
  if (!nodeFs.existsSync(root) || !nodeFs.existsSync(wt)) {
    return { ...failed, message_i18n: uiI18n("backend.worktree.missingDirectory") };
  }
  const ownership = await assertRegisteredLinkedWorktree(root, wt, timeoutMs);
  if (!ownership.ok) return { ...failed, message: ownership.message, message_i18n: ownership.message_i18n };

  const statusArgs = ["status", "--porcelain", "--no-renames", "-z", "--untracked-files=normal", "--ignore-submodules=none"];
  const [mainHeadRes, wtHeadRes, mainStatusRes, wtStatusRes] = await Promise.all([
    runSafeGit(root, ["rev-parse", "HEAD"], timeoutMs),
    runSafeGit(wt, ["rev-parse", "HEAD"], timeoutMs),
    runSafeGit(root, statusArgs, timeoutMs),
    runSafeGit(wt, statusArgs, timeoutMs),
  ]);

  const mainHead = mainHeadRes.stdout.trim();
  const wtHead = wtHeadRes.stdout.trim();
  if (!mainHeadRes.ok || !wtHeadRes.ok || !mainStatusRes.ok || !wtStatusRes.ok
    || !OID.test(mainHead) || !OID.test(wtHead)) {
    const reason = [mainHeadRes, wtHeadRes, mainStatusRes, wtStatusRes].find((result) => !result.ok)?.stderr;
    return {
      ...failed,
      message: sanitizeText(reason || "无法读取 Git 状态。", redact),
      ...(!reason ? { message_i18n: uiI18n("backend.worktree.gitStatus") } : {}),
    };
  }

  const mainDirty = mainStatusRes.stdout.length > 0;
  const worktreeDirty = wtStatusRes.stdout.length > 0;
  const wtDirtyFiles = wtStatusRes.stdout.split("\0").filter(Boolean).map((record) => record.slice(3));
  const observed = {
    ...failed, available: true, main_dirty: mainDirty, worktree_dirty: worktreeDirty,
    worktree_head: wtHead, main_head: mainHead,
  };

  const sameHead = mainHead === wtHead;
  const taskUnscoped = binding !== undefined && scopes.length === 0;
  let diffRes: GitExecResult | undefined;
  let mergeTreeRes: GitExecResult | undefined;
  if (!sameHead) {
    // List both sides of a rename so moving a file into scope cannot mask an
    // out-of-scope deletion. This three-dot view is explanatory history only:
    // reusing an already-squashed worktree must not count old commits as new ones.
    const history = runSafeGit(root, [
      "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", mainHead + "..." + wtHead, "--",
    ], timeoutMs);
    if (taskUnscoped) {
      diffRes = await history;
    } else {
      // Git >= 2.38; merge-tree does not modify either working tree or index.
      [diffRes, mergeTreeRes] = await Promise.all([
        history,
        runSafeGit(root, ["merge-tree", "--write-tree", mainHead, wtHead], timeoutMs),
      ]);
    }
  }
  if (diffRes !== undefined && !diffRes.ok) {
    return {
      ...observed,
      message: sanitizeText(diffRes.stderr || "无法读取 Git 变更列表。", redact),
      ...(!diffRes.stderr ? { message_i18n: uiI18n("backend.worktree.gitChanges") } : {}),
    };
  }
  const historicalChangedFiles = [...new Set([...(diffRes?.stdout.split("\0").filter(Boolean) ?? []), ...wtDirtyFiles])];
  const checked = {
    ...observed, ok: true, scoped, historical_changed_files: historicalChangedFiles,
    committed_changed_files: [] as string[],
    changed_files: [] as string[], out_of_scope_files: [] as string[],
  };
  if (taskUnscoped) {
    // P1-06: an empty scope list means "no filtering" in isWithinWriteScopes, so a
    // task-scoped auto-merge without write_scopes would accept every changed file.
    // Refuse it explicitly; the manual repository-level entry (no task binding)
    // remains the human escape hatch and is not subject to the lease binding.
    return {
      ...checked,
      message: "任务未声明 write_scopes，无法自动判定合入范围；请先为任务补充写域，或由人工执行仓库级 worktree 合入。", message_i18n: uiI18n("backend.worktree.taskUnscoped"),
    };
  }
  if (mergeTreeRes === undefined) {
    // With a scope refusal already ruled out, only a shared HEAD skips both probes.
    return {
      ...checked,
      message: worktreeDirty
        ? "Worktree 存在未提交改动，请先提交后再执行冲突预检与合入。"
        : "Worktree 相对主工作区 HEAD 暂无新提交或改动。",
      message_i18n: worktreeDirty
        ? uiI18n("backend.worktree.uncommittedSameHead")
        : uiI18n("backend.worktree.noNewCommits"),
    };
  }

  // Exit 1 denotes real conflicts; other failures are not a completed preflight.
  if (mergeTreeRes.timedOut || (!mergeTreeRes.ok && mergeTreeRes.exitCode !== 1)) {
    return {
      ...checked,
      ok: false,
      message: mergeTreeRes.timedOut ? "冲突预检超时。"
        : sanitizeText(mergeTreeRes.stderr || "无法读取 Git 合并结果。", redact),
      ...(mergeTreeRes.timedOut ? { message_i18n: uiI18n("backend.worktree.preflightTimeout") }
        : !mergeTreeRes.stderr ? { message_i18n: uiI18n("backend.worktree.gitMergeResult") } : {}),
    };
  }

  const hasConflicts = !mergeTreeRes.ok;
  const conflictFiles = hasConflicts ? parseConflictFilesFromMergeTree(mergeTreeRes.stdout + "\n" + mergeTreeRes.stderr) : [];
  // The predicted merge result tree tells us the net content change against the
  // current main tree. A worktree whose commits were already squashed into main
  // therefore shows an empty net change instead of resurrecting old files.
  const netChangedFiles: string[] = [];
  if (!hasConflicts) {
    const treeOid = mergeTreeRes.stdout.trim().split(/\r?\n/u)[0] ?? "";
    if (!OID.test(treeOid)) {
      return { ...checked, ok: false, message: "无法解析 Git 合并结果树，请重新执行冲突预检。", message_i18n: uiI18n("backend.worktree.invalidTree") };
    }
    const netRes = await runSafeGit(root, [
      "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", mainHead, treeOid, "--",
    ], timeoutMs);
    if (!netRes.ok) {
      return {
      ...checked, ok: false,
      message: sanitizeText(netRes.stderr || "无法读取预计合并结果。", redact),
      ...(!netRes.stderr ? { message_i18n: uiI18n("backend.worktree.gitNetResult") } : {}),
    };
    }
    netChangedFiles.push(...netRes.stdout.split("\0").filter(Boolean));
  }

  const displayedChangedFiles = hasConflicts
    ? historicalChangedFiles
    : [...new Set([...netChangedFiles, ...wtDirtyFiles])];
  const outOfScopeFiles = scoped
    // The current board's artifact files (SKILL.md handoff) are not source changes.
    // Any other board, protected segment or credential path remains out of scope.
    ? displayedChangedFiles.filter((f) => !isWithinWriteScopes(f, scopes) && !isBoardArtifactRelativePath(options.artifactBoardId, f))
    : [];
  const netContentChanged = netChangedFiles.length > 0;
  const canMerge = !hasConflicts && !mainDirty && !worktreeDirty && outOfScopeFiles.length === 0 && netContentChanged;

  let message = "预检通过，无冲突，可安全合入主工作区。";
  let messageI18n = uiI18n("backend.worktree.preflightPassed");
  if (hasConflicts) {
    message = conflictFiles.length > 0
      ? "检测到合并冲突（" + conflictFiles.length + " 个文件）：" + conflictFiles.slice(0, 5).join(", ")
      : "检测到合并冲突，无法自动合入。";
    messageI18n = conflictFiles.length > 0
      ? uiI18n("backend.worktree.conflictFiles", { count: conflictFiles.length, files: conflictFiles.slice(0, 5).join(", ") })
      : uiI18n("backend.worktree.conflict");
  } else if (outOfScopeFiles.length > 0) {
    message = "存在超出任务 write_scopes 的改动文件：" + outOfScopeFiles.slice(0, 5).join(", ");
    messageI18n = uiI18n("backend.worktree.outOfScope", { files: outOfScopeFiles.slice(0, 5).join(", ") });
  } else if (mainDirty) {
    message = "主工作区存在未提交改动，请先清理后再合入。";
    messageI18n = uiI18n("backend.worktree.mainDirty");
  } else if (worktreeDirty) {
    message = "Worktree 仍有未提交改动，请先提交后再合入。";
    messageI18n = uiI18n("backend.worktree.worktreeDirty");
  } else if (!netContentChanged) {
    message = "Worktree 的改动已全部包含在主工作区中（净内容一致），没有可合入的改动。";
    messageI18n = uiI18n("backend.worktree.alreadyIncluded");
  }

  const safeMessage = sanitizeText(message, redact);
  const result: WorktreeCheckResult = {
    ...checked,
    committed_changed_files: hasConflicts ? [] : netChangedFiles,
    changed_files: displayedChangedFiles,
    out_of_scope_files: outOfScopeFiles,
    can_merge: canMerge,
    has_conflicts: hasConflicts,
    conflict_files: conflictFiles,
    message: safeMessage,
    ...(safeMessage === message ? { message_i18n: messageI18n } : {}),
  };
  if (!canMerge || binding === undefined) return result;

  // Freeze this exact clean preflight into a one-shot confirmation. The merge
  // later re-validates every frozen field, so a reassign, revision bump, scope
  // change, strategy switch or HEAD move after this point is rejected.
  const strategy = options.strategy ?? "squash";
  const confirmation = issueWorktreeConfirmation({
    workspaceRoot: canonicalFsPath(root),
    stateDir: canonicalFsPath(path.resolve(binding.stateDir)),
    boardId: binding.boardId,
    taskId: binding.taskId,
    taskRevision: binding.taskRevision,
    owner: binding.owner,
    memberId: binding.memberId,
    leaseCreatedAt: binding.leaseCreatedAt,
    worktreePath: canonicalFsPath(wt),
    strategy,
    mainHead,
    worktreeHead: wtHead,
    scopesKey: JSON.stringify([...scopes].map(normalizeRelPath).sort()),
  });
  return {
    ...result,
    confirmation_id: confirmation.id,
    confirmation_expires_at: new Date(confirmation.expiresAt).toISOString(),
  };
}

/**
 * Squash merges create no ancestry link between the worktree HEAD and the workspace
 * HEAD, so the fail-closed GC (`git merge-base --is-ancestor`) can never prove the
 * checkout is merged and keeps it. The merge result names the manual step instead of
 * pretending cleanup is automatic (code review #7).
 */
const SQUASH_CLEANUP_HINT = "Squash 不保留祖先关系，自动清理会保留原工作树。确认主工作区已提交且原工作树不再使用后，请核实路径，再用 git worktree remove 手动移除。";

/**
 * R19 read-only verification of the main workspace after a Git timeout. It never
 * mutates anything: no retry, no rollback, no index or HEAD change. It only reads
 * the current HEAD (against the preflight `expectedMainHead`), the staged files,
 * the dirty files and whether a `MERGE_HEAD` / `SQUASH_MSG` state is present, so
 * the caller can tell a human exactly what to verify first.
 */
export interface WorktreeMergeStateVerification {
  readonly expected_main_head: string;
  readonly current_main_head: string | null;
  /** Null when HEAD could not be read, so probe failure is never mistaken for unchanged HEAD. */
  readonly main_head_changed: boolean | null;
  /** Null when `git diff --cached` failed or timed out. */
  readonly staged_files: string[] | null;
  /** Null when `git status --porcelain` failed or timed out. */
  readonly dirty_files: string[] | null;
  /** Null when the MERGE_HEAD path probe failed. */
  readonly merge_in_progress: boolean | null;
  /** Null when the SQUASH_MSG path probe failed. */
  readonly squash_msg_present: boolean | null;
  /** Names of read-only probes that failed or timed out; empty when every probe succeeded. */
  readonly probe_errors: string[];
}

export async function inspectWorktreeMergeState(
  root: string,
  expectedMainHead: string,
  timeoutMs: number = WORKTREE_PREFLIGHT_TIMEOUT_MS,
  git: WorktreeGitRunner = runSafeGit,
): Promise<WorktreeMergeStateVerification> {
  const expected = expectedMainHead.trim();
  const [headRes, stagedRes, dirtyRes, mergePathRes, squashPathRes] = await Promise.all([
    git(root, ["rev-parse", "HEAD"], timeoutMs),
    git(root, [
      "diff", "--cached", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "--",
    ], timeoutMs),
    git(root, [
      "status", "--porcelain", "--no-renames", "-z", "--untracked-files=normal", "--ignore-submodules=none",
    ], timeoutMs),
    git(root, ["rev-parse", "--git-path", "MERGE_HEAD"], timeoutMs),
    git(root, ["rev-parse", "--git-path", "SQUASH_MSG"], timeoutMs),
  ]);
  const probeErrors: string[] = [];
  const currentHead = headRes.ok ? headRes.stdout.trim() : "";
  const currentMainHead = OID.test(currentHead) ? currentHead : null;
  if (currentMainHead === null) probeErrors.push("head");

  let stagedFiles: string[] | null = null;
  if (stagedRes.ok) {
    stagedFiles = stagedRes.stdout.split("\0").filter(Boolean);
  } else {
    probeErrors.push("staged_files");
  }

  let dirtyFiles: string[] | null = null;
  if (dirtyRes.ok) {
    dirtyFiles = dirtyRes.stdout.split("\0").filter(Boolean).map((record) => record.slice(3));
  } else {
    probeErrors.push("dirty_files");
  }

  let mergeInProgress: boolean | null = null;
  const mergePath = mergePathRes.ok ? mergePathRes.stdout.trim() : "";
  if (mergePathRes.ok && mergePath !== "") {
    mergeInProgress = probeFileExists(path.resolve(root, mergePath));
    if (mergeInProgress === null) probeErrors.push("merge_head");
  } else {
    probeErrors.push("merge_head");
  }

  let squashMsgPresent: boolean | null = null;
  const squashPath = squashPathRes.ok ? squashPathRes.stdout.trim() : "";
  if (squashPathRes.ok && squashPath !== "") {
    squashMsgPresent = probeFileExists(path.resolve(root, squashPath));
    if (squashMsgPresent === null) probeErrors.push("squash_msg");
  } else {
    probeErrors.push("squash_msg");
  }

  return {
    expected_main_head: expected,
    current_main_head: currentMainHead,
    main_head_changed: currentMainHead !== null && expected !== "" ? currentMainHead !== expected : null,
    staged_files: stagedFiles,
    dirty_files: dirtyFiles,
    merge_in_progress: mergeInProgress,
    squash_msg_present: squashMsgPresent,
    probe_errors: probeErrors,
  };
}

/** Probe file existence without collapsing non-ENOENT filesystem errors into false. */
function probeFileExists(filePath: string): boolean | null {
  try {
    nodeFs.statSync(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return null;
  }
}

/** The one read-only verification message shown whenever Git timed out. */
const UNCERTAIN_MERGE_MESSAGE = "Git 操作超时，合入结果待核实：请先核实主工作区、暂存区与提交记录，切勿自动重试或强制回滚。";

/** Build the fail-closed `uncertain` details shared by the merge/commit timeouts. */
async function uncertainMergeDetails(
  root: string,
  expectedMainHead: string,
  stage: "merge" | "commit",
  git: WorktreeGitRunner,
): Promise<TeamError> {
  const verification = await inspectWorktreeMergeState(root, expectedMainHead, undefined, git);
  return new TeamError("TEAM_CONFLICT", UNCERTAIN_MERGE_MESSAGE, {
    outcome: "uncertain",
    message_i18n: uiI18n("backend.worktree.mergeTimeout"),
    timed_out: true,
    stage,
    no_auto_retry: true,
    no_force_rollback: true,
    verification,
  });
}

/**
 * Confirmed merge of a worktree commit into the main workspace.
 * Enforces explicit confirmation, runs preflight + write_scopes checks first,
 * and never deletes any Git branch.
 */
export async function mergeWorktreeIntoWorkspace(
  options: WorktreeMergeOptions,
): Promise<WorktreeMergeResult> {
  if (options.confirmed !== true) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "Merging a worktree requires explicit confirmed: true.", { message_i18n: uiI18n("backend.worktree.confirmationRequired") });
  }
  if (options.strategy !== "squash" && options.strategy !== "merge") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "strategy must be 'squash' or 'merge'.", { message_i18n: uiI18n("backend.worktree.invalidStrategy") });
  }

  // The confirmation store is process-local and the preflight is a read-then-write
  // pair, so the whole merge critical section is serialized across processes per
  // canonical repository. A second concurrent merge fails closed with
  // TEAM_CONFLICT details {worktree_lock: "busy"} instead of racing the main tree.
  const release = await acquireWorktreeMergeLock(options.workspaceRoot);
  try {
    return await mergeWorktreeUnderLock(options, path.resolve(options.workspaceRoot));
  } finally {
    await release();
  }
}

/** Body of a confirmed merge. The caller must hold the repository merge lock. */
async function mergeWorktreeUnderLock(
  options: WorktreeMergeOptions,
  root: string,
): Promise<WorktreeMergeResult> {
  const binding = options.task;
  let confirmation: WorktreeConfirmationRecord | undefined;
  if (binding !== undefined) {
    const bindingFailure = validateTaskBindingForRepo(binding, root);
    if (bindingFailure !== null) throw new TeamError("TEAM_INVALID_ARGUMENT", bindingFailure.message, { message_i18n: bindingFailure.message_i18n });
    const confirmationId = options.confirmationId?.trim() ?? "";
    if (confirmationId === "") {
      throw new TeamError(
        "TEAM_INVALID_ARGUMENT",
        "任务级 worktree 合入缺少 confirmation_id，请重新执行冲突预检后再次确认合入。",
        { message_i18n: uiI18n("backend.worktree.confirmationMissing"), confirmation: "missing" },
      );
    }
    const consumed = consumeWorktreeConfirmation(confirmationId);
    if (!consumed.ok) {
      throw new TeamError(
        "TEAM_CONFLICT",
        consumed.reason === "expired"
          ? "合入确认已过期，请重新执行冲突预检。"
          : "合入确认无效或已被使用，请重新执行冲突预检。",
        {
          confirmation: consumed.reason,
          message_i18n: consumed.reason === "expired"
            ? uiI18n("backend.worktree.confirmationExpired")
            : uiI18n("backend.worktree.confirmationInvalid"),
        },
      );
    }
    confirmation = consumed.record;
    const changed: string[] = [];
    if (confirmation.boardId !== binding.boardId) changed.push("board_id");
    if (confirmation.taskId !== binding.taskId) changed.push("task_id");
    if (confirmation.taskRevision !== binding.taskRevision) changed.push("task_revision");
    if (confirmation.owner !== binding.owner) changed.push("owner");
    if (confirmation.memberId !== binding.memberId) changed.push("member_id");
    if (confirmation.workspaceRoot !== canonicalFsPath(binding.workspaceRoot)) changed.push("workspace_root");
    if (confirmation.stateDir !== canonicalFsPath(path.resolve(binding.stateDir))) changed.push("state_dir");
    if (confirmation.leaseCreatedAt !== binding.leaseCreatedAt) changed.push("lease_generation");
    if (confirmation.worktreePath !== canonicalFsPath(path.resolve(options.worktreePath))) changed.push("worktree_path");
    if (confirmation.strategy !== options.strategy) changed.push("strategy");
    const scopesKey = JSON.stringify([...(options.writeScopes ?? [])].map(normalizeRelPath).sort());
    if (confirmation.scopesKey !== scopesKey) changed.push("write_scopes");
    if (changed.length > 0) {
      throw new TeamError(
        "TEAM_CONFLICT",
        "任务、工作树或合入策略在预检后已变化，请重新执行冲突预检。",
        { message_i18n: uiI18n("backend.worktree.confirmationChanged"), confirmation: "stale", changed },
      );
    }
  }

  const preflight = await checkWorktreeMergeConflicts({
    workspaceRoot: options.workspaceRoot,
    worktreePath: options.worktreePath,
    writeScopes: options.writeScopes,
    artifactBoardId: options.artifactBoardId,
    redact: options.redact,
  });

  const messageDetails = preflight.message_i18n === undefined ? {} : { message_i18n: preflight.message_i18n };
  if (!preflight.available || !preflight.ok) {
    throw new TeamError("TEAM_CONFLICT", preflight.message, messageDetails);
  }
  if (preflight.has_conflicts) {
    throw new TeamError("TEAM_CONFLICT", preflight.message, { ...messageDetails, conflict_files: preflight.conflict_files });
  }
  if (preflight.out_of_scope_files.length > 0) {
    throw new TeamError("TEAM_INVALID_WRITE_SCOPE", preflight.message, {
      ...messageDetails,
      out_of_scope_files: preflight.out_of_scope_files,
    });
  }
  if (preflight.can_merge !== true || !preflight.worktree_head) {
    throw new TeamError("TEAM_CONFLICT", preflight.message, messageDetails);
  }

  if (confirmation !== undefined
    && (preflight.main_head !== confirmation.mainHead || preflight.worktree_head !== confirmation.worktreeHead)) {
    throw new TeamError(
      "TEAM_CONFLICT",
      "主工作区或 Worktree 在预检后已变化，请重新执行冲突预检。",
      {
        message_i18n: uiI18n("backend.worktree.confirmationHeadChanged"),
        confirmation: "stale",
        changed: [
          ...(preflight.main_head !== confirmation.mainHead ? ["main_head"] : []),
          ...(preflight.worktree_head !== confirmation.worktreeHead ? ["worktree_head"] : []),
        ],
      },
    );
  }

  const displayPath = sanitizeText(path.resolve(options.worktreePath), options.redact);
  const gitRunner: WorktreeGitRunner = options.gitRunner ?? runSafeGit;
  const mergeArgs = options.strategy === "squash"
    ? ["merge", "--squash", preflight.worktree_head]
    : ["merge", "--no-edit", preflight.worktree_head];

  // Re-read both HEADs immediately before mutating the main worktree: the
  // internal preflight above is itself a read-then-write pair. Both entries get
  // this check, so the repository-level manual merge cannot race a commit either.
  {
    const worktreePath = path.resolve(options.worktreePath);
    const [rootHeadRes, wtHeadRes] = await Promise.all([
      gitRunner(root, ["rev-parse", "HEAD"], WORKTREE_PREFLIGHT_TIMEOUT_MS),
      gitRunner(worktreePath, ["rev-parse", "HEAD"], WORKTREE_PREFLIGHT_TIMEOUT_MS),
    ]);
    const currentMainHead = rootHeadRes.ok ? rootHeadRes.stdout.trim() : "";
    const currentWorktreeHead = wtHeadRes.ok ? wtHeadRes.stdout.trim() : "";
    if (currentMainHead !== preflight.main_head || currentWorktreeHead !== preflight.worktree_head) {
      throw new TeamError(
        "TEAM_CONFLICT",
        "主工作区或 Worktree 在预检后已被修改，请重新执行冲突预检。",
        {
          message_i18n: uiI18n("backend.worktree.preflightHeadModified"),
          ...(confirmation === undefined ? {} : { confirmation: "stale" }),
          changed: [
            ...(currentMainHead !== preflight.main_head ? ["main_head"] : []),
            ...(currentWorktreeHead !== preflight.worktree_head ? ["worktree_head"] : []),
          ],
        },
      );
    }
  }

  if (options.revalidate) {
    // P1-06/P2-16: the board acceptance and the runtime lease are re-read after
    // the frozen confirmation and HEAD checks, immediately before the mutation.
    await options.revalidate();
  }

  const mergeRes = await gitRunner(root, mergeArgs, WORKTREE_MERGE_TIMEOUT_MS);
  if (!mergeRes.ok) {
    if (mergeRes.timedOut) {
      // R19: never retry and never force a rollback. Only the main workspace is
      // read first, then the caller decides; the details carry that evidence.
      throw await uncertainMergeDetails(root, preflight.main_head ?? "", "merge", gitRunner);
    }
    throw new TeamError(
      "TEAM_CONFLICT",
      sanitizeText(mergeRes.stderr || mergeRes.stdout || "Git merge failed.", options.redact),
      {
        outcome: "failed", stage: "merge",
        ...(!mergeRes.stderr && !mergeRes.stdout ? { message_i18n: uiI18n("backend.worktree.gitMergeFailed") } : {}),
      },
    );
  }

  const squash = options.strategy === "squash";
  if (!squash) {
    // R19: exit 0 on `git merge --no-edit` does not alone prove a commit landed
    // (for example `branch.<name>.mergeOptions=--no-commit` exits 0 while leaving
    // MERGE_HEAD and the original HEAD). Verify ancestry and absence of an in-progress
    // merge read-only before reporting `committed`.
    const [verification, ancestorRes] = await Promise.all([
      inspectWorktreeMergeState(root, preflight.main_head ?? "", undefined, gitRunner),
      gitRunner(root, ["merge-base", "--is-ancestor", preflight.worktree_head, "HEAD"], WORKTREE_PREFLIGHT_TIMEOUT_MS),
    ]);
    if (!ancestorRes.ok || verification.merge_in_progress !== false || verification.current_main_head === null) {
      throw new TeamError(
        "TEAM_CONFLICT",
        "git merge 已退出，但只读核实未能确认目标提交已落入主分支历史（可能因 --no-commit 仅暂存或存在未完成合入），合入结果待核实：请先核实主工作区 HEAD、暂存区（git status）与 MERGE_HEAD，切勿自动重试或强制回滚。",
        {
          message_i18n: uiI18n("backend.worktree.mergeUnverified"),
          outcome: "uncertain",
          stage: "merge",
          no_auto_retry: true,
          no_force_rollback: true,
          worktree_head_merged: ancestorRes.ok,
          verification,
        },
      );
    }
    return {
      merged: true,
      strategy: options.strategy,
      outcome: "committed",
      committed: true,
      staged: false,
      changed_files: preflight.changed_files,
      message: `已通过 merge 合入 ${preflight.changed_files.length} 个文件的改动（保留原 worktree 提交记录与分支）。`,
      message_i18n: uiI18n("backend.worktree.merged", { count: preflight.changed_files.length }),
      manual_cleanup_required: false,
      worktree_path: displayPath,
    };
  }

  const requested = options.commitMessage?.trim();
  let commitFailed = false;
  let commitFailure = "";
  if (requested) {
    const commitRes = await gitRunner(root, ["commit", "-m", requested], WORKTREE_MERGE_TIMEOUT_MS);
    if (commitRes.ok) {
      return {
        merged: true,
        strategy: options.strategy,
        outcome: "committed",
        committed: true,
        staged: false,
        changed_files: preflight.changed_files,
        message: `已通过 squash 合入并提交 ${preflight.changed_files.length} 个文件的改动。` + SQUASH_CLEANUP_HINT,
        message_i18n: uiI18n("backend.worktree.squashCommitted", { count: preflight.changed_files.length }),
        manual_cleanup_required: squash,
        worktree_path: displayPath,
      };
    }
    if (commitRes.timedOut) {
      // The squash is already staged in the main workspace; a timed-out commit is
      // unverifiable, so retrying or resetting here could destroy real work.
      throw await uncertainMergeDetails(root, preflight.main_head ?? "", "commit", gitRunner);
    }
    commitFailed = true;
    commitFailure = sanitizeText(
      commitRes.stderr || commitRes.stdout || "git commit 失败。",
      options.redact,
    );
  }

  // R19: never pretend a failed commit was committed. The main workspace really
  // holds the squash only in its index, so report `staged` plus `commit_failed`.
  const stagedMessage = commitFailed
    ? `已将改动 squash 暂存到主工作区，但 git commit 失败，改动尚未提交：${commitFailure} 请检查 git status 后手动提交。`
    : "已将改动 squash 暂存到主工作区，尚未提交。请检查 git status 后提交。";
  return {
    merged: true,
    strategy: options.strategy,
    outcome: "staged",
    committed: false,
    staged: true,
    ...(commitFailed ? { commit_failed: true } : {}),
    changed_files: preflight.changed_files,
    message: stagedMessage + SQUASH_CLEANUP_HINT,
    message_i18n: commitFailed
      ? uiI18n("backend.worktree.squashCommitFailed", { detail: commitFailure })
      : uiI18n("backend.worktree.squashStaged"),
    manual_cleanup_required: squash,
    worktree_path: displayPath,
  };
}

/** The caller supplies its own constrained git runner; null is never a clean result. */
type CleanupGit = (cwd: string, args: readonly string[]) => Promise<string | null>;
type CleanupResult = { removed: boolean; warning?: string };
const HELD = "agent-team-owner-v1";
const RELEASED = "agent-team-released-v1";
const BUSY = [
  "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge",
  "rebase-apply", "sequencer", "locked", "index.lock", "HEAD.lock",
  HELD,
];

/** Resolve Git’s per-checkout private metadata, never a tracked file in the worktree. */
async function inspectCheckout(root: string, wt: string, git: CleanupGit) {
  const [repo, checkout] = await Promise.all([
    git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir", "HEAD"]),
    git(wt, ["rev-parse", "--absolute-git-dir", "HEAD"]),
  ]);
  const [common, mainHead, ...extraMain] = repo?.trimEnd().split(/\r?\n/u) ?? [];
  const [dir, head, ...extraWt] = checkout?.trimEnd().split(/\r?\n/u) ?? [];
  if (extraMain.length || extraWt.length || !common || !dir || !path.isAbsolute(common) || !path.isAbsolute(dir)
    || !mainHead || !head || !OID.test(mainHead) || !OID.test(head)
    || canonicalFsPath(path.dirname(dir)) !== canonicalFsPath(path.join(common, "worktrees"))) return null;
  return { dir, head, mainHead };
}

/** Sidecar manual entry: prove a registered, physically separate checkout and
 * distinguish it from a member lease (including retained or damaged receipts). */
export async function inspectSidecarCheckout(root: string, candidate: string) {
  if (!path.isAbsolute(candidate)) return null;
  try {
    const wt = nodeFs.realpathSync(path.resolve(candidate));
    if (!(await assertRegisteredLinkedWorktree(root, wt, WORKTREE_PREFLIGHT_TIMEOUT_MS)).ok) return null;
    const checkout = await inspectCheckout(root, wt, async (cwd, args) => {
      const result = await runSafeGit(cwd, args, WORKTREE_PREFLIGHT_TIMEOUT_MS);
      return result.ok ? result.stdout : null;
    });
    if (!checkout) return null;
    const entries = nodeFs.readdirSync(checkout.dir);
    const managed = entries.includes(HELD) || entries.includes(RELEASED)
      || (path.basename(wt) === "worktree" && path.basename(path.dirname(wt)).startsWith("agent-team-"));
    return { path: wt, managed, identity: receipt(root, wt, checkout.dir) };
  } catch {
    return null;
  }
}

function identity(directory: string): string {
  const stat = nodeFs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Not a real worktree directory");
  return `${stat.dev}:${stat.ino}`;
}

/** Bind the receipt both to real paths and the actual checkout/administrative directories. */
function receipt(root: string, wt: string, dir: string): string {
  if (canonicalFsPath(root) === canonicalFsPath(wt) || !nodeFs.lstatSync(path.join(wt, ".git")).isFile()) {
    throw new Error("Missing linked worktree");
  }
  return JSON.stringify({ workspace: canonicalFsPath(root), worktree: canonicalFsPath(wt),
    gitDir: canonicalFsPath(dir), worktreeId: identity(wt), gitDirId: identity(dir) });
}

function matchesFile(file: string, expected: string): boolean {
  const stat = nodeFs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected)
    && nodeFs.readFileSync(file, "utf8") === expected;
}

/** Reject attached HEAD, Git operations, held leases and missing/altered receipts. */
function releasedCheckout(root: string, wt: string, dir: string, head: string): boolean {
  const entries = new Set(nodeFs.readdirSync(dir));
  return !BUSY.some((name) => entries.has(name))
    && matchesFile(path.join(dir, RELEASED), receipt(root, wt, dir))
    && matchesFile(path.join(dir, "HEAD"), `${head}\n`);
}

/** Both explicit disposal and GC use this one fail-closed, non-forcing removal path. */
async function removeReleasedCheckout(
  root: string, wt: string, git: CleanupGit, dryRun: boolean, startingHead?: string,
): Promise<CleanupResult> {
  const keep = (reason: string): CleanupResult => ({ removed: false, warning: `worktree kept at ${wt} because ${reason}` });
  try {
    const info = await inspectCheckout(root, wt, git);
    if (!info || !releasedCheckout(root, wt, info.dir, info.head)) {
      return keep("its ownership or detached, idle state could not be verified");
    }
    const { dir, head, mainHead } = info;
    if (startingHead !== undefined && head !== startingHead) {
      return keep("its HEAD moved; inspect the commits before running worktree GC");
    }
    // Include ignored files (notably handoff artifacts) and override user status defaults.
    const [status, ancestry] = await Promise.all([
      git(wt, ["status", "--porcelain", "--ignored", "--untracked-files=normal", "--ignore-submodules=none"]),
      git(root, ["merge-base", "--is-ancestor", head, mainHead]),
    ]);
    if (status !== "") return keep("its status is unknown or it has uncommitted, untracked or ignored changes");
    if (ancestry === null) return keep("its HEAD is not known to be merged into the workspace");
    // A checkout or a main-branch reset during the queries invalidates the evidence.
    if ((await git(root, ["rev-parse", "HEAD"]))?.trim() !== mainHead || !releasedCheckout(root, wt, dir, head)) {
      return keep("the checkout changed during cleanup");
    }
    if (dryRun) return { removed: true };
    if (await git(root, ["worktree", "remove", wt]) === null || nodeFs.existsSync(wt)) {
      return keep("git worktree remove failed");
    }
    // The private temp wrapper contains only an empty hooks directory. Never recurse.
    const parent = path.dirname(wt);
    try {
      nodeFs.rmdirSync(path.join(parent, "hooks"));
      nodeFs.rmdirSync(parent);
    } catch { /* Other files belong to the user. */ }
    return { removed: true };
  } catch {
    return keep("its ownership, activity or Git state could not be verified");
  }
}

/**
 * Acquire a private lease just after worktree add. Only cleanup (called by the
 * runtime after the last borrower is idle) can release it. A crash, an old
 * checkout or missing metadata never constitutes evidence of inactivity.
 */
export async function registerMemberWorktree(root: string, wt: string, git: CleanupGit): Promise<() => Promise<CleanupResult>> {
  const info = await inspectCheckout(root, wt, git);
  if (!info) throw new Error("Cannot verify the new worktree registration");
  const binding = receipt(root, wt, info.dir);
  const held = path.join(info.dir, HELD);
  const released = path.join(info.dir, RELEASED);
  nodeFs.writeFileSync(held, binding, { flag: "wx", mode: 0o600 });
  return async () => {
    try {
      if (receipt(root, wt, info.dir) !== binding || !matchesFile(held, binding)) {
        throw new Error("Worktree identity changed");
      }
      nodeFs.renameSync(held, released);
    } catch {
      return { removed: false, warning: `worktree kept at ${wt} because its lease could not be released safely` };
    }
    return removeReleasedCheckout(root, wt, git, false, info.head);
  };
}

/**
 * Never prune the repository: missing worktrees cannot pass the status and
 * ancestry checks. Activity snapshots are advisory and do not contain paths.
 * Require a released lease even if the caller supplies an empty live set.
 */
export async function gcStaleWorktrees(options: WorktreeGcOptions): Promise<WorktreeGcResult> {
  const root = path.resolve(options.workspaceRoot);
  const list = await runSafeGit(root, ["worktree", "list", "--porcelain", "-z"], WORKTREE_PREFLIGHT_TIMEOUT_MS);
  if (!list.ok) {
    return {
      pruned: false, removed_paths: [], skipped_paths: [],
      message: sanitizeText(list.stderr || "当前工作区不是有效的 Git 仓库。", options.redact),
      ...(!list.stderr ? { message_i18n: uiI18n("backend.worktree.gcInvalidRepository") } : {}),
    };
  }
  const git: CleanupGit = async (cwd, args) => {
    const timeout = args[0] === "worktree" ? WORKTREE_MERGE_TIMEOUT_MS : WORKTREE_PREFLIGHT_TIMEOUT_MS;
    const result = await runSafeGit(cwd, args, timeout);
    return result.ok ? result.stdout : null;
  };
  const active = new Set((options.activeWorktreePaths ?? []).map(canonicalFsPath));
  const removed: string[] = [];
  const skipped: string[] = [];
  for (const entry of worktreeEntries(list.stdout)) {
    const { wt, fields } = entry;
    const key = canonicalFsPath(wt);
    if (key === canonicalFsPath(root)) continue;
    const stale = fields.some((field) => field.startsWith("prunable"));
    // Restrict even the probes to plausible plugin paths. A name alone grants nothing.
    if (!stale && !/agent-team-/iu.test(wt)) continue;
    if (stale || active.has(key) || !fields.includes("detached") || fields.some((f) => f.startsWith("locked"))
      || path.basename(wt) !== "worktree" || !path.basename(path.dirname(wt)).startsWith("agent-team-")) {
      skipped.push(wt);
      continue;
    }
    const result = await removeReleasedCheckout(root, wt, git, options.dryRun === true);
    (result.removed ? removed : skipped).push(wt);
  }
  return {
    pruned: options.dryRun !== true && removed.length > 0,
    removed_paths: removed,
    skipped_paths: skipped,
    message: removed.length > 0
      ? `${options.dryRun ? "可安全清理" : "已清理"} ${removed.length} 个 worktree（另有 ${skipped.length} 个保留）。`
      : "未发现可安全清理的过期 worktree。",
    message_i18n: removed.length === 0
      ? uiI18n("backend.worktree.gcNone")
      : options.dryRun
        ? uiI18n("backend.worktree.gcPreview", { removed: removed.length, skipped: skipped.length })
        : uiI18n("backend.worktree.gcRemoved", { removed: removed.length, skipped: skipped.length }),
  };
}

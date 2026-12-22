/**
 * Scoped, read-only Git attribution for one task (v0.4.0 M2).
 *
 * A reviewer only needs the diff of the files a task actually declared in
 * `write_scopes`; attributing a whole dirty workspace to one task would be both
 * wrong and a privacy problem. This module therefore:
 *
 *   - skips Git entirely for an unscoped task unless the caller opts into the
 *     workspace fallback, and says so explicitly in the result;
 *   - re-validates and sanitizes every scope (no `..`, no absolute or drive
 *     path, no protected `.agent-team` / `.git` / `.env*` path) even though the
 *     board already normalized it, so a tampered journal cannot widen the query;
 *   - runs only read-only Git commands with a 3 s timeout, an explicit argument
 *     vector (never a shell) and an environment scrubbed of every `GIT_*`
 *     variable, so an inherited hook, pager, external diff or config redirect
 *     cannot execute code or read another repository;
 *   - redacts credential shapes and caps review patches at 16 KiB. Only a UI
 *     request for one specific file gets a larger budget.
 *
 * The function never throws for a Git failure: "not a repository", "git is not
 * installed" and "the command timed out" are reported as data.
 */
import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { lstat } from "node:fs/promises";
import * as path from "node:path";

import { redactCredentialShapes } from "../external/config.js";
import type { TaskBoard } from "../task-board.js";
import { normalizeWriteScope } from "../task-view.js";
import { MAX_REVIEW_HISTORY, TeamError, type CompactTaskView } from "../types.js";
import type { UiTask } from "./contract.js";
import { uiI18n, type UiI18nDescriptor } from "./display-helpers.js";
import { conservativeRedact } from "./snapshot.js";

/** Upper bound of the task summary and review patch. */
export const TASK_DIFF_PATCH_MAX_BYTES = 16 * 1024;
export const TASK_DIFF_SINGLE_FILE_PATCH_MAX_BYTES = 64 * 1024;
/** Upper bound of the returned `diff --stat` block. */
export const TASK_DIFF_STAT_MAX_BYTES = 8 * 1024;
/** Per-command timeout of every Git probe. */
export const TASK_DIFF_TIMEOUT_MS = 3000;
/** Maximum number of status entries returned. */
export const TASK_DIFF_MAX_FILES = 200;

const MAX_SCOPE_CHARS = 256;
const MAX_SCOPES = 32;
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_PATH_CHARS = 300;

/** Global, read-only Git configuration: no pager, no external diff, no CRLF churn. */
const SAFE_GIT_ARGS: readonly string[] = Object.freeze([
  "-c", "core.fsmonitor=false",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "core.autocrlf=false",
  "-c", "core.quotepath=false",
  "-c", "color.ui=false",
  "-c", "core.hooksPath=",
]);

const UNSCOPED_MESSAGE = { message: "未声明 write_scopes，已跳过自动归因", message_i18n: uiI18n("backend.taskDiff.unscoped") } as const;
const NOT_A_REPOSITORY_MESSAGE = { message: "当前工作区不是 Git 仓库", message_i18n: uiI18n("backend.taskDiff.notRepository") } as const;
const ABORTED_MESSAGE = { message: "请求已取消，未读取 Git 差异", message_i18n: uiI18n("backend.taskDiff.aborted") } as const;
const FAILED_MESSAGE = { message: "读取 Git 差异失败（只读 Git 命令未能完成）", message_i18n: uiI18n("backend.taskDiff.failed") } as const;
const PARTIAL_MESSAGE = { message: "部分 Git 差异未能读取", message_i18n: uiI18n("backend.taskDiff.partial") } as const;

export interface TaskDiffFile {
  /** Repository-relative path, redacted and bounded. */
  path: string;
  /** Two-character porcelain status, trimmed (for example "M", "??", "MM"). */
  status: string;
}

export interface TaskDiffResult {
  task_id: string;
  file_path?: string;
  /** Only on a bound UI detail request, never the review prompt or board snapshot. */
  description?: string;
  evidence?: Pick<UiTask, "output" | "review_output" | "review_source" | "verify_cmd" | "verify_summary" | "review_history" | "artifact_paths">;
  /** Task revision at read time, so the UI can tell when a displayed diff has gone stale. */
  revision?: number;
  /** True when the diff was read from a member worktree instead of the main workspace. */
  worktree?: boolean;
  /** Absolute, redacted Git root the diff was read from (member worktree when live). */
  worktree_path?: string;
  /** True when the diff is limited to the task's declared write scopes. */
  scoped: boolean;
  skipped_unscoped?: boolean;
  /** Some declared scopes could not be included in the bounded summary query. */
  scopes_omitted?: boolean;
  /** More displayable status entries exist beyond the returned list. */
  files_omitted?: boolean;
  /** Git reported untracked directories as entries, not individual files. */
  directories_collapsed?: boolean;
  /** Status is usable but a summary stat/patch probe failed; retry without caching it. */
  partial?: boolean;
  message?: string;
  message_i18n?: UiI18nDescriptor;
  files: TaskDiffFile[];
  stat: string;
  /** True when the stat was cut at the byte cap. */
  stat_truncated?: boolean;
  patch: string;
  /** True when the patch was cut at the byte cap. */
  truncated: boolean;
  /** A capped summary joins index and worktree diffs; even earlier paths may recur. */
  split_patch?: boolean;
  available: boolean;
}

export interface TaskDiffOptions {
  taskId: string;
  /** UI detail only. Omit for summaries and review prompts. */
  file_path?: string;
  includeDescription?: boolean;
  /** Reads the whole workspace when the task declares no write scope. */
  includeWorkspaceFallback?: boolean;
  /**
   * Real working directory of the task owner (a linked worktree). When omitted the
   * main board workspace is read; a live worktree must win over that fallback so a
   * retried or isolated owner is not described by the main tree (review P1-07).
   */
  worktreePath?: string;
  /** UI: resolve from the very same task read as the revision and write scopes. */
  ownerWorktree?: (owner: string) => Promise<string | undefined>;
  signal?: AbortSignal;
  /** Caller redactor (configured credentials); shape redaction always runs. */
  redact?: (text: string) => string;
}

interface GitRun {
  ok: boolean;
  exitCode: number | null;
  aborted: boolean;
  stdout: string;
  stderr: string;
}

type Sanitize = (text: string) => string;

/** Scrubs every inherited `GIT_*` variable: they can redirect or execute code. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_/iu.test(key)) continue;
    environment[key] = value;
  }
  environment.GIT_OPTIONAL_LOCKS = "0";
  environment.GIT_NO_LAZY_FETCH = "1";
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_PAGER = "cat";
  environment.GIT_CONFIG_NOSYSTEM = "1";
  return environment;
}

function runGit(workspaceRoot: string, args: readonly string[], signal?: AbortSignal): Promise<GitRun> {
  return new Promise<GitRun>((resolve) => {
    let settled = false;
    const settle = (run: GitRun): void => {
      if (settled) return;
      settled = true;
      resolve(run);
    };
    try {
      execFile(
        "git",
        [...SAFE_GIT_ARGS, ...args],
        {
          cwd: workspaceRoot,
          env: gitEnvironment(),
          timeout: TASK_DIFF_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: MAX_GIT_OUTPUT_BYTES,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
          ...(signal === undefined ? {} : { signal }),
        },
        (error: ExecFileException | null, stdout: string, stderr: string) => {
          const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : null;
          const aborted = error !== null && (error as { name?: unknown }).name === "AbortError";
          settle({
            ok: error === null,
            exitCode,
            aborted,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
          });
        },
      );
    } catch {
      settle({ ok: false, exitCode: null, aborted: false, stdout: "", stderr: "" });
    }
  });
}

function cleanUtf8Cut(buffer: Buffer): Buffer {
  const length = buffer.length;
  if (length === 0) return buffer;
  for (let back = 1; back <= Math.min(4, length); back += 1) {
    const byte = buffer[length - back] as number;
    if ((byte & 0xc0) === 0x80) continue;
    const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return expected === back ? buffer : buffer.subarray(0, length - back);
  }
  return buffer.subarray(0, Math.max(0, length - 4));
}

function capText(text: string, limit: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= limit) return { text, truncated: false };
  return {
    text: cleanUtf8Cut(Buffer.from(text, "utf8").subarray(0, limit)).toString("utf8"),
    truncated: true,
  };
}

function makeSanitizer(redact?: (text: string) => string): Sanitize {
  return (text: string): string => {
    let output = text;
    if (redact !== undefined) {
      try {
        const redacted = redact(text);
        if (typeof redacted === "string") output = redacted;
      } catch {
        output = text;
      }
    }
    try {
      const shaped = redactCredentialShapes(output);
      return typeof shaped === "string" ? shaped : output;
    } catch {
      return output;
    }
  };
}

/**
 * Protected paths are never attributed to a task and never rendered: the team
 * state, the Git objects and local secrets stay invisible to the reviewer.
 */
function isProtectedPath(value: string): boolean {
  const normalized = value.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/^\/+/u, "");
  if (normalized.length === 0) return false;
  for (const segment of normalized.split("/")) {
    const lower = segment.toLowerCase();
    if (lower === ".git" || lower === ".agent-team") return true;
    if (lower.startsWith(".env")) return true;
  }
  return false;
}

/** Unlike a write scope, a detail request cannot use directory syntax. */
export function normalizeDiffFilePath(value: unknown): string {
  if (typeof value !== "string" || /[\\/]$/u.test(value) || /[\u2028\u2029\ud800-\udfff]/u.test(value)) {
    throw invalidFilePath();
  }
  let file: string;
  try {
    file = normalizeWriteScope(value);
  } catch {
    throw invalidFilePath();
  }
  if (file !== file.trim() || file.startsWith("~") || isProtectedPath(file)) throw invalidFilePath();
  return file;
}

function invalidFilePath(): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", "file_path must name a permitted relative file.", { field: "file_path", message_i18n: uiI18n("backend.taskDiff.invalidFile") });
}

/** Never follow a parent link while checking for a directory. Missing paths may be deletions. */
async function checkDiffFile(root: string, file: string): Promise<void> {
  const parts = file.split("/");
  let current = root;
  for (const [index, segment] of parts.entries()) {
    current = path.join(current, segment);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw invalidFilePath();
      return null;
    });
    if (entry === null) return;
    if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) throw invalidFilePath();
  }
}

/** Re-validates one declared scope; null means "never pass this to Git". */
function sanitizeScope(value: unknown): string | null {
  // Whitespace can distinguish two canonical scopes. Never probe a trimmed alias.
  if (typeof value !== "string" || value !== value.trim()) return null;
  let scope = value.replace(/\\/gu, "/");
  if (scope.startsWith("./")) scope = scope.slice(2);
  while (scope.endsWith("/")) scope = scope.slice(0, -1);
  if (scope.length === 0 || scope.length > MAX_SCOPE_CHARS) return null;
  if (scope.startsWith(":") || scope.startsWith("/") || scope.startsWith("~") || /^[A-Za-z]:/u.test(scope)) return null;
  for (const segment of scope.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
    if (/[\u0000-\u001f\u007f]/u.test(segment)) return null;
  }
  return isProtectedPath(scope) ? null : scope;
}

function sanitizeScopes(values: readonly string[]) {
  const scopes: string[] = [];
  const seen = new Set<string>();
  let omitted = false;
  for (const value of values) {
    const scope = sanitizeScope(value);
    if (scope === null) { omitted = true; continue; }
    if (seen.has(scope)) continue;
    if (scopes.length >= MAX_SCOPES) { omitted = true; break; }
    seen.add(scope);
    scopes.push(scope);
  }
  return { scopes, omitted };
}

function sanitizeDisplayPath(value: string, sanitize: Sanitize): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  if (trimmed.length > MAX_PATH_CHARS) return null;
  if (isProtectedPath(trimmed)) return null;
  const redacted = sanitize(trimmed);
  return redacted.length === 0 ? null : redacted;
}

/** Git may quote an unusual path; JSON-style unquoting is close to its C quoting. */
function unquoteGitPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !trimmed.startsWith("\"") || !trimmed.endsWith("\"")) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
  } catch {
    return trimmed.slice(1, -1);
  }
}

function parsePorcelain(stdout: string, sanitize: Sanitize) {
  const result: Pick<TaskDiffResult, "files" | "files_omitted" | "directories_collapsed"> = { files: [] };
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length < 3) continue;
    const status = line.slice(0, 2).trim();
    let path = line.slice(3).trim();
    if (status.includes("R") || status.includes("C")) {
      const arrow = path.lastIndexOf(" -> ");
      if (arrow >= 0) path = path.slice(arrow + 4);
    }
    const unquoted = unquoteGitPath(path);
    const sanitized = sanitizeDisplayPath(unquoted, sanitize);
    if (sanitized === null) continue;
    // Exactly 200 rows is complete. Only another visible row proves overflow.
    if (result.files.length >= TASK_DIFF_MAX_FILES) { result.files_omitted = true; break; }
    if (status === "??" && unquoted.endsWith("/")) result.directories_collapsed = true;
    result.files.push({ path: sanitized, status: status.slice(0, 2) });
  }
  return result;
}

function filterStat(stdout: string, sanitize: Sanitize): Pick<TaskDiffResult, "stat" | "stat_truncated"> {
  const lines: string[] = [];
  let bytes = 0;
  for (const line of stdout.split(/\r?\n/u)) {
    const marker = line.lastIndexOf(" | ");
    if (marker > 0) {
      const candidate = line.slice(0, marker).trim();
      if (isProtectedPath(unquoteGitPath(candidate))) continue;
    }
    const redacted = sanitize(line);
    const size = Buffer.byteLength(redacted, "utf8") + 1;
    if (bytes + size > TASK_DIFF_STAT_MAX_BYTES) {
      lines.push("… (stat 已截断)");
      return { stat: lines.join("\n"), stat_truncated: true };
    }
    lines.push(redacted);
    bytes += size;
  }
  return { stat: lines.join("\n").trimEnd() };
}

/** Drops whole `diff --git` blocks whose target is a protected path. */
function filterPatch(stdout: string, sanitize: Sanitize): string {
  const blocks: string[] = [];
  let buffer: string[] = [];
  const flushBlock = (): void => {
    if (buffer.length === 0) return;
    const header = buffer[0] ?? "";
    const match = /^diff --git ("?a\/[^"\r\n]+"?|a\/.+?) ("?b\/[^"\r\n]+"?|b\/.+)$/u.exec(header);
    // Fail closed on unrecognized headers so protected or ambiguous diffs never slip through.
    if (match === null) {
      buffer = [];
      return;
    }
    const rawSrc = unquoteGitPath(match[1] ?? "").replace(/^a\//u, "");
    const rawDst = unquoteGitPath(match[2] ?? "").replace(/^b\//u, "");
    if (!isProtectedPath(rawSrc) && !isProtectedPath(rawDst)) {
      blocks.push(buffer.join("\n"));
    }
    buffer = [];
  };
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      flushBlock();
      buffer.push(line);
      continue;
    }
    // Lines before the first header are Git chatter, not diff content.
    if (buffer.length === 0) continue;
    buffer.push(line);
  }
  flushBlock();
  return sanitize(blocks.join("\n")).trimEnd();
}

function emptyResult(taskId: string, scoped: boolean, message: Pick<TaskDiffResult, "message" | "message_i18n">): TaskDiffResult {
  return {
    task_id: taskId,
    scoped,
    ...message,
    files: [],
    stat: "",
    patch: "",
    truncated: false,
    available: false,
  };
}

/** The requested live worktree wins; otherwise fall back to the board workspace. */
function resolveDiffRoot(board: TaskBoard, requested?: string): { root: string; worktree: boolean } {
  const trimmed = typeof requested === "string" ? requested.trim() : "";
  return trimmed.length > 0
    ? { root: path.resolve(trimmed), worktree: true }
    : { root: board.workspaceRoot, worktree: false };
}

/** Keep detail fields at least as private as the corresponding snapshot preview. */
function redactDetail(value: string, redact?: Sanitize): string {
  return conservativeRedact(redactCredentialShapes(redact ? redact(value) : value));
}

/** Redact before bounding so a cut cannot hide part of a credential from the matcher. */
function taskEvidence(task: CompactTaskView, redact?: Sanitize): TaskDiffResult["evidence"] {
  const text = (value: string, limit = 64 * 1024): string =>
    capText(redactDetail(value, redact), limit).text;
  const output = task.author_output ?? (task.output !== task.verify_summary ? task.output : undefined);
  return {
    ...(output && { output: text(output) }),
    ...(task.review_output && { review_output: text(task.review_output) }),
    ...(task.review_source && { review_source: task.review_source }),
    ...(task.verify_cmd && { verify_cmd: text(task.verify_cmd) }),
    ...(task.artifact_paths?.length && { artifact_paths: task.artifact_paths.map(value => text(value)) }),
    ...(task.verify_summary && { verify_summary: text(task.verify_summary) }),
    ...(task.review_history?.length && {
      review_history: task.review_history.slice(-MAX_REVIEW_HISTORY).map(entry => ({
        round: entry.round, status: text(entry.status, 128), verdict: text(entry.verdict, 128), at: text(entry.at, 128),
        ...(entry.source && { source: entry.source }),
        ...(entry.model && { model: text(entry.model, 512) }),
        ...(entry.text && { text: text(entry.text) }),
      })),
    }),
  };
}

/**
 * Reads the Git status and diff that belong to one task.
 *
 * An unscoped task without `includeWorkspaceFallback` returns
 * `skipped_unscoped: true` and `available: true` without starting Git at all:
 * "we chose not to attribute" and "Git is unusable" must stay distinguishable.
 */
export async function getScopedTaskDiff(
  board: TaskBoard,
  options: TaskDiffOptions,
): Promise<TaskDiffResult> {
  const file = options.file_path === undefined ? undefined : normalizeDiffFilePath(options.file_path);
  const includeBody = file === undefined && options.includeDescription === true;
  const task = await board.getTask({ taskId: options.taskId, ...(includeBody && { includeReviewText: true }) });
  const declaredScopes = Array.isArray(task.write_scopes) ? task.write_scopes : [];
  const ownerRoot = task.owner ? await options.ownerWorktree?.(task.owner) : undefined;
  const resolvedRoot = resolveDiffRoot(board, ownerRoot ?? options.worktreePath);
  // The summary pathspec budget never limits single-file authorization.
  const summary = file === undefined ? sanitizeScopes(declaredScopes) : undefined;
  const result = await readDiff(resolvedRoot.root, task.id, declaredScopes, options, file, summary?.scopes ?? []);
  if (summary?.omitted) result.scopes_omitted = true;
  if (file !== undefined) result.file_path = makeSanitizer(options.redact)(file);
  result.revision = task.revision;
  result.worktree = resolvedRoot.worktree;
  if (resolvedRoot.worktree) {
    try {
      result.worktree_path = redactDetail(resolvedRoot.root, options.redact);
    } catch { /* Omit the path if configured redaction fails. */ }
  }
  if (includeBody && !options.signal?.aborted) {
    // Redact the entire bounded task body before display, even on a non-Git board.
    // If a configured redactor fails, never fall back to the raw description.
    try {
      if (task.description) {
        result.description = redactDetail(task.description, options.redact);
      }
      result.evidence = taskEvidence(task, options.redact);
    } catch { /* The scoped diff is still useful without the body. */ }
  }
  return result;
}

async function readDiff(
  gitRoot: string, taskId: string, declaredScopes: readonly string[], options: TaskDiffOptions,
  file: string | undefined, scopes: readonly string[],
): Promise<TaskDiffResult> {
  // Only aggregate probes put scopes on the command line. For a validated file,
  // compare all canonical board scopes exactly, without trimming or a 32-item cut.
  const includeFallback = options.includeWorkspaceFallback === true;
  const scoped = file === undefined ? scopes.length > 0
    : declaredScopes.some(scope => typeof scope === "string" && (file === scope || file.startsWith(`${scope}/`)));
  if (file !== undefined && declaredScopes.length > 0 && !includeFallback && !scoped) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "file_path is outside write_scopes.", { field: "file_path", message_i18n: uiI18n("backend.taskDiff.outsideScope") });
  }

  if (!scoped && !includeFallback) {
    if (declaredScopes.length > 0) {
      // The task declared scopes but every one was unsafe or protected.
      return {
        task_id: taskId,
        scoped: false,
        message: "write_scopes 均被安全策略过滤，已跳过自动归因",
        message_i18n: uiI18n("backend.taskDiff.filtered"),
        files: [],
        stat: "",
        patch: "",
        truncated: false,
        available: true,
      };
    }
    return {
      task_id: taskId,
      scoped: false,
      skipped_unscoped: true,
      ...UNSCOPED_MESSAGE,
      files: [],
      stat: "",
      patch: "",
      truncated: false,
      available: true,
    };
  }
  if (options.signal?.aborted === true) return emptyResult(taskId, scoped, ABORTED_MESSAGE);

  const sanitize = makeSanitizer(options.redact);
  if (file !== undefined) await checkDiffFile(gitRoot, file);
  // Even a literal Git pathspec includes descendants (including deleted ones).
  // Exclude the directory form explicitly on every probe, independent of lstat.
  const gitOptions = file === undefined ? ["--literal-pathspecs"] : [];
  const pathspec = file === undefined ? ["--", ...scopes]
    : ["--", `:(literal)${file}`, `:(exclude,literal)${file}/`];

  // The probes are independent; interpret their results in the original order.
  const [repository, status, head] = await Promise.all([
    runGit(gitRoot, ["rev-parse", "--is-inside-work-tree"], options.signal),
    runGit(
      gitRoot,
      [...gitOptions, "status", "--porcelain", file === undefined ? "--untracked-files=normal" : "--untracked-files=all", ...pathspec],
      options.signal,
    ),
    runGit(gitRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], options.signal),
  ]);
  if (!repository.ok || repository.stdout.trim() !== "true") {
    if (repository.aborted) return emptyResult(taskId, scoped, ABORTED_MESSAGE);
    return emptyResult(taskId, scoped, NOT_A_REPOSITORY_MESSAGE);
  }
  if (status.aborted) return emptyResult(taskId, scoped, ABORTED_MESSAGE);
  if (!status.ok) return emptyResult(taskId, scoped, FAILED_MESSAGE);
  if (head.aborted) return emptyResult(taskId, scoped, ABORTED_MESSAGE);
  if (!head.ok && head.exitCode !== 1) return emptyResult(taskId, scoped, FAILED_MESSAGE);

  // One diff against HEAD includes both the index and working tree, without
  // showing intermediate edits twice. Only an unborn branch needs two diffs.
  const baselines = head.ok ? [["HEAD"]] : [["--cached"], []];
  const diff = (mode: "--stat" | "--patch") => Promise.all(baselines.map((base) => runGit(
    gitRoot,
    [...gitOptions, "diff", ...base, mode, "--no-ext-diff", "--no-textconv", "--no-color", ...pathspec],
    options.signal,
  )));

  const [stats, patches] = await Promise.all([diff("--stat"), diff("--patch")]);
  if (stats.some((run) => run.aborted)) return emptyResult(taskId, scoped, ABORTED_MESSAGE);
  const statOk = stats.every((run) => run.ok);
  const stat = statOk ? filterStat(stats.map((run) => run.stdout).join(""), sanitize) : { stat: "" };
  // A failed stat formerly skipped the patch probe; ignore its outcome then.
  if (statOk && patches.some((run) => run.aborted)) return emptyResult(taskId, scoped, ABORTED_MESSAGE);
  const incomplete = !statOk || patches.some((run) => !run.ok);
  if (incomplete && file !== undefined) return emptyResult(taskId, scoped, {
    message: "单文件 Git 差异读取失败，请重试", message_i18n: uiI18n("backend.taskDiff.singleFileFailed"),
  });
  const { text: patch, truncated } = capText(
    incomplete ? "" : filterPatch(patches.map((run) => run.stdout).join(""), sanitize),
    file === undefined ? TASK_DIFF_PATCH_MAX_BYTES : TASK_DIFF_SINGLE_FILE_PATCH_MAX_BYTES,
  );

  const result: TaskDiffResult = {
    task_id: taskId,
    scoped,
    ...parsePorcelain(status.stdout, sanitize),
    ...stat,
    patch,
    truncated,
    available: true,
  };
  if (file === undefined && truncated && !head.ok) result.split_patch = true;
  if (incomplete) {
    result.partial = true;
    Object.assign(result, PARTIAL_MESSAGE);
  }
  return result;
}

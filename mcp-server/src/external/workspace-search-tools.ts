/**
 * Read-only discovery tools for external team members (SPEC Phase 3.3, items 1-5).
 *
 * These five tools let one external agent look around a workspace without the
 * high-privilege run_command:
 *
 *   - list_dir     lists one directory; "*" lists the workspace root.
 *   - grep_search  searches file contents by keyword or regular expression.
 *   - find_files   finds files by a small glob ("*", "*", "?", "[...]", "{a,b}").
 *   - git_status   returns `git status --short --branch`, read-only.
 *   - git_diff     returns `git diff` for the workspace or one path, read-only.
 *
 * Security model (all of it enforced here, never by the model):
 * - Every path is workspace-relative and every existing component is checked with
 *   lstat; symbolic links are refused, so a link cannot move a read outside the
 *   workspace, and the real path must stay inside the workspace root.
 * - ".agent-team", ".git", ".svn", ".hg", ".ssh", credential files and the
 *   configured protected prefixes are refused or skipped everywhere, and the
 *   configured redactor is applied to everything that reaches the model, git output
 *   included.
 * - list_dir, find_files and grep_search skip protected paths instead of failing,
 *   so one protected entry cannot break an inspection of its parent directory.
 * - Only regular files are read; binary and oversized files are skipped or
 *   refused before they are opened.
 * - grep_search runs the caller-provided regular expression inside one worker
 *   thread per call with a per-file hard deadline and an explicit size limit, so a
 *   catastrophic backtracking pattern cannot stall the agent. A literal keyword
 *   is scanned in-process with a plain substring match and never compiles a pattern.
 * - git_status and git_diff run local Git builtins without a shell or inherited
 *   credentials. Hooks, fsmonitor, external diffs, and remote protocols are
 *   disabled; repositories declaring external drivers are refused before Git
 *   reads changes. A diff requests only exact, allowed paths.
 *
 * The factory is side-effect free: options are validated and nothing on disk is
 * touched until a tool actually executes.
 */
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcess } from "node:child_process";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

import { TeamError, type TeamErrorCode } from "../types.js";
import { redactValue, WORKSPACE_TOOL_NAMES, type Redactor, type WorkspaceToolName } from "./config.js";

import type { WorkspaceToolsOptions } from "./workspace-tools.js";

export type { WorkspaceToolsOptions, WorkspaceWriteScopeGuard } from "./workspace-tools.js";

/** Largest accepted workspace-relative path, in characters. */
export const MAX_PATH_LENGTH = 4096;
/** Largest text payload returned by list_dir, grep_search or find_files, in bytes. */
export const MAX_RESULT_BYTES = 128 * 1024;
/** Largest registry entry block returned by grep_search, in bytes. */
export const MAX_GREP_ENTRY_BYTES = 8 * 1024;
/** Largest single file grep_search will read, in bytes. */
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
/** Largest file find_files can see, in bytes; bigger files are neither read nor listed by size. */
export const MAX_SCAN_FILE_BYTES = 8 * 1024 * 1024;
/** Largest number of file system entries visited by one call. */
export const MAX_VISITED_ENTRIES = 4000;
/** Largest number of entries one call returns. */
export const MAX_RESULT_ENTRIES = 200;
/** Default number of entries one call returns. */
export const DEFAULT_RESULT_ENTRIES = 100;
/** Largest number of directories list_dir reads. */
export const MAX_DIR_LISTING_ENTRIES = 1000;
/** Largest pattern accepted by grep_search, in characters. */
export const MAX_PATTERN_LENGTH = 256;
/** Largest glob accepted by find_files, in characters. */
export const MAX_GLOB_LENGTH = 512;
/** Hard deadline of one regular-expression match, in milliseconds. */
export const GREP_MATCH_TIMEOUT_MS = 200;
/** Hard deadline of one git invocation, in milliseconds. */
export const MAX_GIT_TIMEOUT_MS = 30_000;
/** Default deadline of one git invocation, in milliseconds. */
export const DEFAULT_GIT_TIMEOUT_MS = 10_000;
/** Largest captured output of one git invocation, in bytes. */
export const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
/** Most changed files one git_diff call lists and shows. */
const MAX_DIFF_PATHS = 1_000;
/** Largest quoted pathspec git_diff hands to git, in bytes. */
const MAX_PATHSPEC_BYTES = 4 * 1024;
/** Aggregate pathspec budget, below the Windows command-line limit. */
const MAX_DIFF_PATHSPEC_BYTES = 12 * 1024;
/** Default largest diff payload, in bytes. */
export const DEFAULT_DIFF_BYTES = 64 * 1024;
/** Smallest diff payload a caller may request, in bytes. */
export const MIN_DIFF_BYTES = 256;
/** Appended to any text that hit a size limit. */
export const TRUNCATION_MARKER = "\n[truncated]";

/** Directory names that hold state, history or version control data. */
export const PROTECTED_SEGMENTS: readonly string[] = [".agent-team", ".git", ".svn", ".hg", ".ssh"];

/** File names that conventionally carry credentials or model configuration. */
export const PROTECTED_FILE_PATTERN =
  /^(?:\.env(?:\..*)?|.*\.env|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.keystore|.*\.jks|.*\.ppk|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.npmrc|.*\.netrc|_netrc|.*\.pypirc|.*\.git-credentials|.*\.htpasswd|credentials|credentials\.json|secrets\.json|secrets\.ya?ml)$/iu;

/**
 * Directory names skipped while walking descendants, not explicit search roots.
 * The protected-path checks still apply to both.
 */
export const SKIPPED_DIRECTORY_NAMES: readonly string[] = ["node_modules", "dist", "build", ".next", "target", ".venv", "coverage"];

/** Nested worktrees live under .agent-team/worktrees; they are never traversed twice. */
const WORKTREES_SEGMENT = "worktrees";

/** Environment variables a git child process may inherit, matched case-insensitively. */
const GIT_SAFE_ENV_KEYS: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
];

/** Environment variables that look like secrets and are never inherited. */
const SENSITIVE_ENV_PATTERN = /(?:KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|SIGNATURE)/iu;

const GIT_NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/** Fixed config overrides for Git features that can run helpers or update metadata. */
const GIT_CONFIG: readonly string[] = Object.freeze([
  "core.hooksPath=" + GIT_NULL_DEVICE,
  "core.fsmonitor=false",
  "core.attributesFile=" + GIT_NULL_DEVICE,
  "core.quotePath=true",
  "core.ignoreCase=false",
  "core.precomposeUnicode=false",
  "core.untrackedCache=false",
  "status.aheadBehind=true",
  "diff.external=",
  "diff.orderFile=" + GIT_NULL_DEVICE,
  "color.ui=false",
  "protocol.allow=never",
  "gc.auto=0",
  "maintenance.auto=false",
]);

/** Programs that would re-introduce shell evaluation and are refused outright. */
const SHELL_PROGRAMS: readonly string[] = [
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "busybox",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
];
const WINDOWS = process.platform === "win32";
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const UNSAFE_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/u;
const PROGRAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const WINDOWS_SHIM_PATTERN = /\.(?:cmd|bat)$/iu;
const LINE_BREAK = /\r\n|\n|\r/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
/** Details of a successful list_dir call. */
export interface ListDirDetails {
  path: string;
  entries_returned: number;
  total_entries: number;
  directories: number;
  files: number;
  skipped: number;
  truncated: boolean;
}

/** One line of grep_search or one line of a git diff. */
export interface TextMatch {
  line: number;
  text: string;
}

/** Details of a successful grep_search call. */
export interface GrepSearchDetails {
  pattern: string;
  regex: boolean;
  files_searched: number;
  files_matched: number;
  matches: number;
  hits: number;
  skipped_binary: number;
  skipped_large: number;
  skipped_unreadable: number;
  skipped_linked: number;
  truncated: boolean;
}

/** Details of a successful find_files call. */
export interface FindFilesDetails {
  pattern: string;
  files_returned: number;
  total_files: number;
  files_visited: number;
  truncated: boolean;
}

/** Details of a successful git_status call. */
export interface GitStatusDetails {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: number;
  staged: number;
  unstaged: number;
  untracked: number;
  truncated: boolean;
}

/** Details of a successful git_diff call. */
export interface GitDiffDetails {
  path: string | null;
  staged: boolean;
  max_bytes: number;
  files_changed: number;
  insertions: number;
  deletions: number;
  bytes: number;
  truncated: boolean;
}

/** Details of a refused or failed tool call. */
export interface WorkspaceToolFailure {
  error: {
    code: TeamErrorCode;
    message: string;
    [key: string]: unknown;
  };
}

/** One visible entry of one directory. */
interface DirectoryEntryInfo {
  /** File name, without any directory part. */
  readonly name: string;
  /** Workspace-relative path of the entry, with forward slashes. */
  readonly relative: string;
  /** File, directory, symbolic link or anything else. */
  readonly kind: "file" | "dir" | "other";
  /** Only single-link regular files may be listed by name. */
  readonly linked: boolean;
  /** True when the entry is protected and therefore not readable. */
  readonly protected: boolean;
}

/** One caller pattern, compiled once per grep_search call. */
interface CompiledPattern {
  /** The pattern as given by the caller. */
  readonly pattern: string;
  /** True when the pattern is a regular expression rather than a keyword. */
  readonly regex: boolean;
  /** Regular expression source, or null for a keyword. */
  readonly source: string | null;
  /** Regular expression flags, or an empty string for a keyword. */
  readonly flags: string;
  /** True when a keyword is matched with exact case. */
  readonly caseSensitive: boolean;
}

/** Options accepted by createWorkspaceSearchTools; reuses the legacy options shape. */
type CreateSearchToolsOptions = WorkspaceToolsOptions;

/** The details union the discovery tools report. */
export type WorkspaceSearchToolDetails =
  | ListDirDetails
  | GrepSearchDetails
  | FindFilesDetails
  | GitStatusDetails
  | GitDiffDetails
  | WorkspaceToolFailure;

/** One mounted discovery tool. */
export type WorkspaceSearchTool = AgentTool<object, WorkspaceSearchToolDetails>;

/** The five tool names this module mounts (SPEC Phase 3.3, items 1-5). */
export const WORKSPACE_SEARCH_TOOL_NAMES: readonly WorkspaceToolName[] = Object.freeze([
  "list_dir",
  "grep_search",
  "find_files",
  "git_status",
  "git_diff",
] as WorkspaceToolName[]);

const KNOWN_OPTION_KEYS: readonly string[] = [
  "workspaceRoot",
  "allowedTools",
  "redact",
  "protectedPaths",
  "commandTimeoutMs",
  "env",
  "writeScopeGuard",
];

/** True when a real path is the workspace root itself or sits below it. */
function isInsideWorkspace(rootReal: string, candidate: string): boolean {
  const relative = path.relative(rootReal, candidate);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(".." + path.sep)) return false;
  return !path.isAbsolute(relative);
}
interface WorkspaceContext {
  readonly workspaceRoot: string;
  readonly redact: Redactor;
  readonly protectedPaths: readonly string[];
  readonly gitTimeoutMs: number;
  readonly baseEnv: NodeJS.ProcessEnv;
  rootReal: string | null;
}

interface ResolvedWorkspacePath {
  absolute: string;
  relative: string;
  exists: boolean;
  stats: nodeFs.Stats | null;
}

/** Builds one TeamError with a stable code and machine-readable details. */
function workspaceError(
  code: TeamErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): TeamError {
  return new TeamError(code, message, details);
}

/**
 * Splits one caller-supplied path into safe segments. Absolute paths, parent
 * traversal, Windows device names, alternate data streams and characters that are
 * invalid on a portable file system are rejected here, before any file system call.
 * "*" and an empty string both mean the workspace root.
 */
function validateWorkspaceRelativePath(requested: unknown): string[] {
  if (typeof requested !== "string") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must be a string", { field: "path" });
  }
  if (requested.length > MAX_PATH_LENGTH) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path is longer than " + MAX_PATH_LENGTH + " characters", {
      field: "path",
      length: requested.length,
    });
  }
  if (CONTROL_CHARACTER.test(requested)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path contains a control character", { field: "path" });
  }
  if (
    path.isAbsolute(requested) ||
    /^[A-Za-z]:/u.test(requested) ||
    requested.startsWith("\\\\") ||
    requested.startsWith("//")
  ) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must be relative to the workspace root", {
      field: "path",
      path: requested,
    });
  }
  const segments: string[] = [];
  for (const rawSegment of requested.split(/[\\/]+/u)) {
    if (rawSegment.length === 0 || rawSegment === ".") continue;
    if (rawSegment === "..") {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path must not contain a parent segment (\"..\")", {
        field: "path",
        path: requested,
      });
    }
    if (UNSAFE_SEGMENT_CHARS.test(rawSegment)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "path contains a character that is not allowed in a portable file name",
        { field: "path", path: requested },
      );
    }
    if (/[. ]$/u.test(rawSegment)) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path segment must not end with a dot or a space", {
        field: "path",
        path: requested,
        segment: rawSegment,
      });
    }
    if (WINDOWS_RESERVED_NAME.test(rawSegment)) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path uses a reserved device name", {
        field: "path",
        path: requested,
        segment: rawSegment,
      });
    }
    segments.push(rawSegment);
  }
  return segments;
}

/** True when one path segment names state, version control or a credential file. */
function isProtectedSegment(segment: string): boolean {
  const lowered = segment.toLowerCase();
  return PROTECTED_SEGMENTS.includes(lowered) || PROTECTED_FILE_PATTERN.test(segment);
}

/** True when the relative path (forward slashes) is inside a configured protected prefix. */
function isProtectedByOptions(context: WorkspaceContext, relative: string): boolean {
  const lowered = relative.toLowerCase();
  for (const prefix of context.protectedPaths) {
    if (lowered === prefix || lowered.startsWith(prefix + "/")) return true;
  }
  return false;
}

/** True when any segment of the relative path is protected. */
function relativePathIsProtected(context: WorkspaceContext, relative: string): boolean {
  for (const segment of relative.split("/")) {
    if (segment.length > 0 && isProtectedSegment(segment)) return true;
  }
  return isProtectedByOptions(context, relative);
}

/** Refuses state, version control, credential and explicitly protected paths. */
function assertPathAllowed(context: WorkspaceContext, segments: readonly string[]): void {
  const relative = segments.join("/");
  for (const segment of segments) {
    if (PROTECTED_SEGMENTS.includes(segment.toLowerCase())) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" is inside the protected \"" + segment + "\" area",
        { path: relative, reason: "protected-directory" },
      );
    }
    if (PROTECTED_FILE_PATTERN.test(segment)) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" is a protected credential or configuration file",
        { path: relative, reason: "protected-file" },
      );
    }
  }
  if (isProtectedByOptions(context, relative)) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "\"" + relative + "\" is inside a protected workspace path",
      { path: relative, reason: "protected-path" },
    );
  }
}
/**
 * Resolves one caller-supplied path inside the workspace.
 *
 * Every existing component is checked with lstat: symbolic links are refused, so a
 * link can never move a read outside the workspace. A missing leaf is accepted only
 * when the caller allows it (list_dir) and is reported back; an existing leaf must
 * satisfy the expected type otherwise. The real path of the deepest existing
 * component must stay inside the workspace root.
 */
function resolveWorkspacePath(
  context: WorkspaceContext,
  requested: unknown,
  expectation: "file" | "directory" | "any",
  allowMissing: boolean,
): ResolvedWorkspacePath {
  const rootReal = workspaceRootReal(context);
  const segments = validateWorkspaceRelativePath(requested);
  const relative = segments.join("/");
  assertPathAllowed(context, segments);
  let absolute = rootReal;
  let existing = rootReal;
  let missing = false;
  let stats: nodeFs.Stats | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    const candidate = path.join(absolute, segment);
    if (missing) {
      absolute = candidate;
      continue;
    }
    let entryStats: nodeFs.Stats;
    try {
      entryStats = nodeFs.lstatSync(candidate);
    } catch (error) {
      if (!isNotFoundError(error)) throw mapFsError(error, "inspect", relative);
      missing = true;
      absolute = candidate;
      continue;
    }
    const component = segments.slice(0, index + 1).join("/");
    if (entryStats.isSymbolicLink()) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" passes through a symbolic link; links are not followed",
        { path: relative, reason: "symbolic-link", component },
      );
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf && expectation === "file" && !entryStats.isFile()) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" is not a regular file", {
        path: relative,
        reason: "not-a-regular-file",
      });
    }
    if (isLeaf && expectation === "directory" && !entryStats.isDirectory()) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" is not a directory", {
        path: relative,
        reason: "not-a-directory",
      });
    }
    if (isLeaf && expectation === "any" && !entryStats.isFile() && !entryStats.isDirectory()) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" is not a file or a directory", {
        path: relative,
        reason: "not-a-regular-file",
      });
    }
    if (!isLeaf && !entryStats.isDirectory()) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "\"" + component + "\" is not a directory",
        { path: relative, reason: "not-a-directory" },
      );
    }
    if (index === segments.length - 1) stats = entryStats;
    existing = absolute = candidate;
  }
  if (missing && !allowMissing) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" does not exist in the workspace", {
      path: relative,
      reason: "not-found",
    });
  }
  let realExisting: string;
  try {
    realExisting = nodeFs.realpathSync(existing);
  } catch (error) {
    throw mapFsError(error, "resolve", relative);
  }
  if (
    !isInsideWorkspace(rootReal, absolute) ||
    !isInsideWorkspace(rootReal, realExisting) ||
    path.relative(existing, realExisting) !== ""
  ) {
    throw workspaceError("TEAM_UNAUTHORIZED", "\"" + relative + "\" resolves outside the workspace", {
      path: relative,
      reason: "outside-workspace",
    });
  }
  return { absolute, relative, exists: !missing, stats };
}
/** Resolves and caches the real path of the workspace root. */
function workspaceRootReal(context: WorkspaceContext): string {
  let absolute: string;
  try {
    absolute = nodeFs.realpathSync(path.resolve(context.workspaceRoot));
  } catch (error) {
    throw mapFsError(error, "open the workspace root", context.workspaceRoot);
  }
  let stats: nodeFs.Stats;
  try {
    stats = nodeFs.statSync(absolute);
  } catch (error) {
    throw mapFsError(error, "inspect the workspace root", context.workspaceRoot);
  }
  if (!stats.isDirectory()) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspace root is not a directory", {
      workspace_root: context.workspaceRoot,
    });
  }
  if (context.rootReal !== null && path.relative(context.rootReal, absolute) !== "") {
    throw workspaceError("TEAM_UNAUTHORIZED", "The workspace root changed after the member started.");
  }
  context.rootReal = absolute;
  return absolute;
}

function normalizeProtectedPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths must be an array of strings", {
      field: "protectedPaths",
    });
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths entries must be non-empty strings", {
        field: "protectedPaths",
      });
    }
    if (path.isAbsolute(entry) || /^[A-Za-z]:/u.test(entry) || entry.split(/[\\/]+/u).includes("..")) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "protectedPaths entries must be workspace-relative and must not contain \"..\"",
        { field: "protectedPaths", entry },
      );
    }
    const cleaned = entry
      .split(/[\\/]+/u)
      .filter((segment) => segment.length > 0 && segment !== ".")
      .join("/")
      .toLowerCase();
    if (cleaned.length === 0) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths entry does not name a path", {
        field: "protectedPaths",
        entry,
      });
    }
    normalized.push(cleaned);
  }
  return normalized;
}

function normalizeGitTimeout(value: unknown): number {
  if (value === undefined) return DEFAULT_GIT_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "commandTimeoutMs must be a finite number", {
      field: "commandTimeoutMs",
    });
  }
  const rounded = Math.floor(value);
  if (rounded < 1) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "commandTimeoutMs must be at least 1", {
      field: "commandTimeoutMs",
      value,
    });
  }
  return Math.min(rounded, MAX_GIT_TIMEOUT_MS);
}
/**
 * Validates the factory options and builds the immutable per-instance context.
 * Nothing here touches the file system: the workspace root is resolved on the first
 * tool call, so the factory is safe to import and construct anywhere.
 */
function createContext(options: CreateSearchToolsOptions): {
  context: WorkspaceContext;
  allowedTools: ReadonlySet<WorkspaceToolName>;
} {
  if (typeof options !== "object" || options === null) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspace tool options must be an object", {
      field: "options",
    });
  }
  const record = options as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_OPTION_KEYS.includes(key)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "createWorkspaceSearchTools does not accept the option \"" + key + "\"",
        { option: key, allowed: KNOWN_OPTION_KEYS.join(", ") },
      );
    }
  }
  if (typeof options.workspaceRoot !== "string" || options.workspaceRoot.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspaceRoot must be a non-empty string", {
      field: "workspaceRoot",
    });
  }
  if (!Array.isArray(options.allowedTools)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "allowedTools must be an array", {
      field: "allowedTools",
    });
  }
  const allowedTools = new Set<WorkspaceToolName>();
  for (const name of options.allowedTools) {
    if (!WORKSPACE_TOOL_NAMES.includes(name)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "allowedTools contains the unknown tool \"" + String(name) + "\"",
        { field: "allowedTools", tool: String(name), allowed: WORKSPACE_TOOL_NAMES.join(", ") },
      );
    }
    allowedTools.add(name);
  }
  if (typeof options.redact !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "redact must be a function", { field: "redact" });
  }
  const baseEnv: NodeJS.ProcessEnv = options.env === undefined ? process.env : options.env;
  if (typeof baseEnv !== "object" || baseEnv === null) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "env must be an object", { field: "env" });
  }
  if (options.writeScopeGuard !== undefined && typeof options.writeScopeGuard !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "writeScopeGuard must be a function", {
      field: "writeScopeGuard",
    });
  }
  const context: WorkspaceContext = {
    workspaceRoot: options.workspaceRoot,
    redact: options.redact,
    protectedPaths: normalizeProtectedPaths(options.protectedPaths),
    gitTimeoutMs: normalizeGitTimeout(options.commandTimeoutMs),
    baseEnv,
    rootReal: null,
  };
  return { context, allowedTools };
}

function asArgumentRecord(params: unknown, toolName: string): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", toolName + " arguments must be an object", {
      tool: toolName,
    });
  }
  return params as Record<string, unknown>;
}

function rejectUnknownArguments(
  record: Record<string, unknown>,
  allowed: readonly string[],
  toolName: string,
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      toolName + " does not accept the argument \"" + key + "\"",
      { tool: toolName, argument: key, allowed: allowed.join(", ") },
    );
  }
}

function requireStringArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  maxLength: number,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be a string", {
      tool: toolName,
      argument: key,
    });
  }
  if (value.length > maxLength) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      key + " is longer than " + maxLength + " characters",
      { tool: toolName, argument: key, length: value.length },
    );
  }
  return value;
}

function optionalStringArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  maxLength: number,
): string | undefined {
  if (record[key] === undefined) return undefined;
  return requireStringArgument(record, key, toolName, maxLength);
}

function optionalIntegerArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be an integer", {
      tool: toolName,
      argument: key,
    });
  }
  if (value < minimum || value > maximum) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      key + " must be between " + minimum + " and " + maximum,
      { tool: toolName, argument: key, value },
    );
  }
  return value;
}

function optionalBooleanArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be a boolean", {
      tool: toolName,
      argument: key,
    });
  }
  return value;
}
function isNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Maps a file system failure onto the team error contract without leaking host paths. */
function mapFsError(error: unknown, action: string, relative: string): TeamError {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" does not exist in the workspace", {
      path: relative,
      reason: "not-found",
    });
  }
  if (code === "EACCES" || code === "EPERM") {
    return workspaceError("TEAM_UNAUTHORIZED", "The workspace refused to " + action + " \"" + relative + "\"", {
      path: relative,
      reason: "permission-denied",
    });
  }
  if (code === "ELOOP") {
    return workspaceError("TEAM_UNAUTHORIZED", "\"" + relative + "\" has a symbolic link loop", {
      path: relative,
      reason: "symbolic-link",
    });
  }
  if (error instanceof TeamError) return error;
  return workspaceError("TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE", "The workspace could not " + action + " \"" + relative + "\"", {
    path: relative,
    reason: typeof code === "string" ? code : "unknown",
  });
}

/** A directory entry can be an alias or have changed since readdir. */
function isSingleLinkFile(absolute: string): boolean {
  try {
    const stats = nodeFs.lstatSync(absolute);
    return stats.isFile() && stats.nlink === 1;
  } catch {
    return false;
  }
}

/** Takes a sorted directory snapshot without statting individual files yet. */
function readDirectoryEntries(absolute: string, relative: string): nodeFs.Dirent[] {
  let entries: nodeFs.Dirent[];
  try {
    entries = nodeFs.readdirSync(absolute, { withFileTypes: true });
  } catch (error) {
    throw mapFsError(error, "list", relative.length === 0 ? "." : relative);
  }
  return entries.sort((left, right) => {
    const leftDir = left.isDirectory() ? 0 : 1;
    const rightDir = right.isDirectory() ? 0 : 1;
    if (leftDir !== rightDir) return leftDir - rightDir;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
}

function describeDirectoryEntry(
  context: WorkspaceContext, absolute: string, relative: string, entry: nodeFs.Dirent,
): DirectoryEntryInfo {
  const childRelative = relative.length === 0 ? entry.name : relative + "/" + entry.name;
  const kind = entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
  return {
    name: entry.name,
    relative: childRelative,
    kind,
    linked: kind === "file" && !isSingleLinkFile(absolute + path.sep + entry.name),
    // A hidden or refused name is still counted by list_dir, but it is never
    // listed, searched or returned: the caller sees only that it was skipped.
    protected: entry.name.startsWith(".") || isProtectedSegment(entry.name) || isProtectedByOptions(context, childRelative),
  };
}

/** Lists the visible entries of one directory; hidden entries stay hidden. */
function readDirectory(context: WorkspaceContext, absolute: string, relative: string): DirectoryEntryInfo[] {
  return readDirectoryEntries(absolute, relative).map((entry) => describeDirectoryEntry(context, absolute, relative, entry));
}
interface ProcessSpec {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly spawnError?: string;
}

/**
 * Keeps only the allow-listed, non-sensitive entries of the caller's environment.
 *
 * The allow-list keeps a child process usable while making sure model credentials never
 * reach it. Values are checked with the configured redactor as well, so an entry whose
 * value is itself a configured credential is dropped even when its name looks harmless.
 */
function sanitizedEnv(base: NodeJS.ProcessEnv, redact: Redactor): NodeJS.ProcessEnv {
  const safeKeys = new Set(GIT_SAFE_ENV_KEYS.map((key: string) => key.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== "string") continue;
    const normalized = key.toLowerCase();
    if (!safeKeys.has(normalized)) continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    if (value.length > 0 && redact(value) !== value) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Resolves a bare program name against the sanitized PATH.
 *
 * The name must not contain a path separator, so a workspace file can never be
 * executed by path. Only absolute PATH entries are searched, so a relative or empty
 * PATH entry can never resolve to a program inside the workspace. Windows command
 * shims are refused because running them needs a command shell; the caller is told to
 * invoke the underlying program instead.
 */
function resolveExecutable(program: string, env: NodeJS.ProcessEnv): string {
  if (!PROGRAM_NAME_PATTERN.test(program) || program.includes("/") || program.includes("\\\\")) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "program must be a bare executable name without a path separator",
      { program, reason: "invalid-program" },
    );
  }
  const bare = program.toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/u, "");
  if (SHELL_PROGRAMS.includes(bare)) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "\"" + program + "\" is a shell or command interpreter; run_command takes a program and its arguments only",
      { program, reason: "shell-program" },
    );
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const directories = pathValue
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
  const extensions = WINDOWS
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((entry) => entry.length > 0)
    : [""];
  const hasExtension = path.extname(program).length > 0;
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidateName = hasExtension ? program : program + extension;
      const candidate = path.join(directory, candidateName);
      let stats: nodeFs.Stats;
      try {
        stats = nodeFs.statSync(candidate);
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      if (WINDOWS && WINDOWS_SHIM_PATTERN.test(candidate)) {
        throw workspaceError(
          "TEAM_UNAUTHORIZED",
          "run_command does not run the Windows command shim \"" + program +
            "\" because it requires a shell; invoke the underlying program instead",
          { program, reason: "windows-shim", path: candidate },
        );
      }
      return candidate;
    }
  }
  throw workspaceError("TEAM_INVALID_ARGUMENT", "program \"" + program + "\" was not found on PATH", {
    program,
    reason: "program-not-found",
  });
}

function killChildProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      killer.on("error", () => undefined);
    } catch {
      // Fall through to the direct kill below.
    }
    try {
      child.kill();
    } catch {
      // The process is already gone.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

/** Runs one program without a shell, bounded in time and in captured output. */
function runProcess(spec: ProcessSpec): Promise<ProcessOutcome> {
  return new Promise<ProcessOutcome>((resolve) => {
    const startedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(spec.program, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !WINDOWS,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutKept = 0;
    let stderrKept = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const buildOutcome = (exitCode: number | null, signal: string | null): ProcessOutcome => ({
      exitCode,
      signal,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      stdoutBytes,
      stderrBytes,
      stdoutTruncated,
      stderrTruncated,
      timedOut,
      aborted,
      durationMs: Date.now() - startedAt,
    });

    function onAbort(): void {
      aborted = true;
      terminate();
    }

    const terminate = (): void => {
      killChildProcess(child);
      if (fallbackTimer === undefined) {
        fallbackTimer = setTimeout(() => finish(buildOutcome(null, null)), 2_000);
      }
    };

    const finish = (outcome: ProcessOutcome): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      spec.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, spec.timeoutMs);
    spec.signal?.addEventListener("abort", onAbort);
    if (spec.signal?.aborted === true) onAbort();

    child.stdout?.on("data", (chunk: Buffer): void => {
      stdoutBytes += chunk.byteLength;
      const remaining = spec.maxOutputBytes - stdoutKept;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      if (chunk.byteLength > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutKept += remaining;
        stdoutTruncated = true;
        return;
      }
      stdoutChunks.push(chunk);
      stdoutKept += chunk.byteLength;
    });
    child.stderr?.on("data", (chunk: Buffer): void => {
      stderrBytes += chunk.byteLength;
      const remaining = spec.maxOutputBytes - stderrKept;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (chunk.byteLength > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrKept += remaining;
        stderrTruncated = true;
        return;
      }
      stderrChunks.push(chunk);
      stderrKept += chunk.byteLength;
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish(buildOutcome(code ?? null, typeof signal === "string" ? signal : null));
    });
    child.on("error", (error: Error) => {
      finish({ ...buildOutcome(null, null), spawnError: error.message });
    });
  });
}
// ---------------------------------------------------------------------------
// grep_search: pattern compilation and the isolated matcher worker
// ---------------------------------------------------------------------------

/**
 * Compiles one caller-provided pattern or refuses it.
 *
 * A literal keyword never compiles a regular expression, so a keyword such as
 * "a.*b" is searched literally, through a plain substring test. A regular
 * expression is always single-line, so "^" and "$" anchor to the searched
 * text rather than to one file, and the documented (?i) prefix selects a
 * case-insensitive match. A pattern that does not compile is refused with the
 * engine's message so the caller can fix it.
 */
function compileGrepPattern(pattern: string, regex: boolean, caseSensitive: boolean): CompiledPattern {
  if (pattern.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "pattern must not be empty", { field: "pattern" });
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "pattern is longer than " + MAX_PATTERN_LENGTH + " characters", {
      field: "pattern",
      length: pattern.length,
    });
  }
  if (!regex) {
    const keyword = caseSensitive ? pattern : pattern.toLowerCase();
    return { pattern, regex: false, source: keyword, flags: "", caseSensitive };
  }
  // "(?i)" selects a case-insensitive match whatever case_sensitive says; the flags
  // documentation has always promised it, and V8 would otherwise have to read it.
  const prefixed = pattern.startsWith("(?i)");
  const insensitive = prefixed || !caseSensitive;
  const singleLine = (prefixed ? pattern.slice(4) : pattern).replace(/\r\n|\n|\r/gu, "");
  try {
    // "u", not "v", and no "g": the worker tests every line again with this source.
    new RegExp(singleLine, insensitive ? "iu" : "u");
  } catch (error) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "pattern is not a valid regular expression: " + (error instanceof Error ? error.message : String(error)),
      { field: "pattern", reason: "invalid-regex" },
    );
  }
  return { pattern: singleLine, regex: true, source: singleLine, flags: insensitive ? "iu" : "u", caseSensitive };
}

interface GrepWorkerOutcome {
  readonly ok: boolean;
  readonly matches: readonly number[];
  readonly message: string;
  readonly timedOut: boolean;
}

/** Scans a literal keyword in-process; it never compiles the caller text. */
function runLiteralGrep(pattern: CompiledPattern, text: string): GrepWorkerOutcome {
  const keyword = pattern.source ?? "";
  const lines = text.split(/\r\n|\n|\r/);
  const matches: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if ((pattern.caseSensitive ? line : line.toLowerCase()).includes(keyword)) matches.push(index);
  }
  return { ok: true, matches, message: "", timedOut: false };
}

/**
 * The matcher runs in one reusable worker thread per call. Its source is passed as
 * a string instead of as a path, so nothing the workspace contains is ever loaded.
 * Each request carries its own text and id; the shared RegExp is reset per line.
 */
const GREP_WORKER_SOURCE = String.raw`const { parentPort, workerData } = require("node:worker_threads");
const { source, flags } = workerData;
const expression = new RegExp(source, flags);
parentPort.on("message", (task) => {
  const id = task && typeof task.id === "number" ? task.id : -1;
  try {
    const lines = task.text.split(/\r\n|\n|\r/);
    const matches = [];
    for (let index = 0; index < lines.length; index += 1) {
      expression.lastIndex = 0;
      if (expression.test(lines[index])) matches.push(index);
    }
    parentPort.postMessage({ id, ok: true, matches });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});`;

interface PendingGrepMatch {
  readonly id: number;
  readonly finish: (outcome: GrepWorkerOutcome) => void;
}

/**
 * One worker per grep_search call, reused for every file. A per-file deadline or
 * abort terminates it exactly once; dispose() in the caller's finally block always
 * waits for that termination. A timeout or worker failure leaves the session dead
 * so a later request cannot reuse an unusable worker.
 */
class GrepRegexMatcher {
  private readonly pattern: CompiledPattern;
  private worker: Worker | null = null;
  private pending: PendingGrepMatch | null = null;
  private nextId = 0;
  private disposed = false;
  private dead = false;
  private deathMessage: string | undefined;
  private termination: Promise<void> | null = null;

  constructor(pattern: CompiledPattern) {
    this.pattern = pattern;
  }

  private failed(message: string): GrepWorkerOutcome {
    return { ok: false, matches: [], message, timedOut: false };
  }

  match(text: string, signal: AbortSignal | undefined): Promise<GrepWorkerOutcome> {
    if (this.disposed || this.dead) {
      return Promise.resolve(this.failed(this.deathMessage ?? "grep worker is no longer running"));
    }
    if (signal?.aborted === true) {
      return Promise.resolve(this.failed("The tool call was aborted."));
    }
    if (this.pending !== null) {
      return Promise.resolve(this.failed("grep worker already has a pending request"));
    }
    let worker: Worker;
    try {
      if (this.worker === null) {
        this.worker = new Worker(GREP_WORKER_SOURCE, {
          eval: true,
          workerData: { source: this.pattern.source ?? "", flags: this.pattern.flags },
        });
        worker = this.worker;
        this.listen(worker);
      } else {
        worker = this.worker;
      }
    } catch (error) {
      this.dead = true;
      this.deathMessage = error instanceof Error ? error.message : String(error);
      return Promise.resolve(this.failed(this.deathMessage));
    }
    const id = ++this.nextId;
    return new Promise<GrepWorkerOutcome>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      function finish(outcome: GrepWorkerOutcome): void {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (self.pending?.id === id) self.pending = null;
        resolve(outcome);
      }
      function onAbort(): void {
        self.dead = true;
        self.deathMessage = "The tool call was aborted.";
        finish(self.failed(self.deathMessage));
        void self.stopWorker();
      }
      const self = this;
      this.pending = { id, finish };
      timer = setTimeout(() => {
        self.dead = true;
        self.deathMessage = "regular expression exceeded its time limit";
        finish({ ok: false, matches: [], message: self.deathMessage, timedOut: true });
        void self.stopWorker();
      }, GREP_MATCH_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort);
      if (signal?.aborted === true) onAbort();
      if (settled) return;
      try {
        worker.postMessage({ id, text });
      } catch (error) {
        self.dead = true;
        self.deathMessage = error instanceof Error ? error.message : String(error);
        finish(self.failed(self.deathMessage));
        void self.stopWorker();
      }
    });
  }

  private listen(worker: Worker): void {
    worker.on("message", (message: unknown) => {
      if (this.worker !== worker) return;
      const record = (typeof message === "object" && message !== null ? message : {}) as {
        id?: unknown;
        ok?: unknown;
        matches?: unknown;
        message?: unknown;
      };
      const pending = this.pending;
      if (pending === null || record.id !== pending.id) return;
      const matches = Array.isArray(record.matches)
        ? record.matches.filter((value): value is number => typeof value === "number" && Number.isInteger(value))
        : [];
      const outcome: GrepWorkerOutcome = {
        ok: record.ok === true,
        matches,
        message: typeof record.message === "string" ? record.message : "worker failed",
        timedOut: false,
      };
      pending.finish(outcome);
      if (!outcome.ok) {
        this.dead = true;
        this.deathMessage = outcome.message;
        void this.stopWorker();
      }
    });
    worker.on("error", (error: Error) => {
      if (this.worker !== worker) return;
      this.dead = true;
      this.deathMessage = error.message;
      this.pending?.finish(this.failed(error.message));
      void this.stopWorker();
    });
    worker.on("exit", (code: number) => {
      if (this.worker !== worker) return;
      this.dead = true;
      this.deathMessage = "worker exited with code " + String(code);
      this.pending?.finish(this.failed(this.deathMessage));
      void this.stopWorker();
    });
  }

  private stopWorker(): Promise<void> {
    if (this.termination !== null) return this.termination;
    const worker = this.worker;
    if (worker === null) return Promise.resolve();
    this.termination = worker.terminate().then(
      () => undefined,
      () => undefined,
    );
    return this.termination;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.pending !== null) {
      this.pending.finish(this.failed("grep worker was disposed before replying"));
    }
    await this.stopWorker();
  }
}

function byteLengthOfString(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Sniffs whether a buffer holds binary data: a NUL byte or invalid UTF-8 is
 * enough. It is used to skip images and compiled files while walking a tree.
 */
function looksBinary(buffer: Buffer): boolean {
  if (buffer.includes(0)) return true;
  return !isUtf8(buffer);
}

/** Splits text into lines on every line terminator variant. */
function splitTextLines(text: string): string[] {
  return text.split(LINE_BREAK);
}

/**
 * Returns the longest valid UTF-8 prefix of text that fits in maxBytes bytes,
 * backing off to a code-point start so no replacement character is produced.
 */
function clipUtf8Head(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  let end = Math.min(maxBytes, buffer.length);
  while (end > 0 && end < buffer.length) {
    const byte = buffer[end];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  return buffer.subarray(0, end).toString("utf8");
}

/**
 * Keeps UTF-8 text at or under a byte budget, joining kept lines with real
 * line breaks. When the first line alone exceeds the budget, keeps its
 * UTF-8-safe head so an overlong line never collapses to an empty string.
 */
function clipUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const total = byteLengthOfString(text);
  if (total <= maxBytes) return { text, truncated: false };
  let kept = "";
  let used = 0;
  for (const line of splitTextLines(text)) {
    const addition = (kept.length > 0 ? "\n" : "") + line;
    const size = byteLengthOfString(addition);
    if (used + size > maxBytes) {
      if (kept.length === 0) kept = clipUtf8Head(line, maxBytes);
      break;
    }
    kept += addition;
    used += size;
  }
  return { text: kept, truncated: true };
}

/**
 * Reads one regular file for grep_search. A FIFO swapped in before open
 * must not stall the process before the descriptor can be checked.
 * Directory, device and linked files are skipped instead of read: grep_search
 * cannot be made to block on a pipe or device.
 */
function readScanFile(
  absolute: string,
  maxBytes: number,
): { outcome: "ok"; buffer: Buffer; stats: nodeFs.Stats } | { outcome: "too-large" | "linked" | "unreadable" } {
  let fd: number | undefined;
  try {
    const flags = nodeFs.constants.O_RDONLY | (WINDOWS ? 0 : nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    fd = nodeFs.openSync(absolute, flags);
    const stats = nodeFs.fstatSync(fd);
    if (!stats.isFile() || stats.nlink > 1) return { outcome: "linked" };
    if (stats.size > maxBytes) return { outcome: "too-large" };
    const buffer = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = nodeFs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stats.size) return { outcome: "unreadable" };
    return { outcome: "ok", buffer: buffer.subarray(0, offset), stats };
  } catch {
    return { outcome: "unreadable" };
  } finally {
    if (fd !== undefined) nodeFs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// find_files: a small, non-path glob ("*", "?", "[...]", "{a,b}")
// ---------------------------------------------------------------------------

/** One token of a name pattern, or a brace group of whole alternatives. */
type GlobToken =
  | { kind: "any" }
  | { kind: "one" }
  | { kind: "literal"; value: readonly string[] }
  | { kind: "class"; ranges: readonly (readonly [number, number])[]; negated: boolean }
  | { kind: "group"; alternatives: readonly (readonly GlobToken[])[] };

/** A parsed glob segment: flat tokens, or a list of flat brace alternatives. */
type CompiledGlobSegment = readonly GlobToken[];

/**
 * Parses one name segment: "*" matches a run, "?" a code point, "[...]"
 * a class ("[!a-z]" negates it), and "{a,b}" a group of alternatives.
 */
function parseGlobSegment(source: string): CompiledGlobSegment {
  if (source.length === 0) return [];
  const { nodes, next } = parseGlobSequence(source, 0);
  if (next !== source.length) throw invalidGlob("unmatched \"}\"", next);
  return nodes;
}
function parseGlobSequence(
  source: string,
  start: number,
): { nodes: GlobToken[]; next: number } {
  return parseGlobTokens(source, start);
}

/**
 * Reads tokens from `start` until `source` ends or the brace that closes the
 * group being parsed is reached, so a nested group never swallows its parent.
 */
function parseGlobTokens(source: string, start: number): { nodes: GlobToken[]; next: number } {
  const nodes: GlobToken[] = [];
  let literal = "";
  let index = start;
  const flush = (): void => {
    if (literal.length === 0) return;
    nodes.push({ kind: "literal", value: Array.from(literal) });
    literal = "";
  };
  while (index < source.length) {
    const character = source[index] ?? "";
    // inside a group, a comma separates alternatives and a brace closes it
    if (character === "}" || character === ",") break;
    if (character === "{") {
      flush();
      const alternatives: (readonly GlobToken[])[] = [];
      let cursor = index + 1;
      for (;;) {
        const parsed = parseGlobTokens(source, cursor);
        alternatives.push(parsed.nodes);
        if (parsed.next >= source.length) {
          throw invalidGlob("unclosed \"{\"", index);
        }
        cursor = parsed.next;
        if (source[cursor] === "}") {
          cursor += 1;
          break;
        }
        // Only a comma separates two alternatives, so "{a b}" is refused instead of
        // silently becoming one alternative that contains a space.
        if (source[cursor] !== ",") {
          throw invalidGlob("expected \",\" inside \"{\"", cursor);
        }
        cursor += 1;
      }
      nodes.push({ kind: "group", alternatives });
      index = cursor;
      continue;
    }
    if (character === "*") {
      flush();
      nodes.push({ kind: "any" });
      index += 1;
      continue;
    }
    if (character === "?") {
      flush();
      nodes.push({ kind: "one" });
      index += 1;
      continue;
    }
    if (character === "[") {
      flush();
      const parsed = parseGlobClass(source, index);
      nodes.push(parsed.token);
      index = parsed.next;
      continue;
    }
    if (character === "\\") {
      const escaped = source[index + 1];
      if (escaped === undefined) throw invalidGlob("pattern ends with an escape character", index);
      literal += escaped;
      index += 2;
      continue;
    }
    literal += character;
    index += 1;
  }
  flush();
  return { nodes, next: index };
}
/** Parses one "[...]" class of a glob; an unclosed or empty class is refused. */
function parseGlobClass(source: string, open: number): { token: GlobToken; next: number } {
  const close = source.indexOf("]", open + 1);
  if (close < 0) throw invalidGlob("unclosed \"[\"", open);
  const content = source.slice(open + 1, close);
  const negated = content.startsWith("!") || content.startsWith("^");
  const points = Array.from(content);
  const ranges: [number, number][] = [];
  let index = negated ? 1 : 0;
  while (index < points.length) {
    const low = points[index]?.codePointAt(0);
    if (low === undefined) break;
    const high = points[index + 2]?.codePointAt(0);
    if (points[index + 1] === "-" && high !== undefined) {
      if (low <= high) ranges.push([low, high]);
      index += 3;
      continue;
    }
    ranges.push([low, low]);
    index += 1;
  }
  if (ranges.length === 0) throw invalidGlob("empty \"[...]\" class", open);
  return { token: { kind: "class", ranges, negated }, next: close + 1 };
}

// ---------------------------------------------------------------------------
// Cooperative search budgeting and bounded workspace traversal
// ---------------------------------------------------------------------------

const SEARCH_SLICE_STEPS = 64;
const SEARCH_SLICE_MS = 10;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** One budget per search call; the fast path does not allocate or await a promise. */
class SearchSlice {
  private steps = 0;
  private deadline = performance.now() + SEARCH_SLICE_MS;

  constructor(private readonly signal: AbortSignal | undefined) {}

  get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  reset(): void {
    this.steps = 0;
    this.deadline = performance.now() + SEARCH_SLICE_MS;
  }

  checkpoint(): Promise<boolean> | undefined {
    if (this.steps < SEARCH_SLICE_STEPS && performance.now() < this.deadline) {
      this.steps += 1;
      return undefined;
    }
    return this.pause();
  }

  private async pause(): Promise<boolean> {
    if (this.aborted) return false;
    await yieldToEventLoop();
    if (this.aborted) return false;
    this.reset();
    this.steps += 1;
    return true;
  }
}

/** Descendants of the selected search root that are not entered. */
function isSkippedDirectory(name: string): boolean {
  const lowered = name.toLowerCase();
  return SKIPPED_DIRECTORY_NAMES.includes(lowered) || lowered === WORKTREES_SEGMENT;
}

/** Mutable traversal budget shared by every directory visited for one call. */
interface TraversalState {
  readonly seen: Set<string>;
  readonly visitedLimit: number;
  visited: number;
  truncated: boolean;
}

interface VisitResult {
  readonly entries: number;
  readonly truncated: boolean;
}

function resolveTraversalDirectory(context: WorkspaceContext, relative: string): string {
  return relative.length === 0
    ? workspaceRootReal(context)
    : resolveWorkspacePath(context, relative, "directory", false).absolute;
}

/** Walks the workspace breadth-first, refusing links, protected names and skipped directories. */
async function walkWorkspace(
  context: WorkspaceContext,
  start: readonly string[],
  state: TraversalState,
  slice: SearchSlice,
  visit: (entry: DirectoryEntryInfo) => void,
): Promise<VisitResult> {
  const queue = [...start];
  for (const item of queue) state.seen.add(item);
  directories: for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (slice.aborted) break;
    const directoryPause = slice.checkpoint();
    if (directoryPause !== undefined && !(await directoryPause)) break;
    const relative = queue[cursor] as string;
    let absolute: string;
    let entries: nodeFs.Dirent[];
    try {
      absolute = resolveTraversalDirectory(context, relative);
      entries = readDirectoryEntries(absolute, relative);
    } catch {
      continue;
    }
    for (const dirent of entries) {
      if (slice.aborted) break directories;
      const entryPause = slice.checkpoint();
      if (entryPause !== undefined) {
        if (!(await entryPause)) break directories;
        // The directory could have moved or become a link while we yielded.
        // Recheck the path before statting files from the earlier snapshot.
        try {
          absolute = resolveTraversalDirectory(context, relative);
        } catch {
          continue directories;
        }
      }
      const entry = describeDirectoryEntry(context, absolute, relative, dirent);
      if (entry.protected) continue;
      if (state.visited >= state.visitedLimit) {
        state.truncated = true;
        break directories;
      }
      state.visited += 1;
      if (entry.kind === "dir") {
        if (isSkippedDirectory(entry.name)) continue;
        if (!state.seen.has(entry.relative)) {
          state.seen.add(entry.relative);
          queue.push(entry.relative);
        }
        continue;
      }
      visit(entry);
    }
  }
  return { entries: state.visited, truncated: state.truncated };
}

/** Raises one glob error with the offending position, so findings stay actionable. */
function invalidGlob(reason: string, index: number): TeamError {
  return workspaceError("TEAM_INVALID_ARGUMENT", "pattern " + reason, { field: "pattern", index });
}

/** Returns the number of code points a fixed-width token consumes, or -1 on mismatch. */
function matchGlobTokenAt(
  token: Exclude<GlobToken, { kind: "any" | "group" }>,
  characters: readonly string[],
  index: number,
): number {
  switch (token.kind) {
    case "one":
      return index < characters.length ? 1 : -1;
    case "literal": {
      if (index + token.value.length > characters.length) return -1;
      for (let offset = 0; offset < token.value.length; offset += 1) {
        if (token.value[offset] !== characters[index + offset]) return -1;
      }
      return token.value.length;
    }
    case "class": {
      const point = characters[index]?.codePointAt(0);
      if (point === undefined) return -1;
      const inRange = token.ranges.some(([low, high]) => low <= point && point <= high);
      return inRange !== token.negated ? 1 : -1;
    }
  }
}

/**
 * Computes one vector of the (token, character) state table, given the
 * acceptance vector of the tokens that follow this sequence. The result says
 * which code-point positions this sequence, followed by those tokens, matches.
 * Fixed-width tokens read the following row; a star ORs its same-row
 * successor; a brace group runs each alternative against that same following
 * row, so tokens after the group keep applying to every branch.
 */
function matchGlobRow(tokens: readonly GlobToken[], characters: readonly string[], after: Uint8Array): Uint8Array {
  const end = characters.length;
  let row = after;
  for (let ti = tokens.length - 1; ti >= 0; ti -= 1) {
    const token = tokens[ti] as GlobToken;
    const next = new Uint8Array(end + 1);
    if (token.kind === "any") {
      next[end] = row[end] === 1 ? 1 : 0;
      for (let ci = end - 1; ci >= 0; ci -= 1) {
        next[ci] = row[ci] === 1 || next[ci + 1] === 1 ? 1 : 0;
      }
    } else if (token.kind === "group") {
      for (const alternative of token.alternatives) {
        const branch = matchGlobRow(alternative, characters, row);
        for (let ci = 0; ci <= end; ci += 1) {
          if (branch[ci] === 1) next[ci] = 1;
        }
      }
    } else {
      for (let ci = 0; ci <= end; ci += 1) {
        const consumed = matchGlobTokenAt(token, characters, ci);
        next[ci] = consumed >= 0 && row[ci + consumed] === 1 ? 1 : 0;
      }
    }
    row = next;
  }
  return row;
}

/** True when the name matches one pattern segment. */
function matchesGlobSegment(segment: CompiledGlobSegment, text: string): boolean {
  if (segment.length === 0) return text.length === 0;
  const characters = Array.from(text);
  const end = new Uint8Array(characters.length + 1);
  end[characters.length] = 1;
  return matchGlobRow(segment, characters, end)[0] === 1;
}
// ---------------------------------------------------------------------------
// git_status and git_diff: read-only git, with protected output removed
// ---------------------------------------------------------------------------

/** Removes every PEM private-key block so a stray copy can never be returned. */
function stripPrivateKeyBlocks(text: string): string {
  return text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, "[protected key removed]");
}

/** Redacts a single line when it names a protected path or carries a secret. */
function gitLineIsProtected(context: WorkspaceContext, line: string, redact: Redactor): boolean {
  const redacted = redact(line);
  if (redacted !== line) return true;
  for (const candidate of line.split(/[\s"'`()<>\[\]{}:,=]+/u)) {
    if (candidate.length === 0) continue;
    const relative = candidate.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
    if (relative.length === 0) continue;
    if (relativePathIsProtected(context, relative)) return true;
  }
  return false;
}

/** Drops private-key blocks, protected paths and secrets from captured git output. */
function sanitizeGitOutput(context: WorkspaceContext, text: string, redact: Redactor): { text: string; redacted: number } {
  const stripped = stripPrivateKeyBlocks(text);
  const kept: string[] = [];
  let redacted = stripped === text ? 0 : 1;
  for (const line of splitTextLines(stripped)) {
    if (gitLineIsProtected(context, line, redact)) {
      redacted += 1;
      continue;
    }
    kept.push(redact(line));
  }
  return { text: kept.join("\n"), redacted };
}
/** Returns one redacted, model-visible error result. */
function failureResult(context: WorkspaceContext, error: unknown): AgentToolResult<WorkspaceToolFailure> {
  const failure = error instanceof TeamError
    ? error
    : workspaceError("TEAM_INVALID_ARGUMENT", "workspace tool failed: " + (error instanceof Error ? error.message : String(error)));
  const message = context.redact(failure.message);
  return {
    content: [{ type: "text", text: "Error [" + failure.code + "]: " + message }],
    details: { error: redactValue({ ...failure.details, code: failure.code, message }, context.redact) as WorkspaceToolFailure["error"] },
    isError: true,
  };
}

/** Returns one successful result with redacted text and details. */
function successResult<T>(context: WorkspaceContext, text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text: context.redact(text) }], details: redactValue(details, context.redact) as T };
}

/** One traversal budget shared by a single grep_search or find_files call. */
function newTraversalState(limit: number): TraversalState {
  return { seen: new Set<string>(), visitedLimit: limit, visited: 0, truncated: false };
}

const LIST_DIR_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative directory to list, using forward slashes. Defaults to the workspace root.",
    },
    depth: {
      type: "integer",
      minimum: 1,
      maximum: 3,
      description: "How many directory levels to list at once. Defaults to 1.",
    },
  },
  required: [],
  additionalProperties: false,
} as const;

const GREP_SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "Text to search for. With regex: true it is a regular expression without flags.",
    },
    path: {
      type: "string",
      description: "Workspace-relative directory or file to search. Defaults to the workspace root.",
    },
    regex: {
      type: "boolean",
      description: "Treat pattern as a regular expression instead of a literal keyword. Defaults to false.",
    },
    case_sensitive: {
      type: "boolean",
      description: "Match case exactly. Defaults to false.",
    },
    max_results: {
      type: "integer",
      minimum: 1,
      maximum: MAX_RESULT_ENTRIES,
      description: "Maximum number of matching lines or paths to return. Defaults to " + DEFAULT_RESULT_ENTRIES + ".",
    },
  },
  required: ["pattern"],
  additionalProperties: false,
} as const;

const FIND_FILES_PARAMETERS = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "File name pattern: \"*\" (any run of characters), \"?\" (one character), \"[...]\" classes and \"{a,b}\" alternatives. It never contains a path separator.",
    },
    path: {
      type: "string",
      description: "Workspace-relative directory to search. Defaults to the workspace root.",
    },
    max_results: {
      type: "integer",
      minimum: 1,
      maximum: MAX_RESULT_ENTRIES,
      description: "Maximum number of paths to return. Defaults to " + DEFAULT_RESULT_ENTRIES + ".",
    },
  },
  required: ["pattern"],
  additionalProperties: false,
} as const;

const GIT_STATUS_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative directory to inspect. Defaults to the workspace root.",
    },
  },
  required: [],
  additionalProperties: false,
} as const;

const GIT_DIFF_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative file or directory to diff. Defaults to the whole workspace.",
    },
    staged: {
      type: "boolean",
      description: "Show the staged diff instead of the unstaged one. Defaults to false.",
    },
    max_bytes: {
      type: "integer",
      minimum: MIN_DIFF_BYTES,
      maximum: MAX_GIT_OUTPUT_BYTES,
      description: "Byte budget for the returned diff. Defaults to " + DEFAULT_DIFF_BYTES + ".",
    },
  },
  required: [],
  additionalProperties: false,
} as const;

/** Mints one list_dir tool bound to the validated workspace context. */
function createListDirTool(context: WorkspaceContext): WorkspaceSearchTool {
  return {
    name: "list_dir",
    label: "List workspace directory",
    description:
      "Lists the files and directories of a workspace directory, with directories first. " +
      "Paths are workspace-relative; absolute paths, parent traversal, symbolic links, " +
      "hidden names and agent state or version-control directories are not listed. " +
      "Directories other than the one requested end with a slash, and at most " +
      MAX_DIR_LISTING_ENTRIES + " entries are returned.",
    parameters: LIST_DIR_PARAMETERS,
    execute: async (_toolCallId, params) => {
      try {
        const record = asArgumentRecord(params, "list_dir");
        rejectUnknownArguments(record, ["path", "depth"], "list_dir");
        const pathArgument = optionalStringArgument(record, "path", "list_dir", MAX_PATH_LENGTH) ?? "";
        const depth = optionalIntegerArgument(record, "depth", "list_dir", 1, 3) ?? 1;
        const segments = validateWorkspaceRelativePath(pathArgument);
        assertPathAllowed(context, segments);
        const resolved = resolveWorkspacePath(context, pathArgument, "directory", false);
        const lines: string[] = [];
        let directories = 0;
        let files = 0;
        let skipped = 0;
        let total = 0;
        let truncated = false;
        const walk = (absolute: string, relative: string, level: number): void => {
          const entries = readDirectory(context, absolute, relative).sort((left, right) => {
            const leftDir = left.kind === "dir" ? 0 : 1;
            const rightDir = right.kind === "dir" ? 0 : 1;
            if (leftDir !== rightDir) return leftDir - rightDir;
            return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
          });
          for (const entry of entries) {
            total += 1;
            if (entry.protected || entry.linked || entry.kind === "other") {
              skipped += 1;
              continue;
            }
            if (lines.length >= MAX_DIR_LISTING_ENTRIES) {
              truncated = true;
              continue;
            }
            if (entry.kind === "dir") {
              directories += 1;
            } else {
              files += 1;
            }
            lines.push(entry.relative + (entry.kind === "dir" ? "/" : ""));
            if (entry.kind === "dir" && level < depth) {
              walk(absolute + path.sep + entry.name, entry.relative, level + 1);
            }
          }
        };
        walk(resolved.absolute, resolved.relative, 1);
        const where = resolved.relative.length === 0 ? "." : resolved.relative;
        const body = lines.length === 0 ? "[empty: no visible entries in " + where + "]" : lines.join("\n");
        const clipped = clipUtf8(body, MAX_RESULT_BYTES);
        const text = clipped.truncated ? clipped.text + TRUNCATION_MARKER : body;
        const details: ListDirDetails = {
          path: resolved.relative.length === 0 ? "." : resolved.relative,
          entries_returned: clipped.truncated ? splitTextLines(clipped.text).length : lines.length,
          total_entries: total,
          directories,
          files,
          skipped,
          truncated: truncated || clipped.truncated,
        };
        return successResult(context, text, details);
      } catch (error) {
        return failureResult(context, error);
      }
    },
  };
}

/** One accumulated grep_search hit: a file, a line number and its clipped text. */
interface GrepHit {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** Formats one hit as "path:line: text". */
function formatHit(hit: GrepHit): string {
  return hit.path + ":" + hit.line + ": " + hit.text;
}

/** Mints one grep_search tool bound to the validated workspace context. */
function createGrepSearchTool(context: WorkspaceContext): WorkspaceSearchTool {
  return {
    name: "grep_search",
    label: "Search workspace text",
    description:
      "Searches UTF-8 text files in the workspace and returns matching lines as " +
      "\"path:line: text\". The pattern is a literal keyword unless regex is true; a regex is " +
      "matched line by line with a bounded deadline, so a pathological pattern fails instead " +
      "of hanging. Binary files, files linked more than once, oversized files, hidden paths, " +
      "symbolic links and agent state or version-control directories are skipped.",
    parameters: GREP_SEARCH_PARAMETERS,
    execute: async (_toolCallId, params, signal) => {
      let matcher: GrepRegexMatcher | undefined;
      try {
        const record = asArgumentRecord(params, "grep_search");
        rejectUnknownArguments(record, ["pattern", "path", "regex", "case_sensitive", "max_results"], "grep_search");
        const pattern = requireStringArgument(record, "pattern", "grep_search", MAX_PATTERN_LENGTH);
        if (pattern.length === 0) {
          throw workspaceError("TEAM_INVALID_ARGUMENT", "pattern must not be empty", { field: "pattern" });
        }
        const pathArgument = optionalStringArgument(record, "path", "grep_search", MAX_PATH_LENGTH) ?? "";
        const regex = optionalBooleanArgument(record, "regex", "grep_search") ?? false;
        const caseSensitive = optionalBooleanArgument(record, "case_sensitive", "grep_search") ?? false;
        const maxResults = optionalIntegerArgument(record, "max_results", "grep_search", 1, MAX_RESULT_ENTRIES) ?? DEFAULT_RESULT_ENTRIES;
        const compiled = compileGrepPattern(pattern, regex, caseSensitive);
        matcher = compiled.regex ? new GrepRegexMatcher(compiled) : undefined;
        const segments = validateWorkspaceRelativePath(pathArgument);
        assertPathAllowed(context, segments);
        const slice = new SearchSlice(signal);
        const resolved = resolveWorkspacePath(context, pathArgument, "any", false);
        const state = newTraversalState(MAX_VISITED_ENTRIES);
        const candidates: string[] = [];
        if (resolved.exists && resolved.stats !== null && resolved.stats.isFile()) {
          candidates.push(resolved.relative);
        } else if (resolved.exists) {
          await walkWorkspace(context, [resolved.relative], state, slice, (entry) => {
            if (entry.kind === "file") candidates.push(entry.relative);
          });
        }
        const lines: string[] = [];
        let filesSearched = 0;
        let filesMatched = 0;
        let matches = 0;
        let hits = 0;
        let skippedBinary = 0;
        let skippedLarge = 0;
        let skippedUnreadable = 0;
        let skippedLinked = 0;
        let bytes = 0;
        let budgetFull = false;
        for (const relative of candidates) {
          if (slice.aborted || budgetFull) break;
          // Check before resolution/read so every skip path spends a step too.
          const filePause = slice.checkpoint();
          if (filePause !== undefined && !(await filePause)) break;
          const absolute = resolveWorkspacePath(context, relative, "file", false).absolute;
          const file = readScanFile(absolute, MAX_GREP_FILE_BYTES);
          if (file.outcome === "too-large") {
            skippedLarge += 1;
            continue;
          }
          if (file.outcome === "linked") {
            skippedLinked += 1;
            continue;
          }
          if (file.outcome !== "ok") {
            skippedUnreadable += 1;
            continue;
          }
          if (looksBinary(file.buffer)) {
            skippedBinary += 1;
            continue;
          }
          const text = file.buffer.toString("utf8");
          const outcome = matcher === undefined ? runLiteralGrep(compiled, text) : await matcher.match(text, signal);
          // Worker matches already yield; don't count that wait as synchronous work.
          if (matcher !== undefined) slice.reset();
          filesSearched += 1;
          if (outcome.timedOut) {
            throw workspaceError(
              "TEAM_INVALID_ARGUMENT",
              "grep_search pattern took longer than " + GREP_MATCH_TIMEOUT_MS + " ms on \"" + relative + "\"; simplify it",
              { field: "pattern", reason: "pattern-timeout" },
            );
          }
          if (!outcome.ok) {
            throw workspaceError("TEAM_INVALID_ARGUMENT", "grep_search pattern failed: " + outcome.message, {
              field: "pattern",
              reason: "pattern-failed",
            });
          }
          if (outcome.matches.length === 0) continue;
          filesMatched += 1;
          const fileLines = splitTextLines(text);
          for (const index of outcome.matches) {
            // A clipped prefix may no longer match the configured whole-value redactor.
            const line = context.redact(fileLines[index] ?? "");
            const hit: GrepHit = { path: relative, line: index + 1, text: clipUtf8(line, MAX_GREP_ENTRY_BYTES).text };
            const formatted = formatHit(hit);
            const size = byteLengthOfString(formatted) + 1;
            if (bytes + size > MAX_RESULT_BYTES || hits >= maxResults) {
              budgetFull = true;
              break;
            }
            bytes += size;
            lines.push(formatted);
            hits += 1;
            matches += 1;
          }
        }
        const details: GrepSearchDetails = {
          pattern,
          regex,
          files_searched: filesSearched,
          files_matched: filesMatched,
          matches,
          hits,
          skipped_binary: skippedBinary,
          skipped_large: skippedLarge,
          skipped_unreadable: skippedUnreadable,
          skipped_linked: skippedLinked,
          truncated: budgetFull || state.truncated,
        };
        const body = lines.length === 0 ? "[no matches for " + pattern + "]" : lines.join("\n");
        return successResult(context, details.truncated ? body + TRUNCATION_MARKER : body, details);
      } catch (error) {
        return failureResult(context, error);
      } finally {
        await matcher?.dispose();
      }
    },
  };
}

/** Mints one find_files tool bound to the validated workspace context. */
function createFindFilesTool(context: WorkspaceContext): WorkspaceSearchTool {
  return {
    name: "find_files",
    label: "Find workspace files",
    description:
      "Finds files by name in the workspace and returns their workspace-relative paths. " +
      "The pattern matches one name at a time: \"*\" spans any run of characters, \"?\" is " +
      "one character, \"[...]\" and \"{a,b}\" are supported, and it never contains a path " +
      "separator. Hidden paths, symbolic links, files linked more than once and agent " +
      "state or version-control directories are never returned.",
    parameters: FIND_FILES_PARAMETERS,
    execute: async (_toolCallId, params, signal) => {
      try {
        const record = asArgumentRecord(params, "find_files");
        rejectUnknownArguments(record, ["pattern", "path", "max_results"], "find_files");
        const pattern = requireStringArgument(record, "pattern", "find_files", MAX_GLOB_LENGTH);
        if (pattern.length === 0) {
          throw workspaceError("TEAM_INVALID_ARGUMENT", "pattern must not be empty", { field: "pattern" });
        }
        if (pattern.includes("/") || pattern.includes("\\")) {
          throw workspaceError("TEAM_INVALID_ARGUMENT", "pattern must not contain a path separator", {
            field: "pattern",
            reason: "path-separator",
          });
        }
        const pathArgument = optionalStringArgument(record, "path", "find_files", MAX_PATH_LENGTH) ?? "";
        const maxResults = optionalIntegerArgument(record, "max_results", "find_files", 1, MAX_RESULT_ENTRIES) ?? DEFAULT_RESULT_ENTRIES;
        const compiled = parseGlobSegment(pattern);
        const segments = validateWorkspaceRelativePath(pathArgument);
        assertPathAllowed(context, segments);
        const slice = new SearchSlice(signal);
        const resolved = resolveWorkspacePath(context, pathArgument, "directory", false);
        const state = newTraversalState(MAX_VISITED_ENTRIES);
        const found: string[] = [];
        let total = 0;
        let budgetFull = false;
        const visit = (entry: DirectoryEntryInfo): void => {
          if (entry.kind !== "file" || entry.linked) return;
          if (!matchesGlobSegment(compiled, entry.name)) return;
          total += 1;
          if (found.length >= maxResults) {
            budgetFull = true;
            return;
          }
          found.push(entry.relative);
        };
        const outcome = await walkWorkspace(context, [resolved.relative], state, slice, visit);
        found.sort();
        const body = found.length === 0 ? "[no files match " + pattern + "]" : found.join("\n");
        const details: FindFilesDetails = {
          pattern,
          files_returned: found.length,
          total_files: Math.max(total, found.length),
          files_visited: outcome.entries,
          truncated: budgetFull || outcome.truncated,
        };
        return successResult(context, details.truncated ? body + TRUNCATION_MARKER : body, details);
      } catch (error) {
        return failureResult(context, error);
      }
    },
  };
}

/** Runs one local Git builtin without forwarding untrusted stderr to the model. */
async function runGit(
  context: WorkspaceContext,
  args: readonly string[],
  signal: AbortSignal | undefined,
): Promise<ProcessOutcome> {
  const root = workspaceRootReal(context);
  const gitDir = path.join(root, ".git");
  // A regular gitfile is used by linked worktrees, but never discover a parent repo or follow a link.
  let metadata: nodeFs.Stats | undefined;
  try {
    metadata = nodeFs.lstatSync(gitDir);
  } catch {
    // Use the same model-visible error for missing or inaccessible metadata.
  }
  if (metadata === undefined || (!metadata.isDirectory() && !metadata.isFile())) {
    throw workspaceError(
      "TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE", "No Git repository was found at the workspace root.",
      { reason: "not-a-git-repository" },
    );
  }
  const env = sanitizedEnv(context.baseEnv, context.redact);
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = GIT_NULL_DEVICE;
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";
  const outcome = await runProcess({
    program: resolveExecutable("git", env),
    args: [
      "--no-pager", "--no-replace-objects", "--git-dir=" + gitDir, "--work-tree=" + root,
      ...GIT_CONFIG.flatMap((entry) => ["-c", entry]),
      ...args,
    ],
    cwd: root,
    env,
    timeoutMs: context.gitTimeoutMs,
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    signal,
  });
  if (outcome.exitCode !== 0 || outcome.timedOut || outcome.aborted) {
    throw workspaceError(
      "TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE",
      "The workspace Git command could not be completed.",
      { reason: outcome.spawnError !== undefined ? "git-unavailable" : "git-failed", exit_code: outcome.exitCode },
    );
  }
  return outcome;
}

/** Yields only complete NUL-delimited records, never a clipped filename or key. */
function gitRecords(text: string): string[] {
  return text.split("\u0000").slice(0, -1);
}

/** Fail closed on executable drivers from local, included, or worktree Git config. */
async function assertGitSettingsAreSafe(context: WorkspaceContext, signal: AbortSignal | undefined): Promise<void> {
  const config = await runGit(context, ["config", "--null", "--name-only", "--list", "--includes"], signal);
  if (config.stdoutTruncated || (config.stdout.length > 0 && !config.stdout.endsWith("\u0000")) ||
      gitRecords(config.stdout).some((key) => /^(?:filter\..*\.(?:clean|smudge|process)|diff\..*\.(?:command|textconv))$/isu.test(key))) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "The repository configures external Git drivers or its settings could not be fully checked.",
      { reason: "unsafe-git-config" },
    );
  }
}

/** True only for an unprotected, canonical workspace path, including deleted files. */
function gitPathIsSafe(context: WorkspaceContext, candidate: string): boolean {
  if (candidate.length === 0 || candidate.includes("\ufffd") || gitLineIsProtected(context, candidate, context.redact)) {
    return false;
  }
  try {
    const { relative, stats } = resolveWorkspacePath(context, candidate, "any", true);
    return relative === candidate && (stats === null || (stats.isFile() && stats.nlink <= 1));
  } catch {
    return false;
  }
}

/** A caller scope is a literal path (or directory prefix), never a Git pattern. */
function gitScope(context: WorkspaceContext, pathArgument: string): readonly string[] {
  const segments = validateWorkspaceRelativePath(pathArgument);
  assertPathAllowed(context, segments);
  const relative = segments.join("/");
  if (relative.length === 0) return [];
  const pathspec = ":(top,literal)" + relative;
  if (byteLengthOfString(pathspec) > MAX_PATHSPEC_BYTES || segments.some((segment) => byteLengthOfString(segment) > 255)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path is too long for git", { field: "path", reason: "pathspec-too-long" });
  }
  resolveWorkspacePath(context, relative, "any", true);
  return [pathspec];
}

/** Mints one git_status tool bound to the validated workspace context. */
function createGitStatusTool(context: WorkspaceContext): WorkspaceSearchTool {
  return {
    name: "git_status",
    label: "Show git status",
    description:
      "Reports the branch, upstream, divergence and changed files of the workspace repository. " +
      "Git runs read-only; repositories with external drivers are refused and protected paths are omitted.",
    parameters: GIT_STATUS_PARAMETERS,
    execute: async (_toolCallId, params, signal) => {
      try {
        const record = asArgumentRecord(params, "git_status");
        rejectUnknownArguments(record, ["path"], "git_status");
        const scope = gitScope(context, optionalStringArgument(record, "path", "git_status", MAX_PATH_LENGTH) ?? "");
        await assertGitSettingsAreSafe(context, signal);
        const status = await runGit(context, [
          "status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all",
          "--ignore-submodules=all", "--", ...scope,
        ], signal);
        let branch: string | null = null;
        let upstream: string | null = null;
        let ahead = 0;
        let behind = 0;
        let staged = 0;
        let unstaged = 0;
        let untracked = 0;
        const lines: string[] = [];
        for (const raw of gitRecords(status.stdout)) {
          if (raw.startsWith("# branch.head ")) {
            const head = raw.slice("# branch.head ".length);
            if (head !== "(detached)" && !gitLineIsProtected(context, head, context.redact)) branch = head;
          } else if (raw.startsWith("# branch.upstream ")) {
            const name = raw.slice("# branch.upstream ".length);
            if (!gitLineIsProtected(context, name, context.redact)) upstream = name;
          } else if (raw.startsWith("# branch.ab ")) {
            const counts = /^# branch\.ab \+(\d+) -(\d+)$/u.exec(raw);
            if (counts !== null) {
              ahead = Number(counts[1]);
              behind = Number(counts[2]);
            }
          } else {
            const fields = raw.split(" ");
            const kind = fields[0];
            const pathStart = kind === "?" ? 1 : kind === "1" ? 8 : kind === "u" ? 10 : null;
            if (pathStart === null) continue;
            const changed = fields.slice(pathStart).join(" ");
            if (!gitPathIsSafe(context, changed)) continue;
            const code = kind === "?" ? "??" : (fields[1] ?? "").replace(/\./gu, " ");
            if (code.length !== 2) continue;
            lines.push(code + " " + changed);
            if (kind === "?") untracked += 1;
            else {
              if (code[0] !== " ") staged += 1;
              if (code[1] !== " ") unstaged += 1;
            }
          }
        }
        const extras: string[] = [];
        if (upstream !== null) {
          extras.push("upstream " + upstream);
          if (ahead > 0) extras.push("ahead " + ahead);
          if (behind > 0) extras.push("behind " + behind);
        }
        const header = (branch === null ? "HEAD (detached)" : "On branch " + branch) +
          (extras.length === 0 ? "" : " (" + extras.join(", ") + ")");
        const details: GitStatusDetails = {
          branch, upstream, ahead: upstream === null ? 0 : ahead, behind: upstream === null ? 0 : behind,
          entries: lines.length, staged, unstaged, untracked, truncated: status.stdoutTruncated,
        };
        const body = lines.length === 0 ? "[clean working tree]" : lines.join("\n");
        return successResult(context, header + "\n" + body + (details.truncated ? TRUNCATION_MARKER : ""), details);
      } catch (error) {
        return failureResult(context, error);
      }
    },
  };
}

/** Escapes a glob and forces exact file matching rather than Git’s directory-prefix matching. */
function exactGitPathspec(relative: string): string {
  // Escaping the first character also prevents Git treating the pattern as a directory prefix.
  const escaped = relative.replace(/(^.|[\\*?\[\]])/gu, "\\$&");
  return ":(top,glob)" + escaped;
}

/** Lists changed names first and authorizes the exact paths before requesting patch content. */
async function diffPathspecs(
  context: WorkspaceContext,
  args: readonly string[],
  scope: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{ pathspecs: string[]; truncated: boolean }> {
  const names = await runGit(context, [...args, "--name-only", "-z", "--", ...scope], signal);
  const pathspecs: string[] = [];
  let truncated = names.stdoutTruncated;
  let bytes = 0;
  for (const relative of gitRecords(names.stdout)) {
    if (!gitPathIsSafe(context, relative)) continue;
    const pathspec = exactGitPathspec(relative);
    const size = byteLengthOfString(pathspec) + 1;
    if (size > MAX_PATHSPEC_BYTES) {
      truncated = true;
      continue;
    }
    if (pathspecs.length >= MAX_DIFF_PATHS || bytes + size > MAX_DIFF_PATHSPEC_BYTES) {
      truncated = true;
      break;
    }
    pathspecs.push(pathspec);
    bytes += size;
  }
  return { pathspecs, truncated };
}

/** Mints one git_diff tool bound to the validated workspace context. */
function createGitDiffTool(context: WorkspaceContext): WorkspaceSearchTool {
  return {
    name: "git_diff",
    label: "Show git diff",
    description:
      "Returns the staged or unstaged diff of the workspace repository, bound to max_bytes with " +
      "a truncation marker. Set staged to true to diff the index against HEAD; otherwise the " +
      "working tree is diffed against the index. Git runs read-only, refuses external drivers, " +
      "and generates patches only for unprotected paths.",
    parameters: GIT_DIFF_PARAMETERS,
    execute: async (_toolCallId, params, signal) => {
      try {
        const record = asArgumentRecord(params, "git_diff");
        rejectUnknownArguments(record, ["path", "staged", "max_bytes"], "git_diff");
        const pathArgument = optionalStringArgument(record, "path", "git_diff", MAX_PATH_LENGTH) ?? "";
        const staged = optionalBooleanArgument(record, "staged", "git_diff") ?? false;
        const maxBytes = optionalIntegerArgument(record, "max_bytes", "git_diff", MIN_DIFF_BYTES, MAX_GIT_OUTPUT_BYTES) ?? DEFAULT_DIFF_BYTES;
        const scope = gitScope(context, pathArgument);
        await assertGitSettingsAreSafe(context, signal);
        const args = [
          "diff", ...(staged ? ["--cached"] : []), "--no-renames", "--no-ext-diff", "--no-textconv",
          "--no-relative", "--ignore-submodules=all", "--no-color",
        ];
        const { pathspecs, truncated } = await diffPathspecs(context, args, scope, signal);
        const details: GitDiffDetails = {
          path: pathArgument.length === 0 ? null : pathArgument, staged, max_bytes: maxBytes,
          files_changed: 0, insertions: 0, deletions: 0, bytes: 0, truncated,
        };
        let body = "[no changes]";
        if (pathspecs.length > 0) {
          const paths = ["--", ...pathspecs];
          const patch = await runGit(context, [
            ...args, "--patch", "--unified=0", "--inter-hunk-context=0", "--src-prefix=a/", "--dst-prefix=b/", ...paths,
          ], signal);
          const stat = await runGit(context, [...args, "--numstat", "-z", ...paths], signal);
          for (const entry of gitRecords(stat.stdout)) {
            const counts = /^(\d+|-)\t(\d+|-)\t/u.exec(entry);
            if (counts === null) continue;
            details.files_changed += 1;
            details.insertions += counts[1] === "-" ? 0 : Number(counts[1]);
            details.deletions += counts[2] === "-" ? 0 : Number(counts[2]);
          }
          const sanitized = sanitizeGitOutput(context, patch.stdout, context.redact);
          const clipped = clipUtf8(sanitized.text, maxBytes);
          if (clipped.text.trim().length > 0) body = clipped.text;
          details.bytes = byteLengthOfString(clipped.text);
          details.truncated ||= clipped.truncated || patch.stdoutTruncated || stat.stdoutTruncated || sanitized.redacted > 0;
        }
        return successResult(context, details.truncated ? body + TRUNCATION_MARKER : body, details);
      } catch (error) {
        return failureResult(context, error);
      }
    },
  };
}
/**
 * Mints the discovery tools (SPEC Phase 3.3, items 1-5) that are allowed here.
 *
 * Only the five local discovery tools are mounted; read_file, edit_file,
 * write_file, run_command, web_fetch, web_search and team_send_message are
 * composed by the runtime from their own factories. Every mounted tool reports
 * its redacted text and details, and a refused or failed call becomes a redacted
 * error result instead of an exception.
 */
export function createWorkspaceSearchTools(options: WorkspaceToolsOptions): WorkspaceSearchTool[] {
  const { context, allowedTools } = createContext(options);
  const factories: ReadonlyArray<readonly [WorkspaceToolName, (context: WorkspaceContext) => WorkspaceSearchTool]> = [
    ["list_dir", createListDirTool],
    ["grep_search", createGrepSearchTool],
    ["find_files", createFindFilesTool],
    ["git_status", createGitStatusTool],
    ["git_diff", createGitDiffTool],
  ];
  const tools: WorkspaceSearchTool[] = [];
  for (const [name, factory] of factories) {
    if (!allowedTools.has(name)) continue;
    tools.push(factory(context));
  }
  return tools;
}

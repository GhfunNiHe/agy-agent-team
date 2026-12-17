import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { installedPluginName } from "../installed-plugin.js";

/** Upper bound for one hook input payload; oversized input fails open. */
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
/** Safety net so a hook can never hang Antigravity waiting on stdin. */
const MAX_STDIN_WAIT_MS = 2_000;
/** Upper bound for a workspace/state file read from a hook process. */
const MAX_STATE_BYTES = 2 * 1024 * 1024;
/** Deepest ascent when resolving a not-yet-existing path through its ancestors. */
const MAX_ANCESTOR_WALK = 256;

export interface HookWorkspace {
  /** Canonical workspace root (realpath, symlink free). */
  root: string;
  /** Canonical agent working directory inside the workspace. */
  cwd: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length === 0 ? null : text;
}

/** Accepts decoded text or the host's one JSON-string encoding of a tool argument. */
export function toolText(value: unknown): string | null {
  return textField(decodeToolText(textField(value)));
}

/** Unwraps wire text without normalizing identifiers. */
function decodeToolText(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 * 1024) return null;
  if (!value.startsWith('"')) return value;
  try {
    const decoded: unknown = JSON.parse(value);
    return typeof decoded === "string" && decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/** Reads one JSON hook payload; malformed or oversized input returns null. */
export async function readHookPayload(): Promise<Record<string, unknown> | null> {
  const text = await readBoundedStdin();
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Reads stdin as UTF-8 with a hard byte cap and a short wall-clock deadline. */
function readBoundedStdin(): Promise<string | null> {
  return new Promise((finish) => {
    const chunks: string[] = [];
    let bytes = 0;
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.destroy();
      } catch {
        // The stream is already closed.
      }
      finish(value);
    };
    const timer = setTimeout(() => settle(null), MAX_STDIN_WAIT_MS);
    timer.unref();
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk: string) => {
        bytes += Buffer.byteLength(chunk, "utf8");
        if (bytes > MAX_HOOK_INPUT_BYTES) {
          settle(null);
          return;
        }
        chunks.push(chunk);
      });
      process.stdin.on("end", () => settle(chunks.join("")));
      process.stdin.on("error", () => settle(null));
    } catch {
      settle(null);
    }
  });
}

/** Writes exactly one compact JSON line to stdout; stdout failures are ignored. */
export function emitHookJson(payload: Record<string, unknown>): void {
  try {
    writeSync(1, JSON.stringify(payload) + "\n");
  } catch {
    // A closed stdout must never fail the host process.
  }
}

/** PreToolUse fail-open decision; the default policy still applies. */
export function emitAllow(): void {
  emitHookJson({ decision: "allow" });
}

/** PostToolUse / PreInvocation / Stop fail-open response. */
export function emitEmpty(): void {
  emitHookJson({});
}

/** Resolves the hook workspace from official cwd + workspacePaths fields. */
export function resolveHookWorkspace(input: Record<string, unknown>): HookWorkspace | null {
  const cwdText = textField(input.cwd);
  if (cwdText === null || !isAbsolute(cwdText)) return null;
  const workspacePaths = input.workspacePaths;
  if (!Array.isArray(workspacePaths)) return null;
  const cwd = canonicalExistingPath(cwdText);
  if (cwd === null) return null;
  for (const entry of workspacePaths) {
    if (typeof entry !== "string") continue;
    if (!isAbsolute(entry)) continue;
    const root = canonicalExistingPath(entry);
    if (root === null) continue;
    if (isPathInside(root, cwd)) return { root, cwd };
  }
  return null;
}

/** Realpaths an existing path; symlinks are resolved, missing paths fail. */
export function canonicalExistingPath(value: string): string | null {
  try {
    const stats = statSync(value);
    if (!stats.isDirectory() && !stats.isFile()) return null;
    return realpathSync.native(value);
  } catch {
    return null;
  }
}

/** True when path components only match case-insensitively (win32). */
function isCaseInsensitivePlatform(): boolean {
  return process.platform === "win32";
}

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/**
 * Rejects NTFS alternate data streams and Win32 device aliases. The drive
 * segment (first split segment) is allowed; every other segment must be clean.
 */
function hasUnsafeWindowsPath(rawPath: string): boolean {
  const segments = rawPath.split(/[\\/]+/u);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    if (segment.length === 0) continue;
    if (index === 0 && /^[A-Za-z]:$/u.test(segment)) continue;
    if (segment.includes(":")) return true;
    if (WINDOWS_DEVICE_NAME.test(segment)) return true;
  }
  return false;
}

/** True when target is root itself or an ancestor-sandboxed descendant of root. */
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

export interface WriteTarget {
  /** Absolute, symlink-free target path. */
  absolute: string;
  /** Workspace-relative target path with forward slashes. */
  relativePath: string;
}

/** Classifies a file tool Path without following links outside the workspace. */
export type WriteTargetResolution =
  | { kind: "inside"; target: WriteTarget }
  | { kind: "outside" }
  | { kind: "unknown" };

/**
 * Resolves a possibly missing path via its nearest existing ancestor. Missing
 * segments are appended to the ancestor's realpath, so links and junctions
 * compare against where they lead. A dangling or unreadable component is not
 * a provably safe place to create a file.
 */
function resolveThroughAncestors(candidate: string): string | null {
  const missing: string[] = [];
  let current = candidate;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth += 1) {
    try {
      // Walk past missing entries, not arbitrary lstat errors such as EACCES.
      const stats = lstatSync(current, { throwIfNoEntry: false });
      if (stats !== undefined) {
        if (missing.length > 0 && !stats.isSymbolicLink() && !stats.isDirectory()) return null;
        return resolve(realpathSync.native(current), ...missing);
      }
    } catch {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    missing.unshift(basename(current));
    current = parent;
  }
  return null;
}

/** Classifies a recognized but unresolvable target like an outside path. */
export function classifyWriteTarget(
  workspace: HookWorkspace,
  rawPath: string,
): WriteTargetResolution {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return { kind: "unknown" };
  if (trimmed.startsWith("~") || hasUnsafeWindowsPath(trimmed)) return { kind: "outside" };
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(workspace.cwd, trimmed);
  const absolute = resolveThroughAncestors(candidate);
  if (absolute === null || !isPathInside(workspace.root, absolute)) return { kind: "outside" };
  return {
    kind: "inside",
    target: {
      absolute,
      relativePath: relative(workspace.root, absolute).replaceAll("\\", "/"),
    },
  };
}

/** Resolves an in-workspace write target; outside or unknown paths are null. */
export function resolveWriteTarget(
  workspace: HookWorkspace,
  rawPath: string,
): WriteTarget | null {
  const resolution = classifyWriteTarget(workspace, rawPath);
  return resolution.kind === "inside" ? resolution.target : null;
}

/** True when a workspace-relative target is covered by one declared write scope. */
export function writeTargetInScopes(scopes: readonly string[], relativePath: string): boolean {
  // Scopes only fold case on a case-insensitive filesystem: on POSIX "Src/a.ts"
  // must not authorize "src/a.ts".
  const fold = isCaseInsensitivePlatform() ? (value: string) => value.toLowerCase() : (value: string) => value;
  const target = fold(relativePath);
  for (const scope of scopes) {
    const normalized = fold(scope.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, ""));
    if (normalized.length === 0) continue;
    if (target === normalized || target.startsWith(normalized + "/")) return true;
  }
  return false;
}

/** Reads one bounded regular JSON state file; symlinks and oversized files fail. */
export function readJsonStateFile(filePath: string): Record<string, unknown> | null {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_STATE_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Keeps a diagnostic reason short and free of paths, prompts and tool arguments. */
export function safeReason(reason: string): string {
  const text = reason.replace(/[\r\n]+/gu, " ").trim();
  return text.length <= 240 ? text : text.slice(0, 240);
}

const TASK_BOARD_SERVER = installedPluginName === null ? null : `${installedPluginName}_task-board`;

/** Reads a tool name only if the exact eager or lazy server identity is ours. */
export function taskBoardToolOf({ name, args }: HookToolCall): string | null {
  if (TASK_BOARD_SERVER === null) return null;
  if (name === "call_mcp_tool") {
    if (decodeToolText(args.ServerName ?? args.serverName) !== TASK_BOARD_SERVER) return null;
    return decodeToolText(args.ToolName ?? args.toolName);
  }
  const prefix = `mcp_${TASK_BOARD_SERVER}_`;
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null;
}

/** Parses the lazy call_mcp_tool Arguments field, which is an object or JSON string. */
export function parseLazyArguments(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value !== "string" || value.length === 0 || value.length > 64 * 1024) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface HookToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** Reads toolCall from a hook payload without trusting its shape. */
export function toolCallOf(input: Record<string, unknown>): HookToolCall | null {
  const toolCall = input.toolCall;
  if (!isRecord(toolCall)) return null;
  const name = toolCall.name;
  if (typeof name !== "string" || name.trim().length === 0) return null;
  const args: unknown = toolCall.args;
  return { name, args: isRecord(args) ? args : {} };
}

/** File tools use `Path`; some Antigravity hosts JSON-encode each argument. */
export function writablePathOf(args: Record<string, unknown>): string | null {
  return toolText(args.Path ?? args.path);
}

export const HOOK_INPUT_LIMIT = MAX_HOOK_INPUT_BYTES;
export const STATE_LIMIT = MAX_STATE_BYTES;

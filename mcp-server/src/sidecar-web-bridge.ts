/**
 * Sidecar Web bridge (v0.4.0 M2).
 *
 * One self-contained Node module that lets the local Sidecar Web UI
 * (`sidecars/team-wake/web-ui.mjs`) serve the same board surface that the MCP
 * Apps view gets from the MCP server: bootstrap/selection, snapshots, member
 * transcripts, task diffs, approval and Sidecar settings, board archive and
 * cleanup, model/Web provider settings, avatars, and an optional read-only tail
 * of the native Antigravity transcripts.
 *
 * Design rules:
 * - no duplicated business logic: every tool delegates to the module the MCP
 *   server itself uses (`board-recovery`, `snapshot`, `task-diff`, `approval`,
 *   `wake-queue`, `provider-settings`, `web-config`, `avatars`,
 *   `avatar-pack-import`, `transcripts`), so HTTP and MCP can never drift;
 * - read-only by construction: the only writes are the settings/archive/approval
 *   operations the UI already offers, each of which is delegated to its owner;
 * - the native transcript tail is strictly optional: a missing file, a permission
 *   error, a non-UUID conversation, a symlink or an unexpected JSONL shape all
 *   degrade to "no entries" and never throw, never block and never leak a raw
 *   provider payload, because only a compact redacted summary is kept;
 * - credentials never cross the boundary: every string that leaves this module is
 *   redacted by the same redactor the MCP server uses.
 *
 * This module is bundled by `scripts/build.mjs` to `dist/sidecar/web-bridge.cjs`;
 * it is also importable as ESM/CJS source for tests.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { APPROVAL_MODES } from "./approval.js";
import { validateExternal } from "./tools/validate.js";
import { redactCredentialShapes, loadModelRegistry } from "./external/config.js";
import type { Redactor } from "./external/config.js";
import { executionDirectory, scanExecutionSnapshots, type ExecutionSnapshot } from "./external/execution-registry.js";
import { TranscriptStore } from "./external/transcripts.js";
import { createWebRedactor, type WebConfigChange, type WebDraft } from "./external/web-config.js";
import { ACTIVITY_FILE_NAME, NATIVE_BINDINGS_FILE_NAME, readBoardActivity } from "./activity.js";
import { PLUGIN_VERSION, type UiNode } from "./ui/contract.js";
import type { DoctorFixActionId } from "./doctor.js";
import {
  forwardRuntimeControlTool,
  listRuntimeControlDescriptors,
  probeRuntimeBoardMembers,
  probeRuntimeControl,
  RUNTIME_CONTROL_TOOLS,
  type RuntimeControlMemberView,
} from "./runtime-control.js";
import { memberCapability, replaceMemberContinuationEvidence, replaceMemberRuntimeEvidence, type MemberCapability } from "./external/member-capabilities.js";
import {
  loadRuntimePolicySettings,
  readConfigBytes,
  resolveRuntimePolicy,
  sameConfigVersion,
  saveRuntimePolicyPatch,
  type RuntimePolicyPatch,
} from "./runtime-policy.js";
import { resolveStateDir, TaskBoard } from "./task-board.js";
import { normalizeBoardId, TeamError } from "./types.js";
import { uiI18n, type UiI18nDescriptor } from "./ui/display-helpers.js";
import { enableSidecarConfig, requireWakeSidecarId, wakeSidecarSettings } from "./wake-queue.js";
import {
  archiveBoard,
  cleanupCompletedBoards,
  isBoardArchived,
  isTempWorkspacePath,
  pickPreferredBoard,
  readActiveWorkspace,
  recentBoards,
  rememberActiveWorkspace,
  rememberBoard,
  sameWorkspace,
  scanWorkspaceBoards,
  shouldSkipBoardCleanup,
  type AvailableBoard,
} from "./ui/board-recovery.js";
import { AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS } from "./ui/contract.js";
import { buildUiSnapshot, readPlanDetail, readTaskListPage } from "./ui/snapshot.js";

/** Default directory of the Antigravity brain (native transcripts). */
const DEFAULT_BRAIN_DIR = join(".gemini", "antigravity", "brain");
/** Compact summaries kept per bound native member. */
const MAX_NATIVE_ENTRIES = 40;
/** Largest byte chunk read from one transcript per poll. */
const MAX_TAIL_BYTES = 64 * 1024;
/** Largest accepted `native-bindings.json`. */
const MAX_BINDINGS_BYTES = 256 * 1024;
/** Longest redacted summary text kept per native entry. */
const MAX_NATIVE_TEXT = 400;
/** Upper bound of PNG files staged by one avatar pack import batch. */
const MAX_IMPORT_FILES = 127;
/** Longest accepted JSONL line before it is skipped. */
const MAX_TRANSCRIPT_LINE_BYTES = 16 * 1024;
/** Upper bound of boards returned by one bootstrap/list call. */
const MAX_BOARDS = 256;
const BOARD_CACHE_LIMIT = 64;
const TRANSCRIPT_CACHE_LIMIT = 32;
/** Upper bound of workspace roots scanned by one bootstrap call. */
const MAX_ROOTS = 10;
/** One never-aborted signal for internal scans. */
const NEVER_ABORTED = new AbortController().signal;
const READ_FLAGS = constants.O_RDONLY
  | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
const CONVERSATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MEMBER_ID_PATTERN = /^(?:ext:|native:)?[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** Constructor options of {@link createSidecarWebBridge}. */
export interface SidecarWebBridgeOptions {
  /** Board state directory; defaults to the server default (`.agent-team`). */
  readonly stateDir?: string;
  /** Home directory used for global settings and the wake Sidecar. */
  readonly home?: string;
  /** Environment used for provider and web credentials. */
  readonly env?: NodeJS.ProcessEnv;
  /** Antigravity brain directory; defaults to `<home>/.gemini/antigravity/brain`. */
  readonly brainDir?: string;
}

/** Per-call context supplied by the HTTP/SSE layer. */
export interface SidecarWebToolContext {
  /** Requested subset, never a source of workspace authority. */
  readonly workspaceRoots?: readonly string[];
  /** Bound Lead conversation, used for board preference. */
  readonly conversationId?: string;
  readonly signal?: AbortSignal;
}

/** One compact, redacted native transcript line. */
export interface NativeSubagentActivityEntry {
  kind: "user" | "assistant" | "tool" | "system";
  text: string;
  tool?: string;
  at?: string;
}

/** Tail state of one bound native member. */
export interface NativeSubagentActivity {
  member_id: string;
  conversation_id: string;
  role: string;
  /** True once the transcript was readable at least once. */
  available: boolean;
  updated_at: string;
  entries: NativeSubagentActivityEntry[];
}

/** The bridge surface consumed by the Sidecar web UI. */
export interface SidecarWebBridge {
  isWorkspaceAuthorized(workspaceRoot: string): boolean;
  handleTool(
    name: string,
    args: Record<string, unknown>,
    context?: SidecarWebToolContext,
  ): Promise<Record<string, unknown>>;
  readNativeSubagentActivity(workspaceRoot: string, boardId: string): Promise<NativeSubagentActivity[]>;
  getBoardWatchPaths(workspaceRoot: string, boardId: string): string[];
  /** Closes every cached board journal. */
  close(): Promise<void>;
}

interface CachedBoard {
  board: TaskBoard;
  leases: number;
}

function pathCacheKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

interface NativeTailState {
  offset: number;
  entries: NativeSubagentActivityEntry[];
  available: boolean;
  updatedAt: string;
}

function invalid(
  message: string, key: string, details: Record<string, unknown> = {}, params?: UiI18nDescriptor["params"],
): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", message, { ...details, message_i18n: uiI18n(key, params) });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copies any value object into a plain result record. */
function plain(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function requiredText(value: unknown, field: string, maxLength = 4096): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalid(field + " must be a non-empty string", "backend.sidecar.error.missingString", { field }, { field });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw invalid(field + " is too long", "backend.sidecar.error.stringTooLong", { field, max_length: maxLength }, { field });
  return trimmed;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(field + " must be a boolean", "backend.sidecar.error.expectedBoolean", { field }, { field });
  return value;
}

function optionalInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(field + " must be an integer between " + min + " and " + max, "backend.sidecar.error.expectedInteger", { field }, { field, min, max });
  }
  return value;
}

function requireScope(value: unknown): "global" | "workspace" {
  // The MCP server and the Web UI must behave identically: an omitted scope is global.
  if (value === undefined) return "global";
  if (value === "global" || value === "workspace") return value;
  throw invalid("scope must be global or workspace", "backend.sidecar.error.scope", { field: "scope" });
}

/** Absolute, normalized workspace root; never a relative path or a traversal. */
function requireRoot(value: unknown): string {
  const text = requiredText(value, "workspace_root", 4096);
  if (!isAbsolute(text)) throw invalid("workspace_root must be an absolute path", "backend.sidecar.error.workspacePath", { field: "workspace_root" });
  return resolve(text);
}

function optionalRoot(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 4096) return null;
  const text = value.trim();
  return isAbsolute(text) ? resolve(text) : null;
}

function requireBoardId(value: unknown): string {
  return normalizeBoardId(requiredText(value, "board_id", 64));
}

function clip(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

function redactText(text: string, redact: Redactor, limit: number): string {
  let value: string;
  try {
    value = redact(text);
  } catch {
    return "[redacted]";
  }
  return clip(value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ").trim(), limit);
}

/** Reads one bounded private regular file, or null when it is unsafe or absent. */
async function readPrivateText(target: string, limit: number): Promise<string | null> {
  let before;
  try {
    before = await lstat(target);
  } catch {
    return null;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size > limit) return null;
  let handle;
  try {
    handle = await open(target, READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size > limit) return null;
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Kinds of transcript lines that are worth one compact UI line. */
function transcriptKindOf(value: unknown): NativeSubagentActivityEntry["kind"] | null {
  if (typeof value !== "string") return null;
  const kind = value.toLowerCase();
  if (kind === "user" || kind === "human") return "user";
  if (kind === "assistant" || kind === "model" || kind === "agent") return "assistant";
  if (kind === "tool" || kind === "tool_call" || kind === "tool_result") return "tool";
  if (kind === "system" || kind === "info") return "system";
  return null;
}

function firstString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Maps one JSONL record of `transcript.jsonl` to at most one compact entry.
 *
 * The Antigravity transcript is a host-owned format and may change; anything that
 * does not look like a known line is silently ignored instead of failing the poll.
 */
function nativeEntryOf(line: string, redact: Redactor): NativeSubagentActivityEntry | null {
  if (line.length === 0 || Buffer.byteLength(line, "utf8") > MAX_TRANSCRIPT_LINE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const nested = isRecord(parsed.message) ? parsed.message : undefined;
  const source = nested ?? parsed;
  const roleText = source.role ?? parsed.role ?? parsed.type ?? parsed.kind;
  const kind = transcriptKindOf(roleText);
  if (kind === null) return null;
  // The line cap already bounds these inputs; crop only after redacting them.
  const text = firstString(source.text) ?? firstString(source.content) ?? firstString(parsed.text) ?? "";
  const tool = kind === "tool"
    ? firstString(source.name) ?? firstString(parsed.name) ?? firstString(source.tool)
    : undefined;
  const at = firstString(parsed.timestamp) ?? firstString(parsed.at);
  const summary = redactText(text, redact, MAX_NATIVE_TEXT);
  if (summary.length === 0 && tool === undefined) return null;
  const entry: NativeSubagentActivityEntry = { kind, text: summary };
  if (tool !== undefined) entry.tool = redactText(tool, redact, 80);
  if (at !== undefined && Number.isFinite(Date.parse(at))) entry.at = new Date(Date.parse(at)).toISOString();
  return entry;
}

/**
 * Creates one bridge instance. The instance owns its board journals and the
 * in-memory native tail cursors, so the Sidecar can keep it for the whole process.
 */
export function createSidecarWebBridge(options: SidecarWebBridgeOptions = {}): SidecarWebBridge {
  const stateDir = options.stateDir ?? ".agent-team";
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const approvalHost = { env, home };
  const globalConfigPath = join(home, ".gemini", "config", "agent-team", "models.json");
  const brainDir = options.brainDir ?? join(home, DEFAULT_BRAIN_DIR);
  const boards = new Map<string, CachedBoard>();
  // An evicted board with an active borrower remains usable until its last lease ends.
  const evictedBoards = new Map<string, CachedBoard>();
  const pendingBoardCloses = new Set<Promise<void>>();
  let boardLeases = 0;
  let onBoardsIdle: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const transcripts = new Map<string, TranscriptStore>();
  const nativeTails = new Map<string, { revision: string; tails: Map<string, NativeTailState> }>();
  const revisionKey = randomBytes(32);
  // The avatar pack importer binds each in-memory import session to the caller that
  // opened it. This bridge instance is that caller for the whole process, so it uses
  // one fixed owner label instead of an opaque per-view label.
  const viewLabel = "sidecar-web-ui";

  function signalOf(context: SidecarWebToolContext | undefined): AbortSignal {
    return context?.signal ?? NEVER_ABORTED;
  }

  // Only server-owned sources establish trust. Resolve aliases of *known* roots,
  // never stat or realpath an arbitrary caller-supplied candidate to authorize it.
  function knownRoots(recent = recentBoards(home)): string[] {
    const roots = [readActiveWorkspace(home)?.workspace_root, env.AGENT_TEAM_WORKSPACE_ROOT,
      ...listRuntimeControlDescriptors(home).map(item => item.workspaceRoot),
      ...recent.map(item => item.workspace_root)];
    return roots.map(optionalRoot).filter((root): root is string => root !== null);
  }

  function isWorkspaceAuthorized(workspaceRoot: string, roots = knownRoots()): boolean {
    const requested = optionalRoot(workspaceRoot);
    if (requested === null) return false;
    if (roots.some(root => sameWorkspace(root, requested))) return true;
    return roots.some(root => {
      try { return sameWorkspace(realpathSync(root), requested); } catch { return false; }
    });
  }

  function assertAuthorized(value: unknown, roots = knownRoots()): void {
    if (!isWorkspaceAuthorized(requireRoot(value), roots)) {
      throw new TeamError("TEAM_UNAUTHORIZED", "This workspace is unavailable in the current app.", { message_i18n: uiI18n("backend.sidecar.error.workspaceUnavailable") });
    }
  }

  /** Resolve current credentials per request; only the config files are cached. */
  function redactorFor(workspaceRoot: string, modelRedact?: Redactor): Redactor {
    let configured = modelRedact ?? redactCredentialShapes;
    try {
      if (modelRedact === undefined) configured = loadModelRegistry(workspaceRoot, { env, globalConfigPath }).redact;
    } catch { /* A broken model config must not disable Web redaction. */ }
    try {
      configured = createWebRedactor({ workspaceRoot, env, home }, configured);
    } catch { /* Keep model redaction if Web cannot be loaded. */ }
    return (text) => redactCredentialShapes(configured(text));
  }

  function nativeRedactionRevision(root: string): string | null {
    const digest = createHmac("sha256", revisionKey);
    // Custom model/Web rows can name any ENV variable. Keep only a private
    // process-keyed digest for invalidation; never cache values or call getters.
    for (const name of Object.getOwnPropertyNames(env)) {
      const value: unknown = Object.getOwnPropertyDescriptor(env, name)?.value;
      digest.update(JSON.stringify([name, typeof value === "string" ? value : null]));
    }
    let configHome = resolve(home);
    try {
      configHome = realpathSync.native(configHome);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    // Web redaction also reads model settings through ConfigFiles (1 MiB),
    // even when the smaller model registry reader rejects the same file.
    const maxConfigBytes = 1024 * 1024;
    const scopes = [
      [configHome, [".gemini", "config", "agent-team"]],
      [root, [".agent-team"]],
    ] as const;
    // File metadata alone cannot detect equal-size writes on coarse filesystems.
    // Use bounded bytes from a checked descriptor; never keep the bytes in tails.
    const statOptions = { bigint: true } as const;
    try {
      for (const [base, parents] of scopes) {
        let directory = base;
        let missingParent = false;
        // Match ConfigFiles below the canonical root. The registry can also
        // read linked global models, but those reads cannot qualify for caching.
        for (const segment of parents) {
          directory = join(directory, segment);
          const parent = lstatSync(directory, { throwIfNoEntry: false });
          if (parent === undefined) {
            missingParent = true;
            break;
          }
          if (!parent.isDirectory() || parent.isSymbolicLink()) return null;
        }
        for (const name of ["models.json", "web-tools.json"]) {
          const path = join(directory, name);
          // Only ENOENT on the initial lookup means absence. An observed
          // file disappearing during validation makes the revision unknown.
          const before = missingParent ? undefined : lstatSync(path, { ...statOptions, throwIfNoEntry: false });
          if (before === undefined) {
            digest.update("-:");
            continue;
          }
          if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.size > maxConfigBytes) return null;
          if (!sameWorkspace(realpathSync.native(path), path)) return null;
          const fd = openSync(path, READ_FLAGS);
          try {
            const opened = fstatSync(fd, statOptions);
            if (!sameConfigVersion(before, opened) || !sameWorkspace(realpathSync.native(path), path)) return null;
            const { bytes } = readConfigBytes(fd, opened);
            digest.update(`${bytes.length}:`).update(bytes);
          } finally {
            closeSync(fd);
          }
        }
      }
    } catch {
      return null;
    }
    return digest.digest("hex");
  }

  function closeBoard(board: TaskBoard): void {
    const pending = board.close().catch(() => undefined);
    pendingBoardCloses.add(pending);
    void pending.then(() => pendingBoardCloses.delete(pending));
  }

  async function withBoard<T>(workspaceRoot: string, boardId: string, run: (board: TaskBoard) => Promise<T>): Promise<T> {
    if (closing !== undefined) throw new TeamError("TEAM_CONFLICT", "The Sidecar board cache is closing.");
    const key = JSON.stringify([workspaceRoot, boardId]);
    const entry = boards.get(key) ?? evictedBoards.get(key)
      ?? { board: new TaskBoard({ workspaceRoot, boardId, stateDir }), leases: 0 };
    boards.delete(key);
    evictedBoards.delete(key);
    boards.set(key, entry);
    entry.leases += 1;
    boardLeases += 1;
    if (boards.size > BOARD_CACHE_LIMIT) {
      const [oldestKey, oldest] = boards.entries().next().value!;
      boards.delete(oldestKey);
      if (oldest.leases === 0) closeBoard(oldest.board);
      else evictedBoards.set(oldestKey, oldest);
    }
    try {
      return await run(entry.board);
    } finally {
      entry.leases -= 1;
      if (entry.leases === 0 && evictedBoards.delete(key)) closeBoard(entry.board);
      boardLeases -= 1;
      if (boardLeases === 0) onBoardsIdle?.();
    }
  }

  /** Board + workspace of one request; both arguments are mandatory and validated. */
  function withRequestBoard<T>(args: Record<string, unknown>, run: (board: TaskBoard) => Promise<T>): Promise<T> {
    return withBoard(requireRoot(args.workspace_root), requireBoardId(args.board_id), run);
  }

  /**
   * The live runtime addresses members, not tasks. A task-scoped action must be
   * forwarded to the member that owns the task so several runtimes cannot pick the
   * wrong instance (P2-10). A missing or non-external owner leaves routing to the
   * board-level fallback.
   */
  async function ownerMemberIdOf(board: TaskBoard, taskId: unknown): Promise<string | undefined> {
    if (typeof taskId !== "string" || taskId.trim().length === 0) return undefined;
    try {
      const task = await board.getTask({ taskId: taskId.trim() });
      const owner = typeof task.owner === "string" ? task.owner.trim() : "";
      return owner.toLowerCase().startsWith("ext:") ? owner : undefined;
    } catch {
      // A missing task is reported by the runtime tool itself, with its own envelope.
      return undefined;
    }
  }
  // A path is not an authorization. Bind board-local evidence to exactly one
  // accepted task, or prove that this is an independent, unmanaged checkout.
  async function resolveSidecarWorktree(board: TaskBoard, candidate: string, signal: AbortSignal) {
    const { workspaceRoot, boardId } = board;
    const uncertain = () => new TeamError("TEAM_CONFLICT", "无法确认工作树归属，请从已验收的任务重新预检。", { message_i18n: uiI18n("backend.sidecar.error.uncertainWorktreeOwner") });
    const { inspectSidecarCheckout } = await import("./worktree-merge.js");
    signal.throwIfAborted();
    const checkout = await inspectSidecarCheckout(workspaceRoot, candidate);
    if (!checkout) throw uncertain();
    const boardDir = join(board.stateDir, boardId);
    const directory = resolveStateDir(workspaceRoot, executionDirectory(boardDir));
    const [snapshot, evidence, activity, live] = await Promise.all([
      board.readSnapshot(), scanExecutionSnapshots(directory), readBoardActivity(workspaceRoot, stateDir, boardId),
      probeRuntimeBoardMembers({ workspaceRoot, stateDir, boardId, home, signal }),
    ]);
    signal.throwIfAborted();
    if (evidence.degraded) throw uncertain();
    if (activity === null) {
      // A missing activity file is normal; an unreadable or corrupt one is not.
      const absent = await lstat(join(boardDir, ACTIVITY_FILE_NAME)).then(
        () => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
      if (!absent) throw uncertain();
    }
    const key = (root: string) => process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
    const boardKey = JSON.stringify([key(workspaceRoot), key(board.stateDir), boardId]);
    const accounted = new Set<string>();
    const leases = new Map<string, ExecutionSnapshot>();
    const borrowers: Array<{ reviewer: ExecutionSnapshot; path: string }> = [];
    let owner: string | undefined;
    for (const entry of evidence.snapshots) {
      if (entry.board_key !== boardKey || entry.board_id !== boardId
        || !sameWorkspace(entry.workspace_root, workspaceRoot) || !sameWorkspace(entry.state_root, board.stateDir)) throw uncertain();
      const matches = live.members.filter(member => member.member_id === entry.member_id);
      if (matches.length > 1 || matches.some(member => member.created_at !== entry.generation)) throw uncertain();
      if (entry.status === "terminated" && (entry.workspace_path === undefined || entry.review_task_id !== undefined)) {
        const prior = activity?.members.find(member => member.member_id === entry.member_id);
        if (matches.some(member => member.status !== "killed")
          || (prior && prior.state !== "completed" && prior.state !== "error")
          || (prior !== undefined && (prior.created_at === undefined || Date.parse(prior.created_at) !== entry.generation))) throw uncertain();
      }
      accounted.add(entry.member_id);
      // writeExecution retains the path if cleanup is skipped, deferred or failed.
      // Only the final tombstone with no path proves release of a worktree.
      if (entry.workspace_mode === "worktree" && entry.status === "terminated" && entry.workspace_path === undefined) {
        if (entry.generation < 1 || entry.review_task_id !== undefined) throw uncertain();
        continue;
      }
      if (entry.workspace_mode === "inherit" && (!entry.workspace_path || sameWorkspace(entry.workspace_path, workspaceRoot))) continue;
      if (!entry.workspace_path || !isAbsolute(entry.workspace_path)) throw uncertain();
      let real: string;
      try { real = realpathSync(entry.workspace_path); } catch { throw uncertain(); }
      if (entry.workspace_mode === "inherit") {
        borrowers.push({ reviewer: entry, path: real });
        continue;
      }
      leases.set(entry.member_id, { ...entry, workspace_path: real });
      if (!sameWorkspace(real, checkout.path)) continue;
      if (owner !== undefined) throw uncertain();
      owner = entry.member_id;
    }
    // A retired, read-only reviewer keeps the borrowed path in its tombstone.
    // Resolve against the author only after scanning all snapshots (order is arbitrary).
    for (const { reviewer, path } of borrowers) {
      const task = snapshot.tasks.find(item => item.id === reviewer.review_task_id);
      const author = task?.owner ? leases.get(task.owner) : undefined;
      if (reviewer.status !== "terminated" || reviewer.read_only !== true || reviewer.auto_claim === true
        || !task?.review_model || !author?.workspace_path || !sameWorkspace(path, author.workspace_path)
        || author.instance_id !== reviewer.instance_id || author.pid !== reviewer.pid || author.generation > reviewer.generation
        || (reviewer.review_task_revision !== undefined && reviewer.review_task_revision >= task.revision)) throw uncertain();
    }
    if (owner !== undefined) {
      const tasks = snapshot.tasks.filter(task => task.owner === owner);
      const task = tasks[0];
      if (tasks.length !== 1 || !task || task.status !== "completed" || task.accepted !== true) throw uncertain();
      return { checkout, binding: { member_id: owner, task_id: task.id } };
    }
    // Member summaries carry no paths. Missing evidence cannot release a member
    // lease. Preserve the older manual workflow for completed, unscoped tasks
    // with no member registration and a separately registered human checkout.
    if (checkout.managed || live.members.some(member => !accounted.has(member.member_id))
      || activity?.members.some(member => member.kind === "external" && !accounted.has(member.member_id))
      || snapshot.tasks.some(task => task.owner?.startsWith("ext:") && !accounted.has(task.owner)
        && (task.accepted !== true || task.write_scopes.length > 0))) throw uncertain();
    return { checkout, binding: undefined };
  }

  async function scanRoots(
    roots: readonly string[],
    signal: AbortSignal,
    includeArchived: boolean,
  ): Promise<AvailableBoard[]> {
    const choices: AvailableBoard[] = [];
    for (const root of roots.slice(0, MAX_ROOTS)) {
      if (signal.aborted) break;
      const found = await scanWorkspaceBoards(root, stateDir, signal, { includeArchived });
      for (const board of found) {
        if (choices.length >= MAX_BOARDS) break;
        choices.push(board);
      }
    }
    return choices;
  }

  function dedupe(choices: readonly AvailableBoard[]): AvailableBoard[] {
    const seen = new Set<string>();
    const unique: AvailableBoard[] = [];
    for (const choice of choices) {
      const key = choice.workspace_root + "\u0000" + choice.board_id;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(choice);
      if (unique.length >= MAX_BOARDS) break;
    }
    return unique;
  }

  async function discoverSidecarBoards(
    context: SidecarWebToolContext | undefined,
    signal: AbortSignal,
    includeArchived: boolean,
    priorityRoot?: string,
  ): Promise<{
    boards: AvailableBoard[];
    explicit: string[];
    recent: ReturnType<typeof recentBoards>;
    activeWorkspaceRoot?: string;
    workspaces: Array<{ workspace_root: string; label: string }>;
  }> {
    const recent = recentBoards(home);
    const explicit: string[] = [];
    for (const value of context?.workspaceRoots ?? []) {
      const root = optionalRoot(value);
      if (root !== null && !explicit.some((known) => sameWorkspace(known, root))) explicit.push(root);
      if (explicit.length >= MAX_ROOTS) break;
    }

    // Strict per-project isolation: never mix boards from unrelated projects.
    let targetRoots: string[] = [];
    let activeWorkspaceRoot: string | undefined;
    let knownWorkspaceRoots: string[] = [];
    if (priorityRoot !== undefined) {
      const normalized = optionalRoot(priorityRoot);
      if (normalized !== null) {
        targetRoots = [normalized];
        activeWorkspaceRoot = normalized;
        knownWorkspaceRoots = [normalized];
      }
    } else if (explicit.length > 0) {
      targetRoots = explicit;
      activeWorkspaceRoot = explicit[0];
      knownWorkspaceRoots = [...explicit];
    } else {
      const nonTempCandidates: string[] = [];
      const tempCandidates: string[] = [];
      const addCandidate = (raw: unknown) => {
        const root = optionalRoot(raw);
        if (root === null) return;
        const bucket = isTempWorkspacePath(root) ? tempCandidates : nonTempCandidates;
        if (!bucket.some((known) => sameWorkspace(known, root))) bucket.push(root);
      };
      for (const candidate of knownRoots(recent)) addCandidate(candidate);
      const ordered = nonTempCandidates.length > 0 ? nonTempCandidates : tempCandidates;
      knownWorkspaceRoots = ordered.slice(0, MAX_ROOTS);
      if (ordered[0] !== undefined) {
        activeWorkspaceRoot = ordered[0];
        targetRoots = [activeWorkspaceRoot];
      }
    }

    const workspaces = knownWorkspaceRoots.map((root) => {
      const cleaned = root.replace(/[\\/]+$/u, "");
      return { workspace_root: root, label: basename(cleaned) || cleaned || root };
    });

    const choices: AvailableBoard[] = [];
    for (const root of targetRoots) {
      if (signal.aborted) break;
      choices.push(...await scanRoots([root], signal, includeArchived));
    }
    const scopedRecent = activeWorkspaceRoot === undefined
      ? recent
      : recent.filter((item) => sameWorkspace(item.workspace_root, activeWorkspaceRoot));
    return { boards: dedupe(choices), explicit, recent: scopedRecent, activeWorkspaceRoot, workspaces };
  }

  async function bootstrap(
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    const signal = signalOf(context);
    const includeArchived = optionalBoolean(args.include_archived, "include_archived") === true;
    const switchTargetRaw = typeof args.switch_workspace_root === "string" && args.switch_workspace_root.trim().length > 0
      ? args.switch_workspace_root.trim()
      : undefined;
    if (switchTargetRaw !== undefined) {
      const discovery = await discoverSidecarBoards(context, signal, includeArchived);
      const matched = discovery.workspaces.find((item) => sameWorkspace(item.workspace_root, switchTargetRaw));
      if (!matched) throw new TeamError("TEAM_UNAUTHORIZED", "This workspace is unavailable in the current app.", { message_i18n: uiI18n("backend.sidecar.error.workspaceUnavailable") });
      await rememberActiveWorkspace(matched.workspace_root, { home });
      const switched = await discoverSidecarBoards(context, signal, includeArchived, matched.workspace_root);
      const wsExtra = discovery.workspaces.length >= 2 ? { workspaces: discovery.workspaces } : {};
      const runtimeHealth = await probeRuntimeControl(matched.workspace_root, home, signal);
      const preferred = pickPreferredBoard(switched.boards, {
        ...(context?.conversationId === undefined ? {} : { conversationId: context.conversationId }),
        recent: switched.recent,
      });
      if (preferred === undefined) {
        return {
          boards: switched.boards,
          needs_selection: true,
          workspace_changed: true,
          active_workspace_root: matched.workspace_root,
          sidecar_mode: true,
          runtime_connected: runtimeHealth.connected,
          ...wsExtra,
        };
      }
      return {
        board_id: preferred.board_id,
        workspace_root: preferred.workspace_root,
        boards: switched.boards,
        active_workspace_root: matched.workspace_root,
        sidecar_mode: true,
        runtime_connected: runtimeHealth.connected,
        ...wsExtra,
      };
    }
    const { boards: boardsList, explicit, recent, activeWorkspaceRoot, workspaces } = await discoverSidecarBoards(context, signal, includeArchived);
    const activeExtra = {
      ...(activeWorkspaceRoot === undefined ? {} : { active_workspace_root: activeWorkspaceRoot }),
      ...(workspaces.length >= 2 ? { workspaces } : {}),
    };
    if (boardsList.length === 0) {
      const runtimeHealth = await probeRuntimeControl(activeWorkspaceRoot ?? explicit[0], home, signal);
      return { boards: [], needs_selection: true, sidecar_mode: true, runtime_connected: runtimeHealth.connected, ...activeExtra };
    }
    const preferred = pickPreferredBoard(boardsList, {
      ...(context?.conversationId === undefined ? {} : { conversationId: context.conversationId }),
      recent,
    });
    const probeRoot = preferred?.workspace_root ?? activeWorkspaceRoot ?? explicit[0] ?? boardsList[0]?.workspace_root;
    const runtimeHealth = await probeRuntimeControl(probeRoot, home, signal);
    if (preferred === undefined) {
      return { boards: boardsList, needs_selection: true, sidecar_mode: true, runtime_connected: runtimeHealth.connected, ...activeExtra };
    }
    return {
      board_id: preferred.board_id,
      workspace_root: preferred.workspace_root,
      boards: boardsList,
      sidecar_mode: true,
      runtime_connected: runtimeHealth.connected,
      ...activeExtra,
    };
  }

  async function selectBoard(
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    const signal = signalOf(context);
    const root = requireRoot(args.workspace_root);
    const boardId = requireBoardId(args.board_id);
    const choices = await scanRoots([root], signal, true);
    const option = choices.find((choice) =>
      sameWorkspace(choice.workspace_root, root) && sameWorkspace(choice.board_id, boardId));
    if (option === undefined) {
      throw invalid("This board is not available in the selected workspace.", "backend.sidecar.error.boardUnavailable", { board_id: boardId });
    }
    return withBoard(root, boardId, async (board) => {
      await rememberBoard(board, home);
      const { workspaces } = await discoverSidecarBoards(context, signal, false);
      const visible = choices.filter((item) => item.archived !== true || sameWorkspace(item.board_id, boardId));
      return {
        board_id: board.boardId,
        workspace_root: board.workspaceRoot,
        boards: visible,
        ...(workspaces.length >= 2 ? { workspaces } : {}),
      };
    });
  }

  /** Strips the storage prefix so a snapshot node id and a member record compare equal. */
  function normalizedMemberKey(value: string): string {
    return value.trim().replace(/^(ext|native):/iu, "").toLowerCase();
  }

  /** The activity timestamp in the same millisecond unit as MemberSnapshot.created_at. */
  function nodeGenerationOf(node: UiNode): number | undefined {
    if (typeof node.created_at !== "string") return undefined;
    const parsed = Date.parse(node.created_at);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  /**
   * Binds a graph node to a live member record on the exact board. A node whose
   * creation time disagrees with the live record is an older generation with the
   * same display name and must not inherit its capabilities (P2-10).
   */
  function liveMemberForNode(
    node: UiNode,
    members: readonly RuntimeControlMemberView[],
  ): RuntimeControlMemberView | undefined {
    const key = normalizedMemberKey(node.id);
    if (key.length === 0) return undefined;
    const generation = nodeGenerationOf(node);
    let found: RuntimeControlMemberView | undefined;
    for (const member of members) {
      if (normalizedMemberKey(member.member_id) !== key) continue;
      if (found !== undefined) return undefined; // Ambiguous ids cannot be routed.
      found = member;
    }
    // Check uniqueness *before* the generation. Forwarding rejects multiple
    // owners even if only one happens to match the persisted generation.
    if (generation === undefined || found?.created_at !== generation) return undefined;
    return found;
  }

  /** Copies only the derived, live evidence onto the node; never persists it as truth. */
  function applyLiveCapability(node: UiNode, capability: MemberCapability): void {
    node.can_message = capability.can_message;
    node.can_continue = capability.can_continue;
    node.can_switch_model = capability.can_switch_model;
    node.can_kill = capability.can_kill;
    node.can_resume = capability.can_resume;
    if (capability.read_only === undefined) delete node.read_only;
    else node.read_only = capability.read_only;
    if (capability.budget_exhausted === undefined) delete node.budget_exhausted;
    else node.budget_exhausted = [...capability.budget_exhausted];
    if (capability.continue_turn_increment === undefined) delete node.continue_turn_increment;
    else node.continue_turn_increment = capability.continue_turn_increment;
    if (capability.turns_used === undefined) delete node.turns_used;
    else node.turns_used = capability.turns_used;
    if (capability.max_turns === undefined) delete node.max_turns;
    else node.max_turns = capability.max_turns;
    replaceMemberContinuationEvidence(node, capability);
    replaceMemberRuntimeEvidence(node, capability);
    if (capability.block_reason === undefined) delete node.block_reason;
    else node.block_reason = capability.block_reason;
  }

  /**
   * A persisted node without a matching live member cannot be operated through the
   * runtime. Only recovery/re-dispatch remains, so no live control is advertised.
   */
  function applyStaleNode(node: UiNode): void {
    node.can_message = false;
    node.can_continue = false;
    node.can_switch_model = false;
    node.can_kill = false;
    // UiNode.state only carries activity states; a blocked persisted node is the one
    // that a Lead can still recover, so that is the only recoverable signal here.
    node.can_resume = node.state === "blocked";
    delete node.budget_exhausted;
    delete node.continue_turn_increment;
    delete node.turns_used;
    delete node.max_turns;
    replaceMemberContinuationEvidence(node);
    replaceMemberRuntimeEvidence(node);
    delete node.block_reason;
    delete node.read_only;
  }
  async function snapshotOf(
    board: TaskBoard,
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    signalOf(context).throwIfAborted();
    if (args.plan_detail !== undefined) {
      if (args.task_list !== undefined) throw invalid("Request only one snapshot page.", "backend.sidecar.error.snapshotPage");
      return { ...await readPlanDetail(board, args.plan_detail, env) };
    }
    if (args.task_list !== undefined) return readTaskListPage(board, args.task_list, env);
    const snapshotResult = buildUiSnapshot(board, env);
    const [snapshot, marker, native, runtimeCapability] = await Promise.all([
      snapshotResult,
      isBoardArchived(board.workspaceRoot, stateDir, board.boardId).catch(() => ({ archived: false } as const)),
      readNativeSubagentActivity(board.workspaceRoot, board.boardId),
      probeRuntimeBoardMembers({
        workspaceRoot: board.workspaceRoot,
        boardId: board.boardId,
        stateDir,
        home,
        signal: signalOf(context),
      }),
    ]).catch(async (error: unknown) => {
      // Keep the journal leased until snapshot construction settles, even if a
      // parallel probe rejects first. Preserve snapshot errors' prior precedence.
      await snapshotResult;
      throw error;
    });
    const archivedAt = "archivedAt" in marker ? marker.archivedAt : undefined;
    const policy = resolveRuntimePolicy({ workspaceRoot: board.workspaceRoot, home });
    // A connected observer with no members must not mask a unique live owner.
    const liveMembers = runtimeCapability.members;
    for (const node of snapshot.nodes) {
      if (node.kind !== "external") continue;
      const member = liveMemberForNode(node, liveMembers);
      if (member === undefined) {
        applyStaleNode(node);
        continue;
      }
      applyLiveCapability(node, memberCapability(member));
    }
    return {
      ...snapshot,
      runtime_connected: runtimeCapability.connected,
      continue_turn_increment: policy.continueTurnIncrement,
      archived: marker.archived === true,
      ...(archivedAt === undefined ? {} : { archived_at: archivedAt }),
      native_activity: native,
    };
  }

  async function memberTranscript(
    board: TaskBoard,
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    signalOf(context).throwIfAborted();
    const memberId = requiredText(args.member_id, "member_id", 200);
    if (!MEMBER_ID_PATTERN.test(memberId)) throw invalid("member_id is not a valid member id", "backend.sidecar.error.memberId", { field: "member_id" });
    const afterIndex = optionalInteger(args.after_index, "after_index", -1, 1_000_000);
    const beforeIndex = optionalInteger(args.before_index, "before_index", 0, 1_000_000);
    const tail = optionalBoolean(args.tail, "tail");
    const limit = optionalInteger(args.limit, "limit", 1, 100);
    if (tail === true && (beforeIndex !== undefined || afterIndex !== undefined)) {
      throw invalid("tail cannot be combined with before_index or after_index", "backend.sidecar.error.tailConflict", { field: "tail" });
    }
    if (beforeIndex !== undefined && afterIndex !== undefined) {
      throw invalid("before_index cannot be combined with after_index", "backend.sidecar.error.indexConflict", { field: "before_index" });
    }
    // Sidecar is a reader only. Cache the parsed raw prefix, not a credential
    // snapshot; every returned page must use this request's current redactor.
    const key = JSON.stringify([pathCacheKey(board.workspaceRoot), pathCacheKey(board.stateDir), board.boardId, memberId]);
    const store = transcripts.get(key)
      ?? new TranscriptStore(board.workspaceRoot, board.boardId, memberId, redactCredentialShapes, board.stateDir);
    transcripts.delete(key);
    transcripts.set(key, store);
    if (transcripts.size > TRANSCRIPT_CACHE_LIMIT) transcripts.delete(transcripts.keys().next().value!);
    const redact = redactorFor(board.workspaceRoot);
    const page = tail === true ? await store.readTail(limit, redact)
      : beforeIndex !== undefined ? await store.readBefore(beforeIndex, limit, redact)
      : await store.read(afterIndex, limit, redact);
    return plain(page);
  }

  async function approvalOf(workspaceRoot: unknown): Promise<Record<string, unknown>> {
    const root = requireRoot(workspaceRoot);
    const { readApproval } = await import("./approval-actions.js");
    return { ...readApproval(root, approvalHost), ...wakeSidecarSettings(home) };
  }

  async function avatarTool(
    name: string,
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    const signal = signalOf(context);
    const root = requireRoot(args.workspace_root);
    const scope = requireScope(args.scope);
    const avatars = await import("./ui/avatar-settings.js");
    signal.throwIfAborted();
    async function settings(): Promise<Record<string, unknown>> {
      const [settingsValue, models] = await Promise.all([avatars.getAvatarSettings(root), modelRows(root)]);
      return { ...settingsValue, ...models, ok: true };
    }
    switch (name) {
      case "team_ui_avatar_import_begin": {
        const { beginAvatarPackImport } = await import("./ui/avatar-pack-import.js");
        return plain(await beginAvatarPackImport(root, {
          view_token: viewLabel,
          scope,
          manifest: args.manifest,
          ...(optionalBoolean(args.overwrite, "overwrite") === true ? { overwrite: true } : {}),
        }, signal));
      }
      case "team_ui_avatar_import_files": {
        const { uploadAvatarPackFiles } = await import("./ui/avatar-pack-import.js");
        const files = Array.isArray(args.files) ? args.files : [];
        if (files.length === 0 || files.length > MAX_IMPORT_FILES) {
          throw invalid("An avatar pack import batch must hold 1–" + MAX_IMPORT_FILES + " PNG files", "backend.sidecar.error.avatarImportCount", { field: "files" }, { max: MAX_IMPORT_FILES });
        }
        const staged = files.map((file) => {
          if (!isRecord(file)) throw invalid("files must contain objects", "backend.sidecar.error.filesObject", { field: "files" });
          return { name: requiredText(file.name, "files[].name", 200), png: requiredText(file.png, "files[].png", 1_000_000) };
        });
        return plain(await uploadAvatarPackFiles(root, {
          view_token: viewLabel,
          scope,
          import_id: requiredText(args.import_id, "import_id", 64),
          files: staged,
        }, signal));
      }
      case "team_ui_avatar_import_commit": {
        const { commitAvatarPackImport } = await import("./ui/avatar-pack-import.js");
        return plain(await commitAvatarPackImport(root, {
          view_token: viewLabel,
          scope,
          import_id: requiredText(args.import_id, "import_id", 64),
          ...(optionalBoolean(args.activate, "activate") === true ? { activate: true } : {}),
        }, signal));
      }
      case "team_ui_avatar_import_abort": {
        const { abortAvatarPackImport } = await import("./ui/avatar-pack-import.js");
        return plain(await abortAvatarPackImport(root, {
          view_token: viewLabel,
          scope,
          import_id: requiredText(args.import_id, "import_id", 64),
        }));
      }
      case "team_ui_get_avatars":
        return { ...await avatars.getAvatarPlane(root, optionalInteger(args.cursor, "cursor", 0, AVATAR_PACK_LIMITS.pageCursorMax)) };
      case "team_ui_avatar_settings_get":
        return settings();
      case "team_ui_avatar_pack_get": {
        const packId = requiredText(args.pack_id, "pack_id", 64);
        if (!AVATAR_PACK_ID_PATTERN.test(packId)) throw invalid("pack_id is not a valid avatar pack id", "backend.sidecar.error.packId", { field: "pack_id" });
        const scopeValue = args.pack_scope;
        const packScope = scopeValue === "builtin" || scopeValue === "global" || scopeValue === "workspace"
          ? scopeValue
          : undefined;
        return { ...await avatars.getAvatarPack(root, packId, packScope,
          optionalInteger(args.cursor, "cursor", 0, AVATAR_PACK_LIMITS.pageCursorMax)) };
      }
      case "team_ui_avatar_portrait_get": {
        const packId = requiredText(args.pack_id, "pack_id", 64);
        const avatarKey = requiredText(args.avatar_key, "avatar_key", 64);
        if (!AVATAR_PACK_ID_PATTERN.test(packId) || !AVATAR_KEY_PATTERN.test(avatarKey)) {
          throw invalid("Invalid avatar pack or avatar key", "backend.sidecar.error.invalidPackOrSlot", { field: "avatar_key" });
        }
        return { ...await avatars.getAvatarPortrait(root, avatarKey, packId) };
      }
      case "team_ui_avatar_bindings_save": {
        const activePack = args.active_pack_id;
        if (activePack !== null && activePack !== undefined) {
          if (typeof activePack !== "string" || !AVATAR_PACK_ID_PATTERN.test(activePack)) {
            throw invalid("active_pack_id must be null or a valid avatar pack id", "backend.sidecar.error.activePackId", { field: "active_pack_id" });
          }
        }
        if (!isRecord(args.bindings)) throw invalid("bindings must be an object", "backend.sidecar.error.bindingsObject", { field: "bindings" });
        await avatars.saveAvatarBindings(root, {
          scope,
          active_pack_id: activePack === undefined ? null : activePack,
          bindings: args.bindings as Record<string, string | null>,
        });
        return settings();
      }
      case "team_ui_avatar_upload": {
        if (!isRecord(args.sprites) && args.sprites !== undefined) {
          throw invalid("sprites must be an object", "backend.sidecar.error.spritesObject", { field: "sprites" });
        }
        const payload: Record<string, unknown> = { ...args };
        delete payload.workspace_root;
        delete payload.board_id;
        delete payload.view_token;
        const { avatarUploadArgs } = await import("./ui/avatar-upload-schema.js");
        signal.throwIfAborted();
        const upload = validateExternal(avatarUploadArgs, payload);
        await avatars.uploadAvatar(root, { ...upload, scope });
        return settings();
      }
      case "team_ui_avatar_pack_delete": {
        const packId = requiredText(args.pack_id, "pack_id", 64);
        if (!AVATAR_PACK_ID_PATTERN.test(packId)) throw invalid("pack_id is not a valid avatar pack id", "backend.sidecar.error.packId", { field: "pack_id" });
        return plain(await avatars.deleteAvatarPack(root, { scope, pack_id: packId }, signal));
      }
      default:
        throw invalid("Unknown avatar tool: " + name, "backend.sidecar.error.unknownAvatarTool", { tool: name }, { name });
    }
  }

  async function modelRows(root: string): Promise<{ models: { alias: string; label: string }[]; modelsUnavailable?: true }> {
    try {
      const { isModelAlias } = await import("./external/config.js");
      const registry = loadModelRegistry(root, { env, globalConfigPath });
      const redact = redactorFor(root, registry.redact);
      const models = registry.listModels().flatMap(({ model_alias: alias, model_id: id }) => {
        if (!isModelAlias(alias) || redact(alias) !== alias) return [];
        return [{ alias, label: redact(id) === id ? id : alias }];
      });
      return { models };
    } catch {
      return { models: [], modelsUnavailable: true };
    }
  }

  async function modelSettings(
    name: string,
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    const root = requireRoot(args.workspace_root);
    const scope = requireScope(args.scope);
    const signal = signalOf(context);
    const providers = await import("./external/provider-settings.js");
    signal.throwIfAborted();
    const ctx = { workspaceRoot: root, env, home };
    switch (name) {
      case "team_ui_models_list":
        return plain(providers.listModelProviders(ctx, scope));
      case "team_ui_models_save":
        return plain(await providers.saveModelProvider(ctx, scope, args.draft));
      case "team_ui_models_delete":
        return plain(await providers.deleteModelProvider(ctx, scope, args.id));
      case "team_ui_models_fetch":
        return plain(await providers.discoverModelProvider(ctx, scope, args.draft, signal));
      default:
        return plain(await providers.testModelProvider(ctx, scope, args.draft, signal));
    }
  }

  async function webSettings(
    name: string,
    args: Record<string, unknown>,
    context: SidecarWebToolContext | undefined,
  ): Promise<Record<string, unknown>> {
    const root = requireRoot(args.workspace_root);
    const scope = requireScope(args.scope);
    const signal = signalOf(context);
    const web = await import("./external/web-config.js");
    signal.throwIfAborted();
    const ctx = { workspaceRoot: root, env, home };
    switch (name) {
      case "team_ui_web_config_get":
        return plain(web.listWebConfig(ctx, scope));
      case "team_ui_web_config_save": {
        if (!isRecord(args.change)) throw invalid("change must be an object", "backend.sidecar.error.changeObject", { field: "change" });
        return plain(await web.saveWebConfig(ctx, scope, args.change as unknown as WebConfigChange));
      }
      case "team_ui_web_config_delete": {
        const kind = args.kind;
        if (kind !== "search" && kind !== "fetch") throw invalid("kind must be search or fetch", "backend.sidecar.error.webKind", { field: "kind" });
        return plain(await web.deleteWebProvider(ctx, scope, kind, requiredText(args.id, "id", 64)));
      }
      default: {
        if (!isRecord(args.draft)) throw invalid("draft must be an object", "backend.sidecar.error.draftObject", { field: "draft" });
        return plain(await web.testWebProvider(ctx, scope, args.draft as unknown as WebDraft, signal));
      }
    }
  }

  async function readNativeSubagentActivity(
    workspaceRoot: string,
    boardId: string,
  ): Promise<NativeSubagentActivity[]> {
    if (!isWorkspaceAuthorized(workspaceRoot)) return [];
    try {
      const root = realpathSync.native(resolve(workspaceRoot));
      const board = normalizeBoardId(boardId);
      const bindings = await readNativeBindings(root, stateDir, board);
      if (bindings.length === 0) return [];
      const revision = nativeRedactionRevision(root);
      const cached = nativeTails.get(root);
      const current = revision === null ? undefined
        : cached?.revision === revision ? cached : { revision, tails: new Map<string, NativeTailState>() };
      if (current === undefined) nativeTails.delete(root);
      else nativeTails.set(root, current);
      const redact = redactorFor(root);
      const results: NativeSubagentActivity[] = [];
      for (const binding of bindings) {
        const key = binding.conversation_id;
        const state = current?.tails.get(key);
        const tail = await tailNativeTranscript(key, state, redact);
        // Failed fresh reads stay uncached, so the next attempt also starts with
        // an empty tail. Another poll may already have advanced the same cursor.
        if (tail.available && current !== undefined && current.tails.get(key) === state) current.tails.set(key, tail);
        results.push({
          member_id: binding.member_id,
          conversation_id: binding.conversation_id,
          role: binding.role,
          available: tail.available,
          updated_at: tail.updatedAt,
          entries: tail.entries.slice(-MAX_NATIVE_ENTRIES),
        });
      }
      // Do not publish if an observable rotation raced the read. Two unknown
      // revisions permit the fresh result only; they never share a cached tail.
      if (nativeTails.get(root) !== current) return [];
      if (nativeRedactionRevision(root) !== revision) {
        nativeTails.delete(root);
        return [];
      }
      return results;
    } catch {
      // Optional integration: anything unexpected means "no native activity".
      return [];
    }
  }

  /**
   * Optional read-only incremental tail of one native conversation.
   *
   * An unreadable file can keep the last good entries only within the same
   * redaction revision. After invalidation, start from a bounded recent window.
   */
  async function tailNativeTranscript(
    conversationId: string,
    cached: NativeTailState | undefined,
    redact: Redactor,
  ): Promise<NativeTailState> {
    let state = cached ?? { offset: 0, entries: [], available: false, updatedAt: new Date(0).toISOString() };
    if (!CONVERSATION_ID_PATTERN.test(conversationId)) return state;
    const directory = join(brainDir, conversationId.toLowerCase(), ".system_generated", "logs");
    const target = join(directory, "transcript.jsonl");
    let handle: FileHandle | undefined;
    try {
      const before = await lstat(brainDir);
      if (before.isSymbolicLink() || !before.isDirectory()) return state;
      const convDir = join(brainDir, conversationId.toLowerCase());
      const conversationStat = await lstat(convDir);
      if (conversationStat.isSymbolicLink() || !conversationStat.isDirectory()) return state;
      const sysGenStat = await lstat(join(convDir, ".system_generated"));
      if (sysGenStat.isSymbolicLink() || !sysGenStat.isDirectory()) return state;
      const logsStat = await lstat(directory);
      if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) return state;
      const fileStat = await lstat(target);
      if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1) return state;
      if (fileStat.size < state.offset) {
        // The host rewrote the transcript: restart from the beginning.
        state = { offset: 0, entries: state.entries, available: true, updatedAt: state.updatedAt };
      }
      if (fileStat.size === state.offset) {
        return { ...state, available: true };
      }
      handle = await open(target, READ_FLAGS);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== fileStat.dev || opened.ino !== fileStat.ino) {
        return state;
      }
      const start = cached === undefined ? Math.max(0, opened.size - MAX_TAIL_BYTES) : state.offset;
      const length = Math.min(MAX_TAIL_BYTES, opened.size - start);
      if (length <= 0) return { ...state, available: true };
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
        if (bytesRead <= 0) break;
        read += bytesRead;
      }
      const chunk = buffer.subarray(0, read);
      // A fresh tail window can start in the middle of an oversized record.
      const entryStart = cached === undefined && start > 0 ? chunk.indexOf(0x0a) + 1 : 0;
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        // Skip oversized lines exceeding MAX_TAIL_BYTES so the tail never stalls permanently.
        if (read >= MAX_TAIL_BYTES) {
          return { ...state, offset: start + read, available: true };
        }
        return { ...state, available: true };
      }
      const complete = chunk.subarray(entryStart, lastNewline + 1).toString("utf8");
      const entries = [...state.entries];
      for (const line of complete.split("\n")) {
        if (line.trim().length === 0) continue;
        const entry = nativeEntryOf(line, redact);
        if (entry === null) continue;
        entries.push(entry);
        if (entries.length > MAX_NATIVE_ENTRIES * 4) entries.splice(0, entries.length - MAX_NATIVE_ENTRIES * 4);
      }
      return {
        offset: start + lastNewline + 1,
        entries: entries.slice(-MAX_NATIVE_ENTRIES),
        available: true,
        updatedAt: new Date().toISOString(),
      };
    } catch {
      return state;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return {
    isWorkspaceAuthorized,
    async handleTool(name: string, args: Record<string, unknown>, context?: SidecarWebToolContext) {
      if (typeof name !== "string" || name.length === 0) throw invalid("A tool name is required", "backend.sidecar.error.toolRequired", { field: "name" });
      const values = isRecord(args) ? args : {};
      signalOf(context).throwIfAborted();
      if (!name.startsWith("team_ui_")) throw invalid("Unknown UI tool: " + name, "backend.sidecar.error.unknownUiTool", { tool: name }, { name });
      if (name === "team_ui_sidecar_enable" ||
          (name === "team_ui_doctor_fix" && typeof values.action === "string" && values.action.trim() === "enable_sidecar")) {
        requireWakeSidecarId();
      }
      const roots = knownRoots();
      if (values.workspace_root !== undefined) assertAuthorized(values.workspace_root, roots);
      if (values.switch_workspace_root !== undefined) assertAuthorized(values.switch_workspace_root, roots);
      for (const root of context?.workspaceRoots ?? []) assertAuthorized(root, roots);
      switch (name) {
        case "team_ui_bootstrap":
          return bootstrap(values, context);
        case "team_ui_select_board":
          return selectBoard(values, context);
        case "team_ui_get_snapshot":
          return withRequestBoard(values, (board) => snapshotOf(board, values, context));
        case "team_ui_member_transcript":
          return withRequestBoard(values, (board) => memberTranscript(board, values, context));
        case "team_ui_approval_get":
          return approvalOf(requireRoot(values.workspace_root));
        case "team_ui_approval_save": {
          const root = requireRoot(values.workspace_root);
          const scope = requireScope(values.scope);
          const mode = values.mode;
          if (typeof mode !== "string" || !APPROVAL_MODES.includes(mode as typeof APPROVAL_MODES[number])) {
            throw invalid("mode must be a supported approval mode", "backend.sidecar.error.approvalMode", { field: "mode" });
          }
          const { saveApproval } = await import("./approval-actions.js");
          signalOf(context).throwIfAborted();
          const settings = await saveApproval(root, scope, mode as typeof APPROVAL_MODES[number], approvalHost);
          return { ...settings, ...wakeSidecarSettings(home) };
        }
        case "team_ui_plan_decide":
        case "team_ui_task_review": {
          // Origin and the Sidecar session header have already been checked by
          // the HTTP adapter. An MCP App token is never authority in this bridge.
          const { view_token: _view, workspace_root: _root, board_id: _board, ...payload } = values;
          return withRequestBoard(values, async (board) => {
            const actions = await import("./approval-actions.js");
            signalOf(context).throwIfAborted();
            return name === "team_ui_plan_decide"
              ? actions.decideUiPlan(board, validateExternal(actions.uiPlanDecideArgs, payload), approvalHost)
              : actions.reviewUiTask(board, validateExternal(actions.uiTaskReviewArgs, payload), approvalHost);
          });
        }
        case "team_ui_sidecar_enable":
          return plain(await enableSidecarConfig(home));
        case "team_ui_task_diff":
          return withRequestBoard(values, async (board) => {
            const taskId = requiredText(values.task_id, "task_id", 64);
            const { getScopedTaskDiff, normalizeDiffFilePath } = await import("./ui/task-diff.js");
            signalOf(context).throwIfAborted();
            const file = values.file_path === undefined ? undefined : normalizeDiffFilePath(values.file_path);
            const ownerMemberId = await ownerMemberIdOf(board, taskId);
            const withFallback = optionalBoolean(values.include_workspace_fallback, "include_workspace_fallback") === true;
            // The runtime owns live members and therefore the only truthful member
            // worktree; forward first, then fall back to the main workspace when no
            // runtime is connected so the read-only UI still works (P1-07).
            try {
              return plain(await forwardRuntimeControlTool(
                "team_ui_task_diff",
                { workspace_root: board.workspaceRoot, board_id: board.boardId, task_id: taskId,
                  ...(file === undefined ? {} : { file_path: file }), include_workspace_fallback: withFallback },
                {
                  workspaceRoot: board.workspaceRoot,
                  boardId: board.boardId,
                  stateDir,
                  ...(ownerMemberId === undefined ? {} : { memberId: ownerMemberId }),
                  home,
                  signal: signalOf(context),
                  timeoutMs: 8_000,
                },
              ));
            } catch (error) {
              if (!(error instanceof TeamError) || error.code !== "TEAM_RUNTIME_UNAVAILABLE") throw error;
            }
            return plain(await getScopedTaskDiff(board, {
              taskId,
              file_path: file,
              includeWorkspaceFallback: withFallback,
              includeDescription: true,
              redact: redactorFor(board.workspaceRoot),
              ...(context?.signal === undefined ? {} : { signal: context.signal }),
            }));
          });
        case "team_ui_board_archive": {
          const root = requireRoot(values.workspace_root);
          const boardId = requireBoardId(values.board_id);
          const archived = optionalBoolean(values.archived, "archived") !== false;
          return plain(await archiveBoard(root, stateDir, boardId, archived));
        }
        case "team_ui_boards_cleanup": {
          const root = requireRoot(values.workspace_root);
          const signal = signalOf(context);
          // Check only finished candidates, immediately before archiving, without the board menu cap.
          return plain(await cleanupCompletedBoards(root, stateDir, signal, undefined, (boardId, boardDir) =>
            shouldSkipBoardCleanup({ workspaceRoot: root, stateDir, boardId, boardDir, home, signal })));
        }
        case "team_ui_models_list":
        case "team_ui_models_save":
        case "team_ui_models_delete":
        case "team_ui_models_fetch":
        case "team_ui_models_test":
          return modelSettings(name, values, context);
        case "team_ui_web_config_get":
        case "team_ui_web_config_save":
        case "team_ui_web_config_delete":
        case "team_ui_web_config_test":
          return webSettings(name, values, context);
        case "team_ui_preferences_get":
        case "team_ui_preferences_save": {
          // /api/tool authenticates the Aux Pane session. The view adapter may
          // also attach board context, but preferences never depend on a board.
          const { view_token: _view, workspace_root: _root, board_id: _board, ...payload } = values;
          const { readUiPreferences, saveUiPreferences, uiPreferencesGetArgs, uiPreferencesSaveArgs } = await import("./ui/preferences.js");
          signalOf(context).throwIfAborted();
          if (name === "team_ui_preferences_get") {
            validateExternal(uiPreferencesGetArgs, payload);
            return { preferences: readUiPreferences(home) };
          }
          const selection = validateExternal(uiPreferencesSaveArgs, payload);
          return { preferences: await saveUiPreferences(selection, home) };
        }
        case "team_ui_runtime_policy_get": {
          const root = requireRoot(values.workspace_root);
          const scope = requireScope(values.scope);
          return plain(loadRuntimePolicySettings(scope, root, home));
        }
        case "team_ui_runtime_policy_save": {
          const root = requireRoot(values.workspace_root);
          const scope = requireScope(values.scope);
          const reset = optionalBoolean(values.reset, "reset") === true;
          const patch = isRecord(values.patch) ? (values.patch as RuntimePolicyPatch) : undefined;
          const modelPolicies = isRecord(values.modelPolicies)
            ? (values.modelPolicies as Record<string, RuntimePolicyPatch | null>)
            : undefined;
          return plain(await saveRuntimePolicyPatch({
            scope,
            workspaceRoot: root,
            home,
            ...(reset ? { reset: true } : {}),
            ...(patch === undefined ? {} : { patch }),
            ...(modelPolicies === undefined ? {} : { modelPolicies }),
          }));
        }
        case "team_ui_doctor": {
          const root = optionalRoot(values.workspace_root) ?? undefined;
          const boardId = typeof values.board_id === "string" && values.board_id.trim().length > 0
            ? requireBoardId(values.board_id)
            : undefined;
          const { runTeamDoctor } = await import("./doctor.js");
          return plain(await runTeamDoctor({
            ...(root === undefined ? {} : { workspaceRoot: root }),
            ...(boardId === undefined ? {} : { boardId }),
            stateDir,
            home,
            env,
            runningVersion: PLUGIN_VERSION,
            includeI18n: true,
            signal: signalOf(context),
          }));
        }
        case "team_ui_doctor_fix": {
          const root = optionalRoot(values.workspace_root) ?? undefined;
          const boardId = typeof values.board_id === "string" && values.board_id.trim().length > 0
            ? requireBoardId(values.board_id)
            : undefined;
          const action = requiredText(values.action, "action", 64) as DoctorFixActionId;
          const { applyDoctorFix } = await import("./doctor.js");
          return plain(await applyDoctorFix(action, {
            ...(root === undefined ? {} : { workspaceRoot: root }),
            ...(boardId === undefined ? {} : { boardId }),
            stateDir,
            home,
            env,
            runningVersion: PLUGIN_VERSION,
            includeI18n: true,
            signal: signalOf(context),
          }));
        }
        // Only the runtime has an authoritative view of live and paused worktrees.
        case "team_ui_worktree_gc":
        case "team_ui_member_action":
        case "team_ui_member_switch_model":
        case "team_ui_task_reassign_retry": {
          const root = requireRoot(values.workspace_root);
          const boardId = requireBoardId(values.board_id);
          return withBoard(root, boardId, async (board) => {
            const explicitMemberId = typeof values.member_id === "string" && values.member_id.trim().length > 0
              ? values.member_id.trim()
              : undefined;
            const memberId = explicitMemberId ?? await ownerMemberIdOf(board, values.task_id);
            return forwardRuntimeControlTool(
              name,
              { ...values, workspace_root: root, board_id: boardId },
              {
                workspaceRoot: root,
                boardId,
                stateDir,
                ...(memberId === undefined ? {} : { memberId }),
                home,
                signal: signalOf(context),
              },
            );
          });
        }
        case "team_ui_worktree_check":
        case "team_ui_worktree_merge":
          return withRequestBoard(values, async (board) => {
            const { workspaceRoot, boardId } = board;
            const signal = signalOf(context);
            const forward = (args: Record<string, unknown>, memberId?: string) => forwardRuntimeControlTool(
              name, { ...args, workspace_root: workspaceRoot, board_id: boardId },
              { workspaceRoot, boardId, stateDir, home, signal, ...(memberId ? { memberId } : {}) },
            );
            const member = values.member_id === undefined ? undefined : requiredText(values.member_id, "member_id", 128);
            if (values.task_id !== undefined) {
              const task = requiredText(values.task_id, "task_id", 64);
              return forward(values, member ?? await ownerMemberIdOf(board, task));
            }
            // The member panel only asks for the live path. Never send a merge or
            // preflight as a member-only action: the runtime needs the task binding.
            if (name === "team_ui_worktree_check" && values.path_only === true) return forward(values, member);
            const candidate = requiredText(values.worktree_path, "worktree_path");
            const { checkout, binding } = await resolveSidecarWorktree(board, candidate, signal);
            if (binding) {
              if (member && member !== binding.member_id) throw invalid("member_id 与工作树归属不一致。", "backend.sidecar.error.worktreeOwnerMismatch");
              return forward({ ...values, ...binding, worktree_path: checkout.path }, binding.member_id);
            }
            if (member || values.confirmation_id !== undefined) throw invalid("任务级工作树操作需要明确的任务归属。", "backend.sidecar.error.taskWorktreeBinding");
            const { checkWorktreeMergeConflicts, mergeWorktreeIntoWorkspace } = await import("./worktree-merge.js");
            signal.throwIfAborted();
            const options = { workspaceRoot, artifactBoardId: boardId, worktreePath: checkout.path, redact: redactorFor(workspaceRoot) };
            if (name === "team_ui_worktree_check") return plain(await checkWorktreeMergeConflicts(options));
            return plain(await mergeWorktreeIntoWorkspace({
              ...options,
              strategy: values.strategy === "merge" ? "merge" : "squash",
              confirmed: values.confirmed === true,
              ...(typeof values.commit_message === "string" ? { commitMessage: values.commit_message } : {}),
              revalidate: async () => {
                assertAuthorized(workspaceRoot);
                const current = await resolveSidecarWorktree(board, checkout.path, signal);
                if (current.binding || current.checkout.identity !== checkout.identity) {
                  throw new TeamError("TEAM_CONFLICT", "工作树归属发生变化，请重新预检。", { message_i18n: uiI18n("backend.sidecar.error.worktreeOwnerChanged") });
                }
              },
            }));
          });
        default:
          if (name.startsWith("team_ui_avatar_") || name === "team_ui_get_avatars") {
            return avatarTool(name, values, context);
          }
          if (RUNTIME_CONTROL_TOOLS.has(name)) {
            throw invalid("Unsupported runtime control tool: " + name, "backend.sidecar.error.unsupportedRuntimeTool", { tool: name }, { name });
          }
          throw invalid("Unknown UI tool: " + name, "backend.sidecar.error.unknownUiTool", { tool: name }, { name });
      }
    },
    readNativeSubagentActivity,
    getBoardWatchPaths(workspaceRoot: string, boardId: string): string[] {
      assertAuthorized(workspaceRoot);
      const root = requireRoot(workspaceRoot);
      const board = requireBoardId(boardId);
      const state = resolveStateDir(root, stateDir);
      return [state, join(state, board)];
    },
    close() {
      closing ??= (async () => {
        if (boardLeases > 0) await new Promise<void>((resolve) => { onBoardsIdle = resolve; });
        for (const { board } of boards.values()) closeBoard(board);
        boards.clear();
        transcripts.clear();
        nativeTails.clear();
        await Promise.all(pendingBoardCloses);
      })().finally(() => {
        closing = undefined;
        onBoardsIdle = undefined;
      });
      return closing;
    },
  };
}

interface NativeBindingRef {
  member_id: string;
  conversation_id: string;
  role: string;
}

/**
 * Reads the non-Lead native bindings of one board. The Lead conversation is
 * deliberately excluded: it is private routing metadata, not teammate activity.
 */
async function readNativeBindings(workspaceRoot: string, stateDir: string, boardId: string): Promise<NativeBindingRef[]> {
  const file = join(resolveStateDir(workspaceRoot, stateDir), NATIVE_BINDINGS_FILE_NAME);
  const text = await readPrivateText(file, MAX_BINDINGS_BYTES);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.bindings)) return [];
  const bindings: NativeBindingRef[] = [];
  const seen = new Set<string>();
  for (const item of parsed.bindings.slice(0, 256)) {
    if (!isRecord(item)) continue;
    const conversation = item.conversation_id;
    const memberId = item.member_id;
    const itemBoard = item.board_id;
    if (typeof conversation !== "string" || !CONVERSATION_ID_PATTERN.test(conversation)) continue;
    if (typeof memberId !== "string" || memberId.length === 0 || memberId.length > 128) continue;
    if (typeof itemBoard !== "string" || itemBoard.toLowerCase() !== boardId.toLowerCase()) continue;
    if (item.role === "lead") continue;
    if (seen.has(memberId)) continue;
    seen.add(memberId);
    bindings.push({
      member_id: memberId,
      conversation_id: conversation.toLowerCase(),
      role: typeof item.role === "string" ? item.role : "worker",
    });
  }
  return bindings;
}

/**
 * Selects the default active board when none was explicitly pinned: the shared
 * `pickPreferredBoard` heuristic of the MCP server decides, so the Web UI and the
 * MCP Apps view always open the same board.
 */

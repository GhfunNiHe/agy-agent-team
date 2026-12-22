import { constants, realpathSync } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { ACTIVITY_FILE_NAME, isActivityState, MAX_ACTIVITY_BYTES } from "../activity.js";
import { TaskProjection } from "../projection.js";
import { probeRuntimeCapabilities, sameStateDir } from "../runtime-control.js";
import { isTaskAccepted } from "../task-completion.js";
import { ConfigFiles, isJsonObject } from "../state-files.js";
import { resolveStateDir } from "../task-board.js";
import { normalizeBoardId, TeamError } from "../types.js";

export interface RecentBoard {
  workspace_root: string;
  board_id: string;
  updated_at: string;
}

export interface ActiveWorkspace {
  workspace_root: string;
  conversation_id?: string;
  updated_at: string;
}

export interface AvailableBoard extends RecentBoard {
  task_count: number;
  /** Number of in_progress tasks; omitted when 0 for compact backward-compatible payloads. */
  active_task_count?: number;
  /** Number of currently active/running members; omitted when 0. */
  running_member_count?: number;
  /** Bound Lead conversation UUID when available in activity.json. */
  lead_conversation_id?: string;
  /** True when the board carries a valid archive marker. */
  archived?: boolean;
  /** ISO-8601 moment the board was archived. */
  archived_at?: string;
}

export interface ScanWorkspaceBoardsOptions {
  /** Includes archived boards in the result; the default hides them. */
  includeArchived?: boolean;
}

export interface BoardArchiveState {
  archived: boolean;
  archivedAt?: string;
}

export interface BoardArchiveReceipt {
  board_id: string;
  archived: boolean;
  archived_at?: string;
}

export interface BoardCleanupResult {
  /** Boards that were archived by this call. */
  archived: string[];
  /** Boards that were considered but left active. */
  skipped: string[];
}

/** Safe marker file inside a board directory; the only archive state there is. */
export const BOARD_ARCHIVE_FILE = "archive.json";

const RECENT_FILE = "recent-boards.json";
const ACTIVE_WORKSPACE_FILE = "active-workspace.json";
const RECENT_LIMIT = 10;
const MAX_BOARD_OPTIONS = 256;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 4 * 1024;
const FILE_FLAGS = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

export function sameWorkspace(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function canonicalDir(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/** True when `candidate` lives inside the OS temporary directory (e.g., throwaway test dirs). */
export function isTempWorkspacePath(candidate: string): boolean {
  const roots = new Set<string>();
  for (const raw of [tmpdir(), process.env.TEMP, process.env.TMP]) {
    if (typeof raw === "string" && raw.trim().length > 0) roots.add(canonicalDir(raw));
  }
  const target = canonicalDir(candidate);
  for (const tempRoot of roots) {
    const compareRoot = process.platform === "win32" ? tempRoot.toLowerCase() : tempRoot;
    const compareTarget = process.platform === "win32" ? target.toLowerCase() : target;
    if (compareTarget === compareRoot) return true;
    const rel = relative(compareRoot, compareTarget);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
  }
  return false;
}

function readEntries(input: unknown): RecentBoard[] {
  if (!Array.isArray(input)) return [];
  const entries: RecentBoard[] = [];
  for (const item of input.slice(0, RECENT_LIMIT)) {
    if (!isJsonObject(item) || typeof item.workspace_root !== "string"
      || typeof item.board_id !== "string" || typeof item.updated_at !== "string") continue;
    const at = Date.parse(item.updated_at);
    if (!Number.isFinite(at) || item.workspace_root.length > 4096) continue;
    try {
      entries.push({
        workspace_root: item.workspace_root,
        board_id: normalizeBoardId(item.board_id),
        updated_at: new Date(at).toISOString(),
      });
    } catch { /* A damaged entry need only be skipped. */ }
  }
  return entries.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function recentBoards(home?: string): RecentBoard[] {
  try {
    return readEntries(new ConfigFiles("global", undefined, home).read(RECENT_FILE)?.boards);
  } catch {
    return [];
  }
}

export function readActiveWorkspace(home?: string): ActiveWorkspace | null {
  try {
    const raw = new ConfigFiles("global", undefined, home).read(ACTIVE_WORKSPACE_FILE);
    if (!isJsonObject(raw) || typeof raw.workspace_root !== "string" || typeof raw.updated_at !== "string") return null;
    const root = raw.workspace_root.trim();
    if (root.length === 0 || root.length > 4096 || !isAbsolute(root)) return null;
    const at = Date.parse(raw.updated_at);
    if (!Number.isFinite(at)) return null;
    const conversationId = typeof raw.conversation_id === "string" && raw.conversation_id.trim().length > 0 && raw.conversation_id.trim().length <= 256
      ? raw.conversation_id.trim()
      : undefined;
    return {
      workspace_root: root,
      ...(conversationId === undefined ? {} : { conversation_id: conversationId }),
      updated_at: new Date(at).toISOString(),
    };
  } catch {
    return null;
  }
}

export async function rememberActiveWorkspace(
  workspaceRoot: string,
  options: { conversationId?: string; home?: string } = {},
): Promise<void> {
  try {
    const trimmed = typeof workspaceRoot === "string" ? workspaceRoot.trim() : "";
    if (trimmed.length === 0 || trimmed.length > 4096 || !isAbsolute(trimmed)) return;
    const conv = typeof options.conversationId === "string" && options.conversationId.trim().length > 0 && options.conversationId.trim().length <= 256
      ? options.conversationId.trim()
      : undefined;
    const incomingTemp = isTempWorkspacePath(trimmed);
    await new ConfigFiles("global", undefined, options.home).update(ACTIVE_WORKSPACE_FILE, (previous) => {
      const prevRoot = typeof previous.workspace_root === "string" ? previous.workspace_root.trim() : "";
      if (incomingTemp && prevRoot.length > 0 && isAbsolute(prevRoot) && !isTempWorkspacePath(prevRoot)) {
        return previous;
      }
      return {
        workspace_root: trimmed,
        ...(conv === undefined ? {} : { conversation_id: conv }),
        updated_at: new Date().toISOString(),
      };
    });
  } catch { /* A preference file failure must not undo a committed hook or board operation. */ }
}

export async function rememberBoard(board: { workspaceRoot: string; boardId: string }, home?: string): Promise<void> {
  try {
    await new ConfigFiles("global", undefined, home).update(RECENT_FILE, (value) => {
      const boards = readEntries(value.boards).filter((item) =>
        !sameWorkspace(item.board_id, board.boardId) || !sameWorkspace(item.workspace_root, board.workspaceRoot));
      return { boards: [{
        workspace_root: board.workspaceRoot,
        board_id: board.boardId,
        updated_at: new Date().toISOString(),
      }, ...boards.slice(0, RECENT_LIMIT - 1)] };
    });
  } catch { /* A preference file failure must not undo a committed task or plan. */ }
  await rememberActiveWorkspace(board.workspaceRoot, { home });
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function invalidArgument(message: string, details: Record<string, unknown> = {}): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function persistenceFailure(action: string, target: string, cause?: unknown): TeamError {
  const causeCode = (cause as NodeJS.ErrnoException | null)?.code ?? "unknown";
  const code = causeCode === "EACCES" || causeCode === "EPERM"
    ? "TEAM_UNAUTHORIZED"
    : "TEAM_TASK_PERSISTENCE_UNCONFIRMED";
  return new TeamError(code, "could not " + action + " the board archive marker", {
    path: target,
    cause: causeCode,
  });
}

/** Reads the archive marker of one board directory; null means "not archived". */
async function readArchiveMarker(boardDir: string): Promise<{ archivedAt?: string } | null> {
  const file = join(boardDir, BOARD_ARCHIVE_FILE);
  let before: Stats;
  try {
    before = await lstat(file);
  } catch {
    return null;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size > MAX_ARCHIVE_BYTES) {
    return null;
  }
  let handle: FileHandle;
  try {
    handle = await open(file, FILE_FLAGS);
  } catch {
    return null;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size > MAX_ARCHIVE_BYTES) return null;
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) return null;
      offset += bytesRead;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.toString("utf8"));
    } catch {
      return null;
    }
    if (!isJsonObject(parsed) || parsed.archived !== true) return null;
    const at = typeof parsed.archived_at === "string" ? Date.parse(parsed.archived_at) : Number.NaN;
    return Number.isFinite(at) ? { archivedAt: new Date(at).toISOString() } : {};
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface BoardTaskCounts {
  total: number;
  active: number;
  completed: number;
  updatedAt: string;
}

const ACTIVE_MEMBER_STATES = new Set(["thinking", "reading", "coding", "running_cmd", "messaging"]);
const ACTIVITY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_ACTIVITY_SUMMARY_BYTES = 256 * 1024;

interface BoardActivitySummary {
  leadConversationId?: string;
  runningMembers: number;
  updatedAt?: string;
}

/** Returns undefined only for an initially absent file, and null for an unsafe or failed read. */
async function readBoundedActivityFile(directory: string, maxBytes: number): Promise<{ text: string; mtime: Date } | null | undefined> {
  const file = join(directory, ACTIVITY_FILE_NAME);
  let before: Stats;
  try {
    before = await lstat(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? undefined : null;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 || before.size > maxBytes) return null;
  let handle: FileHandle;
  try {
    handle = await open(file, FILE_FLAGS);
  } catch {
    return null;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size > maxBytes) return null;
    // Read one extra byte to detect growth, without exceeding the cap by more than one byte.
    const buffer = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== opened.size || after.size !== opened.size || after.nlink !== 1
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) return null;
    return { text: buffer.toString("utf8", 0, offset), mtime: opened.mtime };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readBoardActivitySummary(directory: string): Promise<BoardActivitySummary> {
  const raw = await readBoundedActivityFile(directory, MAX_ACTIVITY_SUMMARY_BYTES);
  if (!raw) return { runningMembers: 0 };
  try {
    const parsed: unknown = JSON.parse(raw.text);
    if (!isJsonObject(parsed)) return { runningMembers: 0 };
    const leadConversationId = typeof parsed.lead_conversation_id === "string"
      && ACTIVITY_UUID_PATTERN.test(parsed.lead_conversation_id)
      ? parsed.lead_conversation_id.toLowerCase()
      : undefined;
    let runningMembers = 0;
    let latestMs = typeof parsed.updated_at === "string" ? Date.parse(parsed.updated_at) : Number.NaN;
    const considerTimestamp = (raw: unknown): void => {
      if (typeof raw !== "string") return;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) latestMs = ms;
    };
    if (Array.isArray(parsed.members)) {
      for (const item of parsed.members) {
        if (!isJsonObject(item)) continue;
        if (typeof item.state === "string" && ACTIVE_MEMBER_STATES.has(item.state)) {
          runningMembers += 1;
        }
        considerTimestamp(item.updated_at);
        considerTimestamp(item.state_at);
      }
    }
    if (Array.isArray(parsed.messages)) {
      for (const item of parsed.messages) {
        if (!isJsonObject(item)) continue;
        considerTimestamp(item.at);
      }
    }
    const updatedAt = Number.isFinite(latestMs)
      ? new Date(latestMs).toISOString()
      : raw.mtime.toISOString();
    return {
      ...(leadConversationId === undefined ? {} : { leadConversationId }),
      runningMembers,
      updatedAt,
    };
  } catch {
    return { runningMembers: 0 };
  }
}

/**
 * Replays one board journal and counts its non-deleted tasks. The file must be a
 * private regular file of bounded size; the opened descriptor is re-checked so a
 * swap between `lstat` and `read` cannot redirect the replay.
 */
async function readBoardTaskCounts(directory: string, boardId: string): Promise<BoardTaskCounts | null> {
  const file = join(directory, "journal.jsonl");
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_JOURNAL_BYTES) return null;
  const handle = await open(file, FILE_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino
      || stat.size > MAX_JOURNAL_BYTES) return null;
    const projection = new TaskProjection(boardId);
    if (stat.size > 0) {
      let pending = "";
      const stream = handle.createReadStream({ start: 0, end: stat.size - 1, autoClose: false, encoding: "utf8" });
      for await (const chunk of stream) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) projection.applyLine(line);
      }
      if (pending !== "") return null;
    }
    let total = 0;
    let active = 0;
    let completed = 0;
    for (const task of projection.tasks.values()) {
      if (task.status === "deleted") continue;
      total += 1;
      if (task.status === "in_progress") active += 1;
      if (isTaskAccepted(task)) completed += 1;
    }
    return { total, active, completed, updatedAt: stat.mtime.toISOString() };
  } finally {
    await handle.close();
  }
}

async function summarizeBoard(
  workspaceRoot: string,
  directory: string,
  boardId: string,
  includeArchived: boolean,
): Promise<AvailableBoard | null> {
  try {
    if (!(await lstat(directory)).isDirectory()) return null;
    // Hidden archived boards don't need their journal replayed or activity read.
    if (!includeArchived && (await readArchiveMarker(directory)) !== null) return null;
    const [counts, activitySummary, marker] = await Promise.all([
      readBoardTaskCounts(directory, boardId),
      readBoardActivitySummary(directory),
      includeArchived ? readArchiveMarker(directory) : null,
    ]);
    if (counts === null) return null;
    const updatedAt = activitySummary.updatedAt && activitySummary.updatedAt > counts.updatedAt
      ? activitySummary.updatedAt
      : counts.updatedAt;
    const board: AvailableBoard = {
      workspace_root: workspaceRoot,
      board_id: boardId,
      task_count: counts.total,
      updated_at: updatedAt,
      ...(counts.active > 0 ? { active_task_count: counts.active } : {}),
      ...(activitySummary.runningMembers > 0 ? { running_member_count: activitySummary.runningMembers } : {}),
      ...(activitySummary.leadConversationId === undefined ? {} : { lead_conversation_id: activitySummary.leadConversationId }),
    };
    if (marker !== null) {
      board.archived = true;
      if (marker.archivedAt !== undefined) board.archived_at = marker.archivedAt;
    }
    return board;
  } catch {
    return null;
  }
}

export async function scanWorkspaceBoards(
  workspaceRoot: string,
  stateDir: string,
  signal: AbortSignal,
  options: ScanWorkspaceBoardsOptions = {},
): Promise<AvailableBoard[]> {
  if (options === null || typeof options !== "object") {
    throw invalidArgument("options must be an object", { field: "options" });
  }
  const includeArchived = options.includeArchived === true;
  let directory: Awaited<ReturnType<typeof opendir>>;
  try {
    directory = await opendir(resolveStateDir(workspaceRoot, stateDir));
  } catch {
    return [];
  }
  const boards: AvailableBoard[] = [];
  try {
    for await (const entry of directory) {
      if (signal.aborted || boards.length >= MAX_BOARD_OPTIONS) break;
      if (!entry.isDirectory()) continue;
      let boardId: string;
      try {
        boardId = normalizeBoardId(entry.name);
      } catch (error) {
        if (!(error instanceof TeamError)) throw error;
        continue;
      }
      const board = await summarizeBoard(workspaceRoot, join(directory.path, entry.name), boardId, includeArchived);
      if (board === null) continue;
      boards.push(board);
    }
  } catch { /* Return the valid boards discovered before a directory error. */ }
  return boards.sort((left, right) => right.updated_at.localeCompare(left.updated_at) || left.board_id.localeCompare(right.board_id));
}

/**
 * Resolves one existing board directory, refusing a link or a redirected state
 * directory at every level. Throws TEAM_INVALID_ARGUMENT for an unsafe path.
 */
async function resolveBoardDirectory(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
): Promise<string | null> {
  const board = normalizeBoardId(boardId);
  const state = resolveStateDir(workspaceRoot, stateDir);
  let stateStat: Stats;
  try {
    stateStat = await lstat(state);
  } catch (error) {
    if (missingPath(error)) return null;
    throw persistenceFailure("inspect", state, error);
  }
  if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
    throw invalidArgument("the state directory must be a real directory", { path: state });
  }
  if (relative(await realpath(state), state) !== "") {
    throw invalidArgument("the state directory must not be redirected", { path: state });
  }
  const directory = join(state, board);
  let boardStat: Stats;
  try {
    boardStat = await lstat(directory);
  } catch (error) {
    if (missingPath(error)) return null;
    throw persistenceFailure("inspect", directory, error);
  }
  if (boardStat.isSymbolicLink() || !boardStat.isDirectory()) {
    throw invalidArgument("the board directory must be a real directory", { board_id: board, path: directory });
  }
  if (relative(await realpath(directory), directory) !== "") {
    throw invalidArgument("the board directory must not be redirected", { board_id: board, path: directory });
  }
  return directory;
}

/** Reports whether one board has a valid archive marker; never throws. */
export async function isBoardArchived(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
): Promise<BoardArchiveState> {
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, boardId);
  if (directory === null) return { archived: false };
  const marker = await readArchiveMarker(directory);
  if (marker === null) return { archived: false };
  return marker.archivedAt === undefined
    ? { archived: true }
    : { archived: true, archivedAt: marker.archivedAt };
}

async function writeArchiveMarker(directory: string, archivedAt: string): Promise<void> {
  const target = join(directory, BOARD_ARCHIVE_FILE);
  let existing: Stats | null;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (!missingPath(error)) throw persistenceFailure("inspect", target, error);
    existing = null;
  }
  // Never write through a link or over an unexpected object.
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
    throw invalidArgument("the board archive marker is not a private regular file", { path: target });
  }
  const body = `${JSON.stringify({ archived: true, archived_at: archivedAt }, null, 2)}\n`;
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, target);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw persistenceFailure("replace", target, error);
  }
}

async function removeArchiveMarker(directory: string): Promise<void> {
  const target = join(directory, BOARD_ARCHIVE_FILE);
  let existing: Stats;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (missingPath(error)) return;
    throw persistenceFailure("inspect", target, error);
  }
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw invalidArgument("the board archive marker is not a regular file", { path: target });
  }
  try {
    await unlink(target);
  } catch (error) {
    if (missingPath(error)) return;
    throw persistenceFailure("remove", target, error);
  }
}

/**
 * Marks one board archived or active. An archived board keeps its journal and
 * activity intact; only a small private `archive.json` marker is written, so the
 * decision is reversible and never destroys task history.
 */
export async function archiveBoard(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
  archived: boolean,
): Promise<BoardArchiveReceipt> {
  if (typeof archived !== "boolean") {
    throw invalidArgument("archived must be a boolean", { field: "archived" });
  }
  const board = normalizeBoardId(boardId);
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, board);
  if (directory === null) {
    throw invalidArgument("the board directory does not exist", { board_id: board });
  }
  if (!archived) {
    await removeArchiveMarker(directory);
    return { board_id: board, archived: false };
  }
  const archivedAt = new Date().toISOString();
  await writeArchiveMarker(directory, archivedAt);
  return { board_id: board, archived: true, archived_at: archivedAt };
}

/**
 * Best-effort unarchive when new team work starts on a previously archived board.
 * Never throws so a marker failure cannot block a committed task, plan or spawn.
 */
export async function unarchiveBoardIfArchived(
  board: { workspaceRoot: string; stateDir: string; boardId: string },
): Promise<void> {
  try {
    const state = await isBoardArchived(board.workspaceRoot, board.stateDir, board.boardId);
    if (state.archived) {
      await archiveBoard(board.workspaceRoot, board.stateDir, board.boardId, false);
    }
  } catch { /* Best-effort; never undo committed work. */ }
}

// Match the persisted member ID and timestamp bounds in activity.ts without normalizing them.
const ACTIVITY_MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function isActivityTimestamp(value: unknown): boolean {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

/** Checks persisted members, not their refreshed or truncated display projection. */
function activityBlocksCleanup(text: string, boardId: string): boolean {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return true;
  }
  if (!isJsonObject(document) || (Object.hasOwn(document, "board_id") && document.board_id !== boardId)) return true;
  if (!Object.hasOwn(document, "members")) return false;
  if (!Array.isArray(document.members)) return true;
  for (const member of document.members) {
    if (!isJsonObject(member)
      || typeof member.member_id !== "string" || !ACTIVITY_MEMBER_ID_PATTERN.test(member.member_id)
      || typeof member.label !== "string" || member.label.length === 0 || member.label.length > 128
      || (member.kind !== "lead" && member.kind !== "native" && member.kind !== "external")
      || (member.role !== "lead" && member.role !== "worker" && member.role !== "reviewer")
      || !isActivityState(member.state) || !isActivityTimestamp(member.state_at)
      || !isActivityTimestamp(member.updated_at) || !Array.isArray(member.logs)) return true;
    // A genuine idle or blocked member has not exited; only terminal states allow cleanup.
    if (member.state !== "completed" && member.state !== "error") return true;
  }
  return false;
}

/** Protects a finished board unless its activity and peer runtimes allow cleanup. */
export async function shouldSkipBoardCleanup(options: {
  workspaceRoot: string;
  stateDir: string;
  boardId: string;
  boardDir: string;
  home?: string;
  signal: AbortSignal;
}): Promise<boolean> {
  const { workspaceRoot, stateDir, boardId, boardDir, home, signal } = options;
  // Keep the directory checks independent of the leaf-file safety checks.
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, boardId).catch(() => null);
  if (directory === null || relative(directory, boardDir) !== "") return true;
  const activity = await readBoundedActivityFile(directory, MAX_ACTIVITY_BYTES);
  if (activity === null || (activity !== undefined && activityBlocksCleanup(activity.text, boardId))) return true;

  const live = await probeRuntimeCapabilities({
    workspaceRoot, boardId, stateDir, signal, ...(home === undefined ? {} : { home }),
  });
  if (live.reason === "ambiguous" || live.reason === "capability_mismatch") return true;
  // An in-scope live descriptor that couldn't report capabilities isn't proof
  // of inactivity. Ignore out-of-scope peers and allow the normal no-peer case.
  if (live.candidates?.some(candidate => candidate.capabilitySupported === false
    && (candidate.workspaceRoot === undefined || sameWorkspace(resolve(candidate.workspaceRoot), resolve(workspaceRoot)))
    && (candidate.stateDir === undefined
      || sameStateDir(candidate.workspaceRoot ?? workspaceRoot, candidate.stateDir, workspaceRoot, stateDir)))) return true;
  return live.board?.members.some(member => member.status === "running" || member.status === "idle" || member.status === "blocked") === true;
}

/**
 * Archives every non-archived board whose tasks are all accepted. A board that
 * still has an interactive member (`activeBoardIds`) is never archived, and a
 * board with zero tasks is never archived either: an empty board is not "done".
 *
 * A failure for one board only skips it; the scan keeps going.
 */
export async function cleanupCompletedBoards(
  workspaceRoot: string,
  stateDir: string,
  signal: AbortSignal,
  activeBoardIds?: ReadonlySet<string>,
  hasLiveMembers?: (boardId: string, boardDir: string) => Promise<boolean>,
): Promise<BoardCleanupResult> {
  const result: BoardCleanupResult = { archived: [], skipped: [] };
  const active = new Set<string>();
  for (const id of activeBoardIds ?? []) active.add(id.toLowerCase());
  let state;
  try {
    state = resolveStateDir(workspaceRoot, stateDir);
  } catch {
    return result;
  }
  let directory: Awaited<ReturnType<typeof opendir>>;
  try {
    directory = await opendir(state);
  } catch {
    return result;
  }
  try {
    for await (const entry of directory) {
      if (signal?.aborted === true) break;
      if (!entry.isDirectory()) continue;
      let boardId: string;
      try {
        boardId = normalizeBoardId(entry.name);
      } catch (error) {
        if (!(error instanceof TeamError)) throw error;
        continue;
      }
      const boardDir = join(directory.path, entry.name);
      const marker = await readArchiveMarker(boardDir);
      if (marker !== null) continue;
      let counts: BoardTaskCounts | null = null;
      try {
        counts = await readBoardTaskCounts(boardDir, boardId);
      } catch {
        counts = null;
      }
      const finished = counts !== null && counts.total > 0 && counts.completed === counts.total;
      if (!finished || active.has(boardId.toLowerCase())) {
        result.skipped.push(boardId);
        continue;
      }
      try {
        if (hasLiveMembers && await hasLiveMembers(boardId, boardDir)) {
          result.skipped.push(boardId);
          continue;
        }
        if (signal?.aborted) break;
        await archiveBoard(workspaceRoot, stateDir, boardId, true);
        result.archived.push(boardId);
      } catch {
        result.skipped.push(boardId);
      }
    }
  } catch { /* Return the boards handled before a directory error. */ }
  return result;
}

/**
 * Selects the default active board when none was explicitly pinned:
 * 1) Non-archived board whose lead_conversation_id matches conversationId (most recently updated);
 * 2) Non-archived board with running members (most recently updated);
 * 3) Non-archived board with active in_progress tasks (most recently updated);
 * 4) Non-archived non-empty board (task_count > 0, most recently updated — avoids empty "default");
 * 5) Most recent remembered board or first board in list.
 */
export function pickPreferredBoard(
  choices: readonly AvailableBoard[],
  options: { conversationId?: string; recent?: readonly RecentBoard[] } = {},
): AvailableBoard | undefined {
  if (choices.length === 0) return undefined;
  const visible = choices.filter((choice) => choice.archived !== true);
  const nonTempVisible = visible.filter((choice) => !isTempWorkspacePath(choice.workspace_root));
  const pool = nonTempVisible.length > 0 ? nonTempVisible : (visible.length > 0 ? visible : choices);
  const byUpdated = (left: AvailableBoard, right: AvailableBoard) =>
    right.updated_at.localeCompare(left.updated_at) || left.board_id.localeCompare(right.board_id);

  const normalizedConv = typeof options.conversationId === "string" && ACTIVITY_UUID_PATTERN.test(options.conversationId.trim())
    ? options.conversationId.trim().toLowerCase()
    : undefined;
  if (normalizedConv !== undefined) {
    const matched = pool
      .filter((choice) => choice.lead_conversation_id?.toLowerCase() === normalizedConv)
      .sort(byUpdated)[0];
    if (matched !== undefined) return matched;
  }

  const withRunning = pool.filter((choice) => (choice.running_member_count ?? 0) > 0).sort(byUpdated)[0];
  if (withRunning !== undefined) return withRunning;

  const withActiveTasks = pool.filter((choice) => (choice.active_task_count ?? 0) > 0).sort(byUpdated)[0];
  if (options.recent && options.recent.length > 0) {
    const latestRecent = options.recent.find((item) =>
      pool.some((choice) =>
        sameWorkspace(choice.workspace_root, item.workspace_root)
        && sameWorkspace(choice.board_id, item.board_id)));
    if (latestRecent !== undefined) {
      const latestChoice = pool.find((choice) =>
        sameWorkspace(choice.workspace_root, latestRecent.workspace_root)
        && sameWorkspace(choice.board_id, latestRecent.board_id));
      if (latestChoice !== undefined && (latestChoice.task_count > 0 || latestChoice.lead_conversation_id !== undefined)) {
        const latestRecency = latestRecent.updated_at > latestChoice.updated_at
          ? latestRecent.updated_at
          : latestChoice.updated_at;
        if (withActiveTasks === undefined || latestRecency > withActiveTasks.updated_at) {
          return latestChoice;
        }
      }
    }
  }
  if (withActiveTasks !== undefined) return withActiveTasks;

  if (options.recent && options.recent.length > 0) {
    for (const item of options.recent) {
      const found = pool.find((choice) =>
        choice.task_count > 0
        && sameWorkspace(choice.workspace_root, item.workspace_root)
        && sameWorkspace(choice.board_id, item.board_id));
      if (found !== undefined) return found;
    }
  }

  const nonEmpty = pool.filter((choice) => choice.task_count > 0).sort(byUpdated)[0];
  if (nonEmpty !== undefined) return nonEmpty;

  if (options.recent && options.recent.length > 0) {
    for (const item of options.recent) {
      const found = pool.find((choice) =>
        sameWorkspace(choice.workspace_root, item.workspace_root) && sameWorkspace(choice.board_id, item.board_id));
      if (found !== undefined) return found;
    }
  }
  return [...pool].sort(byUpdated)[0];
}

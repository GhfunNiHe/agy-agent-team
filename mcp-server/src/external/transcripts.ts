/**
 * External teammate transcript store (SPEC 3.4).
 *
 * The runtime keeps every external teammate conversation in memory; this store is
 * the cold copy used after a restart and for the visual board's detail drawer.
 *
 * Layout
 * - One JSONL file per board and member:
 *   `<stateDir>/<boardId>/transcripts/<member file>.jsonl`, where `<stateDir>`
 *   is `<workspaceRoot>/.agent-team` unless the board chose a custom state
 *   directory. The board id is a path segment, so the same member name on two
 *   boards, or on two state directories, never shares a file.
 * - One line per stored entry. Every line is self-contained, so a torn trailing
 *   line from a crash is skipped on read and only costs that one entry.
 *
 * Writes
 * - append() copies and normalizes the messages synchronously (live runtime code
 *   may mutate them afterwards) and queues them. One background chain writes the
 *   queue in order, so concurrent appends never interleave and a failed write
 *   can not hold the entry back forever. The chain itself never stays rejected.
 * - flush() resolves once everything queued so far reached the disk; a write
 *   failure rejects it, read() still resolves with the entries that did land.
 *
 * Durability
 * - A torn trailing line from a crash is dropped before the next append, so the
 *   following entry never joins it. Older records are pruned by count
 *   and byte size without renumbering the cursor. The cursor is exclusive.
 *
 * Safety
 * - Every text, thinking, tool-result and error string passes the redactor
 *   before it is truncated: a truncated credential fragment no longer matches the
 *   redactor's patterns.
 * - Only text is persisted. Provider response ids, thinking signatures, tool
 *   signatures, images, usage and metadata never reach the disk.
 * - The file is private (0600). Each open inspects the file it holds (fstat),
 *   never a path that a name swap could redirect; a symbolic link, a hard link
 *   or a non-regular file fails instead of being followed. Reads use one handle
 *   from open to read, so no reopen happens between the check and the read.
 */
import { createHash } from "node:crypto";
import { constants as fsFlags, type BigIntStats } from "node:fs";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import lockfile from "proper-lockfile";

import { TeamError } from "../types.js";
import type { Redactor } from "./config.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

/** The handle type of node:fs/promises; the namespace of node:fs does not export it. */
type FileHandle = Awaited<ReturnType<typeof nodeFsp.open>>;

/** Directory under the board directory that holds the transcript files. */
export const TRANSCRIPT_DIR_NAME = "transcripts";
/** Suffix of one member transcript file. */
export const TRANSCRIPT_FILE_SUFFIX = ".jsonl";
/** Largest number of entries one read returns when the caller does not choose. */
export const MAX_TRANSCRIPT_PAGE = 100;


export type TranscriptBlockKind = "text" | "thinking" | "tool_call" | "tool_result";

/** One stored block of one transcript entry; every field is safe to show. */
export interface TranscriptBlock {
  readonly kind: TranscriptBlockKind;
  readonly text: string;
  /** Tool name of a tool call or tool result. */
  readonly tool?: string;
  /** Tool call id of a tool result, when the caller needs to pair it. */
  readonly id?: string;
  /** True when the stored text was cut short by the per-block limit. */
  readonly truncated?: boolean;
}

/** One stored transcript message. */
export interface TranscriptEntry {
  /** Monotonic position in this member history, starting at 0. */
  readonly index: number;
  readonly role: string;
  /** ISO-8601 timestamp of the message, when it has one. */
  readonly at?: string;
  readonly blocks: readonly TranscriptBlock[];
}

/** One window of transcript entries plus the cursors around it. */
export interface TranscriptPage {
  readonly entries: TranscriptEntry[];
  /** Index of the last entry returned; pass it back as after_index. */
  readonly next_index: number;
  /** True when the file holds entries after next_index. */
  readonly has_more: boolean;
  /** Oldest index the file still holds; -1 when the file is empty. */
  readonly first_index: number;
  /** Newest index the file holds; -1 when the file is empty. */
  readonly latest_index: number;
  /** True when entries older than this window are still available. */
  readonly has_older: boolean;
}

/** Largest text kept for prose and reasoning blocks; longer text keeps its head and is flagged. */
const MAX_TEXT_BLOCK_CHARS = 16 * 1024;
/** Largest text kept for tool calls, tool results and any other block kind. */
const MAX_TOOL_BLOCK_CHARS = 4096;
/** Largest entry timestamp accepted; longer or unparsable values are dropped. */
const MAX_TIMESTAMP_LENGTH = 64;
/** Largest one stored JSONL line; a larger entry is stored in shortened form. */
const MAX_LINE_BYTES = 128 * 1024;
/** In-memory entry cap of one read, protecting a hostile line count. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const PREFIX_CHUNK_BYTES = 256 * 1024;
const MAX_BLOCKS = 64;
const FILE_NOFOLLOW = process.platform === "win32" ? 0 : fsFlags.O_NOFOLLOW | fsFlags.O_NONBLOCK;
const BOARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MEMBER_SLUG_PATTERN = /[^A-Za-z0-9._-]+/gu;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/u;

interface QueuedEntry {
  readonly entries: readonly TranscriptEntry[];
}

interface WriteQueue {
  readonly entries: QueuedEntry[];
  chain: Promise<void>;
  error: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Fails closed: a throwing redactor or a non-string result never yields the input. */
function redactText(redact: Redactor, text: string): string {
  let output: unknown;
  try {
    output = redact(text);
  } catch {
    return "[redacted]";
  }
  return typeof output === "string" ? output : "[redacted]";
}

/** Prose and reasoning keep a larger budget than tool payloads. */
function blockLimit(kind: TranscriptBlockKind): number {
  return kind === "text" || kind === "thinking" ? MAX_TEXT_BLOCK_CHARS : MAX_TOOL_BLOCK_CHARS;
}

/** Redacts the whole text first, then keeps its head: truncation must not split a secret. */
function boundedBlock(redact: Redactor, value: string, limit: number): { text: string; truncated?: boolean } {
  const redacted = redactText(redact, value);
  if (redacted.length <= limit) return { text: redacted };
  return { text: sliceSurrogateSafe(redacted, 0, limit), truncated: true };
}

function concatText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text") continue;
    if (typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** An ISO timestamp from either an ISO string or an epoch-millisecond number. */
function isoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Math.abs(value) <= 8.64e15) {
    return new Date(value).toISOString();
  }
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TIMESTAMP_LENGTH) return undefined;
  if (!TIMESTAMP_PATTERN.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? value : undefined;
}
/**
 * Normalizes pi-ai messages into stored entries.
 *
 * Drops queued steering messages (role "custom") and anything that is not a
 * user, assistant or tool-result message; a system message keeps only its
 * instructions, never its tool declarations. Every string passes the redactor
 * here, so a caller can never hold an unredacted copy of a normalized entry.
 * Indexes are page-local, so the result of two separate reads can be joined
 * without renumbering.
 */
export function transcriptEntries(messages: readonly unknown[], redact: Redactor): TranscriptEntry[] {
  if (typeof redact !== "function") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "redact must be a function", { field: "redact" });
  }
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    const entry = transcriptEntry(message, entries.length);
    if (entry === null) continue;
    entries.push(sanitizeEntry(entry, redact));
  }
  return entries;
}

function transcriptEntry(message: unknown, index: number): TranscriptEntry | null {
  if (!isRecord(message)) return null;
  const role = message.role;
  if (role === "user") return { index, role, at: isoTimestamp(message.timestamp) ?? undefined, blocks: userBlocks(message.content) };

  if (role === "assistant") return { index, role, at: isoTimestamp(message.timestamp), blocks: assistantBlocks(message) };
  if (role === "toolResult") return { index, role, at: isoTimestamp(message.timestamp) ?? undefined, blocks: toolResultBlocks(message) };
  if (role === "system") {
    const text = concatText(message.content);
    return text.length === 0 ? null : { index, role, at: isoTimestamp(message.timestamp) ?? undefined, blocks: [{ kind: "text", text }] };
  }
  return null;
}

function userBlocks(content: unknown): TranscriptBlock[] {
  if (typeof content === "string") return content.length === 0 ? [] : [{ kind: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const blocks: TranscriptBlock[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    blocks.push({ kind: "text", text: block.text });
  }
  return blocks;
}

function assistantBlocks(message: Record<string, unknown>): TranscriptBlock[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  const blocks: TranscriptBlock[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") blocks.push({ kind: "text", text: block.text });
    else if (block.type === "thinking" && typeof block.thinking === "string") {
      blocks.push({ kind: "thinking", text: block.thinking });
    } else if (block.type === "toolCall") {
      const tool = typeof block.name === "string" ? block.name : "tool";
      const id = typeof block.id === "string" ? block.id : undefined;
      const call: TranscriptBlock = { kind: "tool_call", text: argumentsText(block.arguments), tool };
      if (id === undefined) blocks.push(call);
      else blocks.push({ ...call, id });
    }
  }
  // An aborted or failed turn must not look like a finished answer.
  if (message.stopReason === "error" && typeof message.errorMessage === "string" && message.errorMessage.length > 0) {
    blocks.push({ kind: "text", text: "[error] " + message.errorMessage });
  }
  return blocks;
}

function toolResultBlocks(message: Record<string, unknown>): TranscriptBlock[] {
  const tool = typeof message.toolName === "string" ? message.toolName : "tool";
  const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  const parts: string[] = [];
  if (message.isError === true) parts.push("[error]");
  const content = message.content;
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      parts.push(block.text);
    }
  }
  const result: TranscriptBlock = { kind: "tool_result", text: parts.join("\n"), tool };
  return [id === undefined ? result : { ...result, id }];
}

function argumentsText(value: unknown): string {
  if (value === undefined) return "";
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : "";
  } catch {
    return "";
  }
}

/**
 * The live-runtime counterpart of read(): the same window and cursor semantics,
 * applied to an in-memory conversation instead of the stored file.
 *
 * Indexes are page-local and start at 0; an omitted afterIndex starts at the
 * first entry. next_index is the index of the last entry returned, so passing it
 * back returns the entries after it; an empty page keeps the requested
 * afterIndex, or -1 when the whole conversation was empty.
 */
export function transcriptPage(
  messages: readonly unknown[],
  redact: Redactor,
  afterIndex?: number,
  limit?: number,
  baseIndex = 0,
): TranscriptPage {
  const cursor = normalizeAfterIndex(afterIndex);
  const size = normalizeLimit(limit);
  const window: TranscriptEntry[] = [];
  let index = baseIndex;
  for (const message of messages) {
    if (!isRecord(message) || !["user", "assistant", "toolResult", "system"].includes(String(message.role))) continue;
    if (message.role === "system" && concatText(message.content).length === 0) continue;
    if (index > cursor && window.length < size) {
      const entry = transcriptEntry(message, index);
      if (entry !== null) window.push(sanitizeEntry(entry, redact));
    }
    index += 1;
  }
  const latest = index === baseIndex ? -1 : index - 1;
  return pageOf(latest, latest >= baseIndex ? baseIndex : -1, cursor, window);
}

/**
 * The live-runtime counterpart of readTail(): the newest window of an in-memory
 * conversation. Indexes are page-local like transcriptPage().
 */
export function transcriptTailPage(
  messages: readonly unknown[],
  redact: Redactor,
  limit?: number,
  baseIndex = 0,
): TranscriptPage {
  const size = normalizeLimit(limit);
  const accepted: unknown[] = [];
  let index = baseIndex;
  for (const message of messages) {
    if (!isRecord(message) || !["user", "assistant", "toolResult", "system"].includes(String(message.role))) continue;
    if (message.role === "system" && concatText(message.content).length === 0) continue;
    accepted.push(message);
    index += 1;
  }
  const latest = index - 1;
  const first = accepted.length === 0 ? -1 : baseIndex;
  const start = Math.max(0, accepted.length - size);
  const window: TranscriptEntry[] = [];
  for (let at = start; at < accepted.length; at += 1) {
    const entry = transcriptEntry(accepted[at], baseIndex + at);
    if (entry !== null) window.push(sanitizeEntry(entry, redact));
  }
  return tailPageOf(latest, first, window);
}

/**
 * The live-runtime counterpart of readBefore(): the window just before
 * beforeIndex, so a reader can scroll back through an in-memory conversation.
 */
export function transcriptBeforePage(
  messages: readonly unknown[],
  redact: Redactor,
  beforeIndex: number,
  limit?: number,
  baseIndex = 0,
): TranscriptPage {
  const cursor = normalizeBeforeIndex(beforeIndex);
  const size = normalizeLimit(limit);
  const accepted: unknown[] = [];
  let index = baseIndex;
  for (const message of messages) {
    if (!isRecord(message) || !["user", "assistant", "toolResult", "system"].includes(String(message.role))) continue;
    if (message.role === "system" && concatText(message.content).length === 0) continue;
    accepted.push(message);
    index += 1;
  }
  const latest = index - 1;
  const first = accepted.length === 0 ? -1 : baseIndex;
  const eligibleEnd = Math.min(accepted.length, Math.max(0, cursor - baseIndex));
  const start = Math.max(0, eligibleEnd - size);
  const window: TranscriptEntry[] = [];
  for (let at = start; at < eligibleEnd; at += 1) {
    const entry = transcriptEntry(accepted[at], baseIndex + at);
    if (entry !== null) window.push(sanitizeEntry(entry, redact));
  }
  return beforePageOf(latest, first, cursor, window);
}
function normalizeAfterIndex(afterIndex: number | undefined): number {
  if (afterIndex === undefined || afterIndex === null) return -1;
  if (typeof afterIndex !== "number" || !Number.isInteger(afterIndex) || afterIndex < -1) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "after_index must be -1 or a non-negative integer", {
      field: "after_index",
    });
  }
  return afterIndex;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || limit === null) return MAX_TRANSCRIPT_PAGE;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "limit must be a positive integer", { field: "limit" });
  }
  return Math.min(limit, MAX_TRANSCRIPT_PAGE);
}

function normalizeBeforeIndex(beforeIndex: number | undefined): number {
  if (typeof beforeIndex !== "number" || !Number.isInteger(beforeIndex) || beforeIndex < 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "before_index must be a non-negative integer", { field: "before_index" });
  }
  return beforeIndex;
}

/** A forward window: the cursor moves with the returned entries. */
function pageOf(latest: number, first: number, cursor: number, window: readonly TranscriptEntry[]): TranscriptPage {
  const last = window.at(-1);
  const head = window[0];
  return {
    entries: [...window],
    next_index: last?.index ?? cursor,
    has_more: last !== undefined && last.index < latest,
    first_index: first,
    latest_index: latest,
    has_older: first !== -1 && (head !== undefined ? head.index > first : cursor > first),
  };
}

/** A window that ends at the newest entry: next_index moves with the tail. */
function tailPageOf(latest: number, first: number, window: readonly TranscriptEntry[]): TranscriptPage {
  const head = window[0];
  return {
    entries: [...window],
    next_index: latest,
    has_more: false,
    first_index: first,
    latest_index: latest,
    has_older: head !== undefined && head.index > first,
  };
}

/** A window that ends before a cursor; the reader can keep walking backwards. */
function beforePageOf(latest: number, first: number, cursor: number, window: readonly TranscriptEntry[]): TranscriptPage {
  const last = window.at(-1);
  const head = window[0];
  return {
    entries: [...window],
    next_index: last?.index ?? cursor - 1,
    has_more: last !== undefined && last.index < latest,
    first_index: first,
    latest_index: latest,
    has_older: head !== undefined && head.index > first,
  };
}

/** First position whose entry index is not less than index; entries stay sorted. */
function lowerBound(entries: readonly TranscriptEntry[], index: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((entries[mid]?.index ?? -1) < index) low = mid + 1;
    else high = mid;
  }
  return low;
}

function storedBlocks(values: readonly unknown[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const value of values.slice(0, MAX_BLOCKS)) {
    if (!isRecord(value)) continue;
    const kind = value.kind;
    if (kind !== "text" && kind !== "thinking" && kind !== "tool_call" && kind !== "tool_result") continue;
    const block: Record<string, unknown> = {
      kind,
      text: typeof value.text === "string" ? value.text : "",
    };
    if (typeof value.tool === "string") block.tool = value.tool;
    if (typeof value.id === "string") block.id = value.id;
    if (value.truncated === true) block.truncated = true;
    blocks.push(block as unknown as TranscriptBlock);
  }
  return blocks;
}

/**
 * Applies the redactor to every block, then to its bounds; used for both write
 * and read, so a page read back can never be longer than what was stored.
 */
function sanitizeEntry(entry: TranscriptEntry, redact: Redactor): TranscriptEntry {
  return fitStoredEntry(buildEntry(entry.index, entry.role, entry.at, entry.blocks, redact));
}

function buildEntry(
  index: number,
  role: string,
  at: string | undefined,
  source: readonly TranscriptBlock[],
  redact: Redactor,
): TranscriptEntry {
  const blocks: TranscriptBlock[] = [];
  for (const block of source.slice(0, MAX_BLOCKS)) {
    blocks.push({ kind: block.kind, ...boundedBlock(redact, block.text, blockLimit(block.kind)),
      ...(block.tool === undefined ? {} : { tool: sliceSurrogateSafe(redactText(redact, block.tool), 0, 128) }),
      ...(block.id === undefined ? {} : { id: sliceSurrogateSafe(redactText(redact, block.id), 0, 128) }),
      ...(block.truncated === true ? { truncated: true } : {}) });
  }
  if (source.length > MAX_BLOCKS) blocks[MAX_BLOCKS - 1] = { kind: "text", text: "[extra blocks omitted]", truncated: true };
  const stamp = isoTimestamp(at);
  return { index, role: sliceSurrogateSafe(redactText(redact, role), 0, 48), blocks, ...(stamp === undefined ? {} : { at: stamp }) };
}

function safeBoardId(boardId: string): string {
  if (typeof boardId !== "string" || !BOARD_ID_PATTERN.test(boardId)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "board id must be a short board directory name", { field: "boardId" });
  }
  return boardId;
}

/**
 * Resolves the directory that holds the board directories. The default is the
 * per-workspace `.agent-team`; a custom one must stay inside the workspace, so
 * two state directories can never read each other's transcripts by accident.
 * The real path is still verified when the store resolves its directories.
 */
function resolveStateRoot(workspaceRoot: string, stateDir: string | undefined): string {
  if (stateDir === undefined || stateDir === null) return path.join(workspaceRoot, ".agent-team");
  if (typeof stateDir !== "string" || stateDir.length === 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "state_dir must be a workspace-relative directory", { field: "state_dir" });
  }
  const resolved = path.resolve(workspaceRoot, stateDir);
  const relative = path.relative(workspaceRoot, resolved);
  if (relative.length === 0 || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "state_dir must stay inside workspace_root", { field: "state_dir" });
  }
  return resolved;
}

/**
 * Member ids are free-form (an external member is `ext:<name>`), so the file name
 * keeps a short slug for readability and appends a hash of the exact id. A name
 * that would escape the directory, collide with another board member or map to a
 * reserved Windows device name therefore always resolves to a distinct safe file.
 */
function memberFileName(boardId: string, memberId: string): string {
  const digest = createHash("sha256").update(JSON.stringify([boardId, memberId])).digest("hex").slice(0, 16);
  const slug = memberId.replace(MEMBER_SLUG_PATTERN, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  return (slug.length > 0 ? slug + "-" : "member-") + digest + TRANSCRIPT_FILE_SUFFIX;
}

function samePath(left: string, right: string): boolean {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function fsFailure(action: string, target: string, error: unknown, redact: Redactor): TeamError {
  return new TeamError("TEAM_STATE_CORRUPT", redactText(redact, "could not " + action + " the transcript file"), {
    path: redactText(redact, target),
    cause: redactText(redact, error instanceof Error ? error.message : String(error)),
  });
}

function unsafeState(redact: Redactor, message: string, filePath: string): TeamError {
  return new TeamError("TEAM_STATE_CORRUPT", redactText(redact, message), {
    path: redactText(redact, filePath),
    reason: "unsafe-transcript-path",
  });
}

/** Creates the directory if needed and refuses a symbolic link or a non-directory. */
async function ensureDirectory(directory: string, redact: Redactor): Promise<void> {
  let stats: Awaited<ReturnType<typeof nodeFsp.lstat>> | null = null;
  try {
    stats = await nodeFsp.lstat(directory);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw fsFailure("inspect", directory, error, redact);
  }
  if (stats !== null) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw unsafeState(redact, "the transcript directory is not a private directory", directory);
    }
    return;
  }
  try {
    await nodeFsp.mkdir(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (errorCodeOf(error) !== "EEXIST") throw fsFailure("create", directory, error, redact);
  }
  const created = await nodeFsp.lstat(directory);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw unsafeState(redact, "the transcript directory resolved to an unsafe path", directory);
  }
}
/** The store keeps at most this many entries per member: older ones fall off. */
export const MAX_TRANSCRIPT_HISTORY = 2000;

/** Checks the named and open file identities before it can be used. */
async function openExisting(filePath: string, writable: boolean, redact: Redactor): Promise<FileHandle> {
  const before = await nodeFsp.lstat(filePath);
  if (!before.isFile() || before.nlink !== 1) throw unsafeState(redact, "the transcript is not a private regular file", filePath);
  const handle = await nodeFsp.open(filePath, (writable ? fsFlags.O_RDWR : fsFlags.O_RDONLY) | FILE_NOFOLLOW);
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || after.dev !== before.dev || after.ino !== before.ino) {
      throw unsafeState(redact, "the transcript changed during open", filePath);
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function openAppendHandle(filePath: string, redact: Redactor): Promise<{ handle: FileHandle; end: number }> {
  let handle: FileHandle;
  try { handle = await nodeFsp.open(filePath, "wx+", 0o600); }
  catch (error) {
    if (errorCodeOf(error) !== "EEXIST") throw error;
    handle = await openExisting(filePath, true, redact);
  }
  try {
    const info = await handle.stat();
    if ((info.mode & 0o077) !== 0) await handle.chmod(0o600);
    return { handle, end: info.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function readInto(handle: FileHandle, buffer: Buffer, size: number, position: number): Promise<number> {
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset;
}

async function readFromHandle(handle: FileHandle, size: number, position = 0): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  return buffer.subarray(0, await readInto(handle, buffer, size, position));
}

/** Hashes the entire reusable prefix, not just windows that miss middle-line edits. */
async function hashPrefix(handle: FileHandle, size: number): Promise<ReturnType<typeof createHash> | null> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(size, PREFIX_CHUNK_BYTES));
  for (let position = 0; position < size;) {
    const length = Math.min(buffer.length, size - position);
    if (await readInto(handle, buffer, length, position) !== length) return null;
    hash.update(buffer.subarray(0, length));
    position += length;
  }
  return hash;
}

type LineVisitor = (line: string, index: number, role: string, at: unknown, blocks: readonly unknown[]) => void;

/** Only validates line envelopes unless a reader asks to materialize their payloads. */
function scanCompleteLines(buffer: Buffer, lastIndex = -1, visit?: LineVisitor): { bytes: number; count: number; lastIndex: number } {
  const bytes = buffer.lastIndexOf(0x0a) + 1;
  let count = 0;
  for (let start = 0; start < bytes;) {
    const end = buffer.indexOf(0x0a, start);
    const length = end - start;
    const lineStart = start;
    start = end + 1;
    if (length === 0 || length >= MAX_LINE_BYTES) continue;
    const line = buffer.toString("utf8", lineStart, end);
    // Preserve the decoded line limit, including replacement of malformed UTF-8.
    if (line.length !== length && Buffer.byteLength(line) >= MAX_LINE_BYTES) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isRecord(raw) || typeof raw.role !== "string" || !Array.isArray(raw.blocks)) continue;
    const index = typeof raw.index === "number" && Number.isSafeInteger(raw.index) && raw.index >= 0 ? raw.index : lastIndex + 1;
    if (index <= lastIndex || index >= Number.MAX_SAFE_INTEGER - 10_000) continue;
    visit?.(line, index, raw.role, raw.at, raw.blocks);
    lastIndex = index;
    count += 1;
  }
  return { bytes, count, lastIndex };
}

function fitStoredEntry(entry: TranscriptEntry): TranscriptEntry {
  // Allow room for the persisted (possibly larger) index, too.
  if (Buffer.byteLength(JSON.stringify(entry)) < MAX_LINE_BYTES - 32) return entry;
  const marker = { kind: "text", text: "[entry shortened for storage]", truncated: true } as const;
  const blocks = entry.blocks.slice(0, 6).map((block) => ({ ...block, text: sliceSurrogateSafe(block.text, 0, 480), truncated: true }));
  return { ...entry, blocks: [...blocks, marker] };
}

function serializeEntry(entry: TranscriptEntry, index: number): string {
  return JSON.stringify({ ...entry, index }) + "\n";
}

async function writeAt(handle: FileHandle, body: string, position: number): Promise<void> {
  const bytes = Buffer.from(body);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, position + offset);
    if (bytesWritten === 0) throw new Error("Transcript write did not advance.");
    offset += bytesWritten;
  }
  await handle.sync();
}

async function replaceHistory(filePath: string, body: string): Promise<void> {
  const dir = await nodeFsp.mkdtemp(path.join(path.dirname(filePath), ".prune-"));
  const temp = path.join(dir, "transcript.jsonl");
  try {
    const handle = await nodeFsp.open(temp, "wx", 0o600);
    try { await writeAt(handle, body, 0); } finally { await handle.close(); }
    await nodeFsp.rename(temp, filePath);
  } finally {
    await nodeFsp.unlink(temp).catch(() => undefined);
    await nodeFsp.rmdir(dir).catch(() => undefined);
  }
}

interface ReadCache {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly parsedBytes: number;
  readonly fileSize: bigint;
  readonly mtimeNs: bigint;
  readonly lastIndex: number;
  /** Validated disk structure; keep original text so later redaction precedes truncation. */
  readonly entries: readonly TranscriptEntry[];
  readonly prefixDigest: string;
}

/** Redact only the requested page with the current rules and never expose cached objects. */
function sanitizeWindow(
  entries: readonly TranscriptEntry[], redact: Redactor, start: number, end?: number,
): TranscriptEntry[] {
  return entries.slice(start, end).map((entry) => sanitizeEntry(entry, redact));
}

/**
 * Persists the transcript of one external teammate of one board.
 *
 * append() never waits and never throws; the disk work runs on one background
 * chain, in call order. read() resolves the entries already written and never
 * the one still queued.
 */
export class TranscriptStore {
  readonly workspaceRoot: string;
  readonly boardId: string;
  readonly memberId: string;
  /** Directory that holds the board directories; `.agent-team` unless the board chose another one. */
  readonly stateDir: string;
  readonly directory: string;
  readonly filePath: string;
  private readonly redact: Redactor;
  private queue: WriteQueue = { entries: [], chain: Promise.resolve(), error: undefined };
  /** Last validated complete-line prefix and its private, unsanitized entries. */
  private cache: ReadCache | null = null;

  constructor(workspaceRoot: string, boardId: string, memberId: string, redact: Redactor, stateDir?: string) {
    if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "a workspace root is required", { field: "workspaceRoot" });
    }
    if (typeof memberId !== "string" || memberId.length === 0) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "a member id is required", { field: "memberId" });
    }
    if (typeof redact !== "function") {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "redact must be a function", { field: "redact" });
    }
    const board = safeBoardId(boardId);
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.boardId = board;
    this.memberId = memberId;
    this.redact = redact;
    this.stateDir = resolveStateRoot(this.workspaceRoot, stateDir);
    this.directory = path.join(this.stateDir, board, TRANSCRIPT_DIR_NAME);
    this.filePath = path.join(this.directory, memberFileName(board, memberId));
  }

  /**
   * Queues the entries of new messages. Callers pass the messages completed since
   * their last append; anything already appended is not a concern of this store.
   * The call returns before the disk write and never throws.
   */
  append(messages: readonly unknown[]): void {
    if (!Array.isArray(messages) || messages.length === 0) return;
    let entries: TranscriptEntry[];
    try {
      entries = transcriptEntries(messages, this.redact);
    } catch {
      return;
    }
    if (entries.length === 0) return;
    const queue = this.queue;
    queue.entries.push({ entries });
    // A failed batch never leaves a rejected chain behind for the next append.
    queue.chain = queue.chain.then(() => this.drain(queue), () => this.drain(queue));
  }

  /** Resolves once everything appended so far reached the disk; rejects on a write failure. */
  async flush(): Promise<void> {
    const queue = this.queue;
    await queue.chain.catch(() => undefined);
    if (queue.error !== undefined) throw queue.error;
  }

  /**
   * Reads one page. Pass next_index from the previous page as afterIndex. An
   * omitted afterIndex starts at the first entry; the page always holds the
   * entries written so far, never the ones still queued. A per-read redactor
   * overrides the store default without changing the cached raw entries.
   */
  async read(afterIndex?: number, limit?: number, redact?: Redactor): Promise<TranscriptPage> {
    const cursor = normalizeAfterIndex(afterIndex);
    const size = normalizeLimit(limit);
    const currentRedactor = redact ?? this.redact;
    await this.flush().catch(() => undefined);
    const all = await this.loadAll(currentRedactor);
    const start = lowerBound(all.entries, cursor + 1);
    return pageOf(all.latest, all.first, cursor, sanitizeWindow(all.entries, currentRedactor, start, start + size));
  }

  /**
   * Reads the newest window. The first look at a member uses this so the view
   * starts at the tail without walking through earlier pages.
   */
  async readTail(limit?: number, redact?: Redactor): Promise<TranscriptPage> {
    const size = normalizeLimit(limit);
    const currentRedactor = redact ?? this.redact;
    await this.flush().catch(() => undefined);
    const all = await this.loadAll(currentRedactor);
    return tailPageOf(all.latest, all.first, sanitizeWindow(all.entries, currentRedactor, Math.max(0, all.entries.length - size)));
  }

  /** Reads the window just before beforeIndex; the reader walks backwards page by page. */
  async readBefore(beforeIndex: number, limit?: number, redact?: Redactor): Promise<TranscriptPage> {
    const cursor = normalizeBeforeIndex(beforeIndex);
    const size = normalizeLimit(limit);
    const currentRedactor = redact ?? this.redact;
    await this.flush().catch(() => undefined);
    const all = await this.loadAll(currentRedactor);
    const end = lowerBound(all.entries, cursor);
    return beforePageOf(all.latest, all.first, cursor, sanitizeWindow(all.entries, currentRedactor, Math.max(0, end - size), end));
  }

  async nextIndex(): Promise<number> {
    await this.flush();
    const all = await this.loadAll(this.redact);
    return all.latest + 1;
  }

  /** Verifies the cached prefix and reparses only when needed. */
  private async loadAll(redact: Redactor): Promise<{ entries: readonly TranscriptEntry[]; first: number; latest: number }> {
    const entries = await this.readAll(redact);
    return { entries, first: entries[0]?.index ?? -1, latest: entries.at(-1)?.index ?? -1 };
  }

  private async drain(queue: WriteQueue): Promise<void> {
    const pending = queue.entries.splice(0);
    if (pending.length === 0) return;
    try {
      await this.writeChunk(pending);
    } catch (error) {
      // Only the failed batch is lost; the chain itself stays fulfilled and the
      // error surfaces through flush() until a later append succeeds.
      queue.error = error;
    }
  }

  private async writeChunk(pending: readonly QueuedEntry[]): Promise<void> {
    const entries: TranscriptEntry[] = [];
    for (const item of pending) entries.push(...item.entries);
    if (entries.length === 0) return;
    try {
      await this.resolveDirectories();
      const release = await lockfile.lock(this.filePath, { realpath: false, stale: 10_000,
        retries: { retries: 6, minTimeout: 20, maxTimeout: 100 } });
      let last: Awaited<ReturnType<typeof openAppendHandle>> | undefined;
      try {
        last = await openAppendHandle(this.filePath, this.redact);
        if (last.end > MAX_FILE_BYTES) throw unsafeState(this.redact, "the transcript exceeds its storage limit", this.filePath);
        const existing = await readFromHandle(last.handle, last.end);
        if (existing.length !== last.end) throw new Error("Transcript shortened during append.");
        const old = scanCompleteLines(existing);
        const start = old.lastIndex + 1;
        const additions = entries.map((entry, i) => serializeEntry(entry, start + i));
        const bytes = additions.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
        if (old.count + additions.length <= MAX_TRANSCRIPT_HISTORY && old.bytes + bytes <= MAX_FILE_BYTES) {
          if (old.bytes !== last.end) await last.handle.truncate(old.bytes);
          await writeAt(last.handle, additions.join(""), old.bytes);
        } else {
          const incoming: string[] = [];
          scanCompleteLines(existing, -1, (line) => incoming.push(line + "\n"));
          for (const line of additions) incoming.push(line);
          const kept: string[] = [];
          let remaining = MAX_FILE_BYTES;
          for (let i = incoming.length - 1; i >= 0 && kept.length < MAX_TRANSCRIPT_HISTORY; i--) {
            const line = incoming[i]!;
            remaining -= Buffer.byteLength(line);
            if (remaining < 0) break;
            kept.push(line);
          }
          await last.handle.close();
          await replaceHistory(this.filePath, kept.reverse().join(""));
        }
      } finally {
        await last?.handle.close().catch(() => undefined);
        await release().catch(() => undefined);
      }
      // A later successful batch clears the failure reported by flush().
      this.queue.error = undefined;
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw fsFailure("append", this.filePath, error, this.redact);
    }
  }

  private async resolveDirectories(create = true, redact = this.redact): Promise<void> {
    const expected: readonly { dir: string; expected: string }[] = [
      { dir: this.stateDir, expected: this.stateDir },
      { dir: path.join(this.stateDir, this.boardId), expected: path.join(this.stateDir, this.boardId) },
      { dir: this.directory, expected: this.directory },
    ];
    for (const entry of expected) {
      if (create) await ensureDirectory(entry.dir, redact);
      else if (!(await nodeFsp.lstat(entry.dir)).isDirectory()) throw unsafeState(redact, "invalid transcript directory", entry.dir);
      let resolved: string;
      try {
        resolved = await nodeFsp.realpath(entry.dir);
      } catch (error) {
        throw fsFailure("resolve", entry.dir, error, redact);
      }
      if (!samePath(path.resolve(resolved), entry.expected)) {
        throw unsafeState(redact, "the transcript directory resolves outside the workspace", entry.dir);
      }
    }
  }

  private async readAll(redact: Redactor): Promise<readonly TranscriptEntry[]> {
    try { await this.resolveDirectories(false, redact); } catch { return []; }
    let handle: FileHandle | undefined;
    try {
      handle = await openExisting(this.filePath, false, redact);
      let stat = await handle.stat({ bigint: true });
      // Retry cold if the file changes while we verify the prefix or read the tail.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!stat.isFile() || stat.nlink !== 1n) return [];
        const snapshot = await this.readSnapshot(handle, stat, attempt === 0 ? this.cache : null);
        const after = await handle.stat({ bigint: true });
        if (snapshot !== null && after.dev === stat.dev && after.ino === stat.ino && after.nlink === 1n
          && after.size === stat.size && after.mtimeNs === stat.mtimeNs && after.ctimeNs === stat.ctimeNs) {
          this.cache = snapshot;
          return snapshot.entries;
        }
        stat = after;
      }
      throw new Error("Transcript changed repeatedly during read.");
    } catch (error) {
      if (errorCodeOf(error) === "ENOENT" || error instanceof TeamError) return [];
      throw fsFailure("read", this.filePath, error, redact);
    } finally { await handle?.close().catch(() => undefined); }
  }

  private async readSnapshot(handle: FileHandle, stat: BigIntStats, cached: ReadCache | null): Promise<ReadCache | null> {
    let prefix: ReadCache | null = null;
    let hash: ReturnType<typeof createHash> | undefined;
    if (cached !== null && stat.dev === cached.dev && stat.ino === cached.ino
      && cached.parsedBytes < MAX_FILE_BYTES && stat.size >= BigInt(cached.parsedBytes)
      && (stat.size > cached.fileSize || (stat.size === cached.fileSize && stat.mtimeNs === cached.mtimeNs))) {
      // Metadata alone cannot prove an append: an in-place edit can preserve
      // size/mtime or accompany growth. Stream all reusable bytes through the
      // digest, but decode and parse only the new complete lines.
      const verified = await hashPrefix(handle, cached.parsedBytes);
      if (verified === null) return null;
      if (verified.copy().digest("hex") === cached.prefixDigest) {
        if (stat.size === BigInt(cached.parsedBytes)) return cached;
        prefix = cached;
        hash = verified;
      }
    }

    const start = prefix?.parsedBytes ?? 0;
    const size = Number(stat.size > BigInt(MAX_FILE_BYTES) ? BigInt(MAX_FILE_BYTES) : stat.size);
    const buffer = await readFromHandle(handle, size - start, start);
    if (buffer.length !== size - start) return null;
    const added: TranscriptEntry[] = [];
    const { bytes, lastIndex } = scanCompleteLines(buffer, prefix?.lastIndex, (_line, index, role, at, blocks) => {
      added.push({ index, role, at: isoTimestamp(at), blocks: storedBlocks(blocks) });
    });
    hash ??= createHash("sha256");
    const prefixDigest = hash.update(buffer.subarray(0, bytes)).digest("hex");
    return {
      dev: stat.dev, ino: stat.ino, parsedBytes: start + bytes, fileSize: stat.size, mtimeNs: stat.mtimeNs,
      lastIndex, entries: prefix === null ? added : added.length === 0 ? prefix.entries : prefix.entries.concat(added), prefixDigest,
    };
  }
}

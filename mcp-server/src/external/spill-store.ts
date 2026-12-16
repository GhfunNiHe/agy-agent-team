import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import lockfile from "proper-lockfile";

import { normalizeBoardId } from "../types.js";
import type { Redactor } from "./config.js";

/** Default byte threshold above which tool output is spilled to disk (16 KiB). */
export const DEFAULT_SPILL_THRESHOLD_BYTES = 16 * 1024;
/** Default combined head+tail preview byte budget (~2 KiB). */
export const DEFAULT_SPILL_PREVIEW_BYTES = 2 * 1024;
/** Preview budget used for verify_cmd failure diagnostics (4 KiB). */
export const VERIFY_FAILURE_PREVIEW_BYTES = 4 * 1024;
/** Directory name inside each board directory for spilled tool outputs. */
export const SPILL_DIR_NAME = "spill";

// Per board, count only the private logs produced by safeSpillFileName.
const MAX_SPILL_FILES = 128;
const MAX_SPILL_BYTES = 32 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const SPILL_LOG_NAME = /^[A-Za-z0-9._-]{1,48}-[0-9a-f]{12}\.log$/u;

export interface SpillOptions {
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly boardId: string;
  readonly id: string;
  readonly text: string;
  readonly redact: Redactor;
  readonly thresholdBytes?: number;
  readonly previewBytes?: number;
  /** When false, omits the read_file paging hint because the spill log lies outside the member's workspace. */
  readonly readableInWorkspace?: boolean;
}

export interface SpillResult {
  readonly spilled: boolean;
  readonly text: string;
  readonly spillPath?: string;
  readonly relativeSpillPath?: string;
  readonly totalBytes: number;
  readonly totalLines: number;
}

function samePath(left: string, right: string): boolean {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function safeSpillFileName(id: string): string {
  const digest = createHash("sha256").update(id, "utf8").digest("hex").slice(0, 12);
  const slug = id.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  const base = slug.length > 0 ? slug : "output";
  return `${base}-${digest}.log`;
}

function failClosedRedact(redact: Redactor, text: string): string {
  try {
    const output = redact(text);
    return typeof output === "string" ? output : "[redacted]";
  } catch {
    return "[redacted]";
  }
}

async function lstatIfPresent(file: string): Promise<nodeFs.Stats | undefined> {
  try {
    return await nodeFsp.lstat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw error;
    return undefined;
  }
}

async function ensurePrivateDir(dir: string, expected: string): Promise<void> {
  const stats = await lstatIfPresent(dir);
  if (stats) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("Spill directory is not a regular directory.");
    }
  } else {
    await nodeFsp.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const real = await nodeFsp.realpath(dir);
  if (!samePath(path.resolve(real), path.resolve(expected))) {
    throw new Error("Spill directory resolved outside the expected team board directory.");
  }
}

async function assertSafeTarget(target: string): Promise<void> {
  const stats = await lstatIfPresent(target);
  if (stats && (!stats.isFile() || stats.nlink !== 1)) throw new Error("Unsafe spill target.");
}

async function reserveSpace(target: string, bytes: number, assertLocked: () => void): Promise<void> {
  const dir = path.dirname(target);
  const logs: { file: string; stats: nodeFs.Stats }[] = [];
  let total = bytes;
  await assertSafeTarget(target);
  for (const name of await nodeFsp.readdir(dir)) {
    if (!SPILL_LOG_NAME.test(name)) continue;
    const file = path.join(dir, name);
    if (samePath(file, target)) continue; // A replacement occupies one slot, not two.
    const stats = await nodeFsp.lstat(file);
    if (!stats.isFile() || stats.nlink !== 1) continue;
    total += stats.size;
    logs.push({ file, stats });
  }
  logs.sort((a, b) => a.stats.mtimeMs - b.stats.mtimeMs || a.file.localeCompare(b.file));
  let count = logs.length + 1;
  for (const { file, stats } of logs) {
    if (count <= MAX_SPILL_FILES && total <= MAX_SPILL_BYTES) break;
    await ensurePrivateDir(dir, dir);
    const current = await nodeFsp.lstat(file);
    if (!current.isFile() || current.nlink !== 1 || current.dev !== stats.dev || current.ino !== stats.ino
      || current.size !== stats.size || current.mtimeMs !== stats.mtimeMs) {
      throw new Error("Spill log changed during eviction.");
    }
    assertLocked();
    await nodeFsp.unlink(file);
    total -= stats.size;
    count -= 1;
  }
}

// Local writers must not spend the filesystem lock retries waiting on each
// other. Each still takes the real lock and rechecks the directory and quota.
const pendingWrites = new Map<string, Promise<void>>();

async function enqueueWrite(dir: string, write: () => Promise<void>): Promise<void> {
  const key = process.platform === "win32" ? dir.toLowerCase() : dir;
  const previous = pendingWrites.get(key) ?? Promise.resolve();
  const current = previous.then(write, write);
  pendingWrites.set(key, current);
  try {
    await current;
  } finally {
    if (pendingWrites.get(key) === current) pendingWrites.delete(key);
  }
}

async function atomicWriteLog(target: string, body: string, bytes: number): Promise<void> {
  const dir = path.dirname(target);
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const lock = await lstatIfPresent(`${dir}.lock`);
  if (lock && !lock.isDirectory()) throw new Error("Unsafe spill lock.");
  let compromised = false;
  const assertLocked = () => {
    if (compromised) throw new Error("Lost spill lock.");
  };
  const release = await lockfile.lock(dir, {
    realpath: false, stale: 30_000, retries: { retries: 16, minTimeout: 15, maxTimeout: 100, randomize: true },
    onCompromised: () => { compromised = true; },
  });
  let handle: nodeFsp.FileHandle | null = null;
  let created = false;
  try {
    await ensurePrivateDir(dir, dir);
    handle = await nodeFsp.open(temporary, "wx", 0o600);
    created = true;
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    // Stage the complete redacted body before sacrificing any older logs.
    await reserveSpace(target, bytes, assertLocked);
    await ensurePrivateDir(dir, dir);
    await assertSafeTarget(target);
    assertLocked();
    await nodeFsp.rename(temporary, target);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    if (created) await nodeFsp.unlink(temporary).catch(() => undefined);
    throw error;
  } finally {
    await release().catch(() => undefined);
  }
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) to stay on a codepoint boundary.
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

function buildHeadTailPreview(text: string, previewBytes: number): { head: string; tail: string; omittedLines: number } {
  const lines = text.split("\n");
  const halfBudget = Math.max(256, Math.floor(previewBytes / 2));

  const headLines: string[] = [];
  let headBytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (headLines.length > 0 ? 1 : 0);
    if (headLines.length > 0 && headBytes + lineBytes > halfBudget) break;
    if (headLines.length === 0 && lineBytes > halfBudget) {
      headLines.push(sliceUtf8Head(line, halfBudget));
      headBytes = halfBudget;
      break;
    }
    headLines.push(line);
    headBytes += lineBytes;
  }

  const tailLines: string[] = [];
  let tailBytes = 0;
  for (let i = lines.length - 1; i >= headLines.length; i -= 1) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (tailLines.length > 0 ? 1 : 0);
    if (tailLines.length > 0 && tailBytes + lineBytes > halfBudget) break;
    if (tailLines.length === 0 && lineBytes > halfBudget) {
      tailLines.unshift(sliceUtf8Tail(line, halfBudget));
      tailBytes = halfBudget;
      break;
    }
    tailLines.unshift(line);
    tailBytes += lineBytes;
  }
  // A single overlong line, with or without a trailing newline, leaves the
  // loop above with no usable tail. Slice the raw text's final bytes instead.
  if (tailLines.join("\n").trim().length === 0) {
    tailLines.splice(0, tailLines.length, sliceUtf8Tail(text, halfBudget));
  }

  const omittedLines = Math.max(0, lines.length - headLines.length - tailLines.length);
  return {
    head: headLines.join("\n"),
    tail: tailLines.join("\n"),
    omittedLines,
  };
}

/**
 * Redacts text and, when it exceeds thresholdBytes, writes the full redacted output
 * to `<boardDir>/spill/<safe-id>.log` and returns a compact head+tail preview referencing
 * the spill file path.
 */
export async function spillTextIfNeeded(options: SpillOptions): Promise<SpillResult> {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
  const previewBytes = options.previewBytes ?? DEFAULT_SPILL_PREVIEW_BYTES;
  const redacted = failClosedRedact(options.redact, options.text);
  const totalBytes = Buffer.byteLength(redacted, "utf8");
  const totalLines = redacted.length === 0 ? 0 : redacted.split("\n").length;

  if (totalBytes <= thresholdBytes) {
    return { spilled: false, text: redacted, totalBytes, totalLines };
  }

  const stateDirName = options.stateDir ?? ".agent-team";
  const resolvedRoot = path.resolve(options.workspaceRoot);
  const resolvedState = path.isAbsolute(stateDirName)
    ? path.resolve(stateDirName)
    : path.resolve(resolvedRoot, stateDirName);
  const boardDir = path.join(resolvedState, options.boardId);
  const spillDir = path.join(boardDir, SPILL_DIR_NAME);
  const fileName = safeSpillFileName(options.id);
  const spillPath = path.join(spillDir, fileName);

  let savedPath: string | undefined;
  let relativeSpillPath: string | undefined;
  try {
    if (totalBytes > MAX_LOG_BYTES) throw new Error("Spill output exceeds the single-log limit.");
    normalizeBoardId(options.boardId);
    await enqueueWrite(spillDir, async () => {
      await ensurePrivateDir(resolvedState, resolvedState);
      await ensurePrivateDir(boardDir, boardDir);
      await ensurePrivateDir(spillDir, spillDir);
      await atomicWriteLog(spillPath, redacted, totalBytes);
    });
    savedPath = spillPath;
    const rel = path.relative(resolvedRoot, spillPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      relativeSpillPath = rel.split(path.sep).join("/");
    }
  } catch {
    // Even if disk spill fails (e.g. read-only FS), still return bounded preview.
  }

  const { head, tail, omittedLines } = buildHeadTailPreview(redacted, previewBytes);
  const displayPath = relativeSpillPath ?? savedPath;
  const readableInWorkspace = options.readableInWorkspace !== false;
  const headerLines = [
    `[Output spilled: ${totalLines} lines, ${totalBytes} bytes (limit ${thresholdBytes} bytes)]`,
    ...(displayPath
      ? readableInWorkspace
        ? [
            `Full output saved to: ${displayPath}`,
            "Read specific line ranges from that file with read_file(path, offset, limit) if you need more detail.",
          ]
        : [
            `Full output saved to: ${displayPath}`,
            "Full output was stored in the board spill log (outside this isolated worktree).",
          ]
      : ["Full output could not be saved to disk; showing bounded head and tail preview."]),
    "",
    "--- HEAD ---",
    head,
    "",
    omittedLines > 0 ? `... (${omittedLines} lines omitted) ...` : "... (middle bytes omitted) ...",
    "",
    "--- TAIL ---",
    tail,
  ];

  return {
    spilled: true,
    text: headerLines.join("\n"),
    ...(savedPath === undefined ? {} : { spillPath: savedPath }),
    ...(relativeSpillPath === undefined ? {} : { relativeSpillPath }),
    totalBytes,
    totalLines,
  };
}

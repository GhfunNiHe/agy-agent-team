import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";

import { isRecord } from "../hooks/shared.js";
import { redactValue, type Redactor } from "./config.js";
import { errorCodeOf, fsFailure, runtimeError, unsafeStateError } from "./runtime-errors.js";

/** Hard cap on one JSONL line; an oversized line is replaced by a marker line. */
const MAX_JSONL_LINE_BYTES = 4096;
const RUN_FILE_SUFFIX = ".jsonl";

function nowIso(): string {
  return new Date().toISOString();
}

/** Deterministic, filesystem-safe file name for a member id (Windows-safe). */
export function memberFileName(memberId: string): string {
  const digest = createHash("sha256").update(memberId, "utf8").digest("hex").slice(0, 12);
  let encoded = "";
  for (const char of memberId) {
    if (/[A-Za-z0-9._-]/u.test(char)) {
      encoded += char;
      continue;
    }
    for (const byte of Buffer.from(char, "utf8")) {
      encoded += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  if (encoded.length > 80) encoded = encoded.slice(0, 80);
  return encoded + "-" + digest + RUN_FILE_SUFFIX;
}

/**
 * Append-only sanitized event log of one member.
 *
 * The file is created exclusively ("wx"), so a run record left behind by an earlier
 * process is never reused or overwritten. Writes are serialized through one promise
 * chain, so concurrent events never interleave inside a line.
 */
export class RunFile {
  private handle: FileHandle | null;
  private chain: Promise<void> = Promise.resolve();
  private accepting = true;
  private closing: Promise<void> | null = null;

  private constructor(
    handle: FileHandle,
    private readonly filePath: string,
    private readonly redact: Redactor,
  ) {
    this.handle = handle;
  }

  static async open(directory: string, memberId: string, redact: Redactor, allowExisting = false): Promise<RunFile> {
    const filePath = path.join(directory, memberFileName(memberId));
    let handle: FileHandle;
    try {
      handle = await nodeFsp.open(filePath, "wx+", 0o600);
    } catch (error) {
      if (errorCodeOf(error) !== "EEXIST") throw fsFailure("create", filePath, error, redact);
      let stats: nodeFs.Stats | null = null;
      try {
        stats = await nodeFsp.lstat(filePath);
      } catch {
        stats = null;
      }
      if (stats === null || stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
        throw unsafeStateError(redact, "the external teammate run record is not a regular file", {
          path: filePath,
          reason: "unsafe-run-record",
        });
      }
      if (!allowExisting) {
        throw runtimeError(
          "TEAM_EXTERNAL_MEMBER_EXISTS",
          "external teammate " + redact(memberId) + " already has a run record in this board; spawn it under another name",
          { member_id: redact(memberId), reason: "existing-run-record", record_path: redact(filePath) },
        );
      }
      const flags =
        nodeFs.constants.O_RDWR |
        nodeFs.constants.O_APPEND |
        (process.platform === "win32" ? 0 : nodeFs.constants.O_NOFOLLOW);
      try {
        handle = await nodeFsp.open(filePath, flags, 0o600);
      } catch (openError) {
        throw fsFailure("open", filePath, openError, redact);
      }
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.nlink > 1) {
        throw unsafeStateError(redact, "the external teammate run record is not a private regular file", {
          path: filePath,
          reason: "unsafe-run-record",
        });
      }
    } catch (error) {
      try {
        await handle.close();
      } catch {
        // The handle is unusable; the path is removed below.
      }
      try {
        await nodeFsp.unlink(filePath);
      } catch {
        // A missing record file is the expected outcome of a failed creation.
      }
      throw error;
    }
    return new RunFile(handle, filePath, redact);
  }

  get path(): string {
    return this.filePath;
  }

  /**
   * P1-2 (R15): when a compaction event's long summary (e.g. multi-byte Chinese)
   * pushes the serialized JSONL line past MAX_JSONL_LINE_BYTES, shrink only the
   * summary / modified_files payload while preserving required compaction metadata
   * instead of dropping the whole record to `{ event: "truncated" }`.
   */
  private shrinkOversizedEvent(sanitized: unknown): string | null {
    if (!isRecord(sanitized) || sanitized.event !== "compaction") return null;
    const base: Record<string, unknown> = {
      ...(typeof sanitized.ts === "string" ? { ts: sanitized.ts } : { ts: nowIso() }),
      ...(typeof sanitized.type === "string" ? { type: sanitized.type } : { type: "compaction" }),
      event: "compaction",
      ...(typeof sanitized.member_id === "string" ? { member_id: sanitized.member_id } : {}),
      ...(typeof sanitized.trigger === "string" ? { trigger: sanitized.trigger } : {}),
      ...(typeof sanitized.tokens_before === "number" ? { tokens_before: sanitized.tokens_before } : {}),
      ...(typeof sanitized.tokens_after === "number" ? { tokens_after: sanitized.tokens_after } : {}),
      ...(typeof sanitized.first_kept_index === "number" ? { first_kept_index: sanitized.first_kept_index } : {}),
      ...(typeof sanitized.summarized_count === "number" ? { summarized_count: sanitized.summarized_count } : {}),
    };
    const rawFiles = Array.isArray(sanitized.modified_files)
      ? sanitized.modified_files.filter((item): item is string => typeof item === "string")
      : [];
    if (rawFiles.length > 0) {
      const cappedFiles = rawFiles.slice(0, 8);
      base.modified_files = cappedFiles;
      if (rawFiles.length > cappedFiles.length) {
        base.modified_files_omitted = rawFiles.length - cappedFiles.length;
      }
      if (Buffer.byteLength(JSON.stringify(base) + "\n", "utf8") > MAX_JSONL_LINE_BYTES - 256) {
        delete base.modified_files;
        base.modified_files_omitted = rawFiles.length;
      }
    }
    const rawSummary = typeof sanitized.summary === "string" ? sanitized.summary : "";
    if (rawSummary.length > 0) {
      const points = Array.from(rawSummary);
      const marker = "…[truncated]";
      base.summary_truncated = true;
      base.summary_chars = points.length;
      const skeletonBytes = Buffer.byteLength(JSON.stringify({ ...base, summary: marker }) + "\n", "utf8");
      const budgetBytes = MAX_JSONL_LINE_BYTES - skeletonBytes;
      if (budgetBytes > 0) {
        // Binary search on Unicode code points so surrogate pairs are never split
        // and JSON-escaped UTF-8 bytes stay strictly within MAX_JSONL_LINE_BYTES.
        let lo = 0;
        let hi = points.length;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          const candidate = `${points.slice(0, mid).join("")}${marker}`;
          const lineBytes = Buffer.byteLength(JSON.stringify({ ...base, summary: candidate }) + "\n", "utf8");
          if (lineBytes <= MAX_JSONL_LINE_BYTES) lo = mid;
          else hi = mid - 1;
        }
        base.summary = lo > 0 ? `${points.slice(0, lo).join("")}${marker}` : marker;
      }
    }
    const line = JSON.stringify(base) + "\n";
    return Buffer.byteLength(line, "utf8") <= MAX_JSONL_LINE_BYTES ? line : null;
  }

  /** Appends one sanitized line; the caller never waits for the disk. */
  append(fields: Record<string, unknown>): void {
    if (!this.accepting) return;
    let body: string;
    try {
      const sanitized = redactValue(fields, this.redact);
      body = JSON.stringify(sanitized) + "\n";
      if (Buffer.byteLength(body, "utf8") > MAX_JSONL_LINE_BYTES) {
        body = this.shrinkOversizedEvent(sanitized) ?? (JSON.stringify({ ts: nowIso(), event: "truncated" }) + "\n");
      }
    } catch {
      body = JSON.stringify({ ts: nowIso(), event: "unserializable" }) + "\n";
    }
    if (Buffer.byteLength(body, "utf8") > MAX_JSONL_LINE_BYTES) {
      body = JSON.stringify({ ts: nowIso(), event: "truncated" }) + "\n";
    }
    this.chain = this.chain.then(
      async () => {
        const handle = this.handle;
        // Only the handle decides whether a queued line can still be written: lines
        // queued before close() are drained instead of being dropped.
        if (handle === null) return;
        try {
          await handle.write(body);
        } catch {
          // The event log is best effort; a failed append never breaks a run.
        }
      },
      () => undefined,
    );
  }

  close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.accepting = false;
    this.closing = (async () => {
      await this.chain.catch(() => undefined);
      const handle = this.handle;
      this.handle = null;
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // Closing an already closed handle is not an error for the caller.
        }
      }
    })();
    return this.closing;
  }

  async discard(): Promise<void> {
    await this.close();
    try {
      await nodeFsp.unlink(this.filePath);
    } catch {
      // A missing record file is the expected outcome of a discarded spawn.
    }
  }
}

import { createHash, type Hash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { normalizeBoardId, TeamError, type TaskTransition, type TeamPlan, type TeamTask } from "./types.js";
import { TaskProjection } from "./projection.js";

export const TASK_JOURNAL_FILE_NAME = "journal.jsonl";

/** Shared by task transactions and archive cleanup. Never creates the journal itself. */
export function acquireTaskJournalLock(
  journalPath: string, options: Pick<lockfile.LockOptions, "fs" | "onCompromised" | "retries"> = {},
): Promise<() => Promise<void>> {
  return lockfile.lock(journalPath, {
    realpath: false,
    stale: 10_000,
    retries: { retries: 10, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
    ...options,
  });
}

export interface JournalFileStat {
  size: number;
  mtimeMs: number;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
  dev?: number;
  ino?: number;
  /** Windows file IDs can exceed Number.MAX_SAFE_INTEGER. */
  inoBigInt?: bigint;
  /** Optional entry type so callers can reject symlinks without following them. */
  kind?: "file" | "directory" | "symlink" | "other";
}

/** Synchronous filesystem seam so tests can make fsync fail deterministically. */
export interface JournalFs {
  stat(filePath: string): JournalFileStat;
  /** Optional lstat seam; when present the journal rejects symlinked state paths. */
  lstat?(filePath: string): JournalFileStat | null;
  exists(filePath: string): boolean;
  mkdirp(dirPath: string): void;
  ensureFile(filePath: string): void;
  /** Read decoded UTF-8 from a byte offset; native optimistic reads pin `observed` to the descriptor. */
  readFrom(filePath: string, position: number, length: number, observed?: JournalFileStat): string;
  appendAll(filePath: string, data: string): void;
  fsync(filePath: string): void;
}

/** Low-level read seam used to reproduce POSIX short reads deterministically. */
export type JournalReadSync = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number | null,
) => number;

export interface NodeJournalFsOptions {
  readSync?: JournalReadSync;
}

function journalFileStat(stat: nodeFs.BigIntStats): JournalFileStat {
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    inoBigInt: stat.ino,
    kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
  };
}

function lstatJournalPath(filePath: string): JournalFileStat | null {
  try {
    return journalFileStat(nodeFs.lstatSync(filePath, { bigint: true }));
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

export function createNodeJournalFs(options: NodeJournalFsOptions = {}): JournalFs {
  const readSync: JournalReadSync = options.readSync ?? (
    (fd, buffer, offset, length, position) => nodeFs.readSync(fd, buffer, offset, length, position)
  );
  return {
    stat(filePath) {
      return journalFileStat(nodeFs.statSync(filePath, { bigint: true }));
    },
    lstat: lstatJournalPath,
    exists(filePath) {
      try {
        nodeFs.lstatSync(filePath);
        return true;
      } catch {
        return false;
      }
    },
    mkdirp(dirPath) {
      nodeFs.mkdirSync(dirPath, { recursive: true });
    },
    ensureFile(filePath) {
      const fd = nodeFs.openSync(filePath, "a");
      nodeFs.closeSync(fd);
    },
    readFrom(filePath, position, length, observed) {
      const fd = nodeFs.openSync(filePath, observed === undefined ? "r" :
        nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW ?? 0) | (nodeFs.constants.O_NONBLOCK ?? 0));
      try {
        const verifyObservation = () => {
          if (observed !== undefined && !sameObservation(observed, journalFileStat(nodeFs.fstatSync(fd, { bigint: true })))) {
            throw new Error("journal changed during optimistic read");
          }
        };
        verifyObservation();
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const read = readSync(fd, buffer, offset, length - offset, position + offset);
          if (read <= 0) break;
          offset += read;
        }
        verifyObservation();
        return buffer.subarray(0, offset).toString("utf8");
      } finally {
        nodeFs.closeSync(fd);
      }
    },
    appendAll(filePath, data) {
      nodeFs.appendFileSync(filePath, data, "utf8");
    },
    fsync(filePath) {
      const fd = nodeFs.openSync(filePath, "r+");
      try {
        nodeFs.fsyncSync(fd);
      } finally {
        nodeFs.closeSync(fd);
      }
    },
  };
}

export interface TaskJournalOptions {
  workspaceRoot: string;
  stateDir?: string;
  boardId: string;
  fs?: JournalFs;
}

export interface JournalTransaction {
  /** All tasks including tombstones, as of the start of this transaction. */
  readonly tasks: ReadonlyMap<string, TeamTask>;
  getTask(taskId: string): TeamTask | undefined;
  readonly activeTaskCount: number;
  readonly nextTaskId: number;
  /** The current board plan (draft, approved or rejected), or null when none exists. */
  readonly plan: TeamPlan | null;
  readonly taskTransitions: readonly TaskTransition[];
  /** Queue one complete JSONL event; it is appended only when the callback returns. */
  append(entry: string): void;
}

interface JournalReadView {
  readonly tasks: ReadonlyMap<string, TeamTask>;
  readonly plan: TeamPlan | null;
  /** A detached array and events; the callback may return or mutate them. */
  readonly taskTransitions: TaskTransition[];
}

type JournalInspection =
  | { presence: "present"; journal: JournalFileStat; locked: boolean }
  | { presence: "missing"; lockParentExists: boolean }
  | { presence: "lock-only" };

// Cover coarse filesystem timestamps as well as near-simultaneous rewrites.
const TIMESTAMP_SETTLE_MS = 2_000;

export class TaskJournal {
  readonly workspaceRoot: string;
  readonly boardId: string;
  readonly stateDir: string;
  readonly journalPath: string;
  private readonly fs: JournalFs;
  private projection: TaskProjection;
  private offset = 0;
  private closed = false;
  private prepared = false;
  private corruptionState: { line?: number; reason: string } | null = null;
  private lastStat: JournalFileStat | null = null;
  private lastStatReusable = false;
  // Native files only. Keep the replay fingerprint incremental, and compare
  // bytes under the lock if an equal-length observation could alias a rewrite.
  private fingerprint: Hash | null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: TaskJournalOptions) {
    if (typeof options.workspaceRoot !== "string" || options.workspaceRoot.length === 0) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "workspaceRoot must be a non-empty string", { field: "workspaceRoot" });
    }
    if (typeof options.boardId !== "string" || options.boardId.length === 0) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "boardId must be a non-empty string", { field: "boardId" });
    }
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.boardId = normalizeBoardId(options.boardId);
    this.stateDir = path.resolve(this.workspaceRoot, options.stateDir ?? ".agent-team");
    const fromRoot = path.relative(this.workspaceRoot, this.stateDir);
    if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "state_dir must stay inside workspace_root", { field: "state_dir" });
    }
    this.journalPath = path.join(this.stateDir, this.boardId, TASK_JOURNAL_FILE_NAME);
    this.fs = options.fs ?? createNodeJournalFs();
    this.fingerprint = options.fs === undefined ? createHash("sha256") : null;
    this.projection = new TaskProjection(this.boardId);
  }

  /**
   * Serialize in-process transactions and hold the cross-process lock across
   * stat -> replay -> callback -> append -> fsync. The lock is released only
   * after the appended bytes have been applied to the projection.
   */
  transact<T>(callback: (tx: JournalTransaction) => T | Promise<T>): Promise<T> {
    return this.enqueue(() => this.runTransaction(callback));
  }

  /** In-process fence for UI readers, after the usual validated journal replay. */
  readRevision(): Promise<number | undefined> {
    return this.read(() => this.fingerprint === null ? undefined : this.offset);
  }

  /** Read the projection without ever preparing or recreating the journal. */
  read<T>(callback: (view: JournalReadView) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const lstat = this.fs.lstat?.bind(this.fs) ?? lstatJournalPath;
      let inspection = this.assertSafePaths(lstat);
      // A first writer may have created the journal between the journal and lock checks.
      if (inspection?.presence === "lock-only") {
        if (this.prepared) this.corrupt("journal file disappeared");
        const retry = this.assertSafePaths(lstat);
        if (retry?.presence === "present") inspection = retry;
      }
      const project = () => callback({
        tasks: this.projection.tasks,
        plan: this.projection.plan,
        taskTransitions: this.projection.taskTransitions,
      });
      if (inspection?.presence === "present") {
        // Even an existing zero-byte journal must not be treated as new if it later disappears.
        this.prepared = true;
        if (!inspection.locked && this.tryReadUnlocked(inspection.journal, lstat)) return project();
      } else if (!this.prepared) {
        if (inspection?.presence === "missing") return project();
        throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal lock exists without a journal", {
          path: this.journalPath,
          phase: "lock",
        });
      }
      return this.runLocked(project, lstat);
    });
  }

  private tryReadUnlocked(observed: JournalFileStat, lstat: NonNullable<JournalFs["lstat"]>): boolean {
    const previous = this.lastStat;
    if (!hasFileIdentity(observed) || (previous !== null
      && (!hasFileIdentity(previous) || !sameJournalFile(previous, observed)))) return false;
    const settled = timestampSettled(observed);
    if (observed.size === this.offset) {
      // Custom stat/read seams remain authoritative for equal-length reads.
      return settled && this.lastStatReusable && previous !== null && sameObservation(previous, observed);
    }
    if (observed.size < this.offset) return false;

    try {
      // Cross-check an injected stat seam, too. The default reads additionally
      // verify the open descriptor before and after reading the bytes.
      if (!sameObservation(observed, this.fs.stat(this.journalPath))) return false;
      const length = observed.size - this.offset;
      const tail = this.fs.readFrom(this.journalPath, this.offset, length, observed);
      if (Buffer.byteLength(tail, "utf8") !== length || !tail.endsWith("\n")) return false;
      const dryRun = this.projection.clone();
      for (const entry of tail.slice(0, -1).split("\n")) dryRun.applyLine(entry);
      const after = this.assertSafePaths(lstat);
      if (after?.presence !== "present" || after.locked || !sameObservation(observed, after.journal)) return false;
      this.fingerprint?.update(tail, "utf8");
      this.projection = dryRun;
      this.offset = observed.size;
      this.rememberStat(observed, settled);
      return true;
    } catch {
      // Only locked replay may decide whether a speculative failure is corruption.
      return false;
    }
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal is closed", {
          path: this.journalPath,
          phase: "closed",
        }),
      );
    }
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private async runTransaction<T>(callback: (tx: JournalTransaction) => T | Promise<T>): Promise<T> {
    this.assertSafePaths();
    this.prepareJournal();
    this.assertSafePaths();
    return this.runLocked(async () => {
      const pending: string[] = [];
      const projection = this.projection;
      const tx: JournalTransaction = {
        tasks: projection.tasks,
        getTask: (taskId) => projection.tasks.get(taskId),
        plan: projection.plan,
        taskTransitions: projection.taskTransitions,
        get activeTaskCount() {
          let active = 0;
          for (const task of projection.tasks.values()) {
            if (task.status !== "deleted") active += 1;
          }
          return active;
        },
        get nextTaskId() {
          return projection.nextTaskNumber;
        },
        append(entry) {
          if (typeof entry !== "string" || entry.length === 0) {
            throw new TeamError("TEAM_INVALID_ARGUMENT", "journal entry must be a non-empty string", { field: "entry" });
          }
          pending.push(entry.endsWith("\n") ? entry.slice(0, -1) : entry);
        },
      };
      const result = await callback(tx);
      if (pending.length > 0) {
        this.appendLocked(pending);
      }
      return result;
    });
  }

  private async runLocked<T>(callback: () => T | Promise<T>, lstat?: JournalFs["lstat"]): Promise<T> {
    if (lstat !== undefined) {
      // Speculation may have raced a path replacement. Recheck before using
      // proper-lockfile, not only after it has touched the lock path.
      const inspection = this.assertSafePaths(lstat);
      if (inspection?.presence === "missing" && !inspection.lockParentExists) {
        this.corrupt("journal file disappeared");
      }
    }
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireTaskJournalLock(this.journalPath);
    } catch (error) {
      if (lstat !== undefined && (error as { code?: string }).code === "ENOENT"
        && this.assertSafePaths(lstat)?.presence === "missing") {
        this.corrupt("journal file disappeared");
      }
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal lock could not be acquired", {
        path: this.journalPath,
        phase: "lock",
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    let transactionError: unknown;
    try {
      const inspection = this.assertSafePaths(lstat);
      if (lstat !== undefined && inspection?.presence !== "present") this.corrupt("journal file disappeared");
      this.refreshLocked(lstat !== undefined);
      return await callback();
    } catch (error) {
      transactionError = error;
      throw error;
    } finally {
      try {
        await release();
      } catch (error) {
        if (transactionError === undefined) {
          throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal lock could not be released", {
            path: this.journalPath,
            phase: "unlock",
            cause: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  private assertSafePaths(lstat = this.fs.lstat?.bind(this.fs)): JournalInspection | undefined {
    this.throwIfCorrupt();
    if (lstat === undefined) return;
    const reject = (target: string, reason: string): never => {
      throw new TeamError("TEAM_INVALID_ARGUMENT", reason, { field: "state_dir", path: target });
    };
    const boardDir = path.dirname(this.journalPath);
    let current = this.workspaceRoot;
    try {
      const root = lstat(current);
      if (root?.kind !== undefined && root.kind !== "directory") {
        reject(current, "workspace_root is no longer a real directory");
      }
      for (const segment of path.relative(this.workspaceRoot, boardDir).split(path.sep)) {
        current = path.join(current, segment);
        const entry = lstat(current);
        if (entry === null) return { presence: "missing", lockParentExists: false };
        if (entry.kind !== undefined && entry.kind !== "directory") {
          reject(current, "journal directory components must be real directories");
        }
      }
      const journal = lstat(this.journalPath);
      if (journal?.kind !== undefined && journal.kind !== "file") {
        reject(this.journalPath, "journal must be a regular file, not a symbolic link");
      }
      const lockPath = `${this.journalPath}.lock`;
      const lock = lstat(lockPath);
      if (lock?.kind !== undefined && lock.kind !== "directory") {
        reject(lockPath, "journal lock must be a real directory");
      }
      if (journal !== null) return { presence: "present", journal, locked: lock !== null };
      return lock !== null ? { presence: "lock-only" } : { presence: "missing", lockParentExists: true };
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal path could not be checked", {
        path: this.journalPath, phase: "inspect",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private prepareJournal(): void {
    this.throwIfCorrupt();
    try {
      this.fs.mkdirp(path.dirname(this.journalPath));
      if (!this.prepared) {
        if (!this.fs.exists(this.journalPath)) this.fs.ensureFile(this.journalPath);
        this.prepared = true;
        return;
      }
      if (!this.fs.exists(this.journalPath)) {
        this.corrupt("journal file disappeared");
      }
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal could not be prepared", {
        path: this.journalPath,
        phase: "prepare",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Replay journal growth under the cross-process lock. */
  private refreshLocked(reading = false): void {
    this.throwIfCorrupt();

    let stat: JournalFileStat;
    try {
      stat = this.fs.stat(this.journalPath);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT") {
        this.corrupt("journal file disappeared");
      }
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal could not be stat'ed", {
        path: this.journalPath,
        phase: "stat",
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    const previous = this.lastStat;
    const settled = timestampSettled(stat);
    if (previous !== null && !sameJournalFile(previous, stat)) {
      this.corrupt("journal file was replaced");
    }
    if (stat.size < this.offset) {
      this.corrupt("journal was truncated");
    }
    if (stat.size === this.offset) {
      // A same-length change cannot be an append; it is external tampering.
      if (previous !== null && (stat.mtimeMs !== previous.mtimeMs
        || (stat.mtimeNs !== undefined && previous.mtimeNs !== undefined && stat.mtimeNs !== previous.mtimeNs))) {
        this.corrupt("journal changed without growing");
      }
      if (previous !== null && this.fingerprint !== null) {
        if (stat.ctimeNs !== previous.ctimeNs || (reading && (!this.lastStatReusable || !settled))) {
          this.verifyFingerprint();
        } else if (!this.lastStatReusable) {
          // A write transaction keeps the existing baseline; only a verified
          // read can promote a recent observation to the fast path.
          return;
        }
      }
      this.rememberStat(stat, settled);
      return;
    }

    const length = stat.size - this.offset;
    const tail = this.readLocked(this.offset, length);
    if (Buffer.byteLength(tail, "utf8") !== length) {
      this.corrupt("journal read was short");
    }
    if (!tail.endsWith("\n")) {
      this.corrupt("journal has an unterminated final line");
    }
    const entries = tail.split("\n");
    entries.pop();
    try {
      for (const entry of entries) this.projection.applyLine(entry);
    } catch {
      this.throwProjectionCorruption("journal replay failed");
    }
    this.fingerprint?.update(tail, "utf8");
    this.offset = stat.size;
    this.rememberStat(stat, settled);
  }

  private readLocked(position: number, length: number): string {
    try {
      return this.fs.readFrom(this.journalPath, position, length);
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal could not be read", {
        path: this.journalPath,
        phase: "read",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private verifyFingerprint(): void {
    if (this.fingerprint === null || this.offset === 0) return;
    const contents = this.readLocked(0, this.offset);
    if (Buffer.byteLength(contents, "utf8") !== this.offset) this.corrupt("journal read was short");
    const current = createHash("sha256").update(contents, "utf8").digest("hex");
    if (current !== this.fingerprint.copy().digest("hex")) this.corrupt("journal changed without growing");
  }

  private rememberStat(stat: JournalFileStat, settled = timestampSettled(stat)): void {
    this.lastStat = stat;
    this.lastStatReusable = this.fingerprint !== null && hasFileIdentity(stat) && settled;
  }

  private appendLocked(entries: readonly string[]): void {
    const dryRun = this.projection.clone();
    try {
      for (const entry of entries) {
        // JSON.parse accepts embedded whitespace, but replay splits on every LF.
        if (entry.includes("\n")) throw new Error("each journal event must occupy a single line");
        dryRun.applyLine(entry);
      }
    } catch (error) {
      const reason = dryRun.corruption?.reason ?? (error instanceof Error ? error.message : "invalid journal event");
      throw new TeamError("TEAM_INVALID_ARGUMENT", `journal pre-check failed: ${reason}`, {
        path: this.journalPath,
        phase: "precheck",
        reason,
      });
    }

    const payload = `${entries.join("\n")}\n`;
    const previousOffset = this.offset;
    try {
      this.fs.appendAll(this.journalPath, payload);
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal append failed", {
        path: this.journalPath,
        phase: "append",
        applied: false,
        durable: false,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      this.fs.fsync(this.journalPath);
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal fsync failed", {
        path: this.journalPath,
        phase: "fsync",
        applied: true,
        durable: false,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    const expectedOffset = previousOffset + Buffer.byteLength(payload, "utf8");
    let afterStat: JournalFileStat;
    try {
      afterStat = this.fs.stat(this.journalPath);
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal could not be verified after append", {
        path: this.journalPath,
        phase: "verify",
        applied: true,
        durable: true,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    if (afterStat.size !== expectedOffset) {
      this.corrupt("journal append did not produce the expected length");
    }

    // Publish the validated batch only after append, fsync and size verification.
    this.fingerprint?.update(payload, "utf8");
    this.projection = dryRun;
    this.offset = expectedOffset;
    this.rememberStat(afterStat);
  }

  private corruptionError(): TeamError | null {
    const corruption = this.corruptionState;
    if (corruption === null) return null;
    const details = corruption.line === undefined
      ? { path: this.journalPath, reason: corruption.reason }
      : { path: this.journalPath, line: corruption.line, reason: corruption.reason };
    return new TeamError(
      "TEAM_STATE_CORRUPT",
      corruption.line === undefined
        ? `journal is corrupt: ${corruption.reason}`
        : `journal is corrupt at line ${corruption.line}: ${corruption.reason}`,
      details,
    );
  }

  private throwIfCorrupt(): void {
    const error = this.corruptionError();
    if (error !== null) throw error;
  }

  private throwProjectionCorruption(fallback: string): never {
    const corruption = this.projection.corruption;
    if (corruption !== null) this.corruptionState = corruption;
    throw this.corruptionError() ?? new TeamError("TEAM_STATE_CORRUPT", fallback, { path: this.journalPath });
  }

  private corrupt(reason: string, line?: number): never {
    this.corruptionState = line === undefined ? { reason } : { line, reason };
    throw this.corruptionError() ?? new TeamError("TEAM_STATE_CORRUPT", `journal is corrupt: ${reason}`, {
      path: this.journalPath,
      reason,
    });
  }
}

function sameJournalFile(previous: JournalFileStat, current: JournalFileStat): boolean {
  if (previous.dev !== undefined && current.dev !== undefined && previous.dev !== current.dev) return false;
  if (previous.inoBigInt && current.inoBigInt && previous.inoBigInt !== current.inoBigInt) return false;
  return !previous.ino || !current.ino || previous.ino === current.ino;
}

function hasFileIdentity(stat: JournalFileStat): boolean {
  return stat.kind === "file" && Number.isSafeInteger(stat.size) && stat.size >= 0
    && stat.dev !== undefined && !!stat.inoBigInt && stat.mtimeNs !== undefined && stat.ctimeNs !== undefined;
}

function sameObservation(previous: JournalFileStat, current: JournalFileStat): boolean {
  return hasFileIdentity(previous) && hasFileIdentity(current) && sameJournalFile(previous, current)
    && previous.size === current.size && previous.mtimeMs === current.mtimeMs
    && previous.mtimeNs === current.mtimeNs && previous.ctimeNs === current.ctimeNs;
}

function timestampSettled(stat: JournalFileStat): boolean {
  return stat.ctimeNs !== undefined && Date.now() - Math.max(stat.mtimeMs, Number(stat.ctimeNs) / 1_000_000)
    >= TIMESTAMP_SETTLE_MS;
}

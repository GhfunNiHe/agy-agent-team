import * as nodeFs from "node:fs";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { normalizeBoardId, TeamError, type TaskTransition, type TeamPlan, type TeamTask } from "./types.js";
import { TaskProjection } from "./projection.js";

export interface JournalFileStat {
  size: number;
  mtimeMs: number;
  ino?: number;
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
  /** Read decoded UTF-8 from a byte offset. */
  readFrom(filePath: string, position: number, length: number): string;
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

function lstatJournalPath(filePath: string): JournalFileStat | null {
  try {
    const stat = nodeFs.lstatSync(filePath);
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
    };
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
      const stat = nodeFs.statSync(filePath);
      return {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
      };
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
    readFrom(filePath, position, length) {
      const fd = nodeFs.openSync(filePath, "r");
      try {
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const read = readSync(fd, buffer, offset, length - offset, position + offset);
          if (read <= 0) break;
          offset += read;
        }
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

type JournalPresence = "present" | "missing" | "lock-only";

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
    this.journalPath = path.join(this.stateDir, this.boardId, "journal.jsonl");
    this.fs = options.fs ?? createNodeJournalFs();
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

  /** Read the projection without ever preparing or recreating the journal. */
  read<T>(callback: (view: Pick<JournalTransaction, "tasks" | "plan" | "taskTransitions">) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const lstat = this.fs.lstat?.bind(this.fs) ?? lstatJournalPath;
      let presence = this.assertSafePaths(lstat);
      if (this.prepared && presence !== "present") this.corrupt("journal file disappeared");
      // A first writer may have created the journal between the journal and lock checks.
      if (presence === "lock-only" && this.assertSafePaths(lstat) === "present") {
        presence = "present";
      }
      const project = () => callback({
        tasks: this.projection.tasks,
        plan: this.projection.plan,
        taskTransitions: this.projection.taskTransitions.map((event) => ({ ...event })),
      });
      if (presence !== "present") {
        if (presence === "missing") return project();
        throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal lock exists without a journal", {
          path: this.journalPath,
          phase: "lock",
        });
      }
      // Even an existing zero-byte journal must not be treated as new if it later disappears.
      this.prepared = true;
      return this.runLocked(project, lstat);
    });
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
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(this.journalPath, {
        realpath: false,
        stale: 10_000,
        retries: { retries: 10, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
      });
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal lock could not be acquired", {
        path: this.journalPath,
        phase: "lock",
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    let transactionError: unknown;
    try {
      this.assertSafePaths(lstat);
      this.refreshLocked();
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

  private assertSafePaths(lstat = this.fs.lstat?.bind(this.fs)): JournalPresence | undefined {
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
        if (entry === null) return "missing";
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
      return journal !== null ? "present" : lock !== null ? "lock-only" : "missing";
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
  private refreshLocked(): void {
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
    if (previous !== null && !sameJournalFile(previous, stat)) {
      this.corrupt("journal file was replaced");
    }
    if (stat.size < this.offset) {
      this.corrupt("journal was truncated");
    }
    if (stat.size === this.offset) {
      // A same-length change cannot be an append; it is external tampering.
      if (previous !== null && stat.mtimeMs !== previous.mtimeMs) {
        this.corrupt("journal changed without growing");
      }
      this.lastStat = stat;
      return;
    }

    const length = stat.size - this.offset;
    let tail: string;
    try {
      tail = this.fs.readFrom(this.journalPath, this.offset, length);
    } catch (error) {
      throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "journal could not be read", {
        path: this.journalPath,
        phase: "read",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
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
    this.offset = stat.size;
    this.lastStat = stat;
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
    this.projection = dryRun;
    this.offset = expectedOffset;
    this.lastStat = afterStat;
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
  if (previous.ino === undefined || current.ino === undefined) return true;
  if (previous.ino === 0 || current.ino === 0) return true;
  return previous.ino === current.ino;
}

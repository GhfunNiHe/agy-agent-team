/**
 * Cross-process repository merge mutex (v0.6.3, review P1-06).
 *
 * A worktree confirmation lives in one process only, and the preflight/HEAD checks
 * it guards are read-then-write: two processes (or two sidecar instances on one
 * board) could each pass their own preflight and then both run `git merge` on the
 * same main worktree. This module serializes the whole confirmed-merge critical
 * section (consume confirmation -> preflight -> HEAD re-read -> revalidate -> git
 * merge -> optional squash commit) per canonical repository root.
 *
 * Invariants:
 * - The lock lives in the OS temp directory, keyed by a SHA-256 digest of the
 *   canonical repository path. It never writes inside the repository, so it cannot
 *   pollute `git status`, a linked worktree, or Git's own `index.lock`/`HEAD.lock`.
 * - `proper-lockfile` provides the cross-process primitive (mkdir + heartbeat).
 *   The stale window (120s) is well above the bounded 3s preflight + 15s merge +
 *   15s commit critical section, so a crashed holder is reclaimed instead of
 *   blocking the board forever.
 * - Acquisition uses bounded retries (~2s), never a spin loop: a second merge that
 *   cannot enter reports TEAM_CONFLICT `worktree_lock: "busy"` and mutates nothing.
 * - Release always runs in `finally`; a failed release is ignored because the stale
 *   window reclaims the lock and turning a completed merge into an error would lie.
 */
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";

import { TeamError } from "./types.js";
import { uiI18n } from "./ui/display-helpers.js";

const LOCK_ROOT_NAME = "agent-team-worktree-merge-locks";
const LOCK_SUFFIX = ".lock";
/** The critical section is bounded by 3s preflight + 15s merge + 15s commit. */
const MERGE_LOCK_STALE_MS = 120_000;
const MERGE_LOCK_UPDATE_MS = 30_000;
const MERGE_LOCK_RETRIES = { retries: 16, factor: 1.15, minTimeout: 50, maxTimeout: 150 } as const;

function canonicalRepoKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  let real = resolved;
  try {
    real = nodeFs.realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  const trimmed = path.normalize(real).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** Directory handed to `proper-lockfile` (it creates `<target>.lock` beside it). */
export function worktreeMergeLockTarget(workspaceRoot: string): string {
  const digest = createHash("sha256").update(canonicalRepoKey(workspaceRoot)).digest("hex");
  return path.join(os.tmpdir(), LOCK_ROOT_NAME, digest);
}

/** Exact lock directory used by `proper-lockfile`; exposed for diagnostics and tests. */
export function worktreeMergeLockPath(workspaceRoot: string): string {
  return worktreeMergeLockTarget(workspaceRoot) + LOCK_SUFFIX;
}

function lockUnavailable(detail: string, fallbackKey: string, code?: string): TeamError {
  return new TeamError("TEAM_INTERNAL_ERROR", "无法建立仓库合入互斥锁，未执行任何 Git 变更：" + detail, {
    reason: "lock_unavailable",
    message_i18n: code === undefined ? uiI18n(fallbackKey) : uiI18n("backend.worktreeLock.unavailableCode", { code }),
  });
}

async function assertSafeLockRoot(lockRoot: string): Promise<void> {
  try {
    const stats = await nodeFs.promises.lstat(lockRoot);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new TeamError("TEAM_INTERNAL_ERROR", "仓库合入互斥锁目录不安全（不是真实目录），未执行任何 Git 变更。", {
        reason: "lock_unavailable", message_i18n: uiI18n("backend.worktreeLock.unsafeDirectory"),
      });
    }
  } catch (error) {
    if (error instanceof TeamError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") throw lockUnavailable(String(code ?? "无法检查锁目录"), "backend.worktreeLock.checkDirectory", code);
  }
}

async function assertSafeLockDirectory(lockPath: string): Promise<void> {
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFs.promises.lstat(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    throw lockUnavailable(String(code ?? "无法检查锁路径"), "backend.worktreeLock.checkPath", code);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new TeamError("TEAM_INTERNAL_ERROR", "仓库合入互斥锁路径不安全（不是真实目录），未执行任何 Git 变更。", {
      reason: "lock_unavailable", message_i18n: uiI18n("backend.worktreeLock.unsafePath"),
    });
  }
}

function busy(): TeamError {
  return new TeamError("TEAM_CONFLICT", "同一仓库已有另一场合入正在进行，请稍后重试。", {
    worktree_lock: "busy", message_i18n: uiI18n("backend.worktreeLock.busy"),
  });
}

/**
 * Acquire the repository-wide merge lock. The returned release is idempotent and
 * safe to call in `finally`. Concurrent callers retry for about two seconds, then
 * fail closed with TEAM_CONFLICT `worktree_lock: "busy"`.
 */
export async function acquireWorktreeMergeLock(workspaceRoot: string): Promise<() => Promise<void>> {
  const target = worktreeMergeLockTarget(workspaceRoot);
  const lockPath = target + LOCK_SUFFIX;
  const lockRoot = path.dirname(target);
  try {
    await nodeFs.promises.mkdir(lockRoot, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw lockUnavailable(String((error as NodeJS.ErrnoException | null)?.code ?? "无法创建锁目录"), "backend.worktreeLock.createDirectory", (error as NodeJS.ErrnoException | null)?.code);
  }
  await assertSafeLockRoot(lockRoot);
  await assertSafeLockDirectory(lockPath);

  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(target, {
      realpath: false,
      stale: MERGE_LOCK_STALE_MS,
      update: MERGE_LOCK_UPDATE_MS,
      retries: MERGE_LOCK_RETRIES,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOCKED") throw busy();
    throw lockUnavailable(String(code ?? "无法获取锁"), "backend.worktreeLock.acquire", code);
  }
  if (release === undefined) throw lockUnavailable("锁实现未返回释放句柄", "backend.worktreeLock.missingRelease");
  const releaseFn = release;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await releaseFn();
    } catch {
      // A stale window reclaims a lock whose owner crashed mid-release.
    }
  };
}

/** Run `fn` while holding the repository merge lock; the lock is released even on throw. */
export async function withWorktreeMergeLock<T>(
  workspaceRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await acquireWorktreeMergeLock(workspaceRoot);
  try {
    return await fn();
  } finally {
    await release();
  }
}

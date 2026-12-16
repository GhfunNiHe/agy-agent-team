// In-memory one-shot worktree merge confirmations (v0.6.3, review P1-06/P2-16).
//
// A conflict preflight only proves that *some* merge was safe at the moment it ran.
// Handing the UI a bare `can_merge` flag lets a stale confirmation be replayed after
// the task is reassigned, its revision changes, a write scope moves, or either HEAD
// advances. Task-scoped merges therefore require the caller to present an opaque
// confirmation id issued by the successful preflight; consuming it is one-shot and
// every frozen condition (workspace root, state directory, board, task, revision,
// owner, member generation, worktree path, strategy, write scopes and both HEADs)
// must still match when the merge is requested.
import { randomBytes } from "node:crypto";

export const WORKTREE_CONFIRMATION_TTL_MS = 5 * 60_000;
const MAX_PENDING_CONFIRMATIONS = 128;
export const WORKTREE_CONFIRMATION_ID = /^wtc_[0-9a-f]{32}$/u;

export interface WorktreeConfirmationRecord {
  /** Canonical main workspace root the preflight and the merge must both target. */
  readonly workspaceRoot: string;
  /** Canonical board state directory that owns the task, so two boards in one repo cannot swap tokens. */
  readonly stateDir: string;
  readonly boardId: string;
  readonly taskId: string;
  readonly taskRevision: number;
  readonly owner: string;
  readonly memberId: string;
  /**
   * Member generation (created_at, ms) the lease was observed under. A member that
   * is released and re-created under the same id gets a new generation, so a
   * confirmation issued for the old incarnation can never authorize the new one.
   */
  readonly leaseCreatedAt: number;
  /** Canonical (realpath, case-folded on Windows) worktree directory. */
  readonly worktreePath: string;
  readonly strategy: "squash" | "merge";
  readonly mainHead: string;
  readonly worktreeHead: string;
  /** Stable digest of the normalized write scopes the confirmation was issued for. */
  readonly scopesKey: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface IssuedWorktreeConfirmation {
  readonly id: string;
  readonly expiresAt: number;
}

export type WorktreeConfirmationFailure = "invalid" | "expired";

export type WorktreeConfirmationConsumption =
  | { readonly ok: true; readonly record: WorktreeConfirmationRecord }
  | { readonly ok: false; readonly reason: WorktreeConfirmationFailure };

const pending = new Map<string, WorktreeConfirmationRecord>();

function prune(now: number): void {
  for (const [id, record] of pending) {
    if (record.expiresAt <= now) pending.delete(id);
  }
  while (pending.size >= MAX_PENDING_CONFIRMATIONS) {
    const oldest = pending.keys().next();
    if (oldest.done === true) break;
    pending.delete(oldest.value);
  }
}

/** Freeze one successful preflight into a single-use confirmation token. */
export function issueWorktreeConfirmation(
  record: Omit<WorktreeConfirmationRecord, "createdAt" | "expiresAt">,
  now: number = Date.now(),
): IssuedWorktreeConfirmation {
  prune(now);
  const id = `wtc_${randomBytes(16).toString("hex")}`;
  const expiresAt = now + WORKTREE_CONFIRMATION_TTL_MS;
  pending.set(id, { ...record, createdAt: now, expiresAt });
  return { id, expiresAt };
}

/**
 * Consume a confirmation exactly once. The record is removed before any match is
 * evaluated, so a rejected replay can never be retried with the same token.
 */
export function consumeWorktreeConfirmation(
  id: string,
  now: number = Date.now(),
): WorktreeConfirmationConsumption {
  if (!WORKTREE_CONFIRMATION_ID.test(id)) return { ok: false, reason: "invalid" };
  const record = pending.get(id);
  if (record === undefined) return { ok: false, reason: "invalid" };
  pending.delete(id);
  if (record.expiresAt <= now) return { ok: false, reason: "expired" };
  return { ok: true, record };
}

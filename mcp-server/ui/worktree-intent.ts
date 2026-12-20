import { t } from "./i18n/index.js";
// P2-16: manual merge confirmation is bound to the exact worktree/task identity
// that was pre-checked, and the member picker remembers its chosen task. Both
// rules live here as pure state so the UI cannot accidentally drift.

import type { UiTask } from "../src/ui/contract.js";

export type MergeStrategy = "squash" | "merge";

export interface WorktreeTarget {
  boardId: string;
  memberId: string;
  taskId: string;
  revision: number;
  owner: string | null;
  strategy: MergeStrategy;
  worktreeHead: string | null;
  confirmationId: string | null;
}

export interface WorktreeCheckFacts {
  worktreeHead?: string | null;
  confirmationId?: string | null;
  expiresAt?: string | null;
}

export function worktreeTarget(
  boardId: string,
  memberId: string,
  task: Pick<UiTask, "id" | "revision" | "owner">,
  strategy: MergeStrategy,
  check?: WorktreeCheckFacts,
): WorktreeTarget {
  return {
    boardId,
    memberId,
    taskId: task.id,
    revision: task.revision,
    owner: task.owner,
    strategy,
    worktreeHead: check?.worktreeHead ?? null,
    confirmationId: check?.confirmationId ?? null,
  };
}

/** Identity that a confirmation is allowed to survive (focus, scroll, polls do not change it). */
export function targetKey(target: WorktreeTarget): string {
  return [target.boardId, target.memberId, target.taskId, String(target.revision),
    target.owner ?? "none", target.strategy, target.worktreeHead ?? "unchecked"].join("|");
}

/** Returns a human-readable invalidation reason, or null when the confirmation still stands. */
export function confirmationIssue(
  armed: WorktreeTarget | null,
  current: WorktreeTarget,
  expiresAt: string | null,
  now = Date.now(),
): string | null {
  if (!armed) return t("worktree.confirm.confirmationIssue.copy");
  if (armed.confirmationId === null) return null; // legacy server: fall back to ephemeral arming
  if (armed.boardId !== current.boardId) return t("worktree.confirm.confirmationIssue.copy2");
  if (armed.memberId !== current.memberId) return t("worktree.confirm.confirmationIssue.copy3");
  if (armed.taskId !== current.taskId) return t("worktree.confirm.confirmationIssue.copy4");
  if (armed.owner !== current.owner) return t("worktree.confirm.confirmationIssue.copy5");
  if (armed.revision !== current.revision) {
    return t("worktree.confirm.confirmationIssue.copy6", { previousRevision: String(armed.revision), currentRevision: String(current.revision) });
  }
  if (armed.strategy !== current.strategy) return t("worktree.confirm.confirmationIssue.copy7");
  if (
    armed.worktreeHead !== null && current.worktreeHead !== null
    && armed.worktreeHead !== current.worktreeHead
  ) return t("worktree.confirm.confirmationIssue.copy8");
  if (expiresAt !== null) {
    const deadline = Date.parse(expiresAt);
    if (Number.isFinite(deadline) && now >= deadline) return t("worktree.confirm.confirmationIssue.copy9");
  }
  return null;
}

export interface WorktreeTaskRef {
  id: string;
  revision: number;
  owner: string | null;
}

/** Keep the member picker on its chosen task whenever that task is still eligible. */
export function pickWorktreeSelection(
  tasks: readonly WorktreeTaskRef[],
  preferred: string | null,
): { taskId: string | null; changed: boolean } {
  if (tasks.length === 0) return { taskId: null, changed: preferred !== null };
  if (preferred !== null && tasks.some(task => task.id === preferred)) {
    return { taskId: preferred, changed: false };
  }
  return { taskId: tasks[0]!.id, changed: preferred !== null };
}

export interface OperationStamp {
  id: number;
  kind: "check" | "merge";
  key: string;
}

/** Check and merge share one generation so an older reply can never repaint the toolbar. */
export function nextOperation(lastId: number, kind: "check" | "merge", key: string): OperationStamp {
  return { id: lastId + 1, kind, key };
}

export function operationApplies(stamp: OperationStamp, currentId: number, currentKey: string): boolean {
  return stamp.id === currentId && stamp.key === currentKey;
}

import { join } from "node:path";
import { classifyExecution, executionDirectory, executionTtlMs, scanExecutionSnapshots } from "./external/execution-registry.js";
import { samePath } from "./external/runtime-state.js";
import type { TaskBoard } from "./task-board.js";

/** Positive liveness only. An absent, stale or damaged record never grants eligibility. */
export async function activeReviewTaskIds(
  board: TaskBoard, revisions: ReadonlyMap<string, number>, env?: NodeJS.ProcessEnv,
): Promise<Set<string>> {
  const active = new Set<string>();
  if (!revisions.size) return active;
  try {
    const scan = await scanExecutionSnapshots(executionDirectory(join(board.stateDir, board.boardId)));
    const ttlMs = executionTtlMs(env);
    for (const member of scan.snapshots) {
      if (member.review_task_id === undefined || member.review_task_revision === undefined
        || member.board_id !== board.boardId || !samePath(member.workspace_root, board.workspaceRoot)
        || !samePath(member.state_root, board.stateDir)) continue;
      if (revisions.get(member.review_task_id) === member.review_task_revision
        && classifyExecution(member, { ttlMs }) === "alive") active.add(member.review_task_id);
    }
  } catch { /* Not a liveness attestation. */ }
  return active;
}

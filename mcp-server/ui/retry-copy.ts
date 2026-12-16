// P1-07: team_ui_task_reassign_retry hands the task to a NEW external member.
// The UI must never call that an in-place model switch, and it must not promise
// that the old member stops: sibling tasks can keep it alive, so only the
// previous_owner_stopped flag returned by the server is authoritative.

export const RETRY_SECTION_TITLE = "恢复与重试";

export function retrySwitchNotice(alias: string): string {
  return "换模型重试会把任务交接给新成员（模型 " + alias + "）继续；原负责人是否停止取决于它是否还有其他任务。";
}

export function retryButtonLabel(): string {
  return "换模型重试（新成员接手）";
}

export function retryAcceptedMessage(
  alias: string,
  taskId: string,
  newMemberId?: string | null,
  previousOwnerStopped?: boolean | null,
): string {
  const member = newMemberId ? "，新成员 " + newMemberId : "";
  const owner = previousOwnerStopped === true
    ? "；原负责人已没有其他任务，已停止。"
    : previousOwnerStopped === false
      ? "；原负责人仍有其他任务，继续保留。"
      : "；原负责人状态请以成员列表为准。";
  return "已交接给新成员（模型 " + alias + member + "）重试任务 " + taskId + owner;
}

export function retryRejectedMessage(reason?: string | null): string {
  return reason && reason.trim().length > 0 ? reason : "换模型重试未执行，任务未发生交接；请刷新后确认当前状态。";
}

/** Manual Lead hand-off stays available when no alias is configured or the runtime is gone. */
export function retryUnavailableNote(): string {
  return "配置外部模型后可在此一键换模型重试；也可继续请 Lead 手动处理（不会删除任务）。";
}

export interface RetrySelection {
  modelAlias: string;
  contextMode: "fresh" | "fork";
  hint?: string;
}

/** The retry request is a compare-and-swap against the revision and owner the drawer shows. */
export function retryRequestArgs(
  task: { id: string; revision: number; owner: string | null },
  selection: RetrySelection,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    task_id: task.id,
    model_alias: selection.modelAlias,
    expected_revision: task.revision,
    context_mode: selection.contextMode,
  };
  if (typeof task.owner === "string") args.expected_owner = task.owner;
  const hint = selection.hint?.trim();
  if (hint) args.hint = hint;
  return args;
}

/** A late reply may only close the drawer that issued it, never another board or task. */
export function retryReplyApplies(
  request: { token: string; boardId: string; taskId: string },
  current: { token: string | null; boardId: string | null; selectedTaskId: string | null },
): boolean {
  return current.token === request.token && current.boardId === request.boardId && current.selectedTaskId === request.taskId;
}

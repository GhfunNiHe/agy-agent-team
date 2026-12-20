import { t } from "./i18n/index.js";
import { ZH_CN } from "./i18n/locales/zh-CN.js";
// P1-07: team_ui_task_reassign_retry hands the task to a NEW external member.
// The UI must never call that an in-place model switch, and it must not promise
// that the old member stops: sibling tasks can keep it alive, so only the
// previous_owner_stopped flag returned by the server is authoritative.

// Legacy default-locale export; interactive views use the live getter.
export const RETRY_SECTION_TITLE = ZH_CN["taskRetry.sectionTitle"];
export function retrySectionTitle(): string { return t("taskRetry.sectionTitle"); }

export function retrySwitchNotice(alias: string): string {
  return t("taskRetry.retrySwitchNotice.copy", { alias });
}

export function retryButtonLabel(): string {
  return t("taskRetry.retryButtonLabel.switchModelButton");
}

export function retryAcceptedMessage(
  alias: string,
  taskId: string,
  newMemberId?: string | null,
  previousOwnerStopped?: boolean | null,
): string {
  const member = newMemberId ? t("taskRetry.retryAcceptedMessage.member", { newMemberId }) : "";
  const owner = previousOwnerStopped === true
    ? t("taskRetry.retryAcceptedMessage.owner")
    : previousOwnerStopped === false
      ? t("taskRetry.retryAcceptedMessage.owner2")
      : t("taskRetry.retryAcceptedMessage.owner3");
  return t("taskRetry.retryAcceptedMessage.copy", { alias, member, taskId, owner });
}

export function retryRejectedMessage(reason?: string | null): string {
  return reason && reason.trim().length > 0 ? reason : t("taskRetry.retryRejectedMessage.copy");
}

/** Manual Lead hand-off stays available when no alias is configured or the runtime is gone. */
export function retryUnavailableNote(): string {
  return t("taskRetry.retryUnavailableNote.copy");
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

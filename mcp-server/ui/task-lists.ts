import { localizeText, t } from "./i18n/index.js";
import type { UiTask } from "../src/ui/contract.js";
import { payloadOf } from "./snapshot-reader.js";
import type { ViewContext } from "./view-context.js";
import { actionButton, chip, el, shortId } from "./view-utils.js";

// Large boards can exceed the snapshot byte budget. Read the unshown suffix
// only on request, with the same binding and revision as the visible detail.
export function appendTaskListPages(
  ctx: ViewContext, task: UiTask, scopes: HTMLElement, dependencies: HTMLElement, selectTask: (task: UiTask) => void,
): void {
  const { state, findTask, callServerTool, showToast } = ctx;
  const token = state.token;
  for (const field of ["write_scopes", "blocked_by"] as const) {
    const total = field === "write_scopes" ? task.write_scopes_total : task.blocked_by_total;
    let offset = task[field].length;
    if (!token || !total || total <= offset) continue;
    const section = field === "write_scopes" ? scopes : dependencies;
    const more = el("div", "task-chips");
    const current = () => section.isConnected && state.token === token && state.selectedTaskId === task.id
      && findTask(task.id)?.revision === task.revision;
    const load = actionButton(t("board.list.loadMore"), async () => {
      if (!current() || load.disabled) return;
      load.disabled = true;
      try {
        const result = await callServerTool("team_ui_get_snapshot", {
          view_token: token, task_list: { id: task.id, revision: task.revision, field, offset },
        }, { timeout: 10_000 });
        if (!current()) return;
        const page = payloadOf(result);
        if (result.isError || !page || page.task_id !== task.id || page.revision !== task.revision || page.field !== field
          || page.offset !== offset || page.total !== total || !Array.isArray(page.items) || !page.items.length
          || page.items.some(item => typeof item !== "string")) throw new Error("stale task list");
        for (const value of page.items) {
          const dep = field === "blocked_by" ? findTask(value) : null;
          more.append(dep ? actionButton(`${shortId(dep.id)} · ${dep.subject}`, () => {
            const latest = findTask(dep.id);
            if (latest && current()) selectTask(latest);
          }, "task-chip") : chip(value));
        }
        offset += page.items.length;
        const count = section.querySelector(".section-hint");
        if (count) localizeText(count, "board.list.showing", { shown: offset, total });
        if (offset >= total) load.remove();
        else localizeText(load, "board.list.loadMoreRemaining", { remaining: total - offset });
      } catch {
        if (current()) showToast(t("board.list.loadFailed"), "error");
      } finally { load.disabled = false; }
    });
    localizeText(load, "board.list.loadMore");
    section.append(more, load);
  }
}

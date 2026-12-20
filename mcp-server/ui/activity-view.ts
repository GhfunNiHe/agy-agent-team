import { type ViewContext } from "./view-context.js";
import { glideChoice, togglePopover } from "./interaction-motion.js";
import type { UiEvent } from "../src/ui/contract.js";
import { ACTIVITY_FILTER_OPTIONS, filterActivityEvents } from "./attention.js";
import { actionButton, el, setText } from "./view-utils.js";
import { applyStaticI18n, formatDateTime, formatNumber, getLocale, localizeText, t } from "./i18n/index.js";

import { resolveBackendText } from "./snapshot-reader.js";

export function activityEventLabel(event: UiEvent): string {
  return resolveBackendText((event as UiEvent & { label_i18n?: unknown }).label_i18n, event.label);
}

function activityTime(at: string, seconds = false): string {
  const time = Date.parse(at);
  return Number.isFinite(time) ? formatDateTime(time, { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) }) : "";
}

export function createActivityView(ctx: ViewContext, actions: {
  focusTask(id: string): void;
  focusMember(id: string): void;
}) {
  const { state, elements, findNode, findTask } = ctx;
  const { focusTask, focusMember } = actions;
  // Only the event rows scroll. The optical shell, its glint and the filter bar stay put.
  const list = el("div", "activity-scroll");
  list.tabIndex = 0;
  list.setAttribute("role", "log");
  list.setAttribute("data-i18n-aria", "chrome.activity.region");
  const filterBar = el("div", "activity-member-filters");
  filterBar.setAttribute("role", "group");
  filterBar.setAttribute("data-i18n-aria", "chrome.activity.filter");
  const filters = ACTIVITY_FILTER_OPTIONS.map(option => {
    const button = actionButton("", () => {
      if (option.id === state.activityMemberFilter) return;
      const previous = filterBar.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
      state.activityMemberFilter = option.id;
      renderActivity();
      button.focus({ preventScroll: true });
      glideChoice(filterBar, previous);
    }, "activity-member-chip");
    const label = el("span");
    localizeText(label, option.labelKey);
    button.setAttribute("data-i18n-aria", option.labelKey);
    button.setAttribute("data-i18n-title", option.labelKey);
    button.append(label);
    filterBar.append(button);
    return { id: option.id, button };
  });
  elements.activityList.append(filterBar, list);
  applyStaticI18n(elements.activityList);
  let lastGroup = "";
  let lastSignature = "";

  function activityDescription(event: UiEvent): string {
    const actor = findNode(event.member_id ?? null)?.label;
    const task = findTask(event.task_id ?? null);
    const label = activityEventLabel(event);
    if (label === event.label && task && (event.kind === "claim" || event.kind === "complete")) {
      const action = event.kind === "claim" ? t("activity.activityDescription.taskAction") : t("activity.activityDescription.taskAction2");
      const id = task.id.replace(/^task-(?=[0-9]+$)/u, "");
      return [actor, action, "#" + id, task.subject].filter(Boolean).join(" ");
    }
    return actor && !label.startsWith(actor) ? actor + " · " + label : label;
  }

  function setActivityOpen(open: boolean): void {
    if (state.activityOpen === open) return;
    state.activityOpen = open;
    renderActivity();
    togglePopover(elements.activityList, elements.activityToggle, open);
  }

  function renderActivity(): void {
    const events = state.snapshot?.events ?? [];
    const nodes = state.snapshot?.nodes ?? [];
    const latest = events.at(-1);
    const summary = latest ? activityTime(latest.at) + " " + activityDescription(latest) : t("chrome.activity.empty");
    setText(elements.activitySummary, summary);
    elements.activitySummary.title = summary;
    elements.activityDot.dataset.kind = latest?.kind ?? "";
    setText(elements.activityCount, formatNumber(events.length));
    elements.activity.dataset.open = String(state.activityOpen);
    elements.activityToggle.setAttribute("aria-expanded", String(state.activityOpen));
    if (!state.activityOpen) return;

    const activeFilter = state.activityMemberFilter;
    const filteredEvents = filterActivityEvents(events, nodes, state.snapshot?.tasks ?? [], activeFilter);
    const descriptions = filteredEvents.map(activityDescription);
    const group = JSON.stringify([state.token, state.boardId, activeFilter]);
    const key = JSON.stringify([group, getLocale(), filteredEvents, descriptions]);
    if (lastSignature === key) return;
    lastSignature = key;
    for (const { id, button } of filters) {
      button.setAttribute("aria-pressed", String(activeFilter === id));
    }
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const focusId = focused instanceof HTMLElement ? focused.dataset.event : undefined;
    const top = group === lastGroup ? list.scrollTop : 0;
    const oldFirst = top > 0 ? list.querySelector<HTMLElement>(".activity-row") : null;
    const offset = oldFirst?.offsetTop ?? 0;
    lastGroup = group;
    const rows = document.createDocumentFragment();
    let anchor: HTMLElement | undefined;
    let target: HTMLElement | undefined;

    if (!filteredEvents.length) {
      const empty = el("div", "activity-empty");
      empty.textContent = t(activeFilter === "all" ? "chrome.activity.empty" : "chrome.activity.emptyFiltered");
      rows.append(empty);
    }
    for (let i = filteredEvents.length - 1; i >= 0; i -= 1) {
      const event = filteredEvents[i]!;
      const description = descriptions[i]!;
      const row = actionButton("", () => {
        if (event.task_id && findTask(event.task_id)) focusTask(event.task_id);
        else if (event.member_id) focusMember(event.member_id);
        setActivityOpen(false);
      }, "activity-row");
      row.disabled = !findTask(event.task_id ?? null) && !findNode(event.member_id ?? null);
      const time = el("span", "activity-time");
      const dot = el("span", "activity-dot");
      dot.setAttribute("aria-hidden", "true");
      dot.dataset.kind = event.kind ?? "";
      time.append(dot, activityTime(event.at, true));
      const label = el("span", "activity-label");
      label.textContent = description;
      row.title = description;
      row.append(time, label);
      row.dataset.event = event.id;
      if (event.id === oldFirst?.dataset.event) anchor = row;
      if (event.id === focusId && !row.disabled) target = row;
      rows.append(row);
    }
    list.replaceChildren(rows);
    list.scrollTop = top + (anchor ? anchor.offsetTop - offset : 0);
    if (focused) (target ?? list).focus({ preventScroll: true });
  }

  elements.activityToggle.addEventListener("click", () => setActivityOpen(!state.activityOpen));

  return { renderActivity, setActivityOpen };
}

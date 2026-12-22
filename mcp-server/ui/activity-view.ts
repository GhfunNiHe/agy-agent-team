import { type ViewContext } from "./view-context.js";
import { glideChoice, togglePopover } from "./interaction-motion.js";
import type { UiEvent, UiTask } from "../src/ui/contract.js";
import { ACTIVITY_FILTER_OPTIONS, filterActivityEvents } from "./attention.js";
import { actionButton, el, setText } from "./view-utils.js";
import { applyStaticI18n, formatDateTime, formatNumber, getLocale, localizeText, t } from "./i18n/index.js";

import { resolveBackendText } from "./snapshot-reader.js";

function activityLabelDescriptor(event: UiEvent): unknown {
  return (event as UiEvent & { label_i18n?: unknown }).label_i18n;
}

export function activityEventLabel(event: UiEvent): string {
  return resolveBackendText(activityLabelDescriptor(event), event.label);
}

function activityLabelFields(event: UiEvent): unknown {
  const value = activityLabelDescriptor(event);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { key, params } = value as { key?: unknown; params?: unknown };
  if (typeof key !== "string") return null;
  if (params === null || typeof params !== "object" || Array.isArray(params)) return key;
  // Only scalar params are used by resolveBackendText. Keep their raw values
  // in the signature so unchanged polls do not interpolate localized text.
  const fields = Object.entries(params).filter(([, param]) =>
    typeof param === "string" || typeof param === "number" || typeof param === "boolean" || typeof param === "bigint");
  return [key, fields.map(([name, param]) => [name,
    typeof param === "bigint" || (typeof param === "number" && !Number.isFinite(param)) ? String(param) : param])];
}

function activityTime(at: string, seconds = false): string {
  const time = Date.parse(at);
  return Number.isFinite(time) ? formatDateTime(time, { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) }) : "";
}

function activityDescription(event: UiEvent, actor: string | undefined, task: UiTask | null, label: string): string {
  if (label === event.label && task && (event.kind === "claim" || event.kind === "complete")) {
    const action = event.kind === "claim" ? t("activity.activityDescription.taskAction") : t("activity.activityDescription.taskAction2");
    const id = task.id.replace(/^task-(?=[0-9]+$)/u, "");
    return [actor, action, "#" + id, task.subject].filter(Boolean).join(" ");
  }
  return actor && !label.startsWith(actor) ? actor + " · " + label : label;
}

interface ActivityRow {
  node: HTMLButtonElement;
  event: UiEvent;
  signature: string;
  time: HTMLElement;
  dot: HTMLElement;
  label: HTMLElement;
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
  let summarySignature = "";
  let lastGroup = "";
  let empty: HTMLElement | undefined;
  let emptyCopy: string | undefined;
  let orderedRows: ActivityRow[] = [];
  // Store duplicate IDs by occurrence (newest first), so malformed/legacy
  // snapshots with repeated IDs still display every event.
  let rowNodes = new Map<string, ActivityRow[]>();

  function renderSummary(events: readonly UiEvent[], locale: string): void {
    const latest = events.at(-1);
    const actor = latest && findNode(latest.member_id ?? null)?.label;
    const task = latest ? findTask(latest.task_id ?? null) : null;
    const signature = JSON.stringify([locale, events.length, state.activityOpen, latest?.id, latest?.at, latest?.kind,
      latest?.member_id, latest?.task_id, latest?.label, latest && activityLabelFields(latest), actor, task?.subject]);
    if (summarySignature === signature) return;
    summarySignature = signature;
    const summary = latest
      ? activityTime(latest.at) + " " + activityDescription(latest, actor, task, activityEventLabel(latest))
      : t("chrome.activity.empty");
    setText(elements.activitySummary, summary);
    elements.activitySummary.title = summary;
    elements.activityDot.dataset.kind = latest?.kind ?? "";
    setText(elements.activityCount, formatNumber(events.length));
    elements.activity.dataset.open = String(state.activityOpen);
    elements.activityToggle.setAttribute("aria-expanded", String(state.activityOpen));
  }

  function createRow(event: UiEvent): ActivityRow {
    const node = actionButton("", () => {
      const current = row.event;
      if (current.task_id && findTask(current.task_id)) focusTask(current.task_id);
      else if (current.member_id) focusMember(current.member_id);
      setActivityOpen(false);
    }, "activity-row");
    const time = el("span", "activity-time");
    const dot = el("span", "activity-dot");
    dot.setAttribute("aria-hidden", "true");
    const label = el("span", "activity-label");
    node.append(time, label);
    node.dataset.event = event.id;
    const row = { node, event, signature: "", time, dot, label };
    return row;
  }

  function setActivityOpen(open: boolean): void {
    if (state.activityOpen === open) return;
    state.activityOpen = open;
    renderActivity();
    togglePopover(elements.activityList, elements.activityToggle, open);
  }

  function renderActivity(): void {
    const events = state.snapshot?.events ?? [];
    const locale = getLocale();
    renderSummary(events, locale);
    if (!state.activityOpen) return;

    const activeFilter = state.activityMemberFilter;
    const group = JSON.stringify([state.token, state.boardId, activeFilter]);
    const filteredEvents = filterActivityEvents(events, state.snapshot?.nodes ?? [], state.snapshot?.tasks ?? [], activeFilter);
    const rows: ActivityRow[] = [];
    const next = new Map<string, ActivityRow[]>();
    const updates: (() => void)[] = [];
    let orderChanged = filteredEvents.length !== orderedRows.length;
    for (let i = filteredEvents.length - 1; i >= 0; i -= 1) {
      const event = filteredEvents[i]!;
      let sameId = next.get(event.id);
      if (!sameId) next.set(event.id, sameId = []);
      const row = rowNodes.get(event.id)?.[sameId.length] ?? createRow(event);
      sameId.push(row);
      if (row !== orderedRows[rows.length]) orderChanged = true;
      rows.push(row);
      // Refresh the click target even when no visible row field changed.
      row.event = event;
      const member = findNode(event.member_id ?? null);
      const task = findTask(event.task_id ?? null);
      const disabled = !task && !member;
      const signature = JSON.stringify([locale, event.at, event.kind, event.label, activityLabelFields(event), member?.label, task?.id, task?.subject, disabled]);
      if (row.signature !== signature) {
        updates.push(() => {
          row.signature = signature;
          const description = activityDescription(event, member?.label, task, activityEventLabel(event));
          if (Boolean(row.node.disabled) !== disabled) row.node.disabled = disabled;
          row.dot.dataset.kind = event.kind ?? "";
          row.time.replaceChildren(row.dot, activityTime(event.at, true));
          setText(row.label, description);
          row.node.title = description;
        });
      }
    }
    const nextEmptyCopy = rows.length ? undefined : t(activeFilter === "all" ? "chrome.activity.empty" : "chrome.activity.emptyFiltered");
    if (!orderChanged && !updates.length && group === lastGroup && emptyCopy === nextEmptyCopy) return;

    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const focusId = focused instanceof HTMLElement ? focused.dataset.event : undefined;
    const top = group === lastGroup ? list.scrollTop : 0;
    const oldFirst = top > 0 ? orderedRows[0]?.node : undefined;
    const offset = oldFirst?.offsetTop ?? 0;
    lastGroup = group;
    for (const { id, button } of filters) {
      const pressed = String(activeFilter === id);
      if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
    }
    for (const update of updates) update();
    if (nextEmptyCopy !== undefined) {
      if (!empty) {
        empty = el("div", "activity-empty");
        setText(empty, nextEmptyCopy);
        list.replaceChildren(empty);
      } else setText(empty, nextEmptyCopy);
    } else if (!orderedRows.length) {
      const fragment = document.createDocumentFragment();
      for (const row of rows) fragment.append(row.node);
      list.replaceChildren(fragment);
      empty = undefined;
    } else if (orderChanged) {
      const keep = new Set(rows);
      for (const row of orderedRows) if (!keep.has(row)) row.node.remove();
      let cursor = list.firstElementChild;
      for (const { node } of rows) {
        if (node === cursor) cursor = cursor.nextElementSibling;
        else list.insertBefore(node, cursor);
      }
    }
    emptyCopy = nextEmptyCopy;
    rowNodes = next;
    orderedRows = rows;

    let anchor: HTMLElement | undefined;
    let target: HTMLElement | undefined;
    for (const { node, event } of rows) {
      if (event.id === oldFirst?.dataset.event) anchor = node;
      if (event.id === focusId && !node.disabled) target = node;
    }
    list.scrollTop = top + (anchor ? anchor.offsetTop - offset : 0);
    if (focused && (target ?? list) !== document.activeElement) (target ?? list).focus({ preventScroll: true });
  }

  elements.activityToggle.addEventListener("click", () => setActivityOpen(!state.activityOpen));

  return { renderActivity, setActivityOpen };
}

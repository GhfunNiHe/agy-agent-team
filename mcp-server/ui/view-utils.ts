import { t } from "./i18n/index.js";
import type { UiNode, UiSnapshot, UiTask } from "../src/ui/contract.js";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (typeof clipboard?.writeText === "function") {
      await clipboard.writeText(text);
      return true;
    }
  } catch { /* a denied or sandboxed clipboard can still support legacy copy */ }

  if (typeof document === "undefined" || !document.body) return false;
  const area = el("textarea", "tr-visually-hidden");
  area.value = text;
  area.readOnly = true;
  area.tabIndex = -1;
  area.setAttribute("style", "position: fixed; top: -9999px; left: -9999px; opacity: 0; pointer-events: none");
  const previous = document.activeElement;
  try {
    document.body.append(area);
    area.focus({ preventScroll: true });
    area.select();
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    if (previous instanceof HTMLElement && previous.isConnected) {
      try { previous.focus({ preventScroll: true }); } catch { /* no longer focusable */ }
    }
  }
}

export function must<T extends Element = HTMLElement>(scope: ParentNode, selector: string): T {
  const found = scope.querySelector<T>(selector);
  if (!found) throw new Error("missing element " + selector);
  return found;
}

export function setText(target: HTMLElement | null, text: string): void {
  if (!target) return;
  if (target.textContent !== text) target.textContent = text;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function formatClock(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
}

export function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) + "…" : id;
}

export const KIND_LABEL: Record<UiNode["kind"], string> = {
  lead: "Team Lead",
  get native() { return t("topology.kind.native"); },
  get external() { return t("topology.kind.external"); },
};

export const TASK_STATUS_LABEL: Record<UiTask["status"], string> = {
  get pending() { return t("board.status.pending"); },
  get in_progress() { return t("board.status.inProgress"); },
  get completed() { return t("board.status.completed"); },
  get blocked() { return t("board.status.blocked"); },
  get interrupted() { return t("board.status.interrupted"); },
};

export const PLAN_STATUS_LABEL: Record<NonNullable<UiSnapshot["plan"]>["status"], string> = {
  get draft() { return t("chrome.plan.pending"); },
  get approved() { return t("chrome.plan.approved"); },
  get rejected() { return t("chrome.plan.rejected"); },
};

export function compactTokens(value: number): string {
  if (value >= 1000000) return (value / 1000000).toFixed(1) + "M";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

export function chip(text: string): HTMLElement {
  const span = el("span", "meta-chip");
  span.textContent = text;
  return span;
}

export function section(title: string, hint?: string): HTMLElement {
  const block = el("section", "detail-section");
  const head = el("div", "section-title");
  const label = el("span", "");
  label.textContent = title;
  head.append(label);
  if (hint) {
    const hintEl = el("span", "section-hint");
    hintEl.textContent = hint;
    head.append(hintEl);
  }
  block.append(head);
  return block;
}

export function note(text: string): HTMLElement {
  const block = el("div", "empty-note");
  block.textContent = text;
  return block;
}

export function formatLogTime(at: string): string {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return "—";
  return formatClock(new Date(time));
}

export function formatUsd(cost: number | undefined): string {
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return "";
  if (cost === 0) return "$0.00";
  return cost < 0.01 ? "<$0.01" : "$" + cost.toFixed(2);
}

export function effectiveCostUsd(_tokens: number, reportedCost: number | undefined): number | null {
  if (typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost >= 0) return reportedCost;
  return null;
}

export function actionButton(text: string, action: () => void, className = "btn btn-ghost"): HTMLButtonElement {
  const button = el("button", className);
  button.type = "button";
  button.textContent = text;
  button.addEventListener("click", action);
  return button;
}

export function cacheMetrics(cacheRead: number | undefined, input: number, reportedRate?: number) {
  if (!cacheRead || cacheRead <= 0) return null;
  const rate = reportedRate ?? cacheRead / Math.max(input + cacheRead, 1);
  return { rate, hitRate: `${(rate * 100).toFixed(1)}%`, read: compactTokens(cacheRead) };
}

import type { UiNode, UiSnapshot, UiTask } from "../src/ui/contract.js";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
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
  native: "原生",
  external: "外部",
};

export const TASK_STATUS_LABEL: Record<UiTask["status"], string> = {
  pending: "待办",
  in_progress: "进行中",
  completed: "已完成",
  blocked: "已阻塞",
  interrupted: "已中断",
};

export const PLAN_STATUS_LABEL: Record<NonNullable<UiSnapshot["plan"]>["status"], string> = {
  draft: "待审批",
  approved: "计划已批准",
  rejected: "计划被拒绝",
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

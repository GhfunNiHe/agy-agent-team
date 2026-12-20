import { t } from "./i18n/index.js";
import { el } from "./view-utils.js";

export type ReaderCopy = () => string;
const readerCopy = new WeakMap<HTMLElement, Map<string | null, ReaderCopy>>();

function paintCopy(node: HTMLElement, attribute: string | null, copy: ReaderCopy): void {
  const value = copy();
  if (attribute === null) {
    if (node.textContent !== value) node.textContent = value;
  } else if (attribute === "title" || attribute === "alt" || attribute === "placeholder") {
    const target = node as HTMLElement & { alt?: string; placeholder?: string };
    if (target[attribute] !== value) target[attribute] = value;
  } else if (node.getAttribute?.(attribute) !== value) node.setAttribute(attribute, value);
}

/** Retain render-time copy for mounted readers without replacing their controls. */
export function setReaderCopy<T extends HTMLElement>(node: T, attribute: string | null, copy: ReaderCopy | null): T {
  let fields = readerCopy.get(node);
  if (copy === null) {
    fields?.delete(attribute);
    return node;
  }
  if (!fields) {
    fields = new Map();
    readerCopy.set(node, fields);
    node.setAttribute("data-reader-copy", "");
  }
  fields.set(attribute, copy);
  paintCopy(node, attribute, copy);
  return node;
}

export function refreshReaderCopy(root: HTMLElement): void {
  const paint = (node: HTMLElement): void => {
    for (const [attribute, copy] of readerCopy.get(node) ?? []) paintCopy(node, attribute, copy);
  };
  paint(root);
  root.querySelectorAll<HTMLElement>("[data-reader-copy]").forEach(paint);
}

export function readerSection(title: ReaderCopy, hint?: () => string | undefined): HTMLElement {
  const block = el("section", "detail-section");
  const head = el("div", "section-title");
  head.append(setReaderCopy(el("span", ""), null, title));
  if (hint?.()) head.append(setReaderCopy(el("span", "section-hint"), null, () => hint() ?? ""));
  block.append(head);
  return block;
}

/** One control survives each mode change so focus stays on the same button. */
export function readingToggle(expanded: boolean, toggle: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-btn reading-toggle";
  button.addEventListener("click", toggle);
  // Clicking with a pointer should leave the active editor and its caret intact.
  button.addEventListener("mousedown", event => event.preventDefault());
  updateReadingToggle(button, expanded);
  return button;
}

export function updateReadingToggle(button: HTMLButtonElement, expanded: boolean): void {
  const label = expanded ? t("readingMode.updateReadingToggle.label") : t("readingMode.updateReadingToggle.label2");
  if (button.title === label) return;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-expanded", String(expanded));
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("d", expanded ? "M5 5V2H14V11H11 M2 5H11V14H2Z" : "M2 6V2H6 M10 2H14V6 M14 10V14H10 M6 14H2V10");
  svg.append(path);
  button.replaceChildren(svg);
}

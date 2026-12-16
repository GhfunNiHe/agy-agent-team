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
  const label = expanded ? "还原侧栏" : "最大化";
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

import { instantMotion, animateSection, onEnvironmentChange } from "./shared-transition.js";

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const motion = new WeakMap<HTMLElement, Animation>();

function stop(panel: HTMLElement): void {
  motion.get(panel)?.cancel();
  motion.delete(panel);
}

// P2-18: popovers are transient chrome. When motion turns off mid-flight they must
// land in their intended open/closed state, not freeze at the interrupted pose.
const livePopovers = new Map<HTMLElement, () => void>();
let listeningEnvironment = false;

function ensureEnvironmentWatch(): void {
  if (listeningEnvironment) return;
  listeningEnvironment = true;
  onEnvironmentChange(() => {
    if (!instantMotion()) return;
    for (const finish of [...livePopovers.values()]) finish();
  });
}

// Keep the real menu, including its scroll position and native controls. While it
// folds back to its trigger it is already inert; reopening reverses from the live pose.
export function togglePopover(panel: HTMLElement, trigger: HTMLElement, open: boolean): void {
  ensureEnvironmentWatch();
  const last = motion.get(panel);
  if (!open && (panel.hidden || panel.inert)) return;
  const current = last ? getComputedStyle(panel) : null;
  const interrupted = current ? { transform: current.transform, opacity: current.opacity } : null;
  livePopovers.delete(panel);
  stop(panel);
  panel.hidden = false;
  panel.inert = !open;
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    livePopovers.delete(panel);
    const effect = motion.get(panel);
    motion.delete(panel);
    effect?.cancel();
    panel.hidden = !open;
    panel.inert = false;
  };
  if (!panel.animate || instantMotion()) { finish(); return; }
  const anchor = trigger.getBoundingClientRect(), rect = panel.getBoundingClientRect();
  if (!anchor.width || !anchor.height || !rect.width || !rect.height) { finish(); return; }
  const dx = anchor.left - rect.left, dy = anchor.top - rect.top;
  const folded = { transform: `translate3d(${dx}px,${dy}px,0) scale(${anchor.width / rect.width},${anchor.height / rect.height})`, opacity: 0 };
  const rest = { transform: "none", opacity: 1 };
  const effect = panel.animate([interrupted ?? (open ? folded : rest), open ? rest : folded], {
    duration: open ? 220 : 155, easing: open ? EASE : "cubic-bezier(.4,0,.75,.5)",
  });
  motion.set(panel, effect);
  livePopovers.set(panel, finish);
  effect.onfinish = () => { if (motion.get(panel) === effect) finish(); };
  effect.oncancel = () => { if (motion.get(panel) === effect) motion.delete(panel); };
}

// One settled callback per effect: finish and cancel both release the tracking entry.
function track(el: HTMLElement, effect: Animation, after: () => void): void {
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    if (motion.get(el) === effect) motion.delete(el);
    after();
  };
  effect.onfinish = settle;
  effect.oncancel = settle;
}

// The navigation button moves between header positions, the reading surface only fades/slides.
export function swapSurface(from: HTMLElement, start: DOMRect, to: HTMLElement, panel: HTMLElement, backwards: boolean): void {
  if (!to.animate || instantMotion()) return;
  stop(from);
  stop(to);
  const end = to.getBoundingClientRect();
  if (start.width && end.width) {
    const dx = start.left - end.left, dy = start.top - end.top;
    const effect = to.animate([
      { transform: `translate3d(${dx}px,${dy}px,0) scale(.88)`, opacity: .25 },
      { transform: "none", opacity: 1 },
    ], { duration: 280, easing: EASE });
    motion.set(to, effect);
    track(to, effect, () => undefined);
  }
  animateSection(panel, backwards);
}

// FLIP the surviving rows, not the board itself. Resizes, polls, and data streaming never call this.
export function flipLayout(container: HTMLElement, selector: string, change: () => void): void {
  if (!container.animate || instantMotion()) { change(); return; }
  const nodes = [...container.querySelectorAll<HTMLElement>(selector)].slice(0, 36);
  const before = nodes.map(node => node.getBoundingClientRect());
  for (const node of nodes) stop(node);
  change();
  const after = nodes.map(node => node.getBoundingClientRect());
  nodes.forEach((node, i) => {
    const a = before[i]!, b = after[i]!;
    if (!a.width || !b.width || b.bottom < 0 || b.top > window.innerHeight) return;
    const dx = a.left - b.left, dy = a.top - b.top;
    if (Math.abs(dx) + Math.abs(dy) < 1) return;
    const effect = node.animate([
      { translate: `${dx}px ${dy}px`, opacity: .7 }, { translate: "0px 0px", opacity: 1 },
    ], { duration: 260, easing: EASE });
    motion.set(node, effect);
    track(node, effect, () => undefined);
  });
}

// A transient track may be rebuilt by a draft guard. Move only the highlight, never
// the text or input; the button retains its native pressed state even without WAAPI.
export function glideChoice(trackEl: HTMLElement, previous?: DOMRect): void {
  const button = trackEl.querySelector<HTMLElement>(`button[aria-pressed="true"]`);
  if (!button?.animate || !previous?.width || instantMotion()) return;
  const end = button.getBoundingClientRect();
  if (!end.width || Math.abs(previous.left - end.left) + Math.abs(previous.top - end.top) < 1) return;
  trackEl.querySelector(".choice-glide")?.remove();
  const lens = document.createElement("span");
  lens.className = "lg-pill-indicator choice-glide";
  lens.setAttribute("aria-hidden", "true");
  button.append(lens);
  const slide = lens.animate([
    { transform: `translate3d(${previous.left - end.left}px, ${previous.top - end.top}px, 0) scaleX(${previous.width / end.width})`, opacity: .8 },
    { transform: "none", opacity: 0 },
  ], { duration: 230, easing: EASE });
  slide.oncancel = slide.onfinish = () => lens.remove();
}

export function previewFrom(thumb: HTMLElement, preview: HTMLElement): void {
  if (!preview.animate || instantMotion()) return;
  stop(preview);
  const source = thumb.getBoundingClientRect(), target = preview.getBoundingClientRect();
  if (!source.width || !target.width || target.bottom < 0 || target.top > window.innerHeight) return;
  const dx = source.left + source.width / 2 - target.left - target.width / 2;
  const dy = source.top + source.height / 2 - target.top - target.height / 2;
  const slide = preview.animate([
    { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${source.width / target.width})`, opacity: .45 },
    { transform: "none", opacity: 1 },
  ], { duration: 260, easing: EASE });
  motion.set(preview, slide);
  track(preview, slide, () => undefined);
}

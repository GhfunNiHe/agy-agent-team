import type { ViewContext } from "./view-context.js";

// One active detail per document. Geometry is measured only at the two edges of a transition.
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const DURATION_OPEN = 400, DURATION_CLOSE = 340;
const DURATION_CONTENT = 180;
const REST = "translate3d(0, 0, 0) scale(1, 1)";

export function instantMotion(): boolean {
  return !document.documentElement || document.documentElement.dataset.surface === "solid-minimal"
    || document.documentElement.dataset.navigation === "keyboard"
    || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    || window.devicePixelRatio >= 4 || (window.visualViewport?.scale ?? 1) >= 4;
}

function invertTransform(from: DOMRect, to: DOMRect, stretchY = true): string {
  const dx = from.left - to.left, dy = from.top - to.top;
  const sx = from.width / Math.max(1, to.width), sy = from.height / Math.max(1, to.height);
  return `translate3d(${dx}px, ${dy}px, 0) ` + (stretchY ? `scale(${sx}, ${sy})` : `scaleX(${sx})`);
}

interface Detail {
  shell: HTMLElement; inner: HTMLElement; scrim: HTMLElement; source: HTMLElement | null;
  animations: Animation[]; timers: number[]; closing: boolean; isAnimating: boolean;
  /** Completion callbacks retained while a close is in flight so an environment settle can still finish it. */
  done: (() => void) | null;
}
let active: Detail | undefined;

// Section/pill/flip effects live outside the drawer. They share one settlement path so a
// reduced-motion switch, a hidden tab or a keyboard hand-off can never leave a frozen pose.
const liveEffects = new Set<Animation>();
type EnvironmentListener = () => void;
const environmentListeners = new Set<EnvironmentListener>();
let watching = false;

function stopEffects(): void {
  for (const effect of [...liveEffects]) effect.cancel();
  liveEffects.clear();
}

function settle(force = false): void {
  const detail = active;
  if (detail) {
    if (detail.closing) {
      const done = detail.done;
      detail.done = null;
      resetSharedTransition();
      done?.();
    } else if (detail.isAnimating || detail.animations.length || force) {
      stop(detail);
      detail.source?.classList.toggle("is-morph-source", false);
      detail.shell.classList.toggle("is-animating", false);
      detail.shell.classList.toggle("is-expanded", true);
      detail.isAnimating = false;
    }
  }
  stopEffects();
}

/** Reach the intended final state now: an opening detail stays open, a closing one finishes. */
export function settleSharedTransition(): void {
  settle(true);
}

/** Called by the glass engine and the motion preference listeners. Idempotent. */
export function reportEnvironmentChange(): void {
  if (instantMotion()) settle(false);
  for (const listener of [...environmentListeners]) listener();
}

/** Register a non-drawer animation (menus) that must settle with the rest of the chrome. */
export function onEnvironmentChange(listener: EnvironmentListener): () => void {
  environmentListeners.add(listener);
  watchEnvironment();
  return () => environmentListeners.delete(listener);
}

function onKeyDown(): void {
  if (document.documentElement.dataset.navigation === "keyboard") settle(false);
}

function onVisibility(): void {
  // A hidden tab freezes WAAPI; resume at the intended end state instead of a mid pose.
  if (document.hidden) settle(true);
  else reportEnvironmentChange();
}

function watchEnvironment(): void {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", reportEnvironmentChange);
  // Minimal DOM stand-ins used by other view tests only expose elements; never
  // assume the full event surface is present.
  if (typeof window.addEventListener === "function") window.addEventListener("resize", reportEnvironmentChange, { passive: true });
  if (typeof window.visualViewport?.addEventListener === "function") {
    window.visualViewport.addEventListener("resize", reportEnvironmentChange, { passive: true });
    window.visualViewport.addEventListener("scroll", reportEnvironmentChange, { passive: true });
  }
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("keydown", onKeyDown, true);
  }
}

// Reserve the reading column only on wide boards. The same shell survives breakpoint changes.
export function alignSidebar(ctx: ViewContext, shell: HTMLElement, open: boolean): void {
  const { app, scrim } = ctx.elements;
  const expanded = open && Boolean(ctx.state?.readingExpanded);
  const overlay = open && (expanded || app.dataset.width !== "wide");
  shell.classList.toggle("is-reading-expanded", expanded);
  // Regular Glass on large panels. Never allocate a full-screen displacement map.
  if (expanded) ctx.state.liquidGlass?.detachRefraction(shell);
  else ctx.state?.liquidGlass?.attachRefraction(shell);
  app.classList.toggle("reading-locked", expanded);
  app.classList.toggle("has-drawer", open && !overlay);
  app.inert = overlay;
  scrim.hidden = !overlay;
  scrim.classList.toggle("is-open", overlay);
  shell.setAttribute("role", overlay ? "dialog" : "complementary");
  if (overlay) shell.setAttribute("aria-modal", "true");
  else shell.removeAttribute("aria-modal");
  if (active?.shell === shell && !active.closing) {
    active.source?.classList.toggle("is-morph-source", overlay && active.isAnimating);
  }
}

/** FLIP the existing shell between its dock and reading bounds, retaining the editor DOM. */
export function resizeReadingPanel(ctx: ViewContext, expanded: boolean, render: () => void): void {
  const detail = active;
  if (!detail || detail.closing || ctx.state.readingExpanded === expanded) return;
  const { shell, source } = detail;
  const from = !instantMotion() && typeof shell.animate === "function" ? shell.getBoundingClientRect() : null;
  stop(detail);
  source?.classList.toggle("is-morph-source", false);
  ctx.state.readingExpanded = expanded;
  alignSidebar(ctx, shell, true);
  render();
  if (!from?.width || !from.height || active !== detail || detail.closing) return;
  const to = shell.getBoundingClientRect();
  if (!to.width || !to.height) return;
  detail.isAnimating = true;
  shell.classList.add("is-animating");
  const duration = 260;
  detail.animations.push(shell.animate([
    { transform: invertTransform(from, to) }, { transform: REST },
  ], { duration, easing: EASING }));
  detail.timers.push(window.setTimeout(() => stop(detail), duration));
}

function stop(detail: Detail): void {
  for (const animation of detail.animations.splice(0)) animation.cancel();
  for (const id of detail.timers.splice(0)) window.clearTimeout(id);
  detail.isAnimating = false;
  detail.shell.classList.toggle("is-animating", false);
}

export function resetSharedTransition(): void {
  if (!active) return;
  const { shell, scrim, source } = active;
  stop(active);
  active.done = null;
  source?.classList.toggle("is-morph-source", false);
  shell.classList.toggle("is-expanded", false);
  shell.classList.toggle("is-closing", false);
  scrim.classList.toggle("morph-scrim", false);
  shell.hidden = scrim.hidden = true;
  active = undefined;
}

interface VisiblePose { transform: string; opacity: string; content: string; shade: string; duration: number }

function startOpening(detail: Detail, pose?: VisiblePose, origin?: DOMRect): void {
  const { shell, inner, scrim, source } = detail;
  if (!source?.isConnected || !shell.animate || instantMotion()) { stop(detail); return; }
  const to = shell.getBoundingClientRect();
  if (!to.width || !to.height) { stop(detail); return; }
  if (!scrim.hidden) source.classList.add("is-morph-source");
  detail.isAnimating = true;
  shell.classList.add("is-animating");
  if (pose) {
    // Continue from the visible pose instead of jumping to a fresh inverted frame.
    detail.animations.push(
      shell.animate([
        { transform: pose.transform === "none" ? REST : pose.transform, opacity: Number(pose.opacity) },
        { transform: REST, opacity: 1 },
      ], { duration: Math.max(1, pose.duration), easing: EASING, fill: "forwards" }),
      inner.animate({ opacity: [Number(pose.content), 1] }, { duration: Math.min(pose.duration, DURATION_CONTENT), easing: EASING }),
    );
    if (!scrim.hidden) detail.animations.push(scrim.animate({ opacity: [Number(pose.shade) || 0, 1] }, { duration: Math.min(220, pose.duration), easing: EASING, fill: "forwards" }));
    detail.timers.push(window.setTimeout(() => { stop(detail); source.classList.toggle("is-morph-source", false); }, Math.max(1, pose.duration)));
    return;
  }
  // WAAPI commits the inverted frame without a forced layout between style writes.
  const from = origin ?? source.getBoundingClientRect();
  if (!from.width || !from.height) { detail.isAnimating = false; shell.classList.toggle("is-animating", false); return; }
  detail.animations.push(
    shell.animate([{ transform: invertTransform(from, to) }, { transform: REST }], { duration: DURATION_OPEN, easing: EASING }),
    inner.animate({ opacity: [0, 1] }, { duration: 220, delay: 110, fill: "backwards" }),
  );
  if (!scrim.hidden) detail.animations.push(scrim.animate({ opacity: [0, 1] }, { duration: 320, easing: EASING }));
  detail.timers.push(window.setTimeout(() => { stop(detail); source.classList.toggle("is-morph-source", false); }, DURATION_OPEN));
}

function remainingTime(detail: Detail, fallback: number): number {
  const animation = detail.animations[0];
  if (!animation?.effect) return fallback;
  try {
    const timing = animation.effect.getComputedTiming();
    const played = Number(animation.currentTime ?? 0);
    return typeof timing.endTime === "number" ? Math.max(0, timing.endTime - played) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * P2-17: the same shell is re-pointed at another card while the first transition is
 * still visible. Keep the geometry the reader can currently see and continue to the
 * new intent instead of resetting to a fresh inverted frame.
 */
function redirectSharedTransition(ctx: ViewContext, shell: HTMLElement, inner: HTMLElement, source: HTMLElement | null): void {
  const detail = active;
  if (!detail) return;
  const { scrim } = ctx.elements;
  const wasAnimating = detail.isAnimating;
  const wasClosing = detail.closing;
  const duration = wasAnimating ? Math.max(remainingTime(detail, DURATION_OPEN), 120) : DURATION_CONTENT;
  const pose = wasAnimating ? {
    transform: getComputedStyle(shell).transform,
    opacity: getComputedStyle(shell).opacity,
    content: getComputedStyle(detail.inner).opacity,
    shade: getComputedStyle(scrim).opacity,
    duration,
  } : undefined;
  stop(detail);
  detail.source?.classList.toggle("is-morph-source", false);
  detail.done = null;
  detail.source = source;
  detail.inner = inner;
  detail.scrim = scrim;
  detail.closing = false;
  shell.hidden = false;
  shell.classList.remove("is-closing");
  shell.classList.add("is-expanded");
  scrim.classList.add("morph-scrim");
  alignSidebar(ctx, shell, true);
  if (!wasAnimating) {
    // Resting content swap uses the same 180 ms panel transition as a section change.
    if (inner.animate && !instantMotion()) {
      detail.animations.push(inner.animate({ opacity: [0, 1] }, { duration: DURATION_CONTENT, easing: EASING }));
      detail.timers.push(window.setTimeout(() => stop(detail), DURATION_CONTENT + 10));
    }
    return;
  }
  if (!source?.isConnected) return;
  startOpening(detail, pose);
  if (wasClosing) scrim.classList.toggle("is-open", !scrim.hidden);
}

export function openSharedTransition(ctx: ViewContext, shell: HTMLElement, inner: HTMLElement, source: HTMLElement | null): void {
  watchEnvironment();
  if (active?.shell === shell) {
    if (active.source === source && !active.closing) return;
    redirectSharedTransition(ctx, shell, inner, source);
    return;
  }
  resetSharedTransition();
  const { scrim } = ctx.elements;
  // Before docking changes the board column count, measure the origin card.
  const from = source?.getBoundingClientRect();
  const detail: Detail = {
    shell, inner, scrim, source, closing: false, isAnimating: false,
    animations: [], timers: [], done: null,
  };
  active = detail;
  scrim.classList.add("morph-scrim");
  shell.hidden = false;
  alignSidebar(ctx, shell, true);
  shell.classList.add("is-expanded");
  if (ctx.state?.readingExpanded || !source || !from?.width || !from.height || !shell.animate || instantMotion()) return;
  startOpening(detail, undefined, from);
}

function finishClose(detail: Detail, done: () => void): void {
  detail.done = null;
  resetSharedTransition();
  done();
}

export function closeSharedTransition(done: () => void, undock: () => void): void {
  const detail = active;
  if (!detail) { done(); return; }
  if (detail.closing) return;
  const { shell, inner, scrim, source } = detail;
  if (!source?.isConnected || !shell.animate || instantMotion()) { finishClose(detail, done); return; }
  detail.done = done;
  // Freeze the current pose first. Measure the destination relative to the
  // untransformed shell: an interrupted opening is already scaled and translated.
  const pose = detail.isAnimating ? getComputedStyle(shell).transform : REST;
  const shine = getComputedStyle(shell).opacity;
  const alpha = getComputedStyle(inner).opacity, shade = getComputedStyle(scrim).opacity;
  stop(detail);
  if (scrim.hidden) undock();
  const back = source.getBoundingClientRect();
  const target = shell.getBoundingClientRect();
  if (!back.width || !back.height) { finishClose(detail, done); return; }
  detail.closing = detail.isAnimating = true;
  shell.classList.toggle("is-expanded", false);
  shell.classList.add("is-closing", "is-animating");
  detail.animations.push(
    shell.animate([{ transform: pose, opacity: shine }, { transform: invertTransform(back, target), opacity: 0.2 }],
      { duration: DURATION_CLOSE, easing: EASING, fill: "forwards" }),
    inner.animate({ opacity: [alpha, "0"] }, { duration: 90, fill: "forwards" }),
  );
  if (!scrim.hidden) detail.animations.push(scrim.animate({ opacity: [shade, "0"] }, { duration: 320, fill: "forwards" }));
  detail.timers.push(
    window.setTimeout(() => source.classList.toggle("is-morph-source", false), DURATION_CLOSE - 90),
    window.setTimeout(() => finishClose(detail, done), DURATION_CLOSE + 10),
  );
}

const effects = new WeakMap<HTMLElement, Animation>();
function move(el: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions): void {
  effects.get(el)?.cancel();
  const animation = el.animate(frames, options);
  effects.set(el, animation);
  liveEffects.add(animation);
  const forget = () => {
    if (effects.get(el) === animation) effects.delete(el);
    liveEffects.delete(animation);
  };
  animation.onfinish = forget;
  animation.oncancel = forget;
}

// Section changes are user-driven only, never part of a snapshot repaint.
export function animateSection(panel: HTMLElement, backwards: boolean): void {
  if (!panel.animate || panel.hidden || instantMotion()) return;
  const current = effects.has(panel) ? getComputedStyle(panel) : null;
  move(panel, [
    { opacity: current?.opacity ?? 0, transform: current?.transform ?? `translate3d(${backwards ? -8 : 8}px, 0, 0)` },
    { opacity: 1, transform: "none" },
  ], { duration: 180, easing: EASING });
}

export function syncFilterPill(pill: HTMLElement, button: HTMLElement, immediate: boolean): void {
  const { offsetWidth: w, offsetHeight: h, offsetLeft: x, offsetTop: y } = button;
  if (!w || !h) return;
  const transform = `translate3d(${x}px, ${y}px, 0)`;
  const key = [w, h, x, y].join(":");
  if (pill.dataset.position === key) return;
  const from = !immediate && pill.dataset.position && typeof pill.animate === "function" && !instantMotion() ? pill.getBoundingClientRect() : null;
  effects.get(pill)?.cancel();
  pill.dataset.position = key;
  // Width/height are set once. Emulate width interpolation with an inverse scale.
  Object.assign(pill.style, { width: `${w}px`, height: `${h}px`, transform });
  if (from?.width) {
    const to = pill.getBoundingClientRect();
    move(pill, [{ transform: `${transform} ${invertTransform(from, to)}` }, { transform }],
      { duration: 340, easing: "cubic-bezier(0.22, 1.24, 0.36, 1)" });
  }
}

export function animateKanbanFlip(board: HTMLElement, repaint: () => void): void {
  const columns = () => [...board.querySelectorAll<HTMLElement>(".kanban-col[data-col-key]")];
  const previous = columns();
  if (instantMotion()) {
    for (const col of previous) effects.get(col)?.cancel();
    repaint();
    return;
  }
  const rects = new Map(previous.map(col => [col.dataset.colKey, col.getBoundingClientRect()]));
  for (const col of previous) effects.get(col)?.cancel();
  repaint();
  const next = columns().map(col => ({ col, to: col.getBoundingClientRect() }));
  let entering = 0;
  for (const { col, to } of next) {
    const from = rects.get(col.dataset.colKey);
    if (!to.width) continue;
    if (from?.width) {
      move(col, [{ transform: invertTransform(from, to, false) }, { transform: "none" }], { duration: 360, easing: EASING });
    } else {
      move(col, [{ opacity: 0, transform: "translate3d(0, 10px, 0) scale(0.985)" }, { opacity: 1, transform: "none" }],
        { duration: 320, delay: entering++ * 45, easing: EASING, fill: "backwards" });
    }
  }
}

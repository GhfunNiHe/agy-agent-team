import { Script } from "node:vm";
import { resolve } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

// P2-17/P2-18/P2-12/P1-03/P1-07 regressions: the real drawer motion, review and retry
// state modules bundled for a browser-less environment. The shell double below models
// only the DOM surface shared-transition.ts touches (rects, computed style, WAAPI and
// the window/document signals), so the tests exercise the actual branching logic.

type Rect = { left: number; top: number; width: number; height: number };

class FakeAnimation {
  cancelled = false;
  currentTime = 0;
  onfinish: (() => void) | null = null;
  oncancel: (() => void) | null = null;
  readonly effect: { getComputedTiming(): { endTime: number } };
  constructor(readonly frames: unknown[], readonly options: Record<string, unknown>) {
    this.effect = {
      getComputedTiming: () => ({ endTime: Number(options.delay ?? 0) + Number(options.duration ?? 0) }),
    };
  }
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.oncancel?.();
  }
  finish(): void {
    if (!this.cancelled) this.onfinish?.();
  }
}

class FakeClassList {
  private readonly names = new Set<string>();
  add(...names: string[]): void { for (const name of names) this.names.add(name); }
  remove(...names: string[]): void { for (const name of names) this.names.delete(name); }
  toggle(name: string, force?: boolean): void {
    const on = force === undefined ? !this.names.has(name) : force;
    if (on) this.names.add(name); else this.names.delete(name);
  }
  contains(name: string): boolean { return this.names.has(name); }
}

class FakeStyle {
  transform: string | undefined;
  opacity: string | number | undefined;
  width: string | undefined;
  height: string | undefined;
  setProperty(name: string, value: string): void { (this as unknown as Record<string, string>)[name] = value; }
}

class FakeEl {
  readonly dataset: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  readonly attributes = new Map<string, string>();
  readonly children: FakeEl[] = [];
  readonly anims: FakeAnimation[] = [];
  className = "";
  textContent = "";
  hidden = false;
  inert = false;
  isConnected = true;
  rect: Rect = { left: 0, top: 0, width: 0, height: 0 };
  offsetWidth = 0;
  offsetHeight = 0;
  offsetLeft = 0;
  offsetTop = 0;
  constructor(readonly tag = "div") {}
  animate(frames: unknown[], options: Record<string, unknown>): FakeAnimation {
    const animation = new FakeAnimation(frames, options);
    this.anims.push(animation);
    return animation;
  }
  getBoundingClientRect(): Rect { return this.rect; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  append(...nodes: FakeEl[]): void { this.children.push(...nodes); }
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelectorAll(selector: string): FakeEl[] {
    if (selector !== ".kanban-col[data-col-key]") return [];
    return this.children.filter((child) => child.className.split(" ").includes("kanban-col") && child.dataset.colKey);
  }
}

type FakeDoc = {
  documentElement: FakeEl;
  body: FakeEl;
  hidden: boolean;
  addEventListener(name: string, listener: (event?: unknown) => void, capture?: boolean): void;
  removeEventListener(name: string, listener: (event?: unknown) => void): void;
  dispatch(name: string, event?: unknown): void;
};

function invert(from: Rect, to: Rect, stretchY = true): string {
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const sx = from.width / Math.max(1, to.width);
  const sy = from.height / Math.max(1, to.height);
  return "translate3d(" + String(dx) + "px, " + String(dy) + "px, 0) "
    + (stretchY ? "scale(" + String(sx) + ", " + String(sy) + ")" : "scaleX(" + String(sx) + ")");
}

type TimerEntry = { fn: () => void; ms: number };
type Harness = {
  api: PanelsApi;
  doc: FakeDoc;
  win: {
    matchMedia: (query: string) => { matches: boolean; addEventListener(): void };
    devicePixelRatio: number;
    visualViewport: { scale: number; addEventListener(): void };
  };
  mq: { matches: boolean };
  timers: Map<number, TimerEntry>;
  runTimers(): void;
};

function makeHarness(): Harness {
  class FakeDocument implements FakeDoc {
    readonly documentElement = new FakeEl("html");
    readonly body = new FakeEl("body");
    hidden = false;
    private readonly handlers = new Map<string, Array<(event?: unknown) => void>>();
    addEventListener(name: string, listener: (event?: unknown) => void): void {
      const list = this.handlers.get(name) ?? [];
      list.push(listener);
      this.handlers.set(name, list);
    }
    removeEventListener(name: string, listener: (event?: unknown) => void): void {
      this.handlers.set(name, (this.handlers.get(name) ?? []).filter((item) => item !== listener));
    }
    dispatch(name: string, event?: unknown): void { for (const listener of this.handlers.get(name) ?? []) listener(event); }
  }
  const doc = new FakeDocument();
  const mq = { matches: false };
  const timers = new Map<number, TimerEntry>();
  let nextTimer = 1;
  const win = {
    matchMedia: () => ({ matches: mq.matches, addEventListener: () => undefined }),
    devicePixelRatio: 1,
    visualViewport: { scale: 1, addEventListener: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (fn: () => void, ms: number) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  const api = new Script(bundleCode + "\nPanelsUi;").runInNewContext({
    document: doc,
    window: win,
    getComputedStyle: (el: FakeEl) => ({
      transform: el.style.transform ?? "none",
      opacity: String(el.style.opacity ?? "1"),
    }),
    Math,
    Number,
    String,
    JSON,
  }) as PanelsApi;
  return {
    api, doc, win, mq, timers,
    runTimers() {
      const pending = [...timers.values()].sort((a, b) => a.ms - b.ms);
      timers.clear();
      for (const entry of pending) entry.fn();
    },
  };
}

function scene(): { ctx: { elements: { app: FakeEl; scrim: FakeEl } }; shell: FakeEl; inner: FakeEl; source: FakeEl } {
  const app = new FakeEl("main");
  const scrim = new FakeEl("div");
  scrim.hidden = true;
  const shell = new FakeEl("aside");
  shell.hidden = true;
  shell.rect = { left: 100, top: 50, width: 600, height: 400 };
  const inner = new FakeEl("div");
  const source = new FakeEl("article");
  source.rect = { left: 0, top: 0, width: 200, height: 120 };
  return { ctx: { elements: { app, scrim } }, shell, inner, source };
}

type TargetLike = {
  boardId: string; memberId: string; taskId: string; revision: number;
  owner: string | null; strategy: "squash" | "merge";
  worktreeHead: string | null; confirmationId: string | null;
};
interface AuthorShape { title: string; text: string; caveat: string | null }
interface VerdictShape { title: string; text: string; badge: string; meta: string; legacy: boolean }
interface ReviewRowShape { title: string; detail: string }
interface VerifyShape { title: string; lines: string[] }
interface PickShape { taskId: string | null; changed: boolean }
type PanelsApi = {
  RETRY_SECTION_TITLE: string;
  instantMotion(): boolean;
  settleSharedTransition(): void;
  reportEnvironmentChange(): void;
  onEnvironmentChange(listener: () => void): () => void;
  alignSidebar(ctx: unknown, shell: FakeEl, open: boolean): void;
  resetSharedTransition(): void;
  openSharedTransition(ctx: unknown, shell: FakeEl, inner: FakeEl, source: FakeEl | null): void;
  closeSharedTransition(done: () => void, undock: () => void): void;
  animateSection(panel: FakeEl, backwards: boolean): void;
  syncFilterPill(pill: FakeEl, button: FakeEl, immediate: boolean): void;
  verdictLabel(verdict?: string): string;
  isLegacyVerdictOutput(task: Record<string, unknown>): boolean;
  authorOutput(task: Record<string, unknown>): AuthorShape | null;
  verdictView(task: Record<string, unknown>): VerdictShape | null;
  reviewRows(task: Record<string, unknown>): ReviewRowShape[];
  verifyEvidence(task: Record<string, unknown>): VerifyShape | null;
  acceptanceLabel(task: Record<string, unknown>): string | null;
  retrySwitchNotice(alias: string): string;
  retryButtonLabel(): string;
  retryAcceptedMessage(alias: string, taskId: string, newMemberId?: string | null, previousOwnerStopped?: boolean | null): string;
  retryRejectedMessage(reason?: string | null): string;
  retryRequestArgs(task: { id: string; revision: number; owner: string | null }, selection: { modelAlias: string; contextMode: "fresh" | "fork"; hint?: string }): Record<string, unknown>;
  retryReplyApplies(request: { token: string; boardId: string; taskId: string }, current: { token: string | null; boardId: string | null; selectedTaskId: string | null }): boolean;
  retryUnavailableNote(): string;
  detailSignature(key: string, entity: unknown, extras: readonly unknown[]): string;
  detailNeedsRender(previousKey: string, key: string, previousSignature: string, signature: string, force?: boolean): boolean;
  diffCacheKey(task: { id: string; revision: number }, fallback?: boolean, scope?: { workspaceRoot?: string | null; boardId?: string | null; generation?: number }): string;
  diffResultApplies(requestedKey: string, currentKey: string | null | undefined): boolean;
  worktreeTarget(boardId: string, memberId: string, task: { id: string; revision: number; owner: string | null }, strategy: "squash" | "merge", check?: { worktreeHead?: string | null; confirmationId?: string | null; expiresAt?: string | null }): TargetLike;
  targetKey(target: TargetLike): string;
  confirmationIssue(armed: TargetLike | null, current: TargetLike, expiresAt: string | null, now?: number): string | null;
  pickWorktreeSelection(tasks: ReadonlyArray<{ id: string; revision: number; owner: string | null }>, preferred: string | null): PickShape;
  nextOperation(lastId: number, kind: "check" | "merge", key: string): { id: number; kind: string; key: string };
  operationApplies(stamp: { id: number; kind: string; key: string }, currentId: number, currentKey: string): boolean;
};

let bundleCode = "";
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: [
        'export * from "./shared-transition.ts";',
        'export * from "./review-sections.ts";',
        'export * from "./retry-copy.ts";',
        'export * from "./detail-refresh.ts";',
        'export * from "./worktree-intent.ts";',
      ].join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "PanelsUi", format: "iife", write: false,
  });
  bundleCode = outputFiles[0]!.text;
});

function animOf(element: FakeEl, index = 0): FakeAnimation {
  const animation = element.anims[index];
  if (!animation) throw new Error("missing animation " + String(index));
  return animation;
}
function frameAt(animation: FakeAnimation, index: number): Record<string, unknown> {
  return animation.frames[index] as Record<string, unknown>;
}
function openOnce() {
  const harness = makeHarness();
  const parts = scene();
  harness.api.openSharedTransition(parts.ctx, parts.shell, parts.inner, parts.source);
  return { h: harness, doc: harness.doc, ctx: parts.ctx, shell: parts.shell, inner: parts.inner, source: parts.source, scrim: parts.ctx.elements.scrim };
}

describe("P2-17 shared drawer transition", () => {
  it("opens from the source card geometry with the shared 400 ms easing", () => {
    const { shell, inner, source, scrim } = openOnce();
    expect(shell.hidden).toBe(false);
    expect(shell.classList.contains("is-expanded")).toBe(true);
    expect(shell.anims).toHaveLength(1);
    const opening = animOf(shell);
    expect(opening.options).toMatchObject({ duration: 400, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    expect(frameAt(opening, 0)["transform"]).toBe(invert(source.rect, shell.rect));
    expect(frameAt(opening, 1)["transform"]).toBe("translate3d(0, 0, 0) scale(1, 1)");
    // Preserve the original two-layer choreography, also measured by the Edge smoke.
    expect(animOf(inner).options).toMatchObject({ duration: 220, delay: 110, fill: "backwards" });
    expect(scrim.hidden).toBe(false);
    expect(animOf(scrim).options).toMatchObject({ duration: 320 });
    expect(source.classList.contains("is-morph-source")).toBe(true);
    expect(shell.getAttribute("role")).toBe("dialog");
    expect(shell.getAttribute("aria-modal")).toBe("true");
  });

  it("does not restart an opening transition for the same source", () => {
    const { h, ctx, shell, inner, source, scrim } = openOnce();
    const shellAnims = shell.anims.length;
    const innerAnims = inner.anims.length;
    const scrimAnims = scrim.anims.length;
    h.api.openSharedTransition(ctx, shell, inner, source);
    expect(shell.anims.length).toBe(shellAnims);
    expect(inner.anims.length).toBe(innerAnims);
    expect(scrim.anims.length).toBe(scrimAnims);
    expect(h.timers.size).toBe(1);
  });

  it("redirects mid-flight from the visible pose and never replays the inverted first frame", () => {
    const { h, ctx, shell, inner, source, scrim } = openOnce();
    shell.style.transform = "translate3d(12px, 8px, 0) scale(0.9, 0.85)";
    shell.style.opacity = "0.6";
    inner.style.opacity = "0.125";
    scrim.style.opacity = "0.4";
    const first = animOf(shell);
    first.currentTime = 100;
    const next = new FakeEl("article");
    next.rect = { left: 10, top: 20, width: 300, height: 180 };
    h.api.openSharedTransition(ctx, shell, inner, next);
    expect(shell.anims).toHaveLength(2);
    const redirected = animOf(shell, 1);
    expect(redirected.options).toMatchObject({ duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    expect(frameAt(redirected, 0)["transform"]).toBe("translate3d(12px, 8px, 0) scale(0.9, 0.85)");
    expect(frameAt(redirected, 0)["opacity"]).toBe(0.6);
    expect(frameAt(redirected, 1)["transform"]).toBe("translate3d(0, 0, 0) scale(1, 1)");
    expect(animOf(inner, 1).options).toMatchObject({ duration: 180 });
    expect(animOf(inner, 1).frames).toEqual({ opacity: [0.125, 1] });
    expect(animOf(scrim, 1).options).toMatchObject({ duration: 220 });
    expect(source.classList.contains("is-morph-source")).toBe(false);
    expect(next.classList.contains("is-morph-source")).toBe(true);
  });

  it("keeps the close callback alive and restarts from the visible pose when another card opens mid-close", () => {
    const { h, ctx, shell, inner, source } = openOnce();
    shell.style.transform = "translate3d(20px, 10px, 0) scale(0.95, 0.95)";
    shell.style.opacity = "0.7";
    let done = 0;
    const undock = () => undefined;
    h.api.closeSharedTransition(() => { done += 1; }, undock);
    expect(shell.classList.contains("is-closing")).toBe(true);
    expect(animOf(shell, 1).options).toMatchObject({ duration: 340 });
    expect(frameAt(animOf(shell, 1), 0)["transform"]).toBe("translate3d(20px, 10px, 0) scale(0.95, 0.95)");
    expect(frameAt(animOf(shell, 1), 0)["opacity"]).toBe("0.7");
    const other = new FakeEl("article");
    other.rect = { left: 40, top: 30, width: 180, height: 100 };
    h.api.openSharedTransition(ctx, shell, inner, other);
    expect(done).toBe(0);
    expect(shell.classList.contains("is-closing")).toBe(false);
    expect(shell.classList.contains("is-expanded")).toBe(true);
    const redirected = animOf(shell, 2);
    expect(redirected.options).toMatchObject({ duration: 340 });
    expect(frameAt(redirected, 0)["transform"]).toBe("translate3d(20px, 10px, 0) scale(0.95, 0.95)");
    expect(h.timers.size).toBe(1);
    expect(source.classList.contains("is-morph-source")).toBe(false);
    expect(other.classList.contains("is-morph-source")).toBe(true);
  });

  it("settles a closing transition once when the environment changes", () => {
    const { h, shell } = openOnce();
    let done = 0;
    h.api.closeSharedTransition(() => { done += 1; }, () => undefined);
    h.mq.matches = true;
    h.api.reportEnvironmentChange();
    expect(done).toBe(1);
    expect(shell.hidden).toBe(true);
    h.api.reportEnvironmentChange();
    expect(done).toBe(1);
  });

  it("settles an opening transition to its open end state", () => {
    const { h, shell, source } = openOnce();
    expect(shell.classList.contains("is-animating")).toBe(true);
    h.api.settleSharedTransition();
    expect(shell.classList.contains("is-animating")).toBe(false);
    expect(shell.classList.contains("is-expanded")).toBe(true);
    expect(shell.hidden).toBe(false);
    expect(animOf(shell).cancelled).toBe(true);
    expect(source.classList.contains("is-morph-source")).toBe(false);
  });

  it("skips motion when reduce-motion is active but still docks the drawer", () => {
    const h = makeHarness();
    h.mq.matches = true;
    const parts = scene();
    expect(h.api.instantMotion()).toBe(true);
    h.api.openSharedTransition(parts.ctx, parts.shell, parts.inner, parts.source);
    expect(parts.shell.anims).toHaveLength(0);
    expect(parts.inner.anims).toHaveLength(0);
    expect(parts.shell.hidden).toBe(false);
    expect(parts.shell.classList.contains("is-expanded")).toBe(true);
    let done = 0;
    h.api.closeSharedTransition(() => { done += 1; }, () => undefined);
    expect(done).toBe(1);
    expect(parts.shell.hidden).toBe(true);
  });

  it("finishes the close exactly once after its timers", () => {
    const { h, shell } = openOnce();
    let done = 0;
    h.api.closeSharedTransition(() => { done += 1; }, () => undefined);
    expect(done).toBe(0);
    h.runTimers();
    expect(done).toBe(1);
    expect(shell.hidden).toBe(true);
    h.runTimers();
    expect(done).toBe(1);
  });

  it("settles an open drawer when the tab becomes hidden", () => {
    const { doc, shell } = openOnce();
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    expect(shell.classList.contains("is-animating")).toBe(false);
    expect(shell.classList.contains("is-expanded")).toBe(true);
    expect(shell.hidden).toBe(false);
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    expect(shell.classList.contains("is-expanded")).toBe(true);
  });

  it("keeps drawer layout and ARIA in sync with the width breakpoint", () => {
    const h = makeHarness();
    const parts = scene();
    const { app, scrim } = parts.ctx.elements;
    app.dataset.width = "wide";
    h.api.alignSidebar(parts.ctx, parts.shell, true);
    expect(app.classList.contains("has-drawer")).toBe(true);
    expect(scrim.hidden).toBe(true);
    expect(app.inert).toBe(false);
    expect(parts.shell.getAttribute("role")).toBe("complementary");
    expect(parts.shell.getAttribute("aria-modal")).toBeNull();
    app.dataset.width = "narrow";
    h.api.alignSidebar(parts.ctx, parts.shell, true);
    expect(app.classList.contains("has-drawer")).toBe(false);
    expect(scrim.hidden).toBe(false);
    expect(app.inert).toBe(true);
    expect(parts.shell.getAttribute("role")).toBe("dialog");
    expect(parts.shell.getAttribute("aria-modal")).toBe("true");
    h.api.alignSidebar(parts.ctx, parts.shell, false);
    expect(app.classList.contains("has-drawer")).toBe(false);
    expect(scrim.hidden).toBe(true);
    expect(app.inert).toBe(false);
    expect(parts.shell.getAttribute("aria-modal")).toBeNull();
  });

  it("reports environment changes to registered listeners only once each", () => {
    const h = makeHarness();
    const seen: number[] = [];
    const off = h.api.onEnvironmentChange(() => { seen.push(1); });
    h.api.reportEnvironmentChange();
    expect(seen).toHaveLength(1);
    off();
    h.api.reportEnvironmentChange();
    expect(seen).toHaveLength(1);
  });
});

describe("P2-18 section and filter-pill motion", () => {
  it("animates a section change over 180 ms and respects direction", () => {
    const h = makeHarness();
    const panel = new FakeEl("div");
    h.api.animateSection(panel, false);
    expect(panel.anims).toHaveLength(1);
    expect(animOf(panel).options).toMatchObject({ duration: 180 });
    expect(frameAt(animOf(panel), 0)["opacity"]).toBe(0);
    expect(frameAt(animOf(panel), 0)["transform"]).toBe("translate3d(8px, 0, 0)");
    expect(frameAt(animOf(panel), 1)["transform"]).toBe("none");
    const back = new FakeEl("div");
    h.api.animateSection(back, true);
    expect(frameAt(animOf(back), 0)["transform"]).toBe("translate3d(-8px, 0, 0)");
  });

  it("carries the live pose into a repeated section change and never animates a hidden panel", () => {
    const h = makeHarness();
    const panel = new FakeEl("div");
    h.api.animateSection(panel, false);
    panel.style.opacity = "0.5";
    panel.style.transform = "translate3d(2px, 0, 0)";
    h.api.animateSection(panel, false);
    expect(panel.anims).toHaveLength(2);
    expect(animOf(panel, 0).cancelled).toBe(true);
    expect(frameAt(animOf(panel, 1), 0)["opacity"]).toBe("0.5");
    expect(frameAt(animOf(panel, 1), 0)["transform"]).toBe("translate3d(2px, 0, 0)");
    const hidden = new FakeEl("div");
    hidden.hidden = true;
    h.api.animateSection(hidden, false);
    expect(hidden.anims).toHaveLength(0);
    const reduced = makeHarness();
    reduced.mq.matches = true;
    const still = new FakeEl("div");
    reduced.api.animateSection(still, false);
    expect(still.anims).toHaveLength(0);
  });

  it("positions the filter pill once and tweens it from its old geometry", () => {
    const h = makeHarness();
    const pill = new FakeEl("span");
    const button = new FakeEl("button");
    h.api.syncFilterPill(pill, button, false);
    expect(pill.anims).toHaveLength(0);
    expect(pill.dataset.position).toBeUndefined();
    button.offsetWidth = 80;
    button.offsetHeight = 24;
    button.offsetLeft = 12;
    button.offsetTop = 6;
    h.api.syncFilterPill(pill, button, false);
    expect(pill.dataset.position).toBe("80:24:12:6");
    expect(pill.style.width).toBe("80px");
    expect(pill.style.height).toBe("24px");
    expect(pill.style.transform).toBe("translate3d(12px, 6px, 0)");
    expect(pill.anims).toHaveLength(0);
    h.api.syncFilterPill(pill, button, false);
    expect(pill.anims).toHaveLength(0);
    pill.rect = { left: 12, top: 6, width: 80, height: 24 };
    button.offsetLeft = 40;
    h.api.syncFilterPill(pill, button, false);
    expect(pill.anims).toHaveLength(1);
    expect(animOf(pill).options).toMatchObject({ duration: 340, easing: "cubic-bezier(0.22, 1.24, 0.36, 1)" });
    expect(frameAt(animOf(pill), 0)["transform"]).toBe("translate3d(40px, 6px, 0) " + invert(pill.rect, pill.rect));
    expect(frameAt(animOf(pill), 1)["transform"]).toBe("translate3d(40px, 6px, 0)");
    const after = new FakeEl("button");
    after.offsetWidth = 50;
    after.offsetHeight = 20;
    after.offsetLeft = 5;
    after.offsetTop = 4;
    const immediate = new FakeEl("span");
    h.api.syncFilterPill(immediate, after, true);
    expect(immediate.anims).toHaveLength(0);
    expect(immediate.style.transform).toBe("translate3d(5px, 4px, 0)");
  });
});

describe("P2-12 detail refresh and Diff de-duplication", () => {
  it("signs identity, data and capability extras without involving focus", () => {
    const api = makeHarness().api;
    const base = api.detailSignature("task:task-1", { id: "task-1", revision: 3 }, ["in_progress", 1, null]);
    const same = api.detailSignature("task:task-1", { id: "task-1", revision: 3 }, ["in_progress", 1, null]);
    expect(same).toBe(base);
    const bumped = api.detailSignature("task:task-1", { id: "task-1", revision: 4 }, ["in_progress", 1, null]);
    expect(bumped).not.toBe(base);
    const capable = api.detailSignature("task:task-1", { id: "task-1", revision: 3 }, ["in_progress", 1, true]);
    expect(capable).not.toBe(base);
    expect(api.detailNeedsRender("task:task-1", "task:task-1", base, same)).toBe(false);
    expect(api.detailNeedsRender("task:task-1", "task:task-2", base, base)).toBe(true);
    expect(api.detailNeedsRender("task:task-1", "task:task-1", base, bumped)).toBe(true);
    expect(api.detailNeedsRender("task:task-1", "task:task-1", base, base, true)).toBe(true);
  });

  it("keys Diff replies by task revision and drops late replies for another revision", () => {
    const api = makeHarness().api;
    expect(api.diffCacheKey({ id: "task-1", revision: 3 })).toBe("task-1@3");
    expect(api.diffCacheKey({ id: "task-1", revision: 3 }, true)).toBe("task-1@3+workspace");
    expect(api.diffCacheKey({ id: "task-1", revision: 4 })).not.toBe(api.diffCacheKey({ id: "task-1", revision: 3 }));
    expect(api.diffResultApplies("task-1@3", "task-1@3")).toBe(true);
    expect(api.diffResultApplies("task-1@3", "task-1@4")).toBe(false);
    expect(api.diffResultApplies("task-1@3", null)).toBe(false);
  });

  it("prefixes scoped Diff keys with workspace and board so shared IDs cannot collide", () => {
    const api = makeHarness().api;
    const scopedA = api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "default" });
    const scopedB = api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/b", boardId: "default" });
    const otherBoard = api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "other" });
    expect(scopedA).not.toBe("task-1@3");
    expect(scopedA).not.toBe(scopedB);
    expect(scopedA).not.toBe(otherBoard);
    expect(api.diffCacheKey({ id: "task-1", revision: 3 }, true, { workspaceRoot: "/ws/a", boardId: "default" }))
      .not.toBe(api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "default" }));
    expect(api.diffResultApplies(scopedA, scopedA)).toBe(true);
    expect(api.diffResultApplies(scopedA, scopedB)).toBe(false);
    const firstSession = api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "default", generation: 1 });
    const secondSession = api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "default", generation: 2 });
    expect(firstSession).not.toBe(secondSession);
    expect(firstSession).not.toBe(scopedA);
    expect(api.diffCacheKey({ id: "task-1", revision: 3 }, false, { workspaceRoot: "/ws/a", boardId: "default", generation: 1 })).toBe(firstSession);
    expect(api.diffResultApplies(firstSession, secondSession)).toBe(false);
    expect(api.diffResultApplies(firstSession, firstSession)).toBe(true);
  });
});

describe("P1-03 author delivery versus reviewer verdict", () => {
  const reviewed = {
    output: "作者交付：实现了 X",
    review_status: "passed",
    review_verdict: "approved",
    review_output: "APPROVED\n\n所有断言通过。",
    review_model: "reviewer-1",
    review_rounds: 1, max_review_rounds: 2, review_attempts: 2, review_rework_count: 1,
    review_history: [{ round: 1, status: "passed", verdict: "approved", model: "reviewer-1", at: "2026-12-13T00:00:00Z" }],
    verify_cmd: "node vitest run", verify_failures: 1, verify_summary: "全部通过", verify_attempts: 2, verify_total_failures: 3,
    accepted: true,
  };

  it("keeps the author output and the verdict as separate evidence", () => {
    const api = makeHarness().api;
    expect(api.authorOutput(reviewed)).toEqual({ title: "任务输出（作者交付）", text: "作者交付：实现了 X", caveat: null });
    const view = api.verdictView(reviewed);
    expect(view?.text).toBe("APPROVED\n\n所有断言通过。");
    expect(view?.badge).toBe("通过");
    expect(view?.legacy).toBe(false);
    expect(view?.title).toBe("审阅判词（本轮）");
    expect(view?.meta).toBe("审阅模型：reviewer-1 · 轮次：1/2 · 尝试：2 · 返工：1");
    expect(api.reviewRows(reviewed)).toEqual([{ title: "第 1 轮 · 通过", detail: "状态：通过 · 判词：通过 · 模型：reviewer-1" }]);
    expect(api.verifyEvidence(reviewed)?.lines).toEqual(["命令：node vitest run", "连续失败：1", "验证尝试：2", "累计失败：3", "全部通过"]);
    expect(api.acceptanceLabel(reviewed)).toBe("已验收");
  });

  it("labels a legacy verdict that overwrote the author output instead of faking a delivery", () => {
    const api = makeHarness().api;
    const legacy = { output: "APPROVED — 通过", review_status: "passed", review_verdict: "approved" };
    expect(api.isLegacyVerdictOutput(legacy)).toBe(true);
    expect(api.authorOutput(legacy)).toBeNull();
    const view = api.verdictView(legacy);
    expect(view?.legacy).toBe(true);
    expect(view?.text).toBe("APPROVED — 通过");
    expect(view?.title).toContain("旧版后端");
    expect(view?.badge).toBe("通过");
    expect(api.reviewRows(legacy)).toEqual([{ title: "审阅门禁 · 通过", detail: "轮次：0/2" }]);
  });

  it("shows a plain delivery with no review evidence without inventing a verdict", () => {
    const api = makeHarness().api;
    const plain = { output: "交付内容" };
    expect(api.authorOutput(plain)?.text).toBe("交付内容");
    expect(api.verdictView(plain)).toBeNull();
    expect(api.reviewRows(plain)).toEqual([]);
    expect(api.verifyEvidence(plain)).toBeNull();
    expect(api.acceptanceLabel(plain)).toBeNull();
    expect(api.isLegacyVerdictOutput(plain)).toBe(false);
    expect(api.verdictLabel("changes_requested")).toBe("退回返工");
    expect(api.verdictLabel("invalid")).toBe("无效判词");
    expect(api.verdictLabel("caught_and_fixed")).toBe("已拦截并修复");
    expect(api.verdictLabel("in_review")).toBe("审阅中");
  });
});

describe("P1-07 retry copy never claims an in-place switch or a guaranteed stop", () => {
  it("describes the hand-off, its conditional owner and a neutral failure", () => {
    const api = makeHarness().api;
    expect(api.RETRY_SECTION_TITLE).toBe("恢复与重试");
    const notice = api.retrySwitchNotice("gpt-x");
    expect(notice).toContain("新成员");
    expect(notice).toContain("gpt-x");
    expect(notice).toContain("是否停止");
    expect(notice).not.toContain("并停止当前负责人");
    expect(notice).not.toContain("原地");
    const label = api.retryButtonLabel();
    expect(label).toContain("新成员");
    expect(label).not.toContain("原地");
    const accepted = api.retryAcceptedMessage("gpt-x", "task-1", "member-9");
    expect(accepted).toContain("已交接给新成员");
    expect(accepted).toContain("gpt-x");
    expect(accepted).toContain("member-9");
    expect(accepted).toContain("task-1");
    expect(accepted).toContain("以成员列表为准");
    expect(accepted).not.toContain("已停止");
    expect(api.retryAcceptedMessage("gpt-x", "task-1", null)).not.toContain("member-9");
    const stopped = api.retryAcceptedMessage("gpt-x", "task-1", "member-9", true);
    expect(stopped).toContain("已停止");
    const kept = api.retryAcceptedMessage("gpt-x", "task-1", "member-9", false);
    expect(kept).toContain("仍有其他任务");
    expect(kept).not.toContain("已停止");
    expect(api.retryRejectedMessage("预算不足")).toBe("预算不足");
    const rejected = api.retryRejectedMessage(null);
    expect(rejected).toContain("未发生交接");
    expect(rejected).not.toContain("原负责人");
    expect(rejected).not.toContain("原地");
    expect(api.retryUnavailableNote()).toContain("Lead");
  });

  it("sends the revision and owner the drawer shows and ignores late replies", () => {
    const api = makeHarness().api;
    const args = api.retryRequestArgs({ id: "task-1", revision: 4, owner: "ext:alice" },
      { modelAlias: "gpt-x", contextMode: "fork", hint: "  缩小范围  " });
    expect(args).toMatchObject({
      task_id: "task-1", model_alias: "gpt-x", expected_revision: 4, expected_owner: "ext:alice",
      context_mode: "fork", hint: "缩小范围",
    });
    const unowned = api.retryRequestArgs({ id: "task-1", revision: 4, owner: null }, { modelAlias: "gpt-x", contextMode: "fresh" });
    expect(unowned).not.toHaveProperty("expected_owner");
    expect(api.retryRequestArgs({ id: "task-1", revision: 4, owner: null }, { modelAlias: "gpt-x", contextMode: "fresh", hint: "  " }))
      .not.toHaveProperty("hint");
    const request = { token: "v1", boardId: "b1", taskId: "task-1" };
    expect(api.retryReplyApplies(request, { token: "v1", boardId: "b1", selectedTaskId: "task-1" })).toBe(true);
    expect(api.retryReplyApplies(request, { token: "v2", boardId: "b1", selectedTaskId: "task-1" })).toBe(false);
    expect(api.retryReplyApplies(request, { token: "v1", boardId: "b2", selectedTaskId: "task-1" })).toBe(false);
    expect(api.retryReplyApplies(request, { token: "v1", boardId: "b1", selectedTaskId: "task-2" })).toBe(false);
    expect(api.retryReplyApplies(request, { token: "v1", boardId: "b1", selectedTaskId: null })).toBe(false);
  });
});

describe("P2-16 worktree confirmation binding", () => {
  function fixture() {
    const api = makeHarness().api;
    const task = { id: "task-1", revision: 3, owner: "ext:alice" };
    const base = api.worktreeTarget("board-1", "ext:alice", task, "squash", { worktreeHead: "abc123", confirmationId: "conf-1" });
    const future = "2026-12-13T05:00:00.000Z";
    const now = Date.parse("2026-12-13T04:00:00.000Z");
    return { api, task, base, future, now };
  }

  it("binds the confirmation to board, member, task, revision, owner, strategy and head", () => {
    const { api, task, base } = fixture();
    expect(api.targetKey(base)).toBe("board-1|ext:alice|task-1|3|ext:alice|squash|abc123");
    expect(api.targetKey({ ...base, revision: 4 })).not.toBe(api.targetKey(base));
    expect(api.targetKey({ ...base, owner: null })).toContain("|none|");
    const unchecked = api.worktreeTarget("board-1", "ext:alice", task, "merge");
    expect(api.targetKey(unchecked)).toContain("|merge|unchecked");
  });

  it("explains every way an armed confirmation can go stale", () => {
    const { api, base, future, now } = fixture();
    expect(api.confirmationIssue(null, base, future, now)).toBe("请先执行冲突预检，再确认合入。");
    expect(api.confirmationIssue({ ...base, confirmationId: null }, base, future, now)).toBeNull();
    expect(api.confirmationIssue({ ...base, boardId: "board-2" }, base, future, now)).toBe("已切换看板，请重新预检并确认合入。");
    expect(api.confirmationIssue({ ...base, memberId: "ext:bob" }, base, future, now)).toBe("负责人已变更，请重新预检并确认合入。");
    expect(api.confirmationIssue({ ...base, taskId: "task-2" }, base, future, now)).toBe("当前任务已变更，请重新预检并确认合入。");
    expect(api.confirmationIssue({ ...base, owner: "ext:bob" }, base, future, now)).toBe("任务负责人已变更，请重新预检并确认合入。");
    expect(api.confirmationIssue(base, { ...base, revision: 4 }, future, now)).toBe("任务数据已更新（v3 → v4），请重新预检并确认合入。");
    expect(api.confirmationIssue(base, { ...base, strategy: "merge" }, future, now)).toBe("合入策略已切换，请重新预检并确认合入。");
    expect(api.confirmationIssue({ ...base, worktreeHead: "def456" }, base, future, now)).toBe("Worktree 已产生新提交，请重新预检并确认合入。");
    expect(api.confirmationIssue(base, base, "2026-12-13T03:00:00.000Z", now)).toBe("预检确认已过期，请重新执行冲突预检。");
    expect(api.confirmationIssue(base, base, future, now)).toBeNull();
  });

  it("keeps the member picker on a still-valid choice and traces operation generations", () => {
    const { api } = fixture();
    const tasks = [{ id: "task-1", revision: 3, owner: "ext:alice" }, { id: "task-2", revision: 1, owner: null }];
    expect(api.pickWorktreeSelection(tasks, "task-2")).toEqual({ taskId: "task-2", changed: false });
    expect(api.pickWorktreeSelection(tasks, null)).toEqual({ taskId: "task-1", changed: false });
    expect(api.pickWorktreeSelection(tasks, "gone")).toEqual({ taskId: "task-1", changed: true });
    expect(api.pickWorktreeSelection([], "task-1")).toEqual({ taskId: null, changed: true });
    expect(api.pickWorktreeSelection([], null)).toEqual({ taskId: null, changed: false });
    const stamp = api.nextOperation(4, "check", "k1");
    expect(stamp).toEqual({ id: 5, kind: "check", key: "k1" });
    expect(api.operationApplies(stamp, 5, "k1")).toBe(true);
    expect(api.operationApplies(stamp, 4, "k1")).toBe(false);
    expect(api.operationApplies(stamp, 5, "k2")).toBe(false);
    const merged = api.nextOperation(stamp.id, "merge", "k1");
    expect(merged).toEqual({ id: 6, kind: "merge", key: "k1" });
    expect(api.operationApplies(stamp, merged.id, "k1")).toBe(false);
  });
});

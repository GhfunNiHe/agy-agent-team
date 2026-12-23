import { t } from "../ui/i18n/index.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build, transformSync } from "esbuild";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The bundles below are type-checked by esbuild at test time. Importing the UI
// modules directly would pull browser-only modules into the server typecheck.
interface DraftFields {
  drafts: Record<string, string>;
  relayDrafts: Record<string, string>;
  draftVersions: Record<string, number>;
  relayDraftVersions: Record<string, number>;
}

interface PureModules {
  DraftStash: new () => {
    stow(key: string | null, fields: DraftFields): boolean;
    restore(key: string | null, fields: DraftFields): boolean;
    size(): number;
    keys(): string[];
  };
  boardDraftKey: (workspaceRoot?: string | null, boardId?: string | null) => string | null;
  captureDrafts: (fields: DraftFields) => DraftFields | null;
  registerPendingDraft(fields: DraftFields, input: {
    boardKey: string | null; channel: "direct" | "relay"; memberKey: string; original: string; expectedVersion: number;
  }): unknown;
  settlePendingDraft(fields: DraftFields, entry: unknown, sent: boolean): { restoredLive: boolean };
  hasUnsentDraft: (fields: { drafts?: Record<string, string>; relayDrafts?: Record<string, string> }) => boolean;
  SurfaceStyleCalibration: new (current: string, apply: (style: string) => void) => {
    current: string;
    userChoiceMade: boolean;
    begin(key: string | null | undefined): { generation: number; key: string } | null;
    accept(request: { generation: number; key: string }, style: unknown): boolean;
    abort(request: { generation: number; key: string }): void;
    noteUserChoice(style: string): void;
  };
  isSurfaceStyle: (value: unknown) => boolean;
}

// v0.6.3 settings/draft regressions: run the real browser factories and the real
// navigation functions in a tiny fake DOM instead of adding a DOM dependency.
class FakeClassList {
  readonly values = new Set<string>();
  add(...names: string[]) { for (const name of names) this.values.add(name); }
  remove(...names: string[]) { for (const name of names) this.values.delete(name); }
  contains(name: string) { return this.values.has(name); }
  toggle(name: string, force?: boolean) {
    const next = force === undefined ? !this.values.has(name) : force;
    if (next) this.values.add(name); else this.values.delete(name);
    return next;
  }
}

class FakeStyle {
  readonly values = new Map<string, string>();
  setProperty(key: string, value: string) { this.values.set(key, value); }
  removeProperty(key: string) { this.values.delete(key); }
  getPropertyValue(key: string) { return this.values.get(key) ?? ""; }
}

interface FakeDocument {
  hidden: boolean;
  activeElement?: Control;
  documentElement: Control;
  body?: Control | null;
  createElement(tag: string): Control;
  createElementNS(ns: string, tag: string): Control;
  createTextNode(value: string): { textContent: string };
  createDocumentFragment(): Control;
  querySelector(selector: string): Control | undefined;
  querySelectorAll(selector: string): Control[];
  dispatchEvent(event: unknown): boolean;
}

function datasetValue(node: Control, attribute: string): string | undefined {
  const key = attribute.replace(/^data-/, "").replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase());
  return (node.dataset as Record<string, string | undefined>)[key];
}

class Control {
  readonly dataset: Record<string, string> = {};
  readonly handlers = new Map<string, (event?: unknown) => void>();
  readonly attributes = new Map<string, string>();
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  parent?: Control;
  id = "";
  children: Control[] = [];
  textContent = "";
  value = "";
  className = "";
  disabled = false;
  checked = false;
  hidden = false;
  open = false;
  title = "";
  rows = 1;
  maxLength = 0;
  type = "";
  placeholder = "";
  label = "";
  selected = false;
  files: unknown[] = [];
  readonly tag: string;
  readonly ownerDocument: FakeDocument;
  constructor(tag = "div", ownerDocument?: FakeDocument) {
    this.tag = tag;
    this.ownerDocument = ownerDocument ?? (globalThis as unknown as { fakeDocument: FakeDocument }).fakeDocument;
  }
  get text(): string { return [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  get offsetWidth(): number { return 0; }
  get offsetHeight(): number { return 0; }
  get offsetParent(): null { return null; }
  get clientWidth(): number { return 0; }
  get scrollHeight(): number { return 0; }
  get childElementCount(): number { return this.children.filter(child => child instanceof Control && child.tag !== "#text").length; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string) { this.attributes.delete(key); }
  hasAttribute(key: string) { return this.attributes.has(key); }
  toggleAttribute(key: string, force?: boolean) {
    const next = force === undefined ? !this.attributes.has(key) : force;
    if (next) this.attributes.set(key, ""); else this.attributes.delete(key);
    return next;
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  private childNode(node: Control | string): Control {
    const child = typeof node === "string" ? Object.assign(new Control("#text", this.ownerDocument), { textContent: node }) : node;
    child.parent = this;
    return child;
  }
  append(...nodes: (Control | string)[]) { this.children.push(...nodes.map(node => this.childNode(node))); }
  prepend(...nodes: (Control | string)[]) { this.children.unshift(...nodes.map(node => this.childNode(node))); }
  replaceChildren(...nodes: (Control | string)[]) { this.children = []; this.append(...nodes); }
  addEventListener(name: string, fn: (event?: unknown) => void) { this.handlers.set(name, fn); }
  removeEventListener(name: string) { this.handlers.delete(name); }
  fire(name: string, event?: unknown) {
    const listener = this.handlers.get(name);
    if (!listener) throw new Error(`Missing ${name} handler`);
    listener(event);
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = undefined; }
  click() { this.fire("click"); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }; }
  getContext() { return null; }
  contains(node: Control | undefined): boolean {
    for (const child of this.children) if (child === node || child.contains(node)) return true;
    return false;
  }
  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith("button")) return this.tag === "button";
    return false;
  }
  querySelectorAll(selector: string): Control[] {
    const attr = /^\[([^=\]]+)\]$/.exec(selector.trim());
    if (attr) return this.collect(node => datasetValue(node, attr[1]!) !== undefined);
    if (selector === "input[data-policy-key]") return this.collect(node => node.dataset.policyKey !== undefined);
    if (selector === "textarea") return this.collect(node => node.tag === "textarea");
    if (selector.startsWith(".")) return this.collect(node => node.className.split(" ").includes(selector.slice(1)));
    if (selector.startsWith("#")) return this.collect(node => node.id === selector.slice(1));
    return this.collect(node => node.matches(selector));
  }
  querySelector(selector: string) {
    // The factories only ask for direct classes, ids, policy inputs or marked buttons.
    const attr = /^\[([^=\]]+)\]$/.exec(selector.trim());
    if (attr) return this.findDeep(node => datasetValue(node, attr[1]!) !== undefined);
    if (selector.startsWith(".")) return this.findDeep(node => node.className.split(" ").includes(selector.slice(1)));
    if (selector.startsWith("#")) return this.findDeep(node => node.id === selector.slice(1));
    if (selector === "input[data-policy-key]") return this.findDeep(node => node.dataset.policyKey !== undefined);
    if (selector.startsWith("textarea")) return this.findDeep(node => node.tag === "textarea");
    if (selector.startsWith("button")) return this.findDeep(node => node.tag === "button");
    return undefined;
  }
  private findDeep(predicate: (node: Control) => boolean): Control | undefined {
    for (const child of this.children) {
      // Text nodes from createTextNode are plain objects without element helpers.
      if (!(child instanceof Control)) continue;
      if (predicate(child)) return child;
      const nested = child.findDeep(predicate);
      if (nested) return nested;
    }
    return undefined;
  }
  private collect(predicate: (node: Control) => boolean): Control[] {
    const found: Control[] = [];
    if (predicate(this)) found.push(this);
    for (const child of this.children) {
      if (!(child instanceof Control)) continue;
      found.push(...child.collect(predicate));
    }
    return found;
  }
}

function createFakeDocument(): FakeDocument {
  const doc: FakeDocument = {
    hidden: true,
    activeElement: undefined,
    documentElement: undefined as unknown as Control,
    body: null,
    createElement: (tag: string) => new Control(tag, doc),
    createElementNS: (_ns: string, tag: string) => new Control(tag, doc),
    createTextNode: (value: string) => ({ textContent: value }),
    createDocumentFragment: () => new Control("fragment", doc),
    querySelector: () => undefined,
    querySelectorAll: () => [],
    dispatchEvent: () => true,
  };
  doc.documentElement = new Control("html", doc);
  return doc;
}

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) await setImmediate();
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

let settingsScript: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "runtime-policy-view", "settings-view", "member-view", "avatar-settings", "appearance-view", "draft-stash", "surface-style-sync", "chrome-view", "board-view", "attention", "view-context"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "SettingsViews", format: "iife", write: false,
  });
  settingsScript = new Script(outputFiles[0]!.text + "\nSettingsViews;");
});

function policyFixture() {
  const { ctx, views, control, state, callServerTool } = mount();
  const turns = control("turns");
  turns.dataset.policyKey = "defaultMaxTurns";
  const increment = control("increment");
  increment.dataset.policyKey = "continueTurnIncrement";
  control("policyGrid").append(turns, increment);
  const scope = control("policyScope");
  scope.value = "global";
  const applySurfaceStyle = vi.fn();
  const policy = views.createRuntimePolicyView(ctx, { runPoll: vi.fn(), applySurfaceStyle });
  const globalResponse = { structuredContent: {
    defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true },
    globalPatch: { defaultMaxTurns: 80 },
    workspacePatch: { defaultMaxTurns: 15, allowLeaderAutoContinue: false },
    effective: { defaultMaxTurns: 15, continueTurnIncrement: 30, allowLeaderAutoContinue: false, uiThemeStyle: "solid_minimal" },
  } };
  const workspaceResponse = { structuredContent: {
    defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true },
    globalPatch: { defaultMaxTurns: 80 },
    workspacePatch: { defaultMaxTurns: 15, allowLeaderAutoContinue: false },
    effective: { defaultMaxTurns: 15, continueTurnIncrement: 30, allowLeaderAutoContinue: false },
  } };
  callServerTool.mockImplementation(async (...callArgs: unknown[]) => {
    const args = (callArgs[1] ?? {}) as { scope?: string };
    return args.scope === "workspace" ? workspaceResponse : globalResponse;
  });
  return { policy, state, control, turns, increment, scope, applySurfaceStyle, callServerTool };
}

function appearanceFixture(storage?: Map<string, string>) {
  const base = mount(storage);
  base.doc.body = new Control("body", base.doc);
  const themeModeButtons = [new Control("button", base.doc), new Control("button", base.doc), new Control("button", base.doc)];
  themeModeButtons.forEach((button, index) => { button.dataset.themeChoice = ["host", "light", "dark"][index]!; });
  const appearanceButtons = [new Control("button", base.doc), new Control("button", base.doc)];
  appearanceButtons[0]!.dataset.surfaceStyle = "liquid_glass";
  appearanceButtons[1]!.dataset.surfaceStyle = "solid_minimal";
  const arrays: Record<string, Control[]> = { themeModeButtons, appearanceButtons, memberTabs: [] };
  const elements = new Proxy({}, { get: (_target, key: string) => arrays[key] ?? base.control(key) });
  const ctx = { ...base.ctx, elements };
  const view = base.views.createAppearanceView(ctx);
  return { ...base, view, appearanceButtons, themeModeButtons };
}

it("persists the local artifact copy format and mirrors storage changes", () => {
  const storage = new Map<string, string>();
  const f = appearanceFixture(storage);
  const key = f.views.ARTIFACT_PATH_COPY_MODE_KEY;
  const select = f.control("artifactPathCopyMode");
  expect(select.value).toBe("relative");
  select.value = "absolute";
  select.fire("change");
  expect(f.state.artifactPathCopyMode).toBe("absolute");
  expect(storage.get(key)).toBe("absolute");
  expect(f.callServerTool).not.toHaveBeenCalled();
  const reopened = appearanceFixture(storage);
  expect(reopened.control("artifactPathCopyMode").value).toBe("absolute");
  reopened.view.disposeAppearance();

  const storageEvent = (key: string | null, newValue: string | null) => {
    for (const listener of f.storageEvents) listener({ key, newValue });
  };
  storage.set(key, "relative");
  storageEvent(key, "relative");
  expect(select.value).toBe("relative");
  storage.set(key, "absolute");
  storageEvent(key, "absolute");
  expect(select.value).toBe("absolute");
  storage.clear();
  storageEvent(null, null);
  expect(select.value).toBe("relative");
  expect(f.state.artifactPathCopyMode).toBe("relative");
  storage.set(key, "invalid");
  expect(f.views.readArtifactPathCopyMode()).toBe("relative");
  f.view.disposeAppearance();
  expect(f.storageEvents.size).toBe(0);
});

describe("appearance view reconciles the first-frame surface style with the backend", () => {
  it("adopts the effective global style once per board and keeps an explicit local choice", async () => {
    const fixture = appearanceFixture();
    fixture.callServerTool.mockResolvedValue({ structuredContent: { effective: { uiThemeStyle: "solid_minimal" } } });
    await fixture.view.calibrateSurfaceStyle();
    const policyReads = () => fixture.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_get");
    expect(policyReads()).toHaveLength(1);
    expect(policyReads()[0]![1]).toEqual({ view_token: "a", scope: "global" });
    expect(fixture.state.surfaceStyle).toBe("solid_minimal");
    // The same board needs no second read; it is already calibrated.
    await fixture.view.calibrateSurfaceStyle();
    expect(policyReads()).toHaveLength(1);
    // An explicit choice wins over every later backend style.
    fixture.appearanceButtons[0]!.fire("click");
    expect(fixture.state.surfaceStyle).toBe("liquid_glass");
    fixture.state.boardId = "other";
    await fixture.view.calibrateSurfaceStyle();
    expect(policyReads()).toHaveLength(1);
    expect(fixture.state.surfaceStyle).toBe("liquid_glass");
    fixture.view.disposeAppearance();
  });
});

describe("runtime policy keeps unsaved edits while the viewed board or scope changes", () => {
  it("restores a global draft after a scope round-trip and drops a workspace draft on another board", async () => {
    const { policy, state, control, turns, scope } = policyFixture();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("80");
    turns.value = "88";
    scope.value = "workspace";
    scope.fire("change");
    await flush();
    expect(turns.value).toBe("15");
    expect(control("policyStatus").textContent).toContain("当前作用域：当前项目");
    scope.value = "global";
    scope.fire("change");
    await flush();
    expect(turns.value).toBe("88");
    expect(control("policyStatus").textContent).toContain("已恢复全局作用域未保存的改动");
    // A workspace edit is board-specific: another board must not inherit it.
    scope.value = "workspace";
    scope.fire("change");
    await flush();
    turns.value = "25";
    state.workspaceRoot = "/w2";
    state.boardId = "B";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("15");
    expect(control("policyStatus").textContent).not.toContain("已恢复");
  });

  it("carries a global-scope draft across board installs", async () => {
    const { policy, state, control, turns } = policyFixture();
    await policy.loadRuntimePolicy();
    turns.value = "88";
    state.workspaceRoot = "/w2";
    state.boardId = "B";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("88");
    expect(control("policyStatus").textContent).toContain("已恢复全局作用域未保存的改动");
  });

  it("clears a stashed draft after a successful save instead of resurrecting it", async () => {
    const { policy, control, turns, scope, callServerTool } = policyFixture();
    await policy.loadRuntimePolicy();
    turns.value = "88";
    callServerTool.mockResolvedValueOnce({});
    control("policySaveBtn").fire("click");
    await flush();
    scope.value = "workspace";
    scope.fire("change");
    await flush();
    scope.value = "global";
    scope.fire("change");
    await flush();
    expect(turns.value).toBe("80");
    expect(control("policyStatus").textContent).not.toContain("已恢复");
  });

  it("reconciles the first-frame surface style from the effective global policy", async () => {
    const { policy, state, applySurfaceStyle } = policyFixture();
    state.surfaceStyle = "liquid_glass";
    await policy.loadRuntimePolicy();
    expect(applySurfaceStyle).toHaveBeenCalledTimes(1);
    expect(applySurfaceStyle).toHaveBeenCalledWith("solid_minimal");
  });

  it("places save/reset buttons outside the advanced disclosure and updates guardrail text from effective policy (R21)", async () => {
    const html = readFileSync(resolve(import.meta.dirname, "../ui/task-board.html"), "utf8");
    const detailsOpen = html.indexOf('<details class="runtime-policy-advanced" id="runtime-policy-advanced">');
    const detailsClose = html.indexOf("</details>", detailsOpen);
    const saveIdx = html.indexOf('id="policy-save-btn"');
    const resetIdx = html.indexOf('id="policy-reset-btn"');
    const gridIdx = html.indexOf('id="runtime-policy-grid"');
    expect(detailsOpen).toBeGreaterThan(-1);
    expect(detailsClose).toBeGreaterThan(detailsOpen);
    expect(gridIdx).toBeGreaterThan(detailsOpen);
    expect(gridIdx).toBeLessThan(detailsClose);
    expect(saveIdx).toBeGreaterThan(detailsClose);
    expect(resetIdx).toBeGreaterThan(detailsClose);

    const { policy, control, callServerTool } = policyFixture();
    // Unloaded state labels the 2 / 120 numbers as default reference, never as effective.
    expect(control("policyAllowAutoContinueLabel").textContent).toBe("允许 Leader 自动续跑（默认参考护栏：最多 2 次 / 累计 120 轮）");
    expect(control("policyAllowAutoContinueLabel").textContent).not.toContain("当前生效");

    // Failed policy read must keep the default reference wording rather than claiming effective values.
    callServerTool.mockRejectedValueOnce(new Error("offline"));
    await policy.loadRuntimePolicy();
    expect(control("policyAllowAutoContinueLabel").textContent).toBe("允许 Leader 自动续跑（默认参考护栏：最多 2 次 / 累计 120 轮）");
    expect(control("policyAllowAutoContinueLabel").textContent).not.toContain("当前生效");

    callServerTool.mockResolvedValueOnce({
      structuredContent: {
        defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 },
        globalPatch: { maxAutoContinues: 4, autoContinueMaxTotalTurns: 180 },
        workspacePatch: {},
        effective: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 4, autoContinueMaxTotalTurns: 180 },
      },
    });
    await policy.loadRuntimePolicy();
    expect(control("policyAllowAutoContinueLabel").textContent).toBe("允许 Leader 自动续跑（当前生效护栏：最多 4 次 / 累计 180 轮）");

    // Effective maxAutoContinues === 0 is a valid setting and must be shown verbatim as 0 次.
    callServerTool.mockResolvedValueOnce({
      structuredContent: {
        defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 },
        globalPatch: { maxAutoContinues: 0, autoContinueMaxTotalTurns: 60 },
        workspacePatch: {},
        effective: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 0, autoContinueMaxTotalTurns: 60 },
      },
    });
    await policy.loadRuntimePolicy();
    expect(control("policyAllowAutoContinueLabel").textContent).toBe("允许 Leader 自动续跑（当前生效护栏：最多 0 次 / 累计 60 轮）");

    // Invalidation resets label back to default reference guardrail.
    policy.invalidateRuntimePolicy();
    expect(control("policyAllowAutoContinueLabel").textContent).toBe("允许 Leader 自动续跑（默认参考护栏：最多 2 次 / 累计 120 轮）");
  });

  it("ignores late policy responses after scope change and submits only changed fields on explicit save (R21)", async () => {
    const { policy, control, turns, scope, callServerTool } = policyFixture();
    const slowGlobal = deferred();
    const workspaceReply = {
      structuredContent: {
        defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 },
        globalPatch: { defaultMaxTurns: 80 },
        workspacePatch: { defaultMaxTurns: 22, allowLeaderAutoContinue: false, maxAutoContinues: 1, autoContinueMaxTotalTurns: 90 },
        effective: { defaultMaxTurns: 22, continueTurnIncrement: 30, allowLeaderAutoContinue: false, maxAutoContinues: 1, autoContinueMaxTotalTurns: 90 },
      },
    };
    callServerTool.mockImplementationOnce(() => slowGlobal.promise);
    const loadingGlobal = policy.loadRuntimePolicy();
    scope.value = "workspace";
    callServerTool.mockResolvedValueOnce(workspaceReply);
    scope.fire("change");
    await flush();
    expect(turns.value).toBe("22");
    expect(control("policyAllowAutoContinue").checked).toBe(false);
    expect(control("policyAllowAutoContinueLabel").textContent).toContain("最多 1 次 / 累计 90 轮");

    // Resolve the stale global response late: must NOT overwrite the active workspace form.
    slowGlobal.resolve({
      structuredContent: {
        defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 },
        globalPatch: { defaultMaxTurns: 80 },
        workspacePatch: {},
        effective: { defaultMaxTurns: 80, continueTurnIncrement: 30, allowLeaderAutoContinue: true, maxAutoContinues: 5, autoContinueMaxTotalTurns: 300 },
      },
    });
    await loadingGlobal;
    await flush();
    expect(turns.value).toBe("22");
    expect(control("policyAllowAutoContinue").checked).toBe(false);
    expect(control("policyAllowAutoContinueLabel").textContent).toContain("最多 1 次 / 累计 90 轮");

    // Toggling the checkbox only updates the draft; no save tool call until Save is clicked.
    const callsBeforeToggle = callServerTool.mock.calls.length;
    control("policyAllowAutoContinue").checked = true;
    control("policyAllowAutoContinue").fire("change");
    expect(callServerTool.mock.calls).toHaveLength(callsBeforeToggle);
    expect(policy.hasPolicyDraft()).toBe(true);
    expect(control("policyStatus").textContent).toContain("点击「保存策略」后生效");

    // Clicking Save submits ONLY the changed field (`allowLeaderAutoContinue`).
    callServerTool.mockResolvedValueOnce({});
    callServerTool.mockResolvedValueOnce(workspaceReply);
    control("policySaveBtn").fire("click");
    await flush();
    const saveCall = callServerTool.mock.calls.find(call => call[0] === "team_ui_runtime_policy_save");
    expect(saveCall?.[1]).toEqual({
      view_token: "a",
      scope: "workspace",
      patch: { allowLeaderAutoContinue: true },
    });
  });
});

describe("E2-9 runtime policy draft isolation, save lock and live numeric hints", () => {
  it("keeps another board's workspace draft when saving on the current board", async () => {
    const { policy, state, control, turns, scope, callServerTool } = policyFixture();
    state.workspaceRoot = "/w1";
    state.boardId = "A";
    await policy.loadRuntimePolicy();
    scope.value = "workspace";
    scope.fire("change");
    await flush();
    expect(turns.value).toBe("15");
    turns.value = "25";
    // Switching to board B stashes the unsaved workspace draft of board A.
    state.workspaceRoot = "/w2";
    state.boardId = "B";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("15");
    expect(control("policyStatus").textContent).not.toContain("已恢复");
    // Saving a workspace edit on board B must drop only board B's draft.
    turns.value = "33";
    callServerTool.mockResolvedValueOnce({});
    control("policySaveBtn").fire("click");
    await flush();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_runtime_policy_save", {
      view_token: "a", scope: "workspace", patch: { defaultMaxTurns: 33 },
    });
    // Returning to board A restores its stashed draft instead of losing it.
    state.workspaceRoot = "/w1";
    state.boardId = "A";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("25");
    expect(control("policyStatus").textContent).toContain("已恢复当前项目作用域未保存的改动");
  });

  it("clears stashed global drafts for every board after a global save", async () => {
    const { policy, state, control, turns, callServerTool } = policyFixture();
    state.workspaceRoot = "/w1";
    state.boardId = "A";
    await policy.loadRuntimePolicy();
    turns.value = "88";
    state.workspaceRoot = "/w2";
    state.boardId = "B";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("88");
    callServerTool.mockResolvedValueOnce({});
    control("policySaveBtn").fire("click");
    await flush();
    state.workspaceRoot = "/w1";
    state.boardId = "A";
    policy.invalidateRuntimePolicy();
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("80");
    expect(control("policyStatus").textContent).not.toContain("已恢复");
  });

  it("locks the scope selector while a save is in flight and unlocks it when settled", async () => {
    const { policy, control, turns, scope, callServerTool } = policyFixture();
    await policy.loadRuntimePolicy();
    expect(scope.disabled).toBe(false);
    turns.value = "88";
    const pending = deferred();
    const refresh = deferred();
    callServerTool.mockReturnValueOnce(pending.promise).mockReturnValueOnce(refresh.promise);
    control("policySaveBtn").fire("click");
    expect(scope.disabled).toBe(true);
    expect(control("policySaveBtn").disabled).toBe(true);
    expect(callServerTool).toHaveBeenLastCalledWith("team_ui_runtime_policy_save", {
      view_token: "a", scope: "global", patch: { defaultMaxTurns: 88 },
    });
    pending.resolve({});
    await flush();
    expect(callServerTool).toHaveBeenLastCalledWith("team_ui_runtime_policy_get", { view_token: "a", scope: "global" });
    expect(scope.disabled).toBe(true);
    expect(control("policySaveBtn").disabled).toBe(true);
    refresh.resolve({ structuredContent: { globalPatch: { defaultMaxTurns: 88 } } });
    await flush();
    expect(turns.value).toBe("88");
    expect(scope.disabled).toBe(false);
    expect(control("policySaveBtn").disabled).toBe(false);
  });

  it("shows the unsaved hint as soon as any numeric policy input changes", async () => {
    const { policy, control, turns, increment } = policyFixture();
    await policy.loadRuntimePolicy();
    for (const [input, value] of [[turns, "81"], [increment, "31"]] as const) {
      control("policyStatus").textContent = "";
      input.value = value;
      input.fire("input");
      expect(control("policyStatus").textContent).toBe("运行策略有未保存的改动，点击「保存策略」后生效。");
      expect(policy.hasPolicyDraft()).toBe(true);
    }
  });

  it("keeps a failed policy read retryable through the scope selector", async () => {
    const { policy, control, scope, callServerTool } = policyFixture();
    await policy.loadRuntimePolicy();
    callServerTool.mockRejectedValueOnce(new Error("offline"));
    await policy.loadRuntimePolicy();
    expect(control("policyStatus").textContent).toContain("无法读取运行策略，请重新选择作用域后重试");
    expect(scope.disabled).toBe(false);
    scope.value = "workspace";
    scope.fire("change");
    await flush();
    expect(scope.disabled).toBe(false);
    expect(control("policyStatus").textContent).toContain("当前作用域：当前项目");
  });
});

type SettingsViews = {
  createSettingsView: (ctx: unknown, actions: unknown) => { updateSettingsPanels(): void };
  createChromeView: (ctx: unknown, actions: unknown) => {
    updateHeader(): void;
    setBoardMenu(open: boolean): void;
    renderBoardMenu(): void;
    setWorkspaceMenu(open: boolean): void;
  };
  readSnapshot(data: unknown): { nodes: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>>; continue_turn_increment?: number };
  createRuntimePolicyView: (ctx: unknown, actions: unknown) => { loadRuntimePolicy(): Promise<void>; invalidateRuntimePolicy(): void; hasPolicyDraft(): boolean };
  createMemberView: (ctx: unknown, actions: unknown) => { renderMemberView(force?: boolean): void; syncComposerDraft(): void };
  createAvatarSettingsPanel: (options: unknown) => { setContext(context: unknown): void; dispose(): void; isBusy(): boolean };
  createAppearanceView: (ctx: unknown) => { calibrateSurfaceStyle(): Promise<void>; disposeAppearance(): void };
  ARTIFACT_PATH_COPY_MODE_KEY: string;
  readArtifactPathCopyMode(): "relative" | "absolute";
};

function mount(storage?: Map<string, string>) {
  const doc = createFakeDocument();
  type StorageListener = (event: { key: string | null; newValue: string | null }) => void;
  const storageEvents = new Set<StorageListener>();
  const copy = vi.fn(async (_path: string) => {});
  const setWindowTimeout = vi.fn(() => 0);
  const context = {
    document: doc,
    HTMLElement: Control,
    Element: Control,
    HTMLDialogElement: Control,
    window: {
      setTimeout: setWindowTimeout, clearTimeout() {},
      addEventListener(name: string, listener: StorageListener) {
        if (name === "storage") storageEvents.add(listener);
      },
      removeEventListener(name: string, listener: StorageListener) {
        if (name === "storage") storageEvents.delete(listener);
      },
    },
    localStorage: storage ? { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } : undefined,
    navigator: { clipboard: { writeText: copy } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: undefined,
    CSS: { supports: () => false },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    AbortController,
    TextDecoder,
    TextEncoder,
    atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value: string) => Buffer.from(value, "binary").toString("base64"),
    URL,
    URLSearchParams,
    structuredClone,
    queueMicrotask,
    setTimeout: () => 0,
    clearTimeout() {},
    fetch: () => Promise.reject(new Error("offline")),
  };
  const views = settingsScript.runInNewContext(context) as SettingsViews & PureModules;
  (globalThis as unknown as { fakeDocument: FakeDocument }).fakeDocument = doc;
  const fields = new Map<string, Control>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new Control("div", doc));
    return fields.get(name)!;
  };
  const elements = new Proxy({ memberTabs: [] }, {
    get: (target, key: string) => key === "memberTabs" ? target.memberTabs : control(key),
  });
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const state: Record<string, unknown> = {
    token: "a", statusKind: "none", standaloneMember: null, sidecarBridge: null, availableModelAliases: [],
    artifactPathCopyMode: views.readArtifactPathCopyMode(),
    showManualWorktreeMerge: false, boardId: "b", workspaceRoot: "/w",
    memberTab: "conversation", selectedNodeId: "n", surface: "member", selectedTaskId: "t", drawerOpen: true,
    drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "b" }),
    surfaceStyle: "liquid_glass", destroyed: false, themeMode: "host", crewCompactOverride: null,
    liquidGlass: null, sending: false, relaySending: false, killArmedNodeId: null, selectionVersion: 0,
  };
  const ctx = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(),
    findNode: (id: string) => (state.snapshot as { nodes: Array<Record<string, unknown>> }).nodes.find(node => node.id === id),
    findTask: (id: string) => (state.snapshot as { tasks: Array<Record<string, unknown>> }).tasks.find(task => task.id === id) ?? null,
    app: { sendMessage: callServerTool, getHostCapabilities: () => ({ message: { text: {} } }) },
  };
  return { ctx, state, views, control, doc, copy, callServerTool, setWindowTimeout, storageEvents };
}

describe("E2-7 settings action lifetime", () => {
  function settingsFixture() {
    const base = mount();
    const { ctx, state, views, control } = base;
    const lists: Record<string, Control[]> = { tabs: [], connectionTabs: [], themeModeButtons: [], appearanceButtons: [] };
    const elements = new Proxy({}, { get: (_, key: string) => lists[key] ?? control(key) });
    state.approval = { settings: { sidecarId: "agent-team/team-wake" } };
    state.sidecarEnableArmed = true;
    control("doctorSummary").textContent = "检查插件版本、Sidecar 与运行时控制通道、代理与配置健康度。";
    const recoverBoard = vi.fn();
    const runPoll = vi.fn();
    const view = views.createSettingsView({ ...ctx, elements }, { recoverBoard, runPoll });
    return { ...base, view, recoverBoard, runPoll };
  }

  it.each([
    ["doctorRunBtn", "team_ui_doctor"],
    ["doctorFix", "team_ui_doctor_fix"],
    ["worktreeGcBtn", "team_ui_worktree_gc"],
    ["sidecarEnableBtn", "team_ui_sidecar_enable"],
    ["boardArchiveBtn", "team_ui_board_archive"],
  ])("drops late %s results and failures without touching the new board", async (button, tool) => {
    for (const end of ["switched", "reopened", "destroyed"]) {
      const { ctx, control, state, callServerTool, view, recoverBoard, runPoll } = settingsFixture();
      if (button === "doctorFix") {
        callServerTool.mockResolvedValueOnce({ structuredContent: { checks: [{ fix_action: { id: "fix", label: "修复" } }] } });
        control("doctorRunBtn").click();
        await flush();
        expect(control("doctorSummary").textContent).toContain("总体状态");
        callServerTool.mockClear();
      }
      const pending = deferred();
      callServerTool.mockReturnValueOnce(pending.promise);
      const trigger = button === "doctorFix" ? control("doctorList").querySelector("button")! : control(button);
      trigger.click();
      expect(callServerTool).toHaveBeenCalledWith(tool, expect.objectContaining({ view_token: "a" }));
      if (end === "destroyed") {
        state.destroyed = true;
      } else {
        state.token = null;
        view.updateSettingsPanels();
        state.approval = {};
        state.token = end === "reopened" ? "a" : "b";
        state.workspaceRoot = end === "reopened" ? "/w" : "/different";
        view.updateSettingsPanels();
      }
      // A new action may already own these buttons by the time the old one settles.
      control("doctorRunBtn").disabled = control("worktreeGcBtn").disabled = true;
      state.sidecarEnabling = true;
      const notes = ["doctorSummary", "boardMaintenanceNote", "sidecarEnableStatus"];
      for (const name of notes) control(name).textContent = "current";
      if (end === "switched") pending.reject(new Error("offline"));
      else pending.resolve({ structuredContent: { message: "stale", report: {} } });
      await flush();
      expect(notes.map(name => control(name).textContent)).toEqual(["current", "current", "current"]);
      expect(control("doctorRunBtn").disabled).toBe(true);
      expect(control("worktreeGcBtn").disabled).toBe(true);
      expect(state.sidecarEnabling).toBe(true);
      expect(callServerTool).toHaveBeenCalledTimes(1);
      expect(ctx.showToast).not.toHaveBeenCalled();
      expect(recoverBoard).not.toHaveBeenCalled();
      expect(runPoll).not.toHaveBeenCalled();
    }
  });

  it("resets pending actions when the old settings session is cleared", () => {
    const { state, control, callServerTool, view } = settingsFixture();
    callServerTool.mockReturnValue(deferred().promise);
    for (const button of ["doctorRunBtn", "worktreeGcBtn", "sidecarEnableBtn"]) control(button).click();
    expect(callServerTool).toHaveBeenCalledTimes(3);
    state.token = null;
    view.updateSettingsPanels();
    expect(control("doctorRunBtn").disabled).toBe(false);
    expect(control("worktreeGcBtn").disabled).toBe(false);
    expect(control("doctorSummary").textContent).toBe("检查插件版本、Sidecar 与运行时控制通道、代理与配置健康度。");
    expect(control("boardMaintenanceNote").textContent).toBe("");
    expect(state.sidecarEnabling).toBe(false);
    expect(state.sidecarEnableArmed).toBe(false);
    expect(control("sidecarEnableStatus").hidden).toBe(true);
  });
});

describe("draft stash keeps unsent member, relay and settings text per board", () => {
  it("captures only non-empty drafts with their versions and restores them into fresh maps", () => {
    const { views } = mount();
    const { DraftStash, boardDraftKey, captureDrafts, hasUnsentDraft } = views;
    const fields = { drafts: { a: "UNSENT-123", b: "   " }, draftVersions: { a: 4, b: 2 }, relayDrafts: { lead: "转达" }, relayDraftVersions: { lead: 7 } };
    expect(hasUnsentDraft({ drafts: { a: "" }, relayDrafts: {} })).toBe(false);
    expect(hasUnsentDraft(fields)).toBe(true);
    expect(hasUnsentDraft({ drafts: {}, relayDrafts: { lead: "x" } })).toBe(true);
    const snapshot = captureDrafts(fields);
    expect(snapshot).toEqual({
      drafts: { a: "UNSENT-123" }, draftVersions: { a: 4 }, relayDrafts: { lead: "转达" }, relayDraftVersions: { lead: 7 },
    });
    expect(hasUnsentDraft({ drafts: { only: "  " }, relayDrafts: {} })).toBe(false);
    if (snapshot) {
      const restored = { drafts: {} as Record<string, string>, draftVersions: {} as Record<string, number>, relayDrafts: {} as Record<string, string>, relayDraftVersions: {} as Record<string, number> };
      expect(DraftStash.prototype.restore.call(new DraftStash(), null, restored)).toBe(false);
      const stash = new DraftStash();
      expect(stash.stow(boardDraftKey("/w", "A"), fields)).toBe(true);
      expect(stash.restore(boardDraftKey("/w", "B"), restored)).toBe(false);
      expect(stash.restore(boardDraftKey("/w", "A"), restored)).toBe(true);
      expect(restored.drafts.a).toBe("UNSENT-123");
      expect(restored.drafts).not.toBe(fields.drafts);
      expect(restored.draftVersions.a).toBe(4);
    }
  });

  it("never stashes whitespace, refreshes recency and evicts the oldest board", () => {
    const { DraftStash, boardDraftKey } = mount().views;
    const stash = new DraftStash();
    expect(boardDraftKey("", "")).toBeNull();
    expect(boardDraftKey(" /w ", " A ")).not.toBeNull();
    expect(stash.stow(boardDraftKey("/w", "empty"), { drafts: { a: " " }, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {} })).toBe(false);
    expect(stash.size()).toBe(0);
    const blank = { drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {} };
    for (let index = 0; index < 13; index += 1) {
      stash.stow(boardDraftKey("/w", "b" + index), { ...blank, drafts: { n: "v" + index } });
    }
    expect(stash.size()).toBe(12);
    const target = { drafts: {} as Record<string, string>, draftVersions: {} as Record<string, number>, relayDrafts: {} as Record<string, string>, relayDraftVersions: {} as Record<string, number> };
    expect(stash.restore(boardDraftKey("/w", "b0"), target)).toBe(false);
    expect(stash.restore(boardDraftKey("/w", "b12"), target)).toBe(true);
    stash.stow(boardDraftKey("/w", "b1"), { ...blank, drafts: { n: "again" } });
    stash.stow(boardDraftKey("/w", "b13"), { ...blank, drafts: { n: "new" } });
    expect(stash.restore(boardDraftKey("/w", "b2"), target)).toBe(false);
    expect(stash.restore(boardDraftKey("/w", "b1"), target)).toBe(true);
    expect(target.drafts.n).toBe("again");
  });
});

describe("surface style calibration adopts the backend style once per board", () => {
  it("accepts a valid backend style only for the current generation and board", () => {
    const { SurfaceStyleCalibration, isSurfaceStyle } = mount().views;
    expect(isSurfaceStyle("solid_minimal")).toBe(true);
    expect(isSurfaceStyle("liquid_glass")).toBe(true);
    expect(isSurfaceStyle("neon")).toBe(false);
    const applied: string[] = [];
    const calibration = new SurfaceStyleCalibration("liquid_glass", style => applied.push(style));
    expect(calibration.begin(null)).toBeNull();
    const request = calibration.begin("board-a");
    expect(request).not.toBeNull();
    // A second install may ask again while the first reply is still in flight.
    expect(calibration.begin("board-a")).not.toBeNull();
    expect(calibration.begin("")).toBeNull();
    expect(calibration.accept({ generation: request!.generation - 1, key: "board-a" }, "solid_minimal")).toBe(false);
    expect(applied).toEqual([]);
    expect(calibration.accept(request!, "solid_minimal")).toBe(true);
    expect(applied).toEqual(["solid_minimal"]);
    expect(calibration.current).toBe("solid_minimal");
    expect(calibration.accept(request!, "liquid_glass")).toBe(false);
    expect(applied).toEqual(["solid_minimal"]);
  });

  it("applies the same value without a redundant repaint and retries after a failed read", () => {
    const { SurfaceStyleCalibration } = mount().views;
    const applied: string[] = [];
    const calibration = new SurfaceStyleCalibration("solid_minimal", style => applied.push(style));
    const request = calibration.begin("board-a")!;
    expect(calibration.accept(request, "solid_minimal")).toBe(true);
    expect(applied).toEqual([]);
    // An unknown backend value still ends calibration; the local first frame stays.
    const unknown = new SurfaceStyleCalibration("liquid_glass", style => applied.push(style));
    const pending = unknown.begin("board-a")!;
    expect(unknown.accept(pending, "neon")).toBe(true);
    expect(unknown.current).toBe("liquid_glass");
    expect(unknown.begin("board-a")).toBeNull();
    const stale = new SurfaceStyleCalibration("liquid_glass", style => applied.push(style));
    const first = stale.begin("board-a")!;
    stale.abort(first);
    const retry = stale.begin("board-a");
    expect(retry).not.toBeNull();
    expect(stale.accept(retry!, "solid_minimal")).toBe(true);
    expect(applied).toEqual(["solid_minimal"]);
  });

  it("lets an explicit local choice win over a later bootstrap style", () => {
    const { SurfaceStyleCalibration } = mount().views;
    const applied: string[] = [];
    const calibration = new SurfaceStyleCalibration("liquid_glass", style => applied.push(style));
    calibration.noteUserChoice("solid_minimal");
    expect(calibration.userChoiceMade).toBe(true);
    expect(calibration.begin("board-b")).toBeNull();
    expect(applied).toEqual([]);
  });
});

function mainFunctionSource(names: string[]): string {
  const main = readFileSync(resolve(import.meta.dirname, "../ui/main.ts"), "utf8");
  const source = ts.createSourceFile("main.ts", main, ts.ScriptTarget.Latest, true);
  const methods = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""));
  expect(methods).toHaveLength(names.length);
  return methods.map(node => node.getText(source)).join("\n");
}

async function noop(): Promise<void> {}

describe("board installs stash and restore unsent drafts per board", () => {
  function installFixture() {
    const { views, ctx } = mount();
    const stash = new views.DraftStash();
    const hasSettingsDraft = vi.fn(() => false);
    const state = {
      token: "tokA", boardId: "A", workspaceRoot: "/w", boards: [], snapshot: null,
      drafts: { alice: "UNSENT-123" } as Record<string, string>,
      draftVersions: { alice: 3 } as Record<string, number>,
      relayDrafts: { lead: "转达内容" } as Record<string, string>,
      relayDraftVersions: { lead: 5 } as Record<string, number>,
      surface: "main", settingsTab: "general", statusKind: "none", destroyed: false,
      sidecarBridge: null, autoFollowLatestBoard: true, selectingBoardVersion: undefined,
      standaloneMember: null, availableModelAliases: [] as string[],
    };
    const context: Record<string, unknown> = {
      ...views, elements: ctx.elements, renderBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(),
      state, draftStash: stash, boardDraftKey: views.boardDraftKey,
      hasUnsavedSettingsDraft: hasSettingsDraft, hasUnsentDraft: views.hasUnsentDraft,
      readRecord: (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : null,
      payloadOf: (value: unknown) => (value as { structuredContent?: unknown } | null)?.structuredContent ?? value,
      readOpenResult: (value: unknown) => value,
      readToken: (value: unknown) => typeof value === "string" ? value : null,
      readBoards: (value: unknown) => value,
      runPoll: noop, ensureModelAliases: noop, startLiveSync: vi.fn(), stopLiveSync: vi.fn(),
      renderStatus: vi.fn(), updateHeader: vi.fn(), updateSettingsPanels: vi.fn(),
      loadApproval: noop, loadRuntimePolicy: noop, calibrateSurfaceStyle: vi.fn(async () => {}), calibrateLocale: noop, saveLocalePreference: noop, t,
      resetSharedTransition: vi.fn(), setSurface: vi.fn(), finishConnectionNavigation: vi.fn(),
      invalidateRuntimePolicy: vi.fn(), closeMember: vi.fn(), freshApproval: () => ({}),
      setActivityOpen: vi.fn(), invalidateAvatarRequest: vi.fn(), clearFocus: vi.fn(),
      renderTopology: vi.fn(), renderBoard: vi.fn(), renderActivity: vi.fn(),
      showNeedsSelection: vi.fn(), showToast: vi.fn(),
    };
    const code = mainFunctionSource(["installBoardResult", "updateBoardDirectory", "clearSessionState", "hasUnsavedDraft"])
      + "\n({ installBoardResult, clearSessionState, hasUnsavedDraft });";
    const api = new Script(transformSync(code, { loader: "ts" }).code).runInNewContext(context) as {
      installBoardResult(result: unknown): boolean;
      clearSessionState(): void;
      hasUnsavedDraft(): boolean;
    };
    const result = (boardId: string, token: string, workspaceRoot = "/w") => ({
      structuredContent: { board_id: boardId, workspace_root: workspaceRoot, boards: [] },
      _meta: { view_token: token },
    });
    return { api, state, result, hasSettingsDraft, calibrate: context.calibrateSurfaceStyle as ReturnType<typeof vi.fn> };
  }

  it("keeps a typed member and relay draft across two board installs and restores the same board", () => {
    const { api, state, result, calibrate } = installFixture();
    expect(api.installBoardResult(result("B", "tokB"))).toBe(true);
    expect(state.boardId).toBe("B");
    expect(state.drafts).toEqual({});
    expect(state.relayDrafts).toEqual({});
    expect(calibrate).toHaveBeenCalledTimes(1);
    expect(api.installBoardResult(result("A", "tokA"))).toBe(true);
    expect(state.boardId).toBe("A");
    expect(state.drafts.alice).toBe("UNSENT-123");
    expect(state.draftVersions.alice).toBe(3);
    expect(state.relayDrafts.lead).toBe("转达内容");
    expect(state.relayDraftVersions.lead).toBe(5);
    expect(calibrate).toHaveBeenCalledTimes(2);
  });

  it("does not reset a freshly typed draft when the same board is installed again", () => {
    const { api, state, result } = installFixture();
    state.drafts = { alice: "keep me" };
    expect(api.installBoardResult(result("A", "tokA"))).toBe(true);
    expect(state.drafts.alice).toBe("keep me");
  });

  it("counts member and relay drafts as unsaved, separately from settings drafts", () => {
    const { api, state, hasSettingsDraft } = installFixture();
    expect(api.hasUnsavedDraft()).toBe(true);
    state.drafts = {};
    state.relayDrafts = {};
    expect(api.hasUnsavedDraft()).toBe(false);
    state.relayDrafts = { lead: "  " };
    expect(api.hasUnsavedDraft()).toBe(false);
    state.relayDrafts = { lead: "x" };
    expect(api.hasUnsavedDraft()).toBe(true);
    state.relayDrafts = {};
    hasSettingsDraft.mockReturnValue(true);
    expect(api.hasUnsavedDraft()).toBe(true);
  });
});

describe("member actions follow the live can_continue capability and keep the composer draft", () => {
  function memberFixture(node: Record<string, unknown>, aliases: Array<{ alias: string; label: string }> = []) {
    const { views, state, ctx, control, callServerTool } = mount();
    state.snapshot = views.readSnapshot({ board_id: "b", nodes: [node] });
    state.selectedNodeId = node.id as string;
    state.availableModelAliases = aliases;
    state.deliveryMode = "follow_up";
    callServerTool.mockResolvedValue({ structuredContent: {} });
    const member = views.createMemberView(ctx, { runPoll: vi.fn() });
    member.renderMemberView();
    const actions = control("memberActions");
    const actionControls = (name: string) => actions.querySelectorAll("[data-member-action]")
      .filter(control => control.dataset.memberAction === name);
    return { views, state, ctx, control, callServerTool, member, actions, actionControls };
  }

  it("shows only the blocking reason when adding turns cannot clear it", () => {
    const { actions } = memberFixture({
      id: "ext:alice", kind: "external", label: "Alice", state: "blocked",
      block_reason: "budget_limit_reached", can_message: true,
    });
    expect(actions.text).toContain("该阻塞不能仅靠增加轮次解除。");
    expect(actions.text).toContain("budget_limit_reached");
    expect(actions.text).not.toContain("继续执行（+");
    expect(actions.text).not.toContain("轮续跑");
    expect(actions.querySelector("textarea")).toBeDefined();
  });

  it("uses the node-local turn increment for continue and explains a token budget block", async () => {
    const { actions, callServerTool, actionControls } = memberFixture({
      id: "ext:alice", kind: "external", label: "Alice", state: "blocked",
      block_reason: "compaction_failed", can_message: true, can_continue: true,
      continue_turn_increment: 45, budget_exhausted: ["tokens"],
    });
    expect(actions.text).toContain("继续执行（+45 轮）");
    expect(actions.text).toContain("compaction_failed");
    expect(actions.text).toContain("Token 预算已耗尽，请由 Lead 追加额度。");
    const continueButton = actionControls("continue")[0]!;
    continueButton.fire("click");
    await flush();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_action", {
      view_token: "a", member_id: "ext:alice", action: "continue", extra_turns: 45,
    });
  });

  it("distinguishes confirmed cost exhaustion from an unknown cost block without offering a grant", () => {
    const node = {
      id: "ext:alice", kind: "external", label: "Alice", state: "blocked",
      block_reason: "budget_limit_reached", can_message: true, budget_exhausted: ["cost"],
    };
    const exhausted = memberFixture({ ...node, budget_cost_reason: "exhausted" });
    expect(exhausted.actions.text).toContain("费用预算已耗尽，请由 Lead 追加额度。");
    expect(exhausted.actionControls("continue")).toHaveLength(0);
    const unknown = memberFixture(node);
    expect(unknown.actions.text).toContain("无法计价时先核实费用来源");
    expect(unknown.actionControls("continue")).toHaveLength(0);
  });

  it("keeps the focused composer draft and disables stale actions when capabilities are revoked", () => {
    const { views, state, member, actions, actionControls } = memberFixture({
      id: "ext:alice", kind: "external", label: "Alice", state: "blocked",
      block_reason: "compaction_failed", can_message: true, can_continue: true,
      continue_turn_increment: 45, can_kill: true, can_switch_model: true, model_alias: "m1",
    }, [{ alias: "m1", label: "M1" }, { alias: "m2", label: "M2" }]);
    const input = actions.querySelector("textarea")!;
    input.focus();
    input.value = "draft text";
    input.fire("input");
    expect(actionControls("continue")).toHaveLength(2);
    expect(actionControls("kill")).toHaveLength(1);
    expect(actionControls("switch-model")).toHaveLength(1);
    state.snapshot = views.readSnapshot({
      board_id: "b",
      nodes: [{ id: "ext:alice", kind: "external", label: "Alice", state: "working", can_message: true }],
    });
    member.renderMemberView();
    expect(actions.querySelector("textarea")).toBe(input);
    expect(input.value).toBe("draft text");
    const continuations = actionControls("continue");
    expect(continuations).toHaveLength(2);
    for (const control of continuations) expect(control.disabled).toBe(true);
    for (const name of ["kill", "switch-model", "model-select"]) {
      const [control] = actionControls(name);
      expect(control, name).toBeDefined();
      expect(control!.disabled, name).toBe(true);
    }
    expect(actionControls("send")[0]?.disabled).toBe(false);
  });

  it("does not carry the first kill click over to a replacement with the same name", async () => {
    const alice = { id: "ext:alice", kind: "external", label: "Alice", state: "working", can_kill: true };
    const { views, state, member, callServerTool, actionControls } = memberFixture({
      ...alice, created_at: new Date(1000).toISOString(),
    });
    actionControls("kill")[0]!.fire("click");
    const stale = actionControls("kill")[0]!;
    state.snapshot = views.readSnapshot({ board_id: "b", nodes: [{ ...alice, created_at: new Date(2000).toISOString() }] });
    member.renderMemberView();
    stale.fire("click");
    actionControls("kill")[0]!.fire("click");
    expect(callServerTool).not.toHaveBeenCalled();
    actionControls("kill")[0]!.fire("click");
    await flush();
    expect(callServerTool).toHaveBeenCalledExactlyOnceWith("team_ui_member_action", {
      view_token: "a", member_id: alice.id, expected_created_at: 2000, action: "kill",
    });
  });

  it("rebuilds the actions when the selected member changes instead of preserving the old ones", () => {
    const { views, state, member, actions } = memberFixture({
      id: "ext:alice", kind: "external", label: "Alice", state: "blocked", can_message: true,
    });
    const input = actions.querySelector("textarea")!;
    input.focus();
    state.selectedNodeId = "ext:bob";
    state.snapshot = views.readSnapshot({
      board_id: "b",
      nodes: [{ id: "ext:bob", kind: "external", label: "Bob", state: "running", can_message: true }],
    });
    member.renderMemberView();
    expect(actions.querySelector("textarea")).not.toBe(input);
    expect(actions.querySelector("textarea")?.placeholder).toContain("Bob");
  });
});

describe("avatar pack switch reports a committed global step and retries only the project override", () => {
  function avatarFixture() {
    const { views, doc } = mount();
    const packs = [
      { id: "chibi-doll", name: "内置头像", scope: "builtin" },
      { id: "team-global", name: "全局包", scope: "global" },
      { id: "team-local", name: "项目包", scope: "workspace" },
    ];
    const withOverride = {
      packs, models: [], effectivePackId: "team-local", pixelationAvailable: false, modelsUnavailable: false,
      global: { activePackId: "team-global", bindings: {} },
      workspace: { activePackId: "team-local", bindings: {} },
    };
    const globalSaved = { ...withOverride, effectivePackId: "team-local" };
    const cleared = {
      ...withOverride, effectivePackId: "team-global",
      workspace: { bindings: {} },
    };
    let failProjectClear = true;
    const saveCalls: Array<Record<string, unknown>> = [];
    const call = vi.fn(async (name: string, args?: Record<string, unknown>) => {
      if (name === "team_ui_avatar_settings_get") return withOverride;
      if (name === "team_ui_avatar_pack_get") throw new Error("no preview assets");
      if (name === "team_ui_avatar_bindings_save") {
        saveCalls.push(args ?? {});
        if (args?.scope === "global") return globalSaved;
        if (failProjectClear) throw new Error("project clear failed");
        return cleared;
      }
      throw new Error("unexpected tool " + name);
    });
    const container = new Control("div", doc);
    const onChanged = vi.fn();
    const panel = views.createAvatarSettingsPanel({ container, call, callPack: vi.fn(), onChanged });
    panel.setContext({ active: true, token: "t" });
    return {
      panel, container, call, saveCalls, onChanged,
      failProjectClear: (value: boolean) => { failProjectClear = value; },
      element: (id: string) => container.querySelector("#" + id),
    };
  }

  it("keeps a retryable project-override notice after the global step was committed", async () => {
    const fixture = avatarFixture();
    await flush();
    const active = fixture.element("avatar-active-pack")!;
    active.value = "global:team-global";
    active.fire("change");
    const confirmBox = fixture.element("avatar-override-confirm-box")!;
    expect(confirmBox.hidden).toBe(false);
    fixture.element("avatar-override-confirm")!.fire("click");
    await flush();
    expect(fixture.saveCalls).toEqual([
      { view_token: "t", scope: "global", active_pack_id: "team-global", bindings: {} },
      { view_token: "t", scope: "workspace", active_pack_id: null, bindings: {} },
    ]);
    expect(fixture.element("avatar-pack-status")!.textContent).toContain(
      "已切换全局为「全局包」，但清除当前项目的单独设置失败，当前项目仍使用「项目包」。可点击「清除项目单独设置」重试。");
    expect(fixture.element("avatar-override-notice")!.hidden).toBe(false);
    expect(fixture.element("avatar-clear-override")!.hidden).toBe(false);
    expect(fixture.onChanged).toHaveBeenCalled();
    // The retry action stays available and only repeats the project clear.
    fixture.failProjectClear(false);
    fixture.element("avatar-clear-override")!.fire("click");
    await flush();
    expect(fixture.saveCalls).toHaveLength(3);
    expect(fixture.saveCalls[2]).toEqual({ view_token: "t", scope: "workspace", active_pack_id: null, bindings: {} });
    expect(fixture.element("avatar-pack-status")!.textContent).not.toContain("清除当前项目的单独设置失败");
    expect(fixture.element("avatar-override-notice")!.hidden).toBe(true);
    expect(fixture.element("avatar-clear-override")!.hidden).toBe(true);
  });
});describe("auto-follow respects every unsent composer draft", () => {
  function autoFollowFixture() {
    const { views, ctx } = mount();
    const board = { board_id: "other", workspace_root: "/w", active_task_count: 1, task_count: 1 };
    const state: Record<string, unknown> = {
      token: "tokA", boardId: "A", workspaceRoot: "/w", boards: [], snapshot: null,
      drafts: { alice: "UNSENT-123" }, draftVersions: { alice: 3 }, relayDrafts: {}, relayDraftVersions: {},
      autoFollowLatestBoard: true, destroyed: false, standaloneMember: null, selectingBoardVersion: undefined,
      sidecarBridge: null, surface: "main", statusKind: "none", availableModelAliases: [],
    };
    const selection = deferred();
    const installBoardResult = vi.fn(() => true);
    const tool = vi.fn(async (name: string) => name === "team_ui_bootstrap" ? { boards: [board] } : selection.promise);
    const hasSettingsDraft = vi.fn(() => false);
    const code = mainFunctionSource(["refreshBoardsForAutoFollow", "beginBoardBootstrap", "bootstrapReply", "updateBoardDirectory",
      "selectBoard", "finishBoardSelection", "hasUnsavedDraft", "discoveredWorkspaceChange", "protectsCurrentWorkspace", "syncWorkspaceOptions"])
      + "\nrefreshBoardsForAutoFollow;";
    const refresh = new Script(transformSync(code, { loader: "ts" }).code).runInNewContext({
      ...views, elements: ctx.elements, renderBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(),
      state, workspaceGeneration: 0, navigationVersion: 0, directoryVersion: 0, callServerTool: tool, installBoardResult,
      bootstrapArgs: () => ({}), payloadOf: (value: unknown) => value, readBoards: (value: unknown) => value,
      pickAutoFollowCandidate: () => board, hasCurrentRunningMembers: () => false, isRunningNode: () => false,
      connectionShown: () => false, updateHeader: vi.fn(), updateSettingsPanels: vi.fn(), updateAvatarSettings: vi.fn(),
      showToast: vi.fn(), finishConnectionNavigation: vi.fn(),
      hasUnsavedSettingsDraft: hasSettingsDraft, hasUnsentDraft: views.hasUnsentDraft,
    }) as () => Promise<void>;
    return { refresh, state, tool, installBoardResult, selection, hasSettingsDraft };
  }

  it("stops an automatic switch while a member composer draft exists", async () => {
    const { refresh, state, tool, installBoardResult, selection } = autoFollowFixture();
    await refresh();
    expect(tool).not.toHaveBeenCalledWith("team_ui_select_board", expect.anything());
    state.drafts = {};
    const pending = refresh();
    await setImmediate();
    expect(tool).toHaveBeenLastCalledWith("team_ui_select_board", expect.objectContaining({ board_id: "other" }));
    // Typing during the in-flight selection must keep the old board installed.
    state.drafts = { alice: "typed later" };
    selection.resolve({});
    await pending;
    expect(installBoardResult).not.toHaveBeenCalled();
    state.drafts = {};
    await refresh();
    expect(installBoardResult).toHaveBeenCalledTimes(1);
  });

  it("also defers on an unsaved settings draft", async () => {
    const { refresh, tool, hasSettingsDraft } = autoFollowFixture();
    hasSettingsDraft.mockReturnValue(true);
    await refresh();
    expect(tool).not.toHaveBeenCalledWith("team_ui_select_board", expect.anything());
  });
});

describe("P1-08 a sent or cleared last draft never resurrects after a board round-trip", () => {
  const ALICE = { id: "ext:alice", kind: "external", label: "Alice", state: "working", can_message: true };
  const BOB = { id: "ext:bob", kind: "external", label: "Bob", state: "working", can_message: true };
  const LEAD = { id: "lead", kind: "lead", label: "Lead", state: "working" };

  function draftFixture({ useRealReaders = false } = {}) {
    const base = mount();
    const { views, ctx, control, callServerTool, doc, setWindowTimeout } = base;
    const state: Record<string, unknown> & {
      drafts: Record<string, string>;
      relayDrafts: Record<string, string>;
    } = base.state as Record<string, unknown> & {
      drafts: Record<string, string>;
      relayDrafts: Record<string, string>;
    };
    const stash = new views.DraftStash();
    const hasSettingsDraft = vi.fn(() => false);
    Object.assign(state, {
      token: "tok|/w|A", boardId: "A", workspaceRoot: "/w", boards: [], workspaces: [],
      surface: "member", settingsTab: "general", selectedNodeId: ALICE.id, statusKind: "none",
      destroyed: false, sidecarBridge: null, autoFollowLatestBoard: false, selectingBoardVersion: undefined,
      standaloneMember: null, availableModelAliases: [], deliveryMode: "follow_up", readingExpanded: false,
      dismissedAttentionKeys: new Set<string>(), attentionExpanded: false, approval: {}, sessionGeneration: 0,
    });
    callServerTool.mockResolvedValue({ structuredContent: {} });
    const member = views.createMemberView(ctx, {
      runPoll: vi.fn(async () => {}), setSurface: vi.fn(), selectTask: vi.fn(), setReadingExpanded: vi.fn(),
    });
    const startLiveSync = vi.fn();
    const runPoll = vi.fn(async () => {});
    const chrome = useRealReaders ? views.createChromeView(ctx, { connectionLocked: () => false }) : undefined;
    const updateHeader = vi.fn(() => chrome?.updateHeader());
    const updateSettingsPanels = vi.fn();
    const context: Record<string, unknown> = {
      ...views,
      state, draftStash: stash, boardDraftKey: views.boardDraftKey, hasUnsentDraft: views.hasUnsentDraft,
      hasUnsavedSettingsDraft: hasSettingsDraft,
      ...(!useRealReaders ? {
        // Earlier cases use symbolic tokens. R2 runs the wire readers with real-format tokens.
        readRecord: (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : null,
        payloadOf: (value: unknown) => (value as { structuredContent?: unknown } | null)?.structuredContent ?? value,
        readOpenResult: (value: unknown) => value,
        readToken: (value: unknown) => typeof value === "string" ? value : null,
        readBoards: (value: unknown) => value,
      } : {}),
      runPoll, startLiveSync, ensureModelAliases: noop, stopLiveSync: vi.fn(),
      syncComposerDraft: member.syncComposerDraft, callServerTool, navigationVersion: 0, directoryVersion: 0, workspaceGeneration: 0, bootTimer: undefined,
      renderStatus: vi.fn(), updateHeader, updateSettingsPanels,
      setBoardMenu: chrome?.setBoardMenu ?? noop, renderBoardMenu: chrome?.renderBoardMenu ?? noop,
      setWorkspaceMenu: chrome?.setWorkspaceMenu ?? noop, elements: ctx.elements,
      connectionShown: () => false, updateAvatarSettings: vi.fn(),
      autoFollowPollTick: 0, announce: vi.fn(), ensureAvatars: noop,
      findNode: ctx.findNode, findTask: ctx.findTask, renderMemberView: member.renderMemberView,
      renderAttentionBanner: vi.fn(), renderDrawer: vi.fn(), closeDrawer: vi.fn(),
      loadApproval: noop, loadRuntimePolicy: noop, calibrateSurfaceStyle: vi.fn(async () => {}), calibrateLocale: noop, saveLocalePreference: noop, t,
      resetSharedTransition: vi.fn(), setSurface: vi.fn(), finishConnectionNavigation: vi.fn(),
      invalidateRuntimePolicy: vi.fn(), closeMember: vi.fn(), freshApproval: () => ({}),
      setActivityOpen: vi.fn(), invalidateAvatarRequest: vi.fn(), clearFocus: vi.fn(),
      renderTopology: vi.fn(), renderBoard: vi.fn(), renderActivity: vi.fn(),
      showNeedsSelection: vi.fn(), showToast: vi.fn(), pollFailures: 0,
    };
    const code = mainFunctionSource([
      "installBoardResult", "confirmWorkspaceRoot", "clearSessionState", "hasUnsavedDraft",
      "handleToolResult", "cancelBootstrap", "recoverBoard", "bootstrapArgs", "finishBoardSelection",
      "beginBoardBootstrap", "bootstrapReply", "updateBoardDirectory",
      "applySnapshot", "selectBoard", "switchWorkspace", "refreshBoardsForAutoFollow", "pickAutoFollowCandidate", "hasCurrentRunningMembers",
      "discoveredWorkspaceChange", "protectsCurrentWorkspace", "syncWorkspaceOptions",
    ]) + "\n({ installBoardResult, clearSessionState, hasUnsavedDraft, handleToolResult, recoverBoard, applySnapshot, selectBoard, switchWorkspace, refreshBoardsForAutoFollow });";
    const api = new Script(transformSync(code, { loader: "ts" }).code).runInNewContext(context) as {
      installBoardResult(result: unknown): boolean;
      clearSessionState(): void;
      hasUnsavedDraft(): boolean;
      handleToolResult(result: unknown): void;
      recoverBoard(token?: string): Promise<void>;
      applySnapshot(snapshot: unknown, initial: boolean): void;
      selectBoard(option: { board_id: string; workspace_root: string; task_count: number }, opts: { manual: boolean }): Promise<void>;
      switchWorkspace(root: string): Promise<void>;
      refreshBoardsForAutoFollow(allowSelection?: boolean): Promise<void>;
    };
    const boardResult = (boardId: string, root = "/w", token = "tok|" + root + "|" + boardId) => ({
      structuredContent: { board_id: boardId, ...(root ? { workspace_root: root, boards: [] } : {}) },
      _meta: { view_token: token },
    });
    const showSnapshot = (boardId: string, selectedNodeId = ALICE.id, applyFirstSnapshot = false, workspaceChanged = false) => {
      state.statusKind = "none";
      state.surface = "member";
      state.selectedNodeId = selectedNodeId;
      const snapshot = views.readSnapshot({ board_id: boardId, nodes: [LEAD, ALICE, BOB], workspace_changed: workspaceChanged });
      if (applyFirstSnapshot) api.applySnapshot(snapshot, true);
      else { state.snapshot = snapshot; member.renderMemberView(); }
    };
    const showBoard = (boardId: string, selectedNodeId = ALICE.id, root = "/w", token?: string) => {
      expect(api.installBoardResult(boardResult(boardId, root, token))).toBe(true);
      showSnapshot(boardId, selectedNodeId);
    };
    const openCompact = (token: string) => {
      const bootstrap = deferred();
      callServerTool.mockReturnValueOnce(bootstrap.promise);
      api.handleToolResult(boardResult("A", "", token));
      expect(callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: token });
      return bootstrap;
    };
    const actions = () => control("memberActions");
    const composer = () => actions().querySelector("textarea")!;
    const typeInto = (text: string) => { const input = composer(); input.value = text; input.fire("input"); };
    const clickAction = (name: string) => {
      const found = actions().querySelectorAll("[data-member-action]").filter(item => item.dataset.memberAction === name);
      expect(found.length).toBeGreaterThan(0);
      found[0]!.click();
    };
    const startPending = (action: "send" | "relay") => {
      const request = deferred();
      const before = callServerTool.mock.calls.length;
      callServerTool.mockReturnValueOnce(request.promise);
      clickAction(action);
      expect(callServerTool).toHaveBeenCalledTimes(before + 1);
      return request;
    };
    return { state, views, api, stash, callServerTool, showBoard, showSnapshot, openCompact, boardResult, control, doc,
      startLiveSync, runPoll, composer, typeInto, clickAction, startPending, hasSettingsDraft,
      updateHeader, updateSettingsPanels, showToast: ctx.showToast, setWindowTimeout };
  }

  it.each([ALICE.id, LEAD.id])("keeps a live %s composer and known-root drafts when bootstrap follows the first snapshot", async member => {
    const f = draftFixture();
    f.showBoard("A", BOB.id);
    f.typeInto("previously stashed");
    const bootstrap = f.openCompact("view-a");
    // The initial snapshot arrived before the bound-directory request settled.
    f.showSnapshot("A", member);
    f.typeInto("typed before root confirmation");
    const input = f.composer();
    const { sessionGeneration, snapshot, drafts, relayDrafts } = f.state;
    const starts = f.startLiveSync.mock.calls.length, polls = f.runPoll.mock.calls.length;
    bootstrap.resolve(f.boardResult("A", "/w", "view-a"));
    await flush();
    expect(f.state).toMatchObject({ workspaceRoot: "/w", statusKind: "none", surface: "member", sessionGeneration });
    expect(f.state.snapshot).toBe(snapshot);
    expect(f.state.drafts).toBe(drafts);
    expect(f.state.relayDrafts).toBe(relayDrafts);
    expect(f.composer()).toBe(input);
    expect(input.value).toBe("typed before root confirmation");
    expect(f.startLiveSync).toHaveBeenCalledTimes(starts);
    expect(f.runPoll).toHaveBeenCalledTimes(polls);
    f.showBoard("A", BOB.id);
    expect(f.composer().value).toBe("previously stashed");
    f.showBoard("A", member);
    expect(f.composer().value).toBe("typed before root confirmation");
  });

  it("does not share a rootless same-name draft or apply its late bootstrap to another token", async () => {
    const f = draftFixture();
    const older = f.openCompact("view-a");
    f.showSnapshot("A", ALICE.id);
    f.typeInto("private to first root");
    const current = f.openCompact("view-b");
    f.showSnapshot("A", ALICE.id);
    expect(f.composer().value).toBe("");
    f.typeInto("private to second root");
    const input = f.composer();
    older.resolve(f.boardResult("A", "/w", "view-a"));
    await flush();
    expect(f.state).toMatchObject({ token: "view-b", boardId: "A", workspaceRoot: "" });
    expect(f.composer()).toBe(input);
    expect(input.value).toBe("private to second root");
    current.resolve(f.boardResult("A", "/other", "view-b"));
    await flush();
    expect(f.state).toMatchObject({ token: "view-b", boardId: "A", workspaceRoot: "/other" });
    f.showBoard("A", ALICE.id, "/w");
    expect(f.composer().value).toBe("private to first root");
    f.showBoard("A", ALICE.id, "/other");
    expect(f.composer().value).toBe("private to second root");
  });

  describe("R1 authoritative board directory", () => {
    const a = { board_id: "board-a", workspace_root: "/project-a", task_count: 0 };
    const b = { board_id: "board-b", workspace_root: "/project-b", task_count: 0 };
    const tokenA = "A".repeat(43), tokenB = "B".repeat(42) + "A";
    const both = { boards: [a, b], workspaces: [a, b].map(({ workspace_root }) => ({ workspace_root })) };
    const unavailable = { structuredContent: { needs_selection: true, boards: [] } };

    function directoryFixture(bound = a) {
      const f = draftFixture({ useRealReaders: true });
      const token = bound === a ? tokenA : tokenB;
      const boundReply = (directory: { boards: Array<typeof a>; workspaces?: typeof both.workspaces }) => ({
        structuredContent: { ...bound, ...directory }, _meta: { view_token: token },
      });
      expect(f.api.installBoardResult(boundReply(both))).toBe(true);
      f.showSnapshot(bound.board_id);
      f.typeInto("keep current draft");
      return { ...f, token, boundReply };
    }

    function expectNoB(f: ReturnType<typeof directoryFixture>, boards: Array<typeof a>) {
      expect.soft(f.state.boards).toEqual(boards);
      expect.soft(f.state.workspaces).not.toContainEqual(expect.objectContaining({ workspace_root: b.workspace_root }));
      for (const menu of ["boardMenu", "workspaceMenu"]) {
        const panel = f.control(menu);
        if (!panel.hidden) expect.soft(panel.text).not.toContain(b.workspace_root);
      }
    }

    it.each([["install", "board"], ["refresh", "board"], ["refresh", "workspace"]] as const)("drops B on %s with the %s menu open when the server omits workspaces", async (path, menu) => {
      const f = directoryFixture();
      f.control(`${menu}Trigger`).click();
      const panel = f.control(`${menu}Menu`);
      expect(panel.hidden).toBe(false);
      expect(panel.text).toContain(b.workspace_root);
      const reply = f.boundReply({ boards: [a] });
      if (path === "install") expect(f.api.installBoardResult(reply)).toBe(true);
      else {
        f.callServerTool.mockResolvedValueOnce(reply);
        await f.api.refreshBoardsForAutoFollow(false);
      }
      expectNoB(f, [a]);
      expect(f.state.token).toBe(tokenA);
      expect(f.composer().value).toBe("keep current draft");
    });

    it.each([["empty", []], ["one valid board", [a]]] as Array<[string, Array<typeof a>]>)("uses an authoritative %s directory without a replacement token", async (_label, boards) => {
      const f = directoryFixture(b);
      const { snapshot, sessionGeneration } = f.state;
      const input = f.composer();
      f.control("boardTrigger").click();
      expect(f.control("boardMenu").text).toContain(b.workspace_root);
      f.updateHeader.mockClear();
      f.callServerTool.mockResolvedValueOnce({ structuredContent: { needs_selection: true, boards } });
      await f.api.recoverBoard(tokenB);
      expectNoB(f, boards);
      expect.soft(f.updateHeader).toHaveBeenCalled();
      expect(f.state).toMatchObject({ token: tokenB, boardId: b.board_id, workspaceRoot: b.workspace_root, sessionGeneration, statusKind: "none" });
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.composer()).toBe(input);
      expect(input.value).toBe("keep current draft");
    });

    it.each([["recover", "only A"], ["refresh", "only A"], ["recover", "revoked"], ["refresh", "revoked"]] as const)("does not let a slow %s backfill the latest %s directory", async (path, latest) => {
      const revoked = latest === "revoked";
      const f = directoryFixture(revoked ? b : a);
      const slow = deferred();
      f.callServerTool.mockReturnValueOnce(slow.promise);
      const older = path === "recover" ? f.api.recoverBoard(f.token) : f.api.refreshBoardsForAutoFollow(false);
      const expected = revoked ? [] : [a];
      f.callServerTool.mockResolvedValueOnce(revoked ? unavailable : f.boundReply({ boards: expected }));
      await f.api.refreshBoardsForAutoFollow(false);
      expectNoB(f, expected);
      slow.resolve(f.boundReply(both));
      await older;
      expectNoB(f, expected);
      expect(f.state.token).toBe(f.token);
      expect(f.composer().value).toBe("keep current draft");
    });

    it("does not navigate or apply directory data from an expired view error", async () => {
      const f = directoryFixture();
      const { snapshot, boards, workspaces } = f.state;
      const reply = f.boundReply({ boards: [] });
      const expired = { ...reply, isError: true, structuredContent: {
        ...reply.structuredContent, active_workspace_root: b.workspace_root, error: { code: "TEAM_UI_VIEW_EXPIRED" },
      } };
      for (const read of [() => f.api.recoverBoard(tokenA), () => f.api.refreshBoardsForAutoFollow()]) {
        f.callServerTool.mockResolvedValueOnce(expired);
        await read();
        expect(f.state).toMatchObject({ token: tokenA, boardId: a.board_id, workspaceRoot: a.workspace_root });
        expect(f.state.boards).toBe(boards);
        expect(f.state.workspaces).toBe(workspaces);
      }
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.composer().value).toBe("keep current draft");
    });

    it.each(["wrong token", "wrong board"] as const)("does not bring B back from a bound reply with the %s", async mismatch => {
      const f = directoryFixture();
      expect(f.api.installBoardResult(f.boundReply({ boards: [a] }))).toBe(true);
      const { boards, workspaces } = f.state;
      const reply = f.boundReply(both);
      const invalid = mismatch === "wrong token" ? { ...reply, _meta: { view_token: tokenB } }
        : { ...reply, structuredContent: { ...reply.structuredContent, board_id: b.board_id } };
      for (const read of [() => f.api.recoverBoard(tokenA), () => f.api.refreshBoardsForAutoFollow()]) {
        f.callServerTool.mockResolvedValueOnce(invalid);
        await read();
        expect(f.state.boards).toBe(boards);
        expect(f.state.workspaces).toBe(workspaces);
      }
      expect(f.state).toMatchObject({ token: tokenA, boardId: a.board_id, workspaceRoot: a.workspace_root });
      expect(f.composer().value).toBe("keep current draft");
    });
  });

  describe("workspace follow ownership", () => {
    const a = { board_id: "board-a", workspace_root: "/project-a", task_count: 1 };
    const b = { board_id: "board-b", workspace_root: "/project-b", task_count: 1 };
    const scopes = [a, b].map(({ workspace_root }) => ({ workspace_root }));
    const tokenA = "A".repeat(43), tokenB = "B".repeat(43);
    const reply = (board: typeof a, viewToken: string, extra: Record<string, unknown> = {}) => ({
      structuredContent: { ...board, boards: [board], ...extra }, _meta: { view_token: viewToken },
    });
    const idle = { ...ALICE, state: "idle" };

    it.each(["running members", "explicit tool result", "manual board selection", "manual workspace switch"] as const)(
      "keeps the session and board directory after a background project changes with %s", async ownership => {
        const f = draftFixture({ useRealReaders: true });
        if (ownership === "explicit tool result") {
          f.callServerTool.mockResolvedValueOnce(reply(a, tokenA));
          f.api.handleToolResult(reply(a, tokenA));
          await flush();
          expect(f.state.openedExplicitly).toBe(true);
        } else if (ownership === "manual board selection") {
          f.callServerTool.mockResolvedValueOnce(reply(a, tokenA));
          await f.api.selectBoard(a, { manual: true });
          expect(f.state.pinnedWorkspaceRoot).toBe(a.workspace_root);
        } else if (ownership === "manual workspace switch") {
          expect(f.api.installBoardResult(reply(b, tokenB))).toBe(true);
          f.callServerTool.mockResolvedValueOnce(reply(a, tokenA));
          await f.api.switchWorkspace(a.workspace_root);
          expect(f.state.pinnedWorkspaceRoot).toBe(a.workspace_root);
        } else {
          expect(f.api.installBoardResult(reply(a, tokenA))).toBe(true);
        }
        const snapshot = f.views.readSnapshot({
          board_id: a.board_id, nodes: [ownership === "running members" ? { ...ALICE, state: "coding" } : idle],
          workspace_changed: true,
        });
        const { boards } = f.state;
        f.state.autoFollowLatestBoard = true;
        f.control("boardTrigger").click();
        const openMenu = f.control("boardMenu");
        f.callServerTool.mockClear();
        f.api.applySnapshot(snapshot, true);
        expect(f.callServerTool).not.toHaveBeenCalled(); // No immediate forced switch by the snapshot.
        const generation = f.state.sessionGeneration;
        f.callServerTool.mockResolvedValueOnce(reply(a, tokenA, {
          workspace_changed: true, active_workspace_root: b.workspace_root, boards: [], workspaces: scopes,
        }));
        await f.api.refreshBoardsForAutoFollow();
        expect(f.state).toMatchObject({ boardId: a.board_id, workspaceRoot: a.workspace_root, sessionGeneration: generation });
        expect(f.state.token).toBe(tokenA);
        expect(f.state.snapshot).toBe(snapshot);
        expect(f.state.boards).toBe(boards);
        expect(f.state.workspaces).toEqual(scopes.map(scope => expect.objectContaining(scope)));
        expect(f.control("boardSwitcher").dataset.open).toBe("true");
        expect(openMenu.text).toContain(a.board_id);
        expect(f.callServerTool.mock.calls.map(([tool]) => tool)).toEqual(["team_ui_bootstrap"]);

        // A user selection still wins, and pins the new workspace instead.
        f.callServerTool.mockResolvedValueOnce(reply(b, tokenB));
        await f.api.switchWorkspace(b.workspace_root);
        expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: tokenA, switch_workspace_root: b.workspace_root });
        expect(f.state).toMatchObject({ boardId: b.board_id, workspaceRoot: b.workspace_root, pinnedWorkspaceRoot: b.workspace_root });
      },
    );

    it.each([
      { directory: "empty", incomingBoards: [] },
      { directory: "non-empty", incomingBoards: [b] },
    ])("ignores an $directory foreign board directory during an idle bound refresh", async ({ incomingBoards }) => {
      const f = draftFixture({ useRealReaders: true });
      expect(f.api.installBoardResult(reply(a, tokenA))).toBe(true);
      const snapshot = f.views.readSnapshot({ board_id: a.board_id, nodes: [idle] });
      f.api.applySnapshot(snapshot, true);
      f.typeInto("keep the unsent draft on A");
      const input = f.composer();
      const { boards, drafts, sessionGeneration } = f.state;
      expect(f.api.hasUnsavedDraft()).toBe(true);
      expect(f.state.openedExplicitly).toBeFalsy();
      expect(f.state.pinnedWorkspaceRoot).toBeFalsy();
      f.updateHeader.mockClear();
      f.callServerTool.mockResolvedValueOnce(reply(a, tokenA, {
        workspace_changed: true, active_workspace_root: b.workspace_root, boards: incomingBoards, workspaces: scopes,
      }));

      await f.api.recoverBoard(tokenA);

      expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: tokenA });
      expect(f.state.boards).toBe(boards);
      expect(f.state.workspaces).toEqual(scopes.map(scope => expect.objectContaining(scope)));
      expect(f.updateHeader).toHaveBeenCalledTimes(1);
      expect(f.state).toMatchObject({ boardId: a.board_id, workspaceRoot: a.workspace_root, sessionGeneration });
      expect(f.state.token).toBe(tokenA);
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.state.drafts).toBe(drafts);
      expect(f.state.drafts[ALICE.id]).toBe("keep the unsent draft on A");
      expect(f.composer()).toBe(input);
      expect(input.value).toBe("keep the unsent draft on A");
    });

    it.each([true, false])("rechecks for running members during an automatic selection (cross-project: %s)", async workspaceChanged => {
      const f = draftFixture({ useRealReaders: true });
      const target = workspaceChanged ? b : { ...b, workspace_root: a.workspace_root };
      expect(f.api.installBoardResult(reply(a, tokenA))).toBe(true);
      f.api.applySnapshot(f.views.readSnapshot({ board_id: a.board_id, nodes: [idle] }), true);
      f.state.autoFollowLatestBoard = true;
      const { boards, sessionGeneration } = f.state;
      const stow = vi.spyOn(f.stash, "stow"); // clearSessionState starts by stowing the current drafts.
      const selection = deferred();
      f.callServerTool.mockResolvedValueOnce(reply(a, tokenA, {
        workspace_changed: workspaceChanged, active_workspace_root: target.workspace_root,
        boards: workspaceChanged ? [target] : [a, target], workspaces: scopes,
        recommended_board_id: target.board_id, recommended_workspace_root: target.workspace_root,
      })).mockReturnValueOnce(selection.promise);

      const following = f.api.refreshBoardsForAutoFollow();
      await flush();
      expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_select_board", {
        workspace_root: target.workspace_root, board_id: target.board_id, view_token: tokenA,
      });
      if (workspaceChanged) expect.soft(f.state.boards).toBe(boards);
      expect(f.state.workspaces).toEqual(scopes.map(scope => expect.objectContaining(scope)));
      const inFlightBoards = f.state.boards;

      const running = f.views.readSnapshot({ board_id: a.board_id, nodes: [{ ...ALICE, state: "coding" }] });
      f.api.applySnapshot(running, false);
      selection.resolve(reply(target, tokenB));
      await following;

      expect(stow).not.toHaveBeenCalled();
      expect(f.state).toMatchObject({
        boardId: a.board_id, workspaceRoot: a.workspace_root, sessionGeneration, selectingBoardVersion: undefined,
      });
      expect(f.state.token).toBe(tokenA);
      expect(f.state.snapshot).toBe(running);
      expect(f.state.boards).toBe(inFlightBoards);
      if (workspaceChanged) expect(f.state.boards).toBe(boards);
    });

    it.each(["running", "active", "nonempty", "none"] as const)(
      "uses the board directory fallback without a host conversation (%s)", async expected => {
        const f = draftFixture({ useRealReaders: true });
        const current = { ...a, task_count: 0 };
        const nonempty = { ...a, board_id: "nonempty", updated_at: "2026-04-02T00:00:04.000Z" };
        const active = { ...a, board_id: "active", updated_at: "2026-04-02T00:00:03.000Z", active_task_count: 1 };
        const running = { ...a, board_id: "running", updated_at: "2026-04-02T00:00:02.000Z", running_member_count: 1 };
        const archived = { ...running, board_id: "archived", archived: true, updated_at: "2026-04-02T00:00:05.000Z",
          lead_conversation_id: "00000000-0000-4000-8000-000000000098" };
        const directory = [current, archived];
        if (expected !== "none") directory.push(nonempty);
        if (expected === "active" || expected === "running") directory.push(active);
        if (expected === "running") directory.push(running);
        expect(f.api.installBoardResult(reply(current, tokenA))).toBe(true);
        f.api.applySnapshot(f.views.readSnapshot({
          board_id: a.board_id, nodes: [idle], updatedAt: "2026-04-02T00:00:01.000Z",
        }), true);
        f.state.autoFollowLatestBoard = true;
        f.state.includeArchived = true;
        f.callServerTool.mockClear();
        // A recommended board can be outside the capped directory. The existing
        // scoped directory fallback must work without any conversation metadata.
        f.callServerTool.mockResolvedValueOnce(reply(current, tokenA, {
          boards: directory, recommended_board_id: "outside-directory", recommended_workspace_root: a.workspace_root,
        }));
        if (expected !== "none") f.callServerTool.mockResolvedValueOnce(reply({ ...a, board_id: expected }, tokenB));
        await f.api.refreshBoardsForAutoFollow();
        expect(f.callServerTool).toHaveBeenNthCalledWith(1, "team_ui_bootstrap", { view_token: tokenA, include_archived: true }, { timeout: 10_000 });
        if (expected === "none") {
          expect(f.callServerTool).toHaveBeenCalledTimes(1);
          expect(f.state.boardId).toBe(current.board_id);
        } else {
          expect(f.callServerTool).toHaveBeenCalledTimes(2);
          expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_select_board", {
            workspace_root: a.workspace_root, board_id: expected, view_token: tokenA,
          });
          expect(f.state.boardId).toBe(expected);
        }
      },
    );

    it("never leaves a running board for a same-project automatic recommendation", async () => {
      const f = draftFixture({ useRealReaders: true });
      const target = { ...b, workspace_root: a.workspace_root };
      expect(f.api.installBoardResult(reply(a, tokenA))).toBe(true);
      f.api.applySnapshot(f.views.readSnapshot({ board_id: a.board_id, nodes: [{ ...ALICE, state: "coding" }] }), true);
      f.state.autoFollowLatestBoard = true;
      f.callServerTool.mockClear();
      f.callServerTool.mockResolvedValueOnce(reply(a, tokenA, {
        boards: [a, target], recommended_board_id: target.board_id, recommended_workspace_root: target.workspace_root,
      }));
      await f.api.refreshBoardsForAutoFollow();
      expect(f.callServerTool).toHaveBeenCalledTimes(1);
      expect(f.state).toMatchObject({ boardId: a.board_id, token: tokenA });
    });

    it("still follows a background workspace change in an idle default-opened panel", async () => {
      const f = draftFixture({ useRealReaders: true });
      expect(f.api.installBoardResult(reply(a, tokenA))).toBe(true);
      f.api.applySnapshot(f.views.readSnapshot({ board_id: a.board_id, nodes: [idle] }), true);
      f.callServerTool.mockResolvedValueOnce(reply(a, tokenA, {
        workspace_changed: true, active_workspace_root: b.workspace_root, boards: [], workspaces: scopes,
      }));
      await f.api.refreshBoardsForAutoFollow();
      expect(f.state.token).toBeNull();
      expect(f.state.workspaceRoot).toBe(b.workspace_root);
      expect(f.state.boards).toEqual([]);
    });
  });

  describe("R2 compact-open draft ownership", () => {
    const board = "A", rootA = "/project-a", rootB = "/project-b";
    const token = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
    const tokenA = token(1), tokenB = token(2), returnA = token(3), returnB = token(4);
    type Fixture = ReturnType<typeof draftFixture>;

    function typeDrafts(f: Fixture, direct: string, relay: string) {
      f.showSnapshot(board, ALICE.id);
      f.typeInto(direct);
      f.showSnapshot(board, LEAD.id);
      f.typeInto(relay);
    }

    function expectDrafts(f: Fixture, direct: string, relay: string) {
      expect({ direct: f.state.drafts[ALICE.id] ?? "", relay: f.state.relayDrafts[LEAD.id] ?? "" }).toEqual({ direct, relay });
    }

    async function openOtherProject(f: Fixture) {
      const pending = f.openCompact(tokenB);
      expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: "" });
      expectDrafts(f, "", "");
      typeDrafts(f, "B direct", "B relay");
      pending.resolve(f.boardResult(board, rootB, tokenB));
      await flush();
      expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: rootB });
      expectDrafts(f, "B direct", "B relay");
    }

    it.each(["before leaving A", "after leaving A"] as const)("restores both drafts with a fresh token when confirmation arrives %s", async timing => {
      const f = draftFixture({ useRealReaders: true });
      const pending = f.openCompact(tokenA);
      expect(f.state).toMatchObject({ token: tokenA, boardId: board, workspaceRoot: "" });
      typeDrafts(f, "A direct", "A relay");
      expectDrafts(f, "A direct", "A relay");
      const reply = f.boardResult(board, rootA, tokenA);
      if (timing === "before leaving A") {
        pending.resolve(reply);
        await flush();
        expect(f.state).toMatchObject({ token: tokenA, workspaceRoot: rootA });
      }
      await openOtherProject(f);
      if (timing === "after leaving A") {
        const { sessionGeneration, snapshot, boards, workspaces } = f.state;
        const input = f.composer();
        const starts = f.startLiveSync.mock.calls.length, polls = f.runPoll.mock.calls.length;
        pending.resolve({ ...reply, structuredContent: {
          ...reply.structuredContent, boards: [{ board_id: board, workspace_root: rootA }], workspaces: [{ workspace_root: rootA }],
        } });
        await flush();
        expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: rootB, sessionGeneration });
        expect(f.state.snapshot).toBe(snapshot);
        expect(f.state.boards).toBe(boards);
        expect(f.state.workspaces).toBe(workspaces);
        expect(f.composer()).toBe(input);
        expect(input.value).toBe("B relay");
        expect(f.startLiveSync).toHaveBeenCalledTimes(starts);
        expect(f.runPoll).toHaveBeenCalledTimes(polls);
      }
      expectDrafts(f, "B direct", "B relay");
      f.showBoard(board, ALICE.id, rootA, returnA);
      expect(f.state).toMatchObject({ token: returnA, workspaceRoot: rootA });
      expectDrafts(f, "A direct", "A relay");
      expect(f.composer().value).toBe("A direct");
      f.showSnapshot(board, LEAD.id);
      expect(f.composer().value).toBe("A relay");
      f.showBoard(board, LEAD.id, rootB, returnB);
      expectDrafts(f, "B direct", "B relay");
    });

    it.each([
      ["a different token", board, rootA, tokenB, false],
      ["a different board", "another-board", rootA, tokenA, false],
      ["no reply credential", board, rootA, null, false],
      ["no confirmed root", board, "", tokenA, false],
      ["an error reply", board, rootA, tokenA, true],
      ["an unbound request", board, rootA, tokenA, false],
    ] as const)("rejects offline draft promotion with %s", async (reason, replyBoard, replyRoot, replyToken, isError) => {
      const f = draftFixture({ useRealReaders: true });
      let pending = f.openCompact(tokenA);
      typeDrafts(f, "unconfirmed direct", "unconfirmed relay");
      if (reason === "an unbound request") {
        pending.reject(new Error("bound bootstrap unavailable"));
        await flush();
        pending = deferred();
        f.callServerTool.mockReturnValueOnce(pending.promise);
        void f.api.recoverBoard();
        expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", {});
      }
      await openOtherProject(f);
      const { structuredContent, _meta } = f.boardResult(replyBoard, replyRoot, replyToken ?? undefined);
      pending.resolve({
        structuredContent: { ...structuredContent, active_workspace_root: rootA },
        ...(replyToken ? { _meta } : {}), ...(isError ? { isError } : {}),
      });
      await flush();
      expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: rootB });
      expectDrafts(f, "B direct", "B relay");
      f.showBoard(board, ALICE.id, rootA, returnA);
      expectDrafts(f, "", "");
      if (replyBoard !== board) {
        f.showBoard(replyBoard, ALICE.id, rootA, token(5));
        expectDrafts(f, "", "");
      }
    });

    it("does not promote an offline draft or restart the live view after disposal", async () => {
      const f = draftFixture({ useRealReaders: true });
      const pending = f.openCompact(tokenA);
      typeDrafts(f, "closed direct", "closed relay");
      await openOtherProject(f);
      const cached = f.stash.keys();
      const { sessionGeneration, snapshot } = f.state;
      f.state.destroyed = true;
      f.startLiveSync.mockClear();
      f.runPoll.mockClear();
      pending.resolve(f.boardResult(board, rootA, tokenA));
      await flush();
      expect(f.stash.keys()).toEqual(cached);
      expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: rootB, sessionGeneration });
      expect(f.state.snapshot).toBe(snapshot);
      expectDrafts(f, "B direct", "B relay");
      expect(f.startLiveSync).not.toHaveBeenCalled();
      expect(f.runPoll).not.toHaveBeenCalled();
    });

    it.each(["cleared", "sent before confirmation", "sent after confirmation", "refused after confirmation"] as const)("does not resurrect older drafts when both channels were %s", async disposition => {
      const f = draftFixture({ useRealReaders: true });
      f.showBoard(board, ALICE.id, rootA, token(5));
      typeDrafts(f, "older saved direct", "older saved relay");
      const pending = f.openCompact(tokenA);
      typeDrafts(f, "provisional direct", "provisional relay");
      const sends: Array<ReturnType<typeof deferred>> = [];
      if (disposition === "cleared") {
        typeDrafts(f, "", "");
      } else {
        sends.push(f.startPending("relay"));
        f.showSnapshot(board, ALICE.id);
        sends.push(f.startPending("send"));
      }
      f.showSnapshot(board, BOB.id);
      f.typeInto("independent unsent draft");
      await openOtherProject(f);
      if (disposition === "sent before confirmation") {
        for (const send of sends) send.resolve({});
        await flush();
      }
      pending.resolve(f.boardResult(board, rootA, tokenA));
      await flush();
      if (disposition === "sent after confirmation" || disposition === "refused after confirmation") {
        for (const send of sends) send.resolve({ isError: disposition === "refused after confirmation" });
        await flush();
      }
      expectDrafts(f, "B direct", "B relay");
      f.showBoard(board, ALICE.id, rootA, returnA);
      if (disposition === "refused after confirmation") expectDrafts(f, "provisional direct", "provisional relay");
      else expectDrafts(f, "", "");
      expect(f.state.drafts[BOB.id]).toBe("independent unsent draft");
    });

    it.each(["newer edits", "a newer clear", "a newer send", "edits through an older send failure", "edits on reopened A"] as const)("preserves %s while recovering untouched provisional slots", async mode => {
      const f = draftFixture({ useRealReaders: true });
      const pending = f.openCompact(tokenA);
      typeDrafts(f, "older direct", "older relay");
      f.showSnapshot(board, ALICE.id);
      const oldSend = mode === "edits through an older send failure" ? f.startPending("send") : undefined;
      f.showSnapshot(board, BOB.id);
      f.typeInto("untouched provisional draft");
      await openOtherProject(f);
      f.showBoard(board, ALICE.id, rootA, returnA);
      expectDrafts(f, "", "");
      typeDrafts(f, "newer direct", "newer relay");
      if (mode === "a newer clear") typeDrafts(f, "", "");
      const sends: Array<ReturnType<typeof deferred>> = [];
      if (mode === "a newer send") {
        sends.push(f.startPending("relay"));
        f.showSnapshot(board, ALICE.id);
        sends.push(f.startPending("send"));
      }
      if (mode !== "edits on reopened A") f.showBoard(board, LEAD.id, rootB, returnB);
      for (const send of sends) send.resolve({});
      oldSend?.reject(new Error("older send failed off-board"));
      await flush();
      pending.resolve(f.boardResult(board, rootA, tokenA));
      await flush();
      if (mode === "edits on reopened A") {
        expect(f.state).toMatchObject({ token: returnA, workspaceRoot: rootA });
        expectDrafts(f, "newer direct", "newer relay");
        expect(f.state.drafts[BOB.id]).toBeUndefined();
        f.showBoard(board, LEAD.id, rootB, returnB);
      }
      expectDrafts(f, "B direct", "B relay");
      f.showBoard(board, ALICE.id, rootA, token(5));
      if (mode === "a newer clear" || mode === "a newer send") expectDrafts(f, "", "");
      else expectDrafts(f, "newer direct", "newer relay");
      expect(f.state.drafts[BOB.id]).toBe("untouched provisional draft");
    });

    it.each([["selectBoard", false], ["switchWorkspace", false], ["selectBoard", true]] as const)("keeps A's confirmed drafts when %s is still in flight (rejected: %s)", async (route, rejected) => {
      const f = draftFixture({ useRealReaders: true });
      const rootReply = f.openCompact(tokenA);
      typeDrafts(f, "A direct", "A relay");
      const { snapshot } = f.state;
      const input = f.composer();
      input.focus();
      const selection = deferred();
      f.callServerTool.mockReturnValueOnce(selection.promise);
      const choosing = route === "selectBoard"
        ? f.api.selectBoard({ board_id: board, workspace_root: rootB, task_count: 0 }, { manual: true })
        : f.api.switchWorkspace(rootB);
      expect(f.callServerTool).toHaveBeenLastCalledWith(
        route === "selectBoard" ? "team_ui_select_board" : "team_ui_bootstrap",
        route === "selectBoard" ? { view_token: tokenA, board_id: board, workspace_root: rootB }
          : { view_token: tokenA, switch_workspace_root: rootB },
      );
      const { selectingBoardVersion } = f.state;
      expect(selectingBoardVersion).toEqual(expect.any(Number));
      rootReply.resolve(f.boardResult(board, rootA, tokenA));
      await flush();
      expect(f.state).toMatchObject({ token: tokenA, boardId: board, selectingBoardVersion });
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.doc.activeElement).toBe(input);
      expectDrafts(f, "A direct", "A relay");
      selection.resolve(rejected ? { isError: true } : f.boardResult(board, rootB, tokenB));
      await choosing;
      if (rejected) {
        expect(f.state).toMatchObject({ token: tokenA, workspaceRoot: rootA });
        expect(f.state.selectingBoardVersion).toBeUndefined();
        expect(f.state.snapshot).toBe(snapshot);
        expect(f.doc.activeElement).toBe(input);
        expectDrafts(f, "A direct", "A relay");
        f.showBoard(board, ALICE.id, rootB, tokenB);
      }
      expect(f.state).toMatchObject({ token: tokenB, workspaceRoot: rootB });
      expectDrafts(f, "", "");
      typeDrafts(f, "B direct", "B relay");
      f.showBoard(board, ALICE.id, rootA, returnA);
      expectDrafts(f, "A direct", "A relay");
      f.showBoard(board, LEAD.id, rootB, returnB);
      expectDrafts(f, "B direct", "B relay");
    });

    it.each([false, true])("confirms the live binding after applying the real first snapshot (with a directory request: %s)", async withDirectory => {
      const f = draftFixture({ useRealReaders: true });
      const pending = f.openCompact(tokenA);
      const directory = deferred();
      if (withDirectory) f.callServerTool.mockReturnValueOnce(directory.promise);
      const before = f.state.sessionGeneration;
      f.showSnapshot(board, ALICE.id, true, withDirectory);
      if (withDirectory) expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: tokenA }, expect.anything());
      expect(f.state.sessionGeneration).not.toBe(before);
      f.typeInto("typed after first snapshot");
      const { snapshot, sessionGeneration } = f.state;
      const input = f.composer();
      const starts = f.startLiveSync.mock.calls.length;
      pending.resolve(f.boardResult(board, rootA, tokenA));
      await flush();
      if (withDirectory) directory.reject(new Error("directory unavailable"));
      expect(f.state).toMatchObject({ token: tokenA, boardId: board, workspaceRoot: rootA, sessionGeneration });
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.composer()).toBe(input);
      expect(input.value).toBe("typed after first snapshot");
      expect(f.startLiveSync).toHaveBeenCalledTimes(starts);
    });

    it.each([false, true])("only a bound directory confirms departed A (destroyed: %s)", async destroyed => {
      const f = draftFixture({ useRealReaders: true });
      f.openCompact(tokenA).reject(new Error("initial recovery failed"));
      typeDrafts(f, "A direct", "A relay");
      await flush();
      const directory = deferred();
      f.callServerTool.mockReturnValueOnce(directory.promise);
      const refreshing = f.api.refreshBoardsForAutoFollow(false);
      expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: tokenA }, expect.anything());
      await openOtherProject(f);
      const { snapshot, boards, workspaces } = f.state;
      const cached = f.stash.keys();
      f.state.destroyed = destroyed;
      f.updateSettingsPanels.mockClear();
      directory.resolve(f.boardResult(board, rootA, tokenA));
      await refreshing;
      expect(f.state).toMatchObject({ token: tokenB, boardId: board, workspaceRoot: rootB });
      expect(f.state.snapshot).toBe(snapshot);
      expect(f.state.boards).toBe(boards);
      expect(f.state.workspaces).toBe(workspaces);
      expect(f.updateSettingsPanels).not.toHaveBeenCalled();
      expectDrafts(f, "B direct", "B relay");
      if (destroyed) expect(f.stash.keys()).toEqual(cached);
      else {
        f.showBoard(board, ALICE.id, rootA, returnA);
        expectDrafts(f, "A direct", "A relay");
      }
    });
  });

  describe.each([{ action: "send", member: ALICE.id }, { action: "relay", member: LEAD.id }] as const)("disposal during $action", ({ action, member }) => {
    it.each(["success", "refusal", "exception", "restored maps"] as const)("does not write live drafts or notify on late %s", async outcome => {
      const f = draftFixture();
      f.showBoard("A", member);
      f.typeInto("pending at teardown");
      const pending = f.startPending(action);
      if (outcome === "restored maps") {
        const original = action === "send" ? f.state.drafts : f.state.relayDrafts;
        f.showBoard("B", member);
        f.showBoard("A", member, "/w", "fresh-view-token");
        expect(action === "send" ? f.state.drafts : f.state.relayDrafts).not.toBe(original);
      }
      const direct = { ...f.state.drafts }, relay = { ...f.state.relayDrafts };
      const input = f.composer(), inputValue = input.value;
      f.state.destroyed = true;
      f.showToast.mockClear();
      f.setWindowTimeout.mockClear();
      if (outcome === "exception") pending.reject(new Error("request closed"));
      else pending.resolve({ isError: outcome === "refusal" || (outcome === "restored maps" && action === "send") });
      await flush();
      expect.soft(f.state.drafts).toEqual(direct);
      expect.soft(f.state.relayDrafts).toEqual(relay);
      expect.soft(input.value).toBe(inputValue);
      expect.soft(f.showToast).not.toHaveBeenCalled();
      expect(f.setWindowTimeout).not.toHaveBeenCalled();
    });
  });

  it("syncs a restored known-root draft into an already mounted untouched composer", async () => {
    const f = draftFixture();
    f.showBoard("A");
    f.typeInto("known-root recovery");
    const bootstrap = f.openCompact("view-a");
    f.showSnapshot("A");
    const input = f.composer();
    expect(input.value).toBe("");
    bootstrap.resolve(f.boardResult("A", "/w", "view-a"));
    await flush();
    expect(f.composer()).toBe(input);
    expect(input.value).toBe("known-root recovery");
  });

  it.each([
    { member: ALICE.id, action: "send", accepted: true },
    { member: ALICE.id, action: "send", accepted: false },
    { member: LEAD.id, action: "relay", accepted: true },
    { member: LEAD.id, action: "relay", accepted: false },
  ] as const)("settles a provisional $action after confirming the root (accepted: $accepted)", async ({ member, action, accepted }) => {
    const f = draftFixture();
    f.showBoard("A", member);
    f.typeInto("old known-root draft");
    const bootstrap = f.openCompact("view-a");
    f.showSnapshot("A", member);
    f.typeInto("new pending draft");
    const request = f.startPending(action);
    if (action === "send") expect(f.composer().value).toBe("");
    bootstrap.resolve(f.boardResult("A", "/w", "view-a"));
    await flush();
    expect(f.state.workspaceRoot).toBe("/w");
    expect(f.composer().value).toBe(action === "send" ? "" : "new pending draft");
    request.resolve(accepted ? {} : { isError: true });
    await flush();
    expect(f.composer().value).toBe(accepted ? "" : "new pending draft");
    f.showBoard("A", member, "/other");
    expect(f.composer().value).toBe("");
    f.showBoard("A", member);
    expect(f.composer().value).toBe(accepted ? "" : "new pending draft");
  });

  it("settles a parked provisional send without restoring an older known draft at confirmation", async () => {
    const f = draftFixture();
    f.showBoard("A");
    f.typeInto("old known-root draft");
    const older = f.openCompact("view-a");
    f.showSnapshot("A");
    f.typeInto("sent from first root");
    const send = f.startPending("send");
    const other = f.openCompact("view-b");
    f.showSnapshot("A");
    f.typeInto("other project stays private");
    send.resolve({});
    older.resolve(f.boardResult("A", "/w", "view-a"));
    other.resolve(f.boardResult("A", "/other", "view-b"));
    await flush();
    expect(f.composer().value).toBe("other project stays private");
    const reopened = f.openCompact("view-a");
    f.showSnapshot("A");
    expect(f.composer().value).toBe("");
    reopened.resolve(f.boardResult("A", "/w", "view-a"));
    await flush();
    expect(f.state.workspaceRoot).toBe("/w");
    expect(f.composer().value).toBe("");
  });

  it("keeps editing and retries a bound bootstrap that fails or returns the wrong identity", async () => {
    const f = draftFixture();
    const bootstrap = f.openCompact("view-a");
    f.showSnapshot("A");
    f.typeInto("keep during recovery");
    bootstrap.reject(new Error("offline"));
    await flush();
    for (const wrong of [f.boardResult("A", "/other", "view-b"), f.boardResult("B", "/other", "view-a")]) {
      f.callServerTool.mockResolvedValueOnce(wrong);
      await f.api.recoverBoard("view-a");
      expect(f.state).toMatchObject({ token: "view-a", boardId: "A", workspaceRoot: "", statusKind: "none" });
      expect(f.composer().value).toBe("keep during recovery");
    }
    f.callServerTool.mockResolvedValueOnce(f.boardResult("A", "/w", "view-a"));
    await f.api.recoverBoard("view-a");
    expect(f.state.workspaceRoot).toBe("/w");
    expect(f.composer().value).toBe("keep during recovery");
  });

  it("treats a no-token manual open as a directory refresh, not a board reset", async () => {
    const f = draftFixture();
    f.showBoard("A");
    f.typeInto("intact in the existing tab");
    const token = f.state.token;
    const input = f.composer();
    f.callServerTool.mockResolvedValueOnce(f.boardResult("A"));
    f.api.handleToolResult({ structuredContent: { needs_selection: true } });
    await flush();
    expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_bootstrap", { view_token: token });
    expect(f.state).toMatchObject({ token, workspaceRoot: "/w", statusKind: "none" });
    expect(f.composer()).toBe(input);
    expect(input.value).toBe("intact in the existing tab");
  });

  it("does not restart a disposed view with a late bootstrap or compact tool result", async () => {
    const f = draftFixture();
    const pending = f.openCompact("view-a");
    f.showSnapshot("A");
    f.typeInto("closed view draft");
    const { sessionGeneration, snapshot } = f.state;
    f.state.destroyed = true;
    f.startLiveSync.mockClear();
    f.runPoll.mockClear();
    f.callServerTool.mockClear();
    pending.resolve(f.boardResult("A", "/w", "view-a"));
    f.api.handleToolResult(f.boardResult("A", "", "view-b"));
    await flush();
    expect(f.state).toMatchObject({ token: "view-a", workspaceRoot: "", sessionGeneration });
    expect(f.state.snapshot).toBe(snapshot);
    expect(f.state.drafts[ALICE.id]).toBe("closed view draft");
    expect(f.startLiveSync).not.toHaveBeenCalled();
    expect(f.runPoll).not.toHaveBeenCalled();
    expect(f.callServerTool).not.toHaveBeenCalled();
  });

  it("does not resurrect a manually cleared direct message after A-B-A round-trips", () => {
    const { state, showBoard, composer, typeInto } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id);
    typeInto("UNSENT-LAST-123");
    expect(state.drafts[key]).toBe("UNSENT-LAST-123");
    // First round-trip A→B→A restores the last unsent message.
    showBoard("B", ALICE.id);
    expect(Object.keys(state.drafts)).toHaveLength(0);
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("UNSENT-LAST-123");
    expect(composer().value).toBe("UNSENT-LAST-123");
    // Clear the last item, then round-trip again: the old text must stay gone.
    typeInto("");
    expect(state.drafts[key] ?? "").toBe("");
    showBoard("B", ALICE.id);
    expect(Object.keys(state.drafts)).toHaveLength(0);
    showBoard("A", ALICE.id);
    expect(state.drafts[key] ?? "").toBe("");
    expect(composer().value).toBe("");
  });

  it("does not resurrect a sent direct message after A-B-A round-trips", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id);
    typeInto("SENT-LAST-456");
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("SENT-LAST-456");
    callServerTool.mockResolvedValueOnce({ structuredContent: {} });
    clickAction("send");
    await flush();
    expect(callServerTool).toHaveBeenCalledWith("team_ui_member_action", expect.objectContaining({ action: "message", message: "SENT-LAST-456" }));
    expect(state.drafts[key] ?? "").toBe("");
    showBoard("B", ALICE.id);
    expect(Object.keys(state.drafts)).toHaveLength(0);
    showBoard("A", ALICE.id);
    expect(state.drafts[key] ?? "").toBe("");
    expect(composer().value).toBe("");
  });

  it("does not resurrect a manually cleared lead-relay draft after A-B-A round-trips", () => {
    const { state, showBoard, composer, typeInto } = draftFixture();
    const key = LEAD.id;
    showBoard("A", LEAD.id);
    typeInto("RELAY-LAST-789");
    expect(state.relayDrafts[key]).toBe("RELAY-LAST-789");
    showBoard("B", LEAD.id);
    expect(Object.keys(state.relayDrafts)).toHaveLength(0);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key]).toBe("RELAY-LAST-789");
    expect(composer().value).toBe("RELAY-LAST-789");
    typeInto("");
    expect(state.relayDrafts[key] ?? "").toBe("");
    showBoard("B", LEAD.id);
    expect(Object.keys(state.relayDrafts)).toHaveLength(0);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key] ?? "").toBe("");
    expect(composer().value).toBe("");
  });

  it("does not resurrect a relayed lead draft after A-B-A round-trips", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = LEAD.id;
    showBoard("A", LEAD.id);
    typeInto("RELAY-SENT-321");
    showBoard("B", LEAD.id);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key]).toBe("RELAY-SENT-321");
    callServerTool.mockResolvedValueOnce({ structuredContent: {} });
    clickAction("relay");
    await flush();
    expect(callServerTool).toHaveBeenCalledWith(expect.objectContaining({ role: "user" }));
    expect(state.relayDrafts[key] ?? "").toBe("");
    showBoard("B", LEAD.id);
    expect(Object.keys(state.relayDrafts)).toHaveLength(0);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key] ?? "").toBe("");
    expect(composer().value).toBe("");
  });

  it("keeps the unsent direct message after a failed send and a board round-trip", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id);
    typeInto("KEEP-DIRECT-FAIL");
    callServerTool.mockResolvedValueOnce({ isError: true });
    clickAction("send");
    await flush();
    expect(state.drafts[key]).toBe("KEEP-DIRECT-FAIL");
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("KEEP-DIRECT-FAIL");
    expect(composer().value).toBe("KEEP-DIRECT-FAIL");
  });

  it("keeps the unsent lead-relay draft after a failed host relay and a board round-trip", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = LEAD.id;
    showBoard("A", LEAD.id);
    typeInto("KEEP-RELAY-FAIL");
    callServerTool.mockRejectedValueOnce(new Error("host offline"));
    clickAction("relay");
    await flush();
    expect(state.relayDrafts[key]).toBe("KEEP-RELAY-FAIL");
    showBoard("B", LEAD.id);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key]).toBe("KEEP-RELAY-FAIL");
    expect(composer().value).toBe("KEEP-RELAY-FAIL");
  });

  it("keeps text typed before a direct send returns and never revives the sent original", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id);
    typeInto("FIRST-DIRECT");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("send");
    await flush(2);
    typeInto("NEXT-DIRECT");
    expect(state.drafts[key]).toBe("NEXT-DIRECT");
    pending.resolve({ structuredContent: {} });
    await flush();
    expect(state.drafts[key]).toBe("NEXT-DIRECT");
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("NEXT-DIRECT");
    expect(composer().value).toBe("NEXT-DIRECT");
    expect(JSON.stringify(state.drafts)).not.toContain("FIRST-DIRECT");
  });

  it("keeps text typed before a relay send returns and never revives the relayed original", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    const key = LEAD.id;
    showBoard("A", LEAD.id);
    typeInto("FIRST-RELAY");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("relay");
    await flush(2);
    typeInto("NEXT-RELAY");
    expect(state.relayDrafts[key]).toBe("NEXT-RELAY");
    pending.resolve({ structuredContent: {} });
    await flush();
    expect(state.relayDrafts[key]).toBe("NEXT-RELAY");
    showBoard("B", LEAD.id);
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[key]).toBe("NEXT-RELAY");
    expect(composer().value).toBe("NEXT-RELAY");
    expect(JSON.stringify(state.relayDrafts)).not.toContain("FIRST-RELAY");
  });

  it("keeps other members and relay drafts while the cleared last draft stays gone", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    showBoard("A", ALICE.id);
    typeInto("SEND-ALICE");
    showBoard("A", BOB.id);
    typeInto("KEEP-BOB");
    showBoard("A", LEAD.id);
    typeInto("KEEP-LEAD");
    showBoard("A", ALICE.id);
    callServerTool.mockResolvedValueOnce({ structuredContent: {} });
    clickAction("send");
    await flush();
    expect(state.drafts[ALICE.id] ?? "").toBe("");
    showBoard("B", ALICE.id);
    expect(Object.keys(state.drafts)).toHaveLength(0);
    showBoard("A", ALICE.id);
    expect(state.drafts[ALICE.id] ?? "").toBe("");
    expect(state.drafts[BOB.id]).toBe("KEEP-BOB");
    expect(state.relayDrafts[LEAD.id]).toBe("KEEP-LEAD");
    expect(composer().value).toBe("");
  });

  it("invalidates only the cleared board when board ids collide across workspaces", () => {
    const { state, showBoard, composer, typeInto } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id, "/w");
    typeInto("WS-W-DRAFT");
    showBoard("A", ALICE.id, "/other");
    expect(state.drafts[key] ?? "").toBe("");
    typeInto("WS-OTHER-DRAFT");
    showBoard("B", ALICE.id, "/w");
    showBoard("A", ALICE.id, "/w");
    expect(state.drafts[key]).toBe("WS-W-DRAFT");
    typeInto("");
    showBoard("B", ALICE.id, "/w");
    expect(Object.keys(state.drafts)).toHaveLength(0);
    showBoard("A", ALICE.id, "/w");
    expect(state.drafts[key] ?? "").toBe("");
    expect(composer().value).toBe("");
    showBoard("A", ALICE.id, "/other");
    expect(state.drafts[key]).toBe("WS-OTHER-DRAFT");
  });

  it("keeps a stashed draft through consecutive resets and temporary empty maps during reconnect", () => {
    const { state, api, showBoard, composer, typeInto } = draftFixture();
    const key = ALICE.id;
    showBoard("A", ALICE.id);
    typeInto("RESET-SURVIVOR");
    api.clearSessionState();
    expect(Object.keys(state.drafts)).toHaveLength(0);
    api.clearSessionState();
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("RESET-SURVIVOR");
    expect(composer().value).toBe("RESET-SURVIVOR");
    showBoard("B", ALICE.id);
    api.clearSessionState();
    api.clearSessionState();
    showBoard("B", ALICE.id);
    expect(state.drafts[key] ?? "").toBe("");
    showBoard("A", ALICE.id);
    expect(state.drafts[key]).toBe("RESET-SURVIVOR");
  });

  it("keeps auto-follow protection for either draft map until the last draft is cleared", () => {
    const { state, api, showBoard, typeInto, hasSettingsDraft } = draftFixture();
    showBoard("A", ALICE.id);
    expect(api.hasUnsavedDraft()).toBe(false);
    typeInto("AUTO-DIRECT");
    expect(api.hasUnsavedDraft()).toBe(true);
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(api.hasUnsavedDraft()).toBe(true);
    typeInto("   ");
    expect(api.hasUnsavedDraft()).toBe(false);
    showBoard("A", LEAD.id);
    typeInto("AUTO-RELAY");
    expect(api.hasUnsavedDraft()).toBe(true);
    typeInto("");
    expect(api.hasUnsavedDraft()).toBe(false);
    hasSettingsDraft.mockReturnValue(true);
    expect(api.hasUnsavedDraft()).toBe(true);
    expect(state.relayDrafts[LEAD.id] ?? "").toBe("");
  });

  it("keeps the draft stash bounded and does not evict other boards for an empty live snapshot", () => {
    const { views } = mount();
    const { DraftStash, boardDraftKey } = views;
    const stash = new DraftStash();
    const blank = { drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {} };
    for (let index = 0; index < 13; index += 1) {
      stash.stow(boardDraftKey("/w", "b" + index), { ...blank, drafts: { a: "v" + index } });
    }
    expect(stash.size()).toBe(12);
    const target = { drafts: {} as Record<string, string>, draftVersions: {} as Record<string, number>, relayDrafts: {} as Record<string, string>, relayDraftVersions: {} as Record<string, number> };
    expect(stash.restore(boardDraftKey("/w", "b0"), target)).toBe(false);
    expect(stash.restore(boardDraftKey("/w", "b12"), target)).toBe(true);
    expect(target.drafts.a).toBe("v12");
    expect(stash.stow(boardDraftKey("/w", "b12"), blank)).toBe(false);
    expect(stash.size()).toBeLessThanOrEqual(12);
    expect(stash.restore(boardDraftKey("/w", "b1"), target)).toBe(true);
    expect(target.drafts.a).toBe("v1");
  });

  it.each(["isError", "reject"] as const)("restores an in-flight direct draft after switching boards and failing (%s)", async mode => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    showBoard("A", ALICE.id);
    typeInto("KEEP");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("send");
    await flush(2);
    expect(state.drafts[ALICE.id] ?? "").toBe("");
    showBoard("B", ALICE.id);
    if (mode === "isError") pending.resolve({ isError: true });
    else pending.reject(new Error("offline"));
    await flush();
    showBoard("A", ALICE.id);
    expect(state.drafts[ALICE.id]).toBe("KEEP");
    expect(composer().value).toBe("KEEP");
  });

  it("does not resurrect an in-flight direct draft that succeeds while another board is active", async () => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    showBoard("A", ALICE.id);
    typeInto("KEEP");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("send");
    await flush(2);
    showBoard("B", ALICE.id);
    typeInto("B-SAME-KEY");
    pending.resolve({ structuredContent: {} });
    await flush();
    expect(state.drafts[ALICE.id]).toBe("B-SAME-KEY");
    showBoard("A", ALICE.id);
    expect(state.drafts[ALICE.id] ?? "").toBe("");
    expect(composer().value).toBe("");
  });

  it.each(["success", "isError", "reject"] as const)("keeps new input and the other board draft when an old direct send settles late (%s)", async outcome => {
    const { state, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    showBoard("A", ALICE.id);
    typeInto("OLD-REQ");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("send");
    await flush(2);
    showBoard("B", ALICE.id);
    typeInto("B-KEEP");
    showBoard("A", ALICE.id);
    typeInto("NEW");
    if (outcome === "success") pending.resolve({ structuredContent: {} });
    else if (outcome === "isError") pending.resolve({ isError: true });
    else pending.reject(new Error("offline"));
    await flush();
    expect(state.drafts[ALICE.id]).toBe("NEW");
    expect(composer().value).toBe("NEW");
    expect(JSON.stringify(state.drafts)).not.toContain("OLD-REQ");
    showBoard("B", ALICE.id);
    expect(state.drafts[ALICE.id]).toBe("B-KEEP");
    showBoard("A", ALICE.id);
    expect(state.drafts[ALICE.id]).toBe("NEW");
  });

  it.each(["on A", "off A"] as const)("does not let an old relay success clear a re-created draft (%s)", async settled => {
    const { state, showBoard, composer, typeInto, startPending } = draftFixture();
    showBoard("A", LEAD.id);
    typeInto("OLD");
    const request = startPending("relay");
    expect(composer().value).toBe("OLD"); // Relay must not clear optimistically.
    typeInto("");
    showBoard("B", LEAD.id);
    typeInto("B-KEEP");
    showBoard("A", LEAD.id);
    expect(composer().value).toBe("");
    typeInto("NEW");
    if (settled === "off A") showBoard("B", LEAD.id);

    request.resolve({});
    await flush();
    if (settled === "off A") {
      expect(composer().value).toBe("B-KEEP");
      showBoard("A", LEAD.id);
    }
    expect(state.relayDrafts[LEAD.id]).toBe("NEW");
    expect(composer().value).toBe("NEW");
  });

  describe.each(["round-trip", "round-trip after explicit clear"] as const)("direct draft identity after %s", route => {
    it.each([
      ["NEW", "success"], ["NEW", "isError"], ["NEW", "reject"],
      ["OLD", "success"], ["OLD", "isError"], ["OLD", "reject"],
    ] as const)("keeps independently typed %s when the old send settles (%s)", async (replacement, outcome) => {
      const { state, showBoard, composer, typeInto, startPending } = draftFixture();
      showBoard("A", ALICE.id);
      typeInto("OLD");
      const request = startPending("send");
      expect(composer().value).toBe("");
      if (route === "round-trip after explicit clear") typeInto("");
      showBoard("B", ALICE.id);
      typeInto("B-KEEP");
      showBoard("A", ALICE.id);
      if (route === "round-trip after explicit clear") expect(composer().value).toBe("");
      typeInto("N");
      typeInto(replacement);

      if (outcome === "success") request.resolve({ structuredContent: {} });
      else if (outcome === "isError") request.resolve({ isError: true });
      else request.reject(new Error("offline"));
      await flush();
      expect(state.drafts[ALICE.id]).toBe(replacement);
      expect(composer().value).toBe(replacement);
      showBoard("B", ALICE.id);
      expect(composer().value).toBe("B-KEEP");
      showBoard("A", ALICE.id);
      expect(composer().value).toBe(replacement);
    });
  });

  it("does not restore an old direct send after a new draft was typed and manually cleared", async () => {
    const { state, showBoard, composer, typeInto, startPending } = draftFixture();
    showBoard("A", ALICE.id);
    typeInto("OLD");
    const request = startPending("send");
    typeInto(""); // Discard the original despite the optimistic blank.
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(composer().value).toBe("");
    typeInto("N");
    typeInto(""); // A different blank must not be treated as the optimistic clear.
    request.reject(new Error("offline"));
    await flush();
    expect(state.drafts[ALICE.id] ?? "").toBe("");
    expect(composer().value).toBe("");
    showBoard("B", ALICE.id);
    showBoard("A", ALICE.id);
    expect(composer().value).toBe("");
  });

  it.each(["on A", "off A"] as const)("never resurrects a successful retry while the first relay is pending or fails (%s)", async settled => {
    const { state, showBoard, composer, typeInto, startPending } = draftFixture();
    showBoard("A", LEAD.id);
    typeInto("OLD");
    const first = startPending("relay");
    showBoard("B", LEAD.id);
    typeInto("B-KEEP");
    showBoard("A", LEAD.id);
    expect(composer().value).toBe("OLD");
    const retry = startPending("relay");
    retry.resolve({});
    await flush();
    expect(composer().value).toBe("");

    let textWhileFirstWasPending = composer().value;
    if (settled === "off A") {
      showBoard("B", LEAD.id);
      showBoard("A", LEAD.id);
      textWhileFirstWasPending = composer().value;
      showBoard("B", LEAD.id);
    }
    first.reject(new Error("late host failure"));
    await flush();
    if (settled === "off A") {
      expect(composer().value).toBe("B-KEEP");
      showBoard("A", LEAD.id);
    }
    expect(state.relayDrafts[LEAD.id] ?? "").toBe("");
    expect(composer().value).toBe("");
    expect(textWhileFirstWasPending).toBe("");
  });

  it("bounds pending sends and ignores a late failure from the oldest evicted request", () => {
    const { views } = mount();
    const fields = {
      workspaceRoot: "/w", boardId: "A", drafts: {} as Record<string, string>,
      draftVersions: {} as Record<string, number>, relayDrafts: {}, relayDraftVersions: {},
    };
    const boardKey = views.boardDraftKey(fields.workspaceRoot, fields.boardId);
    const pendingLimit = 24;
    // Distinct members keep all entries eligible, independently of the board stash limit.
    const requests = Array.from({ length: pendingLimit + 1 }, (_, index) => {
      const memberKey = `member-${index}`;
      fields.drafts[memberKey] = "";
      fields.draftVersions[memberKey] = 2;
      const request = views.registerPendingDraft(fields, {
        boardKey, channel: "direct", memberKey, original: `draft-${index}`, expectedVersion: 2,
      });
      expect(request).not.toBeNull();
      return request;
    });
    expect(views.settlePendingDraft(fields, requests[0], false).restoredLive).toBe(false);
    expect(fields.drafts["member-0"]).toBe("");
    expect(views.settlePendingDraft(fields, requests[pendingLimit], false).restoredLive).toBe(true);
    expect(fields.drafts[`member-${pendingLimit}`]).toBe(`draft-${pendingLimit}`);
  });

  it("keeps an in-flight relay draft across a failed board switch and reconnect without touching other boards", async () => {
    const { state, api, callServerTool, showBoard, composer, typeInto, clickAction } = draftFixture();
    showBoard("A", LEAD.id);
    typeInto("RELAY-KEEP");
    const pending = deferred();
    callServerTool.mockReturnValueOnce(pending.promise);
    clickAction("relay");
    await flush(2);
    showBoard("B", LEAD.id);
    typeInto("B-RELAY");
    pending.reject(new Error("offline"));
    await flush();
    expect(state.relayDrafts[LEAD.id]).toBe("B-RELAY");
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[LEAD.id]).toBe("RELAY-KEEP");
    expect(composer().value).toBe("RELAY-KEEP");
    api.clearSessionState();
    showBoard("A", LEAD.id);
    expect(state.relayDrafts[LEAD.id]).toBe("RELAY-KEEP");
    expect(composer().value).toBe("RELAY-KEEP");
  });
});

const ESTIMATE_POLICY_KEYS = [
  "defaultMaxTurns",
  "readOnlyMaxTurns",
  "continueTurnIncrement",
  "maxAutoContinues",
  "autoContinueMaxTotalTurns",
] as const;
type EstimatePolicyKey = typeof ESTIMATE_POLICY_KEYS[number];
type EstimatePolicyValues = Record<EstimatePolicyKey, number> & { allowLeaderAutoContinue: boolean };

function estimatePolicyValues(overrides: Partial<EstimatePolicyValues> = {}): EstimatePolicyValues {
  return {
    defaultMaxTurns: 60,
    readOnlyMaxTurns: 30,
    continueTurnIncrement: 30,
    maxAutoContinues: 2,
    autoContinueMaxTotalTurns: 120,
    allowLeaderAutoContinue: true,
    ...overrides,
  };
}

function policySnapshotResponse(values: EstimatePolicyValues, patches: {
  globalPatch?: Record<string, number | boolean>;
  workspacePatch?: Record<string, number | boolean>;
  effective?: Record<string, number | boolean>;
  modelPolicies?: Record<string, unknown>;
} = {}) {
  const defaults = { ...values };
  const globalPatch = patches.globalPatch ?? {};
  const workspacePatch = patches.workspacePatch ?? {};
  const effective = patches.effective ?? { ...defaults, ...globalPatch, ...workspacePatch };
  return { structuredContent: { defaults, globalPatch, workspacePatch, effective, modelPolicies: patches.modelPolicies ?? {} } };
}

function installEstimatePolicyDom(base: ReturnType<typeof mount>) {
  const { control, doc } = base;
  const inputs = {} as Record<EstimatePolicyKey, Control>;
  for (const key of ESTIMATE_POLICY_KEYS) {
    const input = control("estimate-" + key);
    input.dataset.policyKey = key;
    control("policyGrid").append(input);
    inputs[key] = input;
  }
  const preview = control("runtimePolicyPreview");
  preview.id = "runtime-policy-preview";
  const scope = control("policyScope");
  scope.value = "global";
  const block = control("runtimePolicyBlock");
  block.append(control("policyGrid"), control("policyStatus"), preview);
  // Older fixtures return undefined for every document query. The real template
  // supplies #runtime-policy-preview; this fixture exposes the same lookup.
  doc.querySelector = (selector: string) => selector === "#runtime-policy-preview" ? preview : undefined;
  return { inputs, preview, scope };
}

interface EstimateFixtureOptions {
  values?: EstimatePolicyValues;
  globalPatch?: Record<string, number | boolean>;
  workspacePatch?: Record<string, number | boolean>;
  effective?: Record<string, number | boolean>;
  modelPolicies?: Record<string, unknown>;
  approval?: unknown;
}

function estimatePolicyFixture(options: EstimateFixtureOptions = {}) {
  const base = mount();
  const { ctx, views, state, callServerTool } = base;
  const { inputs, preview, scope } = installEstimatePolicyDom(base);
  const values = options.values ?? estimatePolicyValues();
  state.approval = options.approval ?? { status: "unknown", settings: null, scope: "global", saving: false, message: "" };
  const policy = views.createRuntimePolicyView(ctx, { runPoll: vi.fn(), applySurfaceStyle: vi.fn() });
  const response = policySnapshotResponse(values, options);
  callServerTool.mockImplementation(async (...callArgs: unknown[]) => {
    if (callArgs[0] === "team_ui_runtime_policy_save") return { structuredContent: {} };
    if (callArgs[0] === "team_ui_runtime_policy_get") return response;
    throw new Error("unexpected tool " + String(callArgs[0]));
  });
  return { ...base, policy, inputs, preview, scope, values, response };
}

type EstimateSettingsView = {
  loadApproval(): Promise<void>;
  loadRuntimePolicy(): Promise<void>;
  updateSettingsPanels(): void;
};

function orchestrationPolicyFixture(options: EstimateFixtureOptions = {}) {
  const base = mount();
  const { ctx, views, state, control, callServerTool } = base;
  const { inputs, preview, scope } = installEstimatePolicyDom(base);
  const lists: Record<string, Control[]> = { tabs: [], connectionTabs: [], themeModeButtons: [], appearanceButtons: [], memberTabs: [] };
  const elements = new Proxy({}, { get: (_target, key: string) => lists[key] ?? control(key) });
  Object.assign(state, {
    approval: { status: "unknown", settings: null, scope: "global", saving: false, message: "" },
    settingsTab: "orchestration", surface: "settings", sidecarEnableArmed: false, sidecarEnabling: false,
    includeArchived: false, connectionScope: "global", connectionTab: "model",
  });
  const view = views.createSettingsView({ ...ctx, elements }, {
    restartAvatarRequest: vi.fn(), setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(), setSurface: vi.fn(), renderTopology: vi.fn(),
    recoverBoard: vi.fn(async () => {}), runPoll: vi.fn(async () => {}), cleanupFinishedBoards: vi.fn(async () => {}),
  }) as unknown as EstimateSettingsView;
  const values = options.values ?? estimatePolicyValues();
  const response = policySnapshotResponse(values, options);
  callServerTool.mockImplementation(async (...callArgs: unknown[]) => {
    const name = callArgs[0];
    if (name === "team_ui_approval_get") {
      return { structuredContent: { mode: "follow-host", workspace_mode: "follow-host", global_mode: "follow-host", source: "default", sidecar_enabled: false } };
    }
    if (name === "team_ui_runtime_policy_get") return response;
    if (name === "team_ui_runtime_policy_save") return { structuredContent: {} };
    throw new Error("unexpected tool " + String(name));
  });
  return { ...base, view, inputs, preview, scope, response };
}

describe("Sidecar configuration clipboard identity", () => {
  const approval = (sidecar_id?: unknown) => ({
    structuredContent: { mode: "follow-host", source: "default", sidecar_enabled: false, sidecar_id },
  });

  it.each(["agent-team/team-wake", "rein1t--agent-team/team-wake"])("copies only the active install key %s", async (id) => {
    const f = orchestrationPolicyFixture();
    f.callServerTool.mockResolvedValueOnce(approval(id));
    await f.view.loadApproval();
    expect(f.control("sidecarEnable").hidden).toBe(false);
    f.control("sidecarCopyBtn").click();
    await flush();
    expect(f.copy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.copy.mock.calls[0]![0])).toEqual({ sidecars: { [id]: { enabled: true } } });
  });

  it.each([undefined, null, "domush--agent-team/team-wake", "rein1t--agent-team/team-wake "])(
    "does not copy or offer to enable an unknown Sidecar ID (%s)", async (id) => {
      const f = orchestrationPolicyFixture();
      f.callServerTool.mockResolvedValueOnce(approval(id));
      await f.view.loadApproval();
      expect(f.control("sidecarEnable").hidden).toBe(true);
      expect(f.control("sidecarCopyBtn").disabled).toBe(true);
      expect(f.control("sidecarEnableBtn").disabled).toBe(true);
      f.control("sidecarCopyBtn").click();
      f.control("sidecarEnableBtn").click();
      await flush();
      expect(f.copy).not.toHaveBeenCalled();
      expect(f.callServerTool.mock.calls.some(([tool]) => tool === "team_ui_sidecar_enable")).toBe(false);
    },
  );
});

function previewText(preview: Control): string {
  return preview.text.replace(/\s+/gu, " ").trim();
}

function roleEstimateLine(preview: Control, role: "编程" | "只读"): string {
  const text = previewText(preview);
  const start = text.indexOf(role + "初始");
  if (start < 0) return "";
  const next = text.indexOf("只读初始", start + role.length);
  return text.slice(start, next > start ? next : undefined);
}

function expectRoleEstimate(preview: Control, role: "编程" | "只读", expected: {
  initial: number;
  maxContinues: number;
  increment: number;
  cap: number;
  expected: number;
  minCap?: number;
}): void {
  const line = roleEstimateLine(preview, role);
  expect(line, `${role} preview line`).not.toBe("");
  expect(line).toContain("Leader");
  expect(line).toMatch(new RegExp(`初始(?:窗口)?[^0-9]{0,4}${expected.initial}\\s*轮`, "u"));
  expect(line).toMatch(new RegExp(`(?:最多可追加|最多可续跑|续跑上限(?:为)?)[^0-9]{0,4}${expected.maxContinues}\\s*次`, "u"));
  expect(line).toMatch(new RegExp(`(?:每次[^0-9]{0,4}|增量[^0-9]{0,4})${expected.increment}\\s*轮`, "u"));
  expect(line).toMatch(new RegExp(`累计上限[^0-9]{0,6}${expected.cap}(?!\\d)`, "u"));
  expect(line).toMatch(new RegExp(`预计(?:可)?追加[^0-9]{0,4}${expected.expected}\\s*次`, "u"));
  if (expected.minCap === undefined) {
    expect(line).not.toContain("至少为");
    expect(line).not.toContain("至少需");
  } else {
    expect(line).toMatch(new RegExp(`至少(?:为|需要)?[^0-9]{0,4}${expected.minCap}(?!\\d)`, "u"));
  }
}

describe("OBS-03a previews unsaved runtime-policy drafts per role", () => {
  it("places the runtime-policy preview outside the collapsed advanced disclosure", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../ui/task-board.html"), "utf8");
    const detailsOpen = html.indexOf('<details class="runtime-policy-advanced" id="runtime-policy-advanced">');
    const detailsClose = html.indexOf("</details>", detailsOpen);
    const previewIndex = html.indexOf('id="runtime-policy-preview"');
    expect(detailsOpen).toBeGreaterThan(-1);
    expect(detailsClose).toBeGreaterThan(detailsOpen);
    expect(previewIndex).toBeGreaterThan(-1);
    expect(previewIndex < detailsOpen || previewIndex > detailsClose).toBe(true);
  });

  const documentedExamples: Array<{
    label: string;
    values: Partial<EstimatePolicyValues>;
    programming: { expected: number; minCap?: number };
    readOnly: { expected: number; minCap?: number };
  }> = [
    { label: "built-in baseline 60/30 with 120 cap", values: { defaultMaxTurns: 60, readOnlyMaxTurns: 30, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 }, programming: { expected: 2 }, readOnly: { expected: 2 } },
    { label: "historical 200/120 with low 120 cap", values: { defaultMaxTurns: 200, readOnlyMaxTurns: 120, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 }, programming: { expected: 0, minCap: 260 }, readOnly: { expected: 0, minCap: 180 } },
    { label: "candidate 120/80 with 180 cap", values: { defaultMaxTurns: 120, readOnlyMaxTurns: 80, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 180 }, programming: { expected: 2 }, readOnly: { expected: 2 } },
    { label: "long-task 200/120 with 260 cap", values: { defaultMaxTurns: 200, readOnlyMaxTurns: 120, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 260 }, programming: { expected: 2 }, readOnly: { expected: 2 } },
  ];
  for (const example of documentedExamples) {
    it(`shows both documented roles: ${example.label}`, async () => {
      const values = estimatePolicyValues(example.values);
      const f = estimatePolicyFixture({ values });
      await f.policy.loadRuntimePolicy();
      expectRoleEstimate(f.preview, "编程", { initial: values.defaultMaxTurns, maxContinues: values.maxAutoContinues, increment: values.continueTurnIncrement, cap: values.autoContinueMaxTotalTurns, ...example.programming });
      expectRoleEstimate(f.preview, "只读", { initial: values.readOnlyMaxTurns, maxContinues: values.maxAutoContinues, increment: values.continueTurnIncrement, cap: values.autoContinueMaxTotalTurns, ...example.readOnly });
      const text = previewText(f.preview);
      expect(text).toContain("当前预览：全局作用域基础策略");
      expect(text).not.toContain("有未保存的改动");
      expect(f.callServerTool).toHaveBeenCalledTimes(1);
    });
  }

  it("separates the programming and read-only lines when their limits differ", async () => {
    const values = estimatePolicyValues({ defaultMaxTurns: 80, readOnlyMaxTurns: 30, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 110 });
    const f = estimatePolicyFixture({ values });
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 80, maxContinues: 2, increment: 30, cap: 110, expected: 1, minCap: 140 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 110, expected: 2 });
  });

  it("recalculates the draft preview on input and submits only changed fields on explicit save", async () => {
    const f = estimatePolicyFixture();
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(f.callServerTool).toHaveBeenCalledTimes(1);

    f.inputs.continueTurnIncrement.value = "40";
    f.inputs.continueTurnIncrement.fire("input");
    await flush(1);
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 40, cap: 120, expected: 1, minCap: 140 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 40, cap: 120, expected: 2 });
    expect(f.callServerTool).toHaveBeenCalledTimes(1);
    expect(f.policy.hasPolicyDraft()).toBe(true);

    f.inputs.defaultMaxTurns.value = "200";
    f.inputs.defaultMaxTurns.fire("input");
    f.inputs.readOnlyMaxTurns.value = "120";
    f.inputs.readOnlyMaxTurns.fire("input");
    f.inputs.continueTurnIncrement.value = "30";
    f.inputs.continueTurnIncrement.fire("input");
    await flush(1);
    expectRoleEstimate(f.preview, "编程", { initial: 200, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 260 });
    expectRoleEstimate(f.preview, "只读", { initial: 120, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 180 });
    expect(f.callServerTool).toHaveBeenCalledTimes(1);

    const updated = estimatePolicyValues({ ...f.values, defaultMaxTurns: 200, readOnlyMaxTurns: 120 });
    f.callServerTool.mockResolvedValueOnce({ structuredContent: {} }).mockResolvedValueOnce(policySnapshotResponse(updated));
    f.control("policySaveBtn").fire("click");
    await flush();
    const saveCall = f.callServerTool.mock.calls.find(call => call[0] === "team_ui_runtime_policy_save");
    expect(saveCall?.[1]).toEqual({ view_token: "a", scope: "global", patch: { defaultMaxTurns: 200, readOnlyMaxTurns: 120 } });
    expect(f.inputs.autoContinueMaxTotalTurns.value).toBe("120");
    expect(f.policy.hasPolicyDraft()).toBe(false);
    expectRoleEstimate(f.preview, "编程", { initial: 200, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 260 });
    expectRoleEstimate(f.preview, "只读", { initial: 120, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 180 });
  });

  const invalidInputs: Array<[EstimatePolicyKey, string]> = [
    ["defaultMaxTurns", ""], ["defaultMaxTurns", "0"], ["defaultMaxTurns", "1001"], ["defaultMaxTurns", "1.5"], ["defaultMaxTurns", "abc"],
    ["readOnlyMaxTurns", ""], ["readOnlyMaxTurns", "0"], ["readOnlyMaxTurns", "1001"], ["readOnlyMaxTurns", "1.5"],
    ["continueTurnIncrement", ""], ["continueTurnIncrement", "0"], ["continueTurnIncrement", "501"], ["continueTurnIncrement", "1.5"],
    ["maxAutoContinues", ""], ["maxAutoContinues", "-1"], ["maxAutoContinues", "11"], ["maxAutoContinues", "1.5"],
    ["autoContinueMaxTotalTurns", ""], ["autoContinueMaxTotalTurns", "0"], ["autoContinueMaxTotalTurns", "2001"], ["autoContinueMaxTotalTurns", "1.5"],
  ];
  for (const [key, invalid] of invalidInputs) {
    it(`clears the stale estimate when ${key} is ${JSON.stringify(invalid)}`, async () => {
      const f = estimatePolicyFixture();
      await f.policy.loadRuntimePolicy();
      expect(previewText(f.preview)).toContain("预计可追加 2 次");
      f.inputs[key].value = invalid;
      f.inputs[key].fire("input");
      await flush(1);
      const text = previewText(f.preview);
      expect(text).toContain("无法估算");
      expect(text).not.toContain("预计可追加");
      expect(text).not.toContain("至少为");
      f.inputs[key].value = String(f.values[key]);
      f.inputs[key].fire("input");
      await flush(1);
      expect(previewText(f.preview)).toContain("预计可追加 2 次");
    });
  }

  it("accepts the minimum and maximum valid field boundaries", async () => {
    const low = estimatePolicyFixture({ values: estimatePolicyValues({ defaultMaxTurns: 1, readOnlyMaxTurns: 1, continueTurnIncrement: 1, maxAutoContinues: 1, autoContinueMaxTotalTurns: 2 }) });
    await low.policy.loadRuntimePolicy();
    expectRoleEstimate(low.preview, "编程", { initial: 1, maxContinues: 1, increment: 1, cap: 2, expected: 1 });
    expectRoleEstimate(low.preview, "只读", { initial: 1, maxContinues: 1, increment: 1, cap: 2, expected: 1 });
    expect(previewText(low.preview)).not.toContain("无法估算");

    const high = estimatePolicyFixture({ values: estimatePolicyValues({ defaultMaxTurns: 1000, readOnlyMaxTurns: 1000, continueTurnIncrement: 500, maxAutoContinues: 2, autoContinueMaxTotalTurns: 2000 }) });
    await high.policy.loadRuntimePolicy();
    expectRoleEstimate(high.preview, "编程", { initial: 1000, maxContinues: 2, increment: 500, cap: 2000, expected: 2 });
    expectRoleEstimate(high.preview, "只读", { initial: 1000, maxContinues: 2, increment: 500, cap: 2000, expected: 2 });
    expect(previewText(high.preview)).not.toContain("无法估算");
    expect(previewText(high.preview)).not.toContain("超出允许范围");
  });

  it("explains when a suggested cumulative cap is beyond the 2,000 maximum", async () => {
    const f = estimatePolicyFixture({ values: estimatePolicyValues({ defaultMaxTurns: 1000, readOnlyMaxTurns: 1000, continueTurnIncrement: 500, maxAutoContinues: 10, autoContinueMaxTotalTurns: 2000 }) });
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 1000, maxContinues: 10, increment: 500, cap: 2000, expected: 2, minCap: 6000 });
    expectRoleEstimate(f.preview, "只读", { initial: 1000, maxContinues: 10, increment: 500, cap: 2000, expected: 2, minCap: 6000 });
    const text = previewText(f.preview);
    expect(text).toContain("超出允许范围");
    expect(text).toContain("最大 2000");
    expect(text).toContain("不可达");
    expect(text).not.toContain("至少为 2000");
    expect(f.inputs.autoContinueMaxTotalTurns.value).toBe("2000");
    expect(f.callServerTool).toHaveBeenCalledTimes(1);
  });

  it("explains a zero auto-continue limit without suggesting appendable turns", async () => {
    const f = estimatePolicyFixture({ values: estimatePolicyValues({ maxAutoContinues: 0 }) });
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 0, increment: 30, cap: 120, expected: 0 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 0, increment: 30, cap: 120, expected: 0 });
    const text = previewText(f.preview);
    expect(text).toContain("Leader 自动续跑上限为 0 次");
    expect(text).toContain("不会自动续跑");
    expect(text).not.toContain("如希望预留");
  });

  it("says Leader auto-continue is off when the draft toggle disables it", async () => {
    const f = estimatePolicyFixture();
    await f.policy.loadRuntimePolicy();
    const allow = f.control("policyAllowAutoContinue");
    allow.checked = false;
    allow.fire("change");
    await flush(1);
    let text = previewText(f.preview);
    expect(text).toContain("Leader 自动续跑已关闭");
    expect(text).toContain("不会自动续跑");
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(f.callServerTool).toHaveBeenCalledTimes(1);
    expect(f.policy.hasPolicyDraft()).toBe(true);
    allow.checked = true;
    allow.fire("change");
    await flush(1);
    text = previewText(f.preview);
    expect(text).not.toContain("Leader 自动续跑已关闭");
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
  });

  it("shows the turn estimate without approval commentary when approval is unavailable", async () => {
    const f = estimatePolicyFixture();
    await f.policy.loadRuntimePolicy();
    const text = previewText(f.preview);
    expect(text).not.toContain("审批状态不可观测");
    expect(text).toContain("用满首窗后预计可追加");
    expect(text).not.toContain("严格审批");
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    delete f.state.approval;
    await f.policy.loadRuntimePolicy();
    expect(previewText(f.preview)).toContain("用满首窗后预计可追加");
    expect(previewText(f.preview)).not.toContain("严格审批");
  });

  it("explains strict approval instead of promising automatic Leader continuation", async () => {
    const strict = { status: "ready", settings: { mode: "strict", workspaceMode: "strict", globalMode: "strict", source: "default", sidecarEnabled: false }, scope: "global", saving: false, message: "" };
    const f = estimatePolicyFixture({ approval: strict });
    await f.policy.loadRuntimePolicy();
    const text = previewText(f.preview);
    expect(text).toContain("严格审批");
    expect(text).toContain("Leader 自动续跑会被拒绝");
    expect(text).not.toContain("审批状态不可观测");
    expect(text).toContain("用满首窗后预计可追加");
  });

  it("previews only the selected scope base policy and never claims a model final quota", async () => {
    const f = estimatePolicyFixture({
      values: estimatePolicyValues({ defaultMaxTurns: 200, readOnlyMaxTurns: 120 }),
      globalPatch: { defaultMaxTurns: 200, readOnlyMaxTurns: 120 },
      workspacePatch: { defaultMaxTurns: 15 },
      effective: { defaultMaxTurns: 15, readOnlyMaxTurns: 120, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 },
      modelPolicies: { "provider-a": { defaultMaxTurns: 1000 } },
    });
    await f.policy.loadRuntimePolicy();
    let text = previewText(f.preview);
    expectRoleEstimate(f.preview, "编程", { initial: 200, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 260 });
    expectRoleEstimate(f.preview, "只读", { initial: 120, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 180 });
    expect(text).toContain("全局作用域");
    expect(text).toContain("作用域基础策略");
    expect(text).toContain("当前预览：全局作用域基础策略");
    expect(text).not.toContain("1000");
    f.scope.value = "workspace";
    f.scope.fire("change");
    await flush();
    text = previewText(f.preview);
    expect(text).toContain("当前项目作用域");
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expectRoleEstimate(f.preview, "只读", { initial: 120, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 180 });
    expect(text).not.toContain("1000");
  });

  it("restores the draft preview after a scope round-trip without leaking into the other scope", async () => {
    const values = estimatePolicyValues({ defaultMaxTurns: 80, readOnlyMaxTurns: 30, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 });
    const f = estimatePolicyFixture({ values, workspacePatch: { defaultMaxTurns: 15 } });
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 80, maxContinues: 2, increment: 30, cap: 120, expected: 1, minCap: 140 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    f.inputs.defaultMaxTurns.value = "110";
    f.inputs.defaultMaxTurns.fire("input");
    await flush(1);
    expectRoleEstimate(f.preview, "编程", { initial: 110, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 170 });
    expect(f.callServerTool).toHaveBeenCalledTimes(1);
    f.scope.value = "workspace";
    f.scope.fire("change");
    await flush();
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(previewText(f.preview)).not.toContain("至少为 170");
    f.scope.value = "global";
    f.scope.fire("change");
    await flush();
    expect(f.inputs.defaultMaxTurns.value).toBe("110");
    expect(f.control("policyStatus").textContent).toContain("已恢复全局作用域未保存的改动");
    expectRoleEstimate(f.preview, "编程", { initial: 110, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 170 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
  });

  it("keeps workspace previews per board and restores the matching draft on return", async () => {
    const values = estimatePolicyValues({ defaultMaxTurns: 80, readOnlyMaxTurns: 30, continueTurnIncrement: 30, maxAutoContinues: 2, autoContinueMaxTotalTurns: 120 });
    const f = estimatePolicyFixture({ values, workspacePatch: { defaultMaxTurns: 15 } });
    await f.policy.loadRuntimePolicy();
    f.scope.value = "workspace";
    f.scope.fire("change");
    await flush();
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    f.inputs.defaultMaxTurns.value = "85";
    f.inputs.defaultMaxTurns.fire("input");
    await flush(1);
    expectRoleEstimate(f.preview, "编程", { initial: 85, maxContinues: 2, increment: 30, cap: 120, expected: 1, minCap: 145 });
    f.state.workspaceRoot = "/w2";
    f.state.boardId = "B";
    f.policy.invalidateRuntimePolicy();
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(previewText(f.preview)).not.toContain("初始 85 轮");
    f.state.workspaceRoot = "/w";
    f.state.boardId = "b";
    f.policy.invalidateRuntimePolicy();
    await f.policy.loadRuntimePolicy();
    expect(f.inputs.defaultMaxTurns.value).toBe("85");
    expect(f.control("policyStatus").textContent).toContain("已恢复当前项目作用域未保存的改动");
    expectRoleEstimate(f.preview, "编程", { initial: 85, maxContinues: 2, increment: 30, cap: 120, expected: 1, minCap: 145 });
  });

  it("clears the preview on invalidation and after a failed policy reload", async () => {
    const f = estimatePolicyFixture();
    await f.policy.loadRuntimePolicy();
    expect(previewText(f.preview)).toContain("预计可追加");
    f.policy.invalidateRuntimePolicy();
    let text = previewText(f.preview);
    expect(text).not.toContain("预计可追加");
    expect(text).not.toContain("初始 ");
    f.callServerTool.mockRejectedValueOnce(new Error("offline"));
    await f.policy.loadRuntimePolicy();
    text = previewText(f.preview);
    expect(text).not.toContain("预计可追加");
    expect(f.control("policyStatus").textContent).toContain("无法读取运行策略，请重新选择作用域后重试");
    expect(f.callServerTool).toHaveBeenCalledTimes(2);
  });

  it("keeps the workspace preview when an older global policy response resolves late", async () => {
    const f = estimatePolicyFixture({ workspacePatch: { defaultMaxTurns: 15, readOnlyMaxTurns: 25, maxAutoContinues: 1, autoContinueMaxTotalTurns: 90 } });
    const slowGlobal = deferred();
    f.callServerTool.mockReturnValueOnce(slowGlobal.promise);
    const loadingGlobal = f.policy.loadRuntimePolicy();
    f.scope.value = "workspace";
    f.callServerTool.mockResolvedValueOnce(f.response);
    f.scope.fire("change");
    await flush();
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 1, increment: 30, cap: 90, expected: 1 });
    expectRoleEstimate(f.preview, "只读", { initial: 25, maxContinues: 1, increment: 30, cap: 90, expected: 1 });
    expect(previewText(f.preview)).not.toMatch(/至少(?:为|需)/u);
    slowGlobal.resolve(f.response);
    await loadingGlobal;
    await flush();
    const text = previewText(f.preview);
    expectRoleEstimate(f.preview, "编程", { initial: 15, maxContinues: 1, increment: 30, cap: 90, expected: 1 });
    expectRoleEstimate(f.preview, "只读", { initial: 25, maxContinues: 1, increment: 30, cap: 90, expected: 1 });
    expect(text).not.toMatch(/至少(?:为|需)/u);
    expect(text).not.toContain("初始 60 轮");
    expect(text).not.toContain("初始 30 轮");
  });

  it("recomputes from defaults after restore-defaults without sending a synthetic patch", async () => {
    const f = estimatePolicyFixture({ values: estimatePolicyValues(), globalPatch: { defaultMaxTurns: 200, readOnlyMaxTurns: 120 } });
    await f.policy.loadRuntimePolicy();
    expectRoleEstimate(f.preview, "编程", { initial: 200, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 260 });
    expectRoleEstimate(f.preview, "只读", { initial: 120, maxContinues: 2, increment: 30, cap: 120, expected: 0, minCap: 180 });
    f.callServerTool.mockResolvedValueOnce({ structuredContent: {} }).mockResolvedValueOnce(policySnapshotResponse(estimatePolicyValues()));
    f.control("policyResetBtn").fire("click");
    await flush();
    const resetCall = f.callServerTool.mock.calls.find(call => call[0] === "team_ui_runtime_policy_save");
    expect(resetCall?.[1]).toEqual({ view_token: "a", scope: "global", reset: true });
    const text = previewText(f.preview);
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expectRoleEstimate(f.preview, "只读", { initial: 30, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(text).not.toContain("至少为");
  });

  it("keeps the unsaved preview and draft when a save is rejected", async () => {
    const f = estimatePolicyFixture();
    await f.policy.loadRuntimePolicy();
    f.inputs.defaultMaxTurns.value = "200";
    f.inputs.defaultMaxTurns.fire("input");
    await flush(1);
    f.callServerTool.mockResolvedValueOnce({ isError: true, structuredContent: { error: { message: "Invalid runtime policy values." } } });
    f.control("policySaveBtn").fire("click");
    await flush();
    expect(f.control("policyStatus").textContent).toBe("Invalid runtime policy values.");
    expect(f.inputs.defaultMaxTurns.value).toBe("200");
    expect(previewText(f.preview)).toContain("初始 200 轮");
    expect(f.callServerTool).toHaveBeenCalledTimes(2);
  });
});

describe("OBS-03a preview refreshes when approval state arrives or changes", () => {
  const strictApprovalResponse = { structuredContent: { mode: "strict", workspace_mode: "strict", global_mode: "strict", source: "default", sidecar_enabled: false } };
  const followHostApprovalResponse = { structuredContent: { mode: "follow-host", workspace_mode: "follow-host", global_mode: "follow-host", source: "default", sidecar_enabled: false } };

  it("adds the strict warning when approval arrives after the policy", async () => {
    const f = orchestrationPolicyFixture();
    const policyGate = deferred();
    const approvalGate = deferred();
    f.callServerTool.mockImplementation((...callArgs: unknown[]) => {
      if (callArgs[0] === "team_ui_runtime_policy_get") return policyGate.promise;
      if (callArgs[0] === "team_ui_approval_get") return approvalGate.promise;
      throw new Error("unexpected tool " + String(callArgs[0]));
    });
    const loadingPolicy = f.view.loadRuntimePolicy();
    const loadingApproval = f.view.loadApproval();
    policyGate.resolve(f.response);
    await loadingPolicy;
    await flush();
    let text = previewText(f.preview);
    expect(text).not.toContain("审批状态不可观测");
    expect(text).not.toContain("严格审批");
    approvalGate.resolve(strictApprovalResponse);
    await loadingApproval;
    await flush();
    text = previewText(f.preview);
    expect(text).toContain("严格审批");
    expect(text).toContain("Leader 自动续跑会被拒绝");
    expect(text).not.toContain("审批状态不可观测");
    expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_get")).toHaveLength(1);
  });

  it("shows the strict warning immediately when approval loads before the policy", async () => {
    const f = orchestrationPolicyFixture();
    const policyGate = deferred();
    f.callServerTool.mockImplementation((...callArgs: unknown[]) => {
      if (callArgs[0] === "team_ui_approval_get") return Promise.resolve(strictApprovalResponse);
      if (callArgs[0] === "team_ui_runtime_policy_get") return policyGate.promise;
      throw new Error("unexpected tool " + String(callArgs[0]));
    });
    await f.view.loadApproval();
    await flush();
    const loadingPolicy = f.view.loadRuntimePolicy();
    policyGate.resolve(f.response);
    await loadingPolicy;
    await flush();
    const text = previewText(f.preview);
    expect(text).toContain("严格审批");
    expect(text).not.toContain("审批状态不可观测");
  });

  it("clears a stale strict warning when approval later changes without re-reading policy", async () => {
    const f = orchestrationPolicyFixture();
    let approval = strictApprovalResponse;
    f.callServerTool.mockImplementation((...callArgs: unknown[]) => {
      if (callArgs[0] === "team_ui_approval_get") return Promise.resolve(approval);
      if (callArgs[0] === "team_ui_runtime_policy_get") return Promise.resolve(f.response);
      throw new Error("unexpected tool " + String(callArgs[0]));
    });
    await f.view.loadApproval();
    await f.view.loadRuntimePolicy();
    await flush();
    expect(previewText(f.preview)).toContain("严格审批");
    const policyReads = f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_get").length;
    approval = followHostApprovalResponse;
    await f.view.loadApproval();
    await flush();
    const text = previewText(f.preview);
    expect(text).not.toContain("严格审批");
    expect(text).not.toContain("审批状态不可观测");
    expect(text).toContain("用满首窗后预计可追加");
    expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_get")).toHaveLength(policyReads);
  });
});

describe("OBS-03a rebases scoped runtime-policy drafts against the latest inherited values", () => {
  function scopeFixture() {
    const f = estimatePolicyFixture();
    const globalPatch: Record<string, number | boolean> = {};
    const workspacePatch: Record<string, number | boolean> = {};
    f.callServerTool.mockImplementation(async (name, rawArgs) => {
      if (name === "team_ui_runtime_policy_get") return policySnapshotResponse(f.values, { globalPatch, workspacePatch });
      if (name === "team_ui_runtime_policy_save") {
        const { scope, patch } = rawArgs as { scope: "global" | "workspace"; patch: Record<string, number | boolean> };
        Object.assign(scope === "global" ? globalPatch : workspacePatch, patch);
        return { structuredContent: {} };
      }
      throw new Error("unexpected tool " + String(name));
    });
    const selectScope = async (scope: "global" | "workspace") => {
      expect(f.scope.disabled).toBe(false);
      f.scope.value = scope;
      f.scope.fire("change");
      await flush();
    };
    const input = (key: EstimatePolicyKey, value: string) => {
      f.inputs[key].value = value;
      f.inputs[key].fire("input");
    };
    const allow = f.control("policyAllowAutoContinue");
    const toggle = (checked: boolean) => {
      expect(allow.disabled).toBe(false);
      allow.checked = checked;
      allow.fire("change");
    };
    const save = async () => {
      const button = f.control("policySaveBtn");
      expect(button.disabled).toBe(false);
      button.click();
      await flush();
    };
    const saves = () => f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_save").map(call => call[1]);
    return { ...f, allow, selectScope, input, toggle, save, saves };
  }

  it("uses the newly inherited increment and switch in the preview without sending either in the project patch", async () => {
    const f = scopeFixture();
    await f.policy.loadRuntimePolicy();
    await f.selectScope("workspace");
    f.input("defaultMaxTurns", "90");
    expectRoleEstimate(f.preview, "编程", { initial: 90, maxContinues: 2, increment: 30, cap: 120, expected: 1, minCap: 150 });
    await f.selectScope("global");
    expect(f.inputs.defaultMaxTurns.value).toBe("60");
    f.input("continueTurnIncrement", "40");
    f.toggle(false);
    expect(f.saves()).toEqual([]);
    await f.save();
    const globalSave = { view_token: "a", scope: "global", patch: { continueTurnIncrement: 40, allowLeaderAutoContinue: false } };
    expect(f.saves()).toEqual([globalSave]);

    await f.selectScope("workspace");
    expect(f.control("policyStatus").textContent).toContain("已恢复当前项目作用域未保存的改动");
    expect.soft(roleEstimateLine(f.preview, "编程")).toMatch(/初始 90 轮.*每次 40 轮.*累计上限 120.*预计可追加 0 次/u);
    expect.soft(f.allow.checked).toBe(false);
    expect.soft(previewText(f.preview)).toContain("Leader 自动续跑已关闭");
    expect(f.saves()).toEqual([globalSave]);
    // Exercise the actual button even if the preview assertions already found a stale draft.
    await f.save();
    expect(f.saves()).toEqual([globalSave, { view_token: "a", scope: "workspace", patch: { defaultMaxTurns: 90 } }]);
  });

  it("retains an explicitly changed project switch while adopting the new global increment", async () => {
    const f = scopeFixture();
    await f.policy.loadRuntimePolicy();
    await f.selectScope("workspace");
    f.toggle(false);
    await f.selectScope("global");
    expect(f.allow.checked).toBe(true);
    f.input("continueTurnIncrement", "40");
    await f.save();
    await f.selectScope("workspace");
    expect(f.allow.checked).toBe(false);
    expect(previewText(f.preview)).toContain("Leader 自动续跑已关闭");
    expect.soft(f.inputs.continueTurnIncrement.value).toBe("40");
    await f.save();
    expect(f.saves()).toEqual([
      { view_token: "a", scope: "global", patch: { continueTurnIncrement: 40 } },
      { view_token: "a", scope: "workspace", patch: { allowLeaderAutoContinue: false } },
    ]);
  });

  it("does not report or submit a project draft that already matches the new inherited baseline", async () => {
    const f = scopeFixture();
    await f.policy.loadRuntimePolicy();
    await f.selectScope("workspace");
    f.input("defaultMaxTurns", "90");
    f.toggle(false);
    await f.selectScope("global");
    f.input("defaultMaxTurns", "90");
    f.input("continueTurnIncrement", "40");
    f.toggle(false);
    await f.save();
    await f.selectScope("workspace");
    expect.soft(f.control("policyStatus").textContent).toBe("当前作用域：当前项目");
    expect.soft(f.policy.hasPolicyDraft()).toBe(false);
    await f.save();
    expect(f.saves()).toEqual([{ view_token: "a", scope: "global", patch: { defaultMaxTurns: 90, continueTurnIncrement: 40, allowLeaderAutoContinue: false } }]);
  });

  it("does not report or submit a project draft for a switch no longer exposed in the policy", async () => {
    const f = scopeFixture();
    await f.policy.loadRuntimePolicy();
    await f.selectScope("workspace");
    f.toggle(false);
    await f.selectScope("global");
    const numbers = Object.fromEntries(ESTIMATE_POLICY_KEYS.map(key => [key, f.values[key]]));
    f.callServerTool.mockResolvedValueOnce({ structuredContent: { defaults: numbers, effective: numbers } });
    await f.selectScope("workspace");
    expect(f.allow.disabled).toBe(true);
    expect(f.policy.hasPolicyDraft()).toBe(false);
    expect(previewText(f.preview)).not.toContain("Leader 自动续跑已关闭");
    expect.soft(f.control("policyStatus").textContent).toBe("当前作用域：当前项目");
    await f.save();
    expect(f.saves()).toEqual([]);
  });
});

describe("OBS-03a preserves the latest authoritative approval preview", () => {
  type Mode = "strict" | "follow-host";
  const approvalResponse = (mode: Mode) => ({
    structuredContent: { mode, workspace_mode: null, global_mode: mode, source: "global", sidecar_enabled: false },
  });
  const unreadable = { isError: true };

  function approvalSaveFixture(initialMode: Mode = "follow-host") {
    const f = orchestrationPolicyFixture();
    const approvalNote = f.control("approvalNote");
    const saveResult = deferred();
    let readResult: Promise<unknown> = Promise.resolve(approvalResponse(initialMode));
    f.callServerTool.mockImplementation(async (name) => {
      if (name === "team_ui_approval_get") return readResult;
      if (name === "team_ui_approval_save") return saveResult.promise;
      if (name === "team_ui_runtime_policy_get") return f.response;
      throw new Error("unexpected tool " + String(name));
    });
    const reloadApproval = (result: Promise<unknown>) => {
      readResult = result;
      return f.view.loadApproval();
    };
    const clickMode = (mode: Mode) => {
      const block = f.control("approvalBlock");
      expect(block.hidden).toBe(false);
      const label = mode === "strict" ? "严格" : "跟随宿主";
      const button = block.querySelector(".mode-switch")?.children.find(item => item.textContent === label);
      expect(button?.disabled).toBe(false);
      button!.click();
      expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_approval_save")).toEqual([
        ["team_ui_approval_save", { view_token: "a", scope: "global", mode }],
      ]);
    };
    return { ...f, approvalNote, clickMode, reloadApproval, saveResult };
  }

  function expectOnlyTurnEstimate(preview: Control) {
    const text = previewText(preview);
    expect.soft(text).toContain("用满首窗后预计可追加");
    expect.soft(text).not.toContain("审批状态不可观测");
    expect.soft(text).not.toContain("严格审批");
  }

  function expectStrictEstimate(preview: Control) {
    const text = previewText(preview);
    expect.soft(text).toContain("Leader 自动续跑会被拒绝");
    expect.soft(text).not.toContain("审批状态不可观测");
  }

  it("shows the effective strict mode and separately explains stored choices and errors", async () => {
    const f = approvalSaveFixture();
    const choices = {
      mode: "strict", source: "global", sidecar_enabled: false,
      workspace_mode: "auto", workspace_state: "valid", global_mode: "strict", global_state: "valid",
      env_mode: null, env_state: "missing", constraint: "global_strict_floor",
    };
    await f.reloadApproval(Promise.resolve({ structuredContent: choices }));
    const approval = f.control("approvalBlock");
    expect(approval.text).toContain("当前生效：严格");
    expect(approval.text).toContain("全局 strict 是审批下限");
    expect(approval.text).toContain("工作区配置：自动");
    expect(approval.text).not.toContain("当前生效：自动");

    await f.reloadApproval(Promise.resolve({ structuredContent: {
      ...choices, global_mode: null, global_state: "read_error", env_mode: "auto", env_state: "valid", constraint: "config_error",
    } }));
    expect(approval.text).toContain("当前生效：严格");
    expect(approval.text).toContain("全局配置：读取失败");
    expect(approval.text).toContain("AGENT_TEAM_APPROVAL_MODE=auto（存在配置错误，未生效）");
    expect(approval.text).not.toContain("当前生效：自动");
  });

  it.each([
    ["a stale mode", approvalResponse("follow-host")],
    ["a stale read error", unreadable],
  ] as const)("keeps a successful strict save when a pending refresh returns %s", async (_label, staleResult) => {
    const f = approvalSaveFixture();
    await f.view.loadApproval();
    await f.view.loadRuntimePolicy();
    expect(previewText(f.preview)).not.toContain("审批状态不可观测");

    const olderGet = deferred();
    const refreshing = f.reloadApproval(olderGet.promise);
    expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_approval_get")).toHaveLength(2);
    expectOnlyTurnEstimate(f.preview);
    f.clickMode("strict");
    expectOnlyTurnEstimate(f.preview);
    f.saveResult.resolve(approvalResponse("strict"));
    await flush();
    expectStrictEstimate(f.preview);

    olderGet.resolve(staleResult);
    await refreshing;
    expectStrictEstimate(f.preview);
    expect(f.control("approvalBlock").text).toContain("当前生效：严格");
    expect(f.approvalNote.textContent).toBe("已保存。");
  });

  it("restores a definite strict preview when the save succeeds after a failed read", async () => {
    const f = approvalSaveFixture();
    await f.view.loadApproval();
    await f.view.loadRuntimePolicy();
    await f.reloadApproval(Promise.resolve(unreadable));
    expect(f.approvalNote.textContent).toContain("无法读取审批设置");
    expectOnlyTurnEstimate(f.preview);
    f.clickMode("strict");
    f.saveResult.resolve(approvalResponse("strict"));
    await flush();
    expect(f.approvalNote.textContent).toBe("已保存。");
    expectStrictEstimate(f.preview);
  });

  it("downgrades a previously known strict preview while switching approval modes is pending", async () => {
    const f = approvalSaveFixture("strict");
    await f.view.loadApproval();
    await f.view.loadRuntimePolicy();
    expectStrictEstimate(f.preview);
    f.clickMode("follow-host");
    expect(f.approvalNote.textContent).toBe("正在保存…");
    expectOnlyTurnEstimate(f.preview);
    f.saveResult.resolve(approvalResponse("follow-host"));
    await flush();
    const text = previewText(f.preview);
    expect(text).not.toContain("严格审批");
    expect(text).not.toContain("审批状态不可观测");
    expect(text).toContain("用满首窗后预计可追加");
  });
});

describe("OBS-03a settings reentry and shared approval writes", () => {
  type Tab = "orchestration" | "diagnostics";
  type Mode = "strict" | "follow-host";
  type Scope = "global" | "workspace";
  type View = EstimateSettingsView & {
    invalidateRuntimePolicy(): void;
    hasUnsavedSettingsDraft(): boolean;
    disposeSettings(): void;
  };

  function freshApproval() {
    return { status: "unknown", settings: null, scope: "global", saving: false, message: "" };
  }

  function approvalReply(globalMode: Mode, workspaceMode: Mode | null = null) {
    return { structuredContent: {
      mode: workspaceMode ?? globalMode, global_mode: globalMode, workspace_mode: workspaceMode,
      source: workspaceMode === null ? "global" : "workspace", sidecar_enabled: false,
    } };
  }

  function lifecycleFixture() {
    const base = mount();
    const { ctx, doc, state, control, callServerTool } = base;
    const { inputs, preview, scope } = installEstimatePolicyDom(base);
    const names = ["orchestration", "diagnostics"] as const;
    const tabs = names.map(name => {
      const tab = new Control("button", doc);
      tab.dataset.tab = name;
      tab.setAttribute("aria-controls", `settings-${name}`);
      return tab;
    });
    const panels = new Map<string, Control>(names.map(name => [`settings-${name}`, control(`settings-${name}`)]));
    control("viewSettings").append(...tabs, ...panels.values());
    panels.get("settings-orchestration")!.append(control("runtimePolicyBlock"));
    const lists: Record<string, Control[]> = { tabs, connectionTabs: [], themeModeButtons: [], appearanceButtons: [], memberTabs: [] };
    const elements = new Proxy({}, { get: (_target, key: string) => lists[key] ?? control(key) });
    // Same browser bundle and memory DOM as mount(); navigation also needs panel lookup and one animation frame.
    const views = settingsScript.runInNewContext({
      document: Object.assign(doc, { getElementById: (id: string) => panels.get(id) ?? null }),
      HTMLElement: Control, Element: Control, HTMLDialogElement: Control,
      window: { setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
        requestAnimationFrame(callback: () => void) { callback(); return 0; } },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
      CSS: { supports: () => false }, getComputedStyle: () => ({ getPropertyValue: () => "" }),
      AbortController, TextEncoder, TextDecoder, URL, URLSearchParams, structuredClone, queueMicrotask,
      atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
      btoa: (value: string) => Buffer.from(value, "binary").toString("base64"),
      navigator: { clipboard: { writeText: base.copy } },
      setTimeout: () => 0, clearTimeout() {}, fetch: () => Promise.reject(new Error("offline")),
    }) as typeof base.views;
    Object.assign(state, {
      approval: freshApproval(), settingsTab: "diagnostics", surface: "settings",
      sidecarEnableArmed: false, sidecarEnabling: false, includeArchived: false, connectionScope: "global", connectionTab: "model",
    });
    const view = views.createSettingsView({ ...ctx, elements }, {
      restartAvatarRequest: vi.fn(), setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(), setSurface: vi.fn(), renderTopology: vi.fn(),
      recoverBoard: noop, runPoll: noop, cleanupFinishedBoards: noop,
    }) as View;
    const note = control("approvalNote");
    const append = note.append.bind(note);
    note.append = (...nodes: Array<Control | string>) => append(...nodes.map(node =>
      typeof node === "string" ? Object.assign(new Control("#text", doc), { textContent: node }) : node));

    const values = estimatePolicyValues();
    const patches: Record<Scope, Record<string, number | boolean>> = { global: {}, workspace: {} };
    const settingsTool = async (name: unknown, rawArgs: unknown) => {
      if (name === "team_ui_approval_get") return approvalReply("follow-host");
      if (name === "team_ui_runtime_policy_get") {
        return policySnapshotResponse(values, { globalPatch: patches.global, workspacePatch: patches.workspace });
      }
      if (name === "team_ui_runtime_policy_save") {
        const { scope, patch } = rawArgs as { scope: Scope; patch: Record<string, number | boolean> };
        Object.assign(patches[scope], patch);
        return { structuredContent: {} };
      }
      throw new Error("unexpected tool " + String(name));
    };
    callServerTool.mockImplementation(settingsTool);
    const visit = async (tab: Tab) => {
      tabs[names.indexOf(tab)]!.click();
      await flush();
      expect(state.settingsTab).toBe(tab);
      expect(panels.get(`settings-${tab}`)!.hidden).toBe(false);
    };
    const selectScope = async (value: Scope) => {
      expect(scope.disabled).toBe(false);
      scope.value = value;
      scope.fire("change");
      await flush();
    };
    const input = (key: EstimatePolicyKey, value: string) => {
      expect(inputs[key].disabled).toBe(false);
      inputs[key].value = value;
      inputs[key].fire("input");
    };
    return { ...base, views, view, inputs, preview, visit, selectScope, input, settingsTool };
  }

  async function undoRestoredGlobalDraft(f: ReturnType<typeof lifecycleFixture>, keepProjectDraft = false) {
    await f.visit("orchestration");
    expect(f.inputs.defaultMaxTurns.value).toBe("60");
    f.input("defaultMaxTurns", "200");
    await f.selectScope("workspace");
    expect(f.inputs.defaultMaxTurns.value).toBe("60");
    if (keepProjectDraft) f.input("readOnlyMaxTurns", "45");
    await f.selectScope("global");
    expect(f.inputs.defaultMaxTurns.value).toBe("200");
    expect(f.inputs.readOnlyMaxTurns.value).toBe("30");
    f.input("defaultMaxTurns", "60");
    f.inputs.defaultMaxTurns.blur();
  }

  it("does not resurrect or submit an undone global draft after leaving and reentering orchestration", async () => {
    const f = lifecycleFixture();
    await undoRestoredGlobalDraft(f);
    expect(f.view.hasUnsavedSettingsDraft()).toBe(false);
    expectRoleEstimate(f.preview, "编程", { initial: 60, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    await f.visit("diagnostics");
    await f.visit("orchestration");
    expect.soft(f.inputs.defaultMaxTurns.value).toBe("60");
    expect.soft(roleEstimateLine(f.preview, "编程")).toMatch(/初始 60 轮.*预计可追加 2 次/u);

    const saves = () => f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_runtime_policy_save");
    f.input("continueTurnIncrement", "40");
    expect(saves()).toEqual([]);
    expect(f.control("policySaveBtn").disabled).toBe(false);
    f.control("policySaveBtn").click();
    await flush();
    expect(saves()).toEqual([["team_ui_runtime_policy_save", { view_token: "a", scope: "global", patch: { continueTurnIncrement: 40 } }]]);
  });

  it("keeps an independent project draft when the undone global draft is discarded", async () => {
    const f = lifecycleFixture();
    await undoRestoredGlobalDraft(f, true);
    await f.visit("diagnostics");
    await f.visit("orchestration");
    await f.selectScope("workspace");
    expect(f.inputs.readOnlyMaxTurns.value).toBe("45");
    expectRoleEstimate(f.preview, "只读", { initial: 45, maxContinues: 2, increment: 30, cap: 120, expected: 2 });
    expect(f.view.hasUnsavedSettingsDraft()).toBe(true);
  });

  const oldToken = "a".repeat(43);
  const newToken = "b".repeat(43);
  const strictWarning = "Leader 自动续跑会被拒绝";
  type ReadOrder = "read-first" | "write-first" | "stale-in-flight";

  function boardCoordinator(f: ReturnType<typeof lifecycleFixture>) {
    const source = mainFunctionSource([
      "handleToolResult", "cancelBootstrap", "recoverBoard", "bootstrapArgs", "installBoardResult", "confirmWorkspaceRoot", "clearSessionState",
      "requestBoardSelection", "selectBoard", "finishBoardSelection", "pickAutoFollowCandidate", "hasUnsavedDraft",
      "refreshBoardsForAutoFollow", "hasCurrentRunningMembers", "beginBoardBootstrap", "bootstrapReply", "updateBoardDirectory",
      "discoveredWorkspaceChange", "protectsCurrentWorkspace", "syncWorkspaceOptions",
    ]) + "\n({ installBoardResult, clearSessionState, handleToolResult, requestBoardSelection, refreshBoardsForAutoFollow });";
    const coordinator = new Script(transformSync(source, { loader: "ts" }).code).runInNewContext({
      ...f.views, ...f.view, state: f.state, freshApproval, draftStash: new f.views.DraftStash(),
      elements: f.ctx.elements, callServerTool: f.callServerTool, showToast: f.ctx.showToast,
      navigationVersion: 0, directoryVersion: 0, workspaceGeneration: 0, bootTimer: undefined,
      setBoardMenu() {}, renderBoardMenu() {}, setWorkspaceMenu() {}, showNeedsSelection() {},
      runPoll: noop, ensureModelAliases: noop, startLiveSync() {}, stopLiveSync() {}, calibrateSurfaceStyle: noop, calibrateLocale: noop, saveLocalePreference: noop, t,
      syncComposerDraft() {},
      resetSharedTransition() {}, renderStatus() {}, updateHeader() {}, closeMember() {}, setActivityOpen() {},
      invalidateAvatarRequest() {}, clearFocus() {}, renderTopology() {}, renderBoard() {}, renderActivity() {}, pollFailures: 0,
    }) as {
      installBoardResult(result: unknown): boolean;
      clearSessionState(): void;
      handleToolResult(result: unknown): void;
      requestBoardSelection(option: { board_id: string; workspace_root: string; task_count: number }): void;
      refreshBoardsForAutoFollow(allowSelection?: boolean): Promise<void>;
    };
    const installBoard = (boardId: "A" | "B", token: string, root: string) => {
      expect(coordinator.installBoardResult({
        structuredContent: { board_id: boardId, ...(root ? { workspace_root: root } : {}) }, _meta: { view_token: token },
      })).toBe(true);
      expect(f.state.workspaceRoot).toBe(root);
    };
    return { ...coordinator, installBoard };
  }

  function approvalRace(order: ReadOrder, failRefresh = false, workspaceMode: Mode | null = null, newWorkspaceRoot = "/w") {
    const f = lifecycleFixture();
    const { installBoard, clearSessionState } = boardCoordinator(f);
    const firstNewRead = deferred();
    const followUpRead = deferred();
    const write = deferred();
    const newBoardWrite = deferred();
    // The server binds tokens to actual workspaces even when a board response omits the root.
    const workspaceByToken = new Map([[oldToken, "/w"], [newToken, newWorkspaceRoot]]);
    const workspaceModes = new Map<string, Mode>();
    if (workspaceMode !== null) workspaceModes.set("/w", workspaceMode);
    let globalMode: Mode = "follow-host";
    const reply = (root: string) => approvalReply(globalMode, workspaceModes.get(root) ?? null);
    let newReads = 0;
    const confirmedByNewRead = new Set<Scope>();
    f.callServerTool.mockImplementation(async (name, rawArgs) => {
      if (name === "team_ui_approval_save") {
        const { view_token, scope, mode } = rawArgs as { view_token: string; scope: Scope; mode: Mode };
        const root = workspaceByToken.get(view_token);
        if (!root) throw new Error("unexpected approval save view token");
        if (view_token === newToken) {
          if (await newBoardWrite.promise === "failure") return { isError: true };
        } else await write.promise;
        if (scope === "workspace") workspaceModes.set(root, mode);
        else globalMode = mode;
        return reply(root);
      }
      if (name === "team_ui_approval_get") {
        const { view_token } = rawArgs as { view_token: string };
        const root = workspaceByToken.get(view_token);
        if (!root) throw new Error("unexpected approval view token");
        if (view_token === oldToken) return reply(root);
        const read = () => failRefresh && globalMode === "strict" ? { isError: true } : reply(root);
        const first = ++newReads === 1;
        const snapshot = first && order !== "write-first" ? read() : undefined;
        await (first ? firstNewRead.promise : followUpRead.promise);
        const result = snapshot ?? read();
        if ("structuredContent" in result) {
          if (result.structuredContent?.global_mode === "strict") confirmedByNewRead.add("global");
          if (result.structuredContent?.workspace_mode === "strict") confirmedByNewRead.add("workspace");
        }
        return result;
      }
      return f.settingsTool(name, rawArgs);
    });
    const block = f.control("approvalBlock");
    const note = f.control("approvalNote");
    const strictButton = () => block.querySelector(".mode-switch")?.children.find(button => button.textContent === "严格");
    const workspaceButton = () => block.querySelectorAll("button").find(button => button.textContent === "工作区");
    const startSave = async (scope: Scope = "global", exposedRoot = "/w") => {
      installBoard("A", oldToken, exposedRoot);
      await f.visit("orchestration");
      expect(block.text).toContain("当前生效：");
      if (scope === "workspace") {
        expect(workspaceButton()?.disabled).toBe(false);
        workspaceButton()!.click();
      }
      expect(strictButton()?.disabled).toBe(false);
      strictButton()!.click();
      expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_approval_save")).toEqual([
        ["team_ui_approval_save", { view_token: oldToken, scope, mode: "strict" }],
      ]);
    };
    const switchBoard = (exposedRoot = newWorkspaceRoot) => {
      installBoard("B", newToken, exposedRoot);
      expect(f.callServerTool).toHaveBeenCalledWith("team_ui_approval_get", { view_token: newToken });
    };
    return {
      ...f, block, note, strictButton, startSave, switchBoard, clearSession: clearSessionState, firstNewRead, followUpRead, write,
      newBoardWrite, bootstrapOldBoard: () => installBoard("A", oldToken, "/w"),
      savedMode: () => globalMode, savedWorkspaceMode: () => workspaceModes.get("/w"),
      confirmedByNewRead: (scope: Scope = "global") => confirmedByNewRead.has(scope),
    };
  }

  it.each([
    ["the new board reads before the old write commits", "read-first", false, null],
    ["the old write commits before the new board reads", "write-first", false, null],
    ["an older new-board read is still in flight when the old write commits", "stale-in-flight", false, null],
    ["a fresh approval read after the old write fails", "read-first", true, null],
    ["a workspace override still applies after the global write", "read-first", false, "follow-host"],
  ] as const)("keeps shared approval current or explicitly unknown when %s", async (_label, order, failRefresh, workspaceMode) => {
    const f = approvalRace(order, failRefresh, workspaceMode);
    await f.startSave();
    f.switchBoard();
    if (order === "read-first") {
      f.firstNewRead.resolve(undefined);
      await flush();
    }
    f.write.resolve(undefined);
    await flush();
    expect(f.savedMode()).toBe("strict");
    // All fresh B reads are still gated: A's success must not be rendered as B's own result.
    expect.soft(previewText(f.preview)).not.toContain(strictWarning);
    expect.soft(f.strictButton()?.getAttribute("aria-pressed")).not.toBe("true");
    expect.soft(f.note.textContent).not.toBe("已保存。");

    f.firstNewRead.resolve(undefined);
    f.followUpRead.resolve(undefined);
    await flush();
    const text = previewText(f.preview);
    expect(text).toContain("用满首窗后预计可追加");
    if (order === "write-first") expect.soft(text).toContain(strictWarning);
    const hasEffectiveMode = !f.block.hidden && f.block.text.includes("当前生效：");
    if (failRefresh) expect.soft(hasEffectiveMode).toBe(false);
    if (!hasEffectiveMode) {
      expect(text).not.toContain(strictWarning);
      expect(f.strictButton()?.getAttribute("aria-pressed")).not.toBe("true");
    } else {
      expect.soft(f.confirmedByNewRead(), "a known approval preview requires a fresh read using B's token").toBe(true);
      expect.soft(f.strictButton()?.getAttribute("aria-pressed")).toBe("true");
      expect.soft(f.block.text).toContain(workspaceMode ? "当前生效：跟随宿主（工作区）" : "当前生效：严格（全局）");
      expect.soft(text.includes(strictWarning)).toBe(workspaceMode === null);
    }
  });

  it.each(["no active token", "a destroyed view"] as const)("does not read or paint from a settled approval save with %s", async end => {
    const f = approvalRace("read-first");
    await f.startSave();
    if (end === "no active token") f.clearSession();
    else {
      f.state.destroyed = true;
      f.view.disposeSettings();
    }
    const calls = f.callServerTool.mock.calls.length;
    const ui = [previewText(f.preview), f.note.textContent, f.block.text];
    f.write.resolve(undefined);
    await flush();
    expect(f.savedMode()).toBe("strict");
    expect(f.callServerTool).toHaveBeenCalledTimes(calls);
    expect([previewText(f.preview), f.note.textContent, f.block.text]).toEqual(ui);
  });

  it.each(["success", "failure"] as const)("rechecks approval after the current board save settles (%s)", async outcome => {
    const f = approvalRace("read-first");
    const calls = (tool: string) => f.callServerTool.mock.calls.filter(call => call[0] === tool);
    const workspace = () => f.block.querySelectorAll("button").find(button => button.textContent === "工作区");
    const followHost = () => f.block.querySelector(".mode-switch")?.children.find(button => button.textContent === "跟随宿主");
    await f.startSave();
    f.switchBoard();
    f.firstNewRead.resolve(undefined);
    await flush();
    expect(f.block.text).toContain("当前生效：跟随宿主（全局）");
    expect(workspace()?.disabled).toBe(false);
    workspace()!.click();
    expect(followHost()?.disabled).toBe(false);
    followHost()!.click();

    const writes = [
      ["team_ui_approval_save", { view_token: oldToken, scope: "global", mode: "strict" }],
      ["team_ui_approval_save", { view_token: newToken, scope: "workspace", mode: "follow-host" }],
    ];
    const readB = ["team_ui_approval_get", { view_token: newToken }];
    const initialReads = [["team_ui_approval_get", { view_token: oldToken }], readB];
    expect(calls("team_ui_approval_save")).toEqual(writes);
    f.write.resolve(undefined);
    await flush();
    expect(f.savedMode()).toBe("strict");
    expect.soft(calls("team_ui_approval_get")).toEqual(initialReads);
    expect.soft(calls("team_ui_approval_save")).toEqual(writes);
    expect.soft(f.note.textContent).toBe("正在保存…");
    expect.soft(followHost()?.disabled).toBe(true);
    expect.soft(previewText(f.preview)).not.toContain(strictWarning);

    f.newBoardWrite.resolve(outcome);
    await flush();
    // Both settlements must drain the queued read. Hold its reply to rule out either SAVE reply as proof.
    expect.soft(calls("team_ui_approval_get")).toEqual([...initialReads, readB]);
    expect.soft(previewText(f.preview)).not.toContain(strictWarning);
    f.followUpRead.resolve(undefined);
    await flush();

    const savedOverride = outcome === "success";
    const text = previewText(f.preview);
    expect.soft(f.confirmedByNewRead()).toBe(true);
    expect.soft(workspace()?.getAttribute("aria-pressed")).toBe("true");
    expect.soft(followHost()?.getAttribute("aria-pressed")).toBe(String(savedOverride));
    expect.soft(f.block.text).toContain(savedOverride ? "当前生效：跟随宿主（工作区）" : "当前生效：严格（全局）");
    expect.soft(text.includes(strictWarning)).toBe(!savedOverride);
    expect(calls("team_ui_approval_save")).toEqual(writes);
  });

  it.each([
    ["the same workspace read completes first", "read-first", "same"],
    ["the same workspace write completes first", "write-first", "same"],
    ["the same workspace read returns a stale snapshot late", "stale-in-flight", "same"],
    ["the old board root arrives after the save starts", "read-first", "old-root-late"],
    ["the new board root has not arrived", "read-first", "new-root-missing"],
    ["the board moves to a different known workspace", "read-first", "different"],
  ] as const)("keeps workspace approval scoped to the current board when %s", async (_label, order, roots) => {
    const sameWorkspace = roots !== "different";
    const f = approvalRace(order, false, null, sameWorkspace ? "/w" : "/other-workspace");
    await f.startSave("workspace", roots === "old-root-late" ? "" : "/w");
    if (roots === "old-root-late") {
      f.bootstrapOldBoard();
      await flush();
    }
    f.switchBoard(roots === "new-root-missing" ? "" : undefined);
    if (order === "read-first") {
      f.firstNewRead.resolve(undefined);
      await flush();
      expect(f.block.text).toContain("当前生效：跟随宿主（全局）");
    }

    f.write.resolve(undefined);
    await flush();
    expect(f.savedWorkspaceMode()).toBe("strict");
    expect(f.savedMode()).toBe("follow-host");
    // No B read can have delivered strict yet. A’s successful reply alone proves nothing about B.
    expect.soft(previewText(f.preview)).not.toContain(strictWarning);
    expect.soft(f.note.textContent).not.toBe("已保存。");

    f.followUpRead.resolve(undefined);
    await flush();
    f.firstNewRead.resolve(undefined);
    await flush();
    const bReads = f.callServerTool.mock.calls.filter(([name, args]) =>
      name === "team_ui_approval_get" && (args as { view_token?: string })?.view_token === newToken);
    if (!sameWorkspace) expect.soft(bReads).toHaveLength(1);
    else if (order !== "write-first") expect.soft(bReads.length).toBeGreaterThan(1);
    expect.soft(f.confirmedByNewRead("workspace")).toBe(sameWorkspace);
    expect.soft(f.block.text).toContain(sameWorkspace ? "当前生效：严格（工作区）" : "当前生效：跟随宿主（全局）");
    const text = previewText(f.preview);
    expect.soft(text).toContain("用满首窗后预计可追加");
    expect.soft(text.includes(strictWarning)).toBe(sameWorkspace);
    expect(f.callServerTool.mock.calls.filter(call => call[0] === "team_ui_approval_save")).toEqual([
      ["team_ui_approval_save", { view_token: oldToken, scope: "workspace", mode: "strict" }],
    ]);
  });

  describe("workspace runtime-policy draft identity", () => {
    function workspaceDraftFixture(actualRoot = "/w", otherRoot = actualRoot) {
      const f = lifecycleFixture();
      const coordinator = boardCoordinator(f);
      const workspaceByToken = new Map([[oldToken, actualRoot], [newToken, otherRoot]]);
      const saved = new Map<string, Record<string, number | boolean>>();
      const values = estimatePolicyValues();
      const policyTool = async (name: unknown, rawArgs: unknown) => {
        if (name !== "team_ui_runtime_policy_get" && name !== "team_ui_runtime_policy_save") return f.settingsTool(name, rawArgs);
        const { view_token, scope, patch } = rawArgs as { view_token: string; scope: Scope; patch: Record<string, number | boolean> };
        const actual = workspaceByToken.get(view_token);
        if (!actual) throw new Error("unexpected runtime-policy token");
        if (name === "team_ui_runtime_policy_get") return policySnapshotResponse(values, { workspacePatch: saved.get(actual) });
        expect(scope).toBe("workspace");
        saved.set(actual, { ...saved.get(actual), ...patch });
        return { structuredContent: {} };
      };
      f.callServerTool.mockImplementation(policyTool);
      const reopen = async (token: string, exposedRoot: string) => {
        // Both tokens can open the same board name; only the server knows their actual root.
        coordinator.installBoard("A", token, exposedRoot);
        await flush();
        expect(f.state.token).toBe(token);
        expect(f.state.boardId).toBe("A");
      };
      const start = async (exposedRoot = "") => {
        await reopen(oldToken, exposedRoot);
        await f.visit("orchestration");
        await f.selectScope("workspace");
        expect(f.inputs.readOnlyMaxTurns.value).toBe("30");
      };
      const save = async () => {
        const button = f.control("policySaveBtn");
        expect(button.disabled).toBe(false);
        button.click();
        await flush();
      };
      const writes = () => f.callServerTool.mock.calls.filter(([name]) => name === "team_ui_runtime_policy_save");
      return { ...f, saved, reopen, start, save, writes, coordinator, policyTool, workspaceByToken };
    }

    it.each(["active", "stashed"] as const)("keeps an %s project draft when the same token and board receive their root", async location => {
      const f = workspaceDraftFixture();
      await f.start();
      f.input("readOnlyMaxTurns", "45");
      expect(f.view.hasUnsavedSettingsDraft()).toBe(true);
      if (location === "stashed") await f.selectScope("global");
      expect(f.writes()).toEqual([]);

      // A bootstrap result for the same view fills in the root without changing the bound project.
      await f.reopen(oldToken, "/w");
      if (location === "stashed") await f.selectScope("workspace");
      expect.soft(f.inputs.readOnlyMaxTurns.value).toBe("45");
      expect.soft(roleEstimateLine(f.preview, "只读")).toMatch(/初始 45 轮.*预计可追加 2 次/u);
      expect.soft(f.view.hasUnsavedSettingsDraft()).toBe(true);
      expect(f.writes()).toEqual([]);
    });

    it("does not inherit or submit another rootless same-name board’s project draft", async () => {
      const f = workspaceDraftFixture("/w1", "/w2");
      await f.start();
      f.input("readOnlyMaxTurns", "45");
      await f.reopen(newToken, "");
      expect.soft(f.inputs.readOnlyMaxTurns.value).toBe("30");
      expect.soft(roleEstimateLine(f.preview, "只读")).toMatch(/初始 30 轮.*预计可追加 2 次/u);
      expect.soft(f.view.hasUnsavedSettingsDraft()).toBe(false);

      f.input("continueTurnIncrement", "40");
      expect(f.writes()).toEqual([]);
      await f.save();
      expect.soft(f.writes()).toEqual([["team_ui_runtime_policy_save", { view_token: newToken, scope: "workspace", patch: { continueTurnIncrement: 40 } }]]);
      expect.soft(f.saved.get("/w2")).toEqual({ continueTurnIncrement: 40 });
      expect(f.saved.has("/w1")).toBe(false);

      // B’s save must not discard A’s still-valid, private draft.
      await f.reopen(oldToken, "");
      expect(f.inputs.readOnlyMaxTurns.value).toBe("45");
      expect(f.inputs.continueTurnIncrement.value).toBe("30");
    });

    it("does not resurrect a rootless draft reverted by the same view before bootstrap", async () => {
      const f = workspaceDraftFixture();
      await f.start();
      f.input("readOnlyMaxTurns", "45");
      await f.selectScope("global");
      await f.selectScope("workspace");
      expect(f.inputs.readOnlyMaxTurns.value).toBe("45");
      f.input("readOnlyMaxTurns", "30");
      expect(f.view.hasUnsavedSettingsDraft()).toBe(false);
      await f.reopen(oldToken, "/w");
      await f.selectScope("global");
      await f.selectScope("workspace");
      expect(f.inputs.readOnlyMaxTurns.value).toBe("30");
      expect(f.view.hasUnsavedSettingsDraft()).toBe(false);
      await f.save();
      expect(f.writes()).toEqual([]);
    });

    it("keeps the same known project and board draft across a token change", async () => {
      const f = workspaceDraftFixture();
      await f.start("/w");
      f.input("readOnlyMaxTurns", "45");
      await f.reopen(newToken, "/w");
      expect(f.inputs.readOnlyMaxTurns.value).toBe("45");
      expect(f.view.hasUnsavedSettingsDraft()).toBe(true);
      expect(f.writes()).toEqual([]);
    });

    function draftNavigationFixture() {
      const f = workspaceDraftFixture();
      const boards = ["/w", "/other-workspace"].map(workspace_root => ({ workspace_root, board_id: "A", task_count: 1 }));
      // Simulate an already discovered menu, including selection before the pending bootstrap completes.
      f.state.boards = boards;
      const bootstrap = deferred();
      const directory = deferred();
      let pendingOldRead: ReturnType<typeof deferred> | undefined;
      let bootstrapRequests = 0;
      let selected = 0;
      const calls = (tool: string) => f.callServerTool.mock.calls.filter(([name]) => name === tool);
      const boardResult = (token: string, workspace_root: string) => ({
        structuredContent: { board_id: "A", workspace_root, boards }, _meta: { view_token: token },
      });
      f.callServerTool.mockImplementation(async (name, rawArgs) => {
        if (name === "team_ui_bootstrap") return (++bootstrapRequests === 1 ? bootstrap : directory).promise;
        const args = rawArgs as { view_token: string; board_id?: string; workspace_root?: string; scope?: Scope };
        if (name === "team_ui_select_board") {
          const root = args.workspace_root;
          if (!root || args.board_id !== "A" || !f.workspaceByToken.has(args.view_token)) throw new Error("unexpected board selection");
          const token = String(++selected).padStart(43, "s");
          f.workspaceByToken.set(token, root);
          return boardResult(token, root);
        }
        if (name === "team_ui_runtime_policy_get" && args.view_token === oldToken && args.scope === "global" && pendingOldRead) {
          const { promise } = pendingOldRead;
          pendingOldRead = undefined;
          return promise;
        }
        return f.policyTool(name, rawArgs);
      });
      const resolveBootstrap = () => bootstrap.resolve(boardResult(oldToken, "/w"));
      const startDirectoryRefresh = (allowSelection?: boolean) => {
        f.state.autoFollowLatestBoard = true;
        const refresh = f.coordinator.refreshBoardsForAutoFollow(allowSelection);
        expect(calls("team_ui_bootstrap").map(([, args]) => args)).toEqual([{ view_token: oldToken }, { view_token: oldToken }]);
        return refresh;
      };
      const resolveDirectory = (token: string | null = oldToken, boardId = "A", root = "/w") => directory.resolve({
        structuredContent: {
          board_id: boardId, ...(root ? { workspace_root: root } : {}), active_workspace_root: "/w",
          // A different, eligible recommendation makes an unintended automatic selection observable.
          recommended_board_id: "B", recommended_workspace_root: "/w",
          boards: [...boards, { board_id: "B", workspace_root: "/w", task_count: 2 }],
        },
        ...(token === null ? {} : { _meta: { view_token: token } }),
      });
      const refreshDirectory = async (allowSelection?: boolean, token: string | null = oldToken, boardId = "A", root = "/w") => {
        const priorReads = calls("team_ui_runtime_policy_get").length;
        const priorBoards = f.state.boards;
        const refreshing = startDirectoryRefresh(allowSelection);
        resolveDirectory(token, boardId, root);
        await refreshing;
        if (token === oldToken && boardId === "A") {
          expect(f.state.boards).toEqual(expect.arrayContaining([expect.objectContaining({ board_id: "B" })]));
        } else expect(f.state.boards).toBe(priorBoards);
        expect(f.state.settingsTab).toBe("diagnostics");
        expect(f.state.token).toBe(oldToken);
        expect(f.state.boardId).toBe("A");
        expect(calls("team_ui_select_board")).toEqual([]);
        expect(calls("team_ui_runtime_policy_get")).toHaveLength(priorReads);
        expect(f.writes()).toEqual([]);
      };
      const finishObsoleteBootstrap = async () => {
        const { token, boardId, workspaceRoot } = f.state;
        resolveBootstrap();
        await flush();
        expect(f.state).toMatchObject({ token, boardId, workspaceRoot });
      };
      const confirmRoot = async () => {
        const inDiagnostics = f.state.settingsTab === "diagnostics";
        const priorReads = calls("team_ui_runtime_policy_get").length;
        resolveBootstrap();
        await flush();
        expect(f.state.workspaceRoot).toBe("/w");
        expect(f.state.token).toBe(oldToken);
        if (inDiagnostics) {
          expect(f.state.settingsTab).toBe("diagnostics");
          expect(calls("team_ui_runtime_policy_get")).toHaveLength(priorReads);
        }
      };
      const startInProject = async (knownRoot = false) => {
        f.coordinator.handleToolResult({ structuredContent: { board_id: "A" }, _meta: { view_token: oldToken } });
        expect(f.state.workspaceRoot).toBe("");
        expect(calls("team_ui_bootstrap")).toEqual([["team_ui_bootstrap", { view_token: oldToken }]]);
        if (knownRoot) await confirmRoot();
        await f.visit("orchestration");
        await f.selectScope("workspace");
        expect(f.inputs.readOnlyMaxTurns.value).toBe("30");
        f.input("readOnlyMaxTurns", "45");
        expect(f.view.hasUnsavedSettingsDraft()).toBe(true);
      };
      const select = async (root: string) => {
        const before = f.state.token;
        const priorSelections = calls("team_ui_select_board").length;
        const option = (f.state.boards as typeof boards).find(board => board.workspace_root === root)!;
        f.coordinator.requestBoardSelection(option);
        await flush();
        const selections = calls("team_ui_select_board");
        expect(selections).toHaveLength(priorSelections + 1);
        expect(selections.at(-1)).toEqual(["team_ui_select_board", { workspace_root: root, board_id: "A", view_token: before }]);
        expect(f.state.workspaceRoot).toBe(root);
        expect(f.state.boardId).toBe("A");
        expect(f.state.token).not.toBe(before);
      };
      const expectDraft = (turns: "30" | "45") => {
        expect.soft(f.inputs.readOnlyMaxTurns.value).toBe(turns);
        expect.soft(roleEstimateLine(f.preview, "只读")).toContain(`初始 ${turns} 轮`);
        expect.soft(f.view.hasUnsavedSettingsDraft()).toBe(turns === "45");
        expect(f.writes()).toEqual([]);
      };
      return { ...f, startInProject, confirmRoot, select, expectDraft, resolveBootstrap,
        refreshDirectory, startDirectoryRefresh, resolveDirectory, finishObsoleteBootstrap,
        holdOldPolicyRead: () => pendingOldRead = deferred() };
    }

    it.each([
      ["the root arrives in orchestration before reselecting the same board", false, false, "/w", "45"],
      ["the root arrives in diagnostics without reselecting", false, true, null, "45"],
      ["the root was known before editing and the same board is reselected in diagnostics", true, true, "/w", "45"],
      ["another workspace’s same-named board is selected in diagnostics", false, true, "/other-workspace", "30"],
      ["the root arrives in diagnostics before reselecting the same board", false, true, "/w", "45"],
    ] as const)("preserves only the matching project draft when %s", async (_label, known, hidden, target, expected) => {
      const f = draftNavigationFixture();
      await f.startInProject(known);
      if (hidden) await f.visit("diagnostics");
      if (!known) await f.confirmRoot();
      if (target) await f.select(target);
      if (hidden) await f.visit("orchestration");
      f.expectDraft(expected);
    });

    it("never restores a reverted project draft after confirming the root off-tab and reselecting", async () => {
      const f = draftNavigationFixture();
      await f.startInProject();
      await f.selectScope("global");
      await f.selectScope("workspace");
      expect(f.inputs.readOnlyMaxTurns.value).toBe("45");
      f.input("readOnlyMaxTurns", "30");
      f.expectDraft("30");
      await f.visit("diagnostics");
      await f.confirmRoot();
      await f.select("/w");
      await f.visit("orchestration");
      f.expectDraft("30");
    });

    it("ignores a late bootstrap and policy read after selecting another project’s same-named board", async () => {
      const f = draftNavigationFixture();
      await f.startInProject();
      const oldPolicy = f.holdOldPolicyRead();
      await f.selectScope("global");
      expect(f.inputs.readOnlyMaxTurns.disabled).toBe(true);
      await f.visit("diagnostics");
      await f.select("/other-workspace");
      await f.visit("orchestration");
      f.expectDraft("30");
      const selectedToken = f.state.token;
      f.resolveBootstrap();
      oldPolicy.resolve(policySnapshotResponse(estimatePolicyValues({ readOnlyMaxTurns: 90 })));
      await flush();
      expect(f.state.token).toBe(selectedToken);
      expect(f.state.workspaceRoot).toBe("/other-workspace");
      f.expectDraft("30");
      await f.selectScope("workspace");
      f.expectDraft("30");
    });

    it("keeps a stashed project draft across repeated off-tab selections without writing settings", async () => {
      const f = draftNavigationFixture();
      await f.startInProject();
      await f.selectScope("global");
      await f.visit("diagnostics");
      await f.confirmRoot();
      for (const root of ["/other-workspace", "/w", "/other-workspace", "/w"]) await f.select(root);
      await f.visit("orchestration");
      await f.selectScope("workspace");
      f.expectDraft("45");
    });

    it.each(["active", "stashed"] as const)("keeps an %s project draft when the bound directory reply precedes recovery", async location => {
      const f = draftNavigationFixture();
      await f.startInProject();
      if (location === "stashed") await f.selectScope("global");
      await f.visit("diagnostics");
      expect(f.view.hasUnsavedSettingsDraft()).toBe(location === "active");
      // The active edit exercises the real draft guard; the stashed case uses the directory-only mode.
      await f.refreshDirectory(location === "stashed" ? false : undefined);
      await f.select("/w");
      await f.finishObsoleteBootstrap();
      await f.visit("orchestration");
      if (location === "stashed") await f.selectScope("workspace");
      f.expectDraft("45");
    });

    it("keeps the directory-confirmed draft out of a same-named board in another workspace", async () => {
      const f = draftNavigationFixture();
      await f.startInProject();
      await f.visit("diagnostics");
      await f.refreshDirectory();
      await f.select("/other-workspace");
      await f.finishObsoleteBootstrap();
      await f.visit("orchestration");
      f.expectDraft("30");
      await f.visit("diagnostics");
      await f.select("/w");
      await f.visit("orchestration");
      f.expectDraft("45");
    });

    it.each([
      ["no token", null, "A", "/w"],
      ["a different token", newToken, "A", "/w"],
      ["a different board", oldToken, "B", "/w"],
      ["only an active workspace, not a bound root", oldToken, "A", ""],
    ] as const)("does not promote a rootless draft from directory data with %s", async (_label, token, boardId, root) => {
      const f = draftNavigationFixture();
      await f.startInProject();
      await f.visit("diagnostics");
      await f.refreshDirectory(false, token, boardId, root);
      await f.select("/w");
      await f.finishObsoleteBootstrap();
      await f.visit("orchestration");
      f.expectDraft("30");
    });

    it("does not promote a provisional draft from a directory response superseded by manual navigation", async () => {
      const f = draftNavigationFixture();
      await f.startInProject();
      await f.visit("diagnostics");
      const refreshing = f.startDirectoryRefresh(false);
      await f.select("/other-workspace");
      const token = f.state.token;
      f.resolveDirectory();
      await refreshing;
      await f.finishObsoleteBootstrap();
      expect(f.state).toMatchObject({ token, workspaceRoot: "/other-workspace", boardId: "A" });
      await f.select("/w");
      await f.visit("orchestration");
      f.expectDraft("30");
    });
  });
});

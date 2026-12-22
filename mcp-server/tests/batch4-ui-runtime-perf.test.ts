import { setImmediate } from "node:timers/promises";
import { marked } from "marked";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiNode, UiTask } from "../src/ui/contract.js";

// The server tsconfig intentionally lacks DOM types. Load the actual UI views
// through variable paths and describe only the methods used by these tests.
const boardModule = "../ui/board-view.ts";
const memberModule = "../ui/member-view.ts";
const diffModule = "../ui/diff-view.ts";
const markdownModule = "../ui/markdown.ts";
const settingsModule = "../ui/settings-view.ts";
const localeModule = "../ui/i18n/index.ts";
const { createTaskBoardView } = await import(boardModule) as {
  createTaskBoardView(options: object): { render(state: object): void; resize(): void; dispose(): void };
};
const { createMemberView } = await import(memberModule) as {
  createMemberView(ctx: object, actions: object): { renderMemberView(force?: boolean): void; closeMember(): void };
};
const { createDiffView } = await import(diffModule) as {
  createDiffView(payload: object, options?: object): { element: TestElement; reveal(path: string): void; setPayload(payload: object): void; destroy(): void };
};
const { createMarkdownElement } = await import(markdownModule) as {
  createMarkdownElement(source: string, options?: { maxChars?: number; compact?: boolean }): TestElement;
};
const { createSettingsView } = await import(settingsModule) as {
  createSettingsView(ctx: object, actions: object): {
    showSettings(tab: string): void; refreshLocale(): void; updateSettingsPanels(): void; updateAvatarSettings(): void;
    calibrateSurfaceStyle(): Promise<void>; loadRuntimePolicy(): Promise<void>; invalidateRuntimePolicy(): void;
    connectionLocked(): boolean; hasUnsavedSettingsDraft(): boolean; disposeSettings(): void;
  };
};
const { setLocale } = await import(localeModule) as { setLocale(locale: string): void };

type Operation = { element: TestElement; kind: string };
class TestDocument extends EventTarget {
  operations: Operation[] = [];
  activeElement: TestElement | null = null;
  hidden = true;
  documentElement = this.createElement("html");
  body = this.createElement("body");
  constructor() { super(); this.documentElement.append(this.body); }
  createElement(tag: string): TestElement { return new TestElement(this, tag); }
  createElementNS(namespace: string, tag: string) { const node = this.createElement(tag); node.namespaceURI = namespace; return node; }
  createTextNode(text: string) { const node = this.createElement("#text"); node.textContent = text; return node; }
  createDocumentFragment() { return this.createElement("#fragment"); }
  querySelector(selector: string) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector: string) { return this.documentElement.querySelectorAll(selector); }
  getElementById(id: string) { return this.querySelector("#" + id); }
}

class TestElement extends EventTarget {
  tagName: string;
  namespaceURI = "";
  parentElement: TestElement | null = null;
  children: TestElement[] = [];
  #attributes = new Map<string, string>();
  #styles = new Map<string, string>();
  #text = "";
  #className = "";
  #hidden = false;
  #title = "";
  id = "";
  type = "";
  value = "";
  open = false;
  checked = false;
  disabled = false;
  scrollTop = 0;
  constructor(readonly ownerDocument: TestDocument, tag: string) { super(); this.tagName = tag.toUpperCase(); }
  record(kind: string) { this.ownerDocument.operations.push({ element: this, kind }); }
  get textContent(): string { return this.#text + this.children.map(child => child.textContent).join(""); }
  set textContent(text: string) { this.record("text"); this.#text = text; for (const child of [...this.children]) child.remove(); }
  get className() { return this.#className; }
  set className(value: string) { this.record("class"); this.#className = value; }
  get hidden() { return this.#hidden; }
  set hidden(value: boolean) { this.record("hidden"); this.#hidden = value; }
  get title() { return this.#title; }
  set title(value: string) { this.record("title"); this.#title = value; }
  get firstElementChild(): TestElement | null { return this.children[0] ?? null; }
  get childElementCount() { return this.children.length; }
  get nextElementSibling(): TestElement | null { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] ?? null; }
  get isConnected() { return this.ownerDocument.documentElement.contains(this); }
  style = {
    setProperty: (key: string, value: string) => { this.record("style"); this.#styles.set(key, value); },
    removeProperty: (key: string) => { this.record("style"); this.#styles.delete(key); },
    getPropertyValue: (key: string) => this.#styles.get(key) ?? "",
  };
  dataset = new Proxy({} as Record<string, string>, {
    set: (data, key, value) => { this.record("dataset"); return Reflect.set(data, key, value); },
    deleteProperty: (data, key) => { this.record("dataset"); return Reflect.deleteProperty(data, key); },
  });
  classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    add: (...names: string[]) => names.forEach(name => this.classList.toggle(name, true)),
    remove: (...names: string[]) => names.forEach(name => this.classList.toggle(name, false)),
    toggle: (name: string, enabled = !this.classList.contains(name)) => {
      const classes = new Set(this.className.split(/\s+/u).filter(Boolean));
      if (enabled) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(" ");
    },
  };
  setAttribute(name: string, value: string) { this.record(name); this.#attributes.set(name, value); }
  getAttribute(name: string) { return this.#attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.#attributes.has(name); }
  removeAttribute(name: string) { this.record(name); this.#attributes.delete(name); }
  toggleAttribute(name: string, on = !this.#attributes.has(name)) { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); }
  contains(target: unknown): boolean { return this === target || this.children.some(child => child.contains(target)); }
  matches(selector: string): boolean {
    if (selector.includes(",")) return selector.split(",").some(part => this.matches(part.trim()));
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector === "[hidden]") return this.hidden;
    if (selector.startsWith("[")) return this.#attributes.has(selector.slice(1, -1));
    return this.tagName === selector.toUpperCase();
  }
  closest(selector: string): TestElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector: string): TestElement[] {
    this.record("query:" + selector);
    const found: TestElement[] = [];
    const walk = (node: TestElement) => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  insertBefore(child: TestElement, before: TestElement | null) {
    if (before && before.parentElement !== this) throw new Error("Invalid insertion anchor");
    if (child === before) return;
    if (child.tagName === "#FRAGMENT") {
      for (const item of [...child.children]) this.insertBefore(item, before);
      return;
    }
    child.record("insert");
    child.remove();
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    child.parentElement = this;
  }
  append(...nodes: (TestElement | string)[]) {
    for (const child of nodes) this.insertBefore(typeof child === "string" ? this.ownerDocument.createTextNode(child) : child, null);
  }
  prepend(child: TestElement) { this.insertBefore(child, this.firstElementChild); }
  replaceChildren(...nodes: (TestElement | string)[]) {
    this.record(nodes.some(node => typeof node !== "string" && node.tagName === "#FRAGMENT") ? "replace:fragment" : "replace");
    this.#text = "";
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    this.record("remove");
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentElement = null;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
  }
  focus() { this.record("focus"); this.ownerDocument.activeElement = this; }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click", { cancelable: true })); }
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 }; }
}

function mountDom() {
  const doc = new TestDocument();
  const matchMedia = () => Object.assign(new EventTarget(), { matches: false });
  const make = (tag = "div") => { const element = doc.createElement(tag); doc.body.append(element); return element; };
  const window = Object.assign(new EventTarget(), { matchMedia, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", window);
  vi.stubGlobal("matchMedia", matchMedia);
  vi.stubGlobal("HTMLElement", TestElement);
  vi.stubGlobal("HTMLButtonElement", TestElement);
  vi.stubGlobal("Element", TestElement);
  vi.stubGlobal("Node", TestElement);
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} takeRecords() { return []; } });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  return { doc, make, reset: () => { doc.operations.length = 0; } };
}

function viewElements(make: (tag?: string) => TestElement, lists: Record<string, TestElement[]> = {}) {
  const all = new Map<string, TestElement>();
  const get = (key: string) => {
    if (!all.has(key)) all.set(key, make());
    return all.get(key)!;
  };
  const elements = new Proxy({}, { get: (_target, key: string) => lists[key] ?? get(key) });
  return { get, elements };
}

const worker: UiNode = { id: "ext:worker", kind: "external", label: "Worker", state: "coding", avatar_key: "worker", task_ids: ["task-1"], logs: [], turns_used: 2, max_turns: 20 };
const firstTask: UiTask = { id: "task-1", subject: "Work", status: "in_progress", owner: worker.id, revision: 1, ready: true, blocked_by: [], write_scopes: [], has_overlap: false };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("batch 4 browser rendering work", () => {
  it.each(["list", "kanban"])("updates and moves just the affected row on a 256-task status change in %s", layout => {
    const { doc, make, reset } = mountDom();
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => layout === "kanban" ? "1" : "0" }));
    const board = make(), onTask = vi.fn(), onIntervene = vi.fn();
    const view = createTaskBoardView({ board, filters: make(), layoutToggle: make(), focusRow: make(), focusLabel: make(), clearFocus: make(), onTask, onMember() {}, onIntervene, onClearFocus() {}, avatarFor: () => undefined });
    const tasks = Array.from({ length: 256 }, (_, i): UiTask => ({ ...firstTask, id: `task-${i + 1}`, owner: i === 255 ? worker.id : null, status: i === 255 ? "blocked" : "in_progress" }));
    const state = { tasks, nodes: [{ ...worker, task_ids: ["task-256"] }], focusedMemberId: null, focusedTaskId: null };
    view.render(state);
    const rows = board.querySelectorAll(".task-card");
    expect(rows).toHaveLength(256);
    const stable = rows[255]!.querySelector(".task-main")!;
    const intervene = rows[255]!.querySelector(".task-ctx-action")!;
    stable.focus();
    reset();
    const next = structuredClone(state);
    next.tasks[0]!.status = "completed";
    next.tasks[255]!.revision++;
    next.nodes[0]!.updated_at = "2026-04-02T00:00:00Z";
    view.render(next);
    const writes = doc.operations.filter(operation => !operation.kind.startsWith("query:") && operation.kind !== "focus");
    expect(rows.filter(row => writes.some(({ element }) => row.contains(element)))).toEqual([rows[0]]);
    expect(board.querySelectorAll(".task-card")).toEqual([...rows.slice(1), rows[0]]);
    expect(rows[0]!.dataset.status).toBe("completed");
    expect(doc.activeElement).toBe(stable);
    stable.click();
    intervene.click();
    expect(onTask.mock.calls[0]?.[0]).toBe(next.tasks[255]);
    expect(onIntervene.mock.calls[0]?.[0]).toBe(next.tasks[255]);
    expect(onIntervene.mock.calls[0]?.[1]).toBe(next.nodes[0]);
    reset();
    const equivalent = structuredClone(next);
    view.render(equivalent);
    expect(doc.operations).toEqual([]);
    intervene.click();
    expect(onIntervene.mock.calls[1]?.[0]).toBe(equivalent.tasks[255]);
    expect(onIntervene.mock.calls[1]?.[1]).toBe(equivalent.nodes[0]);
    reset();
    view.resize(); // Forced layout refresh still repaints stable rows.
    expect(doc.operations.some(({ element, kind }) => element === rows[1] && kind === "dataset")).toBe(true);
    view.dispose();
  });

  it("skips equivalent member metrics and head writes while retaining live task clicks and focus", () => {
    const { doc, make, reset } = mountDom();
    const { elements, get } = viewElements(make, { memberTabs: [] });
    get("viewMember").append(get("memberMini"), get("memberBack"), get("memberBody"), get("memberActions"));
    const state = { surface: "member", selectedNodeId: worker.id, selectedTaskId: null, boardId: "board", ["token"]: null, readingExpanded: true,
      destroyed: false, sessionGeneration: 0, statusKind: "none", memberTab: "overview", sidecarBridge: null,
      standaloneMember: null, availableModelAliases: [], showManualWorktreeMerge: false, killArmedNodeId: null,
      snapshot: { runtime_connected: false, tasks: [firstTask], nodes: [worker] } };
    const selectTask = vi.fn();
    const view = createMemberView({ elements, state, app: {}, avatarFor: () => undefined,
      findNode: (id: string) => state.snapshot.nodes.find(node => node.id === id),
      findTask: (id: string) => state.snapshot.tasks.find(task => task.id === id),
    }, { selectTask });
    view.renderMemberView();
    const metrics = get("memberBody").querySelector(".member-metrics")!;
    const head = get("viewMember").querySelector("#member-head-meta")!;
    const button = metrics.querySelector(".task-chip")!;
    button.focus();
    reset();
    state.snapshot = structuredClone(state.snapshot);
    state.snapshot.tasks[0]!.revision++;
    view.renderMemberView();
    expect(doc.operations.filter(({ element }) => element === metrics || element === head)).toEqual([]);
    expect(doc.activeElement).toBe(button);
    button.click();
    expect(selectTask.mock.calls[0]?.[0]).toBe(state.snapshot.tasks[0]);

    reset();
    state.snapshot.nodes[0]!.turns_used = 3;
    view.renderMemberView();
    expect(doc.operations.some(({ element, kind }) => element === head && kind === "replace")).toBe(true);
    expect(doc.operations.some(({ element }) => element === metrics)).toBe(false);
    expect(doc.activeElement).toBe(button);

    state.snapshot.tasks[0]!.subject = "Changed";
    view.renderMemberView();
    expect(doc.activeElement).toBe(metrics.querySelector(".task-chip"));
    expect(doc.activeElement).not.toBe(button);
    expect(doc.activeElement?.textContent).toContain("Changed");
    view.closeMember();
  });

  it("batches diff DOM and defers new and asynchronously loaded rows while a file is collapsed", async () => {
    const { doc, reset } = mountDom();
    const path = "src/file.ts", count = 240;
    const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n` + Array.from({ length: count }, (_, i) => `+line ${i + 1}`).join("\n") + "\n";
    const entry = { path, status: " M" };
    const loadFile = vi.fn(async () => ({ file_path: path, patch }));
    const view = createDiffView({ files: [entry] }, { loadFile });
    const card = () => view.element.querySelector(".diff-file-card")!;
    const toggle = () => card().querySelector(".diff-file-toggle")!;
    const lineWrites = () => doc.operations.filter(({ element, kind }) => kind === "dataset" && element.classList.contains("diff-line"));
    toggle().click();
    reset();
    view.setPayload({ files: [entry], patch });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(card().querySelector(".diff-file-additions")?.textContent).toBe("+240");
    expect(lineWrites()).toHaveLength(0);
    expect(doc.operations.filter(({ kind }) => kind === "replace:fragment").map(({ element }) => element.className)).toEqual(["diff-file-nav", "diff-files"]);
    view.reveal(path);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(doc.activeElement).toBe(card());
    expect(card().querySelectorAll(".diff-line-add")).toHaveLength(count);
    expect(card().querySelectorAll(".diff-line-code").at(-1)?.textContent).toBe("line 240");

    view.setPayload({ files: [entry], truncated: true });
    card().querySelector(".diff-file-load")!.click();
    const ariaControl = toggle().getAttribute("aria-controls");
    expect(card().querySelector(".diff-file-lines")?.getAttribute("aria-busy")).toBe("true");
    toggle().click();
    reset();
    await setImmediate();
    expect(loadFile).toHaveBeenCalledWith(path);
    expect(toggle().getAttribute("aria-controls")).toBe(ariaControl);
    expect(card().querySelector(".diff-file-lines")?.getAttribute("aria-busy")).toBeNull();
    expect(card().querySelector(".diff-file-additions")?.textContent).toBe("+240");
    expect(lineWrites()).toHaveLength(0);
    toggle().click();
    expect(card().querySelectorAll(".diff-line-add")).toHaveLength(count);
    view.destroy();
  });

  it("uses a bounded Markdown lexer LRU without sharing DOM or truncation output", () => {
    mountDom();
    const lexer = vi.spyOn(marked, "lexer");
    const source = "**batch 4 cached**";
    const first = createMarkdownElement(source);
    const second = createMarkdownElement(source + " hidden tail", { maxChars: source.length, compact: true });
    expect(lexer).toHaveBeenCalledTimes(1);
    expect(first.querySelector(".md-truncated")).toBeNull();
    expect(second.querySelector(".md-truncated")).not.toBeNull();
    const firstBold = first.querySelector("strong")!;
    const secondBold = second.querySelector("strong")!;
    expect(firstBold).not.toBe(secondBold);
    firstBold.textContent = "changed";
    expect(secondBold.textContent).toBe("batch 4 cached");

    for (let i = 0; i < 127; i++) createMarkdownElement(`batch 4 LRU ${i}`);
    createMarkdownElement(source); // Keep this entry fresh as a new entry evicts the oldest.
    createMarkdownElement("batch 4 LRU 127");
    expect(lexer).toHaveBeenCalledTimes(129);
    createMarkdownElement(source);
    expect(lexer).toHaveBeenCalledTimes(129);
    createMarkdownElement("batch 4 LRU 0");
    expect(lexer).toHaveBeenCalledTimes(130);
  });

  it("keeps appearance eager but mounts and reuses connection and avatar panels only on entering settings", async () => {
    const { doc, make } = mountDom();
    const modelTab = make("button"), webTab = make("button");
    modelTab.dataset.connectionTab = "model";
    webTab.dataset.connectionTab = "web";
    const { elements, get } = viewElements(make, { tabs: [], connectionTabs: [modelTab, webTab], themeModeButtons: [], appearanceButtons: [], memberTabs: [] });
    const state = { surface: "main", settingsTab: "models", connectionScope: "global", connectionTab: "model", boardId: "board", workspaceRoot: "/workspace",
      themeMode: "host", surfaceStyle: "liquid_glass", crewCompactOverride: null, approval: { status: "unknown", saving: false },
      ["token"]: "a", destroyed: false, selectingBoardVersion: undefined as number | undefined };
    const callServerTool = vi.fn(async (name: string) => ({
      structuredContent: name === "team_ui_runtime_policy_get"
        ? { defaults: { allowLeaderAutoContinue: false }, effective: { uiThemeStyle: "solid_minimal" } } : {},
    }));
    const setSurface = (surface: string) => { state.surface = surface; if (surface === "settings") view.showSettings(state.settingsTab); else view.updateSettingsPanels(); };
    get("policyScope").value = "global";
    const view = createSettingsView({ elements, state, callServerTool, showToast: vi.fn() }, {
      setSurface, setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(),
    });
    const hosts = [get("modelSettings"), get("webSettings"), get("avatarSettings")];
    try {
      expect(doc.documentElement.dataset.surface).toBe("liquid-glass");
      view.updateSettingsPanels();
      view.updateAvatarSettings();
      view.invalidateRuntimePolicy();
      view.refreshLocale();
      await view.calibrateSurfaceStyle();
      expect(doc.documentElement.dataset.surface).toBe("solid-minimal");
      expect(hosts.map(host => host.childElementCount)).toEqual([0, 0, 0]);
      expect(callServerTool.mock.calls.map(([name]) => name)).toEqual(["team_ui_runtime_policy_get"]);
      await view.loadRuntimePolicy();
      expect(get("policySaveBtn").disabled).toBe(false);
      expect(hosts.map(host => host.childElementCount)).toEqual([0, 0, 0]);

      get("settings").click();
      await setImmediate();
      const mounted = hosts.map(host => host.firstElementChild);
      expect(mounted.every(Boolean)).toBe(true);
      expect(get("avatarSettings").querySelector("#avatar-pack-delete-confirm")?.classList.contains("lg-refract")).toBe(true);
      expect(get("modelSettings").hidden).toBe(false);
      expect(callServerTool.mock.calls.map(([name]) => name)).toContain("team_ui_models_list");
      const webPanel = get("webSettings").querySelector(".web-settings")!;
      const label = webPanel.getAttribute("aria-label");
      setLocale("en");
      view.refreshLocale();
      expect(webPanel.getAttribute("aria-label")).not.toBe(label);
      webTab.click();
      await setImmediate();
      expect(webTab.getAttribute("aria-selected")).toBe("true");
      expect(doc.activeElement).toBe(webTab);
      expect(get("webSettings").hidden).toBe(false);
      expect(callServerTool.mock.calls.map(([name]) => name)).toContain("team_ui_web_config_get");
      expect(view.hasUnsavedSettingsDraft()).toBe(false);
      state.selectingBoardVersion = 1;
      view.updateSettingsPanels();
      expect(view.connectionLocked()).toBe(true);
      expect(modelTab.disabled).toBe(true);
      state.selectingBoardVersion = undefined;
      view.updateSettingsPanels();
      await setImmediate();
      setSurface("main");
      setSurface("settings");
      await setImmediate();
      expect(hosts.map(host => host.firstElementChild)).toEqual(mounted);
      view.showSettings("appearance");
      await setImmediate();
      expect(callServerTool.mock.calls.map(([name]) => name)).toContain("team_ui_avatar_settings_get");
      expect(get("avatarSettings").firstElementChild).toBe(mounted[2]);
    } finally { view.disposeSettings(); }
  });
});

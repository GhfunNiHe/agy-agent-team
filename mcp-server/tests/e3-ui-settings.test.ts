import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";

// E3 P2-10: real settings-view factories in the same tiny fake DOM style as
// v063-settings.test.ts. The approval confirmation must work without window.confirm.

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
  append(...nodes: Control[]) { for (const child of nodes) { child.parent = this; this.children.push(child); } }
  prepend(...nodes: Control[]) { for (const child of nodes) child.parent = this; this.children.unshift(...nodes); }
  replaceChildren(...nodes: Control[]) { this.children = []; this.append(...nodes); }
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


let settingsScript: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "runtime-policy-view", "settings-view", "member-view", "avatar-settings", "appearance-view", "draft-stash", "surface-style-sync"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "SettingsViews", format: "iife", write: false,
  });
  settingsScript = new Script(outputFiles[0]!.text + "\nSettingsViews;");
});

interface ApprovalSettingsView {
  loadApproval(): Promise<void>;
  showSettings(tab: string): void;
  updateSettingsPanels(): void;
  disposeSettings(): void;
}
interface SettingsViewsFixture {
  createSettingsView(ctx: unknown, actions: unknown): ApprovalSettingsView;
  readSnapshot(data: unknown): { nodes: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>> };
}

function approvalFixture() {
  const doc = createFakeDocument();
  const confirm = vi.fn(() => false);
  const context = {
    document: doc,
    HTMLElement: Control,
    Element: Control,
    HTMLDialogElement: Control,
    window: {
      setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
      requestAnimationFrame(callback: () => void) { callback(); return 0; },
      confirm,
      localStorage: undefined,
    },
    navigator: { clipboard: { writeText: vi.fn(async (_path: string) => {}) } },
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
  const views = settingsScript.runInNewContext(context) as SettingsViewsFixture;
  (globalThis as unknown as { fakeDocument: FakeDocument }).fakeDocument = doc;

  const fields = new Map<string, Control>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new Control("div", doc));
    return fields.get(name)!;
  };
  const lists: Record<string, Control[]> = { tabs: [], connectionTabs: [], themeModeButtons: [], appearanceButtons: [], memberTabs: [] };
  const elements = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => typeof key === "string" ? (lists[key] ?? control(key)) : undefined,
  });
  const callServerTool = vi.fn(async (name: string, args?: Record<string, unknown>) => {
    if (name === "team_ui_approval_get") {
      return { structuredContent: { mode: "strict", workspace_mode: "strict", global_mode: "strict", source: "default", sidecar_enabled: false } };
    }
    if (name === "team_ui_approval_save") {
      const mode = String(args?.mode ?? "follow-host");
      const scope = args?.scope === "workspace" ? "workspace" : "global";
      return { structuredContent: {
        mode,
        workspace_mode: scope === "workspace" ? mode : "strict",
        global_mode: scope === "global" ? mode : "strict",
        source: "default",
        sidecar_enabled: false,
      } };
    }
    throw new Error("unexpected tool: " + name);
  });
  const state: Record<string, any> = {
    token: "a", statusKind: "none", standaloneMember: null, sidecarBridge: null, availableModelAliases: [],
    showManualWorktreeMerge: false, boardId: "b", workspaceRoot: "/w",
    memberTab: "conversation", selectedNodeId: "n", surface: "member", selectedTaskId: "t", drawerOpen: true,
    drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "b" }),
    surfaceStyle: "liquid_glass", destroyed: false, themeMode: "host", crewCompactOverride: null,
    liquidGlass: null, sending: false, relaySending: false, killArmedNodeId: null, selectionVersion: 0,
    approval: { status: "unknown", settings: null, scope: "global", saving: false, message: "" },
    sidecarEnableArmed: false, sidecarEnabling: false, includeArchived: false,
    connectionScope: "global", connectionTab: "model", settingsTab: "orchestration",
  };
  const ctx = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(),
    findNode: (id: string) => (state.snapshot as { nodes: Array<Record<string, unknown>> }).nodes.find(node => node.id === id),
    findTask: (id: string) => (state.snapshot as { tasks: Array<Record<string, unknown>> }).tasks.find(task => task.id === id) ?? null,
    app: { sendMessage: callServerTool },
  };
  const actions = {
    restartAvatarRequest: vi.fn(), setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(), setSurface: vi.fn(),
    renderTopology: vi.fn(), recoverBoard: vi.fn(async () => {}), runPoll: vi.fn(async () => {}),
    cleanupFinishedBoards: vi.fn(async () => {}),
  };
  const view = views.createSettingsView(ctx, actions);
  return { view, state, control, doc, callServerTool, confirm };
}

function modeButtons(block: Control): Control[] {
  return block.querySelector(".mode-switch")!.children;
}

describe("E3 UI P2-10 approval confirmation without window.confirm", () => {
  it("does not use modal or HTML injection primitives in the settings view source", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../ui/settings-view.ts"), "utf8");
    expect(source).not.toContain("window.confirm");
    for (const forbidden of ["innerHTML", "outerHTML", "eval(", "new Function"]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it("arms auto approval on the first click, focuses the confirmation, and saves only on the second", async () => {
    const f = approvalFixture();
    await f.view.loadApproval();
    const block = f.control("approvalBlock");
    const saves = () => f.callServerTool.mock.calls.filter((call) => call[0] === "team_ui_approval_save");
    expect(block.hidden).toBe(false);
    expect(block.children).toHaveLength(4);
    expect(modeButtons(block)[2]!.textContent).toBe("自动");

    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(0);
    expect(f.confirm).not.toHaveBeenCalled();
    expect(block.children).toHaveLength(5);
    expect(f.control("approvalNote").textContent).toContain("再次点击");
    expect(f.control("approvalNote").textContent).toContain("自动批准计划");
    expect(f.control("approvalNote").textContent).toContain("Esc");
    const armed = modeButtons(block);
    expect(armed[2]!.textContent).toContain("再次点击确认");
    expect(armed[2]!.getAttribute("aria-pressed")).toBe("false");
    expect(f.doc.activeElement).toBe(armed[2]);
    expect(block.children[4]!.children[0]!.textContent).toBe("取消");

    armed[2]!.click();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]![1]).toEqual({ view_token: "a", scope: "global", mode: "auto" });
    await flush();
    expect(f.control("approvalNote").textContent).toBe("已保存。");
    expect(modeButtons(block)[2]!.getAttribute("aria-pressed")).toBe("true");
    expect(f.confirm).not.toHaveBeenCalled();
  });

  it("disarms from the Cancel button and restores focus to the automatic option", async () => {
    const f = approvalFixture();
    await f.view.loadApproval();
    const block = f.control("approvalBlock");
    const saves = () => f.callServerTool.mock.calls.filter((call) => call[0] === "team_ui_approval_save");
    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);

    block.children[4]!.children[0]!.click();
    expect(block.children).toHaveLength(4);
    expect(modeButtons(block)[2]!.textContent).toBe("自动");
    expect(f.doc.activeElement).toBe(modeButtons(block)[2]);
    expect(saves()).toHaveLength(0);

    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);
    expect(saves()).toHaveLength(0);
  });

  it("disarms with Escape and leaves other keys alone", async () => {
    const f = approvalFixture();
    await f.view.loadApproval();
    const block = f.control("approvalBlock");
    const saves = () => f.callServerTool.mock.calls.filter((call) => call[0] === "team_ui_approval_save");
    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);

    block.fire("keydown", { key: "Enter", preventDefault: vi.fn() });
    expect(block.children).toHaveLength(5);
    const escape = { key: "Escape", preventDefault: vi.fn() };
    block.fire("keydown", escape);
    expect(escape.preventDefault).toHaveBeenCalledTimes(1);
    expect(block.children).toHaveLength(4);
    expect(modeButtons(block)[2]!.textContent).toBe("自动");
    expect(f.doc.activeElement).toBe(modeButtons(block)[2]);
    expect(saves()).toHaveLength(0);

    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);
    expect(saves()).toHaveLength(0);
  });

  it("requires a fresh confirmation after switching the approval scope", async () => {
    const f = approvalFixture();
    await f.view.loadApproval();
    const block = f.control("approvalBlock");
    const saves = () => f.callServerTool.mock.calls.filter((call) => call[0] === "team_ui_approval_save");
    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);

    const scopes = block.children[1]!.children;
    expect(scopes[0]!.textContent).toBe("工作区");
    expect(scopes[1]!.textContent).toBe("全局");
    scopes[0]!.click();
    expect(f.state.approval.scope).toBe("workspace");
    expect(block.children).toHaveLength(4);
    expect(modeButtons(block)[2]!.textContent).toBe("自动");
    expect(saves()).toHaveLength(0);

    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(0);
    expect(block.children).toHaveLength(5);
    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]![1]).toEqual({ view_token: "a", scope: "workspace", mode: "auto" });
    await flush();
  });

  it("does not let an arm from an old board token confirm a save after the token changes", async () => {
    const f = approvalFixture();
    await f.view.loadApproval();
    const block = f.control("approvalBlock");
    const saves = () => f.callServerTool.mock.calls.filter((call) => call[0] === "team_ui_approval_save");
    modeButtons(block)[2]!.click();
    expect(block.children).toHaveLength(5);

    f.state.token = "b";
    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(0);
    expect(block.children).toHaveLength(5);
    expect(f.control("approvalNote").textContent).toContain("再次点击");

    await f.view.loadApproval();
    expect(block.children).toHaveLength(4);
    expect(modeButtons(block)[2]!.textContent).toBe("自动");
    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(0);
    modeButtons(block)[2]!.click();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]![1]).toEqual({ view_token: "b", scope: "global", mode: "auto" });
    await flush();
  });
});

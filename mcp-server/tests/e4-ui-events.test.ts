import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { crc32 } from "node:zlib";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EN } from "../ui/i18n/locales/en.js";
import { ZH_CN } from "../ui/i18n/locales/zh-CN.js";

// E4 P3-4 / P3-6 / P3-8(3): real browser UI modules in the tiny fake DOM used by
// e2-panel-isolation and e3-ui-settings. These tests exercise the observed DOM
// events (click / change / message), not just source text.

const STYLE = new Proxy({ setProperty() {}, removeProperty() {}, getPropertyValue: () => "" } as Record<string, unknown>, {
  get: (target, key: string) => (key in target ? target[key] : ""),
  set: (target, key: string, value: unknown) => { target[key] = value; return true; },
});

class FakeClassList {
  private classes = new Set<string>();
  add(...names: string[]) { for (const name of names) if (name) this.classes.add(name); }
  remove(...names: string[]) { for (const name of names) this.classes.delete(name); }
  contains(name: string) { return this.classes.has(name); }
  toggle(name: string, force?: boolean) {
    const on = force === undefined ? !this.classes.has(name) : force;
    if (on) this.classes.add(name); else this.classes.delete(name);
    return on;
  }
  get value() { return [...this.classes].join(" "); }
  set value(text: string) { this.classes = new Set(text.split(/\s+/).filter(Boolean)); }
  [Symbol.iterator]() { return this.classes[Symbol.iterator](); }
}

function attrCamel(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

function datasetValue(node: FakeNode, attr: string): string | undefined {
  if (!attr.startsWith("data-")) return undefined;
  return node.dataset[attrCamel(attr)];
}

class FakeNode {
  readonly tag: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeNode[] = [];
  parent: FakeNode | null = null;
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  readonly classList: FakeClassList;
  readonly style = STYLE;
  hidden = false;
  disabled = false;
  open = false;
  value = "";
  checked = false;
  textContentValue = "";
  id = "";
  type = "";
  title = "";
  scrollTop = 0;
  scrollLeft = 0;
  selectionStart = 0;
  selectionEnd = 0;
  isConnected = true;
  offsetWidth = 0;
  offsetHeight = 0;
  offsetLeft = 0;
  offsetTop = 0;
  clientWidth = 0;
  files: unknown[] = [];
  focusCalls: unknown[] = [];
  constructor(tag: string, doc: FakeDocument) {
    this.tag = tag;
    this.ownerDocument = doc;
    this.classList = new FakeClassList();
  }
  get tagName() { return this.tag.toUpperCase(); }
  get className() { return this.classList.value; }
  set className(value: string) { this.classList.value = value; }
  get textContent() { return this.textContentValue; }
  set textContent(value: string) { this.textContentValue = value; }
  get text(): string {
    const own = this.textContentValue;
    const nested = this.children.map(child => child.text).filter(Boolean).join(" ");
    return [own, nested].filter(Boolean).join(" ");
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    if (name === "class") this.className = String(value);
  }
  getAttribute(name: string): string | null {
    if (this.attributes.has(name)) return this.attributes.get(name)!;
    if (name === "id") return this.id || null;
    if (name === "class") return this.className || null;
    return null;
  }
  removeAttribute(name: string) { this.attributes.delete(name); }
  hasAttribute(name: string) { return this.attributes.has(name); }
  toggleAttribute(name: string, force?: boolean) {
    const on = force === undefined ? !this.attributes.has(name) : force;
    if (on) this.attributes.set(name, ""); else this.attributes.delete(name);
    return on;
  }
  append(...nodes: unknown[]) {
    for (const node of nodes) {
      if (!(node instanceof FakeNode)) continue;
      if (node.tag === "#fragment") { this.append(...node.children); continue; }
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(...nodes: unknown[]) {
    const list = nodes.filter((node): node is FakeNode => node instanceof FakeNode);
    for (const node of list.reverse()) if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    for (const node of list) { node.parent = this; }
    this.children.unshift(...list);
  }
  replaceChildren(...nodes: unknown[]) {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }
  contains(node: unknown): boolean {
    if (!(node instanceof FakeNode)) return false;
    if (node === this) return true;
    return this.children.some(child => child.contains(node));
  }
  addEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  removeEventListener(name: string, listener: (event: Record<string, unknown>) => void) {
    const list = this.listeners.get(name) ?? [];
    this.listeners.set(name, list.filter(item => item !== listener));
  }
  fire(name: string, init: Record<string, unknown> = {}) {
    const event = { type: name, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...init };
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }
  click() { this.fire("click"); }
  focus(options?: unknown) { this.focusCalls.push(options); this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  scrollIntoView() {}
  setSelectionRange() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 24, right: 100, bottom: 24 }; }
  matches(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === ".member-worktree select") {
      if (this.tag !== "select") return false;
      for (let node = this.parent; node; node = node.parent) if (node.classList.contains("member-worktree")) return true;
      return false;
    }
    if (trimmed.startsWith(".")) return this.classList.contains(trimmed.slice(1));
    if (trimmed.startsWith("#")) return this.id === trimmed.slice(1);
    const attr = /^\[([a-zA-Z0-9_-]+)(?:=["\']?([^"\'\]]+)["\']?)?\]$/.exec(trimmed);
    if (attr) {
      const value = attr[2];
      if (attr[1]!.startsWith("data-")) {
        const current = datasetValue(this, attr[1]!);
        if (value === undefined) return current !== undefined && current !== "";
        return current === value;
      }
      return value === undefined ? this.attributes.has(attr[1]!) : this.getAttribute(attr[1]!) === value;
    }
    return this.tag === trimmed;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const results: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (child.matches(selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }
  querySelector(selector: string): FakeNode | null {
    if (selector === "textarea, input[type='text']") {
      return this.querySelectorAll("textarea")[0] ?? this.querySelectorAll("input")[0] ?? null;
    }
    if (selector === "textarea[data-message-input]") return this.querySelectorAll("textarea").find(node => node.dataset.messageInput !== undefined) ?? null;
    if (selector === "textarea[data-relay-input]") return this.querySelectorAll("textarea").find(node => node.dataset.relayInput !== undefined) ?? null;
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

type FakeDocument = {
  hidden: boolean;
  activeElement: FakeNode | null;
  documentElement: FakeNode;
  body: FakeNode;
  createElement(tag: string): FakeNode;
  createElementNS(ns: string, tag: string): FakeNode;
  createTextNode(text: string): FakeNode;
  createDocumentFragment(): FakeNode;
  querySelector(selector: string): FakeNode | null;
  querySelectorAll(selector: string): FakeNode[];
  addEventListener(...args: unknown[]): void;
  removeEventListener(...args: unknown[]): void;
  dispatchEvent(...args: unknown[]): boolean;
};

function createFakeDocument(): FakeDocument {
  const doc: FakeDocument = {
    hidden: true,
    activeElement: null,
    documentElement: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    createElement(tag: string) { return new FakeNode(tag, doc); },
    createElementNS(_ns: string, tag: string) { return new FakeNode(tag, doc); },
    createTextNode(text: string) { const node = new FakeNode("#text", doc); node.textContentValue = text; return node; },
    createDocumentFragment() { return new FakeNode("#fragment", doc); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
  doc.documentElement = new FakeNode("html", doc);
  doc.body = new FakeNode("body", doc);
  return doc;
}

function globalContext(doc: FakeDocument): Record<string, unknown> {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  return {
    document: doc,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    HTMLDialogElement: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLSelectElement: FakeNode,
    window: {
      setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
      matchMedia, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
      devicePixelRatio: 1, visualViewport: { scale: 1, addEventListener() {}, removeEventListener() {} },
      localStorage: undefined, innerWidth: 1200, confirm: () => false,
    },
    navigator: { clipboard: { writeText: async () => {} } },
    matchMedia,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: undefined,
    CSS: { supports: () => false },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    AbortController, TextDecoder, TextEncoder,
    atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
    btoa: (value: string) => Buffer.from(value, "binary").toString("base64"),
    URL, URLSearchParams, structuredClone, queueMicrotask,
    setTimeout: () => 0, clearTimeout() {},
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  };
}

type SnapshotLike = { board_id: string; nodes: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>> };
type E4Views = {
  readSnapshot(data: unknown): SnapshotLike;
  createDrawerView(ctx: unknown, actions: unknown): { renderDrawer(force?: boolean): void };
  createSettingsView(ctx: unknown, actions: unknown): { updateAvatarSettings(): void };
  createAvatarSettingsPanel(options: unknown): { setContext(context: unknown): void; dispose(): void; isBusy(): boolean };
};

let script: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: [
        "snapshot-reader", "attention", "chrome-view", "drawer-view", "member-view", "worktree-controls",
        "runtime-policy-view", "settings-view", "avatar-settings", "appearance-view", "draft-stash", "surface-style-sync",
      ].map(name => "export * from \"./" + name + ".ts\";").join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "E4Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nE4Views;");
});

async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) await setImmediate();
}

async function waitFor(check: () => boolean, turns = 200): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    if (check()) return;
    await setImmediate();
  }
  throw new Error("timed out waiting for the UI state");
}

function drawerFixture(options: { files: Array<{ path: string; status?: string }>; root?: string; sidecarBridge?: unknown; app?: unknown; clipboardFails?: boolean }) {
  const doc = createFakeDocument();
  const context = globalContext(doc);
  const postMessage = vi.fn();
  const writeText = vi.fn(async (_path: string) => { if (options.clipboardFails) throw new Error("denied"); });
  context.navigator = { clipboard: { writeText } };
  (context.window as Record<string, unknown>).parent = { postMessage };
  const views = script.runInNewContext(context) as E4Views;
  const fields = new Map<string, FakeNode>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new FakeNode("div", doc));
    return fields.get(name)!;
  };
  const memberTabs: FakeNode[] = [];
  const elements = new Proxy({ memberTabs }, {
    get: (target, key: string) => key === "memberTabs" ? target.memberTabs : control(key),
  });
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  callServerTool.mockResolvedValue({ structuredContent: {} });
  const state: Record<string, any> = {
    token: "tokA", sessionGeneration: 0, statusKind: "none", statusMessage: "", standaloneMember: null,
    sidecarBridge: options.sidecarBridge ?? null, availableModelAliases: [], showManualWorktreeMerge: false,
    boardId: "default", workspaceRoot: "/ws/a", memberTab: "conversation", selectedNodeId: "", surface: "main",
    selectedTaskId: "task-1", drawerOpen: true, drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "default", tasks: [{ id: "task-1", subject: "任务", owner: "ext:alice", revision: 3, status: "in_progress" }] }),
    surfaceStyle: "liquid_glass", destroyed: false, themeMode: "host", crewCompactOverride: null,
    liquidGlass: null, sending: false, relaySending: false, killArmedNodeId: null, selectionVersion: 0,
    deliveryMode: "follow_up", avatarRevision: 0, approval: null, activityOpen: false, autoFollowLatestBoard: false,
    selectedPlan: false, focusedMemberId: null, focusTaskId: null, dismissedAttentionKeys: new Set<string>(),
    attentionExpanded: false, workspaces: [], boards: [], planDraftTab: "plan", avatarPlane: null,
  };
  const ctx: Record<string, any> = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(),
    findNode: (id: string | null | undefined) => state.snapshot?.nodes?.find((node: any) => node.id === id) ?? null,
    findTask: (id: string | null | undefined) => state.snapshot?.tasks?.find((task: any) => task.id === id) ?? null,
    app: options.app ?? { sendMessage: callServerTool },
  };
  const payload: Record<string, unknown> = { description: "diff for E4", files: options.files };
  if (options.root !== undefined) payload.worktree_path = options.root;
  callServerTool.mockImplementation(async (name: unknown) => name === "team_ui_task_diff"
    ? { structuredContent: payload }
    : { structuredContent: {} });
  const drawer = views.createDrawerView(ctx, {});
  drawer.renderDrawer();
  return { drawer, state, ctx, control, doc, callServerTool, postMessage, writeText, flush: () => flush(2), fields };
}

function settingsFixture() {
  const doc = createFakeDocument();
  const context = globalContext(doc);
  const views = script.runInNewContext(context) as E4Views;
  const fields = new Map<string, FakeNode>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new FakeNode("div", doc));
    return fields.get(name)!;
  };
  const lists: Record<string, FakeNode[]> = { tabs: [], connectionTabs: [], themeModeButtons: [], appearanceButtons: [], memberTabs: [] };
  const elements = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => typeof key === "string" ? (lists[key] ?? control(key)) : undefined,
  });
  const callServerTool = vi.fn(async (_name: string, _args?: Record<string, unknown>, _options?: { timeout?: number }):
    Promise<{ structuredContent: Record<string, unknown>; isError?: boolean }> => ({ structuredContent: {} }));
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
    findNode: (id: string) => state.snapshot.nodes.find((node: Record<string, unknown>) => node.id === id),
    findTask: (id: string) => state.snapshot.tasks.find((task: Record<string, unknown>) => task.id === id) ?? null,
    app: { sendMessage: callServerTool },
  };
  const actions = {
    restartAvatarRequest: vi.fn(), setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(), setSurface: vi.fn(),
    renderTopology: vi.fn(), recoverBoard: vi.fn(async () => {}), runPoll: vi.fn(async () => {}),
    cleanupFinishedBoards: vi.fn(async () => {}),
  };
  const view = views.createSettingsView(ctx, actions);
  return { view, state, control, doc, callServerTool, actions, fields };
}

function storedZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centralDirectory: Uint8Array[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = encoder.encode(name);
    const checksum = crc32(data) >>> 0;
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local);
    centralDirectory.push(central);
    offset += local.length;
  }
  const centralSize = centralDirectory.reduce((total, entry) => total + entry.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  const archive = new Uint8Array(offset + centralSize + end.length);
  let cursor = 0;
  for (const part of [...locals, ...centralDirectory, end]) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  return archive;
}

const AVATAR_PNG = new Uint8Array(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
));

function avatarFixture(workspaceActive?: string) {
  const doc = createFakeDocument();
  const views = script.runInNewContext(globalContext(doc)) as E4Views;
  const builtin = { id: "chibi-doll", name: "内置头像", scope: "builtin" };
  const globalPack = { id: "team-global", name: "全局包", scope: "global" };
  const localPack = workspaceActive ? { id: workspaceActive, name: "项目包", scope: "workspace" } : undefined;
  const imported = { id: "team-zip-pack", name: "ZIP 导入包", scope: "global" };
  const before = {
    packs: [builtin, globalPack, ...(localPack ? [localPack] : [])], models: [],
    effectivePackId: localPack?.id ?? globalPack.id,
    pixelationAvailable: false, modelsUnavailable: false,
    global: { activePackId: globalPack.id, bindings: {} },
    workspace: localPack ? { activePackId: localPack.id, bindings: {} } : { bindings: {} },
  };
  const after = {
    ...before,
    packs: [builtin, globalPack, imported, ...(localPack ? [localPack] : [])],
    effectivePackId: localPack?.id ?? imported.id,
    global: { activePackId: imported.id, bindings: {} },
  };
  let current = before;
  const call = vi.fn(async (name: string, _args?: Record<string, unknown>) => {
    if (name === "team_ui_avatar_settings_get") return current;
    if (name === "team_ui_avatar_pack_get") throw new Error("no preview assets");
    throw new Error("unexpected tool " + name);
  });
  const callPack = vi.fn(async (action: string, _viewToken: string, _args: Record<string, unknown>) => {
    if (action === "import_begin") return { import_id: "a".repeat(32), pack_id: imported.id, expected_files: ["alice.png"] };
    if (action === "import_files") return { ok: true };
    if (action === "import_commit") {
      current = after;
      return { ok: true, pack_id: imported.id };
    }
    throw new Error("unexpected avatar pack action " + action);
  });
  const container = new FakeNode("div", doc);
  const onChanged = vi.fn();
  const panel = views.createAvatarSettingsPanel({ container, call, callPack, onChanged });
  panel.setContext({ active: true, token: "view-token" });
  return {
    doc, container, panel, call, callPack, onChanged,
    element: (id: string) => {
      const node = container.querySelector("#" + id);
      if (!node) throw new Error("missing avatar UI element #" + id);
      return node;
    },
  };
}

describe("E4 P3-4 ZIP import activation contract and drawer file URIs", () => {
  it("keeps ui-and-avatars.md aligned with the UI's immediate global ZIP activation", () => {
    const docSource = readFileSync(resolve(import.meta.dirname, "../../skills/agent-team/references/ui-and-avatars.md"), "utf8");
    const section = docSource.indexOf("## Pixel avatar topology & v2 packs");
    expect(section).toBeGreaterThan(-1);
    const start = docSource.indexOf(`${EN["settings.title"]} → ${EN["settings.tab.appearance"]}`, section);
    const end = docSource.indexOf("### Local pixelizer script", section);
    expect(start).toBeGreaterThan(section);
    expect(end).toBeGreaterThan(start);
    const paragraph = docSource.slice(start, end).replace(/\s+/g, " ").trim();
    expect(paragraph).not.toContain("not activated until selected");
    expect(paragraph).toMatch(/activates it immediately|immediately activates the pack|立即在全局启用/i);
    expect(paragraph).toContain("activate: true");
    expect(paragraph).toMatch(/project selection[^.]*overrides the global/i);
    expect(paragraph).toContain(EN["avatarSettings.createAvatarSettingsPanel.clearProjectOverride"]);
    expect(paragraph).toContain("without a second confirmation");

    const uiSource = readFileSync(resolve(import.meta.dirname, "../ui/avatar-settings.ts"), "utf8");
    const destinationKey = "avatarSettings.updateBusy.zipDestinationTextContent";
    expect(uiSource).toContain(`t('${destinationKey}')`);
    expect(ZH_CN[destinationKey]).toContain("导入后立即在全局启用");
    expect(uiSource).toMatch(/callPack\(\s*['"]import_commit['"],\s*viewToken,\s*\{\s*scope:\s*['"]global['"],\s*import_id:\s*importId,\s*activate:\s*true\s*\}\)/);
    const successKey = "avatarSettings.importZip.setStatus4";
    const overrideKey = "avatarSettings.importZip.setStatus3";
    expect(uiSource).toContain(`t('${successKey}', { packId })`);
    expect(uiSource).toContain(`t('${overrideKey}', { packId })`);
    expect(ZH_CN[successKey]).toBe("已导入「{packId}」并在全局启用。");
    expect(ZH_CN[overrideKey]).toContain("当前项目仍使用单独选择的头像包");

    const serverSource = readFileSync(resolve(import.meta.dirname, "../src/ui/avatar-pack-import.ts"), "utf8");
    expect(serverSource).toContain("publish(session, args.activate === true, signal)");
    expect(serverSource).toContain("if (activate) await updateAvatarPackSelection(session.workspace, session.owner.scope, session.packId, true);");
  });

  const uriCases: Array<{ name: string; root?: string; workspaceRoot?: string; rel: string; expected: string }> = [
    {
      name: "POSIX root with spaces, unicode and URI metacharacters in the relative path",
      root: "/home/u/项目 space",
      rel: "目录 name/a#1%?x.ts",
      expected: "file:///home/u/%E9%A1%B9%E7%9B%AE%20space/%E7%9B%AE%E5%BD%95%20name/a%231%25%3Fx.ts",
    },
    {
      name: "Windows drive root with trailing backslash and backslash-separated relative path",
      root: "C:\\My Projects\\repo\\",
      rel: "src\\组件 name\\a#b.ts",
      expected: "file:///C:/My%20Projects/repo/src/%E7%BB%84%E4%BB%B6%20name/a%23b.ts",
    },
    {
      name: "Windows drive root and mixed separators keeps the drive colon unescaped",
      root: "C:\\repo",
      rel: "sub/a b+c?.ts",
      expected: "file:///C:/repo/sub/a%20b%2Bc%3F.ts",
    },
    {
      name: "forward-slash Windows root",
      root: "C:/Users/Alice/Repo",
      rel: "a b/c+d.txt",
      expected: "file:///C:/Users/Alice/Repo/a%20b/c%2Bd.txt",
    },
    {
      name: "lower-case drive letter and colon inside a later segment",
      root: "d:\\work",
      rel: "sub/colon:name?.md",
      expected: "file:///d:/work/sub/colon%3Aname%3F.md",
    },
    {
      name: "workspace root fallback when worktree_path is absent",
      workspaceRoot: "/ws/a",
      rel: "src/x.ts",
      expected: "file:///ws/a/src/x.ts",
    },
  ];

  it("encodes every path segment and preserves drive letters and slashes for sidecar deep links", async () => {
    for (const uriCase of uriCases) {
      const openDeepLink = vi.fn();
      const f = drawerFixture({ files: [{ path: uriCase.rel, status: "M" }], root: uriCase.root, sidecarBridge: { openDeepLink } });
      if (uriCase.workspaceRoot !== undefined) f.state.workspaceRoot = uriCase.workspaceRoot;
      await f.flush();
      const list = f.control("drawerPanel").querySelector(".diff-files");
      const button = list?.children[0];
      expect(button, uriCase.name).toBeTruthy();
      button!.click();
      expect(openDeepLink.mock.calls, uriCase.name).toEqual([[uriCase.expected]]);
      expect(f.postMessage, uriCase.name).not.toHaveBeenCalled();
      expect(f.writeText, uriCase.name).not.toHaveBeenCalled();
    }
  });

  it("opens the same encoded file URI with the declared MCP host capability", async () => {
    for (const uriCase of uriCases) {
      const openLink = vi.fn().mockResolvedValue({});
      const app = { getHostCapabilities: () => ({ openLinks: {} }), openLink };
      const f = drawerFixture({ files: [{ path: uriCase.rel, status: "M" }], root: uriCase.root, app });
      if (uriCase.workspaceRoot !== undefined) f.state.workspaceRoot = uriCase.workspaceRoot;
      await f.flush();
      const button = f.control("drawerPanel").querySelector(".diff-file-editor");
      expect(button, uriCase.name).toBeTruthy();
      button!.click();
      await f.flush();
      expect(openLink, uriCase.name).toHaveBeenCalledWith({ url: uriCase.expected });
      expect(f.postMessage, uriCase.name).not.toHaveBeenCalled();
      expect(f.writeText, uriCase.name).not.toHaveBeenCalled();
    }
  });

  it.each(["unadvertised", "host error", "host rejection", "bridge false", "bridge rejection"])(
    "copies the absolute path instead of posting when file opening is %s", async kind => {
      const openLink = vi.fn(async () => {
        if (kind === "host rejection") throw new Error("unavailable");
        return { isError: true };
      });
      const openDeepLink = vi.fn(async () => {
        if (kind === "bridge rejection") throw new Error("unavailable");
        return false;
      });
      const bridge = kind.startsWith("bridge");
      const app = { getHostCapabilities: () => kind === "unadvertised" ? {} : { openLinks: {} }, openLink };
      const path = "/ws/a/src/name #?.ts";
      const f = drawerFixture({ files: [{ path: "src/name #?.ts" }], sidecarBridge: bridge ? { openDeepLink } : null, app });
      await f.flush();
      f.control("drawerPanel").querySelector(".diff-file-editor")!.click();
      await f.flush();
      expect(openLink).toHaveBeenCalledTimes(!bridge && kind !== "unadvertised" ? 1 : 0);
      expect(openDeepLink).toHaveBeenCalledTimes(bridge ? 1 : 0);
      expect(f.writeText).toHaveBeenCalledWith(path);
      expect(f.ctx.showToast).toHaveBeenCalledWith(`当前宿主不支持直接打开编辑器，已复制路径：${path}`, "ok");
      expect(f.postMessage).not.toHaveBeenCalled();
    },
  );

  it("shows a visible error when neither the host nor clipboard can open the diff file", async () => {
    const f = drawerFixture({ files: [{ path: "src/x.ts" }], clipboardFails: true });
    await f.flush();
    f.control("drawerPanel").querySelector(".diff-file-editor")!.click();
    await f.flush();
    expect(f.ctx.showToast).toHaveBeenCalledWith(ZH_CN["drawer.openFile.copyFailed"], "error");
    expect(f.postMessage).not.toHaveBeenCalled();
  });
});

describe("E4 P3-4 avatar ZIP import activates globally in the real panel", () => {
  const manifest = { schemaVersion: 2, id: "team-zip-pack", name: "ZIP 导入包", avatars: { alice: { src: "alice.png" } } };
  const importId = "a".repeat(32);
  const pngBase64 = Buffer.from(AVATAR_PNG).toString("base64");

  function settingsReads(fixture: ReturnType<typeof avatarFixture>): number {
    return fixture.call.mock.calls.filter(([name]) => name === "team_ui_avatar_settings_get").length;
  }

  function chooseZip(element: (id: string) => FakeNode) {
    element("avatar-zip-pick").click();
    const archive = storedZip([
      { name: "pack.json", data: new TextEncoder().encode(JSON.stringify(manifest)) },
      { name: "alice.png", data: AVATAR_PNG },
    ]);
    const file = new Blob([archive], { type: "application/zip" });
    element("avatar-zip-file").files = [file];
    element("avatar-zip-file").fire("change");
  }

  async function startImport(fixture: ReturnType<typeof avatarFixture>) {
    await waitFor(() => !fixture.element("avatar-zip-pick").disabled);
    expect(settingsReads(fixture)).toBe(1);
    chooseZip(fixture.element);
    await waitFor(() => fixture.element("avatar-zip-status").textContent.startsWith("已导入「team-zip-pack」"));
  }

  it("calls import_commit with activate true and selects the imported pack", async () => {
    const f = avatarFixture();
    await startImport(f);
    expect(f.callPack.mock.calls).toEqual([
      ["import_begin", "view-token", { scope: "global", manifest, overwrite: false }],
      ["import_files", "view-token", { scope: "global", import_id: importId, files: [{ name: "alice.png", png: pngBase64 }] }],
      ["import_commit", "view-token", { scope: "global", import_id: importId, activate: true }],
    ]);
    expect(f.element("avatar-zip-status").textContent).toBe("已导入「team-zip-pack」并在全局启用。");
    expect(f.element("avatar-zip-status").classList.contains("as-error")).toBe(false);
    expect(f.element("avatar-active-pack").value).toBe("global:team-zip-pack");
    expect(settingsReads(f)).toBe(2);
    expect(f.call.mock.calls.at(-1)?.[0]).toBe("team_ui_avatar_pack_get");
    expect(f.onChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps a project override and reports that the imported pack is globally active", async () => {
    const f = avatarFixture("team-local");
    await startImport(f);
    expect(f.element("avatar-zip-status").textContent).toBe(
      "已导入「team-zip-pack」并在全局启用；当前项目仍使用单独选择的头像包。");
    expect(f.element("avatar-active-pack").value).toBe("workspace:team-local");
    expect(f.element("avatar-override-notice").hidden).toBe(false);
    expect(f.element("avatar-clear-override").hidden).toBe(false);
    expect(f.callPack.mock.calls.at(-1)).toEqual(
      ["import_commit", "view-token", { scope: "global", import_id: importId, activate: true }]);
    expect(settingsReads(f)).toBe(2);
    expect(f.onChanged).toHaveBeenCalledTimes(1);
  });

  it.each(["commit error", "view change"] as const)("uses the short RPC names and aborts with the original token after %s", async (mode) => {
    const f = settingsFixture();
    f.state.surface = "settings";
    f.state.settingsTab = "appearance";
    f.callServerTool.mockImplementation(async (name) => {
      switch (name) {
        case "team_ui_avatar_settings_get":
          return { structuredContent: { packs: [{ id: "chibi-doll", name: "内置头像", scope: "builtin" }], effectivePackId: "chibi-doll", models: [] } };
        case "team_ui_avatar_import_begin":
          return { structuredContent: { import_id: importId, pack_id: manifest.id, expected_files: ["alice.png"] } };
        case "team_ui_avatar_import_files":
          if (mode === "view change") {
            f.state.token = "next";
            f.view.updateAvatarSettings();
          }
          return { structuredContent: { ok: true } };
        case "team_ui_avatar_import_commit":
          return { structuredContent: { error: { code: "TEAM_INVALID_ARGUMENT" } }, isError: true };
        case "team_ui_avatar_import_abort":
          return { structuredContent: { ok: true } };
        default:
          throw new Error("unexpected tool " + name);
      }
    });
    const element = (id: string) => f.control("avatarSettings").querySelector("#" + id)!;
    f.view.updateAvatarSettings();
    await waitFor(() => !element("avatar-zip-pick").disabled);
    chooseZip(element);
    const rpcCalls = () => f.callServerTool.mock.calls.filter(([name]) => name.includes("_import_"));
    await waitFor(() => rpcCalls().at(-1)?.[0] === "team_ui_avatar_import_abort" && !element("avatar-zip-pick").disabled);
    const owner = { scope: "global", view_token: "a" };
    const handle = { ...owner, import_id: importId };
    expect(rpcCalls()).toEqual([
      ["team_ui_avatar_import_begin", { ...owner, manifest, overwrite: false }, { timeout: 15_000 }],
      ["team_ui_avatar_import_files", { ...handle, files: [{ name: "alice.png", png: pngBase64 }] }, { timeout: 15_000 }],
      ...(mode === "commit error" ? [["team_ui_avatar_import_commit", { ...handle, activate: true }, { timeout: 30_000 }]] : []),
      ["team_ui_avatar_import_abort", handle, { timeout: 15_000 }],
    ]);
    expect(f.actions.restartAvatarRequest).not.toHaveBeenCalled();
    expect(element("avatar-zip-status").textContent).toBe(mode === "commit error"
      ? "未能确认提交。请重新读取头像设置，核对后再试。" : "");
  });
});

describe("E4 P3-6 crew compact reset focus return", () => {
  it("focuses the mode selector with preventScroll after reset hides the button", () => {
    const f = settingsFixture();
    const select = f.control("crewCompactMode");
    const reset = f.control("crewCompactReset");
    select.focus();
    select.value = "true";
    select.fire("change");
    expect(f.state.crewCompactOverride).toBe(true);
    expect(reset.hidden).toBe(false);
    expect(f.doc.activeElement).toBe(select);

    const originalFocus = select.focus.bind(select);
    let resetHiddenDuringFocus: boolean | null = null;
    select.focus = (options?: unknown) => {
      resetHiddenDuringFocus = reset.hidden;
      originalFocus(options);
    };
    select.focusCalls.length = 0;
    f.doc.activeElement = null;
    f.actions.renderTopology.mockClear();

    reset.click();
    expect(f.state.crewCompactOverride).toBeNull();
    expect(select.value).toBe("auto");
    expect(reset.hidden).toBe(true);
    expect(resetHiddenDuringFocus).toBe(true);
    expect(select.focusCalls).toEqual([{ preventScroll: true }]);
    expect(f.doc.activeElement).toBe(select);
    expect(f.actions.renderTopology).toHaveBeenCalled();
  });

  it("does not steal focus when auto is chosen directly in the selector", () => {
    const f = settingsFixture();
    const select = f.control("crewCompactMode");
    const reset = f.control("crewCompactReset");
    select.value = "true";
    select.fire("change");
    select.focusCalls.length = 0;
    select.value = "auto";
    select.fire("change");
    expect(f.state.crewCompactOverride).toBeNull();
    expect(reset.hidden).toBe(true);
    expect(select.focusCalls).toEqual([]);
  });
});

function earlyBufferCode(): string {
  const html = readFileSync(resolve(import.meta.dirname, "../ui/task-board.html"), "utf8");
  const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map(match => match[1]!).find(text => text.includes("__agentTeamEarlyHostMessages"));
  if (!code) throw new Error("early host-message script not found in task-board.html");
  return code;
}

type MessageListener = (event: { data?: unknown; source?: unknown }) => void;

function earlyWindow(mode: "iframe" | "standalone") {
  const listeners: MessageListener[] = [];
  const win: Record<string, any> = {
    addEventListener(type: string, listener: MessageListener) { if (type === "message") listeners.push(listener); },
  };
  win.parent = mode === "standalone" ? win : { hostFrame: true };
  new Script(earlyBufferCode()).runInNewContext({ window: win });
  const dispatch = (data: unknown, source: unknown) => {
    for (const listener of [...listeners]) listener({ data, source });
  };
  return { win, host: win.parent as Record<string, unknown>, dispatch, messages: (): unknown[] => win.__agentTeamEarlyHostMessages };
}

describe("E4 P3-8(3) task-board early host message source check", () => {
  it("buffers only window.parent messages in an iframe host and ignores other sources", () => {
    const w = earlyWindow("iframe");
    const foreign = { hostile: true };
    w.dispatch("from host", w.host);
    w.dispatch({ type: "host-update" }, w.host);
    w.dispatch("null source", null);
    w.dispatch("self source", w.win);
    w.dispatch("foreign source", foreign);
    w.dispatch("missing source", undefined);
    w.dispatch(null, w.host);
    w.dispatch(undefined, w.host);
    expect(w.messages()).toEqual(["from host", { type: "host-update" }]);
  });

  it("keeps standalone Sidecar page postMessage injection working when window.parent is itself", () => {
    const w = earlyWindow("standalone");
    expect(w.host).toBe(w.win);
    w.dispatch({ type: "standalone-refresh" }, w.win);
    w.dispatch({ type: "standalone-2" }, w.win);
    w.dispatch("foreign source", { hostFrame: true });
    w.dispatch("null source", null);
    expect(w.messages()).toEqual([{ type: "standalone-refresh" }, { type: "standalone-2" }]);
  });

  it("keeps the first 32 accepted messages and drops the rest", () => {
    const w = earlyWindow("iframe");
    for (let index = 0; index < 40; index += 1) {
      w.dispatch(index, w.host);
    }
    w.dispatch("late foreign", { hostile: true });
    expect(w.messages()).toEqual(Array.from({ length: 32 }, (_, index) => index));
  });
});

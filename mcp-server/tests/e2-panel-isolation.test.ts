import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build, transformSync } from "esbuild";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";

// E2-7 / E2-8 regression coverage: cache and async results must be isolated across
// projects that reuse the same board and task IDs, and native relay must survive polls.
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
  focus() { this.ownerDocument.activeElement = this; }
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
      localStorage: undefined,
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
type AttentionItemLike = { id: string; signature: string; title: string; detail: string };
type E2Views = {
  readSnapshot(data: unknown): SnapshotLike;
  collectAttentionItems(snapshot: unknown, scope?: { workspaceRoot?: string | null; boardId?: string | null }): AttentionItemLike[];
  attentionScopePrefix(workspaceRoot: string, boardId: string): string;
  DISMISSED_ATTENTION_KEY: string;
  loadDismissedAttentionKeys(): Set<string>;
  persistDismissedAttentionKeys(change: { added?: Iterable<string>; removed?: Iterable<string> }): void;
  createChromeView(ctx: unknown, actions: unknown): { renderAttentionBanner(): void };
  createDrawerView(ctx: unknown, actions: unknown): { renderDrawer(force?: boolean): void };
  createMemberView(ctx: unknown, actions: unknown): { renderMemberView(force?: boolean): void; closeMember?(): void };
  createManualWorktreeControls(ctx: unknown, task: unknown): FakeNode | null;
};

let script: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "attention", "chrome-view", "drawer-view", "member-view", "worktree-controls", "view-context"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "E2Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nE2Views;");
});

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  await setImmediate();
  await setImmediate();
}

function mount(storage = new Map<string, string>()) {
  const doc = createFakeDocument();
  const views = script.runInNewContext({ ...globalContext(doc), localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  } }) as E2Views;
  const fields = new Map<string, FakeNode>();
  const control = (name: string) => {
    if (!fields.has(name)) fields.set(name, new FakeNode("div", doc));
    return fields.get(name)!;
  };
  const memberTabs: FakeNode[] = [];
  const elements = new Proxy({ memberTabs }, {
    get: (target, key: string) => key === "memberTabs" ? target.memberTabs : control(key),
  });
  const showToast = vi.fn();
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  callServerTool.mockResolvedValue({ structuredContent: {} });
  const state: Record<string, any> = {
    token: "tokA", sessionGeneration: 0, statusKind: "none", statusMessage: "", standaloneMember: null, sidecarBridge: null,
    availableModelAliases: [], showManualWorktreeMerge: false, boardId: "default", workspaceRoot: "/ws/a",
    memberTab: "conversation", selectedNodeId: "", surface: "main", selectedTaskId: null, drawerOpen: true,
    drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "default" }),
    surfaceStyle: "liquid_glass", destroyed: false, themeMode: "host", crewCompactOverride: null,
    liquidGlass: null, sending: false, relaySending: false, killArmedNodeId: null, selectionVersion: 0,
    deliveryMode: "follow_up", avatarRevision: 0, approval: null, activityOpen: false, autoFollowLatestBoard: false,
    selectedPlan: false, focusedMemberId: null, focusTaskId: null, dismissedAttentionKeys: views.loadDismissedAttentionKeys(),
    attentionExpanded: false, workspaces: [], boards: [], planDraftTab: "plan", avatarPlane: null,
  };
  const ctx: Record<string, any> = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast,
    findNode: (id: string | null | undefined) => state.snapshot?.nodes?.find((node: any) => node.id === id) ?? null,
    findTask: (id: string | null | undefined) => state.snapshot?.tasks?.find((task: any) => task.id === id) ?? null,
    app: { sendMessage: callServerTool, getHostCapabilities: () => ({ message: { text: {} } }) },
  };
  return { views, state, ctx, control, doc, callServerTool, showToast };
}

type Call = [string, Record<string, unknown>, Record<string, unknown>?];
function callsOf(callServerTool: ReturnType<typeof vi.fn>, name: string): Call[] {
  return (callServerTool.mock.calls as unknown as Call[]).filter(call => call[0] === name);
}

function toolbarParts(element: FakeNode) {
  const check = element.querySelector(".btn-ghost");
  const merge = element.querySelector(".btn-gold");
  const status = element.querySelector(".empty-note");
  if (!check || !merge || !status) throw new Error("missing worktree toolbar controls");
  return { check, merge, status };
}

function mergedTask(subject = "任务", revision = 3) {
  return { id: "task-1", subject, owner: "ext:alice", revision, status: "in_progress" };
}
function ownerNode(extra: Record<string, unknown> = {}) {
  return { id: "ext:alice", kind: "external", label: "Alice", state: "working", can_message: true, task_ids: ["task-1"], ...extra };
}
function checkReply(confirmationId: string) {
  return { structuredContent: { can_merge: true, message: "无冲突，可安全合入。", confirmation_id: confirmationId, confirmation_expires_at: new Date(Date.now() + 120_000).toISOString() } };
}

describe("E2-7(3) cross-project cache isolation", () => {
  it("refetches Diff after another project populated the cache for the same board and task ID", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.snapshot = views.readSnapshot({ board_id: "default", tasks: [mergedTask()] });
    callServerTool.mockImplementation(async (name: unknown, args: unknown) => {
      if (name !== "team_ui_task_diff") return { structuredContent: {} };
      const token = (args as { view_token?: string }).view_token;
      return { structuredContent: { description: token === "tokA" ? "A 工作区任务说明" : "B 工作区任务说明", patch: "diff --git a/x.ts b/x.ts\n+" + token } };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    expect(panel.text).toContain("A 工作区任务说明");
    // Project A's reply is cached; project B reuses the same default board and task ID.
    state.token = "tokB";
    state.workspaceRoot = "/ws/b";
    drawer.renderDrawer();
    await flush();
    const diffCalls = callsOf(callServerTool, "team_ui_task_diff");
    expect(diffCalls).toHaveLength(2);
    expect(diffCalls[1]?.[1]).toMatchObject({ view_token: "tokB", task_id: "task-1" });
    expect(panel.text).toContain("B 工作区任务说明");
    expect(panel.text).not.toContain("A 工作区任务说明");
  });

  it("refetches Diff for the same board and task ID in another workspace and drops the late failure", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.snapshot = views.readSnapshot({ board_id: "default", tasks: [mergedTask()] });
    const firstDiff = deferred<unknown>();
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_task_diff") return firstDiff.promise;
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    expect(callsOf(callServerTool, "team_ui_task_diff")).toHaveLength(1);
    expect(callsOf(callServerTool, "team_ui_task_diff")[0]?.[1]).toMatchObject({ view_token: "tokA", task_id: "task-1" });
    // Project B reuses the board id and task id, so only the workspace scope differs.
    state.token = "tokB";
    state.workspaceRoot = "/ws/b";
    state.boardId = "default";
    state.snapshot = views.readSnapshot({ board_id: "default", tasks: [mergedTask()] });
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_task_diff") return { structuredContent: { description: "B 工作区任务说明", patch: "diff --git a/b.ts b/b.ts\n+B" } };
      return { structuredContent: {} };
    });
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const diffCalls = callsOf(callServerTool, "team_ui_task_diff");
    expect(diffCalls).toHaveLength(2);
    expect(diffCalls[1]?.[1]).toMatchObject({ view_token: "tokB", task_id: "task-1" });
    expect(panel.text).toContain("B 工作区任务说明");
    expect(panel.text).toContain("diff --git a/b.ts b/b.ts");
    // The late failure from project A must not repaint project B's panel.
    firstDiff.reject(new Error("offline"));
    await flush();
    expect(panel.text).not.toContain("无法读取 Diff。");
    expect(panel.text).not.toContain("暂时无法读取任务说明。");
    expect(panel.text).toContain("B 工作区任务说明");
  });

  it("drops a late Diff failure after the token switched to another board", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.snapshot = views.readSnapshot({ board_id: "default", tasks: [mergedTask()] });
    const pending = deferred<unknown>();
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_task_diff") return pending.promise;
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    state.token = "tokB";
    state.workspaceRoot = "/ws/b";
    pending.reject(new Error("offline"));
    await flush();
    const panel = control("drawerPanel");
    expect(panel.text).not.toContain("无法读取 Diff。");
    expect(panel.text).not.toContain("暂时无法读取任务说明。");
    expect(panel.text).toContain("正在读取 Git Diff…");
  });

  it("scopes attention signatures by workspace and does not keep another project's dismissal", async () => {
    const { views, state, ctx, control } = mount();
    state.surface = "main";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [{ id: "ext:alice", kind: "external", label: "Alice", state: "error" }] });
    const scopedA = views.collectAttentionItems(state.snapshot, { workspaceRoot: "/ws/a", boardId: "default" });
    const scopedB = views.collectAttentionItems(state.snapshot, { workspaceRoot: "/ws/b", boardId: "default" });
    expect(scopedA).toHaveLength(1);
    expect(scopedB).toHaveLength(1);
    expect(scopedA[0]?.signature).not.toBe(scopedB[0]?.signature);
    const chrome = views.createChromeView(ctx, {});
    chrome.renderAttentionBanner();
    const banner = control("attentionBanner");
    expect(banner.hidden).toBe(false);
    banner.querySelector(".attention-dismiss-btn")!.fire("click");
    expect(banner.hidden).toBe(true);
    // Same board and node IDs in project B: the dismissal from A must not hide B's alert.
    state.workspaceRoot = "/ws/b";
    state.token = "tokB";
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [{ id: "ext:alice", kind: "external", label: "Alice", state: "error" }] });
    chrome.renderAttentionBanner();
    expect(banner.hidden).toBe(false);
    expect(banner.text).toContain("Alice");
  });

  it("does not reuse an armed Worktree toolbar across workspaces and ignores a late merge failure", async () => {
    const { views, state, ctx, callServerTool, showToast } = mount();
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.token = "tokA";
    state.showManualWorktreeMerge = true;
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [ownerNode()], tasks: [mergedTask()] });
    const mergeReply = deferred<unknown>();
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return checkReply("confirm-A");
      if (name === "team_ui_worktree_merge") return mergeReply.promise;
      return { structuredContent: {} };
    });
    const firstTask = state.snapshot.tasks[0]!;
    const first = views.createManualWorktreeControls(ctx, firstTask);
    expect(first).not.toBeNull();
    const { merge, status } = toolbarParts(first!);
    merge.fire("click");
    await flush();
    expect(merge.textContent).toBe("再次点击确认合入");
    merge.fire("click");
    await flush();
    expect(callsOf(callServerTool, "team_ui_worktree_merge")).toHaveLength(1);
    // Project B reuses the board, task and owner IDs. Its toolbar must start disarmed.
    state.workspaceRoot = "/ws/b";
    state.token = "tokB";
    state.boardId = "default";
    const second = views.createManualWorktreeControls(ctx, state.snapshot.tasks[0]!);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    const secondParts = toolbarParts(second!);
    expect(secondParts.merge.textContent).toBe("合入主工作区");
    // The in-flight merge from project A resolves late and must stay silent in project B.
    mergeReply.reject(new Error("network down"));
    await flush();
    expect(showToast).not.toHaveBeenCalled();
    expect(status.textContent).not.toContain("Worktree 合入失败。");
  });

  it("disarms the member Worktree merge button immediately when the task revision increments", async () => {
    const { views, state, ctx, control, callServerTool, showToast } = mount();
    state.surface = "member";
    state.selectedNodeId = "ext:alice";
    state.memberTab = "conversation";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.token = "tokA";
    state.showManualWorktreeMerge = true;
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [ownerNode()], tasks: [mergedTask("任务", 3)] });
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return checkReply("confirm-rev");
      return { structuredContent: {} };
    });
    const member = views.createMemberView(ctx, { runPoll: vi.fn() });
    member.renderMemberView();
    await flush();
    const actions = control("memberActions");
    const firstToolbar = actions.querySelector(".worktree-actions")!;
    const firstMerge = toolbarParts(firstToolbar).merge;
    firstMerge.fire("click");
    await flush();
    expect(firstMerge.textContent).toBe("再次点击确认合入");
    // A poll arrives with only the task revision bumped; the armed confirmation is stale.
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [ownerNode()], tasks: [mergedTask("任务", 4)] });
    member.renderMemberView();
    await flush();
    const nextToolbar = actions.querySelector(".worktree-actions")!;
    const nextParts = toolbarParts(nextToolbar);
    expect(nextParts.merge.textContent).toBe("合入主工作区");
    expect(nextParts.status.textContent).toContain("任务数据已更新（v3 → v4）");
    const mergesBefore = callsOf(callServerTool, "team_ui_worktree_merge").length;
    nextParts.merge.fire("click");
    await flush();
    expect(callsOf(callServerTool, "team_ui_worktree_merge")).toHaveLength(mergesBefore);
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe("E2-7(3) session generation isolation across A→B→A", () => {
  const snapshotA = (views: E2Views) => views.readSnapshot({
    board_id: "board-a", nodes: [ownerNode()], tasks: [mergedTask("A 任务")],
  });
  const emptyBoardB = (views: E2Views) => views.readSnapshot({ board_id: "board-b", nodes: [], tasks: [] });

  it("does not let a late Diff reply from the previous A session paint the reloaded A", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    const firstDiff = deferred<unknown>();
    const secondDiff = deferred<unknown>();
    let diffCall = 0;
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_task_diff") {
        diffCall += 1;
        return (diffCall === 1 ? firstDiff : secondDiff).promise;
      }
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    expect(callsOf(callServerTool, "team_ui_task_diff")).toHaveLength(1);
    // A → B: B's snapshot has no such task, so no Worktree toolbar is created for B.
    state.sessionGeneration = 1;
    state.boardId = "board-b";
    state.snapshot = emptyBoardB(views);
    drawer.renderDrawer();
    await flush();
    expect(panel.querySelector(".worktree-actions")).toBeNull();
    // B → A: the Sidecar reuses the same view token for the same root + board.
    state.sessionGeneration = 2;
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    const diffCalls = callsOf(callServerTool, "team_ui_task_diff");
    expect(diffCalls).toHaveLength(2);
    expect(diffCalls[1]?.[1]).toMatchObject({ view_token: "tokA", task_id: "task-1" });
    // The reloaded A reply lands first; the old A reply must not overwrite it.
    secondDiff.resolve({ structuredContent: { description: "重装 A 的任务说明", patch: "diff --git a/a2.ts b/a2.ts\n+NEW" } });
    await flush();
    expect(panel.text).toContain("重装 A 的任务说明");
    firstDiff.resolve({ structuredContent: { description: "旧 A 的任务说明", patch: "diff --git a/a1.ts b/a1.ts\n+OLD" } });
    await flush();
    expect(panel.text).toContain("重装 A 的任务说明");
    expect(panel.text).not.toContain("旧 A 的任务说明");
    expect(panel.text).not.toContain("+OLD");
  });

  it("drops a late Diff failure from the previous A session after a same-token A reload", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    const staleDiff = deferred<unknown>();
    let diffCall = 0;
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_task_diff") {
        diffCall += 1;
        return diffCall === 1 ? staleDiff.promise : { structuredContent: { description: "重装 A 的任务说明" } };
      }
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    state.sessionGeneration = 1;
    state.boardId = "board-b";
    state.snapshot = emptyBoardB(views);
    drawer.renderDrawer();
    await flush();
    state.sessionGeneration = 2;
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    expect(panel.text).toContain("重装 A 的任务说明");
    staleDiff.reject(new Error("offline"));
    await flush();
    expect(panel.text).not.toContain("无法读取 Diff。");
    expect(panel.text).not.toContain("暂时无法读取任务说明。");
    expect(panel.text).toContain("重装 A 的任务说明");
  });

  it("does not reuse an armed Worktree confirmation after A→B→A when the root and token are reused", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.showManualWorktreeMerge = true;
    state.snapshot = snapshotA(views);
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return checkReply("confirm-session-a");
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const firstToolbar = panel.querySelector(".worktree-actions");
    expect(firstToolbar).not.toBeNull();
    const first = toolbarParts(firstToolbar!);
    first.merge.fire("click");
    await flush();
    expect(first.merge.textContent).toBe("再次点击确认合入");
    expect(callsOf(callServerTool, "team_ui_worktree_check")).toHaveLength(1);
    state.sessionGeneration = 1;
    state.boardId = "board-b";
    state.snapshot = emptyBoardB(views);
    drawer.renderDrawer();
    await flush();
    expect(panel.querySelector(".worktree-actions")).toBeNull();
    state.sessionGeneration = 2;
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    const nextToolbar = panel.querySelector(".worktree-actions");
    expect(nextToolbar).not.toBeNull();
    expect(nextToolbar).not.toBe(firstToolbar);
    const next = toolbarParts(nextToolbar!);
    expect(next.merge.textContent).toBe("合入主工作区");
    expect(next.status.textContent).not.toContain("预检已绑定");
    next.merge.fire("click");
    await flush();
    expect(callsOf(callServerTool, "team_ui_worktree_check")).toHaveLength(2);
    expect(callsOf(callServerTool, "team_ui_worktree_merge")).toHaveLength(0);
  });

  it("keeps an armed Worktree confirmation across a same-session same-board refresh", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.showManualWorktreeMerge = true;
    state.snapshot = snapshotA(views);
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return checkReply("confirm-same-session");
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const firstToolbar = panel.querySelector(".worktree-actions");
    expect(firstToolbar).not.toBeNull();
    const first = toolbarParts(firstToolbar!);
    first.merge.fire("click");
    await flush();
    expect(first.merge.textContent).toBe("再次点击确认合入");
    // A same-session, same-board poll keeps the generation, so the toolbar and its one-shot confirmation survive.
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    expect(panel.querySelector(".worktree-actions")).toBe(firstToolbar);
    const next = toolbarParts(panel.querySelector(".worktree-actions")!);
    expect(next.merge.textContent).toBe("再次点击确认合入");
    expect(callsOf(callServerTool, "team_ui_worktree_check")).toHaveLength(1);
  });

  it.each(["resolve", "reject"] as const)("ignores an in-flight Worktree merge from the previous A session after A→B→A (%s)", async (outcome) => {
    const { views, state, ctx, control, callServerTool, showToast } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.showManualWorktreeMerge = true;
    state.snapshot = snapshotA(views);
    const mergeReply = deferred<unknown>();
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return checkReply("confirm-merge-a");
      if (name === "team_ui_worktree_merge") return mergeReply.promise;
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const firstToolbar = panel.querySelector(".worktree-actions");
    expect(firstToolbar).not.toBeNull();
    const first = toolbarParts(firstToolbar!);
    first.merge.fire("click");
    await flush();
    expect(first.merge.textContent).toBe("再次点击确认合入");
    first.merge.fire("click");
    await flush();
    expect(callsOf(callServerTool, "team_ui_worktree_merge")).toHaveLength(1);
    expect(first.merge.textContent).toBe("合入中…");
    state.sessionGeneration = 1;
    state.boardId = "board-b";
    state.snapshot = emptyBoardB(views);
    drawer.renderDrawer();
    await flush();
    state.sessionGeneration = 2;
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    const nextToolbar = panel.querySelector(".worktree-actions");
    expect(nextToolbar).not.toBeNull();
    expect(nextToolbar).not.toBe(firstToolbar);
    const next = toolbarParts(nextToolbar!);
    expect(next.merge.textContent).toBe("合入主工作区");
    const statusBefore = next.status.textContent;
    if (outcome === "resolve") {
      mergeReply.resolve({ structuredContent: { merged: true, outcome: "staged", message: "旧会话合入成功" } });
    } else {
      mergeReply.reject(new Error("network down"));
    }
    await flush();
    expect(showToast).not.toHaveBeenCalled();
    expect(next.status.textContent).toBe(statusBefore);
    expect(next.status.textContent).not.toContain("旧会话合入成功");
    expect(next.status.textContent).not.toContain("Worktree 合入失败。");
  });

  it("ignores an in-flight Worktree pre-check from the previous A session after A→B→A", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.drawerOpen = true;
    state.selectedTaskId = "task-1";
    state.token = "tokA";
    state.workspaceRoot = "/ws/a";
    state.boardId = "board-a";
    state.showManualWorktreeMerge = true;
    state.snapshot = snapshotA(views);
    const staleCheck = deferred<unknown>();
    callServerTool.mockImplementation(async (name: unknown) => {
      if (name === "team_ui_worktree_check") return staleCheck.promise;
      return { structuredContent: {} };
    });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const firstToolbar = panel.querySelector(".worktree-actions");
    expect(firstToolbar).not.toBeNull();
    const first = toolbarParts(firstToolbar!);
    first.merge.fire("click");
    await flush();
    expect(first.check.textContent).toBe("预检中…");
    expect(first.merge.textContent).toBe("合入主工作区");
    state.sessionGeneration = 1;
    state.boardId = "board-b";
    state.snapshot = emptyBoardB(views);
    drawer.renderDrawer();
    await flush();
    state.sessionGeneration = 2;
    state.boardId = "board-a";
    state.snapshot = snapshotA(views);
    drawer.renderDrawer();
    await flush();
    const nextToolbar = panel.querySelector(".worktree-actions");
    expect(nextToolbar).not.toBeNull();
    expect(nextToolbar).not.toBe(firstToolbar);
    const next = toolbarParts(nextToolbar!);
    expect(next.merge.textContent).toBe("合入主工作区");
    const statusBefore = next.status.textContent;
    // The old pre-check resolves cleanly and would arm a reused toolbar if the generation were ignored.
    staleCheck.resolve(checkReply("confirm-late"));
    await flush();
    expect(next.merge.textContent).toBe("合入主工作区");
    expect(next.status.textContent).toBe(statusBefore);
    expect(next.status.textContent).not.toContain("预检已绑定");
    expect(first.merge.textContent).toBe("合入主工作区");
    expect(first.status.textContent).toContain("本次预检结果已丢弃");
    expect(callsOf(callServerTool, "team_ui_worktree_check")).toHaveLength(1);
  });
});

describe("E2-8 native relay availability", () => {
  it.each(["native", "lead"] as const)("keeps the Lead relay button enabled for %s members and preserves the focused draft across polls", async (kind) => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "member";
    state.selectedNodeId = "native:lead";
    state.memberTab = "conversation";
    state.workspaceRoot = "/ws/a";
    state.boardId = "default";
    state.token = "tokA";
    const lead = (extra: Record<string, unknown> = {}) => ({ id: "native:lead", kind, label: "Lead", state: "working", can_message: true, ...extra });
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [lead()] });
    callServerTool.mockResolvedValue({ structuredContent: {} });
    const member = views.createMemberView(ctx, { runPoll: vi.fn() });
    member.renderMemberView();
    await flush();
    const actions = control("memberActions");
    const input = actions.querySelector("[data-relay-input]")!;
    expect(input).toBeTruthy();
    const relayButtons = () => actions.querySelectorAll("[data-member-action]").filter(button => button.dataset.memberAction === "relay");
    expect(relayButtons()).toHaveLength(1);
    expect(relayButtons()[0]!.disabled).toBe(false);
    input.focus();
    input.value = "请转达给队友";
    input.fire("input");
    // New poll snapshot changes the node state and re-renders actions in place.
    state.snapshot = views.readSnapshot({ board_id: "default", nodes: [lead({ state: "blocked", block_reason: "等待人工确认", can_message: true })] });
    member.renderMemberView();
    await flush();
    expect(actions.querySelector("[data-relay-input]")).toBe(input);
    expect(input.value).toBe("请转达给队友");
    expect(relayButtons()).toHaveLength(1);
    expect(relayButtons()[0]!.disabled).toBe(false);
    expect(relayButtons()[0]!.textContent).toBe("请求 Lead 转达");
    expect(state.relayDrafts["native:lead"]).toBe("请转达给队友");
  });
});

function mainFunctionSource(names: string[]): string {
  const sourcePath = resolve(import.meta.dirname, "../ui/main.ts");
  const source = ts.createSourceFile(sourcePath, readFileSync(sourcePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const chunks: string[] = [];
  for (const name of names) {
    const fn = source.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
    if (!fn) throw new Error("missing function " + name);
    chunks.push(fn.getText(source));
  }
  return transformSync(chunks.join("\n") + "\n({ " + names.join(", ") + " });", { loader: "ts" }).code;
}

describe("persisted attention episodes", () => {
  it("dismisses all P0/P2 alerts through a reload and timestamp changes, until an alert actually changes", () => {
    const storage = new Map<string, string>();
    const snapshot = (updated_at: string, can_continue = false) => ({
      board_id: "default",
      nodes: [
        { id: "approval", kind: "external", label: "Approval", state: "blocked", block_reason: "permission_required", updated_at },
        { id: "error", kind: "external", label: "Error", state: "error", can_message: true, can_continue, updated_at },
      ],
    });
    const before = mount(storage);
    before.state.snapshot = before.views.readSnapshot(snapshot("2026-04-01T00:00:00Z"));
    const chrome = before.views.createChromeView(before.ctx, {});
    chrome.renderAttentionBanner();
    const banner = before.control("attentionBanner");
    expect(banner.hidden).toBe(false);
    banner.querySelector(".attention-dismiss-btn")!.fire("click");
    expect(banner.hidden).toBe(true);
    const persisted = JSON.parse(storage.get(before.views.DISMISSED_ATTENTION_KEY)!);
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toContain("p0:node:approval:permission_required");
    expect(persisted[1]).toContain("p2:node:error:error:");

    const after = mount(storage);
    const reloaded = after.views.createChromeView(after.ctx, {});
    after.state.snapshot = after.views.readSnapshot(snapshot("2026-04-02T00:00:00Z"));
    reloaded.renderAttentionBanner();
    expect(after.control("attentionBanner").hidden).toBe(true);
    after.state.snapshot = after.views.readSnapshot(snapshot("2026-04-03T00:00:00Z", true));
    reloaded.renderAttentionBanner();
    expect(after.control("attentionBanner").hidden).toBe(false);
    expect(after.control("attentionBanner").text).toContain("Error");
  });

  it("tolerates invalid or disabled storage and bounds merged writes by FIFO", () => {
    const storage = new Map<string, string>();
    const { views } = mount(storage);
    const otherPanel = mount(storage);
    storage.set(views.DISMISSED_ATTENTION_KEY, "invalid JSON");
    expect([...views.loadDismissedAttentionKeys()]).toEqual([]);
    const initial = Array.from({ length: 200 }, (_, i) => `signature-${i}`);
    views.persistDismissedAttentionKeys({ added: initial });
    otherPanel.views.persistDismissedAttentionKeys({ added: ["last", "signature-100"] });
    expect([...views.loadDismissedAttentionKeys()]).toEqual([...initial.slice(1), "last"]);
    const disabled = script.runInNewContext(globalContext(createFakeDocument())) as E2Views;
    expect([...disabled.loadDismissedAttentionKeys()]).toEqual([]);
    expect(() => disabled.persistDismissedAttentionKeys({ added: ["safe"] })).not.toThrow();
  });

  it("silences historical blocked external nodes only with complete proof and keeps approval alerts", () => {
    const { views } = mount();
    const node = { id: "ext:alice", kind: "external", label: "Alice", state: "blocked", can_message: false, task_ids: ["t"] };
    const task = { id: "t", subject: "Task", status: "completed" };
    const snapshot = { board_id: "default", nodes: [node], tasks: [task], task_count: 1, runtime_connected: true };
    const alerts = (value: unknown) => views.collectAttentionItems(views.readSnapshot(value));
    expect(alerts(snapshot)).toEqual([]);
    expect(alerts({ ...snapshot, runtime_connected: false })).toHaveLength(1);
    expect(alerts({ ...snapshot, task_count: 2 })).toHaveLength(1);
    expect(alerts({ ...snapshot, tasks: [{ ...task, status: "in_progress" }] })).toHaveLength(1);
    expect(alerts({ ...snapshot, nodes: [{ ...node, can_message: undefined }] })).toHaveLength(1);
    expect(alerts({ ...snapshot, nodes: [{ ...node, can_continue: true }] })).toHaveLength(1);
    expect(alerts({ ...snapshot, nodes: [{ ...node, block_reason: "permission_required" }] })[0]?.id).toBe("p0:node:ext:alice");
  });
});

describe("E2-7(3) main session and snapshot cleanup", () => {
  it("retains scoped dismissals while advancing the session generation and refreshing settings", () => {
    const updateSettingsPanels = vi.fn();
    const { views } = mount();
    const dismissed = ["board-a", "board-b"].map(board => views.attentionScopePrefix("/ws/a", board) + "p0:node:alice:permission_required");
    const state: Record<string, any> = {
      token: "tokA", boardId: "board-a", workspaceRoot: "/ws/a", snapshot: {}, drafts: { k: "d" }, draftVersions: { k: 1 },
      relayDrafts: { r: "x" }, relayDraftVersions: { r: 1 }, surface: "main", standaloneMember: null,
      availableModelAliases: [], sending: false, relaySending: false, avatarPlane: null, approval: null,
      dismissedAttentionKeys: new Set(dismissed), attentionExpanded: true,
    };
    const context: Record<string, any> = {
      state,
      draftStash: { stow: vi.fn(() => true) },
      boardDraftKey: () => "key",
      resetSharedTransition: vi.fn(), setSurface: vi.fn(), stopLiveSync: vi.fn(), finishConnectionNavigation: vi.fn(),
      updateSettingsPanels, invalidateRuntimePolicy: vi.fn(), closeMember: vi.fn(), freshApproval: () => ({}),
      setActivityOpen: vi.fn(), invalidateAvatarRequest: vi.fn(), clearFocus: vi.fn(),
      renderTopology: vi.fn(), renderBoard: vi.fn(), renderActivity: vi.fn(),
    };
    const api = new Script(mainFunctionSource(["clearSessionState"])).runInNewContext(context) as { clearSessionState(): void };
    api.clearSessionState();
    expect([...state.dismissedAttentionKeys]).toEqual(dismissed);
    expect(state.attentionExpanded).toBe(false);
    expect(updateSettingsPanels).toHaveBeenCalledTimes(1);
    expect(state.token).toBeNull();
    expect(state.workspaceRoot).toBe("");
    expect(state.sessionGeneration).toBe(1);
  });

  it("keeps active dismissals across a board round trip and prunes only resolved signatures in the current scope", () => {
    const storage = new Map<string, string>();
    const { views, state, ctx, control } = mount(storage);
    const blocked = { id: "ext:alice", kind: "external", label: "Alice", state: "blocked", block_reason: "permission_required" };
    const snapshot = (boardId: string, active = true) => views.readSnapshot({
      board_id: boardId, tasks: [], task_count: 0, nodes: active ? [blocked] : [],
    });
    const signature = (workspaceRoot: string, boardId: string) => views.collectAttentionItems(snapshot(boardId), { workspaceRoot, boardId })[0]!.signature;
    const a = signature("/ws/a", "board-a"), b = signature("/ws/a", "board-b");
    const other = signature("/ws/b", "board-a"), rootless = signature("", "board-a");
    views.persistDismissedAttentionKeys({ added: [a, b, other, rootless] });
    Object.assign(state, {
      sessionGeneration: 5, boardId: "board-a", snapshot: snapshot("board-a"),
      dismissedAttentionKeys: views.loadDismissedAttentionKeys(), attentionExpanded: true,
    });
    const chrome = views.createChromeView(ctx, {});
    const context = {
      ...views, state,
      showToast: vi.fn(), announce: vi.fn(), budgetNotice: () => "", verifyNotice: () => "",
      findNode: () => null, findTask: () => null, closeDrawer: vi.fn(), setSurface: vi.fn(),
      renderTopology: vi.fn(), renderBoard: vi.fn(), renderAttentionBanner: chrome.renderAttentionBanner, renderMemberView: vi.fn(),
      renderDrawer: vi.fn(), renderActivity: vi.fn(), renderStatus: vi.fn(), updateHeader: vi.fn(),
      updateAvatarSettings: vi.fn(), ensureAvatars: vi.fn(), refreshBoardsForAutoFollow: vi.fn(),
      hasCurrentRunningMembers: () => false, autoFollowPollTick: 0,
    };
    const api = new Script(mainFunctionSource(["applySnapshot"])).runInNewContext(context) as { applySnapshot(snapshot: unknown, initial: boolean): void };
    const banner = control("attentionBanner");
    api.applySnapshot(snapshot("board-b"), false);
    expect(state.boardId).toBe("board-b");
    expect(state.sessionGeneration).toBe(6);
    expect([...state.dismissedAttentionKeys]).toEqual([a, b, other, rootless]);
    expect(state.attentionExpanded).toBe(false);
    expect(banner.hidden).toBe(true);

    api.applySnapshot(snapshot("board-b"), false);
    expect(state.sessionGeneration).toBe(6);
    api.applySnapshot(snapshot("board-a"), false);
    expect(state.sessionGeneration).toBe(7);
    expect(banner.hidden).toBe(true);

    state.workspaceRoot = "";
    api.applySnapshot(snapshot("board-a", false), false);
    expect([...views.loadDismissedAttentionKeys()]).toEqual([a, b, other, rootless]);
    state.workspaceRoot = "/ws/a";
    state.boardId = "";
    api.applySnapshot({ ...snapshot("board-a", false)!, board_id: "" }, false);
    expect([...views.loadDismissedAttentionKeys()]).toEqual([a, b, other, rootless]);
    state.boardId = "board-a";
    api.applySnapshot(snapshot("board-a", false), false);
    expect([...state.dismissedAttentionKeys]).toEqual([b, other, rootless]);
    expect([...views.loadDismissedAttentionKeys()]).toEqual([b, other, rootless]);
    api.applySnapshot(snapshot("board-a"), false);
    expect(banner.hidden).toBe(false); // A fresh episode of the same alert must be shown.
  });
});

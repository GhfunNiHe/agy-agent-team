import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiEvent, UiNode, UiSnapshot, UiTask } from "../src/ui/contract.js";

// Keep browser implementation types out of the server TypeScript program.
vi.mock("@modelcontextprotocol/ext-apps", () => ({ App: class {} }));
const contextModule = "../ui/view-context.ts";
const snapshotModule = "../ui/snapshot-reader.ts";
const { readSnapshot } = await import(snapshotModule) as { readSnapshot(value: unknown): UiSnapshot | null };
const activityModule = "../ui/activity-view.ts";
const transcriptModule = "../ui/transcript.ts";
const drawerModule = "../ui/drawer-view.ts";
const localeModule = "../ui/i18n/index.ts";
const { createViewContext } = await import(contextModule) as {
  createViewContext(): {
    state: { snapshot: UiSnapshot | null; boardId: string; activityOpen: boolean; activityMemberFilter: string };
    elements: Record<string, TestElement>;
    findTask(id: string | null): UiTask | null;
    findNode(id: string | null): UiNode | null;
  };
};
const { createActivityView } = await import(activityModule) as {
  createActivityView(ctx: object, actions: object): { renderActivity(): void; setActivityOpen(open: boolean): void };
};
const { createTranscriptView } = await import(transcriptModule) as {
  createTranscriptView(options: object): { element: TestElement; refresh(): Promise<void>; destroy(): void };
};
const { createDrawerView } = await import(drawerModule) as {
  createDrawerView(ctx: object, actions: object): { renderDrawer(): void; closeDrawer(): void; dispose(): void };
};
const { getLocale, setLocale } = await import(localeModule) as { getLocale(): string; setLocale(locale: string): void };
const initialLocale = getLocale();

type Write = { target: TestElement; kind: string; fragmentSize?: number };
class TestDocument extends EventTarget {
  readonly nodeType = 9;
  readonly writes: Write[] = [];
  readonly queries: { target: TestElement; selector: string; all: boolean }[] = [];
  readonly layout: { target: TestElement; kind: string }[] = [];
  readonly documentElement = this.createElement("html");
  readonly body = this.createElement("body");
  activeElement: TestElement = this.body;
  hidden = false;
  constructor() { super(); this.documentElement.append(this.body); }
  createElement(tagName: string) { return new TestElement(this, tagName); }
  createElementNS(_ns: string, tagName: string) { return this.createElement(tagName); }
  createTextNode(text: string) { return Object.assign(this.createElement("#text"), { textContent: text }); }
  createDocumentFragment() { return this.createElement("#fragment"); }
  querySelectorAll(selector: string) { return this.documentElement.querySelectorAll(selector); }
  querySelector(selector: string) {
    const current = this.documentElement.querySelector(selector);
    // Let createViewContext bind the required host shell IDs without loading HTML.
    if (current || !/^#[\w-]+$/u.test(selector)) return current;
    const node = this.createElement("div");
    node.id = selector.slice(1);
    this.body.append(node);
    return node;
  }
  reset() { this.writes.length = this.queries.length = this.layout.length = 0; }
}

class TestElement extends EventTarget {
  readonly children: TestElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset = new Proxy({} as Record<string, string>, {
    set: (data, key, value) => { this.record(`data:${String(key)}`); return Reflect.set(data, key, value); },
  });
  readonly style = { setProperty: () => this.record("style"), removeProperty: () => this.record("style") };
  parentNode: TestElement | null = null;
  id = "";
  className = "";
  tabIndex = -1;
  inert = false;
  type = "";
  readonly clientHeight = 24;
  scrollLeft = 0;
  #text = "";
  #hidden = false;
  #disabled = false;
  #scrollTop = 0;
  constructor(readonly doc: TestDocument, readonly tagName: string) { super(); }
  record(kind: string, fragmentSize?: number) { this.doc.writes.push({ target: this, kind, fragmentSize }); }
  get nodeType() { return this.tagName === "#fragment" ? 11 : this.tagName === "#text" ? 3 : 1; }
  get parentElement(): TestElement | null { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { return this.doc.documentElement.contains(this); }
  get offsetParent(): TestElement | null { return this.parentElement; }
  get firstChild(): TestElement | null { return this.children[0] ?? null; }
  get firstElementChild(): TestElement | null { return this.children.find(child => child.nodeType === 1) ?? null; }
  get nextElementSibling(): TestElement | null {
    return this.parentNode?.children.slice(this.parentNode.children.indexOf(this) + 1).find(child => child.nodeType === 1) ?? null;
  }
  get childElementCount() { return this.children.filter(child => child.nodeType === 1).length; }
  get hidden() { return this.#hidden; }
  set hidden(value: boolean) { this.record("hidden"); this.#hidden = value; }
  get disabled() { return this.#disabled; }
  set disabled(value: boolean) { this.record("disabled"); this.#disabled = value; }
  get title() { return this.getAttribute("title") ?? ""; }
  set title(value: string) { this.setAttribute("title", value); }
  get scrollTop() { return this.#scrollTop; }
  set scrollTop(value: number) { this.record("scrollTop"); this.#scrollTop = value; }
  get offsetTop() {
    this.doc.layout.push({ target: this, kind: "offsetTop" });
    return (this.parentNode?.children.indexOf(this) ?? 0) * 24;
  }
  get scrollHeight() {
    this.doc.layout.push({ target: this, kind: "scrollHeight" });
    return this.childElementCount * 24;
  }
  get textContent(): string { return this.#text + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) {
    this.record("textContent");
    for (const child of [...this.children]) child.detach();
    this.#text = value;
  }
  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    toggle: (name: string, on = !this.classList.contains(name)) => {
      this.record("class");
      const classes = new Set(this.className.split(/\s+/u).filter(Boolean));
      if (on) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(" ");
    },
    add: (...names: string[]) => names.forEach(name => this.classList.toggle(name, true)),
    remove: (...names: string[]) => names.forEach(name => this.classList.toggle(name, false)),
  };
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  setAttribute(name: string, value: string) { this.record(name); this.attributes.set(name, value); }
  removeAttribute(name: string) { this.record(name); this.attributes.delete(name); }
  contains(candidate: unknown): boolean { return candidate === this || this.children.some(child => child.contains(candidate)); }
  matches(selector: string): boolean {
    if (selector.includes(",")) return selector.split(",").some(part => this.matches(part.trim()));
    const [ancestor, child] = selector.split(" ");
    if (ancestor && child) return this.matches(child) && !!this.parentElement?.closest(ancestor);
    if (selector === ":disabled") return this.disabled;
    if (selector === "[hidden]") return this.hidden;
    if (selector === "[inert]") return this.inert;
    const card = /^\.task-card\[data-task-id="(.*)"\]$/u.exec(selector);
    if (card) return this.classList.contains("task-card") && this.dataset.taskId === card[1]!.replace(/\\(.)/gu, "$1");
    const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(selector);
    if (attr) return attr[2] === undefined ? this.hasAttribute(attr[1]!) : this.getAttribute(attr[1]!) === attr[2];
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    const [tag, cls] = selector.split(".");
    return this.tagName === tag && (!cls || this.classList.contains(cls));
  }
  closest(selector: string): TestElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  private *matching(selector: string): IterableIterator<TestElement> {
    for (const child of this.children) {
      if (child.nodeType !== 1) continue;
      if (child.matches(selector)) yield child;
      yield* child.matching(selector);
    }
  }
  querySelectorAll(selector: string) {
    this.doc.queries.push({ target: this, selector, all: true });
    return [...this.matching(selector)];
  }
  querySelector(selector: string) {
    this.doc.queries.push({ target: this, selector, all: false });
    return this.matching(selector).next().value as TestElement | undefined ?? null;
  }
  one(selector: string) { const result = this.querySelector(selector); if (!result) throw new Error(`Missing ${selector}`); return result; }
  private detach() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
    if (this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
  }
  private attach(value: TestElement | string, before: TestElement | null) {
    const node = typeof value === "string" ? this.doc.createTextNode(value) : value;
    if (node === before) return;
    if (node.nodeType === 11) { for (const child of [...node.children]) this.attach(child, before); return; }
    node.detach();
    const index = before === null ? this.children.length : this.children.indexOf(before);
    if (index < 0) throw new Error("Invalid insertion anchor");
    this.children.splice(index, 0, node);
    node.parentNode = this;
  }
  append(...nodes: (TestElement | string)[]) {
    this.record("append", nodes[0] instanceof TestElement && nodes[0].nodeType === 11 ? nodes[0].childElementCount : undefined);
    for (const node of nodes) this.attach(node, null);
  }
  insertBefore(node: TestElement, before: TestElement | null) { this.record("insertBefore"); this.attach(node, before); }
  replaceChildren(...nodes: (TestElement | string)[]) {
    this.record("replaceChildren");
    for (const child of [...this.children]) child.detach();
    this.#text = "";
    for (const node of nodes) this.attach(node, null);
  }
  replaceChild(node: TestElement, previous: TestElement) {
    this.record("replaceChild"); this.attach(node, previous); previous.detach();
  }
  remove() { this.record("remove"); this.detach(); }
  focus() { this.record("focus"); this.doc.activeElement = this; }
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  getBoundingClientRect() {
    this.doc.layout.push({ target: this, kind: "rect" });
    return { top: 0, left: 0, right: 100, bottom: 24, width: 100, height: 24 };
  }
}

function mount() {
  const doc = new TestDocument();
  const window = Object.assign(new EventTarget(), { matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
    setTimeout, clearTimeout, innerWidth: 1024 });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", doc);
  for (const kind of ["Element", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLTextAreaElement", "HTMLSelectElement", "Node"]) {
    vi.stubGlobal(kind, TestElement);
  }
  vi.stubGlobal("localStorage", { getItem: () => null });
  setLocale("en");
  const ctx = createViewContext();
  doc.reset();
  return { doc, ctx };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setLocale(initialLocale); });

const at = "2026-04-01T12:00:00.000Z";
const makeTask = (id: string, subject = id): UiTask => ({ id, subject, status: "pending", owner: null,
  revision: 1, ready: true, blocked_by: [], write_scopes: [], has_overlap: false });
const makeNode = (id: string, label = id): UiNode => ({ id, label, state: "idle", kind: "external", avatar_key: "worker", task_ids: [], logs: [] });
const snapshot = (tasks: UiTask[], nodes: UiNode[] = [], events: UiEvent[] = []): UiSnapshot =>
  ({ board_id: "board", updatedAt: at, tasks, nodes, edges: [], events });

function watched<T>(items: T[]) {
  let reads = 0;
  const array = new Proxy(items, {
    get(target, property, receiver) {
      reads++;
      return Reflect.get(target, property, receiver);
    },
    getOwnPropertyDescriptor(target, property) {
      reads++;
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
  return { array, reads: () => reads, reset: () => { reads = 0; } };
}

describe("Batch 5 indexed snapshot lookups", () => {
  it("returns the first match after same-length edits introduce earlier duplicate IDs", () => {
    const { ctx } = mount();
    const lateTask = makeTask("task-2");
    const lateNode = makeNode("member-2");
    const tasks = [makeTask("task-1"), lateTask];
    const nodes = [makeNode("member-1"), lateNode];
    ctx.state.snapshot = snapshot(tasks, nodes);
    expect(ctx.findTask(lateTask.id)).toBe(lateTask);
    expect(ctx.findNode(lateNode.id)).toBe(lateNode);

    const firstTask = makeTask(lateTask.id, "earlier task");
    const firstNode = makeNode(lateNode.id, "earlier node");
    tasks[0] = firstTask;
    nodes[0] = firstNode;
    expect(tasks).toEqual([firstTask, lateTask]);
    expect(nodes).toEqual([firstNode, lateNode]);
    expect(ctx.findTask(lateTask.id)).toBe(firstTask);
    expect(ctx.findNode(lateNode.id)).toBe(firstNode);

    firstTask.id = "task-renamed";
    firstNode.id = "member-renamed";
    expect(ctx.findTask(lateTask.id)).toBe(lateTask);
    expect(ctx.findNode(lateNode.id)).toBe(lateNode);
    expect(ctx.findTask(firstTask.id)).toBe(firstTask);
    expect(ctx.findNode(firstNode.id)).toBe(firstNode);
  });

  it("proves each parsed list only once and does no array reads for warm hits or misses (256 tasks / 64 nodes)", () => {
    const { ctx } = mount();
    const raw = snapshot(
      Array.from({ length: 256 }, (_, i) => makeTask(`task-${i}`)),
      Array.from({ length: 64 }, (_, i) => makeNode(`member-${i}`)),
    );
    raw.tasks[240] = makeTask("task-0", "later duplicate");
    raw.nodes[60] = makeNode("member-0", "later duplicate");
    const parsed = readSnapshot(raw)!;
    expect(parsed.tasks).toHaveLength(256);
    expect(parsed.nodes).toHaveLength(64);
    expect(Object.isFrozen(parsed.tasks)).toBe(true);
    expect(Object.isFrozen(parsed.nodes)).toBe(true);
    for (const item of [...parsed.tasks, ...parsed.nodes]) {
      expect(Object.getOwnPropertyDescriptor(item, "id")).toEqual({
        value: item.id, writable: false, enumerable: true, configurable: false,
      });
      expect(Reflect.set(item, "id", "replacement")).toBe(false);
    }
    expect(Reflect.set(parsed.tasks, "0", raw.tasks[255])).toBe(false);
    expect(Reflect.set(parsed.nodes, "0", raw.nodes[63])).toBe(false);
    expect(Object.isFrozen(raw.tasks)).toBe(false);
    expect(Object.isFrozen(raw.nodes)).toBe(false);
    const firstTask = parsed.tasks[0]!;
    const firstNode = parsed.nodes[0]!;
    const lastTask = parsed.tasks[255]!;
    const lastNode = parsed.nodes[63]!;
    expect(Reflect.set(firstTask, "subject", "new subject")).toBe(true);
    expect(Reflect.set(firstNode, "label", "new label")).toBe(true);
    const tasks = watched(parsed.tasks);
    const nodes = watched(parsed.nodes);
    // Proxy only to count reads; the targets are the actual frozen parser output.
    parsed.tasks = tasks.array;
    parsed.nodes = nodes.array;
    ctx.state.snapshot = parsed;
    expect(ctx.findTask("task-0")).toBe(firstTask);
    expect(tasks.reads()).toBeGreaterThan(0);
    expect(nodes.reads()).toBe(0); // A task lookup does not eagerly index nodes.
    expect(ctx.findNode("member-0")).toBe(firstNode);
    expect(nodes.reads()).toBeGreaterThan(0);
    tasks.reset(); nodes.reset();
    for (let i = 0; i < 100; i++) {
      expect(ctx.findTask("task-255")).toBe(lastTask);
      expect(ctx.findNode("member-63")).toBe(lastNode);
      expect(ctx.findTask("absent-task")).toBeNull();
      expect(ctx.findNode("absent-member")).toBeNull();
    }
    expect(tasks.reads()).toBe(0);
    expect(nodes.reads()).toBe(0);

    const replacement = readSnapshot(raw)!;
    parsed.tasks = replacement.tasks;
    parsed.nodes = replacement.nodes;
    expect(ctx.findTask("task-255")).toBe(replacement.tasks[255]);
    expect(ctx.findNode("member-63")).toBe(replacement.nodes[63]);
    ctx.state.snapshot = null;
    expect(ctx.findTask("task-255")).toBeNull();
    expect(ctx.findNode("member-63")).toBeNull();
  });

  it("falls back for frozen lists if an ID or array slot can still change", () => {
    const { ctx } = mount();
    const lateTask = Object.freeze(makeTask("task-2"));
    const lateNode = Object.freeze(makeNode("member-2"));
    const firstTask = makeTask("task-1");
    let firstNode = makeNode("member-1");
    const tasks = [firstTask, lateTask];
    const nodes = [firstNode, lateNode];
    Object.defineProperty(nodes, "0", { get: () => firstNode });
    Object.freeze(tasks);
    Object.freeze(nodes);
    ctx.state.snapshot = snapshot(tasks, nodes);
    expect(ctx.findTask(lateTask.id)).toBe(lateTask);
    expect(ctx.findNode(lateNode.id)).toBe(lateNode);
    firstTask.id = lateTask.id;
    firstNode = Object.freeze(makeNode(lateNode.id));
    expect(ctx.findTask(lateTask.id)).toBe(firstTask);
    expect(ctx.findNode(lateNode.id)).toBe(firstNode);
  });

  it("does not mistake a frozen ID getter for an immutable value", () => {
    const { ctx } = mount();
    let firstId = "task-1";
    const first = Object.freeze({ ...makeTask("unused"), get id() { return firstId; } });
    const last = Object.freeze(makeTask("task-2"));
    const tasks = [first, last];
    Object.freeze(tasks);
    ctx.state.snapshot = snapshot(tasks);
    expect(ctx.findTask(last.id)).toBe(last);
    firstId = last.id;
    expect(ctx.findTask(last.id)).toBe(first);
  });
});

describe("Batch 5 activity and transcript runtime", () => {
  it("skips equal activity paints, prepends one row, and preserves callbacks, focus and the scroll anchor", () => {
    const { doc, ctx } = mount();
    const { activityList, activityToggle, activitySummary } = ctx.elements;
    const focusTask = vi.fn(), focusMember = vi.fn();
    const view = createActivityView(ctx, { focusTask, focusMember });
    const list = activityList!.one(".activity-scroll");
    const date = vi.spyOn(Date, "parse");
    const number = vi.spyOn(Intl.NumberFormat.prototype as unknown as { format: string }, "format", "get");
    const tasks = [makeTask("task-1"), makeTask("task-2")];
    const nodes = [makeNode("first", "Same name"), makeNode("second", "Same name")];
    const events: UiEvent[] = Array.from({ length: 99 }, (_, i) => ({ id: `event-${i}`, at, kind: "message", label: `message ${i}`, member_id: "first" }));
    const replace = (entries = events) => { ctx.state.snapshot = snapshot(tasks.map(task => ({ ...task })), nodes.map(node => ({ ...node })), entries.map(event => ({ ...event }))); };
    replace();
    view.renderActivity();
    expect(activityToggle!.getAttribute("aria-expanded")).toBe("false");
    expect(activitySummary!.textContent).toContain("message 98");
    doc.reset(); date.mockClear(); number.mockClear();
    replace();
    view.renderActivity();
    expect(doc.writes).toEqual([]);
    expect(date).not.toHaveBeenCalled();
    expect(number).not.toHaveBeenCalled();

    view.setActivityOpen(true);
    expect(list.getAttribute("role")).toBe("log");
    const old = list.querySelectorAll(".activity-row");
    expect(old).toHaveLength(99);
    expect(old[0]?.dataset.event).toBe("event-98");
    expect(old[0]?.one(".activity-dot").getAttribute("aria-hidden")).toBe("true");
    expect(activityList!.querySelectorAll(".activity-member-chip").map(chip => chip.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    old[5]!.focus(); list.scrollTop = 45;
    doc.reset(); date.mockClear(); number.mockClear();
    replace();
    view.renderActivity();
    expect(doc.writes).toEqual([]);
    expect(doc.layout).toEqual([]);
    expect(date).not.toHaveBeenCalled();
    expect(number).not.toHaveBeenCalled();

    const newest: UiEvent = { id: "newest", at, kind: "message", label: "new message", task_id: "task-1" };
    replace([...events, newest]);
    view.renderActivity();
    const rows = list.querySelectorAll(".activity-row");
    expect(rows).toHaveLength(100);
    expect(rows[0]?.dataset.event).toBe("newest");
    expect(old.every((row, i) => row === rows[i + 1])).toBe(true);
    expect(doc.writes.filter(write => write.target === list).map(write => write.kind)).toEqual(["insertBefore", "scrollTop"]);
    expect(date).toHaveBeenCalledTimes(2); // Summary + the one added row.
    expect(doc.activeElement).toBe(old[5]);
    expect(list.scrollTop).toBe(69);

    replace([...events.map((event, i) => i === 98 ? { ...event, member_id: "second" } : event), { ...newest, task_id: "task-2" }]);
    view.renderActivity();
    rows[0]!.click();
    expect(focusTask).toHaveBeenCalledExactlyOnceWith("task-2");
    expect(activityToggle!.getAttribute("aria-expanded")).toBe("false");
    view.setActivityOpen(true);
    old[0]!.click(); // Same display signature; still bound to the new member.
    expect(focusMember).toHaveBeenCalledExactlyOnceWith("second");

    replace([...events, { ...newest, kind: "claim", member_id: "first" }]);
    view.renderActivity();
    expect(activitySummary!.textContent).toContain("Same name");
    expect(activitySummary!.textContent).toContain("task-1");
    ctx.state.snapshot!.tasks[0]!.subject = "Revised subject";
    ctx.state.snapshot!.nodes[0]!.label = "Revised actor";
    view.renderActivity();
    expect(activitySummary!.textContent).toContain("Revised actor");
    expect(activitySummary!.textContent).toContain("Revised subject");

    const localized = (taskId: string) => ({ ...newest, label_i18n: {
      key: "backend.snapshot.timeline.task.claim", params: { taskId },
    } });
    replace([...events, localized("ticket-A")]);
    view.renderActivity();
    expect(activitySummary!.textContent).toContain("Task ticket-A · claimed task");
    doc.reset(); date.mockClear(); number.mockClear();
    replace([...events, localized("ticket-A")]);
    view.renderActivity();
    expect(doc.writes).toEqual([]);
    expect(date).not.toHaveBeenCalled();
    expect(number).not.toHaveBeenCalled();
    replace([...events, localized("ticket-B")]);
    view.renderActivity();
    expect(activitySummary!.textContent).toContain("Task ticket-B · claimed task");
  });

  it("commits the first transcript in one fragment, does no steady writes/height reads, and follows pinned output", async () => {
    const { doc } = mount();
    let total = 4;
    const load = vi.fn(async () => ({ first_index: 0, latest_index: total - 1, next_index: total - 1,
      entries: Array.from({ length: total }, (_, index) => ({ index, at, role: index % 2 ? "assistant" : "user",
        blocks: [{ kind: "text", text: `line ${index}` }] })) }));
    const view = createTranscriptView({ load, active: () => true });
    doc.body.append(view.element);
    const list = view.element.one(".tr-list");
    doc.reset();
    await view.refresh();
    expect(list.childElementCount).toBe(4);
    expect(doc.writes.filter(write => write.target === list && write.kind === "append").map(write => write.fragmentSize)).toEqual([4]);
    expect(doc.layout.filter(read => read.kind === "scrollHeight")).toHaveLength(1);
    expect(list.scrollTop).toBe(96);
    const rows = [...list.children];
    doc.reset();
    await view.refresh();
    await view.refresh();
    expect(load).toHaveBeenCalledTimes(3);
    expect(doc.writes).toEqual([]);
    expect(doc.layout).toEqual([]);
    expect(rows.every((node, i) => list.children[i] === node)).toBe(true);

    total++;
    await view.refresh();
    expect(list.childElementCount).toBe(5);
    expect(list.scrollTop).toBe(120);
    expect(doc.layout.filter(read => read.target === list && read.kind === "scrollHeight")).toHaveLength(1);
    expect(rows.every((node, i) => list.children[i] === node)).toBe(true);

    list.scrollTop = 24;
    list.dispatchEvent(new Event("scroll"));
    doc.reset();
    await view.refresh();
    expect(doc.writes).toEqual([]);
    expect(doc.layout).toEqual([]);
    expect(list.scrollTop).toBe(24);
    total += 3;
    await view.refresh();
    expect(list.childElementCount).toBe(8);
    expect(doc.writes.filter(write => write.target === list && write.kind === "append").map(write => write.fragmentSize)).toEqual([3]);
    expect(list.scrollTop).toBe(24);
    expect(doc.layout.some(read => read.kind === "scrollHeight")).toBe(false);
    view.destroy();
  });
});

function mountDrawer() {
  const { doc, ctx } = mount();
  const actions = { setReadingExpanded: vi.fn(), resetKillArm: vi.fn(), renderBoard: vi.fn(), renderTopology: vi.fn() };
  Object.assign(ctx.state, { boardId: "board", workspaceRoot: "/workspace", drawerOpen: true });
  const callServerTool = vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>();
  const drawer = createDrawerView({ ...ctx, callServerTool }, actions);
  return { doc, ctx, drawer, callServerTool };
}

describe("Batch 5 drawer runtime", () => {
  it("appends each of three plan pages once for 70 tasks and keeps approval semantics", async () => {
    const { doc, ctx, drawer, callServerTool } = mountDrawer();
    const total = 70;
    ctx.state.snapshot = { ...snapshot([]), plan: { revision: 2, status: "draft", task_count: total } };
    Object.assign(ctx.state, { token: "test-view", selectedPlan: true });
    callServerTool.mockImplementation(async (_name, args) => {
      const { offset } = args.plan_detail as { offset: number };
      const count = Math.min(32, total - offset);
      return { structuredContent: { revision: 2, offset, total, next_offset: offset + count < total ? offset + count : null,
        draft_tasks: Array.from({ length: count }, (_, i) => ({ key: `k-${offset + i}`, subject: `Task ${offset + i}`,
          description: "", blocked_by: [], write_scopes: [], verify_cmd: null, verify_timeout_seconds: null,
          review_model: null, max_review_rounds: null, task_id: null })) } };
    });
    drawer.renderDrawer();
    const panel = ctx.elements.drawerPanel!;
    const list = panel.one(".plan-draft-tasks");
    expect(panel.one(".plan-approve").disabled).toBe(true);
    await setImmediate();
    expect(list.children.map(row => row.dataset.planIndex)).toEqual(Array.from({ length: total }, (_, i) => String(i)));
    expect(doc.writes.filter(write => write.target === list && write.kind === "append").map(write => write.fragmentSize)).toEqual([32, 32, 6]);
    expect(callServerTool.mock.calls.map(([, args]) => args.plan_detail)).toEqual([0, 32, 64].map(offset => ({ offset, revision: 2 })));
    expect(panel.one(".plan-approve").disabled).toBe(false);
    drawer.dispose();
  });

  it.each([true, false])("returns focus to the first matching card (CSS.escape available: %s)", (withEscape) => {
    const { doc, ctx, drawer } = mountDrawer();
    const id = 'task-["quoted"]';
    const escape = vi.fn((value: string) => value.replace(/[\[\]"\\]/gu, "\\$&"));
    vi.stubGlobal("CSS", withEscape ? { escape } : {});
    ctx.state.snapshot = snapshot([makeTask(id)]);
    Object.assign(ctx.state, { selectedTaskId: id });
    const board = ctx.elements.board!;
    const addCard = (taskId: string) => {
      const card = doc.createElement("article");
      card.className = "task-card";
      card.dataset.taskId = taskId;
      const button = doc.createElement("button");
      button.className = "task-main";
      card.append(button); board.append(card);
      return { card, button };
    };
    const wrong = addCard("not the task");
    const first = addCard(id);
    const duplicate = addCard(id);
    doc.reset();
    drawer.renderDrawer();
    const sourceQueries = doc.queries.filter(query => query.target === board);
    if (withEscape) {
      expect(escape).toHaveBeenCalledExactlyOnceWith(id);
      expect(sourceQueries.some(query => !query.all && query.selector.startsWith(".task-card[data-task-id="))).toBe(true);
    } else {
      expect(escape).not.toHaveBeenCalled();
      expect(sourceQueries.some(query => query.all && query.selector === ".task-card")).toBe(true);
    }
    expect(doc.layout.filter(read => read.kind === "rect").map(read => read.target)).toContain(first.card);
    expect(doc.layout.some(read => read.target === wrong.card || read.target === duplicate.card)).toBe(false);
    expect(doc.activeElement).toBe(ctx.elements.drawerPanel!.one(".detail-close"));
    drawer.closeDrawer();
    expect(doc.activeElement).toBe(first.button);
    drawer.dispose();
  });

  it("serializes new artifact paths once per refresh, preserves unchanged buttons, and replaces/removes changed paths", () => {
    const { doc, ctx, drawer } = mountDrawer();
    const original = { ...makeTask("task-1"), artifact_paths: ["docs/old.md"] };
    ctx.state.snapshot = snapshot([original]);
    Object.assign(ctx.state, { selectedTaskId: original.id });
    drawer.renderDrawer();
    const slot = ctx.elements.drawerPanel!.one(".task-artifacts");
    const button = slot.one(".artifact-path");
    const paths = [...original.artifact_paths];
    ctx.state.snapshot.tasks = [{ ...original, artifact_paths: paths }];
    const stringify = vi.spyOn(JSON, "stringify");
    doc.reset();
    drawer.renderDrawer();
    expect(stringify.mock.calls.filter(([arg]) => arg === original.artifact_paths || arg === paths)).toEqual([[paths]]);
    expect(slot.one(".artifact-path")).toBe(button);
    expect(doc.writes.some(write => write.target === slot)).toBe(false);
    paths[0] = "docs/new.md";
    doc.reset(); stringify.mockClear();
    drawer.renderDrawer();
    expect(stringify.mock.calls.filter(([arg]) => arg === paths)).toEqual([[paths]]);
    expect(slot.one(".artifact-path").textContent).toBe("docs/new.md");
    expect(doc.writes.filter(write => write.target === slot).map(write => write.kind)).toEqual(["replaceChildren"]);
    paths.length = 0;
    drawer.renderDrawer();
    expect(slot.querySelector(".artifact-path")).toBeNull();
    drawer.closeDrawer();
    drawer.dispose();
  });

  it("preserves artifact paths returned by task details over later snapshot paths", async () => {
    const { doc, ctx, drawer, callServerTool } = mountDrawer();
    const task = { ...makeTask("task-1"), artifact_paths: ["docs/snapshot.md"] };
    ctx.state.snapshot = snapshot([task]);
    Object.assign(ctx.state, { selectedTaskId: task.id });
    Reflect.set(ctx.state, "token", "fixture-view");
    callServerTool.mockResolvedValue({ structuredContent: { files: [], evidence: { artifact_paths: ["docs/detail.md"] } } });
    drawer.renderDrawer();
    await setImmediate();
    const slot = ctx.elements.drawerPanel!.one(".task-artifacts");
    const button = slot.one(".artifact-path");
    expect(button.textContent).toBe("docs/detail.md");
    task.artifact_paths = ["docs/updated-snapshot.md"];
    doc.reset();
    drawer.renderDrawer();
    expect(slot.one(".artifact-path")).toBe(button);
    expect(doc.writes.some(write => write.target === slot)).toBe(false);
    drawer.closeDrawer();
    drawer.dispose();
  });
});

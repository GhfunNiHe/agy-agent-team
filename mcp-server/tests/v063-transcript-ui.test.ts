/**
 * v0.6.3 transcript view regression: the drawer pulls one window at a time,
 * walks backwards on scroll instead of refetching the whole log, keeps the DOM
 * window bounded, reloads after a long absence and never polls while hidden or
 * showing the overview tab.
 */
import { setImmediate } from "node:timers/promises";
import { resolve } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

type Listener = (event?: { key?: string }) => void;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  private value: string;

  constructor(text: string) {
    this.value = text;
  }

  get textContent(): string {
    return this.value;
  }

  set textContent(text: string) {
    this.value = text;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  getBoundingClientRect(): Record<string, number> {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
}

type FakeNode = FakeElement | FakeText;

const FRAGMENT_TAG = "#fragment";

class FakeElement {
  readonly nodeType = 1;
  parentNode: FakeElement | null = null;
  readonly nodes: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  isBodyRoot = false;
  hidden = false;
  disabled = false;
  type = "";
  title = "";
  value = "";
  tabIndex = 0;
  id = "";
  dateTime = "";
  open = false;
  scrollTop = 0;
  clientHeight = 0;
  rowHeight = 0;
  private readonly tag: string;
  private readonly listeners = new Map<string, Listener[]>();
  private classes = new Set<string>();
  private ownText = "";

  constructor(tag = "div") {
    this.tag = tag;
  }

  get tagName(): string {
    return this.tag.toUpperCase();
  }

  get className(): string {
    return Array.from(this.classes).join(" ");
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/u).filter(Boolean));
  }

  get classList() {
    const owner = this;
    return {
      add: (...names: string[]): void => { for (const name of names) owner.classes.add(name); },
      remove: (...names: string[]): void => { for (const name of names) owner.classes.delete(name); },
      contains: (name: string): boolean => owner.classes.has(name),
      toggle: (name: string, force?: boolean): boolean => {
        const on = force ?? !owner.classes.has(name);
        if (on) owner.classes.add(name);
        else owner.classes.delete(name);
        return on;
      },
    };
  }

  get children(): FakeElement[] {
    return this.nodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get lastElementChild(): FakeElement | null {
    const list = this.children;
    return list[list.length - 1] ?? null;
  }

  get firstChild(): FakeNode | null {
    return this.nodes[0] ?? null;
  }

  get nextElementSibling(): FakeElement | null {
    const parent = this.parentNode;
    if (!parent) return null;
    const siblings = parent.children;
    const index = siblings.indexOf(this);
    return index < 0 ? null : siblings[index + 1] ?? null;
  }

  get textContent(): string {
    let text = this.ownText;
    for (const node of this.nodes) text += node.textContent;
    return text;
  }

  set textContent(value: string) {
    this.ownText = value;
    for (const node of this.nodes) node.parentNode = null;
    this.nodes.length = 0;
  }

  get isConnected(): boolean {
    let current: FakeNode | null = this;
    while (current) {
      if (current instanceof FakeElement && current.isBodyRoot) return true;
      current = current.parentNode;
    }
    return false;
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node instanceof FakeElement && node.tagName === FRAGMENT_TAG.toUpperCase()) {
      for (const child of [...node.nodes]) this.appendChild(child);
      return node;
    }
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.nodes.push(node);
    return node;
  }

  insertBefore<T extends FakeNode>(node: T, reference: FakeNode | null): T {
    if (reference === null) return this.appendChild(node);
    const index = this.nodes.indexOf(reference);
    if (index < 0) throw new Error("insertBefore: the reference node is not a child");
    if (node instanceof FakeElement && node.tagName === FRAGMENT_TAG.toUpperCase()) {
      for (const child of [...node.nodes]) this.insertBefore(child, reference);
      return node;
    }
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.nodes.splice(index, 0, node);
    return node;
  }

  replaceChild<T extends FakeNode>(node: T, reference: FakeNode): T {
    const index = this.nodes.indexOf(reference);
    if (index < 0) throw new Error("replaceChild: the reference node is not a child");
    if (node instanceof FakeElement && node.tagName === FRAGMENT_TAG.toUpperCase()) {
      const moving = [...node.nodes];
      node.nodes.length = 0;
      for (const child of moving) child.parentNode = null;
      reference.parentNode = null;
      this.nodes.splice(index, 1, ...moving);
      for (const child of moving) child.parentNode = this;
      return reference as T;
    }
    node.parentNode?.removeChild(node);
    reference.parentNode = null;
    node.parentNode = this;
    this.nodes[index] = node;
    return reference as T;
  }

  removeChild<T extends FakeNode>(node: T): T {
    const index = this.nodes.indexOf(node);
    if (index >= 0) {
      this.nodes.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  replaceChildren(...nodes: FakeNode[]): void {
    for (const node of this.nodes) node.parentNode = null;
    this.nodes.length = 0;
    this.ownText = "";
    this.append(...nodes);
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const on = force ?? !this.attributes.has(name);
    if (on) this.attributes.set(name, "");
    else this.attributes.delete(name);
    return on;
  }

  addEventListener(name: string, listener: Listener): void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }

  removeEventListener(name: string, listener: Listener): void {
    const list = this.listeners.get(name);
    if (list) this.listeners.set(name, list.filter((item) => item !== listener));
  }

  fire(name: string, event?: { key?: string }): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(event);
  }

  click(): void {
    this.fire("click");
  }

  focus(): void {
    // The view only focuses controls from handlers the tests never fire.
  }

  getBoundingClientRect(): Record<string, number> {
    const parent = this.parentNode;
    const row = parent?.rowHeight ?? 0;
    const index = parent ? parent.children.indexOf(this) : 0;
    const top = parent ? index * row - parent.scrollTop : 0;
    return { top, left: 0, right: 0, bottom: top, width: 0, height: 0 };
  }

  get scrollHeight(): number {
    return this.rowHeight > 0 ? this.children.length * this.rowHeight : 0;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const [tag, ...classNames] = selector.split(".");
    const matches = (node: FakeElement): boolean =>
      (!tag || node.tag === tag) && classNames.every((name) => node.classes.has(name));
    const found: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (matches(child)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function makeDocument(hidden: boolean): { doc: Record<string, unknown>; body: FakeElement } {
  const body = new FakeElement("body");
  body.isBodyRoot = true;
  const doc: Record<string, unknown> = {
    hidden,
    body,
    activeElement: null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_namespace: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
    createDocumentFragment: () => new FakeElement(FRAGMENT_TAG),
    execCommand: () => false,
  };
  return { doc, body };
}

interface LoadCall {
  mode: "tail" | "before" | "after";
  beforeIndex?: number;
  afterIndex?: number;
  limit: number;
  signal?: AbortSignal;
}

interface ViewLike {
  element: FakeElement;
  refresh(): Promise<void>;
  setTab(tab: "conversation" | "overview"): void;
  setOverview(overview: FakeElement | null): void;
  destroy(): void;
}

interface FactoryApi {
  createTranscriptView(options: Record<string, unknown>): ViewLike;
}

interface MountOptions {
  total?: number;
  limit?: number;
  active?: () => boolean;
  hidden?: boolean;
  overview?: boolean;
  load?: (call: LoadCall, total: () => number) => Promise<unknown>;
}

interface Mounted {
  view: ViewLike;
  requests: LoadCall[];
  list: FakeElement;
  empty: FakeElement;
  older: FakeElement;
  latest: FakeElement;
  overview: FakeElement | null;
  body: FakeElement;
  total(next: number): void;
}

let factoryScript: Script | null = null;

beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: "export * from \"./transcript.ts\";",
    },
    platform: "browser",
    target: "es2022",
    bundle: true,
    globalName: "TranscriptModule",
    format: "iife",
    write: false,
  });
  factoryScript = new Script(outputFiles[0]!.text + "\nTranscriptModule;");
});

function entryAt(index: number): Record<string, unknown> {
  return {
    index,
    role: index % 2 === 0 ? "user" : "assistant",
    at: "2025-01-01T00:00:00.000Z",
    blocks: [{ kind: "text", text: "记录 " + index }],
  };
}

function pageFor(total: number, call: LoadCall): Record<string, unknown> {
  let start: number;
  let end: number;
  if (call.mode === "tail") {
    end = total;
    start = Math.max(0, total - call.limit);
  } else if (call.mode === "before") {
    end = Math.min(total, call.beforeIndex ?? total);
    start = Math.max(0, end - call.limit);
  } else {
    start = Math.min(total, (call.afterIndex ?? -1) + 1);
    end = Math.min(total, start + call.limit);
  }
  const count = Math.max(0, end - start);
  const entries = Array.from({ length: count }, (_, offset) => entryAt(start + offset));
  const last = entries[entries.length - 1] as { index: number } | undefined;
  return {
    entries,
    next_index: last ? last.index : call.mode === "before" ? (call.beforeIndex ?? 0) - 1 : -1,
    has_more: last ? last.index < total - 1 : false,
    first_index: total > 0 ? 0 : -1,
    latest_index: total - 1,
    has_older: start > 0,
  };
}

function byClass(root: FakeElement, name: string): FakeElement {
  const found = root.querySelectorAll("." + name)[0];
  if (!found) throw new Error("missing ." + name);
  return found;
}

function mount(options: MountOptions = {}): Mounted {
  if (factoryScript === null) throw new Error("the transcript bundle did not load");
  const harness = makeDocument(options.hidden === true);
  const api = factoryScript.runInNewContext({
    document: harness.doc,
    HTMLElement: FakeElement,
    AbortController,
  }) as FactoryApi;
  const requests: LoadCall[] = [];
  let total = options.total ?? 100;
  const overview = options.overview === true ? new FakeElement("div") : null;
  const view = api.createTranscriptView({
    load: async (request: LoadCall): Promise<unknown> => {
      requests.push({ ...request });
      if (options.load) return await options.load(request, () => total);
      return pageFor(total, request);
    },
    active: options.active ?? (() => true),
    limit: options.limit ?? 40,
    ...(overview ? { overview } : {}),
  });
  harness.body.append(view.element);
  const list = byClass(view.element, "tr-list");
  list.rowHeight = 60;
  list.clientHeight = 400;
  return {
    view,
    requests,
    list,
    empty: byClass(view.element, "tr-empty"),
    older: byClass(view.element, "tr-older"),
    latest: byClass(view.element, "tr-latest"),
    overview,
    body: harness.body,
    total: (next: number) => { total = next; },
  };
}

async function settle(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await setImmediate();
}

function keyIndex(element: FakeElement | null): number {
  const key = element?.dataset.key;
  if (key === undefined) return -1;
  const split = key.indexOf("\u0000");
  return split < 0 ? -1 : Number(key.slice(0, split));
}

describe("transcript windowed loading (P2-14)", () => {
  it("asks for only the newest page on the first look", async () => {
    const mounted = mount({ total: 100, limit: 40 });
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(1);
    expect(mounted.requests[0]).toMatchObject({ mode: "tail", limit: 40 });
    expect(mounted.list.childElementCount).toBe(40);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(60);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(99);
    expect(mounted.older.hidden).toBe(false);
    expect(mounted.latest.hidden).toBe(true);
    expect(mounted.list.scrollTop).toBe(2400);
  });

  it("pages backwards when the reader scrolls to the top and keeps the anchor", async () => {
    const mounted = mount({ total: 100, limit: 40 });
    await mounted.view.refresh();
    mounted.list.scrollTop = 0;
    mounted.list.fire("scroll");
    await settle();
    expect(mounted.requests).toHaveLength(2);
    expect(mounted.requests[1]).toMatchObject({ mode: "before", beforeIndex: 60, limit: 40 });
    expect(mounted.list.childElementCount).toBe(80);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(20);
    // The entry that sat at the top stays at the top after prepending.
    expect(mounted.list.scrollTop).toBe(2400);
  });

  it("loads one page from the top button as well", async () => {
    const mounted = mount({ total: 100, limit: 40 });
    await mounted.view.refresh();
    mounted.older.click();
    await settle();
    expect(mounted.requests).toHaveLength(2);
    expect(mounted.requests[1]).toMatchObject({ mode: "before", beforeIndex: 60 });
    expect(mounted.list.childElementCount).toBe(80);
  });

  it("keeps the rendered window bounded while walking far back", async () => {
    const mounted = mount({ total: 1000, limit: 40 });
    await mounted.view.refresh();
    for (let page = 0; page < 10; page += 1) {
      mounted.list.scrollTop = 0;
      mounted.list.fire("scroll");
      await settle();
    }
    expect(mounted.requests).toHaveLength(11);
    expect(mounted.requests[10]).toMatchObject({ mode: "before", beforeIndex: 600 });
    expect(mounted.list.childElementCount).toBe(400);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(560);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(959);
  });

  it("pulls a single tail page when the log simply grew", async () => {
    const mounted = mount({ total: 100, limit: 40 });
    await mounted.view.refresh();
    const firstBefore = mounted.list.firstElementChild;
    mounted.total(110);
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(2);
    expect(mounted.requests[1]).toMatchObject({ mode: "tail", limit: 40 });
    expect(mounted.list.childElementCount).toBe(50);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(60);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(109);
    expect(mounted.list.firstElementChild).toBe(firstBefore);
  });

  it("fills a long absence, then drops the separated old slice", async () => {
    const mounted = mount({ total: 100, limit: 20 });
    await mounted.view.refresh();
    expect(mounted.list.childElementCount).toBe(20);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(80);
    mounted.total(1000);
    await mounted.view.refresh();
    const refreshCalls = mounted.requests.slice(1);
    expect(refreshCalls).toHaveLength(8);
    expect(refreshCalls[0]).toMatchObject({ mode: "tail", limit: 20 });
    const backwards = refreshCalls.filter((call) => call.mode === "before");
    expect(backwards.map((call) => call.beforeIndex)).toEqual([980, 960, 940, 920, 900, 880, 860]);
    expect(mounted.list.childElementCount).toBe(160);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(840);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(999);
  });

  it("replaces the window when the server file was rotated", async () => {
    const mounted = mount({ total: 100, limit: 40 });
    await mounted.view.refresh();
    expect(keyIndex(mounted.list.firstElementChild)).toBe(60);
    mounted.total(5);
    await mounted.view.refresh();
    expect(mounted.list.childElementCount).toBe(5);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(0);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(4);
    expect(mounted.older.hidden).toBe(true);
  });
});

describe("transcript lazy loading gates", () => {
  it("never pulls while the page is hidden", async () => {
    const mounted = mount({ total: 100, hidden: true });
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(0);
    expect(mounted.list.childElementCount).toBe(0);
  });

  it("never pulls while the drawer says the view is inactive", async () => {
    let active = false;
    const mounted = mount({ total: 100, active: () => active });
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(0);
    active = true;
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(1);
  });

  it("does not re-read the log while the overview tab is showing", async () => {
    const mounted = mount({ total: 100, overview: true });
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(1);
    mounted.view.setTab("overview");
    await mounted.view.refresh();
    expect(mounted.requests).toHaveLength(1);
    mounted.view.setTab("conversation");
    await settle();
    expect(mounted.requests).toHaveLength(2);
  });

  it("shows retry copy for a bad payload and the empty copy for an empty log", async () => {
    const failing = mount({ total: 100, load: async () => null });
    await failing.view.refresh();
    expect(failing.list.childElementCount).toBe(0);
    expect(failing.empty.hidden).toBe(false);
    expect(failing.empty.textContent).toContain("对话记录加载失败，稍后会自动重试。");

    const empty = mount({ total: 0 });
    await empty.view.refresh();
    expect(empty.list.childElementCount).toBe(0);
    expect(empty.list.hidden).toBe(true);
    expect(empty.empty.textContent).toContain("还没有对话记录。成员开始工作后，这里会显示完整的对话。");
    expect(empty.older.hidden).toBe(true);
  });

  it("aborts the in-flight load and detaches the element on destroy", async () => {
    let captured: AbortSignal | undefined;
    const mounted = mount({
      total: 100,
      load: async (call) => {
        captured = call.signal;
        return await new Promise<unknown>(() => undefined);
      },
    });
    void mounted.view.refresh();
    await settle();
    expect(captured).toBeInstanceOf(AbortSignal);
    expect(captured?.aborted).toBe(false);
    mounted.view.destroy();
    expect(captured?.aborted).toBe(true);
    expect(mounted.body.childElementCount).toBe(0);
  });
  it("keeps a poll from joining a pending older page", async () => {
    let release: ((value: unknown) => void) | null = null;
    const mounted = mount({
      total: 100,
      load: async (call) => {
        if (call.mode === "before") {
          return await new Promise<unknown>((resolve) => { release = resolve; });
        }
        return pageFor(100, call);
      },
    });
    await mounted.view.refresh();
    mounted.older.click();
    await settle();
    expect(mounted.requests).toHaveLength(2);
    expect(mounted.requests[1]).toMatchObject({ mode: "before", beforeIndex: 60 });
    // A poll while the reader waits for an older page must not race it for the
    // newest window: one request is in flight at a time, so the request count
    // stays put until the backwards page lands.
    await mounted.view.refresh();
    await settle();
    expect(mounted.requests).toHaveLength(2);
    const fulfill = release as ((value: unknown) => void) | null;
    expect(fulfill).not.toBeNull();
    fulfill?.(pageFor(100, { mode: "before", beforeIndex: 60, limit: 40 }));
    await settle();
    expect(mounted.list.childElementCount).toBe(80);
    await mounted.view.refresh();
    await settle();
    expect(mounted.requests).toHaveLength(3);
    expect(mounted.requests[2]).toMatchObject({ mode: "tail" });
  });

  it("aborts a pending older page when the view is destroyed", async () => {
    let captured: AbortSignal | undefined;
    const mounted = mount({
      total: 100,
      load: async (call) => {
        if (call.mode === "before") {
          captured = call.signal;
          return await new Promise<unknown>(() => undefined);
        }
        return pageFor(100, call);
      },
    });
    await mounted.view.refresh();
    mounted.older.click();
    await settle();
    expect(captured).toBeInstanceOf(AbortSignal);
    expect(captured?.aborted).toBe(false);
    mounted.view.destroy();
    expect(captured?.aborted).toBe(true);
  });
});

describe("transcript history protection and overview laziness (P2-14)", () => {
  async function walkBack(mounted: Mounted, pages: number): Promise<void> {
    for (let page = 0; page < pages; page += 1) {
      mounted.list.scrollTop = 0;
      mounted.list.fire("scroll");
      await settle();
    }
  }

  it("keeps the walked-back history when a poll sees newer entries", async () => {
    const mounted = mount({ total: 1000, limit: 40 });
    await mounted.view.refresh();
    await walkBack(mounted, 10);
    expect(mounted.list.childElementCount).toBe(400);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(560);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(959);
    mounted.total(1040);
    await mounted.view.refresh();
    expect(mounted.requests.at(-1)).toMatchObject({ mode: "tail" });
    // The newer server state is recorded, but the history window survives.
    expect(mounted.list.childElementCount).toBe(400);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(560);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(959);
    expect(mounted.older.hidden).toBe(false);
    expect(mounted.latest.hidden).toBe(false);
    expect(mounted.latest.textContent).toBe("回到最新");
    // Jumping to the newest page really loads the tail instead of a stale slice.
    mounted.latest.click();
    await settle();
    expect(mounted.requests.at(-1)).toMatchObject({ mode: "tail", limit: 40 });
    expect(mounted.list.childElementCount).toBe(40);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(1000);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(1039);
    expect(mounted.latest.hidden).toBe(true);
    expect(mounted.list.scrollTop).toBe(2400);
    // From the newest window the reader can still walk back into history.
    mounted.list.scrollTop = 0;
    mounted.list.fire("scroll");
    await settle();
    expect(mounted.requests.at(-1)).toMatchObject({ mode: "before", beforeIndex: 1000 });
    expect(keyIndex(mounted.list.firstElementChild)).toBe(960);
  });

  it("clears a trimmed window when the log rotates to empty", async () => {
    const mounted = mount({ total: 1000, limit: 40 });
    await mounted.view.refresh();
    await walkBack(mounted, 10);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(959);
    mounted.total(0);
    await mounted.view.refresh();
    expect(mounted.list.childElementCount).toBe(0);
    expect(mounted.list.hidden).toBe(true);
    expect(mounted.empty.textContent).toContain("还没有对话记录");
    expect(mounted.older.hidden).toBe(true);
    expect(mounted.latest.hidden).toBe(true);
    mounted.total(3);
    await mounted.view.refresh();
    expect(mounted.list.childElementCount).toBe(3);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(0);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(2);
    // The reader is still parked away from the bottom, so the jump button
    // stays available but there is no newer page left to load.
    expect(mounted.latest.textContent).toBe("回到底部");
  });

  it("drops the rows the rotated server no longer holds", async () => {
    let rotated = false;
    const mounted = mount({
      total: 100,
      limit: 40,
      load: async (call) => {
        if (!rotated || call.mode !== "tail") return pageFor(100, call);
        return {
          entries: Array.from({ length: 40 }, (_, offset) => entryAt(60 + offset)),
          next_index: 99,
          has_more: false,
          first_index: 30,
          latest_index: 99,
          has_older: true,
        };
      },
    });
    await mounted.view.refresh();
    expect(keyIndex(mounted.list.firstElementChild)).toBe(60);
    mounted.older.click();
    await settle();
    expect(keyIndex(mounted.list.firstElementChild)).toBe(20);
    rotated = true;
    await mounted.view.refresh();
    expect(mounted.requests.at(-1)).toMatchObject({ mode: "tail" });
    // Rows below the rotated first index no longer exist on the server.
    expect(mounted.list.childElementCount).toBe(70);
    expect(keyIndex(mounted.list.firstElementChild)).toBe(30);
    expect(keyIndex(mounted.list.lastElementChild)).toBe(99);
    expect(mounted.older.hidden).toBe(true);
  });

  it("builds the overview only when its tab is first shown", async () => {
    const mounted = mount({ total: 100, overview: true });
    await mounted.view.refresh();
    expect(mounted.overview?.parentNode).toBeNull();
    expect(mounted.body.querySelectorAll(".tr-pane")).toHaveLength(1);
    expect(mounted.body.querySelectorAll(".tr-overview-snapshot")).toHaveLength(0);
    mounted.view.setTab("overview");
    expect(mounted.body.querySelectorAll(".tr-pane")).toHaveLength(2);
    expect(mounted.overview?.parentNode).not.toBeNull();
    expect(mounted.body.querySelectorAll(".tr-overview-snapshot")).toHaveLength(1);
    expect(mounted.body.querySelectorAll(".tr-overview-row")).toHaveLength(40);
    expect(mounted.body.querySelectorAll(".tr-overview-meta")[0]?.textContent).toContain("已显示 40 条记录");
    // Leaving the tab drops the derived rows; hidden polls never rebuild them.
    mounted.view.setTab("conversation");
    await settle();
    expect(mounted.body.querySelectorAll(".tr-overview-snapshot")).toHaveLength(0);
    expect(mounted.body.querySelectorAll(".tr-overview-row")).toHaveLength(0);
    mounted.total(140);
    await mounted.view.refresh();
    expect(mounted.list.childElementCount).toBe(80);
    expect(mounted.body.querySelectorAll(".tr-overview-snapshot")).toHaveLength(0);
    expect(mounted.body.querySelectorAll(".tr-overview-row")).toHaveLength(0);
    mounted.view.setTab("overview");
    expect(mounted.body.querySelectorAll(".tr-overview-row")).toHaveLength(80);
    expect(mounted.body.querySelectorAll(".tr-overview-meta")[0]?.textContent).toContain("已显示 80 条记录");
    // A drawer refresh replaces the hidden host body without attaching it.
    mounted.view.setTab("conversation");
    await settle();
    const replacement = new FakeElement("div");
    mounted.view.setOverview(replacement);
    expect(replacement.parentNode).toBeNull();
    expect(mounted.overview?.parentNode).toBeNull();
    expect(mounted.body.querySelectorAll(".tr-overview-snapshot")).toHaveLength(0);
    mounted.view.setTab("overview");
    expect(replacement.parentNode).not.toBeNull();
    expect(mounted.body.querySelectorAll(".tr-overview-row")).toHaveLength(80);
  });
});

describe("E3 UI P2-10 transcript fixes", () => {
  async function mountText(text: string, role = "assistant"): Promise<Mounted> {
    const entry = {
      index: 0,
      role,
      at: "2025-01-01T00:00:00.000Z",
      blocks: [{ kind: "text", text }],
    };
    const mounted = mount({
      total: 1,
      load: async () => ({
        entries: [entry],
        next_index: 0,
        has_more: false,
        first_index: 0,
        latest_index: 0,
        has_older: false,
      }),
    });
    await mounted.view.refresh();
    return mounted;
  }

  it("replaces the live tail when only at changes, then reuses the sealed node", async () => {
    let entry: Record<string, unknown> = {
      index: 0,
      role: "assistant",
      at: "",
      blocks: [{ kind: "text", text: "same text" }],
    };
    const mounted = mount({
      total: 1,
      load: async () => ({
        entries: [entry],
        next_index: 0,
        has_more: false,
        first_index: 0,
        latest_index: 0,
        has_older: false,
      }),
    });
    await mounted.view.refresh();
    const liveNode = mounted.list.querySelectorAll(".tr-msg")[0]!;
    expect(liveNode.dataset.live).toBe("true");
    expect(liveNode.querySelectorAll(".tr-msg-time")).toHaveLength(0);

    entry = { ...entry, at: "2025-01-01T00:00:00.000Z" };
    await mounted.view.refresh();
    const sealed = mounted.list.querySelectorAll(".tr-msg")[0]!;
    expect(sealed).not.toBe(liveNode);
    expect(sealed.dataset.live).toBeUndefined();
    expect(sealed.querySelectorAll(".tr-msg-time")).toHaveLength(1);
    expect(sealed.querySelector(".tr-msg-time")!.dateTime).toBe("2025-01-01T00:00:00.000Z");
    expect(sealed.textContent).toContain("same text");
    expect(mounted.list.querySelectorAll(".tr-msg")).toHaveLength(1);

    await mounted.view.refresh();
    expect(mounted.list.querySelectorAll(".tr-msg")[0]).toBe(sealed);
  });

  it("dedents a fenced code block by its common indent and keeps relative indent", async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const source = [fence + "ts", "    if (ok) {", "      run();", "    }", "", "    return x;", fence].join("\n");
    const mounted = await mountText(source);
    const pres = mounted.list.querySelectorAll(".tr-pre");
    expect(pres).toHaveLength(1);
    const code = pres[0]!.children[0]!;
    expect(code.textContent).toBe("if (ok) {\n  run();\n}\n\nreturn x;");
  });

  it("renders twelve, thirteen and sixteen nested quotes with inline markdown", async () => {
    const tick = String.fromCharCode(96);
    const inline = "**strong** " + tick + "code" + tick;
    for (const depth of [12, 13, 16]) {
      const allowed = await mountText("> ".repeat(depth) + inline);
      const allowedQuotes = allowed.list.querySelectorAll(".tr-quote");
      expect(allowedQuotes).toHaveLength(depth);
      const innermost = allowedQuotes[depth - 1]!;
      expect(innermost.textContent).toContain("strong code");
      expect(innermost.querySelectorAll("strong")).toHaveLength(1);
      expect(innermost.querySelectorAll(".tr-inline-code")).toHaveLength(1);
      expect(innermost.querySelectorAll(".tr-quote")).toHaveLength(0);
      expect(innermost.children).toHaveLength(1);
      expect(innermost.children[0]!.tagName).toBe("P");
    }
  });

  it("degrades the seventeenth quote level to one literal paragraph", async () => {
    const tick = String.fromCharCode(96);
    const inline = "**strong** " + tick + "code" + tick;
    const overflow = await mountText("> ".repeat(17) + inline);
    const quotes = overflow.list.querySelectorAll(".tr-quote");
    expect(quotes).toHaveLength(16);
    const innermost = quotes[15]!;
    expect(innermost.textContent).toContain("> " + inline);
    expect(innermost.querySelectorAll(".tr-quote")).toHaveLength(0);
    expect(innermost.querySelectorAll("strong")).toHaveLength(0);
    expect(innermost.querySelectorAll(".tr-inline-code")).toHaveLength(0);
    expect(innermost.children).toHaveLength(1);
    expect(innermost.children[0]!.textContent).toBe("> " + inline);
  });

  it("caps ten thousand quote markers at sixteen levels with the rest literal", async () => {
    const mounted = await mountText("> ".repeat(10000) + "deep");
    const quotes = mounted.list.querySelectorAll(".tr-quote");
    expect(quotes).toHaveLength(16);
    expect(quotes[15]!.textContent).toBe("> ".repeat(10000 - 16) + "deep");
    expect(quotes[15]!.querySelectorAll(".tr-quote")).toHaveLength(0);
    expect(quotes[15]!.children).toHaveLength(1);
    expect(quotes[15]!.children[0]!.tagName).toBe("P");
  });
});

describe("P-1 transcript fold truncation indicator", () => {
  async function mountEntry(blocks: Record<string, unknown>[]): Promise<Mounted> {
    const mounted = mount({
      total: 1,
      load: async () => ({
        entries: [{ index: 0, role: "assistant", at: "2025-01-01T00:00:00.000Z", blocks }],
        next_index: 0,
        has_more: false,
        first_index: 0,
        latest_index: 0,
        has_older: false,
      }),
    });
    await mounted.view.refresh();
    return mounted;
  }

  it("renders the fold truncation flag in the neutral secondary chip, not the amber warning chip", async () => {
    const mounted = await mountEntry([
      { kind: "thinking", text: "思考内容", truncated: true },
      { kind: "text", text: "答复正文", truncated: true },
      { kind: "tool_result", text: "工具输出", tool: "read_file", id: "call-1", truncated: true },
      { kind: "thinking", text: "完整思考" },
    ]);
    const folds = mounted.list.querySelectorAll(".tr-fold");
    expect(folds).toHaveLength(3);

    const head = folds[0]!.querySelectorAll(".tr-fold-head")[0]!;
    const flag = head.querySelectorAll(".tr-chip")[0]!;
    expect(flag.textContent).toBe("已截断");
    expect(flag.classList.contains("tr-chip")).toBe(true);
    expect(flag.classList.contains("tr-chip-warn")).toBe(false);
    expect(head.querySelectorAll(".tr-chip-warn")).toHaveLength(0);

    const toolHead = folds[1]!.querySelectorAll(".tr-fold-head")[0]!;
    const toolFlag = toolHead.querySelectorAll(".tr-chip")[0]!;
    expect(toolFlag.textContent).toBe("已截断");
    expect(toolFlag.classList.contains("tr-chip-warn")).toBe(false);

    const wholeHead = folds[2]!.querySelectorAll(".tr-fold-head")[0]!;
    expect(wholeHead.querySelectorAll(".tr-chip")).toHaveLength(0);
  });

  it("keeps the expanded truncation explanation and leaves untruncated blocks without a note", async () => {
    const mounted = await mountEntry([
      { kind: "thinking", text: "思考内容", truncated: true },
      { kind: "text", text: "答复正文", truncated: true },
      { kind: "tool_result", text: "工具输出", tool: "read_file", id: "call-1", truncated: true },
      { kind: "thinking", text: "完整思考" },
      { kind: "text", text: "完整正文" },
    ]);
    const notes = mounted.list.querySelectorAll(".tr-truncated");
    expect(notes).toHaveLength(3);
    for (const note of notes) expect(note.textContent).toBe("该段内容在记录时已被截断。");
    const folds = mounted.list.querySelectorAll(".tr-fold");
    expect(folds).toHaveLength(3);
    const firstBody = folds[0]!.querySelectorAll(".tr-fold-body")[0]!;
    expect(firstBody.querySelectorAll(".tr-truncated")).toHaveLength(1);
    const toolBody = folds[1]!.querySelectorAll(".tr-fold-body")[0]!;
    expect(toolBody.querySelectorAll(".tr-truncated")).toHaveLength(1);
    const lastBody = folds[2]!.querySelectorAll(".tr-fold-body")[0]!;
    expect(lastBody.querySelectorAll(".tr-truncated")).toHaveLength(0);
  });
});

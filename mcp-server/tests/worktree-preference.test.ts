import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The preference store and the extracted manual Worktree toolbar are browser code. Bundle
// both modules and run the real handlers against a minimal renderless element double, so
// these tests cover actual storage/event/button behavior instead of source assertions.
class Control {
  readonly dataset: Record<string, string> = {};
  readonly handlers = new Map<string, Array<(event?: unknown) => void>>();
  readonly attributes = new Map<string, string>();
  readonly classList = {
    add: () => undefined,
    remove: () => undefined,
    toggle: () => undefined,
    contains: (name: string) => this.className.split(" ").includes(name),
  };
  readonly style = { setProperty: () => undefined };
  children: Control[] = [];
  textContent = "";
  value = "";
  className = "";
  disabled = false;
  checked = false;
  type = "";
  constructor(readonly tag = "div") {}
  get text(): string { return [this.textContent, ...this.children.map((child) => child.text)].join(" "); }
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  getAttribute(key: string): string | null { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string): void { this.attributes.delete(key); }
  toggleAttribute(): void {}
  remove(): void {}
  focus(): void {}
  append(...nodes: Control[]): void { this.children.push(...nodes); }
  replaceChildren(...nodes: Control[]): void { this.children = nodes; }
  addEventListener(name: string, listener: (event?: unknown) => void): void {
    const list = this.handlers.get(name) ?? [];
    list.push(listener);
    this.handlers.set(name, list);
  }
  removeEventListener(name: string, listener: (event?: unknown) => void): void {
    const list = this.handlers.get(name) ?? [];
    this.handlers.set(name, list.filter((item) => item !== listener));
  }
  fire(name: string, event?: unknown): void {
    for (const listener of this.handlers.get(name) ?? []) listener(event);
  }
  querySelectorAll(selector: string): Control[] {
    return this.children.flatMap((child) => {
      const matched = selector.startsWith(".")
        ? child.className.split(" ").includes(selector.slice(1))
        : child.tag === selector;
      return [...(matched ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string): Control | null { return this.querySelectorAll(selector)[0] ?? null; }
}

class FakeEvent {
  constructor(readonly type: string) {}
}

type StorageRecord = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key: string): string | null { return data.get(key) ?? null; },
    setItem(key: string, value: string): void { data.set(key, value); },
    removeItem(key: string): void { data.delete(key); },
  };
}

type StorageEventLike = { key: string | null; newValue: string | null };

type FakeWindow = {
  dispatch(name: string, event: StorageEventLike): void;
  count(name: string): number;
  addEventListener(name: string, listener: (event: StorageEventLike) => void): void;
  removeEventListener(name: string, listener: (event: StorageEventLike) => void): void;
};

function fakeWindow(): FakeWindow {
  const handlers = new Map<string, Array<(event: StorageEventLike) => void>>();
  return {
    dispatch(name, event) { for (const listener of handlers.get(name) ?? []) listener(event); },
    count(name) { return handlers.get(name)?.length ?? 0; },
    addEventListener(name, listener) {
      const list = handlers.get(name) ?? [];
      list.push(listener);
      handlers.set(name, list);
    },
    removeEventListener(name, listener) {
      const list = handlers.get(name) ?? [];
      handlers.set(name, list.filter((item) => item !== listener));
    },
  };
}

function fakeDocument() {
  const dispatched: FakeEvent[] = [];
  return {
    dispatched,
    dispatchEvent(event: FakeEvent): boolean { dispatched.push(event); return true; },
    createElement(tag: string): Control { return new Control(tag); },
    createElementNS(_namespace: string, tag: string): Control { return new Control(tag); },
    createDocumentFragment(): Control { return new Control(); },
  };
}

type FakeDocument = ReturnType<typeof fakeDocument>;

type PrefApi = {
  MANUAL_WORKTREE_KEY: string;
  MANUAL_WORKTREE_EVENT: string;
  parseManualWorktreePreference(raw: string | null | undefined): boolean;
  readManualWorktreePreference(storage?: StorageRecord | null): boolean;
  writeManualWorktreePreference(enabled: boolean, storage?: StorageRecord | null): boolean;
  notifyManualWorktreeChanged(target?: FakeDocument | null): void;
  watchManualWorktreePreference(
    listener: (enabled: boolean) => void,
    options?: { window?: FakeWindow | null; document?: FakeDocument | null },
  ): () => void;
  setLocale(locale: "en" | "zh-CN"): void;
  createManualWorktreeControls(ctx: unknown, task: unknown): Control | null;
};

let api: PrefApi;
let sandboxDocument: FakeDocument;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: [
        'export * from "./worktree-preference.ts";',
        'export * from "./worktree-controls.ts";',
        'export { setLocale } from "./i18n/index.ts";',
      ].join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "WorktreeUi", format: "iife", write: false,
  });
  sandboxDocument = fakeDocument();
  api = new Script(outputFiles[0]!.text + "\nWorktreeUi;").runInNewContext({
    document: sandboxDocument,
    window: fakeWindow(),
    HTMLElement: Control,
    Event: FakeEvent,
    navigator: {},
  }) as PrefApi;
});

function findClass(root: Control, className: string): Control | undefined {
  for (const child of root.children) {
    if (child.className.split(" ").includes(className)) return child;
    const nested = findClass(child, className);
    if (nested) return nested;
  }
  return undefined;
}

function childByClass(root: Control, className: string): Control {
  const found = findClass(root, className);
  if (!found) throw new Error("missing ." + className);
  return found;
}

type ToolbarControls = {
  row: Control;
  check: Control;
  strategy: Control;
  merge: Control;
  status: Control;
};

function toolbarControls(element: Control): ToolbarControls {
  return {
    row: childByClass(element, "retry-row"),
    check: childByClass(element, "btn-ghost"),
    strategy: childByClass(element, "member-model-select"),
    merge: childByClass(element, "btn-gold"),
    status: childByClass(element, "empty-note"),
  };
}

type RecordedCall = [string, Record<string, unknown>, { timeout?: number }];

function callsOf(fn: unknown): RecordedCall[] {
  return (fn as { mock: { calls: RecordedCall[] } }).mock.calls;
}

function mustElement(element: Control | null): Control {
  if (element === null) throw new Error("expected the manual Worktree toolbar to render");
  return element;
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

type NodeFixture = { id: string; label: string; kind: string; task_ids: string[] };
type TaskFixture = { id: string; owner: string | null; revision: number };

type ToolbarOptions = {
  pref?: boolean;
  destroyed?: boolean;
  standaloneMember?: string | null;
  taskOwner?: string | null;
  revision?: number;
  nodeKind?: string;
  selectedTaskId?: string;
  boardId?: string;
  mergeResult?: unknown;
  checkResult?: unknown;
};

function mountToolbar(options: ToolbarOptions = {}) {
  const nodes: NodeFixture[] = [{
    id: "ext:alice",
    label: "Alice",
    kind: options.nodeKind ?? "external",
    task_ids: ["task-1"],
  }];
  const task: TaskFixture = {
    id: "task-1",
    owner: options.taskOwner === undefined ? "ext:alice" : options.taskOwner,
    revision: options.revision ?? 3,
  };
  const tasks: TaskFixture[] = [task];
  const state = {
    token: "view-token",
    boardId: options.boardId ?? "board-1",
    selectedTaskId: options.selectedTaskId ?? "task-1",
    destroyed: options.destroyed ?? false,
    standaloneMember: options.standaloneMember ?? null,
    showManualWorktreeMerge: options.pref ?? true,
    snapshot: { nodes },
  };
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  callServerTool.mockImplementation(async (name) => {
    if (name === "team_ui_worktree_check") {
      return options.checkResult ?? {
        structuredContent: {
          can_merge: true,
          message: "无冲突，可安全合入。",
          confirmation_id: "confirm-default",
          confirmation_expires_at: new Date(Date.now() + 120_000).toISOString(),
        },
      };
    }
    return options.mergeResult ?? { structuredContent: { merged: true, message: "已合入 main。" } };
  });
  const showToast = vi.fn();
  const ctx = {
    state,
    callServerTool,
    showToast,
    findTask: (id: string) => tasks.find((item) => item.id === id) ?? null,
  };
  const element = api.createManualWorktreeControls(ctx, task);
  return { state, task, tasks, ctx, element, callServerTool, showToast };
}

describe("local manual Worktree preference (v0.6.2 #4)", () => {
  it("strictly parses only the literal stored string true", () => {
    expect(api.MANUAL_WORKTREE_KEY).toBe("agent-team.manual-worktree-merge");
    expect(api.MANUAL_WORKTREE_EVENT).toBe("agent-team:manual-worktree-changed");
    expect(api.parseManualWorktreePreference("true")).toBe(true);
    const rejected: Array<string | null | undefined> = ["false", "TRUE", "True", "1", "0", "", " true", null, undefined];
    for (const raw of rejected) expect(api.parseManualWorktreePreference(raw)).toBe(false);
  });

  it("round-trips the boolean and degrades to off when storage is denied or missing", () => {
    const storage = memoryStorage();
    expect(api.readManualWorktreePreference(storage)).toBe(false);
    expect(api.writeManualWorktreePreference(true, storage)).toBe(true);
    expect(storage.data.get(api.MANUAL_WORKTREE_KEY)).toBe("true");
    expect(api.readManualWorktreePreference(storage)).toBe(true);
    expect(api.writeManualWorktreePreference(false, storage)).toBe(true);
    expect(storage.data.get(api.MANUAL_WORKTREE_KEY)).toBe("false");
    expect(api.readManualWorktreePreference(storage)).toBe(false);
    expect(api.readManualWorktreePreference(null)).toBe(false);
    expect(api.writeManualWorktreePreference(true, null)).toBe(false);
    const denied: StorageRecord = {
      getItem() { throw new Error("storage denied"); },
      setItem() { throw new Error("storage denied"); },
    };
    expect(api.readManualWorktreePreference(denied)).toBe(false);
    expect(api.writeManualWorktreePreference(true, denied)).toBe(false);
    // No localStorage in this sandbox at all: the default path also stays off and harmless.
    expect(api.readManualWorktreePreference()).toBe(false);
    expect(api.writeManualWorktreePreference(true)).toBe(false);
  });

  it("notifies the coordinator through the documented document event", () => {
    const doc = fakeDocument();
    api.notifyManualWorktreeChanged(doc);
    expect(doc.dispatched).toHaveLength(1);
    expect(doc.dispatched[0]!.type).toBe(api.MANUAL_WORKTREE_EVENT);
    const before = sandboxDocument.dispatched.length;
    api.notifyManualWorktreeChanged();
    expect(sandboxDocument.dispatched.length).toBe(before + 1);
    expect(() => api.notifyManualWorktreeChanged(null)).not.toThrow();
  });

  it("mirrors storage events from another window and removes its listener", () => {
    const win = fakeWindow();
    const doc = fakeDocument();
    const seen: boolean[] = [];
    const dispose = api.watchManualWorktreePreference((enabled) => seen.push(enabled), { window: win, document: doc });
    expect(win.count("storage")).toBe(1);
    win.dispatch("storage", { key: api.MANUAL_WORKTREE_KEY, newValue: "true" });
    expect(seen).toEqual([true]);
    expect(doc.dispatched).toHaveLength(1);
    win.dispatch("storage", { key: api.MANUAL_WORKTREE_KEY, newValue: "TRUE" });
    expect(seen).toEqual([true, false]);
    win.dispatch("storage", { key: api.MANUAL_WORKTREE_KEY, newValue: null });
    expect(seen).toEqual([true, false, false]);
    win.dispatch("storage", { key: "agent-team.theme", newValue: "true" });
    expect(seen).toHaveLength(3);
    win.dispatch("storage", { key: null, newValue: null });
    expect(seen).toEqual([true, false, false, false]);
    expect(doc.dispatched).toHaveLength(4);
    dispose();
    expect(win.count("storage")).toBe(0);
    win.dispatch("storage", { key: api.MANUAL_WORKTREE_KEY, newValue: "true" });
    expect(seen).toHaveLength(4);
  });

  it("treats a missing window as a safe no-op watch", () => {
    const dispose = api.watchManualWorktreePreference(() => { throw new Error("must not run"); }, { window: null, document: null });
    expect(() => dispose()).not.toThrow();
  });
});

describe("optional manual Worktree toolbar (v0.6.2 #4)", () => {
  it("renders nothing by default, for non-external owners and after teardown", () => {
    expect(mountToolbar({ pref: false }).element).toBeNull();
    expect(mountToolbar({ destroyed: true }).element).toBeNull();
    expect(mountToolbar({ standaloneMember: "ext:alice" }).element).toBeNull();
    expect(mountToolbar({ taskOwner: null }).element).toBeNull();
    expect(mountToolbar({ nodeKind: "native" }).element).toBeNull();
  });

  it("renders a strategy picker that is bound to the task", () => {
    const element = mustElement(mountToolbar().element);
    expect(element.className).toBe("worktree-actions");
    expect(element.dataset.worktreeKey).toBe("board-1:task-1");
    expect(element.children).toHaveLength(2);
    const { row, check, strategy, merge, status } = toolbarControls(element);
    expect(row.className).toBe("retry-row");
    expect(row.children).toEqual([check, strategy, merge]);
    expect(check.textContent).toBe("冲突预检");
    expect(check.tag).toBe("button");
    expect(check.className).toBe("btn btn-ghost");
    expect(strategy.tag).toBe("select");
    expect(merge.className).toBe("btn btn-gold");
    expect(strategy.getAttribute("aria-label")).toBe("合入策略");
    expect(strategy.dataset.draftKey).toBe("worktree-strategy:task-1");
    expect(strategy.children.map((option) => option.value)).toEqual(["squash", "merge"]);
    expect(strategy.children.map((option) => option.textContent)).toEqual(["Squash 合入", "Merge 合入"]);
    expect(merge.textContent).toBe("合入主工作区");
    expect(status.textContent).toBe("并行 Worktree 冲突预检与安全合入（不删除分支）。");
  });

  it("first press runs the read-only check with the strategy; only a clean result arms the merge", async () => {
    const mount = mountToolbar();
    const { merge, status } = toolbarControls(mustElement(mount.element));
    merge.fire("click");
    expect(mount.callServerTool).toHaveBeenCalledTimes(1);
    await delay(0);
    const check = callsOf(mount.callServerTool)[0]!;
    expect(check[0]).toBe("team_ui_worktree_check");
    expect(check[1]).toEqual({ view_token: "view-token", member_id: "ext:alice", task_id: "task-1", strategy: "squash" });
    expect(check[2].timeout).toBe(10_000);
    expect(merge.textContent).toBe("再次点击确认合入");
    expect(status.textContent).toBe("无冲突，可安全合入。 · 预检已绑定，再次点击合入主工作区（确认一次性有效）。");

    merge.fire("click");
    await delay(0);
    const calls = callsOf(mount.callServerTool);
    expect(calls).toHaveLength(2);
    const [tool, args, callOptions] = calls[1]!;
    expect(tool).toBe("team_ui_worktree_merge");
    expect(args).toEqual({ view_token: "view-token", member_id: "ext:alice", task_id: "task-1", strategy: "squash", confirmed: true, confirmation_id: "confirm-default" });
    expect(callOptions.timeout).toBe(20_000);
    expect(status.textContent).toBe("已合入 main。");
    expect(mount.showToast).toHaveBeenCalledWith("已合入 main。", "ok");
    expect(merge.disabled).toBe(false);
    expect(merge.textContent).toBe("合入主工作区");
  });

  it("passes the one-shot confirmation id so the server can reject a stale pre-check", async () => {
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const mount = mountToolbar({
      checkResult: { structuredContent: { can_merge: true, message: "无冲突，可安全合入。", confirmation_id: "confirm-1", confirmation_expires_at: expiresAt } },
    });
    const { merge } = toolbarControls(mustElement(mount.element));
    merge.fire("click");
    await delay(0);
    merge.fire("click");
    await delay(0);
    const calls = callsOf(mount.callServerTool);
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toBe("team_ui_worktree_merge");
    expect(calls[1]![1].confirmation_id).toBe("confirm-1");
    expect(calls[1]![1].confirmed).toBe(true);
  });

  it("does not arm the merge when the server omits the one-shot confirmation", async () => {
    const mount = mountToolbar({
      checkResult: { structuredContent: { can_merge: true, message: "无冲突，可安全合入。" } },
    });
    const { check, merge, status } = toolbarControls(mustElement(mount.element));
    check.fire("click");
    await delay(0);
    expect(status.textContent).toBe("无冲突，可安全合入。 · 服务端未返回一次性确认，本次预检未绑定合入。");
    expect(merge.textContent).toBe("合入主工作区");
    merge.fire("click");
    await delay(0);
    const calls = callsOf(mount.callServerTool);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call[0] === "team_ui_worktree_check")).toBe(true);
    expect(mount.showToast).not.toHaveBeenCalled();
  });

  it("re-checks when the merge strategy changes and uses the new strategy", async () => {
    const mount = mountToolbar();
    const { merge, strategy, status } = toolbarControls(mustElement(mount.element));
    merge.fire("click");
    await delay(0);
    expect(merge.textContent).toBe("再次点击确认合入");
    strategy.value = "merge";
    strategy.fire("change");
    expect(merge.textContent).toBe("合入主工作区");
    expect(status.textContent).toContain("已切换合入策略");
    const before = callsOf(mount.callServerTool).length;
    merge.fire("click");
    await delay(0);
    const afterSwitch = callsOf(mount.callServerTool);
    expect(afterSwitch).toHaveLength(before + 1);
    expect(afterSwitch[before]![0]).toBe("team_ui_worktree_check");
    expect(afterSwitch[before]![1].strategy).toBe("merge");
    merge.fire("click");
    await delay(0);
    const mergeCall = callsOf(mount.callServerTool).at(-1)!;
    expect(mergeCall[0]).toBe("team_ui_worktree_merge");
    expect(mergeCall[1].strategy).toBe("merge");
  });

  it("reports pre-check conflicts without arming the merge", async () => {
    const mount = mountToolbar({
      checkResult: {
        structuredContent: {
          can_merge: false,
          message: "存在冲突",
          conflict_files: ["src/a.ts", "src/b.ts"],
          out_of_scope_files: ["docs/x.md"],
        },
      },
    });
    const { check, merge, status } = toolbarControls(mustElement(mount.element));
    check.fire("click");
    await delay(0);
    expect(status.textContent).toBe("存在冲突 · 冲突文件：src/a.ts, src/b.ts · 越界文件：docs/x.md · 预检未通过，未进入合入确认。");
    expect(merge.textContent).toBe("合入主工作区");
    expect(mount.showToast).not.toHaveBeenCalled();
    const calls = callsOf(mount.callServerTool);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ view_token: "view-token", member_id: "ext:alice", task_id: "task-1", strategy: "squash" });
    expect(calls[0]![0]).toBe("team_ui_worktree_check");
    expect(calls[0]![2].timeout).toBe(10_000);
    expect(check.disabled).toBe(false);
  });

  it("shows the unscoped pre-check message without arming a confirmation", async () => {
    const mount = mountToolbar({
      checkResult: {
        structuredContent: {
          ok: true,
          can_merge: false,
          scoped: false,
          changed_files: [],
          message: "任务未声明 write_scopes，无法自动判定合入范围；请先为任务补充写域，或由人工执行仓库级 worktree 合入。",
        },
      },
    });
    const { check, merge, status } = toolbarControls(mustElement(mount.element));
    check.fire("click");
    await delay(0);
    expect(status.textContent).toBe("任务未声明 write_scopes，无法自动判定合入范围；请先为任务补充写域，或由人工执行仓库级 worktree 合入。");
    expect(merge.textContent).toBe("合入主工作区");
    expect(mount.showToast).not.toHaveBeenCalled();
    expect(callsOf(mount.callServerTool)).toHaveLength(1);
    expect(merge.disabled).toBe(false);
  });

  it("shows the server pre-check error instead of guessing", async () => {
    const mount = mountToolbar({
      checkResult: { isError: true, structuredContent: { error: { message: "当前成员未使用独立 Worktree" } } },
    });
    const { check, merge, status } = toolbarControls(mustElement(mount.element));
    check.fire("click");
    await delay(0);
    expect(status.textContent).toBe("当前成员未使用独立 Worktree");
    expect(merge.textContent).toBe("合入主工作区");
  });

  it("invalidates a confirmation when the task revision or owner changes", async () => {
    const mount = mountToolbar({
      checkResult: {
        structuredContent: {
          can_merge: true,
          message: "无冲突，可安全合入。",
          confirmation_id: "confirm-revision",
          confirmation_expires_at: new Date(Date.now() + 120_000).toISOString(),
        },
      },
    });
    const { merge, status } = toolbarControls(mustElement(mount.element));
    merge.fire("click");
    await delay(0);
    const before = callsOf(mount.callServerTool).length;
    mount.task.revision = 4;
    merge.fire("click");
    await delay(0);
    expect(callsOf(mount.callServerTool)).toHaveLength(before);
    expect(status.textContent).toBe("任务数据已更新（v3 → v4），请重新预检并确认合入。");
    expect(merge.textContent).toBe("合入主工作区");

    const ownerChange = mountToolbar();
    const ownerControls = toolbarControls(mustElement(ownerChange.element));
    ownerControls.merge.fire("click");
    await delay(0);
    ownerChange.task.owner = "ext:mallory";
    ownerControls.merge.fire("click");
    await delay(0);
    expect(ownerControls.status.textContent).toBe("任务或负责人已变更，请重新预检。");
  });

  it("invalidates an expired confirmation and treats it as one-shot", async () => {
    const mount = mountToolbar({
      checkResult: { structuredContent: { can_merge: true, confirmation_id: "confirm-old", confirmation_expires_at: new Date(Date.now() - 1000).toISOString() } },
    });
    const { merge, status } = toolbarControls(mustElement(mount.element));
    merge.fire("click");
    await delay(0);
    const before = callsOf(mount.callServerTool).length;
    merge.fire("click");
    await delay(0);
    expect(callsOf(mount.callServerTool)).toHaveLength(before);
    expect(status.textContent).toBe("预检确认已过期，请重新执行冲突预检。");
    expect(merge.textContent).toBe("合入主工作区");
  });

  it("surfaces merge failures, clears the confirmation and re-checks on the next press", async () => {
    const rejected = mountToolbar({
      mergeResult: { structuredContent: { merged: false, error: { message: "目标分支已变化" } } },
    });
    const rejectedControls = toolbarControls(mustElement(rejected.element));
    rejectedControls.merge.fire("click");
    await delay(0);
    rejectedControls.merge.fire("click");
    await delay(0);
    expect(rejectedControls.status.textContent).toBe("目标分支已变化");
    expect(rejected.showToast).toHaveBeenCalledWith("目标分支已变化", "error");
    expect(rejectedControls.merge.disabled).toBe(false);
    expect(rejectedControls.merge.textContent).toBe("合入主工作区");
    const failedCalls = callsOf(rejected.callServerTool).length;
    rejectedControls.merge.fire("click");
    await delay(0);
    const recheck = callsOf(rejected.callServerTool);
    expect(recheck).toHaveLength(failedCalls + 1);
    expect(recheck.at(-1)![0]).toBe("team_ui_worktree_check");
    expect(rejectedControls.merge.textContent).toBe("再次点击确认合入");

    const thrown = mountToolbar();
    const thrownControls = toolbarControls(mustElement(thrown.element));
    thrownControls.merge.fire("click");
    await delay(0);
    thrown.callServerTool.mockRejectedValueOnce(new Error("network down"));
    thrownControls.merge.fire("click");
    await delay(0);
    expect(thrownControls.status.textContent).toBe("Worktree 合入失败。");
    expect(thrown.showToast).toHaveBeenCalledWith("Worktree 合入失败。", "error");
    expect(thrownControls.merge.textContent).toBe("合入主工作区");
  });

  it("reports a staged squash separately from a committed merge (R19)", async () => {
    const stagedMount = mountToolbar({
      mergeResult: { structuredContent: {
        merged: true, strategy: "squash", outcome: "staged",
        message: "已将改动 squash 暂存到主工作区，尚未提交。请检查 git status 后提交。",
        manual_cleanup_required: true,
      } },
    });
    const stagedControls = toolbarControls(mustElement(stagedMount.element));
    stagedControls.merge.fire("click");
    await delay(0);
    stagedControls.merge.fire("click");
    await delay(0);
    expect(stagedControls.status.textContent).toBe("已将改动 squash 暂存到主工作区，尚未提交。请检查 git status 后提交。");
    expect(stagedMount.showToast).toHaveBeenCalledWith(
      stagedControls.status.textContent, "ok",
    );
    expect(stagedControls.merge.textContent).toBe("合入主工作区");

    const committedMount = mountToolbar({
      mergeResult: { structuredContent: {
        merged: true, strategy: "squash", outcome: "committed", committed: true,
        message: "Worktree 已通过 squash 合入并提交。",
      } },
    });
    const committedControls = toolbarControls(mustElement(committedMount.element));
    committedControls.merge.fire("click");
    await delay(0);
    committedControls.merge.fire("click");
    await delay(0);
    expect(committedControls.status.textContent).toBe("Worktree 已通过 squash 合入并提交。");
    expect(committedMount.showToast).toHaveBeenCalledWith("Worktree 已通过 squash 合入并提交。", "ok");
    expect(committedControls.status.textContent).not.toContain("已暂存");
  });

  it("distinguishes a definite merge failure from an uncertain timeout (R19)", async () => {
    const failedMount = mountToolbar({
      mergeResult: { structuredContent: {
        merged: false,
        error: {
          code: "TEAM_CONFLICT",
          message: "合入主工作区失败（git merge 被拒绝）。",
          details: { outcome: "failed", stage: "merge" },
        },
      } },
    });
    const failedControls = toolbarControls(mustElement(failedMount.element));
    failedControls.merge.fire("click");
    await delay(0);
    failedControls.merge.fire("click");
    await delay(0);
    expect(failedControls.status.textContent).toContain("合入主工作区失败");
    expect(failedControls.status.textContent).not.toContain("待核实");
    expect(failedMount.showToast).toHaveBeenCalledWith("合入主工作区失败（git merge 被拒绝）。", "error");
    expect(failedControls.merge.textContent).toBe("合入主工作区");

    const uncertainMount = mountToolbar({
      mergeResult: { structuredContent: {
        merged: false,
        error: {
          code: "TEAM_CONFLICT",
          message: "合入结果待核实：git merge 超时，未自动重试。",
          details: {
            outcome: "uncertain", timed_out: true, stage: "merge",
            no_auto_retry: true, no_force_rollback: true,
          },
        },
      } },
    });
    const uncertainControls = toolbarControls(mustElement(uncertainMount.element));
    uncertainControls.merge.fire("click");
    await delay(0);
    uncertainControls.merge.fire("click");
    await delay(0);
    expect(uncertainControls.status.textContent).toContain("合入结果待核实");
    expect(uncertainControls.status.textContent).toContain("git status");
    expect(uncertainControls.status.textContent).toContain("MERGE_HEAD");
    expect(uncertainControls.status.textContent).toContain("切勿自动重试或强制回滚");
    expect(uncertainMount.showToast).toHaveBeenCalledWith(expect.stringContaining("待核实"), "error");
    expect(uncertainControls.merge.textContent).toBe("合入主工作区");
  });

  it("treats a timed-out merge call as uncertain, never as a plain failure (R19)", async () => {
    const mount = mountToolbar();
    const controls = toolbarControls(mustElement(mount.element));
    controls.merge.fire("click");
    await delay(0);
    mount.callServerTool.mockRejectedValueOnce(new Error("request timed out"));
    controls.merge.fire("click");
    await delay(0);
    expect(controls.status.textContent).toContain("合入结果待核实");
    expect(controls.status.textContent).toContain("HEAD");
    expect(controls.status.textContent).toContain("git status");
    expect(controls.status.textContent).toContain("切勿自动重试或强制回滚");
    expect(mount.showToast).toHaveBeenCalledWith(expect.stringContaining("待核实"), "error");
    expect(controls.merge.disabled).toBe(false);
    expect(controls.merge.textContent).toBe("合入主工作区");

    // Real host-transport resolved error shape on Sidecar browser timeout (`isError` + `TEAM_UNAVAILABLE`).
    const sidecarTimeout = mountToolbar({
      mergeResult: {
        isError: true,
        structuredContent: {
          error: { code: "TEAM_UNAVAILABLE", message: "The Sidecar request timed out.", details: { timed_out: true } },
        },
      },
    });
    const stControls = toolbarControls(mustElement(sidecarTimeout.element));
    stControls.merge.fire("click");
    await delay(0);
    stControls.merge.fire("click");
    await delay(0);
    expect(stControls.status.textContent).toContain("合入结果待核实");
    expect(stControls.status.textContent).toContain("HEAD");
    expect(stControls.status.textContent).toContain("git status");
    expect(stControls.status.textContent).toContain("MERGE_HEAD");
    expect(stControls.status.textContent).toContain("切勿自动重试或强制回滚");
    expect(sidecarTimeout.showToast).toHaveBeenCalledWith(expect.stringContaining("合入结果待核实"), "error");

    // Real forwarded runtime-control resolved error shape (`isError` + `TEAM_CONFLICT` + `outcome: "uncertain"`).
    const forwardedTimeout = mountToolbar({
      mergeResult: {
        isError: true,
        structuredContent: {
          error: {
            code: "TEAM_CONFLICT",
            message: "合入请求已转发至运行时，但等待响应超时或连接中断，合入结果待核实。",
            details: { outcome: "uncertain", timed_out: true, forwarded: true, no_auto_retry: true, no_force_rollback: true },
          },
        },
      },
    });
    const ftControls = toolbarControls(mustElement(forwardedTimeout.element));
    ftControls.merge.fire("click");
    await delay(0);
    ftControls.merge.fire("click");
    await delay(0);
    expect(ftControls.status.textContent).toContain("合入结果待核实");
    expect(ftControls.status.textContent).toContain("HEAD");
    expect(ftControls.status.textContent).toContain("git status");
    expect(ftControls.status.textContent).toContain("MERGE_HEAD");
    expect(ftControls.status.textContent).toContain("切勿自动重试或强制回滚");
    expect(forwardedTimeout.showToast).toHaveBeenCalledWith(expect.stringContaining("合入结果待核实"), "error");

    // Rejected TimeoutError (message without "timeout") and rejected uncertain details object.
    const timeoutNamedMount = mountToolbar();
    const tnControls = toolbarControls(mustElement(timeoutNamedMount.element));
    tnControls.merge.fire("click");
    await delay(0);
    const timeoutErr = new Error("aborted");
    timeoutErr.name = "TimeoutError";
    timeoutNamedMount.callServerTool.mockRejectedValueOnce(timeoutErr);
    tnControls.merge.fire("click");
    await delay(0);
    expect(tnControls.status.textContent).toContain("合入结果待核实");
    expect(tnControls.status.textContent).toContain("切勿自动重试或强制回滚");

    const rejectedUncertainMount = mountToolbar();
    const ruControls = toolbarControls(mustElement(rejectedUncertainMount.element));
    ruControls.merge.fire("click");
    await delay(0);
    rejectedUncertainMount.callServerTool.mockRejectedValueOnce({
      message: "合入结果状态未知",
      details: { outcome: "uncertain" },
    });
    ruControls.merge.fire("click");
    await delay(0);
    expect(ruControls.status.textContent).toBe("合入结果状态未知 请先核实主工作区 HEAD、暂存区与工作区（git status）及合入标记（MERGE_HEAD / SQUASH_MSG），切勿自动重试或强制回滚。");
    expect(rejectedUncertainMount.showToast).toHaveBeenCalledWith(ruControls.status.textContent, "error");
  });

  it("preserves an English legacy verification warning without duplicate guidance", async () => {
    api.setLocale("en");
    try {
      const message = "Merge outcome requires verification. Check HEAD, git status, MERGE_HEAD and SQUASH_MSG; do not auto-retry or force rollback.";
      const mount = mountToolbar({ mergeResult: { structuredContent: { merged: false, error: { message } } } });
      const { merge, status } = toolbarControls(mustElement(mount.element));
      merge.fire("click");
      await delay(0);
      merge.fire("click");
      await delay(0);
      expect(status.textContent).toBe(message);
      expect(mount.showToast).toHaveBeenCalledWith(message, "error");
    } finally {
      api.setLocale("zh-CN");
    }
  });

  it("clears an armed confirmation when a subsequent pre-check rejects and re-checks on next merge click (R19 P2-2)", async () => {
    const mount = mountToolbar();
    const { check, merge, status } = toolbarControls(mustElement(mount.element));
    // First pre-check arms the merge.
    merge.fire("click");
    await delay(0);
    expect(merge.textContent).toBe("再次点击确认合入");

    // A second pre-check rejects with a network error: old arming must be cleared and status must report pre-check failure.
    mount.callServerTool.mockRejectedValueOnce(new Error("network reset"));
    check.fire("click");
    await delay(0);
    expect(merge.textContent).toBe("合入主工作区");
    expect(status.textContent).toBe("冲突预检失败。");
    expect(status.textContent).not.toContain("任务或策略已变更");

    // Next merge click must only run a pre-check, never submit the stale confirmation.
    const callsBefore = callsOf(mount.callServerTool).length;
    merge.fire("click");
    await delay(0);
    const nextCalls = callsOf(mount.callServerTool).slice(callsBefore);
    expect(nextCalls).toHaveLength(1);
    expect(nextCalls[0]![0]).toBe("team_ui_worktree_check");
  });

  it("discards an out-of-order pre-check reply and never arms from it", async () => {
    const gate = deferred();
    const mount = mountToolbar();
    const { check, merge, strategy, status } = toolbarControls(mustElement(mount.element));
    mount.callServerTool.mockImplementationOnce(() => gate.promise);
    check.fire("click");
    check.fire("click");
    expect(callsOf(mount.callServerTool)).toHaveLength(1);
    expect(check.disabled).toBe(true);
    strategy.value = "merge";
    strategy.fire("change");
    gate.resolve({ structuredContent: { can_merge: true } });
    await delay(0);
    expect(check.disabled).toBe(false);
    expect(merge.textContent).toBe("合入主工作区");
    expect(status.textContent).toContain("已切换合入策略");
    expect(callsOf(mount.callServerTool)).toHaveLength(1);
  });

  it("reuses one toolbar per task across drawer repaints while keeping the strategy", () => {
    const mount = mountToolbar();
    const first = mustElement(api.createManualWorktreeControls(mount.ctx, mount.task));
    toolbarControls(first).strategy.value = "merge";
    const second = api.createManualWorktreeControls(mount.ctx, mount.task);
    expect(second).toBe(first);
    expect(toolbarControls(second as Control).strategy.value).toBe("merge");
    mount.state.boardId = "board-2";
    const third = api.createManualWorktreeControls(mount.ctx, mount.task);
    expect(third).not.toBe(first);
    expect((third as Control).dataset.worktreeKey).toBe("board-2:task-1");
    mount.task.owner = "ext:mallory";
    mount.state.snapshot.nodes[0] = { id: "ext:mallory", label: "Mallory", kind: "external", task_ids: ["task-1"] };
    const fourth = api.createManualWorktreeControls(mount.ctx, mount.task);
    expect(fourth).not.toBe(third);
    expect((fourth as Control).dataset.worktreeKey).toBe("board-2:task-1");
  });

  it("does nothing after teardown, preference loss or a board switch", async () => {
    const mutations: Array<{ name: string; mutate: (mount: ReturnType<typeof mountToolbar>) => void }> = [
      { name: "another board opened", mutate: (mount) => { mount.state.boardId = "board-2"; } },
      { name: "preference switched off", mutate: (mount) => { mount.state.showManualWorktreeMerge = false; } },
      { name: "page destroyed", mutate: (mount) => { mount.state.destroyed = true; } },
      { name: "task left the current board snapshot", mutate: (mount) => { mount.tasks.splice(0, mount.tasks.length); } },
    ];
    for (const mutation of mutations) {
      const mount = mountToolbar();
      const { merge, check } = toolbarControls(mustElement(mount.element));
      merge.fire("click");
      await delay(0);
      const before = callsOf(mount.callServerTool).length;
      mutation.mutate(mount);
      merge.fire("click");
      check.fire("click");
      await delay(0);
      expect(callsOf(mount.callServerTool), mutation.name).toHaveLength(before);
    }
  });

  it("stays usable from a member panel whose unrelated selection differs from the task", async () => {
    // The toolbar is also mounted from memberActions for an associated task, where
    // state.selectedTaskId still points at the currently open detail pane instead.
    const mount = mountToolbar();
    const { merge } = toolbarControls(mustElement(mount.element));
    mount.state.selectedTaskId = "task-2";
    merge.fire("click");
    await delay(0);
    merge.fire("click");
    await delay(0);
    const calls = callsOf(mount.callServerTool);
    expect(calls).toHaveLength(2);
    expect(calls[0]![1].task_id).toBe("task-1");
    expect(calls[1]![1].task_id).toBe("task-1");
    expect(calls[1]![1].member_id).toBe("ext:alice");
  });

  it("blocks a second pre-check while the first request is still pending", async () => {
    const gate = deferred();
    const mount = mountToolbar();
    const { check, status } = toolbarControls(mustElement(mount.element));
    mount.callServerTool.mockImplementationOnce(() => gate.promise);
    check.fire("click");
    check.fire("click");
    expect(callsOf(mount.callServerTool)).toHaveLength(1);
    expect(check.disabled).toBe(true);
    gate.resolve({ structuredContent: { can_merge: true, confirmation_id: "confirm-pending", confirmation_expires_at: new Date(Date.now() + 120_000).toISOString() } });
    await delay(0);
    expect(check.disabled).toBe(false);
    expect(status.textContent).toBe("无冲突，可安全合入。 · 预检已绑定，再次点击合入主工作区（确认一次性有效）。");
  });

  it("ships the opt-in switch and the verbatim description in the shell without running Git operations", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../ui/task-board.html"), "utf8");
    expect(html).toContain('<input type="checkbox" id="show-manual-worktree-merge" aria-describedby="show-manual-worktree-merge-description">');
    expect(html).toContain('id="show-manual-worktree-merge-description"');
    expect(html).toContain("显示手动 Worktree 合入控件");
    expect(html).toContain("默认隐藏，合入需要明确确认；开启后仅在详情页显示「冲突预检」与「合入主工作区」操作栏，开关本身不执行 Git 操作。");
    expect(html).not.toContain("自动验收并合入");
    // Toggling the opt-in preference only controls toolbar visibility and never invokes Git/server tools.
    const storage = memoryStorage();
    expect(api.writeManualWorktreePreference(true, storage)).toBe(true);
    const mounted = mountToolbar({ pref: true });
    expect(mounted.element).not.toBeNull();
    expect(callsOf(mounted.callServerTool)).toHaveLength(0);
    expect(api.writeManualWorktreePreference(false, storage)).toBe(true);
    const hidden = mountToolbar({ pref: false });
    expect(hidden.element).toBeNull();
    expect(callsOf(hidden.callServerTool)).toHaveLength(0);
  });
});

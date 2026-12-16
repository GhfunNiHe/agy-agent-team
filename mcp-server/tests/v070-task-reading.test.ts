import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createDiffCache, diffCacheKey, diffResponseMatches, diffSourceMatches } from "../ui/detail-refresh.js";
import { verifyStatus } from "../ui/review-sections.js";

const task = { id: "A", revision: 2, subject: "审阅任务", owner: "ext:worker", status: "blocked",
  write_scopes: ["src"], blocked_by: [], ready: false, has_overlap: false };
const scope = { workspaceRoot: "/a", boardId: "board", generation: 9 };
const file = "src/app.ts";
const echo = { task_id: task.id, revision: task.revision, file_path: file,
  patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new" };
const wire = (structuredContent: unknown) => ({ structuredContent });

describe("task reading identity", () => {
  it("isolates files, fallbacks, revisions and session identities without changing legacy summary keys", () => {
    expect(diffCacheKey(task)).toBe("A@2");
    const keys = [diffCacheKey(task, false, scope), diffCacheKey(task, false, scope, file),
      diffCacheKey(task, true, scope, file), diffCacheKey(task, false, scope, file.toUpperCase()),
      diffCacheKey({ ...task, revision: 3 }, false, scope, file),
      diffCacheKey({ ...task, id: "B" }, false, scope, file),
      diffCacheKey(task, false, { ...scope, boardId: "other" }, file),
      diffCacheKey(task, false, { ...scope, workspaceRoot: "/b" }, file),
      diffCacheKey(task, false, { ...scope, generation: 10 }, file)];
    expect(new Set(keys).size).toBe(keys.length);
    expect(diffResponseMatches(task, {})).toBe(true);
    expect(diffResponseMatches(task, echo)).toBe(false);
    expect(diffResponseMatches(task, echo, file)).toBe(true);
    for (const invalid of [{}, { file_path: file }, { ...echo, task_id: "B" }, { ...echo, revision: 3 },
      { ...echo, file_path: file.toUpperCase() }]) expect(diffResponseMatches(task, invalid, file)).toBe(false);
    expect(verifyStatus({ accepted: true, verify_cmd: "test" })).toBe("暂无验证结果");
    expect(verifyStatus({ verify_summary: "失效的摘要", verify_failures: 2 })).toBe("连续失败 2 次");
  });

  it("does not cache errors or an invalidated response", async () => {
    const cache = createDiffCache();
    const key = diffCacheKey(task, false, scope, file);
    await expect(cache.load(key, () => true, async () => { throw new Error("not available"); })).rejects.toThrow("not available");
    let active = true;
    const reply = cache.load(key, () => active, async () => echo);
    active = false;
    await expect(reply).resolves.toBeNull();
    expect(cache.get(key)).toBeUndefined();
  });
});

// The drawer owns request identity, tabs and drafts. Capture its actual Diff callbacks;
// the file renderer itself is exercised separately by the Diff reader tests.
interface DiffOptions {
  compact: boolean;
  openFile?: (path: string) => void;
  onSelectFile(path: string): void;
  loadFile(path: string): Promise<unknown>;
  requestKey: string;
  isRequestCurrent(key: string): boolean;
}
class Control {
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  children: Control[] = [];
  className = "";
  value = "";
  hidden = false;
  textContent = "";
  parent?: Control;
  get parentElement() { return this.parent; }
  constructor(readonly tag = "div") {}
  get childElementCount() { return this.children.length; }
  get text(): string { return this.textContent + this.children.map(c => c.text).join(""); }
  readonly classList = {
    contains: (name: string) => this.className.split(" ").includes(name),
    add: (...names: string[]) => { this.className += " " + names.join(" "); },
    toggle: (name: string, enabled: boolean) => {
      this.className = this.className.split(" ").filter(c => c !== name).join(" ");
      if (enabled) this.classList.add(name);
    },
  };
  contains(node: unknown): boolean { return node === this || this.children.some(c => c.contains(node)); }
  append(...items: Control[]) { for (const item of items) { item.parent = this; this.children.push(item); } }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this);
    this.parent = undefined;
  }
  replaceChildren(...items: Control[]) { this.textContent = ""; this.children = []; this.append(...items); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  getAttribute(name: string) { return name === "data-draft-key" ? this.dataset.draftKey : this.attrs.get(name); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  addEventListener(name: string, cb: () => void) { this.listeners.set(name, cb); }
  click() { this.listeners.get("click")!(); }
  focus() {}
  querySelectorAll(sel: string): Control[] {
    return this.children.flatMap(child => [
      ...(sel === "[data-draft-key]" && child.dataset.draftKey ? [child] : []),
      ...(child.tag === sel || (sel.startsWith(".") && child.classList.contains(sel.slice(1))) ? [child] : []),
      ...child.querySelectorAll(sel),
    ]);
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0]; }
  one(sel: string) { return this.querySelectorAll(sel)[0]!; }
}

let script: Script;
beforeAll(async () => {
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, "../ui/drawer-view.ts")], bundle: true, write: false,
    platform: "browser", target: "es2022", format: "iife", globalName: "Drawer",
    plugins: [{ name: "capture-diff-options", setup(bundle) {
      bundle.onResolve({ filter: /diff-view[.]js$/ }, () => ({ path: "capture", namespace: "test" }));
      bundle.onLoad({ filter: /.*/, namespace: "test" }, () => ({
        resolveDir: resolve(import.meta.dirname, "../ui"),
        contents: [
          "export const createDiffView = globalThis.capture;",
          'export { diffCoverageNote, diffPatchMatchesFile } from "./diff-view.ts";',
        ].join("\n"),
      }));
    } }],
  });
  script = new Script(result.outputFiles[0]!.text + "\nDrawer.createDrawerView;");
});

function mount() {
  const document = {
    createElement: (tag: string) => new Control(tag), createElementNS: (_ns: string, tag: string) => new Control(tag),
    createTextNode: (text: string) => Object.assign(new Control("text"), { textContent: text }),
    createDocumentFragment: () => new Control("fragment"),
  };
  const options: DiffOptions[] = [];
  const reveal = vi.fn();
  const destroyed = vi.fn();
  const create = script.runInNewContext({ document, HTMLElement: Control, window: {},
    HTMLInputElement: Control, HTMLSelectElement: Control, HTMLTextAreaElement: Control,
    capture: (_payload: unknown, opts: DiffOptions) => {
      options.push(opts); return { element: new Control(), reveal, destroy: destroyed };
    },
  }) as (ctx: unknown, actions: unknown) => { renderDrawer(force?: boolean): void; dispose(): void };
  const state = { token: "token", workspaceRoot: scope.workspaceRoot, boardId: scope.boardId, sessionGeneration: 9, revision: task.revision,
    selectedTaskId: "A", selectedPlan: false, surface: "main", drawerOpen: true, readingExpanded: false,
    selectionVersion: 2, owner: task.owner, lists: {} as Record<string, string[] | number>,
    sidecarBridge: { openDeepLink: vi.fn() },
    snapshot: { nodes: [], plan: { status: "draft", revision: 3, task_count: 2, draft_tasks: [{ subject: "one" }, { subject: "two" }] } },
    availableModelAliases: [{ alias: "model-a" }, { alias: "model-b" }],
  };
  const panel = new Control();
  const call = vi.fn<(name: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>>();
  const showToast = vi.fn();
  const drawer = create({ state, callServerTool: call, showToast,
    findTask: (id: string) => state.selectedPlan ? null : { ...task, ...state.lists, id, owner: state.owner, revision: state.revision },
    elements: { drawerPanel: panel, scrim: new Control(), viewMain: new Control(), drawer: new Control(),
      board: new Control(), app: new Control(), planPill: new Control() },
  }, { setReadingExpanded(expanded: boolean) { state.readingExpanded = expanded; drawer.renderDrawer(); } });
  return { panel, state, call, drawer, options, reveal, showToast, destroyed };
}

describe("live task drawer", () => {
  it("preserves retry inputs and navigates from the compact summary without refetching or mounting a patch early", async () => {
    const { panel, state, call, drawer, options, reveal } = mount();
    call.mockResolvedValue(wire({ description: "# 说明", patch: "private patch", files: [{ path: file }],
      evidence: { output: "# 交付\n" + "原文".repeat(800) + "END", review_output: "**通过**\n\n结论备注",
        review_history: [{ round: 1, text: "> 返工", verdict: "changes_requested" }, { round: 2, text: "**通过**" }],
        verify_summary: "成功\n\n```sh\ncheck\n```" } }));
    drawer.renderDrawer();
    await setImmediate();
    expect(options.map(opt => opt.compact)).toEqual([true]);
    expect(panel.text).not.toContain("private patch");
    expect(panel.one(".task-description").one("h1").text).toBe("说明");
    const [preview, full] = panel.querySelectorAll(".task-output");
    expect(preview!.text).not.toContain("END");
    expect(full!.text).toContain("END");
    expect(panel.one(".task-verdict").text).toBe("通过");
    expect(panel.one(".task-history").text).toContain("结论备注");
    expect(panel.querySelectorAll(".task-round-verdict").map(item => item.text)).toEqual(["返工", "通过"]);
    expect(panel.one(".task-verification").one("pre").text).toContain("check");
    const [model, context] = panel.querySelectorAll("select");
    const hint = panel.one("input");
    model!.value = "model-b"; context!.value = "fork"; hint.value = "draft";
    panel.one(".task-read-all").click();
    expect(state.readingExpanded).toBe(true);
    expect(panel.one(".task-tab").attrs.get("aria-selected")).toBe("true");
    expect(options).toHaveLength(1);
    panel.one(".reading-toggle").click();
    options[0]!.onSelectFile(file);
    expect(reveal).toHaveBeenCalledWith(file);
    expect(options.map(opt => opt.compact)).toEqual([true, false]);
    expect(panel.one(".task-documents").hidden).toBe(true);
    expect(panel.one("input")).toBe(hint);
    expect(hint.value).toBe("draft");
    expect(panel.querySelectorAll("select").map(control => control.value)).toEqual(["model-b", "fork"]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![1]).toEqual({ task_id: "A", view_token: "token" });
  });

  it("rereads both Git layers on reopen, not on resize, and never carries an explicit fallback across opens", async () => {
    const { drawer, state, panel, call, options } = mount();
    const summary = { files: [{ path: file }], truncated: true };
    const old = { ...echo, patch: echo.patch.replace("+new", "+old") };
    call.mockResolvedValueOnce(wire({ skipped_unscoped: true })).mockResolvedValueOnce(wire(summary))
      .mockResolvedValueOnce(wire(old)).mockResolvedValueOnce(wire(summary)).mockResolvedValueOnce(wire(echo));
    drawer.renderDrawer(); await setImmediate();
    panel.one(".task-diff-body").one("button").click(); await setImmediate();
    const first = options[0]!;
    await expect(first.loadFile(file)).resolves.toEqual(old);
    first.onSelectFile(file);
    await expect(options[1]!.loadFile(file)).resolves.toEqual(old);
    expect(call).toHaveBeenCalledTimes(3);
    state.drawerOpen = false; drawer.renderDrawer();
    state.drawerOpen = true; drawer.renderDrawer(); await setImmediate();
    expect(first.isRequestCurrent(first.requestKey)).toBe(false);
    await expect(options.at(-1)!.loadFile(file)).resolves.toEqual(echo);
    expect(call.mock.calls.map(([, args]) => [args.include_workspace_fallback, args.file_path])).toEqual([
      [undefined, undefined], [true, undefined], [true, file], [undefined, undefined], [undefined, file],
    ]);
  });

  it.each(["summary", "file"])("binds the normal %s cache to the open, not the revision", async layer => {
    const { drawer, state, panel, call, options } = mount();
    let text = "before";
    call.mockImplementation(async (_, args) => wire(args.file_path
      ? { ...echo, patch: echo.patch.replace("+new", "+" + text) }
      : { description: text, files: [{ path: file }] }));
    for (const expected of ["before", "after"]) {
      state.drawerOpen = true; drawer.renderDrawer(); await setImmediate();
      expect(panel.one(".task-description").text).toBe(expected);
      if (layer === "file") await expect(options.at(-1)!.loadFile(file)).resolves.toMatchObject({ patch: expect.stringContaining("+" + expected) });
      state.drawerOpen = false; drawer.renderDrawer();
      text = "after";
    }
    expect(call).toHaveBeenCalledTimes(layer === "file" ? 4 : 2);
  });

  it.each(["success", "failure"])("discards a late summary %s from a closed mount", async outcome => {
    const { drawer, state, call, panel } = mount();
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve(wire({ description: "stale" })) : reject(Error("offline"));
    })).mockResolvedValueOnce(wire({ description: "current" }));
    drawer.renderDrawer();
    state.drawerOpen = false; drawer.renderDrawer();
    state.drawerOpen = true; drawer.renderDrawer(); await setImmediate();
    finish(); await setImmediate();
    expect(panel.one(".task-description").text).toBe("current");
    expect(panel.text).not.toMatch(/stale|无法读取 Diff/u);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(["workspaceRoot", "boardId", "token", "owner", "sessionGeneration"] as const)("isolates a same-ID mount after a change of %s", async key => {
    const { drawer, state, call, panel, options } = mount();
    call.mockResolvedValue(wire({ files: [{ path: file }] }));
    drawer.renderDrawer(); await setImmediate();
    const first = options[0]!;
    panel.one("input").value = "other binding";
    if (key === "sessionGeneration") state[key]++;
    else state[key] += "-new";
    drawer.renderDrawer(); await setImmediate();
    expect(call).toHaveBeenCalledTimes(2);
    expect(first.isRequestCurrent(first.requestKey)).toBe(false);
    expect(panel.one("input").value).toBe("");
  });

  it("updates capabilities while retaining the mounted document, pending file and both reader modes", async () => {
    const { drawer, panel, call, state, options, destroyed } = mount();
    call.mockResolvedValueOnce(wire({ files: [{ path: file }], description: "# heading" }));
    drawer.renderDrawer(); await setImmediate();
    const heading = panel.one("h1");
    options[0]!.onSelectFile(file);
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(wire(echo)); }));
    const pending = options[1]!.loadFile(file);
    panel.one("input").value = "draft";
    Object.assign(state, { avatarRevision: 2, statusKind: "error" });
    Object.assign(state.snapshot, { runtime_connected: false });
    drawer.renderDrawer(true); await setImmediate();
    expect(panel.querySelector(".retry-model-box")).toBeUndefined();
    state.availableModelAliases.push({ alias: "extra" });
    Object.assign(state.snapshot, { runtime_connected: true });
    drawer.renderDrawer(); await setImmediate();
    expect(panel.one("input").value).toBe("draft");
    expect(panel.one("select").text).toContain("extra");
    expect(panel.one("h1")).toBe(heading);
    expect(options).toHaveLength(2);
    expect(destroyed).not.toHaveBeenCalled();
    finish(); await expect(pending).resolves.toEqual(echo);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(["write_scopes", "blocked_by"] as const)("keeps a compatible %s crop but invalidates a conflicting preview", async field => {
    const { drawer, call, options, state, panel, destroyed } = mount();
    const all = Array.from({ length: 33 }, (_, i) => "row-" + i);
    call.mockResolvedValue(wire({ files: [{ path: file }], description: "# heading" }));
    state.lists = { [field]: all };
    drawer.renderDrawer(); await setImmediate();
    const heading = panel.one("h1");
    options[0]!.onSelectFile(file);
    for (const n of [8, 2, 33]) {
      state.lists = { [field]: all.slice(0, n), [field + "_total"]: all.length };
      drawer.renderDrawer(); await setImmediate();
      expect(panel.one("h1")).toBe(heading);
      expect(panel.text).toContain("row-32");
    }
    expect(call).toHaveBeenCalledTimes(1);
    expect(destroyed).not.toHaveBeenCalled();
    state.lists = { [field]: ["changed", ...all.slice(1)] };
    drawer.renderDrawer(); await setImmediate();
    expect(call).toHaveBeenCalledTimes(2);
    expect(destroyed).toHaveBeenCalledTimes(2);
    expect(panel.one("h1")).not.toBe(heading);
  });

  it("retains pages on auxiliary refresh, not after a changed plan or a new session", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    call.mockImplementation(async (_, args) => {
      const { offset } = args.plan_detail as { offset: number };
      return wire({ revision: 3, offset, total: 2, draft_tasks: [{ description: "page " + offset }] });
    });
    drawer.renderDrawer(); await setImmediate();
    panel.one(".plan-intro").one("button").click(); await setImmediate();
    const last = panel.querySelectorAll(".plan-task-description")[1]!;
    Object.assign(state, { avatarRevision: 8, statusKind: "error", availableModelAliases: [] });
    drawer.renderDrawer(true); await setImmediate();
    expect(panel.querySelectorAll(".plan-task-description")[1]).toBe(last);
    expect(call).toHaveBeenCalledTimes(2);
    state.snapshot.plan.draft_tasks[0]!.subject = "changed"; drawer.renderDrawer(); await setImmediate();
    expect(panel.text).toContain("changed");
    expect(panel.text).not.toContain("page 1");
    state.sessionGeneration++; drawer.renderDrawer(); await setImmediate();
    expect(call.mock.calls.map(([, a]) => a.plan_detail)).toEqual([0, 1, 0, 0].map(offset => ({ revision: 3, offset })));
  });

  it.each(["success", "rejection"])("disposes both readers once and ignores a late file %s", async outcome => {
    const { drawer, state, call, panel, options, destroyed } = mount();
    call.mockResolvedValue(wire({ files: [{ path: file }] }));
    drawer.renderDrawer(); await setImmediate();
    options[0]!.onSelectFile(file);
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success" ? resolve(wire(echo)) : reject(Error("offline"));
    }));
    const view = options[1]!;
    const pending = view.loadFile(file);
    drawer.dispose(); drawer.dispose(); state.revision++; drawer.renderDrawer(true);
    finish(); await expect(pending).resolves.toBeNull();
    expect(view.isRequestCurrent(view.requestKey)).toBe(false);
    expect(destroyed).toHaveBeenCalledTimes(2);
    expect(panel.childElementCount).toBe(0);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "rejection"])("drops a late file %s after A → B → A, even at the same revision", async result => {
    const { drawer, state, call, options } = mount();
    call.mockResolvedValue(wire({ files: [{ path: file }], truncated: true }));
    drawer.renderDrawer();
    await setImmediate();
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => result === "success" ? resolve(wire({ ...echo, patch: "stale" })) : reject(new Error("late"));
    }));
    const first = options[0]!;
    const pending = first.loadFile(file);
    expect(call.mock.calls[1]![1]).toEqual({ task_id: "A", view_token: "token", file_path: file });
    for (const id of ["B", "A"]) { state.selectedTaskId = id; drawer.renderDrawer(); await setImmediate(); }
    expect(first.isRequestCurrent(first.requestKey)).toBe(false);
    const last = options.at(-1)!;
    const fresh = { ...echo, patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+fresh" };
    call.mockResolvedValueOnce(wire(fresh));
    await expect(last.loadFile(file)).resolves.toEqual(fresh);
    finish();
    await expect(pending).resolves.toBeNull();
    await expect(last.loadFile(file)).resolves.toEqual(fresh);
    expect(call.mock.calls.map(([, args]) => [args.task_id, args.file_path])).toEqual([
      ["A", undefined], ["A", file], ["B", undefined], ["A", undefined], ["A", file],
    ]);
  });

  it("keeps the explicit workspace fallback on the file request and refuses mismatched paths", async () => {
    const { drawer, panel, call, options, state } = mount();
    call.mockResolvedValueOnce(wire({ skipped_unscoped: true })).mockResolvedValueOnce(wire({ files: [{ path: file }] }))
      .mockResolvedValueOnce(wire({ ...echo, file_path: "another.ts" })).mockResolvedValueOnce(wire(echo));
    drawer.renderDrawer(); await setImmediate();
    panel.one(".task-diff-body").one("button").click(); await setImmediate();
    await expect(options[0]!.loadFile(file)).rejects.toThrow("invalid diff response");
    await expect(options[0]!.loadFile(file)).resolves.toEqual(echo);
    expect(call.mock.calls[3]![1]).toEqual({ view_token: "token", task_id: "A", file_path: file, include_workspace_fallback: true });
    state.revision++;
    call.mockResolvedValueOnce(wire({ files: [] }));
    drawer.renderDrawer(); await setImmediate();
    expect(call.mock.calls[4]![1]).toEqual({ view_token: "token", task_id: "A" });
  });

  it.each([
    [{ worktree: true, worktree_path: "/wt/one" }, { worktree: false }],
    [{ worktree: true, worktree_path: "/wt/one" }, { worktree: true, worktree_path: "/wt/two" }],
    [{ worktree: false }, { worktree: true, worktree_path: "/wt/one" }],
  ])("rejects a source switch without changing task revision, then reloads the summary", async (before, after) => {
    const { drawer, panel, call, options } = mount();
    const overview = { files: [{ path: file }], truncated: true };
    const changed = { ...echo, ...after, patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+from new root" };
    call.mockResolvedValueOnce(wire({ ...overview, ...before })).mockResolvedValueOnce(wire(changed))
      .mockResolvedValueOnce(wire({ ...overview, ...after })).mockResolvedValueOnce(wire(changed));
    drawer.renderDrawer(); await setImmediate();
    const old = options[0]!;
    await expect(old.loadFile(file)).rejects.toThrow("diff source changed");
    expect(panel.text).not.toContain("from new root");
    panel.one(".task-diff-reload").click(); await setImmediate();
    expect(old.isRequestCurrent(old.requestKey)).toBe(false);
    expect(call.mock.calls[2]![1]).toEqual({ task_id: "A", view_token: "token" });
    await expect(options[1]!.loadFile(file)).resolves.toEqual(changed);
    expect(call).toHaveBeenCalledTimes(4);
  });

  it.each([undefined, "", "  ", "/wt/[redacted]/repo"])(
    "disables the editor instead of substituting the main workspace for unknown worktree root %s", async root => {
      const { drawer, call, options } = mount();
      call.mockResolvedValue(wire({ worktree: true, worktree_path: root, files: [{ path: file }] }));
      drawer.renderDrawer(); await setImmediate();
      expect(options[0]!.openFile).toBeUndefined();
      options[0]!.onSelectFile(file);
      expect(options[1]!.openFile).toBeUndefined();
    },
  );

  it("keeps deep links for verified independent trees and legacy workspace summaries", async () => {
    const { drawer, state, call, options } = mount();
    call.mockResolvedValueOnce(wire({ worktree: true, worktree_path: "/wt/one", files: [{ path: file }] }))
      .mockResolvedValueOnce(wire({ files: [{ path: file }] }));
    drawer.renderDrawer(); await setImmediate();
    options[0]!.openFile!(file);
    state.selectedTaskId = "B";
    drawer.renderDrawer(); await setImmediate();
    options[1]!.openFile!(file);
    expect(state.sidecarBridge.openDeepLink.mock.calls).toEqual([["file:///wt/one/src/app.ts"], ["file:///a/src/app.ts"]]);
  });

  it.each([{ available: false }, { available: true, partial: true }])(
    "retries an unsuccessful single-file response without caching it (%j)", async flags => {
      const { drawer, options, call } = mount();
      call.mockResolvedValueOnce(wire({ files: [{ path: file }], truncated: true }))
        .mockResolvedValueOnce(wire({ ...echo, ...flags }))
        .mockResolvedValueOnce(wire(echo));
      drawer.renderDrawer(); await setImmediate();
      const load = options[0]!.loadFile;
      await expect(load(file)).rejects.toThrow("invalid diff response");
      await expect(load(file)).resolves.toEqual(echo);
      await expect(load(file)).resolves.toEqual(echo);
      expect(call.mock.calls.filter(([name, args]) => name === "team_ui_task_diff" && args.file_path === file)).toHaveLength(2);
    },
  );

  it("does not cache a patch for another path even when file_path is correct", async () => {
    const { drawer, options, call } = mount();
    const valid = { ...echo, patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new" };
    call.mockResolvedValueOnce(wire({ files: [{ path: file }], truncated: true }))
      .mockResolvedValueOnce(wire({ ...echo, patch: "diff --git a/other.ts b/other.ts\n@@ -1 +1 @@\n-A\n+B" }))
      .mockResolvedValueOnce(wire(valid));
    drawer.renderDrawer(); await setImmediate();
    await expect(options[0]!.loadFile(file)).rejects.toThrow("invalid diff response");
    await expect(options[0]!.loadFile(file)).resolves.toEqual(valid);
    expect(call.mock.calls.filter(([, args]) => args.file_path === file)).toHaveLength(2);
  });

  it("revalidates a cached file against the current summary before reuse", async () => {
    const cache = createDiffCache();
    const key = diffCacheKey(task, false, scope, file);
    const request = vi.fn().mockResolvedValue({ ...echo, worktree: true, worktree_path: "/wt/one" });
    await cache.load(key, () => true, request);
    const validate = (payload: Record<string, unknown>) => {
      if (!diffSourceMatches({ worktree: false }, payload)) throw new Error("diff source changed");
    };
    await expect(cache.load(key, () => true, request, validate)).rejects.toThrow("diff source changed");
    expect(cache.get(key)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(diffSourceMatches({}, { ...echo, worktree: false })).toBe(true);
    expect(diffSourceMatches({ worktree: true, worktree_path: "/wt/one" }, echo)).toBe(false);
    expect(diffSourceMatches({ worktree: false }, echo)).toBe(false);
    expect(diffSourceMatches({ worktree_path: "/wt/one" }, { worktree: false })).toBe(false);
  });

  it("restores the same retry model in the notice, dropdown, and submitted request after a poll", async () => {
    const { drawer, panel, call, state } = mount();
    call.mockResolvedValue(wire({}));
    drawer.renderDrawer(); await setImmediate();
    const model = panel.one("select");
    model.value = "model-b";
    model.listeners.get("change")!();
    panel.one("input").value = "draft";
    state.availableModelAliases.push({ alias: "model-c" });
    drawer.renderDrawer(); await setImmediate();
    const retry = panel.one(".retry-model-box");
    expect(retry.one("select")).not.toBe(model);
    expect(retry.one("select").value).toBe("model-b");
    expect(retry.one(".empty-note").text).toContain("模型 model-b");
    call.mockResolvedValueOnce({ isError: true });
    retry.one("button").click(); await setImmediate();
    expect(call.mock.calls.at(-1)?.slice(0, 2)).toEqual(["team_ui_task_reassign_retry",
      expect.objectContaining({ model_alias: "model-b", hint: "draft" })]);
  });

  it.each(["success", "rejection", "failure"])("ignores a late retry %s after leaving and returning to the task", async mode => {
    const { drawer, state, panel, call, showToast } = mount();
    call.mockResolvedValue(wire({}));
    drawer.renderDrawer(); await setImmediate();
    panel.one("select").value = "model-b";
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => mode === "rejection" ? reject(new Error("late")) : resolve({ isError: mode === "failure" });
    }));
    panel.one(".retry-model-box").one("button").click();
    expect(call.mock.calls[1]![0]).toBe("team_ui_task_reassign_retry");
    for (const id of ["B", "A"]) { state.selectionVersion++; state.selectedTaskId = id; drawer.renderDrawer(); await setImmediate(); }
    const input = panel.one("input");
    input.value = "new draft";
    finish(); await setImmediate();
    expect(showToast).not.toHaveBeenCalled();
    expect(state.drawerOpen).toBe(true);
    expect(panel.one("input")).toBe(input);
    expect(input.value).toBe("new draft");
  });

  it("ignores a late retry after the same token, board, and task are reloaded in another session", async () => {
    const { drawer, state, panel, call, showToast } = mount();
    call.mockResolvedValue(wire({}));
    drawer.renderDrawer(); await setImmediate();
    panel.one("select").value = "model-b";
    panel.one(".retry-model-box").one("button").click();
    expect(call.mock.calls[1]![0]).toBe("team_ui_task_reassign_retry");
    state.sessionGeneration++;
    drawer.renderDrawer(); await setImmediate();
    expect(showToast).not.toHaveBeenCalled();
    expect(state.drawerOpen).toBe(true);
  });

  it("warns instead of claiming an empty worktree or retrying a fixed scope limit", async () => {
    const { drawer, panel, call } = mount();
    call.mockResolvedValue(wire({ worktree: true, available: true, scopes_omitted: true, files: [], patch: "", stat: "" }));
    drawer.renderDrawer(); await setImmediate();
    const diff = panel.one(".task-diff-body");
    expect(diff.text).toContain("未覆盖全部写域");
    expect(diff.text).not.toContain("暂无未提交变更");
    expect(diff.querySelectorAll("button")).toHaveLength(0);
    drawer.renderDrawer(true); await setImmediate();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps the limit visible when retrying a failed probe and removes only the error on success", async () => {
    const { drawer, panel, call } = mount();
    const summary = { available: true, files: [], scopes_omitted: true };
    call.mockResolvedValueOnce(wire({ ...summary, partial: true, message: "读取失败" })).mockResolvedValueOnce(wire(summary));
    drawer.renderDrawer(); await setImmediate();
    const diff = panel.one(".task-diff-body");
    expect(diff.text).toContain("读取失败");
    expect(diff.text).toContain("未覆盖全部写域");
    diff.one("button").click(); await setImmediate();
    expect(call).toHaveBeenCalledTimes(2);
    expect(diff.text).toContain("未覆盖全部写域");
    expect(diff.text).not.toMatch(/读取失败|暂无未提交变更|重试/u);
  });

  it.each([{ partial: true, available: true }, { available: false }])(
    "keeps document evidence and retries incomplete Git summaries (%j)", async flags => {
      const { drawer, panel, call } = mount();
      const command = "node verify.mjs " + "--option ".repeat(100) + "--end";
      const paths = ["a/report.log", "b/proof.md"];
      const payload = { ...flags, files: [], message: "读取失败", description: "## 文档",
        evidence: { verify_cmd: command, artifact_paths: [...paths, paths[0], "../bad"] } };
      call.mockResolvedValueOnce(wire(payload)).mockResolvedValueOnce(wire({ description: "已恢复", files: [] }));
      drawer.renderDrawer(); await setImmediate();
      expect(panel.one(".task-description").text).toBe("文档");
      expect(panel.one(".task-evidence").text).toContain(command);
      expect(panel.querySelectorAll(".artifact-path").map(button => button.text)).toEqual(paths);
      const diff = panel.one(".task-diff-body");
      expect(diff.text).toContain("读取失败");
      expect(diff.text).not.toContain("暂无未提交变更");
      diff.one("button").click(); await setImmediate();
      expect(call).toHaveBeenCalledTimes(2);
      expect(panel.one(".task-description").text).toBe("已恢复");
      expect(diff.text).toContain("暂无未提交变更");
    },
  );

  it.each([0, 32, 33, 256, 257])("keeps descriptions reachable with %i plan tasks", async total => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: total, draft_truncated: total > 256,
      draft_tasks: Array.from({ length: Math.min(total, 256) }, (_, i) => ({ subject: `Preview ${i}` })) });
    call.mockImplementation(async (_, args) => {
      const { offset } = args.plan_detail as { offset: number };
      return wire({ revision: 3, total, offset, draft_tasks: Array.from({ length: Math.min(32, total - offset) },
        (_, i) => ({ description: `**Body ${offset + i}**` })) });
    });
    drawer.renderDrawer(); await setImmediate();
    const buttons = () => panel.querySelectorAll("button").filter(b => b.text.includes("读取"));
    for (let offset = 32; offset < total; offset += 32) {
      expect(buttons()).toHaveLength(1);
      buttons()[0]!.click(); await setImmediate();
    }
    expect(buttons()).toHaveLength(0);
    expect(call.mock.calls.map(([, args]) => args.plan_detail)).toEqual(
      Array.from({ length: Math.ceil(total / 32) }, (_, i) => ({ revision: 3, offset: 32 * i })));
    expect(panel.querySelectorAll("li")).toHaveLength(Math.min(total, 256));
    expect(panel.querySelectorAll(".plan-task-description").map(node => node.one("strong").text))
      .toEqual(Array.from({ length: total }, (_, i) => `Body ${i}`));
    expect(panel.text).toContain("请返回 Lead");
    if (total > 256) {
      expect(panel.text).toContain("第 257 项说明");
      expect(panel.text).toContain("预览已省略");
    }
  });

  it("uses the actual page length when a byte-limited page straddles the preview cap", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: 257, draft_truncated: true,
      draft_tasks: Array.from({ length: 256 }, (_, i) => ({ subject: `Preview ${i}` })) });
    call.mockImplementation(async (_, args) => {
      const { offset } = args.plan_detail as { offset: number };
      return wire({ revision: 3, total: 257, offset, draft_tasks: Array.from({ length: offset === 0 ? 8 : Math.min(32, 257 - offset) },
        (_, i) => ({ description: offset + i === 256 ? "**Last**" : "" })) });
    });
    drawer.renderDrawer(); await setImmediate();
    for (const offset of [8, 40, 72, 104, 136, 168, 200, 232]) {
      panel.one(".plan-intro").one("button").click(); await setImmediate();
      expect(call.mock.calls.at(-1)![1].plan_detail).toEqual({ revision: 3, offset });
    }
    expect(panel.querySelectorAll(".plan-task-description")).toHaveLength(1);
    expect(panel.one(".plan-task-description").one("strong").text).toBe("Last");
    expect(panel.querySelectorAll("button").some(b => b.text.includes("读取"))).toBe(false);
    expect(call).toHaveBeenCalledTimes(9);
  });

  it("does not fetch an empty preview or a fully supplied empty description", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    for (const draft_tasks of [undefined, [], [{ subject: "present", description: "" }]]) {
      Object.assign(state.snapshot.plan, { task_count: 1, draft_tasks });
      drawer.renderDrawer(); await setImmediate();
      expect(panel.text).toContain("请返回 Lead");
      expect(panel.querySelector(".plan-task-description")).toBeUndefined();
    }
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])("rejects a delayed overflow %s after a revision change", async outcome => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: 257, draft_truncated: true, description: "legacy",
      draft_tasks: Array.from({ length: 256 }, (_, i) => ({ subject: `Preview ${i}`, description: "inline" })) });
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success"
        ? resolve(wire({ revision: 3, total: 257, offset: 256, draft_tasks: [{ description: "stale" }] }))
        : reject(Error("late"));
    }));
    drawer.renderDrawer(); await setImmediate();
    expect(call).not.toHaveBeenCalled();
    const more = panel.querySelectorAll("button").find(b => b.text.includes("读取"));
    expect(more).toBeDefined();
    more!.click();
    expect(call.mock.calls[0]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 256 } });
    Object.assign(state.snapshot.plan, { revision: 4, task_count: 1, draft_truncated: false,
      draft_tasks: [{ subject: "replacement", description: "fresh" }] });
    drawer.renderDrawer(); finish(); await setImmediate();
    expect(panel.text).toContain("fresh");
    expect(panel.text).not.toMatch(/stale|无法读取|重试|inline/u);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("pages draft Markdown in order, not into a later revision", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    call.mockResolvedValueOnce(wire({ revision: 3, offset: 0, total: 2, description: "## 计划", draft_tasks: [{ description: "**首项**" }] }));
    drawer.renderDrawer(); await setImmediate();
    expect(panel.one(".plan-description").one("h2").text).toBe("计划");
    expect(panel.one(".plan-task-description").one("strong").text).toBe("首项");
    let finish!: () => void;
    call.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(wire({ revision: 3, offset: 1, total: 2, draft_tasks: [{ description: "旧内容" }] }));
    }));
    panel.one(".plan-intro").one("button").click();
    expect(call.mock.calls[1]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 1 } });
    state.snapshot.plan.revision++;
    call.mockResolvedValueOnce(wire({ revision: 4, offset: 0, total: 2, draft_tasks: [{ description: "一" }, { description: "二" }] }));
    drawer.renderDrawer(); await setImmediate();
    finish(); await setImmediate();
    expect(panel.querySelectorAll(".plan-task-description").map(item => item.text)).toEqual(["一", "二"]);
    expect(panel.text).not.toContain("旧内容");
  });
});

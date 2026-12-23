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

/** One complete plan-detail task. Optional fields are explicit null, never omitted. */
const planRow = (index: number, patch: Record<string, unknown> = {}) => ({
  key: "k" + index, subject: "Task " + index, description: "**Body " + index + "**",
  blocked_by: [] as string[], write_scopes: [] as string[], verify_cmd: null as string | null,
  verify_timeout_seconds: null as number | null, review_model: null as string | null,
  max_review_rounds: null as number | null, task_id: null as string | null, ...patch,
});
const planWire = (revision: number, offset: number, total: number, rows: unknown[], next: number | null, extra: Record<string, unknown> = {}) =>
  wire({ revision, offset, total, next_offset: next, draft_tasks: rows, ...extra });
const flush = async (times = 3) => { for (let i = 0; i < times; i += 1) await setImmediate(); };
const completePlan = (total: number, revision = 3, pageSize = 32, description?: string) =>
  async (_name: string, args: Record<string, unknown>) => {
    const { offset } = args.plan_detail as { offset: number };
    const rows = Array.from({ length: Math.min(pageSize, total - offset) }, (_, i) => planRow(offset + i));
    const next = offset + rows.length < total ? offset + rows.length : null;
    return planWire(revision, offset, total, rows, next, offset === 0 && description !== undefined ? { description } : {});
  };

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
  hideTitle?: boolean;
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
  disabled = false;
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
  const state = { token: "token" as string | null, workspaceRoot: scope.workspaceRoot, boardId: scope.boardId, sessionGeneration: 9, revision: task.revision,
    selectedTaskId: "A", selectedPlan: false, surface: "main", drawerOpen: true, readingExpanded: false,
    selectionVersion: 2, owner: task.owner, lists: {} as Record<string, string[] | number>,
    reviewEligibility: undefined as string | undefined, reviewSource: undefined as string | undefined,
    snapshot: { board_id: scope.boardId, nodes: [],
      plan: { status: "draft", revision: 3, task_count: 2, draft_tasks: [{ subject: "one" }, { subject: "two" }] } },
    availableModelAliases: [{ alias: "model-a" }, { alias: "model-b" }],
  };
  const panel = new Control();
  const call = vi.fn<(name: string, args: Record<string, unknown>, opts: unknown) => Promise<unknown>>();
  const showToast = vi.fn();
  const poll = vi.fn(async () => {});
  const openLink = vi.fn().mockResolvedValue({});
  const app = { getHostCapabilities: () => ({ openLinks: {} }), openLink };
  const drawer = create({ state, app, callServerTool: call, showToast,
    findTask: (id: string) => state.selectedPlan ? null : { ...task, ...state.lists, id, owner: state.owner, revision: state.revision,
      review_eligibility: state.reviewEligibility, review_source: state.reviewSource },
    elements: { drawerPanel: panel, scrim: new Control(), viewMain: new Control(), drawer: new Control(),
      board: new Control(), app: new Control(), planPill: new Control() },
  }, { runPoll: poll, setReadingExpanded(expanded: boolean) { state.readingExpanded = expanded; drawer.renderDrawer(); } });
  return { panel, state, call, drawer, options, reveal, showToast, destroyed, poll, openLink };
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
      expect(options[1]!.hideTitle).toBe(true);
      expect(options[1]!.openFile).toBeUndefined();
    },
  );

  it("keeps deep links for verified independent trees and legacy workspace summaries", async () => {
    const { drawer, state, call, options, openLink } = mount();
    call.mockResolvedValueOnce(wire({ worktree: true, worktree_path: "/wt/one", files: [{ path: file }] }))
      .mockResolvedValueOnce(wire({ files: [{ path: file }] }));
    drawer.renderDrawer(); await setImmediate();
    expect(options[0]!.hideTitle).toBe(true);
    options[0]!.openFile!(file);
    state.selectedTaskId = "B";
    drawer.renderDrawer(); await setImmediate();
    options[1]!.openFile!(file);
    expect(openLink.mock.calls).toEqual([[{ url: "file:///wt/one/src/app.ts" }], [{ url: "file:///a/src/app.ts" }]]);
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

  it.each([1, 32, 33, 256, 257])("auto-loads every complete plan page in order for %i tasks and only then enables approval", async total => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: total, draft_truncated: total > 256 });
    call.mockImplementation(completePlan(total));
    drawer.renderDrawer(); await flush();
    expect(call.mock.calls.map(([, args]) => args.plan_detail)).toEqual(
      Array.from({ length: Math.ceil(total / 32) }, (_, i) => ({ revision: 3, offset: 32 * i })));
    expect(call.mock.calls.every(([name]) => name === "team_ui_get_snapshot")).toBe(true);
    expect(panel.querySelectorAll("li")).toHaveLength(total);
    expect(panel.querySelectorAll(".plan-task-description").map(node => node.one("strong").text))
      .toEqual(Array.from({ length: total }, (_, i) => `Body ${i}`));
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain(`${total} / ${total}`);
    expect(panel.text).not.toContain("请返回 Lead");
  });

  it("serializes plan pages and keeps approval disabled until all fields of all tasks are visible", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 3 });
    const gates: Array<(value: unknown) => void> = [];
    call.mockImplementation(() => new Promise<unknown>(resolve => { gates.push(resolve); }));
    drawer.renderDrawer();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 0 } });
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-draft-tasks").hidden).toBe(true);
    panel.one(".plan-approve").click();
    expect(call).toHaveBeenCalledTimes(1);
    expect(panel.one(".plan-load-status").text).toContain("0 / 3");
    gates[0]!(planWire(3, 0, 3, [planRow(0)], 1));
    await flush();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 1 } });
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("1 / 3");
    expect(panel.querySelectorAll("li")).toHaveLength(1);
    gates[1]!(planWire(3, 1, 3, [planRow(1)], 2));
    await flush();
    expect(call).toHaveBeenCalledTimes(3);
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    gates[2]!(planWire(3, 2, 3, [planRow(2)], null));
    await flush();
    expect(call).toHaveBeenCalledTimes(3);
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.querySelectorAll("li")).toHaveLength(3);
  });

  it("shows complete task details (explicit nulls, dependency, scopes, verification, review settings) instead of the preview", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2,
      draft_tasks: [{ subject: "preview must not be read as detail", write_scopes: ["preview"] }] });
    call.mockResolvedValueOnce(planWire(3, 0, 2, [
      planRow(0, { key: "setup", subject: "Scaffold", description: "**prepare** the workspace",
        blocked_by: ["root"], write_scopes: ["src/ui", "mcp-server/ui"], verify_cmd: "node --test", verify_timeout_seconds: 45,
        review_model: "a6api/reviewer", max_review_rounds: 2, task_id: "old-task" }),
      planRow(1, { key: "wire", subject: "Wire", description: "" }),
    ], null));
    drawer.renderDrawer(); await flush();
    const text = panel.text;
    for (const expected of ["setup · Scaffold", "prepare", "root", "src/ui", "mcp-server/ui", "node --test", "45 秒",
      "a6api/reviewer", "最多 2 轮", "old-task", "依赖：无", "未声明写域。", "验证：未设置验证命令",
      "模型：未设置（不自动审阅）", "审阅轮数：默认", "暂无说明。"]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain("preview must not be read as detail");
    expect(panel.one(".plan-approve").disabled).toBe(false);
  });

  it.each([
    ["key", { key: undefined }],
    ["subject", { subject: undefined }],
    ["description", { description: undefined }],
    ["blocked_by", { blocked_by: undefined }],
    ["write_scopes", { write_scopes: null }],
    ["verify_cmd", { verify_cmd: undefined }],
    ["verify_timeout_seconds", { verify_timeout_seconds: undefined }],
    ["review_model", { review_model: 7 }],
    ["max_review_rounds", { max_review_rounds: -1 }],
    ["task_id", { task_id: undefined }],
  ] as const)("blocks approval on a field gap (%s) even when the page carries every remaining task", async (field, patch) => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockResolvedValueOnce(planWire(3, 0, 2, [planRow(0), planRow(1, patch)], null));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.text).toContain("字段缺失");
    expect(panel.one(".plan-load-status").text).toContain(field);
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    call.mockImplementation(completePlan(2));
    panel.one(".plan-reload").click(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.querySelectorAll("li")).toHaveLength(2);
  });

  it.each([
    ["offset discontinuity", planWire(3, 1, 2, [planRow(0)], 1)],
    ["total mismatch", planWire(3, 0, 3, [planRow(0)], 1)],
    ["missing revision", wire({ offset: 0, total: 2, draft_tasks: [planRow(0)], next_offset: 1 })],
    ["next_offset gap", planWire(3, 0, 2, [planRow(0)], 2)],
    ["next_offset stall", planWire(3, 0, 2, [planRow(0)], 0)],
    ["premature stop", planWire(3, 0, 2, [planRow(0)], null)],
    ["cursor at the end instead of null", planWire(3, 0, 2, [planRow(0), planRow(1)], 2)],
    ["missing next_offset", wire({ revision: 3, offset: 0, total: 2, draft_tasks: [planRow(0)] })],
    ["empty page", planWire(3, 0, 2, [], null)],
    ["missing tasks array", wire({ revision: 3, offset: 0, total: 2, next_offset: 1 })],
  ] as const)("keeps approval disabled and asks for a reload on %s", async (_label, badPage) => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockResolvedValueOnce(badPage);
    drawer.renderDrawer(); await flush();
    expect(call).toHaveBeenCalledTimes(1);
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-reload").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    expect(panel.one(".plan-load-status").text).toContain("已禁止批准");
  });

  it.each([
    ["revision mismatch", planWire(4, 0, 2, [planRow(0)], 1)],
    ...["TEAM_PLAN_STALE_REVISION", "TEAM_PLAN_ALREADY_DECIDED", "TEAM_PLAN_NOT_FOUND", "TEAM_UI_VIEW_EXPIRED"].map(code =>
      [code, { isError: true, structuredContent: { error: { code } } }] as const),
  ] as const)("blocks both decisions when detail loading reports %s", async (_label, stalePage) => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    call.mockResolvedValueOnce(stalePage);
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-reload").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    expect(panel.one(".plan-load-status").text).toContain("已停止加载并禁止批准");
    panel.one(".plan-approve").click();
    panel.one(".plan-reject").click();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("disables approval on a failed page request, then reloads the whole draft from offset 0", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockRejectedValueOnce(new Error("offline"));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("无法读取第 1 项起的页面");
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    call.mockImplementation(completePlan(2));
    panel.one(".plan-reload").click(); await flush();
    expect(call.mock.calls.map(([, args]) => args.plan_detail)).toEqual([
      { revision: 3, offset: 0 }, { revision: 3, offset: 0 }]);
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.querySelectorAll("li")).toHaveLength(2);
  });

  it("can reject without rendered tasks after the detail service reports a page limit", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    call.mockResolvedValueOnce({ isError: true, structuredContent: { error: { code: "TEAM_PLAN_LIMIT_EXCEEDED" } } });
    call.mockResolvedValueOnce(wire({ status: "rejected", revision: 4, decision: "reject", decision_source: "ui", task_count: 2 }));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-load-status").text).toContain("草案失败");
    expect(panel.one(".plan-draft-tasks").hidden).toBe(true);
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    panel.one(".plan-approve").click();
    expect(call).toHaveBeenCalledTimes(1);
    panel.one(".plan-reject").click(); await flush();
    expect(call.mock.calls[1]?.slice(0, 2)).toEqual(["team_ui_plan_decide", { view_token: "token", expected_revision: 3, decision: "reject" }]);
    expect(panel.one(".plan-decision-note").text).toContain("计划已驳回");
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("stops loading and disables approval when the snapshot revision drifts between pages", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => Promise.resolve(planWire(3, 0, 2, [planRow(0)], 1)));
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    state.snapshot.plan.revision = 4;
    finish(planWire(3, 1, 2, [planRow(1)], null));
    await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    panel.one(".plan-approve").click();
    panel.one(".plan-reject").click();
    expect(call).toHaveBeenCalledTimes(2);
    expect(panel.one(".plan-load-status").text).toContain("计划已变化");
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    call.mockImplementation(completePlan(2, 4));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(call.mock.calls.at(-1)![1]).toEqual({ view_token: "token", plan_detail: { revision: 4, offset: 0 } });
    expect(panel.querySelectorAll("li")).toHaveLength(2);
  });

  it.each(["success", "failure"] as const)("ignores a delayed plan page (%s) after the revision changed", async outcome => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    let finish!: () => void;
    call.mockImplementationOnce(() => Promise.resolve(planWire(3, 0, 2, [planRow(0, { description: "**old first**" })], 1)));
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "success"
        ? resolve(planWire(3, 1, 2, [planRow(1, { description: "**stale**" })], null)) : reject(Error("late"));
    }));
    drawer.renderDrawer(); await flush();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 1 } });
    Object.assign(state.snapshot.plan, { revision: 4, task_count: 1 });
    call.mockResolvedValueOnce(planWire(4, 0, 1, [planRow(0, { description: "**fresh**" })], null));
    drawer.renderDrawer(); await flush();
    finish(); await flush();
    expect(panel.text).toContain("fresh");
    expect(panel.text).not.toContain("stale");
    expect(panel.text).not.toContain("old first");
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("retains loaded detail pages on auxiliary refresh, but reloads after a changed plan or a new session", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    const last = panel.querySelectorAll(".plan-task-description")[1]!;
    expect(call).toHaveBeenCalledTimes(1);
    Object.assign(state, { avatarRevision: 8, statusKind: "error", availableModelAliases: [] });
    drawer.renderDrawer(true); await flush();
    expect(panel.querySelectorAll(".plan-task-description")[1]).toBe(last);
    expect(call).toHaveBeenCalledTimes(1);
    expect(panel.one(".plan-approve").disabled).toBe(false);
    state.snapshot.plan.draft_tasks[0]!.subject = "changed"; drawer.renderDrawer(); await flush();
    expect(panel.querySelectorAll(".plan-task-description")[1]).not.toBe(last);
    expect(call).toHaveBeenCalledTimes(2);
    state.sessionGeneration++; drawer.renderDrawer(); await flush();
    expect(call.mock.calls.map(([, a]) => a.plan_detail)).toEqual([0, 0, 0].map(offset => ({ revision: 3, offset })));
  });

  it("reads the detail page rather than trusting an inline preview, and keeps the plan description", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: 1, description: "snapshot description",
      draft_tasks: [{ subject: "preview", description: "snapshot body", write_scopes: [] }] });
    call.mockResolvedValueOnce(planWire(3, 0, 1, [planRow(0, { description: "**detail body**" })], null));
    drawer.renderDrawer(); await flush();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 0 } });
    expect(panel.text).toContain("detail body");
    expect(panel.text).not.toContain("snapshot body");
    expect(panel.text).toContain("snapshot description");
    expect(panel.one(".plan-approve").disabled).toBe(false);
  });

  it("handles a byte-limited first page and still loads the remaining pages in order", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: 257, draft_truncated: true,
      draft_tasks: Array.from({ length: 256 }, (_, i) => ({ subject: `Preview ${i}` })) });
    call.mockImplementation(async (_, args) => {
      const { offset } = args.plan_detail as { offset: number };
      const count = offset === 0 ? 8 : Math.min(32, 257 - offset);
      const rows = Array.from({ length: count }, (_, i) => planRow(offset + i, {
        description: offset + i === 256 ? "**Last**" : "",
      }));
      return planWire(3, offset, 257, rows, offset + count < 257 ? offset + count : null);
    });
    drawer.renderDrawer(); await flush();
    expect(call.mock.calls.map(([, args]) => args.plan_detail)).toEqual(
      [0, 8, 40, 72, 104, 136, 168, 200, 232].map(offset => ({ revision: 3, offset })));
    expect(panel.querySelectorAll("li")).toHaveLength(257);
    expect(panel.querySelectorAll(".plan-task-description")).toHaveLength(1);
    expect(panel.one(".plan-task-description").one("strong").text).toBe("Last");
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.text).toContain("257 / 257");
  });

  it("does not enable approval for a plan with zero tasks", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { task_count: 0, draft_tasks: [] });
    drawer.renderDrawer(); await flush();
    expect(call).not.toHaveBeenCalled();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("计划未声明任何任务");
  });

  it("pages draft Markdown in order, never into a later revision", async () => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    call.mockResolvedValueOnce(planWire(3, 0, 2, [planRow(0, { description: "**首项**" })], 1, { description: "## 计划" }));
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-description").one("h2").text).toBe("计划");
    expect(panel.one(".plan-task-description").one("strong").text).toBe("首项");
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 1 } });
    state.snapshot.plan.revision++;
    call.mockResolvedValueOnce(planWire(4, 0, 2, [
      planRow(0, { description: "一" }), planRow(1, { description: "二" })], null));
    drawer.renderDrawer(); await flush();
    expect(panel.querySelectorAll(".plan-task-description").map(item => item.text)).toEqual(["一", "二"]);
    finish(planWire(3, 1, 2, [planRow(1, { description: "旧内容" })], null)); await flush();
    expect(panel.querySelectorAll(".plan-task-description").map(item => item.text)).toEqual(["一", "二"]);
    expect(panel.text).not.toContain("旧内容");
    expect(panel.one(".plan-approve").disabled).toBe(false);
  });

  it.each(["approve", "reject"] as const)("submits %s with the exact expected revision on a fully visible draft and disables while pending", async decision => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    expect(call).toHaveBeenCalledTimes(1);
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const button = panel.one(decision === "approve" ? ".plan-approve" : ".plan-reject");
    expect(button.disabled).toBe(false);
    button.click();
    expect(call.mock.calls.at(-1)![0]).toBe("team_ui_plan_decide");
    expect(call.mock.calls.at(-1)![1]).toEqual({ view_token: "token", expected_revision: 3, decision });
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    button.click();
    panel.one(decision === "approve" ? ".plan-reject" : ".plan-approve").click();
    expect(call.mock.calls.filter(([name]) => name === "team_ui_plan_decide")).toHaveLength(1);
    expect(poll).not.toHaveBeenCalled();
    finish(wire({ status: decision === "approve" ? "approved" : "rejected", revision: 4,
      decision, decision_source: "ui", task_count: 2 }));
    await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-decision-note").text).toContain(decision === "approve" ? "计划已批准" : "计划已驳回");
    expect(poll).toHaveBeenCalledTimes(1);
    button.click();
    expect(call.mock.calls.filter(([name]) => name === "team_ui_plan_decide")).toHaveLength(1);
    state.snapshot.plan.draft_tasks[0]!.subject = "Repaint still exposes the decided revision";
    drawer.renderDrawer();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-load-status").text).toContain("等待看板刷新");
    panel.one(".plan-approve").click(); panel.one(".plan-reject").click(); panel.one(".plan-reload").click();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(["drawer reopen", "same-revision preview replacement"] as const)(
    "keeps both decisions locked through a %s while the request is pending", async remount => {
      const { drawer, panel, call, state, poll, showToast } = mount();
      state.selectedPlan = true;
      call.mockImplementation(completePlan(2));
      drawer.renderDrawer(); await flush();
      const original = panel.one(".plan-approve");
      let finishDecision!: (value: unknown) => void;
      call.mockImplementationOnce(() => new Promise(resolve => { finishDecision = resolve; }));
      original.click();
      expect(call).toHaveBeenCalledTimes(2);
      if (remount === "drawer reopen") {
        state.drawerOpen = false; drawer.renderDrawer();
        state.drawerOpen = true;
      } else state.snapshot.plan.draft_tasks[0]!.subject = "Same revision, new preview";
      drawer.renderDrawer(); await flush();
      const approve = panel.one(".plan-approve"), reject = panel.one(".plan-reject"), reload = panel.one(".plan-reload");
      expect(approve).not.toBe(original);
      expect(panel.querySelectorAll("li")).toHaveLength(2);
      expect(panel.one(".plan-load-status").text).toContain("完整草案已加载");
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      expect(reload.disabled).toBe(true);
      approve.click(); reject.click(); reload.click();
      expect(call).toHaveBeenCalledTimes(3);
      expect(call.mock.calls.filter(([name]) => name === "team_ui_plan_decide")).toHaveLength(1);
      const confirmed = remount === "drawer reopen";
      finishDecision(confirmed ? wire({ status: "approved", revision: 4, decision: "approve", decision_source: "ui", task_count: 2 })
        : { isError: true, structuredContent: { error: { code: "TEAM_UNAVAILABLE" } } });
      await flush();
      expect(poll).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      expect(panel.text).not.toContain("计划已批准");
      expect(panel.querySelectorAll("li")).toHaveLength(2);
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      expect(reload.disabled).toBe(confirmed);
      approve.click(); reject.click();
      expect(call).toHaveBeenCalledTimes(3);
      if (confirmed) {
        expect(panel.one(".plan-load-status").text).toContain("等待看板刷新");
        reload.click();
        expect(call).toHaveBeenCalledTimes(3);
        return;
      }
      reload.click();
      expect(reject.disabled).toBe(true);
      await flush();
      expect(call.mock.calls.at(-1)![1]).toEqual({ view_token: "token", plan_detail: { revision: 3, offset: 0 } });
      expect(approve.disabled).toBe(false);
      expect(reject.disabled).toBe(false);
    },
  );

  it.each(["success", "error"] as const)("can reject during loading and ignores a late detail %s after the decision receipt", async pageOutcome => {
    const { drawer, panel, call, state, poll, showToast } = mount();
    state.selectedPlan = true;
    let finishPage!: () => void;
    let finishDecision!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishPage = () => pageOutcome === "success"
        ? resolve(planWire(3, 0, 2, [planRow(0), planRow(1)], null)) : reject(Error("late"));
    }));
    call.mockImplementationOnce(() => new Promise(resolve => { finishDecision = resolve; }));
    drawer.renderDrawer();
    const approve = panel.one(".plan-approve"), reject = panel.one(".plan-reject"), reload = panel.one(".plan-reload");
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(false);
    reject.click();
    expect(call.mock.calls[1]?.slice(0, 2)).toEqual(["team_ui_plan_decide", { view_token: "token", expected_revision: 3, decision: "reject" }]);
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    expect(reload.disabled).toBe(true);
    approve.click(); reject.click(); reload.click();
    expect(call).toHaveBeenCalledTimes(2);
    finishDecision(wire({ status: "rejected", revision: 4, decision: "reject", decision_source: "ui", task_count: 2 }));
    await flush();
    finishPage(); await flush();
    expect(panel.one(".plan-decision-note").text).toContain("计划已驳回");
    expect(panel.one(".plan-load-status").text).toContain("等待看板刷新");
    expect(panel.querySelectorAll("li")).toHaveLength(0);
    expect(showToast).toHaveBeenCalledExactlyOnceWith("计划已驳回。", "ok");
    expect(poll).toHaveBeenCalledTimes(1);
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    expect(reload.disabled).toBe(true);
    approve.click(); reject.click(); reload.click();
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["revision changed", ({ state }) => { state.snapshot.plan.revision++; }],
    ["plan already decided", ({ state }) => { state.snapshot.plan.status = "approved"; }],
    ["session generation changed", ({ state }) => { state.sessionGeneration++; }],
    ["token changed", ({ state }) => { state.token = "new-token"; }],
    ["token cleared", ({ state }) => { state.token = null; }],
    ["board changed", ({ state }) => { state.boardId = "other"; }],
    ["board cleared", ({ state }) => { state.boardId = ""; }],
    ["snapshot on another board", ({ state }) => { state.snapshot.board_id = "other"; }],
    ["workspace changed", ({ state }) => { state.workspaceRoot = "/other"; }],
    ["drawer unmounted", ({ drawer }) => { drawer.dispose(); }],
  ] as const satisfies ReadonlyArray<readonly [string, (fixture: ReturnType<typeof mount>) => void]>)(
    "blocks both decision handlers before a redraw after %s", async (_label, invalidate) => {
      const fixture = mount();
      const { drawer, panel, call, state } = fixture;
      state.selectedPlan = true;
      call.mockImplementation(completePlan(2));
      drawer.renderDrawer(); await flush();
      const approve = panel.one(".plan-approve"), reject = panel.one(".plan-reject");
      expect(approve.disabled).toBe(false);
      expect(reject.disabled).toBe(false);
      invalidate(fixture);
      // The mock dispatches even for disabled or detached controls to exercise the handler gate.
      reject.click(); approve.click();
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it("turns a stale plan decision into a reload state without retrying blindly", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    call.mockResolvedValueOnce({ isError: true, structuredContent: { error: { code: "TEAM_PLAN_STALE_REVISION", message: "Plan changed" } } });
    panel.one(".plan-approve").click(); await flush();
    expect(call.mock.calls.filter(([name]) => name === "team_ui_plan_decide")).toHaveLength(1);
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-load-status").text).toContain("已停止加载并禁止批准");
    expect(panel.one(".plan-load-status").text).toContain("重新加载完整草案");
    expect(poll).toHaveBeenCalledTimes(1);
    let finishPage!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve; }));
    panel.one(".plan-reload").click();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    panel.one(".plan-approve").click();
    panel.one(".plan-reject").click();
    expect(call.mock.calls.filter(([name]) => name === "team_ui_plan_decide")).toHaveLength(1);
    finishPage(planWire(3, 0, 2, [planRow(0), planRow(1)], null)); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.one(".plan-reject").disabled).toBe(false);
  });

  it.each([
    ["request fails", undefined, "无法读取第 33 项起的页面"],
    ["task field is missing", planWire(3, 32, 34, [planRow(32), planRow(33, { verify_cmd: undefined })], null), "字段缺失"],
  ] as const)("keeps a stale decision locked through a multi-page recheck when the second page %s", async (_label, failedPage, errorText) => {
    const { drawer, panel, call, state } = mount();
    state.selectedPlan = true;
    const revision = 3, total = 34, next = 32;
    state.snapshot.plan.task_count = total;
    const firstPage = planWire(revision, 0, total, Array.from({ length: next }, (_, i) => planRow(i)), next);
    const lastPage = planWire(revision, next, total, [planRow(32), planRow(33, { verify_cmd: "verify final task" })], null);
    call.mockImplementation(completePlan(total, revision));
    drawer.renderDrawer(); await flush();
    const approve = panel.one(".plan-approve"), reject = panel.one(".plan-reject"), reload = panel.one(".plan-reload");
    expect(approve.disabled).toBe(false);
    call.mockResolvedValueOnce({ isError: true, structuredContent: { error: { code: "TEAM_PLAN_STALE_REVISION" } } });
    approve.click(); await flush();
    const decisionCalls = () => call.mock.calls.filter(([name]) => name === "team_ui_plan_decide");
    const expectLocked = () => {
      expect(approve.disabled).toBe(true);
      expect(reject.disabled).toBe(true);
      // The fake DOM dispatches click handlers on disabled buttons as well.
      approve.click(); reject.click();
      expect(decisionCalls()).toHaveLength(1);
      expect(reload.disabled).toBe(false);
    };
    expectLocked();

    const startRecheck = async () => {
      const start = call.mock.calls.length;
      let finishFirst!: (value: unknown) => void;
      let finishLast!: (value: unknown) => void;
      let failLast!: (error: Error) => void;
      call.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
      call.mockImplementationOnce(() => new Promise((resolve, rejectPage) => { finishLast = resolve; failLast = rejectPage; }));
      reload.click();
      expect(call.mock.calls.slice(start).map(([name, args]) => [name, args])).toEqual([
        ["team_ui_get_snapshot", { view_token: "token", plan_detail: { revision, offset: 0 } }],
      ]);
      finishFirst(firstPage); await flush();
      expect(call.mock.calls.slice(start + 1).map(([name, args]) => [name, args])).toEqual([
        ["team_ui_get_snapshot", { view_token: "token", plan_detail: { revision, offset: next } }],
      ]);
      expect(panel.querySelectorAll("li")).toHaveLength(next);
      expect(panel.one(".plan-load-status").text).toContain(`${next} / ${total}`);
      expectLocked();
      return { finishLast, failLast };
    };

    const incomplete = await startRecheck();
    if (failedPage) incomplete.finishLast(failedPage);
    else incomplete.failLast(new Error("offline"));
    await flush();
    expect(panel.one(".plan-load-status").text).toContain(errorText);
    expect(panel.querySelectorAll("li")).toHaveLength(next);
    expectLocked();

    const complete = await startRecheck();
    complete.finishLast(lastPage); await flush();
    expect(panel.querySelectorAll(".plan-task-description").map(node => node.text)).toEqual(
      Array.from({ length: total }, (_, i) => `Body ${i}`));
    expect(panel.querySelectorAll("li").at(-1)!.text).toContain("verify final task");
    expect(panel.one(".plan-draft-tasks").hidden).toBe(false);
    expect(approve.disabled).toBe(false);
    expect(reject.disabled).toBe(false);
    expect(decisionCalls()).toHaveLength(1);
  });

  it("does not treat an inconsistent decision receipt as success", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    call.mockResolvedValueOnce(wire({ status: "approved", revision: 4, decision: "reject", decision_source: "ui", task_count: 2 }));
    panel.one(".plan-approve").click(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-decision-note").text).toContain("未确认决定成功");
    expect(poll).not.toHaveBeenCalled();
  });

  it("drops a late plan decision reply after the plan revision changes", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    panel.one(".plan-approve").click();
    Object.assign(state.snapshot.plan, { revision: 4, task_count: 2 });
    call.mockImplementation(completePlan(2, 4));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(false);
    finish(wire({ status: "approved", revision: 5, decision: "approve", decision_source: "ui", task_count: 2 }));
    await flush();
    expect(poll).not.toHaveBeenCalled();
    expect(panel.text).not.toContain("计划已批准");
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.one(".plan-load-status").text).toContain("完整草案已加载");
  });

  it("does not lock a new session for the same revision or apply the old decision reply there", async () => {
    const { drawer, panel, call, state, poll, showToast } = mount();
    state.selectedPlan = true;
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    let finishDecision!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finishDecision = resolve; }));
    panel.one(".plan-reject").click();
    state.sessionGeneration++;
    drawer.renderDrawer(); await flush();
    expect(panel.one(".plan-approve").disabled).toBe(false);
    expect(panel.one(".plan-reject").disabled).toBe(false);
    finishDecision(wire({ status: "rejected", revision: 4, decision: "reject", decision_source: "ui", task_count: 2 }));
    await flush();
    expect(panel.text).not.toContain("计划已驳回");
    expect(panel.one(".plan-reject").disabled).toBe(false);
    expect(poll).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it("rejects a decision reply after the snapshot revision moved even before a re-render", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.selectedPlan = true;
    Object.assign(state.snapshot.plan, { revision: 3, task_count: 2 });
    call.mockImplementation(completePlan(2));
    drawer.renderDrawer(); await flush();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    panel.one(".plan-approve").click();
    state.snapshot.plan.revision = 4;
    finish(wire({ status: "approved", revision: 4, decision: "approve", decision_source: "ui", task_count: 2 }));
    await flush();
    expect(poll).not.toHaveBeenCalled();
    expect(panel.text).not.toContain("计划已批准");
    expect(panel.one(".plan-approve").disabled).toBe(true);
    expect(panel.one(".plan-reject").disabled).toBe(true);
    expect(panel.one(".plan-load-status").text).toContain("计划已变化");
  });

  it.each(["active", "unknown"] as const)("keeps %s review read-only with no manual verdict controls", async eligibility => {
    const { drawer, panel, call, state } = mount();
    state.reviewEligibility = eligibility;
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".review-readonly-hint").text).toContain(eligibility === "active" ? "自动审阅进行中" : "审阅状态未知");
    expect(panel.one(".review-readonly-hint").text).toContain("不能提交人工判词");
    expect(panel.querySelector(".manual-review-approve")).toBeUndefined();
    expect(panel.querySelector(".manual-review-reject")).toBeUndefined();
    expect(panel.querySelector(".manual-review-output")).toBeUndefined();
  });

  it("offers manual verdict controls only when the server marks this revision manual_required", async () => {
    const { drawer, panel, call, state } = mount();
    state.reviewEligibility = "manual_required";
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    expect(panel.one(".manual-review-approve").disabled).toBe(false);
    expect(panel.one(".manual-review-reject").disabled).toBe(false);
    expect(panel.one(".manual-review-output").getAttribute("aria-label")).toBe("人工复核说明（可选）");
    expect(panel.text).toContain("请核对本修订的交付、验证记录和审阅历史，再提交人工判词。");
    expect(panel.one(".review-readonly-hint")).toBeUndefined();
  });

  it("records a manual approval with the exact revision and optional rationale", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.reviewEligibility = "manual_required";
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    const output = panel.one(".manual-review-output");
    output.value = "核对过验证记录";
    output.listeners.get("input")!();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    panel.one(".manual-review-approve").click();
    expect(call.mock.calls.at(-1)![0]).toBe("team_ui_task_review");
    expect(call.mock.calls.at(-1)![1]).toEqual({ view_token: "token", task_id: "A", expected_revision: 2,
      review_verdict: "approved", review_output: "核对过验证记录" });
    expect(panel.one(".manual-review-approve").disabled).toBe(true);
    expect(panel.one(".manual-review-reject").disabled).toBe(true);
    expect(panel.one(".manual-review-status").text).toContain("正在提交人工通过");
    finish(wire({ task_id: "A", revision: 3, status: "completed", accepted: true,
      review_status: "passed", review_rounds: 1, review_source: "ui" }));
    await flush();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(panel.one(".manual-review-status").text).toContain("已记录人工通过");
    expect(panel.one(".manual-review-approve").disabled).toBe(true);
    panel.one(".manual-review-approve").click();
    expect(call.mock.calls.filter(([name]) => name === "team_ui_task_review")).toHaveLength(1);
  });

  it("omits review_output when blank and submits changes_requested", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.reviewEligibility = "manual_required";
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    panel.one(".manual-review-reject").click();
    expect(call.mock.calls.at(-1)![1]).toEqual({ view_token: "token", task_id: "A", expected_revision: 2,
      review_verdict: "changes_requested" });
    finish(wire({ task_id: "A", revision: 3, status: "pending", accepted: false,
      review_status: "changes_requested", review_rounds: 1, review_source: "ui" }));
    await flush();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(panel.one(".manual-review-status").text).toContain("已记录人工退回返工");
  });

  it("after a server refusal, refreshes and drops manual controls when the server no longer says manual_required", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.reviewEligibility = "manual_required";
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    call.mockResolvedValueOnce({ isError: true, structuredContent: { error: { code: "TEAM_CONFLICT",
      message: "reviewer is active" } } });
    panel.one(".manual-review-approve").click(); await flush();
    expect(panel.one(".manual-review-status").text).toContain("服务端未确认当前状态可人工处理");
    expect(poll).toHaveBeenCalledTimes(1);
    state.reviewEligibility = "unknown";
    drawer.renderDrawer(); await flush();
    expect(panel.querySelector(".manual-review-approve")).toBeUndefined();
    expect(panel.querySelector(".manual-review-output")).toBeUndefined();
    expect(panel.one(".review-readonly-hint").text).toContain("审阅状态未知");
  });

  it("drops a late manual verdict reply after the task revision or eligibility changed", async () => {
    const { drawer, panel, call, state, poll } = mount();
    state.reviewEligibility = "manual_required";
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    drawer.renderDrawer(); await flush();
    let finish!: (value: unknown) => void;
    call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    panel.one(".manual-review-approve").click();
    state.revision = 3;
    state.reviewEligibility = "not_required";
    drawer.renderDrawer(); await flush();
    expect(panel.querySelector(".manual-review-approve")).toBeUndefined();
    finish(wire({ task_id: "A", revision: 4, status: "completed", accepted: true,
      review_status: "passed", review_rounds: 1, review_source: "ui" }));
    await flush();
    expect(poll).not.toHaveBeenCalled();
    expect(panel.text).not.toContain("已记录人工通过");
    expect(panel.querySelector(".manual-review-status")).toBeUndefined();
  });

  it("does not render manual controls for not_required or an older snapshot without eligibility", async () => {
    const { drawer, panel, call, state } = mount();
    call.mockResolvedValue(wire({ description: "说明", files: [] }));
    state.reviewEligibility = "not_required";
    drawer.renderDrawer(); await flush();
    expect(panel.querySelector(".manual-review-approve")).toBeUndefined();
    expect(panel.querySelector(".manual-review-output")).toBeUndefined();
    state.reviewEligibility = undefined;
    drawer.renderDrawer(); await flush();
    expect(panel.querySelector(".manual-review-approve")).toBeUndefined();
    expect(panel.text).not.toContain("请由 Lead 核对独立审阅结果后记录判词");
  });
});

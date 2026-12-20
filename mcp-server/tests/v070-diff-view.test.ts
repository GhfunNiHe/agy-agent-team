import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Exercise the real renderer without making the server TypeScript project
// include the browser DOM lib or adding a test DOM dependency.
class TestElement {
  readonly children: TestElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly events = new Map<string, Array<(event: { preventDefault: () => void }) => unknown>>();
  className = ""; id = ""; href = ""; title = ""; type = "";
  tabIndex = 0; hidden = false; disabled = false;
  clicked = false; scrolled: unknown;
  open = false; value = "";
  private parent?: TestElement;
  private ownText = "";
  constructor(readonly tagName: string) {}
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.ownText = value; }
  get classList() {
    const contains = (name: string) => this.className.split(" ").includes(name);
    return { contains, toggle: (name: string, enable: boolean) => {
      const classes = new Set(this.className.split(" "));
      if (enable) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(" ");
    } };
  }
  append(...nodes: TestElement[]): void {
    for (const node of nodes) { node.parent = this; this.children.push(node); }
  }
  replaceChildren(...nodes: TestElement[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children.length = 0; this.ownText = ""; this.append(...nodes);
  }
  remove(): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  addEventListener(type: string, listener: (event: { preventDefault: () => void }) => unknown): void {
    const listeners = this.events.get(type) ?? []; listeners.push(listener); this.events.set(type, listeners);
  }
  click(): void {
    if (this.disabled) return;
    for (const action of this.events.get("click") ?? []) action({ preventDefault: () => { this.clicked = true; } });
  }
  focus(): void { testDocument.activeElement = this; }
  scrollIntoView(options: unknown): void { this.scrolled = options; }
}

const testDocument = { createElement: (tag: string) => new TestElement(tag), activeElement: null as TestElement | null };
type Options = { compact?: boolean; hideTitle?: boolean; openFile?: (path: string) => void; onSelectFile?: (path: string) => void;
  loadFile?: (path: string) => Promise<unknown>; requestKey?: string; isRequestCurrent?: (key: string) => boolean };
interface View { element: TestElement; setPayload: (value: unknown) => void; reveal: (path: string) => void; destroy: () => void }
let api: { createDiffView: (payload: unknown, options?: Options) => View; diffPatchMatchesFile: (payload: unknown, path: string) => boolean };
beforeAll(async () => { const modulePath = "../ui/diff-view.ts"; api = await import(modulePath); });
beforeEach(() => { vi.stubGlobal("document", testDocument); vi.stubGlobal("matchMedia", undefined); testDocument.activeElement = null; });
afterEach(() => { vi.unstubAllGlobals(); });

function all(root: TestElement, className: string): TestElement[] {
  return root.children.flatMap(child => [...(child.classList.contains(className) ? [child] : []), ...all(child, className)]);
}
function one(root: TestElement, className: string, matches: (node: TestElement) => boolean = () => true): TestElement {
  const found = all(root, className).find(matches);
  if (!found) throw new Error("Missing ." + className + " in " + root.textContent);
  return found;
}
function card(root: TestElement, path: string): TestElement { return one(root, "diff-file-card", node => node.dataset.filePath === path); }
function stat(root: TestElement, name: string): string { return one(root, "diff-stat-value", node => node.dataset.diffStat === name).textContent; }
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}
const git = (path: string): string => "diff --git a/" + path + " b/" + path;
const addition = (path: string, code: string): string => [git(path), "@@ -0,0 +1 @@", "+" + code].join("\n");
const file = (path: string, status = "M") => ({ path, status });
const hostile = "<img src=x onerror=alert(1)>";
const modified = "src/with b/space.ts";
const modifiedPatch = [git(modified), "index 1234567..89abcde 100644", "--- a/" + modified + "\t", "+++ b/" + modified + "\t",
  "@@ -10,3 +20,3 @@ function ===", " context", "---starts with two minuses", "+++starts with two pluses", " following",
  "@@ -30 +32 @@ another", "-old", "+" + hostile, "\\ No newline at end of file"].join("\n");
const sample = { files: [file(modified, "MM"), file("untracked.ts", "??")], patch: [
  modifiedPatch,
  git("new.ts"), "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1 @@", "+new",
  git("old.ts"), "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -7 +0,0 @@", "-gone",
  "diff --git a/before name.ts b/after name.ts", "similarity index 100%", "rename from before name.ts", "rename to after name.ts",
  git("media.png"), "Binary files a/media.png and b/media.png differ",
  'diff --git "a/\\346\\226\\207.ts" "b/\\346\\226\\207.ts"', "@@ -1 +1 @@", "-甲", "+乙",
].join("\n"), stat: "8 files changed, 44 insertions(+), 9 deletions(-)" };

describe("v0.7.0 per-file Diff reader", () => {
  it.each([true, false])("keeps status and scope limits visible after merging patch paths (compact=%s)", compact => {
    const rows = Array.from({ length: 200 }, (_, i) => file(`entry-${i}`, "??"));
    const view = api.createDiffView({ files: rows, patch: addition("z.ts", "one"), files_omitted: true, truncated: false }, { compact });
    const { element } = view;
    const note = one(element, "diff-truncated-note");
    expect(stat(element, "files")).toBe("已列 201 项");
    expect([stat(element, "additions"), stat(element, "deletions")]).toEqual(["+?", "−?"]);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("文件列表有省略");
    expect(note.textContent).not.toMatch(/截断|未覆盖|重试/u);
    expect(all(element, "diff-file-load")).toHaveLength(0);
    view.setPayload({ files: [file("a.ts")], scopes_omitted: true, files_omitted: true, truncated: true });
    expect(note.textContent).toMatch(/未覆盖全部写域.*文件列表有省略.*已截断/u);
    expect(stat(element, "files")).toBe("已列 1 项");
    view.setPayload({ files: [file("fresh/", "??")], directories_collapsed: true });
    expect(note.textContent).toContain("目录");
    expect(note.textContent).not.toMatch(/截断|文件列表有省略/u);
    expect(stat(element, "files")).toBe("已列 1 项");
    view.setPayload({ files: [file("old.ts")], patch: addition("old.ts", "one") });
    expect(note.hidden).toBe(true);
    expect([stat(element, "files"), stat(element, "additions"), stat(element, "deletions")]).toEqual(["1", "+1", "−0"]);
  });

  it("renders multiple unified files with exact hunk counters and literal source text", () => {
    const { element } = api.createDiffView(sample);
    expect(all(element, "diff-file-card").map(node => [node.dataset.filePath, node.dataset.status])).toEqual([
      [modified, "M"], ["untracked.ts", "??"], ["new.ts", "A"], ["old.ts", "D"], ["after name.ts", "R"], ["media.png", "M"], ["文.ts", "M"],
    ]);
    const rows = all(card(element, modified), "diff-line");
    expect(rows.map(row => [row.dataset.diffKind, one(row, "diff-old-line-number").textContent,
      one(row, "diff-new-line-number").textContent, one(row, "diff-line-sign").textContent])).toEqual([
      ["hunk", "", "", ""], ["context", "10", "20", ""], ["delete", "11", "", "-"], ["add", "", "21", "+"],
      ["context", "12", "22", ""], ["hunk", "", "", ""], ["delete", "30", "", "-"], ["add", "", "32", "+"], ["meta", "", "", ""],
    ]);
    expect(rows.map(row => one(row, "diff-line-code").textContent)).toEqual(["@@ -10,3 +20,3 @@ function ===", "context",
      "--starts with two minuses", "++starts with two pluses", "following", "@@ -30 +32 @@ another", "old", hostile, "\\ No newline at end of file"]);
    expect(one(rows[2]!, "diff-line-code").tagName).toBe("code");
    expect(rows[2]?.classList.contains("diff-line-delete")).toBe(true);
    expect(rows[3]?.classList.contains("diff-line-add")).toBe(true);
    expect(rows[0]?.classList.contains("diff-line-hunk")).toBe(true);
    expect(one(card(element, "media.png"), "diff-line-binary").textContent).toContain("二进制文件");
    expect(one(card(element, "new.ts"), "diff-line-add").textContent).toBe("1+new");
    expect(one(card(element, "old.ts"), "diff-line-delete").textContent).toBe("7-gone");
    expect([stat(element, "files"), stat(element, "additions"), stat(element, "deletions")]).toEqual(["7", "+4", "−4"]);
  });

  it("keeps the compact overview lightweight, with separate editor and reader actions", () => {
    const open = vi.fn(), select = vi.fn(), load = vi.fn();
    const { element } = api.createDiffView(sample, { compact: true, openFile: open, onSelectFile: select, loadFile: load });
    expect(element.dataset.diffMode).toBe("compact");
    expect(all(element, "diff-line")).toEqual([]);
    expect(all(element, "diff-toolbar")).toEqual([]);
    expect(all(element, "diff-file-load")).toEqual([]);
    expect(stat(element, "files")).toBe("7");
    const button = one(element, "diff-files").children[0]!;
    expect(button.tagName).toBe("button");
    expect(button.dataset.diffAction).toBe("open-editor");
    expect(button.attrs.get("aria-label")).toContain(modified);
    button.click();
    one(element, "diff-file-select", node => node.dataset.filePath === modified).click();
    expect(open.mock.calls).toEqual([[modified]]);
    expect(select.mock.calls).toEqual([[modified]]);
    expect(load).not.toHaveBeenCalled();
    const legacy = api.createDiffView({ patch: git("b.ts") + "\n+B" }, { compact: true }).element;
    expect(one(legacy, "diff-legacy-header").textContent).toBe(git("b.ts"));
    expect(legacy.textContent).not.toContain("+B");
  });

  it("switches wrap, expands or collapses and focuses a directory destination", () => {
    const open = vi.fn();
    const view = api.createDiffView(sample, { openFile: open });
    const { element } = view;
    const wrap = one(element, "diff-wrap-toggle");
    expect(element.classList.contains("diff-scroll")).toBe(true);
    expect(wrap.attrs.get("aria-pressed")).toBe("false");
    wrap.click();
    expect(element.classList.contains("diff-wrap")).toBe(true);
    expect(wrap.attrs.get("aria-pressed")).toBe("true");
    const target = card(element, modified);
    const toggle = one(target, "diff-file-toggle");
    const body = one(target, "diff-file-body");
    expect(toggle.attrs.get("aria-controls")).toBe(body.id);
    toggle.click();
    expect(toggle.attrs.get("aria-expanded")).toBe("false");
    expect(body.hidden).toBe(true);
    one(element, "diff-expand-all").click();
    expect(all(element, "diff-file-body").every(part => !part.hidden)).toBe(true);
    one(element, "diff-collapse-all").click();
    expect(all(element, "diff-file-body").every(part => part.hidden)).toBe(true);
    const anchor = one(element, "diff-file-nav-link", node => node.dataset.diffFilePath === modified);
    expect(anchor.href).toBe("#" + target.id);
    anchor.click();
    expect(anchor.clicked).toBe(true);
    expect(target.scrolled).toEqual({ block: "start", behavior: "instant" });
    expect(testDocument.activeElement).toBe(target);
    expect(body.hidden).toBe(false);
    expect(toggle.attrs.get("aria-expanded")).toBe("true");
    expect(one(card(element, "new.ts"), "diff-file-body").hidden).toBe(true);
    expect(target.children[0]?.tagName).toBe("button");
    target.children[0]?.click();
    expect(open.mock.calls).toEqual([[modified]]);
  });

  it("groups the directory by parent and applies the 8-file filter and 12-file disclosure thresholds", () => {
    const files = [file("README.md"), ...Array.from({ length: 12 }, (_, i) => file(`src${i % 2}/File_${i}.ts`))];
    const view = api.createDiffView({ files: files.slice(0, 7) }, { hideTitle: true });
    const root = view.element;
    const details = one(root, "diff-file-nav-details");
    const filter = one(details, "diff-file-nav-filter");
    expect(all(root, "diff-overview-title")).toHaveLength(0);
    expect(details.tagName).toBe("details");
    expect(details.open).toBe(true);
    expect(filter.hidden).toBe(true);
    view.setPayload({ files: files.slice(0, 8) });
    expect(filter.hidden).toBe(false);
    expect(filter.type).toBe("search");
    view.setPayload({ files: files.slice(0, 12) });
    expect(details.open).toBe(true);
    view.setPayload({ files });
    expect(details.open).toBe(false);
    expect(one(details, "diff-file-nav-summary").textContent).toBe("变更文件目录 (13)");
    const groups = () => all(details, "diff-file-nav-group").filter(group => !group.hidden);
    expect(groups().map(group => one(group, "diff-file-nav-heading").textContent)).toEqual([".", "src0", "src1"]);
    const search = (query: string) => {
      filter.value = query;
      for (const listen of filter.events.get("input") ?? []) listen({ preventDefault() {} });
    };
    search("SRC1/fILE_1.ts");
    expect(groups()).toHaveLength(1);
    const rows = all(groups()[0]!, "diff-file-nav-item").filter(row => !row.hidden);
    expect(rows).toHaveLength(1);
    const link = one(rows[0]!, "diff-file-nav-link");
    expect(link).toMatchObject({ title: "src1/File_1.ts", tagName: "a" });
    expect(one(link, "diff-file-nav-name").textContent).toBe("File_1.ts");
    expect(one(link, "diff-file-status").dataset.diffStatus).toBe("M");
    search("no-match");
    expect(groups()).toHaveLength(0);
    expect(one(details, "diff-file-nav-empty").hidden).toBe(false);
    search("");
    expect(groups()).toHaveLength(3);
  });

  it("hides directory counts for status-only untracked files and folders without hiding known counts", () => {
    const { element } = api.createDiffView({
      files: [file("plain.ts", "??"), file("src/new/", "??"), file("empty.ts", "A"), file("indexed.ts", "??"), file("from-stat.ts", "??")],
      patch: [git("empty.ts"), "new file mode 100644", addition("indexed.ts", "one")].join("\n"),
      stat: " from-stat.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
      directories_collapsed: true,
    });
    const counts = (path: string) => one(one(element, "diff-file-nav-link", node => node.dataset.diffFilePath === path), "diff-file-counts");
    for (const path of ["plain.ts", "src/new/"]) {
      expect(counts(path)).toMatchObject({ hidden: true, textContent: "" });
    }
    expect(counts("empty.ts")).toMatchObject({ hidden: false, textContent: "+0−0" });
    expect(counts("indexed.ts")).toMatchObject({ hidden: false, textContent: "+1−0" });
    expect(counts("from-stat.ts")).toMatchObject({ hidden: false, textContent: "+1−1" });
  });

  it("updates exact directory counts in place after an on-demand load", async () => {
    const path = "src/late.ts";
    const loadFile = vi.fn().mockResolvedValue({ file_path: path, patch: addition(path, "loaded") });
    const { element } = api.createDiffView({ files: [file(path)], truncated: true }, { loadFile });
    const link = one(element, "diff-file-nav-link");
    const counts = one(link, "diff-file-counts");
    expect(counts).toMatchObject({ hidden: true, textContent: "" });
    one(card(element, path), "diff-file-load").click();
    await setImmediate();
    expect(loadFile).toHaveBeenCalledWith(path);
    expect(one(link, "diff-file-counts")).toBe(counts);
    expect(counts).toMatchObject({ hidden: false, textContent: "+1−0" });
  });

  it("defaults narrow viewports to wrapping but preserves manual scrolling preference", () => {
    const listeners = new Set<() => void>();
    const narrow = { matches: true, addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn) };
    const media = vi.fn(() => narrow);
    vi.stubGlobal("matchMedia", media);
    const view = api.createDiffView(sample);
    const wrap = one(view.element, "diff-wrap-toggle");
    expect(media.mock.calls).toEqual([["(max-width: 680px)"]]);
    expect(wrap.attrs.get("aria-pressed")).toBe("true");
    narrow.matches = false; for (const listener of listeners) listener();
    expect(wrap.attrs.get("aria-pressed")).toBe("false");
    narrow.matches = true; for (const listener of listeners) listener();
    wrap.click();
    expect(view.element.dataset.diffWrap).toBe("false");
    for (const listener of listeners) listener();
    expect(view.element.classList.contains("diff-scroll")).toBe(true);
    view.destroy();
    expect(listeners.size).toBe(0);
  });

  it("unsubscribes once and ignores queued media changes after repeated destruction", () => {
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("matchMedia", () => media);
    const view = api.createDiffView(sample);
    const notify = media.addEventListener.mock.calls[0]![1] as () => void;
    view.destroy(); view.destroy();
    media.matches = true; notify();
    expect(media.removeEventListener.mock.calls).toEqual([["change", notify]]);
    expect(view.element.dataset.diffWrap).toBe("false");
    expect(view.element.children).toEqual([]);
  });

  it("does not invent file paths when the summary cap cuts a Git header or rename line", () => {
    const load = vi.fn();
    const before = addition("first.ts", "first");
    for (const tail of ["diff --git a/long/path.ts b/lo",
      "diff --git a/original.ts b/long/path.ts\nsimilarity index 100%\nrename from original.ts\nrename to lo",
      git("long/path.ts") + "\n--- a/long/path.ts\n+++ b/lo"]) {
      const { element } = api.createDiffView({ truncated: true, files: [file("first.ts"), file("long/path.ts")], patch: before + "\n" + tail }, { loadFile: load });
      expect(all(element, "diff-file-card").map(node => node.dataset.filePath)).toEqual(["first.ts", "long/path.ts"]);
      expect(all(element, "diff-file-load").map(node => node.dataset.filePath)).toEqual(["long/path.ts"]);
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("never offers a directory read when a tracked patch is cut and a loader is bound", () => {
    const loadFile = vi.fn();
    for (const flags of [{}, { directories_collapsed: true }]) {
      const { element } = api.createDiffView({ ...flags, files: [file("a"), file("src/new/", "??")],
        patch: addition("a", "cut"), truncated: true }, { loadFile });
      expect(all(element, "diff-file-load").map(button => button.dataset.filePath)).toEqual(["a"]);
      expect(card(element, "src/new/").textContent).not.toMatch(/失败|重试|加载/u);
    }
    expect(loadFile).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps folded directories status-only with file actions available (compact=%s)", compact => {
    const loadFile = vi.fn(), openFile = vi.fn(), onSelectFile = vi.fn();
    const fields = { files: [file("src/new/", "??"), file("new.txt", "??"), file("old.txt", "D")], truncated: true };
    const view = api.createDiffView({ ...fields, directories_collapsed: true }, { compact, loadFile, openFile, onSelectFile });
    const root = view.element;
    expect(one(root, "diff-truncated-note").textContent).toMatch(/目录已折叠.*截断/u);
    expect(stat(root, "files")).toBe("已列 3 项");
    expect(root.textContent).toContain("src/new/");
    expect(all(root, "diff-file-editor").map(n => n.dataset.filePath)).toEqual(["new.txt", "old.txt"]);
    if (compact) {
      const dir = one(root, "diff-file-select", n => n.dataset.filePath === "src/new/");
      expect(dir.tagName).not.toBe("button");
      dir.click();
      expect(onSelectFile).not.toHaveBeenCalled();
    } else {
      expect(card(root, "src/new/").textContent).toContain("目录");
      expect(card(root, "new.txt").textContent).toMatch(/未跟踪.*补丁/u);
      expect(all(root, "diff-file-load").map(n => n.dataset.filePath)).toEqual(["old.txt"]);
      view.setPayload(fields); // Hosts predating directories_collapsed still return a trailing slash.
      expect(all(card(root, "src/new/"), "diff-file-load")).toEqual([]);
      expect(card(root, "new.txt").textContent).not.toMatch(/失败|重试/u);
    }
    expect(loadFile).not.toHaveBeenCalled();
  });

  it("keeps deletion and binary details loadable but not empty untracked rows", async () => {
    const loadFile = vi.fn(async (path: string) => ({ file_path: path, patch: path === "old.txt"
      ? [git(path), "deleted file mode 100644", "@@ -5 +0,0 @@", "-gone"].join("\n")
      : [git(path), "Binary files a/image.bin and b/image.bin differ"].join("\n") }));
    const { element } = api.createDiffView({ files: [file("plain", "??"), file("old.txt", "D"), file("image.bin")],
      patch: "diff --git a/old.txt b/ol", truncated: true }, { loadFile });
    expect(all(card(element, "plain"), "diff-file-load")).toEqual([]);
    for (const path of ["old.txt", "image.bin"]) one(card(element, path), "diff-file-load").click();
    await setImmediate();
    expect(loadFile.mock.calls).toEqual([["old.txt"], ["image.bin"]]);
    expect(one(element, "diff-line-delete").textContent).toBe("5-gone");
    expect(one(element, "diff-line-binary").textContent).toContain("二进制文件");
    expect(all(element, "diff-file-load")).toEqual([]);
  });

  const staged = addition("a", "暂存");
  const working = [git("a"), "@@ -1 +1 @@", "-暂存", "+工作区"].join("\n");
  const split = { files: [file("a", "AM"), file("b", "AM")], truncated: true, split_patch: true };
  it.each(["diff --git a/b b/", addition("b", "前缀"), addition("b", "完整") + "\n"])(
    "warns on the earlier file even when the split summary ends at %j", tail => {
      const patch = staged + "\n" + tail;
      const view = api.createDiffView({ structuredContent: { ...split, patch } }, { loadFile: vi.fn() });
      const first = () => card(view.element, "a");
      expect(one(first(), "diff-file-load-message").textContent).toMatch(/可能.*工作区/u);
      expect(one(first(), "diff-file-load").dataset.filePath).toBe("a");
      expect(one(first(), "diff-file-additions").textContent).toBe("+1…");
      for (const flags of [{}, { split_patch: false }]) {
        view.setPayload({ files: split.files, patch, truncated: true, ...flags });
        expect(all(first(), "diff-file-load")).toEqual([]);
        expect(first().textContent).not.toContain("可能");
      }
      view.setPayload({ ...split, truncated: false, patch: staged + "\n" + working });
      expect(all(view.element, "diff-file-load")).toEqual([]);
      expect(first().textContent).toContain("工作区");
    },
  );

  it.each([true, false])("never substitutes one Git stat segment for both (compact=%s)", compact => {
    const patch = [git("a"), "@@ -0,0 +1,100 @@", ...Array(100).fill("+row"), addition("b", "cut")].join("\n");
    const index = " a | 100 +++++\n b | 1 +\n 2 files changed, 101 insertions(+)";
    const later = " a | 2 +-\n b | 2 +-\n 2 files changed, 2 insertions(+), 2 deletions(-)";
    const view = api.createDiffView({ ...split, patch, stat: index + "\n" + later }, { compact });
    const counts = () => one(compact ? view.element : card(view.element, "a"), "diff-file-counts").textContent;
    expect(counts()).toBe("+101−1");
    expect([stat(view.element, "additions"), stat(view.element, "deletions")]).toEqual(["+103", "−2"]);
    view.setPayload({ ...split, patch, stat: index + "\n… (stat 已截断)" });
    expect(counts()).toBe("+100…−0…");
    expect([stat(view.element, "additions"), stat(view.element, "deletions")]).toEqual(["+101…", "−0…"]);
  });

  it("does not mistake a full worktree name for both parts when Git shortened the index name", async () => {
    const path = "src/" + "a".repeat(50) + "/a";
    const index = " .../a | 100 +++++\n 1 file changed, 100 insertions(+)";
    const later = ` ${path} | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)`;
    const patch = [git(path), "@@ -0,0 +1,100 @@", ...Array(100).fill("+row")].join("\n");
    const statText = index + "\n" + later;
    const loadFile = vi.fn(async () => ({ file_path: path, truncated: true, stat: statText, patch }));
    const { element } = api.createDiffView({ ...split, files: [file(path, "AM")], patch, stat: statText }, { loadFile });
    const a = card(element, path);
    expect(one(a, "diff-file-counts").textContent).toBe("+100…−0…");
    expect(stat(element, "additions")).toBe("+100…");
    one(a, "diff-file-load").click(); await setImmediate();
    expect(one(a, "diff-file-counts").textContent).toBe("+101−1");
    expect(one(a, "diff-file-load-message").textContent).toContain("64 KiB");
  });

  it("does not revive a scaled index count from the worktree stat at the file cap", async () => {
    const patch = addition("a", "cut");
    const loadFile = vi.fn(async () => ({ file_path: "a", patch, truncated: true, stat: [
      " a | 1000 +++++", " 1 file changed, 1000 insertions(+)", " a | 2 +-", " 1 file changed, 1 insertion(+), 1 deletion(-)",
    ].join("\n") }));
    const a = card(api.createDiffView({ ...split, patch }, { loadFile }).element, "a");
    one(a, "diff-file-load").click(); await setImmediate();
    expect(one(a, "diff-file-load-message").textContent).toContain("64 KiB");
    expect(one(a, "diff-file-counts").textContent).toBe("+1001−1");
  });

  it("retries a missing second part, replaces the preview and restarts both line counters", async () => {
    const loadFile = vi.fn().mockResolvedValueOnce({ file_path: "a", available: false, patch: "" })
      .mockResolvedValueOnce({ structuredContent: { file_path: "a", patch: staged + "\n" + working } });
    const summary = { ...split, patch: staged + "\n" + addition("b", "部分") };
    const preview = api.createDiffView(summary).element;
    expect(card(preview, "a").textContent).toMatch(/可能.*工作区/u);
    expect(all(preview, "diff-file-load")).toEqual([]);
    const { element } = api.createDiffView(summary, { loadFile });
    const a = card(element, "a"), load = one(a, "diff-file-load");
    load.click(); await setImmediate();
    expect(load.textContent).toContain("重试");
    expect(one(a, "diff-line-add").textContent).toBe("1+暂存");
    load.click(); await setImmediate();
    expect(loadFile.mock.calls).toEqual([["a"], ["a"]]);
    expect(all(a, "diff-file-load")).toEqual([]);
    expect(one(a, "diff-file-load-message").textContent).toContain("已加载");
    expect(all(a, "diff-line").filter(row => row.dataset.diffKind !== "hunk").map(row => [
      one(row, "diff-old-line-number").textContent, one(row, "diff-new-line-number").textContent, one(row, "diff-line-code").textContent,
    ])).toEqual([["", "1", "暂存"], ["1", "", "暂存"], ["", "1", "工作区"]]);
    expect(one(a, "diff-file-counts").textContent).toBe("+2−1");
  });

  it("uses verified Git shortstat without counting filtered-out files or scaled signs", () => {
    const path = "large.ts";
    const truncated = { files: [file(path), file("untracked.ts", "??")], truncated: true, patch: addition(path, "preview") + "\n" };
    const own = api.createDiffView({ ...truncated, stat: " large.ts | 100 ++++--\n 1 file changed, 80 insertions(+), 20 deletions(-)" }).element;
    expect([stat(own, "additions"), stat(own, "deletions")]).toEqual(["+80", "−20"]);
    expect(one(card(own, path), "diff-file-additions").textContent).toBe("+80");
    const filtered = api.createDiffView({ ...truncated, stat: " large.ts | 100 ++++--\n 2 files changed, 999 insertions(+), 20 deletions(-)" }).element;
    expect([stat(filtered, "additions"), stat(filtered, "deletions")]).toEqual(["+1…", "−0…"]);
    expect(one(card(filtered, path), "diff-file-additions").textContent).toBe("+1…");
  });

  it("loads only selected files, accepts concurrent completions and keeps a 64 KiB cap visible", async () => {
    const first = deferred(), second = deferred();
    const load = vi.fn((path: string) => path === "a.ts" ? first.promise : second.promise);
    const { element } = api.createDiffView({ truncated: true, files: [file("a.ts"), file("b.ts")] }, { loadFile: load });
    const a = card(element, "a.ts"), b = card(element, "b.ts");
    expect(load).not.toHaveBeenCalled();
    one(element, "diff-collapse-all").click(); one(element, "diff-expand-all").click();
    expect(load).not.toHaveBeenCalled();
    const button = one(a, "diff-file-load");
    button.focus(); button.click(); button.click();
    one(b, "diff-file-load").click();
    expect(load.mock.calls).toEqual([["a.ts"], ["b.ts"]]);
    expect(a.dataset.diffLoadState).toBe("loading");
    expect(one(a, "diff-file-lines").attrs.get("aria-busy")).toBe("true");
    expect(one(a, "diff-file-load-message").attrs.get("role")).toBe("status");
    second.resolve({ file_path: "b.ts", patch: addition("b.ts", "second") });
    await setImmediate();
    expect(b.dataset.diffLoadState).toBe("loaded");
    expect(a.dataset.diffLoadState).toBe("loading");
    first.resolve({ file_path: "a.ts", patch: addition("a.ts", "first") + "\n+unfinished", truncated: true,
      stat: " a.ts | 10200 +++--\n 1 file changed, 10000 insertions(+), 200 deletions(-)" });
    await setImmediate();
    expect(a.dataset.diffLoadState).toBe("loaded");
    expect(one(a, "diff-line-add").textContent).toBe("1+first");
    expect(one(b, "diff-line-add").textContent).toBe("1+second");
    expect(one(a, "diff-file-load-message").textContent).toContain("64 KiB");
    expect(testDocument.activeElement).toBe(one(a, "diff-file-toggle"));
    expect(all(element, "diff-file-load")).toEqual([]);
    expect([stat(element, "additions"), stat(element, "deletions")]).toEqual(["+10001", "−200"]);
  });

  it("rejects unscoped, wrong-echo and wrong-body replies, leaving retry usable", async () => {
    const requested = "a.ts";
    const correct = addition(requested, "expected");
    const wrong = addition("b.ts", "foreign");
    const replies = [{ patch: correct }, { file_path: "b.ts", patch: correct }, { file_path: requested, patch: wrong },
      { file_path: requested, patch: correct + "\n" + wrong }, { file_path: requested, patch: correct + "\ndiff --git broken" },
      { file_path: requested, patch: [git(requested), "+++ b/b.ts", "@@ -0,0 +1 @@", "+foreign"].join("\n") }];
    const load = vi.fn<(path: string) => Promise<unknown>>();
    for (const reply of replies) { expect(api.diffPatchMatchesFile(reply, requested)).toBe(false); load.mockResolvedValueOnce(reply); }
    load.mockRejectedValueOnce(new Error("temporary")).mockResolvedValueOnce({ file_path: requested, patch: correct });
    const { element } = api.createDiffView({ truncated: true, files: [file(requested)] }, { loadFile: load });
    const target = card(element, requested), button = one(target, "diff-file-load");
    for (const _reply of replies) {
      button.click(); await setImmediate();
      expect(target.dataset.diffLoadState).toBe("error");
      expect(one(target, "diff-file-load-message").textContent).toContain("未匹配请求文件");
      expect(button.attrs.has("aria-disabled")).toBe(false);
      expect(all(target, "diff-line")).toEqual([]);
    }
    button.click(); await setImmediate();
    expect(one(target, "diff-file-load-message").textContent).toContain("加载 Diff 失败");
    button.click(); await setImmediate();
    expect(target.dataset.diffLoadState).toBe("loaded");
    expect(one(target, "diff-line-add").textContent).toContain("expected");
    expect(api.diffPatchMatchesFile({ structuredContent: { file_path: requested, patch: "" } }, requested)).toBe(true);
    expect(api.diffPatchMatchesFile({ file_path: requested, patch: correct }, requested)).toBe(true);
  });

  it("preserves the visible prefix of a 70,000-character line at the single-file cap", async () => {
    const filePath = "long.ts";
    const long = "x".repeat(70_000);
    for (const [mark, kind, range, old, next] of [
      ["+", "add", "@@ -0,0 +1 @@", "", "1"],
      ["-", "delete", "@@ -3 +0,0 @@", "3", ""],
      [" ", "context", "@@ -3 +5 @@", "3", "5"],
    ] as const) {
      const header = git(filePath) + "\n" + range + "\n" + mark;
      const patch = (header + long).slice(0, 64 * 1024);
      const loadFile = vi.fn(async () => ({ file_path: filePath, patch, truncated: true }));
      const { element } = api.createDiffView({ files: [file(filePath)], truncated: true }, { loadFile });
      const target = card(element, filePath);
      one(target, "diff-file-load").click(); await setImmediate();
      const row = one(target, "diff-line-" + kind);
      expect(one(row, "diff-line-code").textContent).toBe(long.slice(0, patch.length - header.length));
      expect(one(row, "diff-old-line-number").textContent).toBe(old);
      expect(one(row, "diff-new-line-number").textContent).toBe(next);
      expect(target.dataset.diffLoadState).toBe("loaded");
      expect(one(target, "diff-file-load-message").textContent).toContain("64 KiB");
    }
  });

  it("discards late replies after payload replacement, host scope change and disposal", async () => {
    const path = "same.ts"; const summary = { truncated: true, files: [file(path)] };
    const scope = vi.fn(() => true);
    const old = deferred(), wrongScope = deferred(), disposed = deferred();
    const load = vi.fn<(path: string) => Promise<unknown>>().mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(wrongScope.promise).mockReturnValueOnce(disposed.promise);
    const view = api.createDiffView(summary, { loadFile: load, requestKey: "workspace-A/board-1/task-1@7", isRequestCurrent: scope });
    function request() { const target = card(view.element, path); one(target, "diff-file-load").click(); return target; }
    const replaced = request();
    view.setPayload(summary);
    old.resolve({ file_path: path, patch: addition(path, "from old payload") }); await setImmediate();
    expect(card(view.element, path)).not.toBe(replaced);
    expect(all(replaced, "diff-line")).toEqual([]);
    expect(all(view.element, "diff-line")).toEqual([]);
    const stale = request();
    scope.mockReturnValue(false);
    wrongScope.resolve({ file_path: path, patch: addition(path, "from old scope") }); await setImmediate();
    expect(scope).toHaveBeenCalledWith("workspace-A/board-1/task-1@7");
    expect(all(stale, "diff-line")).toEqual([]);
    scope.mockReturnValue(true); view.setPayload(summary);
    const closed = request(); view.destroy();
    disposed.resolve({ file_path: path, patch: addition(path, "from destroyed view") }); await setImmediate();
    expect(view.element.children).toEqual([]);
    expect(all(closed, "diff-line")).toEqual([]);
  });

  it("ships explicit wrap, red/green, number-gutter and high-contrast styles", () => {
    const css = readFileSync(new URL("../ui/diff-view.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.diff-wrap \.diff-line-code \{ white-space: pre-wrap; overflow-wrap: anywhere;/u);
    expect(css).toMatch(/\.diff-line-add \{[^}]*var\(--green\) 14%/u);
    expect(css).toMatch(/\.diff-line-delete \{[^}]*var\(--red\) 14%/u);
    expect(css).toMatch(/font-variant-ligatures: none; font-feature-settings: "liga" 0, "calt" 0/u);
    expect(css).toMatch(/font-variant-numeric: tabular-nums; user-select: none/u);
    expect(css).toMatch(/font-size: 12\.5px; line-height: 1\.55/u);
    expect(css).toContain("prefers-reduced-transparency: reduce");
    expect(css).toContain("prefers-contrast: more");
    expect(css).toContain("forced-colors: active");
  });
});

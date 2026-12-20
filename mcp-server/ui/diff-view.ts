/** Per-file unified diff reader. Network, cache and editor URLs belong to the host. */
export interface DiffViewOptions {
  compact?: boolean;
  openFile?: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  loadFile?: (filePath: string) => Promise<unknown>;
  requestKey?: string;
  isRequestCurrent?: (requestKey: string) => boolean;
}

export interface DiffView {
  element: HTMLElement;
  setPayload: (payload: unknown) => void;
  reveal: (filePath: string) => void;
  destroy: () => void;
}

type Status = "M" | "A" | "D" | "R" | "??";
type Kind = "add" | "delete" | "context" | "hunk" | "meta" | "binary";
type Payload = Record<string, unknown>;
interface Line { kind: Kind; text: string; old?: number; next?: number }
interface Counts { additions: number; deletions: number }
interface FilePatch extends Counts { path: string; header: string; status: Status; lines: Line[]; consistent: boolean }
interface FileDiff { path: string; status: Status; patch?: FilePatch; counts?: Counts; directory: boolean; incomplete: boolean }

function record(value: unknown): Payload | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : undefined;
}

function payloadOf(value: unknown): Payload {
  const outer = record(value);
  return record(outer?.structuredContent) ?? outer ?? {};
}

function string(value: unknown): string { return typeof value === "string" ? value : ""; }

/** Fixed summary limits are not Git failures and do not become retry actions. */
export function diffCoverageNote(payload: Payload): string {
  return [
    payload.scopes_omitted === true && "汇总未覆盖全部写域，不能据此判断其他写域是否有变更。",
    payload.files_omitted === true && "文件列表有省略，Git 状态仅返回前 200 项。",
    payload.directories_collapsed === true && "未跟踪目录已折叠，目录内文件未逐项列出。",
  ].filter(Boolean).join("");
}

// Git quotes paths with whitespace escapes or octal UTF-8 bytes. Spaces alone
// do not require quotes, so splitting a diff header on whitespace loses names.
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[\\"abfnrtv]/gu, (escaped) => {
    if (escaped.length > 2) {
      return new TextDecoder().decode(Uint8Array.from(escaped.slice(1).split("\\"), octal => Number.parseInt(octal, 8)));
    }
    const controls: Record<string, string> = { a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
    return controls[escaped.slice(1)] ?? escaped.slice(1);
  });
}

function headerPath(header: string): string {
  const pair = header.slice(11);
  const midpoint = (pair.length - 1) / 2;
  // Equal unquoted names can themselves contain the separator ' b/'.
  if (Number.isInteger(midpoint) && pair.startsWith("a/") && pair.slice(midpoint) === " b/" + pair.slice(2, midpoint)) {
    return pair.slice(2, midpoint);
  }
  const match = /^(?:"a\/(?:[^"\\]|\\.)*"|a\/.+?) ("b\/(?:[^"\\]|\\.)*"|b\/.+)$/u.exec(pair);
  return match?.[1] ? unquote(match[1]).slice(2) : "";
}

function parsePatch(patch: string, truncated: boolean) {
  const input = patch.split("\n");
  const tail = truncated ? input.at(-1) ?? "" : "";
  const nextHeader = tail !== "" && ("diff --git ".startsWith(tail) || tail.startsWith("diff --git "));
  const files: FilePatch[] = [];
  let file: FilePatch | undefined;
  let malformed = false;
  let old = 0, next = 0, oldLeft = 0, nextLeft = 0;
  let seenHunk = false, binary = false;
  for (const [index, line] of input.entries()) {
    const syntax = line.endsWith("\r") ? line.slice(0, -1) : line;
    // Only complete metadata may identify a file. An already-open hunk can
    // still show the prefix of a capped source line using its known numbering.
    if (tail && index === input.length - 1 && (!file || !seenHunk || binary || !/^[ +\-]/u.test(syntax))) break;
    if (syntax.startsWith("diff --git ")) {
      const path = headerPath(syntax);
      file = path ? { path, header: syntax, status: "M", lines: [], additions: 0, deletions: 0, consistent: true } : undefined;
      if (file) files.push(file);
      else malformed = true;
      oldLeft = nextLeft = 0;
      seenHunk = binary = false;
      continue;
    }
    if (!file) { if (syntax) malformed = true; continue; }
    if (binary) continue;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(syntax);
    if (hunk) {
      seenHunk = true;
      old = Number(hunk[1]); oldLeft = Number(hunk[2] ?? 1);
      next = Number(hunk[3]); nextLeft = Number(hunk[4] ?? 1);
      file.lines.push({ kind: "hunk", text: syntax });
      continue;
    }
    if (seenHunk) {
      if (oldLeft > 0 && nextLeft > 0 && syntax.startsWith(" ")) {
        file.lines.push({ kind: "context", text: syntax.slice(1), old: old++, next: next++ });
        oldLeft--; nextLeft--;
      } else if (oldLeft > 0 && syntax.startsWith("-")) {
        file.lines.push({ kind: "delete", text: syntax.slice(1), old: old++ });
        oldLeft--; file.deletions++;
      } else if (nextLeft > 0 && syntax.startsWith("+")) {
        file.lines.push({ kind: "add", text: syntax.slice(1), next: next++ });
        nextLeft--; file.additions++;
      } else if (syntax === "\\ No newline at end of file") {
        file.lines.push({ kind: "meta", text: syntax });
      }
      continue;
    }
    if (syntax.startsWith("new file mode ") || syntax === "--- /dev/null") file.status = "A";
    if (syntax.startsWith("deleted file mode ") || syntax === "+++ /dev/null") file.status = "D";
    if (syntax.startsWith("rename from ") || syntax.startsWith("rename to ")) file.status = "R";
    if (syntax.startsWith("rename to ") || syntax.startsWith("copy to ")) {
      const path = unquote(syntax.slice(syntax.indexOf(" to ") + 4));
      file.consistent &&= file.path === path || file.header.endsWith(" b/" + path);
      file.path = path;
    }
    if (syntax.startsWith("+++ ") && syntax !== "+++ /dev/null") {
      const destination = unquote(syntax.slice(4).split("\t", 1)[0] ?? "");
      file.consistent &&= destination === "b/" + file.path;
    }
    if (syntax.startsWith("Binary files ") || syntax === "GIT binary patch") {
      file.lines.push({ kind: "binary", text: "二进制文件，无法显示文本 Diff。" });
      binary = true;
    } else if (syntax && !/^(?:index |--- |\+\+\+ )/u.test(syntax)) {
      file.lines.push({ kind: "meta", text: syntax });
    }
  }
  return { sections: files, malformed, incompletePath: truncated && !nextHeader ? files.at(-1)?.path : undefined };
}

function matchingFilePatch(payload: Payload, filePath: string): FilePatch[] | undefined {
  if (payload.file_path !== filePath || typeof payload.patch !== "string") return undefined;
  if (!payload.patch) return [];
  const { sections, malformed } = parsePatch(payload.patch, payload.truncated === true);
  return !malformed && sections.length && sections.every(part => part.path === filePath && part.consistent) ? sections : undefined;
}

/** Validate before caching; a mismatched response must never poison retries. */
export function diffPatchMatchesFile(reply: unknown, filePath: string): boolean {
  const payload = payloadOf(reply);
  return record(reply)?.isError !== true && payload.available !== false && matchingFilePatch(payload, filePath) !== undefined;
}

function fileStatus(raw: unknown, patch?: FilePatch): Status {
  const status = string(raw);
  if (status === "??") return status;
  if (patch && patch.status !== "M") return patch.status;
  if (status.includes("R")) return "R";
  if (status.includes("D")) return "D";
  if (status.includes("A")) return "A";
  return "M";
}

function statCounts(stat: string) {
  const paths = new Map<string, Counts>();
  const scaled = new Set<string>();
  const names: string[][] = [];
  let changed = 0;
  let total: Counts | undefined;
  for (const line of stat.split(/\r?\n/u)) {
    const entry = /^\s*(.+?)\s+\|\s+(?:(\d+)\s*([+-]*)|Bin .*)$/u.exec(line);
    if (entry?.[1]) {
      const name = unquote(entry[1]);
      const aliases = [name];
      // Git condenses renames to dir/{old => new}/name or old => new.
      if (name.includes(" => ")) {
        const renamed = name.replace(/\{[^{}]+? => ([^{}]+)\}/u, "$1");
        aliases.push(renamed === name ? name.slice(name.lastIndexOf(" => ") + 4) : renamed);
      }
      names.push(aliases);
      const marks = entry[3] ?? "";
      // With a scaled histogram neither the number of signs nor their ratio is
      // an exact per-file count. Binary entries do not have text line changes.
      if (entry[2] === undefined || marks.length === Number(entry[2])) {
        const additions = marks.split("+").length - 1;
        for (const alias of aliases) {
          const prev = paths.get(alias);
          paths.set(alias, { additions: (prev?.additions ?? 0) + additions, deletions: (prev?.deletions ?? 0) + marks.length - additions });
        }
      } else for (const alias of aliases) scaled.add(alias);
    }
    const footer = /^\s*(\d+) files? changed\b/u.exec(line);
    if (footer) {
      changed += Number(footer[1]);
      const additions = Number(/(\d+) insertions?\(\+\)/u.exec(line)?.[1] ?? 0);
      const deletions = Number(/(\d+) deletions?\(-\)/u.exec(line)?.[1] ?? 0);
      total = { additions: (total?.additions ?? 0) + additions, deletions: (total?.deletions ?? 0) + deletions };
    }
  }
  // A later exact worktree row cannot restore a scaled index row for the same path.
  for (const alias of scaled) paths.delete(alias);
  // A filtered or stat-truncated footer can still count omitted paths.
  return { paths, names, total: changed === names.length ? total : undefined };
}

function mergePatches(sections: FilePatch[]): Map<string, FilePatch> {
  const files = new Map<string, FilePatch>();
  for (const part of sections) {
    const old = files.get(part.path);
    files.set(part.path, old ? { ...part, status: old.status !== "M" ? old.status : part.status,
      lines: old.lines.concat(part.lines), additions: old.additions + part.additions, deletions: old.deletions + part.deletions } : part);
  }
  return files;
}

function summarize(payload: Payload) {
  const rawPatch = string(payload.patch);
  const { sections, incompletePath } = parsePatch(rawPatch, payload.truncated === true);
  const patches = mergePatches(sections);
  const splitPatch = payload.split_patch === true && payload.truncated === true;
  const stat = string(payload.stat);
  const stats = statCounts(stat);
  // The two Git invocations can abbreviate the same path differently. Never
  // attribute a single row to both parts if the stat is ambiguous or capped.
  if (splitPatch && (!stats.total || payload.stat_truncated === true || stat.endsWith("… (stat 已截断)")
    || stats.names.some(aliases => aliases.some(name => name.startsWith("..."))))) {
    stats.paths.clear();
    stats.total = undefined;
  }
  const files = new Map<string, FileDiff>();
  const add = (path: string, status: unknown): void => {
    if (!path || files.has(path)) return;
    const patch = patches.get(path);
    const badge = fileStatus(status, patch);
    const directory = badge === "??" && path.endsWith("/");
    // Untracked entries have no Git patch. On an unborn branch a path already
    // seen in the index diff can appear again after the summary byte limit.
    const incomplete = payload.truncated === true && !directory
      && (patch ? splitPatch || path === incompletePath : badge !== "??");
    files.set(path, { path, status: badge, patch, directory, incomplete, counts: (!incomplete ? patch : undefined)
      ?? stats.paths.get(path) ?? (badge === "??" ? { additions: 0, deletions: 0 } : undefined) });
  };
  if (Array.isArray(payload.files)) for (const rawFile of payload.files) {
    const file = record(rawFile);
    add(string(file?.path), file?.status);
  }
  for (const section of sections) add(section.path, section.status);
  const knownStats = new Set(stats.names.map(aliases => aliases.find(path => files.has(path))));
  const unknown = [...files.values()].filter(file => file.counts === undefined);
  const total = !knownStats.has(undefined) && unknown.every(file => knownStats.has(file.path)) ? stats.total : undefined;
  if (total && unknown.length === 1 && unknown[0]) {
    const counts = { ...total };
    for (const file of files.values()) {
      counts.additions -= file.counts?.additions ?? 0;
      counts.deletions -= file.counts?.deletions ?? 0;
    }
    const file = unknown[0];
    if (counts.additions >= (file.patch?.additions ?? 0) && counts.deletions >= (file.patch?.deletions ?? 0)) file.counts = counts;
  }
  // Older hosts omitted the file list. Show the first Git header as a
  // diagnostic without putting the original patch in the compact overview.
  const legacyHeader = !Array.isArray(payload.files) ? sections[0]?.header : undefined;
  return { files: [...files.values()], total, legacyHeader, splitPatch };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, value?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(label: string, className: string, action: string): HTMLButtonElement {
  const node = element("button", className, label);
  node.type = "button";
  node.dataset.diffAction = action;
  return node;
}

function lineRow(line: Line): HTMLElement {
  const row = element("div", "diff-line diff-line-" + line.kind);
  row.dataset.diffKind = line.kind;
  row.append(
    element("span", "diff-old-line-number", line.old === undefined ? "" : String(line.old)),
    element("span", "diff-new-line-number", line.next === undefined ? "" : String(line.next)),
    element("span", "diff-line-sign", line.kind === "add" ? "+" : line.kind === "delete" ? "-" : ""),
    element("code", "diff-line-code", line.text),
  );
  return row;
}

function signed(value: number | undefined, sign: string, partial?: number): string {
  return value !== undefined ? sign + String(value) : partial !== undefined ? sign + String(partial) + "…" : sign + "?";
}

function fileMetadata(file: FileDiff): { status: HTMLElement; counts: HTMLElement; updateCounts: () => void } {
  const status = element("span", "diff-file-status", file.status);
  status.dataset.diffStatus = file.status;
  const labels: Record<Status, string> = { M: "已修改", A: "已新增", D: "已删除", R: "已重命名", "??": "未跟踪" };
  status.title = labels[file.status];
  const plus = element("span", "diff-file-additions");
  const minus = element("span", "diff-file-deletions");
  const counts = element("span", "diff-file-counts");
  const updateCounts = (): void => {
    plus.textContent = signed(file.counts?.additions, "+", file.patch?.additions);
    minus.textContent = signed(file.counts?.deletions, "−", file.patch?.deletions);
  };
  updateCounts();
  counts.append(plus, minus);
  return { status, counts, updateCounts };
}

interface FileCard { element: HTMLElement; setOpen: (open: boolean) => void }
let nextViewId = 0;

export function createDiffView(initialPayload: unknown, options: DiffViewOptions = {}): DiffView {
  const root = element("section", "diff-view diff-scroll");
  root.dataset.diffMode = options.compact ? "compact" : "full";
  root.dataset.diffWrap = "false";
  root.setAttribute("aria-label", options.compact ? "变更 Diff 概览" : "按文件变更 Diff");
  const prefix = "diff-view-" + (++nextViewId) + "-file-";
  const overview = element("div", "diff-overview");
  const stats = element("div", "diff-overview-stats");
  const stat = (name: string, label: string): HTMLElement => {
    const result = element("strong", "diff-stat-value diff-stat-" + name);
    result.dataset.diffStat = name;
    result.dataset.diffStatValue = name;
    const item = element("span", "diff-stat-item");
    item.append(element("span", "diff-stat-label", label), result);
    stats.append(item);
    return result;
  };
  const filesStat = stat("files", "文件"), plusStat = stat("additions", "新增"), minusStat = stat("deletions", "删除");
  const summaryNote = element("p", "diff-truncated-note");
  const legacyHeader = element("code", "diff-legacy-header");
  overview.append(element("h3", "diff-overview-title", "变更 Diff"), stats, summaryNote, legacyHeader);
  root.append(overview);

  const directory = element("ul", "diff-file-nav-list");
  const list = element("div", "diff-files");
  const cards = new Map<string, FileCard>();
  const expanded = new Map<string, boolean>();
  let generation = 0, destroyed = false;
  let detachWrapPreference: (() => void) | undefined;
  let files: FileDiff[] = [];
  let total: Counts | undefined;
  let coverageNote = "";
  const hostCurrent = (): boolean => !destroyed && (options.isRequestCurrent?.(options.requestKey ?? "") ?? true);

  function reveal(path: string): void {
    const card = cards.get(path);
    if (!card || destroyed) return;
    card.setOpen(true);
    card.element.scrollIntoView?.({ block: "start", behavior: "instant" });
    card.element.focus?.({ preventScroll: true });
  }

  if (!options.compact) {
    const controls = element("div", "diff-toolbar");
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", "Diff 阅读控制");
    const wrapButton = button("自动换行", "diff-wrap-toggle", "toggle-wrap");
    const narrow = globalThis.matchMedia?.("(max-width: 680px)");
    let preference: boolean | undefined;
    const shouldWrap = (): boolean => preference ?? narrow?.matches ?? false;
    const syncWrap = (): void => {
      if (destroyed) return;
      const wrap = shouldWrap();
      wrapButton.setAttribute("aria-pressed", String(wrap));
      wrapButton.title = wrap ? "切换为横向滚动" : "切换为自动换行";
      root.dataset.diffWrap = String(wrap);
      root.classList.toggle("diff-wrap", wrap);
      root.classList.toggle("diff-scroll", !wrap);
    };
    narrow?.addEventListener?.("change", syncWrap);
    detachWrapPreference = () => narrow?.removeEventListener?.("change", syncWrap);
    syncWrap();
    wrapButton.addEventListener("click", () => {
      preference = !shouldWrap();
      syncWrap();
    });
    const expand = button("全部展开", "diff-expand-all", "expand-all");
    const collapse = button("全部折叠", "diff-collapse-all", "collapse-all");
    expand.addEventListener("click", () => { for (const card of cards.values()) card.setOpen(true); });
    collapse.addEventListener("click", () => { for (const card of cards.values()) card.setOpen(false); });
    controls.append(wrapButton, expand, collapse);
    const nav = element("nav", "diff-file-nav");
    nav.setAttribute("aria-label", "变更文件目录");
    nav.append(directory);
    root.append(controls, nav);
  }
  root.append(list);

  function updateStats(): void {
    if (coverageNote) {
      // Patch headers may add paths, but cannot prove the status list is complete.
      filesStat.textContent = `已列 ${files.length} 项`;
      plusStat.textContent = "+?";
      minusStat.textContent = "−?";
      return;
    }
    filesStat.textContent = String(files.length);
    const sum = { additions: 0, deletions: 0 };
    for (const file of files) {
      sum.additions += file.counts?.additions ?? file.patch?.additions ?? 0;
      sum.deletions += file.counts?.deletions ?? file.patch?.deletions ?? 0;
    }
    const exact = files.every(file => file.counts !== undefined) ? sum
      : total && total.additions >= sum.additions && total.deletions >= sum.deletions ? total : undefined;
    plusStat.textContent = signed(exact?.additions, "+", sum.additions);
    minusStat.textContent = signed(exact?.deletions, "−", sum.deletions);
  }

  function editorButton(file: FileDiff): HTMLButtonElement {
    const open = button("↗", "diff-file-editor", "open-editor");
    open.dataset.filePath = file.path;
    open.title = "在编辑器中打开 " + file.path;
    open.setAttribute("aria-label", open.title);
    open.disabled = !options.openFile;
    open.addEventListener("click", () => { if (hostCurrent()) options.openFile?.(file.path); });
    return open;
  }

  function appendCompact(file: FileDiff): void {
    const { status, counts } = fileMetadata(file);
    const select = file.directory ? undefined : options.onSelectFile;
    const name = select ? button("", "diff-file-select", "select-file") : element("div", "diff-file-select");
    name.dataset.filePath = file.path;
    name.dataset.status = file.status;
    if (select) {
      name.setAttribute("aria-label", "查看 " + file.path + " 的 Diff");
      name.addEventListener("click", () => { if (hostCurrent()) select(file.path); });
    }
    name.append(status, element("span", "diff-file-path", file.path), counts);
    // Keep the two-column layout without offering an editor action for a directory.
    list.append(file.directory ? element("span", "diff-file-kind", "目录") : editorButton(file), name);
  }

  function appendCard(file: FileDiff, index: number, splitPatch: boolean): void {
    const card = element("article", "diff-file-card diff-file");
    card.id = prefix + index;
    card.dataset.filePath = file.path;
    card.dataset.status = file.status;
    card.tabIndex = -1;
    const { status, counts, updateCounts } = fileMetadata(file);
    const heading = element("h4", "diff-file-path", file.path);
    heading.id = card.id + "-heading";
    card.setAttribute("aria-labelledby", heading.id);
    const header = element("div", "diff-file-header");
    const toggle = button("", "diff-file-toggle", "toggle-file");
    toggle.dataset.filePath = file.path;
    header.append(status, heading, counts, toggle);
    const body = element("div", "diff-file-body");
    body.id = card.id + "-body";
    toggle.setAttribute("aria-controls", body.id);
    const content = element("div", "diff-file-lines");
    content.tabIndex = 0;
    content.setAttribute("role", "region");
    content.setAttribute("aria-label", file.path + " 的逐行 Diff（旧行号、新行号）");
    const message = element("p", "diff-file-load-message");
    message.setAttribute("role", "status");
    body.append(content, message);
    if (!file.directory) card.append(editorButton(file));
    card.append(header, body);

    function paint(): void {
      content.replaceChildren();
      for (const line of file.patch?.lines ?? []) content.append(lineRow(line));
      content.hidden = !(file.patch?.lines.length);
    }
    paint();
    if (file.directory) message.textContent = "未跟踪目录，目录内文件已折叠。";
    else if (file.status === "??" && !file.patch) message.textContent = "未跟踪文件，没有对应的 Git 补丁。";
    else if (file.incomplete && !file.patch) message.textContent = "此文件未包含在汇总 Diff 中。";
    else if (file.incomplete) message.textContent = splitPatch
      ? "汇总已截断，此文件可能缺少暂存或工作区变更。" : "此文件预览已截断。";
    else if (content.hidden) message.textContent = "此文件没有可显示的文本变更。";

    const loader = options.loadFile;
    if (file.incomplete && loader) {
      const load = button("按需加载此文件 Diff", "diff-file-load", "load-file");
      load.dataset.filePath = file.path;
      const loadLabel = "按需加载 " + file.path + " 的 Diff";
      load.setAttribute("aria-label", loadLabel);
      const fail = (copy: string): void => {
        card.dataset.diffLoadState = "error";
        content.removeAttribute("aria-busy");
        load.removeAttribute("aria-disabled");
        load.textContent = "重试加载此文件 Diff";
        load.setAttribute("aria-label", "重试加载 " + file.path + " 的 Diff");
        message.textContent = copy;
      };
      load.addEventListener("click", async () => {
        if (!hostCurrent() || card.dataset.diffLoadState === "loading" || card.dataset.diffLoadState === "loaded") return;
        const startedIn = generation;
        const applies = (): boolean => startedIn === generation && hostCurrent();
        card.dataset.diffLoadState = "loading";
        load.setAttribute("aria-disabled", "true");
        content.setAttribute("aria-busy", "true");
        message.textContent = "正在加载 Diff…";
        try {
          const reply = await loader(file.path);
          if (!applies()) return;
          const detail = payloadOf(reply);
          if (detail.file_path !== file.path) { fail("Diff 响应未匹配请求文件，请重试。"); return; }
          if (record(reply)?.isError === true || detail.available === false) { fail("加载 Diff 失败，请重试。"); return; }
          const patches = matchingFilePatch(detail, file.path);
          if (!patches) {
            fail("Diff 响应未匹配请求文件，请重试。"); return;
          }
          file.patch = mergePatches(patches).get(file.path);
          file.incomplete = detail.truncated === true;
          const stats = statCounts(string(detail.stat));
          const statMatches = stats.names.every(aliases => aliases.some(path => path === file.path
            || (path.startsWith("...") && path.length > 3 && file.path.endsWith(path.slice(3)))));
          file.counts = (!file.incomplete ? file.patch ?? { additions: 0, deletions: 0 } : undefined)
            ?? (splitPatch ? undefined : stats.paths.get(file.path)) ?? (statMatches ? stats.total : undefined) ?? file.counts;
          paint();
          updateCounts();
          updateStats();
          content.removeAttribute("aria-busy");
          card.dataset.diffLoadState = "loaded";
          message.textContent = file.incomplete ? "此文件 Diff 已截断至 64 KiB。"
            : content.hidden ? string(detail.message) || "此文件没有可显示的文本变更。" : "已加载此文件 Diff。";
          if (document.activeElement === load) toggle.focus?.({ preventScroll: true });
          load.remove();
        } catch {
          if (applies()) fail("加载 Diff 失败，请重试。");
        }
      });
      body.append(load);
    }

    const setOpen = (open: boolean): void => {
      expanded.set(file.path, open);
      body.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "折叠" : "展开";
      toggle.setAttribute("aria-label", (open ? "折叠 " : "展开 ") + file.path);
    };
    setOpen(expanded.get(file.path) ?? true);
    toggle.addEventListener("click", () => setOpen(body.hidden));
    cards.set(file.path, { element: card, setOpen });
    list.append(card);
    const link = element("a", "diff-file-nav-link", file.status + " " + file.path);
    link.href = "#" + card.id;
    link.dataset.diffFilePath = file.path;
    link.addEventListener("click", event => { event.preventDefault(); reveal(file.path); });
    const entry = element("li", "diff-file-nav-item");
    entry.append(link);
    directory.append(entry);
  }

  function setPayload(value: unknown): void {
    if (destroyed) return;
    generation++;
    const payload = payloadOf(value);
    const summary = summarize(payload);
    files = summary.files;
    total = summary.total;
    list.replaceChildren();
    directory.replaceChildren();
    cards.clear();
    const paths = new Set(files.map(file => file.path));
    for (const path of expanded.keys()) if (!paths.has(path)) expanded.delete(path);
    const { splitPatch } = summary;
    files.forEach((file, index) => options.compact ? appendCompact(file) : appendCard(file, index, splitPatch));
    legacyHeader.hidden = summary.legacyHeader === undefined;
    legacyHeader.textContent = summary.legacyHeader ?? "";
    const truncated = payload.truncated === true;
    coverageNote = diffCoverageNote(payload);
    summaryNote.hidden = !coverageNote && !truncated;
    summaryNote.textContent = coverageNote;
    if (truncated) {
      summaryNote.textContent += splitPatch ? "汇总 Diff 已截断，已显示的文件也可能缺少工作区变更。" : "汇总 Diff 已截断。";
      if (options.loadFile && files.some(file => file.incomplete)) {
        summaryNote.textContent += options.compact ? "可在全屏按需加载文件。" : "可按需加载未完整显示的文件。";
      }
    }
    updateStats();
  }

  setPayload(initialPayload);
  return { element: root, setPayload, reveal, destroy: () => {
    if (destroyed) return;
    destroyed = true;
    generation++;
    detachWrapPreference?.();
    cards.clear();
    root.replaceChildren();
  } };
}

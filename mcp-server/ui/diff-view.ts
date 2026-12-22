import { backendMessage } from "./snapshot-reader.js";
import { refreshReaderCopy, setReaderCopy } from "./reading-mode.js";
import { t } from "./i18n/index.js";
/** Per-file unified diff reader. Network, cache and editor URLs belong to the host. */
export interface DiffViewOptions {
  compact?: boolean;
  hideTitle?: boolean;
  openFile?: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  loadFile?: (filePath: string) => Promise<unknown>;
  requestKey?: string;
  isRequestCurrent?: (requestKey: string) => boolean;
}

export interface DiffView {
  refreshLocale: () => void;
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
    payload.scopes_omitted === true && t("diff.diffCoverageNote.copy"),
    payload.files_omitted === true && t("diff.diffCoverageNote.copy2"),
    payload.directories_collapsed === true && t("diff.diffCoverageNote.copy3"),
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
      file.lines.push({ kind: "binary", text: t("diff.parsePatch.text") });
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
  if (splitPatch && (!stats.total || payload.stat_truncated === true || /… \(stat 已截断\)$/u.test(stat)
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
    files.set(path, { path, status: badge, patch, directory, incomplete, counts: (!incomplete ? patch : undefined) ?? stats.paths.get(path) });
  };
  if (Array.isArray(payload.files)) for (const rawFile of payload.files) {
    const file = record(rawFile);
    add(string(file?.path), file?.status);
  }
  for (const section of sections) add(section.path, section.status);
  const knownStats = new Set(stats.names.map(aliases => aliases.find(path => files.has(path))));
  // A status-only untracked entry has no line counts of its own and does not
  // contribute to Git's patch/stat totals.
  const entries = [...files.values()];
  const diffFiles = entries.filter(file => file.status !== "??" || file.patch || knownStats.has(file.path) || file.counts);
  const unknown = diffFiles.filter(file => file.counts === undefined);
  const total = !knownStats.has(undefined) && unknown.every(file => knownStats.has(file.path)) ? stats.total : undefined;
  if (total && unknown.length === 1 && unknown[0]) {
    const counts = { ...total };
    for (const file of diffFiles) {
      counts.additions -= file.counts?.additions ?? 0;
      counts.deletions -= file.counts?.deletions ?? 0;
    }
    const file = unknown[0];
    if (counts.additions >= (file.patch?.additions ?? 0) && counts.deletions >= (file.patch?.deletions ?? 0)) file.counts = counts;
  }
  // Older hosts omitted the file list. Show the first Git header as a
  // diagnostic without putting the original patch in the compact overview.
  const legacyHeader = !Array.isArray(payload.files) ? sections[0]?.header : undefined;
  return { files: entries, diffFiles, total, legacyHeader, splitPatch };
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

function fileMetadata(file: FileDiff, exactCountsOnly = false): { status: HTMLElement; counts: HTMLElement; updateCounts: () => void } {
  const status = element("span", "diff-file-status", file.status);
  status.dataset.diffStatus = file.status;
  const labels = { M: "diff.fileMetadata.m", A: "diff.fileMetadata.a", D: "diff.fileMetadata.d", R: "diff.fileMetadata.r", "??": "diff.fileMetadata.message" } as const;
  setReaderCopy(status, "title", () => t(labels[file.status]));
  const plus = element("span", "diff-file-additions");
  const minus = element("span", "diff-file-deletions");
  const counts = element("span", "diff-file-counts");
  const updateCounts = (): void => {
    counts.hidden = exactCountsOnly && file.counts === undefined;
    plus.textContent = counts.hidden ? "" : signed(file.counts?.additions, "+", file.patch?.additions);
    minus.textContent = counts.hidden ? "" : signed(file.counts?.deletions, "−", file.patch?.deletions);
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
  setReaderCopy(root, "aria-label", () => options.compact ? t("diff.createDiffView.setAttribute") : t("diff.createDiffView.setAttribute2"));
  const prefix = "diff-view-" + (++nextViewId) + "-file-";
  const overview = element("div", "diff-overview");
  const bar = element("div", "diff-overview-bar");
  const stats = element("div", "diff-overview-stats");
  const stat = (name: string, label: () => string): HTMLElement => {
    const result = element("strong", "diff-stat-value diff-stat-" + name);
    result.dataset.diffStat = name;
    result.dataset.diffStatValue = name;
    const item = element("span", "diff-stat-item");
    item.append(setReaderCopy(element("span", "diff-stat-label"), null, label), result);
    stats.append(item);
    return result;
  };
  const filesStat = stat("files", () => t("diff.createDiffView.filesStat")), plusStat = stat("additions", () => t("diff.createDiffView.plusStat")), minusStat = stat("deletions", () => t("diff.createDiffView.minusStat"));
  const summaryNote = element("p", "diff-truncated-note");
  const legacyHeader = element("code", "diff-legacy-header");
  if (!options.hideTitle) overview.append(setReaderCopy(element("h3", "diff-overview-title"), null, () => t("drawer.buildTaskDetail.diffSection")));
  bar.append(stats);
  overview.append(bar, summaryNote, legacyHeader);
  root.append(overview);

  const directoryDetails = element("details", "diff-file-nav-details");
  const directorySummary = element("summary", "diff-file-nav-summary");
  const directory = element("nav", "diff-file-nav");
  const filter = element("input", "diff-file-nav-filter");
  const emptyFilter = setReaderCopy(element("p", "diff-file-nav-empty"), null, () => t("diff.fileDirectory.noMatches"));
  const groups = new Map<string, { section: HTMLElement; list: HTMLUListElement; entries: { searchPath: string; row: HTMLLIElement }[] }>();
  const list = element("div", "diff-files");
  const cards = new Map<string, FileCard>();
  const expanded = new Map<string, boolean>();
  let generation = 0, destroyed = false;
  let detachWrapPreference: (() => void) | undefined;
  let files: FileDiff[] = [], diffFiles: FileDiff[] = [];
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

  function filterDirectory(): void {
    const query = filter.hidden ? "" : filter.value.trim().toLowerCase();
    let hasMatches = false;
    for (const { section, entries } of groups.values()) {
      let groupMatches = false;
      for (const { row, searchPath } of entries) {
        row.hidden = !searchPath.includes(query);
        groupMatches ||= !row.hidden;
      }
      section.hidden = !groupMatches;
      hasMatches ||= groupMatches;
    }
    emptyFilter.hidden = !query || hasMatches;
  }

  if (!options.compact) {
    const controls = element("div", "diff-toolbar");
    controls.setAttribute("role", "group");
    setReaderCopy(controls, "aria-label", () => t("diff.createDiffView.setAttribute3"));
    const wrapButton = setReaderCopy(button("", "diff-wrap-toggle", "toggle-wrap"), null, () => t("diff.createDiffView.wrapButton"));
    const narrow = globalThis.matchMedia?.("(max-width: 680px)");
    let preference: boolean | undefined;
    const shouldWrap = (): boolean => preference ?? narrow?.matches ?? false;
    const syncWrap = (): void => {
      if (destroyed) return;
      const wrap = shouldWrap();
      wrapButton.setAttribute("aria-pressed", String(wrap));
      setReaderCopy(wrapButton, "title", () => wrap ? t("diff.syncWrap.wrapButtonTitle") : t("diff.syncWrap.wrapButtonTitle2"));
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
    const expand = setReaderCopy(button("", "diff-expand-all", "expand-all"), null, () => t("diff.createDiffView.expand"));
    const collapse = setReaderCopy(button("", "diff-collapse-all", "collapse-all"), null, () => t("diff.createDiffView.collapse"));
    expand.addEventListener("click", () => { for (const card of cards.values()) card.setOpen(true); });
    collapse.addEventListener("click", () => { for (const card of cards.values()) card.setOpen(false); });
    controls.append(wrapButton, expand, collapse);
    bar.append(controls);
    filter.type = "search";
    setReaderCopy(filter, "aria-label", () => t("diff.fileDirectory.filter"));
    setReaderCopy(filter, "placeholder", () => t("diff.fileDirectory.filter"));
    filter.addEventListener("input", filterDirectory);
    setReaderCopy(directory, "aria-label", () => t("diff.createDiffView.setAttribute4"));
    directoryDetails.append(directorySummary, filter, directory, emptyFilter);
    root.append(directoryDetails);
  }
  root.append(list);

  function updateStats(): void {
    if (coverageNote) {
      // Patch headers may add paths, but cannot prove the status list is complete.
      setReaderCopy(filesStat, null, () => t("diff.updateStats.filesStatTextContent", { filesCount: files.length }));
      plusStat.textContent = "+?";
      minusStat.textContent = "−?";
      return;
    }
    setReaderCopy(filesStat, null, null);
    filesStat.textContent = String(files.length);
    const sum = { additions: 0, deletions: 0 };
    for (const file of diffFiles) {
      sum.additions += file.counts?.additions ?? file.patch?.additions ?? 0;
      sum.deletions += file.counts?.deletions ?? file.patch?.deletions ?? 0;
    }
    const exact = diffFiles.every(file => file.counts !== undefined) ? sum
      : total && total.additions >= sum.additions && total.deletions >= sum.deletions ? total : undefined;
    plusStat.textContent = signed(exact?.additions, "+", sum.additions);
    minusStat.textContent = signed(exact?.deletions, "−", sum.deletions);
  }

  function editorButton(file: FileDiff): HTMLButtonElement {
    const open = button("↗", "diff-file-editor", "open-editor");
    open.dataset.filePath = file.path;
    setReaderCopy(open, "title", () => t("diff.editorButton.openTitle", { path: file.path }));
    setReaderCopy(open, "aria-label", () => t("diff.editorButton.openTitle", { path: file.path }));
    open.disabled = !options.openFile;
    open.addEventListener("click", () => { if (hostCurrent()) options.openFile?.(file.path); });
    return open;
  }

  type Batch = HTMLElement | DocumentFragment;
  function replaceBatched(parent: HTMLElement, build: (batch: Batch) => void): void {
    // Browser documents use one detached fragment; minimal DOM adapters may not expose it.
    const fragment = document.createDocumentFragment?.();
    if (!fragment) parent.replaceChildren();
    build(fragment ?? parent);
    if (fragment) parent.replaceChildren(fragment);
  }

  function appendCompact(file: FileDiff, host: Batch): void {
    const { status, counts } = fileMetadata(file);
    const select = file.directory ? undefined : options.onSelectFile;
    const name = select ? button("", "diff-file-select", "select-file") : element("div", "diff-file-select");
    name.dataset.filePath = file.path;
    name.dataset.status = file.status;
    if (select) {
      setReaderCopy(name, "aria-label", () => t("diff.appendCompact.setAttribute", { path: file.path }));
      name.addEventListener("click", () => { if (hostCurrent()) select(file.path); });
    }
    name.append(status, element("span", "diff-file-path", file.path), counts);
    // Keep the two-column layout without offering an editor action for a directory.
    host.append(file.directory ? setReaderCopy(element("span", "diff-file-kind", ""), null, () => t("diff.appendCompact.fileKind")) : editorButton(file), name);
  }

  function appendCard(file: FileDiff, index: number, splitPatch: boolean, host: Batch, nav: Batch): void {
    const card = element("article", "diff-file-card diff-file");
    card.id = prefix + index;
    card.dataset.filePath = file.path;
    card.dataset.status = file.status;
    card.tabIndex = -1;
    const { status, counts, updateCounts } = fileMetadata(file);
    const updateDirectoryCounts = appendDirectoryEntry(file, card.id, nav);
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
    setReaderCopy(content, "aria-label", () => t("diff.appendCard.setAttribute", { path: file.path }));
    const message = element("p", "diff-file-load-message");
    message.setAttribute("role", "status");
    body.append(content, message);
    if (!file.directory) card.append(editorButton(file));
    card.append(header, body);

    let linesDirty = true;
    content.hidden = !file.patch?.lines.length;
    function paintLines(): void {
      if (!linesDirty) return;
      replaceBatched(content, batch => {
        for (const line of file.patch?.lines ?? []) batch.append(lineRow(line));
      });
      linesDirty = false;
    }
    if (file.directory) setReaderCopy(message, null, () => t("diff.appendCard.messageTextContent"));
    else if (file.status === "??" && !file.patch) setReaderCopy(message, null, () => t("diff.appendCard.messageTextContent2"));
    else if (file.incomplete && !file.patch) setReaderCopy(message, null, () => t("diff.appendCard.messageTextContent3"));
    else if (file.incomplete) setReaderCopy(message, null, () => splitPatch
      ? t("diff.appendCard.messageTextContent4") : t("diff.appendCard.messageTextContent5"));
    else if (content.hidden) setReaderCopy(message, null, () => t("diff.appendCard.messageTextContent6"));

    const loader = options.loadFile;
    if (file.incomplete && loader) {
      const load = setReaderCopy(button("", "diff-file-load", "load-file"), null, () => t("diff.appendCard.load"));
      load.dataset.filePath = file.path;
      setReaderCopy(load, "aria-label", () => t("diff.appendCard.loadFileAria", { path: file.path }));
      const fail = (copy: () => string): void => {
        card.dataset.diffLoadState = "error";
        content.removeAttribute("aria-busy");
        load.removeAttribute("aria-disabled");
        setReaderCopy(load, null, () => t("diff.fail.loadTextContent"));
        setReaderCopy(load, "aria-label", () => t("diff.fail.setAttribute", { path: file.path }));
        setReaderCopy(message, null, copy);
      };
      load.addEventListener("click", async () => {
        if (!hostCurrent() || card.dataset.diffLoadState === "loading" || card.dataset.diffLoadState === "loaded") return;
        const startedIn = generation;
        const applies = (): boolean => startedIn === generation && hostCurrent();
        card.dataset.diffLoadState = "loading";
        load.setAttribute("aria-disabled", "true");
        content.setAttribute("aria-busy", "true");
        setReaderCopy(message, null, () => t("diff.appendCard.messageTextContent7"));
        try {
          const reply = await loader(file.path);
          if (!applies()) return;
          const detail = payloadOf(reply);
          if (detail.file_path !== file.path) { fail(() => t("diff.appendCard.fail")); return; }
          if (record(reply)?.isError === true || detail.available === false) {
            fail(() => backendMessage(detail.error, backendMessage(detail, t("diff.appendCard.fail2"))));
            return;
          }
          const patches = matchingFilePatch(detail, file.path);
          if (!patches) {
            fail(() => t("diff.appendCard.fail")); return;
          }
          file.patch = mergePatches(patches).get(file.path);
          file.incomplete = detail.truncated === true;
          const stats = statCounts(string(detail.stat));
          const statMatches = stats.names.every(aliases => aliases.some(path => path === file.path
            || (path.startsWith("...") && path.length > 3 && file.path.endsWith(path.slice(3)))));
          file.counts = (!file.incomplete ? file.patch ?? { additions: 0, deletions: 0 } : undefined)
            ?? (splitPatch ? undefined : stats.paths.get(file.path)) ?? (statMatches ? stats.total : undefined) ?? file.counts;
          linesDirty = true;
          content.hidden = !file.patch?.lines.length;
          if (!body.hidden) paintLines();
          updateCounts();
          updateDirectoryCounts();
          updateStats();
          content.removeAttribute("aria-busy");
          card.dataset.diffLoadState = "loaded";
          setReaderCopy(message, null, () => file.incomplete ? t("diff.appendCard.messageTextContent8")
            : content.hidden ? backendMessage(detail) || t("diff.appendCard.messageTextContent6") : t("diff.appendCard.messageTextContent9"));
          if (document.activeElement === load) toggle.focus?.({ preventScroll: true });
          load.remove();
        } catch {
          if (applies()) fail(() => t("diff.appendCard.fail2"));
        }
      });
      body.append(load);
    }

    const setOpen = (open: boolean): void => {
      expanded.set(file.path, open);
      if (open) paintLines();
      body.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      setReaderCopy(toggle, null, () => open ? t("diff.setOpen.toggleTextContent") : t("diff.setOpen.toggleTextContent2"));
      setReaderCopy(toggle, "aria-label", () => t(open ? "diff.setOpen.setAttribute" : "diff.setOpen.setAttribute2", { path: file.path }));
    };
    setOpen(expanded.get(file.path) ?? true);
    toggle.addEventListener("click", () => setOpen(body.hidden));
    cards.set(file.path, { element: card, setOpen });
    host.append(card);
  }

  function appendDirectoryEntry(file: FileDiff, cardId: string, nav: Batch): () => void {
    const path = file.directory ? file.path.slice(0, -1) : file.path;
    const separator = path.lastIndexOf("/");
    const parent = separator < 0 ? "." : path.slice(0, separator);
    let group = groups.get(parent);
    if (!group) {
      const section = element("div", "diff-file-nav-group");
      const heading = element("p", "diff-file-nav-heading", parent);
      heading.title = parent;
      const list = element("ul", "diff-file-nav-list");
      section.append(heading, list);
      group = { section, list, entries: [] };
      groups.set(parent, group);
      nav.append(section);
    }
    const { status, counts, updateCounts } = fileMetadata(file, true);
    const name = element("span", "diff-file-nav-name", file.path.slice(separator + 1));
    const link = element("a", "diff-file-nav-link");
    link.append(status, name, counts);
    link.title = file.path;
    link.href = "#" + cardId;
    link.dataset.diffFilePath = file.path;
    link.addEventListener("click", event => { event.preventDefault(); reveal(file.path); });
    const entry = element("li", "diff-file-nav-item");
    entry.append(link);
    group.list.append(entry);
    group.entries.push({ searchPath: file.path.toLowerCase(), row: entry });
    return updateCounts;
  }

  function setPayload(value: unknown): void {
    if (destroyed) return;
    generation++;
    const payload = payloadOf(value);
    const summary = summarize(payload);
    const previousCount = files.length;
    files = summary.files;
    diffFiles = summary.diffFiles;
    total = summary.total;
    groups.clear();
    cards.clear();
    const paths = new Set(files.map(file => file.path));
    for (const path of expanded.keys()) if (!paths.has(path)) expanded.delete(path);
    const { splitPatch } = summary;
    replaceBatched(list, batch => {
      if (options.compact) {
        files.forEach(file => appendCompact(file, batch));
      } else {
        replaceBatched(directory, nav => files.forEach((file, index) => appendCard(file, index, splitPatch, batch, nav)));
      }
    });
    if (!options.compact) {
      const count = files.length;
      directoryDetails.hidden = count === 0;
      if (!previousCount || (previousCount <= 12) !== (count <= 12)) directoryDetails.open = count <= 12;
      setReaderCopy(directorySummary, null, () => t("diff.fileDirectory.summary", { count }));
      filter.hidden = count < 8;
      if (filter.hidden) filter.value = "";
      filterDirectory();
    }
    legacyHeader.hidden = summary.legacyHeader === undefined;
    legacyHeader.textContent = summary.legacyHeader ?? "";
    const truncated = payload.truncated === true;
    coverageNote = diffCoverageNote(payload);
    summaryNote.hidden = !coverageNote && !truncated;
    setReaderCopy(summaryNote, null, () => {
      let copy = diffCoverageNote(payload);
      if (truncated) {
        copy += t(splitPatch ? "diff.setPayload.summaryNoteTextContent" : "diff.setPayload.summaryNoteTextContent2");
        if (options.loadFile && files.some(file => file.incomplete)) {
          copy += t(options.compact ? "diff.setPayload.summaryNoteTextContent3" : "diff.setPayload.summaryNoteTextContent4");
        }
      }
      return copy;
    });
    updateStats();
  }

  setPayload(initialPayload);
  return { element: root, setPayload, reveal, refreshLocale: () => refreshReaderCopy(root), destroy: () => {
    if (destroyed) return;
    destroyed = true;
    generation++;
    detachWrapPreference?.();
    cards.clear();
    groups.clear();
    root.replaceChildren();
  } };
}

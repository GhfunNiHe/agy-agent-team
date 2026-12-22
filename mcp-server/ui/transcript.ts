import { formatDateTime, formatNumber, getLocale, t, type I18nKey } from "./i18n/index.js";
/*
 * Phase 3.4 transcript view: the full conversation of one external teammate
 * (instructions, collapsible Thinking blocks, collapsible tool calls, full body)
 * shown above the composer inside the detail drawer.
 *
 * Layout: a flat full-width stream. Messages are not chat bubbles, so code,
 * paths and diffs keep the whole width of a narrow Aux Pane. Long instructions
 * fold to a three-line preview, and consecutive tool calls collapse into one
 * summary row that opens into the individual steps.
 *
 * Contract with the drawer:
 *   createTranscriptView({ load, active, label?, overview?, hideTabBar? })
 *     -> { element, refresh(), setOverview(), setTab(), destroy() }
 *
 * - `load(request)` pulls one window from `team_ui_member_transcript`. The first
 *   look asks for `mode: "tail"` (newest page only), scrolling up asks for
 *   `mode: "before"` with the oldest index held, and `mode: "after"` remains for
 *   callers that only advance. A request carries the page size and an
 *   AbortSignal so a disposed view cancels; a loader that ignores the signal is
 *   fine, the result is simply dropped.
 * - `active()` returns false while this view is hidden (drawer closed, other
 *   member selected, host paused). The view never polls on its own: the drawer
 *   calls `refresh()` at board snapshots, and this module decides whether that
 *   refresh is allowed to pull.
 * - `hideTabBar` drops the built-in tab strip so a host header can call
 *   `setTab("conversation" | "overview")` instead; `onTabChange` reports back.
 * - `element` is appended above the composer, `refresh()` is cheap to call
 *   repeatedly and returns a promise, and `destroy()` aborts pending loads and
 *   removes the listeners.
 *
 * Everything in the payload is untrusted: it is the model's own output and tool
 * results replayed from disk. Text only ever reaches the DOM through textContent,
 * Markdown is parsed into a tiny node tree that is built with DOM calls, remote
 * links and images never become interactive, and copied text uses the async
 * clipboard API with a hidden textarea fallback.
 */

import { createMarkdownElement, renderMarkdown } from "./markdown.js";
import { copyText } from "./view-utils.js";

export interface TranscriptLoadRequest {
  /** `tail` reads the newest window, `before` walks back from `beforeIndex`, `after` advances past `afterIndex`. */
  mode: "tail" | "before" | "after";
  /** Exclusive upper bound for `mode: "before"`: the oldest item index already held. */
  beforeIndex?: number | undefined;
  /** Last item index already held for `mode: "after"`; omitted starts at the first entry. */
  afterIndex?: number | undefined;
  /** Page size; the server caps it at 100. */
  limit: number;
  /** Aborted when the view is disposed or its pane is replaced. */
  signal?: AbortSignal | undefined;
}

export interface TranscriptViewOptions {
  /**
   * Pulls one page of entries; resolves with the raw payload (validated here).
   * The optional signal is aborted when the view is destroyed; a loader that
   * ignores it is fine, the result is simply dropped.
   */
  load: (request: TranscriptLoadRequest) => Promise<unknown>;
  /** False while the view is hidden; an inactive view never pulls on refresh(). */
  active: () => boolean;
  /** Member name used in the empty and error copy. */
  label?: string | undefined;
  /** The drawer's existing overview body; when present the tabs can switch to it. */
  overview?: HTMLElement | undefined;
  /** Page size requested from the backend. */
  limit?: number | undefined;
  /**
   * Hides the view's own tab strip (对话记录 / 概览与任务) so a host header can
   * drive the switch with `setTab` instead. Defaults to false, so every
   * existing caller keeps the built-in strip.
   */
  hideTabBar?: boolean | undefined;
  /** Alias of `hideTabBar`; either name hides the internal strip. */
  hideInternalTabs?: boolean | undefined;
  /** Notified after the visible tab changes, including forced fallbacks. */
  onTabChange?: ((tab: TranscriptTab) => void) | undefined;
}

export type TranscriptTab = "conversation" | "overview";

export interface TranscriptView {
  element: HTMLElement;
  /** Repaint loaded content without touching the paging session. */
  refreshLocale: () => void;
  /** Pulls a newer page when allowed; resolves once the view settled. */
  refresh: () => Promise<void>;
  /**
   * Mounts (or replaces, or with null removes) the drawer's own overview body
   * without rebuilding the view: open folds, selection and scroll position of
   * the conversation survive, and the tab stays where the user left it.
   */
  setOverview: (overview: HTMLElement | null) => void;
  /**
   * Switches the visible tab from a host control (for example the drawer's own
   * 40px header). Asking for the overview while no overview body is mounted is
   * ignored, exactly like clicking the tab would be.
   */
  setTab: (tab: TranscriptTab) => void;
  /** Aborts pending loads, drops every listener and detaches the element. */
  destroy: () => void;
}

type BlockKind = "text" | "thinking" | "tool_call" | "tool_result";
type EntryRole = "user" | "assistant" | "tool" | "system" | "other";
type Tab = TranscriptTab;

interface TranscriptBlock {
  kind: BlockKind;
  text: string;
  tool: string;
  id: string;
  truncated: boolean;
}

interface TranscriptEntry {
  index: number;
  role: EntryRole;
  at: string;
  blocks: TranscriptBlock[];
}

interface TranscriptPage {
  entries: TranscriptEntry[];
  nextIndex: number | null;
  hasMore: boolean;
  /** Oldest index the server still holds; -1 for an empty transcript. */
  firstIndex: number;
  /** Newest index the server holds; -1 for an empty transcript. */
  latestIndex: number;
  /** True while entries older than this window are still on disk. */
  hasOlder: boolean;
}

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;
/** Catch-up gap fills after a long absence; a normal refresh is one tail page. */
const MAX_PAGES_PER_PULL = 8;
/** Rendered entries kept in the DOM; pages outside this window are dropped. */
const MAX_WINDOW_ENTRIES = 400;
/** A scroll this close to the top asks for the previous page. */
const NEAR_TOP_PX = 48;
const MAX_BLOCKS_PER_ENTRY = 64;
const MAX_BODY_CHARS = 200_000;
const MAX_HEADER_CHARS = 400;
const NEAR_BOTTOM_PX = 32;
/** A prompt longer than either bound folds to a three-line preview by default. */
const INSTRUCTION_FOLD_LINES = 4;
const INSTRUCTION_FOLD_CHARS = 260;
const INSTRUCTION_PREVIEW_LINES = 3;
const INSTRUCTION_PREVIEW_CHARS = 320;
/** Tool names shown in a grouped step summary before the list is elided. */
const GROUP_SUMMARY_NAMES = 3;

// ── Untrusted payload readers. Every field is checked before use, and a bad field
// drops only that field (or entry), never the whole page.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, max = MAX_BODY_CHARS): string {
  if (typeof value !== "string") return "";
  return value.length > max ? value.slice(0, max) : value;
}

function asIndex(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

/** Like {@link asIndex} but keeps `-1`, the server's marker for an empty transcript. */
function asSignedIndex(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < -1) return null;
  return value;
}

function readBlock(value: unknown): TranscriptBlock | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (kind !== "text" && kind !== "thinking" && kind !== "tool_call" && kind !== "tool_result") return null;
  const text = asString(value.text);
  if (text.trim() === "" && kind !== "tool_result") return null;
  return {
    kind,
    text,
    tool: asString(value.tool, MAX_HEADER_CHARS),
    id: asString(value.id, MAX_HEADER_CHARS),
    truncated: value.truncated === true,
  };
}

function readRole(value: unknown): EntryRole {
  if (value === "toolResult") return "tool";
  if (value === "user" || value === "assistant" || value === "tool" || value === "system") return value;
  return "other";
}

function readEntry(value: unknown): TranscriptEntry | null {
  if (!isRecord(value)) return null;
  const index = asIndex(value.index);
  if (index === null) return null;
  const blocks: TranscriptBlock[] = [];
  if (Array.isArray(value.blocks)) {
    for (const raw of value.blocks.slice(0, MAX_BLOCKS_PER_ENTRY)) {
      const block = readBlock(raw);
      if (block) blocks.push(block);
    }
  }
  if (blocks.length === 0) return null;
  return { index, role: readRole(value.role), at: asString(value.at, MAX_HEADER_CHARS), blocks };
}

function readPage(value: unknown): TranscriptPage | null {
  if (!isRecord(value)) return null;
  const entries: TranscriptEntry[] = [];
  if (Array.isArray(value.entries)) {
    for (const raw of value.entries) {
      const entry = readEntry(raw);
      if (entry) entries.push(entry);
    }
  }
  entries.sort((left, right) => left.index - right.index);
  return {
    entries,
    nextIndex: asIndex(value.next_index),
    hasMore: value.has_more === true,
    firstIndex: asSignedIndex(value.first_index) ?? -1,
    latestIndex: asSignedIndex(value.latest_index) ?? -1,
    hasOlder: value.has_older === true,
  };
}

// ── Chips summarize one entry: its tool names and its kinds, nothing else. The
// spinner keys off these chips until the assistant writes text or opens a tool.

function chipsOf(entry: TranscriptEntry): string[] {
  const tools: string[] = [];
  const kinds = new Set<BlockKind>();
  for (const block of entry.blocks) {
    kinds.add(block.kind);
    if (block.tool !== "" && !tools.includes(block.tool) && tools.length < 4) tools.push(block.tool);
  }
  if (tools.length > 0) return tools;
  if (kinds.has("thinking")) return [t("transcript.chipsOf.thinking")];
  if (kinds.has("text")) return [t("transcript.chipsOf.text")];
  return [];
}

/** Assistant entries the server has not sealed yet are the truncated tail of a live turn. */
function isRunningTail(entry: TranscriptEntry): boolean {
  return entry.role === "assistant" && entry.at === "";
}

function roleName(role: EntryRole): string {
  if (role === "user") return t("transcript.roleName.instruction");
  if (role === "assistant") return t("transcript.roleName.output");
  if (role === "tool") return t("transcript.roleName.toolOutput");
  if (role === "system") return t("transcript.roleName.system");
  return t("transcript.roleName.record");
}

function formatClock(iso: string): string {
  if (iso === "") return "";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  return formatDateTime(time, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined && className !== "") node.className = className;
  return node;
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function icon(pathData: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathData);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

const ICON_CHEVRON = "M4 6l4 4 4-4";
const ICON_COPY = "M6 3h6.5A1.5 1.5 0 0 1 14 4.5V11M10 5H3.5A1.5 1.5 0 0 0 2 6.5V13";

function truncatedNote(text: string): HTMLElement {
  const note = el("div", "tr-truncated");
  note.textContent = text;
  return note;
}


// ── Rendering blocks. Every piece of reasoning and every tool call stays
// folded until the user opens it, and nothing here opens or fetches anything.

/** Stable fold id for one block of one entry: polls may rebuild nodes, ids stay. */
function foldIdOf(entryIndex: number, blockIndex: number): string {
  return "e" + entryIndex + ":" + blockIndex;
}

function isToolBlock(block: TranscriptBlock): boolean {
  return block.kind === "tool_call" || block.kind === "tool_result";
}

function blockNode(block: TranscriptBlock, state: ViewState, foldId: string): HTMLElement {
  if (block.kind === "text") return textNode(block);
  return collapsibleNode(block, state, foldId);
}

function textNode(block: TranscriptBlock): HTMLElement {
  const wrap = markdownNode(block.text);
  if (block.truncated) wrap.append(truncatedNote(t("transcript.textNode.truncatedNote")));
  return wrap;
}

function foldChevron(): HTMLElement {
  const chevron = el("span", "tr-fold-chevron");
  chevron.append(icon(ICON_CHEVRON));
  return chevron;
}

function collapsibleNode(block: TranscriptBlock, state: ViewState, foldId: string): HTMLElement {
  const details = el("details", "tr-fold");
  details.dataset.kind = block.kind;
  details.dataset.foldId = foldId;
  const summary = el("summary", "tr-fold-head");
  const title = el("span", "tr-fold-title");
  title.textContent = foldTitle(block);
  summary.append(foldChevron(), title);
  if (block.truncated) {
    const flag = el("span", "tr-chip");
    flag.textContent = t("transcript.collapsibleNode.truncated");
    summary.append(flag);
  }
  const meta = el("span", "tr-fold-meta");
  meta.textContent = t("transcript.collapsibleNode.metaTextContent", { characterCount: formatNumber(block.text.length) });
  summary.append(meta);
  details.append(summary);
  const body = el("div", "tr-fold-body");
  if (block.kind === "tool_call") {
    const pre = el("pre", "tr-pre");
    const code = el("code");
    code.textContent = block.text === "" ? t("transcript.collapsibleNode.codeTextContent") : block.text;
    pre.append(code);
    body.append(pre);
    if (block.text !== "") body.insertBefore(copyToolButton(t("transcript.collapsibleNode.copyArguments"), block.text), body.firstChild);
  } else {
    body.append(markdownNode(block.text));
    if (block.kind === "tool_result" && block.text !== "") body.insertBefore(copyToolButton(t("transcript.collapsibleNode.copyResult"), block.text), body.firstChild);
  }
  if (block.truncated) body.append(truncatedNote(t("transcript.textNode.truncatedNote")));
  details.append(body);
  // Restore before listening, so the initial state never looks like a user toggle.
  details.open = state.folds.get(foldId) === true;
  details.addEventListener("toggle", () => {
    state.folds.set(foldId, details.open);
  });
  return details;
}

function foldTitle(block: TranscriptBlock): string {
  if (block.kind === "thinking") return t("transcript.chipsOf.thinking");
  const name = block.tool === "" ? (block.kind === "tool_call" ? t("transcript.foldTitle.name") : t("transcript.roleName.toolOutput")) : block.tool;
  return block.kind === "tool_call" ? t("transcript.foldTitle.copy", { name }) : t("transcript.foldTitle.copy2", { name });
}

// ── Long instructions: a prompt taller than four lines (or wider than ~260
// characters, which wraps past four lines in a 360px pane) folds to a
// three-line preview. The reader's choice is keyed by item index, so polling
// never snaps a long instruction shut again.

function instructionText(entry: TranscriptEntry): string {
  const parts: string[] = [];
  for (const block of entry.blocks) {
    if (block.kind === "text" && block.text.trim() !== "") parts.push(block.text);
  }
  return parts.join("\n\n");
}

function isLongInstruction(entry: TranscriptEntry): boolean {
  if (entry.role !== "user") return false;
  const text = instructionText(entry);
  if (text.length > INSTRUCTION_FOLD_CHARS) return true;
  return text.split("\n").length > INSTRUCTION_FOLD_LINES;
}

/** First three lines and at most ~320 characters, ending in an ellipsis when cut. */
function instructionPreview(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  let cut = false;
  for (const line of lines) {
    if (kept.length >= INSTRUCTION_PREVIEW_LINES) {
      cut = true;
      break;
    }
    const room = INSTRUCTION_PREVIEW_CHARS - used;
    if (line.length > room) {
      if (room > 0) kept.push(line.slice(0, room));
      cut = true;
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  const preview = kept.join("\n").trimEnd();
  if (preview === "") {
    const head = text.slice(0, INSTRUCTION_PREVIEW_CHARS);
    return text.length > head.length ? head + "…" : head;
  }
  return cut ? preview + "…" : preview;
}

/**
 * The instruction body: a clamped preview plus an inline toggle, or the plain
 * flat body when the prompt is short enough to show whole.
 */
function instructionNode(entry: TranscriptEntry, state: ViewState): HTMLElement {
  const text = instructionText(entry);
  const wrap = el("div", "tr-instr");
  const open = state.openInstructions.has(entry.index);
  wrap.dataset.expanded = open ? "true" : "false";
  const preview = el("div", "tr-instr-preview");
  preview.append(markdownNode(instructionPreview(text)));
  const full = el("div", "tr-instr-full");
  if (open) appendBlocks(full, entry, state, false);
  const actions = el("div", "tr-instr-actions");
  const toggle = el("button", "tr-instr-toggle");
  toggle.type = "button";
  toggle.dataset.action = "instruction";
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.textContent = open ? t("transcript.instructionNode.toggleTextContent") : t("transcript.instructionNode.toggleTextContent2");
  const meta = el("span", "tr-instr-meta");
  meta.textContent = t("transcript.instructionNode.metaTextContent", { lineCount: formatNumber(text.split("\n").length), characterCount: formatNumber(text.length) });
  toggle.addEventListener("click", () => {
    const next = wrap.dataset.expanded !== "true";
    wrap.dataset.expanded = next ? "true" : "false";
    toggle.setAttribute("aria-expanded", next ? "true" : "false");
    toggle.textContent = next ? t("transcript.instructionNode.toggleTextContent") : t("transcript.instructionNode.toggleTextContent2");
    if (next) {
      state.openInstructions.add(entry.index);
      if (full.childElementCount === 0) appendBlocks(full, entry, state, false);
    } else {
      state.openInstructions.delete(entry.index);
      full.replaceChildren();
    }
    if (state.pinned) scrollToEnd(state);
  });
  actions.append(toggle, meta);
  wrap.append(preview, full, actions);
  return wrap;
}

// ── Tool steps: consecutive tool calls and results collapse into one summary
// row. It stays clickable, keeps the copy buttons and code cards inside, and
// remembers its open state by a stable id, so polling the live tail never
// closes a group the reader opened.

interface ToolStepItem {
  block: TranscriptBlock;
  /** Stable id for this step's own fold, so its open state survives as well. */
  foldId: string;
}

function toolNamesOf(blocks: readonly TranscriptBlock[]): string[] {
  const names: string[] = [];
  for (const block of blocks) {
    if (block.tool === "" || names.includes(block.tool)) continue;
    names.push(block.tool);
  }
  return names;
}

function toolCallCountOf(blocks: readonly TranscriptBlock[]): number {
  let calls = 0;
  for (const block of blocks) {
    if (block.kind === "tool_call") calls += 1;
  }
  return calls > 0 ? calls : blocks.length;
}

function toolStepTitle(blocks: readonly TranscriptBlock[], live: boolean): string {
  if (live) return t("transcript.toolStepTitle.copy");
  return t("transcript.toolStepTitle.copy2", { toolCount: formatNumber(toolCallCountOf(blocks)) });
}

/** `：read_file、list_dir…` with at most three names. */
function toolStepNames(blocks: readonly TranscriptBlock[]): string {
  const names = toolNamesOf(blocks);
  if (names.length === 0) return "";
  const shown = names.slice(0, GROUP_SUMMARY_NAMES);
  const elided = names.length > shown.length ? "…" : "";
  return "：" + shown.join("、") + elided;
}

function toolStepNode(items: ToolStepItem[], state: ViewState, id: string, live: boolean): HTMLElement {
  const blocks = items.map((item) => item.block);
  const details = el("details", "tr-step");
  details.dataset.foldId = id;
  if (live) details.dataset.live = "true";
  const summary = el("summary", "tr-step-head");
  summary.append(foldChevron());
  if (live) {
    const dot = el("span", "tr-step-dot");
    dot.setAttribute("aria-hidden", "true");
    summary.append(dot);
  }
  const title = el("span", "tr-step-title");
  title.textContent = toolStepTitle(blocks, live);
  summary.append(title);
  // While running, the pulse dot and the label carry the row; names come back
  // with the final summary so the row never reads like a sentence fragment.
  const names = live ? "" : toolStepNames(blocks);
  if (names !== "") {
    const nameNode = el("span", "tr-step-names");
    nameNode.textContent = names;
    summary.append(nameNode);
  }
  details.append(summary);
  const body = el("div", "tr-step-body");
  for (const item of items) body.append(collapsibleNode(item.block, state, item.foldId));
  details.append(body);
  details.open = state.folds.get(id) === true;
  details.addEventListener("toggle", () => {
    state.folds.set(id, details.open);
  });
  return details;
}

/** A whole entry that carries nothing but tool calls and results. */
function toolOnlyEntry(entry: TranscriptEntry): boolean {
  if (entry.blocks.length === 0 || entry.role === "user") return false;
  for (const block of entry.blocks) {
    if (!isToolBlock(block)) return false;
  }
  return true;
}

/** Appends one entry's blocks, folding consecutive tool calls into one step. */
function appendBlocks(host: HTMLElement, entry: TranscriptEntry, state: ViewState, live: boolean): void {
  let run: { block: TranscriptBlock; index: number }[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const first = run[0];
    const only = run.length === 1 ? run[0] : undefined;
    if (only) {
      host.append(collapsibleNode(only.block, state, foldIdOf(entry.index, only.index)));
    } else if (first) {
      const endsEntry = first.index + run.length === entry.blocks.length;
      const items: ToolStepItem[] = run.map((item) => ({ block: item.block, foldId: foldIdOf(entry.index, item.index) }));
      host.append(toolStepNode(items, state, "b" + entry.index + ":" + first.index, live && endsEntry));
    }
    run = [];
  };
  for (let index = 0; index < entry.blocks.length; index += 1) {
    const block = entry.blocks[index];
    if (!block) continue;
    if (isToolBlock(block)) {
      run.push({ block, index });
      continue;
    }
    flush();
    host.append(blockNode(block, state, foldIdOf(entry.index, index)));
  }
  flush();
}

function copyToolButton(title: string, payload: string): HTMLElement {
  const button = el("button", "tr-mini-btn");
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  const label = el("span");
  label.textContent = t("transcript.copyToolButton.copy");
  button.append(icon(ICON_COPY), label);
  button.addEventListener("click", () => {
    void copyText(payload).then((ok) => {
      if (!button.isConnected) return;
      setText(label, ok ? t("transcript.copyToolButton.copyFeedback") : t("transcript.copyToolButton.copyFeedback2"));
      button.dataset.tone = ok ? "ok" : "error";
    });
  });
  return button;
}

/** Markdown for transcript entries: shared renderer, safe DOM nodes only. */
function markdownNode(source: string): HTMLElement {
  const wrap = el("div", "tr-md markdown");
  wrap.append(renderMarkdown(source));
  return wrap;
}

// ── Latest-activity preview for the teammate sidebar. One raw
// `team_ui_member_transcript` payload in, one deterministic element out. The
// newest meaningful activity wins: a current tool step is shown on its own
// (never mixed with an older, stale reply), otherwise the latest one or two
// assistant replies are listed oldest first. User messages and thinking are
// deliberately left to the full transcript.

export interface TranscriptPreviewOptions {
  /** Renders the optional full-conversation entry only when this callback is supplied. */
  onOpen?: (() => void) | undefined;
  /** Recent assistant replies to show, clamped to 1–2 (defaults to 2). */
  maxItems?: number | undefined;
}

const PREVIEW_MAX_ITEMS = 2;
const PREVIEW_MAX_CHARS = 600;

function previewReplyText(entry: TranscriptEntry): string {
  const parts: string[] = [];
  for (const block of entry.blocks) {
    if (block.kind !== "text") continue;
    const text = block.text.trim();
    if (text !== "") parts.push(text);
  }
  return parts.join("\n\n");
}

function previewLastBlock(entry: TranscriptEntry): TranscriptBlock | null {
  for (let at = entry.blocks.length - 1; at >= 0; at -= 1) {
    const block = entry.blocks[at];
    if (block !== undefined && block.kind !== "thinking") return block;
  }
  return null;
}

type PreviewActivity =
  | { kind: "reply"; entry: TranscriptEntry; text: string }
  | { kind: "tool"; entry: TranscriptEntry; block: TranscriptBlock };

function latestPreviewActivity(entries: readonly TranscriptEntry[]): PreviewActivity | null {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at];
    if (entry === undefined) continue;
    if (entry.role === "assistant") {
      const last = previewLastBlock(entry);
      if (last !== null && (last.kind === "tool_call" || last.kind === "tool_result")) {
        return { kind: "tool", entry, block: last };
      }
      const text = previewReplyText(entry);
      if (text !== "") return { kind: "reply", entry, text };
      continue;
    }
    if (entry.role === "tool") {
      const last = previewLastBlock(entry);
      if (last !== null) return { kind: "tool", entry, block: last };
    }
  }
  return null;
}

function previewFenced(text: string, lang: string): string {
  const lines = text.split("\n");
  const hasBacktick = lines.some((line) => /^[ \t]*`{3,}/.test(line));
  const hasTilde = lines.some((line) => /^[ \t]*~{3,}/.test(line));
  const fence = hasBacktick && !hasTilde ? "~~~" : "```";
  return fence + lang + "\n" + text + "\n" + fence;
}

function previewHead(entry: TranscriptEntry, label: string): HTMLElement {
  const head = el("div", "tr-preview-head");
  const role = el("span", "tr-preview-role");
  role.textContent = label;
  head.append(role);
  const time = formatClock(entry.at);
  if (time !== "") {
    const clock = el("span", "tr-preview-time");
    clock.textContent = time;
    head.append(clock);
  }
  return head;
}

function previewBody(source: string): HTMLElement {
  const body = el("div", "tr-preview-body");
  body.append(createMarkdownElement(source, { compact: true, maxChars: PREVIEW_MAX_CHARS }));
  return body;
}

function previewReplyItem(entry: TranscriptEntry, text: string): HTMLElement {
  const item = el("article", "tr-preview-item");
  item.dataset.role = "assistant";
  item.dataset.kind = "text";
  item.dataset.index = String(entry.index);
  item.append(previewHead(entry, t("transcript.previewReplyItem.previewHead")), previewBody(text));
  return item;
}

function previewToolItem(entry: TranscriptEntry, block: TranscriptBlock): HTMLElement {
  const item = el("article", "tr-preview-item");
  item.dataset.role = "tool";
  item.dataset.kind = block.kind;
  item.dataset.index = String(entry.index);
  const name = block.tool.trim();
  const action = block.kind === "tool_call" ? t("transcript.previewToolItem.action") : t("transcript.roleName.toolOutput");
  const label = name === "" ? action : action + " · " + name;
  const text = block.text.trim();
  let source: string;
  if (block.kind === "tool_call") source = text === "" ? t("transcript.collapsibleNode.codeTextContent") : previewFenced(text, "json");
  else source = text === "" ? t("transcript.previewToolItem.source") : text;
  item.append(previewHead(entry, label), previewBody(source));
  return item;
}

export function renderTranscriptPreview(raw: unknown, options?: TranscriptPreviewOptions): HTMLElement {
  const root = el("div", "tr-preview");
  const page = readPage(raw);
  const entries = page === null ? [] : page.entries;
  const latest = latestPreviewActivity(entries);
  if (latest === null) {
    root.classList.add("tr-preview-empty");
    return root;
  }
  const requested = options?.maxItems;
  const maxItems = typeof requested === "number" && Number.isFinite(requested)
    ? Math.min(PREVIEW_MAX_ITEMS, Math.max(1, Math.floor(requested)))
    : PREVIEW_MAX_ITEMS;
  if (latest.kind === "tool") {
    root.append(previewToolItem(latest.entry, latest.block));
  } else {
    const picks: Array<{ entry: TranscriptEntry; text: string }> = [{ entry: latest.entry, text: latest.text }];
    const latestAt = entries.indexOf(latest.entry);
    for (let at = latestAt - 1; at >= 0 && picks.length < maxItems; at -= 1) {
      const entry = entries[at];
      if (entry === undefined || entry.role !== "assistant") continue;
      const text = previewReplyText(entry);
      if (text === "") continue;
      picks.unshift({ entry, text });
    }
    for (const pick of picks) root.append(previewReplyItem(pick.entry, pick.text));
  }
  const onOpen = options?.onOpen;
  if (typeof onOpen === "function") {
    const button = el("button", "tr-preview-open");
    button.type = "button";
    button.dataset.action = "open-conversation";
    button.textContent = t("memberDetail.createMemberView.full");
    button.addEventListener("click", () => { onOpen(); });
    root.append(button);
  }
  return root;
}

function overviewCard(state: ViewState): HTMLElement {
  const card = el("section", "tr-overview");
  const meta = el("div", "tr-overview-meta");
  const hint = state.hasOlder ? t("transcript.overviewCard.hint") : "";
  meta.textContent = (state.label || t("transcript.createTranscriptView.label")) + " · " + (state.hasLoaded ? t("transcript.overviewCard.metaTextContent", { orderCount: state.order.length, hint }) : t("transcript.overviewCard.metaTextContent2"));
  card.append(meta);
  const instructions = el("div", "tr-overview-group");
  instructions.append(groupTitle(t("transcript.overviewCard.groupTitle")));
  const replies = el("div", "tr-overview-group");
  replies.append(groupTitle(t("transcript.overviewCard.groupTitle2")));
  for (const key of state.order) {
    const entry = state.entries.get(key);
    if (!entry) continue;
    if (entry.role === "user") instructions.append(instructionLine(entry));
    else if (entry.role === "assistant") replies.append(replyLine(entry));
  }
  if (instructions.childElementCount === 1) instructions.append(quietLine(t("transcript.overviewCard.quietLine")));
  if (replies.childElementCount === 1) replies.append(quietLine(t("transcript.overviewCard.quietLine2")));
  card.append(instructions, replies);
  return card;
}
function instructionLine(entry: TranscriptEntry): HTMLElement {
  const line = el("div", "tr-overview-row");
  const clock = formatClock(entry.at);
  if (clock !== "") {
    const time = el("time", "tr-overview-time");
    time.dateTime = entry.at;
    time.textContent = clock;
    line.append(time);
  }
  const text = el("span", "tr-overview-text");
  text.textContent = firstLine(entry);
  line.append(text);
  return line;
}
function replyLine(entry: TranscriptEntry): HTMLElement {
  const line = el("div", "tr-overview-row");
  const clock = formatClock(entry.at);
  if (clock !== "") {
    const time = el("time", "tr-overview-time");
    time.dateTime = entry.at;
    time.textContent = clock;
    line.append(time);
  }
  const tools = chipsOf(entry);
  const text = el("span", "tr-overview-text");
  text.textContent = firstLine(entry);
  line.append(text);
  for (const tool of tools) {
    const chip = el("span", "tr-chip");
    chip.textContent = tool;
    line.append(chip);
  }
  return line;
}
/** One line per entry: the first written line of its first text block. */
function firstLine(entry: TranscriptEntry): string {
  for (const block of entry.blocks) {
    if (block.kind !== "text" && block.kind !== "thinking") continue;
    const line = block.text.split("\n").find((part) => part.trim() !== "");
    if (line !== undefined) return line.trim();
  }
  return roleName(entry.role);
}
function groupTitle(text: string): HTMLElement {
  const head = el("div", "tr-overview-group-title");
  head.textContent = text;
  return head;
}
function quietLine(text: string): HTMLElement {
  const line = el("div", "tr-overview-row tr-overview-quiet");
  line.textContent = text;
  return line;
}

// ── Cards: one per message. User instructions become a bubble; everything
// else keeps a small header and a body of blocks.

function sortKeyOf(entry: TranscriptEntry): string {
  return String(entry.index).padStart(12, "0") + "\u0000" + entry.role;
}

function parseSortKey(key: string): { index: number; role: EntryRole } | null {
  const split = key.indexOf("\u0000");
  if (split < 0) return null;
  const index = Number(key.slice(0, split));
  if (!Number.isInteger(index) || index < 0) return null;
  return { index, role: readRole(key.slice(split + 1)) };
}

function signatureOf(entry: TranscriptEntry, live: boolean): string {
  const parts = [String(entry.role), String(entry.blocks.length), live && isRunningTail(entry) ? "live" : "sealed", entry.at];
  for (const block of entry.blocks) {
    parts.push(block.kind, block.tool, block.id, String(block.text.length), String(block.truncated));
  }
  return parts.join("|");
}

function entryNode(entry: TranscriptEntry, live: boolean, key: string, state: ViewState): HTMLElement {
  const card = el("article", "tr-msg");
  card.dataset.role = entry.role;
  card.dataset.key = key;
  const running = live && entry.role === "assistant" && isRunningTail(entry);
  if (running) card.dataset.live = "true";
  card.append(entryHead(entry));
  // Flat, full-width body: no bubble, no side indent, so code, paths and diffs
  // keep the whole 360px pane instead of a shrunken chat column.
  const body = el("div", "tr-msg-body");
  if (entry.role === "user" && isLongInstruction(entry)) body.append(instructionNode(entry, state));
  else appendBlocks(body, entry, state, running);
  if (body.childElementCount === 0) {
    const empty = el("p", "tr-paragraph");
    empty.textContent = t("transcript.entryNode.emptyTextContent");
    body.append(empty);
  }
  card.append(body);
  return card;
}

function entryHead(entry: TranscriptEntry): HTMLElement {
  const head = el("div", "tr-msg-head");
  const role = el("span", "tr-msg-role");
  role.textContent = roleName(entry.role);
  head.append(role);
  const clock = formatClock(entry.at);
  if (clock !== "") {
    const time = el("time", "tr-msg-time");
    time.dateTime = entry.at;
    time.textContent = clock;
    head.append(time);
  }
  for (const text of entry.role === "user" ? [] : chipsOf(entry)) {
    const chip = el("span", "tr-chip");
    chip.textContent = text;
    head.append(chip);
  }
  return head;
}

interface ViewState {
  load: TranscriptViewOptions["load"];
  isActive: () => boolean;
  limit: number;
  label: string;
  /** Display key -> entry; the keys sort, so item order falls out of sorting. */
  entries: Map<string, TranscriptEntry>;
  /** Display keys in display order. */
  order: string[];
  /** Oldest item index currently rendered; null before the first page. */
  oldestIndex: number | null;
  /** Newest item index currently rendered; null before the first page. */
  latestIndex: number | null;
  /** Oldest index the server still holds; -1 when it reports an empty file. */
  firstIndex: number;
  /** Newest index the server reported; a drop means the transcript was replaced. */
  serverLatest: number;
  /** True while the server holds entries older than `oldestIndex`. */
  hasOlder: boolean;
  /** Newest entries were dropped to keep the window bounded. */
  trimmedNewest: boolean;
  hasLoaded: boolean;
  renderedLoaded: boolean;
  loading: boolean;
  /** A load is in flight for the older direction; drives the top button. */
  loadingOlder: boolean;
  controller: AbortController | null;
  error: I18nKey | "";
  tab: Tab;
  /** The tab actually visible last time; a forced fallback still notifies the host. */
  visibleTab: Tab;
  /** Autoscroll while true; scrolling up clears it until the user returns. */
  pinned: boolean;
  /** Signature per display key, so unchanged nodes are reused. */
  rendered: Map<string, string>;
  /**
   * Instructions the reader expanded, keyed by item index, so a poll that
   * re-renders the entry never snaps a long prompt shut again.
   */
  openInstructions: Set<number>;
  /**
   * Open state of every fold and grouped tool step, keyed by a stable id built
   * from the entry index and the block index, so live updates keep it too.
   */
  folds: Map<string, boolean>;
  /** Optional host hook, notified whenever the visible tab changes. */
  onTabChange: ((tab: TranscriptTab) => void) | null;
  /** Bumped whenever entries change; the overview snapshot follows it. */
  overviewVersion: number;
  overviewRendered: number;
  disposed: boolean;
}

function normalizeLimit(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(value)));
}

// ── Shell: built once; snapshots only patch the log list, so focus, text
// selection and open folds survive every refresh.

interface Shell {
  root: HTMLElement;
  view: HTMLElement;
  list: HTMLElement;
  empty: HTMLElement;
  /** Top button: pages backwards, only shown while older entries exist. */
  older: HTMLButtonElement;
  latest: HTMLButtonElement;
  /** The drawer's own overview body; attached only while its tab is shown. */
  overviewBody: HTMLElement | null;
  /** Pane for the overview body, built the first time the tab is opened. */
  handover: HTMLElement | null;
  /** Snapshot of the conversation that the overview tab shows. */
  snapshot: HTMLElement | null;
}

const shells = new WeakMap<ViewState, Shell>();

export function createTranscriptView(options: TranscriptViewOptions): TranscriptView {
  // Treat the object as untrusted too: a missing or mistyped callback would
  // otherwise only fail on the first snapshot.
  const candidate = options as unknown;
  if (!isRecord(candidate) || typeof candidate.load !== "function" || typeof candidate.active !== "function") {
    throw new TypeError("createTranscriptView needs { load, active }");
  }
  const label = typeof candidate.label === "string" ? candidate.label.trim().slice(0, MAX_HEADER_CHARS) : "";
  const hideTabBar = candidate.hideTabBar === true || candidate.hideInternalTabs === true;
  const onTabChange = typeof candidate.onTabChange === "function"
    ? (candidate.onTabChange as (tab: TranscriptTab) => void)
    : null;
  const state: ViewState = {
    load: options.load,
    isActive: options.active,
    limit: normalizeLimit(options.limit),
    label,
    entries: new Map<string, TranscriptEntry>(),
    order: [],
    oldestIndex: null,
    latestIndex: null,
    firstIndex: -1,
    serverLatest: -1,
    hasOlder: false,
    trimmedNewest: false,
    hasLoaded: false,
    renderedLoaded: false,
    loading: false,
    loadingOlder: false,
    controller: null,
    error: "",
    tab: "conversation",
    visibleTab: "conversation",
    pinned: true,
    rendered: new Map<string, string>(),
    openInstructions: new Set<number>(),
    folds: new Map<string, boolean>(),
    onTabChange,
    overviewVersion: 0,
    overviewRendered: -1,
    disposed: false,
  };
  const shell = buildShell(state, options.overview ?? null, hideTabBar);
  return {
    element: shell.root,
    refresh: () => refresh(state),
    refreshLocale: () => refreshLocale(state),
    setOverview: (overview: HTMLElement | null) => setOverview(state, overview),
    setTab: (tab: TranscriptTab) => setTab(state, tab),
    destroy: () => dispose(state),
  };
}
function buildShell(state: ViewState, overview: HTMLElement | null, hideTabBar: boolean): Shell {
  const root = el("section", "tr");
  root.dataset.tab = "conversation";
  root.setAttribute("aria-label", t("transcript.buildShell.setAttribute"));
  const view = el("div", "tr-pane");
  view.dataset.pane = "conversation";
  view.id = "tr-pane-conversation";
  const list = el("div", "tr-list");
  list.setAttribute("role", "log");
  list.setAttribute("aria-live", "polite");
  list.setAttribute("aria-relevant", "additions text");
  list.tabIndex = 0;
  const empty = el("div", "tr-empty");
  const foot = el("div", "tr-foot");
  const older = el("button", "tr-more tr-older");
  older.type = "button";
  older.textContent = t("transcript.buildShell.loadEarlier");
  older.hidden = true;
  older.addEventListener("click", () => {
    void loadOlder(state);
  });
  const latest = el("button", "tr-latest");
  latest.type = "button";
  latest.textContent = t("transcript.buildShell.scrollToBottom");
  latest.hidden = true;
  latest.addEventListener("click", () => {
    void showLatest(state);
  });
  foot.append(latest);
  view.append(older, list, empty, foot);
  if (hideTabBar) {
    // The host renders the switcher (a 40px sticky header); keep the panes.
    root.dataset.tabbar = "hidden";
  } else {
    root.append(tabBar(state, overview));
  }
  // The overview pane is built on first use: while the conversation tab shows,
  // a hidden pane must not hold the drawer card or a snapshot of the log.
  root.append(view);
  const shell: Shell = { root, view, list, empty, older, latest, overviewBody: overview, handover: null, snapshot: null };
  // Scroll only follows new output while the reader is already at the bottom;
  // reaching the top asks for the previous page instead.
  list.addEventListener("scroll", () => {
    state.pinned = isNearBottom(list);
    updateLatest(state);
    if (!state.pinned && state.hasOlder && !state.loading && list.scrollTop <= NEAR_TOP_PX) {
      void loadOlder(state);
    }
  }, { passive: true });
  shells.set(state, shell);
  return shell;
}

function refreshLocale(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell || state.disposed) return;
  const anchor = state.pinned ? null : captureAnchor(shell.list);
  const scrollTop = shell.list.scrollTop;
  const scrollLeft = shell.list.scrollLeft;
  shell.root.setAttribute("aria-label", t("transcript.buildShell.setAttribute"));
  shell.root.querySelector(".tr-tabs")?.setAttribute("aria-label", t("transcript.tabBar.setAttribute"));
  for (const button of shell.root.querySelectorAll<HTMLButtonElement>("button.tr-tab")) {
    const overview = button.dataset.tab === "overview";
    setText(button, t(overview ? "member.focus.overview" : "transcript.buildShell.setAttribute"));
    if (overview && button.disabled) button.title = t("transcript.tabBar.tasksTitle");
  }
  state.overviewRendered = -1;
  render(state);
  if (!state.pinned) {
    shell.list.scrollTop = scrollTop;
    if (anchor) restoreAnchor(shell.list, anchor);
  }
  shell.list.scrollLeft = scrollLeft;
}

function tabBar(state: ViewState, overview: HTMLElement | null): HTMLElement {
  const bar = el("div", "tr-tabs");
  bar.setAttribute("role", "tablist");
  bar.setAttribute("aria-label", t("transcript.tabBar.setAttribute"));
  const conversation = tabButton("conversation", t("transcript.buildShell.setAttribute"));
  const tasks = tabButton("overview", t("member.focus.overview"));
  conversation.dataset.active = "true";
  conversation.setAttribute("aria-selected", "true");
  conversation.tabIndex = 0;
  const buttons = [conversation, tasks];
  if (overview === null) {
    tasks.disabled = true;
    tasks.title = t("transcript.tabBar.tasksTitle");
    tasks.setAttribute("aria-disabled", "true");
  }
  for (const button of buttons) {
    button.tabIndex = button === conversation ? 0 : -1;
    button.addEventListener("click", () => {
      const tab: Tab = button.dataset.tab === "overview" ? "overview" : "conversation";
      setTab(state, tab);
    });
  }
  bar.append(conversation, tasks);
  bar.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" || event.key === "End" ? 1 : event.key === "ArrowLeft" || event.key === "Home" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const enabled = buttons.filter((button) => !button.disabled);
    const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
    const next = enabled[(current + step + enabled.length) % enabled.length];
    next?.focus();
  });
  return bar;
}

function tabButton(tab: Tab, text: string): HTMLButtonElement {
  const button = el("button", "tr-tab");
  button.type = "button";
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", "false");
  button.setAttribute("aria-controls", "tr-pane-" + tab);
  button.dataset.tab = tab;
  button.dataset.active = "false";
  button.textContent = text;
  return button;
}

function applyTab(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell) return;
  const tab: Tab = state.tab === "overview" && shell.overviewBody !== null ? "overview" : "conversation";
  const changed = state.visibleTab !== tab;
  state.tab = tab;
  state.visibleTab = tab;
  shell.root.dataset.tab = tab;
  const buttons = Array.from(shell.root.querySelectorAll<HTMLButtonElement>("button.tr-tab"));
  for (const button of buttons) {
    const active = button.dataset.tab === tab;
    button.dataset.active = active ? "true" : "false";
    button.setAttribute("aria-selected", active ? "true" : "false");
    button.tabIndex = active ? 0 : -1;
  }
  if (changed) notifyTab(state, tab);
  if (tab === "overview") renderOverview(state);
  else dropSnapshot(state);
}

/** Switches the visible tab on behalf of the host; unknown targets are ignored. */
function setTab(state: ViewState, next: TranscriptTab): void {
  const shell = shells.get(state);
  if (!shell || state.disposed) return;
  if (next === "overview" && shell.overviewBody === null) return;
  const returning = state.tab === "overview" && next === "conversation";
  state.tab = next === "overview" ? "overview" : "conversation";
  applyTab(state);
  if (returning && state.hasLoaded && state.pinned) scrollToEnd(state);
  // Reopening the conversation asks for the newest page; the overview tab
  // keeps the snapshot it already has.
  if (state.hasLoaded && state.tab === "conversation") void refresh(state);
}

function notifyTab(state: ViewState, tab: TranscriptTab): void {
  const hook = state.onTabChange;
  if (!hook) return;
  try {
    hook(tab);
  } catch {
    // A host listener that throws must never break the stream.
  }
}

// ── Pulling: the drawer calls refresh() at snapshots; this module decides
// whether that refresh may pull, and never polls on its own.

function mayPull(state: ViewState): boolean {
  if (state.disposed || typeof document !== "undefined" && document.hidden) return false;
  try {
    return state.isActive() === true;
  } catch {
    return false;
  }
}

async function refresh(state: ViewState): Promise<void> {
  if (state.disposed) return;
  render(state);
  // One request at a time: a poll never joins a pending backwards page.
  if (state.loading || state.loadingOlder) return;
  if (!mayPull(state)) return;
  // The overview tab keeps the snapshot it already has; reopening the
  // conversation is what asks for the newest page again.
  if (state.tab !== "conversation" && state.hasLoaded) return;
  await pullTail(state);
}

function pendingSignal(controller: AbortController | null): { signal?: AbortSignal } {
  return controller ? { signal: controller.signal } : {};
}

function mayLoad(state: ViewState, controller: AbortController | null): boolean {
  return state.disposed || state.controller !== controller;
}

/** Fetches the newest page, then fills the gap after a long absence. */
async function pullTail(state: ViewState): Promise<void> {
  if (state.loading || state.loadingOlder || state.disposed) return;
  state.loading = true;
  state.error = "";
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.controller = controller;
  try {
    const page = readPage(await state.load({ mode: "tail", limit: state.limit, ...pendingSignal(controller) }));
    if (mayLoad(state, controller)) return;
    if (page === null) throw new Error("bad payload");
    // Compare the newest entry held *before* this page landed: a long absence
    // leaves a hole between the held window and the new tail. Only then page
    // backwards, and only as far as the first right after that window.
    const previousLatest = state.latestIndex;
    // While the reader walked back into history a tail page only records how
    // far the log has grown; there is no gap in the held window to fill.
    if (!applyPage(state, page, "tail")) return;
    let start = windowStart(page);
    let pages = 1;
    while (
      !state.disposed
      && start !== null
      && previousLatest !== null
      && start > previousLatest + 1
      && pages < MAX_PAGES_PER_PULL
    ) {
      const gap = readPage(await state.load({ mode: "before", beforeIndex: start, limit: state.limit, ...pendingSignal(controller) }));
      if (mayLoad(state, controller)) return;
      pages += 1;
      if (gap === null) throw new Error("bad payload");
      applyPage(state, gap, "gap");
      const next = windowStart(gap);
      if (next === null || next >= start) break;
      start = next;
    }
    if (start !== null && previousLatest !== null && start > previousLatest + 1) {
      // Still a hole after the page budget: drop the separated oldest slice
      // instead of showing two ranges that look adjacent.
      dropEntriesBelow(state, start);
    }
  } catch (error) {
    if (!state.disposed) {
      state.error = "transcript.pullTail.stateError";
      void error;
    }
  } finally {
    if (!state.disposed) {
      state.loading = false;
      state.controller = null;
      render(state, { keepAnchor: !state.pinned });
    }
  }
}

/** Pages one window backwards from the oldest entry held. */
async function loadOlder(state: ViewState): Promise<void> {
  if (state.disposed || state.loading || state.loadingOlder || !state.hasOlder) return;
  const shell = shells.get(state);
  if (!shell) return;
  const target = state.oldestIndex;
  if (target === null || target <= 0) {
    state.hasOlder = false;
    renderFoot(state);
    return;
  }
  state.loadingOlder = true;
  const anchor = captureAnchor(shell.list);
  renderFoot(state);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.controller = controller;
  try {
    const page = readPage(await state.load({ mode: "before", beforeIndex: target, limit: state.limit, ...pendingSignal(controller) }));
    if (mayLoad(state, controller)) return;
    if (page === null) throw new Error("bad payload");
    if (page.entries.length === 0) state.hasOlder = false;
    else applyPage(state, page, "older");
  } catch (error) {
    if (!state.disposed) {
      state.error = "transcript.loadOlder.stateError";
      void error;
    }
  } finally {
    if (!state.disposed) {
      state.controller = null;
      state.loadingOlder = false;
      render(state);
      if (anchor !== null) restoreAnchor(shell.list, anchor);
    }
  }
}

type PageDirection = "tail" | "older" | "gap";

/**
/** Drops the whole held slice; the next page starts a fresh window. */
function resetWindow(state: ViewState): void {
  state.entries.clear();
  state.rendered.clear();
  state.folds.clear();
  state.openInstructions.clear();
  state.order = [];
  state.oldestIndex = null;
  state.latestIndex = null;
  state.serverLatest = -1;
  state.trimmedNewest = false;
}

/**
 * Merges one page into the window and reports whether it was applied. A newest
 * index that moves backwards (or a log that emptied) means the server file was
 * replaced, so the held window is dropped rather than mixed with another log;
 * the entry cap then trims from the side the reader is not looking at. While
 * the reader has walked back through history a poll only records the newer
 * server state: it must never evict the pages being read.
 */
function applyPage(state: ViewState, page: TranscriptPage, direction: PageDirection): boolean {
  const emptied = page.entries.length === 0 && page.latestIndex < 0 && page.firstIndex < 0;
  const replaced = direction === "tail"
    && state.latestIndex !== null
    && (emptied || page.latestIndex < state.latestIndex);
  if (replaced) resetWindow(state);
  if (direction === "tail" && state.trimmedNewest && !replaced) {
    state.firstIndex = page.firstIndex;
    if (page.latestIndex >= 0) state.serverLatest = Math.max(state.serverLatest, page.latestIndex);
    state.hasLoaded = true;
    if (page.firstIndex > 0 && state.oldestIndex !== null && state.oldestIndex < page.firstIndex) {
      // The rotated file no longer holds the rows below its new first index.
      dropEntriesBelow(state, page.firstIndex);
      if (state.order.length === 0) state.trimmedNewest = false;
    }
    state.overviewVersion += 1;
    return false;
  }
  for (const entry of page.entries) {
    const key = sortKeyOf(entry);
    const known = state.entries.get(key);
    if (known && signatureOf(known, false) === signatureOf(entry, false)) continue;
    state.entries.set(key, entry);
  }
  state.firstIndex = page.firstIndex;
  if (page.latestIndex >= 0) state.serverLatest = Math.max(state.serverLatest, page.latestIndex);
  state.hasLoaded = true;
  state.order = Array.from(state.entries.keys()).sort();
  trimWindow(state, direction);
  syncBounds(state);
  if (direction === "tail") state.trimmedNewest = false;
  if (page.firstIndex > 0 && state.oldestIndex !== null && state.oldestIndex < page.firstIndex) {
    // A rotation moved the oldest index forward: rows below it are gone.
    dropEntriesBelow(state, page.firstIndex);
  }
  state.overviewVersion += 1;
  return true;
}

function trimWindow(state: ViewState, direction: PageDirection): void {
  const excess = state.order.length - MAX_WINDOW_ENTRIES;
  if (excess <= 0) return;
  if (direction === "older") {
    // Walking back keeps the reading position, so the newest end goes instead.
    removeEntries(state, state.order.slice(state.order.length - excess));
    state.trimmedNewest = true;
    return;
  }
  removeEntries(state, state.order.slice(0, excess));
}

function removeEntries(state: ViewState, keys: string[]): void {
  for (const key of keys) {
    state.entries.delete(key);
    state.rendered.delete(key);
    const parsed = parseSortKey(key);
    if (parsed) state.openInstructions.delete(parsed.index);
  }
  state.order = Array.from(state.entries.keys()).sort();
}

/** Drops the held entries the server no longer has, after an unresolvable gap. */
function dropEntriesBelow(state: ViewState, oldestIndex: number): void {
  const keep: string[] = [];
  for (const key of state.order) {
    const parsed = parseSortKey(key);
    if (parsed && parsed.index < oldestIndex) {
      state.entries.delete(key);
      state.rendered.delete(key);
      state.openInstructions.delete(parsed.index);
      continue;
    }
    keep.push(key);
  }
  state.order = keep;
  syncBounds(state);
}

function syncBounds(state: ViewState): void {
  const firstKey = state.order.length > 0 ? state.order[0] : undefined;
  const lastKey = state.order.length > 0 ? state.order[state.order.length - 1] : undefined;
  const first = firstKey === undefined ? null : parseSortKey(firstKey);
  const last = lastKey === undefined ? null : parseSortKey(lastKey);
  state.oldestIndex = first === null ? null : first.index;
  state.latestIndex = last === null ? null : last.index;
  const oldest = state.oldestIndex;
  state.hasOlder = oldest !== null && oldest > 0 && (state.firstIndex < 0 || oldest > state.firstIndex);
}

function windowStart(page: TranscriptPage): number | null {
  const first = page.entries[0];
  if (first) return first.index;
  return page.firstIndex >= 0 ? page.firstIndex : null;
}

interface ScrollAnchor {
  key: string;
  offset: number;
}

/** Remembers where the top visible entry sits, so prepending pages keep it put. */
function captureAnchor(list: HTMLElement): ScrollAnchor | null {
  const first = list.firstElementChild;
  if (!(first instanceof HTMLElement)) return null;
  const key = first.dataset.key;
  if (key === undefined) return null;
  const listRect = list.getBoundingClientRect();
  return { key, offset: first.getBoundingClientRect().top - listRect.top + list.scrollTop };
}

function restoreAnchor(list: HTMLElement, anchor: ScrollAnchor): void {
  const node = findKey(list, anchor.key);
  if (!node) return;
  const listRect = list.getBoundingClientRect();
  list.scrollTop += node.getBoundingClientRect().top - listRect.top + list.scrollTop - anchor.offset;
}

function findKey(list: HTMLElement, key: string): HTMLElement | null {
  for (const child of Array.from(list.children)) {
    if (child instanceof HTMLElement && child.dataset.key === key) return child;
  }
  return null;
}




// ── Rendering: the log is keyed by display key, so unchanged entries keep
// their nodes, focus, selection and open folds across snapshots.

type StreamItem =
  | { kind: "entry"; key: string; entry: TranscriptEntry; signature: string }
  | { kind: "toolGroup"; key: string; entries: TranscriptEntry[]; signature: string };

/**
 * One stream item per entry, except that consecutive tool-only entries (tool
 * results and assistant turns with nothing but calls) fold into a single
 * group item whose key is the first entry's key.
 */
function buildPlan(state: ViewState, tailLive: boolean): StreamItem[] {
  const items: StreamItem[] = [];
  let run: TranscriptEntry[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const first = run[0];
    if (run.length === 1) {
      if (first) items.push({ kind: "entry", key: sortKeyOf(first), entry: first, signature: signatureOf(first, tailLive) });
    } else if (first) {
      const signature = ["group", String(run.length), tailLive ? "live" : "sealed"];
      for (const member of run) signature.push(signatureOf(member, tailLive));
      items.push({ kind: "toolGroup", key: "group:" + sortKeyOf(first), entries: run, signature: signature.join("|") });
    }
    run = [];
  };
  for (const key of state.order) {
    const entry = state.entries.get(key);
    if (!entry) continue;
    if (toolOnlyEntry(entry)) {
      run.push(entry);
      continue;
    }
    flush();
    items.push({ kind: "entry", key: sortKeyOf(entry), entry, signature: signatureOf(entry, tailLive) });
  }
  flush();
  return items;
}

/** A grouped run of tool-only entries: one summary row for the whole run. */
function toolGroupNode(entries: TranscriptEntry[], state: ViewState, key: string, live: boolean): HTMLElement {
  const items: ToolStepItem[] = [];
  for (const entry of entries) {
    for (let index = 0; index < entry.blocks.length; index += 1) {
      const block = entry.blocks[index];
      if (!block) continue;
      items.push({ block, foldId: foldIdOf(entry.index, index) });
    }
  }
  // Only a run that ends on the unsealed tail is "running"; an older run of
  // results keeps the finished summary even while a later turn is live.
  const last = entries[entries.length - 1];
  const running = live && last !== undefined && isRunningTail(last);
  const node = toolStepNode(items, state, "g" + key, running);
  node.dataset.key = key;
  node.dataset.role = "tool-group";
  node.classList.add("tr-step-group");
  return node;
}

function render(state: ViewState, options?: { keepAnchor?: boolean; scrollRequested?: boolean }): void {
  const shell = shells.get(state);
  if (!shell || state.disposed) return;
  const { list } = shell;
  const lastKey = state.order.length > 0 ? state.order[state.order.length - 1] : undefined;
  const last = lastKey === undefined ? undefined : state.entries.get(lastKey);
  const tailLive = last !== undefined && isRunningTail(last);
  const plan = buildPlan(state, tailLive);
  const next = new Map<string, string>();
  const held = new Map<string, HTMLElement>();
  const children = Array.from(list.children);
  for (const child of children) {
    if (child instanceof HTMLElement && child.dataset.key !== undefined) held.set(child.dataset.key, child);
  }
  const nodes = new Map<string, HTMLElement>();
  let added: Set<HTMLElement> | undefined;
  const locale = getLocale();
  let changed = false;
  let anchor: ScrollAnchor | null = null;
  // On a tail poll, only an actual list mutation needs the reader's anchor.
  const mutate = () => {
    if (!changed && options?.keepAnchor) anchor = captureAnchor(list);
    changed = true;
  };
  for (const [position, item] of plan.entries()) {
    const signature = locale + ":" + item.signature;
    next.set(item.key, signature);
    const previous = held.get(item.key);
    if (previous && state.rendered.get(item.key) === signature) {
      if (previous !== children[position]) mutate();
      nodes.set(item.key, previous);
      held.delete(item.key);
      continue;
    }
    mutate();
    const node = item.kind === "toolGroup"
      ? toolGroupNode(item.entries, state, item.key, tailLive)
      : entryNode(item.entry, tailLive, item.key, state);
    if (previous) {
      list.replaceChild(node, previous);
      held.delete(item.key);
    } else {
      (added ??= new Set()).add(node);
    }
    nodes.set(item.key, node);
  }
  if (held.size) {
    mutate();
    for (const node of held.values()) node.remove();
  }
  if (changed) {
    orderList(list, nodes, plan, added);
    state.rendered = next;
  }
  const loadedNow = state.hasLoaded && !state.renderedLoaded;
  state.renderedLoaded = state.hasLoaded;
  renderEmpty(state);
  renderFoot(state);
  renderOverview(state);
  if (options?.scrollRequested || (state.pinned && (changed || loadedNow))) scrollToEnd(state);
  if (anchor) restoreAnchor(list, anchor);
}

/** Puts the plan's nodes in plan order, leaving nodes already in place untouched. */
function orderList(list: HTMLElement, nodes: Map<string, HTMLElement>, plan: StreamItem[], added?: Set<HTMLElement>): void {
  let cursor = list.firstElementChild;
  let pending: HTMLElement[] | undefined;
  const attach = (node: HTMLElement | DocumentFragment): void => {
    if (cursor) list.insertBefore(node, cursor);
    else list.append(node);
  };
  const flush = (): void => {
    if (!pending) return;
    const fragment = pending.length > 1 ? document.createDocumentFragment?.() : undefined;
    if (fragment?.nodeType === 11) {
      for (const node of pending) fragment.append(node);
      attach(fragment);
    } else {
      for (const node of pending) attach(node);
    }
    pending = undefined;
  };
  for (const item of plan) {
    const node = nodes.get(item.key);
    if (!node) continue;
    if (added?.has(node)) {
      (pending ??= []).push(node);
      continue;
    }
    flush();
    if (node === cursor) cursor = cursor.nextElementSibling;
    else attach(node);
  }
  flush();
}

function renderEmpty(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell) return;
  const list = shell.list;
  setText(shell.empty, state.error !== "" ? t(state.error) : state.hasLoaded ? t("transcript.renderEmpty.setText") : t("transcript.renderEmpty.setText2"));
  const hasRows = list.childElementCount > 0;
  if (Boolean(shell.empty.hidden) !== hasRows) shell.empty.hidden = hasRows;
  const hideList = !hasRows && state.hasLoaded;
  if (Boolean(list.hidden) !== hideList) list.hidden = hideList;
}

function renderFoot(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell) return;
  const older = shell.older;
  if (older.hidden !== !state.hasOlder) older.hidden = !state.hasOlder;
  const busy = state.loading || state.loadingOlder;
  if (Boolean(older.disabled) !== busy) older.disabled = busy;
  setText(older, state.loadingOlder ? t("common.loading") : t("transcript.buildShell.loadEarlier"));
  updateLatest(state);
}

function updateLatest(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell) return;
  const newer = hasNewerEntries(state);
  const hideLatest = !newer && (state.pinned || shell.list.childElementCount === 0);
  const busy = state.loading || state.loadingOlder;
  if (shell.latest.hidden !== hideLatest) shell.latest.hidden = hideLatest;
  if (Boolean(shell.latest.disabled) !== busy) shell.latest.disabled = busy;
  setText(shell.latest, newer ? t("transcript.updateLatest.goToLatest") : t("transcript.buildShell.scrollToBottom"));
}

function isNearBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= NEAR_BOTTOM_PX;
}

function scrollToEnd(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell || state.tab !== "conversation") return;
  shell.list.scrollTop = shell.list.scrollHeight;
  state.pinned = true;
  updateLatest(state);
}

/** True when the server holds entries newer than the held window. */
function hasNewerEntries(state: ViewState): boolean {
  if (!state.hasLoaded || state.serverLatest < 0) return false;
  return state.latestIndex === null || state.serverLatest > state.latestIndex;
}

/** Returns to the newest page; when the window lags behind it loads it fresh. */
async function showLatest(state: ViewState): Promise<void> {
  const shell = shells.get(state);
  if (!shell || state.disposed) return;
  if (state.loading || state.loadingOlder) return;
  if (!hasNewerEntries(state)) {
    state.pinned = true;
    scrollToEnd(state);
    return;
  }
  state.loading = true;
  state.error = "";
  renderFoot(state);
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.controller = controller;
  try {
    const page = readPage(await state.load({ mode: "tail", limit: state.limit, ...pendingSignal(controller) }));
    if (mayLoad(state, controller)) return;
    if (page === null) throw new Error("bad payload");
    resetWindow(state);
    applyPage(state, page, "tail");
    state.pinned = true;
  } catch (error) {
    if (!state.disposed) {
      state.error = "transcript.pullTail.stateError";
      void error;
    }
  } finally {
    if (!state.disposed) {
      state.loading = false;
      state.controller = null;
      render(state, { scrollRequested: true });
    }
  }
}

function renderOverview(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell) return;
  if (state.tab !== "overview" || shell.overviewBody === null) return;
  const handover = overviewPane(shell);
  if (handover === null) return;
  if (state.overviewVersion === state.overviewRendered && shell.snapshot !== null) return;
  const snapshot = el("div", "tr-overview-snapshot");
  snapshot.append(overviewCard(state));
  const previous = shell.snapshot;
  if (previous && previous.parentNode === handover) handover.replaceChild(snapshot, previous);
  else handover.insertBefore(snapshot, handover.firstChild);
  shell.snapshot = snapshot;
  state.overviewRendered = state.overviewVersion;
}

/** Builds the overview pane on first use and keeps the host body attached. */
function overviewPane(shell: Shell): HTMLElement | null {
  if (shell.overviewBody === null) return null;
  let handover = shell.handover;
  if (handover === null) {
    handover = el("div", "tr-pane");
    handover.dataset.pane = "overview";
    handover.id = "tr-pane-overview";
    shell.handover = handover;
    shell.root.append(handover);
  }
  if (shell.overviewBody.parentNode !== handover) handover.append(shell.overviewBody);
  return handover;
}

/** Drops the derived overview rows while the tab is hidden. */
function dropSnapshot(state: ViewState): void {
  const shell = shells.get(state);
  if (!shell || shell.snapshot === null) return;
  shell.snapshot.remove();
  shell.snapshot = null;
  state.overviewRendered = -1;
}


function setOverview(state: ViewState, overview: HTMLElement | null): void {
  const shell = shells.get(state);
  if (!shell || state.disposed) return;
  const next = overview === null || overview instanceof HTMLElement ? overview : null;
  if (next === null) {
    // No overview body: drop the pane and fall back to the conversation tab.
    dropSnapshot(state);
    if (shell.handover !== null) {
      shell.handover.remove();
      shell.handover = null;
    }
    shell.overviewBody = null;
    state.tab = "conversation";
    state.overviewVersion += 1;
    applyTab(state);
    return;
  }
  const previous = shell.overviewBody;
  if (next !== previous && previous !== null && previous.parentNode !== null) previous.remove();
  shell.overviewBody = next;
  // The hidden tab carries no body: the pane is attached only while the
  // overview tab is (or becomes) visible, and its snapshot is rebuilt then.
  applyTab(state);
}

function dispose(state: ViewState): void {
  if (state.disposed) return;
  state.disposed = true;
  const shell = shells.get(state);
  if (state.controller) {
    try {
      state.controller.abort();
    } catch {
      // Aborting twice is harmless.
    }
  }
  state.controller = null;
  shells.delete(state);
  if (shell) shell.root.remove();
  state.order = [];
  state.entries.clear();
  state.rendered.clear();
  state.openInstructions.clear();
  state.folds.clear();
  state.overviewVersion += 1;
}

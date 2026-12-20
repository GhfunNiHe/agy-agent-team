import { setReaderCopy } from "./reading-mode.js";
import { t } from "./i18n/index.js";
/*
 * Shared safe Markdown renderer (v0.7.0 M2).
 *
 * Every byte of `source` is untrusted: model output, tool results, review
 * verdicts and task descriptions all end up here. Source text is scanned into
 * a small block tree and turned into DOM nodes with createElement /
 * createTextNode and textContent only. No HTML string is ever parsed, and no
 * link, image, script or event attribute can be produced from the payload.
 *
 *   renderMarkdown(source, { maxChars?, compact? }) -> DocumentFragment
 *   createMarkdownElement(source, options?) -> <div class="markdown">
 *
* Nested block quotes stop at MAX_QUOTE_DEPTH (16). Deeper content degrades to
* one plain paragraph that keeps the remaining `>` markers literally.
 * Nested lists have their own MAX_LIST_DEPTH (16) counter; deeper list items
 * degrade to one literal paragraph so pathological inputs cannot overflow the
 * parser stack. Quote and list counters advance independently.
 */

export interface MarkdownOptions {
  /** Hide everything after this many UTF-16 code units and add a note. */
  maxChars?: number | undefined;
  /** Tighter rhythm for previews; code cards keep their language and copy button. */
  compact?: boolean | undefined;
}

/** Nested block quotes beyond this depth degrade to one literal paragraph. */
export const MAX_QUOTE_DEPTH = 16;

/** Nested lists beyond this depth degrade to one literal paragraph. */
export const MAX_LIST_DEPTH = 16;

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

type Span = { kind: "text"; text: string } | { kind: "code"; text: string } | { kind: "emphasis"; style: "strong" | "em"; text: string };

type Block =
  | { type: "text"; text: string }
  | { type: "literal"; text: string }
  | { type: "heading"; level: HeadingLevel; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "list"; ordered: boolean; items: Block[][] }
  | { type: "quote"; children: Block[] }
  | { type: "rule" };

// ── Inline spans. No HTML is ever produced; the tree below turns spans into
// DOM nodes whose text goes through textContent.

function parseInline(source: string): Span[] {
  const spans: Span[] = [];
  let plain = "";
  let at = 0;
  const flush = (): void => {
    if (plain !== "") spans.push({ kind: "text", text: plain });
    plain = "";
  };
  while (at < source.length) {
    const rest = source.slice(at);
    if (rest.startsWith("`")) {
      const close = rest.indexOf("`", 1);
      if (close > 1) {
        flush();
        spans.push({ kind: "code", text: rest.slice(1, close) });
        at += close + 1;
        continue;
      }
    }
    const strong = matchEmphasis(rest, "**");
    if (strong !== null) {
      flush();
      spans.push({ kind: "emphasis", style: "strong", text: strong.text });
      at += strong.length;
      continue;
    }
    const em = matchEmphasis(rest, "*");
    if (em !== null) {
      flush();
      spans.push({ kind: "emphasis", style: "em", text: em.text });
      at += em.length;
      continue;
    }
    const underscore = matchUnderscoreEmphasis(rest, at > 0 ? source[at - 1] : undefined);
    if (underscore !== null) {
      flush();
      spans.push({ kind: "emphasis", style: underscore.style, text: underscore.text });
      at += underscore.length;
      continue;
    }
    plain += source[at] ?? "";
    at += 1;
  }
  flush();
  return spans;
}

function matchEmphasis(source: string, marker: string): { text: string; length: number } | null {
  if (!source.startsWith(marker)) return null;
  if (marker === "*" && source.startsWith("**")) return null;
  const close = source.indexOf(marker, marker.length);
  if (close <= marker.length) return null;
  const inner = source.slice(marker.length, close);
  if (inner.trim() === "" || inner.includes("\n")) return null;
  return { text: inner, length: close + marker.length };
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[0-9A-Za-z_]/.test(char);
}

/** Underscore emphasis follows word boundaries so snake_case names stay literal. */
function matchUnderscoreEmphasis(
  source: string,
  before: string | undefined,
): { text: string; length: number; style: "strong" | "em" } | null {
  if (isWordChar(before)) return null;
  const strong = /^__([^\n]+?)__(?!\w)/.exec(source);
  if (strong) {
    const inner = strong[1] ?? "";
    if (inner !== "" && inner.trim() === inner) return { text: inner, length: strong[0].length, style: "strong" };
  }
  const em = /^_(?!_)([^\n]+?)_(?!\w)/.exec(source);
  if (em) {
    const inner = em[1] ?? "";
    if (inner !== "" && inner.trim() === inner) return { text: inner, length: em[0].length, style: "em" };
  }
  return null;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function dedentCode(lines: string[]): string {
  let common = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (isBlank(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < common) common = indent;
  }
  if (!Number.isFinite(common)) common = 0;
  return lines.map((line) => (isBlank(line) ? "" : line.slice(common))).join("\n");
}

function isQuote(line: string): boolean {
  return /^>\s?/.test(line.trim());
}

function unquote(line: string): string {
  return line.trim().replace(/^>\s?/, "");
}

function isRule(line: string): boolean {
  return /^(-{3,}|\*{3,}|_{3,})$/.test(line.trim());
}

function headingAt(line: string): { level: HeadingLevel; text: string } | null {
  const match = /^(#{1,6})[ \t]+(.*)$/.exec(line.trim());
  if (!match) return null;
  const text = (match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
  if (text === "") return null;
  const level = (match[1] ?? "#").length as HeadingLevel;
  return { level, text };
}

interface ListEntry {
  ordered: boolean;
  text: string;
  /** Leading whitespace before the marker, in characters. */
  indent: number;
  /** Column where the item's text starts, used to remove continuation indent. */
  contentIndent: number;
}

function listItem(line: string): ListEntry | null {
  const unordered = /^([ \t]*)([-*+])([ \t]+)(.*)$/.exec(line);
  if (unordered) {
    const lead = unordered[1] ?? "";
    const marker = unordered[2] ?? "";
    const gap = unordered[3] ?? "";
    return {
      ordered: false,
      text: unordered[4] ?? "",
      indent: lead.length,
      contentIndent: lead.length + marker.length + gap.length,
    };
  }
  const ordered = /^([ \t]*)(\d{1,6})([.)])([ \t]+)(.*)$/.exec(line);
  if (ordered) {
    const lead = ordered[1] ?? "";
    const digits = ordered[2] ?? "";
    const punct = ordered[3] ?? "";
    const gap = ordered[4] ?? "";
    return {
      ordered: true,
      text: ordered[5] ?? "",
      indent: lead.length,
      contentIndent: lead.length + digits.length + punct.length + gap.length,
    };
  }
  return null;
}

interface FenceOpen {
  marker: string;
  size: number;
  lang: string;
}

function fenceOpen(line: string): FenceOpen | null {
  const match = /^[ \t]*(`{3,}|~{3,})[ \t]*(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1] ?? "";
  const info = match[2] ?? "";
  // CommonMark forbids backticks in the info string of a backtick fence; this
  // also keeps inline examples such as "``` code ```" out of fence mode.
  if (fence[0] === "`" && info.includes("`")) return null;
  const token = info.trim().split(/[ \t]+/, 1)[0] ?? "";
  const lang = /^[\w+#.-]+$/.test(token) ? token.slice(0, 24).toLowerCase() : "";
  return { marker: fence[0] ?? "`", size: fence.length, lang };
}

function isFenceClose(line: string, fence: FenceOpen): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.size) return false;
  for (let at = 0; at < trimmed.length; at += 1) {
    if (trimmed[at] !== fence.marker) return false;
  }
  return true;
}

function removeItemIndent(line: string, amount: number): string {
  let cut = 0;
  while (cut < line.length && cut < amount && (line[cut] === " " || line[cut] === "\t")) cut += 1;
  return line.slice(cut);
}

/** Parses Markdown into a block tree; malformed input degrades to text, never throws. */
function parseBlocks(source: string, depth = 0, listDepth = 0): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let at = 0;
  const blocks: Block[] = [];
  const guard = lines.length * 4 + 64;
  let steps = 0;
  while (at < lines.length) {
    steps += 1;
    if (steps > guard) {
      blocks.push({ type: "text", text: lines.slice(at).join("\n") });
      break;
    }
    const line = lines[at] ?? "";
    if (isBlank(line)) {
      at += 1;
      continue;
    }
    const fence = fenceOpen(line);
    if (fence) {
      const code: string[] = [];
      at += 1;
      while (at < lines.length) {
        const next = lines[at] ?? "";
        if (isFenceClose(next, fence)) {
          at += 1;
          break;
        }
        code.push(next);
        at += 1;
      }
      blocks.push({ type: "code", lang: fence.lang, text: dedentCode(code) });
      continue;
    }
    if (isRule(line)) {
      blocks.push({ type: "rule" });
      at += 1;
      continue;
    }
    const heading = headingAt(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, text: heading.text });
      at += 1;
      continue;
    }
    if (isQuote(line)) {
      if (depth >= MAX_QUOTE_DEPTH) {
        blocks.push({ type: "literal", text: lines.slice(at).join("\n") });
        break;
      }
      const quoted: string[] = [];
      while (at < lines.length && isQuote(lines[at] ?? "")) {
        quoted.push(unquote(lines[at] ?? ""));
        at += 1;
      }
      blocks.push({ type: "quote", children: parseBlocks(quoted.join("\n"), depth + 1, listDepth) });
      continue;
    }
    const item = listItem(line);
    if (item) {
      if (listDepth >= MAX_LIST_DEPTH) {
        blocks.push({ type: "literal", text: lines.slice(at).join("\n") });
        break;
      }
      const baseIndent = item.indent;
      const ordered = item.ordered;
      const items: Array<{ lines: string[]; contentIndent: number }> = [];
      let pendingBlanks: string[] = [];
      while (at < lines.length) {
        const current = lines[at] ?? "";
        if (isBlank(current)) {
          pendingBlanks.push("");
          at += 1;
          continue;
        }
        const entry = listItem(current);
        if (entry !== null && entry.indent === baseIndent) {
          if (entry.ordered !== ordered) break;
          items.push({ lines: [entry.text], contentIndent: entry.contentIndent });
          pendingBlanks = [];
          at += 1;
          continue;
        }
        const lead = current.length - current.trimStart().length;
        const indented = entry !== null ? entry.indent > baseIndent : lead > baseIndent;
        if (!indented || items.length === 0) break;
        const last = items[items.length - 1];
        if (last !== undefined) {
          if (pendingBlanks.length > 0) {
            last.lines.push(...pendingBlanks);
            pendingBlanks = [];
          }
          last.lines.push(current);
        }
        at += 1;
      }
      blocks.push({
        type: "list",
        ordered,
        items: items.map((raw) => {
          const text = raw.lines
            .map((line, index) => (index === 0 ? line : removeItemIndent(line, raw.contentIndent)))
            .join("\n");
          return parseBlocks(text, depth, listDepth + 1);
        }),
      });
      continue;
    }
    const paragraph: string[] = [];
    while (at < lines.length) {
      const next = lines[at] ?? "";
      if (isBlank(next) || fenceOpen(next) || isRule(next) || headingAt(next) || isQuote(next) || listItem(next)) break;
      paragraph.push(next.trim());
      at += 1;
    }
    if (paragraph.length > 0) blocks.push({ type: "text", text: paragraph.join("\n") });
  }
  return blocks;
}

// ── DOM rendering: text nodes, code cards, lists and quotes, nothing else.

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

const ICON_COPY = "M6 3h6.5A1.5 1.5 0 0 1 14 4.5V11M10 5H3.5A1.5 1.5 0 0 0 2 6.5V13";

// ── Clipboard: async API first, a hidden textarea only when it is unavailable.

async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Permission, insecure origin or a sandboxed frame: fall through.
    }
  }
  // Reuse the transcript's visually-hidden helper: position:fixed keeps this
  // textarea out of layout, so selecting it cannot shift or scroll the page.
  const area = el("textarea", "tr-visually-hidden");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("tabindex", "-1");
  const host = document.body;
  if (!host) return false;
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  host.append(area);
  // Focus without scrolling before selecting; some engines scroll a focused
  // off-screen field into view otherwise.
  if (typeof area.focus === "function") {
    try { area.focus({ preventScroll: true }); } catch { /* older browsers: ignore options */ }
  }
  if (typeof area.select === "function") area.select();
  let copied = false;
  try {
    copied = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  // Return keyboard focus to the copy button (or whatever held it before).
  if (previous !== null && previous !== area && previous.isConnected && typeof previous.focus === "function") {
    try { previous.focus({ preventScroll: true }); } catch { /* focus may have left the document */ }
  }
  return copied;
}

function blockClass(base: string, compact: boolean): string {
  return compact ? base + " md-compact" : base;
}

function codeCard(lang: string, text: string, compact: boolean): HTMLElement {
  const card = el("div", blockClass("tr-code md-code", compact));
  const head = el("div", "tr-code-head md-code-head");
  const kind = el("span", "tr-code-lang md-code-lang");
  if (lang === "") setReaderCopy(kind, null, () => t("markdown.codeCard.kindTextContent"));
  else kind.textContent = lang;
  const button = el("button", "tr-mini-btn md-copy-btn");
  button.type = "button";
  setReaderCopy(button, "title", () => t("markdown.codeCard.buttonTitle"));
  setReaderCopy(button, "aria-label", () => t("markdown.codeCard.setAttribute"));
  const label = el("span", "md-copy-label");
  setReaderCopy(label, null, () => t("transcript.copyToolButton.copy"));
  button.append(icon(ICON_COPY), label);
  button.addEventListener("click", () => {
    void copyText(text).then((ok) => {
      if (!button.isConnected) return;
      setReaderCopy(label, null, () => t(ok ? "transcript.copyToolButton.copyFeedback" : "transcript.copyToolButton.copyFeedback2"));
      button.dataset.tone = ok ? "ok" : "error";
    });
  });
  head.append(kind, button);
  const pre = el("pre", "tr-pre md-code-pre");
  const code = el("code");
  code.textContent = text;
  pre.append(code);
  card.append(head, pre);
  return card;
}

function inlineNode(span: Span): HTMLElement | Text {
  if (span.kind === "text") return document.createTextNode(span.text);
  if (span.kind === "code") {
    const code = el("code", "tr-inline-code md-inline-code");
    code.textContent = span.text;
    return code;
  }
  const wrap = el(span.style === "strong" ? "strong" : "em");
  wrap.textContent = span.text;
  return wrap;
}

function fillInline(host: HTMLElement, text: string): void {
  for (const span of parseInline(text)) host.append(inlineNode(span));
}

const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function headingNode(text: string, level: HeadingLevel, compact: boolean): HTMLElement {
  const heading = el(HEADING_TAGS[level - 1] ?? "h6", blockClass("md-heading md-h" + level, compact));
  fillInline(heading, text);
  return heading;
}

function blockNode(block: Block, compact: boolean): HTMLElement {
  if (block.type === "literal") {
    const paragraph = el("p", blockClass("tr-paragraph md-paragraph", compact));
    paragraph.textContent = block.text;
    return paragraph;
  }
  if (block.type === "heading") return headingNode(block.text, block.level, compact);
  if (block.type === "rule") return el("hr", blockClass("tr-rule md-rule", compact));
  if (block.type === "code") return codeCard(block.lang, block.text, compact);
  if (block.type === "quote") {
    const quote = el("blockquote", blockClass("tr-quote md-quote", compact));
    for (const child of block.children) quote.append(blockNode(child, compact));
    return quote;
  }
  if (block.type === "list") {
    const list = el(block.ordered ? "ol" : "ul", blockClass("tr-list-block md-list", compact));
    for (const item of block.items) {
      const entry = el("li");
      for (const child of item) entry.append(blockNode(child, compact));
      list.append(entry);
    }
    return list;
  }
  const paragraph = el("p", blockClass("tr-paragraph md-paragraph", compact));
  fillInline(paragraph, block.text);
  return paragraph;
}

/** Slices without splitting a surrogate pair at the boundary. */
function safeSlice(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

function truncationNote(shown: number, total: number, compact: boolean): HTMLElement {
  const note = el("div", blockClass("md-truncated tr-truncated", compact));
  note.setAttribute("role", "note");
  note.dataset.truncated = "true";
  setReaderCopy(note, null, () => t("markdown.truncationNote.noteTextContent", { shown, total }));
  return note;
}

/**
 * Safe Markdown: text nodes, code cards, headings, lists and quotes, nothing
 * else. Returns one DocumentFragment holding the top-level blocks; the caller
 * wraps it in a `.markdown` container (createMarkdownElement does that).
 */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const raw = typeof source === "string" ? source : String(source ?? "");
  const maxChars = options.maxChars;
  const limit = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 0 ? Math.floor(maxChars) : null;
  const truncated = limit !== null && raw.length > limit;
  const body = truncated && limit !== null ? safeSlice(raw, limit) : raw;
  const compact = options.compact === true;
  for (const block of parseBlocks(body, 0)) fragment.append(blockNode(block, compact));
  if (truncated && limit !== null) fragment.append(truncationNote(body.length, raw.length, compact));
  return fragment;
}

/**
 * Convenience wrapper: the canonical shared reading container. `compact:true`
 * adds `markdown-compact` here and `md-compact` on each block; code cards keep
 * their language label and one-click copy button at every size.
 */
export function createMarkdownElement(source: string, options: MarkdownOptions = {}): HTMLElement {
  const box = document.createElement("div");
  box.className = options.compact === true ? "markdown markdown-compact" : "markdown";
  box.append(renderMarkdown(source, options));
  return box;
}

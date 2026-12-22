import { marked, type Token, type Tokens } from "marked";
import { setReaderCopy } from "./reading-mode.js";
import { copyText } from "./view-utils.js";
import { t } from "./i18n/index.js";

/* Shared safe Markdown renderer. Marked only tokenizes untrusted source;
 * this renderer chooses every tag and attribute. Unsupported syntax stays
 * literal, including raw HTML, links and images. */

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

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined && className !== "") node.className = className;
  return node;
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

/** Keep the existing common-indent rule for fenced examples. */
function dedentCode(text: string): string {
  const lines = text.split("\n");
  let common = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    const content = line.trimStart();
    if (content !== "") common = Math.min(common, line.length - content.length);
  }
  return lines.map((line) => (line.trim() === "" ? "" : line.slice(common))).join("\n");
}

function fillInline(host: HTMLElement, tokens: readonly Token[], trimContinuation = false): void {
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const { raw, tokens: children } = token as Tokens.Text;
        if (children?.length) fillInline(host, children, trimContinuation);
        else {
          // Marked's text can encode bare ampersands and decode numeric entities.
          host.append(document.createTextNode(trimContinuation ? raw.replace(/\n[ \t]+/g, "\n") : raw));
        }
        break;
      }
      case "strong":
      case "em":
      case "del": {
        const tag = token.type as "strong" | "em" | "del";
        const wrap = el(tag, tag === "del" ? "md-del tr-del" : undefined);
        fillInline(wrap, (token as Tokens.Strong | Tokens.Em | Tokens.Del).tokens, trimContinuation);
        host.append(wrap);
        break;
      }
      case "codespan": {
        const code = el("code", "tr-inline-code md-inline-code");
        code.textContent = (token as Tokens.Codespan).text;
        host.append(code);
        break;
      }
      case "br":
        host.append(el("br"));
        break;
      case "escape":
        host.append(document.createTextNode((token as Tokens.Escape).text));
        break;
      default:
        host.append(document.createTextNode(token.raw));
    }
  }
}

const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function paragraph(compact: boolean): HTMLParagraphElement {
  return el("p", blockClass("tr-paragraph md-paragraph", compact));
}

function literalParagraph(text: string, compact: boolean): HTMLParagraphElement {
  const node = paragraph(compact);
  node.textContent = text;
  return node;
}

function tableNode(token: Tokens.Table, compact: boolean): HTMLElement {
  const wrap = el("div", blockClass("md-table-wrap tr-table-wrap", compact));
  const table = el("table", "md-table tr-table");
  function row(cells: Tokens.TableCell[], tag: "th" | "td"): HTMLTableRowElement {
    const tr = el("tr");
    cells.forEach((cell, index) => {
      const node = el(tag);
      const align = token.align[index];
      if (align === "left" || align === "center" || align === "right") node.dataset.align = align;
      fillInline(node, cell.tokens);
      tr.append(node);
    });
    return tr;
  }
  const head = el("thead");
  head.append(row(token.header, "th"));
  const body = el("tbody");
  for (const cells of token.rows) body.append(row(cells, "td"));
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function listNode(token: Tokens.List, compact: boolean, quoteDepth: number, listDepth: number): HTMLElement {
  if (listDepth >= MAX_LIST_DEPTH) return literalParagraph(token.raw.trimEnd(), compact);
  const list = el(token.ordered ? "ol" : "ul", blockClass("tr-list-block md-list", compact));
  if (token.ordered && typeof token.start === "number" && token.start !== 1) list.setAttribute("start", String(token.start));
  for (const item of token.items) {
    const task = item.task === true;
    const entry = el("li", task ? "md-task-item" : undefined);
    if (task) {
      const box = el("span", "md-task-box");
      box.dataset.checked = String(item.checked === true);
      box.setAttribute("aria-hidden", "true");
      entry.append(box);
    }
    appendBlocks(entry, item.tokens, compact, quoteDepth, listDepth + 1, task);
    list.append(entry);
  }
  return list;
}

function appendBlocks(
  host: HTMLElement | DocumentFragment,
  tokens: readonly Token[],
  compact: boolean,
  quoteDepth = 0,
  listDepth = 0,
  taskItem = false,
): void {
  for (const token of tokens) {
    switch (token.type) {
      case "heading": {
        const { depth, tokens: children } = token as Tokens.Heading;
        const heading = el(HEADING_TAGS[depth - 1] ?? "h6", blockClass("md-heading md-h" + depth, compact));
        fillInline(heading, children);
        host.append(heading);
        break;
      }
      case "paragraph":
      case "text": {
        // Marked uses block-level text for tight list items. Keep the same
        // paragraph structure as loose items and consume its task marker once.
        const children = (token as Tokens.Paragraph | Tokens.Text).tokens;
        const node = paragraph(compact);
        if (!children?.length) node.textContent = token.raw;
        else fillInline(node, taskItem && children[0]?.type === "checkbox" ? children.slice(1) : children, listDepth > 0);
        host.append(node);
        break;
      }
      case "hr":
        host.append(el("hr", blockClass("tr-rule md-rule", compact)));
        break;
      case "code": {
        const { lang, text, codeBlockStyle } = token as Tokens.Code;
        const label = lang?.trim().split(/[ \t]+/, 1)[0] ?? "";
        const safeLang = /^[\w+#.-]+$/.test(label) ? label.slice(0, 24).toLowerCase() : "";
        host.append(codeCard(safeLang, codeBlockStyle === "indented" ? text : dedentCode(text), compact));
        break;
      }
      case "blockquote": {
        if (quoteDepth >= MAX_QUOTE_DEPTH) host.append(literalParagraph(token.raw.trimEnd(), compact));
        else {
          const quote = el("blockquote", blockClass("tr-quote md-quote", compact));
          appendBlocks(quote, (token as Tokens.Blockquote).tokens, compact, quoteDepth + 1, listDepth);
          host.append(quote);
        }
        break;
      }
      case "list":
        host.append(listNode(token as Tokens.List, compact, quoteDepth, listDepth));
        break;
      case "table":
        host.append(tableNode(token as Tokens.Table, compact));
        break;
      case "space":
        break;
      case "checkbox":
        if (!taskItem) host.append(literalParagraph(token.raw, compact));
        break;
      default:
        host.append(literalParagraph(token.raw, compact));
    }
  }
}

/**
 * Marked has no lexer depth option. If it exhausts its stack on a single
 * line of containers, keep just the supported prefix and the literal tail;
 * other lexer stack overflows degrade to the original text.
 */
function appendDepthFallback(fragment: DocumentFragment, body: string, compact: boolean): void {
  const markers = /(?:>[ \t]?|[-+*][ \t]+|\d{1,9}[.)][ \t]+)/y;
  let host: HTMLElement | DocumentFragment = fragment;
  let end = 0;
  let quoteDepth = 0;
  let listDepth = 0;
  if (!/[\r\n]/.test(body)) {
    for (let match = markers.exec(body); match; match = markers.exec(body)) {
      const marker = match[0];
      if (marker.startsWith(">")) {
        if (quoteDepth >= MAX_QUOTE_DEPTH) break;
        quoteDepth += 1;
        const quote = el("blockquote", blockClass("tr-quote md-quote", compact));
        host.append(quote);
        host = quote;
      } else {
        if (listDepth >= MAX_LIST_DEPTH) break;
        listDepth += 1;
        const list = el(/^\d/.test(marker) ? "ol" : "ul", blockClass("tr-list-block md-list", compact));
        const entry = el("li");
        list.append(entry);
        host.append(list);
        host = entry;
      }
      end = markers.lastIndex;
    }
  }
  host.append(literalParagraph(body.slice(end), compact));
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

// Cache token data only; all callers read it without mutation and build fresh DOM.
const TOKEN_CACHE_LIMIT = 128;
const TOKEN_CACHE_MAX_SOURCE = 64 * 1024;
const tokenCache = new Map<string, readonly Token[]>();

function lexMarkdown(body: string): readonly Token[] {
  if (body.length > TOKEN_CACHE_MAX_SOURCE) return marked.lexer(body, { gfm: true, breaks: false });
  const key = body.replace(/\r\n?/g, "\n");
  const cached = tokenCache.get(key);
  if (cached) tokenCache.delete(key);
  // Do not cache failures; the depth fallback still uses the original body.
  const tokens = cached ?? marked.lexer(body, { gfm: true, breaks: false });
  tokenCache.set(key, tokens);
  if (tokenCache.size > TOKEN_CACHE_LIMIT) tokenCache.delete(tokenCache.keys().next().value!);
  return tokens;
}

/** Returns the allowlisted Markdown blocks as a DocumentFragment. */
export function renderMarkdown(source: string, options: MarkdownOptions = {}): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const raw = typeof source === "string" ? source : String(source ?? "");
  const maxChars = options.maxChars;
  const limit = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 0 ? Math.floor(maxChars) : null;
  const truncated = limit !== null && raw.length > limit;
  const body = truncated && limit !== null ? safeSlice(raw, limit) : raw;
  const compact = options.compact === true;
  let tokens: readonly Token[] | undefined;
  try {
    tokens = lexMarkdown(body);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    appendDepthFallback(fragment, body, compact);
  }
  if (tokens) appendBlocks(fragment, tokens, compact);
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

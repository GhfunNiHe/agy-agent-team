/**
 * v0.7.0 M2 reading experience: shared safe Markdown renderer and the member
 * transcript preview built on top of it. The renderer is exercised through a
 * tiny fake DOM so tests can assert exact element structure, text retention,
 * copy-button behavior and the transcript preview's selection rules.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

type Listener = () => void;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | null = null;
  textContent: string;

  constructor(text: string) {
    this.textContent = text;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

type FakeNode = FakeElement | FakeText;

class FakeElement {
  readonly nodeType = 1;
  readonly tag: string;
  parentNode: FakeElement | null = null;
  readonly nodes: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  private readonly classes = new Set<string>();
  private ownText = "";
  isBodyRoot = false;
  ownerDocument: FakeDocument | null = null;
  type = "";
  title = "";
  value = "";
  selected = false;
  onSelect: ((value: string) => void) | null = null;
  readonly focusCalls: Array<{ preventScroll?: boolean }> = [];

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
    this.classes.clear();
    for (const name of value.split(/\s+/)) {
      if (name !== "") this.classes.add(name);
    }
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
    let node: FakeNode | null = this;
    while (node !== null) {
      if (node instanceof FakeElement && node.isBodyRoot) return true;
      node = node.parentNode;
    }
    return false;
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node instanceof FakeElement && node.tag === "#fragment") {
      for (const child of [...node.nodes]) this.appendChild(child);
      return node;
    }
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.nodes.push(node);
    return node;
  }

  removeChild<T extends FakeNode>(node: T): T {
    const index = this.nodes.indexOf(node);
    if (index >= 0) {
      this.nodes.splice(index, 1);
      node.parentNode = null;
    }
    return node;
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

  addEventListener(name: string, listener: Listener): void {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }

  fire(name: string): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener();
  }

  click(): void {
    this.fire("click");
  }

  select(): void {
    this.selected = true;
    this.onSelect?.(this.value);
  }

  focus(options?: { preventScroll?: boolean }): void {
    this.focusCalls.push({ preventScroll: options?.preventScroll });
    if (this.ownerDocument !== null) {
      this.ownerDocument.focusLog.push(this);
      this.ownerDocument.activeElement = this;
    }
  }
}

interface FakeDocument {
  body: FakeElement;
  activeElement: FakeElement | null;
  focusLog: FakeElement[];
  createElement(tag: string): FakeElement;
  createElementNS(namespace: string, tag: string): FakeElement;
  createTextNode(text: string): FakeText;
  createDocumentFragment(): FakeElement;
  execCommand(command: string): boolean;
}

function makeDocument(
  execCommand: (command: string) => boolean,
  onSelect: (value: string) => void,
): FakeDocument {
  let owner: FakeDocument | null = null;
  const create = (tag: string): FakeElement => {
    const node = new FakeElement(tag);
    node.onSelect = onSelect;
    node.ownerDocument = owner;
    return node;
  };
  const doc: FakeDocument = {
    body: null as unknown as FakeElement,
    activeElement: null,
    focusLog: [],
    createElement: create,
    createElementNS: (_namespace: string, tag: string) => create(tag),
    createTextNode: (text: string) => new FakeText(text),
    createDocumentFragment: () => create("#fragment"),
    execCommand,
  };
  owner = doc;
  const body = new FakeElement("body");
  body.isBodyRoot = true;
  body.ownerDocument = doc;
  doc.body = body;
  return doc;
}

interface MarkdownOptionsLike {
  maxChars?: number;
  compact?: boolean;
}

interface PreviewOptionsLike {
  onOpen?: () => void;
  maxItems?: number;
}

interface M2Api {
  renderMarkdown(source: string, options?: MarkdownOptionsLike): FakeElement;
  createMarkdownElement(source: string, options?: MarkdownOptionsLike): FakeElement;
  renderTranscriptPreview(raw: unknown, options?: PreviewOptionsLike): FakeElement;
  MAX_QUOTE_DEPTH: number;
  MAX_LIST_DEPTH: number;
}

interface HarnessOptions {
  clipboard?: "ok" | "fail" | "missing";
  execCommand?: boolean;
}

interface Harness {
  api: M2Api;
  doc: FakeDocument;
  clipboardWrites: string[];
  execCommands: string[];
  execTexts: string[];
  selectValues: string[];
  fallbackClasses: string[];
}

let moduleScript: Script | null = null;

beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: [
        "export { MAX_QUOTE_DEPTH, MAX_LIST_DEPTH, renderMarkdown, createMarkdownElement } from \"./markdown.ts\";",
        "export { renderTranscriptPreview } from \"./transcript.ts\";",
      ].join("\n"),
      loader: "ts",
    },
    platform: "browser",
    target: "es2022",
    bundle: true,
    globalName: "V070MarkdownModule",
    format: "iife",
    write: false,
    logLevel: "silent",
  });
  const output = outputFiles[0];
  if (!output) throw new Error("esbuild produced no v0.7.0 markdown bundle");
  moduleScript = new Script(output.text + "\nV070MarkdownModule;");
});

function harness(options: HarnessOptions = {}): Harness {
  if (moduleScript === null) throw new Error("v0.7.0 markdown bundle did not load");
  const clipboardMode = options.clipboard ?? "ok";
  const clipboardWrites: string[] = [];
  const execCommands: string[] = [];
  const execTexts: string[] = [];
  const selectValues: string[] = [];
  const fallbackClasses: string[] = [];
  let doc: FakeDocument;
  doc = makeDocument(
    (command: string): boolean => {
      execCommands.push(command);
      const area = doc.body.children.find((child) => child.tag === "textarea");
      if (area) execTexts.push(area.value);
      return options.execCommand === true;
    },
    (value: string): void => {
      selectValues.push(value);
      const area = doc.body.children.find((child) => child.tag === "textarea");
      if (area) fallbackClasses.push(area.className);
    },
  );
  const nav = clipboardMode === "missing"
    ? {}
    : {
        clipboard: {
          writeText: async (text: string): Promise<void> => {
            clipboardWrites.push(text);
            if (clipboardMode === "fail") throw new Error("clipboard denied");
          },
        },
      };
  const api = moduleScript.runInNewContext({
    document: doc,
    navigator: nav,
    HTMLElement: FakeElement,
    AbortController,
  }) as M2Api;
  return { api, doc, clipboardWrites, execCommands, execTexts, selectValues, fallbackClasses };
}

function descendants(root: FakeElement): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeElement): void => {
    for (const child of node.children) {
      found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function byClass(root: FakeElement, name: string): FakeElement[] {
  return descendants(root).filter((node) => node.classList.contains(name));
}

function byTag(root: FakeElement, tag: string): FakeElement[] {
  return descendants(root).filter((node) => node.tag === tag);
}

function at<T>(items: readonly T[], index = 0): T {
  const item = items[index];
  if (item === undefined) throw new Error("missing item at index " + index);
  return item;
}

async function settle(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await setImmediate();
}

function entryAt(index: number, role: string, blocks: Array<Record<string, unknown>>, at = ""): Record<string, unknown> {
  return { index, role, at, blocks };
}

function pageOf(...entries: Array<Record<string, unknown>>): Record<string, unknown> {
  return { entries };
}


describe("v0.7.0 M2 shared Markdown renderer", () => {
  it("renders semantic h1–h6 headings and keeps non-heading hashes literal", () => {
    const h = harness();
    const source = [
      "# 一级标题",
      "## 二级标题",
      "### 三级标题",
      "#### 四级标题",
      "##### 五级标题",
      "###### 六级标题",
      "",
      "#不是标题",
      "####### 七级",
    ].join("\n");
    const root = h.api.renderMarkdown(source);
    const tags = ["h1", "h2", "h3", "h4", "h5", "h6"];
    const headings = tags.flatMap((tag) => byTag(root, tag));
    expect(headings.map((node) => node.tag)).toEqual(tags);
    expect(headings.map((node) => node.textContent)).toEqual(["一级标题", "二级标题", "三级标题", "四级标题", "五级标题", "六级标题"]);
    for (let index = 0; index < headings.length; index += 1) {
      const node = at(headings, index);
      expect(node.classList.contains("md-heading")).toBe(true);
      expect(node.classList.contains("md-h" + (index + 1))).toBe(true);
    }
    expect(byClass(root, "md-heading")).toHaveLength(6);
    const paragraph = at(byTag(root, "p"));
    expect(paragraph.textContent).toBe("#不是标题\n####### 七级");
    expect(paragraph.classList.contains("md-paragraph")).toBe(true);
    expect(paragraph.classList.contains("tr-paragraph")).toBe(true);
    const trailing = h.api.renderMarkdown("## 带尾井号 ##");
    expect(at(byTag(trailing, "h2")).textContent).toBe("带尾井号");
  });

  it("renders paragraphs with soft breaks, lists, quotes and rules in source order", () => {
    const h = harness();
    const source = [
      "第一行",
      "第二行",
      "",
      "- alpha",
      "- **beta** 和 `code`",
      "",
      "1. one",
      "2. two",
      "",
      "> quoted",
      "> **more**",
      "",
      "---",
      "",
      "after rule",
    ].join("\n");
    const root = h.api.renderMarkdown(source);
    const blocks = root.children;
    expect(blocks.map((node) => node.tag)).toEqual(["p", "ul", "ol", "blockquote", "hr", "p"]);
    expect(at(blocks, 0).textContent).toBe("第一行\n第二行");
    expect(at(blocks, 0).classList.contains("md-paragraph")).toBe(true);
    const ul = at(blocks, 1);
    expect(ul.classList.contains("tr-list-block")).toBe(true);
    expect(ul.classList.contains("md-list")).toBe(true);
    expect(ul.children).toHaveLength(2);
    expect(at(ul.children, 0).tag).toBe("li");
    expect(at(byTag(at(ul.children, 0), "p")).textContent).toBe("alpha");
    const richItem = at(ul.children, 1);
    expect(at(byTag(richItem, "strong")).textContent).toBe("beta");
    const inlineCode = at(byTag(richItem, "code"));
    expect(inlineCode.textContent).toBe("code");
    expect(inlineCode.classList.contains("md-inline-code")).toBe(true);
    expect(inlineCode.classList.contains("tr-inline-code")).toBe(true);
    const ol = at(blocks, 2);
    expect(ol.tag).toBe("ol");
    expect(ol.children).toHaveLength(2);
    expect(at(byTag(at(ol.children, 0), "p")).textContent).toBe("one");
    const quote = at(blocks, 3);
    expect(quote.classList.contains("md-quote")).toBe(true);
    expect(at(byTag(quote, "p")).textContent).toBe("quoted\nmore");
    expect(at(byTag(quote, "strong")).textContent).toBe("more");
    const rule = at(blocks, 4);
    expect(rule.tag).toBe("hr");
    expect(rule.classList.contains("md-rule")).toBe(true);
    expect(at(blocks, 5).textContent).toBe("after rule");
  });

  it("formats inline code, strong and em while keeping snake_case and stray markers literal", () => {
    const h = harness();
    const source = "普通 **粗体** 与 *斜体* 与 _下斜_ 与 __下粗__；snake_case_name；`inline <x>`";
    const root = h.api.renderMarkdown(source);
    expect(byTag(root, "strong").map((node) => node.textContent)).toEqual(["粗体", "下粗"]);
    expect(byTag(root, "em").map((node) => node.textContent)).toEqual(["斜体", "下斜"]);
    const inlineCode = at(byTag(root, "code"));
    expect(inlineCode.textContent).toBe("inline <x>");
    expect(inlineCode.classList.contains("md-inline-code")).toBe(true);
    expect(inlineCode.classList.contains("tr-inline-code")).toBe(true);
    expect(at(byTag(root, "p")).textContent).toBe("普通 粗体 与 斜体 与 下斜 与 下粗；snake_case_name；inline <x>");
    for (const literal of ["未闭合 **双星号", "未闭合 *单星号"]) {
      const plain = h.api.renderMarkdown(literal);
      expect(at(byTag(plain, "p")).textContent).toBe(literal);
      expect(byTag(plain, "strong")).toHaveLength(0);
      expect(byTag(plain, "em")).toHaveLength(0);
    }
  });

  it("keeps ordinary function-call prose verbatim without call-header shortening", () => {
    const h = harness();
    const single = "collectEvidence(alpha, beta, gamma, delta, epsilon, zeta, eta, theta, iota, kappa, lambda, mu, nu)";
    const multi = ["renderSnapshot(", "firstArgument,", "secondArgument,", "thirdArgument", ")"].join("\n");
    for (const source of [single, multi]) {
      const root = h.api.renderMarkdown(source);
      const paragraph = at(byTag(root, "p"));
      expect(paragraph.textContent).toBe(source);
      expect(byTag(root, "code")).toHaveLength(0);
      expect(byClass(root, "tr-code-inline")).toHaveLength(0);
      expect(root.textContent).not.toContain("…");
    }
    const prose = "before computeThing(one, two, three) after";
    expect(at(byTag(h.api.renderMarkdown(prose), "p")).textContent).toBe(prose);
  });

  it("renders fenced code cards with a language label and the common-indent rule", () => {
    const h = harness();
    const source = [
      "```ts",
      "    if (ok) {",
      "      run();",
      "    }",
      "",
      "    return x;",
      "```",
      "",
      "```",
      "plain",
      "```",
    ].join("\n");
    const root = h.api.renderMarkdown(source);
    expect(root.children.map((node) => node.tag)).toEqual(["div", "div"]);
    const first = at(root.children);
    expect(first.classList.contains("tr-code")).toBe(true);
    expect(first.classList.contains("md-code")).toBe(true);
    expect(at(byClass(first, "md-code-lang")).textContent).toBe("ts");
    expect(at(byClass(first, "tr-code-lang")).textContent).toBe("ts");
    const pre = at(byTag(first, "pre"));
    expect(pre.classList.contains("tr-pre")).toBe(true);
    expect(pre.classList.contains("md-code-pre")).toBe(true);
    expect(at(byTag(pre, "code")).textContent).toBe("if (ok) {\n  run();\n}\n\nreturn x;");
    const second = at(root.children, 1);
    expect(at(byClass(second, "md-code-lang")).textContent).toBe("代码");
    expect(at(byTag(second, "code")).textContent).toBe("plain");
  });

  it("removes only the common code indent and keeps relative indentation", () => {
    const h = harness();
    const source = ["```js", "  a", "    b", "", " c", "```"].join("\n");
    const root = h.api.renderMarkdown(source);
    expect(at(byTag(root, "code")).textContent).toBe(" a\n   b\n\nc");
  });

  it("does not close a four-backtick fence on shorter or info-bearing fences", () => {
    const h = harness();
    const inner = ["```js", "const a = 1;", "```", "```json", "{\"a\":1}", "```"].join("\n");
    const source = ["````md", inner, "````", "", "after fence"].join("\n");
    const root = h.api.renderMarkdown(source);
    expect(root.children.map((node) => node.tag)).toEqual(["div", "p"]);
    const card = at(root.children, 0);
    expect(at(byClass(card, "md-code-lang")).textContent).toBe("md");
    expect(at(byTag(card, "code")).textContent).toBe(inner);
    expect(at(byTag(root, "p")).textContent).toBe("after fence");
  });

  it("requires a closing fence at least as long as its opener and ignores closing info", () => {
    const h = harness();
    const source = ["`````ts", "line 1", "````not-a-close", "````", "line 2", "`````", "", "after"].join("\n");
    const root = h.api.renderMarkdown(source);
    const card = at(root.children, 0);
    expect(at(byClass(card, "md-code-lang")).textContent).toBe("ts");
    expect(at(byTag(card, "code")).textContent).toBe("line 1\n````not-a-close\n````\nline 2");
    expect(at(byTag(root, "p")).textContent).toBe("after");
  });

  it("keeps backtick fences as literal text inside a tilde fence", () => {
    const h = harness();
    const source = ["~~~text", "```js", "inside", "```", "~~~", "", "after"].join("\n");
    const root = h.api.renderMarkdown(source);
    expect(root.children.map((node) => node.tag)).toEqual(["div", "p"]);
    const card = at(root.children, 0);
    expect(at(byClass(card, "md-code-lang")).textContent).toBe("text");
    expect(at(byTag(card, "code")).textContent).toBe("```js\ninside\n```");
    expect(at(byTag(root, "p")).textContent).toBe("after");
  });

  it("keeps indented non-list continuation lines inside their list item", () => {
    const h = harness();
    const continued = h.api.renderMarkdown(["- first", "  continued line", "    further indented", "- second"].join("\n"));
    const list = at(continued.children);
    expect(byClass(continued, "md-list")).toHaveLength(1);
    expect(list.children).toHaveLength(2);
    expect(byTag(list, "p").map((node) => node.textContent)).toEqual(["first\ncontinued line\nfurther indented", "second"]);
    const multi = h.api.renderMarkdown(["- first", "", "  second paragraph", "- second"].join("\n"));
    const multiItems = at(multi.children).children;
    expect(multiItems).toHaveLength(2);
    expect(byTag(at(multiItems, 0), "p").map((node) => node.textContent)).toEqual(["first", "second paragraph"]);
    expect(byTag(at(multiItems, 1), "p").map((node) => node.textContent)).toEqual(["second"]);
    const quoted = h.api.renderMarkdown(["- note", "  > quoted inside", "- next"].join("\n"));
    expect(byClass(quoted, "md-quote")).toHaveLength(1);
    expect(at(byClass(quoted, "md-quote")).textContent).toContain("quoted inside");
  });

  it("renders nested lists without dropping child items", () => {
    const h = harness();
    const root = h.api.renderMarkdown(["- first", "  - child", "    - grandchild", "- second"].join("\n"));
    expect(byClass(root, "md-list")).toHaveLength(3);
    const top = at(root.children);
    expect(top.tag).toBe("ul");
    expect(top.children).toHaveLength(2);
    const first = at(top.children, 0);
    expect(first.children.map((node) => node.tag)).toEqual(["p", "ul"]);
    const childList = at(first.children, 1);
    expect(childList.children).toHaveLength(1);
    expect(byTag(childList, "p").map((node) => node.textContent)).toEqual(["child", "grandchild"]);
    expect(byTag(at(top.children, 1), "p").map((node) => node.textContent)).toEqual(["second"]);
  });

  it("caps deeply nested unordered lists at sixteen levels without throwing", () => {
    const h = harness();
    expect(h.api.MAX_LIST_DEPTH).toBe(16);
    const source = "- ".repeat(4000) + "tail";
    const root = h.api.renderMarkdown(source);
    expect(byClass(root, "md-list")).toHaveLength(16);
    expect(byTag(root, "ul")).toHaveLength(16);
    const paragraphs = byClass(root, "md-paragraph");
    expect(paragraphs).toHaveLength(1);
    expect(at(paragraphs).textContent).toBe("- ".repeat(4000 - 16) + "tail");
  });

  it("caps deeply nested ordered lists at sixteen levels without throwing", () => {
    const h = harness();
    const source = "1. ".repeat(3500) + "tail";
    const root = h.api.renderMarkdown(source);
    expect(byClass(root, "md-list")).toHaveLength(16);
    expect(byTag(root, "ol")).toHaveLength(16);
    const paragraphs = byClass(root, "md-paragraph");
    expect(paragraphs).toHaveLength(1);
    expect(at(paragraphs).textContent).toBe("1. ".repeat(3500 - 16) + "tail");
  });

  it("keeps quote and list depth counters independent", () => {
    const h = harness();
    const quoteThenList = h.api.renderMarkdown("> ".repeat(16) + "- ".repeat(30) + "tail");
    expect(byClass(quoteThenList, "md-quote")).toHaveLength(16);
    expect(byClass(quoteThenList, "md-list")).toHaveLength(16);
    expect(quoteThenList.textContent).toContain("tail");
    const listThenQuote = h.api.renderMarkdown("- ".repeat(16) + "> ".repeat(30) + "deep");
    expect(byClass(listThenQuote, "md-list")).toHaveLength(16);
    expect(byClass(listThenQuote, "md-quote")).toHaveLength(16);
    expect(listThenQuote.textContent).toContain("deep");
  });

  it("caps quote nesting at sixteen and degrades deeper markers to one literal paragraph", () => {
    const h = harness();
    expect(h.api.MAX_QUOTE_DEPTH).toBe(16);
    const exact = h.api.renderMarkdown("> ".repeat(16) + "**deep**");
    expect(byClass(exact, "md-quote")).toHaveLength(16);
    expect(byTag(exact, "strong").map((node) => node.textContent)).toEqual(["deep"]);
    expect(at(byTag(exact, "p")).textContent).toBe("deep");
    const root = h.api.renderMarkdown("> ".repeat(50) + "**deep**");
    expect(byClass(root, "md-quote")).toHaveLength(16);
    let current = root;
    for (let level = 0; level < 16; level += 1) {
      expect(current.children).toHaveLength(1);
      current = at(current.children);
      expect(current.classList.contains("md-quote")).toBe(true);
    }
    const leaf = at(current.children);
    expect(leaf.tag).toBe("p");
    expect(leaf.textContent).toBe("> ".repeat(50 - 16) + "**deep**");
    expect(byTag(current, "strong")).toHaveLength(0);
    expect(byClass(current, "md-quote")).toHaveLength(0);
  });

  it("truncates by code units without splitting an emoji and appends a typed note", () => {
    const h = harness();
    const root = h.api.renderMarkdown("abcdef", { maxChars: 3 });
    expect(root.children).toHaveLength(2);
    expect(at(root.children, 0).textContent).toBe("abc");
    const note = at(root.children, 1);
    expect(note.tag).toBe("div");
    expect(note.classList.contains("md-truncated")).toBe(true);
    expect(note.classList.contains("tr-truncated")).toBe(true);
    expect(note.getAttribute("role")).toBe("note");
    expect(note.dataset.truncated).toBe("true");
    expect(note.textContent).toBe("内容较长，已截断：仅显示前 3 个字符（原文 6 个字符）。");
    const emoji = h.api.renderMarkdown("a😀b", { maxChars: 2 });
    expect(at(emoji.children, 0).textContent).toBe("a");
    expect(at(emoji.children, 1).textContent).toContain("前 1 个字符");
    expect(at(emoji.children, 1).textContent).toContain("原文 4 个字符");
    const joined = h.api.renderMarkdown("a😀b", { maxChars: 3 });
    expect(joined.children).toHaveLength(2);
    expect(at(joined.children, 0).textContent).toBe("a😀");
    for (const maxChars of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const untouched = h.api.renderMarkdown("abcdef", { maxChars });
      expect(untouched.textContent).toBe("abcdef");
      expect(byClass(untouched, "md-truncated")).toHaveLength(0);
    }
    const zero = h.api.renderMarkdown("abc", { maxChars: 0 });
    expect(zero.children).toHaveLength(1);
    expect(at(zero.children).classList.contains("md-truncated")).toBe(true);
    expect(at(zero.children).textContent).toContain("前 0 个字符");
  });

  it("applies compact block classes and exposes the canonical .markdown wrapper", () => {
    const h = harness();
    const source = ["# 标题", "", "段落 **粗**", "", "- 项目", "", "```ts", "const x = 1;", "```"].join("\n");
    const normal = h.api.renderMarkdown(source);
    const compact = h.api.renderMarkdown(source, { compact: true });
    expect(byClass(normal, "md-compact")).toHaveLength(0);
    expect(compact.children).toHaveLength(normal.children.length);
    expect(compact.children.every((node) => node.classList.contains("md-compact"))).toBe(true);
    expect(byClass(compact, "md-compact").length).toBeGreaterThan(compact.children.length);
    expect(at(byClass(compact, "md-code")).classList.contains("md-compact")).toBe(true);
    const box = h.api.createMarkdownElement("**bold**");
    expect(box.className).toBe("markdown");
    expect(at(byTag(box, "strong")).textContent).toBe("bold");
    const compactBox = h.api.createMarkdownElement("**bold**", { compact: true });
    expect(compactBox.className).toBe("markdown markdown-compact");
    expect(at(byTag(compactBox, "p")).classList.contains("md-compact")).toBe(true);
  });

  it("renders GFM tables with aligned headers, inline formatting and escaped pipes", () => {
    const h = harness();
    const source = [
      "| **Left** | Center | Right | Default |",
      "| :--- | :---: | ---: | --- |",
      "| `a\\|b` | c\\|d | ~~old~~ | plain |",
      "| another | row | 42 | value |",
    ].join("\n");
    const root = h.api.createMarkdownElement(source, { compact: true });
    const wrap = at(root.children);
    expect(root.classList.contains("markdown-compact")).toBe(true);
    expect(wrap.tag).toBe("div");
    expect(wrap.className).toBe("md-table-wrap tr-table-wrap md-compact");
    expect(at(h.api.renderMarkdown(source).children).classList.contains("md-compact")).toBe(false);
    const table = at(wrap.children);
    expect(table.tag).toBe("table");
    expect(table.className).toBe("md-table tr-table");
    expect(table.children.map((node) => node.tag)).toEqual(["thead", "tbody"]);
    const head = at(at(table.children).children);
    const rows = at(table.children, 1).children;
    expect(head.tag).toBe("tr");
    expect(head.children.map((cell) => cell.tag)).toEqual(["th", "th", "th", "th"]);
    expect(head.children.map((cell) => cell.textContent)).toEqual(["Left", "Center", "Right", "Default"]);
    expect(at(byTag(head, "strong")).textContent).toBe("Left");
    expect(rows.map((row) => row.tag)).toEqual(["tr", "tr"]);
    for (const row of [head, ...rows]) {
      expect(row.children.map((cell) => cell.dataset.align)).toEqual(["left", "center", "right", undefined]);
      expect(row.children.every((cell) => cell.getAttribute("style") === null)).toBe(true);
    }
    const first = at(rows);
    expect(first.children.map((cell) => cell.tag)).toEqual(["td", "td", "td", "td"]);
    expect(first.children.map((cell) => cell.textContent)).toEqual(["a|b", "c|d", "old", "plain"]);
    expect(at(byClass(first, "md-inline-code")).textContent).toBe("a|b");
    expect(at(byClass(first, "md-del")).textContent).toBe("old");
  });

  it("renders nested inline markup, double-backtick codespans and hard breaks", () => {
    const h = harness();
    const root = h.api.renderMarkdown("**bold `code`** and ***bold-italic***  \n~~*gone*~~ and ``use `x` & \"quotes\"``");
    const paragraph = at(byTag(root, "p"));
    const bold = at(byTag(paragraph, "strong"));
    expect(at(byTag(bold, "code")).textContent).toBe("code");
    const boldItalic = at(byTag(paragraph, "em"));
    expect(at(byTag(boldItalic, "strong")).textContent).toBe("bold-italic");
    expect(byTag(paragraph, "br")).toHaveLength(1);
    const del = at(byTag(paragraph, "del"));
    expect(del.className).toBe("md-del tr-del");
    expect(at(byTag(del, "em")).textContent).toBe("gone");
    expect(at(byTag(paragraph, "code"), 1).textContent).toBe('use `x` & "quotes"');
  });

  it("renders tight and loose task items with safe visual checkboxes and paragraphs", () => {
    const h = harness();
    const tight = h.api.renderMarkdown("- [x] **Done**\n- [ ] Open\n- Plain");
    const loose = h.api.renderMarkdown("1. [X] **Done**\n\n2. [ ] Open\n\n3. Plain");
    for (const root of [tight, loose]) {
      const items = at(root.children).children;
      expect(items.map((item) => item.textContent)).toEqual(["Done", "Open", "Plain"]);
      expect(byTag(root, "input")).toHaveLength(0);
      for (const [index, checked] of ["true", "false"].entries()) {
        const item = at(items, index);
        expect(item.className).toBe("md-task-item");
        expect(item.children.map((child) => child.tag)).toEqual(["span", "p"]);
        const box = at(item.children);
        expect(box.className).toBe("md-task-box");
        expect(box.dataset.checked).toBe(checked);
        expect(box.getAttribute("aria-hidden")).toBe("true");
        expect(at(item.children, 1).className).toBe("tr-paragraph md-paragraph");
      }
      expect(at(byTag(at(items), "strong")).textContent).toBe("Done");
      expect(at(items, 2).classList.contains("md-task-item")).toBe(false);
      expect(at(items, 2).children.map((child) => child.tag)).toEqual(["p"]);
    }
  });

  it("keeps raw tags, punctuation and source entities literal without double-escaping", () => {
    const h = harness();
    const rawTag = `<img alt="a & b's">`;
    const rawCode = `<script> & " ' &amp;`;
    const definition = "[ref]: https://example.test";
    const inline = `before ${rawTag} & " ' \\& &lt; \`${rawCode}\` [ref]`;
    const root = h.api.renderMarkdown([inline, rawTag, definition].join("\n\n"));
    expect(root.children.map((block) => block.textContent.trimEnd())).toEqual([
      `before ${rawTag} & " ' & &lt; ${rawCode} [ref]`,
      rawTag,
      definition,
    ]);
    expect(at(byTag(root, "code")).textContent).toBe(rawCode);
    expect(byTag(root, "img")).toHaveLength(0);
    expect(byTag(root, "script")).toHaveLength(0);
    expect(byTag(root, "a")).toHaveLength(0);
  });

  it("preserves bare ampersands and named, decimal and hex entities across Markdown blocks", () => {
    const h = harness();
    const literal = "A & B &amp; &lt;tag&gt; &#39; &#x27;";
    const code = "a & b &#39;";
    const root = h.api.renderMarkdown([
      `# ${literal}`,
      "",
      `${literal} \\* \\| \`${code}\`  `,
      "hard break",
      "soft break",
      "",
      `- ${literal}`,
      `    ${literal}`,
      "",
      `| ${literal} | Pipe |`,
      "| --- | --- |",
      `| ${literal} \\* | a\\|b \`c\\|d & e &#39;\` |`,
      "",
      "```",
      code,
      "```",
    ].join("\n"));
    expect(at(byTag(root, "h1")).textContent).toBe(literal);
    const prose = at(root.children, 1);
    expect(prose.textContent).toBe(`${literal} * | ${code}hard break\nsoft break`);
    expect(prose.children.map((child) => child.tag)).toEqual(["code", "br"]);
    expect(at(byTag(prose, "code")).textContent).toBe(code);
    expect(at(byTag(root, "li")).textContent).toBe(`${literal}\n${literal}`);
    expect(at(byTag(root, "th")).textContent).toBe(literal);
    const cells = byTag(root, "td");
    expect(cells.map((cell) => cell.textContent)).toEqual([`${literal} *`, "a|b c|d & e &#39;"]);
    expect(at(byTag(at(cells, 1), "code")).textContent).toBe("c|d & e &#39;");
    expect(at(byTag(root, "pre")).textContent).toBe(code);
  });

  it("never turns untrusted HTML or link syntax into executable markup", () => {
    const h = harness();
    const source = [
      "# <img src=x onerror=alert(1)>",
      "",
      "段落 <script>alert('x')</script> 与 [链接](https://example.test/a) 和 ![图](https://example.test/x.png)",
      "",
      "```html",
      "<a href=\"javascript:alert(1)\">go</a>",
      "```",
      "",
      "> <iframe src=\"https://example.test/\"></iframe>",
    ].join("\n");
    const root = h.api.renderMarkdown(source);
    const nodes = descendants(root);
    const forbidden = ["a", "img", "script", "iframe", "object", "embed", "style", "link", "form", "input"];
    for (const tag of forbidden) {
      expect(nodes.filter((node) => node.tag === tag)).toHaveLength(0);
    }
    for (const node of nodes) {
      for (const name of node.attributes.keys()) {
        expect(name === "href" || name === "src" || name === "srcdoc" || name.startsWith("on")).toBe(false);
      }
    }
    const text = root.textContent;
    expect(text).toContain("<img src=x onerror=alert(1)>");
    expect(text).toContain("<script>alert('x')</script>");
    expect(text).toContain("[链接](https://example.test/a)");
    expect(text).toContain("![图](https://example.test/x.png)");
    expect(text).toContain("<a href=\"javascript:alert(1)\">go</a>");
    expect(text).toContain("<iframe src=\"https://example.test/\"></iframe>");
    const rendererSource = readFileSync(resolve(import.meta.dirname, "../ui/markdown.ts"), "utf8");
    expect(rendererSource).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|DOMParser|\.srcdoc\b/);
  });


});

describe("v0.7.0 M2 code copy and transcript preview", () => {
  it("copies fenced code with the Clipboard API and confirms success", async () => {
    const h = harness();
    const box = h.api.createMarkdownElement(["```ts", "const x = 1;", "```"].join("\n"));
    h.doc.body.append(box);
    const button = at(byClass(box, "md-copy-btn"));
    expect(button.tag).toBe("button");
    expect(button.type).toBe("button");
    expect(button.title).toBe("复制代码");
    expect(button.getAttribute("aria-label")).toBe("复制这段代码");
    const label = at(byClass(button, "md-copy-label"));
    expect(label.textContent).toBe("复制");
    button.click();
    await settle();
    expect(h.clipboardWrites).toEqual(["const x = 1;"]);
    expect(label.textContent).toBe("已复制");
    expect(button.dataset.tone).toBe("ok");
  });

  it("falls back to a hidden textarea and execCommand when Clipboard is unavailable", async () => {
    const h = harness({ clipboard: "missing", execCommand: true });
    const box = h.api.createMarkdownElement(["```ts", "const x = 1;", "```"].join("\n"));
    h.doc.body.append(box);
    const button = at(byClass(box, "md-copy-btn"));
    const label = at(byClass(button, "md-copy-label"));
    h.doc.activeElement = button;
    button.click();
    await settle();
    expect(h.clipboardWrites).toHaveLength(0);
    expect(h.execCommands).toEqual(["copy"]);
    expect(h.execTexts).toEqual(["const x = 1;"]);
    expect(h.selectValues).toEqual(["const x = 1;"]);
    expect(h.fallbackClasses).toEqual(["tr-visually-hidden"]);
    const transcriptCss = readFileSync(resolve(import.meta.dirname, "../ui/transcript.css"), "utf8");
    const hiddenCss = /\.tr-visually-hidden\s*\{([^}]*)\}/.exec(transcriptCss)?.[1] ?? "";
    expect(hiddenCss).toMatch(/position:\s*fixed/);
    expect(hiddenCss).toMatch(/left:\s*-9999px/);
    expect(hiddenCss).toMatch(/pointer-events:\s*none/);
    expect(h.doc.focusLog.map((node) => node.tag)).toEqual(["textarea", "button"]);
    for (const node of h.doc.focusLog) expect(node.focusCalls).toEqual([{ preventScroll: true }]);
    expect(h.doc.activeElement).toBe(button);
    expect(label.textContent).toBe("已复制");
    expect(button.dataset.tone).toBe("ok");
    expect(byTag(h.doc.body, "textarea")).toHaveLength(0);
  });

  it("reports copy failure without leaving a fallback textarea behind", async () => {
    const h = harness({ clipboard: "fail", execCommand: false });
    const box = h.api.createMarkdownElement(["```ts", "const x = 1;", "```"].join("\n"));
    h.doc.body.append(box);
    const button = at(byClass(box, "md-copy-btn"));
    const label = at(byClass(button, "md-copy-label"));
    button.click();
    await settle();
    expect(h.clipboardWrites).toEqual(["const x = 1;"]);
    expect(h.execCommands).toEqual(["copy"]);
    expect(label.textContent).toBe("复制失败");
    expect(button.dataset.tone).toBe("error");
    expect(byTag(h.doc.body, "textarea")).toHaveLength(0);
  });

  it("renders an empty preview with no open button for missing or purely non-reply activity", () => {
    const h = harness();
    const inputs: unknown[] = [
      null,
      undefined,
      {},
      { entries: "no" },
      pageOf(entryAt(0, "user", [{ kind: "text", text: "只有指令" }])),
      pageOf(entryAt(0, "assistant", [{ kind: "thinking", text: "只有思考" }], "2026-12-15T04:00:00")),
    ];
    for (const raw of inputs) {
      const preview = h.api.renderTranscriptPreview(raw, { onOpen: () => {} });
      expect(preview.classList.contains("tr-preview")).toBe(true);
      expect(preview.classList.contains("tr-preview-empty")).toBe(true);
      expect(preview.textContent).toBe("");
      expect(preview.children).toHaveLength(0);
    }
  });

  it("previews the latest assistant replies oldest first in compact Markdown without user text", () => {
    const h = harness();
    const raw = pageOf(
      entryAt(0, "user", [{ kind: "text", text: "旧指令不应出现" }], "2026-12-15T04:00:00"),
      entryAt(1, "assistant", [{ kind: "text", text: "**较早** 回复" }], "2026-12-15T03:59:00"),
      entryAt(2, "user", [{ kind: "text", text: "最新指令也不应出现" }], "2026-12-15T04:00:01"),
      entryAt(3, "assistant", [
        { kind: "thinking", text: "隐藏思考" },
        { kind: "text", text: "**最新** 回复\n\n- 哦" },
      ], "2026-12-15T04:05:06"),
    );
    const preview = h.api.renderTranscriptPreview(raw);
    expect(preview.classList.contains("tr-preview-empty")).toBe(false);
    expect(preview.children.map((node) => node.tag)).toEqual(["article", "article"]);
    const items = byClass(preview, "tr-preview-item");
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.dataset.index)).toEqual(["1", "3"]);
    expect(items.map((item) => item.dataset.role)).toEqual(["assistant", "assistant"]);
    expect(items.map((item) => item.dataset.kind)).toEqual(["text", "text"]);
    expect(at(byClass(items[0]!, "tr-preview-role")).textContent).toBe("回复");
    expect(at(byClass(items[0]!, "tr-preview-time")).textContent).toBe("03:59:00");
    expect(at(byTag(items[0]!, "strong")).textContent).toBe("较早");
    expect(at(byTag(items[1]!, "strong")).textContent).toBe("最新");
    const lastBody = at(byClass(items[1]!, "tr-preview-body"));
    expect(at(byTag(lastBody, "p")).textContent).toBe("最新 回复");
    expect(byTag(lastBody, "li")).toHaveLength(1);
    expect(byClass(lastBody, "md-compact").length).toBeGreaterThan(0);
    expect(preview.textContent).not.toContain("旧指令不应出现");
    expect(preview.textContent).not.toContain("最新指令也不应出现");
    expect(preview.textContent).not.toContain("隐藏思考");
    expect(byTag(preview, "button")).toHaveLength(0);
  });

  it("bounds reply items by maxItems and shows the entry clock only when present", () => {
    const h = harness();
    const raw = pageOf(
      entryAt(0, "assistant", [{ kind: "text", text: "第一" }], "2026-12-15T04:00:00"),
      entryAt(1, "assistant", [{ kind: "text", text: "第二" }], "2026-12-15T04:01:02"),
      entryAt(2, "assistant", [{ kind: "text", text: "第三" }], "2026-12-15T04:02:03"),
    );
    const one = h.api.renderTranscriptPreview(raw, { maxItems: 1 });
    expect(one.children).toHaveLength(1);
    expect(one.children[0]!.dataset.index).toBe("2");
    const two = h.api.renderTranscriptPreview(raw);
    expect(two.children.map((node) => node.dataset.index)).toEqual(["1", "2"]);
    expect(at(byClass(two.children[1]!, "tr-preview-time")).textContent).toBe("04:02:03");
    const low = h.api.renderTranscriptPreview(raw, { maxItems: 0 });
    expect(low.children).toHaveLength(1);
    expect(low.children[0]!.dataset.index).toBe("2");
    expect(h.api.renderTranscriptPreview(raw, { maxItems: 99 }).children).toHaveLength(2);
    expect(h.api.renderTranscriptPreview(raw, { maxItems: Number.NaN }).children).toHaveLength(2);
    const thinkingOnly = h.api.renderTranscriptPreview(pageOf(
      entryAt(0, "assistant", [{ kind: "text", text: "上一条真正的回复" }]),
      entryAt(1, "assistant", [{ kind: "thinking", text: "仅有思考" }]),
    ));
    expect(thinkingOnly.children).toHaveLength(1);
    expect(thinkingOnly.children[0]!.dataset.index).toBe("0");
    expect(byTag(thinkingOnly, "p").map((node) => node.textContent)).toEqual(["上一条真正的回复"]);
  });

  it("shows the latest tool call alone with fenced JSON arguments and an optional open action", () => {
    const h = harness();
    const raw = pageOf(
      entryAt(0, "user", [{ kind: "text", text: "用户指令" }]),
      entryAt(1, "assistant", [{ kind: "text", text: "更早的回复" }]),
      entryAt(5, "assistant", [
        { kind: "text", text: "调用前的旁白" },
        { kind: "tool_call", tool: "read_file", id: "call-1", text: '{"path":"src/a.ts"}' },
      ], "2026-12-15T04:05:06"),
    );
    let opens = 0;
    const preview = h.api.renderTranscriptPreview(raw, { onOpen: () => { opens += 1; } });
    expect(byClass(preview, "tr-preview-item")).toHaveLength(1);
    const item = at(byClass(preview, "tr-preview-item"));
    expect(item.tag).toBe("article");
    expect(item.dataset.role).toBe("tool");
    expect(item.dataset.kind).toBe("tool_call");
    expect(item.dataset.index).toBe("5");
    expect(at(byClass(item, "tr-preview-role")).textContent).toBe("工具调用 · read_file");
    expect(at(byClass(item, "tr-preview-time")).textContent).toBe("04:05:06");
    expect(at(byClass(item, "md-code-lang")).textContent).toBe("json");
    expect(at(byTag(item, "code")).textContent).toBe('{"path":"src/a.ts"}');
    expect(preview.textContent).not.toContain("调用前的旁白");
    expect(preview.textContent).not.toContain("更早的回复");
    expect(preview.textContent).not.toContain("用户指令");
    const button = at(byClass(preview, "tr-preview-open"));
    expect(button.tag).toBe("button");
    expect(button.type).toBe("button");
    expect(button.dataset.action).toBe("open-conversation");
    expect(button.textContent).toBe("全屏查看完整对话");
    expect(preview.children[preview.children.length - 1]).toBe(button);
    button.click();
    expect(opens).toBe(1);
  });

  it("switches to a tilde fence when tool arguments contain their own backtick fence", () => {
    const h = harness();
    const args = ["```js", "const x = 1;", "```"].join("\n");
    const raw = pageOf(entryAt(2, "assistant", [{ kind: "tool_call", tool: "write_file", text: args }]));
    const preview = h.api.renderTranscriptPreview(raw);
    const item = at(byClass(preview, "tr-preview-item"));
    expect(item.dataset.kind).toBe("tool_call");
    expect(at(byClass(item, "md-code-lang")).textContent).toBe("json");
    expect(at(byTag(item, "code")).textContent).toBe(args);
    expect(byClass(item, "md-code")).toHaveLength(1);
  });

  it("shows a latest tool result as truncated Markdown and keeps empty tool results visible", () => {
    const h = harness();
    const long = "x".repeat(700);
    const raw = pageOf(
      entryAt(0, "assistant", [{ kind: "text", text: "会被替换掉的回复" }]),
      entryAt(7, "toolResult", [{ kind: "tool_result", tool: "bash", text: long }], "2026-12-15T04:10:11"),
    );
    const preview = h.api.renderTranscriptPreview(raw);
    expect(byClass(preview, "tr-preview-item")).toHaveLength(1);
    const item = at(byClass(preview, "tr-preview-item"));
    expect(item.dataset.role).toBe("tool");
    expect(item.dataset.kind).toBe("tool_result");
    expect(item.dataset.index).toBe("7");
    expect(at(byClass(item, "tr-preview-role")).textContent).toBe("工具结果 · bash");
    expect(at(byClass(item, "tr-preview-time")).textContent).toBe("04:10:11");
    const body = at(byClass(item, "tr-preview-body"));
    const md = at(byClass(body, "markdown"));
    expect(md.classList.contains("markdown-compact")).toBe(true);
    expect(at(byTag(body, "p")).textContent).toBe("x".repeat(600));
    expect(at(byClass(body, "md-truncated")).textContent).toBe("内容较长，已截断：仅显示前 600 个字符（原文 700 个字符）。");
    expect(preview.textContent).not.toContain("会被替换掉的回复");
    expect(preview.textContent).not.toContain("x".repeat(601));
    const empty = h.api.renderTranscriptPreview(pageOf(
      entryAt(1, "toolResult", [{ kind: "tool_result", tool: "", text: "" }]),
    ));
    const emptyItem = at(byClass(empty, "tr-preview-item"));
    expect(emptyItem.dataset.kind).toBe("tool_result");
    expect(at(byClass(emptyItem, "tr-preview-role")).textContent).toBe("工具结果");
    expect(at(byTag(emptyItem, "p")).textContent).toBe("（无输出）");
  });
});

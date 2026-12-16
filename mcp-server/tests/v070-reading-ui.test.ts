import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Script } from "node:vm";
import { build, transformSync } from "esbuild";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const uiDir = resolve(import.meta.dirname, "../ui");
const css = readFileSync(resolve(uiDir, "styles.css"), "utf8");

describe("offline reading typography", () => {
  it("tries local platform families before generic fallbacks", () => {
    const families = (key: string) => css.split(`--font-${key}:`)[1]!.split(";")[0]!
      .split(",").map(name => name.trim().replaceAll('"', ""));
    expect(families("mono")).toEqual([
      "SF Mono", "SFMono-Regular", "JetBrains Mono", "Cascadia Mono", "Cascadia Code", "ui-monospace", "Consolas", "monospace",
    ]);
    expect(families("sans")).toEqual([
      "-apple-system", "BlinkMacSystemFont", "SF Pro Text", "SF Pro Display", "Segoe UI Variable Text",
      "Segoe UI Variable", "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI",
      "ui-sans-serif", "system-ui", "sans-serif",
    ]);
    expect(families("display")).toContain("Segoe UI Variable Display");
    expect(css).toContain("font-synthesis-weight: none");
    expect(css).toContain("text-autospace: normal");
  });

  it("keeps code literal and line numbers out of the selection", () => {
    const code = css.split(".diff-line-code, .diff-file-path) {")[1]?.split("}")[0];
    expect(code).toContain("font-family: var(--font-mono)");
    expect(code).toContain("font-variant-ligatures: none");
    expect(code).toContain('font-feature-settings: "liga" 0, "calt" 0');
    expect(code).toContain("text-autospace: no-autospace");
    const gutter = css.split(".diff-file-deletions, [data-diff-stat]) {")[1]?.split("}")[0];
    expect(gutter).toContain("font-variant-numeric: tabular-nums");
    expect(gutter).toContain("user-select: none");
  });

  it("ships no font assets or remote font imports in the single-file UI", () => {
    for (const file of readdirSync(uiDir).filter(file => file.endsWith(".css") || file.endsWith(".html"))) {
      expect(readFileSync(resolve(uiDir, file), "utf8"), file).not.toMatch(/fonts[.]googleapis[.]com|@font-face|data:font/iu);
    }
  });
});

// Use the real transition module with an isolated document per case. The only
// geometry input is the visible rectangle, including mid-animation reversals.
async function openReader() {
  const result = await build({ entryPoints: [resolve(uiDir, "shared-transition.ts")],
    write: false, bundle: true, platform: "browser", format: "iife", globalName: "Motion" });
  const dataset = { navigation: "pointer", surface: "glass" };
  const mq = { matches: false };
  const motion = new Script(result.outputFiles[0]!.text + "\nMotion;").runInNewContext({
    document: { documentElement: { dataset } },
    window: { matchMedia: () => mq, setTimeout: vi.fn(), clearTimeout: vi.fn() },
  }) as {
    openSharedTransition(ctx: unknown, shell: unknown, inner: unknown, source: null): void;
    resizeReadingPanel(ctx: unknown, expanded: boolean, render: () => void): void;
    settleSharedTransition(): void;
  };
  function node() {
    const classes = new Set<string>(), attrs = new Map<string, string>();
    return { hidden: false, inert: false, dataset: { width: "wide" }, classes, attrs,
      classList: { add: (n: string) => classes.add(n), toggle: (n: string, on: boolean) => on ? classes.add(n) : classes.delete(n) },
      setAttribute: (k: string, v: string) => attrs.set(k, v), removeAttribute: (k: string) => attrs.delete(k) };
  }
  const app = node(), scrim = node();
  const glass = { attachRefraction: vi.fn(), detachRefraction: vi.fn() };
  const ctx = { state: { readingExpanded: false, liquidGlass: glass }, elements: { app, scrim } };
  const rect = { left: 600, top: 80, width: 400, height: 600 };
  const shell = { ...node(), getBoundingClientRect: () => ({ ...rect }),
    animate: vi.fn((_frames: unknown[]) => ({ cancel: vi.fn() })) };
  motion.openSharedTransition(ctx, shell, node(), null);
  const resize = (expanded: boolean) => motion.resizeReadingPanel(ctx, expanded, () => {
    Object.assign(rect, expanded ? { left: 14, top: 14, width: 1000, height: 700 }
      : { left: 600, top: 80, width: 400, height: 600 });
  });
  return { app, shell, scrim, glass, dataset, motion, rect, mq, resize };
}

describe("reading panel transitions", () => {
  it("locks the background and restores the dock from the live interrupted pose", async () => {
    const { app, shell, scrim, glass, motion, rect, resize } = await openReader();
    expect(app.classes.has("has-drawer")).toBe(true);
    resize(true);
    expect([app.inert, scrim.hidden, app.classes.has("reading-locked")]).toEqual([true, false, true]);
    expect(shell.attrs.get("aria-modal")).toBe("true");
    expect(glass.detachRefraction).toHaveBeenCalledWith(shell);
    expect(shell.animate.mock.calls[0]![0][0]).toEqual({ transform: "translate3d(586px, 66px, 0) scale(0.4, 0.8571428571428571)" });
    Object.assign(rect, { left: 300, top: 50, width: 600, height: 600 });
    resize(false);
    expect(shell.animate.mock.results[0]!.value.cancel).toHaveBeenCalledOnce();
    expect(shell.animate.mock.calls[1]![0][0]).toEqual({ transform: "translate3d(-300px, -30px, 0) scale(1.5, 1)" });
    expect([app.inert, scrim.hidden, app.classes.has("reading-locked")]).toEqual([false, true, false]);
    expect(shell.attrs.get("role")).toBe("complementary");
    expect(glass.attachRefraction).toHaveBeenLastCalledWith(shell);
    motion.settleSharedTransition();
    expect(shell.classes.has("is-animating")).toBe(false);
  });

  it.each(["keyboard", "reduced-motion", "solid-minimal"])("applies both layouts immediately for %s", async mode => {
    const { shell, app, dataset, mq, resize } = await openReader();
    if (mode === "keyboard") dataset.navigation = mode;
    if (mode === "solid-minimal") dataset.surface = mode;
    mq.matches = mode === "reduced-motion";
    resize(true);
    expect(shell.classes.has("is-reading-expanded")).toBe(true);
    app.dataset.width = "tight";
    resize(false);
    expect(shell.classes.has("is-reading-expanded")).toBe(false);
    expect(app.inert).toBe(true);
    expect(shell.animate).not.toHaveBeenCalled();
  });
});

// P-2: the floating capsule must vanish completely while reading is locked.
// The inert board already blocks pointer and Tab input in modern browsers, but
// `inert` has no visual effect, so styles.css must hide the bar itself.
type CssRule = { at: string; selectors: string; decls: Record<string, string> };

function closeBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return text.length;
}

function parseDecls(body: string): Record<string, string> {
  const decls: Record<string, string> = {}, clean = body.replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0, start = 0;
  for (let i = 0; i <= clean.length; i++) {
    const ch = clean[i] ?? ";";
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === "{") { i = closeBrace(clean, i); start = i + 1; }
    else if (depth === 0 && ch === ";") {
      const text = clean.slice(start, i).trim(), colon = text.indexOf(":");
      if (colon > 0) decls[text.slice(0, colon).trim().toLowerCase()] = text.slice(colon + 1).trim();
      start = i + 1;
    }
  }
  return decls;
}

function parseCss(text: string, at = "", out: CssRule[] = []): CssRule[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < clean.length) {
    const brace = clean.indexOf("{", i);
    if (brace < 0) break;
    const prelude = clean.slice(i, brace).trim(), end = closeBrace(clean, brace), body = clean.slice(brace + 1, end);
    i = end + 1;
    if (prelude.startsWith("@media")) parseCss(body, (at ? at + " " : "") + prelude.slice(6).trim(), out);
    else if (!prelude.startsWith("@")) out.push({ at, selectors: prelude, decls: parseDecls(body) });
  }
  return out;
}

const RULES = parseCss(css);
const HEADER_SELECTOR = /\.(?:topbar|floating-header)\b/;
const LOCKED_RULES = RULES.filter(rule => /\.reading-locked\b/.test(rule.selectors));
const HEADER_LOCKED = LOCKED_RULES.filter(rule => HEADER_SELECTOR.test(rule.selectors));

describe("P-2 reading lock hides the floating header", () => {
  it("hides the capsule and its controls with visibility and pointer-events, not opacity alone", () => {
    expect(HEADER_LOCKED.length).toBeGreaterThan(0);
    const merged = Object.assign({}, ...HEADER_LOCKED.map(rule => rule.decls)) as Record<string, string>;
    expect(merged.visibility).toBe("hidden");
    expect(merged.opacity).toBe("0");
    expect(merged["pointer-events"]).toBe("none");
    const descendants = LOCKED_RULES.filter(rule => HEADER_SELECTOR.test(rule.selectors)
      && /(\*|button|\.header-|\.view-mode)/.test(rule.selectors));
    expect(descendants.some(rule => rule.decls.visibility === "hidden")).toBe(true);
    for (const rule of LOCKED_RULES.filter(rule => /header-board|header-tools|view-mode|button/.test(rule.selectors))) {
      expect(rule.decls.visibility).not.toBe("visible");
      expect(rule.decls["pointer-events"]).not.toBe("auto");
    }
  });

  it("keeps the capsule position, fades over ~150ms and never touches z-index or the reader shell", () => {
    const header = RULES.filter(rule => HEADER_SELECTOR.test(rule.selectors) && rule.at === "");
    const base = header.find(rule => rule.decls["z-index"] === "40");
    expect(base?.decls.position).toBe("fixed");
    expect(base?.decls.inset).toMatch(/var\(--safe-top\)/);
    expect(header.some(rule => /150ms|0\.15s/.test(rule.decls.transition ?? "") && /opacity/.test(rule.decls.transition ?? ""))).toBe(true);
    expect(HEADER_LOCKED.some(rule => /150ms|0\.15s/.test(rule.decls.transition ?? ""))).toBe(true);
    for (const rule of LOCKED_RULES) {
      expect(rule.decls["z-index"]).toBeUndefined();
      if (HEADER_SELECTOR.test(rule.selectors) && !/stage|shell|drawer/.test(rule.selectors)) {
        expect(rule.decls.display).not.toBe("none");
        expect(rule.decls.transform).toBeUndefined();
      }
    }
    expect(css).toContain(".app.reading-locked .stage { overflow: hidden; }");
    expect(css).toContain("inset: 14px; width: auto; height: auto;");
  });

  it("turns the capsule transition off under prefers-reduced-motion", () => {
    const reduced = RULES.filter(rule => rule.at.includes("prefers-reduced-motion: reduce"));
    const explicit = reduced.filter(rule => /\.reading-locked\b/.test(rule.selectors) && HEADER_SELECTOR.test(rule.selectors));
    const global = reduced.some(rule => rule.selectors.includes("*") && /0\.001ms|^0s/.test(rule.decls["transition-duration"] ?? ""));
    expect(explicit.some(rule => rule.decls.transition === "none") || global).toBe(true);
    expect(HEADER_LOCKED.some(rule => /!important/.test(rule.decls.transition ?? ""))).toBe(false);
  });

  it("hides the capsule in both glass and solid_minimal themes on wide and <=680px boards", () => {
    const glassCss = readFileSync(resolve(uiDir, "liquid-glass.css"), "utf8");
    expect(glassCss).not.toMatch(/visibility\s*:/);
    const themed = RULES.filter(rule => HEADER_SELECTOR.test(rule.selectors) && /data-surface|:root/.test(rule.selectors));
    expect(themed.some(rule => rule.decls.visibility === "hidden" || rule.decls.opacity === "0")).toBe(false);
    const hiding = HEADER_LOCKED.filter(rule => rule.decls.visibility === "hidden");
    expect(hiding.length).toBeGreaterThan(0);
    expect(hiding.every(rule => rule.at === "")).toBe(true);
    expect(css).toContain("inset: 0; border-radius: 0;");
  });
});

function mainFunctionSource(names: string[]): string {
  const main = readFileSync(resolve(uiDir, "main.ts"), "utf8");
  const source = ts.createSourceFile("main.ts", main, ts.ScriptTarget.Latest, true);
  const methods = source.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? ""));
  expect(methods).toHaveLength(names.length);
  return methods.map(node => node.getText(source)).join("\n");
}

function pressEscape(readingExpanded: boolean) {
  const focus = () => vi.fn();
  const panel = { querySelectorAll: () => [] };
  const state = { readingExpanded, killArmedNodeId: null, surface: "main", drawerOpen: false,
    statsPopoverOpen: false, activityOpen: false, focusedMemberId: null, focusTaskId: null };
  const setReadingExpanded = vi.fn(), clearFocus = vi.fn();
  const context = {
    state, setReadingExpanded, clearFocus, CSS: { supports: () => false },
    document: { querySelector: () => null, activeElement: null },
    elements: { boardSwitcher: { dataset: {} }, workspaceSwitcher: { dataset: {} }, boardTrigger: { focus }, workspaceTrigger: { focus },
      statsTrigger: { focus }, activityToggle: { focus }, scrim: { hidden: false }, drawerPanel: panel, viewMember: panel },
    setBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(), setStatsPopoverOpen: vi.fn(), setActivityOpen: vi.fn(),
    resetKillArm: vi.fn(), renderMemberView: vi.fn(), setSurface: vi.fn(), acceptConnectionNavigation: vi.fn(),
  };
  const code = mainFunctionSource(["onDocumentKeydown"]) + "\nonDocumentKeydown;";
  const onKeyDown = new Script(transformSync(code, { loader: "ts" }).code).runInNewContext(context) as (event: unknown) => void;
  const event = { key: "Escape", shiftKey: false, defaultPrevented: false, preventDefault: vi.fn() };
  onKeyDown(event);
  return { event, setReadingExpanded, clearFocus };
}

describe("P-2 reading lock focus, restore and B1 folding constraints", () => {
  it("keeps the capsule inside inert #app while the restore shell stays outside it", () => {
    const html = readFileSync(resolve(uiDir, "task-board.html"), "utf8");
    const app = html.indexOf('<div class="app" id="app"');
    const topbar = html.indexOf('<header class="topbar floating-header">');
    const scrim = html.indexOf('<div class="scrim" id="scrim"');
    expect(app).toBeGreaterThan(-1);
    expect(topbar).toBeGreaterThan(app);
    expect(scrim).toBeGreaterThan(topbar);
    expect(html.indexOf('id="member-shell"')).toBeGreaterThan(scrim);
    expect(html.indexOf('id="drawer"')).toBeGreaterThan(scrim);
    // visibility:hidden (unlike opacity:0) removes every header control from tabbing.
    const merged = Object.assign({}, ...HEADER_LOCKED.map(rule => rule.decls)) as Record<string, string>;
    expect(merged.visibility).toBe("hidden");
  });

  it("Esc restores reading from the locked state instead of closing the reader", () => {
    const expanded = pressEscape(true);
    expect(expanded.setReadingExpanded).toHaveBeenCalledWith(false);
    expect(expanded.clearFocus).not.toHaveBeenCalled();
    expect(expanded.event.preventDefault).toHaveBeenCalledOnce();
    const idle = pressEscape(false);
    expect(idle.setReadingExpanded).not.toHaveBeenCalled();
    expect(idle.clearFocus).not.toHaveBeenCalled();
    expect(idle.event.preventDefault).not.toHaveBeenCalled();
  });

  it("keeps reading-locked, inert and expanded in sync across repeated toggles and width changes", async () => {
    const { app, shell, scrim, resize } = await openReader();
    for (const width of ["wide", "tight", "wide"]) {
      app.dataset.width = width;
      resize(true);
      expect([app.classes.has("reading-locked"), app.inert, scrim.hidden, shell.classes.has("is-reading-expanded")]).toEqual([true, true, false, true]);
      resize(false);
      expect([app.classes.has("reading-locked"), app.inert, scrim.hidden, shell.classes.has("is-reading-expanded")])
        .toEqual([false, width !== "wide", width === "wide", false]);
    }
  });

  it("leaves B1 folded transcript markers and reading typography untouched", () => {
    const transcriptCss = readFileSync(resolve(uiDir, "transcript.css"), "utf8");
    expect(transcriptCss).toContain(".tr-chip {");
    expect(transcriptCss).toContain(".tr-fold {");
    for (const rule of LOCKED_RULES) expect(rule.selectors).not.toMatch(/tr-|md-|fold|summary|details/);
    expect(css).toContain(".is-reading-expanded :is(.markdown, .tr-md, .tr-paragraph, .md-paragraph, .md-list) { line-height: 1.65; }");
    expect(css).toContain(".is-reading-expanded :is(.tr-pre, .tr-pre code, .md-code-pre, .diff-line, .diff-line-code, .diff-old-line-number, .diff-new-line-number) {");
  });
});

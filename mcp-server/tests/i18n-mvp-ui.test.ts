import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { buildSync, transformSync } from "esbuild";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_FILTER_OPTIONS, collectAttentionItems, filterActivityEvents } from "../ui/attention.js";
import type { UiSnapshot } from "../src/ui/contract.js";
import {
  applyStaticI18n, formatDateTime, formatNumber, getLocale, localizeText, LocaleCalibration, readLocaleCache,
  resolveInitialLocale, setLocale, t,
} from "../ui/i18n/index.js";
import { ZH_CN } from "../ui/i18n/locales/zh-CN.js";

const uiPath = (file: string) => new URL(`../ui/${file}`, import.meta.url);
const html = readFileSync(uiPath("task-board.html"), "utf8");
const main = ts.createSourceFile("main.ts", readFileSync(uiPath("main.ts"), "utf8"), ts.ScriptTarget.Latest, true);

class Control {
  nodeType = 1;
  className = "";
  dataset: Record<string, string> = {};
  children: Control[] = [];
  private text = "";
  get childElementCount() { return this.children.length; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.text = value; }
  get title() { return this.getAttribute("title") ?? ""; }
  set title(value: string) { this.setAttribute("title", value); }
  value = "";
  hidden = false;
  scrollLeft = 0;
  scrollTop = 0;
  offsetTop = 0;
  selectionStart = 1;
  selectionEnd = 3;
  parentElement: Control | null = null;
  isConnected = true;
  attrs = new Map<string, string>();
  events = new Map<string, () => void>();
  constructor(attrs: Record<string, string> = {}, text = "", readonly focus: () => void = () => {}) {
    this.attrs = new Map(Object.entries(attrs));
    this.text = text;
  }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string) { return this.attrs.has(name); }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  closest() { return null; }
  matches(selector: string): boolean {
    return selector.split(",").some(part => {
      if (part.startsWith(".")) return this.className === part.slice(1);
      const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(part);
      return !!attr && (attr[2] === undefined ? this.hasAttribute(attr[1]!) : this.getAttribute(attr[1]!) === attr[2]);
    });
  }
  contains(node: unknown): boolean { return node === this || this.children.some(child => child.contains(node)); }
  querySelectorAll(selector: string): Control[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  getBoundingClientRect() { return { width: 0 }; }
  append(...nodes: Array<Control | string>) {
    for (const node of nodes) {
      const child = typeof node === "string" ? new Control({}, node) : node;
      if (child.nodeType === 11) this.append(...child.children);
      else { child.parentElement = this; this.children.push(child); }
    }
  }
  replaceChildren(...nodes: Control[]) {
    for (const child of this.children) { child.parentElement = null; child.isConnected = false; }
    this.scrollTop = 0;
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }
  addEventListener(type: string, callback: () => void) { this.events.set(type, callback); }
  fire(type: string) { this.events.get(type)?.(); }
}

let activityScript: Script | undefined;
function loadActivity(document: unknown) {
  if (!activityScript) {
    const { outputFiles } = buildSync({
      entryPoints: [fileURLToPath(uiPath("activity-view.ts"))],
      platform: "browser", format: "cjs", bundle: true, write: false,
      external: ["./i18n/index.js", "./attention.js", "./interaction-motion.js"],
    });
    activityScript = new Script(outputFiles[0]!.text + "\nmodule.exports.createActivityView;");
  }
  return activityScript.runInNewContext({
    module: { exports: {} }, document, HTMLElement: Control,
    require(path: string) {
      if (path === "./i18n/index.js") return { applyStaticI18n, formatDateTime, formatNumber, getLocale, localizeText, t };
      if (path === "./attention.js") return { ACTIVITY_FILTER_OPTIONS, filterActivityEvents };
      if (path === "./interaction-motion.js") return { glideChoice() {}, togglePopover() {} };
      throw new Error(`Unexpected activity import: ${path}`);
    },
  }) as (ctx: unknown, actions: unknown) => { renderActivity(): void };
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

function coordinator(bound: "mcp" | "sidecar") {
  const read = deferred();
  const saves: Array<ReturnType<typeof deferred>> = [];
  const callServerTool = vi.fn((name: string, _args: unknown) => {
    if (name === "team_ui_preferences_get") return read.promise;
    const save = deferred();
    saves.push(save);
    return save.promise;
  });
  const displayLanguage = new Control();
  const displayLanguageStatus = new Control();
  const editor = new Control({ "data-i18n-placeholder": "common.loading" });
  editor.value = "未发送的草稿";
  const stage = new Control();
  stage.scrollTop = 95;
  editor.parentElement = stage;
  const label = new Control({ "data-i18n": "settings.title" }, "设置");
  const make = (nodeType = 1): Control => {
    const control = new Control({}, "", () => { doc.activeElement = control; });
    control.nodeType = nodeType;
    return control;
  };
  const activityElements = { activity: make(), activityList: make(), activityToggle: make(),
    activityDot: make(), activitySummary: make(), activityCount: make() };
  const doc = { activeElement: editor, documentElement: { lang: getLocale() }, nodeType: 9,
    createElement: () => make(), createDocumentFragment: () => make(11),
    querySelectorAll: (selector: string) => [label, editor, displayLanguageStatus, ...activityElements.activityList.querySelectorAll(selector)] };
  const activityState = { snapshot: null as UiSnapshot | null, boardId: "", activityOpen: false, activityMemberFilter: "all", standaloneMember: null };
  const findNode = (id: string | null) => activityState.snapshot?.nodes.find(node => node.id === id);
  const findTask = (id: string | null) => activityState.snapshot?.tasks.find(task => task.id === id);
  const noop = () => {};
  const calibration = new LocaleCalibration(getLocale(), (locale) => { setLocale(locale); api.refreshLocale(); }, { browserLanguages: ["zh-CN"] });
  const chromePaint = vi.fn(() => { stage.scrollTop = 0; });
  const settingsPaint = vi.fn();
  const setHostContext = vi.fn();
  const backend = (locale: string) => ({ preferences: { schemaVersion: 1, locale } });
  const mock = {
    state: { destroyed: false, token: bound === "mcp" ? "view" : null, sidecarBridge: bound === "sidecar" ? {} : null },
    elements: { displayLanguage, displayLanguageStatus, stage, board: new Control(), attentionBanner: new Control(),
      statsPopover: new Control(), statusLayer: new Control(), approvalBlock: new Control(), approvalNote: new Control(),
      boardMenu: new Control(), workspaceMenu: new Control(), boardSwitcher: { dataset: {} }, workspaceSwitcher: { dataset: {} } },
    localeCalibration: calibration, callServerTool, localizeText, setHostContext,
    payloadOf: (value: unknown) => value, readRecord: (value: unknown) => value,
    HTMLElement: Control, document: doc, applyStaticI18n: () => applyStaticI18n(doc),
    renderTopology: chromePaint, taskBoardView: { refreshLocale: chromePaint }, settings: { refreshLocale: settingsPaint },
    renderAttentionBanner: chromePaint, renderStatus: chromePaint, updateHeader: chromePaint,
  };
  const { renderActivity } = loadActivity(doc)({
    state: Object.assign(activityState, mock.state), elements: activityElements, findNode, findTask,
  }, { focusTask: noop, focusMember: noop });
  const names = ["calibrateLocale", "preferenceArgs", "preferenceVersion", "queuedPreference", "savingPreference",
    "reportPreferenceSave", "saveLocalePreference", "bindDisplayLanguage", "refreshLocale", "updateHostContext", "applySnapshot", "autoFollowPollTick"];
  const source = main.statements.filter((stmt) => {
    if (ts.isFunctionDeclaration(stmt)) return names.includes(stmt.name?.text ?? "");
    return ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(node => names.includes(node.name.getText(main)));
  }).map(stmt => stmt.getText(main)).join("\n");
  const api = new Script(transformSync(source, { loader: "ts" }).code +
    "\n({ calibrateLocale, bindDisplayLanguage, refreshLocale, updateHostContext, applySnapshot });").runInNewContext({
    ...mock, state: activityState, renderActivity, findNode, findTask,
    renderBoard: noop, renderDrawer: noop, refreshDrawerLocale: noop, refreshMemberLocale: noop,
    updateAvatarSettings: noop, ensureAvatars: noop,
  }) as {
    calibrateLocale(): Promise<void>; bindDisplayLanguage(): void; refreshLocale(): void; updateHostContext(context: unknown): void;
    applySnapshot(snapshot: UiSnapshot, initial: boolean): void;
  };
  api.bindDisplayLanguage();
  renderActivity();
  const choose = (locale: string) => { displayLanguage.value = locale; displayLanguage.fire("change"); };
  return { api, read, saves, callServerTool, choose, displayLanguage, displayLanguageStatus, label, editor, stage, doc, backend, setHostContext, ...activityElements };
}

function tick() { return new Promise<void>(resolve => setImmediate(resolve)); }

afterEach(() => { setLocale("zh-CN"); vi.unstubAllGlobals(); });

describe("Phase 1 task board language", () => {
  it("retains readable Chinese first-frame text and declares accessible translation hooks", () => {
    expect(html).toMatch(/<html lang="zh-CN">/u);
    expect(html).toMatch(/<h2[^>]*data-i18n="settings.title">设置<\/h2>/u);
    expect(html).toContain('data-i18n-aria="settings.open" data-i18n-title="settings.title"');
    expect(html).toMatch(/<select[^>]*id="display-language"[^>]*aria-describedby="display-language-description display-language-status"/u);
    expect(html.match(/<option value="(?:auto|zh-CN|en)" data-i18n="settings\.language\.[^"]+">/gu)).toHaveLength(3);
    for (const match of html.matchAll(/data-i18n(?:-aria|-title|-placeholder|-alt)?="([^"]+)"/gu)) {
      expect(Object.hasOwn(ZH_CN, match[1]!), match[1]).toBe(true);
    }
    expect(resolveInitialLocale({ browserLanguages: ["fr"] })).toBe("zh-CN");
  });

  it("keeps board-menu footer actions separated and allows English labels to wrap in a tight pane", () => {
    const css = readFileSync(uiPath("styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    const footer = css.match(/^\s*\.board-menu-footer\s*\{([^}]*)\}/mu)?.[1] ?? "";
    expect(footer).toMatch(/(?:^|;)\s*display:\s*flex\s*;/u);
    expect(footer).toMatch(/(?:^|;)\s*flex-wrap:\s*wrap\s*;/u);
    expect(footer).toMatch(/(?:^|;)\s*gap:\s*6px\s*;/u);
    expect(footer).toMatch(/(?:^|;)\s*border-top:\s*1px solid var\(--line-soft\)\s*;/u);

    // Match the exact selector: its three classes outrank Liquid Glass's (0,2,0).
    const buttons = css.match(/^\s*\.board-menu\s+\.board-menu-footer\s+\.btn\s*\{([^}]*)\}/mu)?.[1] ?? "";
    expect(buttons).toMatch(/(?:^|;)\s*flex:\s*1 1 auto\s*;/u);
    expect(buttons).toMatch(/(?:^|;)\s*min-width:\s*0\s*;/u);

    const tightButtons = css.match(/^\s*html\[lang="en"\]\s+\.app\[data-width="tight"\]\s+\.board-menu\s+\.board-menu-footer\s+\.btn\s*\{([^}]*)\}/mu)?.[1] ?? "";
    expect(tightButtons).toMatch(/(?:^|;)\s*white-space:\s*normal\s*;/u);
    expect(tightButtons).toMatch(/(?:^|;)\s*overflow-wrap:\s*anywhere\s*;/u);
  });

  it("applies an MCP preference and following-host locale without changing the focused draft or its selection", async () => {
    const f = coordinator("mcp");
    const calibration = f.api.calibrateLocale();
    expect(f.callServerTool).toHaveBeenCalledWith("team_ui_preferences_get", { view_token: "view" });
    const context = { theme: "dark", locale: "en-GB" };
    f.api.updateHostContext(context);
    expect(f.setHostContext).toHaveBeenCalledWith(context);
    f.read.resolve(f.backend("auto"));
    await calibration;
    expect(f.displayLanguage.value).toBe("auto");
    expect(f.doc.documentElement.lang).toBe("en");
    expect(f.label.textContent).toBe("Settings");
    expect(f.editor.getAttribute("placeholder")).toBe("Loading…");
    expect(f.doc.activeElement).toBe(f.editor);
    expect([f.editor.value, f.editor.selectionStart, f.editor.selectionEnd, f.stage.scrollTop]).toEqual(["未发送的草稿", 1, 3, 95]);
  });

  it("calibrates Sidecar without a board and keeps the latest explicit choice across stale and failed replies", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
    const f = coordinator("sidecar");
    const calibration = f.api.calibrateLocale();
    expect(f.callServerTool).toHaveBeenCalledWith("team_ui_preferences_get", {});
    f.choose("en");
    expect(f.label.textContent).toBe("Settings");
    expect(readLocaleCache()).toBe("en");
    f.choose("zh-CN");
    expect(f.label.textContent).toBe("设置");
    f.read.resolve(f.backend("en"));
    await calibration;
    expect(f.displayLanguage.value).toBe("zh-CN");
    expect(f.callServerTool.mock.calls).toEqual([["team_ui_preferences_get", {}], ["team_ui_preferences_save", { locale: "en" }]]);
    f.saves[0]!.resolve(f.backend("en"));
    await tick();
    expect(f.callServerTool).toHaveBeenLastCalledWith("team_ui_preferences_save", { locale: "zh-CN" });
    f.saves[1]!.resolve({ isError: true });
    await tick();
    expect(f.displayLanguageStatus.textContent).toBe(t("settings.language.saveError"));
    expect(readLocaleCache()).toBe("zh-CN");
  });

  it("localizes live activity on English startup, snapshot refresh, and both locale switches", () => {
    setLocale(resolveInitialLocale({ urlLang: "en" }));
    const f = coordinator("sidecar");
    const [bar, list] = f.activityList.children;
    const filters = bar!.children;
    const others = filters[2]!;
    const checkFilters = (labels: string[], pressed: number) => {
      expect(ACTIVITY_FILTER_OPTIONS.map(option => option.label)).toEqual(labels);
      expect(filters.map(button => [button.textContent, button.title, button.getAttribute("aria-label")]))
        .toEqual(labels.map(label => [label, label, label]));
      expect(filters.map(button => button.getAttribute("aria-pressed")))
        .toEqual(labels.map((_, index) => String(index === pressed)));
    };
    const checkEmpty = (summary: string, empty = summary) => {
      expect(f.activitySummary.textContent).toBe(summary);
      expect(f.activitySummary.title).toBe(summary);
      expect(list!.querySelector(".activity-empty")?.textContent).toBe(empty);
    };
    const en = ["All", "Team Lead", "Others"];
    const zh = ["全部", "Team Lead", "其他"];
    const at = "2026-12-20T00:00:00.000Z";
    const empty: UiSnapshot = { board_id: "a", updatedAt: at, nodes: [], edges: [], tasks: [], events: [] };
    f.activityToggle.fire("click");
    checkFilters(en, 0);
    checkEmpty("No team events yet");
    f.api.applySnapshot(empty, false);
    checkEmpty("No team events yet");
    checkFilters(en, 0);

    others.fire("click");
    checkEmpty("No team events yet", "No events match this filter");
    f.choose("zh-CN");
    checkFilters(zh, 2);
    checkEmpty("暂无团队事件", "该分类暂无匹配事件");
    expect(f.doc.activeElement).toBe(others);
    f.choose("en");
    checkFilters(en, 2);
    checkEmpty("No team events yet", "No events match this filter");
    expect(f.doc.activeElement).toBe(others);

    const original = "队友 · 保留原始事件";
    f.api.applySnapshot({ ...empty,
      nodes: [{ id: "worker", label: "队友", kind: "external", state: "idle", avatar_key: "worker", task_ids: [], logs: [] }],
      events: [{ id: "lead", at, kind: "plan", label: "Lead event" }, { id: "worker", at, kind: "message", label: original, member_id: "worker" }],
    }, false);
    const summaryFor = (locale: string) =>
      new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(Date.parse(at)) + " " + original;
    expect(f.activitySummary.textContent).toBe(summaryFor("en"));
    list!.querySelector(".activity-row")!.focus();
    list!.scrollTop = 24;
    for (const [locale, labels] of [["zh-CN", zh], ["en", en]] as const) {
      f.choose(locale);
      checkFilters(labels, 2);
      expect(f.activitySummary.textContent).toBe(summaryFor(locale));
      expect(list!.querySelectorAll(".activity-label").map(label => label.textContent)).toEqual([original]);
      expect(f.doc.activeElement).toBe(list!.querySelector(".activity-row"));
      expect(list!.scrollTop).toBe(24);
    }
  });

  it("translates existing dynamic attention while preserving task text and dismiss identity", () => {
    const snapshot: UiSnapshot = { board_id: "a", updatedAt: "2026-12-20T00:00:00.000Z", nodes: [], events: [], edges: [], tasks: [{
      id: "task-1", subject: "保留原题", status: "blocked", verify_failures: 2, revision: 1,
      owner: null, ready: false, blocked_by: [], write_scopes: [], has_overlap: false,
    }] };
    const zh = collectAttentionItems(snapshot)[0]!;
    expect(zh.title).toBe("任务已阻塞：保留原题");
    setLocale("en");
    const en = collectAttentionItems(snapshot)[0]!;
    expect(en.title).toContain("保留原题");
    expect(en.title).not.toBe(zh.title);
    expect(en.detail).not.toBe(zh.detail);
    expect(en.signature).toBe(zh.signature);
  });
});

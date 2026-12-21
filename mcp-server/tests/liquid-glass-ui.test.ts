import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { build, transformSync } from "esbuild";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { t } from "../ui/i18n/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const CHROMIUM = "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36";
const FIREFOX = "Mozilla/5.0 Gecko/20100101 Firefox/133.0";
const TRANSPARENCY = "(prefers-reduced-transparency: reduce)";
const HIGH_CONTRAST = "(prefers-contrast: more)";
const FORCED_COLORS = "(forced-colors: active)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const COLOR_SCHEME = "(prefers-color-scheme: dark)";
const ATTRIBUTES = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|\x27([^\x27]*)\x27|([^\s"\x27=<>]+)))?/g;
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const TEMPLATE = readFileSync(new URL("../ui/task-board.html", import.meta.url), "utf8");
const GLASS_CSS = readFileSync(new URL("../ui/liquid-glass.css", import.meta.url), "utf8");

class Style {
  private readonly properties = new Map<string, string>();
  getPropertyValue(name: string): string { return this.properties.get(name) ?? ""; }
  setProperty(name: string, value: string): void { this.properties.set(name, value); }
  removeProperty(name: string): void { this.properties.delete(name); }
  get backdropFilter(): string { return this.getPropertyValue("backdrop-filter"); }
  set backdropFilter(value: string) { this.setProperty("backdrop-filter", value); }
  get width(): string { return this.getPropertyValue("width"); }
  set width(value: string) { this.setProperty("width", value); }
  get height(): string { return this.getPropertyValue("height"); }
  set height(value: string) { this.setProperty("height", value); }
  get transform(): string { return this.getPropertyValue("transform"); }
  set transform(value: string) { this.setProperty("transform", value); }
  get opacity(): string { return this.getPropertyValue("opacity"); }
  set opacity(value: string) { this.setProperty("opacity", value); }
}

/** Minimal node surface for the shipped template and the generated SVG. No layout or painting. */
interface RecordedAnimation { frames: Record<string, unknown>[]; options: Record<string, unknown>; cancelled: boolean; handle: { cancel(): void; onfinish: (() => void) | null } }

class TestElement {
  readonly children: TestElement[] = [];
  readonly style = new Style();
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly animations: RecordedAnimation[] = [];
  parentElement: TestElement | null = null;
  width = 160;
  height = 40;
  offsetLeft = 0;
  offsetTop = 0;
  constructor(readonly localName: string, readonly namespaceURI: string | null = null) {}
  get id(): string { return this.getAttribute("id") ?? ""; }
  set id(value: string) { this.setAttribute("id", value); }
  get className(): string { return this.getAttribute("class") ?? ""; }
  set className(value: string) { this.setAttribute("class", value); }
  get hidden(): boolean { return this.attributes.has("hidden"); }
  set hidden(value: boolean) {
    if (value) this.setAttribute("hidden", "");
    else this.attributes.delete("hidden");
  }
  get offsetWidth(): number { return this.hidden || this.parentElement?.offsetWidth === 0 ? 0 : this.width; }
  get offsetHeight(): number { return this.hidden || this.parentElement?.offsetHeight === 0 ? 0 : this.height; }
  /** Hidden tracks collapse to a null offsetParent, exactly like display:none subtrees. */
  get offsetParent(): TestElement | null {
    let node: TestElement | null = this;
    while (node) {
      if (node.hidden || node.width === 0) return null;
      node = node.parentElement;
    }
    return this.parentElement;
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    const shift = /translate3d\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(this.style.getPropertyValue("transform"));
    const width = Number.parseFloat(this.style.getPropertyValue("width")) || this.offsetWidth;
    const height = Number.parseFloat(this.style.getPropertyValue("height")) || this.offsetHeight;
    return { left: this.offsetLeft + Number(shift?.[1] ?? 0), top: this.offsetTop + Number(shift?.[2] ?? 0), width, height };
  }
  animate(frames: Record<string, unknown>[], options: Record<string, unknown> = {}): { cancel(): void; onfinish: (() => void) | null } {
    const record: RecordedAnimation = { frames, options, cancelled: false, handle: { cancel: () => { record.cancelled = true; }, onfinish: null } };
    this.animations.push(record);
    return record.handle;
  }
  private classNames(): string[] { return (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean); }
  readonly classList = {
    contains: (name: string): boolean => this.classNames().includes(name),
    add: (...names: string[]): void => {
      const classes = new Set(this.classNames());
      for (const name of names) classes.add(name);
      this.setAttribute("class", [...classes].join(" "));
    },
    remove: (...names: string[]): void => {
      const classes = new Set(this.classNames());
      for (const name of names) classes.delete(name);
      this.setAttribute("class", [...classes].join(" "));
    },
    toggle: (name: string, force?: boolean): boolean => {
      const next = force ?? !this.classList.contains(name);
      if (next) this.classList.add(name); else this.classList.remove(name);
      return next;
    },
  };
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  setAttributeNS(_namespace: string | null, name: string, value: string): void { this.setAttribute(name, value); }
  append(...children: TestElement[]): void {
    for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child); }
  }
  prepend(...children: TestElement[]): void {
    for (const child of children) { child.remove(); child.parentElement = this; this.children.unshift(child); }
  }
  appendChild(child: TestElement): TestElement { this.append(child); return child; }
  remove(): void {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  *descendants(): Iterable<TestElement> {
    for (const child of this.children) { yield child; yield* child.descendants(); }
  }
  querySelectorAll(selector: string): TestElement[] {
    const parts = selector.split(",").map(part => part.trim()).filter(Boolean);
    return [...this.descendants()].filter(node => parts.some(part => {
      const scoped = part.startsWith(":scope > ") ? part.slice(":scope > ".length) : null;
      if (scoped !== null) return node.parentElement === this && matchesSelector(node, scoped);
      return matchesSelector(node, part);
    }));
  }
  querySelector(selector: string): TestElement | null { return this.querySelectorAll(selector)[0] ?? null; }
}

// Supports the tag/#id/.class/[attr="value"] selectors the engine and shell use.
function matchesSelector(node: TestElement, selector: string): boolean {
  let rest = selector;
  for (const [, name, value] of selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
    const actual = node.getAttribute(name!);
    if (value !== undefined ? actual !== value : actual === null) return false;
    rest = rest.replace(/\[[^\]]+\]/, "");
  }
  if (rest.startsWith(".")) return rest.slice(1).split(".").every(name => node.classList.contains(name));
  if (rest.startsWith("#")) return node.id === rest.slice(1);
  return rest === "" || node.localName === rest;
}

// The checked-in shell uses explicit end tags, quoted attributes, and self-closing SVG shapes.
function readShell(): TestElement {
  const root = new TestElement("#document");
  const stack = [root];
  for (const match of TEMPLATE.matchAll(/<!--[\s\S]*?-->|<(\/?)([\w:-]+)((?:[^"'<>]|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
    const [, closing, tag, attrs, selfClosing] = match;
    if (!tag) continue;
    if (closing) {
      if (stack.pop()?.localName !== tag) throw new Error(`Unexpected end tag: ${tag}`);
      continue;
    }
    const parent = stack.at(-1)!;
    const node = new TestElement(tag, tag === "svg" ? SVG_NS : parent.namespaceURI);
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of (attrs ?? "").matchAll(ATTRIBUTES)) {
      node.setAttribute(name!, doubleQuoted ?? singleQuoted ?? unquoted ?? "");
    }
    parent.append(node);
    if (!selfClosing && !VOID_TAG.test(tag)) stack.push(node);
  }
  if (stack.length !== 1) throw new Error("Unclosed tag in task board shell");
  return root;
}

function must(parent: TestElement, selector: string): TestElement {
  const node = parent.querySelector(selector);
  if (!node) throw new Error(`Missing fixture node ${selector}`);
  return node;
}

class MediaQuery extends EventTarget {
  matches = false;
  set(matches: boolean): void { this.matches = matches; this.dispatchEvent(new Event("change")); }
}

interface PixelMap { width: number; height: number; data: Uint8ClampedArray }
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
function browser({ userAgent = CHROMIUM, svgBackdrop = true } = {}) {
  const shell = readShell();
  const documentElement = must(shell, "html");
  const body = must(shell, "body");
  const observerTargets = new Map<TestElement, (entries: { target: TestElement }[]) => void>();
  const queries = new Map<string, MediaQuery>();
  const maps = new Map<string, PixelMap>();
  class ResizeObserver {
    private readonly targets = new Set<TestElement>();
    constructor(private readonly callback: (entries: { target: TestElement }[]) => void) {}
    observe(target: TestElement): void { this.targets.add(target); observerTargets.set(target, this.callback); }
    unobserve(target: TestElement): void { this.targets.delete(target); observerTargets.delete(target); }
    disconnect(): void { for (const target of this.targets) this.unobserve(target); }
  }
  function matchMedia(query: string): MediaQuery {
    let media = queries.get(query);
    if (!media) { media = new MediaQuery(); queries.set(query, media); }
    return media;
  }
  function createElement(tag: string) {
    if (tag !== "canvas") return new TestElement(tag);
    let pixels: PixelMap | undefined;
    const ctx = {
      fillStyle: "",
      fillRect() {},
      getImageData() {
        const rgb = Number.parseInt(this.fillStyle.slice(1), 16);
        return { data: this.fillStyle === "transparent" ? [0, 0, 0, 0] : [rgb >> 16, (rgb >> 8) & 255, rgb & 255, 255] };
      },
      createImageData(width: number, height: number): PixelMap {
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
      putImageData(image: PixelMap) { pixels = image; },
    };
    return {
      width: 0, height: 0, getContext: (type: string) => type === "2d" ? ctx : null,
      toDataURL(type = "image/png") {
        if (!pixels) throw new Error("Canvas encoded before its pixels were written");
        const uri = `data:${type};base64,${Buffer.from(String(maps.size)).toString("base64")}`;
        maps.set(uri, pixels);
        return uri;
      },
    };
  }
  const document = Object.assign(new EventTarget(), {
    body, documentElement, createElement,
    createElementNS: (ns: string, tag: string) => new TestElement(tag, ns),
    getElementById: (id: string) => shell.querySelector(`#${id}`),
    querySelector: shell.querySelector.bind(shell),
    querySelectorAll: shell.querySelectorAll.bind(shell),
  });
  const CSS = { supports(property: string, value: string) {
    return property === "backdrop-filter" ? svgBackdrop : property === "color" && (value === "transparent" || HEX_COLOR.test(value));
  } };
  const globals = {
    CSS, document, matchMedia, ResizeObserver, HTMLElement: TestElement,
    SVGDefsElement: TestElement, SVGSVGElement: TestElement,
    navigator: { userAgent }, getComputedStyle: () => ({ borderTopLeftRadius: "20px" }),
  };
  return { shell, maps, observerTargets, documentElement, matchMedia,
    resize(target: TestElement) { observerTargets.get(target)?.([{ target }]); },
    context: { ...globals, window: Object.assign(new EventTarget(), globals, { setTimeout, clearTimeout }) },
  };
}

interface TestEngine {
  attachRefraction(element: TestElement): void;
  detachRefraction(element: TestElement): void;
  setSurface(surface: "liquid_glass" | "solid_minimal"): void;
  morphDrawer(drawer: TestElement, open: boolean): void;
  attachSegmentedPill(container: TestElement | null): void;
  syncPill(container: TestElement, immediate?: boolean): void;
  syncAllPills(immediate?: boolean): void;
  dispose(): void;
}

let engineScript: Script;
let themeScript: Script;
beforeAll(async () => {
  const enginePath = fileURLToPath(new URL("../ui/liquid-glass.ts", import.meta.url));
  const { outputFiles } = await build({ entryPoints: [enginePath], bundle: true, write: false,
    platform: "browser", format: "iife", globalName: "LiquidGlassModule" });
  engineScript = new Script(`${outputFiles[0]!.text}
LiquidGlassModule;`, { filename: enginePath });

  // Execute the actual theme handlers without starting the unrelated views or host transport.
  const appearance = fileURLToPath(new URL("../ui/appearance-view.ts", import.meta.url));
  const source = ts.createSourceFile(appearance, readFileSync(appearance, "utf8"), ts.ScriptTarget.Latest, true);
  const names = new Set(["systemScheme", "hostContext", "appliedVariables", "themeMutationObserver", "backgroundTheme", "resolveTheme", "applyTheme", "syncThemeButton", "setHostContext"]);
  const factory = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "createAppearanceView");
  if (!factory?.body) throw new Error("Appearance view factory not found");
  const declarations = factory.body.statements.filter(node => {
    if (ts.isFunctionDeclaration(node) && node.name) return names.delete(node.name.text);
    if (!ts.isVariableStatement(node)) return false;
    return node.declarationList.declarations.some(decl => ts.isIdentifier(decl.name) && names.delete(decl.name.text));
  });
  expect([...names], "theme test entry points").toEqual([]);
  const theme = transformSync([...declarations.map(node => node.getText(source)), "setHostContext;"].join("\n"), { loader: "ts" });
  themeScript = new Script(theme.code, { filename: appearance });
});

function mount(fixture: ReturnType<typeof browser>): TestEngine {
  const { LiquidGlassEngine } = engineScript.runInNewContext(fixture.context) as { LiquidGlassEngine: new () => TestEngine };
  return new LiquidGlassEngine();
}

function assertMaterial(node: TestElement, regular: boolean): void {
  expect(node.classList.contains("lg-glass")).toBe(true);
  expect(node.classList.contains("lg-refract")).toBe(true);
  expect(node.classList.contains("lg-glass-regular")).toBe(regular);
}

function filterFor(fixture: ReturnType<typeof browser>, lens: TestElement, blur: number): TestElement {
  const css = lens.style.backdropFilter;
  const id = css.match(/^url\(#([^)]*)\)/)?.[1];
  expect(id, css).toBeTruthy();
  expect(css).toContain(`blur(${blur}px) saturate(185%) brightness(var(--lg-bright))`);
  const defs = must(fixture.shell, "#lg-filter-defs");
  const filter = must(defs, `#${id}`);
  expect(filter.localName).toBe("filter");
  expect(filter.namespaceURI).toBe(SVG_NS);
  return filter;
}

function pixel({ width, data }: PixelMap, x: number, y: number): number[] {
  const offset = (y * width + x) * 4;
  return [...data.subarray(offset, offset + 4)];
}

describe("Liquid Glass webview", () => {
  it("places Clear and Regular glass in separate floating surfaces", () => {
    const shell = readShell();
    const svg = must(shell, "#lg-svg-defs");
    expect(svg.localName).toBe("svg");
    expect(svg.hidden).toBe(false);
    expect(must(svg, "#lg-filter-defs").localName).toBe("defs");
    const header = must(shell, ".floating-header");
    const pill = must(header, ".header-board-pill");
    const menu = must(header, "#board-menu");
    expect(menu.parentElement).toBe(pill.parentElement);
    expect(must(pill, "#board-trigger").getAttribute("aria-controls")).toBe(menu.id);
    const tools = must(header, ".header-tools");
    for (const id of ["theme-btn", "settings-btn"]) expect(must(tools, `#${id}`).localName).toBe("button");
    const activity = must(shell, "#activity");
    const strip = must(activity, "#activity-toggle");
    const list = must(activity, "#activity-list");
    expect(strip.parentElement).toBe(list.parentElement);
    for (const node of [pill, must(header, "#view-mode"), tools, strip]) assertMaterial(node, false);
    for (const node of [menu, list, must(shell, "#drawer")]) assertMaterial(node, true);
    for (const lens of shell.querySelectorAll(".lg-refract")) {
      expect(lens.querySelectorAll(".lg-refract")).toHaveLength(0);
    }
    for (const reading of [...shell.querySelectorAll(".settings-block"), must(shell, "#board"), must(shell, "#graph-shell")]) {
      expect(reading.classList.contains("lg-glass")).toBe(false);
      expect(reading.classList.contains("lg-refract")).toBe(false);
    }
  });

  it("attaches three sRGB displacement channels backed by a neutral-center SDF map", () => {
    const fixture = browser();
    const clear = must(fixture.shell, ".header-board-pill");
    const regular = must(fixture.shell, "#board-menu");
    regular.hidden = false;
    const engine = mount(fixture);
    try {
      const filter = filterFor(fixture, clear, 3);
      expect(filterFor(fixture, regular, 14).id).not.toBe(filter.id);
      expect(must(fixture.shell, "#board").style.backdropFilter).toBe("");
      expect(filter.getAttribute("color-interpolation-filters")).toBe("sRGB");
      const image = must(filter, "feImage");
      expect(image.getAttribute("preserveAspectRatio")).toBe("none");
      const uri = image.getAttribute("href") ?? image.getAttribute("xlink:href");
      expect(uri).toMatch(/^data:image\/png;base64,/);
      const displacement = filter.querySelectorAll("feDisplacementMap");
      expect(displacement.map(node => Number(node.getAttribute("scale")))).toEqual([29.5, 26, 22.5]);
      const channels = filter.querySelectorAll("feColorMatrix");
      expect(channels).toHaveLength(3);
      for (const [index, channel] of displacement.entries()) {
        expect(channel.getAttribute("in2")).toBe(image.getAttribute("result"));
        expect(channel.getAttribute("xChannelSelector")).toBe("R");
        expect(channel.getAttribute("yChannelSelector")).toBe("G");
        expect(channel.getAttribute("in")).toBe("SourceGraphic");
        const matrix = channels[index]!;
        expect(matrix.getAttribute("in")).toBe(channel.getAttribute("result"));
        expect(matrix.getAttribute("type")).toBe("matrix");
        const expected = Array.from({ length: 20 }, (_, position) => Number(position === index * 6 || position === 18));
        expect(matrix.getAttribute("values")?.trim().split(/\s+/).map(Number)).toEqual(expected);
      }
      const blends = filter.querySelectorAll("feBlend");
      expect(blends.map(node => node.getAttribute("mode"))).toEqual(["screen", "screen"]);
      expect(blends.map(node => [node.getAttribute("in"), node.getAttribute("in2")])).toEqual([
        [channels[0]!.getAttribute("result"), channels[1]!.getAttribute("result")],
        [blends[0]!.getAttribute("result"), channels[2]!.getAttribute("result")],
      ]);

      const map = fixture.maps.get(uri!)!;
      expect(map).toBeDefined();
      const x = Math.floor(map.width / 2);
      const y = Math.floor(map.height / 2);
      expect(pixel(map, x, y)).toEqual([128, 128, 128, 255]);
      expect(pixel(map, 0, 0)).toEqual([128, 128, 128, 255]);
      expect(pixel(map, 0, y)[0]).toBeGreaterThan(128);
      expect(pixel(map, map.width - 1, y)[0]).toBeLessThan(128);
      expect(pixel(map, x, 0)[1]).toBeGreaterThan(128);
      expect(pixel(map, x, map.height - 1)[1]).toBeLessThan(128);
    } finally { engine.dispose(); }
  });

  it("reuses the map until dimensions change and mounts an initially hidden popover on its first layout", () => {
    const fixture = browser();
    const strip = must(fixture.shell, "#activity-toggle");
    const popup = must(fixture.shell, "#activity-list");
    const engine = mount(fixture);
    const defs = must(fixture.shell, "#lg-filter-defs");
    try {
      expect(popup.hidden).toBe(true);
      expect(popup.style.backdropFilter).toBe("");
      const filter = filterFor(fixture, strip, 3);
      const initialCount = fixture.maps.size;
      const image = must(filter, "feImage");
      const originalUri = image.getAttribute("href") ?? image.getAttribute("xlink:href");
      fixture.resize(strip);
      expect(fixture.maps.size).toBe(initialCount);
      strip.width += 32;
      fixture.resize(strip);
      expect(fixture.maps.size).toBe(initialCount + 1);
      const nextFilter = filterFor(fixture, strip, 3);
      expect(nextFilter.id).toBe(filter.id);
      const updated = must(nextFilter, "feImage");
      expect(updated.getAttribute("href") ?? updated.getAttribute("xlink:href")).not.toBe(originalUri);
      popup.hidden = false;
      fixture.resize(popup);
      expect(filterFor(fixture, popup, 14).id).not.toBe(filter.id);
    } finally { engine.dispose(); }
    expect(fixture.observerTargets.size).toBe(0);
    expect(defs.children).toHaveLength(0);
    expect(strip.style.backdropFilter).toBe("");
  });

  it("releases a dynamically removed glass surface without disturbing existing lenses", () => {
    const fixture = browser();
    const engine = mount(fixture);
    try {
      const permanent = must(fixture.shell, "#view-mode");
      const existing = filterFor(fixture, permanent, 3);
      const dynamic = new TestElement("aside");
      dynamic.setAttribute("class", "lg-glass lg-glass-regular lg-refract");
      must(fixture.shell, "body").append(dynamic);
      engine.attachRefraction(dynamic);
      const added = filterFor(fixture, dynamic, 14);
      expect(fixture.observerTargets.has(dynamic)).toBe(true);
      const count = fixture.maps.size;
      engine.attachRefraction(dynamic);
      expect(filterFor(fixture, dynamic, 14)).toBe(added);
      expect(fixture.maps.size).toBe(count);
      engine.detachRefraction(dynamic);
      expect(dynamic.style.backdropFilter).toBe("");
      expect(added.parentElement).toBeNull();
      expect(fixture.observerTargets.has(dynamic)).toBe(false);
      expect(filterFor(fixture, permanent, 3)).toBe(existing);
    } finally { engine.dispose(); }
  });

  it("drops inline SVG filters for solid mode and live accessibility preferences, and restores them afterward", () => {
    const fixture = browser();
    const lens = must(fixture.shell, "#view-mode");
    const engine = mount(fixture);
    try {
      filterFor(fixture, lens, 3);
      engine.setSurface("solid_minimal");
      expect(fixture.documentElement.dataset.surface).toBe("solid-minimal");
      expect(lens.style.backdropFilter).not.toContain("url(");
      engine.setSurface("liquid_glass");
      filterFor(fixture, lens, 3);
      for (const query of [TRANSPARENCY, HIGH_CONTRAST, FORCED_COLORS]) {
        fixture.matchMedia(query).set(true);
        expect(lens.style.backdropFilter).not.toContain("url(");
        fixture.matchMedia(query).set(false);
        filterFor(fixture, lens, 3);
      }
    } finally { engine.dispose(); }
  });

  it("settles an in-flight drawer morph when reduced motion is enabled without removing static refraction", () => {
    vi.useFakeTimers();
    try {
      const fixture = browser();
      const drawer = must(fixture.shell, "#drawer");
      drawer.hidden = false;
      const engine = mount(fixture);
      try {
        engine.morphDrawer(drawer, true);
        expect(drawer.dataset.morphPhase).toBe("content-out");
        for (const phase of ["morphing", "content-in", "settled"]) {
          vi.advanceTimersToNextTimer();
          expect(drawer.dataset.morphPhase).toBe(phase);
        }
        engine.morphDrawer(drawer, true);
        fixture.matchMedia(REDUCED_MOTION).set(true);
        expect(drawer.dataset.morphPhase).toBe("settled");
        expect(fixture.documentElement.dataset.lgMotion).toBe("reduced");
        expect(vi.getTimerCount()).toBe(0);
        filterFor(fixture, drawer, 14);
      } finally { engine.dispose(); }
    } finally { vi.useRealTimers(); }
  });

  it("slides one capsule lens between selected tabs without stacking animations", () => {
    const fixture = browser();
    const engine = mount(fixture);
    try {
      const container = must(fixture.shell, "#view-mode");
      const [first, second, third] = container.querySelectorAll("button");
      for (const [index, button] of [first!, second!, third!].entries()) {
        button.width = 64 + index * 8;
        button.height = 28;
        button.offsetLeft = 4 + index * 76;
        button.offsetTop = 6;
      }
      engine.attachSegmentedPill(container);
      const indicator = must(container, ":scope > .lg-pill-indicator");
      expect(container.children[0]).toBe(indicator);
      expect(container.classList.contains("lg-has-indicator")).toBe(true);
      expect(indicator.style.getPropertyValue("width")).toBe("64px");
      expect(indicator.style.getPropertyValue("height")).toBe("28px");
      expect(indicator.style.getPropertyValue("transform")).toBe("translate3d(4px, 6px, 0)");
      expect(indicator.style.getPropertyValue("opacity")).toBe("1");
      expect(indicator.animations).toHaveLength(0);

      first!.setAttribute("aria-pressed", "false");
      second!.setAttribute("aria-pressed", "true");
      engine.syncPill(container);
      expect(indicator.animations).toHaveLength(1);
      const [slide] = indicator.animations;
      expect(slide!.frames).toHaveLength(2);
      expect(slide!.frames[0]!.transform).toMatch(/^translate3d\(80px, 6px, 0\) translate3d\(-76px, 0px, 0\) scale\(0\.8/);
      expect(slide!.frames[1]!.transform).toBe("translate3d(80px, 6px, 0)");
      expect(slide!.options).toMatchObject({ duration: 340, easing: "cubic-bezier(0.22, 1.24, 0.36, 1)" });
      expect(slide!.cancelled).toBe(false);

      engine.syncPill(container);
      expect(indicator.animations).toHaveLength(1);

      second!.setAttribute("aria-pressed", "false");
      third!.setAttribute("aria-pressed", "true");
      engine.syncPill(container);
      expect(indicator.animations).toHaveLength(2);
      expect(indicator.animations[0]!.cancelled).toBe(true);
      expect(indicator.animations[1]!.frames[1]!.transform).toBe("translate3d(156px, 6px, 0)");
      expect(indicator.style.getPropertyValue("width")).toBe("80px");
    } finally { engine.dispose(); }
  });

  it("hides the lens on collapsed tracks and snaps instantly for reduced motion and solid surfaces", () => {
    const fixture = browser();
    const engine = mount(fixture);
    try {
      const settings = must(fixture.shell, "#view-settings");
      const container = must(settings, ".settings-tabs");
      const [first, second] = container.querySelectorAll("button");
      first!.width = 92; first!.height = 26; first!.offsetLeft = 8; first!.offsetTop = 6;
      second!.width = 84; second!.height = 26; second!.offsetLeft = 104; second!.offsetTop = 6;
      engine.attachSegmentedPill(container);
      const indicator = must(container, ":scope > .lg-pill-indicator");
      expect(container.offsetWidth).toBe(0);
      expect(indicator.style.getPropertyValue("opacity")).toBe("0");
      expect(indicator.dataset.position).toBeUndefined();

      settings.hidden = false;
      engine.syncPill(container);
      expect(indicator.style.getPropertyValue("opacity")).toBe("1");
      expect(indicator.style.getPropertyValue("width")).toBe("92px");
      expect(indicator.style.getPropertyValue("transform")).toBe("translate3d(8px, 6px, 0)");
      expect(indicator.animations).toHaveLength(0);

      fixture.matchMedia(REDUCED_MOTION).set(true);
      expect(fixture.documentElement.dataset.lgMotion).toBe("reduced");
      first!.setAttribute("aria-selected", "false");
      second!.setAttribute("aria-selected", "true");
      engine.syncPill(container);
      expect(indicator.animations).toHaveLength(0);
      expect(indicator.style.getPropertyValue("transform")).toBe("translate3d(104px, 6px, 0)");

      fixture.matchMedia(REDUCED_MOTION).set(false);
      engine.setSurface("solid_minimal");
      expect(fixture.documentElement.dataset.surface).toBe("solid-minimal");
      second!.setAttribute("aria-selected", "false");
      first!.setAttribute("aria-selected", "true");
      first!.offsetLeft = 12;
      engine.syncPill(container);
      expect(indicator.animations).toHaveLength(0);
      expect(indicator.style.getPropertyValue("transform")).toBe("translate3d(12px, 6px, 0)");
    } finally { engine.dispose(); }
  });

  it("keeps the shared lens and native picker motion in CSS with instant fallbacks", () => {
    const lens = /\.lg-pill-indicator \{([^}]*)\}/.exec(GLASS_CSS)?.[1] ?? "";
    expect(lens).toContain("position: absolute");
    expect(lens).toContain("opacity 180ms");
    expect(lens).not.toMatch(/\bwidth \d+ms/);
    expect(lens).not.toMatch(/\btransform \d+ms/);
    expect(GLASS_CSS).toContain("select:open::picker(select)");
    expect(GLASS_CSS).toContain("@starting-style");
    expect(GLASS_CSS).toContain("allow-discrete");
    expect(GLASS_CSS).toMatch(/@media \(min-resolution: 4dppx\)[\s\S]*select::picker\(select\) \{ transition: none !important; \}/);
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(GLASS_CSS)?.[1] ?? "";
    expect(reduced).toContain("select::picker(select)");
    const dataReduced = /:root\[data-lg-motion="reduced"\] \{([\s\S]*?)\n\}/.exec(GLASS_CSS)?.[1] ?? "";
    expect(dataReduced).toContain("select::picker(select)");
    expect(GLASS_CSS).toContain(".settings-tabs, .connection-tabs { position: relative; }");
  });

  it.each([{ userAgent: FIREFOX }, { svgBackdrop: false }])("uses CSS alone without working Chromium SVG backdrop support (%j)", options => {
    const fixture = browser(options);
    const engine = mount(fixture);
    try {
      expect(must(fixture.shell, "#view-mode").style.backdropFilter).not.toContain("url(");
      expect(must(fixture.shell, "#lg-filter-defs").children).toHaveLength(0);
      expect(fixture.maps.size).toBe(0);
    } finally { engine.dispose(); }
  });
});

describe("Liquid Glass surface CSS", () => {
  const css = transformSync(GLASS_CSS, { loader: "css", target: "es2022", supported: { nesting: false } }).code;
  const glassRoot = ":root:not([data-surface=solid-minimal])";
  const filters = ["-webkit-backdrop-filter", "backdrop-filter"];
  const chips = [".meta-chip", ".task-chip"];
  const inlines = [".ms-confirm", ".as-confirm-inline", ".runtime-policy-preview", ".worktree-bar", ".worktree-actions", ".tr-code", ".md-table-wrap"];
  const surfaces = [".toast", ".status-card", ".board-focus", ".stats-popover", ".attention-banner", ...chips, ...inlines];
  const rules = (source: string) => [...source.matchAll(/^ *([^\n{}]+) \{\n([^{}]*)^ *\}/gm)]
    .map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));
  const media = (query: string) => {
    const start = css.indexOf(`@media ${query} {\n`);
    expect(start, query).toBeGreaterThanOrEqual(0);
    return css.slice(css.indexOf("\n", start) + 1, css.indexOf("\n}", start));
  };
  const glass = rules(css).filter(rule => rule.selector.startsWith(`${glassRoot} `));

  it.each([
    [".toast", "pill", 185],
    [".status-card", "panel", 175],
  ])("uses regular glass, a specular edge, and matching prefixed frost for %s", (selector, radius, saturation) => {
    const material = glass.find(rule => rule.selector.includes(selector) && rule.body.includes("background: var(--lg-regular);"))?.body ?? "";
    expect(material).toContain("box-shadow: var(--lg-shadow), inset 0 1px 0 var(--lg-specular);");
    const shape = glass.find(rule => rule.selector === `${glassRoot} ${selector}`)?.body ?? "";
    for (const filter of filters) expect(shape).toContain(`${filter}: blur(18px) saturate(${saturation}%);`);
    expect(glass.some(rule => rule.selector.includes(selector) && rule.body.includes(`border-radius: var(--lg-r-${radius});`))).toBe(true);
    expect(shape).toContain("border: 1px solid var(--lg-border);");
    if (selector === ".toast") expect(shape).toContain("padding: 8px 16px;");
  });

  it("uses semantic color tints without changing the high-legibility error text", () => {
    for (const [tone, color] of [["ok", "green"], ["error", "red"]]) {
      const variant = glass.find(rule => rule.selector === `${glassRoot} .toast[data-tone=${tone}]`)?.body ?? "";
      expect(variant).toContain(`--lg-tone: var(--${color});`);
      if (tone === "error") expect(variant).toContain("color: var(--ink);");
    }
    const tint = glass.find(rule => rule.selector === `${glassRoot} .toast:is([data-tone=ok], [data-tone=error])`)?.body ?? "";
    expect(tint).toMatch(/background: color-mix\(in srgb, var\(--lg-tone\) \d+%, var\(--lg-regular\)\);/);
    expect(tint).toMatch(/border-color: color-mix\(in srgb, var\(--lg-tone\) \d+%, var\(--lg-border\)\);/);
    expect(tint.replace(/\s+/g, " ")).toContain("box-shadow: var(--lg-shadow), inset 0 1px 0 var(--lg-specular),");
  });

  it("uses pill tokens for chips and board focus, with card tokens for inline surfaces", () => {
    for (const [names, radius] of [[chips.concat(".board-focus"), "pill"], [inlines, "card"]] as const) {
      const body = glass.find(rule => names.every(name => rule.selector.includes(name)))?.body ?? "";
      expect(body).toContain(`border-radius: var(--lg-r-${radius});`);
      expect(body).toContain("background: var(--lg-card-bg);");
      expect(body).toContain("var(--lg-card-border);");
      if (radius === "pill") expect(body).toContain("box-shadow: var(--lg-btn-shadow);");
    }
    const interactive = glass.filter(rule => [".meta-chip.artifact-path", "button.meta-chip", ".task-chip"].every(name => rule.selector.includes(name)));
    expect(interactive.some(rule => rule.body.includes("transition: background-color var(--lg-tr), border-color var(--lg-tr);"))).toBe(true);
    const highlight = interactive.find(rule => rule.selector.includes(":is(:hover, :focus-visible)"))?.body ?? "";
    expect(highlight).toContain("background: var(--lg-card-bg-hover);");
    expect(highlight).toContain("border-color: var(--lg-gold-ring);");
  });

  it("disables glass for OS and data preferences without restyling solid-minimal", () => {
    const os = rules(media(`${TRANSPARENCY}, ${HIGH_CONTRAST}, ${FORCED_COLORS}`));
    const data = rules(css).filter(rule => rule.selector.includes("[data-lg-transparency=reduced], [data-lg-contrast=high]"));
    for (const fallback of [os, data]) {
      const rule = fallback.find(rule => surfaces.every(surface => rule.selector.includes(surface)));
      expect(rule?.selector).toContain(":not([data-surface=solid-minimal])");
      for (const filter of filters) expect(rule?.body).toContain(`${filter}: none !important;`);
      expect(rule?.body).toMatch(/background: var\(--lg-solid-fill,\s*var\(--bg-panel\)\) !important;/);
      expect(rule?.body).toMatch(/border-color: var\(--lg-solid-line,\s*var\(--line\)\) !important;/);
      expect(rule?.body).toContain("box-shadow: none !important;");
    }
    expect(media(`${HIGH_CONTRAST}, ${FORCED_COLORS}`)).toContain("--lg-solid-line: var(--ink);");
    expect(rules(css).find(rule => rule.selector === ":root[data-lg-contrast=high]")?.body).toContain("--lg-solid-line: var(--ink);");
    expect(css).toContain("--lg-solid-fill: Canvas;");
    expect(css).toContain("--lg-solid-line: CanvasText;");
  });

  it("removes interactive chip transitions and the toast entrance under reduced motion", () => {
    for (const fallback of [rules(media(REDUCED_MOTION)), rules(css).filter(rule => rule.selector.startsWith(":root[data-lg-motion=reduced] "))]) {
      const transitions = fallback.find(rule => chips.every(chip => rule.selector.includes(chip)));
      expect(transitions?.body).toContain("transition: none !important;");
      expect(fallback.find(rule => rule.selector.endsWith(".toast"))?.body).toContain("animation: none !important;");
    }
  });
});

describe("task board host theme", () => {
  it("prefers opaque background luminance over stale host metadata, with host, system and lock fallbacks", () => {
    const fixture = browser();
    const root = fixture.documentElement;
    const state: { themeMode: "host" | "light" | "dark" } = { themeMode: "host" };
    const primary = "--color-background-primary";
    const foreground = "--color-text-primary";
    const setHostContext = themeScript.runInNewContext({
      ...fixture.context, state, t, elements: { theme: must(fixture.shell, "#theme-btn") }, liquidGlass: null,
      applyDocumentTheme: (theme: string) => { root.dataset.theme = theme; },
      applyHostStyleVariables: (variables: Record<string, string>, element: TestElement) => {
        for (const [key, value] of Object.entries(variables)) element.style.setProperty(key, value);
      },
    }) as (context?: { theme: "light" | "dark"; styles?: { variables: Record<string, string> } }) => void;
    setHostContext({ theme: "light", styles: { variables: { [primary]: "#070b14", [foreground]: "#ffffff" } } });
    expect(root.dataset).toMatchObject({ theme: "dark", themeSource: "luminance" });
    expect(root.style.getPropertyValue(primary)).toBe("#070b14");
    setHostContext({ theme: "dark", styles: { variables: { [primary]: "#f7fafc" } } });
    expect(root.dataset).toMatchObject({ theme: "light", themeSource: "luminance" });
    expect(root.style.getPropertyValue(foreground)).toBe("");
    setHostContext({ theme: "dark", styles: { variables: { [primary]: "transparent" } } });
    expect(root.dataset).toMatchObject({ theme: "dark", themeSource: "host" });
    fixture.matchMedia(COLOR_SCHEME).set(true);
    setHostContext();
    expect(root.dataset).toMatchObject({ theme: "dark", themeSource: "scheme" });
    state.themeMode = "light";
    setHostContext({ theme: "dark", styles: { variables: { [primary]: "#070b14" } } });
    expect(root.dataset).toMatchObject({ theme: "light", themeSource: "lock" });
    expect(root.style.getPropertyValue(primary)).toBe("");
  });
});

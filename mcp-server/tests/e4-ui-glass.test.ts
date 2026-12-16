import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";

// E4 P3-7 / P3-8 visual contract: evaluate the real flat CSS cascade for the
// glass surfaces instead of guessing from isolated source substrings. Only CSS
// is parsed: no browser, settings, state files or real profile are touched.
const readUi = (name: string): string => readFileSync(new URL("../ui/" + name, import.meta.url), "utf8");
const STYLES = readUi("styles.css");
const BOARD_VIEW = readUi("board-view.ts");
const CSS = transformSync(
  ["styles.css", "transcript.css", "model-settings.css", "web-settings.css", "avatar-settings.css", "liquid-glass.css"]
    .map((name) => readUi(name))
    .join("\n"),
  { loader: "css", target: "es2022", supported: { nesting: false } },
).code;

type Specificity = [number, number, number];
type CssContext = { type: "media" | "supports"; query: string };
type CssDeclaration = { prop: string; value: string; important: boolean };
type CssRule = { selector: string; contexts: CssContext[]; declarations: CssDeclaration[]; order: number };
type Candidate = CssDeclaration & { specificity: Specificity; order: number; selector: string };
type Target = { kind: "class"; className: string } | { kind: "picker" };
type StyleState = { media: string[]; attrs: Record<string, string>; baseSelect: boolean };

function splitTopLevel(value: string, separator: string): string[] {
  const out: string[] = [];
  let current = "";
  let paren = 0;
  let bracket = 0;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === "\\") { i++; if (i < value.length) current += value[i]; }
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === "(") { paren++; current += ch; continue; }
    if (ch === ")") { paren--; current += ch; continue; }
    if (ch === "[") { bracket++; current += ch; continue; }
    if (ch === "]") { bracket--; current += ch; continue; }
    if (paren === 0 && bracket === 0 && ch === separator) { out.push(current); current = ""; continue; }
    current += ch;
  }
  out.push(current);
  return out;
}

function matchingParen(value: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) return i; }
  }
  throw new Error("Unbalanced CSS parenthesis");
}

function expandIs(selector: string): string[] {
  const at = selector.indexOf(":is(");
  if (at < 0) return [selector];
  const close = matchingParen(selector, at + 3);
  const inner = selector.slice(at + 4, close);
  const before = selector.slice(0, at);
  const after = selector.slice(close + 1);
  const out: string[] = [];
  for (const option of splitTopLevel(inner, ",")) {
    for (const expanded of expandIs(before + option.trim() + after)) out.push(expanded);
  }
  return out;
}

function splitComplex(selector: string): string[] {
  const out: string[] = [];
  let current = "";
  let paren = 0;
  let bracket = 0;
  let quote = "";
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === "\\") { i++; if (i < selector.length) current += selector[i]; }
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === "(") { paren++; current += ch; continue; }
    if (ch === ")") { paren--; current += ch; continue; }
    if (ch === "[") { bracket++; current += ch; continue; }
    if (ch === "]") { bracket--; current += ch; continue; }
    if (paren === 0 && bracket === 0 && (ch === ">" || ch === "+" || ch === "~" || /\s/.test(ch!))) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function parseCss(css: string): CssRule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];
  let order = 0;

  const blockEnd = (open: number): number => {
    let depth = 0;
    let quote = "";
    for (let i = open; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth === 0) return i; }
    }
    throw new Error("Unbalanced CSS block");
  };

  const parseDeclarations = (body: string): CssDeclaration[] => {
    const declarations: CssDeclaration[] = [];
    for (const raw of splitTopLevel(body, ";")) {
      const colon = raw.indexOf(":");
      if (colon < 0) continue;
      const prop = raw.slice(0, colon).trim().toLowerCase();
      let value = raw.slice(colon + 1).trim();
      let important = false;
      if (/!\s*important\s*$/i.test(value)) {
        important = true;
        value = value.replace(/!\s*important\s*$/i, "").trim();
      }
      if (prop) declarations.push({ prop, value, important });
    }
    return declarations;
  };

  const walk = (start: number, end: number, contexts: CssContext[]): void => {
    let i = start;
    while (i < end) {
      while (i < end && /\s/.test(text[i]!)) i++;
      if (i >= end) break;
      const preludeStart = i;
      let paren = 0;
      let bracket = 0;
      let quote = "";
      while (i < end) {
        const ch = text[i];
        if (quote) {
          if (ch === "\\") i++;
          else if (ch === quote) quote = "";
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        else if (paren === 0 && bracket === 0 && (ch === "{" || ch === ";")) break;
        i++;
      }
      const prelude = text.slice(preludeStart, i).trim();
      if (text[i] === ";") { i++; continue; }
      if (text[i] !== "{") break;
      const close = blockEnd(i);
      if (prelude.startsWith("@")) {
        const match = /^@([\w-]+)/.exec(prelude);
        const name = match?.[1]?.toLowerCase() ?? "";
        if (name === "media") {
          walk(i + 1, close, [...contexts, { type: "media", query: prelude.replace(/^@media\s+/i, "").trim() }]);
        } else if (name === "supports") {
          walk(i + 1, close, [...contexts, { type: "supports", query: prelude.replace(/^@supports\s+/i, "").trim() }]);
        } else if (name === "layer") {
          walk(i + 1, close, contexts);
        }
        // @container, @keyframes and @starting-style are not part of these state assertions.
      } else {
        rules.push({ selector: prelude, contexts, declarations: parseDeclarations(text.slice(i + 1, close)), order: order++ });
      }
      i = close + 1;
    }
  };

  walk(0, text.length, []);
  return rules;
}

function compareSpecificity(a: Specificity, b: Specificity): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

function specificity(selector: string): Specificity {
  let a = 0;
  let b = 0;
  let c = 0;
  for (const compound of splitComplex(selector)) {
    let i = 0;
    while (i < compound.length) {
      const ch = compound[i];
      if (ch === "#" || ch === ".") {
        if (ch === "#") a++; else b++;
        i++;
        while (i < compound.length && /[\w-]/.test(compound[i]!)) i++;
        continue;
      }
      if (ch === "[") {
        b++;
        let j = i + 1;
        let quote = "";
        while (j < compound.length) {
          const inner = compound[j];
          if (quote) { if (inner === "\\") j++; else if (inner === quote) quote = ""; }
          else if (inner === '"' || inner === "'") quote = inner;
          else if (inner === "]") break;
          j++;
        }
        i = j + 1;
        continue;
      }
      if (ch === ":") {
        if (compound[i + 1] === ":") {
          c++;
          i += 2;
          while (i < compound.length && /[\w-]/.test(compound[i]!)) i++;
          if (compound[i] === "(") i = matchingParen(compound, i) + 1;
          continue;
        }
        i++;
        const start = i;
        while (i < compound.length && /[\w-]/.test(compound[i]!)) i++;
        const name = compound.slice(start, i).toLowerCase();
        if (compound[i] === "(") {
          const close = matchingParen(compound, i);
          const inner = compound.slice(i + 1, close);
          if (name === "is" || name === "not" || name === "has") {
            let best: Specificity = [0, 0, 0];
            for (const part of splitTopLevel(inner, ",")) {
              const partSpec = specificity(part.trim());
              if (compareSpecificity(partSpec, best) > 0) best = partSpec;
            }
            a += best[0]; b += best[1]; c += best[2];
          } else if (name !== "where") {
            b++;
          }
          i = close + 1;
        } else if (name) {
          b++;
        }
        continue;
      }
      if (/[A-Za-z_-]/.test(ch!)) {
        const start = i;
        while (i < compound.length && /[\w-]/.test(compound[i]!)) i++;
        if (start === 0) c++;
        continue;
      }
      if (ch === "*") { i++; continue; }
      i++;
    }
  }
  return [a, b, c];
}

function attrMatches(condition: string, attrs: Record<string, string>): boolean {
  const match = /^\s*([\w-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?\s*$/.exec(condition);
  if (!match) return false;
  const name = match[1]!;
  const expected = match[2] ?? match[3] ?? match[4] ?? null;
  if (!(name in attrs)) return false;
  return expected === null ? true : attrs[name] === expected;
}

function notInnerMatches(inner: string, attrs: Record<string, string>): boolean {
  for (const part of splitTopLevel(inner, ",")) {
    const condition = part.trim();
    if (!condition.startsWith("[")) return false;
    const matches = [...condition.matchAll(/\[([^\]]+)\]/g)];
    if (!matches.length) return false;
    if (condition.replace(/\[[^\]]+\]/g, "").trim()) return false;
    if (matches.every((match) => attrMatches(match[1]!, attrs))) return true;
  }
  return false;
}

function rootMatches(compound: string, attrs: Record<string, string>): boolean {
  if (!/:root\b/.test(compound)) return false;
  let rest = compound;
  for (;;) {
    const at = rest.indexOf(":not(");
    if (at < 0) break;
    const close = matchingParen(rest, at + 4);
    if (notInnerMatches(rest.slice(at + 5, close), attrs)) return false;
    rest = rest.slice(0, at) + rest.slice(close + 1);
  }
  for (const match of rest.matchAll(/\[([^\]]+)\]/g)) if (!attrMatches(match[1]!, attrs)) return false;
  return rest.replace(/:root\b/g, "").replace(/\[[^\]]+\]/g, "").trim() === "";
}

const DYNAMIC_PSEUDO = /:(?:hover|focus|focus-visible|focus-within|active|open|checked|disabled|enabled|has|target|visited|link|any-link|popover-open)\b/;

function subjectMatches(compound: string, target: Target): boolean {
  if (compound.includes(":root")) return false;
  if (target.kind === "picker") return compound === "select::picker(select)";
  if (DYNAMIC_PSEUDO.test(compound)) return false;
  const classes = [...compound.replace(/\[[^\]]+\]/g, "").matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]);
  return classes.includes(target.className);
}

function selectorMatches(selector: string, state: StyleState, target: Target): boolean {
  for (const expanded of expandIs(selector)) {
    const compounds = splitComplex(expanded.trim());
    if (!compounds.length) continue;
    const subject = compounds.pop() as string;
    if (!subjectMatches(subject, target)) continue;
    if (compounds.length === 0) return true;
    if (compounds.length === 1 && rootMatches(compounds[0]!, state.attrs)) return true;
  }
  return false;
}

function contextsActive(contexts: CssContext[], state: StyleState): boolean {
  for (const context of contexts) {
    if (context.type === "media") {
      const options = splitTopLevel(context.query, ",").map((part) => part.trim());
      if (!options.some((query) => state.media.includes(query))) return false;
    } else if (context.query.includes("base-select") && !state.baseSelect) {
      return false;
    }
  }
  return true;
}

const RULES = parseCss(CSS);
const CANDIDATE_CACHE = new Map<string, Candidate[]>();

function collectCandidates(state: StyleState, target: Target): Candidate[] {
  const cacheKey = JSON.stringify([state, target]);
  const cached = CANDIDATE_CACHE.get(cacheKey);
  if (cached) return cached;
  const candidates: Candidate[] = [];
  for (const rule of RULES) {
    if (!contextsActive(rule.contexts, state)) continue;
    let best: Specificity | null = null;
    for (const part of splitTopLevel(rule.selector, ",")) {
      const selector = part.trim();
      if (!selector || !selectorMatches(selector, state, target)) continue;
      const current = specificity(selector);
      if (!best || compareSpecificity(current, best) > 0) best = current;
    }
    if (!best) continue;
    for (const declaration of rule.declarations) {
      candidates.push({ ...declaration, specificity: best, order: rule.order, selector: rule.selector });
    }
  }
  CANDIDATE_CACHE.set(cacheKey, candidates);
  return candidates;
}

function outranks(next: Candidate, previous: Candidate): boolean {
  if (next.important !== previous.important) return next.important;
  const bySpecificity = compareSpecificity(next.specificity, previous.specificity);
  if (bySpecificity !== 0) return bySpecificity > 0;
  return next.order >= previous.order;
}

function winnerOf(candidates: Candidate[], prop: string): Candidate | undefined {
  let best: Candidate | undefined;
  for (const candidate of candidates) {
    if (candidate.prop !== prop) continue;
    if (!best || outranks(candidate, best)) best = candidate;
  }
  return best;
}

function valueOf(candidates: Candidate[], prop: string): string | undefined {
  return winnerOf(candidates, prop)?.value;
}

type BorderPart = "color" | "width" | "style";
const BORDER_STYLES = new Set(["none", "hidden", "dotted", "dashed", "solid", "double", "groove", "ridge", "inset", "outset"]);

function borderPartValue(candidate: Candidate, part: BorderPart): string | null {
  const prop = candidate.prop;
  if (prop === "border-" + part || prop === "border-bottom-" + part) return candidate.value;
  if (prop !== "border" && prop !== "border-bottom") return null;
  const tokens = splitTopLevel(candidate.value, " ").map((token) => token.trim()).filter(Boolean);
  const width = tokens.find((token) => /^(?:0|thin|medium|thick|[\d.]+(?:px|rem|em|pt))$/.test(token));
  const style = tokens.find((token) => BORDER_STYLES.has(token));
  const rest = tokens.filter((token) => token !== width && token !== style).join(" ");
  if (part === "width") return width ?? null;
  if (part === "style") return style ?? null;
  return rest || null;
}

function borderWinner(candidates: Candidate[], part: BorderPart): (Candidate & { value: string }) | undefined {
  let best: (Candidate & { value: string }) | undefined;
  for (const candidate of candidates) {
    const value = borderPartValue(candidate, part);
    if (!value) continue;
    if (!best || outranks(candidate, best)) best = { ...candidate, value };
  }
  return best;
}

const NORMAL_ATTRS: Record<string, string> = {
  "data-surface": "liquid-glass",
  "data-theme": "dark",
  "data-lg-transparency": "normal",
  "data-lg-contrast": "normal",
  "data-lg-motion": "normal",
};

function styleState(overrides: { media?: string[]; attrs?: Record<string, string> } = {}): StyleState {
  return { media: overrides.media ?? [], attrs: { ...NORMAL_ATTRS, ...(overrides.attrs ?? {}) }, baseSelect: true };
}

const REDUCED_TRANSPARENCY = "(prefers-reduced-transparency: reduce)";
const MORE_CONTRAST = "(prefers-contrast: more)";
const FORCED_COLORS = "(forced-colors: active)";
const SOLID_MINIMAL = { "data-surface": "solid-minimal" };
const BOARD: Target = { kind: "class", className: "board-truncated" };
const MEMBER_ACTIONS: Target = { kind: "class", className: "member-actions" };
const PICKER: Target = { kind: "picker" };
const TARGETS: Array<[string, Target]> = [["board notice", BOARD], ["member actions", MEMBER_ACTIONS], ["native picker", PICKER]];

function expectOpaqueSurfaces(state: StyleState, borderColor: "var(--line)" | "var(--ink)"): void {
  for (const [name, target] of TARGETS) {
    const candidates = collectCandidates(state, target);
    expect(valueOf(candidates, "background"), `${name}: background`).toBe("var(--bg-panel)");
    const border = borderWinner(candidates, "color");
    expect(border?.value, `${name}: border color`).toBe(borderColor);
    expect(border?.important, `${name}: border !important`).toBe(true);
    expect(valueOf(candidates, "box-shadow"), `${name}: shadow`).toBe("none");
    for (const prop of ["backdrop-filter", "-webkit-backdrop-filter"]) {
      const blur = winnerOf(candidates, prop);
      expect(blur?.value, `${name}: ${prop}`).toBe("none");
      expect(blur?.important, `${name}: ${prop} !important`).toBe(true);
    }
  }
}

describe("E4 P3-7 board truncation liquid glass", () => {
  it("keeps the non-visual status contract and full-row placement in every state", () => {
    expect(BOARD_VIEW).toContain('const truncated = el("p", "board-truncated");');
    expect(BOARD_VIEW).toContain('truncated.id = "board-truncated";');
    expect(BOARD_VIEW).toContain('truncated.setAttribute("role", "status");');
    expect(BOARD_VIEW).toContain("truncated.hidden = true;");
    const states = [
      styleState(),
      styleState({ attrs: SOLID_MINIMAL }),
      styleState({ media: [REDUCED_TRANSPARENCY] }),
      styleState({ media: [MORE_CONTRAST] }),
      styleState({ media: [FORCED_COLORS], attrs: { "data-lg-contrast": "high" } }),
    ];
    for (const state of states) expect(valueOf(collectCandidates(state, BOARD), "grid-column")).toBe("1 / -1");
  });

  it.each(["dark", "light"])("adds a translucent rounded glass card to .board-truncated in the %s theme", (theme) => {
    const candidates = collectCandidates(styleState({ attrs: { "data-theme": theme } }), BOARD);
    expect(valueOf(candidates, "background")).toBe("var(--lg-card-bg)");
    expect(borderWinner(candidates, "color")?.value).toBe("var(--lg-card-border)");
    expect(borderWinner(candidates, "width")?.value).toBe("1px");
    expect(borderWinner(candidates, "style")?.value).toBe("solid");
    expect(valueOf(candidates, "border-radius")).toBe("var(--lg-r-card)");
    expect(valueOf(candidates, "box-shadow")).toBe("var(--lg-card-shadow)");
    expect(valueOf(candidates, "padding")).toBe("8px 12px");
    expect(valueOf(candidates, "margin-block-end")).toBe("10px");
  });

  it("keeps the solid-minimal notice flat and opaque", () => {
    const candidates = collectCandidates(styleState({ attrs: SOLID_MINIMAL }), BOARD);
    expect(valueOf(candidates, "background")).toBe("var(--bg-panel)");
    expect(borderWinner(candidates, "color")?.value).toBe("var(--line-soft)");
    expect(valueOf(candidates, "border-radius")).toBeUndefined();
    expect(valueOf(candidates, "box-shadow")).toBeUndefined();
    expect(valueOf(candidates, "backdrop-filter")).toBeUndefined();
    expect(valueOf(candidates, "padding")).toBe("4px 8px 5px");
  });
});

describe("E4 P3-7/P3-8 glass fallback cascade", () => {
  const reducedCases: Array<[string, StyleState]> = [
    ["the reduced-transparency media query", styleState({ media: [REDUCED_TRANSPARENCY] })],
    ["the data-lg-transparency attribute", styleState({ attrs: { "data-lg-transparency": "reduced" } })],
    ["both reduced-transparency signals", styleState({ media: [REDUCED_TRANSPARENCY], attrs: { "data-lg-transparency": "reduced" } })],
    ["reduced transparency in solid-minimal", styleState({ media: [REDUCED_TRANSPARENCY], attrs: SOLID_MINIMAL })],
  ];
  it.each(reducedCases)("restores opaque borders and removes blur via %s", (_label, state) => {
    expectOpaqueSurfaces(state, "var(--line)");
  });

  const contrastCases: Array<[string, StyleState]> = [
    ["the more-contrast media query", styleState({ media: [MORE_CONTRAST] })],
    ["the data-lg-contrast attribute", styleState({ attrs: { "data-lg-contrast": "high" } })],
    ["both contrast signals", styleState({ media: [MORE_CONTRAST], attrs: { "data-lg-contrast": "high" } })],
    ["contrast media plus reduced-transparency data", styleState({ media: [MORE_CONTRAST], attrs: { "data-lg-transparency": "reduced" } })],
    ["contrast in solid-minimal", styleState({ media: [MORE_CONTRAST], attrs: { ...SOLID_MINIMAL, "data-lg-contrast": "high" } })],
  ];
  it.each(contrastCases)("raises opaque glass surfaces to ink borders via %s", (_label, state) => {
    expectOpaqueSurfaces(state, "var(--ink)");
  });

  it("keeps the solid-minimal notice flat under higher contrast", () => {
    const state = styleState({ media: [MORE_CONTRAST], attrs: { ...SOLID_MINIMAL, "data-lg-contrast": "high" } });
    const candidates = collectCandidates(state, BOARD);
    expect(valueOf(candidates, "border-radius")).toBeUndefined();
    expect(valueOf(candidates, "padding")).toBe("4px 8px 5px");
  });

  const forcedCases: Array<[string, StyleState]> = [
    ["the forced-colors media query", styleState({ media: [FORCED_COLORS] })],
    ["forced colors with data-lg-contrast=high", styleState({ media: [FORCED_COLORS], attrs: { "data-lg-contrast": "high" } })],
    ["forced colors in solid-minimal", styleState({ media: [FORCED_COLORS], attrs: { ...SOLID_MINIMAL, "data-lg-contrast": "high" } })],
  ];
  it.each(forcedCases)("forces system colors for all three surfaces via %s", (_label, state) => {
    for (const [name, target] of TARGETS) {
      const candidates = collectCandidates(state, target);
      expect(valueOf(candidates, "background"), `${name}: background`).toBe("Canvas");
      expect(winnerOf(candidates, "background")?.important, `${name}: background !important`).toBe(true);
      const border = borderWinner(candidates, "color");
      expect(border?.value, `${name}: border color`).toBe("CanvasText");
      expect(border?.important, `${name}: border !important`).toBe(true);
      expect(valueOf(candidates, "color"), `${name}: color`).toBe("CanvasText");
      expect(valueOf(candidates, "box-shadow"), `${name}: shadow`).toBe("none");
    }
  });

  it("keeps picker fallback selectors isolated from the regular selector list", () => {
    const pickerRules = RULES.filter((rule) => rule.selector.includes("::picker(select)"));
    expect(pickerRules.length).toBeGreaterThan(0);
    for (const rule of pickerRules) {
      for (const part of splitTopLevel(rule.selector, ",").map((value) => value.trim())) {
        if (!part.includes("::picker")) {
          expect(part, `unsupported picker must not invalidate ${rule.selector}`).toContain("::picker-icon");
        }
      }
    }
    const reducedPicker = collectCandidates(styleState({ media: [REDUCED_TRANSPARENCY] }), PICKER);
    const background = winnerOf(reducedPicker, "background");
    expect(background?.selector).toBe("select::picker(select)");
    expect(background?.important).toBe(true);
    expect(background?.value).toBe("var(--bg-panel)");
    expect(STYLES).toContain("select::picker(select) { background: var(--bg-panel) !important;");
  });
});

describe("E4 P3-8 normal-glass details", () => {
  it("keeps .member-actions frosted and layered in normal glass", () => {
    const candidates = collectCandidates(styleState(), MEMBER_ACTIONS);
    expect(valueOf(candidates, "background")).toBe("var(--lg-card-bg)");
    expect(valueOf(candidates, "backdrop-filter")).toBe("blur(18px) saturate(160%)");
    expect(valueOf(candidates, "-webkit-backdrop-filter")).toBe("blur(18px) saturate(160%)");
    expect(borderWinner(candidates, "color")?.value).toBe("var(--lg-card-border)");
    expect(valueOf(candidates, "border-radius")).toBe("var(--lg-r-panel)");
    expect(valueOf(candidates, "box-shadow")).toBe("var(--lg-card-shadow)");
  });

  it("keeps select::picker(select) frosted in normal glass", () => {
    const candidates = collectCandidates(styleState(), PICKER);
    expect(valueOf(candidates, "background")).toBe("var(--lg-card-bg-hover)");
    expect(valueOf(candidates, "backdrop-filter")).toBe("blur(22px) saturate(180%)");
    expect(borderWinner(candidates, "color")?.value).toBe("var(--lg-card-border)");
    expect(valueOf(candidates, "border-radius")).toBe("14px");
    expect(valueOf(candidates, "padding")).toBe("5px");
    expect(valueOf(candidates, "color")).toBe("var(--ink)");
    expect(valueOf(candidates, "box-shadow")).toContain("0 14px 36px -8px");
    expect(valueOf(candidates, "box-shadow")).toContain("var(--lg-specular)");
  });
});

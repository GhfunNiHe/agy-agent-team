import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readUi = (name: string): string => readFileSync(new URL(`../ui/${name}`, import.meta.url), "utf8");
const TRANSITION = readUi("shared-transition.ts");
const SETTINGS = readUi("settings-view.ts");
const LIQUID = readUi("liquid-glass.ts");
const CSS = readUi("liquid-glass.css");

function bodyOf(source: string, signature: RegExp, terminator = "\n  }"): string {
  const match = signature.exec(source);
  if (!match) throw new Error(`Missing function ${signature}`);
  const start = match.index + match[0].length;
  const end = source.indexOf(terminator, start);
  if (end < 0) throw new Error(`Missing body end for ${signature}`);
  return source.slice(start, end);
}

describe("settings section transitions", () => {
  it("animates settings and connection panels only on real user-driven tab switches", () => {
    expect(TRANSITION).toContain("export function animateSection(panel: HTMLElement, backwards: boolean): void");
    expect(TRANSITION).toContain("if (!panel.animate || panel.hidden || instantMotion()) return;");
    expect(SETTINGS).toContain('import { animateSection } from "./shared-transition.js";');
    expect(SETTINGS.match(/animateSection\(/g) ?? []).toHaveLength(2);

    const show = bodyOf(SETTINGS, /function showSettings\(tab: SettingsTab\): void \{/);
    expect(show).not.toContain("animateSection");
    expect(show).toContain("syncAllPills()");

    const connection = bodyOf(SETTINGS, /function changeConnectionTab\(tab: ConnectionTab\): void \{/);
    expect(connection).toContain("if (tab === state.connectionTab) return;");
    expect(connection).toContain("const previousIndex = elements.connectionTabs.findIndex");
    expect(connection).toContain("const nextIndex = elements.connectionTabs.findIndex");
    expect(connection).toContain("syncPill(connectionTabsTrack)");
    expect(connection).toContain("animateSection(tab === \"model\" ? elements.modelSettings : elements.webSettings");
    expect(connection).toContain("previousIndex >= 0 && nextIndex < previousIndex");
    expect(connection.indexOf("syncPill(connectionTabsTrack)")).toBeLessThan(connection.indexOf("animateSection("));

    const visit = bodyOf(
      SETTINGS,
      /const visitSettingsTab = \(button: HTMLButtonElement\) => \{/,
      "\n  };",
    );
    expect(visit).toContain("if (tab === state.settingsTab) return;");
    expect(visit).toContain("const panel = document.getElementById(button.getAttribute(\"aria-controls\") ?? \"\")");
    expect(visit).toContain("syncPill(settingsTabsTrack)");
    expect(visit).toContain("animateSection(panel");
    expect(visit).toContain("previousIndex > elements.tabs.indexOf(button)");
    expect(visit.indexOf("syncPill(settingsTabsTrack)")).toBeLessThan(visit.indexOf("animateSection("));
  });

  it("shares the capsule lens between both tab tracks instead of animating width per frame", () => {
    expect(SETTINGS).toContain("elements.tabs[0]?.parentElement");
    expect(SETTINGS).toContain("elements.connectionTabs[0]?.parentElement");
    expect(SETTINGS).toContain("attachSegmentedPill(settingsTabsTrack)");
    expect(SETTINGS).toContain("attachSegmentedPill(connectionTabsTrack)");

    expect(LIQUID).toContain('import { syncFilterPill } from "./shared-transition.js";');
    expect(LIQUID).toContain("attachSegmentedPill(container: HTMLElement | null): void");
    expect(LIQUID).toContain('container.querySelector<HTMLSpanElement>(":scope > .lg-pill-indicator")');
    expect(LIQUID).toContain("syncPill(container, true)");
    expect(LIQUID).toContain("syncFilterPill(indicator, active, immediate)");
    expect(LIQUID).not.toMatch(/indicator\.style\.width\s*=/);
    expect(LIQUID).not.toMatch(/indicator\.style\.transform\s*=/);
    expect(LIQUID).toContain("active.offsetWidth <= 0 || container.offsetParent === null");
    expect(LIQUID).toContain('indicator.style.opacity = "0";');
    expect(LIQUID).toContain("delete indicator.dataset.position;");
    expect(LIQUID).toContain('indicator.style.opacity = "1";');
  });

  it("keeps the settings button a surface toggle in both directions", () => {
    expect(SETTINGS).toContain(
      'elements.settings.addEventListener("click", () => acceptConnectionNavigation(() => setSurface(state.surface === "settings" ? "main" : "settings")));',
    );
    expect(SETTINGS).not.toContain('state.surface === "main" ? "settings" : "main"');
  });

  it("anchors both tracks and keeps lens fallbacks for solid and high-contrast surfaces", () => {
    expect(CSS).toContain(".settings-tabs, .connection-tabs { position: relative; }");
    const lens = /\.lg-pill-indicator \{([^}]*)\}/.exec(CSS)?.[1] ?? "";
    expect(lens).toContain("position: absolute");
    expect(lens).toContain("top: 0");
    expect(lens).toContain("left: 0");
    expect(lens).toContain("transform-origin: top left");
    expect(lens).toContain("opacity 180ms");
    expect(lens).not.toMatch(/\bwidth \d+ms/);
    expect(lens).not.toMatch(/\btransform \d+ms/);
    expect(CSS).toContain(':root[data-surface="solid-minimal"] .lg-pill-indicator { background: var(--bg-panel); border: 1px solid var(--line); box-shadow: none; }');
    expect(CSS).toContain('.lg-has-indicator > button:is([aria-pressed="true"], [aria-selected="true"])');
    const contrast = /:root:is\(\[data-lg-transparency="reduced"\], \[data-lg-contrast="high"\]\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(contrast).toContain(".lg-pill-indicator { background: var(--bg-panel); border: 1px solid var(--ink);");
    expect(CSS).toContain("@media (forced-colors: active) { :root .lg-pill-indicator { background: Canvas; border: 1px solid Highlight; } }");
  });

  it("opens and closes native pickers with discrete display and degrades to instant when motion is off", () => {
    expect(CSS).toContain("@supports (appearance: base-select)");
    expect(CSS).toContain("select:open::picker(select)");
    expect(CSS).toContain("@starting-style");
    expect(CSS).toContain("display 180ms allow-discrete");
    expect(CSS).toContain("overlay 180ms allow-discrete");
    expect(CSS).toContain("select::picker-icon, select::picker(select) { transition: none !important; }");
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(reduced).toContain("select::picker(select) { transition: none !important; }");
    const dataReduced = /:root\[data-lg-motion="reduced"\] \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(dataReduced).toContain("select::picker(select) { transition: none !important; }");
    const dense = /@media \(min-resolution: 4dppx\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(dense).toContain("select::picker(select) { transition: none !important; }");
    expect(TRANSITION).toContain('document.documentElement.dataset.navigation === "keyboard"');
    expect(TRANSITION).toContain("window.devicePixelRatio >= 4");
    expect(TRANSITION).toContain("(window.visualViewport?.scale ?? 1) >= 4");
  });
});

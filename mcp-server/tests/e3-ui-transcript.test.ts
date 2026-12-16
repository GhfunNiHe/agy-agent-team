/**
 * E3 UI P2-10 CSS regression: when a long instruction is expanded, only its
 * masked preview must disappear; closed state and forced-colors fallback stay.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const transcriptCss = readFileSync(resolve(import.meta.dirname, "../ui/transcript.css"), "utf8");

describe("E3 UI P2-10 transcript instruction CSS", () => {
  it("hides only the expanded instruction preview and keeps closed and forced-colors rules", () => {
    expect(transcriptCss).toMatch(/\.tr-instr\[data-expanded="true"\] \.tr-instr-preview\s*\{[^}]*display:\s*none;/);
    expect(transcriptCss).toMatch(/\.tr-instr\[data-expanded="false"\] \.tr-instr-preview\s*\{[^}]*mask-image:\s*linear-gradient/);
    expect(transcriptCss).toMatch(/\.tr-instr\[data-expanded="false"\] \.tr-instr-full\s*\{\s*display:\s*none;/);
    expect(/@media \(forced-colors: active\)[\s\S]*?\.tr-instr-preview\s*\{[^}]*mask-image:\s*none/.test(transcriptCss)).toBe(true);
  });
});

describe("P-1 transcript truncation indicator CSS", () => {
  it("keeps the neutral secondary chip for fold flags and the amber warn and expanded note rules", () => {
    const chipRule = transcriptCss.match(/\.tr-chip\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(chipRule).toContain("color: var(--tr-muted)");
    expect(chipRule).toContain("border: 1px solid var(--tr-soft)");
    expect(chipRule).not.toContain("--tr-amber");

    // Genuine warning chips and the expanded truncation explanation stay amber.
    expect(transcriptCss).toMatch(/\.tr-chip-warn\s*\{[^}]*color:\s*var\(--tr-amber\)/);
    expect(transcriptCss).toMatch(/\.tr-truncated,\s*\.md-truncated\s*\{[^}]*color:\s*var\(--tr-amber\)/);
    expect(/\.tr-fold-body\s*\{/.test(transcriptCss)).toBe(true);
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, transform } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTROL_HEIGHTS,
  concentricRadius,
  isSoftwareWebGLRenderer,
  resolveDegradationState,
} from "../src/ui/liquid-glass-tokens.js";
import {
  RUNTIME_POLICY_DEFAULTS,
  loadRuntimePolicySettings,
  resolveRuntimePolicy,
  saveRuntimePolicyPatch,
} from "../src/runtime-policy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe("v0.5.0 M3: Liquid Glass design tokens, degradation, persistence & bundle", () => {
  it("enforces 4-tier control heights (20/28/36/44 px) and concentric corner radius math", () => {
    expect(CONTROL_HEIGHTS).toEqual({ xs: 20, sm: 28, md: 36, lg: 44 });
    expect(concentricRadius(14, 4)).toBe(10);
    expect(concentricRadius(12, 4)).toBe(8);
    expect(concentricRadius(10, 3)).toBe(7);
    expect(concentricRadius(4, 10)).toBe(0);
    expect(concentricRadius(Number.NaN, 3)).toBe(0);
    expect(concentricRadius(10, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("evaluates 4x accessibility & hardware degradation matrix accurately", () => {
    expect(isSoftwareWebGLRenderer("Google SwiftShader")).toBe(true);
    expect(isSoftwareWebGLRenderer("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(isSoftwareWebGLRenderer("Microsoft Basic Render Driver")).toBe(true);
    expect(isSoftwareWebGLRenderer("ANGLE (NVIDIA GeForce RTX 4090 Direct3D11)")).toBe(false);
    expect(isSoftwareWebGLRenderer(null)).toBe(false);

    // 0. Full hardware Liquid Glass
    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toEqual({
      surfaceAttr: "liquid-glass",
      gpuAttr: "on",
      motionAttr: "normal",
      transparencyAttr: "normal",
      contrastAttr: "normal",
      webglEnabled: true,
    });

    // 1. WebGL2 unavailable or software renderer -> CSS fallback
    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: false,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toMatchObject({ surfaceAttr: "liquid-glass", gpuAttr: "off", webglEnabled: false });

    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: true,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toMatchObject({ surfaceAttr: "liquid-glass", gpuAttr: "off", webglEnabled: false });

    // 2. prefers-reduced-motion
    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: true,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toMatchObject({ motionAttr: "reduced", gpuAttr: "off", webglEnabled: false });

    // 3. prefers-reduced-transparency
    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: true,
        highContrast: false,
        forcedColors: false,
      }),
    ).toMatchObject({ transparencyAttr: "reduced", gpuAttr: "off", webglEnabled: false });

    // 4. prefers-contrast / forced-colors
    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: true,
        forcedColors: false,
      }),
    ).toMatchObject({ contrastAttr: "high", gpuAttr: "off", webglEnabled: false });

    expect(
      resolveDegradationState({
        surface: "liquid_glass",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: true,
      }),
    ).toMatchObject({ contrastAttr: "high", gpuAttr: "off", webglEnabled: false });

    // Solid minimal mode always disables WebGL2 and sets data-surface="solid-minimal"
    expect(
      resolveDegradationState({
        surface: "solid_minimal",
        hasWebGL2: true,
        isSoftwareRenderer: false,
        reducedMotion: false,
        reducedTransparency: false,
        highContrast: false,
        forcedColors: false,
      }),
    ).toEqual({
      surfaceAttr: "solid-minimal",
      gpuAttr: "off",
      motionAttr: "normal",
      transparencyAttr: "normal",
      contrastAttr: "normal",
      webglEnabled: false,
    });
  });

  it("persists global uiThemeStyle ('liquid_glass' default / 'solid_minimal') patch-only across workspaces", async () => {
    const home = makeTempDir("agy-m3-home-");
    const wsA = makeTempDir("agy-m3-ws-a-");
    const wsB = makeTempDir("agy-m3-ws-b-");

    expect(RUNTIME_POLICY_DEFAULTS.uiThemeStyle).toBe("liquid_glass");
    expect(resolveRuntimePolicy({ workspaceRoot: wsA, home }).uiThemeStyle).toBe("liquid_glass");

    // Switch globally to solid_minimal
    await saveRuntimePolicyPatch({
      scope: "global",
      home,
      patch: { uiThemeStyle: "solid_minimal" },
    });
    expect(resolveRuntimePolicy({ workspaceRoot: wsA, home }).uiThemeStyle).toBe("solid_minimal");
    expect(resolveRuntimePolicy({ workspaceRoot: wsB, home }).uiThemeStyle).toBe("solid_minimal");
    const settings = loadRuntimePolicySettings("global", wsA, home);
    expect(settings.globalPatch.uiThemeStyle).toBe("solid_minimal");

    // Switch back to liquid_glass -> stripped as default (patch-only)
    await saveRuntimePolicyPatch({
      scope: "global",
      home,
      patch: { uiThemeStyle: "liquid_glass" },
    });
    expect(resolveRuntimePolicy({ workspaceRoot: wsB, home }).uiThemeStyle).toBe("liquid_glass");
    const afterRestore = loadRuntimePolicySettings("global", wsA, home);
    expect(afterRestore.globalPatch.uiThemeStyle).toBeUndefined();
  });

  it("bundles Liquid Glass CSS tokens, 3-phase morph, 4x degradation rules, and appearance switch from the current sources", async () => {
    const uiDir = resolve(import.meta.dirname, "../ui");
    const template = readFileSync(join(uiDir, "task-board.html"), "utf8");
    const styles = ["styles", "transcript", "model-settings", "web-settings", "avatar-settings", "liquid-glass"]
      .map(name => readFileSync(join(uiDir, `${name}.css`), "utf8")).join("\n");
    const css = await transform(styles, { loader: "css", target: "es2022", minify: true });
    const browser = await build({
      entryPoints: [join(uiDir, "main.ts")], platform: "browser", target: "es2022", bundle: true,
      format: "iife", write: false, minify: true,
    });
    expect(browser.outputFiles).toHaveLength(1);
    const html = template
      .replace("<!-- INLINE_STYLES -->", () => `<style>${css.code}</style>`)
      .replace("<!-- INLINE_SCRIPT -->", () => `<script>${browser.outputFiles[0]!.text}</script>`);
    expect(Buffer.byteLength(html)).toBeLessThan(10 * 1024 * 1024);

    // 4-tier control heights (CSS custom properties keep leading whitespace in esbuild)
    expect(html).toMatch(/--ctrl-h-xs:\s*20px/);
    expect(html).toMatch(/--ctrl-h-sm:\s*28px/);
    expect(html).toMatch(/--ctrl-h-md:\s*36px/);
    expect(html).toMatch(/--ctrl-h-lg:\s*44px/);

    // Concentric radii, 0.5px hairline, tabular-nums, spring curve
    expect(html).toMatch(/--lg-r-card-inner:\s*calc\(var\(--lg-r-card\)\s*-\s*var\(--lg-r-inset-card\)\)/);
    expect(html).toMatch(/--lg-r-pill-inner:\s*999px/);
    expect(html).toMatch(/--lg-hairline:\s*0?\.5px/);
    expect(html).toContain("tabular-nums");
    expect(html).toMatch(/cubic-bezier\(\s*0?\.22,\s*1\.18,\s*0?\.36,\s*1\s*\)/);

    // 3-phase drawer morph & 4x degradation media queries
    expect(html).toMatch(/data-morph-phase="?morphing"?/);
    expect(html).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(html).toMatch(/prefers-reduced-transparency:\s*reduce/);
    expect(html).toMatch(/prefers-contrast:\s*more/);
    expect(html).toMatch(/forced-colors:\s*active/);

    // Global appearance switch DOM
    expect(html).toContain('id="appearance-liquid-glass"');
    expect(html).toContain('id="appearance-solid-minimal"');
    expect(html).toMatch(/data-surface="?solid-minimal"?/);
  });
});

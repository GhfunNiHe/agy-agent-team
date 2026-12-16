/**
 * Pure DOM-free tokens, concentric geometry math, and 4x degradation solver
 * shared between the browser Liquid Glass engine and Node/Vitest tests.
 */

export type UiSurfaceStyle = "liquid_glass" | "solid_minimal";

export const CONTROL_HEIGHTS = Object.freeze({
  xs: 20,
  sm: 28,
  md: 36,
  lg: 44,
} as const);

/** Concentric corner radius law: R_inner = max(0, R_outer - inset). */
export function concentricRadius(outerPx: number, insetPx: number): number {
  if (!Number.isFinite(outerPx) || !Number.isFinite(insetPx)) return 0;
  return Math.max(0, Math.round((outerPx - insetPx) * 100) / 100);
}

const SOFTWARE_RENDERER_PATTERN = /swiftshader|llvmpipe|software|basic render driver|mesa offscreen|angle.*warp/i;

export function isSoftwareWebGLRenderer(renderer: string | null | undefined): boolean {
  if (!renderer) return false;
  return SOFTWARE_RENDERER_PATTERN.test(renderer);
}

export interface DegradationEnv {
  readonly surface: UiSurfaceStyle;
  readonly hasWebGL2: boolean;
  readonly isSoftwareRenderer: boolean;
  readonly reducedMotion: boolean;
  readonly reducedTransparency: boolean;
  readonly highContrast: boolean;
  readonly forcedColors: boolean;
}

export interface DegradationState {
  readonly surfaceAttr: "liquid-glass" | "solid-minimal";
  readonly gpuAttr: "on" | "off";
  readonly motionAttr: "normal" | "reduced";
  readonly transparencyAttr: "normal" | "reduced";
  readonly contrastAttr: "normal" | "high";
  readonly webglEnabled: boolean;
}

export function resolveDegradationState(env: DegradationEnv): DegradationState {
  const isGlass = env.surface === "liquid_glass";
  const highContrast = env.highContrast || env.forcedColors;
  const webglEnabled =
    isGlass &&
    env.hasWebGL2 &&
    !env.isSoftwareRenderer &&
    !env.reducedMotion &&
    !env.reducedTransparency &&
    !highContrast;

  return {
    surfaceAttr: isGlass ? "liquid-glass" : "solid-minimal",
    gpuAttr: webglEnabled ? "on" : "off",
    motionAttr: env.reducedMotion ? "reduced" : "normal",
    transparencyAttr: env.reducedTransparency ? "reduced" : "normal",
    contrastAttr: highContrast ? "high" : "normal",
    webglEnabled,
  };
}

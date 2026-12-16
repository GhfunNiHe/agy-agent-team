/**
 * Antigravity Agent Team v0.5.0 — Liquid Glass 2.0 Optical & Motion Engine.
 * SVG backdrop filters refract real DOM content; rounded-rectangle displacement
 * maps are rasterized only when the corresponding glass geometry changes.
 */

import { type DegradationState, type UiSurfaceStyle } from "../src/ui/liquid-glass-tokens.js";
import { syncFilterPill } from "./shared-transition.js";
import { reportEnvironmentChange } from "./shared-transition.js";

export {
  CONTROL_HEIGHTS,
  concentricRadius,
  isSoftwareWebGLRenderer,
  resolveDegradationState,
  type DegradationEnv,
  type DegradationState,
  type UiSurfaceStyle,
} from "../src/ui/liquid-glass-tokens.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const REFRACTION_SCALE = 26;
const REFRACTION_CHROMA = 3.5;
const CLEAR_BLUR = 3;
const REGULAR_BLUR = 14;
let nextFilterId = 0;

/** R/G encode X/Y displacement; neutral gray keeps the flat center undistorted. */
export function generateSdfDisplacementMap(w: number, h: number, radius: number): string {
  const cw = Math.max(24, Math.min(360, Math.round(w)));
  const ch = Math.max(24, Math.min(240, Math.round(h)));
  const scale = Math.min(cw / Math.max(1, w), ch / Math.max(1, h));
  const r = Math.min(radius * scale, cw * 0.5, ch * 0.5);
  const bezel = Math.max(6, Math.min(18, Math.min(cw, ch) * 0.28));

  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(cw, ch);
  const data = img.data;
  const halfW = cw * 0.5;
  const halfH = ch * 0.5;
  const bx = halfW - r;
  const by = halfH - r;

  for (let y = 0; y < ch; y += 1) {
    const py = y + 0.5 - halfH;
    const qy = Math.abs(py) - by;
    for (let x = 0; x < cw; x += 1) {
      const px = x + 0.5 - halfW;
      const qx = Math.abs(px) - bx;
      const sd = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;

      let dx = 0;
      let dy = 0;
      if (sd < 0 && -sd < bezel) {
        let nx = 0;
        let ny = 0;
        if (qx > 0 && qy > 0) {
          const len = Math.hypot(qx, qy) || 1;
          nx = (qx / len) * Math.sign(px);
          ny = (qy / len) * Math.sign(py);
        } else if (qx > qy) {
          nx = Math.sign(px);
        } else {
          ny = Math.sign(py);
        }
        const t = 1 - -sd / bezel;
        const strength = Math.pow(t, 2.15);
        dx = -nx * strength;
        dy = -ny * strength;
      }

      const idx = (y * cw + x) * 4;
      data[idx] = Math.round(128 + dx * 127);
      data[idx + 1] = Math.round(128 + dy * 127);
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K, attributes: Record<string, string>,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

const CHANNELS = [
  { name: "red", scale: REFRACTION_SCALE + REFRACTION_CHROMA, matrix: "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" },
  { name: "green", scale: REFRACTION_SCALE, matrix: "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" },
  { name: "blue", scale: Math.max(0, REFRACTION_SCALE - REFRACTION_CHROMA), matrix: "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" },
] as const;

function createRefractionFilter(id: string, href: string): SVGFilterElement {
  const filter = svg("filter", {
    id,
    "color-interpolation-filters": "sRGB",
    x: "0%", y: "0%", width: "100%", height: "100%",
  });
  const image = svg("feImage", {
    href,
    preserveAspectRatio: "none",
    result: "displacement-map",
  });
  filter.append(image);
  for (const channel of CHANNELS) {
    filter.append(
      svg("feDisplacementMap", {
        in: "SourceGraphic", in2: "displacement-map",
        scale: String(channel.scale), xChannelSelector: "R", yChannelSelector: "G",
        result: `${channel.name}-warped`,
      }),
      svg("feColorMatrix", {
        in: `${channel.name}-warped`, type: "matrix", values: channel.matrix, result: channel.name,
      }),
    );
  }
  filter.append(
    svg("feBlend", { in: "red", in2: "green", mode: "screen", result: "red-green" }),
    svg("feBlend", { in: "red-green", in2: "blue", mode: "screen" }),
  );
  return filter;
}

interface RefractionBinding {
  readonly id: string;
  filter: SVGFilterElement | null;
  width: number;
  height: number;
  radius: number;
}

function supportsSvgBackdropRefraction(): boolean {
  // CSS syntax support alone is not enough: only Chromium implements SVG
  // reference filters on the actual backdrop (rather than on the foreground).
  return /\b(?:Chrome|Chromium|HeadlessChrome)\//.test(navigator.userAgent)
    && typeof CSS !== "undefined"
    && CSS.supports("backdrop-filter", "url(#lg-filter-probe)");
}

export interface RefractionDegradationState extends Omit<DegradationState, "webglEnabled"> {
  readonly refractionEnabled: boolean;
}

export class LiquidGlassEngine {
  private surface: UiSurfaceStyle;
  private readonly filterDefs: SVGDefsElement | null;
  private readonly svgRefractionAvailable: boolean;
  private readonly refractions = new Map<HTMLElement, RefractionBinding>();
  private readonly resizeObserver: ResizeObserver | null;
  private readonly segmentedContainers = new Set<HTMLElement>();
  private readonly mqMotion: MediaQueryList;
  private readonly mqTransparency: MediaQueryList;
  private readonly mqContrast: MediaQueryList;
  private readonly mqForcedColors: MediaQueryList;
  private readonly morphTimers = new Map<HTMLElement, number[]>();

  private readonly onMediaChange = (): void => {
    this.applyDegradation();
    if (this.mqMotion.matches) {
      for (const drawer of this.morphTimers.keys()) this.settleMorph(drawer);
    }
    this.syncAllPills(true);
    reportEnvironmentChange();
    this.onDegradationChange?.();
  };

  private readonly onResize = (): void => {
    this.syncAllPills(true);
    reportEnvironmentChange();
  };

  private readonly onGeometryChange = (entries: ResizeObserverEntry[]): void => {
    const enabled = this.getDegradationState().refractionEnabled;
    for (const { target } of entries) {
      const element = target as HTMLElement;
      const binding = this.refractions.get(element);
      if (binding) this.updateRefraction(element, binding, enabled);
      if (this.segmentedContainers.has(element)) this.syncPill(element, true);
    }
  };

  constructor(
    initialSurface: UiSurfaceStyle = "liquid_glass",
    private readonly onDegradationChange?: () => void,
  ) {
    this.surface = initialSurface;
    this.filterDefs = document.querySelector<SVGDefsElement>("#lg-filter-defs");
    this.svgRefractionAvailable = this.filterDefs !== null && supportsSvgBackdropRefraction();
    this.mqMotion = matchMedia("(prefers-reduced-motion: reduce)");
    this.mqTransparency = matchMedia("(prefers-reduced-transparency: reduce)");
    this.mqContrast = matchMedia("(prefers-contrast: more)");
    this.mqForcedColors = matchMedia("(forced-colors: active)");

    this.resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(this.onGeometryChange);
    this.applyDegradation();
    for (const element of document.querySelectorAll<HTMLElement>(".lg-refract")) {
      this.attachRefraction(element);
    }
    this.mqMotion.addEventListener("change", this.onMediaChange);
    this.mqTransparency.addEventListener("change", this.onMediaChange);
    this.mqContrast.addEventListener("change", this.onMediaChange);
    this.mqForcedColors.addEventListener("change", this.onMediaChange);
    window.addEventListener("resize", this.onResize, { passive: true });
  }

  getDegradationState(): RefractionDegradationState {
    const isGlass = this.surface === "liquid_glass";
    const highContrast = this.mqContrast.matches || this.mqForcedColors.matches;
    // Reduced motion stops animated chrome, not the static optical surface.
    const refractionEnabled = isGlass && this.svgRefractionAvailable
      && !this.mqTransparency.matches && !highContrast;
    return {
      surfaceAttr: isGlass ? "liquid-glass" : "solid-minimal",
      gpuAttr: refractionEnabled ? "on" : "off", // legacy attribute, now reporting SVG refraction
      motionAttr: this.mqMotion.matches ? "reduced" : "normal",
      transparencyAttr: this.mqTransparency.matches ? "reduced" : "normal",
      contrastAttr: highContrast ? "high" : "normal",
      refractionEnabled,
    };
  }

  private applyDegradation(): void {
    const state = this.getDegradationState();
    const root = document.documentElement;
    root.dataset.surface = state.surfaceAttr;
    root.dataset.lgGpu = state.gpuAttr;
    root.dataset.lgMotion = state.motionAttr;
    root.dataset.lgTransparency = state.transparencyAttr;
    root.dataset.lgContrast = state.contrastAttr;
    for (const [element, binding] of this.refractions) {
      this.updateRefraction(element, binding, state.refractionEnabled);
    }
  }

  /** Register a floating glass element added after the initial document mount. */
  attachRefraction(element: HTMLElement): void {
    if (!element.classList.contains("lg-refract") || this.refractions.has(element)) return;
    const binding: RefractionBinding = {
      id: `lg-refraction-${++nextFilterId}`,
      filter: null, width: 0, height: 0, radius: 0,
    };
    this.refractions.set(element, binding);
    if (!this.segmentedContainers.has(element)) this.resizeObserver?.observe(element, { box: "border-box" });
    this.updateRefraction(element, binding, this.getDegradationState().refractionEnabled);
  }

  detachRefraction(element: HTMLElement): void {
    const binding = this.refractions.get(element);
    if (!binding) return;
    if (!this.segmentedContainers.has(element)) this.resizeObserver?.unobserve(element);
    element.style.removeProperty("backdrop-filter");
    binding.filter?.remove();
    this.refractions.delete(element);
  }

  private updateRefraction(element: HTMLElement, binding: RefractionBinding, enabled: boolean): void {
    if (!enabled || !this.filterDefs) {
      element.style.removeProperty("backdrop-filter");
      return;
    }
    // Layout size (not client size or animated transforms) matches the border box;
    // hidden menus/drawers will receive their first nonzero size from ResizeObserver.
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (width <= 0 || height <= 0) {
      element.style.removeProperty("backdrop-filter");
      return;
    }
    const corner = getComputedStyle(element).borderTopLeftRadius;
    const radiusPx = parseFloat(corner) * (corner.endsWith("%") ? Math.min(width, height) / 100 : 1);
    const radius = Math.max(0, Math.min(radiusPx || 0, width / 2, height / 2));

    if (!binding.filter || binding.width !== width || binding.height !== height || binding.radius !== radius) {
      const uri = generateSdfDisplacementMap(width, height, radius);
      if (!uri) {
        element.style.removeProperty("backdrop-filter");
        return;
      }
      binding.filter?.remove();
      const filter = createRefractionFilter(binding.id, uri);
      this.filterDefs.append(filter);
      binding.filter = filter;
      binding.width = width;
      binding.height = height;
      binding.radius = radius;
    }

    const effectiveBlur = element.classList.contains("lg-glass-regular") ? Math.max(CLEAR_BLUR, REGULAR_BLUR) : CLEAR_BLUR;
    element.style.backdropFilter = `url(#${binding.id}) blur(${effectiveBlur}px) saturate(185%) brightness(var(--lg-bright))`;
  }

  setSurface(style: UiSurfaceStyle): void {
    this.surface = style;
    this.applyDegradation();
    this.syncAllPills(true);
    reportEnvironmentChange();
  }

  /** Register a segmented capsule container to receive a spring sliding lens indicator. */
  attachSegmentedPill(container: HTMLElement | null): void {
    if (!container || this.segmentedContainers.has(container)) return;
    this.segmentedContainers.add(container);
    let indicator = container.querySelector<HTMLSpanElement>(":scope > .lg-pill-indicator");
    if (!indicator) {
      indicator = document.createElement("span");
      indicator.className = "lg-pill-indicator";
      indicator.setAttribute("aria-hidden", "true");
      container.prepend(indicator);
    }
    container.classList.add("lg-has-indicator");
    if (!this.refractions.has(container)) this.resizeObserver?.observe(container, { box: "border-box" });
    this.syncPill(container, true);
  }

  /**
   * Position the shared lens over the active segment. Geometry comes from the
   * one shared measuring helper; motion is a single FLIP, never a per-frame
   * width animation. `immediate` skips the FLIP for layout-driven resyncs.
   */
  syncPill(container: HTMLElement, immediate = false): void {
    const indicator = container.querySelector<HTMLSpanElement>(":scope > .lg-pill-indicator");
    if (!indicator) return;
    const active = container.querySelector<HTMLElement>(
      'button[aria-pressed="true"], button[aria-selected="true"]',
    );
    if (!active || active.offsetWidth <= 0 || container.offsetParent === null) {
      indicator.style.opacity = "0";
      // Drop stale geometry so a hidden lens never flies in from its old pose.
      delete indicator.dataset.position;
      return;
    }
    indicator.style.opacity = "1";
    syncFilterPill(indicator, active, immediate);
  }

  syncAllPills(immediate = false): void {
    for (const container of this.segmentedContainers) {
      this.syncPill(container, immediate);
    }
  }

  private settleMorph(drawerEl: HTMLElement): void {
    const prevTimers = this.morphTimers.get(drawerEl);
    if (prevTimers) {
      for (const id of prevTimers) window.clearTimeout(id);
      this.morphTimers.delete(drawerEl);
    }
    drawerEl.dataset.morphPhase = "settled";
  }

  /**
   * 3-phase drawer morph:
   *   open:  content-out -> morphing -> content-in -> settled
   *   close: settled
   * Instantly settles when prefers-reduced-motion is active.
   */
  morphDrawer(drawerEl: HTMLElement, open: boolean): void {
    this.settleMorph(drawerEl);
    if (!open || this.mqMotion.matches) return;
    drawerEl.dataset.morphPhase = "content-out";
    const t1 = window.setTimeout(() => {
      drawerEl.dataset.morphPhase = "morphing";
    }, 16);
    const t2 = window.setTimeout(() => {
      drawerEl.dataset.morphPhase = "content-in";
    }, 110);
    const t3 = window.setTimeout(() => {
      drawerEl.dataset.morphPhase = "settled";
      this.morphTimers.delete(drawerEl);
    }, 240);
    this.morphTimers.set(drawerEl, [t1, t2, t3]);
  }

  dispose(): void {
    this.resizeObserver?.disconnect();
    this.mqMotion.removeEventListener("change", this.onMediaChange);
    this.mqTransparency.removeEventListener("change", this.onMediaChange);
    this.mqContrast.removeEventListener("change", this.onMediaChange);
    this.mqForcedColors.removeEventListener("change", this.onMediaChange);
    window.removeEventListener("resize", this.onResize);
    for (const drawer of this.morphTimers.keys()) this.settleMorph(drawer);
    for (const element of this.refractions.keys()) this.detachRefraction(element);
    this.segmentedContainers.clear();
  }
}

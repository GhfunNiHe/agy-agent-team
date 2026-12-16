// First-frame surface style calibration.
//
// `state.surfaceStyle` is seeded from localStorage so the very first paint never
// flashes. That local value can be stale (another window, another profile, or a
// workspace override saved earlier), and the backend already returns the
// effective style on every board install. Calibration reconciles the two once
// per board without fighting an explicit user choice made in this window.

import { type UiSurfaceStyle } from "./liquid-glass.js";

export function isSurfaceStyle(value: unknown): value is UiSurfaceStyle {
  return value === "solid_minimal" || value === "liquid_glass";
}

export interface SurfaceStyleRequest {
  generation: number;
  key: string;
}

/**
 * Guards one backend calibration round-trip. The generation counter invalidates
 * replies that land after the user picked a style manually or after another
 * board install superseded the request.
 */
export class SurfaceStyleCalibration {
  current: UiSurfaceStyle;
  private readonly applyStyle: (style: UiSurfaceStyle) => void;
  private generation = 0;
  private activeKey: string | null = null;
  private calibratedKey: string | null = null;
  private chosenByUser = false;

  constructor(current: UiSurfaceStyle, applyStyle: (style: UiSurfaceStyle) => void) {
    this.current = current;
    this.applyStyle = applyStyle;
  }

  /** Record an explicit local choice: it always wins over backend calibration. */
  noteUserChoice(style: UiSurfaceStyle): void {
    this.generation += 1;
    this.activeKey = null;
    this.calibratedKey = null;
    this.chosenByUser = true;
    this.current = style;
  }

  get userChoiceMade(): boolean {
    return this.chosenByUser;
  }

  /** Returns a request to calibrate for this board, or null when not needed. */
  begin(key: string | null | undefined): SurfaceStyleRequest | null {
    const boardKey = (key ?? "").trim();
    if (!boardKey || this.chosenByUser) return null;
    if (this.calibratedKey === boardKey) return null;
    this.activeKey = boardKey;
    return { generation: this.generation, key: boardKey };
  }

  /** Applies a valid backend style; returns false when the reply is stale. */
  accept(request: SurfaceStyleRequest, style: unknown): boolean {
    if (!this.isCurrent(request)) return false;
    this.calibratedKey = request.key;
    this.activeKey = null;
    // A backend without a usable style keeps the local first-frame value.
    if (!isSurfaceStyle(style)) return true;
    if (style === this.current) return true;
    this.current = style;
    this.applyStyle(style);
    return true;
  }

  /** Releases the request after a failed round-trip so a retry is allowed. */
  abort(request: SurfaceStyleRequest): void {
    if (this.generation !== request.generation) return;
    if (this.activeKey === request.key) this.activeKey = null;
  }

  private isCurrent(request: SurfaceStyleRequest): boolean {
    return this.generation === request.generation && this.activeKey === request.key;
  }
}
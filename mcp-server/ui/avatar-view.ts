import { resolveBackendText } from "./review-sections.js";
import { localizeAlt, t } from "./i18n/index.js";
import {
  ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS,
  type ActivityState, type AvatarAsset, type AvatarBindingRole, type AvatarPackBindings,
} from "../src/ui/contract";
export {
  STANDARD_AVATAR_KEYS, matchStandardAvatarKey, resolveAvatar, type ResolvedAvatar,
} from "../src/ui/display-helpers";

const DEFAULT_ACCENT = "#6e9bff";
const PNG_PREFIX = "data:image/png;base64,";
const MAX_AVATAR_ASSETS = 200;

export const STATE_LABEL: Record<ActivityState, string> = {
  get idle() { return t("topology.state.idle"); },
  get thinking() { return t("topology.state.thinking"); },
  get reading() { return t("topology.state.reading"); },
  get coding() { return t("topology.state.coding"); },
  get running_cmd() { return t("topology.state.runningCommand"); },
  get messaging() { return t("topology.state.messaging"); },
  get blocked() { return t("topology.state.blocked"); },
  get completed() { return t("board.status.completed"); },
  get error() { return t("topology.state.error"); },
};

export const STATE_COLOR: Record<ActivityState, string> = {
  idle: "#64748b",
  thinking: "#a78bfa",
  reading: "#5eead4",
  coding: "#38bdf8",
  running_cmd: "#5eead4",
  messaging: "#f472b6",
  blocked: "#fbbf24",
  completed: "#4ade80",
  error: "#f87171",
};

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function readBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, number));
}

export function readAvatarImageSrc(value: unknown, maxBase64Chars = 4 * Math.ceil(AVATAR_PACK_LIMITS.originalBytes / 3)): string {
  if (typeof value !== "string" || !value.startsWith(PNG_PREFIX) || value.length > PNG_PREFIX.length + maxBase64Chars) return "";
  const payload = value.slice(PNG_PREFIX.length);
  return payload.length % 4 === 0 && payload.trimEnd() === payload && /^[A-Za-z0-9+/]+={0,2}$/.test(payload) ? value : "";
}

export function readAvatarAccent(value: unknown): string | undefined {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}

export function readAvatarAsset(value: unknown, labelI18n?: unknown): AvatarAsset | null {
  const avatar = readRecord(value);
  if (!avatar) return null;
  const src = readAvatarImageSrc(avatar.src, AVATAR_PACK_LIMITS.pngBase64Chars);
  const sprites: NonNullable<AvatarAsset["sprites"]> = {};
  const rawSprites = readRecord(avatar.sprites);
  for (const state of ACTIVITY_STATES) {
    const sprite = readRecord(rawSprites?.[state]);
    const spriteSrc = readAvatarImageSrc(sprite?.src, AVATAR_PACK_LIMITS.pngBase64Chars);
    if (!sprite || !spriteSrc) continue;
    sprites[state] = {
      src: spriteSrc,
      frames: Math.round(readBoundedNumber(sprite.frames, 4, 2, 16)),
      fps: readBoundedNumber(sprite.fps, 8, 1, 30),
    };
  }
  const hasSprites = Object.keys(sprites).length > 0;
  if (!src && !hasSprites) return null;
  const displayMode = avatar.displayMode === "sprite" || avatar.displayMode === "portrait" ? avatar.displayMode : undefined;
  const rendering = avatar.rendering === "smooth" || avatar.rendering === "pixelated"
    ? avatar.rendering : displayMode === "sprite" ? "smooth" : "pixelated";
  const original = avatar.portraitSrc;
  const portraitSrc = typeof original === "string" && original.trimEnd() === original && /^[a-z0-9_-][a-z0-9._-]{0,123}\.png$/i.test(original)
    ? original : undefined;
  return {
    get label() {
      const fallback = typeof avatar.label === "string" && avatar.label ? avatar.label : t("topology.memberFallback");
      return resolveBackendText(avatar.label_i18n ?? labelI18n, fallback);
    },
    accent: readAvatarAccent(avatar.accent) ?? DEFAULT_ACCENT,
    size: Math.round(readBoundedNumber(avatar.size, 46, 8, 128)),
    mode: hasSprites ? "spritesheet" : "single",
    src,
    sprites: hasSprites ? sprites : undefined,
    displayMode,
    rendering,
    portraitSrc,
  };
}

export function readAvatarBindings(value: unknown): Record<string, string> {
  const bindings: Record<string, string> = Object.create(null);
  const raw = readRecord(value);
  if (!raw) return bindings;
  for (const key of Object.keys(raw).slice(0, AVATAR_PACK_LIMITS.bindingPatchEntries)) {
    const avatarKey = typeof raw[key] === "string" ? raw[key].trim().toLowerCase() : "";
    const target = key.trim().toLowerCase();
    if (!target || target.length > AVATAR_PACK_LIMITS.bindingKeyChars || !AVATAR_KEY_PATTERN.test(avatarKey)) continue;
    bindings[target] = avatarKey;
  }
  return bindings;
}

export function readAvatarPackBindings(value: unknown): AvatarPackBindings {
  const pack = readRecord(value);
  const rawRoles = readAvatarBindings(pack?.roles);
  const roles: Partial<Record<AvatarBindingRole, string>> = {};
  for (const role of ["lead", "native", "external", "default"] as const) {
    const key = rawRoles[role];
    if (key) roles[role] = key;
  }
  return { aliases: readAvatarBindings(pack?.aliases), patterns: readAvatarBindings(pack?.patterns), roles };
}

export interface LoadedAvatarPages {
  avatars: Map<string, AvatarAsset>;
  bindings: Record<string, string>;
  packBindings: AvatarPackBindings;
  activePackId: string;
}

function mergeAvatarPage(avatars: Map<string, AvatarAsset>, entries: Record<string, unknown>, labels?: Record<string, unknown>): void {
  for (const name of Object.keys(entries).slice(0, MAX_AVATAR_ASSETS)) {
    const key = name.toLowerCase();
    if (!AVATAR_KEY_PATTERN.test(key)) continue;
    const previous = avatars.get(key);
    if (!previous && avatars.size >= MAX_AVATAR_ASSETS) continue;
    const asset = readAvatarAsset(entries[name], labels?.[name]);
    if (!asset) continue;
    if (!previous) {
      avatars.set(key, asset);
      continue;
    }
    if (previous.src && asset.src && previous.src !== asset.src) throw new Error("avatar_changed_between_pages");
    const sprites = previous.sprites || asset.sprites ? { ...previous.sprites, ...asset.sprites } : undefined;
    const base = previous.src ? previous : asset;
    avatars.set(key, Object.defineProperty({ ...base, sprites, mode: sprites ? "spritesheet" : "single" }, "label",
      Object.getOwnPropertyDescriptor(base, "label")!));
  }
}

export async function loadAvatarPages(load: (cursor: number) => Promise<unknown>, signal: AbortSignal): Promise<LoadedAvatarPages> {
  const avatars = new Map<string, AvatarAsset>();
  let first: Record<string, unknown> | undefined;
  let cursor = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = readRecord(await load(cursor));
    signal.throwIfAborted();
    const entries = readRecord(page?.avatars);
    if (!page || !entries) throw new Error("invalid_avatar_page");
    first ??= page;
    if (page.activePackId !== first.activePackId) throw new Error("avatar_pack_changed_between_pages");
    mergeAvatarPage(avatars, entries, readRecord(page.avatar_label_i18n) ?? undefined);
    const next = page.nextCursor;
    if (next === undefined) break;
    if (typeof next !== "number" || !Number.isInteger(next) || next <= cursor || next > AVATAR_PACK_LIMITS.pageCursorMax) {
      throw new Error("invalid_avatar_cursor");
    }
    cursor = next;
  }
  const id = first.activePackId;
  return {
    avatars,
    bindings: readAvatarBindings(first.bindings),
    packBindings: readAvatarPackBindings(first.packBindings),
    activePackId: typeof id === "string" && AVATAR_PACK_ID_PATTERN.test(id) ? id : "chibi-doll",
  };
}

function initial(label: string): HTMLSpanElement {
  const fallback = document.createElement("span");
  fallback.className = "avatar-fallback";
  fallback.setAttribute("aria-hidden", "true");
  fallback.textContent = Array.from(label.trim())[0]?.toUpperCase() ?? "?";
  return fallback;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const STATE_ICON_PATHS: Record<ActivityState, string[]> = {
  idle: ["M4 4h4l-4 4h4", "M9.5 6.5h3l-3 3h3"],
  thinking: ["M4 8h.01", "M8 8h.01", "M12 8h.01"],
  reading: ["M2.5 4.2A2.5 2.5 0 0 1 5 3.5h2.2a1.3 1.3 0 0 1 1.3 1.3v7.7a1 1 0 0 0-1-1H5a2.5 2.5 0 0 0-2.5.7z", "M13.5 4.2A2.5 2.5 0 0 0 11 3.5H8.8a1.3 1.3 0 0 0-1.3 1.3v7.7a1 1 0 0 1 1-1H11a2.5 2.5 0 0 1 2.5.7z"],
  coding: ["M5.5 5 2.5 8l3 3", "M10.5 5 13.5 8l-3 3", "M9 3.8 7 12.2"],
  running_cmd: ["M3.2 5.2 6.4 8 3.2 10.8", "M8 11h4.8"],
  messaging: ["M2.5 4.2h11a1 1 0 0 1 1 1v5.6a1 1 0 0 1-1 1H6.5L3.5 14v-2.2h-1a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1z"],
  blocked: ["M8 2.6 13.8 12.8H2.2z", "M8 6.4v3.1", "M8 11.1h.01"],
  completed: ["M3.2 8.4 6.4 11.6 12.8 4.8"],
  error: ["M4.2 4.2 11.8 11.8", "M11.8 4.2 4.2 11.8"],
};

function createStateIcon(state: ActivityState): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "state-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const d of STATE_ICON_PATHS[state]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", state === "thinking" ? "2.4" : "1.8");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
  }
  return svg;
}

function stateIndicator(state: ActivityState, display: "sprite" | "portrait"): HTMLElement | null {
  if (display === "sprite" && state === "idle") return null;
  const indicator = document.createElement("span");
  indicator.className = display === "sprite" ? "state-bubble" : "state-badge";
  indicator.dataset.state = state;
  indicator.setAttribute("role", "img");
  indicator.setAttribute("aria-label", STATE_LABEL[state]);
  if (display === "sprite" && state === "thinking") {
    for (let index = 0; index < 3; index += 1) {
      const dot = document.createElement("i");
      dot.className = "state-bubble-dot";
      indicator.append(dot);
    }
  } else {
    indicator.append(createStateIcon(state));
  }
  return indicator;
}

export function renderAvatar(host: HTMLElement, options: {
  label: string;
  state: ActivityState;
  asset?: AvatarAsset;
  accent?: string;
  portrait?: boolean;
}): void {
  const { label, state, asset, accent, portrait = false } = options;
  const display = portrait ? "portrait" : asset?.displayMode ?? "portrait";
  const sprite = portrait ? undefined : asset?.sprites?.[state];
  host.classList.add("avatar");
  host.dataset.mode = sprite ? "spritesheet" : "single";
  host.dataset.display = display;
  host.dataset.state = state;
  host.dataset.rendering = portrait ? "smooth" : asset?.rendering ?? (display === "sprite" ? "smooth" : "pixelated");
  host.toggleAttribute("data-legacy", !asset?.displayMode);
  if (portrait) host.dataset.original = "true";
  else delete host.dataset.original;
  host.style.setProperty("--avatar-accent", asset?.accent ?? accent ?? DEFAULT_ACCENT);
  host.style.setProperty("--state-color", STATE_COLOR[state]);

  const art = document.createElement("span");
  art.className = "avatar-art";
  if (sprite || asset?.src) {
    const image = document.createElement("img");
    image.className = sprite ? "sprite-strip" : "avatar-img";
    if (portrait) localizeAlt(image, "topology.portraitAlt", { member: label });
  else image.alt = "";
    image.decoding = "async";
    image.addEventListener("error", () => {
      if (!host.contains(art)) return;
      if (sprite && asset?.src) {
        renderAvatar(host, { ...options, asset: { ...asset, sprites: undefined } });
        return;
      }
      host.dataset.mode = "single";
      art.replaceChildren(initial(label));
    }, { once: true });
    if (sprite) {
      const frame = document.createElement("span");
      frame.className = "sprite-frame";
      image.style.setProperty("--frames", String(sprite.frames));
      image.style.setProperty("--sprite-duration", String(sprite.frames / sprite.fps) + "s");
      frame.append(image);
      art.append(frame);
    } else {
      art.append(image);
    }
    image.src = sprite?.src ?? asset?.src ?? "";
  } else {
    art.append(initial(label));
  }
  host.replaceChildren(art);
  const indicator = portrait ? null : stateIndicator(state, display);
  if (indicator) host.append(indicator);
}

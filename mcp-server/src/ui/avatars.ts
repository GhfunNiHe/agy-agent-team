/**
 * Deterministic, offline pixel-avatar assets for the MCP Apps task board.
 *
 * The MCP Apps host rejects default-deny CSP pages that fetch remote images, so
 * every avatar is delivered as a bounded PNG data URI. Built-in portraits are
 * painted algorithmically at module load (no binary blobs, no network, no sharp)
 * and rendered at 64x64 with a transparent background. A user can override any
 * key by dropping a validated avatars.json plus PNG files into the global
 * ~/.gemini/config/agent-team/avatars directory or, for one workspace only,
 * into its .agent-team/avatars directory.
 *
 * Safety: local files are read through bounded, non-symlink, non-hardlink file
 * handles; names are validated as bare *.png basenames; PNG headers are checked;
 * malformed data is skipped and never disturbs the built-in fallback.
 */
import * as nodeFs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { deflateSync } from "node:zlib";

import {
  ACTIVITY_STATES, AVATAR_BINDING_KEY_PATTERN, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN,
  AVATAR_PACK_LIMITS, type ActivityState, type AvatarAsset, type AvatarBindingSettings, type AvatarConfigScope,
} from "./contract.js";

import { uiI18n, type UiI18nDescriptor } from "./display-helpers.js";

export const DEFAULT_AVATAR_KEYS = [
  "gemini",
  "claude",
  "openai",
  "deepseek",
  "glm",
  "qwen",
  "default",
] as const;
export type DefaultAvatarKey = (typeof DEFAULT_AVATAR_KEYS)[number];

/** A portrait assignment returned by loadAvatars(); { ...portrait, avatars }. */
export interface LoadedAvatar {
  readonly asset: AvatarAsset;
  /** Directory of the layer that supplied the asset; null for a built-in portrait. */
  readonly layer: string | null;
}

/** Caps for the legacy avatars.json format and shared PNG metadata. */
export const AVATAR_LIMITS = {
  size: 64,
  manifestBytes: 128 * 1024,
  sourceBytes: 96 * 1024,
  perAvatarChars: 192 * 1024,
  aggregateChars: 480 * 1024,
  manifestEntries: 64,
  labelChars: 80,
  keyChars: 64,
  sourceNameChars: 128,
  frames: 16,
  fps: 30,
} as const;

const PORTRAIT_SIZE = AVATAR_LIMITS.size;

type Rgba = readonly [number, number, number, number];

function parseColor(hex: string, alpha = 255): Rgba {
  const value = hex.startsWith("#") ? hex.slice(1) : hex;
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
    alpha,
  ];
}

const INK = parseColor("#241f2e");
const SKIN = parseColor("#ffd8be");
const SKIN_SHADE = parseColor("#ecb69d");
const SKIN_LIGHT = parseColor("#ffe9da");
const EYE_WHITE = parseColor("#fff8f4");
const EYE_DARK = parseColor("#2a2030");
const MOUTH = parseColor("#c65a72");
const BLUSH: Rgba = [255, 122, 142, 92];

type HairStyle = "long" | "bob" | "ponytail" | "twintails" | "bun" | "ahoge" | "short";
type Accessory = "star" | "bow" | "sprout" | "whale" | "glasses" | "ribbon" | "chip";

interface AvatarPreset {
  readonly key: DefaultAvatarKey;
  readonly label: string;
  readonly accent: string;
  readonly hair: string;
  readonly hairLight: string;
  readonly hairShade: string;
  readonly eye: string;
  readonly cloth: string;
  readonly clothShade: string;
  readonly style: HairStyle;
  readonly accessory: Accessory;
}

const PRESETS: readonly AvatarPreset[] = [
  {
    key: "gemini", label: "Gemini 娘", accent: "#4285F4",
    hair: "#4f86e8", hairLight: "#9fc2fb", hairShade: "#2f5fae", eye: "#3f7ee0",
    cloth: "#24344f", clothShade: "#182338", style: "long", accessory: "star",
  },
  {
    key: "claude", label: "Claude 娘", accent: "#D97757",
    hair: "#d97757", hairLight: "#f2ab8d", hairShade: "#a9543b", eye: "#b85c3e",
    cloth: "#f0dfc8", clothShade: "#d3bda4", style: "bob", accessory: "bow",
  },
  {
    key: "openai", label: "GPT 娘", accent: "#10A37F",
    hair: "#2f8b78", hairLight: "#69c8b1", hairShade: "#1b584c", eye: "#10987a",
    cloth: "#1f2a30", clothShade: "#131c20", style: "ponytail", accessory: "sprout",
  },
  {
    key: "deepseek", label: "DeepSeek 娘", accent: "#4D6BFE",
    hair: "#4d6bfe", hairLight: "#93a6ff", hairShade: "#3246a8", eye: "#4d6bfe",
    cloth: "#172033", clothShade: "#0d1424", style: "twintails", accessory: "whale",
  },
  {
    key: "glm", label: "GLM 娘", accent: "#7C3AED",
    hair: "#7c3aed", hairLight: "#b794f6", hairShade: "#5b21b6", eye: "#7c3aed",
    cloth: "#241436", clothShade: "#170c24", style: "bun", accessory: "glasses",
  },
  {
    key: "qwen", label: "Qwen 娘", accent: "#6366F1",
    hair: "#6366f1", hairLight: "#a5b4fc", hairShade: "#4338ca", eye: "#6366f1",
    cloth: "#1e1b4b", clothShade: "#121031", style: "ahoge", accessory: "ribbon",
  },
  {
    key: "default", label: "Agent 娘", accent: "#94A3B8",
    hair: "#94a3b8", hairLight: "#cbd5e1", hairShade: "#64748b", eye: "#64748b",
    cloth: "#334155", clothShade: "#1e293b", style: "short", accessory: "chip",
  },
];

const BUILTIN_BY_KEY: Readonly<Record<DefaultAvatarKey, AvatarPreset>> = {
  gemini: PRESETS[0]!,
  claude: PRESETS[1]!,
  openai: PRESETS[2]!,
  deepseek: PRESETS[3]!,
  glm: PRESETS[4]!,
  qwen: PRESETS[5]!,
  default: PRESETS[6]!,
};

interface Canvas {
  readonly size: number;
  readonly pixels: Uint8Array;
}

function createCanvas(size: number): Canvas {
  return { size, pixels: new Uint8Array(size * size * 4) };
}

function blendPixel(canvas: Canvas, x: number, y: number, color: Rgba): void {
  if (x < 0 || y < 0 || x >= canvas.size || y >= canvas.size) return;
  const alpha = color[3];
  if (alpha <= 0) return;
  const index = (y * canvas.size + x) * 4;
  if (alpha >= 255) {
    canvas.pixels[index] = color[0];
    canvas.pixels[index + 1] = color[1];
    canvas.pixels[index + 2] = color[2];
    canvas.pixels[index + 3] = 255;
    return;
  }
  const sourceAlpha = alpha / 255;
  const destinationAlpha = canvas.pixels[index + 3]! / 255;
  const outputAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
  if (outputAlpha <= 0) return;
  for (let channel = 0; channel < 3; channel += 1) {
    const destination = canvas.pixels[index + channel]!;
    const blended =
      (color[channel]! * sourceAlpha + destination * destinationAlpha * (1 - sourceAlpha)) / outputAlpha;
    canvas.pixels[index + channel] = Math.round(blended);
  }
  canvas.pixels[index + 3] = Math.round(outputAlpha * 255);
}

function fillRect(canvas: Canvas, x: number, y: number, width: number, height: number, color: Rgba): void {
  for (let row = y; row < y + height; row += 1) {
    for (let column = x; column < x + width; column += 1) {
      blendPixel(canvas, column, row, color);
    }
  }
}

function fillEllipse(
  canvas: Canvas,
  centerX: number,
  centerY: number,
  radiusX: number,
  radiusY: number,
  color: Rgba,
): void {
  if (radiusX <= 0 || radiusY <= 0) return;
  for (let y = centerY - radiusY; y <= centerY + radiusY; y += 1) {
    for (let x = centerX - radiusX; x <= centerX + radiusX; x += 1) {
      const dx = (x - centerX) / radiusX;
      const dy = (y - centerY) / radiusY;
      if (dx * dx + dy * dy <= 1.0) blendPixel(canvas, x, y, color);
    }
  }
}

function drawLine(
  canvas: Canvas,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  color: Rgba,
  thickness = 1,
): void {
  let x = Math.round(fromX);
  let y = Math.round(fromY);
  const targetX = Math.round(toX);
  const targetY = Math.round(toY);
  const deltaX = Math.abs(targetX - x);
  const deltaY = Math.abs(targetY - y);
  const stepX = x < targetX ? 1 : -1;
  const stepY = y < targetY ? 1 : -1;
  let error = deltaX - deltaY;
  for (;;) {
    if (thickness <= 1) {
      blendPixel(canvas, x, y, color);
    } else {
      const offset = Math.floor((thickness - 1) / 2);
      fillRect(canvas, x - offset, y - offset, thickness, thickness, color);
    }
    if (x === targetX && y === targetY) break;
    const doubled = error * 2;
    if (doubled > -deltaY) {
      error -= deltaY;
      x += stepX;
    }
    if (doubled < deltaX) {
      error += deltaX;
      y += stepY;
    }
  }
}

function shiftCanvas(source: Canvas, offsetY: number): Canvas {
  const shifted = createCanvas(source.size);
  for (let y = 0; y < source.size; y += 1) {
    const sourceY = y - offsetY;
    if (sourceY < 0 || sourceY >= source.size) continue;
    const sourceStart = sourceY * source.size * 4;
    shifted.pixels.set(source.pixels.subarray(sourceStart, sourceStart + source.size * 4), y * source.size * 4);
  }
  return shifted;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const BINDINGS_FILE_NAME = "avatar-bindings.json";
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, checksum]);
}

function encodePng(width: number, height: number, pixels: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeCanvas(canvas: Canvas): Buffer {
  return encodePng(canvas.size, canvas.size, canvas.pixels);
}

function drawLock(
  canvas: Canvas,
  centerX: number,
  top: number,
  width: number,
  length: number,
  lean: number,
  preset: AvatarPreset,
): void {
  const hair = parseColor(preset.hair);
  const light = parseColor(preset.hairLight);
  const shade = parseColor(preset.hairShade);
  const half = Math.floor(width / 2);
  for (let offset = 0; offset < length; offset += 1) {
    const y = top + offset;
    if (y >= PORTRAIT_SIZE) break;
    const curve = length > 1 ? Math.round((lean * offset) / (length - 1)) : 0;
    const taper = offset >= length - 4 ? offset - (length - 4) : 0;
    const inset = Math.ceil(taper / 2);
    const left = centerX + curve - half + inset;
    const right = centerX + curve + half - inset;
    fillRect(canvas, left - 1, y, right - left + 3, 1, INK);
    fillRect(canvas, left, y, right - left + 1, 1, offset % 5 === 0 ? light : hair);
    blendPixel(canvas, left, y, shade);
    blendPixel(canvas, right, y, shade);
  }
}

function drawHairBack(canvas: Canvas, preset: AvatarPreset): void {
  const hair = parseColor(preset.hair);
  const light = parseColor(preset.hairLight);
  const shade = parseColor(preset.hairShade);
  const accent = parseColor(preset.accent);
  if (preset.style === "short") {
    fillEllipse(canvas, 32, 29, 18, 18, INK);
    fillEllipse(canvas, 32, 28, 17, 17, hair);
    fillEllipse(canvas, 32, 34, 15, 12, shade);
    drawLock(canvas, 15, 24, 6, 10, -1, preset);
    drawLock(canvas, 49, 24, 6, 10, 1, preset);
    return;
  }
  fillEllipse(canvas, 32, 28, 19, 20, INK);
  fillEllipse(canvas, 32, 27, 18, 19, hair);
  fillEllipse(canvas, 32, 33, 16, 15, shade);
  for (let x = 22; x <= 42; x += 1) {
    const y = 9 + Math.round(1.6 * Math.sin((x - 22) * 0.3));
    blendPixel(canvas, x, y, light);
  }
  if (preset.style === "long") {
    drawLock(canvas, 15, 23, 7, 24, -2, preset);
    drawLock(canvas, 49, 23, 7, 24, 2, preset);
  } else if (preset.style === "bob") {
    drawLock(canvas, 15, 23, 7, 15, -2, preset);
    drawLock(canvas, 49, 23, 7, 15, 2, preset);
    fillEllipse(canvas, 21, 38, 6, 5, hair);
    fillEllipse(canvas, 43, 38, 6, 5, hair);
  } else if (preset.style === "ponytail") {
    drawLock(canvas, 16, 24, 5, 12, -1, preset);
    drawLock(canvas, 50, 17, 10, 28, 4, preset);
    fillRect(canvas, 46, 19, 8, 2, accent);
    blendPixel(canvas, 47, 19, light);
  } else if (preset.style === "twintails") {
    drawLock(canvas, 14, 21, 9, 26, -4, preset);
    drawLock(canvas, 50, 21, 9, 26, 4, preset);
    fillRect(canvas, 9, 22, 9, 2, accent);
    fillRect(canvas, 46, 22, 9, 2, accent);
    blendPixel(canvas, 11, 22, light);
    blendPixel(canvas, 53, 22, light);
  } else if (preset.style === "bun") {
    fillEllipse(canvas, 45, 12, 7, 7, INK);
    fillEllipse(canvas, 45, 12, 6, 6, hair);
    fillEllipse(canvas, 44, 11, 3, 2, light);
    drawLock(canvas, 15, 24, 6, 9, -1, preset);
    drawLock(canvas, 49, 24, 6, 9, 1, preset);
  } else if (preset.style === "ahoge") {
    drawLock(canvas, 15, 23, 6, 20, -2, preset);
    drawLock(canvas, 49, 23, 6, 20, 2, preset);
  }
}

function drawNeck(canvas: Canvas): void {
  fillRect(canvas, 28, 38, 9, 10, INK);
  fillRect(canvas, 29, 39, 7, 9, SKIN);
  fillRect(canvas, 29, 45, 7, 2, SKIN_SHADE);
}

function drawFace(canvas: Canvas): void {
  fillEllipse(canvas, 32, 28, 14, 15, SKIN_SHADE);
  fillEllipse(canvas, 32, 27, 13, 14, SKIN);
  fillEllipse(canvas, 32, 37, 9, 3, SKIN_LIGHT);
  fillEllipse(canvas, 17, 31, 2, 3, SKIN_SHADE);
  fillEllipse(canvas, 17, 31, 1, 2, SKIN);
  fillEllipse(canvas, 47, 31, 2, 3, SKIN_SHADE);
  fillEllipse(canvas, 47, 31, 1, 2, SKIN);
}

function drawBody(canvas: Canvas, preset: AvatarPreset): void {
  const cloth = parseColor(preset.cloth);
  const shade = parseColor(preset.clothShade);
  const accent = parseColor(preset.accent);
  for (let y = 44; y < PORTRAIT_SIZE; y += 1) {
    const half = Math.min(20, 8 + Math.round((y - 44) * 0.75));
    fillRect(canvas, 32 - half - 1, y, half * 2 + 3, 1, INK);
    fillRect(canvas, 32 - half, y, half * 2 + 1, 1, cloth);
    blendPixel(canvas, 32 - half, y, shade);
    blendPixel(canvas, 32 + half, y, shade);
  }
  for (let step = 0; step < 5; step += 1) {
    const y = 46 + step;
    blendPixel(canvas, 26 + step, y, accent);
    blendPixel(canvas, 37 - step, y, accent);
  }
  fillRect(canvas, 31, 51, 3, 3, accent);
  blendPixel(canvas, 32, 52, parseColor("#ffffff"));
  fillRect(canvas, 26, 56, 2, 6, accent);
  fillRect(canvas, 37, 56, 2, 6, accent);
}

function drawBangs(canvas: Canvas, preset: AvatarPreset): void {
  const hair = parseColor(preset.hair);
  const light = parseColor(preset.hairLight);
  const shade = parseColor(preset.hairShade);
  for (let x = 17; x <= 46; x += 1) {
    const wave = Math.sin((x - 17) * 0.62 + 0.4) * 2.1;
    let bottom = Math.round(20 + wave);
    if (Math.abs(x - 32) <= 1) bottom -= 3;
    for (let y = 9; y <= bottom; y += 1) {
      let color = hair;
      if (y === bottom) color = shade;
      if (y === bottom - 1 && (x + 1) % 5 === 0) color = light;
      blendPixel(canvas, x, y, color);
    }
    if (Math.abs(x - 32) <= 1) blendPixel(canvas, x, 17, SKIN_SHADE);
  }
}

function drawFrontHair(canvas: Canvas, preset: AvatarPreset): void {
  if (preset.style === "long" || preset.style === "ahoge" || preset.style === "twintails") {
    drawLock(canvas, 17, 25, 6, 18, -1, preset);
    drawLock(canvas, 47, 25, 6, 18, 1, preset);
  } else if (preset.style === "ponytail") {
    drawLock(canvas, 17, 25, 6, 16, -1, preset);
    drawLock(canvas, 48, 25, 5, 12, 1, preset);
  } else if (preset.style === "bun" || preset.style === "bob") {
    drawLock(canvas, 17, 25, 6, 13, -1, preset);
    drawLock(canvas, 47, 25, 6, 13, 1, preset);
  } else {
    drawLock(canvas, 17, 25, 5, 9, -1, preset);
    drawLock(canvas, 48, 25, 5, 9, 1, preset);
  }
  drawBangs(canvas, preset);
  const light = parseColor(preset.hairLight);
  for (let x = 23; x <= 41; x += 1) {
    const y = 12 + Math.round(1.4 * Math.sin((x - 23) * 0.32));
    blendPixel(canvas, x, y, light);
  }
}

function drawEye(canvas: Canvas, centerX: number, centerY: number, outward: -1 | 1, preset: AvatarPreset): void {
  const eye = parseColor(preset.eye);
  fillEllipse(canvas, centerX, centerY, 3, 3, EYE_WHITE);
  fillEllipse(canvas, centerX, centerY, 2, 2, eye);
  fillEllipse(canvas, centerX, centerY, 1, 2, EYE_DARK);
  blendPixel(canvas, centerX - 1, centerY - 2, EYE_WHITE);
  blendPixel(canvas, centerX + 1, centerY + 2, [255, 255, 255, 120]);
  fillRect(canvas, centerX - 3, centerY - 3, 7, 1, INK);
  blendPixel(canvas, centerX + outward * 4, centerY - 2, INK);
  blendPixel(canvas, centerX + outward * 5, centerY - 1, INK);
  blendPixel(canvas, centerX, centerY + 3, parseColor("#d9968f"));
}

function drawFeatures(canvas: Canvas, preset: AvatarPreset): void {
  const eyebrow = parseColor(preset.hairShade);
  fillRect(canvas, 22, 25, 5, 1, eyebrow);
  fillRect(canvas, 37, 25, 5, 1, eyebrow);
  drawEye(canvas, 24, 31, -1, preset);
  drawEye(canvas, 39, 31, 1, preset);
  blendPixel(canvas, 32, 34, SKIN_SHADE);
  blendPixel(canvas, 31, 37, MOUTH);
  blendPixel(canvas, 32, 38, MOUTH);
  blendPixel(canvas, 33, 37, MOUTH);
  fillRect(canvas, 20, 35, 3, 1, BLUSH);
  fillRect(canvas, 41, 35, 3, 1, BLUSH);
}

function drawAccessory(canvas: Canvas, preset: AvatarPreset): void {
  const accent = parseColor(preset.accent);
  const light = parseColor(preset.hairLight);
  if (preset.accessory === "star") {
    const gold = parseColor("#ffd45e");
    fillRect(canvas, 19, 8, 3, 1, gold);
    fillRect(canvas, 18, 9, 5, 1, gold);
    fillRect(canvas, 19, 10, 3, 1, gold);
    blendPixel(canvas, 20, 9, accent);
    blendPixel(canvas, 20, 8, light);
  } else if (preset.accessory === "bow") {
    fillRect(canvas, 41, 11, 3, 2, accent);
    fillRect(canvas, 45, 11, 3, 2, accent);
    fillRect(canvas, 44, 12, 1, 1, INK);
    fillRect(canvas, 42, 13, 1, 2, accent);
    fillRect(canvas, 46, 13, 1, 2, accent);
  } else if (preset.accessory === "sprout") {
    const green = parseColor("#4ade80");
    fillRect(canvas, 32, 8, 1, 3, green);
    fillRect(canvas, 29, 7, 3, 1, green);
    fillRect(canvas, 33, 7, 3, 1, green);
    blendPixel(canvas, 29, 7, parseColor("#86efac"));
    blendPixel(canvas, 35, 7, parseColor("#86efac"));
  } else if (preset.accessory === "whale") {
    fillEllipse(canvas, 45, 15, 4, 3, accent);
    fillRect(canvas, 48, 12, 2, 1, accent);
    fillRect(canvas, 50, 11, 1, 1, accent);
    fillRect(canvas, 50, 13, 1, 1, accent);
    blendPixel(canvas, 44, 14, light);
  } else if (preset.accessory === "glasses") {
    const frame = parseColor("#3a2a56");
    fillRect(canvas, 19, 27, 10, 1, frame);
    fillRect(canvas, 35, 27, 10, 1, frame);
    fillRect(canvas, 19, 34, 10, 1, frame);
    fillRect(canvas, 35, 34, 10, 1, frame);
    fillRect(canvas, 19, 27, 1, 8, frame);
    fillRect(canvas, 28, 27, 1, 8, frame);
    fillRect(canvas, 35, 27, 1, 8, frame);
    fillRect(canvas, 44, 27, 1, 8, frame);
    fillRect(canvas, 29, 30, 6, 1, frame);
    fillRect(canvas, 20, 28, 8, 6, [255, 255, 255, 26]);
    fillRect(canvas, 36, 28, 8, 6, [255, 255, 255, 26]);
  } else if (preset.accessory === "ribbon") {
    fillRect(canvas, 16, 14, 3, 2, accent);
    fillRect(canvas, 20, 14, 3, 2, accent);
    fillRect(canvas, 19, 15, 1, 1, INK);
    fillRect(canvas, 17, 16, 1, 3, accent);
    fillRect(canvas, 21, 16, 1, 3, accent);
  } else if (preset.accessory === "chip") {
    fillRect(canvas, 44, 13, 5, 5, accent);
    fillRect(canvas, 45, 14, 3, 3, INK);
    fillRect(canvas, 46, 15, 1, 1, light);
  }
}

function drawAntenna(canvas: Canvas, preset: AvatarPreset): void {
  const hair = parseColor(preset.hair);
  const light = parseColor(preset.hairLight);
  drawLine(canvas, 36, 9, 34, 4, INK, 2);
  drawLine(canvas, 34, 4, 31, 2, INK, 2);
  drawLine(canvas, 36, 8, 34, 3, hair);
  drawLine(canvas, 34, 3, 31, 1, light);
}

function renderPortrait(preset: AvatarPreset): Canvas {
  const canvas = createCanvas(PORTRAIT_SIZE);
  drawHairBack(canvas, preset);
  drawNeck(canvas);
  drawFace(canvas);
  drawBody(canvas, preset);
  drawFrontHair(canvas, preset);
  if (preset.style === "ahoge") drawAntenna(canvas, preset);
  drawFeatures(canvas, preset);
  drawAccessory(canvas, preset);
  return canvas;
}

function drawCodeSpark(canvas: Canvas, preset: AvatarPreset): void {
  const accent = parseColor(preset.accent);
  const left = 56;
  const top = 30;
  drawLine(canvas, left + 2, top, left, top + 2, accent);
  drawLine(canvas, left, top + 2, left + 2, top + 4, accent);
  drawLine(canvas, left + 5, top, left + 7, top + 2, accent);
  drawLine(canvas, left + 7, top + 2, left + 5, top + 4, accent);
  blendPixel(canvas, left + 3, top + 2, parseColor("#ffffff"));
  fillRect(canvas, left + 1, top + 6, 6, 1, accent);
}

function renderPortraitFrame(preset: AvatarPreset, frame: number): Canvas {
  const offsets = [0, 1, 1, 0];
  const offset = offsets[frame % offsets.length]!;
  const portrait = renderPortrait(preset);
  const shifted = offset === 0 ? portrait : shiftCanvas(portrait, offset);
  if (frame === 1 || frame === 2) drawCodeSpark(shifted, preset);
  return shifted;
}

function buildSpriteSheet(preset: AvatarPreset, frameCount: number): Buffer {
  const width = PORTRAIT_SIZE * frameCount;
  const height = PORTRAIT_SIZE;
  const pixels = new Uint8Array(width * height * 4);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const portrait = renderPortraitFrame(preset, frame);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < PORTRAIT_SIZE; x += 1) {
        const sourceIndex = (y * PORTRAIT_SIZE + x) * 4;
        const targetIndex = (y * width + frame * PORTRAIT_SIZE + x) * 4;
        pixels[targetIndex] = portrait.pixels[sourceIndex]!;
        pixels[targetIndex + 1] = portrait.pixels[sourceIndex + 1]!;
        pixels[targetIndex + 2] = portrait.pixels[sourceIndex + 2]!;
        pixels[targetIndex + 3] = portrait.pixels[sourceIndex + 3]!;
      }
    }
  }
  return encodePng(width, height, pixels);
}

export function bufferDataUri(buffer: Buffer): string {
  return "data:image/png;base64," + buffer.toString("base64");
}

function canvasDataUri(canvas: Canvas): string {
  return bufferDataUri(encodeCanvas(canvas));
}

let builtinCache: Record<string, AvatarAsset> | null = null;

function builtinAssets(): Record<string, AvatarAsset> {
  if (builtinCache !== null) return builtinCache;
  const assets: Record<string, AvatarAsset> = {};
  for (const preset of PRESETS) {
    const src = canvasDataUri(renderPortrait(preset));
    if (preset.key === "deepseek") {
      const sprites: Partial<Record<ActivityState, { src: string; frames: number; fps: number }>> = {
        coding: { src: bufferDataUri(buildSpriteSheet(preset, 4)), frames: 4, fps: 6 },
      };
      assets[preset.key] = {
        label: preset.label,
        accent: preset.accent,
        mode: "spritesheet",
        src,
        size: PORTRAIT_SIZE,
        sprites,
      };
    } else {
      assets[preset.key] = {
        label: preset.label,
        accent: preset.accent,
        mode: "single",
        src,
        size: PORTRAIT_SIZE,
      };
    }
  }
  builtinCache = assets;
  return assets;
}

interface AvatarBudget {
  chars: number;
}

export interface PngHeader {
  readonly width: number;
  readonly height: number;
}

function assetChars(asset: AvatarAsset): number {
  let chars = asset.src.length;
  if (asset.sprites !== undefined) {
    for (const state of ACTIVITY_STATES) {
      const sprite = asset.sprites[state];
      if (sprite !== undefined) chars += sprite.src.length;
    }
  }
  return chars;
}

function cloneAvatar(asset: AvatarAsset): AvatarAsset {
  const clone: AvatarAsset = { ...asset };
  if (asset.sprites !== undefined) {
    const sprites: Partial<Record<ActivityState, { src: string; frames: number; fps: number }>> = {};
    for (const state of ACTIVITY_STATES) {
      const sprite = asset.sprites[state];
      if (sprite !== undefined) sprites[state] = { ...sprite };
    }
    clone.sprites = sprites;
  }
  return clone;
}

function cloneAvatars(source: Record<string, AvatarAsset>): Record<string, AvatarAsset> {
  const clone: Record<string, AvatarAsset> = {};
  for (const [key, asset] of Object.entries(source)) clone[key] = cloneAvatar(asset);
  return clone;
}

function builtinPreset(key: string): AvatarPreset | undefined {
  if (key === "gemini") return BUILTIN_BY_KEY.gemini;
  if (key === "claude") return BUILTIN_BY_KEY.claude;
  if (key === "openai") return BUILTIN_BY_KEY.openai;
  if (key === "deepseek") return BUILTIN_BY_KEY.deepseek;
  if (key === "glm") return BUILTIN_BY_KEY.glm;
  if (key === "qwen") return BUILTIN_BY_KEY.qwen;
  if (key === "default") return BUILTIN_BY_KEY.default;
  return undefined;
}

const AUTO_ACCENTS = [
  "#4285F4",
  "#D97757",
  "#10A37F",
  "#4D6BFE",
  "#7C3AED",
  "#6366F1",
  "#94A3B8",
] as const;

/** Stable accent assigned to one provided llm provider id. */
export function accentForKey(key: string): string {
  return autoAccent(key);
}

function autoAccent(key: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AUTO_ACCENTS[hash % AUTO_ACCENTS.length]!;
}

export function fallbackAccent(key: string): string {
  return builtinPreset(key)?.accent ?? autoAccent(key);
}

const GENERATED_AVATAR_LABEL_KEYS: Readonly<Record<DefaultAvatarKey, string>> = {
  gemini: "backend.avatarSlot.generated.gemini",
  claude: "backend.avatarSlot.generated.claude",
  openai: "backend.avatarSlot.generated.openai",
  deepseek: "backend.avatarSlot.generated.deepseek",
  glm: "backend.avatarSlot.generated.glm",
  qwen: "backend.avatarSlot.generated.qwen",
  default: "backend.avatarSlot.generated.default",
};

/** Only describe the built-in label, never a user-supplied override. */
export function generatedAvatarLabelI18n(key: string, label: string): UiI18nDescriptor | undefined {
  if (!Object.hasOwn(GENERATED_AVATAR_LABEL_KEYS, key)) return undefined;
  const preset = key as DefaultAvatarKey;
  return BUILTIN_BY_KEY[preset].label === label ? uiI18n(GENERATED_AVATAR_LABEL_KEYS[preset]) : undefined;
}

export function fallbackLabel(key: string): string {
  return builtinPreset(key)?.label ?? key;
}

export function sanitizeLabel(value: unknown, fallback: string, limit: number = AVATAR_LIMITS.labelChars): string {
  if (typeof value !== "string") return fallback;
  let cleaned = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 ? " " : character;
  }
  cleaned = cleaned.trim();
  if (cleaned.length === 0) return fallback;
  return Array.from(cleaned).slice(0, limit).join("");
}

export function sanitizeAccent(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const candidate = value.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(candidate) ? candidate : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeAvatarKey(value: string): boolean {
  return AVATAR_KEY_PATTERN.test(value);
}

export function isSafeSourceName(value: string): boolean {
  if (value.length === 0 || value.length > AVATAR_LIMITS.sourceNameChars) return false;
  if (value !== value.trim() || value.startsWith(".")) return false;
  if (value.includes("/") || value.includes("\\") || value.includes(":")) return false;
  if (value !== path.basename(value)) return false;
  if (!value.toLowerCase().endsWith(".png")) return false;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(value)) return false;
  return /^[A-Za-z0-9._-]+$/.test(value);
}

export async function isSafeDirectory(directory: string): Promise<boolean> {
  try {
    const info = await nodeFs.promises.lstat(directory);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isSafeDirectoryPath(base: string, segments: readonly string[]): Promise<boolean> {
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (!(await isSafeDirectory(current))) return false;
  }
  return true;
}

export async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let handle: FileHandle | null = null;
  try {
    const before = await nodeFs.promises.lstat(filePath);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    if (before.size > maxBytes || before.nlink > 1) return null;
    const flags = nodeFs.constants.O_RDONLY | (process.platform === "win32"
      ? 0 : nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    handle = await nodeFs.promises.open(filePath, flags);
    const after = await handle.stat();
    if (!after.isFile() || after.nlink > 1 || after.size !== before.size) return null;
    if (after.dev !== before.dev || (before.ino !== 0 && after.ino !== before.ino)) return null;
    const data = Buffer.alloc(after.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    const final = await handle.stat();
    if (final.size !== after.size || final.mtimeMs !== after.mtimeMs) return null;
    return data;
  } catch {
    return null;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}

export function inspectPng(data: Buffer): PngHeader | null {
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 4096 || height > 4096) return null;
  const bitDepth = data[24]!;
  const colorType = data[25]!;
  const validDepths: Readonly<Record<number, readonly number[]>> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  const depths = validDepths[colorType];
  if (depths === undefined || !depths.includes(bitDepth)) return null;
  if (data[26] !== 0 || data[27] !== 0 || data[28]! > 1) return null;
  return { width, height };
}

/** V2 accepts complete, static PNGs, including those without sharp installed. */
export function inspectPackPng(data: Buffer): PngHeader | null {
  const header = inspectPng(data);
  if (header === null) return null;
  let hasImageData = false;
  let offset = 8;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > data.length) return null;
    if (crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return null;
    const type = data.toString("ascii", offset + 4, offset + 8);
    if ((type === "IHDR" && offset !== 8) || type === "acTL") return null;
    if (type === "IDAT" && length !== 0) hasImageData = true;
    if (type === "IEND") return hasImageData && length === 0 && end + 4 === data.length ? header : null;
    offset = end + 4;
  }
  return null;
}

async function readPngDataUri(
  directory: string,
  name: string,
  expectedWidth: number,
  expectedHeight: number,
): Promise<string | null> {
  if (!isSafeSourceName(name)) return null;
  const data = await readBoundedFile(path.join(directory, name), AVATAR_LIMITS.sourceBytes);
  if (data === null) return null;
  const header = inspectPng(data);
  if (header === null || header.width !== expectedWidth || header.height !== expectedHeight) return null;
  return bufferDataUri(data);
}

export function readDefaultSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 8 || value > 128) {
    return PORTRAIT_SIZE;
  }
  return value;
}

export function readFrameCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 2 || value > AVATAR_LIMITS.frames) return null;
  return value;
}

export function readFps(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 6;
  if (value < 1 || value > AVATAR_LIMITS.fps) return 6;
  return value;
}

async function loadAvatarEntry(
  directory: string,
  key: string,
  value: unknown,
  size: number,
): Promise<AvatarAsset | null> {
  if (!isRecord(value)) return null;
  const sourceName = value.src;
  if (typeof sourceName !== "string" || !isSafeSourceName(sourceName)) return null;
  const base = await readPngDataUri(directory, sourceName, size, size);
  if (base === null) return null;
  let dataChars = base.length;
  const sprites: Partial<Record<ActivityState, { src: string; frames: number; fps: number }>> = {};
  let mode: AvatarAsset["mode"] = "single";
  if (value.mode === "spritesheet" && isRecord(value.sprites)) {
    const rawSprites = value.sprites;
    for (const state of ACTIVITY_STATES) {
      const rawSprite = rawSprites[state];
      if (!isRecord(rawSprite)) continue;
      const spriteName = rawSprite.src;
      if (typeof spriteName !== "string" || !isSafeSourceName(spriteName)) continue;
      const frames = readFrameCount(rawSprite.frames);
      if (frames === null) continue;
      const sprite = await readPngDataUri(directory, spriteName, size * frames, size);
      if (sprite === null) continue;
      if (dataChars + sprite.length > AVATAR_LIMITS.perAvatarChars) continue;
      sprites[state] = { src: sprite, frames, fps: readFps(rawSprite.fps) };
      dataChars += sprite.length;
    }
    if (Object.keys(sprites).length > 0) mode = "spritesheet";
  }
  const label = sanitizeLabel(value.label, fallbackLabel(key));
  const accent = sanitizeAccent(value.accent, fallbackAccent(key));
  const asset: AvatarAsset = { label, accent, mode, src: base, size };
  if (mode === "spritesheet") asset.sprites = sprites;
  return asset;
}

async function loadAvatarDirectory(
  directory: string,
  avatars: Record<string, AvatarAsset>,
  origins: Map<string, string>,
  budget: AvatarBudget,
): Promise<void> {
  if (!(await isSafeDirectory(directory))) return;
  const parsed = await readAvatarJson(path.join(directory, "avatars.json"));
  if (!isRecord(parsed) || !isRecord(parsed.mapping)) return;
  const mapping = parsed.mapping;
  const size = readDefaultSize(parsed.defaultSize);
  const keys = Object.keys(mapping)
    .filter(isSafeAvatarKey)
    .sort()
    .slice(0, AVATAR_LIMITS.manifestEntries);
  for (const key of keys) {
    const asset = await loadAvatarEntry(directory, key, mapping[key], size);
    if (asset === null) continue;
    const chars = assetChars(asset);
    if (chars > AVATAR_LIMITS.perAvatarChars) continue;
    const previous = Object.hasOwn(avatars, key) ? avatars[key] : undefined;
    const previousChars = previous === undefined ? 0 : assetChars(previous);
    const nextChars = budget.chars - previousChars + chars;
    if (nextChars > AVATAR_LIMITS.aggregateChars) continue;
    avatars[key] = asset;
    origins.set(key, directory);
    budget.chars = nextChars;
  }
}

function safeHomeDirectory(): string | null {
  try {
    const home = homedir();
    return home.length > 0 ? home : null;
  } catch {
    return null;
  }
}

/** The home and workspace roots are trusted; descendants must be real directories. */
export function avatarScopeLocation(workspaceRoot: string, scope: AvatarConfigScope): { root: string; segments: string[] } | null {
  if (scope === "workspace") return { root: path.resolve(workspaceRoot), segments: [".agent-team"] };
  const home = safeHomeDirectory();
  return home === null ? null : { root: home, segments: [".gemini", "config", "agent-team"] };
}

async function directoryBelowHome(segments: readonly string[]): Promise<string | null> {
  const home = safeHomeDirectory();
  if (home === null || !(await isSafeDirectoryPath(home, segments))) return null;
  return path.join(home, ...segments);
}

export async function avatarScopeDirectory(workspaceRoot: string, scope: AvatarConfigScope): Promise<string | null> {
  const location = avatarScopeLocation(workspaceRoot, scope);
  if (!location || !(await isSafeDirectoryPath(location.root, location.segments))) return null;
  return path.join(location.root, ...location.segments);
}

export async function readAvatarJson(file: string): Promise<unknown> {
  const data = await readBoundedFile(file, AVATAR_LIMITS.manifestBytes);
  if (data === null) return null;
  try {
    return JSON.parse(data.toString("utf8").trimStart());
  } catch {
    return null;
  }
}

export function normalizeAvatarBindingKey(raw: string): string | null {
  const key = raw.trim().toLowerCase();
  return key.length <= AVATAR_PACK_LIMITS.bindingKeyChars && AVATAR_BINDING_KEY_PATTERN.test(key) ? key : null;
}

export function parseAvatarBindings(value: unknown): AvatarBindingSettings {
  const bindings: Record<string, string> = Object.create(null);
  if (!isRecord(value)) return { bindings };
  if (isRecord(value.bindings)) {
    for (const [rawKey, rawValue] of Object.entries(value.bindings).slice(0, AVATAR_PACK_LIMITS.bindings)) {
      if (typeof rawValue !== "string") continue;
      const key = normalizeAvatarBindingKey(rawKey);
      const avatar = rawValue.trim().toLowerCase();
      if (key !== null && isSafeAvatarKey(avatar)) bindings[key] = avatar;
    }
  }
  const id = value.activePackId;
  const activePackId = typeof id === "string" && AVATAR_PACK_ID_PATTERN.test(id) ? id : undefined;
  return activePackId === undefined ? { bindings } : { activePackId, bindings };
}

export async function readAvatarBindingScope(workspaceRoot: string, scope: AvatarConfigScope): Promise<AvatarBindingSettings> {
  const directory = await avatarScopeDirectory(workspaceRoot, scope);
  return parseAvatarBindings(directory === null ? null : await readAvatarJson(path.join(directory, BINDINGS_FILE_NAME)));
}

/** Explicit project bindings override matching global member or model bindings. */
export async function loadAvatarBindings(workspaceRoot: string): Promise<Record<string, string>> {
  const [global, workspace] = await Promise.all([
    readAvatarBindingScope(workspaceRoot, "global"),
    readAvatarBindingScope(workspaceRoot, "workspace"),
  ]);
  return Object.assign(Object.create(null), global.bindings, workspace.bindings);
}

/**
 * Loads the avatar map for one workspace.
 *
 * Built-in deterministic portraits are always present. Local overrides are
 * merged per key in priority order, from the lowest to the highest precedence:
 * built-in defaults, then the global ~/.gemini/config/agent-team/avatars
 * directory, then the workspace .agent-team/avatars directory.
 *
 * Because every layer is merged last-wins, a corrupt project entry can never
 * hide a global or built-in portrait: the next lower layer already painted the
 * key, and a malformed project manifest leaves that value untouched. Every
 * malformed file, unsafe path or oversized asset is skipped in favor of the
 * next lower priority value. The loader never performs network I/O and never
 * throws for bad local data.
 */
export async function loadAvatars(workspaceRoot: string): Promise<Record<string, AvatarAsset>> {
  const loaded = await loadAvatarLayers(workspaceRoot);
  const avatars: Record<string, AvatarAsset> = {};
  for (const [key, entry] of loaded.layers) avatars[key] = entry.asset;
  return avatars;
}

/** The merged layers of one workspace with the origin of every portrait. */
interface AvatarLayers {
  readonly layers: Map<string, LoadedAvatar>;
  readonly globalDirectory: string | null;
  readonly projectDirectory: string | null;
}

async function loadAvatarLayers(workspaceRoot: string): Promise<AvatarLayers> {
  const avatars = cloneAvatars(builtinAssets());
  const origins = new Map<string, string>();
  const budget: AvatarBudget = {
    chars: Object.values(avatars).reduce((total, asset) => total + assetChars(asset), 0),
  };
  let globalDirectory: string | null = null;
  let projectDirectory: string | null = null;
  // Lowest precedence first: built-in defaults are already in the map, the
  // global directory overrides them, and the project directory overrides both.
  // A later layer only replaces a key when its own PNG validates, so a corrupt
  // project entry leaves the global or built-in portrait in place.
  try {
    globalDirectory = await directoryBelowHome([".gemini", "config", "agent-team", "avatars"]);
    if (globalDirectory !== null) await loadAvatarDirectory(globalDirectory, avatars, origins, budget);
  } catch {
    // A broken global directory must not hide the project or built-ins.
  }
  try {
    const root = path.resolve(workspaceRoot);
    if (await isSafeDirectoryPath(root, [".agent-team", "avatars"])) {
      projectDirectory = path.join(root, ".agent-team", "avatars");
      await loadAvatarDirectory(projectDirectory, avatars, origins, budget);
    }
  } catch {
    // Local overrides are best effort; the built-in portraits always remain.
  }
  return { layers: originOf(avatars, origins), globalDirectory, projectDirectory };
}

function originOf(
  avatars: Record<string, AvatarAsset>,
  origins: Map<string, string>,
): Map<string, LoadedAvatar> {
  const layers = new Map<string, LoadedAvatar>();
  for (const [key, asset] of Object.entries(avatars)) {
    layers.set(key, { asset, layer: origins.get(key) ?? null });
  }
  return layers;
}

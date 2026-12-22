import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { isJsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import {
  ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS, AVATAR_RESERVED_PACK_IDS, DEFAULT_AVATAR_PACK_ID,
  VENDOR_AVATAR_PACK_ID,
  type ActivityState, type AvatarAsset, type AvatarAssetPage, type AvatarBindingRole, type AvatarConfigScope, type AvatarDisplayMode,
  type AvatarPackBindings, type AvatarPackScope, type AvatarPackSummary, type AvatarRendering,
} from "./contract.js";
import {
  AVATAR_LIMITS, avatarScopeDirectory, avatarScopeLocation, bufferDataUri, fallbackAccent, fallbackLabel,
  inspectPackPng, isSafeDirectory, isSafeSourceName, normalizeAvatarBindingKey,
  readAvatarJson, readBoundedFile, readDefaultSize, readFps, readFrameCount, sanitizeAccent,
  sanitizeLabel, type PngHeader,
} from "./avatars.js";

// The bundled packs are read-only and ship with the installation. `chibi-doll`
// stays the default; `community-vendor-logos` is the second built-in pack.
// Legacy `builtin`, `style1-bust` and `style2-chibi-doll` were removed in
// 0.4.0; their IDs stay reserved only.
const BUNDLED_PACKS: readonly string[] = [DEFAULT_AVATAR_PACK_ID, VENDOR_AVATAR_PACK_ID];
/** The default fallback pack for saved configs that reference a removed pack. */
export const DEFAULT_BUILTIN_PACK_ID = DEFAULT_AVATAR_PACK_ID;
/** Removed built-in pack IDs: never listed, importable, deletable or resolvable. */
export const LEGACY_REMOVED_PACK_IDS = ["builtin", "style1-bust", "style2-chibi-doll"] as const;
const ROLES = ["lead", "native", "external", "default"] as const;
const MAX_PACKS_PER_SCOPE = 64;
export const PACK_LABEL_CHARS = 128;

export interface AvatarPack {
  summary: AvatarPackSummary;
  directory: string | null;
  manifest: Record<string, unknown> | null;
}

export function isPackId(id: string): boolean {
  return AVATAR_PACK_ID_PATTERN.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
}

export function isWritablePackId(id: string): boolean {
  return isPackId(id) && !AVATAR_RESERVED_PACK_IDS.includes(id);
}

/** ZIP import and pack deletion must not replace the bundled pack identity. */
export function isManagedAvatarPackId(id: string): boolean {
  return id !== DEFAULT_BUILTIN_PACK_ID && isWritablePackId(id);
}

function unsafePackPath(): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", "An avatar pack directory or lock is unsafe.");
}

export function missingPackPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export async function assertSafePackDirectory(directory: string): Promise<void> {
  if (!(await isSafeDirectory(directory)) || await realpath(directory) !== directory) unsafePackPath();
}

/** Create only the scoped pack root, never the destination pack before locking. */
export async function writableAvatarPackRoot(workspaceRoot: string, scope: AvatarConfigScope, create: boolean): Promise<string | null> {
  if (scope !== "global" && scope !== "workspace") unsafePackPath();
  const location = avatarScopeLocation(workspaceRoot, scope);
  if (location === null) unsafePackPath();
  let directory = await realpath(location.root);
  await assertSafePackDirectory(directory);
  for (const segment of [...location.segments, "avatar-packs"]) {
    directory = join(directory, segment);
    if (create) {
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } else {
      const exists = await lstat(directory).catch((error: unknown) => {
        if (!missingPackPath(error)) throw error;
        return null;
      });
      if (exists === null) return null;
    }
    await assertSafePackDirectory(directory);
  }
  return directory;
}

/** All pack writers share a sibling lock: a wholesale directory replacement must not move the lock. */
export async function lockAvatarPack(root: string, id: string): Promise<() => Promise<void>> {
  if (!isWritablePackId(id)) unsafePackPath();
  await assertSafePackDirectory(root);
  const target = join(root, `.pack-${id}`);
  const lock = await lstat(`${target}.lock`).catch((error: unknown) => {
    if (!missingPackPath(error)) throw error;
    return null;
  });
  if (lock !== null && (!lock.isDirectory() || lock.isSymbolicLink())) unsafePackPath();
  const release = await lockfile.lock(target, {
    realpath: false, stale: 10_000, retries: { retries: 10, minTimeout: 20, maxTimeout: 200 },
  });
  try {
    await assertSafePackDirectory(root);
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  return release;
}

export function isPackManifest(value: unknown, id: string): value is Record<string, unknown> & { avatars: Record<string, unknown> } {
  return isJsonObject(value) && value.schemaVersion === 2 && value.id === id && isJsonObject(value.avatars);
}

async function packRoot(workspaceRoot: string, scope: AvatarPackScope): Promise<string | null> {
  if (scope === "builtin") {
    const assets = join(__dirname, "..", "assets");
    return await isSafeDirectory(assets) ? join(assets, "avatar-packs") : null;
  }
  const directory = await avatarScopeDirectory(workspaceRoot, scope);
  return directory === null ? null : join(directory, "avatar-packs");
}

async function readPack(root: string, id: string, scope: AvatarPackScope): Promise<AvatarPack | null> {
  const directory = join(root, id);
  if (!(await isSafeDirectory(directory))) return null;
  const manifest = await readAvatarJson(join(directory, "pack.json"));
  if (!isPackManifest(manifest, id)) return null;
  const name = sanitizeLabel(manifest.name, id, PACK_LABEL_CHARS);
  const author = sanitizeLabel(manifest.author, "", PACK_LABEL_CHARS);
  return { summary: { id, scope, name, ...(author ? { author } : {}) }, directory, manifest };
}

export async function findAvatarPack(workspaceRoot: string, id: string, scope: AvatarPackScope): Promise<AvatarPack | null> {
  if (!isPackId(id)) return null;
  // Builtin resolves only bundled packs; removed legacy IDs return null in every scope.
  if (scope === "builtin" ? !BUNDLED_PACKS.includes(id) : !isWritablePackId(id)) return null;
  const root = await packRoot(workspaceRoot, scope);
  if (root === null || !(await isSafeDirectory(root))) return null;
  return readPack(root, id, scope);
}

async function listScopedPacks(workspaceRoot: string, scope: "global" | "workspace"): Promise<AvatarPackSummary[]> {
  const root = await packRoot(workspaceRoot, scope);
  if (root === null || !(await isSafeDirectory(root))) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const ids = entries.filter((entry) => entry.isDirectory() && isWritablePackId(entry.name))
    .map((entry) => entry.name).sort().slice(0, MAX_PACKS_PER_SCOPE);
  const packs: AvatarPackSummary[] = [];
  for (const id of ids) {
    const pack = await readPack(root, id, scope);
    if (pack !== null) packs.push(pack.summary);
  }
  return packs;
}

export async function listAvatarPacks(workspaceRoot: string): Promise<AvatarPackSummary[]> {
  const [bundled, global, workspace] = await Promise.all([
    Promise.all(BUNDLED_PACKS.map((id) => findAvatarPack(workspaceRoot, id, "builtin"))),
    listScopedPacks(workspaceRoot, "global"),
    listScopedPacks(workspaceRoot, "workspace"),
  ]);
  // The builtin scope lists the bundled packs first; global and workspace follow.
  return [...bundled.flatMap((pack) => pack === null ? [] : [pack.summary]), ...global, ...workspace];
}

function isDisplayMode(value: unknown): value is AvatarDisplayMode {
  return value === "portrait" || value === "sprite";
}

function isRendering(value: unknown): value is AvatarRendering {
  return value === "smooth" || value === "pixelated";
}

export function fitsPng(header: PngHeader, limit: number): boolean {
  return header.width <= limit && header.height <= limit;
}

export function fitsSheet(header: PngHeader, frames: number): boolean {
  return header.height <= AVATAR_PACK_LIMITS.frameDimension && header.width === header.height * frames;
}

// Cache only validated image bytes, never manifest metadata, bindings or fallback assets.
// Bound the shared LRU by encoded size so different workspaces cannot grow it indefinitely.
const PACK_PNG_CACHE_CHARS = 4 * AVATAR_PACK_LIMITS.resultBytes;
const packPngCache = new Map<string, { header: PngHeader; src: string }>();
let packPngCacheChars = 0;

async function loadPackPng(directory: string, name: unknown, maxBytes: number, accepts: (header: PngHeader) => boolean): Promise<string | null> {
  if (typeof name !== "string" || !isSafeSourceName(name)) return null;
  const data = await readBoundedFile(join(directory, name), maxBytes);
  if (data === null) return null;
  // Read safely before looking up the digest, and check dimensions for this use
  // even on a hit (a valid portrait might not be a valid sheet).
  const digest = createHash("sha256").update(data).digest("hex");
  const cached = packPngCache.get(digest);
  if (cached !== undefined) {
    if (!accepts(cached.header)) return null;
    packPngCache.delete(digest);
    packPngCache.set(digest, cached);
    return cached.src;
  }
  const header = inspectPackPng(data);
  if (header === null || !accepts(header)) return null;
  const src = bufferDataUri(data);
  if (src.length <= PACK_PNG_CACHE_CHARS) {
    for (const [oldest, image] of packPngCache) {
      if (packPngCacheChars + src.length <= PACK_PNG_CACHE_CHARS) break;
      packPngCache.delete(oldest);
      packPngCacheChars -= image.src.length;
    }
    packPngCache.set(digest, { header, src });
    packPngCacheChars += src.length;
  }
  return src;
}

async function loadPackBase(pack: AvatarPack, key: string, value: Record<string, unknown>): Promise<AvatarAsset | null> {
  if (pack.directory === null || pack.manifest === null) return null;
  const manifest = pack.manifest;
  const src = await loadPackPng(pack.directory, value.src, AVATAR_PACK_LIMITS.pngBytes,
    (header) => fitsPng(header, AVATAR_PACK_LIMITS.dimension));
  if (src === null) return null;
  const displayMode = isDisplayMode(value.displayMode) ? value.displayMode
    : isDisplayMode(manifest.displayMode) ? manifest.displayMode : "portrait";
  const rendering = isRendering(value.rendering) ? value.rendering
    : isRendering(manifest.rendering) ? manifest.rendering : displayMode === "sprite" ? "smooth" : "pixelated";
  const asset: AvatarAsset = {
    label: sanitizeLabel(value.label, fallbackLabel(key), PACK_LABEL_CHARS),
    accent: sanitizeAccent(value.accent, fallbackAccent(key)),
    mode: "single", src, size: readDefaultSize(manifest.defaultSize), displayMode, rendering,
  };
  if (typeof value.portraitSrc === "string" && isSafeSourceName(value.portraitSrc)) asset.portraitSrc = value.portraitSrc;
  return asset;
}

function packEntries(pack: AvatarPack): Record<string, unknown> {
  const entries = pack.manifest?.avatars;
  return isJsonObject(entries) ? entries : Object.create(null);
}

function packKeys(entries: Record<string, unknown>): string[] {
  return Object.keys(entries).filter((key) => AVATAR_KEY_PATTERN.test(key)).sort().slice(0, AVATAR_LIMITS.manifestEntries);
}

async function loadPackSprite(directory: string, value: unknown): Promise<NonNullable<AvatarAsset["sprites"]>[ActivityState] | null> {
  if (!isJsonObject(value)) return null;
  const frames = readFrameCount(value.frames);
  if (frames === null) return null;
  const src = await loadPackPng(directory, value.src, AVATAR_PACK_LIMITS.pngBytes, (header) => fitsSheet(header, frames));
  return src === null ? null : { src, frames, fps: readFps(value.fps) };
}

export async function loadPackPortrait(pack: AvatarPack, key: string): Promise<string | null> {
  const entries = packEntries(pack);
  const entry = entries[key];
  if (pack.directory === null || !isJsonObject(entry) || !packKeys(entries).includes(key)) return null;
  const asset = await loadPackBase(pack, key, entry);
  return asset?.portraitSrc === undefined ? null : loadPackPng(pack.directory, asset.portraitSrc, AVATAR_PACK_LIMITS.originalBytes,
    (header) => fitsPng(header, AVATAR_PACK_LIMITS.originalDimension));
}

function bindingMap(value: unknown, normalize: (key: string) => string | null): Record<string, string> | undefined {
  if (!isJsonObject(value)) return undefined;
  const result: Record<string, string> = Object.create(null);
  for (const [rawKey, target] of Object.entries(value).slice(0, AVATAR_LIMITS.manifestEntries)) {
    const key = normalize(rawKey);
    if (key !== null && typeof target === "string" && AVATAR_KEY_PATTERN.test(target)) result[key] = target;
  }
  return Object.keys(result).length ? result : undefined;
}

function normalizePattern(raw: string): string | null {
  const key = raw.trim().toLowerCase().replace(/\*+/g, "*");
  if (key.length > AVATAR_PACK_LIMITS.bindingKeyChars || !/^[a-z0-9*][a-z0-9*.:_/-]*$/.test(key)) return null;
  return key.split("*").length <= 5 ? key : null;
}

export function readPackBindings(pack: AvatarPack): AvatarPackBindings | undefined {
  const raw = pack.manifest?.modelBindings;
  if (!isJsonObject(raw)) return undefined;
  const aliases = bindingMap(raw.aliases, normalizeAvatarBindingKey);
  const patterns = bindingMap(raw.patterns, normalizePattern);
  const roles: Partial<Record<AvatarBindingRole, string>> = {};
  if (isJsonObject(raw.roles)) {
    for (const role of ROLES) {
      const target = raw.roles[role];
      if (typeof target === "string" && AVATAR_KEY_PATTERN.test(target)) roles[role] = target;
    }
  }
  const result: AvatarPackBindings = {
    ...(aliases ? { aliases } : {}), ...(patterns ? { patterns } : {}), ...(Object.keys(roles).length ? { roles } : {}),
  };
  return Object.keys(result).length ? result : undefined;
}

interface AvatarCandidate {
  key: string;
  entry: Record<string, unknown> | undefined;
  packSprites: Partial<Record<ActivityState, unknown>> | undefined;
  fallback: AvatarAsset | undefined;
}

interface ResolvedBase {
  asset: AvatarAsset;
  fromPack: boolean;
}

async function resolveBase(pack: AvatarPack, { key, entry, fallback }: AvatarCandidate): Promise<ResolvedBase | null> {
  const local = entry === undefined ? null : await loadPackBase(pack, key, entry);
  if (local !== null) return { asset: local, fromPack: true };
  if (fallback === undefined) return null;
  const asset: AvatarAsset = { ...fallback, mode: "single" };
  delete asset.sprites;
  return { asset, fromPack: false };
}

/** Serve bases before state sheets. Sheet-only continuations repeat their complete base. */
export async function loadPackAssets(
  pack: AvatarPack,
  options: { fallback?: Record<string, AvatarAsset>; priority?: Iterable<string>; metadata?: object; cursor?: number } = {},
): Promise<AvatarAssetPage> {
  const cursor = options.cursor === undefined ? 0 : options.cursor;
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > AVATAR_PACK_LIMITS.pageCursorMax) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Avatar page cursor must be an integer from 0 to ${AVATAR_PACK_LIMITS.pageCursorMax}.`);
  }
  const fallback = options.fallback ?? {};
  const entries = packEntries(pack);
  const keys = new Set(packKeys(entries));
  const order: AvatarCandidate[] = [];
  // Keep the board-wide default on the first page. Explicit bindings order the remaining bases.
  for (const key of new Set(["default", ...(options.priority ?? []), ...keys, ...Object.keys(fallback)])) {
    if (!AVATAR_KEY_PATTERN.test(key)) continue;
    const raw = keys.has(key) ? entries[key] : undefined;
    const entry = isJsonObject(raw) ? raw : undefined;
    const fallbackAsset = Object.hasOwn(fallback, key) ? fallback[key] : undefined;
    if (entry === undefined && fallbackAsset === undefined) continue;
    const packSprites = entry?.mode === "spritesheet" && isJsonObject(entry.sprites) ? entry.sprites : undefined;
    order.push({ key, entry, packSprites, fallback: fallbackAsset });
  }

  const avatars: Record<string, AvatarAsset> = Object.create(null);
  const basesOnPage = new Map<string, ResolvedBase>();
  // Reserve space for an optional continuation in addition to all response metadata.
  let remaining = AVATAR_PACK_LIMITS.resultBytes - Buffer.byteLength(JSON.stringify({
    ...options.metadata, avatars, nextCursor: AVATAR_PACK_LIMITS.pageCursorMax,
  }));
  let lastKey: string | undefined;
  let lastBase: ResolvedBase | null = null;
  // Slot numbers are stable for unchanged configuration, whether or not a PNG validates.
  // At most 64 v2 + 2*64 legacy + 7 built-in keys, each with one base and nine possible sheets.
  const stateCount = ACTIVITY_STATES.length;
  const end = order.length * (1 + stateCount);
  for (let position = cursor; position < end; position++) {
    const offset = position - order.length;
    const candidate = order[offset < 0 ? position : Math.floor(offset / stateCount)]!;
    const { key, packSprites, fallback: fallbackAsset } = candidate;
    const state = offset < 0 ? undefined : ACTIVITY_STATES[offset % stateCount]!;
    if (state !== undefined && packSprites?.[state] === undefined && fallbackAsset?.sprites?.[state] === undefined) continue;

    let base = basesOnPage.get(key);
    if (base === undefined) {
      if (lastKey !== key) {
        lastKey = key;
        lastBase = await resolveBase(pack, candidate);
      }
      if (lastBase === null) continue;
      base = lastBase;
    }

    const sprite = state === undefined ? undefined : base.fromPack && pack.directory !== null
      ? await loadPackSprite(pack.directory, packSprites?.[state]) : fallbackAsset?.sprites?.[state];
    if (state !== undefined && !sprite) continue;

    const existing = avatars[key];
    let added = existing === undefined ? Buffer.byteLength(JSON.stringify(base.asset))
      + Buffer.byteLength(JSON.stringify(key)) + 1 + (basesOnPage.size > 0 ? 1 : 0) : 0;
    if (state !== undefined && sprite) {
      // Only count the new value, not base64 strings already admitted to this page.
      added += existing?.sprites === undefined
        ? Buffer.byteLength(',"sprites":{}') + "spritesheet".length - "single".length : 1;
      added += Buffer.byteLength(JSON.stringify(state)) + 1 + Buffer.byteLength(JSON.stringify(sprite));
    }
    if (added > remaining) {
      if (basesOnPage.size > 0) return { avatars, nextCursor: position };
      // A capped PNG pair plus capped metadata fits an empty page. Fail closed if limits change.
      continue;
    }
    const asset = existing ?? { ...base.asset };
    if (state !== undefined && sprite) {
      asset.mode = "spritesheet";
      (asset.sprites ??= {})[state] = sprite;
    }
    avatars[key] = asset;
    basesOnPage.set(key, base);
    remaining -= added;
  }
  return { avatars };
}

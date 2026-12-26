import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ConfigFiles, isJsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { uiI18n, type UiI18nDescriptor } from "./display-helpers.js";
import {
  ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_LIMITS, type ActivityState,
  type AvatarBindingSettings, type AvatarConfigScope, type AvatarDisplayMode,
  type AvatarPackAssets, type AvatarPackScope, type AvatarPackSummary, type AvatarPlane, type AvatarRendering, type AvatarSettings,
} from "./contract.js";
import {
  AVATAR_LIMITS, BINDINGS_FILE_NAME, generatedAvatarLabelI18n, inspectPackPng,
  loadAvatars, normalizeAvatarBindingKey, parseAvatarBindings,
  readAvatarBindingScope, readAvatarJson, readBoundedFile, readFrameCount, sanitizeLabel, type PngHeader,
} from "./avatars.js";
import {
  PACK_LABEL_CHARS, DEFAULT_BUILTIN_PACK_ID, assertSafePackDirectory, findAvatarPack, fitsPng, fitsSheet, isManagedAvatarPackId,
  isPackManifest, listAvatarPacks, loadPackAssets, loadPackPortrait, lockAvatarPack,
  missingPackPath, readPackBindings, writableAvatarPackRoot, type AvatarPack,
} from "./avatar-packs.js";

interface BindingSave {
  scope: AvatarConfigScope;
  active_pack_id: string | null;
  bindings: Record<string, string | null>;
}

interface SpriteUpload { png: string; frames: number; fps: number }

interface AvatarUpload {
  scope: AvatarConfigScope;
  pack_id: string;
  pack_name?: string;
  avatar_key: string;
  label: string;
  accent: string;
  display_mode: AvatarDisplayMode;
  rendering: AvatarRendering;
  png: string;
  pixelate?: boolean;
  sprites?: Partial<Record<ActivityState, SpriteUpload>>;
}

function invalid(message: string, key: string, params?: UiI18nDescriptor["params"]): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message, { message_i18n: uiI18n(key, params) });
}

function assertScope(scope: string): asserts scope is AvatarConfigScope {
  if (scope !== "global" && scope !== "workspace") invalid("Choose a writable avatar settings scope.", "backend.avatarSettings.error.writableScope");
}

async function findPackForScope(workspaceRoot: string, id: string, scope: AvatarConfigScope): Promise<AvatarPack | null> {
  if (scope === "workspace") {
    const local = await findAvatarPack(workspaceRoot, id, "workspace");
    if (local !== null) return local;
  }
  return (await findAvatarPack(workspaceRoot, id, "global")) ?? findAvatarPack(workspaceRoot, id, "builtin");
}

/** A bundled pack that is missing on disk must not crash the panel. */
// Keep the shipped pack manifests identical to the original artwork archives.
const BUILTIN_PACK_NAME_KEYS: Readonly<Record<string, string>> = {
  "chibi-doll": "backend.avatarPack.chibi-doll.name",
  "community-vendor-logos": "backend.avatarPack.community-vendor-logos.name",
};
const BUILTIN_SLOT_LABEL_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "chibi-doll": {
    claude: "backend.avatarSlot.chibi-doll.claude",
    gemini: "backend.avatarSlot.chibi-doll.gemini",
    openai: "backend.avatarSlot.chibi-doll.openai",
    grok: "backend.avatarSlot.chibi-doll.grok",
    llama: "backend.avatarSlot.chibi-doll.llama",
    zai: "backend.avatarSlot.chibi-doll.zai",
    qwen: "backend.avatarSlot.chibi-doll.qwen",
    minimax: "backend.avatarSlot.chibi-doll.minimax",
    deepseek: "backend.avatarSlot.chibi-doll.deepseek",
    kimi: "backend.avatarSlot.chibi-doll.kimi",
    hunyuan: "backend.avatarSlot.chibi-doll.hunyuan",
  },
  "community-vendor-logos": {
    claude: "backend.avatarSlot.community-vendor-logos.claude",
    gemini: "backend.avatarSlot.community-vendor-logos.gemini",
    openai: "backend.avatarSlot.community-vendor-logos.openai",
    grok: "backend.avatarSlot.community-vendor-logos.grok",
    llama: "backend.avatarSlot.community-vendor-logos.llama",
    zai: "backend.avatarSlot.community-vendor-logos.zai",
    qwen: "backend.avatarSlot.community-vendor-logos.qwen",
    minimax: "backend.avatarSlot.community-vendor-logos.minimax",
    deepseek: "backend.avatarSlot.community-vendor-logos.deepseek",
    kimi: "backend.avatarSlot.community-vendor-logos.kimi",
    hunyuan: "backend.avatarSlot.community-vendor-logos.hunyuan",
  },
};

type LocalizedAvatarPackSummary = AvatarPackSummary & { name_i18n?: UiI18nDescriptor };
interface AvatarLabelMetadata {
  avatar_label_i18n?: Readonly<Record<string, UiI18nDescriptor>>;
}

async function loadAvatarPage<T extends object>(
  pack: AvatarPack,
  metadata: T,
  options: Omit<NonNullable<Parameters<typeof loadPackAssets>[1]>, "metadata">,
): Promise<T & AvatarPackAssets & AvatarLabelMetadata> {
  const keys = Object.hasOwn(BUILTIN_SLOT_LABEL_KEYS, pack.summary.id) ? BUILTIN_SLOT_LABEL_KEYS[pack.summary.id] : undefined;
  if (pack.summary.scope !== "builtin" || keys === undefined) {
    return { ...metadata, ...await loadPackAssets(pack, { ...options, metadata }) };
  }
  const manifestEntries = pack.manifest?.avatars;
  const expected = new Map<string, string>();
  const descriptors: Record<string, UiI18nDescriptor> = Object.create(null);
  for (const [slot, key] of Object.entries(keys)) {
    const entry = isJsonObject(manifestEntries) ? manifestEntries[slot] : undefined;
    if (!isJsonObject(entry) || typeof entry.label !== "string") continue;
    expected.set(slot, entry.label);
    descriptors[slot] = uiI18n(key);
  }
  for (const [slot, asset] of Object.entries(options.fallback ?? {})) {
    if (Object.hasOwn(descriptors, slot)) continue;
    const descriptor = generatedAvatarLabelI18n(slot, asset.label);
    if (descriptor === undefined) continue;
    expected.set(slot, asset.label);
    descriptors[slot] = descriptor;
  }
  // Reserve space for all descriptors before pagination, then send only the
  // ones whose legacy label matches the corresponding asset on this page.
  const page = await loadPackAssets(pack, { ...options, metadata: { ...metadata, avatar_label_i18n: descriptors } });
  const visible: Record<string, UiI18nDescriptor> = Object.create(null);
  for (const [slot, asset] of Object.entries(page.avatars)) {
    const descriptor = descriptors[slot];
    if (descriptor !== undefined && asset.label === expected.get(slot)) visible[slot] = descriptor;
  }
  return { ...metadata, ...page, ...(Object.keys(visible).length ? { avatar_label_i18n: visible } : {}) };
}

function syntheticDefaultPack(): AvatarPack {
  return {
    summary: { id: DEFAULT_BUILTIN_PACK_ID, name: "Q 版模型娘（默认）", scope: "builtin" },
    directory: null, manifest: null,
  };
}

/** Stale `activePackId` values (removed packs, deleted custom packs) fall back to the bundled pack. */
async function defaultBuiltinPack(workspaceRoot: string): Promise<AvatarPack> {
  return await findAvatarPack(workspaceRoot, DEFAULT_BUILTIN_PACK_ID, "builtin") ?? syntheticDefaultPack();
}

async function getAvatarContext(workspaceRoot: string): Promise<{
  workspace: AvatarBindingSettings; global: AvatarBindingSettings; activePack: AvatarPack;
}> {
  const [workspace, global] = await Promise.all([
    readAvatarBindingScope(workspaceRoot, "workspace"), readAvatarBindingScope(workspaceRoot, "global"),
  ]);
  const selected = workspace.activePackId === undefined ? null
    : await findPackForScope(workspaceRoot, workspace.activePackId, "workspace");
  const inherited = selected !== null || global.activePackId === undefined ? null
    : await findPackForScope(workspaceRoot, global.activePackId, "global");
  const activePack = selected ?? inherited ?? (await defaultBuiltinPack(workspaceRoot));
  return { workspace, global, activePack };
}

export async function getAvatarPlane(workspaceRoot: string, cursor = 0): Promise<AvatarPlane & AvatarLabelMetadata> {
  const [{ workspace, global, activePack }, fallback] = await Promise.all([getAvatarContext(workspaceRoot), loadAvatars(workspaceRoot)]);
  const bindings: Record<string, string> = Object.assign(Object.create(null), global.bindings, workspace.bindings);
  const packBindings = readPackBindings(activePack);
  const metadata = { activePackId: activePack.summary.id, bindings, ...(packBindings ? { packBindings } : {}) };
  const inheritedBindings = Object.entries(global.bindings).filter(([key]) => !Object.hasOwn(workspace.bindings, key));
  const priority = [
    ...Object.values(workspace.bindings), ...inheritedBindings.map(([, target]) => target),
    ...Object.values(packBindings?.aliases ?? {}), ...Object.values(packBindings?.roles ?? {}), ...Object.values(packBindings?.patterns ?? {}),
  ];
  return loadAvatarPage(activePack, metadata, { fallback, priority, cursor });
}

interface PixelationImage {
  ensureAlpha(): this;
  resize(width: number, height: number, options: {
    fit: "contain"; kernel: "nearest"; position: "south" | "centre";
    background: { r: number; g: number; b: number; alpha: number };
  }): this;
  png(options: { palette: boolean; colours: number; dither: number; compressionLevel: number }): this;
  toBuffer(): Promise<Buffer>;
}

type PixelationSharp = (input: Buffer, options: { limitInputPixels: number }) => PixelationImage;
let optionalSharp: PixelationSharp | null | undefined;

function getSharp(): PixelationSharp | null {
  if (optionalSharp !== undefined) return optionalSharp;
  try {
    // Keep the optional native dependency outside the standalone MCP bundle.
    const sharp: unknown = createRequire(__filename)("sharp");
    optionalSharp = typeof sharp === "function" ? sharp as PixelationSharp : null;
  } catch {
    optionalSharp = null;
  }
  return optionalSharp;
}

export async function getAvatarSettings(workspaceRoot: string): Promise<Omit<AvatarSettings, "models" | "packs"> & { packs: LocalizedAvatarPackSummary[] }> {
  const [{ workspace, global, activePack }, packs] = await Promise.all([getAvatarContext(workspaceRoot), listAvatarPacks(workspaceRoot)]);
  const { id, scope } = activePack.summary;
  if (!packs.some((pack) => pack.id === id && pack.scope === scope)) packs.push(activePack.summary);
  const localized = packs.map((pack): LocalizedAvatarPackSummary => {
    const key = pack.scope === "builtin" && Object.hasOwn(BUILTIN_PACK_NAME_KEYS, pack.id)
      ? BUILTIN_PACK_NAME_KEYS[pack.id] : undefined;
    return key === undefined ? pack : { ...pack, name_i18n: uiI18n(key) };
  });
  return { packs: localized, workspace, global, effectivePackId: id, pixelationAvailable: getSharp() !== null };
}

export async function getAvatarPack(
  workspaceRoot: string, packId: string, packScope?: AvatarPackScope, cursor = 0,
): Promise<AvatarPackAssets & AvatarLabelMetadata> {
  const pack = packScope === undefined ? await findPackForScope(workspaceRoot, packId, "workspace")
    : await findAvatarPack(workspaceRoot, packId, packScope);
  if (pack === null) invalid("The requested avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingPack");
  const packBindings = readPackBindings(pack);
  const metadata = packBindings ? { packBindings } : {};
  const fallback = pack.directory === null ? await loadAvatars(workspaceRoot) : undefined;
  return loadAvatarPage(pack, metadata, { fallback, cursor });
}

export async function getAvatarPortrait(workspaceRoot: string, avatarKey: string, packId: string): Promise<{ src: string | null }> {
  const { activePack } = await getAvatarContext(workspaceRoot);
  if (activePack.summary.id !== packId || !AVATAR_KEY_PATTERN.test(avatarKey)) return { src: null };
  return { src: await loadPackPortrait(activePack, avatarKey) };
}

export async function saveAvatarBindings(workspaceRoot: string, args: BindingSave): Promise<void> {
  assertScope(args.scope);
  const packId = args.active_pack_id;
  const selected = packId === null ? null : await findPackForScope(workspaceRoot, packId, args.scope);
  if (packId !== null && selected === null) invalid("The selected avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingSelection");
  const patch = Object.entries(args.bindings);
  if (patch.length > AVATAR_PACK_LIMITS.bindingPatchEntries) invalid("Too many changes in one avatar binding edit.", "backend.avatarSettings.error.patchLimit");
  const changes = new Map<string, string | null>();
  for (const [rawKey, value] of patch) {
    const key = normalizeAvatarBindingKey(rawKey);
    if (key === null || (value !== null && !AVATAR_KEY_PATTERN.test(value))) invalid("Invalid avatar binding key or target.", "backend.avatarSettings.error.bindingTarget");
    if (changes.has(key)) invalid("Multiple changes target the same avatar binding.", "backend.avatarSettings.error.duplicateBinding");
    changes.set(key, value);
  }

  let files: ConfigFiles;
  try {
    files = new ConfigFiles(args.scope, workspaceRoot);
  } catch {
    return invalid("Unable to open this avatar settings scope safely.", "backend.avatarSettings.error.openScope");
  }
  let release: (() => Promise<void>) | undefined;
  try {
    // A pack resolved explicitly in this scope must still exist when we save it.
    // Do not turn a racing deletion into a new preference for an inherited same-ID pack.
    if (packId !== null && selected?.summary.scope === args.scope && isManagedAvatarPackId(packId)) {
      const root = await writableAvatarPackRoot(workspaceRoot, args.scope, false);
      if (root === null) invalid("The selected avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingSelection");
      release = await lockAvatarPack(root, packId);
      if (await findAvatarPack(workspaceRoot, packId, args.scope) === null) {
        invalid("The selected avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingSelection");
      }
    }
    await files.update(BINDINGS_FILE_NAME, (current) => {
      const { bindings } = parseAvatarBindings(current);
      for (const [key, target] of changes) {
        if (target === null) delete bindings[key];
        else bindings[key] = target;
      }
      if (Object.keys(bindings).length > AVATAR_PACK_LIMITS.bindings) invalid("This scope has too many avatar bindings.", "backend.avatarSettings.error.bindingsLimit");
      const updated: Record<string, unknown> = { ...current, bindings };
      if (packId === null) delete updated.activePackId;
      else updated.activePackId = packId;
      avatarJsonBody(updated);
      return updated;
    });
  } catch (error) {
    if (error instanceof TeamError) throw error;
    invalid("Unable to save these avatar bindings safely.", "backend.avatarSettings.error.saveBindings");
  } finally {
    if (release !== undefined) await release().catch(() => undefined);
  }
}

/** Pack writers take the pack lock before the scoped configuration lock. */
export async function updateAvatarPackSelection(
  workspaceRoot: string, scope: AvatarConfigScope, packId: string, activate: boolean,
): Promise<void> {
  // The transactional no-op must be decided inside ConfigFiles.update, not with a stale pre-read.
  const unchanged = new TeamError("TEAM_INVALID_ARGUMENT", "The active avatar pack is unchanged.");
  try {
    await new ConfigFiles(scope, workspaceRoot).update(BINDINGS_FILE_NAME, (current) => {
      if ((current.activePackId === packId) === activate) throw unchanged;
      const updated = { ...current };
      if (activate) updated.activePackId = packId;
      else delete updated.activePackId;
      avatarJsonBody(updated);
      return updated;
    });
  } catch (error) {
    if (error !== unchanged) throw error;
  }
}

export function avatarJsonBody(value: Record<string, unknown>): string {
  const data = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(data) > AVATAR_LIMITS.manifestBytes) invalid("The avatar configuration is too large.", "backend.avatarSettings.error.manifestSize");
  return data;
}

export function decodeUpload(value: string, label: string): { data: Buffer; header: PngHeader } {
  if (typeof value !== "string" || value.length === 0 || value.length > AVATAR_PACK_LIMITS.pngBase64Chars ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) invalid(`${label} must be a base64 PNG of at most 128 KiB.`, "backend.avatarSettings.error.base64Png", { label });
  const data = Buffer.from(value, "base64");
  if (data.length > AVATAR_PACK_LIMITS.pngBytes || data.toString("base64") !== value) {
    invalid(`${label} must be a base64 PNG of at most 128 KiB.`, "backend.avatarSettings.error.base64Png", { label });
  }
  const header = inspectPackPng(data);
  if (header === null) invalid(`${label} is not a complete static PNG.`, "backend.avatarSettings.error.staticPng", { label });
  return { data, header };
}

async function toPixelArt(input: Buffer, displayMode: AvatarDisplayMode): Promise<Buffer> {
  const sharp = getSharp();
  if (sharp === null) invalid("Optional PNG pixelation is unavailable.", "backend.avatarSettings.error.pixelationUnavailable");
  try {
    return await sharp(input, { limitInputPixels: AVATAR_PACK_LIMITS.originalDimension ** 2 })
      .ensureAlpha()
      .resize(AVATAR_LIMITS.size, AVATAR_LIMITS.size, {
        fit: "contain", kernel: "nearest", position: displayMode === "sprite" ? "south" : "centre",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .png({ palette: true, colours: 64, dither: 0, compressionLevel: 9 })
      .toBuffer();
  } catch {
    return invalid("The PNG could not be decoded for pixelation.", "backend.avatarSettings.error.pixelationDecode");
  }
}

async function prepareUpload(args: AvatarUpload): Promise<{ images: Map<string, Buffer>; entry: Record<string, unknown> }> {
  const label = sanitizeLabel(args.label, "", PACK_LABEL_CHARS);
  if (!label || !/^#[0-9a-f]{6}$/i.test(args.accent)) invalid("Provide an avatar label and a six-digit hex accent color.", "backend.avatarSettings.error.labelAccent");
  if ((args.display_mode !== "portrait" && args.display_mode !== "sprite") ||
      (args.rendering !== "smooth" && args.rendering !== "pixelated")) invalid("Invalid avatar display mode or rendering.", "backend.avatarSettings.error.displayRendering");
  const main = decodeUpload(args.png, "The avatar image");
  const maxEdge = args.pixelate ? AVATAR_PACK_LIMITS.originalDimension : AVATAR_PACK_LIMITS.dimension;
  if (!fitsPng(main.header, maxEdge)) invalid(`Avatar PNG edges must be at most ${maxEdge} px.`, "backend.avatarSettings.error.pngEdges", { maxEdge });

  const images = new Map<string, Buffer>();
  const addImage = (data: Buffer): string => {
    const name = `image-${createHash("sha256").update(data).digest("hex")}.png`;
    images.set(name, data);
    return name;
  };
  const sprites: Partial<Record<ActivityState, { src: string; frames: number; fps: number }>> = {};
  let uploadBytes = main.data.length;
  for (const [state, raw] of Object.entries(args.sprites ?? {})) {
    if (!ACTIVITY_STATES.some((known) => known === state) || !isJsonObject(raw)) invalid("Invalid avatar activity state.", "backend.avatarSettings.error.activityState");
    const frames = readFrameCount(raw.frames);
    const fps = raw.fps;
    if (frames === null || typeof fps !== "number" || !Number.isFinite(fps) || fps < 1 || fps > AVATAR_LIMITS.fps) {
      invalid("State sheets need 2–16 frames and a speed of 1–30 fps.", "backend.avatarSettings.error.frameSpeed");
    }
    const { data, header } = decodeUpload(raw.png, `The ${state} state sheet`);
    if (!fitsSheet(header, frames)) invalid("State sheets must have horizontal square frames no larger than 256 px.", "backend.avatarSettings.error.sheetDimensions");
    uploadBytes += data.length;
    if (uploadBytes > AVATAR_PACK_LIMITS.uploadBytes) invalid("The avatar and all its state sheets may total at most 352 KiB.", "backend.avatarSettings.error.totalSize");
    sprites[state as ActivityState] = { src: addImage(data), frames, fps };
  }

  const src = addImage(args.pixelate ? await toPixelArt(main.data, args.display_mode) : main.data);
  const hasStates = Object.keys(sprites).length > 0;
  const entry = {
    label, accent: args.accent.toLowerCase(), mode: hasStates ? "spritesheet" : "single",
    displayMode: args.display_mode, rendering: args.rendering, src,
    ...(hasStates ? { sprites } : {}), ...(args.pixelate ? { portraitSrc: addImage(main.data) } : {}),
  };
  return { images, entry };
}

export async function writeNewAvatarFile(target: string, data: string | Buffer, staging?: Set<string>): Promise<void> {
  const file = await open(target, "wx", 0o600);
  staging?.add(target);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function deleteAvatarPack(
  workspaceRoot: string, args: { scope: AvatarConfigScope; pack_id: string }, signal?: AbortSignal,
): Promise<{ ok: true; pack_id: string }> {
  assertScope(args.scope);
  if (!isManagedAvatarPackId(args.pack_id)) invalid("Choose a deletable avatar pack ID.", "backend.avatarSettings.error.deleteId");
  let release: (() => Promise<void>) | undefined;
  try {
    const root = await writableAvatarPackRoot(workspaceRoot, args.scope, false);
    if (root === null) invalid("The requested avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingPack");
    release = await lockAvatarPack(root, args.pack_id);
    const directory = join(root, args.pack_id);
    await assertSafePackDirectory(directory);
    if (!isPackManifest(await readAvatarJson(join(directory, "pack.json")), args.pack_id)) {
      invalid("The requested avatar pack is unavailable in this scope.", "backend.avatarSettings.error.missingPack");
    }
    const trash = join(root, `.trash-${randomBytes(16).toString("hex")}`);
    await assertSafePackDirectory(directory);
    if (signal?.aborted) invalid("The request was cancelled.", "backend.avatarSettings.error.cancelled");
    await rename(directory, trash);
    try {
      await updateAvatarPackSelection(workspaceRoot, args.scope, args.pack_id, false);
    } catch (error) {
      try {
        await assertSafePackDirectory(trash);
        await rename(trash, directory);
      } catch {
        throw new TeamError("TEAM_STATE_CORRUPT", "Unable to restore the avatar pack after a failed deletion.");
      }
      throw error;
    }
    // The transaction is committed. A cleanup failure must not tell the app that deletion failed.
    await assertSafePackDirectory(trash).then(() => rm(trash, { recursive: true, force: true })).catch(() => undefined);
    return { ok: true, pack_id: args.pack_id };
  } catch (error) {
    if (error instanceof TeamError) throw error;
    return invalid("Unable to delete this avatar pack safely.", "backend.avatarSettings.error.deleteSafely");
  } finally {
    if (release !== undefined) await release().catch(() => undefined);
  }
}

export async function uploadAvatar(workspaceRoot: string, args: AvatarUpload): Promise<void> {
  assertScope(args.scope);
  if (typeof args.pack_id !== "string" || typeof args.avatar_key !== "string"
    || !isManagedAvatarPackId(args.pack_id) || !AVATAR_KEY_PATTERN.test(args.avatar_key)) {
    invalid("Choose a writable pack ID and a valid avatar key.", "backend.avatarSettings.error.writeId");
  }
  const { images, entry } = await prepareUpload(args);
  const staging = new Set<string>();
  let release: (() => Promise<void>) | undefined;
  try {
    const root = await writableAvatarPackRoot(workspaceRoot, args.scope, true);
    if (root === null) invalid("The avatar pack location is unavailable.", "backend.avatarSettings.error.packLocation");
    release = await lockAvatarPack(root, args.pack_id);
    const directory = join(root, args.pack_id);
    await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
    });
    await assertSafePackDirectory(directory);
    const target = join(directory, "pack.json");
    const existing = await lstat(target).catch((error: unknown) => {
      if (!missingPackPath(error)) throw error;
      return null;
    });
    const current = existing === null ? {
      schemaVersion: 2, id: args.pack_id, name: sanitizeLabel(args.pack_name, args.pack_id, PACK_LABEL_CHARS),
      defaultSize: AVATAR_LIMITS.size, avatars: {},
    } : await readAvatarJson(target);
    if (!isPackManifest(current, args.pack_id)) invalid("The existing avatar pack manifest is invalid or unsafe.", "backend.avatarSettings.error.unsafeManifest");
    const avatars = { ...current.avatars, [args.avatar_key]: entry };
    if (Object.keys(avatars).length > AVATAR_LIMITS.manifestEntries) invalid("An avatar pack can hold at most 64 avatars.", "backend.avatarSettings.error.avatarLimit");
    const manifest = avatarJsonBody({ ...current, avatars });

    // Immutable image paths keep the previous manifest readable until this commit.
    // Stage every file first so an interrupted write cannot poison a retry.
    for (const [name, data] of images) {
      const imagePath = join(directory, name);
      const existingImage = await lstat(imagePath).catch((error: unknown) => {
        if (!missingPackPath(error)) throw error;
        return null;
      });
      if (existingImage !== null) {
        const stored = await readBoundedFile(imagePath, AVATAR_PACK_LIMITS.pngBytes);
        if (!stored?.equals(data)) invalid("An existing avatar image path is unsafe.", "backend.avatarSettings.error.unsafeImage");
        continue;
      }
      const temporaryImage = `${imagePath}.tmp-${randomBytes(12).toString("hex")}`;
      await writeNewAvatarFile(temporaryImage, data, staging);
      await rename(temporaryImage, imagePath);
      staging.delete(temporaryImage);
      staging.add(imagePath);
    }
    const temporary = `${target}.tmp-${randomBytes(12).toString("hex")}`;
    await writeNewAvatarFile(temporary, manifest, staging);
    await assertSafePackDirectory(directory);
    await rename(temporary, target);
    staging.clear();
  } catch (error) {
    if (error instanceof TeamError) throw error;
    invalid("Unable to save this avatar pack safely.", "backend.avatarSettings.error.saveSafely");
  } finally {
    for (const target of staging) await unlink(target).catch(() => undefined);
    if (release !== undefined) await release().catch(() => undefined);
  }
}

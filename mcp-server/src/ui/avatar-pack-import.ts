import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, rmdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { isJsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_LIMITS, type AvatarConfigScope } from "./contract.js";
import {
  AVATAR_LIMITS, inspectPackPng, isSafeSourceName, readAvatarJson, readBoundedFile, readDefaultSize, readFrameCount,
  sanitizeAccent, sanitizeLabel, type PngHeader,
} from "./avatars.js";
import {
  PACK_LABEL_CHARS, fitsPng, fitsSheet, isManagedAvatarPackId, isPackManifest,
  lockAvatarPack, missingPackPath, readPackBindings, writableAvatarPackRoot,
} from "./avatar-packs.js";
import { avatarJsonBody, decodeUpload, updateAvatarPackSelection, writeNewAvatarFile } from "./avatar-settings.js";

const STAGING_TTL_MS = 15 * 60_000;
const STAGING_NAME = /^[.]staging-[a-f0-9]{32}$/u;
const MAX_IMPORTS = 8;
const MAX_PENDING_OPERATIONS = 4;
const MAX_FILES = 127; // One more archive entry is reserved for pack.json.
const MAX_BYTES = 4 * 1024 * 1024;

interface ImportScope { view_token: string; scope: AvatarConfigScope }
interface ImportHandle extends ImportScope { import_id: string }
interface ImportFile { name: string; png: string }
interface ImageUses { static: boolean; frames: Set<number> }
interface ImportSession {
  readonly owner: ImportScope;
  readonly workspace: string;
  readonly root: string;
  readonly rootStat: Stats;
  readonly stage: string;
  readonly stageStat: Stats;
  readonly packId: string;
  readonly overwrite: boolean;
  readonly expected: Map<string, ImageUses>;
  readonly manifest: string;
  readonly received: Map<string, string>;
  bytes: number;
  expiresAt: number;
  pending: number;
  tail: Promise<void>;
  finished: boolean;
}

const sessions = new Map<string, ImportSession>();
let starting = 0;

function invalid(message: string): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message);
}

function conflict(): never {
  throw new TeamError("TEAM_CONFLICT", "An avatar pack with the same ID already exists in this scope.");
}

function unauthorized(): never {
  throw new TeamError("TEAM_UNAUTHORIZED", "This avatar pack import belongs to another view or scope.");
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) invalid("The request was cancelled.");
}

function displayFields(value: Record<string, unknown>): Record<string, string> {
  return {
    ...(value.displayMode === "sprite" || value.displayMode === "portrait" ? { displayMode: value.displayMode } : {}),
    ...(value.rendering === "smooth" || value.rendering === "pixelated" ? { rendering: value.rendering } : {}),
  };
}

function prepareManifest(scope: AvatarConfigScope, raw: unknown) {
  if (!isJsonObject(raw) || typeof raw.id !== "string" || !isManagedAvatarPackId(raw.id) || !isPackManifest(raw, raw.id)) {
    invalid("Provide a v2 manifest with a writable avatar pack ID.");
  }
  if (Buffer.byteLength(JSON.stringify(raw)) > AVATAR_LIMITS.manifestBytes) invalid("The avatar manifest exceeds 128 KiB.");
  const avatarEntries = Object.entries(raw.avatars);
  if (avatarEntries.length === 0 || avatarEntries.length > AVATAR_LIMITS.manifestEntries) {
    invalid("An imported avatar pack must contain 1–64 avatars.");
  }
  const expected = new Map<string, ImageUses>();
  const caselessNames = new Set<string>();
  const reference = (value: unknown, frames?: number): string => {
    if (typeof value !== "string" || !isSafeSourceName(value)) invalid("The avatar manifest contains an unsafe PNG filename.");
    let uses = expected.get(value);
    if (uses === undefined) {
      const lower = value.toLowerCase();
      if (caselessNames.has(lower)) invalid("PNG filenames in the manifest differ only by case.");
      if (expected.size >= MAX_FILES) invalid("The avatar manifest references too many PNG files.");
      caselessNames.add(lower);
      uses = { static: false, frames: new Set<number>() };
      expected.set(value, uses);
    }
    if (frames === undefined) uses.static = true;
    else uses.frames.add(frames);
    return value;
  };

  const avatars: Record<string, unknown> = Object.create(null);
  for (const [key, avatar] of avatarEntries) {
    if (!AVATAR_KEY_PATTERN.test(key) || !isJsonObject(avatar)) invalid("The avatar manifest contains an invalid avatar entry.");
    const src = reference(avatar.src);
    const portraitSrc = avatar.portraitSrc === undefined ? undefined : reference(avatar.portraitSrc);
    const sprites: Record<string, { src: string; frames: number; fps: number }> = Object.create(null);
    if (avatar.sprites !== undefined) {
      if (!isJsonObject(avatar.sprites)) invalid("The avatar manifest contains an invalid sprite map.");
      for (const [state, sprite] of Object.entries(avatar.sprites)) {
        if (!ACTIVITY_STATES.some((known) => known === state) || !isJsonObject(sprite)) invalid("Invalid avatar activity state.");
        const frames = readFrameCount(sprite.frames);
        const fps = sprite.fps === undefined ? 6 : sprite.fps;
        if (frames === null || typeof fps !== "number" || !Number.isFinite(fps) || fps < 1 || fps > AVATAR_LIMITS.fps) {
          invalid("State sheets need 2–16 frames and a speed of 1–30 fps.");
        }
        sprites[state] = { src: reference(sprite.src, frames), frames, fps };
      }
    }
    const label = sanitizeLabel(avatar.label, "", PACK_LABEL_CHARS);
    const accent = sanitizeAccent(avatar.accent, "");
    const sheets = Object.keys(sprites).length !== 0;
    avatars[key] = {
      src, mode: sheets ? "spritesheet" : "single", ...displayFields(avatar),
      ...(label ? { label } : {}), ...(accent ? { accent } : {}),
      ...(portraitSrc === undefined ? {} : { portraitSrc }), ...(sheets ? { sprites } : {}),
    };
  }

  const id = raw.id;
  const name = sanitizeLabel(raw.name, id, PACK_LABEL_CHARS);
  const author = sanitizeLabel(raw.author, "", PACK_LABEL_CHARS);
  const description = sanitizeLabel(raw.description, "", 1024);
  const version = typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : sanitizeLabel(raw.version, "", 64);
  const modelBindings = readPackBindings({ summary: { id, name, scope }, directory: null, manifest: raw });
  if (raw.modelBindings !== undefined) {
    if (!isJsonObject(raw.modelBindings)) invalid("The avatar manifest contains invalid model bindings.");
    for (const kind of ["aliases", "patterns", "roles"] as const) {
      const map = raw.modelBindings[kind];
      if (map === undefined) continue;
      if (!isJsonObject(map)) invalid("The avatar manifest contains invalid model bindings.");
      const targets = Object.values(map);
      if (targets.some((target) => typeof target !== "string" || !Object.hasOwn(avatars, target))) {
        invalid("Model bindings must reference an avatar in the imported pack.");
      }
      // The loader omits invalid keys, excess entries, and collisions in normalized keys.
      if (targets.length !== Object.keys(modelBindings?.[kind] ?? {}).length) {
        invalid("The avatar manifest contains invalid, duplicate, or excessive model bindings.");
      }
    }
  }
  const manifest = avatarJsonBody({
    schemaVersion: 2, id, name, ...displayFields(raw), avatars,
    ...(version === "" ? {} : { version }), ...(author ? { author } : {}), ...(description ? { description } : {}),
    ...(raw.defaultSize === undefined ? {} : { defaultSize: readDefaultSize(raw.defaultSize) }),
    ...(modelBindings ? { modelBindings } : {}),
  });
  return { id, expected, manifest };
}

async function directoryStat(directory: string): Promise<Stats> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) {
    invalid("The avatar import directory is unsafe.");
  }
  return info;
}

async function assertSameDirectory(directory: string, expected: Stats): Promise<void> {
  const actual = await directoryStat(directory);
  if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.birthtimeMs !== expected.birthtimeMs) {
    invalid("The avatar import directory changed.");
  }
}

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch((error: unknown) => {
    if (!missingPackPath(error)) throw error;
    return null;
  })) !== null;
}

async function validateTarget(target: string, id: string, overwrite: boolean): Promise<Stats | undefined> {
  if (!(await exists(target))) return undefined;
  if (!overwrite) conflict();
  const info = await directoryStat(target);
  if (!isPackManifest(await readAvatarJson(join(target, "pack.json")), id)) {
    invalid("The existing avatar pack manifest is invalid or unsafe.");
  }
  await assertSameDirectory(target, info);
  return info;
}

/** A staged operation takes the stage lock before any pack or configuration lock. */
async function lockStage(path: string, wait = true): Promise<() => Promise<void>> {
  const lock = await lstat(`${path}.lock`).catch((error: unknown) => {
    if (!missingPackPath(error)) throw error;
    return null;
  });
  if (lock !== null && (!lock.isDirectory() || lock.isSymbolicLink())) invalid("The avatar import lock is unsafe.");
  return lockfile.lock(path, {
    realpath: false, stale: 10_000, retries: wait ? { retries: 10, minTimeout: 20, maxTimeout: 200 } : 0,
  });
}

async function removeStage(session: ImportSession): Promise<void> {
  await assertSameDirectory(session.root, session.rootStat);
  if (await exists(session.stage)) {
    await assertSameDirectory(session.stage, session.stageStat);
    await rm(session.stage, { recursive: true, force: true });
  }
}

async function finish(importId: string, session: ImportSession): Promise<void> {
  session.finished = true;
  try {
    await removeStage(session);
  } finally {
    sessions.delete(importId);
  }
}

async function finishExpired(importId: string, session: ImportSession): Promise<void> {
  // Mark the handle closed synchronously, before awaiting the filesystem or another begin.
  session.finished = true;
  let release: (() => Promise<void>) | undefined;
  try {
    await assertSameDirectory(session.root, session.rootStat);
    release = await lockStage(session.stage);
    await finish(importId, session);
  } finally {
    sessions.delete(importId);
    if (release !== undefined) await release().catch(() => undefined);
  }
}

async function cleanupStaleStages(root: string, rootStat: Stats): Promise<void> {
  const cutoff = Date.now() - STAGING_TTL_MS;
  const active = new Set([...sessions.values()].map((session) => session.stage));
  for (const { name } of await readdir(root, { withFileTypes: true })) {
    if (!STAGING_NAME.test(name)) continue;
    const path = join(root, name);
    if (active.has(path)) continue;
    let release: (() => Promise<void>) | undefined;
    try {
      await assertSameDirectory(root, rootStat);
      const info = await directoryStat(path);
      if (info.mtimeMs >= cutoff) continue;
      release = await lockStage(path, false);
      await assertSameDirectory(root, rootStat);
      await assertSameDirectory(path, info);
      // Check freshness while holding the same cross-process lock as uploads and commits.
      if ((await lstat(path)).mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
    } catch {
      // An unsafe, busy, or already removed path is not a staging directory we can clean.
    } finally {
      if (release !== undefined) await release().catch(() => undefined);
    }
  }
}

export async function beginAvatarPackImport(
  workspaceRoot: string, args: ImportScope & { manifest: unknown; overwrite?: boolean }, signal?: AbortSignal,
): Promise<{ import_id: string; pack_id: string; expected_files: string[] }> {
  checkCancelled(signal);
  if (args.scope !== "global" && args.scope !== "workspace") invalid("Choose a writable avatar settings scope.");
  const { id, expected, manifest } = prepareManifest(args.scope, args.manifest);
  // Reserve synchronously before any await so concurrent begins cannot overrun the cap.
  const now = Date.now();
  const expired = [...sessions].filter(([, session]) => !session.finished && session.pending === 0 && session.expiresAt <= now);
  if (starting + sessions.size - expired.length >= MAX_IMPORTS) invalid("Too many avatar pack imports are in progress.");
  starting++;
  let stage: string | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    await Promise.all(expired.map(([key, session]) => finishExpired(key, session).catch(() => undefined)));
    const workspace = await realpath(workspaceRoot);
    const root = await writableAvatarPackRoot(workspace, args.scope, true);
    if (root === null) invalid("The avatar pack location is unavailable.");
    const rootStat = await directoryStat(root);
    await cleanupStaleStages(root, rootStat);
    release = await lockAvatarPack(root, id);
    await assertSameDirectory(root, rootStat);
    await validateTarget(join(root, id), id, args.overwrite === true);
    checkCancelled(signal);
    const importId = randomBytes(16).toString("hex");
    const candidate = join(root, `.staging-${importId}`);
    await mkdir(candidate, { mode: 0o700 });
    stage = candidate;
    const stageStat = await directoryStat(stage);
    checkCancelled(signal);
    sessions.set(importId, {
      owner: { scope: args.scope, view_token: args.view_token }, workspace, root, rootStat, stage, stageStat,
      packId: id, overwrite: args.overwrite === true, expected, manifest,
      received: new Map(), bytes: Buffer.byteLength(manifest), expiresAt: Date.now() + STAGING_TTL_MS,
      pending: 0, tail: Promise.resolve(), finished: false,
    });
    stage = undefined;
    return { import_id: importId, pack_id: id, expected_files: [...expected.keys()] };
  } catch (error) {
    if (error instanceof TeamError) throw error;
    return invalid("Unable to start this avatar pack import safely.");
  } finally {
    if (stage !== undefined) {
      // Before begin succeeds our stage must still be empty; never recursively remove a path here.
      await rmdir(stage).catch(() => undefined);
    }
    if (release !== undefined) await release().catch(() => undefined);
    starting--;
  }
}

async function checkStage(session: ImportSession): Promise<void> {
  if (await writableAvatarPackRoot(session.workspace, session.owner.scope, false) !== session.root) {
    invalid("The avatar import scope changed.");
  }
  await assertSameDirectory(session.root, session.rootStat);
  await assertSameDirectory(session.stage, session.stageStat);
}

async function keepStage(session: ImportSession): Promise<void> {
  const now = new Date();
  await utimes(session.stage, now, now);
  session.expiresAt = now.getTime() + STAGING_TTL_MS;
}

async function withImport<T>(
  workspaceRoot: string, args: ImportHandle, signal: AbortSignal | undefined,
  operate: (session: ImportSession) => Promise<T>,
): Promise<T> {
  checkCancelled(signal);
  const session = sessions.get(args.import_id);
  if (session === undefined) invalid("The avatar pack import no longer exists. Start again.");
  if (session.owner.view_token !== args.view_token || session.owner.scope !== args.scope) unauthorized();
  if (session.pending >= MAX_PENDING_OPERATIONS) invalid("Too many requests for this avatar pack import.");
  session.pending++;
  // A failed operation does not poison the queue. Each operation re-checks the session after its predecessor.
  const operation = session.tail.then(async () => {
    if (await realpath(workspaceRoot) !== session.workspace) unauthorized();
    if (session.finished) invalid("The avatar pack import no longer exists. Start again.");
    checkCancelled(signal);
    await assertSameDirectory(session.root, session.rootStat);
    const release = await lockStage(session.stage);
    try {
      checkCancelled(signal);
      if (session.expiresAt <= Date.now()) {
        await finish(args.import_id, session).catch(() => undefined);
        invalid("The avatar pack import expired. Start again.");
      }
      return await operate(session);
    } finally {
      await release().catch(() => undefined);
    }
  });
  session.tail = operation.then(() => undefined, () => undefined);
  try {
    return await operation;
  } catch (error) {
    if (error instanceof TeamError) throw error;
    invalid("Unable to access this avatar pack import safely.");
  } finally {
    session.pending--;
  }
}

function assertImageFits(header: PngHeader, uses: ImageUses): void {
  if (uses.static && !fitsPng(header, AVATAR_PACK_LIMITS.dimension)) invalid("Avatar PNG edges must be at most 512 px.");
  if ([...uses.frames].some((frames) => !fitsSheet(header, frames))) {
    invalid("State sheets must have horizontal square frames no larger than 256 px.");
  }
}

function digest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function uploadAvatarPackFiles(
  workspaceRoot: string, args: ImportHandle & { files: ImportFile[] }, signal?: AbortSignal,
): Promise<{ ok: true }> {
  return withImport(workspaceRoot, args, signal, async (session) => {
    await checkStage(session);
    const batch = new Map<string, { data: Buffer; hash: string }>();
    let added = 0;
    for (const { name, png } of args.files) {
      const uses = session.expected.get(name);
      if (uses === undefined || batch.has(name)) invalid("A PNG was not expected in this avatar pack import or is duplicated in the batch.");
      const { data, header } = decodeUpload(png, "An imported image");
      assertImageFits(header, uses);
      const hash = digest(data);
      const prior = session.received.get(name);
      if (prior !== undefined && prior !== hash) invalid("A different PNG was already staged for this filename.");
      if (prior === undefined) added += data.length;
      batch.set(name, { data, hash });
    }
    if (session.bytes + added > MAX_BYTES) invalid("The imported avatar pack exceeds 4 MiB.");
    checkCancelled(signal);
    await keepStage(session);
    const written = new Set<string>();
    try {
      for (const [name, { data, hash }] of batch) {
        checkCancelled(signal);
        await assertSameDirectory(session.stage, session.stageStat);
        const path = join(session.stage, name);
        if (!session.received.has(name)) await writeNewAvatarFile(path, data, written);
        else {
          const staged = await readBoundedFile(path, AVATAR_PACK_LIMITS.pngBytes);
          if (staged === null || digest(staged) !== hash) invalid("An image in the avatar import staging directory changed.");
        }
      }
    } catch (error) {
      // Do not leave a partial batch that a retry can silently use.
      await assertSameDirectory(session.stage, session.stageStat).then(async () => {
        for (const path of written) await rm(path, { force: true }).catch(() => undefined);
      }).catch(() => undefined);
      throw error;
    }
    for (const [name, { hash }] of batch) session.received.set(name, hash);
    session.bytes += added;
    return { ok: true };
  });
}

async function verifyImages(session: ImportSession, signal?: AbortSignal): Promise<void> {
  if (session.received.size !== session.expected.size) invalid("Some avatar pack images are missing.");
  const names = await readdir(session.stage);
  if (names.length !== session.expected.size || names.some((name) => !session.expected.has(name))) {
    invalid("Unexpected files were found in the avatar import staging directory.");
  }
  for (const [name, uses] of session.expected) {
    checkCancelled(signal);
    const data = await readBoundedFile(join(session.stage, name), AVATAR_PACK_LIMITS.pngBytes);
    if (data === null || digest(data) !== session.received.get(name)) invalid("An image in the avatar import staging directory changed.");
    const header = inspectPackPng(data);
    if (header === null) invalid("An image in the avatar import staging directory is not a complete static PNG.");
    assertImageFits(header, uses);
  }
}

/** Once the first rename succeeds, complete the transaction or roll back even if the app disconnects. */
async function publish(session: ImportSession, activate: boolean, signal?: AbortSignal): Promise<void> {
  const target = join(session.root, session.packId);
  const backup = join(session.root, `.backup-${randomBytes(16).toString("hex")}`);
  let oldStat: Stats | undefined;
  let movedOld = false;
  let published = false;
  try {
    await checkStage(session);
    oldStat = await validateTarget(target, session.packId, session.overwrite);
    checkCancelled(signal);
    if (oldStat !== undefined) {
      await rename(target, backup);
      movedOld = true;
    }
    await rename(session.stage, target);
    published = true;
    if (activate) await updateAvatarPackSelection(session.workspace, session.owner.scope, session.packId, true);
  } catch (error) {
    if (movedOld || published) {
      try {
        await assertSameDirectory(session.root, session.rootStat);
        if (published) {
          await assertSameDirectory(target, session.stageStat);
          await rename(target, session.stage);
        }
        if (movedOld && oldStat !== undefined) {
          await assertSameDirectory(backup, oldStat);
          await rename(backup, target);
        }
      } catch {
        throw new TeamError("TEAM_STATE_CORRUPT", "Unable to restore the avatar pack after a failed import.");
      }
    }
    throw error;
  }
  // Activation/publication already committed. Hidden backup removal is best effort.
  if (movedOld && oldStat !== undefined) {
    await assertSameDirectory(backup, oldStat).then(() => rm(backup, { recursive: true, force: true })).catch(() => undefined);
  }
}

export async function commitAvatarPackImport(
  workspaceRoot: string, args: ImportHandle & { activate?: boolean }, signal?: AbortSignal,
): Promise<{ ok: true; pack_id: string }> {
  return withImport(workspaceRoot, args, signal, async (session) => {
    let release: (() => Promise<void>) | undefined;
    try {
      await checkStage(session);
      await keepStage(session);
      await verifyImages(session, signal);
      await checkStage(session);
      await writeNewAvatarFile(join(session.stage, "pack.json"), session.manifest);
      checkCancelled(signal);
      release = await lockAvatarPack(session.root, session.packId);
      await publish(session, args.activate === true, signal);
      session.finished = true;
      sessions.delete(args.import_id);
      return { ok: true, pack_id: session.packId };
    } catch (error) {
      await finish(args.import_id, session).catch(() => undefined);
      if (error instanceof TeamError) throw error;
      invalid("Unable to commit this avatar pack import safely.");
    } finally {
      if (release !== undefined) await release().catch(() => undefined);
    }
  });
}

export async function abortAvatarPackImport(workspaceRoot: string, args: ImportHandle): Promise<{ ok: true }> {
  // The app may clean up after a commit which already closed the handle.
  if (!sessions.has(args.import_id)) return { ok: true };
  return withImport(workspaceRoot, args, undefined, async (session) => {
    await finish(args.import_id, session);
    return { ok: true };
  });
}

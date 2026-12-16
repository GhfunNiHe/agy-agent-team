import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abortAvatarPackImport, beginAvatarPackImport, commitAvatarPackImport, uploadAvatarPackFiles,
} from "../src/ui/avatar-pack-import";
import * as packPaths from "../src/ui/avatar-packs";
import { lockAvatarPack, writableAvatarPackRoot } from "../src/ui/avatar-packs";
import { AVATAR_PACK_LIMITS, type AvatarConfigScope } from "../src/ui/contract";
import { deleteAvatarPack, getAvatarPack, getAvatarSettings, saveAvatarBindings, uploadAvatar } from "../src/ui/avatar-settings";

let scratch: string;
let workspace: string;
let anotherWorkspace: string;
let localPacks: string;
let globalPacks: string;
const view = "a".repeat(43);
const valid = { code: "TEAM_INVALID_ARGUMENT" };
const unauthorized = { code: "TEAM_UNAUTHORIZED" };
const conflict = { code: "TEAM_CONFLICT" };

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "agy-zip-backend-"));
  const home = join(scratch, "home");
  workspace = join(scratch, "workspace");
  anotherWorkspace = join(scratch, "another-workspace");
  localPacks = join(workspace, ".agent-team", "avatar-packs");
  globalPacks = join(home, ".gemini", "config", "agent-team", "avatar-packs");
  for (const directory of [home, workspace, anotherWorkspace]) mkdirSync(directory);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("APPDATA", home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function pngChunk(name: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

function png(width = 32, height = width, padding = 0): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    ...(padding ? [pngChunk("tEXt", Buffer.concat([Buffer.from([65, 0]), Buffer.alloc(padding, 65)]))] : []),
    pngChunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function writeJson(path: string, body: object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(body));
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function manifest(id = "art", extras: Record<string, unknown> = {}) {
  return { schemaVersion: 2, id, name: "Artwork", avatars: { artist: { src: "base.png" } }, ...extras };
}

async function start(id = "art", scope: AvatarConfigScope = "workspace", overwrite = false) {
  const begun = await beginAvatarPackImport(workspace, { scope, view_token: view, manifest: manifest(id), overwrite });
  return { scope, view_token: view, import_id: begun.import_id };
}

function image(name = "base.png", data = png()) {
  return { name, png: data.toString("base64") };
}

function stage(importId: string, root = localPacks): string {
  return join(root, `.staging-${importId}`);
}

function seedPack(root: string, id = "art"): void {
  writeJson(join(root, id, "pack.json"), manifest(id, { name: "Previous", avatars: { artist: { src: "previous.png" } } }));
  writeFileSync(join(root, id, "previous.png"), png());
}

describe("staged avatar pack import", () => {
  it("publishes only referenced files and normalized v2 fields, and activates only the requested scope", async () => {
    const localBindings = join(dirname(localPacks), "avatar-bindings.json");
    const globalBindings = join(dirname(globalPacks), "avatar-bindings.json");
    const local = { activePackId: "builtin", bindings: { lead: "artist", "model:local": "artist" }, note: "keep" };
    const global = { activePackId: "builtin", bindings: { native: "artist" } };
    writeJson(localBindings, local);
    writeJson(globalBindings, global);
    const body = manifest("art", {
      name: " Artwork\n\u0000 ", author: " Artist ", version: " 1.2.3 ", description: " About ",
      defaultSize: 48, displayMode: "sprite", rendering: "smooth", ignored: { no: "leak" },
      avatars: { artist: {
        src: "base.png", portraitSrc: "full.PNG", label: " Ink\nArt ", accent: "#AABBCC",
        mode: "spritesheet", rendering: "pixelated", ignoredNested: "no",
        sprites: { coding: { src: "sheet.png", frames: 3, fps: 7.5, ignored: "no" } },
      } },
      modelBindings: { aliases: { "Provider/Flash": "artist" },
        patterns: { "DeepSeek-**": "artist" }, roles: { lead: "artist" }, extra: "no" },
    });
    const scope = "workspace";
    const result = await beginAvatarPackImport(workspace, { scope, view_token: view, manifest: body });
    expect(result).toEqual({ pack_id: "art", import_id: expect.stringMatching(/^[a-f0-9]{32}$/),
      expected_files: ["base.png", "full.PNG", "sheet.png"] });
    const handle = { scope, view_token: view, import_id: result.import_id } as const;
    expect(readdirSync(localPacks)).toEqual([`.staging-${result.import_id}`]);
    expect(readdirSync(stage(result.import_id))).toEqual([]);
    const batch = { ...handle, files: [image(), image("full.PNG", png(512))] };
    expect(await uploadAvatarPackFiles(workspace, batch)).toEqual({ ok: true });
    expect(await uploadAvatarPackFiles(workspace, batch)).toEqual({ ok: true });
    const [, committed] = await Promise.all([
      uploadAvatarPackFiles(workspace, { ...handle, files: [image("sheet.png", png(96, 32))] }),
      commitAvatarPackImport(workspace, { ...handle, activate: true }),
    ]);
    expect(committed).toEqual({ ok: true, pack_id: "art" });
    expect(readdirSync(localPacks)).toEqual(["art"]);
    expect(readdirSync(join(localPacks, "art")).sort()).toEqual(["base.png", "full.PNG", "pack.json", "sheet.png"]);
    const packBindings = { aliases: { "provider/flash": "artist" }, patterns: { "deepseek-*": "artist" }, roles: { lead: "artist" } };
    expect(readJson(join(localPacks, "art", "pack.json"))).toEqual({
      schemaVersion: 2, id: "art", name: "Artwork", defaultSize: 48, displayMode: "sprite", rendering: "smooth",
      version: "1.2.3", author: "Artist", description: "About", modelBindings: packBindings,
      avatars: { artist: { src: "base.png", portraitSrc: "full.PNG", label: "Ink Art", accent: "#aabbcc",
        mode: "spritesheet", rendering: "pixelated", sprites: { coding: { src: "sheet.png", frames: 3, fps: 7.5 } } } },
    });
    expect(await getAvatarPack(workspace, "art", "workspace")).toMatchObject({ packBindings, avatars: {
      artist: { mode: "spritesheet", displayMode: "sprite", sprites: { coding: { frames: 3, fps: 7.5 } } },
    } });
    expect(readJson(localBindings)).toEqual({ ...local, activePackId: "art" });
    expect(readJson(globalBindings)).toEqual(global);
    expect(await abortAvatarPackImport(workspace, handle)).toEqual({ ok: true });
  });

  it("binds global imports to the originating token and canonical workspace, not just the shared pack root", async () => {
    const handle = await start("art", "global");
    const batch = { ...handle, files: [image()] };
    await expect(uploadAvatarPackFiles(workspace, { ...batch, view_token: "b".repeat(43) })).rejects.toMatchObject(unauthorized);
    await expect(commitAvatarPackImport(workspace, { ...handle, scope: "workspace" })).rejects.toMatchObject(unauthorized);
    await expect(abortAvatarPackImport(anotherWorkspace, handle)).rejects.toMatchObject(unauthorized);
    expect(readdirSync(stage(handle.import_id, globalPacks))).toEqual([]);
    await uploadAvatarPackFiles(workspace, batch);
    await commitAvatarPackImport(workspace, { ...handle, activate: true });
    expect(readJson(join(dirname(globalPacks), "avatar-bindings.json"))).toEqual({ activePackId: "art" });
    expect((await getAvatarSettings(anotherWorkspace)).effectivePackId).toBe("art");
    expect(existsSync(localPacks)).toBe(false);
  });

  it("requires explicit overwrite and detects a pack created after begin by the normal PNG upload", async () => {
    const handle = await start();
    await uploadAvatarPackFiles(workspace, { ...handle, files: [image()] });
    await uploadAvatar(workspace, {
      scope: "workspace", pack_id: "art", avatar_key: "previous", label: "Previous", accent: "#123456",
      display_mode: "portrait", rendering: "smooth", png: image().png,
    });
    await expect(commitAvatarPackImport(workspace, handle)).rejects.toMatchObject(conflict);
    expect(existsSync(stage(handle.import_id))).toBe(false);
    expect((await getAvatarPack(workspace, "art", "workspace")).avatars.previous?.label).toBe("Previous");
    await expect(start()).rejects.toMatchObject(conflict);
    const replacement = await start("art", "workspace", true);
    await uploadAvatarPackFiles(workspace, { ...replacement, files: [image()] });
    await commitAvatarPackImport(workspace, replacement);
    expect(readdirSync(localPacks)).toEqual(["art"]);
    expect(readdirSync(join(localPacks, "art")).sort()).toEqual(["base.png", "pack.json"]);
    expect(existsSync(join(dirname(localPacks), "avatar-bindings.json"))).toBe(false);
  });

  it("does not overwrite unrelated directories even if the target appears after begin", async () => {
    const unrelated = join(localPacks, "art", "notes.txt");
    const handle = await start("art", "workspace", true);
    mkdirSync(dirname(unrelated));
    writeFileSync(unrelated, "unrelated data");
    await expect(start("art", "workspace", true)).rejects.toMatchObject(valid);
    await expect(start()).rejects.toMatchObject(conflict);
    await uploadAvatarPackFiles(workspace, { ...handle, files: [image()] });
    await expect(commitAvatarPackImport(workspace, handle)).rejects.toMatchObject(valid);
    expect(readdirSync(localPacks)).toEqual(["art"]);
    expect(readFileSync(unrelated, "utf8")).toBe("unrelated data");
  });

  it("rejects reserved IDs, unsafe names, case collisions and invalid avatar entries before writing data", async () => {
    const body = (avatars: object) => manifest("art", { avatars });
    for (const bad of [
      ...["builtin", "chibi-doll", "community-vendor-logos", "style1-bust", "style2-chibi-doll", "con", "lpt9", "../outside"].map((id) => manifest(id)),
      manifest("art", { schemaVersion: 1 }), body({}),
      ...[[], { aliases: ["artist"] }, { aliases: { A: "artist", a: "artist" } },
        { patterns: { "A**": "artist", "A*": "artist" } },
        { roles: { lead: "missing" } }, { roles: { imaginary: "artist" } },
        { aliases: { "invalid key!": "artist" } }].map((modelBindings) => manifest("art", { modelBindings })),
      body({ "../bad": { src: "base.png" } }), body({ artist: { src: "../base.png" } }),
      body({ artist: { src: "base.png", portraitSrc: "con.png" } }),
      body({ artist: { src: "Base.png", portraitSrc: "base.png" } }),
      body({ artist: { src: "base.png", sprites: { unseen: { src: "base.png", frames: 3, fps: 6 } } } }),
      body({ artist: { src: "base.png", sprites: { coding: { src: "sheet.png", frames: 3, fps: 100 } } } }),
    ]) {
      await expect(beginAvatarPackImport(workspace, { scope: "workspace", view_token: view, manifest: bad, overwrite: true })).rejects.toMatchObject(valid);
    }
    expect(existsSync(localPacks)).toBe(false);
  });

  it("rejects invalid, unsolicited, incompatible and over-limit images before writing a batch", async () => {
    const result = await beginAvatarPackImport(workspace, { scope: "workspace", view_token: view, manifest: manifest("art", {
      avatars: { artist: { src: "base.png", sprites: { reading: { src: "sheet.png", frames: 2, fps: 6 } } },
        reader: { src: "base.png", sprites: { reading: { src: "sheet.png", frames: 3, fps: 6 } } } },
    }) });
    const handle = { scope: "workspace", view_token: view, import_id: result.import_id } as const;
    const corrupt = Buffer.from(png());
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
    for (const files of [
      [image(), image("unexpected.png")], [image(), image()], [image("BASE.PNG")], [image("base.png", corrupt)],
      [image("base.png", png(513, 8))], [image("base.png", png(32, 32, AVATAR_PACK_LIMITS.pngBytes))],
      [image(), image("sheet.png", png(64, 32))],
    ]) {
      await expect(uploadAvatarPackFiles(workspace, { ...handle, files })).rejects.toMatchObject(valid);
      expect(readdirSync(stage(handle.import_id))).toEqual([]);
    }
    await abortAvatarPackImport(workspace, handle);
    expect(readdirSync(localPacks)).toEqual([]);
  });

  it("rejects a set larger than 4 MiB even across individually valid batches", async () => {
    const names = Array.from({ length: 33 }, (_, i) => `face-${i}.png`);
    const avatarSet = Object.fromEntries(names.map((src, i) => [`test-${i}`, { src }]));
    const { import_id } = await beginAvatarPackImport(workspace, { scope: "workspace", view_token: view, manifest: manifest("art", { avatars: avatarSet }) });
    const handle = { scope: "workspace", view_token: view, import_id } as const;
    const data = png(32, 32, 127 * 1024);
    for (let i = 0; i < 32; i += 2) {
      await uploadAvatarPackFiles(workspace, { ...handle, files: names.slice(i, i + 2).map((name) => image(name, data)) });
    }
    await expect(uploadAvatarPackFiles(workspace, { ...handle, files: [image(names[32]!, data)] })).rejects.toThrow("4 MiB");
    await abortAvatarPackImport(workspace, handle);
    expect(readdirSync(localPacks)).toEqual([]);
  });

  it("never publishes incomplete, modified, or unexpected staged data", async () => {
    for (const failure of ["missing", "modified", "extra"]) {
      const handle = await start();
      if (failure !== "missing") await uploadAvatarPackFiles(workspace, { ...handle, files: [image()] });
      if (failure === "modified") writeFileSync(join(stage(handle.import_id), "base.png"), png(48));
      if (failure === "extra") writeFileSync(join(stage(handle.import_id), "stray.png"), png());
      await expect(commitAvatarPackImport(workspace, handle)).rejects.toMatchObject(valid);
      expect(readdirSync(localPacks)).toEqual([]);
    }
  });

  it("restores an old pack or removes the new destination if scoped activation fails", async () => {
    seedPack(localPacks);
    const bindings = join(dirname(localPacks), "avatar-bindings.json");
    writeFileSync(bindings, "broken JSON");
    for (const id of ["art", "fresh"]) {
      const handle = await start(id, "workspace", true);
      await uploadAvatarPackFiles(workspace, { ...handle, files: [image()] });
      await expect(commitAvatarPackImport(workspace, { ...handle, activate: true })).rejects.toMatchObject(valid);
      expect(readdirSync(localPacks)).toEqual(["art"]);
      expect(readdirSync(join(localPacks, "art")).sort()).toEqual(["pack.json", "previous.png"]);
      expect(readFileSync(bindings, "utf8")).toBe("broken JSON");
    }
  });

  it("does not publish when the request is cancelled before acquiring the pack lock", async () => {
    const handle = await start();
    await uploadAvatarPackFiles(workspace, { ...handle, files: [image()] });
    const release = await lockAvatarPack((await writableAvatarPackRoot(workspace, "workspace", false))!, "art");
    const controller = new AbortController();
    const commit = expect(commitAvatarPackImport(workspace, handle, controller.signal)).rejects.toThrow("cancelled");
    controller.abort();
    await release();
    await commit;
    await abortAvatarPackImport(workspace, handle);
    expect(readdirSync(localPacks)).toEqual([]);
  });

  it("cleans expired real staging directories, not links or ordinary directories, and bounds in-flight imports", async () => {
    const old = new Date(Date.now() - 16 * 60_000);
    const target = join(scratch, "untouched");
    const stale = stage("1".repeat(32));
    const busy = stage("2".repeat(32));
    const manual = join(localPacks, ".staging-manual");
    const nearMatch = join(localPacks, `xstaging-${"4".repeat(32)}`);
    for (const directory of [target, stale, busy, manual, nearMatch, join(localPacks, "ordinary")]) {
      mkdirSync(directory, { recursive: true });
      utimesSync(directory, old, old);
    }
    const linked = stage("3".repeat(32));
    symlinkSync(target, linked, "junction");
    const release = await lockfile.lock(busy, { realpath: false });
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => start(`art-${i}`))).finally(release);
    const handles = attempts.flatMap((attempt) => attempt.status === "fulfilled" ? [attempt.value] : []);
    expect(handles.length).toBeLessThan(12);
    expect(handles.length).toBeGreaterThan(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(manual)).toBe(true);
    expect(existsSync(join(localPacks, "ordinary"))).toBe(true);
    expect(existsSync(linked)).toBe(true);
    expect(existsSync(target)).toBe(true);
    await Promise.all(handles.map((handle) => abortAvatarPackImport(workspace, handle)));
    expect(readdirSync(localPacks).sort()).toEqual([`.staging-${"2".repeat(32)}`, `.staging-${"3".repeat(32)}`, ".staging-manual", "ordinary", `xstaging-${"4".repeat(32)}`]);
  });

  it("rejects an expired in-memory handle and cleans its stage before a fresh begin", async () => {
    const first = await start();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    const second = await start();
    expect(existsSync(stage(first.import_id))).toBe(false);
    await expect(uploadAvatarPackFiles(workspace, { ...first, files: [image()] })).rejects.toMatchObject(valid);
    await abortAvatarPackImport(workspace, second);
    expect(readdirSync(localPacks)).toEqual([]);
  });
});

describe("delete scoped avatar pack", () => {
  it("removes the selected scope only, preserving bindings and falling back to the inherited pack", async () => {
    seedPack(localPacks);
    seedPack(globalPacks);
    const localBindings = join(dirname(localPacks), "avatar-bindings.json");
    const globalBindings = join(dirname(globalPacks), "avatar-bindings.json");
    const preserved = { bindings: { lead: "artist", "model:local": "artist" }, note: "keep" };
    const global = { activePackId: "art", bindings: { native: "artist" } };
    writeJson(localBindings, { ...preserved, activePackId: "art" });
    writeJson(globalBindings, global);
    expect(await deleteAvatarPack(workspace, { scope: "workspace", pack_id: "art" })).toEqual({ ok: true, pack_id: "art" });
    expect(readdirSync(localPacks)).toEqual([]);
    expect(readJson(localBindings)).toEqual(preserved);
    expect(readJson(globalBindings)).toEqual(global);
    expect((await getAvatarSettings(workspace)).effectivePackId).toBe("art");
    await expect(deleteAvatarPack(workspace, { scope: "workspace", pack_id: "art" })).rejects.toMatchObject(valid);
    expect(existsSync(join(globalPacks, "art"))).toBe(true);
    expect(await deleteAvatarPack(workspace, { scope: "global", pack_id: "art" })).toEqual({ ok: true, pack_id: "art" });
    expect(readJson(globalBindings)).toEqual({ bindings: global.bindings });
    expect((await getAvatarSettings(workspace)).effectivePackId).toBe("chibi-doll");
  });

  it("does not save a stale same-scope selection after a concurrent deletion", async () => {
    seedPack(localPacks);
    seedPack(globalPacks);
    const bindings = join(dirname(localPacks), "avatar-bindings.json");
    writeJson(bindings, { activePackId: "art", bindings: { lead: "artist" }, note: "keep" });
    const acquire = packPaths.lockAvatarPack;
    const saveLock = vi.spyOn(packPaths, "lockAvatarPack").mockImplementationOnce(async (root, id) => {
      await deleteAvatarPack(workspace, { scope: "workspace", pack_id: id });
      return acquire(root, id);
    });
    const selection = { scope: "workspace" as const, active_pack_id: "art", bindings: { native: "artist" } };
    await expect(saveAvatarBindings(workspace, selection)).rejects.toMatchObject(valid);
    expect(saveLock).toHaveBeenCalledTimes(2);
    expect(readJson(bindings)).toEqual({ bindings: { lead: "artist" }, note: "keep" });
    // A fresh, intentional selection of the inherited pack remains supported.
    await saveAvatarBindings(workspace, selection);
    expect(readJson(bindings)).toEqual({ activePackId: "art", bindings: { lead: "artist", native: "artist" }, note: "keep" });
    expect(saveLock).toHaveBeenCalledTimes(2);
  });

  it("does not rewrite a different active selection or delete built-in and unsafe identities", async () => {
    seedPack(localPacks);
    seedPack(localPacks, "chibi-doll");
    const bindings = join(dirname(localPacks), "avatar-bindings.json");
    const bytes = '{ "activePackId":"builtin", "bindings": { "lead": "artist" } }';
    writeFileSync(bindings, bytes);
    for (const id of ["builtin", "chibi-doll", "community-vendor-logos", "style1-bust", "style2-chibi-doll", "com3", "../outside"]) {
      await expect(deleteAvatarPack(workspace, { scope: "workspace", pack_id: id })).rejects.toMatchObject(valid);
    }
    await deleteAvatarPack(workspace, { scope: "workspace", pack_id: "art" });
    expect(readFileSync(bindings, "utf8")).toBe(bytes);
    expect(readdirSync(localPacks)).toEqual(["chibi-doll"]);
  });

  it("restores the original directory when updating the scoped binding file fails", async () => {
    seedPack(localPacks);
    const bindings = join(dirname(localPacks), "avatar-bindings.json");
    writeFileSync(bindings, "broken JSON");
    await expect(deleteAvatarPack(workspace, { scope: "workspace", pack_id: "art" })).rejects.toMatchObject(valid);
    expect(readdirSync(localPacks)).toEqual(["art"]);
    expect(readdirSync(join(localPacks, "art")).sort()).toEqual(["pack.json", "previous.png"]);
    expect(readFileSync(bindings, "utf8")).toBe("broken JSON");
  });
});

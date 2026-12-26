import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_STATES, AVATAR_PACK_LIMITS, type AvatarAsset, type AvatarAssetPage } from "../src/ui/contract";
import { resolveAvatar } from "../src/ui/display-helpers";
import { getAvatarPack, getAvatarPlane, getAvatarPortrait, getAvatarSettings, saveAvatarBindings, uploadAvatar } from "../src/ui/avatar-settings";

let scratch: string;
let workspace: string;
let project: string;
let global: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "agy-v2-avatars-"));
  const home = join(scratch, "home");
  workspace = join(scratch, "workspace");
  project = join(workspace, ".agent-team");
  global = join(home, ".gemini", "config", "agent-team");
  mkdirSync(home);
  mkdirSync(workspace);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function chunk(name: string, bytes: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name), bytes]);
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(bytes.length);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), result.length - 4);
  return result;
}

function png(width = 64, height = width, textBytes = 0): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 6;
  const chunks = [chunk("IHDR", head)];
  if (textBytes > 0) chunks.push(chunk("tEXt", Buffer.concat([Buffer.from([65, 0]), Buffer.alloc(textBytes, 65)])));
  const pixels = Buffer.alloc((width * 4 + 1) * height);
  pixels[1] = 255;
  pixels[4] = 255;
  chunks.push(chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ...chunks]);
}

function uri(image: Buffer): string {
  return `data:image/png;base64,${image.toString("base64")}`;
}

function expectSinglePage(page: AvatarAssetPage): void {
  expect(page.nextCursor).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.resultBytes);
}

function expectBundledImage(avatar: AvatarAsset): void {
  expect(avatar.mode).toBe("single");
  expect(avatar.sprites).toBeUndefined();
  expect(avatar.src).toMatch(/^data:image\/png;base64,/);
  const data = Buffer.from(avatar.src.slice("data:image/png;base64,".length), "base64");
  expect([data.readUInt32BE(16), data.readUInt32BE(20), data[25]]).toEqual([256, 256, 3]);
  // Indexed PNGs must retain transparent and partially transparent palette entries.
  let transparency: Buffer | undefined;
  for (let offset = 8; offset + 12 <= data.length;) {
    const length = data.readUInt32BE(offset);
    if (data.toString("ascii", offset + 4, offset + 8) === "tRNS") {
      transparency = data.subarray(offset + 8, offset + 8 + length);
      break;
    }
    offset += length + 12;
  }
  expect(transparency?.includes(0)).toBe(true);
  expect(transparency?.some((alpha) => alpha > 0 && alpha < 255)).toBe(true);
}

function writeJson(file: string, value: object): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function pack(
  root: string, id: string, avatars: Record<string, unknown>,
  files: Record<string, Buffer>, fields: Record<string, unknown> = {},
): string {
  const directory = join(root, "avatar-packs", id);
  writeJson(join(directory, "pack.json"), { schemaVersion: 2, id, name: id, avatars, ...fields });
  for (const [filename, data] of Object.entries(files)) writeFileSync(join(directory, filename), data);
  return directory;
}

function fixtureUpload(changes: Partial<Parameters<typeof uploadAvatar>[1]> = {}): Parameters<typeof uploadAvatar>[1] {
  return {
    scope: "workspace", pack_id: "portrait-lab", pack_name: "Portrait Lab", avatar_key: "artist", label: "Artist",
    accent: "#112233", display_mode: "sprite", rendering: "smooth", png: png().toString("base64"),
    ...changes,
  };
}

describe("avatar packs v2", () => {
  it("loads chibi-doll first and community-vendor-logos as the two built-in packs", async () => {
    const settings = await getAvatarSettings(workspace);
    const builtinPacks = settings.packs.filter((p) => p.scope === "builtin");
    expect(builtinPacks.map((p) => p.id)).toEqual(["chibi-doll", "community-vendor-logos"]);
    expect(builtinPacks[0]).toMatchObject({ id: "chibi-doll", scope: "builtin", name: "Q 版模型娘（默认）" });
    expect(builtinPacks[1]).toMatchObject({ id: "community-vendor-logos", scope: "builtin", author: "community" });
    expect(settings.effectivePackId).toBe("chibi-doll");
    for (const removed of ["builtin", "style1-bust", "style2-chibi-doll"]) {
      await expect(getAvatarPack(workspace, removed, "builtin")).rejects.toThrow("unavailable in this scope");
    }
    const firstPage = await getAvatarPack(workspace, "chibi-doll", "builtin");
    expectSinglePage(firstPage);
    const allAvatars = firstPage.avatars;
    expect(Object.keys(allAvatars).sort()).toEqual([
      "claude", "deepseek", "gemini", "grok", "hunyuan", "kimi", "llama", "minimax", "openai", "qwen", "zai",
    ]);
    expect(firstPage.packBindings?.roles).toEqual({ lead: "gemini", native: "gemini", default: "deepseek" });
    const plane = await getAvatarPlane(workspace);
    expectSinglePage(plane);
    expect(plane.avatars.default).toBeDefined();
    for (const [key, avatar] of Object.entries(allAvatars)) {
      expect(avatar).toMatchObject({ displayMode: "sprite", rendering: "smooth", size: 64 });
      expectBundledImage(avatar);
      expect(plane.avatars[key]?.src).toBe(avatar.src);
    }
    expect(allAvatars.openai?.label).toBe("GPT 娘");
    expect(allAvatars.zai?.label).toBe("GLM 娘");
    expect(allAvatars.hunyuan?.label).toBe("HY 娘");
  });

  it("serves the community-vendor-logos built-in pack with its NOTICE and 11 vendor logos", async () => {
    const directory = resolve("mcp-server/src/assets/avatar-packs/community-vendor-logos");
    expect(existsSync(join(directory, "NOTICE.txt"))).toBe(true);
    expect(readFileSync(join(directory, "NOTICE.txt"), "utf8")).toContain("LobeHub");
    const preview = await getAvatarPack(workspace, "community-vendor-logos", "builtin");
    expectSinglePage(preview);
    const allAvatars = preview.avatars;
    expect((await getAvatarSettings(workspace)).effectivePackId).toBe("chibi-doll");
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "community-vendor-logos", bindings: {} });
    const plane = await getAvatarPlane(workspace);
    expectSinglePage(plane);
    expect(plane.activePackId).toBe("community-vendor-logos");
    expect(plane.avatars.default).toBeDefined();
    expect(Object.keys(allAvatars).sort()).toEqual([
      "claude", "deepseek", "gemini", "grok", "hunyuan", "kimi", "llama", "minimax", "openai", "qwen", "zai",
    ]);
    expect(allAvatars.claude).toMatchObject({ label: "Claude", size: 48, displayMode: "portrait", rendering: "smooth" });
    expect(allAvatars.openai?.label).toBe("OpenAI");
    expect(allAvatars.llama?.label).toBe("Meta");
    expect(allAvatars.zai?.label).toBe("Z.AI");
    expect(allAvatars.hunyuan?.label).toBe("Hunyuan");
    for (const [key, avatar] of Object.entries(allAvatars)) {
      expectBundledImage(avatar);
      expect(plane.avatars[key]?.src).toBe(avatar.src);
    }
  });

  it("selects the actual built-in vendor logos despite a pre-existing same-ID pack, without deleting it", async () => {
    const id = "community-vendor-logos";
    const duplicate = pack(global, id, { gemini: { src: "local.png", label: "Custom" } }, { "local.png": png() });
    await saveAvatarBindings(workspace, { scope: "global", active_pack_id: id, bindings: {} });
    expect((await getAvatarSettings(workspace)).packs.filter(p => p.id === id).map(p => p.scope)).toEqual(["builtin"]);
    const plane = await getAvatarPlane(workspace);
    expect(plane.activePackId).toBe(id);
    expect(plane.avatars.gemini?.label).toBe("Gemini");
    expect(existsSync(join(duplicate, "local.png"))).toBe(true);
  });

  it("keeps an existing project chibi-doll pack ahead of the bundled copy", async () => {
    const local = png(45);
    pack(project, "chibi-doll", { gemini: { src: "local.png", label: "Project Gemini" } },
      { "local.png": local }, { modelBindings: { roles: { lead: "gemini" } } });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "chibi-doll", bindings: {} });
    const settings = await getAvatarSettings(workspace);
    expect(settings.packs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "chibi-doll", scope: "builtin" }),
      expect.objectContaining({ id: "chibi-doll", scope: "workspace" }),
    ]));
    expect((await getAvatarPlane(workspace)).avatars.gemini?.src).toBe(uri(local));
    expect((await getAvatarPack(workspace, "chibi-doll", "builtin")).avatars.gemini?.src).not.toBe(uri(local));
  });

  it("inherits display metadata, validates sheets, and resolves originals only from the active pack", async () => {
    const base = png(256, 140);
    const original = png(720, 512);
    const sheet = png(192, 64);
    const directory = pack(project, "art", {
      artist: { label: "Art", accent: "#ABCDEF", src: "base.png", portraitSrc: "full.png", mode: "spritesheet",
        sprites: { coding: { src: "coding.png", frames: 3, fps: 7.5 }, reading: { src: "coding.png", frames: 4, fps: 6 } } },
      pixel: { src: "base.png", displayMode: "portrait", rendering: "pixelated", portraitSrc: "../blocked.png" },
      invalid: { src: "truncated.png" },
      blocked: { src: "https://example.test/avatar.png" },
    }, { "base.png": base, "full.png": original, "coding.png": sheet, "truncated.png": base.subarray(0, 33) }, {
      displayMode: "sprite", rendering: "smooth", defaultSize: 48,
      modelBindings: {
        aliases: { "Provider/Flash": "artist", "bad alias!": "artist" },
        patterns: { "DeepSeek-**": "artist", "openai-[a-z]": "pixel" },
        roles: { native: "pixel", other: "pixel" },
      },
    });
    const preview = await getAvatarPack(workspace, "art", "workspace");
    expect(preview.avatars.artist).toEqual({
      label: "Art", accent: "#abcdef", size: 48, displayMode: "sprite", rendering: "smooth",
      src: uri(base), portraitSrc: "full.png", mode: "spritesheet",
      sprites: { coding: { src: uri(sheet), frames: 3, fps: 7.5 } },
    });
    expect(preview.avatars.pixel).toMatchObject({ mode: "single", displayMode: "portrait", rendering: "pixelated" });
    expect(preview.avatars.pixel).not.toHaveProperty("portraitSrc");
    expect(Object.keys(preview.avatars)).toEqual(["artist", "pixel"]);
    expect(preview.packBindings).toEqual({ aliases: { "provider/flash": "artist" }, patterns: { "deepseek-*": "artist" }, roles: { native: "pixel" } });
    expect(await getAvatarPortrait(workspace, "artist", "art")).toEqual({ src: null });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "art", bindings: {} });
    const plane = await getAvatarPlane(workspace);
    expect(plane.activePackId).toBe("art");
    expect(plane.packBindings).toEqual(preview.packBindings);
    expect(JSON.stringify(plane)).not.toContain(uri(original));
    expect(await getAvatarPortrait(workspace, "artist", "art")).toEqual({ src: uri(original) });
    const linked = join(scratch, "linked.png");
    linkSync(join(directory, "full.png"), linked);
    expect(await getAvatarPortrait(workspace, "artist", "art")).toEqual({ src: null });
  });

  it("merges legacy bindings and selects duplicate pack IDs by the selecting scope", async () => {
    pack(global, "shared", { artist: { src: "a.png", label: "Global" } }, { "a.png": png() });
    pack(project, "shared", { artist: { src: "a.png", label: "Local" } }, { "a.png": png() });
    pack(project, "local-only", {}, {});
    writeJson(join(global, "avatar-bindings.json"), { activePackId: "shared", bindings: { lead: "artist", "MODEL:Provider/Flash": "claude" } });
    writeJson(join(project, "avatar-bindings.json"), { bindings: { lead: "gemini", "ext:coder": "artist" } });
    const globalPlane = await getAvatarPlane(workspace);
    expect(globalPlane.avatars.artist?.label).toBe("Global");
    expect(globalPlane.bindings).toEqual({ lead: "gemini", "model:provider/flash": "claude", "ext:coder": "artist" });
    const scopes = (await getAvatarSettings(workspace)).packs.filter((item) => item.id === "shared").map((item) => item.scope);
    expect(scopes).toEqual(["global", "workspace"]);
    expect((await getAvatarPack(workspace, "shared", "workspace")).avatars.artist?.label).toBe("Local");
    expect((await getAvatarPack(workspace, "shared", "global")).avatars.artist?.label).toBe("Global");
    await expect(saveAvatarBindings(workspace, { scope: "global", active_pack_id: "local-only", bindings: {} })).rejects.toThrow("unavailable in this scope");
    await Promise.all([
      saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "shared", bindings: { lead: null, "Model:Provider/Flash": "artist" } }),
      saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "shared", bindings: { "native:team-worker": "artist" } }),
    ]);
    const selected = await getAvatarPlane(workspace);
    expect(selected.avatars.artist?.label).toBe("Local");
    expect(selected.bindings).toEqual({ lead: "artist", "model:provider/flash": "artist", "ext:coder": "artist", "native:team-worker": "artist" });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: null, bindings: { "model:provider/flash": null } });
    expect((await getAvatarPlane(workspace)).avatars.artist?.label).toBe("Global");
    expect((await getAvatarSettings(workspace)).workspace).not.toHaveProperty("activePackId");
    writeJson(join(project, "avatar-bindings.json"), { activePackId: "missing-pack", bindings: {} });
    expect((await getAvatarPlane(workspace)).activePackId).toBe("shared");
  });

  it("reuses identical pack images without reusing workspace bindings, pack rules, or fallback artwork", async () => {
    const otherWorkspace = join(scratch, "other-workspace");
    const otherProject = join(otherWorkspace, ".agent-team");
    const packId = "shared-art";
    const first = png(40);
    const second = png(42);
    const entries = { first: { src: "first.png" }, second: { src: "second.png" } };
    const images = { "first.png": first, "second.png": second };
    const localFallback = png(46);
    const otherFallback = png(48);
    for (const [root, target, fallback] of [[project, "first", localFallback], [otherProject, "second", otherFallback]] as const) {
      pack(root, packId, entries, images, { modelBindings: {
        aliases: { alias: target }, patterns: { "family-*": target }, roles: { native: target },
      } });
      const legacy = join(root, "avatars");
      writeJson(join(legacy, "avatars.json"), { defaultSize: fallback.readUInt32BE(16), mapping: { legacy: { src: "legacy.png" } } });
      writeFileSync(join(legacy, "legacy.png"), fallback);
    }
    await saveAvatarBindings(workspace, { scope: "global", active_pack_id: null, bindings: { "ext:editor": "first" } });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: packId, bindings: { "ext:editor": "legacy" } });
    await saveAvatarBindings(otherWorkspace, { scope: "workspace", active_pack_id: packId, bindings: {} });

    const editor = { id: "ext:editor", kind: "external", avatar_key: "default" } as const;
    const alias = { ...editor, id: "ext:alias-test", model_alias: "alias" };
    const pattern = { ...editor, id: "ext:pattern-test", model_name: "family-v2" };
    const native = { ...editor, id: "native:runner", kind: "native" } as const;
    type Plane = Awaited<ReturnType<typeof getAvatarPlane>>;
    const resolved = (plane: Plane, member: Parameters<typeof resolveAvatar>[0]) =>
      resolveAvatar(member, new Map(Object.entries(plane.avatars)), plane.bindings, plane.packBindings);

    const a = await getAvatarPlane(workspace);
    const b = await getAvatarPlane(otherWorkspace);
    for (const plane of [a, b]) {
      expect(plane.activePackId).toBe(packId);
      expect(plane.avatars.first?.src).toBe(uri(first));
      expect(plane.avatars.second?.src).toBe(uri(second));
    }
    for (const member of [alias, pattern, native]) {
      expect(resolved(a, member)?.asset.src).toBe(uri(first));
      expect(resolved(b, member)?.asset.src).toBe(uri(second));
    }
    expect(resolved(a, editor)?.asset.src).toBe(uri(localFallback));
    expect(resolved(b, editor)?.asset.src).toBe(uri(first));

    await saveAvatarBindings(workspace, { scope: "global", active_pack_id: null, bindings: { "ext:editor": "second" } });
    expect(resolved(await getAvatarPlane(otherWorkspace), editor)?.asset.src).toBe(uri(second));
    expect(resolved(await getAvatarPlane(workspace), editor)?.asset.src).toBe(uri(localFallback));
    await saveAvatarBindings(otherWorkspace, { scope: "workspace", active_pack_id: packId, bindings: { "ext:editor": "legacy" } });
    expect(resolved(await getAvatarPlane(otherWorkspace), editor)?.asset.src).toBe(uri(otherFallback));

    const replacement = png(44);
    writeFileSync(join(otherProject, "avatar-packs", packId, "second.png"), replacement);
    expect(resolved(await getAvatarPlane(otherWorkspace), alias)?.asset.src).toBe(uri(replacement));
    expect(resolved(await getAvatarPlane(workspace), alias)?.asset.src).toBe(uri(first));
  });

  it("preserves and edits a UTF-8 BOM legacy binding file", async () => {
    const file = join(project, "avatar-bindings.json");
    const previous = { bindings: { lead: "gemini", "native:team-worker": "claude" }, note: "keep" };
    mkdirSync(project, { recursive: true });
    writeFileSync(file, "\uFEFF" + JSON.stringify(previous), "utf8");
    expect((await getAvatarSettings(workspace)).workspace.bindings).toEqual(previous.bindings);
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "chibi-doll", bindings: { lead: "deepseek" } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      activePackId: "chibi-doll", bindings: { lead: "deepseek", "native:team-worker": "claude" }, note: "keep",
    });
  });

  it("retains legacy artwork and sheets when an active v2 image is invalid", async () => {
    const base = png();
    const sheet = png(128, 64);
    const legacy = join(global, "avatars");
    writeJson(join(legacy, "avatars.json"), { mapping: {
      artist: { label: "Legacy", src: "base.png", mode: "spritesheet", sprites: { coding: { src: "coding.png", frames: 2, fps: 6 } } },
    } });
    writeFileSync(join(legacy, "base.png"), base);
    writeFileSync(join(legacy, "coding.png"), sheet);
    pack(project, "broken-art", { artist: { label: "Broken", src: "invalid.png" } }, { "invalid.png": Buffer.from("not image") });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "broken-art", bindings: { lead: "artist" } });
    const result = await getAvatarPlane(workspace);
    expect(result.avatars.artist).toMatchObject({ label: "Legacy", src: uri(base), sprites: { coding: { src: uri(sheet) } } });
    expect((await getAvatarPack(workspace, "broken-art", "workspace")).avatars.artist).toBeUndefined();
  });

  it("prioritizes explicitly bound artwork within the serialized transport limit", async () => {
    const large = png(256, 256, 127 * 1024);
    const avatars = Object.fromEntries(["a", "b", "c", "z"].map((key) => [key, { src: "large.png", label: "长".repeat(128) }]));
    pack(project, "large-art", avatars, { "large.png": large });
    const alias = `model:${"a".repeat(253)}/xx`;
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "large-art", bindings: { [alias]: "z" } });
    const plane = await getAvatarPlane(workspace);
    expect(plane.bindings[alias]).toBe("z");
    expect(plane.avatars.z?.src).toBe(uri(large));
    expect(plane.avatars.default).toBeDefined();
    expect(plane.avatars.c).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(plane))).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.resultBytes);
    expect(Buffer.byteLength(JSON.stringify(await getAvatarPack(workspace, "large-art")))).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.resultBytes);
  });

  it("pages eight large bases before state sheets and returns every valid image within the byte cap", async () => {
    const base = png(256, 256, 90 * 1024);
    const sheet = png(192, 64, 91 * 1024);
    const files = { "large.png": base, "sheet.png": sheet };
    const keys = ["actor-a", "actor-b", "actor-c", "actor-d", "actor-e", "actor-f", "actor-g", "actor-z"];
    const states = ACTIVITY_STATES.map((state, i) => [state, { src: "sheet.png", frames: 3, fps: i + 1 }] as const);
    const manifest = Object.fromEntries(keys.map((key) => [key, {
      src: "large.png", label: `${key}: ${"华".repeat(115)}`, mode: "spritesheet",
      sprites: Object.fromEntries(key === "actor-z" ? states : states.slice(0, 2)),
    }]));
    pack(project, "crowded", { ...manifest, "actor-aa": { src: "missing.png" } }, files, {
      modelBindings: { roles: { native: "actor-b" } },
    });
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: "crowded", bindings: { lead: "actor-z" } });

    async function walk(readPage: (cursor: number) => Promise<AvatarAssetPage>) {
      const assets = new Map<string, AvatarAsset>();
      let cursor = 0;
      let pageCount = 0;
      let sheetPages = 0;
      let repeatedBases = 0;
      while (true) {
        expect(++pageCount).toBeLessThan(40);
        const page = await readPage(cursor);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.resultBytes);
        expect(Object.keys(page.avatars).length).toBeGreaterThan(0);
        expect(page.avatars["actor-aa"]).toBeUndefined();
        if (Object.values(page.avatars).some((asset) => asset.sprites !== undefined)) sheetPages++;
        for (const [key, asset] of Object.entries(page.avatars)) {
          const previous = assets.get(key);
          if (previous !== undefined) {
            repeatedBases++;
            const { mode: nextMode, sprites: nextSheets, ...nextBase } = asset;
            const { mode: prevMode, sprites: prevSheets, ...prevBase } = previous;
            expect(nextBase).toEqual(prevBase);
            expect(nextMode).toBe("spritesheet");
            expect(Object.keys(nextSheets!).filter((state) => Object.hasOwn(prevSheets ?? {}, state))).toEqual([]);
            assets.set(key, { ...nextBase, mode: nextMode, sprites: { ...prevSheets, ...nextSheets } });
          } else {
            assets.set(key, asset);
          }
        }
        if (sheetPages > 0) expect(keys.every((key) => assets.has(key))).toBe(true);
        if (page.nextCursor === undefined) break;
        expect(Number.isInteger(page.nextCursor)).toBe(true);
        expect(page.nextCursor).toBeGreaterThan(cursor);
        expect(page.nextCursor).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.pageCursorMax);
        cursor = page.nextCursor;
      }
      expect(sheetPages).toBeGreaterThan(2);
      expect(repeatedBases).toBeGreaterThan(0);
      for (const key of keys) {
        const asset = assets.get(key);
        expect(asset?.src).toBe(uri(base));
        expect(asset?.mode).toBe("spritesheet");
        expect(asset?.sprites).toEqual(Object.fromEntries((key === "actor-z" ? states : states.slice(0, 2))
          .map(([state, { frames, fps }]) => [state, { src: uri(sheet), frames, fps }])));
      }
      return assets;
    }

    const first = await getAvatarPlane(workspace);
    expect(Object.keys(first.avatars).slice(0, 3)).toEqual(["default", "actor-z", "actor-b"]);
    expect(first.nextCursor).toBeDefined();
    expect((await walk((cursor) => getAvatarPlane(workspace, cursor))).has("default")).toBe(true);
    expect((await walk((cursor) => getAvatarPack(workspace, "crowded", "workspace", cursor))).size).toBe(keys.length);
  });

  it("rejects invalid page cursors and terminates cleanly beyond the last asset", async () => {
    pack(project, "bounded", { artist: { src: "normal.png" } }, { "normal.png": png() });
    for (const cursor of [-1, 1.5, NaN, Infinity, AVATAR_PACK_LIMITS.pageCursorMax + 1]) {
      await expect(getAvatarPlane(workspace, cursor)).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
      await expect(getAvatarPack(workspace, "bounded", "workspace", cursor)).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    }
    const max = AVATAR_PACK_LIMITS.pageCursorMax;
    expect(await getAvatarPlane(workspace, max)).toMatchObject({ avatars: {}, activePackId: "chibi-doll", bindings: {} });
    expect(await getAvatarPack(workspace, "bounded", "workspace", max)).toEqual({ avatars: {} });
  });
});

describe("avatar upload", () => {
  it("stores a main image and state sheet and preserves concurrent uploads and retry results", async () => {
    const base = png(160, 128);
    const sheet = png(192, 64);
    const args = fixtureUpload({ png: base.toString("base64"), sprites: { reading: { png: sheet.toString("base64"), frames: 3, fps: 30 } } });
    await Promise.all([uploadAvatar(workspace, args), uploadAvatar(workspace, fixtureUpload({ avatar_key: "reviewer", label: "Reviewer" }))]);
    const directory = join(project, "avatar-packs", args.pack_id);
    const filenames = readdirSync(directory).sort();
    await uploadAvatar(workspace, args);
    expect(readdirSync(directory).sort()).toEqual(filenames);
    const settings = await getAvatarSettings(workspace);
    expect(settings.packs).toContainEqual({ id: args.pack_id, name: "Portrait Lab", scope: "workspace" });
    const { avatars } = await getAvatarPack(workspace, args.pack_id, "workspace");
    expect(avatars.artist).toMatchObject({ src: uri(base), displayMode: "sprite", rendering: "smooth", mode: "spritesheet",
      sprites: { reading: { src: uri(sheet), frames: 3, fps: 30 } },
    });
    expect(avatars.reviewer?.label).toBe("Reviewer");
    expect((await getAvatarPlane(workspace)).activePackId).toBe("chibi-doll");
    await expect(getAvatarPack(workspace, args.pack_id, "global")).rejects.toThrow("unavailable in this scope");
  });

  it("rejects unsafe IDs, broken and oversized PNGs, and invalid sheets before making a pack", async () => {
    const oversized = png(64, 64, AVATAR_PACK_LIMITS.pngBytes).toString("base64");
    const da = png(192, 64, 126 * 1024).toString("base64");
    const triples = { coding: { png: da, frames: 3, fps: 5 }, reading: { png: da, frames: 3, fps: 5 }, idle: { png: da, frames: 3, fps: 5 } };
    for (const [changes, error] of [
      [{ pack_id: "../outside" }, "writable pack ID"],
      [{ pack_id: "style2-chibi-doll" }, "writable pack ID"],
      [{ pack_id: "community-vendor-logos" }, "writable pack ID"],
      [{ png: uri(png()) }, "base64 PNG"],
      [{ png: Buffer.from("not a PNG").toString("base64") }, "complete static PNG"],
      [{ png: png().subarray(0, 33).toString("base64") }, "complete static PNG"],
      [{ png: oversized }, "128 KiB"],
      [{ png: png(513, 64).toString("base64") }, "at most 512 px"],
      [{ sprites: { reading: { png: png(120, 64).toString("base64"), frames: 2, fps: 5 } } }, "horizontal square frames"],
      [{ sprites: { reading: { png: png(128, 64).toString("base64"), frames: 2, fps: 31 } } }, "1–30 fps"],
      [{ sprites: triples }, "352 KiB"],
    ] as const) {
      await expect(uploadAvatar(workspace, fixtureUpload(changes))).rejects.toThrow(error);
    }
    expect(existsSync(join(project, "avatar-packs"))).toBe(false);
  });

  it("keeps the previous manifest and rolls back newly published files if upload fails partway", async () => {
    const args = fixtureUpload();
    await uploadAvatar(workspace, args);
    const directory = join(project, "avatar-packs", args.pack_id);
    const base = png(128, 128);
    const hash = createHash("sha256").update(base).digest("hex");
    writeFileSync(join(directory, `image-${hash}.png`), "unsafe file");
    const files = readdirSync(directory).sort();
    const manifest = readFileSync(join(directory, "pack.json"));
    await expect(uploadAvatar(workspace, fixtureUpload({
      avatar_key: "broken", png: base.toString("base64"), sprites: { coding: { png: png(128, 64).toString("base64"), frames: 2, fps: 6 } },
    }))).rejects.toThrow("existing avatar image path is unsafe");
    expect(readdirSync(directory).sort()).toEqual(files);
    expect(readFileSync(join(directory, "pack.json"))).toEqual(manifest);
    expect((await getAvatarPack(workspace, args.pack_id)).avatars.artist).toBeDefined();
  });

  it("keeps ordinary uploads available when the optional sharp runtime is missing", async () => {
    vi.resetModules();
    vi.doMock("node:module", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:module")>();
      return {
        ...actual,
        createRequire: () => () => { throw new Error("Cannot find optional module sharp"); },
      };
    });
    try {
      const backend = await import("../src/ui/avatar-settings");
      expect((await backend.getAvatarSettings(workspace)).pixelationAvailable).toBe(false);
      await expect(backend.uploadAvatar(workspace, fixtureUpload({ pixelate: true }))).rejects.toThrow("pixelation is unavailable");
      expect(existsSync(join(project, "avatar-packs"))).toBe(false);
      const args = fixtureUpload();
      await backend.uploadAvatar(workspace, args);
      expect((await backend.getAvatarPack(workspace, args.pack_id)).avatars.artist?.src).toBe(`data:image/png;base64,${args.png}`);
    } finally {
      vi.doUnmock("node:module");
      vi.resetModules();
    }
  });

  it("pixelates locally when sharp is available and keeps the original out of the plane", async () => {
    const image = png(600, 128);
    const args = fixtureUpload({ rendering: "pixelated", pixelate: true, png: image.toString("base64") });
    if (!(await getAvatarSettings(workspace)).pixelationAvailable) {
      await expect(uploadAvatar(workspace, args)).rejects.toThrow("pixelation is unavailable");
      expect(existsSync(join(project, "avatar-packs"))).toBe(false);
      return;
    }
    await uploadAvatar(workspace, args);
    await saveAvatarBindings(workspace, { scope: "workspace", active_pack_id: args.pack_id, bindings: {} });
    const plane = await getAvatarPlane(workspace);
    const imageData = Buffer.from(plane.avatars.artist!.src.split(",")[1]!, "base64");
    expect([imageData.readUInt32BE(16), imageData.readUInt32BE(20)]).toEqual([64, 64]);
    expect(JSON.stringify(plane)).not.toContain(uri(image));
    expect(await getAvatarPortrait(workspace, "artist", args.pack_id)).toEqual({ src: uri(image) });
  });
});

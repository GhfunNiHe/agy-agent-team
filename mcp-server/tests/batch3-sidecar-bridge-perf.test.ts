import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import { TranscriptStore, type TranscriptPage } from "../src/external/transcripts.js";
import { loadModelRegistry } from "../src/external/config.js";
import { createWebRedactor } from "../src/external/web-config.js";
import { createMcpAppFixture } from "./mcp-app-fixture.js";
import { validateExternal as sharedValidator } from "../src/tools/shared.js";
import { uiScopeArgs } from "../src/tools/ui-common.js";
import { uiAvatarUploadArgs } from "../src/tools/ui-tools.js";
import { validateExternal } from "../src/tools/validate.js";
import { avatarUploadArgs } from "../src/ui/avatar-upload-schema.js";
import { ACTIVITY_STATES, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS } from "../src/ui/contract.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const identity = (text: string): string => text;
const stamp = "2025-02-01T00:00:00.000Z";
const roots: string[] = [];
const apps: ReturnType<typeof createMcpAppFixture>[] = [];

async function fixture(stateDir = ".agent-team") {
  const top = await fs.mkdtemp(join(tmpdir(), "bridge-batch3-"));
  roots.push(top);
  const workspace = await fs.realpath(top);
  const home = join(workspace, "home");
  await fs.mkdir(home);
  const env = { AGENT_TEAM_WORKSPACE_ROOT: workspace };
  const app = createMcpAppFixture({ workspaceRoot: workspace, stateDir, env, home });
  apps.push(app);
  return { workspace, home, env, app };
}

async function write(path: string, body: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, body, { mode: 0o600 });
}

const line = (index: number, text: string): string => JSON.stringify({
  index, role: "user", at: stamp, blocks: [{ kind: "text", text }],
}) + "\n";

const entryTexts = (result: Record<string, unknown> | TranscriptPage): string[] =>
  (result.entries as TranscriptPage["entries"]).map((entry) => entry.blocks[0]!.text);

afterEach(async () => {
  try {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  } finally {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5 })));
  }
});

describe("MCP avatar schema and transcript store caching", () => {
  it("retains the MCP upload export and validates the strict payload in App dispatch", async () => {
    const { app } = await fixture();
    const png = (await fs.readFile(join(repo, "mcp-server/src/assets/avatar-packs/chibi-doll/kimi.png"))).toString("base64");
    const upload = {
      pack_id: "test-pack", avatar_key: "test-avatar", label: "Fixture avatar", accent: "#aa9911",
      display_mode: "portrait", rendering: "smooth", png,
    };
    // Independent copy of the pre-extraction MCP descriptor, including required
    // token, scope default, PNG bounds and nested strict-state sheet fields.
    const legacyPng = z.string().min(4).max(AVATAR_PACK_LIMITS.pngBase64Chars).regex(/^[A-Za-z0-9+/]+={0,2}$/u);
    const legacy = uiScopeArgs.extend({
      pack_id: z.string().regex(AVATAR_PACK_ID_PATTERN), pack_name: z.string().min(1).max(128).optional(),
      avatar_key: z.string().regex(AVATAR_KEY_PATTERN), label: z.string().min(1).max(128),
      accent: z.string().regex(/^#[0-9a-f]{6}$/iu), display_mode: z.enum(["portrait", "sprite"]),
      rendering: z.enum(["smooth", "pixelated"]), png: legacyPng, pixelate: z.boolean().optional(),
      sprites: z.partialRecord(z.enum(ACTIVITY_STATES), z.strictObject({
        png: legacyPng, frames: z.int().min(2).max(16), fps: z.number().min(1).max(30),
      })).optional(),
    });
    expect(sharedValidator).toBe(validateExternal);
    expect(z.toJSONSchema(uiAvatarUploadArgs, { io: "input" })).toStrictEqual(z.toJSONSchema(legacy, { io: "input" }));
    expect(uiAvatarUploadArgs.safeParse(upload).success).toBe(false);
    expect(uiAvatarUploadArgs.parse({ ...upload, view_token: "v".repeat(43) })).toEqual({
      ...upload, scope: "global", view_token: "v".repeat(43),
    });
    expect(avatarUploadArgs.parse(upload)).toEqual({ ...upload, scope: "global" });
    const args = { ...upload, scope: "workspace" };
    await app.call("fixture", "team_ui_avatar_upload", args);
    await expect(app.call("fixture", "team_ui_avatar_pack_get", {
      pack_id: upload.pack_id, pack_scope: "workspace",
    })).resolves.toMatchObject({ avatars: { [upload.avatar_key]: { label: upload.label, accent: upload.accent } } });
    for (const bad of [{ unexpected: true }, { accent: "red" }, { png: "a!b=" },
      { sprites: { not_a_state: { png, frames: 2, fps: 10 } } },
      { sprites: { thinking: { png, frames: 1, fps: 10 } } },
      { sprites: { thinking: { png, frames: 2, fps: 10, spare: true } } }]) {
      expect(legacy.omit({ view_token: true }).safeParse({ ...upload, ...bad }).success).toBe(false);
      await expect(app.call("fixture", "team_ui_avatar_upload", { ...args, ...bad })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    }
  });

  it("hashes the cached prefix and reads only the appended tail, then applies rotated model and Web credentials to every page", async () => {
    const { workspace, home, env } = await fixture(".scratch");
    const config = join(home, ".gemini", "config", "agent-team");
    // Deliberate test markers without a recognizable credential shape. Only the
    // explicit config makes them redactable, even in an unchanged transcript.
    const modelMarker = ["model", "rotation", "fixture"].join(" ");
    const webMarker = ["web", "rotation", "fixture"].join(" ");
    const configure = async (model: string, web: string) => {
      await write(join(config, "models.json"), JSON.stringify({ models: { fixture: {
        protocol: "openai-completions", baseUrl: "https://model.example.test/v1", modelId: "fixture-model", apiKey: model,
      } } }));
      await write(join(config, "web-tools.json"), JSON.stringify({ search: [{
        kind: "search", id: "fixture", displayName: "Fixture search", endpoint: "https://search.example.test/find",
        method: "POST", authType: "bearer", resultsPath: "results", apiKey: web,
      }] }));
    };
    await configure(modelMarker.replace("rotation", "previous"), webMarker.replace("rotation", "previous"));
    const args = { workspace_root: workspace, board_id: "fixture", member_id: "ext:reader" };
    const store = new TranscriptStore(workspace, args.board_id, args.member_id, identity, ".scratch");
    const prefix = "z".repeat(16 * 1024 - "[redacted]".length);
    const seed = Array.from({ length: 350 }, (_, i) => line(i, "base ".repeat(180))).join("") + line(350, prefix + modelMarker);
    const tail = line(351, webMarker);
    await write(store.filePath, seed);
    const opener = await fs.open(store.filePath, "r");
    type PositionalRead = (buffer: Buffer, offset: number, length: number, position: number) =>
      Promise<{ bytesRead: number; buffer: Buffer }>;
    const prototype: { read: PositionalRead } = Object.getPrototypeOf(opener);
    await opener.close();
    const read = prototype.read;
    const fileReads: Array<[position: number, bytes: number]> = [];
    vi.spyOn(prototype, "read").mockImplementation(async function (this: typeof opener, ...params) {
      const result = await read.call(this, ...params);
      fileReads.push([params[3], result.bytesRead]);
      return result;
    });
    const page = ({ tail, after_index, before_index, limit }: {
      tail?: boolean; after_index?: number; before_index?: number; limit: number;
    }) => {
      const model = loadModelRegistry(workspace, { env, globalConfigPath: join(config, "models.json") });
      const redact = createWebRedactor({ workspaceRoot: workspace, env, home }, model.redact);
      return tail ? store.readTail(limit, redact) : before_index !== undefined
        ? store.readBefore(before_index, limit, redact) : store.read(after_index, limit, redact);
    };
    const seedBytes = Buffer.byteLength(seed);
    const tailBytes = Buffer.byteLength(tail);
    const [initialText] = entryTexts(await page({ tail: true, limit: 1 }));
    expect(initialText?.length).toBe(16 * 1024);
    expect(initialText?.slice(prefix.length)).toBe(modelMarker.slice(0, "[redacted]".length));
    expect(fileReads).toEqual([[0, seedBytes]]);
    await fs.appendFile(store.filePath, tail);
    fileReads.length = 0;
    expect(entryTexts(await page({ tail: true, limit: 1 }))).toEqual([webMarker]);
    expect(fileReads.length).toBeGreaterThan(2);
    expect(fileReads[0]![0]).toBe(0);
    expect(fileReads.slice(0, -1).reduce((sum, [, bytes]) => sum + bytes, 0)).toBe(seedBytes);
    expect(fileReads.at(-1)).toEqual([seedBytes, tailBytes]);

    const before = await fs.stat(store.filePath, { bigint: true });
    await configure(modelMarker, webMarker);
    for (const window of [{ tail: true }, { after_index: 349 }, { before_index: 352 }]) {
      fileReads.length = 0;
      const current = await page({ ...window, limit: 2 });
      const [modelText, webText] = entryTexts(current);
      expect(modelText?.startsWith(prefix)).toBe(true);
      expect(modelText?.slice(prefix.length)).toBe("[redacted]");
      expect(webText).toBe("[redacted]");
      expect(current).toMatchObject({ first_index: 0, latest_index: 351 });
      expect(fileReads.length).toBeGreaterThan(1);
      expect(fileReads.reduce((sum, [, bytes]) => sum + bytes, 0)).toBe(seedBytes + tailBytes);
      Object.assign((current.entries as TranscriptPage["entries"])[0]!.blocks[0]!, { text: "mutation" });
    }
    const after = await fs.stat(store.filePath, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    console.info(`[Transcript store] verified ${seedBytes} prefix bytes, parsed ${tailBytes} appended bytes; rotation over unchanged transcript verified in 3 page modes`);
  });

  it("uses the default redactor only when no override is passed and never caches returned objects", async () => {
    const { workspace } = await fixture();
    const store = new TranscriptStore(workspace, "fixture", "ext:reader", (text) => text.replaceAll("first", "default"));
    await write(store.filePath, line(0, "first second"));
    const override = (text: string) => text.replaceAll("second", "override");
    const page = await store.read(undefined, undefined, override);
    expect(entryTexts(page)).toEqual(["first override"]);
    Object.assign(page.entries[0]!.blocks[0]!, { text: "mutation" });
    expect(entryTexts(await store.readTail())).toEqual(["default second"]);
    expect(entryTexts(await store.readBefore(1, undefined, override))).toEqual(["first override"]);
  });
});

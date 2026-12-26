import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BUILTIN_PACK_ID, LEGACY_REMOVED_PACK_IDS, findAvatarPack, listAvatarPacks,
} from "../src/ui/avatar-packs.js";
import { getAvatarPlane, getAvatarSettings, uploadAvatar } from "../src/ui/avatar-settings.js";
import type { AvatarAsset } from "../src/ui/contract.js";
import {
  STANDARD_AVATAR_KEYS, matchStandardAvatarKey, resolveAvatar,
  topologyDisplayName, topologySubtitle,
} from "../src/ui/display-helpers.js";

let scratch = "";
let workspace = "";
let home = "";
const savedEnv: Record<string, string | undefined> = {};

function makeAsset(label: string): AvatarAsset {
  return {
    label,
    accent: "#6e9bff",
    mode: "single",
    src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
    size: 64,
    displayMode: "sprite",
    rendering: "smooth",
  };
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "agent-team-m3-")));
  workspace = join(scratch, "workspace");
  home = join(scratch, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    savedEnv[key] = process.env[key];
    process.env[key] = home;
  }
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("M3: legacy avatar pack removal and smooth fallback", () => {
  it("lists both builtin packs (chibi-doll default first) and physically omits style1-bust & style2-chibi-doll", async () => {
    const packs = await listAvatarPacks(workspace);
    const builtins = packs.filter((pack) => pack.scope === "builtin");
    expect(builtins.map((pack) => pack.id)).toEqual([DEFAULT_BUILTIN_PACK_ID, "community-vendor-logos"]);
    expect(DEFAULT_BUILTIN_PACK_ID).toBe("chibi-doll");
    for (const removed of LEGACY_REMOVED_PACK_IDS) {
      expect(await findAvatarPack(workspace, removed, "builtin")).toBeNull();
    }
    expect(await findAvatarPack(workspace, "community-vendor-logos", "builtin")).not.toBeNull();
    expect(existsSync(resolve("mcp-server/src/assets/avatar-packs/style1-bust"))).toBe(false);
    expect(existsSync(resolve("mcp-server/src/assets/avatar-packs/style2-chibi-doll"))).toBe(false);
    expect(existsSync(resolve("mcp-server/src/assets/avatar-packs/chibi-doll/pack.json"))).toBe(true);
    expect(existsSync(resolve("mcp-server/src/assets/avatar-packs/community-vendor-logos/pack.json"))).toBe(true);
    expect(existsSync(resolve("mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt"))).toBe(true);
    // Enabling the second built-in pack is opt-in: the default resolves to chibi-doll.
    expect((await getAvatarSettings(workspace)).effectivePackId).toBe("chibi-doll");
  });

  it("smoothly falls back to chibi-doll when historical workspace or global configs reference removed packs", async () => {
    const projectBindings = join(workspace, ".agent-team", "avatar-bindings.json");
    const globalBindings = join(home, ".gemini", "config", "agent-team", "avatar-bindings.json");
    mkdirSync(join(workspace, ".agent-team"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config", "agent-team"), { recursive: true });

    for (const staleId of ["builtin", "style1-bust", "style2-chibi-doll", "deleted-custom-pack"]) {
      writeFileSync(projectBindings, JSON.stringify({ activePackId: staleId, bindings: {} }), "utf8");
      writeFileSync(globalBindings, JSON.stringify({ activePackId: staleId, bindings: {} }), "utf8");
      const settings = await getAvatarSettings(workspace);
      expect(settings.effectivePackId).toBe("chibi-doll");
      const plane = await getAvatarPlane(workspace);
      expect(plane.activePackId).toBe("chibi-doll");
      expect(Object.keys(plane.avatars)).toEqual(expect.arrayContaining(["default", "claude", "gemini"]));
    }
  });

  it("rejects uploading a PNG into the bundled chibi-doll pack ID to prevent undeletable shadows", async () => {
    await expect(uploadAvatar(workspace, {
      scope: "workspace",
      pack_id: "chibi-doll",
      pack_name: "Shadow",
      avatar_key: "artist",
      label: "Artist",
      accent: "#112233",
      display_mode: "sprite",
      rendering: "smooth",
      png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==",
    })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
  });
});

describe("M3: standard avatar key global fallback", () => {
  it("exports all 12 standard keys and matches model families with zero packBindings", () => {
    expect(STANDARD_AVATAR_KEYS).toEqual([
      "gemini", "claude", "openai", "deepseek", "kimi",
      "qwen", "zai", "grok", "minimax", "llama", "hunyuan", "default",
    ]);

    const avatars = new Map<string, AvatarAsset>(
      STANDARD_AVATAR_KEYS.map((key) => [key, makeAsset(key)]),
    );

    const cases: readonly (readonly [string, string])[] = [
      ["google/gemini-2.5-pro", "gemini"],
      ["anthropic/claude-sonnet-4", "claude"],
      ["a6api/gpt-6.2-sol", "openai"],
      ["openai/o3-mini", "openai"],
      ["a6api/deepseek-v4.1-flash-1017", "deepseek"],
      ["moonshot/kimi-k2", "kimi"],
      ["dashscope/qwen3-coder", "qwen"],
      ["zhipu/glm-4.5", "zai"],
      ["xai/grok-3", "grok"],
      ["minimax/abab6.5", "minimax"],
      ["meta/llama-4-scout", "llama"],
      ["tencent/hunyuan-turbo", "hunyuan"],
      ["relay/hy4", "hunyuan"],
      ["relay/hy-4-turbo", "hunyuan"],
      ["hy4free", "hunyuan"],
      ["custom/unknown-model-xyz", "default"],
      ["custom/python-coder", "default"],
      ["custom/hybrid-reasoning", "default"],
    ];

    for (const [alias, expected] of cases) {
      const resolved = resolveAvatar(
        { id: "ext:worker-1", kind: "external", model_alias: alias, model_name: alias, avatar_key: "" },
        avatars,
        {},
        {},
      );
      expect(resolved?.key, `expected ${alias} -> ${expected}`).toBe(expected);
    }

    expect(matchStandardAvatarKey("a6api/ds-coder")).toBe("deepseek");
    expect(matchStandardAvatarKey("relay/hy4")).toBe("hunyuan");
    expect(matchStandardAvatarKey("python-3")).toBeUndefined();
    expect(matchStandardAvatarKey("hybrid-v2")).toBeUndefined();
    expect(matchStandardAvatarKey("unknown/plain")).toBeUndefined();
  });
});

describe("M3: topology short-name display & subtitle origin prefix", () => {
  it("prefers teammate short name (stripping ext:/native:) and strips provider/ when falling back to model alias", () => {
    expect(topologyDisplayName({
      id: "lead", kind: "lead", label: "Team Lead", model_alias: undefined, model_name: undefined,
    })).toBe("Team Lead");

    expect(topologyDisplayName({
      id: "ext:ds-net-tests", kind: "external", label: "ext:ds-net-tests",
      model_alias: "a6api/deepseek-v4.1-flash-1017", model_name: "deepseek-v4.1-flash-1017",
    })).toBe("ds-net-tests");

    // When label repeats the provider-prefixed alias, prefer short teammate id
    expect(topologyDisplayName({
      id: "ext:ds-runtime-guards", kind: "external", label: "a6api/deepseek-v4.1-flash-1017",
      model_alias: "a6api/deepseek-v4.1-flash-1017", model_name: "deepseek-v4.1-flash-1017",
    })).toBe("ds-runtime-guards");

    // When only a provider-prefixed alias exists (and id is a UUID), strip provider/
    expect(topologyDisplayName({
      id: "ext:12345678-1234-4123-8123-1234567890ab", kind: "external",
      label: "a6api/deepseek-v4.1-flash-1017",
      model_alias: "a6api/deepseek-v4.1-flash-1017", model_name: undefined,
    })).toBe("deepseek-v4.1-flash-1017");

    // UUID-valued label falls back to short teammate id or stripped model tail
    expect(topologyDisplayName({
      id: "ext:ds-worker", kind: "external",
      label: "12345678-1234-4123-8123-1234567890ab",
      model_alias: "a6api/deepseek-v4.1-flash-1017", model_name: undefined,
    })).toBe("ds-worker");

    expect(topologyDisplayName({
      id: "ext:12345678-1234-4123-8123-1234567890ab", kind: "external",
      label: "12345678-1234-4123-8123-1234567890ab",
      model_alias: "a6api/deepseek-v4.1-flash-1017", model_name: undefined,
    })).toBe("deepseek-v4.1-flash-1017");

    // Native teammate short name
    expect(topologyDisplayName({
      id: "native:team-reviewer", kind: "native", label: "team-reviewer",
      model_alias: undefined, model_name: undefined,
    })).toBe("team-reviewer");
  });

  it("prefixes line-2 subtitle with 原生 · or 外部 · for teammates and leaves Lead clean", () => {
    expect(topologySubtitle({ kind: "lead" }, { subject: "统筹 M3 验收" })).toBe("统筹 M3 验收");
    expect(topologySubtitle({ kind: "native" }, { subject: "检查拓扑连线" })).toBe("原生 · 检查拓扑连线");
    expect(topologySubtitle({ kind: "external", model_alias: "a6api/deepseek-chat" })).toBe("外部 · deepseek");
    expect(topologySubtitle({ kind: "external" })).toBe("外部 · 无任务");
  });
});

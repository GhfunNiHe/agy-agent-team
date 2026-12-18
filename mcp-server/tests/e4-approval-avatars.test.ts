import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvalSettings, setApprovalMode } from "../src/approval";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge";
import { getAvatarPack } from "../src/ui/avatar-settings";
import { abortAvatarPackImport, beginAvatarPackImport, commitAvatarPackImport, uploadAvatarPackFiles } from "../src/ui/avatar-pack-import";
import { isSafeSourceName } from "../src/ui/avatars";

const previousEnv = {
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  AGENT_TEAM_APPROVAL_MODE: process.env.AGENT_TEAM_APPROVAL_MODE,
};

function restoreEnv(key: keyof typeof previousEnv): void {
  const value = previousEnv[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

let scratch: string;
let ambientHome: string;
let homeA: string;
let homeB: string;
let workspace: string;
const view = "a".repeat(43);

function writeJson(path: string, body: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(body));
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function globalConfig(home: string): string {
  return join(home, ".gemini", "config", "agent-team", "config.json");
}

function workspaceConfig(): string {
  return join(workspace, ".agent-team", "config.json");
}

function pngChunk(name: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

function png(width = 32, height = width): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "agy-e4-approval-avatars-"));
  ambientHome = join(scratch, "ambient-home");
  homeA = join(scratch, "home-a");
  homeB = join(scratch, "home-b");
  workspace = join(scratch, "workspace");
  for (const directory of [ambientHome, homeA, homeB, workspace]) mkdirSync(directory);
  writeJson(globalConfig(ambientHome), { approvalMode: "follow-host" });
  writeJson(globalConfig(homeA), { approvalMode: "strict" });
  process.env.USERPROFILE = ambientHome;
  process.env.HOME = ambientHome;
  delete process.env.AGENT_TEAM_APPROVAL_MODE;
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

afterAll(() => {
  restoreEnv("USERPROFILE");
  restoreEnv("HOME");
  restoreEnv("AGENT_TEAM_APPROVAL_MODE");
});

describe("P3-3 approval home scoping", () => {
  it("approvalSettings uses the supplied home for status and both scope fields", async () => {
    const noEnv = { env_mode: null, env_state: "missing" };
    expect(approvalSettings(workspace, homeA)).toEqual({
      mode: "strict", source: "global", workspace_mode: null, global_mode: "strict",
      ...noEnv, workspace_state: "missing", global_state: "valid", constraint: "global_strict_floor",
    });
    expect(approvalSettings(workspace, homeB)).toEqual({
      mode: "follow-host", source: "default", workspace_mode: null, global_mode: null,
      ...noEnv, workspace_state: "missing", global_state: "missing", constraint: null,
    });
    expect(approvalSettings(workspace)).toEqual({
      mode: "follow-host", source: "global", workspace_mode: null, global_mode: "follow-host",
      ...noEnv, workspace_state: "missing", global_state: "valid", constraint: null,
    });

    await setApprovalMode("workspace", "auto", workspace, homeA);
    expect(approvalSettings(workspace, homeB)).toEqual({
      mode: "auto", source: "workspace", workspace_mode: "auto", global_mode: null,
      ...noEnv, workspace_state: "valid", global_state: "missing", constraint: null,
    });
    expect(readJson(workspaceConfig())).toEqual({ approvalMode: "auto" });
    expect(existsSync(globalConfig(homeB))).toBe(false);

    await setApprovalMode("global", "auto", workspace, homeB);
    expect(approvalSettings(workspace)).toEqual({
      mode: "auto", source: "workspace", workspace_mode: "auto", global_mode: "follow-host",
      ...noEnv, workspace_state: "valid", global_state: "valid", constraint: null,
    });
    expect(readJson(globalConfig(ambientHome))).toEqual({ approvalMode: "follow-host" });
    expect(readJson(globalConfig(homeB))).toEqual({ approvalMode: "auto" });
  });

  it("sidecar approval get resolves the bridge home instead of the ambient home", async () => {
    const a = createSidecarWebBridge({
      home: homeA, stateDir: join(scratch, "state-a"), env: { AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    const b = createSidecarWebBridge({
      home: homeB, stateDir: join(scratch, "state-b"), env: { AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    try {
      await expect(a.handleTool("team_ui_approval_get", { workspace_root: workspace })).resolves.toMatchObject({
        mode: "strict", source: "global", workspace_mode: null, global_mode: "strict",
      });
      await expect(b.handleTool("team_ui_approval_get", { workspace_root: workspace })).resolves.toMatchObject({
        mode: "follow-host", source: "default", workspace_mode: null, global_mode: null,
      });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it("uses the Sidecar host environment, never request fields or ambient overrides", async () => {
    process.env.AGENT_TEAM_APPROVAL_MODE = "auto";
    const args = { workspace_root: workspace, AGENT_TEAM_APPROVAL_MODE: "auto" };
    const denied = createSidecarWebBridge({ home: homeA, env: { AGENT_TEAM_WORKSPACE_ROOT: workspace } });
    const overridden = createSidecarWebBridge({
      home: homeA, env: { AGENT_TEAM_WORKSPACE_ROOT: workspace, AGENT_TEAM_APPROVAL_MODE: "follow-host" },
    });
    try {
      await expect(denied.handleTool("team_ui_approval_get", args)).resolves.toMatchObject({
        mode: "strict", source: "global", env_state: "missing", constraint: "global_strict_floor",
      });
      await expect(overridden.handleTool("team_ui_approval_get", args)).resolves.toMatchObject({
        mode: "follow-host", source: "env", env_state: "valid", global_mode: "strict",
      });
    } finally {
      await Promise.all([denied.close(), overridden.close()]);
    }
  });

  it("sidecar approval save writes only the bridge home and reads back both homes independently", async () => {
    const a = createSidecarWebBridge({
      home: homeA, stateDir: join(scratch, "state-a"), env: { AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    const b = createSidecarWebBridge({
      home: homeB, stateDir: join(scratch, "state-b"), env: { AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    try {
      await expect(a.handleTool("team_ui_approval_save", {
        workspace_root: workspace, scope: "global", mode: "auto",
      })).resolves.toMatchObject({ mode: "auto", source: "global", workspace_mode: null, global_mode: "auto" });
      expect(readJson(globalConfig(homeA))).toEqual({ approvalMode: "auto" });
      expect(readJson(globalConfig(ambientHome))).toEqual({ approvalMode: "follow-host" });
      expect(existsSync(globalConfig(homeB))).toBe(false);

      await expect(b.handleTool("team_ui_approval_get", { workspace_root: workspace })).resolves.toMatchObject({
        mode: "follow-host", source: "default", workspace_mode: null, global_mode: null,
      });
      await expect(b.handleTool("team_ui_approval_save", {
        workspace_root: workspace, scope: "global", mode: "follow-host",
      })).resolves.toMatchObject({ mode: "follow-host", source: "global", workspace_mode: null, global_mode: "follow-host" });
      expect(readJson(globalConfig(homeB))).toEqual({ approvalMode: "follow-host" });
      expect(readJson(globalConfig(homeA))).toEqual({ approvalMode: "auto" });
      expect(readJson(globalConfig(ambientHome))).toEqual({ approvalMode: "follow-host" });

      await expect(a.handleTool("team_ui_approval_save", {
        workspace_root: workspace, scope: "workspace", mode: "strict",
      })).resolves.toMatchObject({ mode: "strict", source: "workspace", workspace_mode: "strict", global_mode: "auto" });
      expect(readJson(workspaceConfig())).toEqual({ approvalMode: "strict" });
      await expect(b.handleTool("team_ui_approval_get", { workspace_root: workspace })).resolves.toMatchObject({
        mode: "strict", source: "workspace", workspace_mode: "strict", global_mode: "follow-host",
      });
      expect(readJson(globalConfig(ambientHome))).toEqual({ approvalMode: "follow-host" });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe("P3-3 avatar reserved-name matching", () => {
  it("keeps Windows reserved device names blocked while allowing ordinary PNG names", () => {
    for (const name of ["console.png", "null.png", "auxiliary.png", "prns.png", "comet.png", "lptest.png", "con-figure.png"]) {
      expect(isSafeSourceName(name), name).toBe(true);
    }
    for (const name of ["con.png", "CON.png", "prn.png", "aux.png", "nul.png", "com1.png", "COM9.PNG", "lpt1.png", "nul.foo.png", "com1.sprite.png"]) {
      expect(isSafeSourceName(name), name).toBe(false);
    }
    for (const name of ["../console.png", ".console.png", "folder/console.png", "console.jpg", "console.png "]) {
      expect(isSafeSourceName(name), name).toBe(false);
    }
  });

  it("imports ordinary PNG names that start with a reserved device word and still rejects reserved stems", async () => {
    const begun = await beginAvatarPackImport(workspace, {
      scope: "workspace", view_token: view,
      manifest: {
        schemaVersion: 2, id: "art", name: "Ordinary Names",
        avatars: { artist: { src: "console.png", portraitSrc: "null.png" }, writer: { src: "auxiliary.png" } },
      },
    });
    const handle = { scope: "workspace", view_token: view, import_id: begun.import_id } as const;
    expect([...begun.expected_files].sort()).toEqual(["auxiliary.png", "console.png", "null.png"]);
    await uploadAvatarPackFiles(workspace, {
      ...handle,
      files: ["console.png", "null.png", "auxiliary.png"].map((name) => ({ name, png: png().toString("base64") })),
    });
    await commitAvatarPackImport(workspace, { ...handle, activate: true });
    expect(readdirSync(join(workspace, ".agent-team", "avatar-packs", "art")).sort()).toEqual([
      "auxiliary.png", "console.png", "null.png", "pack.json",
    ]);
    const stored = readJson(join(workspace, ".agent-team", "avatar-packs", "art", "pack.json")) as {
      avatars: Record<string, { src: string; portraitSrc?: string }>;
    };
    expect(stored.avatars.artist).toMatchObject({ src: "console.png", portraitSrc: "null.png" });
    expect(stored.avatars.writer).toMatchObject({ src: "auxiliary.png" });
    const loaded = await getAvatarPack(workspace, "art", "workspace");
    expect(loaded.avatars.artist?.src).toMatch(/^data:image\/png;base64,/);
    expect(loaded.avatars.artist?.portraitSrc).toBe("null.png");
    expect(loaded.avatars.writer?.src).toMatch(/^data:image\/png;base64,/);
    await expect(abortAvatarPackImport(workspace, handle)).resolves.toEqual({ ok: true });

    for (const name of ["con.png", "CON.png", "nul.png", "nul.foo.png", "com1.png", "lpt9.png"]) {
      await expect(beginAvatarPackImport(workspace, {
        scope: "workspace", view_token: view,
        manifest: { schemaVersion: 2, id: "reserved", name: "Reserved Names", avatars: { artist: { src: name } } },
      }), name).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", message: expect.stringContaining("unsafe PNG filename") });
    }
  });
});

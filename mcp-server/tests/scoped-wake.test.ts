import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const short = "agent-team";
const scoped = "rein1t--agent-team";
const otherOwner = "domush--agent-team";
let scratch: string;
let manifest: Record<string, unknown>;
let serverBundle: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "scoped-wake-"));
  manifest = JSON.parse(await readFile(join(repo, "plugin.json"), "utf8"));
  const prebuilt = process.env.AGENT_TEAM_TEST_ENTRY;
  if (prebuilt) {
    // Opt-in validation of the production `npm run build` outputs, as in the MCP suite.
    serverBundle = resolve(prebuilt);
    return;
  }
  serverBundle = join(scratch, "index.js");
  await build({
    absWorkingDir: repo,
    entryPoints: [join("mcp-server", "src", "index.ts")],
    outfile: serverBundle, bundle: true, platform: "node", format: "cjs", target: "node22",
  });
}, 30_000);

afterAll(async () => {
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

async function setup(installManifest: string | undefined, decoy: string, hardlink = false) {
  const fixture = await mkdtemp(join(scratch, "case-"));
  // The directory name does not identify the plugin; the manifest does.
  const plugin = join(fixture, "arbitrary install path");
  const workspace = join(fixture, "workspace");
  const envRoot = join(fixture, "env-decoy");
  const home = join(fixture, "home");
  const server = join(plugin, "dist", "mcp-server", "index.js");
  await Promise.all([dirname(server), workspace, envRoot, home].map((dir) => mkdir(dir, { recursive: true })));
  await copyFile(serverBundle, server);
  const decoyManifest = join(workspace, "plugin.json");
  const fake = JSON.stringify({ ...manifest, name: decoy });
  await Promise.all([writeFile(decoyManifest, fake), writeFile(join(envRoot, "plugin.json"), fake)]);
  if (hardlink) await link(decoyManifest, join(plugin, "plugin.json"));
  else if (installManifest !== undefined) await writeFile(join(plugin, "plugin.json"), installManifest);
  const config = join(home, ".gemini", "config", "config.json");
  const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
    AGENT_TEAM_WORKSPACE_ROOT: workspace, PLUGIN_ROOT: envRoot, AGENT_TEAM_PLUGIN_NAME: decoy };
  return { server, workspace, home, config, env };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function writeConfig(fixture: Fixture, document: unknown) {
  await mkdir(dirname(fixture.config), { recursive: true });
  await writeFile(fixture.config, JSON.stringify(document));
}

async function withMcp(fixture: Fixture, run: (client: Client, token: string) => Promise<void>) {
  const client = new Client({ name: "scoped-wake-test", version: "1.0.0" }, {
    capabilities: { roots: {}, extensions: { "io.modelcontextprotocol/ui": {} } },
  });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(fixture.workspace).href }] }));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fixture.server], cwd: fixture.workspace, env: fixture.env,
  });
  try {
    await client.connect(transport, { timeout: 5_000 });
    const opened = await client.callTool({ name: "team_ui_open", arguments: { workspace_root: fixture.workspace, board_id: "default" } });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    expect(opened._meta?.view_token).toEqual(expect.any(String));
    await run(client, opened._meta!.view_token as string);
  } finally {
    await transport.close();
  }
}

describe("install-specific wake Sidecar settings", () => {
  it.each([[short, scoped], [scoped, short]] as const)(
    "enables and reports %s, never %s, over MCP", async (name, decoy) => {
      const fixture = await setup(JSON.stringify({ ...manifest, name }), decoy);
      const id = `${name}/team-wake`;
      const foreignId = `${decoy}/team-wake`;
      const otherId = `${otherOwner}/team-wake`;
      const baseline = { theme: "dark", sidecars: {
        [foreignId]: { enabled: true, preserved: "other install" },
        [otherId]: { enabled: false, preserved: [1, 2] },
        [id]: { enabled: false, custom: 42 },
      } };
      const enabled = { ...baseline, sidecars: { ...baseline.sidecars, [id]: { enabled: true, custom: 42 } } };
      const readConfig = async () => JSON.parse(await readFile(fixture.config, "utf8"));
      await writeConfig(fixture, baseline);
      await withMcp(fixture, async (client, token) => {
        const call = (tool: string, args: Record<string, unknown> = {}) => client.callTool({
          name: tool, arguments: { view_token: token, ...args },
        });
        expect((await call("team_ui_approval_get")).structuredContent).toMatchObject({ sidecar_id: id, sidecar_enabled: false });
        expect((await call("team_ui_approval_save", { scope: "workspace", mode: "strict" })).structuredContent)
          .toMatchObject({ sidecar_id: id, sidecar_enabled: false, mode: "strict" });
        const spoof = await call("team_ui_sidecar_enable", { sidecar_id: foreignId });
        expect(spoof.isError).toBe(true);
        expect(await readConfig()).toEqual(baseline);
        const enabledReply = await call("team_ui_sidecar_enable");
        expect(enabledReply.structuredContent).toMatchObject({ sidecar_id: id, enabled: true, created: false, path: fixture.config });
        expect(enabledReply.content).toEqual([{ type: "text", text: JSON.stringify({ enabled: true }) }]);
        expect(await readConfig()).toEqual(enabled);
        await writeConfig(fixture, baseline);
        const fixed = await call("team_ui_doctor_fix", { action: "enable_sidecar" });
        expect(fixed.isError).not.toBe(true);
        expect(fixed.structuredContent).toMatchObject({
          fixed: true, message: `已在全局配置中启用 ${id} Sidecar。`,
          report: { checks: expect.arrayContaining([expect.objectContaining({ id: "sidecar_readiness",
            details: expect.objectContaining({ sidecar_enabled: true, sidecar_id: id }) })]) },
        });
        expect(await readConfig()).toEqual(enabled);

        // An invalid entry belonging to another install is preserved.
        await writeConfig(fixture, { sidecars: { [foreignId]: 7, [id]: { enabled: false } } });
        expect((await call("team_ui_doctor_fix", { action: "enable_sidecar" })).structuredContent)
          .toMatchObject({ fixed: true, message: `已在全局配置中启用 ${id} Sidecar。` });
        expect(await readConfig()).toEqual({ sidecars: { [foreignId]: 7, [id]: { enabled: true } } });
      });
    }, 20_000,
  );

  it.each([
    ["missing", undefined, false],
    ["wrong owner", JSON.stringify({ name: otherOwner }), false],
    ["malformed", "{not-json", false],
    ["padded name", JSON.stringify({ name: scoped + " " }), false],
    ["non-object", "[]", false],
    ["hardlinked", undefined, true],
    ["oversized", JSON.stringify({ name: scoped, ignored: "x".repeat(256 * 1024) }), false],
  ] as const)("fails closed for a %s manifest", async (_label, contents, hardlink) => {
    const fixture = await setup(contents, scoped, hardlink);
    await withMcp(fixture, async (client, token) => {
      const call = (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: { view_token: token, ...args } });
      const denied = { isError: true, content: [{ type: "text", text: expect.stringContaining('"code":"TEAM_UNAUTHORIZED"') }] };
      expect(await call("team_ui_sidecar_enable")).toMatchObject(denied);
      expect(await call("team_ui_doctor_fix", { action: "enable_sidecar" })).toMatchObject(denied);
      await expect(readFile(fixture.config)).rejects.toMatchObject({ code: "ENOENT" });
      await writeConfig(fixture, { sidecars: { [`${short}/team-wake`]: { enabled: true }, [`${scoped}/team-wake`]: { enabled: true } } });
      const before = await readFile(fixture.config, "utf8");
      expect((await call("team_ui_approval_get")).structuredContent).toMatchObject({ sidecar_id: null, sidecar_enabled: false });
      const doctor = (await call("team_ui_doctor")).structuredContent;
      const check = ((doctor as { checks: Record<string, unknown>[] } | undefined)?.checks ?? []).find(({ id }) => id === "sidecar_readiness");
      expect(check).toMatchObject({ details: { sidecar_id: null, sidecar_enabled: false, wake_consumer_status: "disabled" } });
      expect(check).not.toHaveProperty("fix_action");
      expect(await call("team_ui_sidecar_enable")).toMatchObject(denied);
      expect(await readFile(fixture.config, "utf8")).toBe(before);
    });
  });

  it("reports an unbound board even when the scoped Sidecar is ready and another board has a Lead", async () => {
    const fixture = await setup(JSON.stringify({ ...manifest, name: scoped }), short);
    const id = `${scoped}/team-wake`;
    const stateDir = join(dirname(fixture.config), "agent-team");
    const heartbeat = () => writeFile(join(stateDir, "wake-sidecar-state.json"), JSON.stringify({
      version: 1, delivered: [], heartbeatAt: new Date().toISOString(),
    }));
    await writeConfig(fixture, { sidecars: { [id]: { enabled: true } } });
    await mkdir(stateDir, { recursive: true });
    await withMcp(fixture, async (client, token) => {
      const scope = { workspace_root: fixture.workspace };
      const bind = await client.callTool({ name: "team_native_bind", arguments: {
        ...scope, board_id: "other", conversation_id: randomUUID(), member_id: "lead", role: "lead", caller_role: "lead",
      } });
      expect(bind.isError, JSON.stringify(bind.content)).not.toBe(true);
      await heartbeat();
      const report = await client.callTool({ name: "team_ui_doctor", arguments: { view_token: token } });
      expect(report.structuredContent).toMatchObject({ checks: expect.arrayContaining([expect.objectContaining({
        id: "sidecar_readiness", details: expect.objectContaining({ sidecar_id: id, wake_consumer_status: "ready", wake_ready: true }),
      })]) });
      const [text] = Array.isArray(report.content) ? report.content : [];
      if (text?.type !== "text" || typeof text.text !== "string") throw new Error("Missing MCP Doctor text fallback.");
      const fallback = JSON.parse(text.text);
      expect(fallback).toMatchObject({ runtime_connected: true, checks: expect.any(Array) });
      const sidecar = (fallback.checks as Record<string, unknown>[]).find(check => check.id === "sidecar_readiness");
      expect(sidecar).toMatchObject({ status: "ok", summary: expect.any(String), summary_i18n_parts: expect.any(Array) });
      expect(sidecar).not.toHaveProperty("details");

      const wait = async (board_id: string) => {
        const res = await client.callTool({ name: "team_external_wait", arguments: { ...scope, board_id, timeout_seconds: 1 } });
        expect(res.isError, JSON.stringify(res.content)).not.toBe(true);
        return JSON.parse((res.content as { text: string }[])[0]!.text);
      };
      expect(await wait("default")).toMatchObject({
        reason: "ready", sidecar_wake_active: false, wake_inactive_reason: "lead_not_bound",
        hint: expect.stringContaining("team_native_bind"), members: [], messages: [],
      });
      await heartbeat();
      const bound = await wait("other");
      expect(bound).toMatchObject({ reason: "sidecar_wake_active", sidecar_wake_active: true });
      expect(bound).not.toHaveProperty("wake_inactive_reason");
    });
  }, 15_000);

});

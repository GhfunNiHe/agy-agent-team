import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build, type BuildOptions, type OutputFile, type Plugin } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import type { TranscriptPage } from "../src/external/transcripts.js";
import { TranscriptStore } from "../src/external/transcripts.js";
import type { createSidecarWebBridge } from "../src/sidecar-web-bridge.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const source = "mcp-server/src/";
const bridgeEntry = `${source}sidecar-web-bridge.ts`;
const publicFetchEntry = `${source}external/public-fetch.ts`;
const subnetsEvent = "public-fetch:subnet";
const blockListEvent = "public-fetch:BlockList";
const providerSettings = "external/provider-settings.ts";
const lowFrequency = new Set([
  "approval-actions.ts", "doctor.ts", "worktree-merge.ts", "ui/task-diff.ts",
  "ui/avatar-upload-schema.ts", "ui/preferences.ts",
]);

type BridgeBundle = { createSidecarWebBridge: typeof createSidecarWebBridge };
type PublicFetchBundle = typeof import("../src/external/public-fetch.js");
type BuildScript = {
  nodeBuildOptions(): BuildOptions & { write: false };
  compactPiAiCatalogJson(rawJsonText: string): string;
};
type RecordInitialization = <T>(name: string, value?: T) => T | undefined;

// These probes mark actual evaluations in the single CJS output, not just its
// static esbuild import graph. Keep normal compilation/evaluation timing separate.
function initializationProbe(compactPiAiCatalogJson: BuildScript["compactPiAiCatalogJson"]): Plugin {
  return {
    name: "batch4-initialization-probe",
    setup(builder) {
      builder.onLoad({ filter: /[\\/]node_modules[\\/]@earendil-works[\\/]pi-ai[\\/]dist[\\/]providers[\\/]data[\\/][^\\/]+\.json$/ }, async ({ path }) => {
        const compact = compactPiAiCatalogJson(await fs.readFile(path, "utf8"));
        return {
          contents: `export default recordBatch4Init(${JSON.stringify(`pi-json:${basename(path)}`)}, JSON.parse(${JSON.stringify(compact)}));`,
          loader: "js",
        };
      });
      builder.onLoad({ filter: /[\\/]mcp-server[\\/]src[\\/].*\.ts$/ }, async ({ path }) => {
        const key = relative(repo, path).replaceAll("\\", "/").slice(source.length);
        if (lowFrequency.has(key) || key === providerSettings) {
          return { contents: `${await fs.readFile(path, "utf8")}\nrecordBatch4Init(${JSON.stringify(key)});`, loader: "ts" };
        }
        if (key === "external/public-fetch.ts") {
          const contents = await fs.readFile(path, "utf8");
          return { contents: contents.replace("new BlockList()", `recordBatch4Init("${blockListEvent}", new BlockList())`)
            .replace("list.addSubnet(address, prefix, family)", `recordBatch4Init("${subnetsEvent}", list.addSubnet(address, prefix, family))`), loader: "ts" };
        }
        return undefined;
      });
    },
  };
}

function loadCjs<T>(file: OutputFile, record: RecordInitialization = (_name, value) => value): T {
  const module = { exports: {} };
  const evaluate = compileFunction(file.text, ["module", "exports", "require", "__filename", "__dirname", "recordBatch4Init"], { filename: file.path });
  evaluate(module, module.exports, createRequire(file.path), file.path, dirname(file.path), record);
  return module.exports as T;
}

async function buildCjs(options: BuildOptions & { write: false }, entry: string, probe?: Plugin): Promise<OutputFile> {
  const outfile = entry === bridgeEntry ? "dist/sidecar/web-bridge.cjs" : "public-fetch.cjs";
  const result = await build({ ...options, entryPoints: [entry], outfile,
    plugins: probe ? [probe, ...(options.plugins ?? [])] : options.plugins });
  expect(result.outputFiles).toHaveLength(1);
  return result.outputFiles[0]!;
}

function observe<T>(file: OutputFile) {
  const events: string[] = [];
  const exports = loadCjs<T>(file, (name, value) => { events.push(name); return value; });
  return { exports, events };
}

async function writePrivate(path: string, contents: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, contents, { mode: 0o600 });
}

describe("Sidecar Web bridge Batch 4 cold start", () => {
  let bridgeFile: OutputFile;
  let probedBridge: OutputFile;
  let probedFetch: OutputFile;

  beforeAll(async () => {
    const script = await import(new URL("../../scripts/build.mjs", import.meta.url).href) as BuildScript;
    const options = script.nodeBuildOptions();
    const probe = initializationProbe(script.compactPiAiCatalogJson);
    [bridgeFile, probedBridge, probedFetch] = await Promise.all([
      buildCjs(options, bridgeEntry), buildCjs(options, bridgeEntry, probe), buildCjs(options, publicFetchEntry, probe),
    ]);
  }, 15_000);

  it("loads one CJS file without evaluating catalog inputs, network ranges, or low-frequency routes", async () => {
    const start = performance.now();
    const productionExports = loadCjs<BridgeBundle>(bridgeFile);
    const coldMs = performance.now() - start;
    expect(productionExports.createSidecarWebBridge).toBeTypeOf("function");
    const { exports: { createSidecarWebBridge }, events } = observe<BridgeBundle>(probedBridge);
    expect(events).toEqual([]);
    await Promise.resolve();
    expect(events).toEqual([]);

    const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "bridge-batch4-")));
    const home = join(workspace, "home");
    const bridge = createSidecarWebBridge({ home, env: { AGENT_TEAM_WORKSPACE_ROOT: workspace } });
    const args = { workspace_root: workspace, board_id: "fixture" };
    const call = (tool: string, extra = {}) => bridge.handleTool(`team_ui_${tool}`, { ...args, ...extra });
    async function expectModule(module: string, invoke: () => Promise<void>) {
      const first = events.length;
      await invoke();
      expect(events.slice(first)).toEqual([module]);
    }
    try {
      await fs.mkdir(home);
      expect(bridge.isWorkspaceAuthorized(workspace)).toBe(true);
      await expect(call("web_config_get")).resolves.toMatchObject({ routes: { fetch: "http" } });
      expect(events).toEqual([]);

      await expectModule("ui/preferences.ts", async () => {
        await expect(call("preferences_get")).resolves.toEqual({ preferences: { schemaVersion: 1, locale: "auto" } });
        await expect(call("preferences_save", { locale: "en" })).resolves.toEqual({ preferences: { schemaVersion: 1, locale: "en" } });
      });
      await expectModule("approval-actions.ts", async () => {
        await expect(call("approval_get")).resolves.toMatchObject({ mode: "follow-host", source: "default" });
      });
      await expectModule("doctor.ts", async () => {
        await expect(bridge.handleTool("team_ui_doctor", {})).resolves.toMatchObject({
          checks: expect.arrayContaining([expect.objectContaining({ id: "version_consistency" })]),
        });
      });
      await expectModule("ui/avatar-upload-schema.ts", async () => {
        await expect(call("avatar_upload")).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
      });
      await expectModule("ui/task-diff.ts", async () => {
        await expect(call("task_diff", { task_id: "fixture", file_path: "" })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
      });
      await expectModule("worktree-merge.ts", async () => {
        await expect(call("worktree_check", { worktree_path: join(workspace, "missing-checkout") })).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
      });
      const presetStart = performance.now();
      await expect(call("models_list", { scope: "global" })).resolves.toMatchObject({
        providers: [], presets: expect.arrayContaining([expect.objectContaining({
          id: "deepseek", models: expect.arrayContaining([expect.objectContaining({ id: expect.any(String) })]),
        })]),
      });
      const presetMs = performance.now() - presetStart;
      const jsonEvents = events.filter((name) => name.startsWith("pi-json:"));
      expect(jsonEvents).toHaveLength(20);
      expect(new Set(jsonEvents).size).toBe(20);
      expect(events.filter((name) => name === providerSettings)).toHaveLength(1);
      expect(events).not.toContain(blockListEvent);
      console.info(`[Sidecar cold start] web-bridge.cjs compile + load: ${coldMs.toFixed(2)} ms; first preset route (instrumented): ${presetMs.toFixed(2)} ms`);
    } finally {
      await bridge.close();
      await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 15_000);

  it("rotates metadata-only model redaction on an unchanged transcript without initializing presets", async () => {
    const { exports: { createSidecarWebBridge }, events } = observe<BridgeBundle>(probedBridge);
    const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "bridge-batch4-rotate-")));
    const home = join(workspace, "home");
    const bridge = createSidecarWebBridge({ home, env: { AGENT_TEAM_WORKSPACE_ROOT: workspace } });
    const args = { workspace_root: workspace, board_id: "fixture", member_id: "ext:reader", tail: true };
    const store = new TranscriptStore(workspace, args.board_id, args.member_id, (text) => text);
    const marker = (part: string) => ["fictional", part, "model", "marker"].join(" ");
    const text = (part: string) => `https://example.test/${encodeURIComponent(marker(part))}`;
    const configure = (part: string) => writePrivate(join(home, ".gemini", "config", "agent-team", "models.json"), JSON.stringify({
      providers: { fixture: { displayName: "Fixture", protocol: "openai-completions", baseUrl: "https://model.example.test/v1",
        aliases: [], apiKey: marker(part) } },
    }));
    const read = async () => (await bridge.handleTool("team_ui_member_transcript", args)).entries as TranscriptPage["entries"];
    try {
      const rows = ["first", "rotated"].map((part, index) => JSON.stringify({
        index, role: "user", at: "2025-02-01T00:00:00.000Z", blocks: [{ kind: "text", text: text(part) }],
      }));
      await writePrivate(store.filePath, rows.join("\n") + "\n");
      await configure("first");
      expect((await read()).map((entry) => entry.blocks[0]!.text)).toEqual(["[redacted]", text("rotated")]);
      await configure("rotated");
      expect((await read()).map((entry) => entry.blocks[0]!.text)).toEqual([text("first"), "[redacted]"]);
      expect(events).toEqual([]);
    } finally {
      await bridge.close();
      await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("lazily constructs each public-fetch address range once and retains the DNS and Fake-IP policy", async () => {
    const { exports: { isPublicAddress, resolvePublicAddress, validatePublicTarget }, events } = observe<PublicFetchBundle>(probedFetch);
    const assertions = (lists: number, ranges: number) => {
      expect(events.filter((event) => event === blockListEvent)).toHaveLength(lists);
      expect(events.filter((event) => event === subnetsEvent)).toHaveLength(ranges);
    };
    assertions(0, 0);
    expect(isPublicAddress("invalid", 4)).toBe(false);
    assertions(0, 0);
    expect(isPublicAddress("127.0.0.1", 4)).toBe(false);
    expect(isPublicAddress("8.8.8.8", 4)).toBe(true);
    assertions(1, 19);
    expect(isPublicAddress("2001:db8::1", 6)).toBe(false);
    expect(isPublicAddress("2606:4700:4700::1111", 6)).toBe(true);
    assertions(3, 26);

    const fake = { address: "198.18.0.1", family: 4 };
    const companion = { address: "fc00::1", family: 6 };
    const deps = {
      lookup: async (host: string) => { expect(host).toBe("example.test."); return [fake, companion]; },
      request: (): never => { throw new Error("Boundary checks should not open a network connection"); },
    };
    const signal = new AbortController().signal;
    const blocked = { code: "web_fetch_blocked_destination" };
    await expect(resolvePublicAddress("example.test", signal, deps)).rejects.toMatchObject(blocked);
    await expect(resolvePublicAddress(fake.address, signal, deps, { allowProxyFakeIp: true })).rejects.toMatchObject(blocked);
    assertions(3, 26);
    const policy = { allowProxyFakeIp: true };
    const proxy = { ...policy, env: { HTTPS_PROXY: "http://127.0.0.1:8080" } };
    const url = "https://example.test/";
    const identity = (text: string) => text;
    await expect(validatePublicTarget(url, identity, signal, deps, proxy)).rejects.toMatchObject(blocked);
    await expect(validatePublicTarget(url, identity, signal, { ...deps, lookup: async () => [fake] }, proxy)).resolves.toBe(url);
    assertions(4, 27);
    await expect(resolvePublicAddress("example.test", signal, deps, policy)).resolves.toEqual(fake);
    await expect(resolvePublicAddress("example.test", signal, {
      ...deps, lookup: async () => [fake, { address: "127.0.0.1", family: 4 }],
    }, policy)).rejects.toMatchObject(blocked);
    assertions(5, 28);
  });
});

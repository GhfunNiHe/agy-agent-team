import { deepStrictEqual } from "node:assert/strict";
import * as webStreams from "node:stream/web";
import { compileFunction, runInNewContext } from "node:vm";
import { build, type BuildOptions, type BuildResult } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { getProviderPresets } from "../src/external/provider-presets.js";

type Options = { optimize: boolean; metafile: true };
type BuildScript = {
  compactPiAiCatalogJson(rawJsonText: string): string;
  nodeBuildOptions(options: Options): BuildOptions & { write: false };
  buildNodeBundles(options: Options): Promise<BuildResult[]>;
};

let script: BuildScript;
beforeAll(async () => {
  script = await import(new URL("../../scripts/build.mjs", import.meta.url).href) as BuildScript;
});

function singleFile(result: BuildResult) {
  const file = result.outputFiles?.[0];
  if (!file || result.outputFiles?.length !== 1) throw new Error("Expected one in-memory output");
  return file;
}

function measure(results: BuildResult[], name: string) {
  const result = results.find((bundle) => singleFile(bundle).path.replaceAll("\\", "/").endsWith(`/${name}`));
  const output = Object.values(result?.metafile?.outputs ?? {})[0];
  if (!result || !output) throw new Error(`Expected an in-memory metafile for ${name}`);
  expect(result.warnings).toEqual([]);
  const catalogs = new Map<string, number>();
  let polyfillBytes = 0;
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    const path = input.replaceAll("\\", "/");
    if (/(?:^|\/)node_modules\/@earendil-works\/pi-ai\/dist\/providers\/data\/[^/]+\.json$/u.test(path)) {
      catalogs.set(path, bytesInOutput);
    }
    if (/(?:^|\/)web-streams-polyfill\//u.test(path)) polyfillBytes += bytesInOutput;
  }
  const catalogBytes = [...catalogs.values()].reduce((sum, bytes) => sum + bytes, 0);
  return { catalogs, catalogBytes, polyfillBytes, outputBytes: singleFile(result).contents.byteLength };
}

describe("Batch 5 Node bundle slimming", () => {
  it("flattens, deduplicates, filters, truncates and projects the chat catalog in that order", () => {
    const model = (id: unknown, overrides: Record<string, unknown> = {}) => ({
      type: "chat", id, name: "Original", contextWindow: 2_000, maxTokens: 500, reasoning: false,
      api: "unused", input: ["text"], ...overrides,
    });
    const validId = "x".repeat(200);
    const extraIds = Array.from({ length: 70 }, (_, i) => `model-${i}`);
    const raw = {
      first: {
        original: model("duplicate"),
        empty: model(""),
        tooLong: model(`${validId}x`),
        nul: model("nul\u0000"),
        control: model("control\u001f"),
        del: model("del\u007f"),
        nonString: model(5),
        nullModel: null,
        nonObject: "chat",
        image: model("image", { type: "image" }),
        classifier: model("classifier", { type: "classifier" }),
        boundary: model(validId, { reasoning: undefined }),
        specialKey: model("__proto__", { reasoning: null }),
        ...Object.fromEntries(extraIds.map((id) => [id, model(id)])),
      },
      later: {
        replacement: model("duplicate", { name: "Updated", contextWindow: "unchanged", maxTokens: null, reasoning: { level: 1 } }),
        nonChatDuplicate: model("duplicate", { type: "image" }),
        ten: model("10"),
        two: model("2"),
      },
    };
    const compact = JSON.parse(script.compactPiAiCatalogJson(JSON.stringify(raw))) as {
      chat: Record<string, unknown>;
    };
    deepStrictEqual(Object.keys(compact), ["chat"]);
    deepStrictEqual(Object.keys(compact.chat), ["2", "10", "duplicate", validId, "__proto__", ...extraIds.slice(0, 59)]);
    deepStrictEqual(compact.chat.duplicate, {
      type: "chat", id: "duplicate", name: "Updated", contextWindow: "unchanged", maxTokens: null, reasoning: { level: 1 },
    });
    deepStrictEqual(compact.chat["2"], {
      type: "chat", id: "2", name: "Original", contextWindow: 2_000, maxTokens: 500, reasoning: false,
    });
    deepStrictEqual(compact.chat[validId], {
      type: "chat", id: validId, name: "Original", contextWindow: 2_000, maxTokens: 500,
    });
    deepStrictEqual(compact.chat["__proto__"], {
      type: "chat", id: "__proto__", name: "Original", contextWindow: 2_000, maxTokens: 500, reasoning: null,
    });
  });

  it("cuts catalog bytes by over 85% in both Node bundles and removes the server polyfill", async () => {
    const [baseline, optimized] = await Promise.all([
      script.buildNodeBundles({ optimize: false, metafile: true }),
      script.buildNodeBundles({ optimize: true, metafile: true }),
    ]);
    for (const name of ["mcp-server/index.js", "sidecar/web-bridge.cjs"]) {
      const before = measure(baseline, name);
      const after = measure(optimized, name);
      expect(before.catalogs.size).toBe(20);
      deepStrictEqual([...after.catalogs.keys()].sort(), [...before.catalogs.keys()].sort());
      for (const [path, bytes] of after.catalogs) {
        expect(bytes, path).toBeGreaterThan(0);
        expect(bytes, path).toBeLessThan(before.catalogs.get(path)!);
      }
      expect(after.catalogBytes).toBeLessThan(before.catalogBytes * 0.15);
      if (name === "mcp-server/index.js") {
        expect(before.polyfillBytes).toBeGreaterThan(0);
        expect(after.polyfillBytes).toBe(0);
      }
      console.info(`${name}: catalog ${before.catalogBytes} → ${after.catalogBytes} bytes, ` +
        `polyfill ${before.polyfillBytes} → ${after.polyfillBytes} bytes, total ${before.outputBytes} → ${after.outputBytes} bytes`);
    }
  }, 30_000);

  it("preserves every provider preset field, including undefined, in both builds", async () => {
    const loadPresets = async (optimize: boolean) => {
      // Use the same Node options as the actual bundles without starting the MCP server.
      const result = await build({
        ...script.nodeBuildOptions({ optimize, metafile: true }),
        entryPoints: ["mcp-server/src/external/provider-presets.ts"],
      });
      expect(result.warnings).toEqual([]);
      // Keep the output in the test's realm so strict equality also checks prototypes.
      const module = { exports: {} as { getProviderPresets: typeof getProviderPresets } };
      compileFunction(singleFile(result).text, ["module"])(module);
      return module.exports.getProviderPresets();
    };
    const [baseline, optimized] = await Promise.all([loadPresets(false), loadPresets(true)]);
    deepStrictEqual(baseline, getProviderPresets());
    deepStrictEqual(optimized, baseline);
  });

  it("exposes the Node constructors in named imports and fetch-blob's CJS fallback", async () => {
    const options = script.nodeBuildOptions({ optimize: true, metafile: true });
    const result = await build({
      ...options,
      stdin: {
        resolveDir: options.absWorkingDir,
        contents: `import { ReadableStream, WritableStream, TransformStream } from "web-streams-polyfill";
          require("fetch-blob/streams.cjs");
          module.exports = { ReadableStream, WritableStream, TransformStream };`,
      },
    });
    expect(result.warnings).toEqual([]);
    const emitWarning = () => {};
    const fakeProcess = { emitWarning };
    let rejectedFirstAttempt = false;
    const sandbox = {
      module: { exports: {} },
      require(path: string) {
        if (path === "node:process") return fakeProcess;
        if (path === "buffer") return {};
        if (path === "node:stream/web") {
          // fetch-blob suppresses warnings for its first attempt, but not the fallback.
          if (fakeProcess.emitWarning !== emitWarning) {
            rejectedFirstAttempt = true;
            throw new Error("Force fetch-blob to take its fallback branch");
          }
          return webStreams;
        }
        throw new Error(`Unexpected require: ${path}`);
      },
    };
    runInNewContext(singleFile(result).text, sandbox);
    expect(rejectedFirstAttempt).toBe(true);
    expect(fakeProcess.emitWarning).toBe(emitWarning);
    const constructors = ["ReadableStream", "WritableStream", "TransformStream"] as const;
    for (const name of constructors) {
      expect((sandbox.module.exports as Record<string, unknown>)[name]).toBe(webStreams[name]);
      expect((sandbox as Record<string, unknown>)[name]).toBe(webStreams[name]);
    }
  });
});

import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { compileFunction } from "node:vm";
import { build, type BuildOptions, type OutputFile, type Plugin } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import type { TranscriptPage } from "../src/external/transcripts.js";
import { TranscriptStore } from "../src/external/transcripts.js";

const subnetsEvent = "public-fetch:subnet";
const blockListEvent = "public-fetch:BlockList";
type PublicFetchBundle = typeof import("../src/external/public-fetch.js");
type BuildScript = {
  nodeBuildOptions(): BuildOptions & { write: false };
};
type RecordInitialization = <T>(name: string, value?: T) => T | undefined;

// These probes mark actual evaluations in the single CJS output, not just its
// static esbuild import graph. Keep normal compilation/evaluation timing separate.
const initializationProbe: Plugin = {
  name: "public-fetch-initialization-probe",
  setup(builder) {
    builder.onLoad({ filter: /[\\/]external[\\/]public-fetch\.ts$/ }, async ({ path }) => {
      const contents = await fs.readFile(path, "utf8");
      return { contents: contents.replace("new BlockList()", `recordBatch4Init("${blockListEvent}", new BlockList())`)
        .replace("list.addSubnet(address, prefix, family)", `recordBatch4Init("${subnetsEvent}", list.addSubnet(address, prefix, family))`), loader: "ts" };
    });
  },
};

function loadCjs<T>(file: OutputFile, record: RecordInitialization = (_name, value) => value): T {
  const module = { exports: {} };
  const evaluate = compileFunction(file.text, ["module", "exports", "require", "__filename", "__dirname", "recordBatch4Init"], { filename: file.path });
  evaluate(module, module.exports, createRequire(file.path), file.path, dirname(file.path), record);
  return module.exports as T;
}

function observe<T>(file: OutputFile) {
  const events: string[] = [];
  const exports = loadCjs<T>(file, (name, value) => { events.push(name); return value; });
  return { exports, events };
}

describe("public fetch cold start", () => {
  let probedFetch: OutputFile;

  beforeAll(async () => {
    const script = await import(new URL("../../scripts/build.mjs", import.meta.url).href) as BuildScript;
    const options = script.nodeBuildOptions();
    const result = await build({ ...options, entryPoints: ["mcp-server/src/external/public-fetch.ts"], outfile: "public-fetch.cjs",
      plugins: [initializationProbe, ...(options.plugins ?? [])] });
    expect(result.outputFiles).toHaveLength(1);
    probedFetch = result.outputFiles[0]!;
  }, 15_000);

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

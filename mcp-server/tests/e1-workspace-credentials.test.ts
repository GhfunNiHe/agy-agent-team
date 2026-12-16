import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadModelRegistry } from "../src/external/config.js";
import { createWorkspaceTools, type WorkspaceTool } from "../src/external/workspace-tools.js";

// No live credentials or connections. The fixtures only exercise the write boundary.
const LONG_KEY = "synthetic!configured#long-949";
const SHORT_KEY = "Z9.q";
const ENV_NAME = "AGY_E1_WORKSPACE_TEST_KEY";
const ROTATED_KEY = "synthetic!rotated#long-412";
const OPENAI_SHAPE = "sk-live-1234567890abcdef";
const OTHER_OPENAI_SHAPE = "sk-live-2345678901abcdef";
const OPAQUE_SHAPE = "R7uUs3uE9Y4mV6Qh2GJ5KX1T";
const PRIVATE_KEY_MARKER = "-----BEGIN OPENSSH PRIVATE KEY-----";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-team-e1-credentials-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const globalConfigPath = join(root, "fixture-models.json");
  const env: NodeJS.ProcessEnv = { [ENV_NAME]: SHORT_KEY };
  writeFileSync(globalConfigPath, JSON.stringify({ models: { agent: {
    protocol: "openai-completions", baseUrl: "https://provider.example.test/v1", modelId: "unit-model",
    apiKey: LONG_KEY, apiKeyEnv: ENV_NAME,
  } } }));
  const registry = loadModelRegistry(root, { globalConfigPath, env });
  const tools = createWorkspaceTools({
    workspaceRoot: root, allowedTools: ["write_file", "edit_file"], env,
    redact: registry.redact, containsConfiguredCredential: registry.containsConfiguredCredential,
  });
  const tool = (name: WorkspaceTool["name"]): WorkspaceTool => {
    const result = tools.find((candidate) => candidate.name === name);
    if (result === undefined) throw new Error(`Missing fixture tool: ${name}`);
    return result;
  };
  const write = (path: string, content: string) => tool("write_file").execute("write", { path, content });
  const edit = (path: string, old_text: string, new_text: string) =>
    tool("edit_file").execute("edit", { path, old_text, new_text });
  return { root, registry, env, write, edit };
}

function expectUnauthorized(result: Awaited<ReturnType<WorkspaceTool["execute"]>>, reason = "credential-content"): void {
  expect(result.isError).toBe(true);
  expect(result.details).toMatchObject({ error: { code: "TEAM_UNAUTHORIZED", reason } });
}

describe("E1 workspace credential write protection", () => {
  it.each(["settings.ts", "settings.test.ts"])("allows SDK types, field references, and common placeholders in %s", async (path) => {
    const { root, registry, write, edit } = fixture();
    const ordinaryCode = [
      "interface Cfg { apiKey: string; access_token: string; authorization: string; }",
      "const cfg = { apiKey: draft.apiKey, accessToken: value, authorization: header };",
      "const apiKey = process.env.API_KEY;",
      'const demo = { apiKey: "sk-your-api-key-here-123456", authorization: "Bearer example-credential-R7u9Y4V6Qh2GJ5KX1" };',
      "// original comment",
    ].join("\n");
    expect(registry.redact("apiKey: string")).toBe("apiKey: [redacted]");
    expect((await write(path, ordinaryCode)).isError).toBeFalsy();
    expect((await edit(path, "original comment", "edited comment")).isError).toBeFalsy();
    expect((await edit(path, "accessToken: value", "accessToken: process.env.ACCESS_TOKEN")).isError).toBeFalsy();
    expect(readFileSync(join(root, path), "utf8")).toBe(ordinaryCode
      .replace("original comment", "edited comment").replace("accessToken: value", "accessToken: process.env.ACCESS_TOKEN"));
  });

  it.each([
    { label: "OpenAI-style key", value: OPENAI_SHAPE },
    { label: "Bearer token", value: `Bearer ${OPAQUE_SHAPE}` },
    { label: "GitHub-style key", value: `ghp_${"0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX"}` },
    { label: "Google-style key", value: `AIza${"0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1w"}` },
    { label: "JWT-like token", value: ['{"alg":"HS256"}', '{"fixture":"not-a-live-claim"}', "synthetic signature"]
      .map((part) => Buffer.from(part).toString("base64url")).join(".") },
    { label: "quoted credential value", value: `apiKey: "${OPAQUE_SHAPE}"` },
    { label: "long configured key", value: LONG_KEY },
    { label: "short configured key", value: SHORT_KEY },
  ])("rejects a synthetic $label without writing or echoing it", async ({ value }) => {
    const { root, write } = fixture();
    const result = await write("denied.txt", value);
    expectUnauthorized(result);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(existsSync(join(root, "denied.txt"))).toBe(false);
  });

  it("refuses private-key markers in writes and unchanged portions of edits", async () => {
    const { root, write, edit } = fixture();
    const body = `${PRIVATE_KEY_MARKER}\nsynthetic fixture only\nuntouched`;
    expectUnauthorized(await write("denied.txt", body), "private-key");
    expect(existsSync(join(root, "denied.txt"))).toBe(false);
    const existing = join(root, "existing.txt");
    writeFileSync(existing, body);
    expectUnauthorized(await edit("existing.txt", "untouched", "still blocked"), "private-key");
    expect(readFileSync(existing, "utf8")).toBe(body);
  });

  it.each([{ name: "long", value: LONG_KEY }, { name: "short", value: SHORT_KEY }])(
    "checks the entire edit for $name configured values, including adjacent static fragments", async ({ value }) => {
      const { root, write, edit } = fixture();
      const file = join(root, "existing.ts");
      const existing = `const value = ${JSON.stringify(value)}; // original`;
      writeFileSync(file, existing);
      expectUnauthorized(await edit("existing.ts", "original", "keep a configured key"));
      expect(readFileSync(file, "utf8")).toBe(existing);

      const first = JSON.stringify(value.slice(0, 1));
      const middle = JSON.stringify(value.slice(1, 2));
      const last = JSON.stringify(value.slice(2));
      const fragments = `const value = ${first} + "spacer" + ${middle} + ${last};`;
      expectUnauthorized(await write("denied.ts", `const value = ${first} + ${middle} + ${last};`));
      expect(existsSync(join(root, "denied.ts"))).toBe(false);
      writeFileSync(file, fragments);
      expectUnauthorized(await edit("existing.ts", '"spacer" + ', ""));
      expect(readFileSync(file, "utf8")).toBe(fragments);

      const separated = `const value = "${value.slice(0, 2)}--gap--${value.slice(2)}";`;
      writeFileSync(file, separated);
      expectUnauthorized(await edit("existing.ts", "--gap--", ""));
      expect(readFileSync(file, "utf8")).toBe(separated);
    },
  );

  it("includes credentials observed by getApiKey after the tools have been created", async () => {
    const { env, registry, write } = fixture();
    env[ENV_NAME] = ROTATED_KEY;
    expect(registry.getApiKey("agent")).toBe(ROTATED_KEY);
    expect(registry.redact(`err ${ROTATED_KEY}`)).toBe("err [redacted]");
    expectUnauthorized(await write("rotated.txt", ROTATED_KEY));
  });

  it("allows preserving a heuristic sample but rejects a replacement or another copy", async () => {
    const { root, write, edit } = fixture();
    const existing = join(root, "sample.test.ts");
    const sample = `const sample = ${JSON.stringify(OPENAI_SHAPE)};\n`;
    writeFileSync(existing, `${sample}// original`);
    expect((await edit("sample.test.ts", "original", "edited")).isError).toBeFalsy();
    expectUnauthorized(await edit("sample.test.ts", OPENAI_SHAPE, OTHER_OPENAI_SHAPE));
    expectUnauthorized(await edit("sample.test.ts", "// edited", `${sample}// edited`));
    expectUnauthorized(await write("sample.test.ts", `${sample}// rewritten`));
    expect(readFileSync(existing, "utf8")).toBe(`${sample}// edited`);
  });
});

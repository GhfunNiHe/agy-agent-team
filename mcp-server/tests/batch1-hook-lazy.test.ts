import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindNativeMember, readBoardActivity } from "../src/activity.js";
import * as config from "../src/external/config.js";
import { MAX_MODEL_ALIAS_LENGTH, redactCredentialShapes } from "../src/external/redaction-shapes.js";
import { TaskBoard } from "../src/task-board.js";
import * as active from "../src/ui/active-workspace.js";
import * as recovery from "../src/ui/board-recovery.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const track = "track-activity";
const scope = "check-write-scope";
const originalBytes = { [track]: 904_188, [scope]: 1_074_325 };
const bundleLimit = { [track]: 250_000, [scope]: 400_000 };
type Hook = keyof typeof originalBytes;
type ToolCall = { name: string; args: Record<string, unknown> };

let root: string;
let workspace: string;
let home: string;
let boardId: string;
let taskId: string;
const workerId = randomUUID();
const reviewerId = randomUUID();
const unboundId = randomUUID();
const built = new Map<Hook, Awaited<ReturnType<typeof buildHook>>>();

// Mark actual module evaluation (not just presence in the bundle). Only the surrogate
// bundles get markers; the size, dependency and timing checks use the release build flags.
const traceInitialization: Plugin = {
  name: "trace-initialization",
  setup(builder) {
    builder.onLoad({ filter: /[/\\](?:(?:task-board|approval|active-workspace)\.ts|proper-lockfile[/\\]index\.js)$/ },
      async ({ path }) => {
        const isLockfile = basename(path) === "index.js";
        const label = isLockfile ? "proper-lockfile" : basename(path, ".ts");
        const contents = await readFile(path, "utf8");
        return {
          loader: isLockfile ? "js" : "ts",
          resolveDir: dirname(path),
          contents: `${contents}\nprocess.stderr.write(${JSON.stringify(`initialized:${label}\n`)});\n`,
        };
      });
  },
};

async function buildHook(hook: Hook, traced = false) {
  const outfile = join(root, traced ? "traced" : "plain", "dist", "hooks", `${hook}.js`);
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: [`mcp-server/src/hooks/${hook}.ts`], outfile,
    bundle: true, platform: "node", target: "node22", format: "cjs", write: false, metafile: true,
    plugins: traced ? [traceInitialization] : [],
  });
  expect(result.outputFiles).toHaveLength(1);
  const output = result.outputFiles[0]!;
  await writeFile(outfile, output.contents);
  return { outfile, bytes: output.contents.length, metafile: result.metafile };
}

function payload(conversationId: string, toolCall?: ToolCall, hookEventName = "PreToolUse") {
  return { conversationId, cwd: workspace, workspacePaths: [workspace], hookEventName, toolCall };
}

function runHook(outfile: string, input: ReturnType<typeof payload>) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_TEAM_STATE_DIR: ".agent-team",
    AGENT_TEAM_APPROVAL_MODE: "strict" };
  const started = performance.now();
  const run = spawnSync(process.execPath, [outfile], {
    cwd: workspace, env, input: JSON.stringify(input), encoding: "utf8", timeout: 10_000, windowsHide: true,
  });
  const elapsedMs = performance.now() - started;
  if (run.error !== undefined) throw run.error;
  expect(run.status, run.stderr).toBe(0);
  return { decision: JSON.parse(run.stdout) as unknown, stderr: run.stderr, elapsedMs };
}

const allow = { decision: "allow" };
const write = (path: string): ToolCall => ({ name: "write_file", args: { Path: path } });
const read = { name: "read_file", args: { Path: "src/allowed/a.ts" } };
const lazy = (tool: string): ToolCall => ({
  name: "call_mcp_tool",
  args: { ServerName: "agent-team_task-board", ToolName: tool, Arguments: { decision: "approve" } },
});

function expectInitialized(stderr: string, ...names: string[]) {
  expect(stderr.trim().split(/\r?\n/u).filter(Boolean).sort()).toEqual(names.map((name) => `initialized:${name}`).sort());
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "batch1-hook-lazy-")));
  home = join(root, "home");
  workspace = join(root, "workspace");
  await mkdir(home);
  await mkdir(join(workspace, "src", "allowed"), { recursive: true });
  for (const install of ["plain", "traced"]) {
    await mkdir(join(root, install, "dist", "hooks"), { recursive: true });
    await writeFile(join(root, install, "plugin.json"), JSON.stringify({ name: "agent-team" }));
  }
  for (const hook of [track, scope] as const) built.set(hook, await buildHook(hook));
  const board = new TaskBoard({ workspaceRoot: workspace, boardId: "hook-lazy" });
  try {
    boardId = board.boardId;
    const task = await board.createTask({ subject: "Test lazy audit", description: "One scoped assignment.",
      writeScopes: ["src/allowed"] });
    taskId = task.id;
    await board.updateTask({ taskId, expectedRevision: task.revision, action: "claim", caller: "worker" });
    await bindNativeMember(board, { conversationId: workerId, memberId: "worker", role: "worker" });
    await bindNativeMember(board, { conversationId: reviewerId, memberId: "reviewer", role: "reviewer" });
  } finally {
    await board.close();
  }
}, 30_000);

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("lightweight hook dependencies", () => {
  it("preserves shape redaction boundaries, ordering, and the legacy exports", () => {
    expect(config.MAX_MODEL_ALIAS_LENGTH).toBe(MAX_MODEL_ALIAS_LENGTH);
    expect(MAX_MODEL_ALIAS_LENGTH).toBe(256);
    expect(config.redactCredentialShapes).toBe(redactCredentialShapes);
    const fakeBearer = ["fake", ".+/="].join("");
    const fakeHeaderValue = ["ab", "cd"].join("");
    const cases = [
      [`Bearer ${fakeBearer}`, `Bearer ${"[redacted]"}`],
      [["apiKey", fakeHeaderValue].join(":"), ["apiKey", "[redacted]"].join(":")],
      [["sk", "fakeAb_8"].join("-"), "[redacted]"],
      [["sk", "short77"].join("-"), ["sk", "short77"].join("-")],
      ["Authorization: bEaReR  fake._+/0", "Authorization: bEaReR  [redacted]"],
      ["Bearer short77", "Bearer short77"],
      ['"X-API-KEY": "demo"', '"X-API-KEY": "[redacted]"'],
      ["access_token: abc", "access_token: abc"],
      ["Authorization: Basic; authorization=TOKEN; authorization: Digest", "Authorization: Basic; authorization=TOKEN; authorization: Digest"],
      ["openai/benign-model", "openai/benign-model"],
    ] as const;
    for (const [input, expected] of cases) {
      expect(redactCredentialShapes(input)).toBe(expected);
      expect(redactCredentialShapes(expected)).toBe(expected);
    }
  });

  it("remembers a valid workspace without letting an invalid or temp path overwrite it", async () => {
    expect(recovery.readActiveWorkspace).toBe(active.readActiveWorkspace);
    expect(recovery.rememberActiveWorkspace).toBe(active.rememberActiveWorkspace);
    expect(recovery.sameWorkspace).toBe(active.sameWorkspace);
    expect(active.sameWorkspace(workspace.toUpperCase(), workspace.toLowerCase())).toBe(process.platform === "win32");
    expect(recovery.isTempWorkspacePath).toBe(active.isTempWorkspacePath);
    const temporary = join(root, "simulated-temp");
    const prefsHome = join(root, "prefs");
    await mkdir(temporary);
    await mkdir(prefsHome);
    for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, temporary);
    try {
      expect(active.isTempWorkspacePath(workspace)).toBe(false);
      expect(active.isTempWorkspacePath(temporary)).toBe(true);
      expect(active.readActiveWorkspace(prefsHome)).toBeNull();
      await active.rememberActiveWorkspace(`  ${workspace}  `, { home: prefsHome, conversationId: ` ${workerId} ` });
      const remembered = active.readActiveWorkspace(prefsHome);
      expect(remembered).toEqual({ workspace_root: workspace, conversation_id: workerId, updated_at: expect.any(String) });
      await recovery.rememberActiveWorkspace(temporary, { home: prefsHome });
      await recovery.rememberActiveWorkspace("relative-workspace", { home: prefsHome });
      expect(recovery.readActiveWorkspace(prefsHome)).toEqual(remembered);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([track, scope] as const)("bundles %s as one small CJS file with only Node external imports", (hook) => {
    const { bytes, metafile } = built.get(hook)!;
    const inputs = Object.keys(metafile.inputs).map((name) => name.replaceAll("\\", "/"));
    const banned = /(?:^|\/)(?:zod\/|(?:worktree-merge|runtime-control|board-recovery|external\/config)\.ts$)/u;
    expect(inputs.filter((name) => banned.test(name))).toEqual([]);
    const hasBoard = inputs.some((name) => name.endsWith("/task-board.ts"));
    expect(hasBoard).toBe(hook === scope);
    const outputs = Object.values(metafile.outputs);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.imports.every((entry) => entry.external && isBuiltin(entry.path))).toBe(true);
    expect(bytes).toBeLessThan(bundleLimit[hook]);
  });

  it("only initializes scope audit and approval code on the CJS branches that use it", async () => {
    const { outfile } = await buildHook(scope, true);
    for (const input of [payload(unboundId, read), payload(unboundId, write("src/other/b.ts")),
      payload(workerId, lazy("team_task_list")), { ...payload(workerId, write("src/other/b.ts")), workspacePaths: [] }]) {
      const result = runHook(outfile, input);
      expect(result.decision).toEqual(allow);
      expectInitialized(result.stderr);
    }
    // Bound activity can legitimately need the lock even when scope audit is skipped.
    for (const input of [payload(workerId, read), payload(workerId, write("")),
      payload(reviewerId, write("src/other/b.ts"))]) {
      const result = runHook(outfile, input);
      expect(result.decision).toEqual(allow);
      expectInitialized(result.stderr, "proper-lockfile");
    }
    const plan = runHook(outfile, payload(unboundId, lazy("team_plan_decide")));
    expect(plan.decision).toEqual({ decision: "force_ask" });
    expectInitialized(plan.stderr, "approval", "proper-lockfile");
    const allowed = runHook(outfile, payload(workerId, write("src/allowed/a.ts")));
    expect(allowed.decision).toEqual(allow);
    expectInitialized(allowed.stderr, "task-board", "proper-lockfile");
    const blocked = runHook(outfile, payload(workerId, { ...write("src/other/b.ts"), name: "edit_file" }));
    expect(blocked.decision).toEqual({ decision: "force_ask",
      reason: "This write is outside the write_scopes of your current task; confirm it with the user." });
    expectInitialized(blocked.stderr, "task-board", "proper-lockfile", "approval");
    const activity = await readBoardActivity(workspace, join(workspace, ".agent-team"), boardId);
    expect(activity?.members.find((member) => member.member_id === "worker")?.logs.at(-1)).toMatchObject({
      state: "blocked", scope_conflict_task_ids: [taskId],
    });
  }, 30_000);

  it("keeps track-activity preferences and their lock off unbound tool events", async () => {
    const { outfile } = await buildHook(track, true);
    const result = runHook(outfile, payload(unboundId, read));
    expect(result.decision).toEqual(allow);
    expectInitialized(result.stderr);
    const start = runHook(outfile, payload(workerId, undefined, "SessionStart"));
    expect(start.decision).toEqual({});
    expectInitialized(start.stderr, "active-workspace", "proper-lockfile");
    expect(active.readActiveWorkspace(home)).toMatchObject({ workspace_root: workspace, conversation_id: workerId });
  });

  it.each([track, scope] as const)("records %s cold-start latency using fresh Node processes", (hook) => {
    const { outfile, bytes } = built.get(hook)!;
    const input = payload(unboundId, read);
    const samples = Array.from({ length: 13 }, () => {
      const result = runHook(outfile, input);
      expect(result.decision).toEqual(allow);
      expect(result.stderr).toBe("");
      return result.elapsedMs;
    }).sort((a, b) => a - b);
    // Wall time is diagnostic, not a CI budget; the byte budget above is deterministic.
    console.info(`[hook cold-start] ${hook}: ${originalBytes[hook]} B baseline -> ${bytes} B; ` +
      `median ${samples[6]!.toFixed(1)} ms (${samples[0]!.toFixed(1)}–${samples[12]!.toFixed(1)} ms, n=${samples.length})`);
  }, 30_000);
});

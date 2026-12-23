import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import lockfile from "proper-lockfile";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { bindNativeMember, boardLeadConversation, readBoardActivity, recordNativeActivity } from "../src/activity";
import { buildUiSnapshot } from "../src/ui/snapshot";
import type { ApprovalMode } from "../src/approval";
import { TaskBoard } from "../src/task-board";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const HOOK_TIMEOUT_MS = 20_000;

interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

type HookStdin = string | "closed" | "ignored";

interface HookOptions {
  workspace: string;
  stateDir: string;
  args?: readonly string[];
  approvalMode?: ApprovalMode;
  processCwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

let artifactRoot: string;
let trackWorkspace: string;
let trackStateDir: string;
let trackHookPath: string;
let scopeWorkspace: string;
/** A directory outside the scope workspace, reached through a link below it. */
let scopeOutsideRoot: string;
let scopeStateDir: string;
let scopeHookPath: string;
let scopeBoard: TaskBoard | null = null;
const trackConversationId = randomUUID();
const scopeConversationId = randomUUID();
/** The confirmation reason the write-scope hook emits for an outside target. */
const OUT_OF_SCOPE_REASON = "This write is outside the write_scopes of your current task; confirm it with the user.";
const installs = ["agent-team", "rein1t--agent-team"] as const;
const scopeScript = "dist/hooks/check-write-scope.js";
const trackScript = "dist/hooks/track-activity.js";
type ToolEvent = "PreToolUse" | "PostToolUse";
const lifecycleEvents = ["SessionStart", "PreInvocation", "Stop"] as const;
type CommandHook = { type: string; command: string; timeout: number };
type HookManifest = Record<string, Partial<
  Record<ToolEvent, { matcher: string; hooks: CommandHook[] }[]>
  & Record<typeof lifecycleEvents[number], CommandHook[]>
>>;
let hookManifest: HookManifest;
let pluginManifest: { name: string };

function matchedHooks(event: ToolEvent, toolName: string): CommandHook[] {
  return Object.values(hookManifest).flatMap((group) => group[event] ?? [])
    .filter(({ matcher }) => new RegExp(matcher).test(toolName))
    .flatMap(({ hooks }) => hooks);
}

function runHook(hookPath: string, stdin: HookStdin, options: HookOptions): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    // An absent fixture mode is not an empty (invalid) host override.
    const inheritedEnv = { ...process.env };
    delete inheritedEnv.AGENT_TEAM_APPROVAL_MODE;
    const child = spawn(process.execPath, [hookPath, ...(options.args ?? [])], {
      cwd: options.processCwd ?? options.workspace,
      env: { ...inheritedEnv, ...options.env, HOME: artifactRoot, USERPROFILE: artifactRoot,
        AGENT_TEAM_STATE_DIR: options.stateDir,
        ...(options.approvalMode == null ? {} : { AGENT_TEAM_APPROVAL_MODE: options.approvalMode }) },
      stdio: [stdin === "ignored" ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      callback();
    };
    timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error(`hook ${path.basename(hookPath)} timed out`)));
    }, HOOK_TIMEOUT_MS);
    timer.unref();
    if (child.stdout !== null) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
    }
    if (child.stderr !== null) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
    }
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => resolve({ code, stdout, stderr })));
    if (stdin !== "ignored" && child.stdin !== null) {
      if (stdin === "closed") child.stdin.end();
      else child.stdin.end(stdin);
    }
  });
}

function decisionOf(stdout: string): Record<string, unknown> {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  expect(lines).toHaveLength(1);
  const line = lines[0];
  expect(line).toBeDefined();
  const parsed: unknown = JSON.parse(line as string);
  expect(parsed).not.toBeNull();
  expect(typeof parsed).toBe("object");
  return parsed as Record<string, unknown>;
}

function payload(
  workspace: string,
  conversationId: string,
  hookEventName: string,
  toolCall: ToolCall,
): string {
  return JSON.stringify({
    conversationId,
    workspacePaths: [workspace],
    cwd: workspace,
    hookEventName,
    toolCall,
  });
}

/**
 * Encodes one tool name argument the way the Antigravity 2.38 transcript does:
 * the value itself is JSON.stringify'd, so the hook sees one extra JSON layer.
 */
function wireText(value: string): string {
  return JSON.stringify(value);
}

/**
 * The 2.38 transcript also stringifies an absolute Path argument, and the
 * probe kept its Windows drive letter lowercase.
 */
function wirePath(value: string): string {
  const lowered = process.platform === "win32"
    ? value.replace(/^([A-Z]):/u, (_match, drive: string) => `${drive.toLowerCase()}:`)
    : value;
  return JSON.stringify(lowered);
}

async function buildHook(entry: string, outfile: string): Promise<void> {
  await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    logLevel: "silent",
  });
}

function installRoot(fixture: string): string {
  return path.join(artifactRoot, "installs", fixture);
}

async function copyHookInstall(fixture: string, manifest?: string): Promise<string> {
  const root = installRoot(fixture);
  await mkdir(path.join(root, "dist", "hooks"), { recursive: true });
  await Promise.all([copyFile(scopeHookPath, path.join(root, scopeScript)), copyFile(trackHookPath, path.join(root, trackScript))]);
  if (manifest !== undefined) await writeFile(path.join(root, "plugin.json"), manifest);
  return root;
}

beforeAll(async () => {
  artifactRoot = await mkdtemp(path.join(tmpdir(), "agent-team-hook-artifacts-"));
  trackWorkspace = await mkdtemp(path.join(tmpdir(), "agent-team-hook-track-"));
  scopeWorkspace = await mkdtemp(path.join(tmpdir(), "agent-team-hook-scope-"));
  trackStateDir = path.join(trackWorkspace, ".agent-team");
  scopeStateDir = path.join(scopeWorkspace, ".agent-team");
  // Recreate the production CJS entrypoint layout without requiring a pre-existing dist/.
  const shortRoot = installRoot("short");
  trackHookPath = path.join(shortRoot, trackScript);
  scopeHookPath = path.join(shortRoot, scopeScript);
  await buildHook("mcp-server/src/hooks/track-activity.ts", trackHookPath);
  await buildHook("mcp-server/src/hooks/check-write-scope.ts", scopeHookPath);
  await copyFile(path.join(repoRoot, "plugin.json"), path.join(shortRoot, "plugin.json"));
  hookManifest = JSON.parse(await readFile(path.join(repoRoot, "hooks.json"), "utf8"));
  pluginManifest = JSON.parse(await readFile(path.join(shortRoot, "plugin.json"), "utf8"));
  // The market installer changes plugin.json.name, not the hook binaries or matchers.
  await copyHookInstall("scoped", JSON.stringify({ ...pluginManifest, name: installs[1] }));
  await mkdir(path.join(scopeWorkspace, "src", "allowed"), { recursive: true });
  await mkdir(path.join(scopeWorkspace, "src", "other"), { recursive: true });
  scopeOutsideRoot = await mkdtemp(path.join(tmpdir(), "agent-team-outside-"));
  const board = new TaskBoard({ workspaceRoot: scopeWorkspace, stateDir: ".agent-team" });
  scopeBoard = board;
  const task = await board.createTask({
    subject: "Hook regression fixture",
    description: "A claimed task with one write scope for the hook tests.",
    writeScopes: ["src/allowed"],
  });
  await board.updateTask({
    taskId: task.id,
    expectedRevision: task.revision,
    action: "claim",
    caller: "worker",
  });
  await bindNativeMember(board, {
    conversationId: scopeConversationId,
    memberId: "worker",
    role: "worker",
  });
});

afterAll(async () => {
  await scopeBoard?.close();
  if (scopeOutsideRoot !== undefined) {
    await rm(scopeOutsideRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  await rm(artifactRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(trackWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(scopeWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("installed hook manifest routing", () => {
  it.each(["read_file", "list_dir", "grep_search"])("starts no hook for native %s", (name) => {
    expect(matchedHooks("PreToolUse", name)).toEqual([]);
    expect(matchedHooks("PostToolUse", name)).toEqual([]);
  });

  it.each([
    ["search_web", trackScript + " --pre-tool-use"],
    ["run_command", trackScript + " --pre-tool-use"],
    ["send_message", trackScript + " --pre-tool-use"],
    ["edit_file", scopeScript],
    ["write_file", scopeScript],
    ["call_mcp_tool", scopeScript],
    ...installs.flatMap((name) => [
      [`mcp_${name}_task-board_team_plan_decide`, scopeScript],
      [`mcp_${name}_task-board_team_task_update`, trackScript + " --pre-tool-use"],
      [`mcp_${name}_task-board_team_external_message`, trackScript + " --pre-tool-use"],
    ] as const),
  ] as const)("retains the pre/post routes for %s", (name, preHook) => {
    expect(matchedHooks("PreToolUse", name).map(({ command }) => command)).toEqual([`node ./${preHook}`]);
    expect(matchedHooks("PostToolUse", name).map(({ command }) => command)).toEqual([`node ./${trackScript}`]);
  });

  it.each(lifecycleEvents)("keeps activity tracking on %s", (event) => {
    expect(Object.values(hookManifest).flatMap((group) => group[event] ?? [])).toEqual([
      { type: "command", command: `node ./${trackScript}`, timeout: 5 },
    ]);
  });
});

describe("track-activity hook decisions", () => {
  const runTrack = (stdin: HookStdin, args: readonly string[] = []) =>
    runHook(trackHookPath, stdin, { workspace: trackWorkspace, stateDir: trackStateDir, args });

  it("emits one explicit allow for a valid PreToolUse read when flagged", async () => {
    const input = payload(trackWorkspace, trackConversationId, "PreToolUse", {
      name: "read_file",
      args: { Path: "src/read.ts" },
    });
    const result = await runTrack(input, ["--pre-tool-use"]);
    expect(result.code).toBe(0);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("emits one explicit allow for a valid PreToolUse MCP call when flagged", async () => {
    const input = payload(trackWorkspace, trackConversationId, "PreToolUse", {
      name: "call_mcp_tool",
      args: {
        ServerName: "agent-team_task-board",
        ToolName: "team_task_list",
        Arguments: {},
      },
    });
    const result = await runTrack(input, ["--pre-tool-use"]);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("emits one explicit allow for any PreToolUse call, even an untracked tool", async () => {
    const input = payload(trackWorkspace, trackConversationId, "PreToolUse", {
      name: "todo_write",
      args: {},
    });
    const result = await runTrack(input, ["--pre-tool-use"]);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it.each([
    ["malformed stdin", "{not-json"],
    ["missing stdin", "closed"],
  ] as const)("emits one explicit allow for %s when flagged", async (_label, stdin) => {
    const result = await runTrack(stdin, ["--pre-tool-use"]);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("uses a valid PreToolUse event name as the flag fallback", async () => {
    const input = payload(trackWorkspace, trackConversationId, "PreToolUse", {
      name: "read_file",
      args: { Path: "src/read.ts" },
    });
    const result = await runTrack(input);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it.each(["SessionStart", "PostToolUse", "PreInvocation", "Stop"] as const)("emits {} for %s without the flag", async (eventName) => {
    const input = payload(trackWorkspace, trackConversationId, eventName, {
      name: "read_file",
      args: { Path: "src/read.ts" },
    });
    const result = await runTrack(input);
    expect(decisionOf(result.stdout)).toEqual({});
  });

  it.each(["PreInvocation", "SessionStart"] as const)("only remembers a workspace with team state on %s", async (eventName) => {
    const foreground = await mkdtemp(path.join(artifactRoot, "foreground-"));
    const background = await mkdtemp(path.join(artifactRoot, "background-"));
    const activeFile = path.join(artifactRoot, ".gemini", "config", "agent-team", "active-workspace.json");
    const dispatch = async (workspace: string, conversationId: string) => {
      const result = await runHook(trackHookPath, payload(workspace, conversationId, eventName, {
        name: "read_file", args: { Path: "src/read.ts" },
      }), { workspace, stateDir: path.join(workspace, ".agent-team") });
      expect(result.code).toBe(0);
      expect(decisionOf(result.stdout)).toEqual({});
    };
    const foregroundId = randomUUID();
    const backgroundId = randomUUID();
    await mkdir(path.join(foreground, ".agent-team"));
    await dispatch(foreground, foregroundId);
    const before = await readFile(activeFile, "utf8");
    expect(JSON.parse(before)).toMatchObject({ workspace_root: await realpath(foreground), conversation_id: foregroundId });

    await dispatch(background, backgroundId);
    expect(await readFile(activeFile, "utf8")).toBe(before);

    await mkdir(path.join(background, ".agent-team"));
    await dispatch(background, backgroundId);
    expect(JSON.parse(await readFile(activeFile, "utf8"))).toMatchObject({
      workspace_root: await realpath(background), conversation_id: backgroundId,
    });
  });

  it("captures Lead from a verified host conversation and ignores other conversations", async () => {
    const boardId = "wake-binding";
    const board = new TaskBoard({ workspaceRoot: trackWorkspace, boardId });
    const leadId = randomUUID();
    const workerId = randomUUID();
    try {
      await bindNativeMember(board, { conversationId: leadId, memberId: "lead", role: "lead" });
      await bindNativeMember(board, { conversationId: workerId, memberId: "worker", role: "worker" });
      const activityFile = path.join(trackStateDir, boardId, "activity.json");
      const data = JSON.parse(await readFile(activityFile, "utf8"));
      delete data.lead_conversation_id; // A board written before the v0.3.5 field was introduced.
      await writeFile(activityFile, JSON.stringify(data));
      const session = (conversationId: string) => runTrack(JSON.stringify({
        conversationId, hookEventName: "SessionStart", workspacePaths: [trackWorkspace], cwd: trackWorkspace,
      }));
      await session(workerId);
      await session(randomUUID());
      expect(await boardLeadConversation(board)).toBeNull();
      expect(decisionOf((await session(leadId)).stdout)).toEqual({});
      expect(await boardLeadConversation(board)).toMatchObject({ conversation_id: leadId, board_id: boardId });
      expect(JSON.stringify(await buildUiSnapshot(board))).not.toContain(leadId);
    } finally {
      await board.close();
    }
  });

  it("does not write a stale Lead event to the source after a cross-board move", async () => {
    const source = new TaskBoard({ workspaceRoot: trackWorkspace, boardId: "wake-race-source" });
    const destination = new TaskBoard({ workspaceRoot: trackWorkspace, boardId: "wake-race-destination" });
    const conversationId = randomUUID();
    const lead = { conversationId, memberId: "lead", role: "lead" } as const;
    const activityFile = path.join(source.stateDir, source.boardId, "activity.json");
    try {
      await bindNativeMember(source, lead);
      let sourceAfterMove: string | undefined;
      const acquire = lockfile.lock;
      const spy = vi.spyOn(lockfile, "lock").mockImplementationOnce(async (file, options) => {
        // The hook has resolved the source binding but has not taken its lock.
        expect(path.relative(activityFile, file)).toBe("");
        await bindNativeMember(destination, lead);
        sourceAfterMove = await readFile(activityFile, "utf8");
        return acquire(file, options);
      });
      try {
        expect(await recordNativeActivity(trackWorkspace, trackStateDir, conversationId, { state: "thinking" })).toBe(false);
      } finally {
        spy.mockRestore();
      }
      expect(sourceAfterMove).toBeDefined();
      const sourceAfterHook = await readFile(activityFile, "utf8");
      expect(sourceAfterHook).toBe(sourceAfterMove);
      expect(JSON.parse(sourceAfterHook)).not.toHaveProperty("lead_conversation_id");
      expect(await boardLeadConversation(destination)).toMatchObject({ conversation_id: conversationId });
    } finally {
      await Promise.all([source.close(), destination.close()]);
    }
  });

  it("emits {} for malformed input without the flag", async () => {
    const result = await runTrack("{not-json");
    expect(decisionOf(result.stdout)).toEqual({});
  });
});

describe("check-write-scope hook decisions", () => {
  const runScope = (input: HookStdin, approvalMode: ApprovalMode | null = "strict") =>
    runHook(scopeHookPath, input, { workspace: scopeWorkspace, stateDir: scopeStateDir, approvalMode: approvalMode ?? undefined });
  const scopePayload = (toolCall: ToolCall) =>
    payload(scopeWorkspace, scopeConversationId, "PreToolUse", toolCall);

  const planCases: Array<[string, ToolCall]> = [
    ["lazy approve", {
      name: "call_mcp_tool",
      args: {
        ServerName: "agent-team_task-board",
        ToolName: "team_plan_decide",
        Arguments: { decision: "approve" },
      },
    }],
    ["lazy reject", {
      name: "call_mcp_tool",
      args: {
        ServerName: "agent-team_task-board",
        ToolName: "team_plan_decide",
        Arguments: { decision: "reject" },
      },
    }],
    ["eager approve", {
      name: "mcp_agent-team_task-board_team_plan_decide",
      args: { decision: "approve" },
    }],
    ["eager reject", {
      name: "mcp_agent-team_task-board_team_plan_decide",
      args: { decision: "reject" },
    }],
    ["lazy approve with wire-encoded arguments", {
      name: "call_mcp_tool",
      args: {
        ServerName: wireText("agent-team_task-board"),
        ToolName: wireText("team_plan_decide"),
        Arguments: JSON.stringify({ decision: "approve" }),
      },
    }],
  ];

  it.each(planCases)("returns force_ask for a %s decision", async (_label, toolCall) => {
    const result = await runScope(scopePayload(toolCall));
    expect(decisionOf(result.stdout)).toEqual({ decision: "force_ask" });
  });

  it.each([null, "follow-host", "auto"] as const)("delegates plan and write approval to the host in mode %s", async (mode) => {
    const plan = await runScope(scopePayload(planCases[0]![1]), mode);
    expect(decisionOf(plan.stdout)).toEqual({ decision: "allow" });
    const write = await runScope(scopePayload({
      name: "write_file", args: { Path: "src/other/deeper/out.ts" },
    }), mode);
    expect(decisionOf(write.stdout)).toEqual({ decision: "allow" });
    if (mode === "auto") {
      expect(scopeBoard).not.toBeNull();
      const snapshot = await buildUiSnapshot(scopeBoard!);
      expect(snapshot.tasks).toContainEqual(expect.objectContaining({ id: "task-1", has_scope_conflict: true }));
      expect(snapshot.edges).toContainEqual(expect.objectContaining({ kind: "conflict", from: "lead", to: "worker" }));
      expect(JSON.stringify(snapshot)).not.toContain("out.ts");
    }
  });

  it("allows a lazy team_task_list without forcing a plan approval", async () => {
    const input = scopePayload({
      name: "call_mcp_tool",
      args: {
        ServerName: "agent-team_task-board",
        ToolName: "team_task_list",
        Arguments: {},
      },
    });
    const result = await runScope(input);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a wire-encoded lazy team_task_list that is not the plan tool", async () => {
    const input = scopePayload({
      name: "call_mcp_tool",
      args: {
        ServerName: wireText("agent-team_task-board"),
        ToolName: wireText("team_task_list"),
        Arguments: JSON.stringify({ status: "pending" }),
      },
    });
    const result = await runScope(input);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a bound native write inside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "edit_file",
      args: { Path: "src/allowed/file.ts" },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a wire-encoded native write inside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: {
        Path: wirePath(path.join(scopeWorkspace, "src", "allowed", "wire-probe.ts")),
        Content: wireText("hook-check"),
      },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("forces confirmation for a bound native write outside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "edit_file",
      args: { Path: "src/other/file.ts" },
    }));
    expect(decisionOf(result.stdout)).toEqual({
      decision: "force_ask",
      reason: OUT_OF_SCOPE_REASON,
    });
  });

  // Code review #1: a native hook must let the native member write a handoff into the
  // artifact directory of its own board, while every other board and board state file
  // stays behind the ordinary write_scopes confirmation.
  it("allows current-board artifact writes while other boards stay out of scope", async () => {
    const artifact = await runScope(scopePayload({
      name: "write_file",
      args: { Path: ".agent-team/artifacts/default/summary.md", Content: wireText("long report") },
    }));
    expect(decisionOf(artifact.stdout)).toEqual({ decision: "allow" });

    const otherBoard = await runScope(scopePayload({
      name: "write_file",
      args: { Path: ".agent-team/artifacts/other/summary.md", Content: wireText("long report") },
    }));
    expect(decisionOf(otherBoard.stdout)).toEqual({ decision: "force_ask", reason: OUT_OF_SCOPE_REASON });

    const stateFile = await runScope(scopePayload({
      name: "edit_file",
      args: { Path: ".agent-team/default/journal.jsonl" },
    }));
    expect(decisionOf(stateFile.stdout)).toEqual({ decision: "force_ask", reason: OUT_OF_SCOPE_REASON });
  });

  it("forces confirmation for a wire-encoded native write outside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: {
        Path: wirePath(path.join(scopeWorkspace, "src", "other", "wire-probe.ts")),
        Content: wireText("hook-check"),
      },
    }));
    expect(decisionOf(result.stdout)).toEqual({
      decision: "force_ask",
      reason: OUT_OF_SCOPE_REASON,
    });
  });

  it("allows a native write when no native member is bound", async () => {
    const input = payload(trackWorkspace, trackConversationId, "PreToolUse", {
      name: "edit_file",
      args: { Path: "src/unbound/file.ts" },
    });
    const result = await runHook(scopeHookPath, input, {
      workspace: trackWorkspace,
      stateDir: trackStateDir,
    });
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  // A new file may live several levels below any existing directory: the hook
  // must walk up to the nearest existing ancestor, so `new-dir/deeper/` cannot be
  // used as a way around the write_scopes check of the bound task.
  const multiLevelInside = path.join("src", "allowed", "new-dir", "deeper", "file.ts");
  const multiLevelOutside = path.join("src", "other", "new-dir", "deeper", "file.ts");

  it("allows a new multi-level write inside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: { Path: multiLevelInside, Content: "hook-check" },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a wire-encoded new multi-level write inside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: {
        Path: wirePath(path.join(scopeWorkspace, multiLevelInside)),
        Content: wireText("hook-check"),
      },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("forces confirmation for a new multi-level write outside the task write scopes", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: { Path: multiLevelOutside, Content: "hook-check" },
    }));
    expect(decisionOf(result.stdout)).toEqual({
      decision: "force_ask",
      reason: OUT_OF_SCOPE_REASON,
    });
  });

  it("refuses a new nested write redirected outside by a linked ancestor", async () => {
    const link = path.join(scopeWorkspace, "src", "link-out");
    const type = process.platform === "win32" ? "junction" : "dir";
    await symlink(scopeOutsideRoot, link, type);
    const result = await runScope(scopePayload({
      name: "write_file",
      args: { Path: path.join(link, "new-dir", "file.ts"), Content: "hook-check" },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "force_ask", reason: OUT_OF_SCOPE_REASON });
  });

  it("requires confirmation for a target that resolves through a dangling link", async () => {
    const link = path.join(scopeWorkspace, "src", "allowed", "dangling");
    // A directory junction works without elevated symlink privileges on Windows.
    await symlink(path.join(scopeOutsideRoot, "absent"), link, process.platform === "win32" ? "junction" : "dir");
    const result = await runScope(scopePayload({
      name: "write_file",
      args: { Path: path.join(link, "new.ts"), Content: "hook-check" },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "force_ask", reason: OUT_OF_SCOPE_REASON });
  });

  it.each(["~/.config/fixture.txt", "src/allowed/file.ts:stream"])("requires confirmation for an unsafe path: %s", async (target) => {
    const result = await runScope(scopePayload({ name: "write_file", args: { Path: target } }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "force_ask", reason: OUT_OF_SCOPE_REASON });
  });

  it("allows a new nested write redirected into the assigned scope", async () => {
    const link = path.join(scopeWorkspace, "src", "other", "linked");
    const target = path.join(scopeWorkspace, "src", "allowed");
    const type = process.platform === "win32" ? "junction" : "dir";
    await symlink(target, link, type);
    const result = await runScope(scopePayload({
      name: "write_file",
      args: { Path: path.join(link, "new-dir", "file.ts"), Content: "hook-check" },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a malformed JSON-encoded native write path instead of prompting", async () => {
    const result = await runScope(scopePayload({
      name: "write_file",
      args: {
        Path: `"${path.join(scopeWorkspace, "src", "other", "broken.ts")}`,
        Content: wireText("hook-check"),
      },
    }));
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a wire-encoded lazy plan call with malformed JSON arguments", async () => {
    const input = scopePayload({
      name: "call_mcp_tool",
      args: {
        ServerName: wireText("agent-team_task-board"),
        ToolName: wireText("team_plan_decide"),
        Arguments: '{"decision":"approve"',
      },
    });
    const result = await runScope(input);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });

  it("allows a wire-encoded out-of-scope write when the payload is incomplete", async () => {
    const input = JSON.stringify({
      conversationId: scopeConversationId,
      cwd: scopeWorkspace,
      hookEventName: "PreToolUse",
      toolCall: {
        name: "write_file",
        args: {
          Path: wirePath(path.join(scopeWorkspace, "src", "other", "wire-incomplete.ts")),
          Content: wireText("hook-check"),
        },
      },
    });
    const result = await runScope(input);
    expect(decisionOf(result.stdout)).toEqual({ decision: "allow" });
  });
});

describe("built hooks route by their own installation identity", () => {
  function mcpCall(plugin: string, route: "eager" | "lazy", tool: string, args: Record<string, unknown>): ToolCall {
    const server = `${plugin}_task-board`;
    return route === "eager" ? { name: `mcp_${server}_${tool}`, args } : {
      name: "call_mcp_tool",
      args: { ServerName: wireText(server), ToolName: wireText(tool), Arguments: JSON.stringify(args) },
    };
  }

  async function routeHarness(root: string, spoof: string) {
    const workspace = await mkdtemp(path.join(artifactRoot, "route-workspace-"));
    const stateDir = path.join(workspace, ".agent-team");
    const conversationId = randomUUID();
    // Decoy identity in the working directory, environment and payload.
    await writeFile(path.join(workspace, "plugin.json"), JSON.stringify({ name: spoof }));
    const board = new TaskBoard({ workspaceRoot: workspace, stateDir });
    try {
      await bindNativeMember(board, { conversationId, memberId: "worker", role: "worker" });
    } finally {
      await board.close();
    }
    const input = (event: ToolEvent, toolCall: ToolCall) => JSON.stringify({
      ...JSON.parse(payload(workspace, conversationId, event, toolCall)),
      pluginRoot: workspace, pluginName: spoof,
    });
    const options: HookOptions = {
      workspace, stateDir, approvalMode: "strict",
      env: { PLUGIN_ROOT: workspace, AGENT_TEAM_PLUGIN_NAME: spoof },
    };
    const dispatch = async (event: ToolEvent, toolCall: ToolCall, processCwd = root) => {
      const routes = matchedHooks(event, toolCall.name);
      expect(routes).toHaveLength(1);
      const [node, entry, ...args] = routes[0]!.command.split(" ");
      expect(node).toBe("node");
      const result = await runHook(path.resolve(root, entry!), input(event, toolCall), { ...options, args, processCwd });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      return decisionOf(result.stdout);
    };
    const activity = async () => {
      const document = await readBoardActivity(workspace, stateDir, "default");
      expect(document).not.toBeNull();
      const member = document!.members.find((item) => item.member_id === "worker");
      expect(member).toBeDefined();
      return { document: document!, member: member! };
    };
    return { workspace, dispatch, activity };
  }

  const routeCases = [
    ["short", installs[0], installs[1], "eager"],
    ["short", installs[0], installs[1], "lazy"],
    ["scoped", installs[1], installs[0], "eager"],
    ["scoped", installs[1], installs[0], "lazy"],
  ] as const;

  it.each(routeCases)("tracks all three %s install actions for %s (other: %s, %s)", async (fixture, own, other, route) => {
    const { dispatch, activity } = await routeHarness(installRoot(fixture), other);
    const plan = mcpCall(own, route, "team_plan_decide", { decision: "approve" });
    expect(await dispatch("PreToolUse", plan)).toEqual({ decision: "force_ask" });
    expect((await activity()).member.logs.at(-1)).toMatchObject({ state: "blocked", tool: "team_plan_decide" });
    expect(await dispatch("PostToolUse", plan)).toEqual({});
    expect((await activity()).member.state).toBe("idle");

    const completion = mcpCall(own, route, "team_task_update", { action: "complete" });
    expect(await dispatch("PreToolUse", completion)).toEqual({ decision: "allow" });
    expect((await activity()).member.logs.at(-1)).toMatchObject({ state: "messaging", tool: "team_task_update" });
    expect(await dispatch("PostToolUse", completion)).toEqual({});
    expect((await activity()).member.logs.at(-1)).toMatchObject({ state: "completed", tool: "team_task_update" });

    const message = mcpCall(own, route, "team_external_message", { member_id: "ext:receiver" });
    expect(await dispatch("PreToolUse", message)).toEqual({ decision: "allow" });
    expect((await activity()).member.logs.at(-1)).toMatchObject({ state: "messaging", tool: "team_external_message" });
    expect(await dispatch("PostToolUse", message)).toEqual({});
    const after = await activity();
    expect(after.member.state).toBe("idle");
    expect(after.document.messages).toEqual([expect.objectContaining({ from: "worker", to: "ext:receiver" })]);
  }, HOOK_TIMEOUT_MS);

  it.each(routeCases.filter(([, , , route]) => route === "eager"))(
    "decodes an eager wire member id only for the %s install (%s, not %s)",
    async (fixture, own, other, route) => {
      const { workspace, dispatch, activity } = await routeHarness(installRoot(fixture), other);
      const before = await activity();
      const foreign = mcpCall(other, route, "team_external_message", { member_id: wireText("ext:foreign") });
      expect(await dispatch("PreToolUse", foreign, workspace)).toEqual({ decision: "allow" });
      expect(await dispatch("PostToolUse", foreign, workspace)).toEqual({});
      expect(await activity()).toEqual(before);
      const local = mcpCall(own, route, "team_external_message", { member_id: wireText("ext:wire") });
      expect(await dispatch("PreToolUse", local)).toEqual({ decision: "allow" });
      expect((await activity()).member.logs.at(-1)).toMatchObject({ state: "messaging", tool: "team_external_message" });
      expect(await dispatch("PostToolUse", local)).toEqual({});
      const after = await activity();
      expect(after.member.state).toBe("idle");
      expect(after.document.messages).toEqual([expect.objectContaining({ from: "worker", to: "ext:wire" })]);
    }, HOOK_TIMEOUT_MS,
  );

  it.each(routeCases)("ignores cross-install actions in %s for %s (other: %s, %s)", async (fixture, _own, other, route) => {
    const { workspace, dispatch, activity } = await routeHarness(installRoot(fixture), other);
    const before = await activity();
    const calls = [
      mcpCall(other, route, "team_plan_decide", { decision: "reject" }),
      mcpCall(other, route, "team_task_update", { action: "complete" }),
      mcpCall(other, route, "team_external_message", { member_id: "ext:receiver" }),
    ];
    for (const call of calls) {
      expect(await dispatch("PreToolUse", call, workspace)).toEqual({ decision: "allow" });
      expect(await dispatch("PostToolUse", call, workspace)).toEqual({});
      expect(await activity()).toEqual(before);
    }
  }, HOOK_TIMEOUT_MS);

  it.each([
    ["missing", undefined],
    ["malformed", "{oops"],
    ["wrong owner", '{"name":"domush--agent-team"}'],
    ["non-exact name", '{"name":"agent-team "}'],
  ] as const)("does not infer a server with a %s manifest", async (fixture, manifest) => {
    const root = await copyHookInstall(fixture, manifest);
    const { workspace, dispatch, activity } = await routeHarness(root, installs[1]);
    const before = await activity();
    for (const candidate of [...installs, "domush--agent-team"]) {
      const call = mcpCall(candidate, "lazy", "team_plan_decide", { decision: "approve" });
      expect(await dispatch("PreToolUse", call, workspace)).toEqual({ decision: "allow" });
      expect(await activity()).toEqual(before);
    }
  }, HOOK_TIMEOUT_MS);

  it.each(["domush--agent-team", "rein1t--agent-team-other", "rein1t--rein1t--agent-team", "Rein1t--agent-team", " rein1t--agent-team"] as const)(
    "ignores the foreign or non-exact lazy identity %s", async (candidate) => {
      const { dispatch, activity } = await routeHarness(installRoot("scoped"), candidate);
      const before = await activity();
      const call = mcpCall(candidate, "lazy", "team_plan_decide", { decision: "approve" });
      expect(await dispatch("PreToolUse", call)).toEqual({ decision: "allow" });
      expect(await activity()).toEqual(before);
    }, HOOK_TIMEOUT_MS,
  );
});

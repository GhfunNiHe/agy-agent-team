import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bindNativeMember, boardLeadConversation } from "../src/activity";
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

function runHook(hookPath: string, stdin: HookStdin, options: HookOptions): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath, ...(options.args ?? [])], {
      cwd: options.workspace,
      env: { ...process.env, HOME: artifactRoot, USERPROFILE: artifactRoot,
        AGENT_TEAM_STATE_DIR: options.stateDir, AGENT_TEAM_APPROVAL_MODE: options.approvalMode ?? "" },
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

beforeAll(async () => {
  artifactRoot = await mkdtemp(path.join(tmpdir(), "agent-team-hook-artifacts-"));
  trackWorkspace = await mkdtemp(path.join(tmpdir(), "agent-team-hook-track-"));
  scopeWorkspace = await mkdtemp(path.join(tmpdir(), "agent-team-hook-scope-"));
  trackStateDir = path.join(trackWorkspace, ".agent-team");
  scopeStateDir = path.join(scopeWorkspace, ".agent-team");
  trackHookPath = path.join(artifactRoot, "track-activity.cjs");
  scopeHookPath = path.join(artifactRoot, "check-write-scope.cjs");
  await buildHook("mcp-server/src/hooks/track-activity.ts", trackHookPath);
  await buildHook("mcp-server/src/hooks/check-write-scope.ts", scopeHookPath);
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

/** E3 P2-16 — hook tool attribution must be scoped to the task-board MCP server. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bindNativeMember, readBoardActivity } from "../src/activity.js";
import { trackActivity } from "../src/hooks/activity-events.js";
import { TaskBoard } from "../src/task-board.js";

const TASK_BOARD_SERVER = "agent-team_task-board";
const boards: TaskBoard[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (boards.length > 0) await boards.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Harness {
  readonly workspaceRoot: string;
  readonly board: TaskBoard;
  readonly conversationId: string;
}

async function setup(): Promise<Harness> {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "e3-control-hooks-"));
  tempDirs.push(workspaceRoot);
  const board = new TaskBoard({ workspaceRoot, boardId: "default", stateDir: ".agent-team" });
  boards.push(board);
  const conversationId = randomUUID();
  await bindNativeMember(board, { conversationId, memberId: "worker", role: "worker" });
  return { workspaceRoot, board, conversationId };
}

function hookInput(harness: Harness, toolCall: { name: string; args: Record<string, unknown> }): Record<string, unknown> {
  return {
    conversationId: harness.conversationId,
    cwd: harness.workspaceRoot,
    workspacePaths: [harness.workspaceRoot],
    toolCall,
  };
}

async function activityOf(harness: Harness) {
  const document = await readBoardActivity(harness.workspaceRoot, ".agent-team", "default");
  expect(document).not.toBeNull();
  const member = document!.members.find((item) => item.member_id === "worker");
  expect(member).toBeDefined();
  return { document: document!, member: member! };
}

function lazyCall(server: string, tool: string, args: Record<string, unknown>) {
  return { name: "call_mcp_tool", args: { ServerName: server, ToolName: tool, Arguments: JSON.stringify(args) } };
}

const ignoredToolCalls = [
  {
    label: "a lazy completion on another server",
    toolCall: lazyCall("other-server", "team_task_update", { action: "complete" }),
  },
  {
    label: "a stray eager completion name that carries no server",
    toolCall: { name: "mcp_team_task_update", args: { action: "complete" } },
  },
  {
    label: "a lazy external message on another server",
    toolCall: lazyCall("other-server", "team_external_message", { member_id: "ext:receiver" }),
  },
  {
    label: "a stray eager external message name that carries no server",
    toolCall: { name: "mcp_team_external_message", args: { member_id: "ext:receiver" } },
  },
];

for (const entry of ignoredToolCalls) {
  it(`ignores ${entry.label}`, async () => {
    const harness = await setup();
    const before = await activityOf(harness);
    const beforeLogs = before.member.logs.length;

    await trackActivity(hookInput(harness, entry.toolCall), "PreToolUse");
    const afterPre = await activityOf(harness);
    expect(afterPre.member.state).toBe("idle");
    expect(afterPre.member.logs).toHaveLength(beforeLogs);

    await trackActivity(hookInput(harness, entry.toolCall), "PostToolUse");
    const afterPost = await activityOf(harness);
    expect(afterPost.member.state).toBe("idle");
    expect(afterPost.member.logs).toHaveLength(beforeLogs);
    expect(afterPost.document.messages).toHaveLength(0);
  });
}

it("keeps a foreign MCP tool failure as generic activity, not a task completion", async () => {
  const harness = await setup();
  const toolCall = lazyCall("rein1t--agent-team_task-board", "team_task_update", { action: "complete" });
  const input = hookInput(harness, toolCall);
  await trackActivity(input, "PreToolUse");
  expect((await activityOf(harness)).member.state).toBe("idle");
  await trackActivity({ ...input, toolResult: { isError: true } }, "PostToolUse");
  const after = await activityOf(harness);
  expect(after.member.logs.at(-1)).toMatchObject({ state: "error", tool: "team_task_update" });
  expect(after.document.messages).toHaveLength(0);
});

const acceptedCompletions = [
  {
    label: "a lazy completion on the task-board server",
    toolCall: lazyCall(TASK_BOARD_SERVER, "team_task_update", { action: "complete" }),
  },
  {
    label: "an eager completion on the task-board server",
    toolCall: { name: `mcp_${TASK_BOARD_SERVER}_team_task_update`, args: { action: "complete" } },
  },
];

for (const entry of acceptedCompletions) {
  it(`still records ${entry.label}`, async () => {
    const harness = await setup();
    await trackActivity(hookInput(harness, entry.toolCall), "PreToolUse");
    const afterPre = await activityOf(harness);
    expect(afterPre.member.state).toBe("messaging");
    expect(afterPre.member.logs.at(-1)).toMatchObject({ tool: "team_task_update" });

    await trackActivity(hookInput(harness, entry.toolCall), "PostToolUse");
    const afterPost = await activityOf(harness);
    expect(afterPost.member.state).toBe("completed");
    expect(afterPost.member.logs.at(-1)).toMatchObject({ state: "completed", tool: "team_task_update" });
    expect(afterPost.document.messages).toHaveLength(0);
  });
}

const acceptedMessages = [
  {
    label: "a lazy external message on the task-board server",
    toolCall: lazyCall(TASK_BOARD_SERVER, "team_external_message", { member_id: "ext:receiver" }),
  },
  {
    label: "an eager external message on the task-board server",
    toolCall: { name: `mcp_${TASK_BOARD_SERVER}_team_external_message`, args: { member_id: "ext:receiver" } },
  },
];

for (const entry of acceptedMessages) {
  it(`still records ${entry.label} and its message edge`, async () => {
    const harness = await setup();
    await trackActivity(hookInput(harness, entry.toolCall), "PreToolUse");
    const afterPre = await activityOf(harness);
    expect(afterPre.member.state).toBe("messaging");

    await trackActivity(hookInput(harness, entry.toolCall), "PostToolUse");
    const afterPost = await activityOf(harness);
    expect(afterPost.member.state).toBe("idle");
    expect(afterPost.document.messages).toHaveLength(1);
    expect(afterPost.document.messages[0]).toMatchObject({ from: "worker", to: "ext:receiver" });
  });
}

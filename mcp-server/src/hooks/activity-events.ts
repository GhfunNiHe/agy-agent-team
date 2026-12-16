import {
  recordNativeActivity,
  recordNativeMessage,
  resolveHookWorkspace,
  resolveHookWorkspaceRoot,
} from "../activity.js";
import type { ActivityState, HookWorkspace } from "../activity.js";
import { rememberActiveWorkspace } from "../ui/board-recovery.js";
import {
  isLazyToolCall,
  parseLazyArguments,
  textField,
  toolCallOf,
  toolText,
} from "./shared.js";

/** Plugin MCP server runtime key from the official build-plugins docs. */
const TASK_BOARD_SERVER = "agent-team_task-board";
const PLAN_TOOL = "team_plan_decide";
const EAGER_PLAN_TOOL = `mcp_${TASK_BOARD_SERVER}_${PLAN_TOOL}`;

interface NativeToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** Reads a server/tool pair from lazy call_mcp_tool or eager mcp_<server>_<tool>. */
function mcpToolOf(toolCall: NativeToolCall): { server: string; tool: string } | null {
  if (toolCall.name === "call_mcp_tool") {
    const server = toolText(toolCall.args.ServerName ?? toolCall.args.serverName);
    const tool = toolText(toolCall.args.ToolName ?? toolCall.args.toolName);
    return server === null || tool === null ? null : { server, tool };
  }
  if (!toolCall.name.startsWith("mcp_")) return null;
  const prefix = `mcp_${TASK_BOARD_SERVER}_`;
  if (!toolCall.name.startsWith(prefix)) return { server: "", tool: toolCall.name.slice(4) };
  return { server: TASK_BOARD_SERVER, tool: toolCall.name.slice(prefix.length) };
}

/** Parses lazy Arguments for a task board tool, or returns eager args. */
function nestedArguments(toolCall: NativeToolCall): Record<string, unknown> | null {
  if (toolCall.name === "call_mcp_tool") return parseLazyArguments(toolCall.args.Arguments ?? toolCall.args.arguments);
  return toolCall.args;
}

function isPlanDecision(toolCall: NativeToolCall): boolean {
  if (toolCall.name === EAGER_PLAN_TOOL) return true;
  return isLazyToolCall(toolCall.name, toolCall.args, TASK_BOARD_SERVER, PLAN_TOOL);
}

/** A completed task board update is the only successful "completed" tool event. */
function isTaskCompletion(toolCall: NativeToolCall): boolean {
  const target = mcpToolOf(toolCall);
  if (target === null || target.server !== TASK_BOARD_SERVER || target.tool !== "team_task_update") return false;
  const args = nestedArguments(toolCall);
  return args !== null && toolText(args.action) === "complete";
}

function isExternalMessage(toolCall: NativeToolCall): boolean {
  const target = mcpToolOf(toolCall);
  if (target === null || target.server !== TASK_BOARD_SERVER || target.tool !== "team_external_message") return false;
  return nestedArguments(toolCall) !== null;
}

/** Records the message edge only after a successful tool call, with known ids. */
async function recordMessageEdge(
  toolCall: NativeToolCall,
  workspace: HookWorkspace,
  conversationId: string,
  at: string,
): Promise<void> {
  if (toolCall.name === "send_message") {
    // Native args are PascalCase; Message is never read or logged.
    const recipient = toolText(toolCall.args.Recipient ?? toolCall.args.recipient);
    if (recipient !== null) {
      await recordNativeMessage(workspace.workspaceRoot, workspace.stateDir, conversationId, {
        toConversationId: recipient,
        at,
      });
    }
    return;
  }
  if (!isExternalMessage(toolCall)) return;
  const args = nestedArguments(toolCall);
  const memberId =
    args === null ? null : textField(args.member_id) ?? textField(args.memberId);
  if (memberId !== null) {
    await recordNativeMessage(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      toMemberId: memberId,
      at,
    });
  }
}

/** Maps selected native tools to the nine activity states; unknown tools are skipped. */
function stateForPreTool(toolCall: NativeToolCall): ActivityState | null {
  if (isPlanDecision(toolCall)) return "thinking";
  if (isTaskCompletion(toolCall) || isExternalMessage(toolCall)) return "messaging";
  switch (toolCall.name) {
    case "read_file":
    case "list_dir":
    case "grep_search":
    case "search_web":
      return "reading";
    case "write_file":
    case "edit_file":
      return "coding";
    case "run_command":
      return "running_cmd";
    case "send_message":
      return "messaging";
    default:
      return null;
  }
}

function errorField(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

/** Inspects the documented error field plus a host result envelope when present. */
function toolFailed(input: Record<string, unknown>): boolean {
  if (errorField(input.error)) return true;
  for (const candidate of [input.result, input.toolResult]) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const result = candidate as Record<string, unknown>;
    if (result.isError === true || result.success === false) return true;
    if (errorField(result.error)) return true;
    const status = textField(result.status);
    if (status !== null && status.toUpperCase() === "ERROR") return true;
  }
  return false;
}

/** Records a lifecycle event without outputting any hook decision. */
export async function trackActivity(
  input: Record<string, unknown>,
  eventName: string | null,
  preToolState?: ActivityState,
  scopeConflictTaskIds?: readonly string[],
): Promise<void> {
  const conversationId = textField(input.conversationId);
  if (conversationId === null) return;
  if (eventName === "PreInvocation" || eventName === "SessionStart") {
    const activeRoot = await resolveHookWorkspaceRoot(input);
    if (activeRoot !== null) {
      await rememberActiveWorkspace(activeRoot, { conversationId });
    }
  }
  const workspace = await resolveHookWorkspace(input);
  if (workspace === null) return;
  const now = new Date().toISOString();
  // The Antigravity hook stdin carries the active model id. It is optional, so a
  // hook that omits it never clears the model persisted by an earlier event.
  const modelName = textField(input.modelName);

  if (eventName === "PreInvocation" || eventName === "SessionStart") {
    await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      state: eventName === "PreInvocation" ? "thinking" : "idle",
      ...(modelName !== null ? { modelName } : {}),
      at: now,
    });
    return;
  }

  if (eventName === "Stop") {
    const terminationReason = textField(input.terminationReason);
    const failed = terminationReason === "ERROR" || toolFailed(input);
    const fullyIdle = input.fullyIdle === true;
    await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      // An unknown or still-busy Stop is idle; only a fully idle stop is completed.
      state: failed ? "error" : fullyIdle ? "completed" : "idle",
      at: now,
    });
    return;
  }

  const toolCall = toolCallOf(input);
  if (toolCall === null) return;
  const toolName = mcpToolOf(toolCall)?.tool ?? toolCall.name;

  if (eventName === "PreToolUse") {
    const state = preToolState ?? stateForPreTool(toolCall);
    if (state === null) return;
    await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      state,
      tool: toolName,
      ...(modelName !== null ? { modelName } : {}),
      ...(scopeConflictTaskIds !== undefined ? { label: "Write outside assigned scope", scopeConflictTaskIds } : {}),
      at: now,
    });
    return;
  }

  if (eventName === "PostToolUse") {
    if (toolFailed(input)) {
      await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
        state: "error",
        tool: toolName,
        at: now,
      });
      return;
    }
    if (isTaskCompletion(toolCall)) {
      await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
        state: "completed",
        tool: toolName,
        at: now,
      });
      return;
    }
    if (!isPlanDecision(toolCall) && stateForPreTool(toolCall) === null) return;
    await recordMessageEdge(toolCall, workspace, conversationId, now);
    await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      state: "idle",
      at: now,
    });
  }
}

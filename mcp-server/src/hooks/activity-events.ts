import {
  recordNativeActivity,
  recordNativeMessage,
  resolveHookWorkspace,
} from "../activity.js";
import type { ActivityState, HookWorkspace } from "../activity.js";
import {
  parseLazyArguments,
  taskBoardToolOf,
  textField,
  toolCallOf,
  toolText,
  type HookToolCall,
} from "./shared.js";

/** Keeps generic MCP error labels without treating a foreign server as ours. */
function activityToolName(toolCall: HookToolCall, boardTool: string | null): string {
  if (boardTool !== null) return boardTool;
  if (toolCall.name === "call_mcp_tool") {
    const server = toolText(toolCall.args.ServerName ?? toolCall.args.serverName);
    const tool = toolText(toolCall.args.ToolName ?? toolCall.args.toolName);
    return server === null || tool === null ? toolCall.name : tool;
  }
  return toolCall.name.startsWith("mcp_") ? toolCall.name.slice(4) : toolCall.name;
}

/** Parses lazy Arguments for a task board tool, or returns eager args. */
function nestedArguments(toolCall: HookToolCall): Record<string, unknown> | null {
  if (toolCall.name === "call_mcp_tool") return parseLazyArguments(toolCall.args.Arguments ?? toolCall.args.arguments);
  return toolCall.args;
}

/** Records the message edge only after a successful tool call, with known ids. */
async function recordMessageEdge(
  toolCall: HookToolCall,
  externalMessage: Record<string, unknown> | null,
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
  const memberId = toolText(externalMessage?.member_id) ?? toolText(externalMessage?.memberId);
  if (memberId !== null) {
    await recordNativeMessage(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      toMemberId: memberId,
      at,
    });
  }
}

/** Maps selected native tools to the nine activity states; unknown tools are skipped. */
function stateForNativeTool(name: string): ActivityState | null {
  switch (name) {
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
  const startsSession = eventName === "PreInvocation" || eventName === "SessionStart";
  const workspace = await resolveHookWorkspace(input, process.env, { requireExistingStateDir: startsSession });
  if (workspace === null) return;
  const now = new Date().toISOString();
  // The Antigravity hook stdin carries the active model id. It is optional, so a
  // hook that omits it never clears the model persisted by an earlier event.
  const modelName = textField(input.modelName);

  if (startsSession) {
    // Keep the preference store (and its lock implementation) off tool-event paths.
    const { rememberActiveWorkspace } = await import("../ui/active-workspace.js");
    await rememberActiveWorkspace(workspace.workspaceRoot, { conversationId });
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
  const boardTool = taskBoardToolOf(toolCall);
  const toolName = activityToolName(toolCall, boardTool);
  // Only this install's task completion or message can create those board events.
  const completion = boardTool === "team_task_update" && toolText(nestedArguments(toolCall)?.action) === "complete";
  const externalMessage = boardTool === "team_external_message" ? nestedArguments(toolCall) : null;
  const toolState = boardTool === "team_plan_decide" ? "thinking"
    : completion || externalMessage !== null ? "messaging" : stateForNativeTool(toolCall.name);

  if (eventName === "PreToolUse") {
    const state = preToolState ?? toolState;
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
    if (completion) {
      await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
        state: "completed",
        tool: toolName,
        at: now,
      });
      return;
    }
    if (toolState === null) return;
    await recordMessageEdge(toolCall, externalMessage, workspace, conversationId, now);
    await recordNativeActivity(workspace.workspaceRoot, workspace.stateDir, conversationId, {
      state: "idle",
      at: now,
    });
  }
}

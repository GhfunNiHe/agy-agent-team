import { findNativeBinding, resolveHookWorkspace, type HookWorkspace } from "../activity.js";
import { approvalStatus } from "../approval.js";
import { TaskBoard } from "../task-board.js";
import { isBoardArtifactRelativePath } from "../write-scope-policy.js";
import { trackActivity } from "./activity-events.js";
import {
  canonicalExistingPath,
  classifyWriteTarget,
  emitHookJson,
  isLazyToolCall,
  parseLazyArguments,
  readHookPayload,
  safeReason,
  textField,
  toolCallOf,
  toolText,
  writablePathOf,
  writeTargetInScopes,
} from "./shared.js";

/** Plugin MCP server runtime key from the official build-plugins docs. */
const TASK_BOARD_SERVER = "agent-team_task-board";
const PLAN_TOOL = "team_plan_decide";
const EAGER_PLAN_TOOL = `mcp_${TASK_BOARD_SERVER}_${PLAN_TOOL}`;
const OUT_OF_SCOPE_REASON =
  "This write is outside the write_scopes of your current task; confirm it with the user.";
const ALLOW = { decision: "allow" } as const;

interface NativeToolCall {
  name: string;
  args: Record<string, unknown>;
}

type ConfirmDecision = {
  decision: "force_ask";
  reason?: string;
};

/** Returns the team_plan_decide arguments for lazy or eager MCP routing. */
function planArguments(toolCall: NativeToolCall): Record<string, unknown> | null {
  if (toolCall.name === EAGER_PLAN_TOOL) return toolCall.args;
  if (!isLazyToolCall(toolCall.name, toolCall.args, TASK_BOARD_SERVER, PLAN_TOOL)) return null;
  return parseLazyArguments(toolCall.args.Arguments ?? toolCall.args.arguments);
}

/**
 * Return the active assignments only for a verified out-of-scope edit. Unknown inputs
 * defer to the ordinary host policy; neither outcome grants permission.
 * The current board's artifact directory is exempt (code review #1): SKILL.md recommends
 * .agent-team/artifacts/<board_id>/ for long reports, so a write there is not a
 * scope conflict. Every other board and every protected path still conflicts.
 */
async function auditWrite(
  toolCall: NativeToolCall,
  input: Record<string, unknown>,
  workspace: HookWorkspace,
): Promise<string[] | null> {
  const rawPath = writablePathOf(toolCall.args);
  const conversationId = textField(input.conversationId);
  const cwdText = textField(input.cwd);
  if (rawPath === null || conversationId === null || cwdText === null) return null;
  const cwd = canonicalExistingPath(cwdText);
  if (cwd === null) return null;
  const binding = await findNativeBinding(workspace.workspaceRoot, workspace.stateDir, conversationId);
  if (binding === null || binding.role === "reviewer") return null;
  const resolution = classifyWriteTarget({ root: workspace.workspaceRoot, cwd }, rawPath);
  if (resolution.kind === "unknown") return null;

  const board = new TaskBoard({
    workspaceRoot: workspace.workspaceRoot,
    stateDir: workspace.stateDir,
    boardId: binding.board_id,
  });
  try {
    const current = await board.listTasks({ status: "in_progress", owner: binding.member_id, limit: 100 });
    // No active assignment, or an incomplete view of its scopes: defer to the host.
    if (current.tasks.length === 0 || current.total > current.tasks.length) return null;
    const writeScopes = current.tasks.flatMap((task) => task.write_scopes);
    if (resolution.kind === "inside") {
      const relativePath = resolution.target.relativePath;
      if (writeTargetInScopes(writeScopes, relativePath)) return null;
      if (isBoardArtifactRelativePath(binding.board_id, relativePath)) return null;
    }
    return current.tasks.map((task) => task.id);
  } finally {
    await board.close();
  }
}

async function evaluate(input: Record<string, unknown>): Promise<{
  confirmation?: ConfirmDecision;
  conflictTaskIds?: string[];
} | null> {
  const toolCall = toolCallOf(input);
  if (toolCall === null) return null;
  const plan = planArguments(toolCall);
  if (plan !== null) {
    const decision = toolText(plan.decision);
    if (decision !== "approve" && decision !== "reject") return null;
    let workspace = await resolveHookWorkspace(input);
    const explicit = toolText(plan.workspace_root);
    if (explicit !== null) {
      const target = canonicalExistingPath(explicit);
      const approved = target === null ? null : await resolveHookWorkspace({ ...input, cwd: target });
      if (approved !== null && target === approved.workspaceRoot) workspace = approved;
    }
    return approvalStatus(workspace?.workspaceRoot).mode === "strict"
      ? { confirmation: { decision: "force_ask" } }
      : null;
  }
  if (toolCall.name !== "edit_file" && toolCall.name !== "write_file") return null;
  const workspace = await resolveHookWorkspace(input);
  if (workspace === null) return null;
  const conflictTaskIds = await auditWrite(toolCall, input, workspace);
  if (conflictTaskIds === null) return null;
  const mode = approvalStatus(workspace.workspaceRoot).mode;
  // Unlike ask, force_ask is not satisfied by an old Always Allow grant.
  return mode === "strict"
    ? { conflictTaskIds, confirmation: { decision: "force_ask", reason: safeReason(OUT_OF_SCOPE_REASON) } }
    : { conflictTaskIds };
}

async function main(): Promise<void> {
  const input = await readHookPayload().catch(() => null);
  if (input === null) {
    emitHookJson(ALLOW);
    return;
  }
  const outcome = await evaluate(input).catch(() => null);
  const decision = outcome?.confirmation ?? ALLOW;
  // The sensitive tools have only one plugin PreToolUse handler. Tracking
  // failures cannot change its confirmation or emit a second decision.
  await trackActivity(input, "PreToolUse", decision.decision === "force_ask" ? "blocked" : undefined, outcome?.conflictTaskIds)
    .catch(() => undefined);
  emitHookJson(decision);
}

void main();

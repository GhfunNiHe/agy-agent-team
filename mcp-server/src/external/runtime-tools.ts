import * as path from "node:path";
import { z } from "zod/v4";
import type {
  AfterToolCallContext, AfterToolCallResult, AgentTool, BeforeToolCallContext, BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import { isRecord, writeTargetInScopes } from "../hooks/shared.js";
import { sanitizeWakeSummary } from "../wake-queue.js";
import { isBoardArtifactRelativePath } from "../write-scope-policy.js";
import { boundedText } from "./runtime-projection.js";
import { MAX_JSONL_FIELD_LENGTH, nowIso, type BoardState, type MemberRecord } from "./runtime-state.js";
import { budgetExceededByTurns, budgetExceededByUsage } from "./runtime-usage.js";
import { DEFAULT_SPILL_THRESHOLD_BYTES, SPILL_DIR_NAME, spillTextIfNeeded } from "./spill-store.js";
import { createTeamTools, type TeamToolsOptions } from "./team-tools-bridge.js";
import { checkDangerousCommand, checkReadOnlyToolCall, extractWriteTargetPath, WRITE_TOOLS } from "./tool-guards.js";
import { createWebTools } from "./web-tools.js";
import { createWorkspaceSearchTools } from "./workspace-search-tools.js";
import { createWorkspaceTools, type WorkspaceToolsOptions } from "./workspace-tools.js";

/** Notices kept for one wait; older ones are counted as dropped instead of silently vanishing. */
const MAX_MEMBER_NOTICES = 64;
const MAX_RELAY_MESSAGES_PER_RUN = 12;
const RELAY_MESSAGE_LENGTH = 4_000;
const RELAY_ARGS = z.strictObject({
  to: z.string().min(1).max(68).describe("lead"),
  message: z.string().trim().min(1).max(RELAY_MESSAGE_LENGTH),
});
const { $schema: _relayDialect, ...RELAY_SCHEMA } = z.toJSONSchema(RELAY_ARGS, { io: "input" });

type SendPeerMessage = NonNullable<TeamToolsOptions["sendPeerMessage"]>;

interface RuntimeToolsDependencies {
  readonly env: NodeJS.ProcessEnv;
  markBudgetReached(record: MemberRecord): void;
  noteActivity(record: MemberRecord, state: "blocked", tool?: string): void;
  activityChanged(state: BoardState): void;
  onTaskCompleted(
    record: MemberRecord, taskId: string, summary: string, revision: number, reviewRequired: boolean,
  ): Promise<void>;
  routePeerMessage(record: MemberRecord, input: Parameters<SendPeerMessage>[0]): ReturnType<SendPeerMessage>;
  noteMessage(record: MemberRecord, from: string, to: string): Promise<void>;
  notifyWaiters(state: BoardState): void;
  queueWake(record: MemberRecord, kind: "error" | "message", text: string): Promise<void>;
}

/** Workspace-relative form of `target` under `root`, or undefined when it escapes. */
function relativeInside(root: string, target: string): string | undefined {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative.length === 0) return undefined;
  if (path.isAbsolute(relative)) return undefined;
  if (relative === ".." || relative.startsWith(".." + path.sep)) return undefined;
  return relative.split(path.sep).join("/");
}

/** `run_command` arguments as a program plus an argument list, when well formed. */
function runCommandArgs(args: unknown): { program: string; args: string[] } | undefined {
  if (!isRecord(args)) return undefined;
  const program = args.program;
  if (typeof program !== "string" || program.trim().length === 0) return undefined;
  const raw = args.args;
  if (raw === undefined) return { program, args: [] };
  if (!Array.isArray(raw)) return undefined;
  const list: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return undefined;
    list.push(entry);
  }
  return { program, args: list };
}

/** Workspace-relative protected paths of the team state, when they are inside the workspace. */
function protectedPathsFor(
  state: Pick<BoardState, "stateDir" | "boardDir" | "externalDir">,
  workspacePath: string,
): string[] {
  const candidates = [state.stateDir, state.boardDir, state.externalDir];
  const result: string[] = [];
  for (const candidate of candidates) {
    const relative = path.relative(workspacePath, candidate);
    if (relative.length === 0) continue;
    if (path.isAbsolute(relative)) continue;
    if (relative === ".." || relative.startsWith(".." + path.sep)) continue;
    const normalized = relative.split(path.sep).join("/");
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

/**
 * True when the member's current in_progress task lists the target in its
 * write_scopes. Inherit-mode members may only write inside those scopes: with
 * no claimed task, or a task whose write_scopes do not cover the target, the
 * write is refused with TEAM_UNAUTHORIZED by the workspace tool.
 * A member that does hold a claimed task may also write the current board's
 * artifact files (code review #1): SKILL.md tells members to put long reports
 * below .agent-team/artifacts/<board_id>/, and that file is not a source
 * change. The exemption requires the claimed task, so an unclaimed member
 * still cannot write artifacts; the shared predicate keeps every other board,
 * protected segment and credential path refused, and the workspace tool still
 * applies its own filesystem checks.
 */
async function writeAllowedByClaimedTask(record: MemberRecord, relativePath: string): Promise<boolean> {
  if (record.killed) return false;
  try {
    const current = await record.board.readMemberWork(record.memberId);
    if (record.killed || !current.claimed) return false;
    if (current.scopes.length && writeTargetInScopes(current.scopes, relativePath)) return true;
    return isBoardArtifactRelativePath(record.state.boardId, relativePath);
  } catch {
    return false;
  }
}

/** Normalizes a write target argument to a workspace-relative path. */
function relativeWriteTarget(workspacePath: string, target: string): string | undefined {
  const normalized = target.split("\\").join("/");
  if (path.isAbsolute(target) || /^[A-Za-z]:/u.test(target) || normalized.split("/").includes("..")) {
    return relativeInside(workspacePath, path.resolve(workspacePath, target));
  }
  return normalized.replace(/^\.\//u, "");
}

/** The TEAM_UNAUTHORIZED reason for a refused write, naming the allowed scopes. */
async function claimedScopeList(
  record: MemberRecord,
  relativePath: string,
): Promise<{ reason: string }> {
  const scopes = await currentWriteScopes(record);
  const suffix = scopes.length === 0
    ? " You have no claimed task with write_scopes; claim a ready task first."
    : " Allowed write_scopes: " + scopes.slice(0, 8).join(", ") + ".";
  return {
    reason:
      "TEAM_UNAUTHORIZED: write target is outside your claimed task's allowed write_scopes." +
      suffix +
      " Blocked target: " + relativePath,
  };
}

/** Write scopes of the tasks this member currently owns and is working on. */
async function currentWriteScopes(record: MemberRecord): Promise<string[]> {
  try {
    return (await record.board.readMemberWork(record.memberId)).scopes;
  } catch {
    return [];
  }
}

/** Mounts member tools and guards their invocation against live runtime state. */
export class RuntimeTools {
  private readonly deps: RuntimeToolsDependencies;

  constructor(deps: RuntimeToolsDependencies) {
    this.deps = deps;
  }

  /**
   * Builds the member-scoped Task Board and messaging tools shared by both HTTP
   * models (in-process pi-agent-core) and Codex CLI models (loopback MCP bridge).
   */
  buildBoardTools(_state: BoardState, record: MemberRecord): AgentTool<any>[] {
    const tools: AgentTool<any>[] = [
      ...createTeamTools(record.board, record.memberId, record.redact, {
        workspacePath: record.workspacePath,
        workspaceMode: record.workspaceMode,
        env: this.deps.env,
        verifyMaxFailures: record.policy.verifyMaxConsecutiveFailures,
        onVerifyBlocked: (taskId: string, summary: string) => {
          this.noteVerifyBlocked(record, taskId, summary);
          return this.deps.queueWake(
            record,
            "error",
            "verify_cmd failed " + record.policy.verifyMaxConsecutiveFailures + " times for " + taskId + " (" + summary + "); the task is blocked.",
          );
        },
        onTaskCompleted: (taskId, summary, revision, reviewRequired) =>
          this.deps.onTaskCompleted(record, taskId, summary, revision, reviewRequired),
        sendPeerMessage: async ({ fromMemberId, toMemberId, message, taskId }) =>
          this.deps.routePeerMessage(record, { fromMemberId, toMemberId, message, taskId }),
      }).filter((tool) =>
        record.reviewTaskId === undefined || tool.name === "team_task_get" || tool.name === "team_task_list",
      ),
    ];
    if (record.allowedTools.includes("team_send_message")) tools.push(this.relayTool(record));
    return tools;
  }

  /** Pre-call guard for Codex CLI's loopback board MCP bridge. */
  checkCodexBoardToolAllowed(record: MemberRecord, _toolName: string): string | undefined {
    if (record.killed) return "member_killed";
    if (budgetExceededByTurns(record) || budgetExceededByUsage(record)) {
      this.deps.markBudgetReached(record);
      return "budget_limit_reached: execution suspended after reaching budget limit.";
    }
    return undefined;
  }

  buildTools(state: BoardState, record: MemberRecord): AgentTool<any>[] {
    const spillDir = path.join(state.boardDir, SPILL_DIR_NAME);
    const relativeSpillDir = relativeInside(record.workspacePath, spillDir);
    const baseOptions: WorkspaceToolsOptions = {
      workspaceRoot: record.workspacePath,
      allowedTools: record.allowedTools,
      redact: record.redact,
      protectedPaths: protectedPathsFor(state, record.workspacePath),
      env: this.deps.env,
      // In inherit mode the member shares the real workspace, so writing outside
      // the write_scopes of its claimed task would change files the team did not
      // hand to it. A worktree member is confined to its own worktree instead.
      // Re-evaluate on every write: a once-private lease can acquire a second
      // writer during a task handover without recreating the original agent.
      writeScopeGuard: async (relativePath: string) => record.workspaceMode === "worktree"
        && record.workspaceLease !== null && !record.workspaceLease.sharedWriters && !record.killed
        ? true : writeAllowedByClaimedTask(record, relativePath),
    };
    return [
      ...createWorkspaceTools({
        ...baseOptions,
        containsConfiguredCredential: record.containsConfiguredCredential,
        artifactBoardId: state.boardId,
        ...(relativeSpillDir === undefined ? {} : { readableSpillDir: relativeSpillDir }),
      }),
      ...createWorkspaceSearchTools(baseOptions),
      ...createWebTools({ ...baseOptions, workspaceRoot: state.workspaceRoot }),
      ...this.buildBoardTools(state, record),
    ];
  }

  /**
   * Unified pre-execution gate for every tool call of this member:
   * budget circuit breaker, read-only role lock, destructive-command guard and
   * the write_scopes check. Ordinary denials become error tool results, so the
   * member keeps its context and can correct course.
   */
  async beforeToolCall(
    record: MemberRecord,
    context: BeforeToolCallContext,
    _signal?: AbortSignal,
  ): Promise<BeforeToolCallResult | undefined> {
    try {
      if (record.killed) return { block: true, terminate: true, reason: "member_killed" };
      if (budgetExceededByTurns(record) || budgetExceededByUsage(record)) {
        this.deps.markBudgetReached(record);
        return {
          block: true,
          terminate: true,
          reason: "budget_limit_reached: execution suspended after reaching budget limit.",
        };
      }
      const toolName = typeof context.toolCall?.name === "string" ? context.toolCall.name : "";
      const args = context.args;
      if (record.readOnly) {
        const decision = checkReadOnlyToolCall(toolName, args);
        if (decision.blocked) {
          this.noteBlockedToolCall(record, toolName, "read_only_blocked", decision.reason);
          return { block: true, reason: decision.reason ?? "read_only_blocked" };
        }
      }
      if (toolName === "run_command") {
        const command = runCommandArgs(args);
        if (command !== undefined) {
          const decision = checkDangerousCommand(command.program, command.args);
          if (decision.blocked) {
            this.noteBlockedToolCall(record, toolName, "dangerous_command_blocked", decision.reason);
            return { block: true, reason: decision.reason ?? "dangerous_command_blocked" };
          }
        }
      }
      if (WRITE_TOOLS.has(toolName) && (record.workspaceMode === "inherit" || record.workspaceLease?.sharedWriters)) {
        const target = extractWriteTargetPath(args);
        if (target !== undefined) {
          const relative = relativeWriteTarget(record.workspacePath, target);
          if (relative === undefined) {
            return {
              block: true,
              reason: "TEAM_UNAUTHORIZED: write target must be a workspace-relative path inside your task's write_scopes.",
            };
          }
          if (!(await writeAllowedByClaimedTask(record, relative))) {
            const allowed = await claimedScopeList(record, relative);
            this.noteBlockedToolCall(record, toolName, "write_scope_blocked", allowed.reason);
            return { block: true, reason: allowed.reason };
          }
        }
      }
      return undefined;
    } catch {
      // A guard must never break the run: an unexpected error allows the call and
      // lets the tool's own validation decide.
      return undefined;
    }
  }

  /**
   * Spill Store hook: a tool result above the configured threshold is redacted, written to
   * `<board>/spill/<id>.log` and replaced by a bounded head+tail preview that
   * points the model at read_file(path, offset, limit).
   */
  async afterToolCall(
    record: MemberRecord,
    context: AfterToolCallContext,
    _signal?: AbortSignal,
  ): Promise<AfterToolCallResult | undefined> {
    try {
      const toolName = typeof context.toolCall?.name === "string" ? context.toolCall.name : "";
      if (!context.isError && WRITE_TOOLS.has(toolName)) {
        const target = extractWriteTargetPath(context.args);
        if (target !== undefined) {
          const rel = relativeWriteTarget(record.workspacePath, target);
          if (rel !== undefined) record.modifiedFiles.add(rel);
        }
      }
      const content = context.result?.content;
      if (!Array.isArray(content) || content.length === 0) return undefined;
      const texts: string[] = [];
      for (const block of content) {
        if (block === null || typeof block !== "object" || block.type !== "text") return undefined;
        if (typeof block.text !== "string") return undefined;
        texts.push(block.text);
      }
      const combined = texts.join("\n");
      const spillThreshold = record.policy.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES;
      if (Buffer.byteLength(combined, "utf8") <= spillThreshold) return undefined;
      const toolCall = context.toolCall;
      const spillId = typeof toolCall?.id === "string" && toolCall.id.length > 0
        ? toolCall.id
        : typeof toolCall?.name === "string" ? toolCall.name : "tool-output";
      const spillDir = path.join(record.state.boardDir, SPILL_DIR_NAME);
      const readableInWorkspace = relativeInside(record.workspacePath, spillDir) !== undefined;
      const spilled = await spillTextIfNeeded({
        workspaceRoot: record.state.workspaceRoot,
        stateDir: record.state.stateDir,
        boardId: record.state.boardId,
        id: spillId,
        text: combined,
        redact: record.redact,
        thresholdBytes: spillThreshold,
        readableInWorkspace,
      });
      if (!spilled.spilled) return undefined;
      return {
        content: [{ type: "text", text: spilled.text }],
        ...(context.result.details === undefined ? {} : { details: context.result.details }),
        isError: context.isError,
      };
    } catch {
      // Never fail a tool call because its output could not be stored.
      return undefined;
    }
  }

  /** Records a verification failure that reached the task-blocking threshold. */
  private noteVerifyBlocked(record: MemberRecord, taskId: string, summary: string): void {
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: "verify_blocked",
      task_id: taskId,
      summary: boundedText(record.redact(summary), MAX_JSONL_FIELD_LENGTH),
      total_tokens: record.usage.totalTokens,
    });
    this.deps.noteActivity(record, "blocked");
    this.deps.activityChanged(record.state);
  }

  /** Records a refused tool call in the run journal and the activity trail. */
  private noteBlockedToolCall(
    record: MemberRecord,
    toolName: string,
    reasonCode: string,
    reason: string | undefined,
  ): void {
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: "tool_blocked",
      tool: toolName,
      reason: reasonCode,
      detail: boundedText(record.redact(reason ?? ""), MAX_JSONL_FIELD_LENGTH),
    });
    this.deps.noteActivity(record, "blocked", toolName);
  }

  private relayTool(record: MemberRecord): AgentTool<typeof RELAY_SCHEMA> {
    return {
      name: "team_send_message", label: "Report update to Lead", parameters: RELAY_SCHEMA,
      description: "Report a short update or ask the Lead for help. Only 'lead' is accepted here; 1-to-1 messages to an ext:<name> teammate must use team_member_message, which enforces the peer quota and audit trail. Never relay secrets.",
      execute: async (_id, raw, signal) => {
        const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: {}, isError });
        const parsed = RELAY_ARGS.safeParse(raw);
        if (!parsed.success || signal?.aborted || record.killed) return result("Invalid or cancelled teammate message.", true);
        const { to, message } = parsed.data;
        if (to !== "lead") {
          return result("team_send_message is only for reporting updates to lead; use team_member_message for 1-to-1 teammate messages.", true);
        }
        if (record.relayCount >= MAX_RELAY_MESSAGES_PER_RUN) return result("Too many messages in this turn.", true);
        const now = Date.now();
        const state = record.state;
        state.relayTimes = state.relayTimes.filter((entry) => now - entry < 60_000);
        if (state.relayTimes.length >= 32) return result("Team message rate limit reached.", true);
        record.relayCount += 1;
        state.relayTimes.push(now);
        const summary = sanitizeWakeSummary(message, { redact: record.redact });
        await this.deps.noteMessage(record, record.memberId, "lead");
        if (record.killed || signal?.aborted) return result("Teammate message cancelled.", true);
        state.notices.push({ member_id: record.memberId, at: new Date(now).toISOString(), summary });
        if (state.notices.length > MAX_MEMBER_NOTICES) {
          state.noticesDropped += state.notices.length - MAX_MEMBER_NOTICES;
          state.notices = state.notices.slice(-MAX_MEMBER_NOTICES);
        }
        this.deps.notifyWaiters(state);
        await this.deps.queueWake(record, "message", summary);
        return result("Lead update recorded.");
      },
    };
  }
}

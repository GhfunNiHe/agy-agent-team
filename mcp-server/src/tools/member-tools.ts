import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { TaskBoard } from '../task-board.js';
import { MAX_MODEL_ALIAS_LENGTH, TURN_REASONING_EFFORTS, WORKSPACE_TOOL_NAMES } from '../external/config.js';
import { readWakeConsumerHealth, type WakeConsumerHealth, type WakeEvent } from '../wake-queue.js';
import { rememberBoard, unarchiveBoardIfArchived } from '../ui/board-recovery.js';
import { TeamError } from '../types.js';
import { boardFields, describeTool, externalMemberId, validateExternal } from './shared.js';
import type { ToolContext } from './context.js';

const externalSpawnArgs = z.strictObject({
  ...boardFields,
  name: z.string().min(1).max(64).describe('Unique board name without ext:.'),
  model_alias: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH).describe('Approved alias from team_external_list_models.'),
  role_prompt: z.string().min(1).max(16_384),
  initial_message: z.string().min(1).max(16_384),
  allowed_tools: z.array(z.enum(WORKSPACE_TOOL_NAMES)).max(WORKSPACE_TOOL_NAMES.length).optional(),
  workspace_mode: z.enum(['inherit', 'worktree']).optional(),
  reasoning_effort: z.enum(TURN_REASONING_EFFORTS).optional(),
  read_only: z.boolean().describe('Blocks writes/edits; inspection commands only.').optional(),
  max_turns: z.int().min(1).max(1000).describe('Turns per prompt window (default 60 coding, 30 read-only); a continuation grants extra turns in the same window.').optional(),
  max_total_tokens: z.int().positive().describe('Token ceiling for one prompt window, including every continuation of that prompt.').optional(),
  max_cost_usd: z.number().positive().describe('Cost ceiling in USD for one prompt window; requires per-model pricing in models.json.').optional(),
  ephemeral: z.boolean().describe('Temporary scratch board without automatic Lead wakeup; cleaned on exit.').optional(),
  auto_claim: z.boolean().describe('When idle, claim ready unowned tasks within budgets and scopes (default off).').optional(),
  context_mode: z.enum(['fresh', 'fork']).describe('Fresh by default. Fork imports a summary and changed files.').optional(),
  fork_from_member_id: z.string().min(5).max(68).describe('Source ext:<name> for fork.').optional(),
});
const externalListModelsArgs = z.strictObject(boardFields);
const externalMessageArgs = z.strictObject({
  ...boardFields,
  member_id: externalMemberId,
  message: z.string().min(1).max(16_384).optional(),
  reasoning_effort: z.enum(TURN_REASONING_EFFORTS).optional(),
  delivery: z.enum(['steering', 'follow_up']).describe('Default: steering.').optional(),
  continue_turns: z.int().min(1).max(1000).describe('Resume idle/blocked member with extra turns instead of message.').optional(),
  continue_tokens: z.int().positive().describe('Extra token budget for the same prompt window; requires continue_turns.').optional(),
  continue_cost_usd: z.number().positive().describe('Extra cost budget in USD for the same prompt window; requires continue_turns and model pricing.').optional(),
  retry_compaction: z.boolean().describe('Explicitly retry a failed context summary with continue_turns; not for budget or review failures.').optional(),
});
const externalWaitArgs = z.strictObject({
  ...boardFields, member_ids: z.array(externalMemberId).min(1).max(128).optional(),
  mode: z.enum(['any', 'all']).optional(), timeout_seconds: z.int().min(1).max(170).optional(),
});
const externalStatusArgs = z.strictObject({ ...boardFields, member_id: externalMemberId.optional() });
const externalKillArgs = z.strictObject({ ...boardFields, member_id: externalMemberId });
const nativeBindArgs = z.strictObject({
  ...boardFields,
  conversation_id: z.uuid().describe('Real Antigravity conversation UUID.'),
  member_id: z.string().min(1).max(64).describe('Stable native caller label.'),
  role: z.enum(['lead', 'worker', 'reviewer']),
  caller_role: z.literal('lead'),
});

const EXTERNAL_WAIT_DESCRIPTION = [
  'CLI fallback for ordinary waiting. When the server reports a healthy team-wake consumer, a bound Lead for this board, and no pending wake_failures or notices_dropped alerts, team_external_wait returns immediately without blocking (reason sidecar_wake_active); handle alerts and gaps (including unconfirmed_wakes) first, then end your turn for automatic wakeup if only waiting remains. On that automatic-wakeup path, do not set host timers, alarms or scheduled checks as a fallback; never sleep, busy-wait or poll. Explicit user-requested scheduled tasks still apply.',
  'Otherwise it runs the ordinary CLI wait (default mode any, timeout 120s default, min 1s, max 170s): watched members are member_ids when supplied; otherwise running members, or all members when none are running. A watched member is ready when its status is not running (ready means status != running). With no watched members (including an empty board), both modes return reason ready immediately. Mode any returns immediately with reason ready when any watched member is ready (or none are watched), else reason message when a matching message is already waiting; otherwise it blocks until a matching message or any watched member becomes ready. Mode all ignores messages and partial completion while any watched member is still running: it returns reason ready immediately only when none are watched or every watched member is no longer running; otherwise it blocks until that condition is met. Either mode returns reason timeout when the timeout expires; cancellation rejects the wait with an error.',
  'Only when the Sidecar is enabled and the Lead is bound but its consumer was not healthy when this wait began does the result also include sidecar_wake_degraded with the pending unconfirmed_wakes gap; this records the state at wait entry. The returned sidecar_health, when present, may be refreshed before the result returns; if that refresh fails, it retains the wait-entry snapshot. A ready sidecar_health does not by itself prove the Lead is still bound or that wake_failures/notices_dropped alerts are absent, so do not treat sidecar_wake_degraded alone as proof the consumer is still unhealthy. Re-apply the normal automatic-wakeup conditions: healthy team-wake consumer, bound Lead for this board, alerts and gaps (including unconfirmed_wakes) handled, and only waiting remains. Use team_external_wait only if the wake is still degraded after that check and you still need to wait. Degraded mode uses this same team_external_wait tool and ordinary CLI wait semantics: it may return immediately or block, so do not assume it blocks or busy-poll; handle alerts and gaps (including unconfirmed_wakes); restart the Sidecar if needed to restore automatic wakeup.',
  'When team-wake is enabled but a persistent board has no bound Lead, ordinary wait results include wake_inactive_reason: lead_not_bound and a hint to bind the Lead with team_native_bind. Temporary scratch boards do not support automatic Lead wakeup and always use ordinary wait semantics.',
].join(' ');

export const externalTools = [
  describeTool('team_external_list_models', 'List model aliases without credentials.', externalListModelsArgs, true),
  describeTool('team_external_spawn', 'Start a background member with approved model and tools only.', externalSpawnArgs),
  describeTool('team_external_message', 'Steer or wake a member. Supply message or continue_turns, not both.', externalMessageArgs),
  describeTool('team_external_status', 'Read member status, usage and summary.', externalStatusArgs, true),
  describeTool('team_external_wait', EXTERNAL_WAIT_DESCRIPTION, externalWaitArgs, true),
  describeTool('team_external_kill', 'Abort a member; clean its worktree if safe.', externalKillArgs),
];
export const nativeBindTool = describeTool('team_native_bind', 'Lead: bind a native conversation to its board identity for hooks.', nativeBindArgs);

/**
 * Sidecar wake state for one board. Being configured and bound to a Lead is
 * not enough: the wake consumer must also prove a live heartbeat, otherwise
 * the wait falls back to blocking and reports the unconfirmed gap.
 */
interface BoardWakeState {
  enabled: boolean;
  bound: boolean;
  active: boolean;
  degraded: boolean;
  health: WakeConsumerHealth | null;
  /** The bound Lead conversation; health reads are scoped to it before truncation. */
  leadConversationId: string | null;
}

const WAKE_BINDING_READ_ATTEMPTS = 3;
const WAKE_BINDING_RETRY_MS = 20;

async function boardWakeState(board: TaskBoard): Promise<BoardWakeState> {
  // Resolve the bound Lead conversation first: the health read must be scoped to
  // it before truncation, otherwise another conversation's unconfirmed events
  // are reported (and can push this Lead's own events out of the tail).
  //
  // A reader can race an activity rewrite and see no document at all; a
  // transient miss must not downgrade the wake gate to "unbound" (that would
  // silently withhold the degraded-consumer gap report). Retry briefly before
  // concluding the Lead is really not bound.
  let leadConversationId: string | null = null;
  try {
    const { boardLeadConversation } = await import('../activity.js');
    for (let attempt = 0; attempt < WAKE_BINDING_READ_ATTEMPTS && leadConversationId === null; attempt += 1) {
      if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, WAKE_BINDING_RETRY_MS));
      const lead = await boardLeadConversation({
        workspaceRoot: board.workspaceRoot,
        stateDir: board.stateDir,
        boardId: board.boardId,
      });
      leadConversationId = lead?.conversation_id ?? null;
    }
  } catch {
    leadConversationId = null;
  }
  const bound = leadConversationId !== null;
  const health = await readWakeConsumerHealth({
    boardId: board.boardId,
    ...(leadConversationId === null ? {} : { conversationId: leadConversationId }),
  }).catch(() => null);
  if (health === null || !health.enabled) {
    return {
      enabled: health?.enabled === true,
      bound: false,
      active: false,
      degraded: false,
      health,
      leadConversationId,
    };
  }
  return {
    enabled: true,
    bound,
    active: bound && health.ready,
    degraded: bound && !health.ready,
    health,
    leadConversationId,
  };
}

function wakeHealthFields(health: WakeConsumerHealth): Record<string, unknown> {
  return {
    status: health.status,
    ready: health.ready,
    degraded: health.degraded,
    pending: health.pending,
    unconfirmed_total: health.unconfirmed_total,
    failed: health.failed,
    degraded_reasons: health.degraded_reasons,
    delivered: health.delivered,
    ...(health.heartbeat_at === undefined ? {} : { heartbeat_at: health.heartbeat_at }),
    ...(health.stopped_at === undefined ? {} : { stopped_at: health.stopped_at }),
    ...(health.last_ack_at === undefined ? {} : { last_ack_at: health.last_ack_at }),
    ...(health.pid === undefined ? {} : { pid: health.pid }),
    ...(health.last_failure === undefined ? {} : { last_failure: health.last_failure }),
  };
}

/** Bounded unconfirmed events plus a cursor, so the Lead can de-duplicate. */
function wakeGapPayload(events: readonly WakeEvent[], cursor: string | undefined, total: number): Record<string, unknown> {
  return {
    ...(cursor === undefined ? {} : { cursor }),
    unconfirmed_wakes: events,
    ...(total > events.length ? { unconfirmed_wakes_truncated: true, unconfirmed_wakes_total: total } : {}),
  };
}

const SIDECAR_WAKE_SPAWN_HINT = 'Sidecar wake is active: the server reports a healthy team-wake consumer and a bound Lead for this board. Handle alerts and gaps (including unconfirmed_wakes) first; if only waiting remains, end your turn for automatic wakeup instead of calling team_external_wait. On this automatic-wakeup path, do not set host timers, alarms or scheduled checks as a fallback; never sleep, busy-wait or poll. Explicit user-requested scheduled tasks still apply.';
const SIDECAR_WAKE_WAIT_HINT = 'Sidecar wake is active: the server reports a healthy team-wake consumer and a bound Lead for this board. Handle alerts and gaps (including unconfirmed_wakes) first; if only waiting remains, end your turn for automatic wakeup. On this automatic-wakeup path, do not set host timers, alarms or scheduled checks as a fallback; never sleep, busy-wait or poll. Explicit user-requested scheduled tasks still apply.';
const SIDECAR_WAKE_DEGRADED_HINT = 'Sidecar wake was degraded when this wait began: its consumer was not healthy then, so no automatic wakeup may arrive while it remains unhealthy. The sidecar_health snapshot, when present, may be refreshed before this result returns; if that refresh fails, the wait-entry snapshot is retained. A ready sidecar_health does not by itself prove the Lead is still bound or that wake_failures/notices_dropped alerts are absent, so do not treat sidecar_wake_degraded alone as proof the consumer is still unhealthy. Re-apply the normal automatic-wakeup conditions: healthy team-wake consumer, bound Lead for this board, alerts and gaps (including unconfirmed_wakes) handled, and only waiting remains. Use team_external_wait only if the wake is still degraded after that check and you still need to wait. This result follows ordinary CLI wait semantics and it is not guaranteed to block: both modes may return immediately. With no watched members both return ready. Otherwise any returns when a matching message is available or any watched member is ready; all ignores messages and partial completion and returns ready when every watched member is no longer running. Both wait only until their condition is met or the timeout expires; cancellation rejects the wait. Handle alerts/gaps (including unconfirmed_wakes) yourself, do not busy-poll, and restart the Sidecar if needed to restore automatic wakeup.';
const SIDECAR_WAKE_SPAWN_DEGRADED_HINT = 'Sidecar wake is enabled but its consumer is not healthy, so no automatic wakeup may arrive. Do not end your turn for automatic wakeup; use team_external_wait instead. It follows ordinary CLI wait semantics and it is not guaranteed to block: both modes may return immediately. With no watched members both return ready. Otherwise any returns when a matching message is available or any watched member is ready; all ignores messages and partial completion and returns ready when every watched member is no longer running. Both wait only until their condition is met or the timeout expires; cancellation rejects the wait. Handle alerts/gaps (including unconfirmed_wakes) yourself, do not busy-poll, and restart the Sidecar if needed to restore automatic wakeup.';

const SIDECAR_WAKE_UNBOUND = {
  sidecar_wake_active: false,
  wake_inactive_reason: 'lead_not_bound',
  hint: 'team-wake is enabled, but this board has no bound Lead conversation. Call team_native_bind on this board with role "lead" and the real Antigravity conversation UUID to enable automatic wakeup.',
} as const;

export function registerMemberTools(context: ToolContext) {
  const { resolveWorkspace, boardFor, externalRuntime, assertActive, maxTasks } = context;
  const ephemeralBoards = new Map<string, { board: TaskBoard; scratchRoot: string }>();

  async function externalBoard(args: { workspace_root?: string; board_id?: string }, signal: AbortSignal) {
    if (args.board_id !== undefined) {
      const ephemeral = ephemeralBoards.get(args.board_id.trim().toLowerCase());
      if (ephemeral !== undefined) return { board: ephemeral.board, ephemeral: true };
    }
    try {
      return { board: await boardFor(args, signal), ephemeral: false };
    } catch (error) {
      // Never include a raw board or path argument in external management errors.
      if (error instanceof TeamError) throw new TeamError(error.code, error.message);
      throw error;
    }
  }

  async function cleanupEphemeralBoard(boardId: string): Promise<void> {
    const key = boardId.trim().toLowerCase();
    const entry = ephemeralBoards.get(key);
    if (!entry) return;
    ephemeralBoards.delete(key);
    try {
      await entry.board.close();
    } catch {
      // Ignore close errors during ephemeral cleanup.
    }
    try {
      rmSync(entry.scratchRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp directory cleanup.
    }
  }

  async function externalContext(args: { workspace_root?: string; board_id?: string }, signal: AbortSignal) {
    const boardScope = await externalBoard(args, signal);
    assertActive(signal);
    const runtime = await externalRuntime();
    assertActive(signal);
    return { ...boardScope, runtime };
  }

  async function dispatchMemberTool(name: string, rawArgs: unknown, signal: AbortSignal): Promise<unknown> {
    switch (name) {
      case 'team_external_list_models': {
        const args = validateExternal(externalListModelsArgs, rawArgs);
        const { board, runtime } = await externalContext(args, signal);
        return runtime.listModels(board);
      }
      case 'team_external_spawn': {
        const args = validateExternal(externalSpawnArgs, rawArgs);
        if (args.ephemeral === true) {
          // A temporary scratch board holds no tasks and no other members, so these
          // options cannot take effect. Refuse them before any temp directory exists
          // instead of silently ignoring them.
          const unsupported: string[] = [];
          if (args.auto_claim === true) unsupported.push('auto_claim');
          if (args.context_mode === 'fork') unsupported.push('context_mode: "fork"');
          if (args.fork_from_member_id !== undefined) unsupported.push('fork_from_member_id');
          if (unsupported.length > 0) {
            throw new TeamError(
              'TEAM_INVALID_ARGUMENT',
              `ephemeral: true does not support ${unsupported.join(', ')}; a temporary board has no ready tasks and no member history. Omit the option or pass auto_claim: false / context_mode: "fresh".`,
            );
          }
          const realWorkspace = await resolveWorkspace(args.workspace_root, signal);
          const { board: approvalBoard } = await externalBoard({ workspace_root: realWorkspace, board_id: args.board_id }, signal);
          await approvalBoard.assertExecutionApproved();
          assertActive(signal);
          const scratchRoot = mkdtempSync(join(tmpdir(), 'agent-team-ephemeral-'));
          const ephBoardId = `ephemeral-${randomBytes(4).toString('hex')}`;
          const ephBoard = new TaskBoard({ workspaceRoot: scratchRoot, boardId: ephBoardId, stateDir: '.agent-team', maxTasks });
          ephemeralBoards.set(ephBoardId.toLowerCase(), { board: ephBoard, scratchRoot });
          try {
            const runtime = await externalRuntime();
            const spawned = await runtime.spawn(ephBoard, {
              name: args.name, modelAlias: args.model_alias, rolePrompt: args.role_prompt,
              initialMessage: args.initial_message, allowedTools: args.allowed_tools, workspaceMode: args.workspace_mode,
              reasoningEffort: args.reasoning_effort, readOnly: args.read_only ?? true,
              maxTurns: args.max_turns, maxTotalTokens: args.max_total_tokens, maxCostUsd: args.max_cost_usd,
              toolWorkspaceRoot: realWorkspace,
            }, signal);
            return { ...spawned, board_id: ephBoardId, ephemeral: true };
          } catch (error) {
            await cleanupEphemeralBoard(ephBoardId);
            throw error;
          }
        }
        const { board, ephemeral } = await externalBoard(args, signal);
        await board.assertExecutionApproved();
        assertActive(signal);
        const runtime = await externalRuntime();
        const spawned = await runtime.spawn(board, {
          name: args.name, modelAlias: args.model_alias, rolePrompt: args.role_prompt,
          initialMessage: args.initial_message, allowedTools: args.allowed_tools, workspaceMode: args.workspace_mode,
          reasoningEffort: args.reasoning_effort, readOnly: args.read_only,
          maxTurns: args.max_turns, maxTotalTokens: args.max_total_tokens, maxCostUsd: args.max_cost_usd,
          ...(args.auto_claim === undefined ? {} : { autoClaim: args.auto_claim }),
          ...(args.context_mode === undefined ? {} : { contextMode: args.context_mode }),
          ...(args.fork_from_member_id === undefined ? {} : { forkFromMemberId: args.fork_from_member_id }),
        }, signal);
        if (ephemeral) return spawned;
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        const spawnWake = await boardWakeState(board);
        if (spawnWake.active) {
          return { ...spawned, sidecar_wake_active: true, hint: SIDECAR_WAKE_SPAWN_HINT };
        }
        if (spawnWake.degraded) {
          return { ...spawned, sidecar_wake_active: false, sidecar_wake_degraded: true, hint: SIDECAR_WAKE_SPAWN_DEGRADED_HINT };
        }
        return spawnWake.enabled && !spawnWake.bound ? { ...spawned, ...SIDECAR_WAKE_UNBOUND } : spawned;
      }
      case 'team_external_message': {
        const args = validateExternal(externalMessageArgs, rawArgs);
        if ((args.message !== undefined) === (args.continue_turns !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Provide either message or continue_turns (not both).');
        }
        if (args.retry_compaction && args.continue_turns === undefined) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'retry_compaction requires continue_turns.');
        }
        if (args.continue_turns === undefined && (args.continue_tokens !== undefined || args.continue_cost_usd !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'continue_tokens and continue_cost_usd require continue_turns.');
        }
        const { board, ephemeral, runtime } = await externalContext(args, signal);
        const delivered = args.continue_turns !== undefined
          ? await runtime.continueMember(board, args.member_id, {
            extraTurns: args.continue_turns,
            ...(args.continue_tokens === undefined ? {} : { extraTokens: args.continue_tokens }),
            ...(args.continue_cost_usd === undefined ? {} : { extraCostUsd: args.continue_cost_usd }),
            ...(args.retry_compaction ? { retryCompaction: true } : {}),
            source: 'leader',
          })
          : await runtime.message(board, {
            memberId: args.member_id,
            message: args.message!,
            reasoningEffort: args.reasoning_effort,
            deliveryMode: args.delivery,
          });
        if (ephemeral) return delivered;
        const messageWake = await boardWakeState(board);
        if (messageWake.active) {
          return { ...delivered, sidecar_wake_active: true, hint: SIDECAR_WAKE_SPAWN_HINT };
        }
        if (messageWake.degraded) {
          return { ...delivered, sidecar_wake_active: false, sidecar_wake_degraded: true, hint: SIDECAR_WAKE_SPAWN_DEGRADED_HINT };
        }
        return messageWake.enabled && !messageWake.bound ? { ...delivered, ...SIDECAR_WAKE_UNBOUND } : delivered;
      }
      case 'team_external_wait': {
        const args = validateExternal(externalWaitArgs, rawArgs);
        const { board, ephemeral, runtime } = await externalContext(args, signal);
        const wake = ephemeral ? null : await boardWakeState(board);
        if (wake?.active && wake.health !== null) {
          const alerts = runtime.wakeAlerts(board);
          // A live heartbeat proves the consumer is reading the queue, not that
          // every wake reached it. A previous write failure or a dropped Lead
          // notice is only visible to this process, so do not short-circuit:
          // block and let runtime.wait return that gap with the wake result.
          if (alerts.wake_failures.length === 0 && alerts.notices_dropped === 0) {
            const snapshot = await runtime.status(board);
            const members = 'members' in snapshot ? snapshot.members : [snapshot];
            const filtered = args.member_ids === undefined
              ? members
              : members.filter((member) => args.member_ids?.includes(member.member_id));
            return {
              reason: 'sidecar_wake_active',
              sidecar_wake_active: true,
              hint: SIDECAR_WAKE_WAIT_HINT,
              members: filtered,
              messages: [],
              sidecar_health: wakeHealthFields(wake.health),
              ...wakeGapPayload(wake.health.unconfirmed, wake.health.cursor, wake.health.unconfirmed_total),
            };
          }
        }
        const waited = await runtime.wait(
          board,
          { memberIds: args.member_ids, mode: args.mode, timeoutSeconds: args.timeout_seconds },
          signal,
        );
        if (wake === null) return waited;
        if (wake.enabled && !wake.bound) return { ...waited, ...SIDECAR_WAKE_UNBOUND };
        if (!wake.degraded || wake.health === null) return waited;
        // The consumer is configured and bound but not healthy: report the
        // notifications it never acknowledged instead of pretending the wake
        // was delivered. Events already surfaced by this wait are de-duplicated.
        const refreshed = await readWakeConsumerHealth({
          boardId: board.boardId,
          ...(wake.leadConversationId === null ? {} : { conversationId: wake.leadConversationId }),
        }).catch(() => wake.health);
        const handled = new Set(waited.messages.map((notice) => notice.member_id + '\u0000' + notice.summary));
        const unconfirmed = refreshed?.unconfirmed ?? [];
        const pending = unconfirmed.filter(
          (event) => !handled.has(event.memberId + '\u0000' + event.summary),
        );
        const removed = unconfirmed.length - pending.length;
        return {
          ...waited,
          sidecar_wake_active: false,
          sidecar_wake_degraded: true,
          hint: SIDECAR_WAKE_DEGRADED_HINT,
          ...(refreshed === null ? {} : { sidecar_health: wakeHealthFields(refreshed) }),
          ...wakeGapPayload(
            pending,
            refreshed?.cursor,
            refreshed === null ? pending.length : Math.max(pending.length, refreshed.unconfirmed_total - removed),
          ),
        };
      }
      case 'team_external_status': {
        const args = validateExternal(externalStatusArgs, rawArgs);
        const { board, runtime } = await externalContext(args, signal);
        return runtime.status(board, args.member_id);
      }
      case 'team_external_kill': {
        const args = validateExternal(externalKillArgs, rawArgs);
        const { board, runtime } = await externalContext(args, signal);
        const result = await runtime.kill(board, args.member_id);
        if (args.board_id !== undefined && ephemeralBoards.has(args.board_id.trim().toLowerCase())) {
          // Idle and blocked peers can still resume on this scratch board.
          const snapshot = await runtime.status(board);
          if ('members' in snapshot && snapshot.members.every((member) => member.status === 'killed')) {
            await cleanupEphemeralBoard(args.board_id);
          }
        }
        return result;
      }
      case 'team_native_bind': {
        const args = validateExternal(nativeBindArgs, rawArgs);
        const board = await boardFor(args, signal);
        await board.assertExecutionApproved();
        const { bindNativeMember } = await import('../activity.js');
        assertActive(signal);
        await bindNativeMember(board, { conversationId: args.conversation_id, memberId: args.member_id, role: args.role });
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        return { board_id: board.boardId, member_id: args.member_id, role: args.role, bound: true };
      }
      default:
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown external teammate tool.');
    }
  }

  async function closeEphemeralBoards(): Promise<void> {
    for (const key of ephemeralBoards.keys()) await cleanupEphemeralBoard(key);
  }

  return { dispatchMemberTool, closeEphemeralBoards };
}

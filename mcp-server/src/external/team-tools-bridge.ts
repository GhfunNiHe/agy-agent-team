/**
 * In-process task board tools for external third-party model members (SPEC §5.3).
 *
 * External members run inside this MCP server as a pi-agent-core `Agent`, so they
 * mount the same four `team_task_*` tool definitions native teammates get over
 * stdio — without the transport hop, and with the caller identity bound when the
 * tool set is built.
 *
 * Two invariants make that safe:
 *
 * 1. Identity is not an argument. `caller` is the member id passed to
 *    {@link createTeamTools} and `caller_role` is always `"member"`; neither
 *    appears in a model-facing schema, and every schema is strict, so a model that
 *    invents `caller`, `caller_role`, `board_id` or `workspace_root` is rejected
 *    with `TEAM_INVALID_ARGUMENT` instead of getting a chance to escalate. The
 *    update schema is the fixed `member` role surface, so the Lead-only actions
 *    (`reassign`, `delete`, `set_dependencies`) are rejected before the board call
 *    and a hand-written `TaskBoard.updateTask({ ..., callerRole: "member" })` still
 *    ends in `TEAM_UNAUTHORIZED`, exactly as it does for a native member.
 * 2. Every string that enters the board (subject, description, output, write
 *    scopes, owner) and every string that leaves this module (tool output and
 *    error envelope) passes through the supplied redactor via the shared
 *    `redactValue` walk from `./config.js`, so a member cannot leak an API key
 *    into the shared journal through its own task text and cannot read one back
 *    out of another member's task. A redactor that throws or returns a
 *    non-string fails closed instead of passing the original text through.
 *
 * The bridge talks to the same `TaskBoard` instance as the MCP server, so CAS
 * revisions, DAG validation, write-scope checks, the proper-lockfile lock and the
 * fsync confirmation all behave identically to the stdio tools.
 */
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { z } from 'zod/v4';
import type { TaskBoard, UpdateTaskInput } from '../task-board.js';
import { MAX_ARTIFACT_PATH_LENGTH, MAX_ARTIFACT_PATHS, TeamError } from '../types.js';
import { normalizeArtifactPaths, toModelTaskListPage } from '../task-view.js';
import { redactValue, type Redactor } from './config.js';
import { completeTaskWithGate } from './completion-gate.js';

/** The board and P2P tools an external member mounts. */
export const EXTERNAL_TEAM_TOOL_NAMES = [
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
] as const;

export const EXTERNAL_PEER_MESSAGE_TOOL_NAME = 'team_member_message' as const;

export type ExternalTeamToolName = (typeof EXTERNAL_TEAM_TOOL_NAMES)[number] | typeof EXTERNAL_PEER_MESSAGE_TOOL_NAME;

/** What a redactor returns when it cannot be applied; never the original text. */
const REDACTED = '[redacted]';

/**
 * Fails closed: a redactor that throws or returns a non-string must never let the
 * original text through to a model, a log or the shared journal.
 */
function redactText(redact: Redactor, text: string): string {
  try {
    const output = redact(text);
    return typeof output === 'string' ? output : REDACTED;
  } catch {
    return REDACTED;
  }
}

function safeRedactor(redact: Redactor): Redactor {
  return (text: string) => redactText(redact, text);
}

/* -------------------------------------------------------------------------- */
/* Model-facing argument schemas (snake_case, identical to the MCP tools minus  */
/* board_id, workspace_root, caller and caller_role).                          */
/* -------------------------------------------------------------------------- */

const createTaskArgs = z.strictObject({
  subject: z.string().describe('One-line task subject.'),
  description: z.string().describe('What the task requires and how completion is proven.'),
  blocked_by: z.array(z.string()).optional().describe('Task ids that must be completed first.'),
  write_scopes: z.array(z.string()).optional().describe('Advisory workspace-relative path prefixes this task will modify.'),
});

const getTaskArgs = z.strictObject({
  task_id: z.string().describe('Task id such as task-3.'),
});

const listTaskArgs = z.strictObject({
  status: z.enum(['pending', 'in_progress', 'completed', 'blocked', 'interrupted']).optional(),
  owner: z.string().optional(),
  unowned: z.boolean().optional().describe('Only tasks without an owner; cannot be combined with owner.'),
  ready: z.boolean().optional().describe('Only tasks whose dependencies are all completed.'),
  cursor: z.int().nonnegative().describe('Pagination offset returned as next_cursor.').optional(),
  limit: z.int().min(1).max(100).optional(),
});

const artifactPathsArg = z.array(z.string().min(1).max(MAX_ARTIFACT_PATH_LENGTH))
  .max(MAX_ARTIFACT_PATHS).optional()
  .describe('Workspace-relative artifact files; prefer .agent-team/artifacts/<board_id>/.');

// Validate before verification or delivery, including any redactor substitution.
function safeArtifactPaths(paths: string[] | undefined, sanitize: Redactor): string[] {
  return normalizeArtifactPaths(normalizeArtifactPaths(paths).map(sanitize));
}

const updateTaskArgs = z.strictObject({
  task_id: z.string().describe('Task id such as task-3.'),
  expected_revision: z.int().positive().describe('Revision last read from the task board.'),
  action: z.enum(['claim', 'release', 'edit', 'complete', 'reopen']),
  subject: z.string().optional(),
  description: z.string().optional(),
  output: z.string().optional().describe('Completion evidence or handoff progress.'),
  artifact_paths: artifactPathsArg,
  replace_artifact_paths: z.boolean().optional()
    .describe('Edit/complete: replace the current artifact set instead of merging it; requires 1-8 artifact_paths.'),
});

const peerMessageArgs = z.strictObject({
  artifact_paths: artifactPathsArg,
  to_member_id: z.string().min(1).max(128).describe('Exact target teammate member_id for 1-to-1 delivery. Broadcasts are forbidden.'),
  message: z.string().min(1).max(8_000).describe('Concise, actionable 1-to-1 message for the target teammate.'),
  task_id: z.string().optional().describe('Optional task_id this peer exchange relates to (used for per-task rate limiting).'),
});

const TOOL_SCHEMAS: Readonly<Record<ExternalTeamToolName, z.ZodObject>> = {
  team_task_create: createTaskArgs,
  team_task_get: getTaskArgs,
  team_task_list: listTaskArgs,
  team_task_update: updateTaskArgs,
  team_member_message: peerMessageArgs,
};

const TOOL_LABELS: Readonly<Record<ExternalTeamToolName, string>> = {
  team_task_create: 'Create shared task',
  team_task_get: 'Read shared task',
  team_task_list: 'List shared tasks',
  team_task_update: 'Update shared task',
  team_member_message: 'Send 1-to-1 teammate message',
};

const TOOL_DESCRIPTIONS: Readonly<Record<ExternalTeamToolName, string>> = {
  team_task_create:
    'Create a shared task with dependencies and advisory write scopes. The board and the caller identity are fixed for this member.',
  team_task_get:
    'Read a shared task and its current revision. Read it again before retrying a stale update.',
  team_task_list:
    'List shared tasks by status, owner or dependency readiness.',
  team_task_update:
    'Update a shared task using its current revision (CAS). A member can claim, edit, complete, reopen or release a task it owns.',
  team_member_message:
    'Send a direct 1-to-1 follow-up message to another teammate by exact member_id. Broadcasts are forbidden and exchanges are capped per task.',
};

/**
 * JSON Schema for one tool's arguments. `$schema` is dropped because the pi-ai
 * validator compiles the object as a schema itself and needs no dialect marker.
 */
function inputJsonSchema(schema: z.ZodObject): Record<string, unknown> {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
  return inputSchema as Record<string, unknown>;
}

function parseArgs<T>(schema: z.ZodType<T>, rawParams: unknown): T {
  const result = schema.safeParse(rawParams);
  if (!result.success) {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid task board arguments.', {
      issues: result.error.issues.map(({ path, message }) => ({ path: path.map(String), message })),
    });
  }
  return result.data;
}

function abortedError(): TeamError {
  return new TeamError(
    'TEAM_INVALID_ARGUMENT',
    'The task board call was aborted before any change was written.',
    { reason: 'aborted' },
  );
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortedError();
}

function toDetailRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

interface TeamErrorEnvelope {
  error: { code: string; message: string; details: Record<string, unknown> };
}

/**
 * The same envelope the stdio MCP server returns, minus stack traces: expected
 * failures carry their `TeamError` code, unexpected ones collapse to a fixed
 * message so no host detail (or secret) can reach the model.
 */
function errorEnvelope(error: unknown, redact: Redactor): TeamErrorEnvelope {
  if (error instanceof TeamError) {
    return {
      error: {
        code: error.code,
        message: redactText(redact, error.message),
        details: toDetailRecord(redactValue({ ...error.details }, redact)),
      },
    };
  }
  return {
    error: { code: 'TEAM_INTERNAL_ERROR', message: 'The task board operation failed unexpectedly.', details: {} },
  };
}

/** Success: one compact JSON line, exactly like the MCP tools. */
function okResult(value: unknown): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
}

/** Failure: `isError: true` plus the JSON envelope, never a bare thrown message. */
function errorResult(error: unknown, redact: Redactor): AgentToolResult<unknown> {
  const envelope = errorEnvelope(error, redact);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    details: envelope,
  };
}

function normalizeMemberId(memberId: string): string {
  if (typeof memberId !== 'string') {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'memberId must be a string.', { field: 'memberId' });
  }
  const trimmed = memberId.trim();
  if (trimmed.length === 0) {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'memberId must not be empty.', { field: 'memberId' });
  }
  return trimmed;
}

/**
 * Hooks and environment the bridge needs for the zero-token `verify_cmd` gate.
 * Every field is optional so the bridge still works standalone in tests.
 */
export interface TeamToolsOptions {
  /** Directory the verify command runs in; defaults to the board workspace root. */
  readonly workspacePath?: string;
  /** Environment of the verify child process; defaults to the sanitized process env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Consecutive verify failures before blocking the task (from runtimePolicy). */
  readonly verifyMaxFailures?: number;
  /**
   * P1-4 (R17): how this member's workspace relates to the board workspace.
   * "worktree" is an isolated checkout, "inherit" runs in the shared workspace.
   * The value is recorded as artifact provenance, never as a file transfer.
   */
  readonly workspaceMode?: 'inherit' | 'worktree';
  /** Called after consecutive verify failures blocked the task. */
  readonly onVerifyBlocked?: (taskId: string, summary: string) => void | Promise<void>;
  /** Called after a task completed (after passing verify_cmd if declared). */
  readonly onTaskCompleted?: (taskId: string, summary: string, revision: number, reviewRequired: boolean) => void | Promise<void>;
  /** Optional 1-to-1 peer messaging callback routed through ExternalRuntime.message(follow_up). */
  readonly sendPeerMessage?: (input: {
    fromMemberId: string;
    toMemberId: string;
    message: string;
    taskId?: string;
  }) => Promise<{ delivered: boolean; to_member_id: string; count_for_task: number; max_messages: number }>;
}

/**
 * Build the four task board tools for one external member.
 *
 * @param board    The live board shared with the MCP server and every teammate.
 * @param memberId Caller identity; hard-coded into every call as `caller`.
 * @param redact   Sanitizer applied to task text on write and to every readback
 *                 and error returned to the model.
 * @param options  Optional verify-gate wiring (workspace, env, completion hooks).
 */
export function createTeamTools(
  board: TaskBoard,
  memberId: string,
  redact: Redactor,
  options?: TeamToolsOptions,
): AgentTool[] {
  if (board === null || typeof board !== 'object') {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'board must be a TaskBoard instance.', { field: 'board' });
  }
  if (typeof redact !== 'function') {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'redact must be a function.', { field: 'redact' });
  }
  const actor = normalizeMemberId(memberId);
  /** The only role an external member can ever act with. */
  const actorRole = 'member' as const;
  /** Fail-closed form of the registry redactor used for every input and output. */
  const sanitize = safeRedactor(redact);

  const executeTool = async (
    name: ExternalTeamToolName,
    rawParams: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> => {
    // Checked before any board call: an aborted member must not mutate the board.
    assertNotAborted(signal);
    switch (name) {
      case 'team_task_create': {
        const args = parseArgs(createTaskArgs, rawParams);
        return board.createTask({
          subject: sanitize(args.subject),
          description: sanitize(args.description),
          blockedBy: args.blocked_by?.map((taskId) => sanitize(taskId)),
          writeScopes: args.write_scopes?.map((scope) => sanitize(scope)),
          caller: actor,
        });
      }
      case 'team_task_get': {
        const args = parseArgs(getTaskArgs, rawParams);
        return board.getTask({ taskId: args.task_id });
      }
      case 'team_task_list': {
        const args = parseArgs(listTaskArgs, rawParams);
        // R14: external members get the same bounded page as the stdio MCP tool.
        return toModelTaskListPage(await board.listTasks({
          status: args.status,
          owner: args.owner === undefined ? undefined : sanitize(args.owner),
          unowned: args.unowned,
          ready: args.ready,
          cursor: args.cursor,
          limit: args.limit,
        }));
      }
      case 'team_task_update': {
        const args = parseArgs(updateTaskArgs, rawParams);
        // P1-4 (R17): only the runtime knows whether this member runs in an isolated
        // worktree; the bridge records that and never guesses past it.
        const artifactWorkspaceMode = options?.workspaceMode === 'worktree'
          ? 'worktree' as const
          : options?.workspaceMode === 'inherit' ? 'main' as const : 'unknown' as const;
        const input: UpdateTaskInput = {
          taskId: args.task_id,
          expectedRevision: args.expected_revision,
          action: args.action,
          caller: actor,
          callerRole: actorRole,
          artifactWorkspaceMode,
          ...(args.replace_artifact_paths === undefined ? {} : { replaceArtifactPaths: args.replace_artifact_paths }),
          ...(args.subject === undefined ? {} : { subject: sanitize(args.subject) }),
          ...(args.description === undefined ? {} : { description: sanitize(args.description) }),
          ...(args.output === undefined ? {} : { output: sanitize(args.output) }),
          ...(args.artifact_paths === undefined ? {} : { artifactPaths: safeArtifactPaths(args.artifact_paths, sanitize) }),
        };
        if (args.action !== 'complete') return board.updateTask(input);
        // P1-02/P2-21: the same completion gate the MCP tools and the CLI use.
        // One leased verify attempt per revision, one completion transition, and
        // an explicit reviewRequired result the runtime turns into a real
        // reviewer spawn (or a Lead decision when that is impossible).
        const result = await completeTaskWithGate({
          board,
          taskId: args.task_id,
          expectedRevision: args.expected_revision,
          caller: actor,
          callerRole: actorRole,
          ...(args.output === undefined ? {} : { output: sanitize(args.output) }),
          ...(input.artifactPaths === undefined ? {} : { artifactPaths: input.artifactPaths }),
          ...(input.replaceArtifactPaths === undefined ? {} : { replaceArtifactPaths: input.replaceArtifactPaths }),
          artifactWorkspaceMode,
          ...(options?.verifyMaxFailures === undefined ? {} : { verifyMaxFailures: options.verifyMaxFailures }),
          ...(options?.workspacePath === undefined ? {} : { workspacePath: options.workspacePath }),
          ...(options?.env === undefined ? {} : { env: options.env }),
          redact: sanitize,
          ...(signal === undefined ? {} : { signal }),
          ...(options?.onVerifyBlocked === undefined ? {} : { onVerifyBlocked: options.onVerifyBlocked }),
          ...(options?.onTaskCompleted === undefined ? {} : { onTaskCompleted: options.onTaskCompleted }),
        });
        return result.task;
      }
      case 'team_member_message': {
        if (!options?.sendPeerMessage) {
          throw new TeamError('TEAM_UNAUTHORIZED', 'Peer messaging is not enabled in this context.');
        }
        const args = parseArgs(peerMessageArgs, rawParams);
        const target = sanitize(args.to_member_id).trim();
        const lower = target.toLowerCase();
        if (
          target.length === 0 ||
          lower === 'all' ||
          lower === '*' ||
          lower === 'everyone' ||
          lower === 'broadcast' ||
          /[\s,;]/u.test(target)
        ) {
          throw new TeamError(
            'TEAM_INVALID_ARGUMENT',
            'Broadcasts are forbidden; specify a single exact target member_id.',
            { field: 'to_member_id' },
          );
        }
        if (target === actor) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Cannot send a peer message to yourself.', {
            field: 'to_member_id',
          });
        }
        const paths = safeArtifactPaths(args.artifact_paths, sanitize);
        const body = sanitize(args.message);
        return options.sendPeerMessage({
          fromMemberId: actor,
          toMemberId: target,
          message: paths.length === 0 ? body : `${body}\nartifact_paths: ${JSON.stringify(paths)}`,
          ...(args.task_id === undefined ? {} : { taskId: sanitize(args.task_id) }),
        });
      }
    }
  };

  const runTool = async (
    name: ExternalTeamToolName,
    rawParams: unknown,
    signal: AbortSignal | undefined,
  ): Promise<AgentToolResult<unknown>> => {
    try {
      return okResult(redactValue(await executeTool(name, rawParams, signal), sanitize));
    } catch (error) {
      return errorResult(error, sanitize);
    }
  };

  const mountedNames: ExternalTeamToolName[] = options?.sendPeerMessage
    ? [...EXTERNAL_TEAM_TOOL_NAMES, EXTERNAL_PEER_MESSAGE_TOOL_NAME]
    : [...EXTERNAL_TEAM_TOOL_NAMES];

  return mountedNames.map((name) => ({
    name,
    label: TOOL_LABELS[name],
    description: TOOL_DESCRIPTIONS[name],
    parameters: inputJsonSchema(TOOL_SCHEMAS[name]),
    // A mutation whose durable intent may already exist must never be replayed.
    replay: name === 'team_task_get' || name === 'team_task_list' ? 'safe' : 'never',
    // Serialize board mutations so claim/complete inside one turn keep their order.
    executionMode: name === 'team_task_get' || name === 'team_task_list' ? 'parallel' : 'sequential',
    execute: async (_toolCallId: string, params: unknown, signal?: AbortSignal) => runTool(name, params, signal),
  })) as AgentTool[];
}

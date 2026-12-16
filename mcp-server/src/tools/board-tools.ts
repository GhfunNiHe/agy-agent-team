import { z } from 'zod/v4';
import { APPROVAL_MODES, approvalStatus, setApprovalMode } from '../approval.js';
import { normalizeArtifactPaths, toModelTaskListPage, toPlanReceipt } from '../task-view.js';
import { completeTaskWithGate } from '../external/completion-gate.js';
import { rememberBoard, unarchiveBoardIfArchived } from '../ui/board-recovery.js';
import {
  MAX_ARTIFACT_PATHS, MAX_ARTIFACT_PATH_LENGTH, MAX_REVIEW_MODEL_LENGTH, MAX_VERIFY_CMD_LENGTH, MAX_VERIFY_TIMEOUT_SECONDS, TeamError,
} from '../types.js';
import { boardFields, describeTool, validateExternal } from './shared.js';
import type { ToolContext } from './context.js';

const reviewFields = {
  review_model: z.string().min(1).max(MAX_REVIEW_MODEL_LENGTH).describe('Independent reviewer alias.').optional(),
  max_review_rounds: z.int().min(0).max(3).describe('Rework limit (default 2).').optional(),
};
const createTaskSchema = z.strictObject({
  ...boardFields,
  subject: z.string(),
  description: z.string(),
  blocked_by: z.array(z.string()).optional(),
  write_scopes: z.array(z.string()).optional(),
  verify_cmd: z.string().max(MAX_VERIFY_CMD_LENGTH).optional(),
  verify_timeout_seconds: z.int().min(1).max(MAX_VERIFY_TIMEOUT_SECONDS).optional(),
  ...reviewFields,
});
// Keep accepting legacy optional `caller` on dispatch (validated by TaskBoard.createTask)
// without advertising the no-op field in the model-facing tool schema.
const createTaskArgs = createTaskSchema.extend({
  caller: z.string().optional(),
}).strict();
const getTaskArgs = z.strictObject({ ...boardFields, task_id: z.string() });
const listTaskArgs = z.strictObject({
  ...boardFields,
  status: z.enum(['pending', 'in_progress', 'completed', 'blocked', 'interrupted']).optional(),
  owner: z.string().optional(),
  unowned: z.boolean().optional(),
  ready: z.boolean().optional(),
  review_status: z.enum(['pending', 'in_review', 'changes_requested', 'passed', 'caught_and_fixed'])
    .describe('Review badge filter; recovery scans use in_review.').optional(),
  cursor: z.int().nonnegative().describe('Previous next_cursor.').optional(),
  limit: z.int().min(1).max(100).optional(),
});
const updateTaskArgs = z.strictObject({
  ...boardFields,
  task_id: z.string(),
  expected_revision: z.int().positive().describe('Latest task revision.'),
  action: z.enum(['claim', 'release', 'edit', 'set_dependencies', 'complete', 'review', 'reopen', 'reassign', 'delete']),
  caller: z.string(),
  caller_role: z.enum(['lead', 'member']).optional(),
  owner: z.string().optional(),
  subject: z.string().optional(),
  description: z.string().optional(),
  blocked_by: z.array(z.string()).optional(),
  write_scopes: z.array(z.string()).optional(),
  verify_cmd: z.string().max(MAX_VERIFY_CMD_LENGTH).optional(),
  verify_timeout_seconds: z.int().min(1).max(MAX_VERIFY_TIMEOUT_SECONDS).optional(),
  output: z.string().optional(),
  artifact_paths: z.array(z.string().min(1).max(MAX_ARTIFACT_PATH_LENGTH)).max(MAX_ARTIFACT_PATHS)
    .describe('Edit/complete: workspace-relative files; no .. or control characters.').optional(),
  replace_artifact_paths: z.boolean()
    .describe('Edit/complete: replace the current artifact set instead of merging it; requires 1-8 artifact_paths.')
    .optional(),
  review_verdict: z.enum(['approved', 'changes_requested'])
    .describe('Review action, Lead only: explicit verdict for an independently reviewed task.').optional(),
  review_output: z.string()
    .describe('Review action: reviewer rationale, stored apart from the author output.').optional(),
});

const planTaskArgs = z.strictObject({
  key: z.string().min(1).max(64).describe('Unique key for blocked_by.'),
  subject: z.string().min(1).max(200),
  description: z.string().min(1).max(16_384),
  blocked_by: z.array(z.string().min(1).max(64)).max(256).optional(),
  write_scopes: z.array(z.string().max(1024)).max(128).optional(),
  verify_cmd: z.string().max(MAX_VERIFY_CMD_LENGTH).optional(),
  verify_timeout_seconds: z.int().min(1).max(MAX_VERIFY_TIMEOUT_SECONDS).optional(),
  ...reviewFields,
});
const planProposeArgs = z.strictObject({ ...boardFields, tasks: z.array(planTaskArgs).min(1).max(256) });
const planGetArgs = z.strictObject(boardFields);
const planDecideArgs = z.strictObject({
  ...boardFields,
  expected_revision: z.int().positive(),
  decision: z.enum(['approve', 'reject']),
  caller: z.string().min(1).max(512),
  caller_role: z.literal('lead'),
  confirmed_by_user: z.literal(true).optional().describe('Strict mode: require explicit human decision on this revision.'),
});
const approvalSetArgs = z.strictObject({
  ...boardFields,
  scope: z.enum(['workspace', 'global']),
  mode: z.enum(APPROVAL_MODES),
  caller_role: z.literal('lead'),
});

// OBS-05: never echo a raw unknown key or a Zod issue message. Only a field that
// really exists on the object's own schema (proposal root or a task item) and
// whose key is merely wrapped in an extra pair of JSON quotes may be named.
function proposalExtraQuotedHint(issues: readonly z.core.$ZodIssue[]): string | undefined {
  const fields = new Set<string>();
  for (const issue of issues) {
    if (issue.code !== 'unrecognized_keys') continue;
    const shape = issue.path.length === 0
      ? planProposeArgs.shape
      : issue.path.length === 2 && issue.path[0] === 'tasks' && typeof issue.path[1] === 'number'
        ? planTaskArgs.shape
        : undefined;
    if (shape === undefined) continue;
    for (const key of issue.keys) {
      if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) continue;
      const field = key.slice(1, -1);
      if (Object.hasOwn(shape, field)) fields.add(field);
    }
  }
  if (fields.size === 0) return undefined;
  const names = [...fields].map((name) => `"${name}"`).join(', ');
  const plural = fields.size > 1;
  return `${plural ? 'Field names' : 'Field name'} ${names} ${plural ? 'have' : 'has'} extra quotes. ` +
    `Keep the JSON syntax quotes and write the field name${plural ? 's' : ''} without the extra quotes. ` +
    'Read the current plan with team_plan_get before retrying.';
}

function addExistingDraftHint(error: unknown): never {
  if (error instanceof TeamError && error.code === 'TEAM_PLAN_ALREADY_EXISTS') {
    const planRevision = error.details.plan_revision;
    if (typeof planRevision === 'number' && Number.isSafeInteger(planRevision)) {
      throw new TeamError(error.code, error.message, {
        ...error.details,
        hint: `An existing draft plan is at plan_revision ${planRevision}. ` +
          'Read it with team_plan_get and check that revision before retrying; ' +
          'do not submit another proposal until the draft is decided.',
      });
    }
  }
  throw error;
}

export const taskTools = [
  describeTool('team_task_create', 'Create a task with dependencies and advisory write scopes.', createTaskSchema),
  describeTool('team_task_get', 'Read a task and revision.', getTaskArgs, true),
  describeTool('team_task_list', 'Filter tasks by status, owner or readiness.', listTaskArgs, true),
  describeTool('team_task_update', 'Revision-checked update. Lead only: reassign, delete, change dependencies, verification, write scopes or record a review verdict (action=review).', updateTaskArgs),
];
export const planTools = [
  describeTool('team_plan_propose', 'Submit a task DAG. Auto mode approves; otherwise show the draft first. Starts no members.', planProposeArgs),
  describeTool('team_plan_get', 'Read the plan, revision and decision.', planGetArgs, true),
  describeTool('team_plan_decide', 'Decide an exact revision. Strict: ask the user. Follow-host: defer to host. Approval creates tasks only.', planDecideArgs),
  describeTool('team_approval_set_mode', 'Lead: change plugin approval only on explicit user request. Host permissions unchanged.', approvalSetArgs),
];

function validated<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args);
  if (!result.success) {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid task board arguments.', {
      issues: result.error.issues.map(({ path, message }) => ({ path: path.map(String), message })),
    });
  }
  return result.data;
}

// MCP/CLI submissions do not own a running reviewer. A fresh read, including
// after restart, must still explain what is held and who can settle it.
function withReviewHint<T extends { id: string; revision: number; status: string; accepted?: boolean }>(task: T) {
  if (task.status !== 'completed' || task.accepted !== false) return task;
  return { ...task, review_required: true,
    review_hint: `Submitted, not accepted: ${task.id}@${task.revision}. Wait for an active reviewer. ` +
      'If none is active, obtain an independent review. Lead records it with team_task_update ' +
      `{task_id:"${task.id}", expected_revision:${task.revision}, caller:"lead", caller_role:"lead", action:"review", ` +
      'review_verdict:"approved"|"changes_requested", review_output:"..."} or uses action:"reopen" to retry. Dependents stay blocked.',
  };
}

/**
 * R14 dispatch options.
 *
 * `modelProjection` defaults to true: `team_task_list` then returns the bounded
 * model-facing page. The sandboxed `--board list` CLI passes false so its
 * published one-line JSON stays byte-compatible with the unthrottled internal
 * page (`TaskBoard.listTasks`).
 */
export interface TaskDispatchOptions {
  modelProjection?: boolean;
}

export function registerBoardTools(context: ToolContext) {
  const { boardFor, resolveWorkspace, assertActive, verifyRedactorFor } = context;

  /**
   * Single dispatcher shared by the stdio MCP tools and the sandboxed --board
   * command, so both paths use the same argument schemas, workspace validation,
   * TaskBoard internals (proper-lockfile, fsync) and JSON result shape.
   */
  async function dispatchTaskTool(
    name: string,
    rawArgs: unknown,
    signal: AbortSignal,
    options?: TaskDispatchOptions,
  ): Promise<unknown> {
    switch (name) {
      case 'team_task_create': {
        const args = validated(createTaskArgs, rawArgs);
        const board = await boardFor(args, signal);
        const task = await board.createTask({
          subject: args.subject, description: args.description, blockedBy: args.blocked_by,
          writeScopes: args.write_scopes, verifyCmd: args.verify_cmd,
          verifyTimeoutSeconds: args.verify_timeout_seconds, caller: args.caller,
          ...(args.review_model === undefined ? {} : { reviewModel: args.review_model }),
          ...(args.max_review_rounds === undefined ? {} : { maxReviewRounds: args.max_review_rounds }),
        });
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        return task;
      }
      case 'team_task_get': {
        const args = validated(getTaskArgs, rawArgs);
        const board = await boardFor(args, signal);
        return withReviewHint(await board.getTask({ taskId: args.task_id }));
      }
      case 'team_task_list': {
        const args = validated(listTaskArgs, rawArgs);
        const board = await boardFor(args, signal);
        const page = await board.listTasks({
          status: args.status, owner: args.owner, unowned: args.unowned, ready: args.ready,
          reviewStatus: args.review_status, cursor: args.cursor, limit: args.limit,
        });
        // R14: the model gets a bounded page (long evidence text summarized, review
        // trail dropped). TaskBoard.listTasks itself is unchanged, so the UI snapshot,
        // hooks, the --board CLI and every in-process caller keep the full view.
        return options?.modelProjection === false ? page : toModelTaskListPage(page);
      }
      case 'team_task_update': {
        const args = validated(updateTaskArgs, rawArgs);
        const board = await boardFor(args, signal);
        const updateInput = {
          taskId: args.task_id, expectedRevision: args.expected_revision, action: args.action,
          caller: args.caller, callerRole: args.caller_role, owner: args.owner, subject: args.subject,
          description: args.description, blockedBy: args.blocked_by, writeScopes: args.write_scopes,
          verifyCmd: args.verify_cmd, verifyTimeoutSeconds: args.verify_timeout_seconds,
          output: args.output, artifactPaths: normalizeArtifactPaths(args.artifact_paths),
          ...(args.replace_artifact_paths === undefined ? {} : { replaceArtifactPaths: args.replace_artifact_paths }),
          ...(args.review_verdict === undefined ? {} : { reviewVerdict: args.review_verdict }),
          ...(args.review_output === undefined ? {} : { reviewOutput: args.review_output }),
        };
        if (args.action === 'complete') {
          // No reviewer here. The gate resolves policy once and can refuse before verification.
          const redact = await verifyRedactorFor(board.workspaceRoot);
          const result = await completeTaskWithGate({
            board,
            taskId: args.task_id,
            expectedRevision: args.expected_revision,
            caller: args.caller,
            ...(args.caller_role === undefined ? {} : { callerRole: args.caller_role }),
            ...(args.output === undefined ? {} : { output: args.output }),
            ...(updateInput.artifactPaths === undefined ? {} : { artifactPaths: updateInput.artifactPaths }),
            ...(args.replace_artifact_paths === undefined ? {} : { replaceArtifactPaths: args.replace_artifact_paths }),
            redact,
            signal,
          });
          await unarchiveBoardIfArchived(board);
          await rememberBoard(board);
          return withReviewHint(result.task);
        }
        const updated = await board.updateTask(updateInput);
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        return updated;
      }
      default:
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown task board tool.', { tool: name });
    }
  }

  async function dispatchPlanTool(name: string, rawArgs: unknown, signal: AbortSignal): Promise<unknown> {
    switch (name) {
      case 'team_plan_propose': {
        const args = validateExternal(planProposeArgs, rawArgs, proposalExtraQuotedHint);
        const board = await boardFor(args, signal);
        const plan = await board.proposePlan({ tasks: args.tasks.map((task) => ({
          key: task.key, subject: task.subject, description: task.description,
          blockedBy: task.blocked_by, writeScopes: task.write_scopes,
          verifyCmd: task.verify_cmd, verifyTimeoutSeconds: task.verify_timeout_seconds,
          reviewModel: task.review_model, maxReviewRounds: task.max_review_rounds,
        })) }, approvalStatus(board.workspaceRoot).mode === 'auto').catch(addExistingDraftHint);
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        // R14: an auto-approved proposal is an approval receipt, not the full draft.
        return plan.status === 'approved' ? toPlanReceipt(plan) : plan;
      }
      case 'team_plan_get': {
        const args = validateExternal(planGetArgs, rawArgs);
        const board = await boardFor(args, signal);
        return { plan: await board.getPlan() };
      }
      case 'team_plan_decide': {
        const args = validateExternal(planDecideArgs, rawArgs);
        const board = await boardFor(args, signal);
        if (approvalStatus(board.workspaceRoot).mode === 'strict' && args.confirmed_by_user !== true) {
          throw new TeamError('TEAM_UNAUTHORIZED', 'Strict mode requires user confirmation of this exact plan revision.');
        }
        const decided = await board.decidePlan({
          expectedRevision: args.expected_revision, decision: args.decision, caller: args.caller, callerRole: args.caller_role,
        });
        await unarchiveBoardIfArchived(board);
        await rememberBoard(board);
        // R14: only the successful approval is throttled; a rejection keeps the full
        // view because the caller must read why the draft was refused.
        return decided.status === 'approved' ? toPlanReceipt(decided) : decided;
      }
      case 'team_approval_set_mode': {
        const args = validateExternal(approvalSetArgs, rawArgs);
        const workspace = args.scope === 'workspace' || args.workspace_root !== undefined
          ? await resolveWorkspace(args.workspace_root, signal)
          : undefined;
        assertActive(signal);
        const effective = await setApprovalMode(args.scope, args.mode, workspace);
        return { scope: args.scope, saved_mode: args.mode, ...effective };
      }
      default: throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown planning tool.');
    }
  }

  return { dispatchTaskTool, dispatchPlanTool };
}

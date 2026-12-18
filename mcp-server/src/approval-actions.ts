import { z } from "zod/v4";
import { approvalSettings, setApprovalMode, type ApprovalMode } from "./approval.js";
import type { ConfigScope } from "./state-files.js";
import type { BoardDecisionAuthorization, ProposePlanInput, TaskBoard, UpdateTaskInput } from "./task-board.js";
import { MAX_OUTPUT_LENGTH, TeamError, type PlanDecision } from "./types.js";

/** Trusted constructor/host inputs, never request arguments or workspace config. */
export interface ApprovalHost {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
}

type DecisionActor = { source: "ui" } | { source: "model"; caller: string; callerRole: "lead" | "member" };

export function readApproval(workspace: string, host: ApprovalHost) {
  return approvalSettings(workspace, host.home, host.env);
}

export function saveApproval(workspace: string, scope: ConfigScope, mode: ApprovalMode, host: ApprovalHost) {
  return setApprovalMode(scope, mode, workspace, host.home, host.env);
}

function decisionAuthorization(
  board: TaskBoard, actor: DecisionActor, action: "decide this plan" | "record this review verdict", host: ApprovalHost,
): BoardDecisionAuthorization {
  return {
    source: actor.source,
    check: () => {
      const { mode, constraint } = readApproval(board.workspaceRoot, host);
      if (actor.source === "model" && mode === "strict") {
        throw new TeamError("TEAM_UNAUTHORIZED", `Strict approval mode requires the board UI to ${action}.`, { mode, constraint });
      }
    },
  };
}

const leadUi = { caller: "board UI", callerRole: "lead" } as const;

export function proposePlanWithPolicy(board: TaskBoard, input: ProposePlanInput, host: ApprovalHost) {
  return board.proposePlan(input, () => readApproval(board.workspaceRoot, host).mode === "auto");
}

export function decidePlanWithPolicy(
  board: TaskBoard, input: { expectedRevision: number; decision: PlanDecision }, actor: DecisionActor, host: ApprovalHost,
) {
  const authorization = decisionAuthorization(board, actor, "decide this plan", host);
  authorization.check();
  return board.decidePlan({
    ...input, ...(actor.source === "ui" ? leadUi : { caller: actor.caller, callerRole: actor.callerRole }),
    authorization,
  });
}

type ReviewInput = Pick<UpdateTaskInput,
  "taskId" | "expectedRevision" | "reviewVerdict" | "reviewOutput" | "artifactPaths" | "replaceArtifactPaths">;

export async function recordReviewWithPolicy(board: TaskBoard, input: ReviewInput, actor: DecisionActor, host: ApprovalHost) {
  const authorization = decisionAuthorization(board, actor, "record this review verdict", host);
  authorization.check();
  const result = await board.updateTask({
    ...input, action: "review", ...(actor.source === "ui" ? leadUi : { caller: actor.caller, callerRole: actor.callerRole }),
    reviewDecision: authorization,
  });
  if (!("status" in result)) throw new TeamError("TEAM_INTERNAL_ERROR", "The review did not return a task.");
  return result;
}

/** Transport-independent inputs. Only the adapters may supply the UI actor. */
export const uiPlanDecideArgs = z.strictObject({
  expected_revision: z.int().positive(),
  decision: z.enum(["approve", "reject"]),
});

export const uiTaskReviewArgs = z.strictObject({
  task_id: z.string().min(1).max(64),
  expected_revision: z.int().positive(),
  review_verdict: z.enum(["approved", "changes_requested"]),
  review_output: z.string().max(MAX_OUTPUT_LENGTH).optional(),
});

export async function decideUiPlan(board: TaskBoard, args: z.infer<typeof uiPlanDecideArgs>, host: ApprovalHost) {
  const plan = await decidePlanWithPolicy(board, {
    expectedRevision: args.expected_revision, decision: args.decision,
  }, { source: "ui" }, host);
  return { status: plan.status, revision: plan.revision, decision: plan.decision,
    decision_source: plan.decision_source, task_count: plan.tasks.length };
}

export async function reviewUiTask(board: TaskBoard, args: z.infer<typeof uiTaskReviewArgs>, host: ApprovalHost) {
  const task = await recordReviewWithPolicy(board, {
    taskId: args.task_id, expectedRevision: args.expected_revision, reviewVerdict: args.review_verdict,
    ...(args.review_output === undefined ? {} : { reviewOutput: args.review_output }),
  }, { source: "ui" }, host);
  return { task_id: task.id, revision: task.revision, status: task.status, accepted: task.accepted,
    review_status: task.review_status, review_rounds: task.review_rounds, review_source: task.review_source };
}

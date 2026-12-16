import type { StreamFn } from "@earendil-works/pi-agent-core";

import { isRecord } from "../hooks/shared.js";
import { MAX_MODEL_ALIAS_LENGTH, TURN_REASONING_EFFORTS, WORKSPACE_TOOL_NAMES } from "./config.js";
import type { TurnReasoningEffort, WorkspaceToolName } from "./config.js";
import type { SpawnMemberArgs } from "./runtime-contracts.js";
import { runtimeError } from "./runtime-errors.js";
import { MAX_INITIAL_MESSAGE_LENGTH } from "./runtime-prompt.js";

/** Member name accepted by spawn; it must also be a safe worktree slug. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
/** Full member id shape, matching the MCP tool schema. */
const MEMBER_ID_PATTERN = /^ext:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const MAX_ROLE_PROMPT_LENGTH = 16384;
export const MAX_STEER_MESSAGE_LENGTH = 16384;

/** Options accepted by spawn. */
const SPAWN_ARG_KEYS: readonly string[] = [
  "name",
  "modelAlias",
  "rolePrompt",
  "initialMessage",
  "allowedTools",
  "workspaceMode",
  "reasoningEffort",
  "streamFn",
  "readOnly",
  "maxTurns",
  "maxTotalTokens",
  "maxCostUsd",
  "toolWorkspaceRoot",
  "autoClaim",
  "contextMode",
  "forkFromMemberId",
  "reviewTaskId",
  "reviewWorkerId",
  "reviewTaskRevision",
];

interface NormalizedSpawnArgs {
  name: string;
  modelAlias: string;
  rolePrompt: string;
  initialMessage: string;
  /** Set only by spawnReviewer, never copied from public spawn arguments. */
  renderedReview?: true;
  allowedTools: readonly WorkspaceToolName[] | undefined;
  workspaceMode: "inherit" | "worktree";
  reasoningEffort?: TurnReasoningEffort;
  /** Fake provider stream for tests; never reaches a live provider. */
  streamFn?: StreamFn;
  /** Read-only role lock, validated from readOnly. */
  readOnly: boolean;
  /** Per-prompt turn budget override; undefined keeps the configured value. */
  maxTurns?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  toolWorkspaceRoot?: string;
  autoClaim: boolean;
  contextMode: "fresh" | "fork";
  forkFromMemberId?: string;
  reviewTaskId?: string;
  reviewWorkerId?: string;
  reviewTaskRevision?: number;
}

/** Largest turn budget one spawn may request. */
export const MAX_SPAWN_TURNS = 1000;

export function optionalPositiveNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", field + " must be a positive finite number", { field });
  }
  return value;
}

export function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", field + " must be a positive integer", { field });
  }
  return value;
}

function normalizeToolList(value: unknown): readonly WorkspaceToolName[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "allowed_tools must be an array of workspace tool names", {
      field: "allowed_tools",
    });
  }
  const seen = new Set<WorkspaceToolName>();
  for (const entry of value) {
    if (typeof entry !== "string" || !(WORKSPACE_TOOL_NAMES as readonly string[]).includes(entry)) {
      throw runtimeError(
        "TEAM_INVALID_ARGUMENT",
        "allowed_tools may only contain " + WORKSPACE_TOOL_NAMES.join(", "),
        { field: "allowed_tools" },
      );
    }
    seen.add(entry as WorkspaceToolName);
  }
  return WORKSPACE_TOOL_NAMES.filter((tool) => seen.has(tool));
}

/** The model may narrow the configured tool set, never widen it. */
export function intersectAllowedTools(
  configured: readonly WorkspaceToolName[],
  requested: readonly WorkspaceToolName[] | undefined,
): readonly WorkspaceToolName[] {
  // A configured command tool also requires explicit opt-in at spawn.
  if (requested === undefined) return configured.filter((tool) => tool !== "run_command");
  const allowed = new Set<WorkspaceToolName>(requested);
  return configured.filter((tool) => allowed.has(tool));
}

/** Undefined means there is no limit on this side of the intersection. */
export function intersectCeilings(previous: number | undefined, requested: number | undefined): number | undefined {
  return previous === undefined ? requested : requested === undefined ? previous : Math.min(previous, requested);
}

export function validateTurnEffort(value: unknown): TurnReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && (TURN_REASONING_EFFORTS as readonly string[]).includes(value)) {
    return value as TurnReasoningEffort;
  }
  throw runtimeError("TEAM_INVALID_ARGUMENT", "reasoning_effort must be off, low, medium, high, xhigh or max.");
}

export function isWorkspaceMode(value: unknown): value is "inherit" | "worktree" {
  return value === "inherit" || value === "worktree";
}

export function validateSpawnArgs(args: SpawnMemberArgs): NormalizedSpawnArgs {
  if (!isRecord(args)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "spawn arguments must be an object", { field: "args" });
  }
  for (const key of Object.keys(args)) {
    if (!SPAWN_ARG_KEYS.includes(key)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "spawn does not accept the argument " + key, { field: key });
    }
  }
  const name = args.name;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw runtimeError(
      "TEAM_INVALID_ARGUMENT",
      "name must be 1-64 characters of letters, digits, dot, dash or underscore and start with a letter or digit",
      { field: "name" },
    );
  }
  const modelAlias = args.modelAlias;
  if (typeof modelAlias !== "string" || modelAlias.length === 0 || modelAlias.length > MAX_MODEL_ALIAS_LENGTH) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "model_alias must be a configured model alias", {
      field: "model_alias",
    });
  }
  const rolePrompt = args.rolePrompt;
  if (typeof rolePrompt !== "string" || rolePrompt.trim().length === 0 || rolePrompt.length > MAX_ROLE_PROMPT_LENGTH) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "role_prompt must be 1-" + MAX_ROLE_PROMPT_LENGTH + " characters", {
      field: "role_prompt",
    });
  }
  const initialMessage = args.initialMessage;
  if (
    typeof initialMessage !== "string" ||
    initialMessage.trim().length === 0 ||
    initialMessage.length > MAX_INITIAL_MESSAGE_LENGTH
  ) {
    throw runtimeError(
      "TEAM_INVALID_ARGUMENT",
      "initial_message must be 1-" + MAX_INITIAL_MESSAGE_LENGTH + " characters",
      { field: "initial_message" },
    );
  }
  const workspaceMode = args.workspaceMode === undefined ? "inherit" : args.workspaceMode;
  if (!isWorkspaceMode(workspaceMode)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "workspace_mode must be inherit or worktree", {
      field: "workspace_mode",
    });
  }
  const streamFn = args.streamFn;
  if (streamFn !== undefined && typeof streamFn !== "function") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "streamFn must be a function", { field: "streamFn" });
  }
  const readOnly = args.readOnly;
  if (readOnly !== undefined && typeof readOnly !== "boolean") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "read_only must be a boolean", { field: "read_only" });
  }
  const maxTurns = args.maxTurns;
  if (maxTurns !== undefined
    && (typeof maxTurns !== "number" || !Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_SPAWN_TURNS)) {
    throw runtimeError(
      "TEAM_INVALID_ARGUMENT",
      "max_turns must be a positive integer no larger than " + MAX_SPAWN_TURNS,
      { field: "max_turns" },
    );
  }
  const maxTotalTokens = optionalPositiveInteger(args.maxTotalTokens, "max_total_tokens");
  const maxCostUsd = optionalPositiveNumber(args.maxCostUsd, "max_cost_usd");
  const toolWorkspaceRoot = args.toolWorkspaceRoot;
  if (toolWorkspaceRoot !== undefined && (typeof toolWorkspaceRoot !== "string" || toolWorkspaceRoot.trim().length === 0)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "toolWorkspaceRoot must be a non-empty string", { field: "toolWorkspaceRoot" });
  }
  const autoClaim = args.autoClaim;
  if (autoClaim !== undefined && typeof autoClaim !== "boolean") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "auto_claim must be a boolean", { field: "auto_claim" });
  }
  const contextMode = args.contextMode === undefined ? "fresh" : args.contextMode;
  if (contextMode !== "fresh" && contextMode !== "fork") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "context_mode must be fresh or fork", { field: "context_mode" });
  }
  const forkFromMemberId = args.forkFromMemberId;
  if (forkFromMemberId !== undefined && (typeof forkFromMemberId !== "string" || forkFromMemberId.trim().length === 0)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "fork_from_member_id must be a non-empty string", { field: "fork_from_member_id" });
  }
  const reviewTaskId = typeof args.reviewTaskId === "string" && args.reviewTaskId.trim().length > 0 ? args.reviewTaskId.trim() : undefined;
  const reviewWorkerId = typeof args.reviewWorkerId === "string" && args.reviewWorkerId.trim().length > 0 ? args.reviewWorkerId.trim() : undefined;
  const reviewTaskRevision = typeof args.reviewTaskRevision === "number" && Number.isSafeInteger(args.reviewTaskRevision) && args.reviewTaskRevision > 0
    ? args.reviewTaskRevision
    : undefined;
  if (args.reviewTaskId !== undefined || args.reviewWorkerId !== undefined || args.reviewTaskRevision !== undefined) {
    if (!reviewTaskId || !reviewWorkerId || reviewTaskRevision === undefined || readOnly !== true
      || workspaceMode !== "inherit" || contextMode !== "fresh" || autoClaim === true) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "A reviewer requires a pinned task revision, worker and fresh read-only context.");
    }
  }
  return {
    name,
    modelAlias,
    rolePrompt,
    initialMessage,
    allowedTools: normalizeToolList(args.allowedTools),
    workspaceMode,
    reasoningEffort: validateTurnEffort(args.reasoningEffort),
    ...(streamFn === undefined ? {} : { streamFn }),
    readOnly: readOnly === true,
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    ...(toolWorkspaceRoot === undefined ? {} : { toolWorkspaceRoot }),
    autoClaim: autoClaim === true,
    contextMode,
    ...(forkFromMemberId === undefined ? {} : { forkFromMemberId: forkFromMemberId.trim() }),
    ...(reviewTaskId === undefined ? {} : { reviewTaskId }),
    ...(reviewWorkerId === undefined ? {} : { reviewWorkerId }),
    ...(reviewTaskRevision === undefined ? {} : { reviewTaskRevision }),
  };
}

export function normalizeMemberId(value: unknown): string {
  if (typeof value !== "string") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "member_id must be a string", { field: "member_id" });
  }
  const trimmed = value.trim();
  if (!MEMBER_ID_PATTERN.test(trimmed)) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "member_id must look like ext:<name>", { field: "member_id" });
  }
  return trimmed;
}

export function validateMessageText(value: unknown): string {
  if (typeof value !== "string") {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "message must be a string", { field: "message" });
  }
  if (value.trim().length === 0) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "message must not be empty", { field: "message" });
  }
  if (value.length > MAX_STEER_MESSAGE_LENGTH) {
    throw runtimeError("TEAM_INVALID_ARGUMENT", "message must be at most " + MAX_STEER_MESSAGE_LENGTH + " characters", {
      field: "message",
    });
  }
  return value;
}

/**
 * Unified Runtime Policy Schema & 3-Layer Patch-Only Configuration (v0.5.0).
 *
 * Single source of truth for all runtime thresholds and limits:
 *   Built-in Schema Defaults
 *   < Global runtime-policy.json (base + modelPolicies[provider] + modelPolicies[alias])
 *   < Workspace runtime-policy.json (base + modelPolicies[provider] + modelPolicies[alias])
 *   < Per-call / tool-action overrides
 *
 * Patch-only persistence: only fields explicitly changed away from built-in defaults
 * are written to disk, so unmodified fields always inherit future default upgrades.
 */
import { z } from "zod";
import { EXTERNAL_PROTOCOLS } from "./external/protocols.js";
import { ConfigFiles, type ConfigScope, type JsonObject } from "./state-files.js";
import { TeamError } from "./types.js";

export const RUNTIME_POLICY_FILE = "runtime-policy.json";

const FORBIDDEN_POLICY_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MODEL_POLICY_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u;
const MAX_MODEL_POLICIES = 64;

export const RuntimePolicyFieldsSchema = z.object({
  defaultMaxTurns: z.int().min(1).max(1000),
  readOnlyMaxTurns: z.int().min(1).max(1000),
  continueTurnIncrement: z.int().min(1).max(500),
  allowLeaderAutoContinue: z.boolean(),
  maxAutoContinues: z.int().min(0).max(10),
  autoContinueMaxTotalTurns: z.int().min(1).max(2000),
  compactionEffectiveWindowCap: z.int().min(16_384).max(2_000_000),
  compactionThresholdRatio: z.number().min(0.4).max(0.95),
  compactionReserveTokens: z.int().min(1_024).max(200_000),
  compactionKeepRecentTokens: z.int().min(1_024).max(200_000),
  verifyMaxConsecutiveFailures: z.int().min(1).max(20),
  maxReviewRounds: z.int().min(0).max(3),
  p2pMaxMessagesPerTask: z.int().min(1).max(50),
  spillThresholdBytes: z.int().min(1_024).max(262_144),
  uiThemeStyle: z.enum(["liquid_glass", "solid_minimal"]),
}).strict();

export type RuntimePolicy = z.infer<typeof RuntimePolicyFieldsSchema>;
export type RuntimePolicyKey = keyof RuntimePolicy;
export type RuntimePolicyPatch = Partial<RuntimePolicy>;

export const RUNTIME_POLICY_DEFAULTS: Readonly<RuntimePolicy> = Object.freeze(
  RuntimePolicyFieldsSchema.parse({
    defaultMaxTurns: 60,
    readOnlyMaxTurns: 30,
    continueTurnIncrement: 30,
    allowLeaderAutoContinue: true,
    maxAutoContinues: 2,
    autoContinueMaxTotalTurns: 120,
    compactionEffectiveWindowCap: 400_000,
    compactionThresholdRatio: 0.8,
    compactionReserveTokens: 16_384,
    compactionKeepRecentTokens: 20_000,
    verifyMaxConsecutiveFailures: 3,
    maxReviewRounds: 2,
    p2pMaxMessagesPerTask: 6,
    spillThresholdBytes: 16_384,
    uiThemeStyle: "liquid_glass",
  }),
);

export const RUNTIME_POLICY_KEYS: readonly RuntimePolicyKey[] = Object.freeze(
  Object.keys(RUNTIME_POLICY_DEFAULTS) as RuntimePolicyKey[],
);

export const RuntimePolicyPatchSchema = RuntimePolicyFieldsSchema.partial().strict();

const ModelPolicyKeySchema = z.string().refine(
  (key) => MODEL_POLICY_KEY_PATTERN.test(key) && !FORBIDDEN_POLICY_KEYS.has(key.toLowerCase()),
  "Invalid model policy key.",
);

export const RuntimePolicyFileSchema = RuntimePolicyPatchSchema.extend({
  modelPolicies: z.record(ModelPolicyKeySchema, RuntimePolicyPatchSchema).optional(),
}).strict();

export type RuntimePolicyFileData = z.infer<typeof RuntimePolicyFileSchema>;

export interface ResolveRuntimePolicyOptions {
  readonly workspaceRoot?: string;
  readonly home?: string;
  readonly modelAlias?: string;
  readonly provider?: string;
  readonly overrides?: RuntimePolicyPatch;
}

export interface RuntimePolicySettingsSnapshot {
  readonly scope: ConfigScope;
  readonly defaults: RuntimePolicy;
  readonly effective: RuntimePolicy;
  readonly globalPatch: RuntimePolicyFileData;
  readonly workspacePatch: RuntimePolicyFileData;
  readonly modelPolicies: Record<string, RuntimePolicyPatch>;
}

export interface SaveRuntimePolicyInput {
  readonly scope: ConfigScope;
  readonly patch?: RuntimePolicyPatch;
  readonly modelPolicies?: Record<string, RuntimePolicyPatch | null>;
  readonly reset?: boolean;
  readonly workspaceRoot?: string;
  readonly home?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readPolicyLayer(scope: ConfigScope, workspaceRoot?: string, home?: string): RuntimePolicyFileData {
  let raw: JsonObject | null;
  try {
    raw = new ConfigFiles(scope, workspaceRoot, home).read(RUNTIME_POLICY_FILE);
  } catch {
    return {};
  }
  if (raw === null) return {};
  const parsed = RuntimePolicyFileSchema.safeParse(raw);
  if (!parsed.success) return {};
  return parsed.data;
}

/** Validates raw runtime-policy.json for diagnostics (throws on corrupt JSON or invalid schema). */
export function inspectRuntimePolicyFile(
  scope: ConfigScope,
  workspaceRoot?: string,
  home?: string,
): { exists: boolean; valid: boolean; error?: string; data?: RuntimePolicyFileData } {
  try {
    const raw = new ConfigFiles(scope, workspaceRoot, home).read(RUNTIME_POLICY_FILE);
    if (raw === null) return { exists: false, valid: true };
    const parsed = RuntimePolicyFileSchema.safeParse(raw);
    if (!parsed.success) {
      return { exists: true, valid: false, error: parsed.error.issues[0]?.message ?? "Invalid runtime policy schema." };
    }
    return { exists: true, valid: true, data: parsed.data };
  } catch (error) {
    return {
      exists: true,
      valid: false,
      error: error instanceof Error ? error.message : "Unable to read runtime-policy.json.",
    };
  }
}

function applyPatch(target: RuntimePolicy, patch: RuntimePolicyPatch | undefined): RuntimePolicy {
  if (patch === undefined) return target;
  const next: Record<string, unknown> = { ...target };
  for (const key of RUNTIME_POLICY_KEYS) {
    const value = patch[key];
    if (value !== undefined) next[key] = value;
  }
  return next as RuntimePolicy;
}

function applyLayer(
  base: RuntimePolicy,
  layer: RuntimePolicyFileData,
  provider?: string,
  modelAlias?: string,
): RuntimePolicy {
  let current = applyPatch(base, layer);
  const map = layer.modelPolicies;
  if (map && isPlainRecord(map)) {
    if (provider && Object.hasOwn(map, provider)) {
      current = applyPatch(current, map[provider]);
    }
    if (modelAlias && Object.hasOwn(map, modelAlias)) {
      current = applyPatch(current, map[modelAlias]);
    }
  }
  return current;
}

/**
 * Resolves the effective runtime policy using 3-layer precedence:
 * Defaults < Global (base + provider + alias) < Workspace (base + provider + alias) < Overrides.
 */
export function resolveRuntimePolicy(options: ResolveRuntimePolicyOptions = {}): RuntimePolicy {
  const globalLayer = readPolicyLayer("global", undefined, options.home);
  const workspaceLayer = options.workspaceRoot !== undefined
    ? readPolicyLayer("workspace", options.workspaceRoot, options.home)
    : {};
  let policy: RuntimePolicy = { ...RUNTIME_POLICY_DEFAULTS };
  policy = applyLayer(policy, globalLayer, options.provider, options.modelAlias);
  policy = applyLayer(policy, workspaceLayer, options.provider, options.modelAlias);
  if (options.overrides !== undefined) {
    const validated = RuntimePolicyPatchSchema.parse(options.overrides);
    policy = applyPatch(policy, validated);
  }
  return policy;
}

function stripDefaults(patch: RuntimePolicyPatch, reference: RuntimePolicyPatch): RuntimePolicyPatch {
  const cleaned: Record<string, unknown> = {};
  for (const key of RUNTIME_POLICY_KEYS) {
    const value = patch[key];
    if (value !== undefined && value !== reference[key]) {
      cleaned[key] = value;
    }
  }
  return cleaned as RuntimePolicyPatch;
}

function mergeModelPolicies(
  existing: Record<string, RuntimePolicyPatch> | undefined,
  updates: Record<string, RuntimePolicyPatch | null> | undefined,
  referenceFor: (key: string) => RuntimePolicyPatch,
): Record<string, RuntimePolicyPatch> | undefined {
  const merged: Record<string, RuntimePolicyPatch> = Object.create(null);
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!MODEL_POLICY_KEY_PATTERN.test(key) || FORBIDDEN_POLICY_KEYS.has(key.toLowerCase())) continue;
      const stripped = stripDefaults(value, referenceFor(key));
      if (Object.keys(stripped).length > 0) merged[key] = stripped;
    }
  }
  if (updates) {
    for (const [key, value] of Object.entries(updates)) {
      if (!MODEL_POLICY_KEY_PATTERN.test(key) || FORBIDDEN_POLICY_KEYS.has(key.toLowerCase())) {
        throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid model policy key: ${key}`);
      }
      if (value === null) {
        delete merged[key];
        continue;
      }
      const parsed = RuntimePolicyPatchSchema.safeParse(value);
      if (!parsed.success) {
        throw new TeamError("TEAM_INVALID_ARGUMENT", parsed.error.issues[0]?.message ?? "Invalid model policy override.");
      }
      const nextEntry = stripDefaults({ ...(merged[key] ?? {}), ...parsed.data }, referenceFor(key));
      if (Object.keys(nextEntry).length === 0) {
        delete merged[key];
      } else {
        merged[key] = nextEntry;
      }
    }
  }
  const keys = Object.keys(merged);
  if (keys.length > MAX_MODEL_POLICIES) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `At most ${MAX_MODEL_POLICIES} modelPolicies entries are allowed.`);
  }
  return keys.length > 0 ? merged : undefined;
}

/**
 * Saves a patch-only update to global or workspace `runtime-policy.json`.
 * Unmodified fields equal to defaults are stripped so future default upgrades apply automatically.
 */
export async function saveRuntimePolicyPatch(input: SaveRuntimePolicyInput): Promise<RuntimePolicySettingsSnapshot> {
  const scope = input.scope;
  const files = new ConfigFiles(scope, input.workspaceRoot, input.home);

  if (input.reset === true) {
    await files.update(RUNTIME_POLICY_FILE, () => ({}), { replace: true });
    return loadRuntimePolicySettings(scope, input.workspaceRoot, input.home);
  }

  let validatedPatch: RuntimePolicyPatch = {};
  if (input.patch !== undefined) {
    const parsed = RuntimePolicyPatchSchema.safeParse(input.patch);
    if (!parsed.success) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", parsed.error.issues[0]?.message ?? "Invalid runtime policy values.");
    }
    validatedPatch = parsed.data;
  }

  await files.update(RUNTIME_POLICY_FILE, (currentRaw) => {
    const currentParsed = RuntimePolicyFileSchema.safeParse(currentRaw);
    const current: RuntimePolicyFileData = currentParsed.success ? currentParsed.data : {};
    const combinedBase: RuntimePolicyPatch = {};
    for (const key of RUNTIME_POLICY_KEYS) {
      if (validatedPatch[key] !== undefined) {
        (combinedBase as Record<string, unknown>)[key] = validatedPatch[key];
      } else if (current[key] !== undefined) {
        (combinedBase as Record<string, unknown>)[key] = current[key];
      }
    }
    const globalLayer = scope === "workspace" ? readPolicyLayer("global", undefined, input.home) : {};
    const baseReference = applyPatch({ ...RUNTIME_POLICY_DEFAULTS }, globalLayer);
    const strippedBase = stripDefaults(combinedBase, baseReference);
    // An alias can inherit any provider rule. Without resolving the model registry,
    // only strip fields whose inherited value is independent of that choice.
    const inherited = globalLayer.modelPolicies;
    const reference: RuntimePolicyPatch = { ...baseReference };
    for (const protocol of EXTERNAL_PROTOCOLS) {
      const rule = inherited?.[protocol];
      if (!rule) continue;
      for (const field of RUNTIME_POLICY_KEYS) {
        if (rule[field] !== undefined && rule[field] !== baseReference[field]) delete reference[field];
      }
    }
    const modelReference = (key: string): RuntimePolicyPatch => {
      const known: RuntimePolicyPatch = { ...reference, ...inherited?.[key], ...strippedBase };
      // Same-layer providers apply after the inherited alias and before the local
      // alias. Include pending provider edits regardless of their insertion order.
      for (const protocol of EXTERNAL_PROTOCOLS) {
        if (protocol === key) continue;
        const update = input.modelPolicies?.[protocol];
        if (update === null) continue;
        const provider = { ...current.modelPolicies?.[protocol], ...update };
        for (const field of RUNTIME_POLICY_KEYS) {
          if (provider[field] !== undefined && provider[field] !== known[field]) delete known[field];
        }
      }
      return known;
    };
    const modelPolicies = mergeModelPolicies(current.modelPolicies, input.modelPolicies, modelReference);

    const out: JsonObject = { ...strippedBase };
    if (modelPolicies !== undefined) out.modelPolicies = modelPolicies;
    return out;
  });

  return loadRuntimePolicySettings(scope, input.workspaceRoot, input.home);
}

/** Loads defaults, effective policy, and per-scope patches for the Settings UI. */
export function loadRuntimePolicySettings(
  scope: ConfigScope,
  workspaceRoot?: string,
  home?: string,
): RuntimePolicySettingsSnapshot {
  const globalPatch = readPolicyLayer("global", undefined, home);
  const workspacePatch = workspaceRoot !== undefined ? readPolicyLayer("workspace", workspaceRoot, home) : {};
  const effective = resolveRuntimePolicy({ workspaceRoot, home });
  const mergedModels: Record<string, RuntimePolicyPatch> = {};
  for (const [k, v] of Object.entries(globalPatch.modelPolicies ?? {})) {
    mergedModels[k] = { ...v };
  }
  for (const [k, v] of Object.entries(workspacePatch.modelPolicies ?? {})) {
    mergedModels[k] = { ...(mergedModels[k] ?? {}), ...v };
  }
  return {
    scope,
    defaults: { ...RUNTIME_POLICY_DEFAULTS },
    effective,
    globalPatch,
    workspacePatch,
    modelPolicies: mergedModels,
  };
}

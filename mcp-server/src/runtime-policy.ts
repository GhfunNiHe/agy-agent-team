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
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { EXTERNAL_PROTOCOLS } from "./external/protocols.js";
import { ConfigFiles, isJsonObject, type ConfigScope, type JsonObject } from "./state-files.js";
import { TeamError } from "./types.js";

const MAX_CACHED_CONFIG_FILES = 16;
const SCOPED_CONFIG_MAX_BYTES = 1024 * 1024; // Same bound as ConfigFiles.read/update.
const CONFIG_READ_FLAGS = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

interface ConfigFileSnapshot {
  readonly bytes: Buffer;
  readonly identity?: string;
}

export function sameConfigVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs && a.mode === b.mode && a.nlink === b.nlink && a.uid === b.uid && a.gid === b.gid;
}

/** Read the already checked descriptor, with size bounded by the caller. */
export function readConfigBytes(fd: number, before: BigIntStats, canonicalPath?: string): ConfigFileSnapshot {
  const bytes = Buffer.allocUnsafe(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (n === 0) throw new Error("Configuration changed while reading.");
    offset += n;
  }
  if (!sameConfigVersion(before, fstatSync(fd, { bigint: true }))) throw new Error("Configuration changed while reading.");
  if (canonicalPath === undefined || before.ino <= 0n || before.dev < 0n || before.mtimeNs <= 0n || before.ctimeNs <= 0n) {
    return { bytes };
  }
  const { dev, ino, size, mtimeNs, ctimeNs, mode, uid, gid, nlink } = before;
  return { bytes, identity: `${canonicalPath}\0${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}:${mode}:${uid}:${gid}:${nlink}` };
}

/** Retain only successful file-local parses, never effective settings or ENV values. */
export function createConfigParseCache<T>() {
  const entries = new Map<string, { snapshot: ConfigFileSnapshot; parsed: T }>();
  return (key: string, read: () => ConfigFileSnapshot | undefined, parse: (text: string) => T): T | undefined => {
    const entry = entries.get(key);
    // Drop on absence, failure, unknown identity, or changed bytes. Re-insertion
    // also refreshes LRU order. Even a hit must open/read the checked descriptor:
    // permissions can change, and coarse filesystems can report identical stats
    // for an equal-size overwrite (including a restored mtime).
    entries.delete(key);
    const snapshot = read();
    if (snapshot === undefined) return undefined;
    if (snapshot.identity !== undefined && entry?.snapshot.identity === snapshot.identity
        && entry.snapshot.bytes.equals(snapshot.bytes)) {
      entries.set(key, entry);
      return entry.parsed;
    }
    const parsed = parse(snapshot.bytes.toString("utf8"));
    if (snapshot.identity !== undefined) {
      entries.set(key, { snapshot, parsed });
      if (entries.size > MAX_CACHED_CONFIG_FILES) entries.delete(entries.keys().next().value!);
    }
    return parsed;
  };
}

/** Cached read side of ConfigFiles for fixed filenames; writes still use ConfigFiles.update. */
export function createScopedConfigReader<T>(name: string, parse: (raw: JsonObject) => T) {
  if (!/^[a-z][a-z0-9.-]*\.json$/u.test(name)) throw new Error("Invalid configuration filename.");
  const cached = createConfigParseCache<T>();
  return (scope: ConfigScope, workspaceRoot?: string, home = homedir()): T | undefined => {
    if (scope === "workspace" && workspaceRoot === undefined) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "A workspace is required for project settings.");
    }
    const root = resolve(scope === "global" ? home : workspaceRoot!);
    return cached(`${scope}:${root}`, () => {
      // Keep root resolution errors distinct, as ConfigFiles does (Web callers
      // can explicitly allow a missing root, but not an unsafe config file).
      let target = realpathSync.native(root);
      try {
        for (const segment of scope === "global" ? [".gemini", "config", "agent-team"] : [".agent-team"]) {
          target = join(target, segment);
          const dir = lstatSync(target, { throwIfNoEntry: false });
          if (dir === undefined) return undefined;
          if (!dir.isDirectory()) throw new Error("Invalid configuration directory.");
        }
        target = join(target, name);
        const before = lstatSync(target, { bigint: true, throwIfNoEntry: false });
        if (before === undefined) return undefined;
        if (!before.isFile() || before.nlink !== 1n || before.size > SCOPED_CONFIG_MAX_BYTES) throw new Error("Invalid configuration file.");
        const fd = openSync(target, CONFIG_READ_FLAGS);
        try {
          const current = fstatSync(fd, { bigint: true });
          const canonical = realpathSync.native(target);
          const insideRoot = process.platform === "win32" ? canonical.toLowerCase() === target.toLowerCase() : canonical === target;
          if (!insideRoot || !sameConfigVersion(before, current)) throw new Error("Configuration changed while opening.");
          return readConfigBytes(fd, current, canonical);
        } finally {
          closeSync(fd);
        }
      } catch {
        throw new TeamError("TEAM_INVALID_ARGUMENT", `Unable to read ${name} safely.`);
      }
    }, (text) => {
      let raw: unknown;
      try { raw = JSON.parse(text.trimStart()); } catch { /* Report only the fixed filename. */ }
      if (!isJsonObject(raw)) throw new TeamError("TEAM_INVALID_ARGUMENT", `Unable to read ${name} safely.`);
      return parse(raw);
    });
  };
}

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
  readonly onLayerReadError?: () => void;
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

const readPolicyFile = createScopedConfigReader(RUNTIME_POLICY_FILE, (raw) => {
  const parsed = RuntimePolicyFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid runtime policy schema.");
  return parsed.data;
});

function readPolicyLayer(scope: ConfigScope, workspaceRoot?: string, home?: string, onError?: () => void): RuntimePolicyFileData {
  try {
    return readPolicyFile(scope, workspaceRoot, home) ?? {};
  } catch {
    onError?.();
    // Resolution has always fallen back to defaults for a bad layer; inspection
    // below still exposes the error, and neither path can use the last good parse.
    return {};
  }
}

/** Validates raw runtime-policy.json for diagnostics (throws on corrupt JSON or invalid schema). */
export function inspectRuntimePolicyFile(
  scope: ConfigScope,
  workspaceRoot?: string,
  home?: string,
): { exists: boolean; valid: boolean; error?: string; data?: RuntimePolicyFileData } {
  try {
    const data = readPolicyFile(scope, workspaceRoot, home);
    if (data === undefined) return { exists: false, valid: true };
    return { exists: true, valid: true, data: structuredClone(data) };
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
  const globalLayer = readPolicyLayer("global", undefined, options.home, options.onLayerReadError);
  const workspaceLayer = options.workspaceRoot !== undefined
    ? readPolicyLayer("workspace", options.workspaceRoot, options.home, options.onLayerReadError)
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
  const effective = applyLayer(applyLayer({ ...RUNTIME_POLICY_DEFAULTS }, globalPatch), workspacePatch);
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
    globalPatch: structuredClone(globalPatch),
    workspacePatch: structuredClone(workspacePatch),
    modelPolicies: mergedModels,
  };
}

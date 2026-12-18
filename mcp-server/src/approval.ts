import { ConfigFiles, type ConfigScope } from "./state-files.js";

export const APPROVAL_MODES = ["strict", "follow-host", "auto"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export type ApprovalStatus = { mode: ApprovalMode; source: "env" | ConfigScope | "default" };
export type ApprovalSettingState = "missing" | "valid" | "invalid" | "read_error";
export interface ApprovalSettings extends ApprovalStatus {
  env_mode: ApprovalMode | null;
  workspace_mode: ApprovalMode | null;
  global_mode: ApprovalMode | null;
  env_state: ApprovalSettingState;
  workspace_state: ApprovalSettingState;
  global_state: ApprovalSettingState;
  constraint: "global_strict_floor" | "config_error" | null;
}

type Setting = { state: ApprovalSettingState; mode: ApprovalMode | null };
const missing: Setting = { state: "missing", mode: null };

function parseMode(value: unknown): ApprovalMode | undefined {
  return APPROVAL_MODES.find((mode) => mode === value);
}

function modeOf(value: unknown): Setting {
  const mode = parseMode(value);
  return mode === undefined ? { state: "invalid", mode: null } : { state: "valid", mode };
}

function modeFromFile(scope: ConfigScope, workspaceRoot?: string, home?: string): Setting {
  if (scope === "workspace" && workspaceRoot === undefined) return missing;
  try {
    const config = new ConfigFiles(scope, workspaceRoot, home).read("config.json");
    return config === null || !Object.hasOwn(config, "approvalMode") ? missing : modeOf(config.approvalMode);
  } catch {
    return { state: "read_error", mode: null };
  }
}

/**
 * `env` is the trusted host service process environment, never project JSON,
 * model arguments or browser data. Trusting that provenance is a deployment
 * assumption, not something the presence of an environment variable proves.
 */
export function approvalStatus(workspaceRoot?: string, env = process.env, home?: string): ApprovalSettings {
  const requested = env.AGENT_TEAM_APPROVAL_MODE;
  const override = requested === undefined ? missing : modeOf(requested);
  const workspace = modeFromFile("workspace", workspaceRoot, home);
  const global = modeFromFile("global", undefined, home);
  const settings = {
    env_mode: override.mode, env_state: override.state,
    workspace_mode: workspace.mode, workspace_state: workspace.state,
    global_mode: global.mode, global_state: global.state,
  };
  const bad = ([ ["global", global], ["env", override], ["workspace", workspace] ] as const)
    .find(([, value]) => value.state === "invalid" || value.state === "read_error");
  if (bad) return { ...settings, mode: "strict", source: bad[0], constraint: "config_error" };
  if (override.mode !== null) return { ...settings, mode: override.mode, source: "env", constraint: null };
  if (global.mode === "strict") return { ...settings, mode: "strict", source: "global", constraint: "global_strict_floor" };
  if (workspace.mode !== null) return { ...settings, mode: workspace.mode, source: "workspace", constraint: null };
  if (global.mode !== null) return { ...settings, mode: global.mode, source: "global", constraint: null };
  return { ...settings, mode: "follow-host", source: "default", constraint: null };
}

export function approvalSettings(workspaceRoot: string, home?: string, env = process.env): ApprovalSettings {
  return approvalStatus(workspaceRoot, env, home);
}

export async function setApprovalMode(
  scope: ConfigScope, mode: ApprovalMode, workspaceRoot?: string, home?: string, env = process.env,
): Promise<ApprovalSettings> {
  await new ConfigFiles(scope, workspaceRoot, home).update("config.json", (value) => ({ ...value, approvalMode: mode }));
  return approvalStatus(workspaceRoot, env, home);
}

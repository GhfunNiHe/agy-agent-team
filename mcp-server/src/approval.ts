import { ConfigFiles, type ConfigScope } from "./state-files.js";

export const APPROVAL_MODES = ["strict", "follow-host", "auto"] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export type ApprovalStatus = { mode: ApprovalMode; source: "env" | ConfigScope | "default" };

function parseMode(value: unknown): ApprovalMode | undefined {
  return APPROVAL_MODES.find((mode) => mode === value);
}

function modeFromFile(scope: ConfigScope, workspaceRoot?: string, home?: string): ApprovalMode | undefined {
  try {
    return parseMode(new ConfigFiles(scope, workspaceRoot, home).read("config.json")?.approvalMode);
  } catch {
    return undefined;
  }
}

export function approvalStatus(workspaceRoot?: string, env = process.env, home?: string): ApprovalStatus {
  const overridden = parseMode(env.AGENT_TEAM_APPROVAL_MODE);
  if (overridden !== undefined) return { mode: overridden, source: "env" };
  const workspace = modeFromFile("workspace", workspaceRoot, home);
  if (workspace !== undefined) return { mode: workspace, source: "workspace" };
  const user = modeFromFile("global", undefined, home);
  if (user !== undefined) return { mode: user, source: "global" };
  return { mode: "follow-host", source: "default" };
}

export function approvalSettings(workspaceRoot: string, home?: string) {
  return {
    ...approvalStatus(workspaceRoot, process.env, home),
    workspace_mode: modeFromFile("workspace", workspaceRoot, home) ?? null,
    global_mode: modeFromFile("global", undefined, home) ?? null,
  };
}

export async function setApprovalMode(scope: ConfigScope, mode: ApprovalMode, workspaceRoot?: string, home?: string): Promise<ApprovalStatus> {
  await new ConfigFiles(scope, workspaceRoot, home).update("config.json", (value) => ({ ...value, approvalMode: mode }));
  return approvalStatus(workspaceRoot, process.env, home);
}

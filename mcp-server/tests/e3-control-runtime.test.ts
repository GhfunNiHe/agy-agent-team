/** E3 P2-7/P2-8/P2-12/P2-16 — runtime-control routing, read-only capability and missing generations. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { updateBoardActivity } from "../src/activity.js";
import {
  createSidecarWebBridge,
  type SidecarWebBridge,
} from "../src/sidecar-web-bridge.js";
import {
  forwardRuntimeControlTool,
  probeRuntimeBoardMembers,
  probeRuntimeCapabilities,
  sameStateDir,
  startRuntimeControlServer,
  type RuntimeControlDescribeQuery,
  type RuntimeControlMemberView,
  type RuntimeControlServerHandle,
  type RuntimeControlServerOptions,
} from "../src/runtime-control.js";
import { applyLiveMemberCapabilities } from "../src/tools/ui-tools.js";
import type { UiNode } from "../src/ui/contract.js";
import { TeamError } from "../src/types.js";

const tempDirs: string[] = [];
const handles: RuntimeControlServerHandle[] = [];
const bridges: SidecarWebBridge[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (bridges.length > 0) await bridges.pop()!.close();
  while (handles.length > 0) await handles.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface StartedControl {
  readonly handle: RuntimeControlServerHandle;
  readonly calls: Array<{ name: string; args: Record<string, unknown> }>;
}

interface StartControlOptions {
  readonly home: string;
  readonly label: string;
  readonly workspaceRoot?: string;
  readonly stateDir?: string;
  readonly describe?: RuntimeControlServerOptions["describe"];
  readonly handler?: RuntimeControlServerOptions["handler"];
}

async function startControl(options: StartControlOptions): Promise<StartedControl> {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const handler: RuntimeControlServerOptions["handler"] = async (name, args, signal) => {
    calls.push({ name, args });
    if (options.handler !== undefined) return options.handler(name, args, signal);
    return {
      served_by: options.label,
      member_id: typeof args.member_id === "string" ? args.member_id : null,
    };
  };
  const handle = await startRuntimeControlServer({
    version: "0.6.3",
    home: options.home,
    handler,
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    ...(options.describe === undefined ? {} : { describe: options.describe }),
  });
  handles.push(handle);
  return { handle, calls };
}

function boardDescription(
  workspaceRoot: string,
  boardId: string,
  members: readonly RuntimeControlMemberView[],
  stateDir = ".agent-team",
) {
  return (query: RuntimeControlDescribeQuery) => {
    if (query.boardId !== undefined && query.boardId !== boardId) return undefined;
    if (query.workspaceRoot !== undefined && query.workspaceRoot !== workspaceRoot) return undefined;
    if (query.stateDir !== undefined && query.stateDir !== stateDir) return undefined;
    return { board_id: boardId, workspace_root: workspaceRoot, members };
  };
}

async function unavailableError(promise: Promise<unknown>): Promise<TeamError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TeamError);
    const team = error as TeamError;
    expect(team.code).toBe("TEAM_RUNTIME_UNAVAILABLE");
    return team;
  }
  throw new Error("the runtime control call should have been rejected");
}

describe("E3 — runtime-control routing and capability evidence", () => {
  it("resolves a relative stateDir against each side's own workspace root", () => {
    const leftRoot = makeTempDir("e3-control-same-left-");
    const rightRoot = makeTempDir("e3-control-same-right-");
    const leftAbs = join(leftRoot, ".agent-team");
    expect(sameStateDir(leftRoot, ".agent-team", rightRoot, leftAbs)).toBe(true);
    expect(sameStateDir(leftRoot, ".agent-team", rightRoot, ".agent-team")).toBe(false);
    expect(sameStateDir(leftRoot, ".agent-team", rightRoot, leftAbs.toUpperCase())).toBe(process.platform === "win32");
    expect(sameStateDir(undefined, leftAbs, rightRoot, leftAbs)).toBe(true);
  });

  it("routes a relative stateDir using the workspace reported by describe when the descriptor has no root", async () => {
    const home = makeTempDir("e3-control-relative-home-");
    const ws = makeTempDir("e3-control-relative-ws-");
    const server = await startControl({
      home,
      label: "relative",
      stateDir: ".agent-team",
      describe: boardDescription(ws, "default", [{ member_id: "ext:relative", status: "idle", created_at: 1_700_000_000_000 }]),
    });
    const target = {
      workspaceRoot: ws,
      boardId: "default",
      memberId: "ext:relative",
      stateDir: ".agent-team",
      home,
    };
    const probe = await probeRuntimeCapabilities(target);
    expect(probe).toMatchObject({ available: true, instanceId: server.handle.instanceId });
    const forwarded = await forwardRuntimeControlTool(
      "team_ui_member_action",
      { member_id: "ext:relative", action: "kill" },
      target,
    );
    expect(forwarded).toMatchObject({ served_by: "relative" });
    expect(server.calls).toHaveLength(1);
  });

  it("reports no_match rather than ambiguous when no instance holds the requested member", async () => {
    const home = makeTempDir("e3-control-nomatch-home-");
    const ws = makeTempDir("e3-control-nomatch-ws-");
    const alpha = await startControl({
      home, label: "alpha", workspaceRoot: ws, stateDir: ".agent-team",
      describe: boardDescription(ws, "default", [{ member_id: "ext:alpha", status: "idle", created_at: 1_700_000_000_001 }]),
    });
    const beta = await startControl({
      home, label: "beta", workspaceRoot: ws, stateDir: ".agent-team",
      describe: boardDescription(ws, "default", [{ member_id: "ext:beta", status: "idle", created_at: 1_700_000_000_002 }]),
    });
    const target = {
      workspaceRoot: ws, boardId: "default", memberId: "ext:ghost", stateDir: ".agent-team", home,
    };
    const probe = await probeRuntimeCapabilities(target);
    expect(probe.connected).toBe(true);
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe("no_match");
    expect(probe.instances).toBe(2);
    expect(probe.candidates).toHaveLength(2);
    const error = await unavailableError(
      forwardRuntimeControlTool("team_ui_member_action", { member_id: "ext:ghost", action: "kill" }, target),
    );
    expect(error.details).toMatchObject({ runtime_connected: true, reason: "no_match", instances: 2 });
    expect(alpha.calls).toHaveLength(0);
    expect(beta.calls).toHaveLength(0);
  });

  it("reports capability_mismatch with the old instance when new and legacy instances share a workspace", async () => {
    const home = makeTempDir("e3-control-mixed-home-");
    const ws = makeTempDir("e3-control-mixed-ws-");
    const newer = await startControl({
      home, label: "new", workspaceRoot: ws, stateDir: ".agent-team",
      describe: boardDescription(ws, "default", [{ member_id: "ext:worker", status: "idle", created_at: 1_700_000_000_000 }]),
    });
    const legacy = await startControl({ home, label: "legacy", workspaceRoot: ws, stateDir: ".agent-team" });
    const target = {
      workspaceRoot: ws, boardId: "default", memberId: "ext:worker", stateDir: ".agent-team", home,
    };
    const probe = await probeRuntimeCapabilities(target);
    expect(probe).toMatchObject({ connected: true, available: false, reason: "capability_mismatch", instances: 2 });
    expect(probe.incompatibleInstances).toHaveLength(1);
    expect(probe.incompatibleInstances?.[0]).toMatchObject({
      instanceId: legacy.handle.instanceId, capabilitySupported: false,
    });
    expect(probe.candidates?.find((item) => item.instanceId === newer.handle.instanceId)?.capabilitySupported).toBe(true);
    const error = await unavailableError(
      forwardRuntimeControlTool("team_ui_member_action", { member_id: "ext:worker", action: "kill" }, target),
    );
    expect(error.message).toContain("不一致");
    const details = error.details as { reason?: string; incompatible_instances?: Array<{ instanceId?: string }> };
    expect(details.reason).toBe("capability_mismatch");
    expect(details.incompatible_instances?.[0]?.instanceId).toBe(legacy.handle.instanceId);
    expect(newer.calls).toHaveLength(0);
    expect(legacy.calls).toHaveLength(0);
  });

  it("keeps a legacy instance with unknown stateDir in the mixed capability diagnosis", async () => {
    const home = makeTempDir("e3-control-unknown-home-");
    const ws = makeTempDir("e3-control-unknown-ws-");
    const newer = await startControl({
      home, label: "new", workspaceRoot: ws, stateDir: ".agent-team",
      describe: boardDescription(ws, "default", [{ member_id: "ext:worker", status: "idle", created_at: 1_700_000_000_000 }]),
    });
    const legacy = await startControl({ home, label: "legacy", workspaceRoot: ws });
    const probe = await probeRuntimeCapabilities({
      workspaceRoot: ws, boardId: "default", memberId: "ext:worker", stateDir: ".agent-team", home,
    });
    expect(probe).toMatchObject({ connected: true, available: false, reason: "capability_mismatch", instances: 2 });
    expect(probe.incompatibleInstances).toHaveLength(1);
    expect(probe.incompatibleInstances?.[0]).toMatchObject({
      instanceId: legacy.handle.instanceId, capabilitySupported: false,
    });
    expect(probe.candidates?.find((item) => item.instanceId === newer.handle.instanceId)?.capabilitySupported).toBe(true);
  });

  it("does not let a legacy instance for another workspace block a uniquely capable instance", async () => {
    const home = makeTempDir("e3-control-otherroot-home-");
    const ws1 = makeTempDir("e3-control-otherroot-left-");
    const ws2 = makeTempDir("e3-control-otherroot-right-");
    const sharedState = join(home, "shared-state");
    const newer = await startControl({
      home, label: "new", workspaceRoot: ws1, stateDir: sharedState,
      describe: boardDescription(ws1, "default", [{ member_id: "ext:new", status: "idle", created_at: 1_700_000_000_000 }], sharedState),
    });
    const legacy = await startControl({ home, label: "legacy", workspaceRoot: ws2, stateDir: sharedState });
    const target = {
      workspaceRoot: ws1, boardId: "default", memberId: "ext:new", stateDir: sharedState, home,
    };
    const probe = await probeRuntimeCapabilities(target);
    expect(probe).toMatchObject({ available: true, instanceId: newer.handle.instanceId });
    expect(probe.incompatibleInstances).toBeUndefined();
    const forwarded = await forwardRuntimeControlTool(
      "team_ui_member_action",
      { member_id: "ext:new", action: "kill" },
      target,
    );
    expect(forwarded).toMatchObject({ served_by: "new" });
    expect(newer.calls).toHaveLength(1);
    expect(legacy.calls).toHaveLength(0);
  });
});

describe("E3 — Sidecar and direct snapshot live member capabilities", () => {
  it("carries read_only through capability probe, board members and the Sidecar snapshot", async () => {
    const home = makeTempDir("e3-control-readonly-home-");
    const ws = makeTempDir("e3-control-readonly-ws-");
    const created = 1_700_000_000_000;
    const at = new Date(created).toISOString();
    const location = { workspaceRoot: ws, boardId: "default", stateDir: ".agent-team" };
    await updateBoardActivity(location, (doc) => {
      doc.members.push({ kind: "external", role: "worker", member_id: "ext:worker", label: "worker",
        state: "idle", created_at: at, state_at: at, updated_at: at, logs: [] });
    });
    const server = await startControl({
      home, label: "readonly", ...location,
      describe: boardDescription(ws, "default", [
        { member_id: "ext:worker", status: "idle", created_at: created, read_only: true },
      ]),
    });
    const probe = await probeRuntimeCapabilities({ ...location, memberId: "ext:worker", home });
    expect(probe).toMatchObject({ available: true, instanceId: server.handle.instanceId });
    expect(probe.member?.read_only).toBe(true);
    const members = await probeRuntimeBoardMembers({ ...location, home });
    expect(members.members.find((member) => member.member_id === "ext:worker")?.read_only).toBe(true);
    const bridge = createSidecarWebBridge({
      home, stateDir: ".agent-team", env: { AGENT_TEAM_WORKSPACE_ROOT: ws },
    });
    bridges.push(bridge);
    const view = await bridge.handleTool("team_ui_get_snapshot", { workspace_root: ws, board_id: "default" });
    expect(view.runtime_connected).toBe(true);
    const nodes = view.nodes as Array<Record<string, unknown>>;
    expect(nodes.find((node) => node.id === "ext:worker")).toMatchObject({ read_only: true, can_kill: true });
  });

  it("does not treat two missing created_at values as the same generation in a Sidecar snapshot", async () => {
    const home = makeTempDir("e3-control-nogen-home-");
    const ws = makeTempDir("e3-control-nogen-ws-");
    const at = new Date(1_700_000_000_000).toISOString();
    const location = { workspaceRoot: ws, boardId: "default", stateDir: ".agent-team" };
    await updateBoardActivity(location, (doc) => {
      doc.members.push({ kind: "external", role: "worker", member_id: "ext:no-generation", label: "no-generation",
        state: "idle", state_at: at, updated_at: at, logs: [] });
    });
    await startControl({
      home, label: "nogen", ...location,
      describe: boardDescription(ws, "default", [{ member_id: "ext:no-generation", status: "idle" }]),
    });
    const bridge = createSidecarWebBridge({
      home, stateDir: ".agent-team", env: { AGENT_TEAM_WORKSPACE_ROOT: ws },
    });
    bridges.push(bridge);
    const view = await bridge.handleTool("team_ui_get_snapshot", { workspace_root: ws, board_id: "default" });
    expect(view.runtime_connected).toBe(true);
    const nodes = view.nodes as Array<Record<string, unknown>>;
    const node = nodes.find((item) => item.id === "ext:no-generation");
    expect(node).toBeDefined();
    expect(node).toMatchObject({ can_message: false, can_continue: false, can_switch_model: false, can_kill: false, can_resume: false });
    expect(node !== undefined && "read_only" in node).toBe(false);
    expect(node !== undefined && "budget_exhausted" in node).toBe(false);
    expect(node !== undefined && "block_reason" in node).toBe(false);
  });

  it("clears stale MCP-only fields and sets fresh live fields on the direct snapshot helper", () => {
    const created = 1_700_000_000_000;
    const node = {
      id: "ext:worker", label: "worker", kind: "external", state: "idle", avatar_key: "worker", task_ids: [], logs: [],
      created_at: new Date(created).toISOString(),
      can_message: false, can_continue: false, can_switch_model: true, can_kill: false, can_resume: false,
      read_only: true, continue_turn_increment: 9, budget_exhausted: ["turns"], block_reason: "budget_limit_reached",
    } as unknown as UiNode;
    expect(applyLiveMemberCapabilities(node, { member_id: "ext:worker", status: "idle", created_at: created })).toBe(true);
    expect(node.can_message).toBe(true);
    expect(node.can_continue).toBe(false);
    expect(node.can_switch_model).toBe(true);
    expect(node.can_kill).toBe(true);
    expect(node.can_resume).toBe(false);
    expect("read_only" in node).toBe(false);
    expect("budget_exhausted" in node).toBe(false);
    expect("block_reason" in node).toBe(false);
    expect("continue_turn_increment" in node).toBe(false);
  });

  it("sets blocked live evidence on the direct snapshot helper", () => {
    const created = 1_700_000_000_000;
    const node = {
      id: "ext:blocked", label: "blocked", kind: "external", state: "blocked", avatar_key: "blocked", task_ids: [], logs: [],
      created_at: new Date(created).toISOString(),
    } as unknown as UiNode;
    expect(applyLiveMemberCapabilities(node, {
      member_id: "ext:blocked", status: "blocked", created_at: created, read_only: true,
      block_reason: "budget_limit_reached", continue_turn_increment: 5,
      budget: { exhausted: ["turns"], can_continue: true },
    })).toBe(true);
    expect(node).toMatchObject({ read_only: true, block_reason: "budget_limit_reached", continue_turn_increment: 5 });
    expect(node.budget_exhausted).toEqual(["turns"]);
    expect(node.can_continue).toBe(true);
    expect(node.can_message).toBe(false);
    expect(node.can_kill).toBe(true);
  });

  it("never applies live capabilities to a node with a missing or different generation", () => {
    const created = 1_700_000_000_000;
    const base = {
      id: "ext:worker", label: "worker", kind: "external", state: "idle", avatar_key: "worker", task_ids: [], logs: [],
      can_kill: false, read_only: true, budget_exhausted: ["turns"], block_reason: "budget_limit_reached",
      continue_turn_increment: 9,
    } as unknown as UiNode;
    const withoutGeneration: UiNode = { ...base };
    expect(applyLiveMemberCapabilities(withoutGeneration, { member_id: "ext:worker", status: "idle", created_at: created })).toBe(false);
    expect(withoutGeneration.can_kill).toBe(false);
    expect(withoutGeneration.read_only).toBe(true);
    const mismatched: UiNode = { ...base, created_at: new Date(created + 1).toISOString() };
    expect(applyLiveMemberCapabilities(mismatched, { member_id: "ext:worker", status: "idle", created_at: created })).toBe(false);
    expect(mismatched.budget_exhausted).toEqual(["turns"]);
    expect(mismatched.block_reason).toBe("budget_limit_reached");
    expect(mismatched.can_kill).toBe(false);
  });
});

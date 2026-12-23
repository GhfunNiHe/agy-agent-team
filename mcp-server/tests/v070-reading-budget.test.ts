import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { describe, expect, it, vi } from "vitest";
import { updateBoardActivity } from "../src/activity.js";
import { memberCapability } from "../src/external/member-capabilities.js";
import { probeRuntimeBoardMembers, startRuntimeControlServer, type RuntimeControlServerOptions } from "../src/runtime-control.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import { applyLiveMemberCapabilities } from "../src/tools/ui-tools.js";
import type { UiNode } from "../src/ui/contract.js";

describe("current prompt turn budget capability", () => {
  const member = { member_id: "ext:worker", status: "running", turn_count: 51 };

  it("uses the active window after continuation, not lifetime turns or the configured max", () => {
    expect(memberCapability({
      ...member,
      max_turns: 8,
      budget: { turns: { used: 10, limit: 17, exhausted: false }, can_continue: true },
    })).toMatchObject({ turns_used: 10, max_turns: 17 });
  });

  it("preserves zero and leaves each field absent without evidence", () => {
    const usedOnly = memberCapability({ ...member, turns_used: 0 });
    expect(usedOnly.turns_used).toBe(0);
    expect(usedOnly).not.toHaveProperty("max_turns");
    const limitOnly = memberCapability({ ...member, max_turns: 12 });
    expect(limitOnly.max_turns).toBe(12);
    expect(limitOnly).not.toHaveProperty("turns_used");

    const legacy = memberCapability(member);
    expect(legacy).not.toHaveProperty("turns_used");
    expect(legacy).not.toHaveProperty("max_turns");
  });

  it.each([
    [-1, 0],
    [2.5, 4.25],
    [Number.NaN, Number.POSITIVE_INFINITY],
    [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1],
  ])("omits invalid usage %s and limit %s", (used, limit) => {
    const capability = memberCapability({ ...member, budget: { turns: { used, limit } } });
    expect(capability).not.toHaveProperty("turns_used");
    expect(capability).not.toHaveProperty("max_turns");
  });

  it("carries optional counters through a real loopback health probe", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-team-v070-reading-budget-"));
    const workspaceRoot = home;
    const stateDir = ".agent-team";
    const boardId = "default";
    try {
      const server = await startRuntimeControlServer({
        home, workspaceRoot, stateDir, version: "0.7.0",
        handler: async () => ({}),
        describe: () => ({
          board_id: boardId,
          workspace_root: workspaceRoot,
          members: [
            { ...member, turns_used: 0, max_turns: 17 },
            { ...member, member_id: "ext:legacy" },
            { ...member, member_id: "ext:invalid", turns_used: -1, max_turns: 1.25 },
          ],
        }),
      });
      try {
        const probe = await probeRuntimeBoardMembers({ home, workspaceRoot, stateDir, boardId });
        expect(probe).toEqual({
          connected: true,
          members: [
            { ...member, turns_used: 0, max_turns: 17 },
            { ...member, member_id: "ext:legacy" },
            { ...member, member_id: "ext:invalid" },
          ],
        });
        expect(probe.members.map(memberCapability)[0]).toMatchObject({ turns_used: 0, max_turns: 17 });
      } finally {
        await server.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("actual member continuation evidence", () => {
  const created = 1_700_000_000_000;
  const evidence = {
    turn_count: 29, auto_continue_count: 1, max_auto_continues: 2,
    auto_continue_max_total_turns: 32, allow_leader_auto_continue: true,
  };
  const member = {
    member_id: "ext:worker", status: "blocked", created_at: created, max_turns: 20,
    ...evidence, continue_turn_increment: 4, block_reason: "budget_limit_reached",
    budget: { turns: { used: 24, limit: 24 }, exhausted: ["turns"], can_continue: true },
  };
  const window = { turns_used: 24, max_turns: 24, continue_turn_increment: 4, can_continue: true };

  it("keeps cumulative and frozen Leader evidence alongside the current prompt in the direct MCP node", () => {
    const node: UiNode = {
      id: member.member_id, label: "worker", kind: "external", state: "blocked", avatar_key: "worker",
      task_ids: [], logs: [], created_at: new Date(created).toISOString(),
    };
    expect(applyLiveMemberCapabilities(node, { ...member, created_at: created - 1 })).toBe(false);
    expect(node).not.toHaveProperty("turn_count");
    expect(applyLiveMemberCapabilities(node, member)).toBe(true);
    expect(node).toMatchObject(window);
    expect(node).toMatchObject(evidence);
    expect(applyLiveMemberCapabilities(node, { ...member, created_at: created - 1, turn_count: 100 })).toBe(false);
    expect(node).toMatchObject(evidence);
    expect(applyLiveMemberCapabilities(node, { member_id: node.id, status: "idle", created_at: created })).toBe(true);
    for (const field of Object.keys(evidence)) expect(node).not.toHaveProperty(field);
  });

  it.each([
    { status: "running", reason: "not_blocked" },
    { status: "killed", reason: "not_live" },
    { status: "blocked", blockReason: "compaction_failed", reason: "compaction_failed" },
    { status: "blocked", exhausted: ["tokens"], reason: "budget_tokens_requires_lead" },
    { status: "blocked", exhausted: ["cost"], reason: "budget_cost_requires_lead" },
    { status: "blocked", canContinue: false, reason: "budget_unknown" },
  ])("does not open a turn-only grant for $reason despite Leader turn capacity", ({ status, reason, ...gate }) => {
    expect(memberCapability({
      ...member, status, turn_count: 8,
      block_reason: gate.blockReason ?? member.block_reason,
      budget: { ...member.budget, exhausted: gate.exhausted ?? member.budget.exhausted, can_continue: gate.canContinue ?? true },
    })).toMatchObject({ can_continue: false, can_continue_reason: reason });
  });

  it("delivers only generation-matched, validated evidence through the MCP runtime probe and shared snapshot projection", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-team-03b-runtime-"));
    const workspaceRoot = home;
    const stateDir = ".agent-team";
    const boardId = "default";
    const board = new TaskBoard({ workspaceRoot, boardId, stateDir });
    const start = vi.fn((options: RuntimeControlServerOptions) => startRuntimeControlServer({ ...options, home }));
    const listeners = [[process, "SIGINT"], [process, "SIGTERM"], [process.stdin, "end"]] as const;
    const original = listeners.map(([target, event]) => target.rawListeners(event));
    const argv = vi.spyOn(process.argv, "slice").mockReturnValue([]);
    const connect = vi.spyOn(Server.prototype, "connect").mockResolvedValue(undefined);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("AGENT_TEAM_WORKSPACE_ROOT", workspaceRoot);
    try {
      const legacy = { member_id: "ext:legacy", created_at: created, status: "idle", budget: member.budget };
      const privateDetail = "synthetic provider pricing diagnostics, not for browser display";
      const costMember = (id: string, known: boolean) => ({
        ...member, member_id: id,
        budget: {
          turns: { used: 1, limit: 24 }, exhausted: ["cost"], can_continue: known,
          cost: { used: known ? 5 : 0, limit: 5, exhausted: true, ...(known ? {} : { detail: privateDetail }) },
        },
      });
      const unpriced = costMember("ext:cost-unpriced", false);
      const paid = costMember("ext:cost-paid", true);
      const costLegacy = { ...unpriced, member_id: "ext:cost-legacy", budget: { exhausted: ["cost"] } };
      const conflicts = [
        { ...unpriced, member_id: "ext:cost-detail-conflict", budget: { ...unpriced.budget, can_continue: true } },
        { ...paid, member_id: "ext:cost-paid-not-exceeded", budget: { ...paid.budget, exceeded: false } },
        { ...unpriced, member_id: "ext:cost-unpriced-not-exceeded", budget: { ...unpriced.budget, exceeded: false } },
        { ...paid, member_id: "ext:cost-unlisted", budget: {
          ...paid.budget, exhausted: ["turns"], turns: { used: 24, limit: 24, exhausted: true },
        } },
        { ...paid, member_id: "ext:cost-contradicted", budget: {
          ...paid.budget, cost: { ...paid.budget.cost, exhausted: false },
        } },
        { ...paid, member_id: "ext:cost-measured-uncontinuable", budget: { ...paid.budget, can_continue: false } },
      ];
      const members = [
        member,
        { ...member, member_id: "ext:reused", created_at: created - 1 },
        legacy,
        { ...member, member_id: "ext:invalid", turn_count: -1, auto_continue_count: 1.5,
          max_auto_continues: -2, auto_continue_max_total_turns: 0, allow_leader_auto_continue: "false" },
        unpriced, paid, costLegacy,
        ...conflicts,
        { ...unpriced, member_id: "ext:cost-stale", created_at: created - 1 },
      ];
      const at = new Date(created).toISOString();
      await updateBoardActivity({ workspaceRoot, boardId, stateDir }, (doc) => {
        for (const { member_id } of members) doc.members.push({
          member_id, kind: "external", role: "worker", label: member_id, state: "blocked",
          created_at: at, updated_at: at, state_at: at, logs: [],
        });
      });

      // Keep the real index.ts describe callback (no duplicated field mapper).
      // Only the runtime provider and stdio connection are substituted.
      vi.doMock("../src/tools/context.js", () => ({
        createToolContext: () => ({ stateDir, maxTasks: 256, currentRuntime: Promise.resolve({
          status: async () => ({ members }),
        }) }),
      }));
      vi.doMock("../src/runtime-control.js", async importOriginal => ({
        ...await importOriginal<typeof import("../src/runtime-control.js")>(), startRuntimeControlServer: start,
      }));
      await import("../src/index.js");
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      await start.mock.results[0]!.value;
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

      const probe = await probeRuntimeBoardMembers({ home, workspaceRoot, stateDir, boardId });
      expect(probe.connected).toBe(true);
      const snapshot = await buildUiSnapshot(board);
      for (const node of snapshot.nodes) {
        const live = probe.members.find(member => member.member_id === node.id);
        if (live) applyLiveMemberCapabilities(node, live);
      }
      const find = (id: string) => snapshot.nodes.find(node => node.id === id);
      const current = find(member.member_id);
      expect(current).toMatchObject(window);
      expect(find("ext:reused")).toMatchObject({ can_kill: false });
      expect(find("ext:reused")?.can_continue).not.toBe(true);
      expect(find("ext:legacy")).toMatchObject({ can_kill: true });
      expect(find("ext:invalid")).toMatchObject(window);
      expect(current).toMatchObject(evidence);
      for (const id of ["ext:reused", "ext:legacy", "ext:invalid"]) {
        for (const field of Object.keys(evidence)) expect(find(id)).not.toHaveProperty(field);
      }

      const billingGate = { budget_exhausted: ["cost"], can_continue: false };
      expect(find(unpriced.member_id)).toMatchObject(billingGate);
      expect(find(paid.member_id)).toMatchObject(billingGate);
      expect(find(costLegacy.member_id)).toMatchObject(billingGate);
      expect.soft(find(unpriced.member_id)).toMatchObject({ budget_cost_reason: "unmeasurable" });
      expect.soft(find(paid.member_id)).toMatchObject({ budget_cost_reason: "exhausted" });
      expect(find(costLegacy.member_id)).not.toHaveProperty("budget_cost_reason");
      expect(find("ext:cost-stale")).toMatchObject({ can_kill: false });
      expect(find("ext:cost-stale")?.can_continue).not.toBe(true);
      expect(find("ext:cost-stale")).not.toHaveProperty("budget_cost_reason");
      expect(JSON.stringify(snapshot)).not.toContain(privateDetail);
      expect(probe.members.find(m => m.member_id === unpriced.member_id)?.budget).toMatchObject({ can_continue: false });
      expect(probe.members.find(m => m.member_id === paid.member_id)?.budget).toMatchObject({ can_continue: true });
      expect(JSON.stringify(probe)).not.toContain(privateDetail);

      const direct: UiNode = {
        id: unpriced.member_id, label: "cost worker", kind: "external", state: "blocked", avatar_key: "worker",
        task_ids: [], logs: [], created_at: at,
      };
      expect(applyLiveMemberCapabilities(direct, unpriced)).toBe(true);
      expect.soft(direct).toMatchObject({ ...billingGate, budget_cost_reason: "unmeasurable" });
      expect(applyLiveMemberCapabilities(direct, { ...paid, member_id: direct.id, created_at: created - 1 })).toBe(false);
      expect.soft(direct).toMatchObject({ budget_cost_reason: "unmeasurable" });
      expect(applyLiveMemberCapabilities(direct, { ...costLegacy, member_id: direct.id })).toBe(true);
      expect(direct).toMatchObject(billingGate);
      expect(direct).not.toHaveProperty("budget_cost_reason");

      for (const conflict of conflicts) {
        const id = conflict.member_id;
        const directConflict: UiNode = { ...direct, id };
        // Same generation and input in both routes. Cost still vetoes a
        // turn-only grant, even when only the detailed window reports cost.
        const gate = {
          can_continue: false,
          budget_exhausted: conflict.budget.exhausted.includes("turns") ? ["turns", "cost"] : ["cost"],
        };
        expect(applyLiveMemberCapabilities(directConflict, conflict)).toBe(true);
        expect(directConflict).toMatchObject(gate);
        expect(directConflict).not.toHaveProperty("budget_cost_reason");
        expect(JSON.stringify(directConflict)).not.toContain(privateDetail);
        const projected = find(id);
        expect.soft(projected, `${id}: projection must not omit a known blocker`).toMatchObject(gate);
        expect.soft(projected, `${id}: projection must not invent a cost reason`).not.toHaveProperty("budget_cost_reason");
        expect.soft(probe.members.find(m => m.member_id === id)?.budget, `${id}: health must preserve all known blockers`)
          .toMatchObject({ exhausted: expect.arrayContaining(gate.budget_exhausted) });
      }
    } finally {
      // Drain startup imports even if the wait for a startup call failed, so a
      // late continuation cannot add listeners or open the handle after cleanup.
      await vi.dynamicImportSettled();
      for (const [i, [target, event]] of listeners.entries()) {
        for (const listener of target.rawListeners(event)) {
          if (!original[i]!.includes(listener)) target.removeListener(event, listener as () => void);
        }
      }
      argv.mockRestore();
      connect.mockRestore();
      vi.doUnmock("../src/tools/context.js");
      vi.doUnmock("../src/runtime-control.js");
      vi.unstubAllEnvs();
      try {
        await board.close();
      } finally {
        try {
          const handle = await start.mock.results[0]?.value;
          await handle?.close();
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      }
    }
  });
});

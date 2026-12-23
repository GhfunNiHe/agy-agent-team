/**
 * v0.6.3 P2-10 — authoritative instance routing for runtime control tools.
 *
 * Callers must never treat "a runtime is connected" as proof that its board and
 * members are addressable: every call is bound to the one live MCP process whose
 * instance identity (workspace, board state directory, board and member generation)
 * matches. Ambiguous or stale targets fail closed instead of falling back to the
 * newest process.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { updateBoardActivity } from "../src/activity.js";
import { EXTERNAL_MODEL_PROVIDER_ID } from "../src/external/model-factory.js";
import { ExternalRuntime, type MemberSnapshot } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import { applyLiveMemberCapabilities } from "../src/tools/ui-tools.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiControls } from "../src/tools/ui-controls.js";
import {
  forwardRuntimeControlTool,
  probeRuntimeBoardMembers,
  probeRuntimeCapabilities,
  startRuntimeControlServer,
  type RuntimeControlDescribeQuery,
  type RuntimeControlServerHandle,
} from "../src/runtime-control.js";
import { TeamError } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface DescribedInstance {
  readonly handle: RuntimeControlServerHandle;
  readonly calls: Array<{ name: string; args: Record<string, unknown> }>;
  readonly queries: RuntimeControlDescribeQuery[];
}

/** Starts a control server that reports exactly one board member, like the real MCP. */
async function startInstance(options: {
  readonly home: string;
  readonly label: string;
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly boardId?: string;
  readonly memberId: string;
}): Promise<DescribedInstance> {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const queries: RuntimeControlDescribeQuery[] = [];
  const boardId = options.boardId ?? "default";
  const handle = await startRuntimeControlServer({
    version: "0.6.3",
    workspaceRoot: options.workspaceRoot,
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    home: options.home,
    describe: (query) => {
      queries.push(query);
      // Mirrors index.ts: another state directory is a different board journal.
      if (query.boardId !== boardId) return undefined;
      if (query.stateDir !== undefined && query.stateDir !== options.stateDir) return undefined;
      return {
        board_id: boardId,
        workspace_root: options.workspaceRoot,
        members: [{ member_id: options.memberId, status: "idle", created_at: 1_700_000_000_000 }],
      };
    },
    handler: async (name, args) => {
      calls.push({ name, args });
      return { served_by: options.label, member_id: args.member_id ?? null };
    },
  });
  return { handle, calls, queries };
}

async function expectRuntimeUnavailable(
  promise: Promise<unknown>,
  expected: { reason?: string; connected: boolean },
): Promise<void> {
  try {
    await promise;
    throw new Error("forwarded call should have failed");
  } catch (error) {
    expect(error).toBeInstanceOf(TeamError);
    const team = error as TeamError;
    expect(team.code).toBe("TEAM_RUNTIME_UNAVAILABLE");
    const details = team.details as Record<string, unknown>;
    expect(details.runtime_connected).toBe(expected.connected);
    if (expected.reason !== undefined) expect(details.reason).toBe(expected.reason);
  }
}

describe("v0.6.3 — runtime control instance routing (P2-10)", () => {
  it("keeps the unique member operable with an empty reader, but rejects duplicate owners and stale generations", async () => {
    const home = makeTempDir("v063-shared-home-");
    const workspaceRoot = makeTempDir("v063-shared-ws-");
    const location = { workspaceRoot, boardId: "same", stateDir: ".agent-team" };
    const board = { workspace_root: workspaceRoot, board_id: location.boardId };
    const created = 1_700_000_000_000;
    const at = new Date(created).toISOString();
    await updateBoardActivity(location, doc => {
      for (const id of ["owner", "peer", "stale"]) {
        doc.members.push({ kind: "external", role: "worker", member_id: `ext:${id}`, label: id,
          state: "idle", created_at: at, state_at: at, updated_at: at, logs: [] });
      }
    });
    const owner = await startInstance({ ...location, home, label: "author", memberId: "ext:owner" });
    const reported: Array<{ member_id: string; created_at: number; status: string }> = [];
    const other = await startRuntimeControlServer({
      version: "0.6.3", workspaceRoot, stateDir: location.stateDir, home,
      describe: () => ({ ...board, members: reported }),
      handler: async () => ({ served_by: "other" }),
    });
    const probe = async () => {
      const view = await probeRuntimeBoardMembers({ ...location, home });
      expect(view.connected).toBe(true);
      return (id: string) => view.members.filter(row => row.member_id === `ext:${id}`).map(row => row.created_at);
    };
    const action = () => forwardRuntimeControlTool("team_ui_member_action", { ...board, member_id: "ext:owner",
      action: "kill", expected_created_at: created }, { ...location, home, memberId: "ext:owner" });
    try {
      expect((await probe())("owner")).toEqual([created]);
      expect(owner.queries).toHaveLength(1); // one health query per process, not one per row
      expect(await action()).toMatchObject({ served_by: "author" });
      expect(await probeRuntimeCapabilities({ ...location, home })).toMatchObject({ available: false, reason: "ambiguous" });
      reported.push({ member_id: "ext:peer", status: "idle", created_at: created },
        { member_id: "ext:stale", status: "idle", created_at: created + 1 });
      const split = await probe();
      expect(split("owner")).toEqual([created]);
      expect(split("peer")).toEqual([created]);
      expect(split("stale")).toEqual([created + 1]);
      for (const generation of [created + 1, created]) {
        reported[2] = { member_id: "ext:owner", status: "idle", created_at: generation };
        const duplicate = await probe();
        expect(duplicate("owner")).toHaveLength(2);
        expect(duplicate("peer")).toEqual([created]);
        await expectRuntimeUnavailable(action(), { connected: true, reason: "ambiguous" });
      }
      expect(owner.calls).toHaveLength(1);
    } finally {
      await other.close();
      await owner.handle.close();
    }
  });

  it("binds a control call to the instance that owns the board state directory", async () => {
    const home = makeTempDir("v063-route-home-");
    const ws = makeTempDir("v063-route-ws-");
    const first = await startInstance({ home, label: "a", workspaceRoot: ws, stateDir: ".agent-team-a", memberId: "ext:shared" });
    const second = await startInstance({ home, label: "b", workspaceRoot: ws, stateDir: ".agent-team-b", memberId: "ext:shared" });
    try {
      // Two live instances hold the same board and the same member name; without the
      // state directory this is genuinely ambiguous, not "pick the newest".
      const ambiguous = await probeRuntimeCapabilities({ workspaceRoot: ws, boardId: "default", home });
      expect(ambiguous.connected).toBe(true);
      expect(ambiguous.available).toBe(false);
      expect(ambiguous.reason).toBe("ambiguous");
      expect(ambiguous.instances).toBe(2);

      const exact = await probeRuntimeCapabilities({ workspaceRoot: ws, boardId: "default", stateDir: ".agent-team-a", home });
      expect(exact.available).toBe(true);
      expect(exact.instanceId).toBe(first.handle.instanceId);
      expect(exact.board?.members.map((member) => member.member_id)).toEqual(["ext:shared"]);
      // The health probe carries the identity it needs; the non-owner cannot answer.
      expect(second.queries.some((query) => query.stateDir === ".agent-team-a")).toBe(true);

      const forwarded = await forwardRuntimeControlTool(
        "team_ui_member_action",
        { workspace_root: ws, board_id: "default", member_id: "ext:shared", action: "continue" },
        { workspaceRoot: ws, boardId: "default", stateDir: ".agent-team-a", home },
      );
      expect(forwarded).toEqual({ served_by: "a", member_id: "ext:shared" });
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(0);

      await expectRuntimeUnavailable(
        forwardRuntimeControlTool(
          "team_ui_member_action",
          { workspace_root: ws, board_id: "default", member_id: "ext:shared", action: "continue" },
          { workspaceRoot: ws, boardId: "default", stateDir: ".agent-team-missing", home },
        ),
        { reason: "no_match", connected: true },
      );
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(0);
    } finally {
      await first.handle.close();
      await second.handle.close();
    }
  });

  it("keeps two workspaces apart instead of collapsing to the latest process", async () => {
    const home = makeTempDir("v063-ws-home-");
    const left = makeTempDir("v063-ws-left-");
    const right = makeTempDir("v063-ws-right-");
    const leftInstance = await startInstance({ home, label: "left", workspaceRoot: left, memberId: "ext:same" });
    const rightInstance = await startInstance({ home, label: "right", workspaceRoot: right, memberId: "ext:same" });
    try {
      const ambiguous = await probeRuntimeCapabilities({ boardId: "default", home });
      expect(ambiguous.available).toBe(false);
      expect(ambiguous.reason).toBe("ambiguous");

      const chosen = await probeRuntimeCapabilities({ workspaceRoot: right, boardId: "default", home });
      expect(chosen.available).toBe(true);
      expect(chosen.instanceId).toBe(rightInstance.handle.instanceId);

      const forwarded = await forwardRuntimeControlTool(
        "team_ui_member_action",
        { workspace_root: right, board_id: "default", member_id: "ext:same", action: "kill" },
        { workspaceRoot: right, boardId: "default", home },
      );
      expect(forwarded).toEqual({ served_by: "right", member_id: "ext:same" });
      expect(rightInstance.calls).toHaveLength(1);
      expect(leftInstance.calls).toHaveLength(0);
    } finally {
      await leftInstance.handle.close();
      await rightInstance.handle.close();
    }
  });

  it("fails closed after the owning instance stops instead of rerouting to a sibling", async () => {
    const home = makeTempDir("v063-stop-home-");
    const ws = makeTempDir("v063-stop-ws-");
    const owner = await startInstance({ home, label: "owner", workspaceRoot: ws, stateDir: ".agent-team-owner", memberId: "ext:worker" });
    const sibling = await startInstance({ home, label: "sibling", workspaceRoot: ws, stateDir: ".agent-team-sibling", memberId: "ext:other" });
    try {
      await owner.handle.close();
      const stale = await probeRuntimeCapabilities({ workspaceRoot: ws, boardId: "default", stateDir: ".agent-team-owner", home });
      expect(stale.connected).toBe(true);
      expect(stale.available).toBe(false);
      expect(stale.reason).toBe("no_match");

      await expectRuntimeUnavailable(
        forwardRuntimeControlTool(
          "team_ui_member_action",
          { workspace_root: ws, board_id: "default", member_id: "ext:worker", action: "continue" },
          { workspaceRoot: ws, boardId: "default", stateDir: ".agent-team-owner", home },
        ),
        { reason: "no_match", connected: true },
      );
      expect(sibling.calls).toHaveLength(0);

      await sibling.handle.close();
      const offline = await probeRuntimeCapabilities({ workspaceRoot: ws, boardId: "default", home });
      expect(offline.connected).toBe(false);
      expect(offline.reason).toBe("offline");
    } finally {
      await owner.handle.close();
      await sibling.handle.close();
    }
  });
});

/**
 * A2 P0-4 (R11): history is a record, never an authorization.
 *
 * A node known only from the activity history (old avatar, static member entry,
 * an offline run) must not advertise continue/kill/message, and a same-name
 * instance of another generation must not receive the control call.
 */
describe("A2 P0-4 R11 legacy history & generation guards", () => {
  it("keeps a historical node inert and refuses a same-name generation it cannot address", async () => {
    const home = makeTempDir("v063-legacy-home-");
    const workspaceRoot = makeTempDir("v063-legacy-ws-");
    const location = { workspaceRoot, boardId: "legacy", stateDir: ".agent-team" };
    const board = { workspace_root: workspaceRoot, board_id: location.boardId };
    // Only persisted activity survives: the process that wrote it is long gone.
    const historical = 1_700_000_005_000;
    const at = new Date(historical).toISOString();
    await updateBoardActivity(location, doc => {
      doc.members.push(
        { kind: "external", role: "worker", member_id: "ext:legacy", label: "legacy", state: "idle",
          created_at: at, state_at: at, updated_at: at, logs: [] },
        { kind: "external", role: "worker", member_id: "ext:offline", label: "offline", state: "error",
          created_at: at, state_at: at, updated_at: at, logs: [] },
      );
    });

    const boardReader = new TaskBoard(location);
    const action = (id: string) => forwardRuntimeControlTool("team_ui_member_action", { ...board, member_id: id, action: "continue" },
      { ...location, home, memberId: id });
    const inert = await buildUiSnapshot(boardReader).finally(() => boardReader.close());
    for (const id of ["ext:legacy", "ext:offline"]) {
      const row = inert.nodes.find(node => node.id === id);
      expect(row).toMatchObject({ can_kill: false, can_message: false });
      expect(row?.can_continue).not.toBe(true);
    }
    await expectRuntimeUnavailable(action("ext:legacy"), { connected: false });

    // The same display name is alive again, but in another generation (created_at differs).
    const live = await startInstance({
      home, label: "legacy-owner", workspaceRoot,
      stateDir: location.stateDir, boardId: location.boardId, memberId: "ext:legacy",
    });
    try {
      const health = await probeRuntimeBoardMembers({ ...location, home });
      const historyNode = inert.nodes.find(node => node.id === "ext:legacy");
      const candidate = health.members.find(member => member.member_id === "ext:legacy");
      if (!historyNode || !candidate) throw new Error("missing generation fixture");
      expect(applyLiveMemberCapabilities(historyNode, candidate)).toBe(false);
      expect(historyNode).toMatchObject({ can_kill: false, can_message: false });
      expect(historyNode.can_continue).not.toBe(true);
      // The historical generation is rejected by the REAL ExternalRuntime.assertMemberGeneration
      // via registerUiControls even when a live member shares the exact same display name.
      const taskBoard = new TaskBoard({ workspaceRoot, boardId: location.boardId, stateDir: location.stateDir });
      mkdirSync(join(workspaceRoot, ".agent-team"), { recursive: true });
      writeFileSync(join(workspaceRoot, ".agent-team", "models.json"), JSON.stringify({
        models: {
          worker: {
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            modelId: "legacy-model",
            allowedTools: ["read_file"],
          },
        },
      }));
      const silentStream: StreamFn = (model) => {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: model.api,
          provider: EXTERNAL_MODEL_PROVIDER_ID,
          model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        queueMicrotask(() => {
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      };
      const realRuntime = new ExternalRuntime({ policyText: "You are an authorized workspace teammate.", env: {} });
      try {
        await realRuntime.spawn(taskBoard, {
          name: "legacy",
          modelAlias: "worker",
          rolePrompt: "You inspect files.",
          initialMessage: "Check status.",
          readOnly: true,
          allowedTools: ["read_file"],
          streamFn: silentStream,
        });
        const liveSnap = await realRuntime.status(taskBoard, "ext:legacy") as MemberSnapshot;
        const liveCreatedAt = liveSnap.created_at;
        expect(liveCreatedAt).not.toBe(historical);

        const controls = registerUiControls({
          assertActive: () => undefined,
          boardFor: async () => taskBoard,
          externalRuntime: async () => realRuntime,
          verifyRedactorFor: async () => (text: string) => text,
          currentRuntime: Promise.resolve(realRuntime),
        } as unknown as ToolContext, () => taskBoard);

        // Stale generation must fail closed with TEAM_CONFLICT and leave the live member untouched.
        await expect(controls.handleRuntimeControlTool("team_ui_member_action", {
          ...board,
          member_id: "ext:legacy",
          action: "kill",
          expected_created_at: historical,
        }, new AbortController().signal)).rejects.toMatchObject({
          code: "TEAM_CONFLICT",
        });
        const stillAlive = await realRuntime.status(taskBoard, "ext:legacy") as MemberSnapshot;
        expect(stillAlive.status).not.toBe("killed");

        // Positive control: the exact current generation is accepted.
        await controls.handleRuntimeControlTool("team_ui_member_action", {
          ...board,
          member_id: "ext:legacy",
          action: "kill",
          expected_created_at: liveCreatedAt,
        }, new AbortController().signal);
        const killed = await realRuntime.status(taskBoard, "ext:legacy") as MemberSnapshot;
        expect(killed.status).toBe("killed");
      } finally {
        await realRuntime.close();
        await taskBoard.close();
      }
      // A node with no live instance at all has no address either.
      await expectRuntimeUnavailable(
        action("ext:ghost"),
        { connected: true },
      );
      expect(live.calls).toHaveLength(0);
    } finally {
      await live.handle.close();
    }
  }, 30_000);
});

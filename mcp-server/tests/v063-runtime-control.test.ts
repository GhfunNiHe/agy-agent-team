/**
 * v0.6.3 P2-10 — authoritative instance routing for runtime control tools.
 *
 * The Sidecar must never treat "a runtime is connected" as proof that its board and
 * members are addressable: every call is bound to the one live MCP process whose
 * instance identity (workspace, board state directory, board and member generation)
 * matches. Ambiguous or stale targets fail closed instead of falling back to the
 * newest process.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { updateBoardActivity } from "../src/activity.js";
import { EXTERNAL_MODEL_PROVIDER_ID } from "../src/external/model-factory.js";
import { ExternalRuntime, type MemberSnapshot } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiControls } from "../src/tools/ui-controls.js";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge.js";
import {
  forwardRuntimeControlTool,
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
    const bridge = createSidecarWebBridge({ home, stateDir: location.stateDir, env: {} });
    const reported: Array<{ member_id: string; created_at: number; status: string }> = [];
    const other = await startRuntimeControlServer({
      version: "0.6.3", workspaceRoot, stateDir: location.stateDir, home,
      describe: () => ({ ...board, members: reported }),
      handler: async () => ({ served_by: "other" }),
    });
    const snapshot = async () => {
      const view = await bridge.handleTool("team_ui_get_snapshot", board);
      expect(view.runtime_connected).toBe(true);
      const rows = view.nodes as Array<{ id: string; can_kill: boolean }>;
      return (id: string) => rows.find(row => row.id === `ext:${id}`)?.can_kill;
    };
    const action = () => bridge.handleTool("team_ui_member_action", { ...board, member_id: "ext:owner",
      action: "kill", expected_created_at: created });
    try {
      expect((await snapshot())("owner")).toBe(true);
      expect(owner.queries).toHaveLength(1); // one health query per process, not one per row
      expect(await action()).toMatchObject({ served_by: "author" });
      expect(await probeRuntimeCapabilities({ ...location, home })).toMatchObject({ available: false, reason: "ambiguous" });
      reported.push({ member_id: "ext:peer", status: "idle", created_at: created },
        { member_id: "ext:stale", status: "idle", created_at: created + 1 });
      const split = await snapshot();
      expect(split("owner")).toBe(true);
      expect(split("peer")).toBe(true);
      expect(split("stale")).toBe(false);
      for (const generation of [created + 1, created]) {
        reported[2] = { member_id: "ext:owner", status: "idle", created_at: generation };
        const duplicate = await snapshot();
        expect(duplicate("owner")).toBe(false);
        expect(duplicate("peer")).toBe(true);
        await expectRuntimeUnavailable(action(), { connected: true, reason: "ambiguous" });
      }
      expect(owner.calls).toHaveLength(1);
    } finally {
      await bridge.close();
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

describe("v0.6.3 — Sidecar production wiring", () => {
  it("reads the board state directory the host injects into the Sidecar entry", async () => {
    const entry = await import(pathToFileURL(resolve(__dirname, "../../sidecars/team-wake/index.mjs")).href) as {
      parseSidecarStateDir?: (value: unknown) => string | undefined;
    };
    expect(typeof entry.parseSidecarStateDir).toBe("function");
    expect(entry.parseSidecarStateDir?.(".agent-team-canary")).toBe(".agent-team-canary");
    expect(entry.parseSidecarStateDir?.("   ")).toBeUndefined();
    expect(entry.parseSidecarStateDir?.(undefined)).toBeUndefined();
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

    type Rows = Array<{ id: string; can_continue?: boolean; can_kill?: boolean; can_message?: boolean }>;
    const nodeOf = (view: Record<string, unknown>, id: string): Rows[number] | undefined =>
      (view.nodes as Rows).find(row => row.id === id);

    const inert = createSidecarWebBridge({ home, stateDir: location.stateDir, env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      const view = await inert.handleTool("team_ui_get_snapshot", board);
      expect(view.runtime_connected).toBe(false);
      for (const id of ["ext:legacy", "ext:offline"]) {
        expect(nodeOf(view, id)).toMatchObject({ can_continue: false, can_kill: false, can_message: false });
      }
      await expectRuntimeUnavailable(
        inert.handleTool("team_ui_member_action", { ...board, member_id: "ext:legacy", action: "continue" }),
        { connected: false },
      );
    } finally {
      await inert.close();
    }

    // The same display name is alive again, but in another generation (created_at differs).
    const live = await startInstance({
      home, label: "legacy-owner", workspaceRoot,
      stateDir: location.stateDir, boardId: location.boardId, memberId: "ext:legacy",
    });
    const bridge = createSidecarWebBridge({ home, stateDir: location.stateDir, env: {} });
    try {
      const view = await bridge.handleTool("team_ui_get_snapshot", board);
      expect(view.runtime_connected).toBe(true);
      expect(nodeOf(view, "ext:legacy")).toMatchObject({
        can_continue: false, can_kill: false, can_message: false,
      });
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
        bridge.handleTool("team_ui_member_action", { ...board, member_id: "ext:ghost", action: "continue" }),
        { connected: true },
      );
      expect(live.calls).toHaveLength(0);
    } finally {
      await bridge.close();
      await live.handle.close();
    }
  }, 30_000);
});

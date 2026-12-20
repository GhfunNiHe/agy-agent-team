import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runTeamDoctor } from "../src/doctor.js";
import { getProviderPresets } from "../src/external/provider-presets.js";
import { listWebConfig } from "../src/external/web-config.js";
import { forwardRuntimeControlTool, probeRuntimeCapabilities, startRuntimeControlServer } from "../src/runtime-control.js";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge.js";
import { TaskBoard } from "../src/task-board.js";
import { errorEnvelope, toolResult } from "../src/tools/shared.js";
import { TeamError } from "../src/types.js";
import { getAvatarPack, getAvatarSettings } from "../src/ui/avatar-settings.js";
import { fallbackLabel, generatedAvatarLabelI18n } from "../src/ui/avatars.js";
import { AVATAR_PACK_LIMITS } from "../src/ui/contract.js";
import { topologySubtitle, topologySubtitleView } from "../src/ui/display-helpers.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import { getScopedTaskDiff } from "../src/ui/task-diff.js";
import { checkWorktreeMergeConflicts, mergeWorktreeIntoWorkspace } from "../src/worktree-merge.js";

const roots: string[] = [];
const boards: TaskBoard[] = [];

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "i18n-p2-backend-"));
  roots.push(root);
  return root;
}

function taskBoard(root: string): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId: "i18n" });
  boards.push(board);
  return board;
}

afterEach(async () => {
  for (const board of boards.splice(0)) await board.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Phase 2A backend localization contract", () => {
  it("preserves Chinese topology subtitles while describing only the generated text", () => {
    const node = { kind: "external" } as const;
    const task = { subject: "原始任务名称" };
    expect(topologySubtitle(node, task)).toBe("外部 · 原始任务名称");
    expect(topologySubtitleView(node, task)).toEqual({
      subtitle: "外部 · 原始任务名称",
      subtitle_i18n: { key: "backend.topology.external", params: { subject: task.subject } },
    });
    expect(topologySubtitleView({ kind: "lead" }, task)).toEqual({ subtitle: task.subject });
  });

  it("keeps the task-diff fallback and provides deterministic timeline labels", async () => {
    const board = taskBoard(workspace());
    const task = await board.createTask({ subject: "原始任务", description: "Not a timeline label", caller: "lead" });
    expect(await getScopedTaskDiff(board, { taskId: task.id })).toMatchObject({
      task_id: task.id, scoped: false, skipped_unscoped: true,
      message: "未声明 write_scopes，已跳过自动归因",
      message_i18n: { key: "backend.taskDiff.unscoped" },
    });
    await board.updateTask({
      taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "worker", callerRole: "member",
    });
    const snapshot = await buildUiSnapshot(board, {});
    expect(snapshot.events).toContainEqual(expect.objectContaining({
      kind: "claim", task_id: task.id, label: `Task ${task.id} · claimed task`,
      label_i18n: { key: "backend.snapshot.timeline.task.claim", params: { taskId: task.id } },
    }));
    expect((await buildUiSnapshot(board, {})).events).toEqual(snapshot.events);

    // If the legacy label is redacted, don't reconstruct it via an interpolation param.
    const redactedSnapshot = await buildUiSnapshot(board, { BOCHA_API_KEY: task.id });
    const redactedClaim = redactedSnapshot.events.find((event) => event.kind === "claim");
    expect(redactedClaim?.label).toBe("Task [redacted] · claimed task");
    expect(redactedClaim).not.toHaveProperty("label_i18n");
  });

  it("keeps default provider names and classes; localizes only bundled Web names", () => {
    expect(getProviderPresets().find((row) => row.id === "ollama")).toMatchObject({
      displayName: "Ollama (本地)", displayName_i18n: { key: "backend.providerPreset.displayName.ollama" },
      category_i18n: { key: "backend.providerPreset.category.local" },
    });
    const root = workspace();
    const configDir = join(root, ".agent-team");
    mkdirSync(configDir);
    writeFileSync(join(configDir, "web-tools.json"), JSON.stringify({
      search: [{ kind: "search", id: "custom", displayName: "我的搜索", endpoint: "https://search.example.invalid/", method: "GET", authType: "none", resultsPath: "results" }],
    }));
    const settings = listWebConfig({ workspaceRoot: root, home: workspace(), env: {} }, "workspace");
    expect(settings.search.find((row) => row.id === "bocha")).toMatchObject({
      displayName: "博查 AI 搜索 (Bocha)", displayName_i18n: { key: "backend.webConfig.displayName.bocha" },
    });
    const custom = settings.search.find((row) => row.id === "custom");
    expect(custom?.displayName).toBe("我的搜索");
    expect(custom).not.toHaveProperty("displayName_i18n");
  });

  it.each([
    ["chibi-doll", "Q 版模型娘（默认）", "GPT 娘"],
    ["community-vendor-logos", "原厂商 Logo（社区测试包）", "OpenAI"],
  ])("adds descriptors to built-in pack %s and its slots without replacing legacy labels", async (id, name, label) => {
    const root = workspace();
    const settings = await getAvatarSettings(root);
    expect(settings.packs.find((pack) => pack.scope === "builtin" && pack.id === id)).toMatchObject({
      name, name_i18n: { key: `backend.avatarPack.${id}.name` },
    });
    const manifest = JSON.parse(readFileSync(new URL(`../src/assets/avatar-packs/${id}/pack.json`, import.meta.url), "utf8")) as {
      avatars: Record<string, { label: string }>;
    };
    const labels = new Map<string, string>();
    let pageCursor: number | undefined = 0;
    do {
      const page = await getAvatarPack(root, id, "builtin", pageCursor);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(AVATAR_PACK_LIMITS.resultBytes);
      expect(Object.keys(page.avatar_label_i18n ?? {}).every((slot) => Object.hasOwn(page.avatars, slot))).toBe(true);
      for (const [slot, entry] of Object.entries(page.avatars)) {
        expect(page.avatar_label_i18n?.[slot]).toEqual({ key: `backend.avatarSlot.${id}.${slot}` });
        labels.set(slot, entry.label);
      }
      if (page.nextCursor !== undefined) expect(page.nextCursor).toBeGreaterThan(pageCursor);
      pageCursor = page.nextCursor;
    } while (pageCursor !== undefined);
    expect(labels).toEqual(new Map(Object.entries(manifest.avatars).map(([slot, entry]) => [slot, entry.label])));
    expect(labels.get("openai")).toBe(label);
  });

  it("does not attach builtin pack or slot keys to a legacy workspace override", async () => {
    const root = workspace();
    const packDir = join(root, ".agent-team", "avatar-packs", "chibi-doll");
    mkdirSync(packDir, { recursive: true });
    copyFileSync(new URL("../src/assets/avatar-packs/chibi-doll/openai.png", import.meta.url), join(packDir, "openai.png"));
    writeFileSync(join(packDir, "pack.json"), JSON.stringify({
      schemaVersion: 2, id: "chibi-doll", name: "本地头像包", avatars: { openai: { label: "自定义头像", src: "openai.png" } },
    }));
    expect((await getAvatarSettings(root)).packs.find((pack) => pack.scope === "workspace")).toEqual({
      id: "chibi-doll", name: "本地头像包", scope: "workspace",
    });
    const page = await getAvatarPack(root, "chibi-doll", "workspace");
    expect(page.avatars.openai?.label).toBe("自定义头像");
    expect(page).not.toHaveProperty("avatar_label_i18n");
    expect(generatedAvatarLabelI18n("openai", fallbackLabel("openai"))).toEqual({ key: "backend.avatarSlot.generated.openai" });
    expect(generatedAvatarLabelI18n("openai", "自定义头像")).toBeUndefined();
  });

  it("keeps worktree messages and error codes unchanged", async () => {
    const root = workspace();
    const paths = { workspaceRoot: root, worktreePath: join(root, "missing") };
    expect(await checkWorktreeMergeConflicts(paths)).toMatchObject({
      ok: false, available: false, can_merge: false,
      message: "主工作区或 worktree 目录不存在。", message_i18n: { key: "backend.worktree.missingDirectory" },
    });
    await expect(mergeWorktreeIntoWorkspace({ ...paths, confirmed: false, strategy: "squash" })).rejects.toMatchObject({
      code: "TEAM_INVALID_ARGUMENT", message: "Merging a worktree requires explicit confirmed: true.",
      details: { message_i18n: { key: "backend.worktree.confirmationRequired" } },
    });
  });

  it("preserves localized error descriptors and structured details across runtime control", async () => {
    const root = workspace();
    const home = workspace();
    const paths = { workspaceRoot: root, worktreePath: join(root, "missing") };
    const code = "TEAM_INVALID_ARGUMENT";
    const message = "Merging a worktree requires explicit confirmed: true.";
    const message_i18n = { key: "backend.worktree.confirmationRequired" };
    const details = { confirmation: "invalid", message_i18n };
    const server = await startRuntimeControlServer({
      version: "1.1.0", workspaceRoot: root, home,
      handler: async () => {
        throw new TeamError(code, message, details);
      },
    });
    try {
      const result = await mergeWorktreeIntoWorkspace({ ...paths, confirmed: false, strategy: "squash" }).catch((error: unknown) =>
        toolResult(errorEnvelope(error), true));
      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: { code, message, details: { message_i18n } } }) }],
      });
      const forwarded = await forwardRuntimeControlTool("team_ui_worktree_merge", {}, { home }).catch((error: unknown) => error);
      expect(forwarded).toBeInstanceOf(TeamError);
      expect(forwarded).toMatchObject({ code, message });
      expect(forwarded).toHaveProperty("details", details);
    } finally {
      await server.close();
    }
  });

  it("describes doctor summaries, offline runtime reasons, and sidecar errors additively", async () => {
    const home = workspace();
    const root = workspace();
    const options = { home, workspaceRoot: root, env: {}, inMcpProcess: true, runningVersion: "1.1.0" };
    const legacy = await runTeamDoctor(options);
    expect(legacy.checks.every((check) => !Object.keys(check).some((key) => key.includes("_i18n")))).toBe(true);
    const report = await runTeamDoctor({ ...options, includeI18n: true });
    expect(report.checks.find((check) => check.id === "network_proxy")).toMatchObject({
      title: "网络、代理与模型路由", title_i18n: { key: "backend.doctor.title.network" },
      summary: expect.stringContaining("代理/Fake-IP=开启"),
      summary_i18n: { key: "backend.doctor.summary.proxyEnabled", params: expect.objectContaining({ models: 0 }) },
    });
    expect(await probeRuntimeCapabilities({ home })).toMatchObject({
      connected: false, available: false, reason: "offline", reason_i18n: { key: "backend.runtimeControl.reason.offline" },
    });
    await expect(forwardRuntimeControlTool("team_ui_worktree_check", {}, { home })).rejects.toMatchObject({
      code: "TEAM_RUNTIME_UNAVAILABLE", message: "当前无活跃 MCP 运行时，可发给 Lead 重新拉起。",
      details: { runtime_connected: false, message_i18n: { key: "backend.runtimeControl.reason.offline" } },
    });
    const bridge = createSidecarWebBridge({ home, env: {} });
    try {
      expect(await bridge.handleTool("team_ui_doctor", {})).toMatchObject({
        checks: expect.arrayContaining([expect.objectContaining({
          id: "version_consistency", title: "插件版本一致性", title_i18n: { key: "backend.doctor.title.version" },
        })]),
      });
      await expect(bridge.handleTool("team_ui_doctor_fix", {})).rejects.toMatchObject({
        code: "TEAM_INVALID_ARGUMENT", message: "action must be a non-empty string",
        details: { field: "action", message_i18n: { key: "backend.sidecar.error.missingString", params: { field: "action" } } },
      });
    } finally {
      await bridge.close();
    }
  });
});

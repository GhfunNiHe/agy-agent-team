import { ZH_CN } from "../ui/i18n/locales/zh-CN.js";
/**
 * Antigravity Agent Team v0.5.1 — UX Architecture Upgrade Acceptance Tests (M0–M5).
 */
import fs from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import type { UiNode, UiSnapshot, UiTask } from "../src/ui/contract.js";
import {
  collectAttentionItems,
  collectDismissSignatures,
  extractNodeErrorSummary,
  extractTurnBadge,
  resolveCrewCompact,
} from "../ui/attention.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const UI_DIR = path.join(REPO_ROOT, "mcp-server", "ui");
const TASK_BOARD_HTML = fs.readFileSync(path.join(UI_DIR, "task-board.html"), "utf8");
const LIQUID_GLASS_CSS_PATH = path.join(UI_DIR, "liquid-glass.css");
const LIQUID_GLASS_CSS = fs.readFileSync(LIQUID_GLASS_CSS_PATH, "utf8");
const CHROME_TS = fs.readFileSync(path.join(UI_DIR, "chrome-view.ts"), "utf8");
const MEMBER_TS = fs.readFileSync(path.join(UI_DIR, "member-view.ts"), "utf8");
const ACTIVITY_TS = fs.readFileSync(path.join(UI_DIR, "activity-view.ts"), "utf8");
const BOARD_VIEW_TS = fs.readFileSync(path.join(UI_DIR, "board-view.ts"), "utf8");
const SKILL_MD_PATH = path.join(REPO_ROOT, "skills", "agent-team", "SKILL.md");

function makeNode(overrides: Partial<UiNode> = {}): UiNode {
  return {
    id: "m-1",
    label: "Architect",
    role: "external",
    kind: "external",
    state: "idle",
    avatar_key: "default",
    task_ids: [],
    logs: [],
    ...overrides,
  } as UiNode;
}

function makeTask(overrides: Partial<UiTask> = {}): UiTask {
  return {
    id: "t-1",
    subject: "Implement M3 banner",
    status: "pending",
    write_scopes: [],
    depends_on: [],
    ...overrides,
  } as UiTask;
}

function makeSnapshot(overrides: Partial<UiSnapshot> = {}): UiSnapshot {
  return {
    board_id: "b-1",
    title: "v0.5.1 UX Upgrade",
    status: "active",
    nodes: [],
    tasks: [],
    edges: [],
    activity: [],
    summary: { total: 0, pending: 0, in_progress: 0, completed: 0, blocked: 0 },
    ...overrides,
  } as unknown as UiSnapshot;
}

describe("v0.5.1 M0 — Liquid Glass CSS budget, tokens & security red lines", () => {
  it("keeps liquid-glass.css within the 35 KB budget and preserves 4x accessibility fallbacks", () => {
    const bytes = fs.statSync(LIQUID_GLASS_CSS_PATH).size;
    expect(bytes).toBeLessThanOrEqual(35 * 1024);

    for (const token of [
      "--lg-r-pill",
      "--lg-r-ctrl",
      "--lg-r-card",
      "--lg-r-panel",
      "--ctrl-h-xs",
      "--ctrl-h-sm",
      "--ctrl-h-md",
      "--ctrl-h-lg",
      "--lg-h-sm",
      "--lg-h-md",
      "--lg-h-lg",
    ]) {
      expect(LIQUID_GLASS_CSS).toContain(token);
    }

    expect(LIQUID_GLASS_CSS).toContain("prefers-reduced-transparency");
    expect(LIQUID_GLASS_CSS).toContain("prefers-reduced-motion");
    expect(LIQUID_GLASS_CSS).toContain("prefers-contrast: more");
    expect(LIQUID_GLASS_CSS).toContain("forced-colors: active");
  });

  it("rejects unsafe HTML and code evaluation in UI sources and keeps SKILL.md under 10 KB", () => {
    const sources = fs.readdirSync(UI_DIR).filter((name) => /\.(?:ts|html)$/u.test(name));
    expect(sources.length).toBeGreaterThan(0);
    for (const file of sources) {
      const content = fs.readFileSync(path.join(UI_DIR, file), "utf8");
      expect(content, file).not.toMatch(/\.(?:innerHTML|outerHTML)\b|\beval\s*\(|\bnew\s+Function\b/u);
    }

    const skillBytes = fs.statSync(SKILL_MD_PATH).size;
    expect(skillBytes).toBeLessThan(10 * 1024);
  });
});

describe("v0.5.1 M1 — Settings 4-tab layout", () => {
  it("exposes exactly 4 semantic Settings tabs and unified appearance controls in task-board.html", () => {
    const tabs = Array.from(TASK_BOARD_HTML.matchAll(/data-tab="([^"]+)"/gu), match => match[1]);
    expect(tabs).toEqual(["appearance", "models", "orchestration", "diagnostics"]);
    for (const tab of tabs) {
      expect(TASK_BOARD_HTML).toContain(`data-tab="${tab}"`);
      expect(TASK_BOARD_HTML).toContain(`id="settings-${tab}"`);
    }
    for (const id of [
      "appearance-liquid-glass",
      "appearance-solid-minimal",
      "theme-mode-switch",
      "crew-compact-mode",
      "settings-avatars",
    ]) {
      expect(TASK_BOARD_HTML).toContain(`id="${id}"`);
    }
  });
});

describe("v0.5.1 M2 — Information consolidation (unified activity & stats popover)", () => {
  it("removes redundant board-tabs, member-activity, and board-summary-bar and adds stats popover & activity filter", () => {
    expect(TASK_BOARD_HTML).not.toContain('id="board-tabs"');
    expect(TASK_BOARD_HTML).not.toContain('id="member-activity"');
    expect(TASK_BOARD_HTML).not.toContain('id="board-summary-bar"');

    expect(TASK_BOARD_HTML).toContain('id="stats-trigger"');
    expect(TASK_BOARD_HTML).toContain('id="stats-popover"');
    expect(ACTIVITY_TS).toContain("activity-member-filters");
    expect(ACTIVITY_TS).toContain("activity-member-chip");
  });
});

describe("v0.5.1 M3 — Needs Attention banner aggregation & priority ordering", () => {
  it("returns empty when snapshot is null or has no actionable interrupts", () => {
    expect(collectAttentionItems(null)).toEqual([]);
    const clean = makeSnapshot({
      plan: { revision: 1, status: "approved", task_count: 2 },
      nodes: [makeNode({ state: "coding" })],
      tasks: [makeTask({ status: "in_progress" })],
    });
    expect(collectAttentionItems(clean)).toEqual([]);
  });

  it("orders P0 (permission/scope) > P1 (draft plan) > P2 (blocked/interrupted/error)", () => {
    const snap = makeSnapshot({
      plan: { revision: 2, status: "draft", task_count: 4 },
      // P-3 夹具明确可操作条件：运行时已连接且该外部 error 成员仍可发信，因此必须保留节点级 P2。
      runtime_connected: true,
      nodes: [
        makeNode({ id: "n-err", label: "Builder", state: "error", block_reason: "API timeout", can_message: true }),
        makeNode({ id: "n-perm", label: "Deployer", state: "blocked", block_reason: "等待权限放行：run_command" }),
      ],
      tasks: [
        makeTask({ id: "t-int", subject: "Sync docs", status: "interrupted" }),
        makeTask({ id: "t-scope", subject: "Patch server", status: "in_progress", has_scope_conflict: true }),
      ],
    });

    const items = collectAttentionItems(snap);
    expect(items.map((i) => i.priorityLabel)).toEqual(["P0", "P0", "P1", "P2", "P2"]);
    expect(items[0]?.actionLabel).toBe("查看原因");
    expect(items[2]?.actionLabel).toBe("查看计划");
    expect(items[2]?.target).toEqual({ kind: "plan" });
    expect(items[3]?.actionLabel).toBe("立即介入");
    expect(items[4]?.actionLabel).toBe("立即介入");
  });

  it("R20: never claims a one-click grant, a live interception or an auto-started plan", () => {
    const snap = makeSnapshot({
      plan: { revision: 3, status: "draft", task_count: 5 },
      nodes: [makeNode({ id: "n-perm", label: "Deployer", state: "blocked", block_reason: "等待权限放行：run_command" })],
      tasks: [makeTask({ id: "t-scope", subject: "Patch server", status: "in_progress", has_scope_conflict: true })],
    });

    const items = collectAttentionItems(snap);
    const permission = items.find((item) => item.id === "p0:node:n-perm")!;
    expect(permission.actionLabel).toBe("查看原因");
    expect(permission.title).toBe("Deployer 待权限确认");
    expect(permission.detail).toContain("请在 Lead 对话或宿主审批窗口确认");
    expect(permission.detail).toContain("run_command");

    const conflict = items.find((item) => item.id === "p0:task:t-scope")!;
    expect(conflict.actionLabel).toBe("查看原因");
    expect(conflict.title).toBe("任务 Patch server 存在写域冲突告警");
    expect(conflict.title).not.toContain("拦截");
    expect(conflict.detail).toContain("advisory");
    expect(conflict.detail).toContain("请查看详情核对");
    expect(conflict.detail).not.toContain("已拦截");
    expect(conflict.detail).not.toContain("放行");

    const plan = items.find((item) => item.id === "p1:plan:3")!;
    expect(plan.actionLabel).toBe("查看计划");
    expect(plan.detail).toContain("Lead 对话");
    expect(plan.detail).toContain("批准仅创建任务");
    expect(plan.detail).toContain("不会自动开始执行");
    expect(plan.detail).not.toContain("批准后开始执行");
    expect(plan.title).not.toContain("查看并批准");
    expect(items.every((item) => item.actionLabel !== "去放行")).toBe(true);
    expect(items.every((item) => !item.detail.includes("批准后开始执行"))).toBe(true);
  });

  it("R20: an approval-blocked task and member both state where to confirm without naming a live interception", () => {
    const snap = makeSnapshot({
      tasks: [makeTask({ id: "t-appr", subject: "Ship release", status: "blocked", status_reason: "等待审批：host_approval" })],
      nodes: [
        makeNode({ id: "n-owner", label: "Lead" }),
        makeNode({ id: "n-appr", label: "Reviewer", state: "blocked", block_reason: "等待审批：run_command" }),
      ],
    });
    const items = collectAttentionItems(snap);
    const taskItem = items.find((entry) => entry.id === "p0:task:t-appr")!;
    expect(taskItem.actionLabel).toBe("查看原因");
    expect(taskItem.title).toBe("任务 Ship release 等待权限确认");
    expect(taskItem.detail).toContain("等待审批：host_approval");
    expect(taskItem.detail).toContain("Lead 对话");
    expect(taskItem.detail).toContain("宿主审批窗口");
    expect(taskItem.detail).not.toContain("拦截");
    expect(taskItem.title).not.toContain("拦截");

    const memberItem = items.find((entry) => entry.id === "p0:node:n-appr")!;
    expect(memberItem.actionLabel).toBe("查看原因");
    expect(memberItem.title).toBe("Reviewer 待权限确认");
    expect(memberItem.detail).toContain("等待审批：run_command");
    expect(memberItem.detail).toContain("Lead 对话");
    expect(memberItem.detail).toContain("宿主审批窗口");
  });

  it("includes #attention-banner host container in task-board.html and renders banner actions in chrome-view.ts", () => {
    expect(TASK_BOARD_HTML).toContain('id="attention-banner"');
    expect(CHROME_TS).toContain("collectAttentionItems");
    expect(CHROME_TS).toContain("attention-more-btn");
  });
});

describe("v0.5.1 M4 — Compact Crew Strip responsive behavior & turn badge", () => {
  it("defaults to compact below 680px, expanded at/above 680px, and honors manual override", () => {
    expect(resolveCrewCompact(540, null)).toBe(true);
    expect(resolveCrewCompact(679, null)).toBe(true);
    expect(resolveCrewCompact(680, null)).toBe(false);
    expect(resolveCrewCompact(1280, null)).toBe(false);
    expect(resolveCrewCompact(1280, true)).toBe(true);
    expect(resolveCrewCompact(500, false)).toBe(false);
  });

  it("extracts latest turn ratio badge from node logs and exposes compact toggle button", () => {
    const node = makeNode({
      logs: [
        { at: "2026-12-11T10:00:00Z", state: "reading", label: "Turn 5 / 60 · reading" },
        { at: "2026-12-11T10:01:00Z", state: "coding", label: "Turn 18/60 · coding" },
      ],
    });
    expect(extractTurnBadge(node)).toBe("18/60");
    expect(extractTurnBadge(makeNode())).toBe("");
    expect(TASK_BOARD_HTML).toContain('id="topology-compact-btn"');
  });
});

describe("v0.5.1 M5 — Task card contextual actions & member fixed composer bar", () => {
  it("wires contextual task card actions and member fixed composer with optimistic banner", () => {
    expect(BOARD_VIEW_TS).toContain("task-ctx-action");
    expect(BOARD_VIEW_TS).toContain('t("board.task.diff")');
    expect(ZH_CN["board.task.diff"]).toBe("查看 Diff");
    expect(BOARD_VIEW_TS).toContain('t("board.task.intervene")');
    expect(ZH_CN["board.task.intervene"]).toBe("继续 / 介入");
    expect(BOARD_VIEW_TS).toContain("task-ctx-badge");
    expect(TASK_BOARD_HTML).toContain('id="member-actions"');
    expect(MEMBER_TS).toContain("member-optimistic-banner");
  });
});

describe("P2-4 — Collapsible ZIP avatar import & simplified compact crew auto-reset", () => {
  it("renders ZIP avatar import inside a collapsed native details card below pack selection and wires compact auto-reset", () => {
    const avatarSettingsTs = fs.readFileSync(path.join(UI_DIR, "avatar-settings.ts"), "utf8");
    const appearanceViewTs = fs.readFileSync(path.join(UI_DIR, "appearance-view.ts"), "utf8");
    const settingsViewTs = fs.readFileSync(path.join(UI_DIR, "settings-view.ts"), "utf8");
    const viewContextTs = fs.readFileSync(path.join(UI_DIR, "view-context.ts"), "utf8");

    expect(avatarSettingsTs).toContain("el('details', 'as-card as-zip-details')");
    expect(avatarSettingsTs).toContain("zipCard.id = 'avatar-zip-details'");
    expect(avatarSettingsTs).toContain("el('summary', 'as-zip-summary'");
    expect(avatarSettingsTs).toContain("body.append(packsCard, zipCard)");
    expect(avatarSettingsTs).toContain("zipCard.open = false");

    expect(TASK_BOARD_HTML).toContain('id="crew-compact-mode"');
    expect(TASK_BOARD_HTML).toContain('id="crew-compact-reset"');
    expect(viewContextTs).toContain('"#crew-compact-reset"');
    expect(appearanceViewTs).toContain("elements.crewCompactReset.hidden = state.crewCompactOverride === null");
    expect(settingsViewTs).toContain("elements.crewCompactReset.addEventListener");
    expect(settingsViewTs).toContain("applyCrewCompactOverride(null)");

    // Manual override pins state regardless of width; resetting to auto (null) restores responsive breakpoint behavior.
    expect(resolveCrewCompact(900, true)).toBe(true);
    expect(resolveCrewCompact(620, false)).toBe(false);
    expect(resolveCrewCompact(900, null)).toBe(false);
    expect(resolveCrewCompact(620, null)).toBe(true);
  });
});

/**
 * P-3: 只移除“确认无可用动作”的历史外部 error / blocked 成员节点级 P2。
 * 可操作条件约定（与现有 UI/契约一致）：
 * - runtime_connected 必须是显式 true（缺字段或 false 时能力位不可信，保守保留）；
 * - can_message 必须是显式 false（缺字段视为未知，保守保留）；
 * - can_continue / can_resume / can_switch_model / can_kill 只有显式 true 才算真实动作；
 * - 任务关联沿用现有 task_ids / owner（owner === node.id 或 node.label）规则；
 * - task_ids 缺失、task_count 缺失或大于 tasks.length（列表不全）、task_ids 指向未出现的任务、
 *   关联任务状态未知时，均保守保留节点级 P2。
 */
function p3Node(overrides: Partial<UiNode> = {}): UiNode {
  return makeNode({
    id: "ext:ghost",
    label: "Ghost",
    kind: "external",
    state: "error",
    task_ids: [],
    logs: [{ at: "2026-12-11T10:00:00Z", state: "error", label: "HTTP 429 rate limit exceeded" }],
    can_message: false,
    can_continue: false,
    can_resume: false,
    can_switch_model: false,
    can_kill: false,
    ...overrides,
  });
}

function p3Snapshot(overrides: Partial<UiSnapshot> = {}): UiSnapshot {
  return makeSnapshot({
    runtime_connected: true,
    task_count: 0,
    nodes: [],
    tasks: [],
    ...overrides,
  });
}

describe("P-3 — suppress only inactive historical external error or blocked members", () => {
  it("suppresses node-level P2 for an external error member with no tasks and no available action, keeping error detail readable", () => {
    const ghost = p3Node();
    const snap = p3Snapshot({ nodes: [ghost], tasks: [], task_count: 0 });

    expect(collectAttentionItems(snap)).toEqual([]);
    // 异常详情仍可查：节点、日志和摘要函数保持不变。
    expect(snap.nodes).toContain(ghost);
    expect(ghost.logs).toHaveLength(1);
    expect(extractNodeErrorSummary(ghost)).toBe("HTTP 429 rate limit exceeded");
  });

  it("suppresses when action fields are omitted and every linked task is already completed (real stale MCP snapshot shape)", () => {
    // MCP 直连快照的历史陈留外部节点只保证 can_message=false/kind=external/state=error，其余能力位可缺省。
    const ghost = {
      id: "ext:ghost",
      label: "Ghost",
      kind: "external",
      state: "error",
      avatar_key: "default",
      task_ids: ["t-done"],
      logs: [{ at: "2026-12-11T09:00:00Z", state: "error", label: "HTTP 429 rate limit exceeded" }],
      can_message: false,
    } as UiNode;
    const done = makeTask({ id: "t-done", subject: "Docs", status: "completed", owner: "ext:ghost", revision: 2 });

    expect(collectAttentionItems(p3Snapshot({ nodes: [ghost], tasks: [done], task_count: 1 }))).toEqual([]);
    // owner（按现有规则匹配 node.label）关联到已完成的同名任务同样不构成未完成入口。
    expect(collectAttentionItems(p3Snapshot({
      nodes: [{ ...ghost, task_ids: [] }],
      tasks: [{ ...done, id: "t-other", owner: "Ghost" } as UiTask],
      task_count: 1,
    })).length).toBe(0);
    expect(extractNodeErrorSummary(ghost)).toBe("HTTP 429 rate limit exceeded");
  });

  it("still suppresses when only unrelated unfinished tasks exist on the board", () => {
    const ghost = p3Node();
    const unrelated = makeTask({ id: "t-other", subject: "Other work", status: "in_progress", owner: "ext:someone-else", revision: 1 });
    expect(collectAttentionItems(p3Snapshot({ nodes: [ghost], tasks: [unrelated], task_count: 1 }))).toEqual([]);
  });

  it("keeps node-level P2 while any real action remains (message, continue, resume, switch model, kill)", () => {
    const cases: Array<[string, Partial<UiNode>]> = [
      ["message", { can_message: true }],
      ["continue", { can_continue: true }],
      ["resume", { can_resume: true }],
      ["switch", { can_switch_model: true }],
      ["kill", { can_kill: true }],
    ];
    for (const [name, action] of cases) {
      const node = p3Node(action);
      const items = collectAttentionItems(p3Snapshot({ nodes: [node] }));
      expect(items.map((item) => item.id), name).toEqual(["p2:node:ext:ghost"]);
      const item = items[0]!;
      expect(item.actionLabel, name).toBe("立即介入");
      expect(item.detail, name).toContain("HTTP 429 rate limit exceeded");
    }
  });

  it("does not treat can_message=false alone as exit evidence while linked unfinished tasks remain", () => {
    // pending / in_progress 没有任务级 P2，因此必须保留节点级 P2 入口。
    for (const status of ["pending", "in_progress"] as const) {
      const task = makeTask({ id: "t-open", subject: "Open work", status, owner: "ext:ghost", revision: 1 });
      const byTaskIds = collectAttentionItems(p3Snapshot({
        nodes: [p3Node({ task_ids: ["t-open"] })],
        tasks: [task],
        task_count: 1,
      }));
      expect(byTaskIds.map((item) => item.id), `${status}/task_ids`).toEqual(["p2:node:ext:ghost"]);

      const byOwner = collectAttentionItems(p3Snapshot({
        nodes: [p3Node({ task_ids: [] })],
        tasks: [{ ...task, owner: "Ghost" } as UiTask],
        task_count: 1,
      }));
      expect(byOwner.map((item) => item.id), `${status}/owner`).toEqual(["p2:node:ext:ghost"]);
    }

    // blocked / interrupted 会生成任务级 P2 并把 owner 节点视为已覆盖：任务与节点至少保留一处入口。
    for (const status of ["blocked", "interrupted"] as const) {
      const task = makeTask({
        id: "t-stop",
        subject: "Stopped work",
        status,
        owner: "ext:ghost",
        revision: 1,
        status_reason: "等待处理",
      });
      const byTaskIds = collectAttentionItems(p3Snapshot({
        nodes: [p3Node({ task_ids: ["t-stop"] })],
        tasks: [task],
        task_count: 1,
      }));
      expect(byTaskIds.map((item) => item.id), `${status}/task_ids`).toContain("p2:task:t-stop");

      const byOwner = collectAttentionItems(p3Snapshot({
        nodes: [p3Node({ task_ids: [] })],
        tasks: [{ ...task, owner: "Ghost" } as UiTask],
        task_count: 1,
      }));
      expect(byOwner.map((item) => item.id), `${status}/owner`).toContain("p2:task:t-stop");
    }
  });

  it("conservatively keeps node-level P2 when capability fields, runtime or task association are incomplete", () => {
    const base = p3Node();

    // can_message 缺失（不是显式 false）：无法确认不可发信，保守保留。
    const missingCanMessage = { ...base } as Partial<UiNode>;
    delete missingCanMessage.can_message;
    expect(collectAttentionItems(p3Snapshot({ nodes: [missingCanMessage as UiNode] })).map((item) => item.id))
      .toEqual(["p2:node:ext:ghost"]);

    // runtime_connected 缺失或 false：能力位不可信，保守保留。
    const missingRuntime = makeSnapshot({ nodes: [base], tasks: [], task_count: 0 });
    expect(collectAttentionItems(missingRuntime).map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);
    expect(collectAttentionItems(p3Snapshot({ runtime_connected: false, nodes: [base] })).map((item) => item.id))
      .toEqual(["p2:node:ext:ghost"]);

    // task_ids 缺失：关联不明，保守保留。
    const missingTaskIds = { ...base } as Partial<UiNode>;
    delete missingTaskIds.task_ids;
    expect(collectAttentionItems(p3Snapshot({ nodes: [missingTaskIds as UiNode] })).map((item) => item.id))
      .toEqual(["p2:node:ext:ghost"]);

    // task_count 缺失：无法确认任务列表完整，保守保留。
    const missingCount = makeSnapshot({ runtime_connected: true, nodes: [base], tasks: [] });
    expect(collectAttentionItems(missingCount).map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);

    // 任务列表不全（task_count > tasks.length）：被省略的任务可能仍未完成，保守保留。
    const completed = makeTask({ id: "t-done", subject: "Done", status: "completed", owner: "ext:ghost", revision: 1 });
    expect(collectAttentionItems(p3Snapshot({
      nodes: [base],
      tasks: [completed],
      task_count: 2,
    })).map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);

    // 关联不明：节点 task_ids 指向快照中不存在的任务，保守保留。
    expect(collectAttentionItems(p3Snapshot({
      nodes: [p3Node({ task_ids: ["t-missing"] })],
      tasks: [completed],
      task_count: 1,
    })).map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);

    // 关联任务状态未知：无法确认已完成，保守保留。
    const unknownStatus = { ...makeTask({ id: "t-unknown-status", subject: "Unknown", owner: "ext:ghost" }), status: "mystery" } as unknown as UiTask;
    expect(collectAttentionItems(p3Snapshot({
      nodes: [p3Node({ task_ids: ["t-unknown-status"] })],
      tasks: [unknownStatus],
      task_count: 1,
    })).map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);
  });

  it("suppresses node-level P2 for a historical blocked external member with no tasks and no available action", () => {
    const historicalBlocked = p3Node({ id: "ext:historical-blocked", state: "blocked", block_reason: "budget_limit_reached" });
    expect(collectAttentionItems(p3Snapshot({ nodes: [historicalBlocked] }))).toEqual([]);
  });

  it("leaves P0, draft plan, actionable blocked members, other member kinds, topology/logs and dismiss behavior unchanged", () => {
    const ghost = p3Node();
    const blockedExternal = p3Node({ id: "ext:stuck", label: "Stuck", state: "blocked", block_reason: "budget_limit_reached", can_continue: true });
    const nativeError = p3Node({ id: "native:worker", label: "NativeWorker", kind: "native", can_message: false });
    const leadError = p3Node({ id: "lead", label: "Team Lead", kind: "lead", can_message: false });
    const permissionNode = makeNode({ id: "n-perm", label: "Deployer", state: "blocked", block_reason: "等待权限放行：run_command" });
    const edges = [{ id: "team:lead:ext:ghost", from: "lead", to: "ext:ghost", kind: "team" as const }];
    const snap = p3Snapshot({
      plan: { revision: 4, status: "draft", task_count: 2 },
      nodes: [ghost, blockedExternal, nativeError, leadError, permissionNode],
      edges,
    });

    const items = collectAttentionItems(snap);
    expect(items.map((item) => item.id)).toEqual([
      "p0:node:n-perm",
      "p1:plan:4",
      "p2:node:ext:stuck",
      "p2:node:native:worker",
      "p2:node:lead",
    ]);
    expect(items.some((item) => item.id === "p2:node:ext:ghost")).toBe(false);
    expect(items.map((item) => item.priorityLabel)).toEqual(["P0", "P1", "P2", "P2", "P2"]);

    // 拓扑、日志与快照节点保持不变，被抑制节点的异常详情仍可查。
    expect(snap.edges).toBe(edges);
    expect(snap.edges).toHaveLength(1);
    expect(ghost.logs).toEqual([{ at: "2026-12-11T10:00:00Z", state: "error", label: "HTTP 429 rate limit exceeded" }]);
    expect(extractNodeErrorSummary(ghost)).toBe("HTTP 429 rate limit exceeded");

    // 忽略机制只作用于剩余有效条目，被抑制节点不会产生签名。
    expect(collectDismissSignatures(items, false)).toEqual(items.map((item) => item.signature));
    expect(collectDismissSignatures(items, true, items[0]!.signature)).toEqual([items[0]!.signature]);
    expect(items.every((item) => !item.signature.includes("ext:ghost"))).toBe(true);
  });
});

describe("P-3 rework — readSnapshot completeness evidence across the real UI path", () => {
  type RawPayload = Record<string, unknown>;
  type RawNode = Record<string, unknown>;
  type PayloadMutation = (payload: RawPayload, node: RawNode) => void;
  interface BundledUiApi {
    readSnapshot: (value: unknown) => UiSnapshot | null;
    collectAttentionItems: (snapshot: UiSnapshot | null) => Array<{ id: string }>;
  }

  let ui: BundledUiApi;
  beforeAll(async () => {
    // 与 v063-ui.test.ts 相同：用 esbuild 把 snapshot-reader + attention 打成同一浏览器模块实例，
    // 避免 Node 侧静态 import 把 DOM 文件拉入 typecheck 编译图，同时保证 WeakMap 证据与读取同源。
    const { outputFiles } = await build({
      stdin: {
        resolveDir: path.join(REPO_ROOT, "mcp-server", "ui"),
        contents: 'export * from "./snapshot-reader.ts"; export * from "./attention.ts";',
      },
      platform: "browser", target: "es2022", bundle: true, globalName: "Reader", format: "iife", write: false,
    });
    ui = new Script(outputFiles[0]!.text + "\nReader;").runInNewContext() as BundledUiApi;
  });

  const completeTask = (): Record<string, unknown> => ({
    id: "t-done", subject: "Done", status: "completed", owner: "ext:g",
  });

  // 完整基准：经 readSnapshot 后所有判定所需字段均显式存在且无动作。
  const baseline = (): RawPayload => ({
    board_id: "b",
    runtime_connected: true,
    tasks: [],
    task_count: 0,
    nodes: [{
      id: "ext:g",
      label: "G",
      kind: "external",
      state: "error",
      task_ids: [],
      can_message: false,
      can_kill: false,
      logs: [],
    }],
  });

  const idsAfterRead = (payload: RawPayload): string[] => {
    const snapshot = ui.readSnapshot(payload);
    expect(snapshot).not.toBeNull();
    return ui.collectAttentionItems(snapshot).map((item) => item.id);
  };

  const applyCase = (name: string, mutate: PayloadMutation): void => {
    const payload = baseline();
    const node = (payload.nodes as RawNode[])[0]!;
    mutate(payload, node);
    expect(idsAfterRead(payload), name).toEqual(["p2:node:ext:g"]);
  };

  it("suppresses the node only for the complete baseline payload read through readSnapshot", () => {
    expect(idsAfterRead(baseline())).toEqual([]);
  });

  it("keeps readSnapshot public defaults while refusing to treat them as proof of no action", () => {
    const sparse = baseline();
    const node = (sparse.nodes as RawNode[])[0]!;
    delete node.kind;
    delete node.can_message;
    delete node.task_ids;
    delete sparse.tasks;
    delete sparse.task_count;

    const snapshot = ui.readSnapshot(sparse)!;
    expect(snapshot.nodes[0]!.kind).toBe("external");
    expect(snapshot.nodes[0]!.can_message).toBe(false);
    expect(snapshot.nodes[0]!.task_ids).toEqual([]);
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.task_count).toBe(0);
    // 公开默认值保持不变，但告警判定必须保守保留该节点。
    expect(ui.collectAttentionItems(snapshot).map((item) => item.id)).toEqual(["p2:node:ext:g"]);
  });

  it("retains node P2 when readSnapshot defaulted, rejected or truncated node evidence", () => {
    const cases: Array<[string, PayloadMutation]> = [
      ["missing kind", (_payload, node) => { delete node.kind; }],
      ["invalid kind", (_payload, node) => { node.kind = "ghost"; }],
      ["missing can_message", (_payload, node) => { delete node.can_message; }],
      ["non-boolean can_message", (_payload, node) => { node.can_message = "false"; }],
      ["missing task_ids", (_payload, node) => { delete node.task_ids; }],
      ["non-array task_ids", (_payload, node) => { node.task_ids = "t-done"; }],
      ["task_ids with non-string entry", (payload, node) => {
        payload.tasks = [completeTask()];
        payload.task_count = 1;
        node.task_ids = ["t-done", 42];
      }],
      ["truncated task_ids", (payload, node) => {
        payload.tasks = [completeTask()];
        payload.task_count = 1;
        node.task_ids = [...Array.from({ length: 400 }, () => "t-done"), "t-todo"];
      }],
    ];
    for (const [name, mutate] of cases) applyCase(name, mutate);
  });

  it("retains node P2 when readSnapshot defaulted, skipped, truncated or contradicted tasks/task_count", () => {
    const cases: Array<[string, PayloadMutation]> = [
      ["missing tasks", (payload) => { delete payload.tasks; }],
      ["non-array tasks", (payload) => { payload.tasks = { id: "t-done" }; }],
      ["tasks with skipped invalid entry", (payload) => {
        payload.tasks = [{ id: "", subject: "bad" }, completeTask()];
      }],
      ["truncated tasks list", (payload) => {
        payload.tasks = Array.from({ length: 401 }, () => completeTask());
      }],
      ["missing task_count", (payload) => { delete payload.task_count; }],
      ["invalid task_count", (payload) => { payload.task_count = "0"; }],
      ["task_count contradicts raw task length", (payload) => {
        payload.tasks = [completeTask()];
        payload.task_count = 0;
      }],
    ];
    for (const [name, mutate] of cases) applyCase(name, mutate);
  });

  it("does not throw when a raw snapshot node lacks task_ids while a blocked task needs owner lookup", () => {
    const raw = {
      board_id: "b",
      runtime_connected: true,
      task_count: 1,
      nodes: [{ id: "n-1", label: "N", kind: "external", state: "error", can_message: false }],
      tasks: [{ id: "t-1", subject: "S", status: "blocked", owner: "n-1", revision: 1, write_scopes: [], depends_on: [] }],
      edges: [],
      events: [],
    } as unknown as UiSnapshot;

    expect(() => collectAttentionItems(raw)).not.toThrow();
    const ids = collectAttentionItems(raw).map((item) => item.id);
    expect(ids).toContain("p2:task:t-1");
  });

  it("keeps P-3 verdicts when a readSnapshot snapshot is shallow-copied for native_activity (production main.ts path)", () => {
    const groups = [{ key: "g", label: "G" }];
    const verdict = (payload: RawPayload): { direct: string[]; copied: string[] } => {
      const snapshot = ui.readSnapshot(payload)!;
      expect(snapshot).not.toBeNull();
      // 模拟 ui/main.ts onNativeActivity：只浅拷贝顶层快照对象，nodes/tasks/节点引用保持不变。
      const copied = { ...snapshot, native_activity: groups } as unknown as UiSnapshot;
      expect(copied.nodes).toBe(snapshot.nodes);
      expect(copied.tasks).toBe(snapshot.tasks);
      expect(copied.nodes[0]).toBe(snapshot.nodes[0]);
      return {
        direct: ui.collectAttentionItems(snapshot).map((item) => item.id),
        copied: ui.collectAttentionItems(copied).map((item) => item.id),
      };
    };

    // 完整基准：浅拷贝后仍与直接读取一致地抑制该历史异常节点。
    expect(verdict(baseline())).toEqual({ direct: [], copied: [] });

    const cases: Array<[string, PayloadMutation]> = [
      ["missing can_message", (_payload, node) => { delete node.can_message; }],
      ["missing task_count", (payload) => { delete payload.task_count; }],
      ["missing kind", (_payload, node) => { delete node.kind; }],
    ];
    for (const [name, mutate] of cases) {
      const payload = baseline();
      const node = (payload.nodes as RawNode[])[0]!;
      mutate(payload, node);
      const result = verdict(payload);
      expect(result.direct, name).toEqual(["p2:node:ext:g"]);
      expect(result.copied, name).toEqual(result.direct);
    }
  });

  it("conservatively retains P2 when a shallow copy swaps the nodes or tasks array produced by readSnapshot", () => {
    const snapshot = ui.readSnapshot(baseline())!;
    expect(ui.collectAttentionItems(snapshot).map((item) => item.id)).toEqual([]);
    const swappedTasks = { ...snapshot, native_activity: [], tasks: [...snapshot.tasks] } as unknown as UiSnapshot;
    const swappedNodes = { ...snapshot, native_activity: [], nodes: [...snapshot.nodes] } as unknown as UiSnapshot;
    expect(ui.collectAttentionItems(swappedTasks).map((item) => item.id)).toEqual(["p2:node:ext:g"]);
    expect(ui.collectAttentionItems(swappedNodes).map((item) => item.id)).toEqual(["p2:node:ext:g"]);
  });
});

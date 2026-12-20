import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { TaskBoard } from "../src/task-board.js";
import { getScopedTaskDiff } from "../src/ui/task-diff.js";
import type { UiSnapshot } from "../src/ui/contract.js";
import { collectAttentionItems, extractNodeErrorSummary } from "../ui/attention.js";

// Exercise the real browser code without adding a DOM dependency or using source assertions.
class TestElement {
  readonly dataset: Record<string, string> = {};
  children: TestElement[] = [];
  className = "";
  textContent = "";
  value = "";
  disabled = false;
  private readonly handlers = new Map<string, () => void>();
  append(...nodes: TestElement[]): void { this.children.push(...nodes); }
  replaceChildren(...nodes: TestElement[]): void { this.children = nodes; }
  setAttribute(): void {}
  addEventListener(name: string, handler: () => void): void { this.handlers.set(name, handler); }
  click(): void { if (!this.disabled) this.handlers.get("click")?.(); }
  find(matches: (node: TestElement) => boolean): TestElement | undefined {
    if (matches(this)) return this;
    for (const child of this.children) {
      const found = child.find(matches);
      if (found) return found;
    }
    return undefined;
  }
  byClass(name: string): TestElement {
    const element = this.find(node => node.className.split(" ").includes(name));
    if (!element) throw new Error("Missing ." + name);
    return element;
  }
}

let ui: {
  createDiffView(payload: unknown, options: { compact: boolean }): { element: TestElement; setPayload(payload: unknown): void };
  createManualWorktreeControls(ctx: unknown, task: unknown): TestElement | null;
  readSnapshot(value: unknown): UiSnapshot | null;
};

beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["diff-view", "worktree-controls", "snapshot-reader"]
        .map(module => `export * from "./${module}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "Phase0Ui", format: "iife", write: false,
  });
  ui = new Script(outputFiles[0]!.text + "\nPhase0Ui;").runInNewContext({ document: { createElement: () => new TestElement() } });
});

describe("Phase 0: diff stat metadata", () => {
  it("emits metadata at the stat byte cap and retains the legacy suffix", async () => {
    const root = mkdtempSync(join(tmpdir(), "i18n-p0-stat-"));
    let board: TaskBoard | undefined;
    try {
      const repo = join(root, "repo");
      mkdirSync(join(repo, "src"), { recursive: true });
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
      const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.hooksPath=", ...args], {
        cwd: repo, env: { ...env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, windowsHide: true,
      });
      git("init", "--quiet");
      const file = (index: number) => `src/file-${index}-${"x".repeat(48)}.txt`;
      for (let index = 0; index < 160; index++) writeFileSync(join(repo, file(index)), "hello\n");
      git("add", "--", "src");
      board = new TaskBoard({ workspaceRoot: repo, boardId: "diff", stateDir: ".agent-team" });
      const task = await board.createTask({ subject: "Diff", description: "Cap stat output", writeScopes: ["src"] });

      const summary = await getScopedTaskDiff(board, { taskId: task.id });
      expect(summary.stat_truncated).toBe(true);
      expect(summary.stat.endsWith("… (stat 已截断)")).toBe(true);
      const detail = await getScopedTaskDiff(board, { taskId: task.id, file_path: file(0) });
      expect(detail.stat).toContain("1 file changed");
      expect(detail.stat_truncated).toBeUndefined();
    } finally {
      await board?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps split-patch counts partial when the stat flag is true without the Chinese sentinel", () => {
    const payload = {
      files: [{ path: "a", status: "AM" }], truncated: true, split_patch: true,
      patch: "diff --git a/a b/a\n@@ -0,0 +1 @@\n+row\n",
      stat: " a | 2 ++\n 1 file changed, 2 insertions(+)",
    };
    const view = ui.createDiffView(payload, { compact: true });
    const additions = () => view.element.byClass("diff-stat-additions").textContent;
    expect(additions()).toBe("+2");
    view.setPayload({ ...payload, stat_truncated: true, stat: payload.stat + "\n… (stat truncated)" });
    expect(additions()).toBe("+1…");
    expect(view.element.byClass("diff-file-additions").textContent).toBe("+1…");
    view.setPayload({ ...payload, stat: payload.stat + "\n… (stat 已截断)" });
    expect(additions()).toBe("+1…");
  });
});

describe("Phase 0: Attention reasons", () => {
  function attention(blockReason: string, approvalReason: string, scopeReason: string) {
    const snapshot = ui.readSnapshot({
      board_id: "phase-0", plan: { status: "draft", revision: 1 },
      nodes: [{ id: "ext:worker", label: "Worker", kind: "external", state: "blocked", block_reason: blockReason }],
      tasks: [
        { id: "task-1", subject: "Approve", status: "blocked", status_reason: approvalReason },
        { id: "task-2", subject: "Check scope", status: "blocked", has_scope_conflict: true, status_reason: scopeReason },
        { id: "task-3", subject: "Retry", status: "blocked", status_reason: "verify_cmd_failed" },
      ],
    });
    const node = snapshot?.nodes[0];
    if (!snapshot || !node) throw new Error("Expected a parsed snapshot with a node");
    expect(extractNodeErrorSummary(node)).toBe(blockReason);
    return collectAttentionItems(snapshot);
  }

  it("orders stable reason codes, English copy and historical Chinese copy identically", () => {
    const en = attention("HUMAN-DECISION-REQUIRED: Please wait", "Permission is required", "Write scope overlaps another task");
    const zh = attention("等待人工确认", "等待权限放行", "写域与其他任务重叠");
    const priority = (items: ReturnType<typeof attention>) => items.map(({ id, priority }) => [id, priority]);
    expect(priority(en)).toEqual(priority(zh));
    expect(priority(en)).toEqual([
      ["p0:node:ext:worker", 0], ["p0:task:task-1", 0], ["p0:task:task-2", 0],
      ["p1:plan:1", 1], ["p2:task:task-3", 2],
    ]);
    expect(en[0]?.detail).toContain("请在 Lead 对话或宿主审批窗口确认");
    expect(en[1]?.detail).toContain("请在 Lead 对话或宿主审批窗口确认");
    expect(en[2]?.detail).toContain("advisory");
    expect(en[2]?.detail).not.toContain("宿主审批窗口");
  });

  it("does not append the default hint when either confirmation location is named in English", () => {
    const lead = "Confirm in the Lead conversation.";
    const host = "Confirm in the host approval dialog.";
    const items = attention(lead, host, "SCOPE_CONFLICT: inspect the other task");
    expect(items[0]?.detail).toBe(lead);
    expect(items[1]?.detail).toBe(host);
    expect(items[2]?.detail).toContain("advisory");
  });
});

const preflight = { structuredContent: { can_merge: true, message: "Ready to merge.", confirmation_id: "once" } };

function mountWorktree() {
  const task = { id: "task-1", owner: "ext:worker", revision: 1 };
  const nodes = [{ id: task.owner, label: "Worker", kind: "external", task_ids: [task.id] }];
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(preflight);
  const showToast = vi.fn();
  const toolbar = ui.createManualWorktreeControls({
    state: { boardId: "phase-0", token: "test", showManualWorktreeMerge: true, snapshot: { nodes } },
    findTask: (id: string) => id === task.id ? task : null,
    callServerTool, showToast,
  }, task);
  if (!toolbar) throw new Error("Expected Worktree controls");
  return { task, callServerTool, showToast, merge: toolbar.byClass("btn-gold"), status: toolbar.byClass("empty-note") };
}

async function armMerge(mount: ReturnType<typeof mountWorktree>) {
  mount.merge.click();
  await setImmediate();
  expect(mount.status.textContent).toContain("Ready to merge.");
  expect(mount.callServerTool).toHaveBeenCalledTimes(1);
}

describe("Phase 0: Worktree state", () => {
  it("discards a stale preflight even when its pending status is shown in English", async () => {
    const mount = mountWorktree();
    let finish!: (value: unknown) => void;
    mount.callServerTool.mockImplementationOnce(() => new Promise(done => { finish = done; }));
    mount.merge.click();
    expect(mount.merge.disabled).toBe(true);
    // Simulate translated display text while the logical status remains checking_preflight.
    mount.status.textContent = "Running read-only conflict preflight…";
    mount.task.revision++;
    finish(preflight);
    await setImmediate();
    expect(mount.status.textContent).toBe("任务或策略已变更，本次预检结果已丢弃。");
    mount.merge.click();
    await setImmediate();
    expect(mount.callServerTool.mock.calls.map(([name]) => name)).toEqual(["team_ui_worktree_check", "team_ui_worktree_check"]);
  });

  it.each([{ outcome: "staged" }, { staged: true }])("shows uncommitted staging from %j without a Chinese server message", async fields => {
    const mount = mountWorktree();
    await armMerge(mount);
    mount.callServerTool.mockResolvedValueOnce({ structuredContent: { merged: true, ...fields, message: "Review the index before committing." } });
    mount.merge.click();
    await setImmediate();
    expect(mount.status.textContent).toBe("已暂存（尚未提交）：Review the index before committing.");
    expect(mount.showToast).toHaveBeenCalledWith(mount.status.textContent, "ok");
  });

  it.each([
    { message: "Transport ended without a reply.", details: { outcome: "uncertain" } },
    { message: "Transport closed.", details: { code: "ETIMEDOUT" } },
    { message: "Transport closed.", code: "ETIMEDOUT" },
    { message: "合入结果待核实：请检查 HEAD、git status 与 MERGE_HEAD，切勿自动重试或强制回滚。" },
  ])("requires read-only verification after an uncertain or timed-out reply: %j", async error => {
    const mount = mountWorktree();
    await armMerge(mount);
    mount.callServerTool.mockResolvedValueOnce({ isError: true, structuredContent: { error } });
    mount.merge.click();
    await setImmediate();
    expect(mount.status.textContent).toContain(error.message);
    for (const hint of ["合入结果待核实", "HEAD", "git status", "MERGE_HEAD", "切勿自动重试或强制回滚"]) {
      expect(mount.status.textContent).toContain(hint);
    }
    expect(mount.status.textContent.split("切勿自动重试或强制回滚")).toHaveLength(2);
    expect(mount.showToast).toHaveBeenCalledWith(mount.status.textContent, "error");
    expect(mount.callServerTool).toHaveBeenCalledTimes(2);
    expect(mount.merge.textContent).toBe("合入主工作区");
  });

  it("uses the definite failure outcome before the legacy timeout text fallback", async () => {
    const mount = mountWorktree();
    await armMerge(mount);
    mount.callServerTool.mockResolvedValueOnce({ isError: true, structuredContent: {
      error: { message: "Git rejected a file named timeout.txt.", details: { outcome: "failed" } },
    } });
    mount.merge.click();
    await setImmediate();
    expect(mount.status.textContent).toBe("合入失败：Git rejected a file named timeout.txt.");
    expect(mount.showToast).toHaveBeenCalledWith(mount.status.textContent, "error");
  });
});

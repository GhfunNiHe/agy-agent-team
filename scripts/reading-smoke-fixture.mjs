// Shared fixture for the v0.7.0 reading-experience browser smoke.
// Everything lives in a throwaway scratch workspace; only loopback is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withSettingsFixture } from "./settings-smoke-fixture.mjs";

export const RICH_SUBJECT = "阅读体验 · 审阅与 Diff";
export const OTHER_SUBJECT = "阅读体验 · 另一任务";
export const RETRY_SUBJECT = "重试草稿保留";
export const AUTHOR_LINE = "作者交付首段：分层清楚，证据可以复核，仍有一处边界需要说明。";
export const REVIEW_ROUND_1 = "第一轮判词：边界条件没有说明清楚，请补充异常分支和回滚说明后再提交。";
export const REVIEW_ROUND_2 = "第二轮判词：异常分支和回滚说明已补齐，可接受。";
export const VERIFY_LINE = "verify ok: isolated reading fixture";

export const RICH_DESCRIPTION = [
  "# 任务说明 · 阅读体验",
  "",
  "在有限高度内保留**审阅判词**，同时让用户能查看 [作者交付] 与完整的变更证据。",
  "",
  "## 交付清单",
  "- 任务说明保留原始 Markdown 结构",
  "- 作者交付默认显示首段并在全屏查看完整内容",
  "- 审阅历史每轮都有可读正文",
  "",
  "1. 第一步：检查文档",
  "2. 第二步：检查 Diff",
  "",
  "> 引用：证据应从任务工作区实际生成。",
  "",
  "行内代码 `reading-toggle` 与 `#drawer.is-reading-expanded`。",
  "",
  "```ts",
  "const expanded = drawer.classList.contains('is-reading-expanded');",
  "console.log(expanded);",
  "```",
  "",
  "---",
  "",
  ...Array.from({ length: 16 }, (_, index) => "> ".repeat(index + 1) + "deep-" + index),
  "",
  "<img src=x onerror=alert(1)> <script>alert('x')</script>",
  "<a href=\"javascript:alert(1)\">link</a>",
  "",
  "尾部标记：READING-DESCRIPTION-END",
].join("\n");

export const AUTHOR_OUTPUT = [
  "## 作者交付",
  "",
  AUTHOR_LINE,
  "",
  ...Array.from({ length: 14 }, (_, index) => "补充说明 " + (index + 1) + "：这一行用于证明侧栏只显示有限行，而全屏显示完整正文，尾行标记 AUTHOR-TAIL-" + (index + 1) + "。"),
  "",
  "最后一行：AUTHOR-END。",
].join("\n");

export const REVIEW_1_OUTPUT = [REVIEW_ROUND_1, "", "细节：" + "边界".repeat(80) + "。", "", "首轮尾标记 REVIEW-ONE-END。"].join("\n");
export const REVIEW_2_OUTPUT = [REVIEW_ROUND_2, "", "复核：" + "证据".repeat(80) + "。", "", "二轮尾标记 REVIEW-TWO-END。"].join("\n");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function latestTask(events, id) {
  let found;
  for (const line of events.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const raw = JSON.parse(line);
    if (raw?.v === 1 && raw?.type === "task" && raw?.task?.id === id) found = raw.task;
  }
  assert(found, "Task snapshot not found in journal: " + id);
  return found;
}

/**
 * Boots the isolated settings/sidecar fixture, adds one fully evidenced task,
 * one second task and one blocked task, a git worktree with truncated diff, an
 * activity roster, and a small RPC hook for loading/error states.
 */
export async function withReadingFixture(exercise, options = {}) {
  return withSettingsFixture(async (fixture) => {
    const { first, dir, tool, frame, evaluate, wait } = fixture;
    const root = first.workspace_root;
    const board = { workspace_root: root, board_id: first.board_id };
    const stateDir = join(dir(first), first.board_id);
    const journal = join(stateDir, "journal.jsonl");
    const activityPath = join(stateDir, "activity.json");
    const screenshotDirectory = process.env.READING_SMOKE_SCREENSHOT_DIR?.trim();
    if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });
    const fixedAt = new Date(Date.now() - 60_000).toISOString();

    // Populate the same workspace registry that supplies the retry selectors.
    const aliases = ["fixture-a", "fixture-b"];
    await tool("team_ui_models_save", { view_token: fixture.firstToken, scope: "workspace", draft: {
      id: "reading-fixture", displayName: "Reading fixture", protocol: "openai-completions", baseUrl: `${fixture.address}/v1`,
      models: aliases.map(alias => ({ id: alias, alias, allowedTools: ["read_file"] })),
    } });
    const settings = await tool("team_ui_avatar_settings_get", { view_token: fixture.firstToken });
    assert.deepEqual(settings.body.models.map(model => model.alias).sort(), aliases);

    // 2) Isolated git worktree. docs/design.md comes first; src/large.ts alone
    // exceeds the 16 KiB summary cap but stays below the 64 KiB single-file cap.
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "docs", "design.md"), ["# Design", "", "Initial line.", "", "旧设计：将在本轮替换。", "", "Tail.", ""].join("\n"));
    await writeFile(join(root, "src", "large.ts"), "export const large = 0;\n");
    await writeFile(join(root, "verify.cjs"), "console.log(" + JSON.stringify(VERIFY_LINE) + ");\n");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "reading-fixture@example.invalid"]);
    git(root, ["config", "user.name", "Reading Fixture"]);
    git(root, ["config", "core.autocrlf", "false"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "fixture base"]);
    await writeFile(join(root, "docs", "design.md"), [
      "# Design", "", "Initial line.", "",
      "侧栏应只显示审阅首段，完整说明在全屏展开后阅读。",
      "设计要点：证据完整、不截断正文。", "", "Tail.", "",
    ].join("\n"));
    const largeLines = Array.from({ length: 640 }, (_, index) => "export const row" + String(index).padStart(3, "0") + " = \"" + "value-".repeat(4) + index + "\";");
    await writeFile(join(root, "src", "large.ts"), ["export const large = 0;", ...largeLines, ""].join("\n"));

    // 3) A normally completed task with real verify evidence, then review rows.
    const createdRich = (await tool("team_task_create", {
      ...board, subject: RICH_SUBJECT, description: RICH_DESCRIPTION,
      write_scopes: ["docs/design.md", "src/large.ts"],
      verify_cmd: JSON.stringify(process.execPath) + " verify.cjs",
    })).body;
    const claimedRich = (await tool("team_task_update", {
      ...board, task_id: createdRich.id, expected_revision: createdRich.revision,
      caller: "ext:alice", caller_role: "member", action: "claim",
    })).body;
    const completedRich = (await tool("team_task_update", {
      ...board, task_id: createdRich.id, expected_revision: claimedRich.revision,
      caller: "ext:alice", caller_role: "member", action: "complete", output: AUTHOR_OUTPUT,
    })).body;
    assert.equal(completedRich.status, "completed");
    let events = await readFile(journal, "utf8");
    const beforeReview = latestTask(events, completedRich.id);
    assert.match(beforeReview.verifySummary, /^verify_cmd passed [(]exit 0, [0-9]+ms[)]$/u);
    // Success normally stores only the summary. Add a synthetic fenced log to
    // this historical snapshot to exercise the long verification view as well.
    const verifyLog = ["synthetic log", "fixture output\n".repeat(80), VERIFY_LINE].join("\n");
    const round1At = new Date(Date.now() - 30_000).toISOString();
    const round2At = new Date(Date.now() - 10_000).toISOString();
    const reviewed = {
      ...beforeReview,
      verifySummary: [beforeReview.verifySummary, "", "```text", verifyLog, "```"].join("\n"),
      revision: beforeReview.revision + 1,
      updatedAt: new Date().toISOString(),
      reviewModel: "fixture-a", maxReviewRounds: 2, reviewRounds: 2,
      reviewStatus: "passed", reviewVerdict: "approved", reviewAttempts: 2,
      reviewOutput: REVIEW_2_OUTPUT,
      reviewReworkCount: 1,
      reviewHistory: [
        { round: 1, status: "changes_requested", verdict: "changes_requested", text: REVIEW_1_OUTPUT, model: "fixture-a", at: round1At },
        { round: 2, status: "passed", verdict: "approved", text: REVIEW_2_OUTPUT, model: "fixture-a", at: round2At },
      ],
      reviewAcceptedRevision: beforeReview.revision + 1,
    };
    await appendFile(journal, JSON.stringify({ v: 1, type: "task", at: reviewed.updatedAt, task: reviewed }) + "\n", "utf8");

    // 4) A second task to switch to while fullscreen.
    const other = (await tool("team_task_create", {
      ...board, subject: OTHER_SUBJECT, description: "# 另一任务\n\n切换任务时保持全屏，并重置回文档标签。",
    })).body;

    // 5) A blocked external-owned task for retry controls. The MCP schema has
    // no block action, so append one valid snapshot to the disposable journal.
    const createdRetry = (await tool("team_task_create", {
      ...board, subject: RETRY_SUBJECT, description: "等待外部成员补充运行环境。",
    })).body;
    const claimedRetry = (await tool("team_task_update", {
      ...board, task_id: createdRetry.id, expected_revision: createdRetry.revision,
      caller: "ext:alice", caller_role: "member", action: "claim",
    })).body;
    events = await readFile(journal, "utf8");
    const beforeBlocked = latestTask(events, claimedRetry.id);
    const blocked = {
      ...beforeBlocked,
      revision: beforeBlocked.revision + 1,
      updatedAt: new Date().toISOString(),
      status: "blocked",
      statusReason: "等待补充运行环境",
      verifyAttempts: 1,
    };
    await appendFile(journal, JSON.stringify({ v: 1, type: "task", at: blocked.updatedAt, task: blocked }) + "\n", "utf8");

    // 6) Activity roster: a stable external sprite member, a native relay member and lead.
    async function writeActivity(input = {}) {
      const at = new Date().toISOString();
      const members = [
        { member_id: "ext:alice", label: "Alice", kind: "external", role: "worker", state: input.state ?? "thinking",
          state_at: fixedAt, updated_at: at, created_at: fixedAt,
          model_alias: "claude-fixture", protocol: "openai-completions",
          usage: { input_tokens: input.inputTokens ?? 41, output_tokens: input.outputTokens ?? 1 },
          cost_usd: input.cost ?? 0.0123,
          logs: [{ at: fixedAt, state: input.state ?? "thinking", label: "回顾任务上下文 READING-AVATAR-LOG" }] },
        { member_id: "native:bob", label: "Bob", kind: "native", role: "worker", state: input.nativeState ?? "coding",
          state_at: fixedAt, updated_at: at, created_at: fixedAt,
          model_name: "claude-fixture", logs: [{ at: fixedAt, state: input.nativeState ?? "coding", label: "整理本地说明" }] },
        { member_id: "lead:fixture", label: "Team Lead", kind: "lead", role: "lead", state: input.leadState ?? "idle",
          state_at: fixedAt, updated_at: at, created_at: fixedAt, logs: [] },
      ];
      const activity = { version: 1, board_id: first.board_id, updated_at: at, members, messages: [] };
      const staging = activityPath + ".fixture";
      await writeFile(staging, JSON.stringify(activity, null, 2));
      await rename(staging, activityPath);
      return activity;
    }
    await writeActivity();

    // 7) Parent-page RPC hook. The fixture's own /rpc bridge answers tools/call;
    // overriding fetch here lets the smoke hold one file load long enough to
    // assert aria-busy, then return a valid / mismatched / unavailable reply.
    // The synthetic transcript gives the teammate sidebar real Markdown to preview
    // without binding an external runtime to the disposable board.
    const transcriptPage = {
      entries: [
        { index: 0, role: "user", at: fixedAt, blocks: [{ kind: "text", text: "请回顾任务上下文并给出摘要。" }] },
        { index: 1, role: "assistant", at: fixedAt, blocks: [{ kind: "text", text: "**第一段摘要**：已完成路由检查。\n\n- 第二段摘要：证据已收集完毕。" }] },
        { index: 2, role: "assistant", at: fixedAt, blocks: [{ kind: "text", text: "最新回复：**最终摘要**，等待审阅。\n\n第二段补充说明，供侧栏折叠预览与全屏 transcript 对照。" }] },
      ],
      next_index: 2, has_more: false, first_index: 0, latest_index: 2, has_older: false,
    };
    await evaluate(`(() => {
      if (window.__readingRpc) return true;
      const realFetch = window.fetch.bind(window);
      const state = { gate: false, started: false, release: null, result: null };
      window.__readingRpc = state;
      window.fixtureReleaseDiff = () => { state.started = false; const release = state.release; state.release = null; release?.(); };
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (url !== "/rpc" || !init || init.method !== "POST") return realFetch(input, init);
        let params;
        try { params = JSON.parse(init.body); } catch { return realFetch(input, init); }
        if (!params?.name?.startsWith?.("team_ui_")) return realFetch(input, init);
        if (params.name === "team_ui_task_diff" && params.arguments?.file_path && state.gate) {
          state.gate = false; state.started = true;
          await new Promise(resolve => { state.release = resolve; });
        }
        const response = await realFetch(input, init);
        let data;
        try { data = await response.json(); } catch { return response; }
        if (params.name === "team_ui_get_snapshot") {
          const payload = data?.structuredContent ?? data?.result?.structuredContent;
          if (payload) {
            payload.runtime_connected = true;
            // The disposable board has no live runtime. Simulate one external
            // member that is connected and allowed to receive a message so the
            // composer (and its M4 geometry/draft checks) is actually rendered.
            for (const node of payload.nodes ?? []) {
              if (node.id === "ext:alice") {
                node.can_message = true;
                node.can_continue = false;
                node.can_kill = true;
              }
            }
          }
        }
        if (params.name === "team_ui_member_transcript") {
          data = { structuredContent: ${JSON.stringify(transcriptPage)}, content: [{ type: "text", text: "fixture transcript" }] };
        }
        if (params.name === "team_ui_task_diff" && params.arguments?.file_path && state.result) {
          const result = data?.structuredContent ? data : (data?.result ?? data);
          const payload = result?.structuredContent ?? result;
          if (payload && typeof payload === "object") {
            if (state.result === "mismatch") payload.file_path = "docs/design.md";
            if (state.result === "fail") { payload.available = false; payload.patch = ""; payload.files = []; payload.stat = ""; payload.truncated = false; }
          }
          state.result = null;
        }
        return new Response(JSON.stringify(data), { status: response.status, headers: { "content-type": "application/json" } });
      };
      return true;
    })()`);

    // 8) Reload the MCP app iframe so model aliases are read from models.json.
    await evaluate("fetch('/app').then(r => r.text()).then(html => { document.querySelector('#pane').srcdoc = html; return true; })");
    await wait(() => frame(id => Boolean(d.querySelector('.task-card[data-task-id="' + id + '"] .task-main')), reviewed.id), "reading tasks rendered after app reload", 15000);

    async function shot(name) {
      if (!screenshotDirectory) return false;
      const path = join(screenshotDirectory, name.endsWith(".png") ? name : name + ".png");
      await fixture.screenshot(path);
      return path;
    }
    async function setView(width, height = 820) {
      if (width !== undefined) await evaluate("document.querySelector('#pane').style.width = " + JSON.stringify(width + "px"));
      await evaluate("document.querySelector('#pane').style.height = " + JSON.stringify(height + "px"));
    }
    const api = {
      ...fixture, root, board, stateDir, journal, activityPath, screenshotDirectory, shot, setView, writeActivity,
      ids: { rich: reviewed.id, other: other.id, retry: blocked.id },
      expected: { richSubject: RICH_SUBJECT, otherSubject: OTHER_SUBJECT, retrySubject: RETRY_SUBJECT, authorLine: AUTHOR_LINE, review1: REVIEW_ROUND_1, review2: REVIEW_ROUND_2, verifyLine: VERIFY_LINE },
      armDiff(result) { return evaluate("window.__readingRpc.gate = true; window.__readingRpc.result = " + JSON.stringify(result) + "; window.__readingRpc.started = false; true"); },
      diffStarted() { return evaluate("window.__readingRpc.started === true"); },
      releaseDiff(result) { return evaluate("if (" + JSON.stringify(result) + " !== undefined) window.__readingRpc.result = " + JSON.stringify(result) + "; window.fixtureReleaseDiff(); true"); },
      async mutateTask(id, patch) {
        const text = await readFile(journal, "utf8");
        const latest = latestTask(text, id);
        const next = { ...latest, ...patch, revision: latest.revision + 1, updatedAt: new Date().toISOString() };
        await appendFile(journal, JSON.stringify({ v: 1, type: "task", at: next.updatedAt, task: next }) + "\n", "utf8");
        return next;
      },
    };
    return exercise(api);
  }, { ...options, syntheticChat: true });
}

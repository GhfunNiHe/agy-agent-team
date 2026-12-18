import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { startRuntimeControlServer } from "../src/runtime-control.js";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge.js";
import { TaskBoard } from "../src/task-board.js";
import type { ToolContext } from "../src/tools/context.js";
import { applyLiveMemberCapabilities, registerUiTools, uiTools } from "../src/tools/ui-tools.js";
import type { UiNode } from "../src/ui/contract.js";
import * as recovery from "../src/ui/board-recovery.js";
import {
  getScopedTaskDiff, TASK_DIFF_PATCH_MAX_BYTES, TASK_DIFF_SINGLE_FILE_PATCH_MAX_BYTES, TASK_DIFF_TIMEOUT_MS,
} from "../src/ui/task-diff.js";

const gitFault = vi.hoisted(() => ({ flag: "" }));
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFile: (...args: Parameters<typeof original.execFile>) => {
    if (gitFault.flag && args[0] === "git" && Array.isArray(args[1]) && args[1].includes(gitFault.flag)) {
      throw new Error("injected Git failure");
    }
    return original.execFile(...args);
  } };
});

const tool = "team_ui_task_diff";
const file = "src/读 [1].txt";
const signal = new AbortController().signal;
const invalid = { code: "TEAM_INVALID_ARGUMENT" };

describe("v0.7.0 single-file task diff", () => {
  let home: string;
  let board: TaskBoard;
  let taskId: string;
  let revision: number;
  let dispatch: ReturnType<typeof registerUiTools>;
  const context = {
    server: { getClientCapabilities: () => ({ extensions: { "io.modelcontextprotocol/ui": {} } }) },
    assertActive: () => signal.throwIfAborted(),
    boardFor: async () => board,
    verifyRedactorFor: async () => (text: string) => text.replaceAll("private-value", "[redacted]"),
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "v070-diff-"));
    const workspaceRoot = join(home, "repo");
    mkdirSync(join(workspaceRoot, "src/gone"), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
    const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.hooksPath=", ...args], {
      cwd: workspaceRoot, env: { ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" }, windowsHide: true,
    });
    const write = (name: string, text: string) => writeFileSync(join(workspaceRoot, name), text + "\n");
    git("init", "--quiet");
    mkdirSync(join(workspaceRoot, "cases"));
    write("cases/anchor", "base");
    for (const name of [file, "src/读 1.txt", "src/.envrc", "src/gone/child", "other.txt"]) write(name, name);
    git("add", "--", "src", "other.txt", "cases/anchor");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    for (let i = 0; i < 199; i++) write(`cases/f-${i}`, "untracked");
    mkdirSync(join(workspaceRoot, "fresh"));
    for (const name of ["extra-1", "extra-2", "fresh/a", "fresh/b"]) write(name, "untracked");
    write(file, "private-value\n" + "多字节".repeat(9000));
    write("src/读 1.txt", "sibling");
    write("src/.envrc", "protected-value");
    write("other.txt", "fallback-only");
    rmSync(join(workspaceRoot, "src/gone"), { recursive: true });
    board = new TaskBoard({ workspaceRoot, boardId: "diff", stateDir: ".agent-team" });
    const task = await board.createTask({ subject: "Diff", description: "Task body", writeScopes: ["src"] });
    taskId = task.id;
    revision = task.revision;
    dispatch = registerUiTools(context as unknown as ToolContext);
  });

  afterAll(async () => {
    await board?.close();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  async function open() {
    const remember = vi.spyOn(recovery, "rememberBoard").mockResolvedValue(undefined);
    try {
      const result = await dispatch.dispatchUiTool("team_ui_open", { workspace_root: board.workspaceRoot, board_id: board.boardId }, signal);
      return { view_token: result._meta?.view_token, task_id: taskId };
    } finally {
      remember.mockRestore();
    }
  }

  async function summaryFor(writeScopes: string[]) {
    const created = await board.createTask({ subject: "Summary", description: "Not in text", writeScopes });
    const reply = await dispatch.dispatchUiTool(tool, { ...await open(), task_id: created.id }, signal);
    const content = reply.content[0];
    if (content?.type !== "text") throw new Error("missing summary text");
    const text = JSON.parse(content.text);
    expect(text).toMatchObject({ task_id: created.id, scoped: true });
    expect(content.text).not.toMatch(/Not in text|other[.]txt|diff --git|fallback-only/u);
    return { body: reply.structuredContent!, text };
  }

  it.each([32, 33])("reports coverage when the only change is in scope %i", async count => {
    const { body, text } = await summaryFor([...Array.from({ length: count - 1 }, (_, i) => `dir-${i}`), "other.txt"]);
    expect(body).toMatchObject({ scoped: true, available: true, truncated: false });
    expect(body.partial).toBeUndefined();
    if (count === 32) {
      expect(body.files).toEqual([{ path: "other.txt", status: "M" }]);
      expect(body.scopes_omitted).toBeUndefined();
      expect(text.files).toBe(1);
      expect(text.files_exact).not.toBe(false);
    } else {
      expect(body).toMatchObject({ files: [], patch: "", stat: "", scopes_omitted: true });
      expect(text).toMatchObject({ files: 0, files_exact: false, scopes_omitted: true });
    }
  });

  it("does not trim a distinct 33rd scope into a duplicate or query its unspaced alias", async () => {
    const spaced = " alias";
    writeFileSync(join(board.workspaceRoot, spaced), "only change");
    const last = await summaryFor(["alias", ...Array.from({ length: 31 }, (_, i) => `dir-${i}`), spaced]);
    expect(last.body).toMatchObject({ available: true, files: [], scopes_omitted: true });
    expect(last.text).toMatchObject({ files: 0, files_exact: false, scopes_omitted: true });
    const other = await summaryFor(["absent", " other.txt"]);
    expect(other.body).toMatchObject({ files: [], patch: "", scopes_omitted: true });
  });

  it.each([256, 257])("distinguishes %i-character scopes mixed with a visible short scope", async length => {
    const scope = "a".repeat(128) + "/" + "b".repeat(length - 129);
    const { body, text } = await summaryFor([scope, "other.txt"]);
    expect(body.files).toEqual([{ path: "other.txt", status: "M" }]);
    expect(body.partial).toBeUndefined();
    expect(body.scopes_omitted === true).toBe(length > 256);
    expect(text.files_exact === false).toBe(length > 256);
    expect(text.files).toBe(1);
  });

  const statusScopes = ["cases", "extra-1", "extra-2"];
  it.each([199, 200, 201])("bounds %i status rows independently of the empty patch", async count => {
    const { body, text } = await summaryFor(statusScopes.slice(0, count - 198));
    expect(body).toMatchObject({ available: true, patch: "", truncated: false });
    expect(body.files).toHaveLength(Math.min(200, count));
    expect(body.files_omitted === true).toBe(count > 200);
    expect(body.directories_collapsed).toBeUndefined();
    expect(body.partial).toBeUndefined();
    expect(text.files).toBe(Math.min(200, count));
    expect(text.files_omitted === true).toBe(count > 200);
    expect(text.files_exact === false).toBe(count > 200);
  });

  it("does not count a folded untracked directory as an exact file or a status overflow", async () => {
    const { body, text } = await summaryFor(["fresh"]);
    expect(body).toMatchObject({ files: [{ path: "fresh/", status: "??" }], directories_collapsed: true, patch: "" });
    expect(body.files_omitted).toBeUndefined();
    expect(text).toMatchObject({ files: 1, directories_collapsed: true, files_exact: false });
  });

  it("keeps untracked status rows distinct from a truncated HEAD patch", async () => {
    const { body, text } = await summaryFor(["src", "fresh", "extra-1"]);
    expect(body).toMatchObject({ available: true, directories_collapsed: true, truncated: true });
    expect(body.files).toContainEqual({ path: "fresh/", status: "??" });
    expect(body.files).toContainEqual({ path: "extra-1", status: "??" });
    expect(body.files).toContainEqual({ path: "src/gone/child", status: "D" });
    expect(body.patch).not.toMatch(/fresh|extra-1/u);
    expect(body).not.toHaveProperty("split_patch");
    expect(text).toMatchObject({ files_exact: false, directories_collapsed: true, truncated: true });
    await expect(getScopedTaskDiff(board, { taskId: text.task_id, file_path: "fresh/" })).rejects.toMatchObject(invalid);
  });

  it("returns a successful empty patch for a regular untracked file", async () => {
    const created = await board.createTask({ subject: "Untracked", description: "File", writeScopes: ["extra-1"] });
    const detail = await getScopedTaskDiff(board, { taskId: created.id, file_path: "extra-1" });
    expect(detail).toMatchObject({ available: true, patch: "", truncated: false, files: [{ path: "extra-1", status: "??" }] });
    expect(detail.partial).toBeUndefined();
  });

  describe("before the initial commit", () => {
    let worktreePath: string;
    const a = "src/a.txt", b = "src/b.txt";
    beforeAll(() => {
      worktreePath = mkdtempSync(join(home, "unborn-"));
      mkdirSync(join(worktreePath, "src"));
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
      const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.hooksPath=", ...args], {
        cwd: worktreePath, env: { ...env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" }, windowsHide: true,
      });
      git("init", "--quiet");
      writeFileSync(join(worktreePath, a), "a-index\n");
      writeFileSync(join(worktreePath, b), "b-index-" + "暂存行".repeat(9000) + "\n");
      git("add", "--", a, b);
      writeFileSync(join(worktreePath, a), "a-working\n");
      writeFileSync(join(worktreePath, b), "b-working\n");
    });

    it("signals split output when the summary cuts b in the index before a reappears", async () => {
      const summary = await getScopedTaskDiff(board, { taskId, worktreePath });
      expect(summary.files).toEqual([{ path: a, status: "AM" }, { path: b, status: "AM" }]);
      expect(summary.patch).toMatch(/\+a-index\n[\s\S]*\+b-index-暂存行/u);
      expect(summary.patch).not.toMatch(/working|\ufffd/u);
      expect(Buffer.byteLength(summary.patch)).toBeGreaterThan(16380);
      expect(Buffer.byteLength(summary.patch)).toBeLessThanOrEqual(16384);
      expect(summary).toMatchObject({ available: true, truncated: true, split_patch: true });
      expect(summary.partial).toBeUndefined();
    });

    it("recovers both parts of the earlier file on an exact read", async () => {
      const detail = await getScopedTaskDiff(board, { taskId, worktreePath, file_path: a });
      expect(detail).toMatchObject({ available: true, file_path: a, truncated: false });
      expect(detail.patch).toMatch(/\+a-index\n[\s\S]*-a-index\n\+a-working/u);
      expect(detail.patch).not.toContain(b);
    });

    it("keeps the second cap UTF-8 safe without turning it into a failure", async () => {
      const detail = await getScopedTaskDiff(board, { taskId, worktreePath, file_path: b });
      expect(detail).toMatchObject({ available: true, file_path: b, truncated: true });
      expect(detail).not.toHaveProperty("split_patch");
      expect(detail.patch).toContain("+b-index-暂存行");
      expect(detail.patch).not.toMatch(/working|\ufffd/u);
      expect(Buffer.byteLength(detail.patch)).toBeGreaterThan(65532);
      expect(Buffer.byteLength(detail.patch)).toBeLessThanOrEqual(65536);
    });

    it("does not flag a complete two-part summary", async () => {
      const only = await board.createTask({ subject: "Small", description: "Both parts", writeScopes: [a] });
      const summary = await getScopedTaskDiff(board, { taskId: only.id, worktreePath });
      expect(summary.truncated).toBe(false);
      expect(summary.patch).toContain("+a-working");
      expect(summary).not.toHaveProperty("split_patch");
    });
  });

  it("keeps the omission flag for 202 status rows with a complete short patch", async () => {
    const { body, text } = await summaryFor([...statusScopes, "other.txt"]);
    expect(body.files).toHaveLength(200);
    expect(body.files).toContainEqual({ path: "other.txt", status: "M" });
    expect(body.files).not.toContainEqual({ path: "extra-2", status: "??" });
    expect(body.patch).toContain("+fallback-only");
    expect(body).toMatchObject({ files_omitted: true, truncated: false });
    expect(text).toMatchObject({ files: 200, files_exact: false, files_omitted: true, truncated: false });
  });

  it("keeps both limits separate from a transient patch failure", async () => {
    gitFault.flag = "--patch";
    try {
      const { body, text } = await summaryFor([...statusScopes, ...Array.from({ length: 30 }, (_, i) => `dir-${i}`)]);
      const flags = { scopes_omitted: true, files_omitted: true, partial: true, truncated: false, available: true };
      expect(body).toMatchObject(flags);
      expect(text).toMatchObject({ ...flags, files: 200, files_exact: false });
    } finally {
      gitFault.flag = "";
    }
  });

  it("keeps the summary/review cap and filters protected paths", async () => {
    expect(TASK_DIFF_TIMEOUT_MS).toBe(3000);
    expect(TASK_DIFF_PATCH_MAX_BYTES).toBe(16384);
    const result = await getScopedTaskDiff(board, { taskId });
    expect(result).not.toHaveProperty("file_path");
    expect(result).not.toHaveProperty("description");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.patch)).toBeGreaterThan(16380);
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(16384);
    expect(JSON.stringify(result)).not.toMatch(/protected-value|\.envrc|other\.txt/u);
  });

  it("uses a literal path, redacts and truncates UI details at a UTF-8 boundary", async () => {
    expect(TASK_DIFF_SINGLE_FILE_PATCH_MAX_BYTES).toBe(65536);
    expect(uiTools.find(t => t.name === tool)?.inputSchema.properties).toHaveProperty("file_path");
    const args = await open();
    const result = await dispatch.dispatchUiTool(tool, { ...args, file_path: "./src\\读 [1].txt" }, signal);
    expect(result.structuredContent).toMatchObject({
      task_id: taskId, file_path: file, revision, scoped: true, available: true, truncated: true,
      files: [{ path: file, status: "M" }],
    });
    expect(result.structuredContent).not.toHaveProperty("description");
    expect(result.structuredContent).not.toHaveProperty("evidence");
    const patch = String(result.structuredContent?.patch);
    expect(patch).toContain("+[redacted]");
    expect(patch).not.toContain("\ufffd");
    expect(Buffer.byteLength(patch)).toBeGreaterThan(65532);
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(65536);
    expect(JSON.stringify(result)).not.toMatch(/sibling|读 1|private-value|protected-value|fallback-only/u);
    expect(JSON.stringify(result.content)).not.toContain("diff --git");
  });

  it("rejects unsafe file arguments even with fallback and checks segment boundaries", async () => {
    const args = await open();
    for (const file_path of [null, 3, "", " ", "src", "src/", "../a", "src\\..\\a", "src//a", "src/./x",
      "/x", "C:/x", "C:x", "\\\\host\\share", ":(glob)src/**", "src/NUL", "src/a.", "src/x ", "src/x:y",
      "src/one\ntwo", "src/a\rb", "src/a\u0000b", "src/a\u2028b", "src/a\ud800b", "src/a\nb/child",
      "src/.Git/config", "src/.AGENT-TEAM/log", ".ENV", "src/.env.local", "src/.envrc", "src/.environment"]) {
      await expect(dispatch.dispatchUiTool(tool, { ...args, file_path, include_workspace_fallback: true }, signal),
        String(file_path)).rejects.toMatchObject(invalid);
    }
    for (const file_path of ["src-other/x", "other.txt"]) {
      await expect(dispatch.dispatchUiTool(tool, { ...args, file_path }, signal)).rejects.toMatchObject(invalid);
    }
  });

  it("checks every declared scope rather than truncating detail authorization to the aggregate pathspec budget", async () => {
    const late = await board.createTask({ subject: "Many scopes", description: "Only the final scope matches",
      writeScopes: [...Array.from({ length: 32 }, (_, i) => `dir-${i}`), "other.txt"] });
    const result = await getScopedTaskDiff(board, { taskId: late.id, file_path: "other.txt" });
    expect(result).toMatchObject({ scoped: true, files: [{ path: "other.txt", status: "M" }] });
    expect(result.patch).toContain("+fallback-only");
  });

  it("refuses a linked directory even when the target name looks in scope", async () => {
    const target = join(home, "outside");
    mkdirSync(target);
    writeFileSync(join(target, "file.txt"), "outside");
    symlinkSync(target, join(board.workspaceRoot, "src/linked"), "junction");
    await expect(getScopedTaskDiff(board, { taskId, file_path: "src/linked/file.txt" })).rejects.toMatchObject(invalid);
  });

  it("excludes descendants of a removed directory while reading an exact deletion", async () => {
    const directory = await getScopedTaskDiff(board, { taskId, file_path: "src/gone" });
    expect(directory).toMatchObject({ available: true, files: [], patch: "", stat: "" });
    const file_path = "src/gone/child";
    const deleted = await getScopedTaskDiff(board, { taskId, file_path });
    expect(deleted.files).toEqual([{ path: file_path, status: "D" }]);
    expect(deleted.patch).toContain("-src/gone/child");
  });

  it("requires explicit fallback and never widens the result beyond one file", async () => {
    const unscoped = await board.createTask({ subject: "No scope", description: "Opt in" });
    const file_path = "other.txt";
    expect(await getScopedTaskDiff(board, { taskId: unscoped.id, file_path }))
      .toMatchObject({ skipped_unscoped: true, file_path, patch: "" });
    const result = await getScopedTaskDiff(board, { taskId, file_path, includeWorkspaceFallback: true });
    expect(result).toMatchObject({ file_path, scoped: false, files: [{ path: file_path, status: "M" }], truncated: false });
    expect(result.patch).toContain("+fallback-only");
    expect(JSON.stringify(result)).not.toContain("src/");
  });

  it("only sends redacted, distinct review rounds and author/verify evidence in UI summaries", async () => {
    const created = await board.createTask({ subject: "Reviews", description: "Body private-value", reviewModel: "reviewer" });
    const member = { taskId: created.id, caller: "ext:a", callerRole: "member" as const };
    const claimed = await board.updateTask({ ...member, action: "claim", expectedRevision: created.revision });
    const first = await board.updateTask({ ...member, action: "complete", expectedRevision: claimed.revision });
    const reopened = await board.recordReviewOutcome({
      taskId: created.id, expectedRevision: first.revision, reviewStatus: "changes_requested", reviewRounds: 1,
      reviewVerdict: "changes_requested", reviewOutput: "fix private-value", reopen: true, reworkOwner: member.caller,
    });
    if (!reopened) throw new Error("rework failed");
    const second = await board.updateTask({
      ...member, action: "complete", expectedRevision: reopened.revision, output: "combined",
      authorOutput: "author private-value", verifySummary: "checked private-value",
    });
    await board.updateTask({ taskId: created.id, expectedRevision: second.revision, action: "review",
      reviewVerdict: "approved", reviewOutput: "approved private-value", caller: "lead", callerRole: "lead" });
    const result = await dispatch.dispatchUiTool(tool, { ...await open(), task_id: created.id }, signal);
    expect(result.structuredContent).toMatchObject({ description: "Body [redacted]", evidence: {
      output: "author [redacted]", verify_summary: "checked [redacted]", review_output: "approved [redacted]",
      review_history: [{ text: "fix [redacted]" }, { text: "approved [redacted]" }],
    } });
    expect(JSON.stringify(result)).not.toMatch(/private-value|combined/u);
    expect(JSON.stringify(result.content)).not.toContain("approved");
    expect(await getScopedTaskDiff(board, { taskId: created.id })).not.toHaveProperty("evidence");
    const failure = await getScopedTaskDiff(board, { taskId: created.id, includeDescription: true,
      worktreePath: join(home, "private-value"),
      redact: () => { throw new Error("unavailable"); } });
    expect(failure.worktree).toBe(true);
    expect(failure).not.toHaveProperty("worktree_path");
    expect(failure).not.toHaveProperty("evidence");
    expect(failure).not.toHaveProperty("description");
  });

  it.each(["--stat", "--patch"])("makes %s failures retryable and preserves partial summaries", async flag => {
    const args = await open();
    gitFault.flag = flag;
    try {
      const detail = await dispatch.dispatchUiTool(tool, { ...args, file_path: file }, signal);
      expect(detail.structuredContent).toMatchObject({ available: false, file_path: file, revision, patch: "",
        truncated: false, message: expect.stringContaining("重试") });
      const summary = await dispatch.dispatchUiTool(tool, args, signal);
      expect(summary.structuredContent).toMatchObject({ available: true, partial: true, description: "Task body",
        patch: "", message: "部分 Git 差异未能读取" });
      expect(summary.structuredContent?.files).toContainEqual({ path: file, status: "M" });
    } finally {
      gitFault.flag = "";
    }
  });

  it("masks unconfigured credential shapes on MCP, runtime and offline Sidecar reads", async () => {
    const samples = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "AIza"].map(prefix => prefix + "x".repeat(24));
    const body = "notes " + samples.join(" ");
    const masked = "notes " + samples.map(() => "[redacted]").join(" ");
    const command = "node check " + "a".repeat(1500) + " ";
    const paths = samples.map((sample, index) => `reports/${index}-${sample}.txt`);
    const created = await board.createTask({ subject: "Read", description: body, reviewModel: "reviewer",
      verifyCmd: command + body });
    const member = { taskId: created.id, caller: "ext:writer", callerRole: "member" as const };
    const claimed = await board.updateTask({ ...member, action: "claim", expectedRevision: created.revision });
    const done = await board.updateTask({ ...member, action: "complete", expectedRevision: claimed.revision,
      authorOutput: body, verifySummary: body, artifactPaths: paths });
    await board.updateTask({ taskId: created.id, expectedRevision: done.revision, action: "review",
      reviewVerdict: "approved", reviewOutput: body, caller: "lead", callerRole: "lead" });
    const request = { task_id: created.id, workspace_root: board.workspaceRoot, board_id: board.boardId };
    const bridge = createSidecarWebBridge({ home, env: { AGENT_TEAM_WORKSPACE_ROOT: board.workspaceRoot } });
    try {
      const direct = await dispatch.dispatchUiTool(tool, { ...await open(), task_id: created.id }, signal);
      const live = await dispatch.handleRuntimeControlTool(tool, request, signal);
      const offline = await bridge.handleTool(tool, request);
      for (const result of [direct.structuredContent, live, offline]) {
        expect(result).toMatchObject({ description: masked, evidence: { output: masked, verify_summary: masked,
          verify_cmd: command + masked, artifact_paths: samples.map((_, index) => `reports/${index}-[redacted].txt`),
          review_output: masked, review_history: [{ text: masked }] } });
        for (const sample of samples) expect(JSON.stringify(result)).not.toContain(sample);
      }
    } finally {
      await bridge.close();
    }
  });

  it("returns complete contiguous draft pages only to a bound view and keeps their text out of tool content", async () => {
    const name = "team_ui_get_snapshot";
    const { workspaceRoot } = board;
    const draft = new TaskBoard({ workspaceRoot, boardId: "draft", stateDir: ".agent-team" });
    const bridge = createSidecarWebBridge({ home, env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    const remember = vi.spyOn(recovery, "rememberBoard").mockResolvedValue(undefined);
    try {
      const siblings = Array.from({ length: 32 }, (_, index) => ({
        key: `step-${index}`, subject: `Step ${index}`, description: `Full ${index}`,
      }));
      const plan = await draft.proposePlan({ tasks: [
        { key: "one", subject: "First", description: "full body" }, ...siblings,
        {
          key: "last", subject: "Final task", description: "Complete final body\nSecond line",
          blockedBy: ["one", "step-31"], writeScopes: ["src/a", "tests/a"],
          verifyCmd: "npm test -- some-test", verifyTimeoutSeconds: 103, reviewModel: "auditor", maxReviewRounds: 0,
        },
      ] });
      const plan_detail = { revision: plan.revision, offset: 0 };
      const tools = registerUiTools({ ...context, boardFor: async () => draft } as unknown as ToolContext);
      const opened = await tools.dispatchUiTool("team_ui_open", { workspace_root: workspaceRoot, board_id: draft.boardId }, signal);
      const bound = { view_token: opened._meta?.view_token, plan_detail };
      const page = await tools.dispatchUiTool(name, bound, signal);
      expect(page.structuredContent).toMatchObject({ ...plan_detail, total: 34, next_offset: 32 });
      expect(page.structuredContent?.draft_tasks).toHaveLength(32);
      expect((page.structuredContent?.draft_tasks as unknown[])[0]).toEqual({
        key: "one", subject: "First", description: "full body", blocked_by: [], write_scopes: [],
        verify_cmd: null, verify_timeout_seconds: null, review_model: null, max_review_rounds: null, task_id: null,
      });
      expect(JSON.stringify(page.content)).not.toContain("full body");
      await expect(tools.dispatchUiTool(name, { plan_detail }, signal)).rejects.toMatchObject(invalid);
      const args = { workspace_root: workspaceRoot, board_id: draft.boardId, plan_detail };
      expect(await bridge.handleTool(name, args)).toEqual(page.structuredContent);
      const lastRequest = { revision: plan.revision, offset: 32 };
      const last = await tools.dispatchUiTool(name, { ...bound, plan_detail: lastRequest }, signal);
      expect(last.structuredContent).toMatchObject({ ...lastRequest, total: 34, next_offset: null });
      expect(last.structuredContent?.draft_tasks).toHaveLength(2);
      expect((last.structuredContent?.draft_tasks as unknown[])[1]).toEqual({
        key: "last", subject: "Final task", description: "Complete final body\nSecond line",
        blocked_by: ["one", "step-31"], write_scopes: ["src/a", "tests/a"],
        verify_cmd: "npm test -- some-test", verify_timeout_seconds: 103, review_model: "auditor", max_review_rounds: 0, task_id: null,
      });
      expect(await bridge.handleTool(name, { ...args, plan_detail: lastRequest })).toEqual(last.structuredContent);
      expect(JSON.stringify(last.content)).not.toContain("Final task");
      await expect(bridge.handleTool(name, { ...args, plan_detail: { ...plan_detail, offset: 34 } })).rejects.toMatchObject(invalid);
      await expect(tools.dispatchUiTool(name, { ...bound, plan_detail: { ...plan_detail, revision: 99 } }, signal))
        .rejects.toMatchObject({ code: "TEAM_PLAN_STALE_REVISION" });
      await expect(bridge.handleTool(name, { ...args, plan_detail: { ...plan_detail, revision: 99 } }))
        .rejects.toMatchObject({ code: "TEAM_PLAN_STALE_REVISION" });

      const oversized = new TaskBoard({ workspaceRoot, boardId: "oversized-detail" });
      try {
        const scopes = Array.from({ length: 384 }, (_, n) => `docs/${n}/${"界".repeat(242)}`);
        const big = await oversized.proposePlan({ tasks: [{
          key: "big", subject: "Big", description: "A valid plan whose row exceeds the transport page limit", writeScopes: scopes,
        }] });
        await expect(bridge.handleTool(name, {
          ...args, board_id: oversized.boardId, plan_detail: { revision: big.revision, offset: 0 },
        })).rejects.toMatchObject({ code: "TEAM_PLAN_LIMIT_EXCEEDED" });
      } finally {
        await oversized.close();
      }
    } finally {
      remember.mockRestore();
      await bridge.close();
      await draft.close();
    }
  });

  it("projects the matching live turn budget, including zero, and clears missing values", () => {
    const created = 1_700_000_000_000;
    const node: UiNode = { id: "ext:a", label: "a", kind: "external", state: "idle", avatar_key: "a",
      task_ids: [], logs: [], created_at: new Date(created).toISOString() };
    const member = { member_id: node.id, status: "idle", created_at: created };
    const fresh = { ...member, max_turns: 9, budget: { turns: { used: 0, limit: 15 } } };
    expect(applyLiveMemberCapabilities(node, { ...fresh, created_at: created + 1 })).toBe(false);
    expect(node).not.toHaveProperty("turns_used");
    expect(applyLiveMemberCapabilities(node, fresh)).toBe(true);
    expect(node).toMatchObject({ turns_used: 0, max_turns: 15 });
    expect(applyLiveMemberCapabilities(node, member)).toBe(true);
    expect(node).not.toHaveProperty("turns_used");
    expect(node).not.toHaveProperty("max_turns");
  });

  it.each(["MCP", "runtime"])("binds the %s worktree, revision and scopes to a single owner snapshot", async mode => {
    const original = await board.getTask({ taskId });
    const old = { ...original, owner: "ext:old", revision: 3 };
    const newer = { ...original, owner: "ext:new", revision: 4 };
    const getWorktreePath = vi.fn((_board: TaskBoard, owner: string) => owner === old.owner ? board.workspaceRoot : null);
    const tools = registerUiTools({ ...context, currentRuntime: Promise.resolve({ getWorktreePath }) } as unknown as ToolContext);
    const remember = vi.spyOn(recovery, "rememberBoard").mockResolvedValue(undefined);
    const readTask = vi.spyOn(board, "getTask").mockResolvedValueOnce(old).mockResolvedValue(newer);
    try {
      const args = { task_id: taskId, file_path: "src/读 1.txt" };
      const result = mode === "MCP"
        ? (await tools.dispatchUiTool(tool, { ...args,
          view_token: (await tools.dispatchUiTool("team_ui_open", { workspace_root: board.workspaceRoot, board_id: board.boardId }, signal))._meta?.view_token }, signal)).structuredContent
        : await tools.handleRuntimeControlTool(tool, { ...args, workspace_root: board.workspaceRoot, board_id: board.boardId }, signal);
      expect(result).toMatchObject({ revision: old.revision, worktree: true, worktree_path: board.workspaceRoot,
        files: [{ path: args.file_path, status: "M" }] });
      expect(readTask).toHaveBeenCalledOnce();
      expect(getWorktreePath).toHaveBeenCalledWith(board, old.owner);
    } finally {
      readTask.mockRestore();
      remember.mockRestore();
    }
  });

  it("forwards details through the live runtime and validates the offline Sidecar fallback", async () => {
    const { workspaceRoot, boardId } = board;
    const binding = { workspace_root: workspaceRoot, board_id: boardId };
    const args = { ...binding, task_id: taskId, file_path: "src/读 1.txt" };
    const stateDir = ".agent-team";
    const bridge = createSidecarWebBridge({ home, stateDir, env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      const offline = await bridge.handleTool(tool, args);
      expect(offline).toMatchObject({ file_path: args.file_path, revision, files: [{ path: args.file_path, status: "M" }] });
      expect(offline.patch).toContain("+sibling");
      await expect(bridge.handleTool(tool, { ...args, file_path: "other.txt" })).rejects.toMatchObject(invalid);
      await expect(bridge.handleTool(tool, { ...args, file_path: "src/.env" })).rejects.toMatchObject(invalid);
      const handler = vi.fn(dispatch.handleRuntimeControlTool);
      const server = await startRuntimeControlServer({
        workspaceRoot, stateDir, home, version: "0.7.0", handler, describe: () => ({ ...binding, members: [] }),
      });
      try {
        const live = await bridge.handleTool(tool, args);
        expect(handler).toHaveBeenCalledOnce();
        expect(live).toMatchObject({ file_path: args.file_path, revision, patch: offline.patch });
      } finally {
        await server.close();
      }
    } finally {
      await bridge.close();
    }
  });
});

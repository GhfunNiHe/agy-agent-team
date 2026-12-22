/**
 * v0.6.3 worktree regression fixtures: real temporary Git repositories for the
 * task-bound merge confirmation (P1-06/P2-16), net merge-result preflight
 * (P2-04) and live-worktree task diff (P1-07).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { forwardRuntimeControlTool, startRuntimeControlServer } from "../src/runtime-control.js";
import { createSidecarWebBridge } from "../src/sidecar-web-bridge.js";
import { TaskBoard } from "../src/task-board.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiControls } from "../src/tools/ui-controls.js";
import { getScopedTaskDiff } from "../src/ui/task-diff.js";
import { acquireWorktreeMergeLock } from "../src/worktree-merge-lock.js";
import { checkWorktreeMergeConflicts, inspectWorktreeMergeState, mergeWorktreeIntoWorkspace } from "../src/worktree-merge.js";
import type { WorktreeGitRunner } from "../src/worktree-merge.js";
import { WORKTREE_CONFIRMATION_TTL_MS } from "../src/worktree-confirmation.js";
import {
  EXECUTION_SCHEMA,
  executionDirectory,
  readExecutionSnapshot,
  scanExecutionSnapshots,
  writeExecutionSnapshot,
} from "../src/external/execution-registry.js";
import type { ExecutionSnapshot } from "../src/external/execution-registry.js";
import { EXTERNAL_MODEL_PROVIDER_ID } from "../src/external/model-factory.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import type { MemberSnapshot } from "../src/external/runtime.js";

const temp = realpathSync(tmpdir());
const fixtures: string[] = [];
const never = new AbortController().signal;

function modelEntry(modelId: string, allowedTools: readonly string[]): Record<string, unknown> {
  return {
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    modelId,
    allowedTools: [...allowedTools],
  };
}

/** Workspace-scoped models for the retry cases (never a user configuration). */
function writeRetryModels(root: string, tools: readonly string[] = ["read_file", "write_file"]): void {
  const directory = join(root, ".agent-team");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "models.json"), JSON.stringify({
    models: {
      worker: modelEntry("model-worker", tools),
      writer: modelEntry("model-writer", tools),
    },
  }));
}
const redact = (text: string) => text;
const readText = (filePath: string): string => readFileSync(filePath, "utf8").replace(/\r\n/gu, "\n");

function fixture(): string {
  const dir = mkdtempSync(join(temp, "v063-fixture-"));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0).reverse()) {
    expect(dirname(dir)).toBe(temp);
    expect(basename(dir)).toMatch(/^(?:agent-team-)?v063-fixture-[a-zA-Z0-9]+$/u);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(): string {
  const root = fixture();
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "commit.gpgSign", "false");
  writeFileSync(join(root, ".gitignore"), ".agent-team/\n");
  writeFileSync(join(root, "src.txt"), "baseline\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return root;
}

function linked(root: string): string {
  const worktree = join(fixture(), "worktree");
  git(root, "worktree", "add", "--detach", worktree, "HEAD");
  return worktree;
}

function commitChange(worktree: string): string {
  writeFileSync(join(worktree, "src.txt"), "changed\n");
  git(worktree, "commit", "-am", "change");
  return git(worktree, "rev-parse", "HEAD");
}

function makeUiContext(
  board: TaskBoard,
  worktreeFor: (memberId: string) => string | undefined,
  generationFor: (memberId: string) => number = () => 1_000,
  redactForTest = redact,
): ToolContext {
  const runtime = {
    getWorktreePath: (_board: TaskBoard, memberId: string): string | null => worktreeFor(memberId) ?? null,
    status: async (_board: TaskBoard, memberId: string) => ({ member_id: memberId, created_at: generationFor(memberId) }),
    activeWorktreePaths: () => [],
  };
  return {
    assertActive: (_signal: AbortSignal): void => undefined,
    boardFor: async (_args: { workspace_root?: string; board_id?: string }, _signal: AbortSignal) => board,
    externalRuntime: async () => runtime,
    verifyRedactorFor: async (_root: string) => redactForTest,
    currentRuntime: Promise.resolve(runtime),
  } as unknown as ToolContext;
}

function worktreeText(reply: Awaited<ReturnType<ReturnType<typeof registerUiControls>["dispatchUiControl"]>>) {
  const [text] = reply.content;
  if (text?.type !== "text") throw new Error("Missing worktree text fallback.");
  return JSON.parse(text.text) as Record<string, unknown>;
}

describe("task merge confirmations bind the preflight (P1-06/P2-16)", () => {
  it("requires one matching confirmation and keeps main untouched when it is stale or missing", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const task = {
      workspaceRoot,
      stateDir: join(workspaceRoot, ".agent-team"),
      boardId: "v063",
      taskId: "task-1",
      taskRevision: 1,
      owner: "ext:a",
      memberId: "ext:a",
      leaseCreatedAt: 1_000,
    };
    const options = {
      workspaceRoot,
      worktreePath,
      writeScopes: ["src.txt"],
      task,
      strategy: "squash" as const,
    };
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const untouched = () => {
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
    };

    const first = await checkWorktreeMergeConflicts(options);
    expect(first).toMatchObject({
      ok: true,
      available: true,
      can_merge: true,
      scoped: true,
      changed_files: ["src.txt"],
      out_of_scope_files: [],
    });
    expect(first.historical_changed_files).toContain("src.txt");
    expect(first.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);
    expect(first.confirmation_expires_at).toEqual(expect.any(String));

    await expect(mergeWorktreeIntoWorkspace({ ...options, confirmed: true }))
      .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { confirmation: "missing" } });
    untouched();

    await expect(mergeWorktreeIntoWorkspace({
      ...options,
      strategy: "merge",
      confirmed: true,
      confirmationId: first.confirmation_id,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["strategy"] } });
    untouched();

    const second = await checkWorktreeMergeConflicts(options);
    await expect(mergeWorktreeIntoWorkspace({
      ...options,
      task: { ...task, taskRevision: 2 },
      confirmed: true,
      confirmationId: second.confirmation_id,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["task_revision"] } });
    untouched();

    const third = await checkWorktreeMergeConflicts(options);
    await expect(mergeWorktreeIntoWorkspace({
      ...options,
      task: { ...task, owner: "ext:b", memberId: "ext:b" },
      confirmed: true,
      confirmationId: third.confirmation_id,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["owner", "member_id"] } });
    untouched();

    // A token is bound to the complete board key (repository + state directory +
    // member generation), not only to boardId and the resolved path.
    const otherRepo = fixture();
    const mismatched = await checkWorktreeMergeConflicts({ ...options, task: { ...task, workspaceRoot: otherRepo } });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.can_merge).toBe(false);
    expect(mismatched.message).toContain("仓库");
    await expect(mergeWorktreeIntoWorkspace({
      ...options, task: { ...task, workspaceRoot: otherRepo }, confirmed: true,
    })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    untouched();

    const stateScoped = await checkWorktreeMergeConflicts(options);
    await expect(mergeWorktreeIntoWorkspace({
      ...options,
      task: { ...task, stateDir: join(workspaceRoot, ".other-state") },
      confirmed: true,
      confirmationId: stateScoped.confirmation_id,
    })).rejects.toMatchObject({
      code: "TEAM_CONFLICT",
      details: { confirmation: "stale", changed: ["state_dir"] },
    });
    untouched();

    const leaseScoped = await checkWorktreeMergeConflicts(options);
    await expect(mergeWorktreeIntoWorkspace({
      ...options,
      task: { ...task, leaseCreatedAt: 2_000 },
      confirmed: true,
      confirmationId: leaseScoped.confirmation_id,
    })).rejects.toMatchObject({
      code: "TEAM_CONFLICT",
      details: { confirmation: "stale", changed: ["lease_generation"] },
    });
    untouched();

    const fourth = await checkWorktreeMergeConflicts(options);
    const merged = await mergeWorktreeIntoWorkspace({ ...options, confirmed: true, confirmationId: fourth.confirmation_id });
    expect(merged).toMatchObject({ merged: true, strategy: "squash" });
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");

    await expect(mergeWorktreeIntoWorkspace({ ...options, confirmed: true, confirmationId: fourth.confirmation_id }))
      .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
  }, 30_000);
});

describe("merge preflight uses the net merge result (P2-04)", () => {
  it("does not resurrect a squash-merged change and attributes only the new commit", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    writeFileSync(join(worktreePath, "a.txt"), "a\n");
    git(worktreePath, "add", "a.txt");
    git(worktreePath, "commit", "-m", "add a");

    const firstMerge = await mergeWorktreeIntoWorkspace({ workspaceRoot, worktreePath, strategy: "squash", confirmed: true });
    expect(firstMerge.merged).toBe(true);
    if (git(workspaceRoot, "status", "--porcelain") !== "") git(workspaceRoot, "commit", "-m", "squash a");
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");

    const afterSquash = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["a.txt"] });
    expect(afterSquash).toMatchObject({ ok: true, can_merge: false, changed_files: [], out_of_scope_files: [] });
    expect(afterSquash.historical_changed_files).toContain("a.txt");
    expect(afterSquash.message).toContain("净内容一致");

    writeFileSync(join(worktreePath, "b.txt"), "b\n");
    git(worktreePath, "add", "b.txt");
    git(worktreePath, "commit", "-m", "add b");

    const onlyA = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["a.txt"] });
    expect(onlyA.changed_files).toEqual(["b.txt"]);
    expect(onlyA.out_of_scope_files).toEqual(["b.txt"]);
    expect(onlyA.can_merge).toBe(false);

    const both = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["a.txt", "b.txt"] });
    expect(both).toMatchObject({ ok: true, can_merge: true, out_of_scope_files: [] });
    expect(both.changed_files).toEqual(["b.txt"]);

    const merged = await mergeWorktreeIntoWorkspace({
      workspaceRoot,
      worktreePath,
      writeScopes: ["a.txt", "b.txt"],
      strategy: "squash",
      confirmed: true,
    });
    expect(merged.merged).toBe(true);
    expect(readText(join(workspaceRoot, "b.txt"))).toBe("b\n");
    expect(readText(join(workspaceRoot, "a.txt"))).toBe("a\n");
  }, 30_000);
});

type GitCall = { ok: boolean; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };

/** Real Git with the same bounded argv shape, used by the injected test runner. */
function realGitCall(cwd: string, args: readonly string[]): GitCall {
  try {
    const stdout = execFileSync("git", ["-c", "core.hooksPath=", ...args], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, exitCode: 0, timedOut: false, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number | null; stdout?: string; stderr?: string };
    return {
      ok: false,
      exitCode: typeof failure.status === "number" ? failure.status : null,
      timedOut: false,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? ""),
    };
  }
}

/**
 * Runs the real Git command, then reports the intercepted call as a timeout so the
 * fail-closed verification path is exercised with the workspace state Git really
 * produced. The default timeout constant and argv are never extended.
 */
function timeoutAfterCall(match: (args: readonly string[]) => boolean): {
  gitRunner: WorktreeGitRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const gitRunner: WorktreeGitRunner = async (cwd, args) => {
    calls.push([...args]);
    const result = realGitCall(cwd, args);
    if (!match(args)) return result;
    return { ...result, ok: false, exitCode: null, timedOut: true };
  };
  return { gitRunner, calls };
}

describe("merge results distinguish committed, staged and failed outcomes (R19)", () => {
  it("reports a merge commit as committed and leaves a clean main workspace", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const merged = await mergeWorktreeIntoWorkspace({ workspaceRoot, worktreePath, strategy: "merge", confirmed: true });
    expect(merged).toMatchObject({
      merged: true,
      strategy: "merge",
      outcome: "committed",
      committed: true,
      staged: false,
      manual_cleanup_required: false,
      worktree_path: resolve(worktreePath),
    });
    expect(merged.commit_failed).toBeUndefined();
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
  }, 15_000);

  it("reports a squash with a commit message as committed", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const merged = await mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, strategy: "squash", confirmed: true, commitMessage: "squash handoff R19",
    });
    expect(merged).toMatchObject({
      merged: true,
      strategy: "squash",
      outcome: "committed",
      committed: true,
      staged: false,
      manual_cleanup_required: true,
      worktree_path: resolve(worktreePath),
    });
    expect(merged.commit_failed).toBeUndefined();
    expect(merged.message).toContain("已通过 squash 合入并提交");
    expect(merged.message).toContain("git worktree remove");
    expect(git(workspaceRoot, "log", "-1", "--pretty=%s")).toBe("squash handoff R19");
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
  }, 15_000);

  it("reports a bare squash as staged and keeps the manual cleanup step", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const merged = await mergeWorktreeIntoWorkspace({ workspaceRoot, worktreePath, strategy: "squash", confirmed: true });
    expect(merged).toMatchObject({
      merged: true,
      strategy: "squash",
      outcome: "staged",
      committed: false,
      staged: true,
      manual_cleanup_required: true,
    });
    expect(merged.commit_failed).toBeUndefined();
    expect(merged.message).toContain("尚未提交");
    expect(merged.message).toContain("git status");
    expect(merged.message).toContain("git worktree remove");
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "diff", "--cached", "--name-only")).toBe("src.txt");
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
  }, 15_000);

  it("reports a failed squash commit as staged with the failure reason, never as committed", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const calls: string[][] = [];
    const gitRunner: WorktreeGitRunner = async (cwd, args) => {
      calls.push([...args]);
      if (args[0] === "commit") {
        return { ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "fatal: 提交被拒绝（R19 测试）" };
      }
      return realGitCall(cwd, args);
    };
    const merged = await mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, strategy: "squash", confirmed: true, commitMessage: "R19 must not commit", gitRunner,
    });
    expect(merged).toMatchObject({
      merged: true,
      outcome: "staged",
      committed: false,
      staged: true,
      commit_failed: true,
      manual_cleanup_required: true,
    });
    expect(merged.message).toContain("尚未提交");
    expect(merged.message).toContain("fatal: 提交被拒绝（R19 测试）");
    expect(merged.message).toContain("git status");
    expect(merged.message).toContain("git worktree remove");
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "log", "-1", "--pretty=%s")).not.toBe("R19 must not commit");
    expect(git(workspaceRoot, "diff", "--cached", "--name-only")).toBe("src.txt");
    expect(calls.filter((args) => args[0] === "commit")).toHaveLength(1);
  }, 15_000);

  it("reports a definite merge failure as failed and mutates nothing", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const gitRunner: WorktreeGitRunner = async (cwd, args) => {
      if (args[0] === "merge") {
        return { ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "fatal: 合入被拒绝（R19 测试）" };
      }
      return realGitCall(cwd, args);
    };
    await expect(mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, strategy: "merge", confirmed: true, gitRunner,
    })).rejects.toMatchObject({
      code: "TEAM_CONFLICT",
      details: { outcome: "failed", stage: "merge" },
    });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
  }, 15_000);

  it("verifies the main workspace read-only after a merge timeout without retrying or rolling back", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    const worktreeHead = commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const { gitRunner, calls } = timeoutAfterCall((args) => args[0] === "merge");
    const failure = await mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, strategy: "squash", confirmed: true, gitRunner,
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({
      code: "TEAM_CONFLICT",
      details: {
        outcome: "uncertain",
        timed_out: true,
        stage: "merge",
        no_auto_retry: true,
        no_force_rollback: true,
      },
    });
    expect((failure as Error).message).toContain("结果待核实");
    expect((failure as Error).message).toContain("切勿自动重试或强制回滚");
    const verification = (failure as {
      details: {
        verification: {
          expected_main_head: string;
          current_main_head: string | null;
          main_head_changed: boolean;
          staged_files: string[];
          dirty_files: string[];
          merge_in_progress: boolean;
          squash_msg_present: boolean;
        };
      };
    }).details.verification;
    expect(verification.expected_main_head).toBe(before);
    expect(verification.current_main_head).toBe(before);
    expect(verification.main_head_changed).toBe(false);
    expect(verification.staged_files).toEqual(["src.txt"]);
    expect(verification.dirty_files).toContain("src.txt");
    expect(verification.merge_in_progress).toBe(false);
    expect(verification.squash_msg_present).toBe(true);
    // The real squash stays staged: nothing was retried, rolled back or reset.
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "diff", "--cached", "--name-only")).toBe("src.txt");
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    expect(git(worktreePath, "rev-parse", "HEAD")).toBe(worktreeHead);
    expect(existsSync(worktreePath)).toBe(true);
    expect(calls.filter((args) => args[0] === "merge")).toHaveLength(1);
    expect(calls.some((args) => args[0] === "reset" || args[0] === "checkout" || args.includes("--abort"))).toBe(false);
  }, 15_000);

  it("verifies the main workspace read-only after a commit timeout without resetting the squash", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const { gitRunner, calls } = timeoutAfterCall((args) => args[0] === "commit");
    const failure = await mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, strategy: "squash", confirmed: true, commitMessage: "squash timed out R19", gitRunner,
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({
      code: "TEAM_CONFLICT",
      details: {
        outcome: "uncertain",
        timed_out: true,
        stage: "commit",
        no_auto_retry: true,
        no_force_rollback: true,
      },
    });
    const verification = (failure as {
      details: {
        verification: {
          expected_main_head: string;
          current_main_head: string | null;
          main_head_changed: boolean;
          staged_files: string[];
          merge_in_progress: boolean;
        };
      };
    }).details.verification;
    const after = git(workspaceRoot, "rev-parse", "HEAD");
    expect(verification.expected_main_head).toBe(before);
    expect(verification.current_main_head).toBe(after);
    expect(after).not.toBe(before);
    expect(verification.main_head_changed).toBe(true);
    expect(verification.staged_files).toEqual([]);
    expect(verification.merge_in_progress).toBe(false);
    // The commit really happened and is never reverted by the failure path.
    expect(git(workspaceRoot, "log", "-1", "--pretty=%s")).toBe("squash timed out R19");
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
    expect(calls.filter((args) => args[0] === "commit")).toHaveLength(1);
    expect(calls.some((args) => args[0] === "reset" || args[0] === "checkout" || args.includes("--abort"))).toBe(false);
  }, 15_000);

  it("verifies non-fast-forward merge ancestry and refuses to report committed when --no-commit leaves MERGE_HEAD (R19 P1-2)", async () => {
    // 1) Normal non-fast-forward merge with diverging non-conflicting commits reports committed.
    const normalRoot = repository();
    const normalWt = linked(normalRoot);
    writeFileSync(join(normalRoot, "main-only.txt"), "main\n");
    git(normalRoot, "add", "main-only.txt");
    git(normalRoot, "commit", "-m", "main diverge");
    writeFileSync(join(normalWt, "wt-only.txt"), "wt\n");
    git(normalWt, "add", "wt-only.txt");
    git(normalWt, "commit", "-m", "wt diverge");
    const normalMerged = await mergeWorktreeIntoWorkspace({
      workspaceRoot: normalRoot, worktreePath: normalWt, strategy: "merge", confirmed: true,
    });
    expect(normalMerged).toMatchObject({ merged: true, strategy: "merge", outcome: "committed", committed: true, staged: false });
    expect(git(normalRoot, "status", "--porcelain")).toBe("");

    // 2) branch.<name>.mergeOptions=--no-commit exits 0 without committing: must report uncertain, never committed.
    const noCommitRoot = repository();
    const noCommitWt = linked(noCommitRoot);
    const branch = git(noCommitRoot, "rev-parse", "--abbrev-ref", "HEAD");
    git(noCommitRoot, "config", `branch.${branch}.mergeOptions`, "--no-commit");
    writeFileSync(join(noCommitRoot, "main-only.txt"), "main\n");
    git(noCommitRoot, "add", "main-only.txt");
    git(noCommitRoot, "commit", "-m", "main diverge");
    const beforeHead = git(noCommitRoot, "rev-parse", "HEAD");
    writeFileSync(join(noCommitWt, "wt-only.txt"), "wt\n");
    git(noCommitWt, "add", "wt-only.txt");
    git(noCommitWt, "commit", "-m", "wt diverge");

    const failure = await mergeWorktreeIntoWorkspace({
      workspaceRoot: noCommitRoot, worktreePath: noCommitWt, strategy: "merge", confirmed: true,
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({
      code: "TEAM_CONFLICT",
      details: {
        outcome: "uncertain",
        stage: "merge",
        no_auto_retry: true,
        no_force_rollback: true,
        worktree_head_merged: false,
        verification: {
          expected_main_head: beforeHead,
          current_main_head: beforeHead,
          main_head_changed: false,
          merge_in_progress: true,
          probe_errors: [],
        },
      },
    });
    // Main workspace stays unrolled-back with MERGE_HEAD and staged file intact for human inspection.
    expect(git(noCommitRoot, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(noCommitRoot, "diff", "--cached", "--name-only")).toContain("wt-only.txt");
  }, 20_000);

  it("reports null and probe_errors instead of clean/false when read-only verification probes fail (R19 P2-1)", async () => {
    const workspaceRoot = repository();
    const expectedHead = git(workspaceRoot, "rev-parse", "HEAD");
    const failingGit: WorktreeGitRunner = async (_cwd, _args) => ({
      ok: false, exitCode: null, timedOut: true, stdout: "", stderr: "probe timed out",
    });
    const verification = await inspectWorktreeMergeState(workspaceRoot, expectedHead, 1_000, failingGit);
    expect(verification.current_main_head).toBeNull();
    expect(verification.main_head_changed).toBeNull();
    expect(verification.staged_files).toBeNull();
    expect(verification.dirty_files).toBeNull();
    expect(verification.merge_in_progress).toBeNull();
    expect(verification.squash_msg_present).toBeNull();
    expect(verification.probe_errors).toEqual(["head", "staged_files", "dirty_files", "merge_head", "squash_msg"]);

    // Non-ENOENT stat errors on MERGE_HEAD / SQUASH_MSG must yield null + probe_errors, never false.
    const nonEnoentGit: WorktreeGitRunner = async (_cwd, args) => {
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { ok: true, exitCode: 0, timedOut: false, stdout: `${expectedHead}\n`, stderr: "" };
      if (args[0] === "diff") return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      if (args[0] === "status") return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--git-path") {
        // NUL byte in path triggers ERR_INVALID_ARG_VALUE (non-ENOENT) from statSync across all OSes.
        return { ok: true, exitCode: 0, timedOut: false, stdout: `.git/${args[2]}\0invalid\n`, stderr: "" };
      }
      return { ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "unexpected" };
    };
    const statFailed = await inspectWorktreeMergeState(workspaceRoot, expectedHead, 1_000, nonEnoentGit);
    expect(statFailed.current_main_head).toBe(expectedHead);
    expect(statFailed.main_head_changed).toBe(false);
    expect(statFailed.merge_in_progress).toBeNull();
    expect(statFailed.squash_msg_present).toBeNull();
    expect(statFailed.probe_errors).toEqual(["merge_head", "squash_msg"]);
  }, 10_000);

  it("reports uncertain when a forwarded team_ui_worktree_merge times out after dispatch, but keeps offline error when not dispatched (R19 P1-1)", async () => {
    const home = fixture();
    const workspaceRoot = repository();
    const head = git(workspaceRoot, "rev-parse", "HEAD");
    writeFileSync(join(workspaceRoot, "src.txt"), "pending merge\n");
    git(workspaceRoot, "add", "src.txt");
    const before = git(workspaceRoot, "status", "--porcelain");
    let dispatches = 0;
    let releaseHandler: (() => void) | undefined;
    const server = await startRuntimeControlServer({
      version: "0.6.3",
      workspaceRoot,
      home,
      handler: async (toolName) => {
        if (toolName === "team_ui_worktree_merge") {
          dispatches++;
          await new Promise<void>((resolveWait) => { releaseHandler = resolveWait; });
        }
        return {};
      },
    });
    try {
      const failure = await forwardRuntimeControlTool(
        "team_ui_worktree_merge",
        { workspace_root: workspaceRoot, board_id: "b", task_id: "task-1", strategy: "squash", confirmed: true },
        { workspaceRoot, home, timeoutMs: 250 },
      ).then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({
        code: "TEAM_CONFLICT",
        details: {
          outcome: "uncertain",
          timed_out: true,
          forwarded: true,
          no_auto_retry: true,
          no_force_rollback: true,
          verification: {
            expected_main_head: "", current_main_head: head, main_head_changed: null,
            staged_files: ["src.txt"], dirty_files: ["src.txt"],
            merge_in_progress: false, squash_msg_present: false, probe_errors: [],
          },
        },
      });
      expect(dispatches).toBe(1);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(head);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe(before);
      expect((failure as Error).message).toContain("合入结果待核实");
      expect((failure as Error).message).toContain("切勿自动重试或强制回滚");
    } finally {
      releaseHandler?.();
      await server.close();
    }

    // Without a live control server (request never dispatched), it still reports runtime unavailable.
    const offline = await forwardRuntimeControlTool(
      "team_ui_worktree_merge",
      { workspace_root: workspaceRoot, board_id: "b", task_id: "task-1", strategy: "squash", confirmed: true },
      { workspaceRoot, home, timeoutMs: 250 },
    ).then(() => undefined, (error: unknown) => error);
    expect(offline).toMatchObject({ code: "TEAM_RUNTIME_UNAVAILABLE", details: { runtime_connected: false } });
  }, 15_000);
});

describe("merge preflight refuses stale, dirty, conflicting and out-of-scope changes (R19)", () => {
  function boundOptions(workspaceRoot: string, worktreePath: string) {
    return {
      workspaceRoot,
      worktreePath,
      writeScopes: ["src.txt"],
      strategy: "squash" as const,
      task: {
        workspaceRoot,
        stateDir: join(workspaceRoot, ".agent-team"),
        boardId: "v063-r19",
        taskId: "task-r19",
        taskRevision: 1,
        owner: "ext:r19",
        memberId: "ext:r19",
        leaseCreatedAt: 1_000,
      },
    };
  }

  it("invalidates the confirmation when the worktree HEAD or the main HEAD moves after it", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const options = boundOptions(workspaceRoot, worktreePath);
    const first = await checkWorktreeMergeConflicts(options);
    expect(first.can_merge).toBe(true);
    writeFileSync(join(worktreePath, "src.txt"), "changed again\n");
    git(worktreePath, "commit", "-am", "change again");
    await expect(mergeWorktreeIntoWorkspace({ ...options, confirmed: true, confirmationId: first.confirmation_id }))
      .rejects.toMatchObject({
        code: "TEAM_CONFLICT",
        details: { confirmation: "stale", changed: ["worktree_head"] },
      });
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

    const mainRoot = repository();
    const mainTree = linked(mainRoot);
    commitChange(mainTree);
    const mainOptions = boundOptions(mainRoot, mainTree);
    const second = await checkWorktreeMergeConflicts(mainOptions);
    expect(second.can_merge).toBe(true);
    const mainHead = git(mainRoot, "rev-parse", "HEAD");
    writeFileSync(join(mainRoot, "main-only.txt"), "main side\n");
    git(mainRoot, "add", "main-only.txt");
    git(mainRoot, "commit", "-m", "main side commit");
    await expect(mergeWorktreeIntoWorkspace({ ...mainOptions, confirmed: true, confirmationId: second.confirmation_id }))
      .rejects.toMatchObject({
        code: "TEAM_CONFLICT",
        details: { confirmation: "stale", changed: ["main_head"] },
      });
    expect(git(mainRoot, "log", "-1", "--pretty=%s")).toBe("main side commit");
    expect(git(mainRoot, "rev-parse", "HEAD")).not.toBe(mainHead);
    expect(readText(join(mainRoot, "src.txt"))).toBe("baseline\n");

    const revisionRoot = repository();
    const revisionTree = linked(revisionRoot);
    commitChange(revisionTree);
    const revisionOptions = boundOptions(revisionRoot, revisionTree);
    const third = await checkWorktreeMergeConflicts(revisionOptions);
    expect(third.can_merge).toBe(true);
    await expect(mergeWorktreeIntoWorkspace({
      ...revisionOptions,
      task: { ...revisionOptions.task, taskRevision: revisionOptions.task.taskRevision + 1 },
      confirmed: true,
      confirmationId: third.confirmation_id,
    })).rejects.toMatchObject({
      code: "TEAM_CONFLICT",
      details: { confirmation: "stale", changed: ["task_revision"] },
    });
    expect(git(revisionRoot, "status", "--porcelain")).toBe("");
  }, 20_000);

  it("treats the five-minute confirmation as expired and consumed after the TTL", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const options = boundOptions(workspaceRoot, worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const preflight = await checkWorktreeMergeConflicts(options);
    expect(preflight.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);
    expect(WORKTREE_CONFIRMATION_TTL_MS).toBe(5 * 60_000);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + WORKTREE_CONFIRMATION_TTL_MS + 1_000);
    try {
      await expect(mergeWorktreeIntoWorkspace({
        ...options, confirmed: true, confirmationId: preflight.confirmation_id,
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "expired" } });
    } finally {
      clock.mockRestore();
    }
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
    await expect(mergeWorktreeIntoWorkspace({
      ...options, confirmed: true, confirmationId: preflight.confirmation_id,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
  }, 20_000);

  it("refuses a dirty main workspace or worktree instead of merging", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    writeFileSync(join(workspaceRoot, "scratch.txt"), "dirty\n");
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const dirtyMain = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["src.txt"] });
    expect(dirtyMain).toMatchObject({ ok: true, can_merge: false, main_dirty: true });
    expect(dirtyMain.message).toContain("主工作区");
    await expect(mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, writeScopes: ["src.txt"], strategy: "merge", confirmed: true,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

    rmSync(join(workspaceRoot, "scratch.txt"), { force: true });
    writeFileSync(join(worktreePath, "src.txt"), "uncommitted\n");
    const dirtyTree = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["src.txt"] });
    expect(dirtyTree).toMatchObject({ ok: true, can_merge: false, worktree_dirty: true });
    expect(dirtyTree.message).toContain("Worktree");
  }, 20_000);

  it("refuses a conflicting worktree and never leaves a half-merge in the main tree", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    writeFileSync(join(workspaceRoot, "src.txt"), "main edit\n");
    git(workspaceRoot, "commit", "-am", "main edit");
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const conflict = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["src.txt"] });
    expect(conflict).toMatchObject({ ok: true, has_conflicts: true, can_merge: false });
    expect(conflict.conflict_files).toContain("src.txt");
    await expect(mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, writeScopes: ["src.txt"], strategy: "merge", confirmed: true,
    })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { conflict_files: ["src.txt"] } });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("main edit\n");
    expect(existsSync(join(workspaceRoot, ".git", "MERGE_HEAD"))).toBe(false);
  }, 20_000);

  it("refuses an out-of-scope change without touching the main tree", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    writeFileSync(join(worktreePath, "src.txt"), "outside scope\n");
    git(worktreePath, "commit", "-am", "outside scope");
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const preflight = await checkWorktreeMergeConflicts({ workspaceRoot, worktreePath, writeScopes: ["docs"] });
    expect(preflight).toMatchObject({ ok: true, can_merge: false, out_of_scope_files: ["src.txt"] });
    await expect(mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, writeScopes: ["docs"], strategy: "merge", confirmed: true,
    })).rejects.toMatchObject({ code: "TEAM_INVALID_WRITE_SCOPE", details: { out_of_scope_files: ["src.txt"] } });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
    expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
  }, 20_000);
});

describe("task diff reads the live member worktree (P1-07)", () => {
  it("shows member changes from the worktree while the main workspace stays clean", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    writeFileSync(join(worktreePath, "src.txt"), "worktree only\n");
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-diff", stateDir: ".agent-team" });
    try {
      const task = await board.createTask({ subject: "Worktree diff", description: "Read the live tree", writeScopes: ["src.txt"] });
      const live = await getScopedTaskDiff(board, { taskId: task.id, worktreePath, includeDescription: true, redact });
      expect(live).toMatchObject({ available: true, scoped: true, worktree: true, revision: task.revision });
      expect(live.worktree_path).toBe(resolve(worktreePath));
      expect(live.files.map((file) => file.path)).toContain("src.txt");
      expect(live.patch).toContain("+worktree only");

      const main = await getScopedTaskDiff(board, { taskId: task.id });
      expect(main).toMatchObject({ available: true, scoped: true, worktree: false, files: [] });
      expect(main.worktree_path).toBeUndefined();
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
    } finally {
      await board.close();
    }
  }, 15_000);

  it("resolves the task diff through the runtime control dispatch", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    writeFileSync(join(worktreePath, "src.txt"), "worktree only\n");
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-diff-ui", stateDir: ".agent-team" });
    try {
      const task = await board.createTask({ subject: "UI diff", description: "Read the live tree", writeScopes: ["src.txt"] });
      await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member" });
      const controls = registerUiControls(
        makeUiContext(board, (memberId) => (memberId === "ext:a" ? worktreePath : undefined)),
        () => board,
      );
      const result = await controls.handleRuntimeControlTool("team_ui_task_diff", {
        workspace_root: workspaceRoot,
        board_id: "v063-diff-ui",
        task_id: task.id,
      }, never);
      expect(result).toMatchObject({ available: true, scoped: true, worktree: true, revision: task.revision + 1 });
      expect(result.worktree_path).toBe(resolve(worktreePath));
      expect(result.files).toEqual([{ path: "src.txt", status: "M" }]);
      expect(result.patch).toContain("+worktree only");
    } finally {
      await board.close();
    }
  }, 15_000);
});

describe("ui worktree controls enforce acceptance and live ownership", () => {
  it("rejects unaccepted tasks, stale confirmations and tasks without a live worktree", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-ui", stateDir: ".agent-team" });
    try {
      const task = await board.createTask({
        subject: "Task merge",
        description: "Bound merge",
        writeScopes: ["src.txt"],
        reviewModel: "v063-review",
      });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      const completed = await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      expect(completed).toMatchObject({ status: "completed", review_status: "in_review" });

      const context = makeUiContext(board, (memberId) => (memberId === "ext:a" ? worktreePath : undefined));
      const controls = registerUiControls(context, () => board);
      const call = (name: string, args: Record<string, unknown>) => controls.handleRuntimeControlTool(
        name,
        { workspace_root: workspaceRoot, board_id: "v063-ui", ...args },
        never,
      );
      const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
      const expectMainUntouched = () => {
        expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
        expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
        expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
      };

      await expect(call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", message: expect.stringContaining("验收") });
      await expect(call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:other" }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });

      const reviewed = await board.updateTask({
        taskId: task.id, expectedRevision: completed.revision, action: "review", caller: "lead", callerRole: "lead", reviewVerdict: "approved",
      });
      const reviewedTask = reviewed as { revision: number; review_accepted_revision?: number };
      expect(reviewedTask.review_accepted_revision).toBe(reviewedTask.revision);

      const first = await call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      expect(first).toMatchObject({ ok: true, can_merge: true, scoped: true, changed_files: ["src.txt"] });
      expect(first.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);

      await expect(call("team_ui_worktree_merge", { task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { confirmation: "missing" } });
      expectMainUntouched();

      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "merge", confirmed: true, confirmation_id: first.confirmation_id,
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["strategy"] } });
      expectMainUntouched();

      const second = await call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      expect(second.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);
      writeFileSync(join(workspaceRoot, "other.txt"), "other\n");
      git(workspaceRoot, "add", "other.txt");
      git(workspaceRoot, "commit", "-m", "advance main");
      const advanced = git(workspaceRoot, "rev-parse", "HEAD");
      expect(advanced).not.toBe(mainHead);
      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: second.confirmation_id,
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["main_head"] } });
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(advanced);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");

      const appCall = (name: string, args: Record<string, unknown>) =>
        controls.dispatchUiControl(name, { view_token: "a".repeat(43), ...args }, never);
      const pathOnly = await appCall("team_ui_worktree_check", { member_id: "ext:a", path_only: true });
      expect(worktreeText(pathOnly)).toEqual({ worktree_path: worktreePath });
      const checked = await appCall("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      const third = worktreeText(checked);
      expect(third).toMatchObject({ ok: true, can_merge: true, worktree_head: expect.any(String),
        changed_files: ["src.txt"], conflict_files: [], out_of_scope_files: [] });
      expect(checked.structuredContent).toMatchObject({ main_head: advanced, historical_changed_files: ["src.txt"], committed_changed_files: ["src.txt"],
        confirmation_id: third.confirmation_id, confirmation_expires_at: third.confirmation_expires_at });
      expect(third).not.toHaveProperty("historical_changed_files");
      expect(third).not.toHaveProperty("committed_changed_files");
      expect(third.confirmation_expires_at).toEqual(expect.any(String));
      expect(third.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);
      const mergeReply = await appCall("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: third.confirmation_id,
      });
      expect(mergeReply.structuredContent).toMatchObject({ strategy: "squash", changed_files: ["src.txt"], worktree_path: worktreePath });
      const merged = worktreeText(mergeReply);
      expect(merged).toMatchObject({ merged: true, outcome: "staged", message: expect.any(String) });
      expect(merged).not.toHaveProperty("worktree_path");
      expect(merged).not.toHaveProperty("changed_files");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");

      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: third.confirmation_id,
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });

      const ghost = await board.createTask({ subject: "Ghost merge", description: "No live tree", writeScopes: ["src.txt"] });
      const ghostClaim = await board.updateTask({
        taskId: ghost.id, expectedRevision: ghost.revision, action: "claim", caller: "ext:ghost", callerRole: "member",
      });
      await board.updateTask({
        taskId: ghost.id, expectedRevision: ghostClaim.revision, action: "complete", caller: "ext:ghost", callerRole: "member",
      });
      const ghostError = await call("team_ui_worktree_check", { task_id: ghost.id, member_id: "ext:ghost", worktree_path: worktreePath })
        .then(() => undefined, (error: unknown) => error);
      expect(ghostError).toBeInstanceOf(Error);
      expect(String((ghostError as Error).message)).toContain("没有活动工作树");
    } finally {
      await board.close();
    }
  }, 30_000);

  it.each([
    { path: "sk-fixturePrivatePath22.txt", checkout: "worktree", display: "[redacted]" },
    { path: "ghp_" + "g".repeat(20) + ".txt", checkout: "worktree", display: "[redacted]" },
    { path: "AIza" + "a".repeat(20) + ".txt", checkout: "worktree", display: "[redacted]" },
    { path: "workspace-private-filename.txt", checkout: "worktree", display: "[redacted]" },
    { path: "src.txt", checkout: "sk-fixturePrivateCheckout22", display: "src.txt" },
  ])("refuses text-only confirmation for $path in $checkout when a path is withheld", async ({ path: changedPath, checkout, display }) => {
    const workspaceRoot = repository();
    const worktreePath = join(fixture(), checkout);
    git(workspaceRoot, "worktree", "add", "--detach", worktreePath, "HEAD");
    const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
    writeFileSync(join(worktreePath, changedPath), "fixture\n");
    git(worktreePath, "add", "--", changedPath);
    git(worktreePath, "commit", "-m", "change");
    const board = new TaskBoard({ workspaceRoot, boardId: "text-worktree" });
    try {
      const task = await board.createTask({ subject: "Scoped merge", description: "Fixture", writeScopes: [changedPath] });
      const claimed = await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member" });
      const completed = await board.updateTask({ taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member" });
      expect(completed).toMatchObject({ status: "completed" });
      const context = makeUiContext(board, id => id === "ext:a" ? worktreePath : undefined, undefined,
        text => text.replaceAll("workspace-private-filename", "[redacted]"));
      const controls = registerUiControls(context, () => board);
      const reply = await controls.dispatchUiControl("team_ui_worktree_check", {
        view_token: "a".repeat(43), task_id: task.id, member_id: "ext:a", strategy: "squash",
      }, never);
      expect(reply.structuredContent).toMatchObject({ ok: true, can_merge: true, changed_files: [changedPath],
        confirmation_id: expect.stringMatching(/^wtc_[0-9a-f]{32}$/u), confirmation_expires_at: expect.any(String) });
      const fallback = worktreeText(reply);
      expect(fallback).toMatchObject({ ok: true, can_merge: false, changed_files: [display], message: expect.stringContaining("withheld") });
      expect(fallback).not.toHaveProperty("message_i18n");
      expect(fallback).not.toHaveProperty("confirmation_id");
      expect(fallback).not.toHaveProperty("confirmation_expires_at");
      expect(JSON.stringify(fallback)).not.toContain(display === "[redacted]" ? changedPath : checkout);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
    } finally { await board.close(); }
  }, 30_000);

  it("omits unsafe path-only replies and GC checkout paths from text", async () => {
    const workspaceRoot = repository();
    const worktreePath = join(fixture(), "agent-team-sk-fixtureOldCheckout32", "worktree");
    git(workspaceRoot, "worktree", "add", "--detach", worktreePath, "HEAD");
    const board = new TaskBoard({ workspaceRoot, boardId: "check-gc" });
    try {
      const controls = registerUiControls(makeUiContext(board, () => worktreePath), () => board);
      const view_token = "a".repeat(43);
      const pathOnly = await controls.dispatchUiControl("team_ui_worktree_check", { view_token, member_id: "ext:a", path_only: true }, never);
      expect(pathOnly.structuredContent).toEqual({ worktree_path: worktreePath });
      expect(worktreeText(pathOnly)).toEqual({ worktree_path: null });
      const gc = await controls.dispatchUiControl("team_ui_worktree_gc", { view_token, dry_run: true }, never);
      expect(gc.structuredContent).toMatchObject({ pruned: false, skipped_paths: expect.arrayContaining([worktreePath]) });
      expect(worktreeText(gc)).toMatchObject({ pruned: false, message: expect.any(String) });
      expect(worktreeText(gc)).not.toHaveProperty("skipped_paths");
      expect(worktreeText(gc)).not.toHaveProperty("removed_paths");
      expect(JSON.stringify(gc.content)).not.toContain("fixtureOldCheckout32");
    } finally { await board.close(); }
  });
});

describe("sidecar bridge keeps task merges behind the runtime (P1-06)", () => {
  it("denies path-only preflight and merge for unaccepted work without touching either checkout", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    const original = git(workspaceRoot, "rev-parse", "HEAD");
    const change = commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "sidecar" });
    const bridge = createSidecarWebBridge({ home: fixture(), env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      const task = await board.createTask({
        subject: "Pending acceptance", description: "Review required", writeScopes: ["src.txt"], reviewModel: "v063-review",
      });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:author", callerRole: "member",
      });
      const pending = await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:author", callerRole: "member",
      });
      expect(pending).toMatchObject({ status: "completed", accepted: false });
      await writeForeignExecution(board, { member_id: "ext:author", workspace_mode: "worktree", workspace_path: worktreePath });
      const args = { workspace_root: workspaceRoot, board_id: board.boardId, worktree_path: worktreePath };
      await expect(bridge.handleTool("team_ui_worktree_check", args)).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
      await expect(bridge.handleTool("team_ui_worktree_merge", { ...args, confirmed: true }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT" });
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(original);
      expect(git(worktreePath, "rev-parse", "HEAD")).toBe(change);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(git(worktreePath, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
      expect(readText(join(worktreePath, "src.txt"))).toBe("changed\n");
    } finally {
      await bridge.close();
      await board.close();
    }
  });

  it("routes an accepted path through the live task confirmation gate", async () => {
    const home = fixture();
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "scoped" });
    const bridge = createSidecarWebBridge({ home, env: {} });
    const owner = "ext:author";
    const controls = registerUiControls(makeUiContext(board, id => id === owner ? worktreePath : undefined), () => board);
    const server = await startRuntimeControlServer({
      version: "0.6.3", workspaceRoot, home, stateDir: ".agent-team", handler: controls.handleRuntimeControlTool,
      describe: () => ({ board_id: board.boardId, workspace_root: workspaceRoot,
        members: [{ member_id: owner, status: "idle", created_at: 1_000 }] }),
    });
    try {
      const task = await claimedBy(board, owner);
      await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "complete", caller: owner, callerRole: "member",
      });
      await writeForeignExecution(board, { member_id: owner, generation: 1_000, workspace_mode: "worktree", workspace_path: worktreePath });
      const args = { workspace_root: workspaceRoot, board_id: board.boardId, worktree_path: worktreePath };
      const checked = await bridge.handleTool("team_ui_worktree_check", args);
      expect(checked).toMatchObject({ can_merge: true, scoped: true, confirmation_id: expect.stringMatching(/^wtc_[0-9a-f]{32}$/u) });
      await expect(bridge.handleTool("team_ui_worktree_merge", { ...args, confirmed: true }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { confirmation: "missing" } });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
    } finally {
      await server.close();
      await bridge.close();
      await board.close();
    }
  });

  it("allows independent preflight only after a verified worktree release", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "released" });
    const bridge = createSidecarWebBridge({ home: fixture(), env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    const args = { workspace_root: workspaceRoot, board_id: board.boardId, worktree_path: worktreePath };
    const member = { member_id: "ext:previous", workspace_mode: "worktree" } as const;
    try {
      await writeForeignExecution(board, { ...member, status: "running" });
      await expect(bridge.handleTool("team_ui_worktree_check", args)).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
      await writeForeignExecution(board, { ...member, status: "terminated", workspace_path: "" });
      await expect(bridge.handleTool("team_ui_worktree_check", args)).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
      await writeForeignExecution(board, { ...member, status: "terminated" });
      await expect(bridge.handleTool("team_ui_worktree_check", args))
        .resolves.toMatchObject({ can_merge: true, scoped: false, changed_files: ["src.txt"] });
    } finally {
      await bridge.close();
      await board.close();
    }
  });

  it("never treats an unverified borrowed checkout as an independent checkout", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "unverified" });
    const bridge = createSidecarWebBridge({ home: fixture(), env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      const task = await board.createTask({ subject: "Missing lease", description: "No author", reviewModel: "v063-review" });
      await writeForeignExecution(board, {
        member_id: "ext:reviewer", status: "terminated", read_only: true, workspace_mode: "inherit",
        review_task_id: task.id, workspace_path: worktreePath,
      });
      await expect(bridge.handleTool("team_ui_worktree_check", {
        workspace_root: workspaceRoot, board_id: board.boardId, worktree_path: worktreePath,
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT" });
    } finally {
      await bridge.close();
      await board.close();
    }
  });

  it("binds a retired reviewer’s borrowed checkout to the author for exactly one confirmed merge", async () => {
    const home = fixture();
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "borrowed" });
    const bridge = createSidecarWebBridge({ home, env: {} });
    const owner = "ext:author";
    const controls = registerUiControls(makeUiContext(board, id => id === owner ? worktreePath : undefined), () => board);
    const server = await startRuntimeControlServer({
      version: "0.6.3", workspaceRoot, home, stateDir: ".agent-team", handler: controls.handleRuntimeControlTool,
      describe: () => ({ board_id: board.boardId, workspace_root: workspaceRoot,
        members: [{ member_id: owner, status: "idle", created_at: 1_000 }] }),
    });
    try {
      const task = await board.createTask({
        subject: "Reviewed work", description: "Borrowed lease", writeScopes: ["src.txt"], reviewModel: "v063-review",
      });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: owner, callerRole: "member",
      });
      const pending = await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: owner, callerRole: "member",
      });
      const approved = await board.recordReviewOutcome({
        taskId: task.id, expectedRevision: pending.revision, reviewStatus: "passed", reviewVerdict: "approved", reviewRounds: 1,
      });
      expect(approved).toMatchObject({ accepted: true, owner });
      const lease = { instance_id: "author-process", workspace_path: worktreePath };
      await writeForeignExecution(board, { ...lease, member_id: owner, generation: 1_000, workspace_mode: "worktree", status: "idle" });
      await writeForeignExecution(board, {
        ...lease, member_id: `ext:rev-task1-r1-v${pending.revision}`, generation: 2_000, workspace_mode: "inherit",
        status: "terminated", read_only: true, review_task_id: task.id, review_task_revision: pending.revision,
      });
      const args = { workspace_root: workspaceRoot, board_id: board.boardId, worktree_path: worktreePath };
      const checked = await bridge.handleTool("team_ui_worktree_check", args);
      expect(checked).toMatchObject({ can_merge: true, scoped: true, confirmation_id: expect.stringMatching(/^wtc_[0-9a-f]{32}$/u) });
      const merge = { ...args, confirmed: true, confirmation_id: checked.confirmation_id };
      await expect(bridge.handleTool("team_ui_worktree_merge", merge)).resolves.toMatchObject({ merged: true });
      const head = git(workspaceRoot, "rev-parse", "HEAD");
      await expect(bridge.handleTool("team_ui_worktree_merge", merge))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(head);
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    } finally {
      await server.close();
      await bridge.close();
      await board.close();
    }
  });

  it("forwards task-level checks and merges but keeps explicit repo-level merging", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const bridge = createSidecarWebBridge({ home: fixture(), env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      await expect(bridge.handleTool("team_ui_worktree_check", {
        workspace_root: workspaceRoot, board_id: "v063", worktree_path: worktreePath, task_id: "task-1",
      })).rejects.toMatchObject({ code: "TEAM_RUNTIME_UNAVAILABLE" });
      await expect(bridge.handleTool("team_ui_worktree_merge", {
        workspace_root: workspaceRoot, board_id: "v063", worktree_path: worktreePath, task_id: "task-1", strategy: "squash", confirmed: true,
      })).rejects.toMatchObject({ code: "TEAM_RUNTIME_UNAVAILABLE" });

      const checked = await bridge.handleTool("team_ui_worktree_check", {
        workspace_root: workspaceRoot, board_id: "v063", worktree_path: worktreePath,
      });
      expect(checked).toMatchObject({ ok: true, can_merge: true, changed_files: ["src.txt"] });

      const merged = await bridge.handleTool("team_ui_worktree_merge", {
        workspace_root: workspaceRoot, board_id: "v063", worktree_path: worktreePath, strategy: "merge", confirmed: true,
      });
      expect(merged).toMatchObject({ merged: true, strategy: "merge" });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    } finally {
      await bridge.close();
    }
  }, 30_000);
});

describe("merge lock re-reads task acceptance, owner and lease (P1-06)", () => {
  it("refuses a merge when the board task changes after the preflight", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-lock", stateDir: ".agent-team" });
    try {
      const task = await board.createTask({ subject: "Locked merge", description: "Race the preflight", writeScopes: ["src.txt"] });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      // Reads: 1 = preflight check, 2 = merge worktreeOptions, 3 = merge lock.
      const racingBoard = Object.create(board) as TaskBoard;
      let reads = 0;
      (racingBoard as unknown as { getTask: (args: { taskId: string }) => Promise<unknown> }).getTask = async (args: { taskId: string }) => {
        reads += 1;
        const fresh = await board.getTask(args);
        if (reads < 3) return fresh;
        // Simulate a reassign plus a reopen that landed after the preflight.
        return { ...fresh, owner: "ext:b", revision: fresh.revision + 1, accepted: false };
      };
      const controls = registerUiControls(
        makeUiContext(racingBoard, (memberId) => (memberId === "ext:a" ? worktreePath : undefined)),
        () => racingBoard,
      );
      const call = (name: string, args: Record<string, unknown>) => controls.handleRuntimeControlTool(
        name,
        { workspace_root: workspaceRoot, board_id: "v063-lock", ...args },
        never,
      );
      const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
      const checked = await call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      expect(checked).toMatchObject({ ok: true, can_merge: true });
      const error = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: checked.confirmation_id,
      }).then(() => undefined, (reason: unknown) => reason);
      expect(error).toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale" } });
      expect((error as { details?: { changed?: string[] } }).details?.changed)
        .toEqual(expect.arrayContaining(["acceptance", "owner", "task_revision"]));
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
    } finally {
      await board.close();
    }
  }, 30_000);
});

describe("empty task write scopes keep the manual repo-level entry (P1-06)", () => {
  it("refuses task-level auto merge and still allows explicit repo-level merging", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-empty", stateDir: ".agent-team" });
    const bridge = createSidecarWebBridge({ home: fixture(), env: { AGENT_TEAM_WORKSPACE_ROOT: workspaceRoot } });
    try {
      const task = await board.createTask({ subject: "Empty scope", description: "No write scopes" });
      expect(task.write_scopes).toEqual([]);
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      const controls = registerUiControls(
        makeUiContext(board, (memberId) => (memberId === "ext:a" ? worktreePath : undefined)),
        () => board,
      );
      const checked = await controls.handleRuntimeControlTool("team_ui_worktree_check", {
        workspace_root: workspaceRoot, board_id: "v063-empty", task_id: task.id, member_id: "ext:a",
      }, never);
      expect(checked).toMatchObject({ ok: true, can_merge: false, scoped: false, changed_files: [] });
      expect((checked as { message: string }).message).toContain("write_scopes");
      expect((checked as { confirmation_id?: string }).confirmation_id).toBeUndefined();

      // The repository-level manual entry carries no task binding, so it remains
      // available to a human even when the task has no explicit write scope.
      const manual = await bridge.handleTool("team_ui_worktree_check", {
        workspace_root: workspaceRoot, board_id: "v063-empty", worktree_path: worktreePath,
      });
      expect(manual).toMatchObject({ ok: true, can_merge: true, scoped: false, changed_files: ["src.txt"] });
      const merged = await bridge.handleTool("team_ui_worktree_merge", {
        workspace_root: workspaceRoot, board_id: "v063-empty", worktree_path: worktreePath, strategy: "squash", confirmed: true,
      });
      expect(merged).toMatchObject({ merged: true, strategy: "squash" });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    } finally {
      await board.close();
      await bridge.close();
    }
  }, 30_000);
});

describe("repository merge mutex serializes both merge entries (P1-06)", () => {
  it("refuses concurrent task and manual merges and keeps the confirmation usable", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-mutex", stateDir: ".agent-team" });
    let release: (() => Promise<void>) | undefined;
    try {
      const task = await board.createTask({ subject: "Mutex merge", description: "Serialize merges", writeScopes: ["src.txt"] });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      const controls = registerUiControls(
        makeUiContext(board, (memberId) => (memberId === "ext:a" ? worktreePath : undefined)),
        () => board,
      );
      const call = (name: string, args: Record<string, unknown>) => controls.handleRuntimeControlTool(name, {
        workspace_root: workspaceRoot, board_id: "v063-mutex", ...args,
      }, never);
      const checked = await call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", strategy: "squash",
      });
      expect(checked).toMatchObject({ ok: true, can_merge: true });

      release = await acquireWorktreeMergeLock(workspaceRoot);
      const busyTask = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: checked.confirmation_id,
      }).then(() => undefined, (error: unknown) => error);
      expect(busyTask).toMatchObject({ code: "TEAM_CONFLICT", details: { worktree_lock: "busy" } });
      await expect(mergeWorktreeIntoWorkspace({ workspaceRoot, worktreePath, strategy: "squash", confirmed: true }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { worktree_lock: "busy" } });
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

      await release();
      release = undefined;
      // The rejected attempts failed while acquiring the mutex, before the
      // confirmation was consumed, so the same preflight token is still valid.
      const merged = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: checked.confirmation_id,
      });
      expect(merged).toMatchObject({ merged: true, strategy: "squash" });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    } finally {
      if (release !== undefined) await release();
      await board.close();
    }
  }, 30_000);
});

describe("a re-created member generation invalidates the merge confirmation (P1-06)", () => {
  it("rejects the old incarnation token and accepts a fresh lease", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-generation", stateDir: ".agent-team" });
    let generation = 1_000;
    try {
      const task = await board.createTask({ subject: "Generation", description: "Re-created member", writeScopes: ["src.txt"] });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      const controls = registerUiControls(
        makeUiContext(board, (memberId) => (memberId === "ext:a" ? worktreePath : undefined), () => generation),
        () => board,
      );
      const call = (name: string, args: Record<string, unknown>) => controls.handleRuntimeControlTool(name, {
        workspace_root: workspaceRoot, board_id: "v063-generation", ...args,
      }, never);
      const checked = await call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", strategy: "squash",
      });
      expect(checked).toMatchObject({ ok: true, can_merge: true });

      // The same member id was released and created again: the worktree path is
      // reused but the running instance is a different generation.
      generation = 2_000;
      const stale = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: checked.confirmation_id,
      }).then(() => undefined, (error: unknown) => error);
      expect(stale).toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale" } });
      expect((stale as { details?: { changed?: string[] } }).details?.changed).toContain("lease_generation");
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

      const rechecked = await call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", strategy: "squash",
      });
      expect(rechecked).toMatchObject({ ok: true, can_merge: true });
      const merged = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: rechecked.confirmation_id,
      });
      expect(merged).toMatchObject({ merged: true, strategy: "squash" });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
    } finally {
      await board.close();
    }
  }, 30_000);
});

describe("reassign retry forwards the observed owner and revision (P1-07)", () => {
  it("passes expected_revision/expected_owner and rejects malformed guards", async () => {
    const workspaceRoot = repository();
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-retry", stateDir: ".agent-team" });
    const seen: Record<string, unknown>[] = [];
    const runtime = {
      retryTaskWithModel: async (_board: TaskBoard, args: Record<string, unknown>) => {
        seen.push(args);
        return {
          task_id: args.taskId, revision: 4, member_id: "ext:new", model_alias: args.modelAlias,
          status: "running", previous_owner: "ext:old", previous_owner_stopped: false,
          workspace_mode: "worktree", workspace_path: workspaceRoot, sibling_tasks: ["task-2"],
        };
      },
    };
    const context = {
      assertActive: (_signal: AbortSignal): void => undefined,
      boardFor: async () => board,
      externalRuntime: async () => runtime,
      verifyRedactorFor: async (_root: string) => redact,
      currentRuntime: Promise.resolve(runtime),
    } as unknown as ToolContext;
    const controls = registerUiControls(context, () => board);
    const call = (args: Record<string, unknown>) => controls.handleRuntimeControlTool("team_ui_task_reassign_retry", {
      workspace_root: workspaceRoot, board_id: "v063-retry", task_id: "task-1", model_alias: "deepseek", ...args,
    }, never);
    try {
      const result = await call({ expected_revision: 3, expected_owner: "ext:old", workspace_mode: "worktree" });
      expect(result).toMatchObject({ task_id: "task-1", member_id: "ext:new", previous_owner_stopped: false });
      expect(seen[0]).toMatchObject({
        taskId: "task-1", modelAlias: "deepseek", workspaceMode: "worktree", expectedRevision: 3, expectedOwner: "ext:old",
      });

      await expect(call({ expected_owner: "alice" }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
      await expect(call({ expected_revision: 0 }))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    } finally {
      await board.close();
    }
  }, 15_000);
});

/* ------------------------------------------------------------------------- */
/* P0-3 (R07/R08): a retry keeps the work site, its evidence and the envelope  */
/* ------------------------------------------------------------------------- */

interface RecordingStream {
  readonly streamFn: StreamFn;
  readonly prompts: string[];
  readonly count: () => number;
}

/** A provider stream that records every initial message and answers one turn. */
function recordingStream(text = "retry acknowledged"): RecordingStream {
  const prompts: string[] = [];
  const streamFn: StreamFn = (_model, context) => {
    prompts.push(JSON.stringify(context.messages));
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: text.length === 0 ? [] : [{ type: "text", text }],
      api: "openai-completions",
      provider: EXTERNAL_MODEL_PROVIDER_ID,
      model: "model-worker",
      usage: {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    const partial: AssistantMessage = { ...message, content: [], stopReason: "pending" };
    stream.push({ type: "start", partial });
    stream.push({ type: "done", reason: "stop", message });
    stream.end(message);
    return stream;
  };
  return { streamFn, prompts, count: () => prompts.length };
}

function retryRuntime(streamFn: StreamFn): ExternalRuntime {
  return new ExternalRuntime({
    policyText: "You are an authorized workspace teammate on this team board.",
    env: { ...process.env },
    globalConfigPath: join(fixture(), "models.json"),
    streamFn,
  });
}

const canonicalFor = (value: string): string => {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

/** The board identity the runtime itself uses to look up execution evidence. */
function boardKeyOf(board: TaskBoard): string {
  return JSON.stringify([canonicalFor(board.workspaceRoot), canonicalFor(board.stateDir), board.boardId]);
}

/** Writes the execution snapshot of a different process driving one foreign member. */
async function writeForeignExecution(
  board: TaskBoard,
  overrides: Partial<ExecutionSnapshot> & { readonly member_id: string },
): Promise<void> {
  const now = new Date().toISOString();
  await writeExecutionSnapshot(executionDirectory(join(board.stateDir, board.boardId)), {
    schema: EXECUTION_SCHEMA,
    board_key: boardKeyOf(board),
    board_id: board.boardId,
    workspace_root: board.workspaceRoot,
    state_root: board.stateDir,
    instance_id: "peer-process-" + overrides.member_id,
    pid: 999_999,
    generation: Date.now(),
    status: "running",
    started_at: now,
    heartbeat_at: now,
    workspace_mode: "inherit",
    ...overrides,
  });
}

async function claimedBy(board: TaskBoard, owner: string) {
  const task = await board.createTask({
    subject: "Retry handover",
    description: "Keep the work site of " + owner + ".",
    writeScopes: ["src.txt"],
    caller: "lead",
  });
  return board.updateTask({
    taskId: task.id, expectedRevision: task.revision, action: "claim", caller: owner, callerRole: "member",
  });
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + label);
    await new Promise((done) => setTimeout(done, 20));
  }
}

function registeredWorktrees(root: string): string[] {
  return git(root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
}

describe("a retry keeps the previous work site and its evidence (P0-3 R07)", () => {
  it("attributes work committed in the previous worktree but not merged into main", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r07a" });
    const capture = recordingStream();
    const runtime = retryRuntime(capture.streamFn);
    const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
    try {
      const task = await claimedBy(board, "ext:old");
      await writeForeignExecution(board, {
        member_id: "ext:old",
        workspace_mode: "worktree",
        workspace_path: worktreePath,
        read_only: false,
        allowed_tools: ["read_file", "write_file"],
      });
      const result = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", workspaceMode: "inherit",
      });
      await waitFor(() => capture.count() > 0, "the retry prompt");
      const prompt = capture.prompts[0] ?? "";
      expect(prompt).toContain("src.txt");
      expect(prompt).toContain("已提交但尚未合入");
      expect(prompt).not.toContain("无可归因记录");
      expect(result.workspace_mode).toBe("inherit");
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("refuses to start an empty worktree when the previous worktree is gone", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r07b" });
    const runtime = retryRuntime(recordingStream().streamFn);
    const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
    try {
      const task = await claimedBy(board, "ext:old");
      await writeForeignExecution(board, {
        member_id: "ext:old",
        workspace_mode: "worktree",
        read_only: false,
        allowed_tools: ["read_file", "write_file"],
      });
      expect(registeredWorktrees(workspaceRoot)).toHaveLength(1);
      const refused = await runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: "writer" })
        .then(() => undefined, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "worktree-evidence-lost" } });
      expect(registeredWorktrees(workspaceRoot)).toHaveLength(1);
      expect(runtime.activeWorktreePaths(workspaceRoot)).toEqual([]);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
      expect(await board.getTask({ taskId: task.id })).toMatchObject({ owner: "ext:old", revision: task.revision });

      // The documented escape hatch still works.
      const retried = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", workspaceMode: "inherit",
        readOnly: false, allowedTools: ["read_file", "write_file"],
        streamFn: recordingStream().streamFn,
      });
      expect(retried.workspace_mode).toBe("inherit");
      expect(registeredWorktrees(workspaceRoot)).toHaveLength(1);
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("refuses a silent main-workspace fallback when the previous owner left no evidence", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r07b2" });
    const runtime = retryRuntime(recordingStream().streamFn);
    const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
    try {
      const task = await claimedBy(board, "ext:extinct");
      const refused = await runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: "writer" })
        .then(() => undefined, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "workspace-evidence-missing" } });
      expect(String((refused as Error).message)).toContain("workspace_mode");
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(await board.getTask({ taskId: task.id })).toMatchObject({ owner: "ext:extinct", revision: task.revision });

      const retried = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", workspaceMode: "inherit",
        readOnly: true, allowedTools: ["read_file"],
        streamFn: recordingStream().streamFn,
      });
      const status = await runtime.status(board, retried.member_id) as MemberSnapshot;
      expect(status).toMatchObject({ workspace_mode: "inherit", read_only: true, allowed_tools: ["read_file"] });
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("creates a real isolated worktree when retrying a live inherit member into worktree mode (P0)", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r07-inherit-to-wt" });
    const runtime = retryRuntime(recordingStream().streamFn);
    const mainHead = git(workspaceRoot, "rev-parse", "HEAD");
    try {
      const original = await runtime.spawn(board, {
        name: "inherit-worker",
        modelAlias: "worker",
        rolePrompt: "Work in inherit mode.",
        initialMessage: "Start.",
        workspaceMode: "inherit",
        readOnly: false,
        allowedTools: ["read_file", "write_file"],
      });
      const task = await claimedBy(board, original.member_id);
      const retried = await runtime.retryTaskWithModel(board, {
        taskId: task.id,
        modelAlias: "writer",
        workspaceMode: "worktree",
        streamFn: recordingStream().streamFn,
      });
      expect(retried.workspace_mode).toBe("worktree");
      expect(resolve(retried.workspace_path)).not.toBe(resolve(workspaceRoot));
      expect(registeredWorktrees(workspaceRoot).length).toBe(2);
      expect(runtime.activeWorktreePaths(workspaceRoot).map((p) => resolve(p))).toContain(resolve(retried.workspace_path));

      // Mutating the successor's worktree must not touch the main workspace files, index, or HEAD.
      writeFileSync(join(retried.workspace_path, "src.txt"), "worktree-only-change\n");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainHead);
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("filters committed worktree attribution by write_scopes, excludes dirty/out-of-scope files, and flags conflicts", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const wt = linked(workspaceRoot);
    // Commit both an in-scope file (src.txt) and an out-of-scope file (outside.txt), plus leave a dirty file (dirty.txt).
    writeFileSync(join(wt, "src.txt"), "committed-in-scope\n");
    writeFileSync(join(wt, "outside.txt"), "committed-out-of-scope\n");
    git(wt, "add", "src.txt", "outside.txt");
    git(wt, "commit", "-m", "mixed committed");
    writeFileSync(join(wt, "dirty.txt"), "uncommitted-out-of-scope\n");

    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r07-mixed-attr" });
    const capture = recordingStream();
    const runtime = retryRuntime(capture.streamFn);
    try {
      // 1) Scoped task: only committed in-scope file appears in committed attribution.
      const scopedTask = await claimedBy(board, "ext:old-scoped");
      await writeForeignExecution(board, {
        member_id: "ext:old-scoped",
        workspace_mode: "worktree",
        workspace_path: wt,
        read_only: false,
        allowed_tools: ["read_file", "write_file"],
      });
      await runtime.retryTaskWithModel(board, {
        taskId: scopedTask.id, modelAlias: "writer", workspaceMode: "inherit",
      });
      await waitFor(() => capture.count() >= 1, "scoped prompt");
      const scopedPrompt = capture.prompts[0] ?? "";
      expect(scopedPrompt).toContain("src.txt");
      expect(scopedPrompt).toContain("已提交但尚未合入");
      expect(scopedPrompt).not.toContain("outside.txt");
      expect(scopedPrompt).not.toContain("dirty.txt");

      // 2) Unscoped task: must not attribute entire worktree commits.
      const unscoped = await board.createTask({
        subject: "Unscoped retry task",
        description: "No write_scopes declared.",
      });
      await board.updateTask({
        taskId: unscoped.id, expectedRevision: unscoped.revision,
        action: "claim", caller: "ext:old-unscoped", callerRole: "member",
      });
      await writeForeignExecution(board, {
        member_id: "ext:old-unscoped",
        workspace_mode: "worktree",
        workspace_path: wt,
        read_only: false,
        allowed_tools: ["read_file", "write_file"],
      });
      await runtime.retryTaskWithModel(board, {
        taskId: unscoped.id, modelAlias: "writer", workspaceMode: "inherit",
      });
      await waitFor(() => capture.count() >= 2, "unscoped prompt");
      const unscopedPrompt = capture.prompts[1] ?? "";
      expect(unscopedPrompt).toContain("无可归因记录");
      expect(unscopedPrompt).not.toContain("outside.txt");

      // 3) Conflicting worktree vs main: must report uncertainty instead of dumping historical list.
      writeFileSync(join(workspaceRoot, "src.txt"), "main-conflicting-change\n");
      git(workspaceRoot, "add", "src.txt");
      git(workspaceRoot, "commit", "-m", "main conflict");
      const conflictTask = await claimedBy(board, "ext:old-conflict");
      await writeForeignExecution(board, {
        member_id: "ext:old-conflict",
        workspace_mode: "worktree",
        workspace_path: wt,
        read_only: false,
        allowed_tools: ["read_file", "write_file"],
      });
      await runtime.retryTaskWithModel(board, {
        taskId: conflictTask.id, modelAlias: "writer", workspaceMode: "inherit",
      });
      await waitFor(() => capture.count() >= 3, "conflict prompt");
      const conflictPrompt = capture.prompts[2] ?? "";
      expect(conflictPrompt).toContain("归因不确定");
      expect(conflictPrompt).not.toContain("outside.txt");
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);
});

describe("a retry restores the persisted execution envelope (P0-3 R08)", () => {
  it("restores read-only mode, allowed tools and explicit limits from a foreign snapshot", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08a1" });
    const runtime = retryRuntime(recordingStream().streamFn);
    try {
      const task = await claimedBy(board, "ext:old");
      await writeForeignExecution(board, {
        member_id: "ext:old",
        read_only: true,
        allowed_tools: ["read_file"],
        requested_max_turns: 5,
        max_total_tokens: 4096,
        max_cost_usd: 0.25,
        auto_claim: true,
      });
      const retried = await runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: "writer" });
      const status = await runtime.status(board, retried.member_id) as MemberSnapshot;
      expect(status).toMatchObject({
        workspace_mode: "inherit",
        read_only: true,
        allowed_tools: ["read_file"],
        max_turns: 5,
        budget: { tokens: { limit: 4096 }, cost: { limit: 0.25 } },
      });
      const persisted = await readExecutionSnapshot(executionDirectory(join(board.stateDir, board.boardId)), retried.member_id);
      expect(persisted).toMatchObject({
        read_only: true,
        allowed_tools: ["read_file"],
        requested_max_turns: 5,
        max_total_tokens: 4096,
        max_cost_usd: 0.25,
        auto_claim: true,
      });
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("keeps the envelope when the first retry cannot start, so the second retry restores it", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08a2" });
    const runtime = retryRuntime(recordingStream().streamFn);
    try {
      const original = await runtime.spawn(board, {
        name: "worker",
        modelAlias: "worker",
        rolePrompt: "You do the work assigned on the team board.",
        initialMessage: "Begin the assigned work.",
        workspaceMode: "inherit",
        readOnly: true,
        allowedTools: ["read_file"],
        maxTurns: 5,
        maxTotalTokens: 2_000,
        maxCostUsd: 1.5,
        autoClaim: true,
      });
      const task = await claimedBy(board, original.member_id);
      // A prompt that alone exceeds the inherited 2000-token limit: the first retry
      // is reassigned and then fails before its member is ever created.
      const failed = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", workspaceMode: "inherit",
        hint: "x".repeat(12_000), streamFn: recordingStream().streamFn,
      }).then(() => undefined, (error: unknown) => error);
      expect(failed).toMatchObject({
        code: "TEAM_INVALID_ARGUMENT", details: { reason: "prompt-input-over-budget" },
      });
      const interrupted = await board.getTask({ taskId: task.id });
      expect(interrupted).toMatchObject({ status: "interrupted", status_reason: "retry_spawn_failed" });
      expect(interrupted.owner).toMatch(/^ext:retry-/u);

      // The task owner now names a member that never ran: the retry must still
      // recover the original work site, read-only mode, tools and limits.
      const retried = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", streamFn: recordingStream().streamFn,
      });
      const status = await runtime.status(board, retried.member_id) as MemberSnapshot;
      expect(status).toMatchObject({
        workspace_mode: "inherit",
        read_only: true,
        allowed_tools: ["read_file"],
        max_turns: 5,
        budget: { tokens: { limit: 2_000 }, cost: { limit: 1.5 } },
      });
      const persisted = await readExecutionSnapshot(executionDirectory(join(board.stateDir, board.boardId)), retried.member_id);
      expect(persisted?.auto_claim).toBe(true);
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("round-trips empty allowed_tools without degrading board evidence and rejects non-integer maxTotalTokens", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08-empty-tools" });
    const runtime = retryRuntime(recordingStream().streamFn);
    try {
      await expect(runtime.spawn(board, {
        name: "bad-tokens",
        modelAlias: "worker",
        rolePrompt: "Work.",
        initialMessage: "Go.",
        maxTotalTokens: 100.5,
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { field: "max_total_tokens" } });

      const emptyToolMember = await runtime.spawn(board, {
        name: "no-tools",
        modelAlias: "worker",
        rolePrompt: "Report only.",
        initialMessage: "Go.",
        readOnly: true,
        allowedTools: [],
      });
      const execDir = executionDirectory(join(board.stateDir, board.boardId));
      await waitFor(
        async () => (await readExecutionSnapshot(execDir, emptyToolMember.member_id)) !== null,
        "snapshot written",
      );
      const scan = await scanExecutionSnapshots(execDir);
      expect(scan.degraded).toBe(false);
      const snap = scan.snapshots.find((entry) => entry.member_id === emptyToolMember.member_id);
      expect(snap).toMatchObject({ read_only: true, allowed_tools: [] });
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("refuses partial permission snapshots and allows read_file+run_command model when run_command is not requested", async () => {
    const workspaceRoot = repository();
    const directory = join(workspaceRoot, ".agent-team");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "models.json"), JSON.stringify({
      models: {
        writer: modelEntry("model-writer", ["read_file", "write_file"]),
        cmdOnly: modelEntry("model-cmd", ["read_file", "run_command"]),
      },
    }));
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08-partial-perms" });
    const runtime = retryRuntime(recordingStream().streamFn);
    try {
      // Partial snapshot 1: read_only: false without allowed_tools must NOT grant writer defaults.
      const task1 = await claimedBy(board, "ext:partial-ro");
      await writeForeignExecution(board, { member_id: "ext:partial-ro", read_only: false });
      await expect(runtime.retryTaskWithModel(board, { taskId: task1.id, modelAlias: "writer" }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "permissions-unproven" } });

      // Partial snapshot 2: allowed_tools with write_file without read_only must NOT bypass read-only lock check.
      const task2 = await claimedBy(board, "ext:partial-tools");
      await writeForeignExecution(board, { member_id: "ext:partial-tools", allowed_tools: ["read_file", "write_file"] });
      await expect(runtime.retryTaskWithModel(board, { taskId: task2.id, modelAlias: "writer" }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "permissions-unproven" } });

      // Effective read-only model (read_file + run_command without explicit run_command opt-in) must be allowed!
      const task3 = await claimedBy(board, "ext:legacy-cmd");
      await writeForeignExecution(board, { member_id: "ext:legacy-cmd" });
      const retried = await runtime.retryTaskWithModel(board, { taskId: task3.id, modelAlias: "cmdOnly" });
      const status = await runtime.status(board, retried.member_id) as MemberSnapshot;
      expect(status.allowed_tools).toEqual(["read_file"]);
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);

  it("reuses worktree path across repeated retry failures, cleans up on close, and does not leak stale handover across reassignment", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08-wt-handover" });
    const runtime = retryRuntime(recordingStream().streamFn);
    let leakedWorktreePath = "";
    try {
      // Part A: worktree retry fails twice -> second/third retries reuse exact same path -> close cleans up orphaned worktree.
      const original = await runtime.spawn(board, {
        name: "wt-owner",
        modelAlias: "worker",
        rolePrompt: "Work in worktree.",
        initialMessage: "Go.",
        workspaceMode: "worktree",
        readOnly: false,
        allowedTools: ["read_file", "write_file"],
        maxTotalTokens: 2_000,
      });
      const firstWtPath = original.workspace_path;
      const taskA = await claimedBy(board, original.member_id);
      await expect(runtime.retryTaskWithModel(board, {
        taskId: taskA.id, modelAlias: "writer", hint: "x".repeat(12_000),
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { reason: "prompt-input-over-budget" } });
      expect(existsSync(firstWtPath)).toBe(true);
      // Repeated failure still preserves the worktree lease.
      await expect(runtime.retryTaskWithModel(board, {
        taskId: taskA.id, modelAlias: "writer", hint: "y".repeat(12_000),
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { reason: "prompt-input-over-budget" } });
      expect(existsSync(firstWtPath)).toBe(true);
      // Third retry succeeds and adopts the exact same worktree path.
      const adopted = await runtime.retryTaskWithModel(board, {
        taskId: taskA.id, modelAlias: "writer", streamFn: recordingStream().streamFn,
      });
      expect(resolve(adopted.workspace_path)).toBe(resolve(firstWtPath));

      // Part B: After retry_spawn_failed on inherit owner A, Lead reassigns task to worktree owner B.
      // Retrying must NOT inherit A's stale cache and must preserve B's worktree lease safely!
      const ownerA = await runtime.spawn(board, {
        name: "owner-a",
        modelAlias: "worker",
        rolePrompt: "Read only A.",
        initialMessage: "Go.",
        workspaceMode: "inherit",
        readOnly: true,
        allowedTools: ["read_file"],
        maxTotalTokens: 2_000,
      });
      const taskB = await claimedBy(board, ownerA.member_id);
      await expect(runtime.retryTaskWithModel(board, {
        taskId: taskB.id, modelAlias: "writer", hint: "z".repeat(12_000),
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { reason: "prompt-input-over-budget" } });

      const ownerB = await runtime.spawn(board, {
        name: "owner-b",
        modelAlias: "worker",
        rolePrompt: "Worktree B.",
        initialMessage: "Go.",
        workspaceMode: "worktree",
        readOnly: false,
        allowedTools: ["read_file", "write_file"],
        maxTotalTokens: 9_000,
      });
      const bWtPath = ownerB.workspace_path;
      const afterFail = await board.getTask({ taskId: taskB.id });
      await board.updateTask({
        taskId: taskB.id,
        expectedRevision: afterFail.revision,
        action: "reassign",
        caller: "lead",
        callerRole: "lead",
        owner: ownerB.member_id,
      });
      const retriedB = await runtime.retryTaskWithModel(board, {
        taskId: taskB.id, modelAlias: "writer", streamFn: recordingStream().streamFn,
      });
      expect(retriedB.workspace_mode).toBe("worktree");
      expect(resolve(retriedB.workspace_path)).toBe(resolve(bWtPath));
      expect(existsSync(bWtPath)).toBe(true);
      const statusB = await runtime.status(board, retriedB.member_id) as MemberSnapshot;
      expect(statusB.read_only).toBeFalsy();
      expect(statusB).toMatchObject({
        allowed_tools: ["read_file", "write_file"],
        budget: { tokens: { limit: 9_000 } },
      });
      const persistedB = await readExecutionSnapshot(executionDirectory(join(board.stateDir, board.boardId)), retriedB.member_id);
      expect(persistedB?.read_only).toBe(false);

      // Part C: Leave an orphaned pending worktree handover and confirm runtime.close() cleans it up.
      const ownerC = await runtime.spawn(board, {
        name: "owner-c",
        modelAlias: "worker",
        rolePrompt: "Worktree C.",
        initialMessage: "Go.",
        workspaceMode: "worktree",
        readOnly: false,
        allowedTools: ["read_file", "write_file"],
        maxTotalTokens: 2_000,
      });
      leakedWorktreePath = ownerC.workspace_path;
      const taskC = await claimedBy(board, ownerC.member_id);
      await expect(runtime.retryTaskWithModel(board, {
        taskId: taskC.id, modelAlias: "writer", hint: "w".repeat(12_000),
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", details: { reason: "prompt-input-over-budget" } });
      expect(existsSync(leakedWorktreePath)).toBe(true);
    } finally {
      await runtime.close();
      await board.close();
    }
    expect(existsSync(leakedWorktreePath)).toBe(false);
  }, 30_000);

  it("refuses to widen unproven permissions and names the takeover arguments", async () => {
    const workspaceRoot = repository();
    writeRetryModels(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "v063-r08b" });
    const runtime = retryRuntime(recordingStream().streamFn);
    try {
      const task = await claimedBy(board, "ext:old");
      // A snapshot written by an older runtime carries no permission fields, so the
      // predecessor may have been read-only: a writable successor would widen it.
      await writeForeignExecution(board, { member_id: "ext:old" });
      const refused = await runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: "writer" })
        .then(() => undefined, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "permissions-unproven" } });
      const message = String((refused as Error).message);
      expect(message).toContain("read_only");
      expect(message).toContain("allowed_tools");
      expect(message).not.toContain("已继承");
      expect(await board.getTask({ taskId: task.id })).toMatchObject({ owner: "ext:old", revision: task.revision });

      const retried = await runtime.retryTaskWithModel(board, {
        taskId: task.id, modelAlias: "writer", workspaceMode: "inherit",
        readOnly: false, allowedTools: ["read_file", "write_file"],
        streamFn: recordingStream().streamFn,
      });
      const status = await runtime.status(board, retried.member_id) as MemberSnapshot;
      expect(status).toMatchObject({ allowed_tools: ["read_file", "write_file"] });
      expect((status as { read_only?: boolean }).read_only).toBeUndefined();
    } finally {
      await runtime.close();
      await board.close();
    }
  }, 30_000);
});

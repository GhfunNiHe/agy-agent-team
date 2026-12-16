/**
 * E4 P3-1 / P3-2 regressions: corrupt runtime-policy reset uses an atomic replace,
 * task-bound worktree merges align symlinked spellings, and atomic rework is a reopen.
 */
import { execFileSync } from "node:child_process";
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigFiles } from "../src/state-files.js";
import {
  inspectRuntimePolicyFile, RUNTIME_POLICY_DEFAULTS, RUNTIME_POLICY_FILE, saveRuntimePolicyPatch,
} from "../src/runtime-policy.js";
import { TaskBoard } from "../src/task-board.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiControls } from "../src/tools/ui-controls.js";

const temp = realpathSync(tmpdir());
const fixtures: string[] = [];
const never = new AbortController().signal;

function fixture(): string {
  const dir = mkdtempSync(join(temp, "e4-policy-"));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0).reverse()) {
    expect(dirname(dir)).toBe(temp);
    expect(basename(dir)).toMatch(/^e4-policy-[a-zA-Z0-9]+$/u);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function readText(filePath: string): string {
  return readFileSync(filePath, "utf8").replace(/\r\n/gu, "\n");
}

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

/** A junction/symlink in an ancestor path; the worktree leaf itself stays a real directory. */
function worktreeAlias(worktreePath: string): string {
  const link = join(fixture(), "alias");
  symlinkSync(dirname(worktreePath), link, process.platform === "win32" ? "junction" : "dir");
  const alias = join(link, basename(worktreePath));
  const fold = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
  expect(fold(realpathSync(alias))).toBe(fold(realpathSync(worktreePath)));
  expect(lstatSync(alias).isDirectory()).toBe(true);
  expect(lstatSync(alias).isSymbolicLink()).toBe(false);
  return alias;
}

function makeUiContext(board: TaskBoard, worktreeFor: (memberId: string) => string | undefined): ToolContext {
  const runtime = {
    getWorktreePath: (_board: TaskBoard, memberId: string): string | null => worktreeFor(memberId) ?? null,
    status: async (_board: TaskBoard, memberId: string) => ({ member_id: memberId, created_at: 1_000 }),
  };
  return {
    assertActive: (_signal: AbortSignal): void => undefined,
    boardFor: async (_args: { workspace_root?: string; board_id?: string }, _signal: AbortSignal) => board,
    externalRuntime: async () => runtime,
    verifyRedactorFor: async (_root: string) => (text: string) => text,
    currentRuntime: Promise.resolve(runtime),
  } as unknown as ToolContext;
}

function uiCall(board: TaskBoard, workspaceRoot: string, worktreeFor: (memberId: string) => string | undefined) {
  const controls = registerUiControls(makeUiContext(board, worktreeFor), () => board);
  return (name: string, args: Record<string, unknown>) => controls.handleRuntimeControlTool(
    name,
    { workspace_root: workspaceRoot, board_id: "e4-policy-board", ...args },
    never,
  );
}

/** Claim, complete and approve a task so the merge revalidation prerequisites hold. */
async function acceptedTask(board: TaskBoard, subject: string): Promise<{ id: string; revision: number }> {
  const created = await board.createTask({
    subject, description: "E4 symlink merge regression", writeScopes: ["src.txt"], reviewModel: "e4-review",
  });
  const claimed = await board.updateTask({
    taskId: created.id, expectedRevision: created.revision, action: "claim", caller: "ext:a", callerRole: "member",
  });
  const completed = await board.updateTask({
    taskId: created.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
  });
  expect(completed).toMatchObject({ status: "completed", review_status: "in_review" });
  const reviewed = await board.updateTask({
    taskId: created.id, expectedRevision: completed.revision, action: "review", caller: "lead", callerRole: "lead",
    reviewVerdict: "approved",
  });
  const view = reviewed as unknown as { id: string; revision: number; review_accepted_revision?: number };
  expect(view.review_accepted_revision).toBe(view.revision);
  return { id: view.id, revision: view.revision };
}

describe("P3-1 runtime-policy reset atomically replaces corrupt files", () => {
  it("reset:true overwrites a corrupt workspace policy without a pre-read and leaves no temp or lock behind", async () => {
    const home = fixture();
    const workspaceRoot = fixture();
    const configDir = join(workspaceRoot, ".agent-team");
    mkdirSync(configDir, { recursive: true });
    const target = join(configDir, RUNTIME_POLICY_FILE);
    const corrupt = "{\"defaultMaxTurns\":20,";
    writeFileSync(target, corrupt, "utf8");
    expect(inspectRuntimePolicyFile("workspace", workspaceRoot, home)).toMatchObject({ exists: true, valid: false });

    const reset = await saveRuntimePolicyPatch({ scope: "workspace", workspaceRoot, home, reset: true });
    expect(reset.workspacePatch).toEqual({});
    expect(reset.globalPatch).toEqual({});
    expect(reset.effective).toEqual({ ...RUNTIME_POLICY_DEFAULTS });
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({});
    expect(readdirSync(configDir)).toEqual([RUNTIME_POLICY_FILE]);
    expect(inspectRuntimePolicyFile("workspace", workspaceRoot, home)).toMatchObject({ exists: true, valid: true });

    const patched = await saveRuntimePolicyPatch({
      scope: "workspace", workspaceRoot, home, patch: { defaultMaxTurns: 17 },
    });
    expect(patched.workspacePatch).toEqual({ defaultMaxTurns: 17 });
    expect(patched.effective.defaultMaxTurns).toBe(17);
  });

  it("reset:true of a corrupt global policy leaves the valid workspace layer intact", async () => {
    const home = fixture();
    const workspaceRoot = fixture();
    const globalDir = join(home, ".gemini", "config", "agent-team");
    mkdirSync(globalDir, { recursive: true });
    const globalTarget = join(globalDir, RUNTIME_POLICY_FILE);
    writeFileSync(globalTarget, "[1,2,3]\n", "utf8");
    const workspaceTarget = join(workspaceRoot, ".agent-team", RUNTIME_POLICY_FILE);
    mkdirSync(dirname(workspaceTarget), { recursive: true });
    writeFileSync(workspaceTarget, JSON.stringify({ defaultMaxTurns: 33 }), "utf8");
    expect(inspectRuntimePolicyFile("global", undefined, home)).toMatchObject({ exists: true, valid: false });

    const reset = await saveRuntimePolicyPatch({ scope: "global", workspaceRoot, home, reset: true });
    expect(reset.globalPatch).toEqual({});
    expect(reset.workspacePatch).toEqual({ defaultMaxTurns: 33 });
    expect(reset.effective.defaultMaxTurns).toBe(33);
    expect(JSON.parse(readFileSync(globalTarget, "utf8"))).toEqual({});
    expect(JSON.parse(readFileSync(workspaceTarget, "utf8"))).toEqual({ defaultMaxTurns: 33 });
  });

  it("reset refuses linked targets without reading or replacing their contents", async () => {
    const home = fixture();
    const workspaceRoot = fixture();
    const target = join(workspaceRoot, ".agent-team", RUNTIME_POLICY_FILE);
    const original = join(workspaceRoot, "fixture.txt");
    mkdirSync(dirname(target));
    writeFileSync(original, "malformed");
    linkSync(original, target);
    await expect(saveRuntimePolicyPatch({ scope: "workspace", workspaceRoot, home, reset: true }))
      .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    expect(lstatSync(original).nlink).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("malformed");
    expect(readdirSync(dirname(target))).toEqual([RUNTIME_POLICY_FILE]);
  });

  it("cleans up the staged replacement when a directory appears before rename", async () => {
    const workspaceRoot = fixture();
    const configDir = join(workspaceRoot, ".agent-team");
    const target = join(configDir, RUNTIME_POLICY_FILE);
    const files = new ConfigFiles("workspace", workspaceRoot, fixture());
    await expect(files.update(RUNTIME_POLICY_FILE, () => {
      // The target was absent at validation. Make the actual rename fail on disk.
      mkdirSync(target);
      return { defaultMaxTurns: 17 };
    }, { replace: true })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    expect(lstatSync(target).isDirectory()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(configDir)).toEqual([RUNTIME_POLICY_FILE]);
  });

  it("replace preserves lock, callback and target validation errors", async () => {
    const home = fixture();
    const workspaceRoot = fixture();
    const configDir = join(workspaceRoot, ".agent-team");
    mkdirSync(configDir, { recursive: true });
    const target = join(configDir, RUNTIME_POLICY_FILE);
    const corrupt = "not-json";
    writeFileSync(target, corrupt, "utf8");
    const files = new ConfigFiles("workspace", workspaceRoot, home);

    // Without replace the corrupt pre-read is still an error and the file is untouched.
    await expect(files.update(RUNTIME_POLICY_FILE, () => ({ unexpected: true })))
      .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    expect(readFileSync(target, "utf8")).toBe(corrupt);
    expect(readdirSync(configDir)).toEqual([RUNTIME_POLICY_FILE]);

    // With replace the callback sees an empty object, and its failure still cleans the temp file.
    let seen: Record<string, unknown> | undefined;
    await expect(files.update(RUNTIME_POLICY_FILE, (value) => {
      seen = value;
      throw new Error("callback failed");
    }, { replace: true })).rejects.toMatchObject({
      code: "TEAM_INVALID_ARGUMENT", message: expect.stringContaining("Unable to save"),
    });
    expect(seen).toEqual({});
    expect(readFileSync(target, "utf8")).toBe(corrupt);
    expect(readdirSync(configDir).filter((name) => name.includes(".tmp-"))).toEqual([]);

    // A successful replace sees the same empty input and atomically writes the result.
    await files.update(RUNTIME_POLICY_FILE, (value) => {
      expect(value).toEqual({});
      return { recovered: true };
    }, { replace: true });
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ recovered: true });
    writeFileSync(target, corrupt, "utf8");

    // A file at the lock path is still rejected and never replaced or deleted.
    const lockPath = `${target}.lock`;
    writeFileSync(lockPath, "not-a-directory", "utf8");
    await expect(saveRuntimePolicyPatch({ scope: "workspace", workspaceRoot, home, reset: true }))
      .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    expect(readFileSync(target, "utf8")).toBe(corrupt);
    expect(readFileSync(lockPath, "utf8")).toBe("not-a-directory");
    rmSync(lockPath, { force: true });

    // An existing directory is rejected before staging.
    rmSync(target, { force: true });
    mkdirSync(target);
    await expect(saveRuntimePolicyPatch({ scope: "workspace", workspaceRoot, home, reset: true }))
      .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    expect(lstatSync(target).isDirectory()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(configDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });
});

describe("P3-2 symlinked worktree paths share the merge identity", () => {
  it("accepts either spelling for preflight and merge, rejects another directory, and consumes the confirmation once", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const aliasPath = worktreeAlias(worktreePath);
    const board = new TaskBoard({ workspaceRoot, boardId: "e4-policy-board", stateDir: ".agent-team" });
    try {
      const task = await acceptedTask(board, "Symlink worktree merge");
      let livePath = worktreePath;
      const call = uiCall(board, workspaceRoot, (memberId) => (memberId === "ext:a" ? livePath : undefined));
      const mainBefore = git(workspaceRoot, "rev-parse", "HEAD");

      // The runtime reports the real tree while the caller names the symlinked spelling.
      const fromAlias = await call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", worktree_path: aliasPath, strategy: "squash",
      });
      expect(fromAlias).toMatchObject({ ok: true, can_merge: true, scoped: true, changed_files: ["src.txt"] });
      expect(fromAlias.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainBefore);
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

      // And the reverse: the runtime reports the alias while the caller names the real path.
      livePath = aliasPath;
      const fromReal = await call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", worktree_path: worktreePath, strategy: "squash",
      });
      expect(fromReal).toMatchObject({ ok: true, can_merge: true, scoped: true });
      expect(fromReal.confirmation_id).toMatch(/^wtc_[0-9a-f]{32}$/u);

      const merged = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", worktree_path: worktreePath, strategy: "squash",
        confirmed: true, confirmation_id: fromReal.confirmation_id, commit_message: "merge e4 worker change",
      });
      expect(merged).toMatchObject({ merged: true, strategy: "squash" });
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
      const mainAfter = git(workspaceRoot, "rev-parse", "HEAD");
      expect(mainAfter).not.toBe(mainBefore);

      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", worktree_path: worktreePath, strategy: "squash",
        confirmed: true, confirmation_id: fromReal.confirmation_id, commit_message: "merge e4 worker change",
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainAfter);

      // A different registered worktree remains a different directory identity.
      const otherWorktree = linked(workspaceRoot);
      livePath = otherWorktree;
      await expect(call("team_ui_worktree_check", {
        task_id: task.id, member_id: "ext:a", worktree_path: aliasPath, strategy: "squash",
      })).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    } finally {
      await board.close();
    }
  }, 30_000);

  it("treats a same-tree symlink spelling change at R19 revalidation as current, still rejects a real path change, and keeps the token single-use", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    commitChange(worktreePath);
    const aliasPath = worktreeAlias(worktreePath);
    const otherWorktree = linked(workspaceRoot);
    const board = new TaskBoard({ workspaceRoot, boardId: "e4-policy-board", stateDir: ".agent-team" });
    try {
      const task = await acceptedTask(board, "R19 symlink revalidation");
      const mainBefore = git(workspaceRoot, "rev-parse", "HEAD");
      let planned = [aliasPath, aliasPath, otherWorktree];
      let cursor = 0;
      const livePath = (memberId: string): string | undefined => {
        if (memberId !== "ext:a") return undefined;
        const next = planned[Math.min(cursor, planned.length - 1)] ?? aliasPath;
        cursor += 1;
        return next;
      };
      const call = uiCall(board, workspaceRoot, livePath);

      // check -> alias, merge worktreeOptions -> alias, revalidate -> a genuinely different live worktree.
      const staleCheck = await call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      expect(staleCheck).toMatchObject({ ok: true, can_merge: true });
      expect(cursor).toBe(1);
      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: staleCheck.confirmation_id,
        commit_message: "merge e4 worker change",
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "stale", changed: ["worktree_path"] } });
      expect(cursor).toBe(3);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainBefore);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("baseline\n");

      // The failed last-moment revalidation still consumed the one-shot token.
      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: staleCheck.confirmation_id,
        commit_message: "merge e4 worker change",
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
      expect(cursor).toBe(4);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainBefore);

      // check -> alias, merge worktreeOptions -> alias, revalidate -> the real path of the same tree.
      planned = [aliasPath, aliasPath, worktreePath];
      cursor = 0;
      const freshCheck = await call("team_ui_worktree_check", { task_id: task.id, member_id: "ext:a", strategy: "squash" });
      expect(freshCheck).toMatchObject({ ok: true, can_merge: true, changed_files: ["src.txt"] });
      expect(cursor).toBe(1);
      const merged = await call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: freshCheck.confirmation_id,
        commit_message: "merge e4 worker change",
      });
      expect(merged).toMatchObject({ merged: true, strategy: "squash" });
      expect(cursor).toBe(3);
      expect(readText(join(workspaceRoot, "src.txt"))).toBe("changed\n");
      const mainAfter = git(workspaceRoot, "rev-parse", "HEAD");
      expect(mainAfter).not.toBe(mainBefore);
      expect(git(workspaceRoot, "status", "--porcelain")).toBe("");

      await expect(call("team_ui_worktree_merge", {
        task_id: task.id, member_id: "ext:a", strategy: "squash", confirmed: true, confirmation_id: freshCheck.confirmation_id,
        commit_message: "merge e4 worker change",
      })).rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { confirmation: "invalid" } });
      expect(cursor).toBe(4);
      expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(mainAfter);
    } finally {
      await board.close();
    }
  }, 30_000);
});

describe("P3-2 atomic rework transition classification", () => {
  it("records completed -> in_progress atomic rework as reopen instead of claim", async () => {
    const board = new TaskBoard({ workspaceRoot: fixture(), boardId: "e4-policy-board", stateDir: ".agent-team" });
    try {
      const created = await board.createTask({
        subject: "Atomic rework", description: "Completed task handed directly back to its owner", reviewModel: "e4-review",
      });
      const claimed = await board.updateTask({
        taskId: created.id, expectedRevision: created.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      const completed = await board.updateTask({
        taskId: created.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      expect(completed).toMatchObject({ status: "completed", review_status: "in_review" });
      let snapshot = await board.readSnapshot();
      expect(snapshot.events.filter((event) => event.task_id === created.id)).toEqual([
        expect.objectContaining({ type: "claim", revision: claimed.revision, owner: "ext:a" }),
      ]);

      const reworked = await board.recordReviewOutcome({
        taskId: created.id, expectedRevision: completed.revision, reviewStatus: "changes_requested",
        reviewVerdict: "changes_requested", reviewRounds: 1,
        reviewOutput: "CHANGES_REQUESTED (P1): fix src.txt:1", reopen: true, reworkOwner: "ext:a",
      });
      if (reworked === null) throw new Error("atomic rework was refused");
      expect(reworked).toMatchObject({
        status: "in_progress", owner: "ext:a", review_status: "changes_requested", review_rework_count: 1,
      });
      expect(reworked.revision).toBe(completed.revision + 1);

      snapshot = await board.readSnapshot();
      const events = snapshot.events.filter((event) => event.task_id === created.id);
      expect(events.map((event) => event.type)).toEqual(["claim", "reopen"]);
      expect(events.at(-1)).toMatchObject({ type: "reopen", revision: reworked.revision, owner: "ext:a" });
      expect(events.filter((event) => event.type === "claim")).toHaveLength(1);
    } finally {
      await board.close();
    }
  });

  it("keeps a real pending -> in_progress claim after an ownerless manual reopen classified as claim", async () => {
    const board = new TaskBoard({ workspaceRoot: fixture(), boardId: "e4-policy-board", stateDir: ".agent-team" });
    try {
      const created = await board.createTask({
        subject: "Manual reopen", description: "Ownerless reopen must still require a fresh claim", reviewModel: "e4-review",
      });
      const claimed = await board.updateTask({
        taskId: created.id, expectedRevision: created.revision, action: "claim", caller: "ext:a", callerRole: "member",
      });
      const completed = await board.updateTask({
        taskId: created.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:a", callerRole: "member",
      });
      const reopened = await board.recordReviewOutcome({
        taskId: created.id, expectedRevision: completed.revision, reviewStatus: "changes_requested",
        reviewVerdict: "changes_requested", reviewRounds: 1, reopen: true,
      });
      if (reopened === null) throw new Error("manual reopen was refused");
      expect(reopened).toMatchObject({ status: "pending", owner: null, review_status: "changes_requested" });
      const reclaimed = await board.updateTask({
        taskId: created.id, expectedRevision: reopened.revision, action: "claim", caller: "ext:b", callerRole: "member",
      });
      expect(reclaimed).toMatchObject({ status: "in_progress", owner: "ext:b" });

      const snapshot = await board.readSnapshot();
      const events = snapshot.events.filter((event) => event.task_id === created.id);
      expect(events.map((event) => event.type)).toEqual(["claim", "reopen", "claim"]);
      expect(events.at(-1)).toMatchObject({ type: "claim", revision: reclaimed.revision, owner: "ext:b" });
    } finally {
      await board.close();
    }
  });
});

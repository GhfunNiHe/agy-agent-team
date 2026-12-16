/** M6: only the provider is scripted; the agent loops, tools, journal and Git are real. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  contentText, createAssistantMessageEventStream, getCurrentTools,
  type AssistantMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { ExternalRuntime } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import { gcStaleWorktrees, mergeWorktreeIntoWorkspace } from "../src/worktree-merge.js";

// The handoff lives in the board's artifact directory, far outside the task's
// write_scopes: this is the golden path from SKILL.md (code review #1).
const artifact = ".agent-team/artifacts/golden/answer.txt";
const answer = "The golden answer is 42.";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=Golden", "-c", "user.email=golden@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args,
  ], { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
}

function offlineProvider(taskId: string) {
  const reviews: TranscriptContext["messages"][] = [];
  const reads: string[] = [];
  const failures: string[] = [];
  let claimedRevision = 0;
  const streamFn: StreamFn = (model, context) => {
    const reviewer = model.id === "reviewer";
    const last = context.messages.at(-1);
    const result = last?.role === "toolResult" ? last : undefined;
    const text = result ? contentText(result.content) : "";
    let response: AssistantMessage["content"][number];
    if (result?.isError) {
      failures.push(`${model.id}.${result.toolName}: ${text}`);
      response = { type: "text", text: "CHANGES_REQUESTED: tool error" };
    } else if (reviewer) {
      if (!result) {
        reviews.push([...context.messages]);
        response = { type: "toolCall", id: "inspect", name: "read_file", arguments: { path: artifact } };
      } else {
        reads.push(text);
        response = { type: "text", text: text === answer ? "APPROVED: verified report" : "CHANGES_REQUESTED: wrong answer" };
      }
    } else if (!result) {
      response = { type: "toolCall", id: "get", name: "team_task_get", arguments: { task_id: taskId } };
    } else if (result.toolName === "team_task_get") {
      response = { type: "toolCall", id: "claim", name: "team_task_update", arguments: {
        action: "claim", task_id: taskId, expected_revision: JSON.parse(text).revision,
      } };
    } else if (result.toolCallId === "claim") {
      claimedRevision = JSON.parse(text).revision;
      response = { type: "toolCall", id: "write", name: "write_file", arguments: { path: artifact, content: answer } };
    } else if (result.toolName === "write_file") {
      response = { type: "toolCall", id: "complete", name: "team_task_update", arguments: {
        action: "complete", task_id: taskId, expected_revision: claimedRevision,
        output: "Ready for review", artifact_paths: [artifact],
      } };
    } else {
      response = { type: "text", text: "Submitted report." };
    }

    // Unequal cache ratios and request counts distinguish weighted aggregation from averaging.
    const input = reviewer ? 24 : 12;
    const cacheRead = reviewer ? 8 : 36;
    const cacheWrite = reviewer ? 2 : 3;
    const stopReason = response.type === "toolCall" ? "toolUse" : "stop";
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [response], stopReason, timestamp: Date.now(),
      usage: {
        input, output: 4, cacheRead, cacheWrite, totalTokens: input + 4 + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: stopReason, message });
    stream.end();
    return stream;
  };
  return { streamFn, reviews, reads, failures };
}

it("approves a plan, reviews an isolated artifact, invalidates stale verdicts and merges safely", async ({ onTestFinished }) => {
  const sandbox = mkdtempSync(join(tmpdir(), "agy-golden-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  // Isolate user Git settings and keep generated worktrees inside the disposable sandbox.
  for (const key of Object.keys(process.env)) if (/^GIT_/iu.test(key)) vi.stubEnv(key, undefined);
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, sandbox);
  const workspaceRoot = join(sandbox, "project");
  mkdirSync(workspaceRoot);
  git(workspaceRoot, "init", "-q");
  git(workspaceRoot, "config", "core.autocrlf", "false"); // same bytes in both checkouts on Windows
  writeFileSync(join(workspaceRoot, ".gitignore"), "/.agent-team/\n");
  git(workspaceRoot, "add", ".gitignore");
  git(workspaceRoot, "commit", "-qm", "Baseline");

  const globalConfigPath = join(sandbox, "models.json");
  const config = { protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", allowedTools: ["read_file", "write_file"] };
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    worker: { ...config, modelId: "worker" }, reviewer: { ...config, modelId: "reviewer" },
  } }));
  const board = new TaskBoard({ workspaceRoot, boardId: "golden" });
  onTestFinished(() => board.close());
  const draft = await board.proposePlan({ tasks: [{
    key: "answer", subject: "Write report", description: "Document the answer.", writeScopes: ["docs"],
    reviewModel: "reviewer", maxReviewRounds: 2,
  }] });
  expect(draft).toMatchObject({ revision: 1, status: "draft", tasks: [{ task_id: null }] });
  await expect(board.assertExecutionApproved()).rejects.toMatchObject({ code: "TEAM_PLAN_NOT_APPROVED" });
  const approved = await board.decidePlan({
    expectedRevision: draft.revision, decision: "approve", caller: "lead", callerRole: "lead",
  });
  expect(approved.status).toBe("approved");
  const taskId = approved.tasks[0]!.task_id!;
  const getTask = () => board.getTask({ taskId });
  expect(await getTask()).toMatchObject({ status: "pending", review_model: "reviewer", max_review_rounds: 2 });

  const provider = offlineProvider(taskId);
  const runtime = new ExternalRuntime({ policyText: "Follow the approved plan.", home: sandbox, globalConfigPath, streamFn: provider.streamFn });
  onTestFinished(() => runtime.close());
  const worker = await runtime.spawn(board, {
    name: "writer", modelAlias: "worker", rolePrompt: "Report author",
    initialMessage: "Writer-only instructions: complete the task.", workspaceMode: "worktree",
  });
  const worktreePath = runtime.getWorktreePath(board, worker.member_id)!;
  expect(worktreePath).toBeTruthy();
  expect(worktreePath).not.toBe(board.workspaceRoot);

  async function waitForReview(round: number) {
    // The reviewer is spawned by the completion tool, after the first wait has subscribed.
    const author = await runtime.wait(board, { mode: "all", memberIds: [worker.member_id], timeoutSeconds: 10 });
    expect(author.members[0]).toMatchObject({ status: "idle", workspace_mode: "worktree" });
    const settled = await runtime.wait(board, { mode: "all", timeoutSeconds: 10 });
    expect(settled.reason).toBe("ready");
    expect(provider.failures).toEqual([]);
    const reviewers = settled.members.filter((m) => m.model_alias === "reviewer");
    expect(reviewers).toHaveLength(round);
    expect(reviewers.at(-1)).toMatchObject({ status: "idle", read_only: true });
    const messages = provider.reviews[round - 1]!;
    const history = messages.filter((m) => m.role !== "system");
    expect(history.map((m) => m.role)).toEqual(["user"]);
    const prompt = contentText(history[0]!.content);
    expect(prompt).toContain(artifact);
    expect(prompt).not.toContain("Writer-only instructions");
    const tools = getCurrentTools(messages).map((t) => t.name);
    expect(tools).toContain("read_file");
    expect(tools).not.toContain("write_file");
    expect(tools).not.toContain("team_task_update");
    expect(provider.reads[round - 1]).toBe(answer);
    // Idle notifications precede the asynchronous verdict transaction.
    await expect.poll(getTask, { timeout: 5_000 }).toMatchObject({
      status: "completed", review_status: "passed", review_rounds: 1, artifact_paths: [artifact],
    });
    return getTask();
  }

  const first = await waitForReview(1);
  expect(existsSync(join(workspaceRoot, artifact))).toBe(false);
  expect(readFileSync(join(worktreePath, artifact), "utf8")).toBe(answer);
  await board.updateTask({ taskId, action: "reopen", expectedRevision: first.revision, caller: "lead", callerRole: "lead" });
  const reopened = await getTask();
  expect(reopened.status).toBe("pending");
  expect(reopened.review_status).toBeUndefined();
  expect(reopened.review_rounds ?? 0).toBe(0);
  const lateVerdict = () => board.recordReviewOutcome({
    taskId, expectedRevision: first.revision, reviewStatus: "changes_requested", reviewRounds: 2, reopen: true,
  });
  await expect(lateVerdict()).rejects.toMatchObject({ code: "TEAM_TASK_STALE_REVISION" });
  expect(await getTask()).toEqual(reopened);
  await runtime.message(board, { memberId: worker.member_id, message: "Recheck the report and resubmit." });
  const final = await waitForReview(2);
  // A status-only guard would accept the same delayed write now that the task is completed again.
  await expect(lateVerdict()).rejects.toMatchObject({ code: "TEAM_TASK_STALE_REVISION" });
  expect(await getTask()).toEqual(final);

  await runtime.status(board); // flush the activity file consumed by the UI
  const snapshot = await buildUiSnapshot(board);
  expect(snapshot.plan).toMatchObject({ status: "approved", revision: approved.revision, task_count: 1 });
  expect(snapshot.all_completed).toBe(true);
  expect(snapshot.tasks).toMatchObject([{
    id: taskId, status: "completed", revision: final.revision, owner: worker.member_id,
    review_status: "passed", review_rounds: 1, artifact_paths: [artifact],
  }]);
  // Two submissions, each with five worker turns plus two turns in a fresh reviewer.
  expect(snapshot.nodes.find((n) => n.model_alias === "worker")?.usage).toMatchObject({
    input_tokens: 120, cache_read_tokens: 360, cache_write_tokens: 30,
  });
  expect(snapshot.totals).toMatchObject({ cache_read_tokens: 392, cache_write_tokens: 38 });
  expect(snapshot.totals?.cache_hit_rate).toBeCloseTo((360 + 32) / (120 + 96 + 360 + 32), 8);

  git(worktreePath, "add", "-f", "--", artifact); // .agent-team/ is gitignored
  git(worktreePath, "commit", "-qm", "Reviewed report");
  const commit = git(worktreePath, "rev-parse", "HEAD");
  expect(git(worktreePath, "status", "--porcelain", "--ignored")).toBe("");
  expect(git(workspaceRoot, "rev-list", "--count", `HEAD..${commit}`)).toBe("1");
  await runtime.close(); // release every member before testing ancestry, not just the active-member guard
  const before = await gcStaleWorktrees({ workspaceRoot });
  expect(before.removed_paths).toEqual([]);
  expect(before.skipped_paths.map((p) => resolve(p))).toContain(resolve(worktreePath));
  expect(git(worktreePath, "rev-parse", "HEAD")).toBe(commit);
  const merged = await mergeWorktreeIntoWorkspace({
    workspaceRoot, worktreePath, writeScopes: final.write_scopes, strategy: "merge", confirmed: true,
    artifactBoardId: board.boardId,
  });
  expect(merged).toMatchObject({
    merged: true, changed_files: [artifact], manual_cleanup_required: false, worktree_path: resolve(worktreePath),
  });
  expect(readFileSync(join(workspaceRoot, artifact), "utf8")).toBe(answer);
  const after = await gcStaleWorktrees({ workspaceRoot });
  expect(after.removed_paths.map((p) => resolve(p))).toContain(resolve(worktreePath));
  expect(existsSync(worktreePath)).toBe(false);
}, 40_000);

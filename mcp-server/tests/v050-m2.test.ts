/**
 * Antigravity Agent Team v0.5.0 — M2 Acceptance Tests.
 *
 * Covers:
 * 1. M2.1: Opt-in Self-Claim (`auto_claim: true`, default false) respecting `read_only` & tool whitelist + write_scopes overlap warnings
 * 2. M2.2: 1-to-1 Peer Messaging (`team_member_message`) via follow_up queue, forbidding broadcasts/self, enforcing `p2pMaxMessagesPerTask` cap
 * 3. M2.3: Parallel Worktree read-only conflict preflight (`git merge-tree --write-tree`), write_scopes verification, confirmed squash/merge without deleting branches, and safe GC
 * 4. M2.4: Automated Fresh-Context Review Gate (`review_model`, P0/P1 rework loop, `passed` / `caught_and_fixed` badges) + `context_mode: "fresh" | "fork"`
 * 5. M2.5: Board Cost / Duration / Rework Summary Bar (`buildUiSnapshot` totals)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { setApprovalMode } from "../src/approval.js";
import { bindNativeMember } from "../src/activity.js";
import type { WakeInput } from "../src/wake-queue.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import { saveRuntimePolicyPatch } from "../src/runtime-policy.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";
import {
  checkWorktreeMergeConflicts,
  gcStaleWorktrees,
  mergeWorktreeIntoWorkspace,
} from "../src/worktree-merge.js";

const tempDirs: string[] = [];
const runtimes: ExternalRuntime[] = [];

function makeTempDir(prefix = "v050-m2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function writeModelsJson(home: string, aliases: string[] = ["worker-model", "review-model"]): void {
  const dir = join(home, ".gemini", "config", "agent-team");
  mkdirSync(dir, { recursive: true });
  const models: Record<string, Record<string, unknown>> = {};
  for (const alias of aliases) {
    models[alias] = {
      protocol: "openai-completions",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKeyEnv: "MOCK_M2_API_KEY",
      modelId: alias,
      contextWindow: 128_000,
      maxTokens: 4096,
      allowedTools: ["read_file", "write_file", "edit_file"],
    };
  }
  writeFileSync(join(dir, "models.json"), JSON.stringify({ models }, null, 2), "utf8");
}

function makeRuntime(home: string, wakes?: WakeInput[]): ExternalRuntime {
  const rt = new ExternalRuntime({
    policyText: "Follow board rules.",
    ...(wakes ? { wakeWriter: async (event: WakeInput) => { wakes.push(event); } } : {}),
    env: { ...process.env, MOCK_M2_API_KEY: "sk-test-m2-key" },
    globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
    home,
  });
  runtimes.push(rt);
  return rt;
}

function makeAssistantReply(
  model: Model<Api>,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
  tokens = 1200,
  cost = 0.012,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: Math.round(tokens * 0.7),
      output: Math.round(tokens * 0.3),
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: tokens,
      cost: { input: cost * 0.6, output: cost * 0.4, cacheRead: 0, cacheWrite: 0, total: cost },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function scriptedStream(
  handler: (callIndex: number, model: Model<Api>, context: Parameters<StreamFn>[1]) => AssistantMessage,
): StreamFn {
  let calls = 0;
  return (model, context) => {
    const idx = calls++;
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const msg = handler(idx, model, context);
      stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
      stream.end();
    });
    return stream;
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("v0.5.0 M2 — Autonomous Team Coordination, Worktree Merge, Review Gate", () => {
  // ── M2.1: Opt-in Self-Claim ──────────────────────────────────────────────
  describe("M2.1: Opt-in Self-Claim (auto_claim)", () => {
    it("claims the next ready unowned pending task after completing current task when auto_claim=true", async () => {
      const ws = makeTempDir("m2-autoclaim-");
      const home = makeTempDir("m2-home-");
      writeModelsJson(home);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-auto", stateDir: ".agent-team" });
      const t1 = await board.createTask({
        subject: "Task 1",
        description: "First task",
        writeScopes: ["src/a.ts"],
      });
      const t2 = await board.createTask({
        subject: "Task 2",
        description: "Second ready task",
        writeScopes: ["src/b.ts"],
      });
      await board.updateTask({
        taskId: t1.id,
        expectedRevision: t1.revision,
        action: "claim",
        caller: "ext:alice",
        callerRole: "member",
      });

      const rt = makeRuntime(home);

      let completedSecond = false;
      const streamFn = scriptedStream((idx, model, ctx) => {
        if (idx === 0) {
          return makeAssistantReply(
            model,
            [{
              type: "toolCall",
              id: "tc-1",
              name: "team_task_update",
              arguments: { task_id: t1.id, expected_revision: 2, action: "complete", output: "T1 done" },
            }],
            "toolUse",
          );
        }
        if (idx === 1) {
          return makeAssistantReply(model, [{ type: "text", text: "Completed T1." }], "stop");
        }
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
        const promptText = typeof lastUser?.content === "string"
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
            : "";
        if (promptText.includes(t2.id) && !completedSecond) {
          completedSecond = true;
          return makeAssistantReply(
            model,
            [{
              type: "toolCall",
              id: "tc-2",
              name: "team_task_update",
              arguments: { task_id: t2.id, expected_revision: 2, action: "complete", output: "T2 done via auto_claim" },
            }],
            "toolUse",
          );
        }
        return makeAssistantReply(model, [{ type: "text", text: "All done." }], "stop");
      });

      await rt.spawn(board, {
        name: "alice",
        modelAlias: "worker-model",
        rolePrompt: "Worker",
        initialMessage: "Finish T1",
        autoClaim: true,
        streamFn,
      });

      await rt.wait(board, { memberIds: ["ext:alice"], mode: "all", timeoutSeconds: 10 });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const latestT2 = await board.getTask({ taskId: t2.id });
        if (latestT2.status === "completed") break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const finalT1 = await board.getTask({ taskId: t1.id });
      const finalT2 = await board.getTask({ taskId: t2.id });
      expect(finalT1.status).toBe("completed");
      expect(finalT2.status).toBe("completed");
      expect(finalT2.owner).toBe("ext:alice");
    });

    it("read_only member with auto_claim=true skips write-scoped tasks", async () => {
      const ws = makeTempDir("m2-autoclaim-ro-");
      const home = makeTempDir("m2-home-ro-");
      writeModelsJson(home);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-ro", stateDir: ".agent-team" });
      const t1 = await board.createTask({ subject: "Audit 1", description: "RO task", writeScopes: [] });
      const tWrite = await board.createTask({ subject: "Code change", description: "Write task", writeScopes: ["src/core.ts"] });
      await board.updateTask({
        taskId: t1.id,
        expectedRevision: t1.revision,
        action: "claim",
        caller: "ext:auditor",
        callerRole: "member",
      });

      const rt = makeRuntime(home);

      const streamFn = scriptedStream((idx, model) => {
        if (idx === 0) {
          return makeAssistantReply(
            model,
            [{
              type: "toolCall",
              id: "tc-ro-1",
              name: "team_task_update",
              arguments: { task_id: t1.id, expected_revision: 2, action: "complete", output: "Audit done" },
            }],
            "toolUse",
          );
        }
        return makeAssistantReply(model, [{ type: "text", text: "Done." }], "stop");
      });

      await rt.spawn(board, {
        name: "auditor",
        modelAlias: "worker-model",
        rolePrompt: "Read-only auditor",
        initialMessage: "Run audit",
        readOnly: true,
        autoClaim: true,
        streamFn,
      });

      await rt.wait(board, { memberIds: ["ext:auditor"], mode: "all", timeoutSeconds: 10 });
      await new Promise((r) => setTimeout(r, 120));

      const afterWrite = await board.getTask({ taskId: tWrite.id });
      expect(afterWrite.status).toBe("pending");
      expect(afterWrite.owner).toBeNull();
    });
  });

  // ── M2.2: 1-to-1 Peer Messaging ──────────────────────────────────────────
  describe("M2.2: 1-to-1 Peer Messaging (team_member_message)", () => {
    it("delivers 1-to-1 messages, rejects broadcasts/self, and enforces p2pMaxMessagesPerTask cap", async () => {
      const ws = makeTempDir("m2-p2p-");
      const home = makeTempDir("m2-home-p2p-");
      writeModelsJson(home);
      await setApprovalMode("workspace", "auto", ws, home);
      await saveRuntimePolicyPatch({
        scope: "workspace",
        workspaceRoot: ws,
        home,
        patch: { p2pMaxMessagesPerTask: 2 },
      });

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-p2p", stateDir: ".agent-team" });
      const rt = makeRuntime(home);

      const bobReceived: string[] = [];
      await rt.spawn(board, {
        name: "bob",
        modelAlias: "worker-model",
        rolePrompt: "Bob",
        initialMessage: "Stand by",
        streamFn: scriptedStream((_idx, model, ctx) => {
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
          const txt = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
              : "";
          bobReceived.push(txt);
          return makeAssistantReply(model, [{ type: "text", text: "Ack" }], "stop");
        }),
      });
      await rt.wait(board, { memberIds: ["ext:bob"], mode: "all", timeoutSeconds: 5 });

      const toolResults: string[] = [];
      await rt.spawn(board, {
        name: "alice",
        modelAlias: "worker-model",
        rolePrompt: "Alice",
        initialMessage: "Send P2P messages",
        streamFn: scriptedStream((idx, model, ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
          if (lastTool && Array.isArray(lastTool.content)) {
            toolResults.push(lastTool.content.map((c) => ("text" in c ? c.text : "")).join(""));
          }
          if (idx === 0) {
            return makeAssistantReply(
              model,
              [{ type: "toolCall", id: "p-bc", name: "team_member_message", arguments: { to_member_id: "all", message: "hello everyone" } }],
              "toolUse",
            );
          }
          if (idx === 1) {
            return makeAssistantReply(
              model,
              [{ type: "toolCall", id: "p-1", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "API schema updated" } }],
              "toolUse",
            );
          }
          if (idx === 2) {
            return makeAssistantReply(
              model,
              [{ type: "toolCall", id: "p-2", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "Second sync note" } }],
              "toolUse",
            );
          }
          if (idx === 3) {
            return makeAssistantReply(
              model,
              [{ type: "toolCall", id: "p-3", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "Third message over cap" } }],
              "toolUse",
            );
          }
          return makeAssistantReply(model, [{ type: "text", text: "Finished P2P checks." }], "stop");
        }),
      });

      await rt.wait(board, { memberIds: ["ext:alice", "ext:bob"], mode: "all", timeoutSeconds: 10 });
      await new Promise((r) => setTimeout(r, 150));

      expect(toolResults[0]).toContain("Broadcast");
      expect(toolResults[1]).toContain('"delivered":true');
      expect(toolResults[2]).toContain('"count_for_task":2');
      expect(toolResults[3]).toContain("Peer message limit reached");
      expect(bobReceived.some((m) => m.includes("API schema updated"))).toBe(true);
    });
  });

  // ── M2.3: Parallel Worktree Preflight, Merge & GC ────────────────────────
  describe("M2.3: Parallel Worktree Preflight, Confirmed Merge & Safe GC", () => {
    it("preflights clean merge, flags out-of-scope files, detects conflicts, merges with squash without deleting branches, and preserves unowned worktrees", async () => {
      const repo = makeTempDir("m2-wt-repo-");
      git(repo, ["init", "-b", "main"]);
      // Pin line-ending conversion locally (same as e2e-golden-lifecycle.test.ts):
      // worktree-merge strips GIT_* from child environments, so a machine-wide
      // core.autocrlf=true would otherwise leave the squash merge looking dirty.
      git(repo, ["config", "core.autocrlf", "false"]);
      mkdirSync(join(repo, "src"), { recursive: true });
      writeFileSync(join(repo, "src", "app.ts"), "export const version = 1;\n", "utf8");
      writeFileSync(join(repo, "README.md"), "# Repo\n", "utf8");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial"]);

      const wtDir = join(makeTempDir("m2-wt-linked-"), "agent-team-worker1");
      git(repo, ["worktree", "add", "--detach", wtDir, "HEAD"]);
      writeFileSync(join(wtDir, "src", "feature.ts"), "export const feat = true;\n", "utf8");
      git(wtDir, ["add", "src/feature.ts"]);
      git(wtDir, ["commit", "-m", "add feature"]);

      const cleanCheck = await checkWorktreeMergeConflicts({
        workspaceRoot: repo,
        worktreePath: wtDir,
        writeScopes: ["src/"],
      });
      expect(cleanCheck).toMatchObject({
        ok: true,
        can_merge: true,
        has_conflicts: false,
        main_dirty: false,
        worktree_dirty: false,
        out_of_scope_files: [],
        changed_files: ["src/feature.ts"],
      });
      expect(cleanCheck.changed_files).toContain("src/feature.ts");
      expect(cleanCheck.out_of_scope_files).toEqual([]);

      const oosCheck = await checkWorktreeMergeConflicts({
        workspaceRoot: repo,
        worktreePath: wtDir,
        writeScopes: ["docs/"],
      });
      expect(oosCheck.can_merge).toBe(false);
      expect(oosCheck.out_of_scope_files).toContain("src/feature.ts");

      await expect(
        mergeWorktreeIntoWorkspace({
          workspaceRoot: repo,
          worktreePath: wtDir,
          strategy: "squash",
          confirmed: false,
          writeScopes: ["src/"],
        }),
      ).rejects.toThrow(/confirmed/i);

      const branchesBefore = git(repo, ["branch", "--list"]);
      const merged = await mergeWorktreeIntoWorkspace({
        workspaceRoot: repo,
        worktreePath: wtDir,
        strategy: "squash",
        confirmed: true,
        writeScopes: ["src/"],
      });
      expect(merged.merged).toBe(true);
      expect(existsSync(join(repo, "src", "feature.ts"))).toBe(true);
      expect(git(repo, ["branch", "--list"])).toBe(branchesBefore);

      git(repo, ["commit", "-m", "squash merge feature"]);

      const wtConflict = join(makeTempDir("m2-wt-conflict-"), "agent-team-conflict");
      git(repo, ["worktree", "add", "--detach", wtConflict, "HEAD"]);
      writeFileSync(join(repo, "src", "app.ts"), "export const version = 2;\n", "utf8");
      git(repo, ["add", "src/app.ts"]);
      git(repo, ["commit", "-m", "main edit"]);

      writeFileSync(join(wtConflict, "src", "app.ts"), "export const version = 999;\n", "utf8");
      git(wtConflict, ["add", "src/app.ts"]);
      git(wtConflict, ["commit", "-m", "wt conflicting edit"]);

      const conflictCheck = await checkWorktreeMergeConflicts({
        workspaceRoot: repo,
        worktreePath: wtConflict,
        writeScopes: ["src/"],
      });
      expect(conflictCheck.has_conflicts).toBe(true);
      expect(conflictCheck.can_merge).toBe(false);
      expect(conflictCheck.conflict_files).toContain("src/app.ts");
      expect(git(repo, ["status", "--porcelain"])).toBe("");

      rmSync(wtDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      const gcResult = await gcStaleWorktrees({ workspaceRoot: repo });
      // Neither a stale registration nor a look-alike name proves ownership.
      expect(gcResult.pruned).toBe(false);
      expect(gcResult.removed_paths).toEqual([]);
      expect(git(repo, ["worktree", "list", "--porcelain"])).toContain("agent-team-worker1");
      expect(git(repo, ["branch", "--list"])).toBe(branchesBefore);
    }, 20_000);
  });

  // ── M2.4: Automated Review Gate + context_mode: fresh | fork ─────────────
  describe("M2.4: Automated Review Gate & context_mode (fresh / fork)", () => {
    it("runs fresh read-only reviewer, routes P1 rework back to worker, and marks caught_and_fixed on Round 2 pass", async () => {
      const ws = makeTempDir("m2-review-");
      const home = makeTempDir("m2-home-review-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-rev", stateDir: ".agent-team" });
      await bindNativeMember(board, { conversationId: "b3e42a88-1134-49ed-9f1a-dbc923092010", memberId: "lead", role: "lead" });
      const task = await board.createTask({
        subject: "Implement parser",
        description: "Build parser with review gate",
        writeScopes: ["src/parser.ts"],
        reviewModel: "review-model",
        maxReviewRounds: 2,
      });
      await board.updateTask({
        taskId: task.id,
        expectedRevision: task.revision,
        action: "claim",
        caller: "ext:dev",
        callerRole: "member",
      });

      let reviewCall = 0;
      const defaultStreamFn: StreamFn = (model, context) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          let msg: AssistantMessage;
          if (model.id === "review-model") {
            reviewCall += 1;
            if (reviewCall === 1) {
              msg = makeAssistantReply(
                model,
                [{ type: "text", text: "CHANGES_REQUESTED (P1): Missing null guard in src/parser.ts" }],
                "stop",
              );
            } else {
              msg = makeAssistantReply(
                model,
                [{ type: "text", text: "APPROVED: Null guard verified, looks solid." }],
                "stop",
              );
            }
          } else {
            const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
            const txt = typeof lastUser?.content === "string"
              ? lastUser.content
              : Array.isArray(lastUser?.content)
                ? lastUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
                : "";
            const hasToolResult = context.messages[context.messages.length - 1]?.role === "toolResult";
            if (hasToolResult) {
              msg = makeAssistantReply(model, [{ type: "text", text: "Submitted task update." }], "stop");
            } else if (txt.includes("CHANGES_REQUESTED")) {
              msg = makeAssistantReply(
                model,
                [{
                  type: "toolCall",
                  id: "w-rework",
                  name: "team_task_update",
                  // 2 claimed → 3 submitted → 4 handed back directly (no unowned pending state).
                  arguments: { task_id: task.id, expected_revision: 4, action: "complete", output: "Fixed P1 null guard" },
                }],
                "toolUse",
              );
            } else {
              msg = makeAssistantReply(
                model,
                [{
                  type: "toolCall",
                  id: "w-init",
                  name: "team_task_update",
                  arguments: { task_id: task.id, expected_revision: 2, action: "complete", output: "Initial parser implementation" },
                }],
                "toolUse",
              );
            }
          }
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          stream.end();
        });
        return stream;
      };

      const wakes: WakeInput[] = [];
      const rt = makeRuntime(home, wakes);

      await rt.spawn(board, {
        name: "dev",
        modelAlias: "worker-model",
        rolePrompt: "Developer",
        initialMessage: "Complete parser task",
        streamFn: defaultStreamFn,
      });

      const deadline = Date.now() + 8_000;
      let latest = await board.getTask({ taskId: task.id });
      while (Date.now() < deadline) {
        latest = await board.getTask({ taskId: task.id });
        if (latest.review_status === "caught_and_fixed" || latest.review_status === "passed") break;
        await new Promise((r) => setTimeout(r, 80));
      }

      expect(latest.status).toBe("completed");
      expect(latest.review_status).toBe("caught_and_fixed");
      expect(latest.revision).toBe(6);
      expect(latest.review_rounds).toBe(2);
      expect(latest.output).toBe("Fixed P1 null guard");
      expect(latest.accepted).toBe(true);
      expect(latest.review_rework_count).toBe(1);
      await expect.poll(() => wakes.filter(w => w.kind === "completed")).toMatchObject([
        { memberId: expect.stringMatching(/^ext:rev-/), summary: expect.stringContaining(`Review approved ${task.id}`) },
      ]);
      expect(wakes.filter(w => w.summary.startsWith(`Submitted ${task.id}@`)).map(w => w.kind)).toEqual(["message", "message"]);
    });

    it("injects structured summary when context_mode=fork and omits it when context_mode=fresh", async () => {
      const ws = makeTempDir("m2-fork-");
      const home = makeTempDir("m2-home-fork-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-fork", stateDir: ".agent-team" });
      const rt = makeRuntime(home);

      await rt.spawn(board, {
        name: "origin",
        modelAlias: "worker-model",
        rolePrompt: "Origin worker",
        initialMessage: "Investigate bug",
        streamFn: scriptedStream((_idx, model) =>
          makeAssistantReply(model, [{ type: "text", text: "Root cause is missing lock in scheduler.ts" }], "stop"),
        ),
      });
      await rt.wait(board, { memberIds: ["ext:origin"], mode: "all", timeoutSeconds: 5 });

      let forkPrompt = "";
      await rt.spawn(board, {
        name: "forked",
        modelAlias: "review-model",
        rolePrompt: "Forked worker",
        initialMessage: "Continue fix",
        contextMode: "fork",
        forkFromMemberId: "ext:origin",
        streamFn: scriptedStream((_idx, model, ctx) => {
          const firstUser = ctx.messages.find((m) => m.role === "user");
          forkPrompt = typeof firstUser?.content === "string"
            ? firstUser.content
            : Array.isArray(firstUser?.content)
              ? firstUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
              : "";
          return makeAssistantReply(model, [{ type: "text", text: "Fixed." }], "stop");
        }),
      });

      let freshPrompt = "";
      await rt.spawn(board, {
        name: "freshone",
        modelAlias: "review-model",
        rolePrompt: "Fresh worker",
        initialMessage: "Independent check",
        contextMode: "fresh",
        forkFromMemberId: "ext:origin",
        streamFn: scriptedStream((_idx, model, ctx) => {
          const firstUser = ctx.messages.find((m) => m.role === "user");
          freshPrompt = typeof firstUser?.content === "string"
            ? firstUser.content
            : Array.isArray(firstUser?.content)
              ? firstUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
              : "";
          return makeAssistantReply(model, [{ type: "text", text: "Checked." }], "stop");
        }),
      });

      await rt.wait(board, { memberIds: ["ext:forked", "ext:freshone"], mode: "all", timeoutSeconds: 5 });

      expect(forkPrompt).toContain("Forked Context Handoff from ext:origin");
      expect(forkPrompt).toContain("missing lock in scheduler.ts");
      expect(freshPrompt).not.toContain("Forked Context Handoff");
    });

    it("R17 prioritizes current task instructions over 180 long handoff paths and reports missing/empty sources", async () => {
      const ws = makeTempDir("m2-fork-r17-");
      const home = makeTempDir("m2-home-fork-r17-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-fork-r17", stateDir: ".agent-team" });
      const rt = makeRuntime(home);

      await rt.spawn(board, {
        name: "origin180",
        modelAlias: "worker-model",
        rolePrompt: "Origin worker",
        initialMessage: "Collect broad changes",
        streamFn: scriptedStream((_idx, model) =>
          makeAssistantReply(model, [{ type: "text", text: `Prior finding: ${"summary-detail ".repeat(400)}` }], "stop"),
        ),
      });
      await rt.spawn(board, {
        name: "emptyorigin",
        modelAlias: "worker-model",
        rolePrompt: "Empty origin worker",
        initialMessage: "Check empty state",
        streamFn: scriptedStream((_idx, model) =>
          makeAssistantReply(model, [{ type: "text", text: "" }], "stop"),
        ),
      });
      await rt.wait(board, { memberIds: ["ext:origin180", "ext:emptyorigin"], mode: "all", timeoutSeconds: 5 });

      // Populate 180 long modified file paths (~100 chars each, >18 KiB if dumped verbatim).
      const boardState = [...(rt as unknown as { boards: Map<string, { members: Map<string, { modifiedFiles: Set<string>; lastSummary: string | null }> }> }).boards.values()][0]!;
      const originRecord = boardState.members.get("ext:origin180")!;
      for (let i = 1; i <= 180; i += 1) {
        const idx = String(i).padStart(3, "0");
        originRecord.modifiedFiles.add(`packages/subsystem-alpha/modules/domain-service-layer/component-handler-implementation-${idx}.ts`);
      }
      const emptyRecord = boardState.members.get("ext:emptyorigin")!;
      emptyRecord.lastSummary = null;
      emptyRecord.modifiedFiles.clear();

      const taskGoal = "GOAL: Fix token accounting race in src/external/runtime.ts without changing budget grant policy.";
      const acceptance = "ACCEPTANCE: typecheck passes, v063-budget-usage.test.ts passes, zero UI liquid-glass regressions.";
      const correction = "CORRECTION: Do NOT rewrite unrelated modules or drop backward compatibility for legacy journals.";
      const fullCurrentInstruction = `${taskGoal}\n${acceptance}\n${correction}\nEND_MARKER_R17`;

      let fork180Prompt = "";
      let missingSourcePrompt = "";
      let emptySourcePrompt = "";

      const readUserText = (ctx: { messages: readonly { role: string; content?: unknown }[] }): string => {
        const firstUser = ctx.messages.find((m) => m.role === "user");
        return typeof firstUser?.content === "string"
          ? firstUser.content
          : Array.isArray(firstUser?.content)
            ? firstUser.content.map((c) => (typeof c === "object" && c !== null && "text" in c ? String((c as { text: unknown }).text) : "")).join("\n")
            : "";
      };

      await rt.spawn(board, {
        name: "forked180",
        modelAlias: "review-model",
        rolePrompt: "Forked worker",
        initialMessage: fullCurrentInstruction,
        contextMode: "fork",
        forkFromMemberId: "ext:origin180",
        streamFn: scriptedStream((_idx, model, ctx) => {
          fork180Prompt = readUserText(ctx);
          return makeAssistantReply(model, [{ type: "text", text: "Done." }], "stop");
        }),
      });

      await rt.spawn(board, {
        name: "forkedmissing",
        modelAlias: "review-model",
        rolePrompt: "Forked worker",
        initialMessage: fullCurrentInstruction,
        contextMode: "fork",
        forkFromMemberId: "ext:ghost-source",
        streamFn: scriptedStream((_idx, model, ctx) => {
          missingSourcePrompt = readUserText(ctx);
          return makeAssistantReply(model, [{ type: "text", text: "Done." }], "stop");
        }),
      });

      await rt.spawn(board, {
        name: "forkedempty",
        modelAlias: "review-model",
        rolePrompt: "Forked worker",
        initialMessage: fullCurrentInstruction,
        contextMode: "fork",
        forkFromMemberId: "ext:emptyorigin",
        streamFn: scriptedStream((_idx, model, ctx) => {
          emptySourcePrompt = readUserText(ctx);
          return makeAssistantReply(model, [{ type: "text", text: "Done." }], "stop");
        }),
      });

      await rt.wait(board, { memberIds: ["ext:forked180", "ext:forkedmissing", "ext:forkedempty"], mode: "all", timeoutSeconds: 5 });

      // 1) Current task instruction, acceptance, correction and end marker are 100% preserved BEFORE handoff.
      expect(fork180Prompt.startsWith(fullCurrentInstruction)).toBe(true);
      expect(fork180Prompt).toContain(taskGoal);
      expect(fork180Prompt).toContain(acceptance);
      expect(fork180Prompt).toContain(correction);
      expect(fork180Prompt).toContain("END_MARKER_R17");
      expect(fork180Prompt.length).toBeLessThanOrEqual(16_384);
      // 2) Handoff includes bounded path sample and explicit omitted count for 180 paths.
      expect(fork180Prompt).toContain("Forked Context Handoff from ext:origin180");
      const listedPathMatches = fork180Prompt.match(/^- packages\/subsystem-alpha\/modules\//gmu) ?? [];
      expect(listedPathMatches.length).toBeGreaterThan(0);
      expect(listedPathMatches.length).toBeLessThanOrEqual(16);
      const expectedOmitted = 180 - listedPathMatches.length;
      expect(fork180Prompt).toContain(`+${expectedOmitted} more files omitted, total 180`);
      expect(fork180Prompt).toContain("reference only, not a file transfer");

      // 3) Missing fork source is reported explicitly without dropping current task instructions.
      expect(missingSourcePrompt.startsWith(fullCurrentInstruction)).toBe(true);
      expect(missingSourcePrompt).toContain("source missing");
      expect(missingSourcePrompt).toContain("ext:ghost-source");

      // 4) Empty source member is reported explicitly without dropping current task instructions.
      expect(emptySourcePrompt.startsWith(fullCurrentInstruction)).toBe(true);
      expect(emptySourcePrompt).toContain("no recorded summary or modified files");
    });

    it.each(["scope", "list", "directory", "unavailable"] as const)("labels incomplete retry attribution: %s", async mode => {
      const ws = makeTempDir("m2-retry-summary-");
      const home = makeTempDir();
      writeModelsJson(home);
      await setApprovalMode("workspace", "auto", ws, home);
      if (mode !== "unavailable") git(ws, ["init", "-b", "main"]);
      mkdirSync(join(ws, "src"));
      if (mode === "list") {
        writeFileSync(join(ws, "src", "anchor"), "base\n");
        git(ws, ["add", "src/anchor"]);
        git(ws, ["commit", "-m", "base"]);
      }
      for (let i = 0; i < (mode === "list" ? 201 : 2); i++) writeFileSync(join(ws, "src", `file-${i}`), "x");
      const board = new TaskBoard({ workspaceRoot: ws, boardId: "summary" });
      const rt = makeRuntime(home);
      try {
        const writeScopes = mode === "scope" ? [...Array.from({ length: 32 }, (_, i) => `absent-${i}`), "src"] : ["src"];
        const task = await board.createTask({ subject: "Retry", description: "Keep these instructions", writeScopes });
        let prompt = "";
        const retried = await rt.retryTaskWithModel(board, {
          taskId: task.id, modelAlias: "review-model",
          streamFn: scriptedStream((_idx, model, ctx) => {
            const content = ctx.messages.find(m => m.role === "user")?.content;
            prompt = typeof content === "string" ? content : JSON.stringify(content);
            return makeAssistantReply(model, [{ type: "text", text: "Done." }]);
          }),
        });
        await rt.wait(board, { memberIds: [retried.member_id], mode: "all", timeoutSeconds: 5 });
        expect(prompt).toContain("Keep these instructions");
        expect(prompt).not.toMatch(/无可归因记录|total 200/u);
        expect(prompt).toContain({ scope: "未覆盖全部写域", list: "文件列表有省略", directory: "目录已折叠", unavailable: "读取失败" }[mode]);
        if (mode === "list") {
          expect(prompt).toContain("src/file-");
          expect(prompt).toContain("样本");
          expect(prompt).not.toContain("补丁已截断");
        }
      } finally {
        await board.close();
      }
    });

    it("R17 retryTaskWithModel preserves full acceptance description, user hint, whole filenames and exact omitted count under tight budget", async () => {
      const ws = makeTempDir("m2-retry-r17-");
      const home = makeTempDir("m2-home-retry-r17-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      git(ws, ["init", "-b", "main"]);
      mkdirSync(join(ws, "src", "very-long-subsystem-package-directory"), { recursive: true });
      writeFileSync(join(ws, "README.md"), "base\n", "utf8");
      for (let i = 1; i <= 25; i += 1) {
        const name = `module-${String(i).padStart(2, "0")}-with-extra-long-descriptive-suffix-for-budget-pressure.ts`;
        writeFileSync(join(ws, "src", "very-long-subsystem-package-directory", name), `export const n = ${i};\n`, "utf8");
      }
      git(ws, ["add", "."]);
      git(ws, ["commit", "-m", "init"]);
      for (let i = 1; i <= 25; i += 1) {
        const name = `module-${String(i).padStart(2, "0")}-with-extra-long-descriptive-suffix-for-budget-pressure.ts`;
        writeFileSync(join(ws, "src", "very-long-subsystem-package-directory", name), `export const n = ${i + 100};\n`, "utf8");
      }

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-retry-r17", stateDir: ".agent-team" });
      const rt = makeRuntime(home);
      const longDescription = `ACCEPTANCE_START ${"spec-requirement-clause ".repeat(620)} ACCEPTANCE_END_MARKER`;
      const created = await board.createTask({
        subject: "Preserve full retry instructions",
        description: longDescription,
        writeScopes: ["src"],
      });
      const hintText = "USER_CORRECTION_HINT: Keep legacy replay untouched and verify edge case Z.";

      let capturedRetryPrompt = "";
      const retried = await rt.retryTaskWithModel(board, {
        taskId: created.id,
        modelAlias: "review-model",
        hint: hintText,
        streamFn: scriptedStream((_idx, model, ctx) => {
          const firstUser = ctx.messages.find((m) => m.role === "user");
          capturedRetryPrompt = typeof firstUser?.content === "string"
            ? firstUser.content
            : Array.isArray(firstUser?.content)
              ? firstUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
              : "";
          return makeAssistantReply(model, [{ type: "text", text: "Retried cleanly." }], "stop");
        }),
      });
      await rt.wait(board, { memberIds: [retried.member_id], mode: "all", timeoutSeconds: 5 });

      expect(capturedRetryPrompt).toContain("ACCEPTANCE_START");
      expect(capturedRetryPrompt).toContain("ACCEPTANCE_END_MARKER");
      expect(capturedRetryPrompt).toContain(hintText);
      expect(capturedRetryPrompt.indexOf(hintText)).toBeLessThan(capturedRetryPrompt.indexOf("上次负责人："));
      expect(capturedRetryPrompt.length).toBeLessThanOrEqual(16_384);

      const fileLines = capturedRetryPrompt
        .split("\n")
        .filter((line) => line.startsWith("- src/very-long-subsystem-package-directory/"));
      expect(fileLines.length).toBeGreaterThan(0);
      expect(fileLines.length).toBeLessThan(16);
      for (const line of fileLines) {
        expect(line).toMatch(/\.ts \(.+\)$/u);
      }
      const expectedOmitted = 25 - fileLines.length;
      expect(capturedRetryPrompt).toContain(`- … (+${expectedOmitted} more files omitted, total 25)`);
    });
  });

  // ── M2.5: Cost/Duration/Rework Summary Bar ───────────────────
  describe("M2.5: Board Cost/Rework Summary Bar", () => {
    it("aggregates per-model cost shares, duration, and rework_count in UiSnapshot.totals", async () => {
      const ws = makeTempDir("m2-snap-");
      const home = makeTempDir("m2-snap-home-");
      writeModelsJson(home, ["deepseek-chat", "claude-opus"]);
      await setApprovalMode("workspace", "auto", ws, home);
      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-snap", stateDir: ".agent-team" });
      const t = await board.createTask({
        subject: "Reviewed task",
        description: "Has review rounds",
        reviewModel: "claude-opus",
        maxReviewRounds: 2,
      });
      const claimed = await board.updateTask({
        taskId: t.id, expectedRevision: t.revision, action: "claim", caller: "ext:dev", callerRole: "member",
      });
      const completed = await board.updateTask({
        taskId: t.id, expectedRevision: claimed.revision, action: "complete", caller: "ext:dev", callerRole: "member",
      });
      await board.recordReviewOutcome({
        taskId: t.id,
        expectedRevision: completed.revision,
        reviewStatus: "caught_and_fixed",
        reviewRounds: 2,
      });

      const rt = makeRuntime(home);
      await rt.spawn(board, {
        name: "dev",
        modelAlias: "deepseek-chat",
        rolePrompt: "Dev",
        initialMessage: "Code",
        streamFn: scriptedStream((_idx, model) =>
          makeAssistantReply(model, [{ type: "text", text: "Done coding" }], "stop", 3000, 0.03),
        ),
      });
      await rt.spawn(board, {
        name: "rev",
        modelAlias: "claude-opus",
        rolePrompt: "Reviewer",
        initialMessage: "Review",
        readOnly: true,
        streamFn: scriptedStream((_idx, model) =>
          makeAssistantReply(model, [{ type: "text", text: "Done reviewing" }], "stop", 1000, 0.07),
        ),
      });
      await rt.wait(board, { memberIds: ["ext:dev", "ext:rev"], mode: "all", timeoutSeconds: 5 });
      await rt.close();

      const snapshot = await buildUiSnapshot(board);

      expect(snapshot.totals?.total_tokens).toBe(4000);
      expect(snapshot.totals?.cost_usd).toBeCloseTo(0.1, 4);
      expect(snapshot.totals?.rework_count).toBe(2);
      expect(snapshot.totals?.by_model).toHaveLength(2);
      expect(snapshot.totals?.by_model?.[0]?.alias).toBe("claude-opus");
      expect(snapshot.totals?.by_model?.[0]?.share_pct).toBeCloseTo(70, 0);
      expect(snapshot.tasks[0]?.review_status).toBe("caught_and_fixed");
      expect(snapshot.tasks[0]?.review_rounds).toBe(2);
    });
  });

  // ── Review Fix Regressions (F1, F3, F4) ──────────────────────────────────
  describe("Review Fix Regressions (F1, F3, F4)", () => {
    it("F1: blocks task as changes_requested when max_review_rounds is exhausted or reviewer produces empty verdict", async () => {
      const ws = makeTempDir("m2-f1-");
      const home = makeTempDir("m2-f1-home-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-f1", stateDir: ".agent-team" });
      const tExhaust = await board.createTask({
        subject: "Unresolved P1 task",
        description: "Stays broken across all review rounds",
        reviewModel: "review-model",
        maxReviewRounds: 1,
      });
      await board.updateTask({
        taskId: tExhaust.id,
        expectedRevision: tExhaust.revision,
        action: "claim",
        caller: "ext:dev1",
        callerRole: "member",
      });

      const rt = makeRuntime(home);

      let workerStep = 0;
      const streamFn: StreamFn = (model, context) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          let msg: AssistantMessage;
          if (model.id === "review-model") {
            msg = makeAssistantReply(
              model,
              [{ type: "text", text: "CHANGES_REQUESTED (P1): Critical null dereference remains." }],
              "stop",
            );
          } else {
            const lastIsToolResult = context.messages[context.messages.length - 1]?.role === "toolResult";
            if (lastIsToolResult) {
              msg = makeAssistantReply(model, [{ type: "text", text: "Done." }], "stop");
            } else {
              workerStep += 1;
              const expectedRev = workerStep === 1 ? 2 : 4; // Atomic handoff retains the author.
              msg = makeAssistantReply(
                model,
                [{
                  type: "toolCall",
                  id: `f1-${workerStep}`,
                  name: "team_task_update",
                  arguments: { task_id: tExhaust.id, expected_revision: expectedRev, action: "complete", output: `Attempt ${workerStep}` },
                }],
                "toolUse",
              );
            }
          }
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          stream.end();
        });
        return stream;
      };

      await rt.spawn(board, {
        name: "dev1",
        modelAlias: "worker-model",
        rolePrompt: "Dev",
        initialMessage: "Complete task",
        streamFn,
      });

      const deadline = Date.now() + 8_000;
      let latest = await board.getTask({ taskId: tExhaust.id });
      while (Date.now() < deadline) {
        latest = await board.getTask({ taskId: tExhaust.id });
        if (latest.status === "blocked") break;
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(latest.status).toBe("blocked");
      expect(latest.review_status).toBe("changes_requested");
      expect(latest.status_reason).toBe("review_max_rounds_exceeded");
      expect(latest).toMatchObject({ revision: 6, review_rework_count: 1, review_attempts: 2, accepted: false });

      // Empty reviewer output must never be marked passed
      const tEmpty = await board.createTask({
        subject: "Empty reviewer verdict",
        description: "Reviewer emits empty text",
        reviewModel: "review-model",
        maxReviewRounds: 2,
      });
      await board.updateTask({
        taskId: tEmpty.id,
        expectedRevision: tEmpty.revision,
        action: "claim",
        caller: "ext:dev2",
        callerRole: "member",
      });
      const emptyStream: StreamFn = (model, context) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          let msg: AssistantMessage;
          if (model.id === "review-model") {
            msg = makeAssistantReply(model, [{ type: "text", text: "   " }], "stop");
          } else {
            const lastIsToolResult = context.messages[context.messages.length - 1]?.role === "toolResult";
            msg = lastIsToolResult
              ? makeAssistantReply(model, [{ type: "text", text: "Submitted." }], "stop")
              : makeAssistantReply(
                  model,
                  [{
                    type: "toolCall",
                    id: "f1-empty",
                    name: "team_task_update",
                    arguments: { task_id: tEmpty.id, expected_revision: 2, action: "complete", output: "Done" },
                  }],
                  "toolUse",
                );
          }
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          stream.end();
        });
        return stream;
      };
      await rt.spawn(board, {
        name: "dev2",
        modelAlias: "worker-model",
        rolePrompt: "Dev",
        initialMessage: "Complete empty-verdict task",
        streamFn: emptyStream,
      });
      const deadline2 = Date.now() + 8_000;
      let latestEmpty = await board.getTask({ taskId: tEmpty.id });
      while (Date.now() < deadline2) {
        latestEmpty = await board.getTask({ taskId: tEmpty.id });
        if (latestEmpty.status === "blocked") break;
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(latestEmpty.status).toBe("blocked");
      expect(latestEmpty.review_status).toBe("changes_requested");
      expect(latestEmpty.status_reason).toBe("review_invalid_verdict");
    }, 15_000);

    it("F3: defers auto_claim while Fresh-Context Review is in flight and claims next task only after APPROVED", async () => {
      const ws = makeTempDir("m2-f3-");
      const home = makeTempDir("m2-f3-home-");
      writeModelsJson(home, ["worker-model", "review-model"]);
      await setApprovalMode("workspace", "auto", ws, home);

      const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-f3", stateDir: ".agent-team" });
      const t1 = await board.createTask({
        subject: "Reviewed Task 1",
        description: "Has review gate",
        writeScopes: ["src/one.ts"],
        reviewModel: "review-model",
        maxReviewRounds: 2,
      });
      const t2 = await board.createTask({
        subject: "Queued Task 2",
        description: "Should only be auto-claimed after T1 review passes",
        writeScopes: ["src/two.ts"],
      });
      await board.updateTask({
        taskId: t1.id,
        expectedRevision: t1.revision,
        action: "claim",
        caller: "ext:alice",
        callerRole: "member",
      });

      const rt = makeRuntime(home);

      let t2StatusDuringReview = "";
      let completedT2 = false;
      const streamFn: StreamFn = (model, context) => {
        const stream = createAssistantMessageEventStream();
        if (model.id === "review-model") {
          setTimeout(async () => {
            const midT2 = await board.getTask({ taskId: t2.id });
            t2StatusDuringReview = midT2.status;
            const msg = makeAssistantReply(model, [{ type: "text", text: "APPROVED: clean implementation." }], "stop");
            stream.push({ type: "done", reason: "stop", message: msg });
            stream.end();
          }, 120);
          return stream;
        }
        queueMicrotask(() => {
          const lastUser = [...context.messages].reverse().find((m) => m.role === "user");
          const txt = typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
              : "";
          const lastIsToolResult = context.messages[context.messages.length - 1]?.role === "toolResult";
          let msg: AssistantMessage;
          if (lastIsToolResult) {
            msg = makeAssistantReply(model, [{ type: "text", text: "Updated." }], "stop");
          } else if (txt.includes(t2.id) && !completedT2) {
            completedT2 = true;
            msg = makeAssistantReply(
              model,
              [{
                type: "toolCall",
                id: "f3-t2",
                name: "team_task_update",
                arguments: { task_id: t2.id, expected_revision: 2, action: "complete", output: "T2 done after T1 approved" },
              }],
              "toolUse",
            );
          } else {
            msg = makeAssistantReply(
              model,
              [{
                type: "toolCall",
                id: "f3-t1",
                name: "team_task_update",
                arguments: { task_id: t1.id, expected_revision: 2, action: "complete", output: "T1 done" },
              }],
              "toolUse",
            );
          }
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
          stream.end();
        });
        return stream;
      };

      await rt.spawn(board, {
        name: "alice",
        modelAlias: "worker-model",
        rolePrompt: "Worker",
        initialMessage: "Finish T1",
        autoClaim: true,
        streamFn,
      });

      const deadline = Date.now() + 8_000;
      let finalT2 = await board.getTask({ taskId: t2.id });
      while (Date.now() < deadline) {
        finalT2 = await board.getTask({ taskId: t2.id });
        if (finalT2.status === "completed") break;
        await new Promise((r) => setTimeout(r, 60));
      }
      const finalT1 = await board.getTask({ taskId: t1.id });
      expect(t2StatusDuringReview).toBe("pending");
      expect(finalT1.review_status).toBe("passed");
      expect(finalT2.status).toBe("completed");
      expect(finalT2.owner).toBe("ext:alice");
    }, 15_000);

    it("F4: rejects an unrelated external git repository as worktree_path without mutating workspace", async () => {
      const repoA = makeTempDir("m2-f4-a-");
      const repoB = makeTempDir("m2-f4-b-");
      git(repoA, ["init", "-b", "main"]);
      writeFileSync(join(repoA, "a.txt"), "repo A\n", "utf8");
      git(repoA, ["add", "."]);
      git(repoA, ["commit", "-m", "init A"]);

      git(repoB, ["init", "-b", "main"]);
      writeFileSync(join(repoB, "b.txt"), "repo B\n", "utf8");
      git(repoB, ["add", "."]);
      git(repoB, ["commit", "-m", "init B"]);

      const checkRes = await checkWorktreeMergeConflicts({
        workspaceRoot: repoA,
        worktreePath: repoB,
      });
      expect(checkRes.ok).toBe(false);
      expect(checkRes.can_merge).toBe(false);
      expect(checkRes.message).toContain("linked worktree");

      await expect(
        mergeWorktreeIntoWorkspace({
          workspaceRoot: repoA,
          worktreePath: repoB,
          strategy: "squash",
          confirmed: true,
        }),
      ).rejects.toThrow(/linked worktree/i);

      expect(existsSync(join(repoA, "b.txt"))).toBe(false);
      expect(git(repoA, ["status", "--porcelain"])).toBe("");
    }, 15_000);
  });
});


describe("v0.5.0 M2 — team_send_message is a Lead report channel", () => {
  it("refuses teammate targets, keeps the peer quota on team_member_message and still reports to the Lead", async () => {
    const ws = makeTempDir("m2-relay-");
    const home = makeTempDir("m2-home-relay-");
    const modelsDir = join(home, ".gemini", "config", "agent-team");
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(
      join(modelsDir, "models.json"),
      JSON.stringify({
        models: {
          "worker-model": {
            protocol: "openai-completions",
            baseUrl: "http://127.0.0.1:1/v1",
            apiKeyEnv: "MOCK_M2_API_KEY",
            modelId: "worker-model",
            contextWindow: 128_000,
            maxTokens: 4096,
            allowedTools: ["read_file", "write_file", "edit_file", "team_send_message"],
          },
        },
      }, null, 2),
      "utf8",
    );
    await setApprovalMode("workspace", "auto", ws, home);
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: { p2pMaxMessagesPerTask: 2 },
    });

    const board = new TaskBoard({ workspaceRoot: ws, boardId: "b-relay", stateDir: ".agent-team" });
    const rt = makeRuntime(home);

    const bobReceived: string[] = [];
    await rt.spawn(board, {
      name: "bob",
      modelAlias: "worker-model",
      rolePrompt: "Bob",
      initialMessage: "Stand by",
      streamFn: scriptedStream((_idx, model, ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
        const txt = typeof lastUser?.content === "string"
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((c) => ("text" in c ? c.text : "")).join("\n")
            : "";
        bobReceived.push(txt);
        return makeAssistantReply(model, [{ type: "text", text: "Ack" }], "stop");
      }),
    });
    await rt.wait(board, { memberIds: ["ext:bob"], mode: "all", timeoutSeconds: 5 });

    const toolResults: string[] = [];
    await rt.spawn(board, {
      name: "alice",
      modelAlias: "worker-model",
      rolePrompt: "Alice",
      initialMessage: "Report to the Lead and message Bob",
      streamFn: scriptedStream((idx, model, ctx) => {
        const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
        if (lastTool && Array.isArray(lastTool.content)) {
          toolResults.push(lastTool.content.map((c) => ("text" in c ? c.text : "")).join(""));
        }
        if (idx === 0) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "relay-1", name: "team_send_message", arguments: { to: "ext:bob", message: "relay bypass attempt" } }], "toolUse");
        }
        if (idx === 1) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "relay-2", name: "team_send_message", arguments: { to: "ext:bob", message: "second relay bypass attempt" } }], "toolUse");
        }
        if (idx === 2) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "peer-1", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "peer note one" } }], "toolUse");
        }
        if (idx === 3) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "peer-2", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "peer note two" } }], "toolUse");
        }
        if (idx === 4) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "peer-3", name: "team_member_message", arguments: { to_member_id: "ext:bob", task_id: "T-1", message: "peer note over cap" } }], "toolUse");
        }
        if (idx === 5) {
          return makeAssistantReply(model, [{ type: "toolCall", id: "relay-lead", name: "team_send_message", arguments: { to: "lead", message: "lead progress update" } }], "toolUse");
        }
        return makeAssistantReply(model, [{ type: "text", text: "Relay checks done." }], "stop");
      }),
    });

    const waited = await rt.wait(board, { memberIds: ["ext:alice", "ext:bob"], mode: "all", timeoutSeconds: 10 });
    await new Promise((r) => setTimeout(r, 150));

    // A teammate target is refused with the redirect and never delivered.
    expect(toolResults[0]).toContain("team_send_message is only for reporting updates to lead");
    expect(toolResults[0]).toContain("use team_member_message for 1-to-1 teammate messages");
    expect(toolResults[1]).toContain("team_send_message is only for reporting updates to lead");
    expect(bobReceived.some((m) => m.includes("relay bypass attempt"))).toBe(false);
    // The peer quota and audit trail stay on team_member_message, unaffected by the refused calls.
    expect(toolResults[2]).toContain('"count_for_task":1');
    expect(toolResults[3]).toContain('"count_for_task":2');
    expect(toolResults[4]).toContain("Peer message limit reached");
    expect(bobReceived.some((m) => m.includes("peer note one"))).toBe(true);
    // Reporting to the Lead still works and reaches the Lead as a notice.
    expect(toolResults[5]).toContain("Lead update recorded.");
    expect(waited.messages.map((m) => m.summary)).toContain("lead progress update");
    expect(waited.messages.some((m) => m.summary.includes("relay bypass attempt"))).toBe(false);
  });
});

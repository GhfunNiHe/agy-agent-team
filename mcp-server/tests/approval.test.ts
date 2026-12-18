import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { approvalStatus, setApprovalMode } from "../src/approval";
import { decidePlanWithPolicy, recordReviewWithPolicy } from "../src/approval-actions";
import { ConfigFiles } from "../src/state-files";
import { TaskBoard } from "../src/task-board";

it("resolves trusted env, the global strict floor, project preference and the default", async () => {
  const home = await mkdtemp(join(tmpdir(), "team-approval-home-"));
  const workspace = await mkdtemp(join(tmpdir(), "team-approval-project-"));
  try {
    expect(approvalStatus(workspace, {}, home)).toEqual({
      mode: "follow-host", source: "default", constraint: null,
      env_mode: null, env_state: "missing", workspace_mode: null, workspace_state: "missing",
      global_mode: null, global_state: "missing",
    });
    await setApprovalMode("global", "strict", workspace, home);
    expect(approvalStatus(workspace, {}, home)).toMatchObject({ mode: "strict", source: "global", global_state: "valid" });
    const project = new ConfigFiles("workspace", workspace, home);
    await project.update("config.json", () => ({ avatar: "keep", AGENT_TEAM_APPROVAL_MODE: "auto" }));
    await setApprovalMode("workspace", "auto", workspace, home);
    expect(project.read("config.json")).toEqual({ avatar: "keep", AGENT_TEAM_APPROVAL_MODE: "auto", approvalMode: "auto" });
    expect(approvalStatus(workspace, {}, home)).toMatchObject({
      mode: "strict", source: "global", constraint: "global_strict_floor", global_mode: "strict", workspace_mode: "auto",
    });
    for (const bad of ["invalid", "", " "]) {
      expect(approvalStatus(workspace, { AGENT_TEAM_APPROVAL_MODE: bad }, home)).toMatchObject({
        mode: "strict", source: "env", env_state: "invalid", env_mode: null, constraint: "config_error",
      });
    }
    expect(approvalStatus(workspace, { AGENT_TEAM_APPROVAL_MODE: "follow-host" }, home)).toMatchObject({
      mode: "follow-host", source: "env", env_mode: "follow-host", global_mode: "strict", env_state: "valid", constraint: null,
    });
    await setApprovalMode("global", "follow-host", workspace, home);
    expect(approvalStatus(workspace, {}, home)).toMatchObject({ mode: "auto", source: "workspace", constraint: null });
    await project.update("config.json", () => ({ approvalMode: "bad" }));
    expect(approvalStatus(workspace, {}, home)).toMatchObject({
      mode: "strict", source: "workspace", workspace_state: "invalid", constraint: "config_error",
    });
  } finally {
    await Promise.all([rm(home, { recursive: true, force: true }), rm(workspace, { recursive: true, force: true })]);
  }
});

it("fails closed on damaged configuration rather than treating it as absent", async () => {
  const home = await mkdtemp(join(tmpdir(), "team-approval-damaged-home-"));
  const workspace = await mkdtemp(join(tmpdir(), "team-approval-damaged-project-"));
  try {
    await new ConfigFiles("workspace", workspace, home).update("config.json", () => ({ approvalMode: "auto" }));
    const global = join(home, ".gemini", "config", "agent-team", "config.json");
    await mkdir(dirname(global), { recursive: true });
    expect(new ConfigFiles("global", undefined, home).read("config.json")).toBeNull();
    await writeFile(global, "{broken json");
    expect(() => new ConfigFiles("global", undefined, home).read("config.json")).toThrow("Unable to read config.json safely.");
    for (const env of [{}, { AGENT_TEAM_APPROVAL_MODE: "auto" }]) {
      expect(approvalStatus(workspace, env, home)).toMatchObject({
        mode: "strict", source: "global", global_mode: null, global_state: "read_error",
        workspace_mode: "auto", workspace_state: "valid", constraint: "config_error",
      });
    }
    await writeFile(global, JSON.stringify({ approvalMode: "follow-host" }));
    const brokenWorkspace = await mkdtemp(join(workspace, "unreadable-config-"));
    await mkdir(join(brokenWorkspace, ".agent-team", "config.json"), { recursive: true });
    expect(approvalStatus(brokenWorkspace, {}, home)).toMatchObject({
      mode: "strict", source: "workspace", workspace_state: "read_error", constraint: "config_error",
    });
  } finally {
    await Promise.all([rm(home, { recursive: true, force: true }), rm(workspace, { recursive: true, force: true })]);
  }
});

it("rechecks policy inside plan and review transactions after a permissive preflight", async () => {
  const home = await mkdtemp(join(tmpdir(), "team-approval-cas-home-"));
  const workspaceRoot = await mkdtemp(join(tmpdir(), "team-approval-cas-project-"));
  const plan = new TaskBoard({ workspaceRoot, boardId: "plan" });
  const review = new TaskBoard({ workspaceRoot, boardId: "review" });
  const model = { source: "model", caller: "lead", callerRole: "lead" } as const;
  function policyThatChangesAfterPreflight() {
    let reads = 0;
    return { home, env: { get AGENT_TEAM_APPROVAL_MODE() { return ++reads === 1 ? "follow-host" : "strict"; } } };
  }
  try {
    const draft = await plan.proposePlan({ tasks: [{ key: "one", subject: "One", description: "First task" }] });
    await expect(decidePlanWithPolicy(plan, { expectedRevision: draft.revision, decision: "approve" }, model,
      policyThatChangesAfterPreflight())).rejects.toMatchObject({ code: "TEAM_UNAUTHORIZED" });
    expect(await plan.getPlan()).toEqual(draft);
    expect((await plan.listTasks()).total).toBe(0);

    const task = await review.createTask({ subject: "Review", description: "Delivery", reviewModel: "independent" });
    const args = { taskId: task.id, caller: "worker" };
    const claimed = await review.updateTask({ ...args, expectedRevision: task.revision, action: "claim" });
    const completed = await review.updateTask({ ...args, expectedRevision: claimed.revision, action: "complete" });
    const terminal = await review.recordReviewOutcome({
      taskId: task.id, expectedRevision: completed.revision, reviewStatus: "changes_requested",
      reviewVerdict: "invalid", blockReason: "review_invalid_verdict", manualReviewRequired: true,
    });
    expect(terminal?.review_eligibility).toBe("manual_required");
    await expect(recordReviewWithPolicy(review, { taskId: task.id, expectedRevision: terminal!.revision, reviewVerdict: "approved" },
      model, policyThatChangesAfterPreflight())).rejects.toMatchObject({ code: "TEAM_UNAUTHORIZED" });
    expect(await review.getTask({ taskId: task.id })).toEqual(terminal);
  } finally {
    await Promise.all([plan.close(), review.close()]);
    await Promise.all([rm(home, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true })]);
  }
});

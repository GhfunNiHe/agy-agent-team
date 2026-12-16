import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { approvalStatus, setApprovalMode } from "../src/approval";
import { ConfigFiles } from "../src/state-files";

it("resolves approval mode env > workspace > global > default and preserves other settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "team-approval-home-"));
  const workspace = await mkdtemp(join(tmpdir(), "team-approval-project-"));
  try {
    expect(approvalStatus(workspace, {}, home)).toEqual({ mode: "follow-host", source: "default" });
    await setApprovalMode("global", "strict", workspace, home);
    expect(approvalStatus(workspace, {}, home)).toEqual({ mode: "strict", source: "global" });
    const project = new ConfigFiles("workspace", workspace, home);
    await project.update("config.json", () => ({ avatar: "keep" }));
    await setApprovalMode("workspace", "auto", workspace, home);
    expect(project.read("config.json")).toEqual({ avatar: "keep", approvalMode: "auto" });
    expect(approvalStatus(workspace, { AGENT_TEAM_APPROVAL_MODE: "invalid" }, home)).toEqual({ mode: "auto", source: "workspace" });
    expect(approvalStatus(workspace, { AGENT_TEAM_APPROVAL_MODE: "follow-host" }, home)).toEqual({ mode: "follow-host", source: "env" });
    await project.update("config.json", () => ({ approvalMode: "bad" }));
    expect(approvalStatus(workspace, {}, home)).toEqual({ mode: "strict", source: "global" });
  } finally {
    await Promise.all([rm(home, { recursive: true, force: true }), rm(workspace, { recursive: true, force: true })]);
  }
});

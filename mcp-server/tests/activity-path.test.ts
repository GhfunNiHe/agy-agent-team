import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  bindNativeMember,
  findNativeBinding,
  readBoardActivity,
  resolveHookWorkspace,
  updateBoardActivity,
} from "../src/activity";
import { TaskBoard } from "../src/task-board";
import { TeamError } from "../src/types";

let root: string;

/** Lowers only the drive letter, keeping the rest of the path lexical. */
function lowercaseDrive(value: string): string {
  if (process.platform !== "win32") return value;
  const drive = path.parse(value).root.charAt(0);
  return drive === "" ? value : drive.toLowerCase() + value.slice(1);
}

/** Folds case the way Windows path resolution does; exact elsewhere. */
function foldedCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function driveOf(value: string): string | null {
  if (process.platform !== "win32") return null;
  const head = path.parse(value).root.charAt(0);
  return head === "" ? null : head;
}

async function makeWorkspace(name: string): Promise<string> {
  const workspace = path.join(root, name);
  await mkdir(workspace, { recursive: true });
  return workspace;
}

async function captureTeamError(run: () => unknown): Promise<TeamError> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof TeamError)) throw error;
    return error;
  }
  throw new Error("expected the operation to fail with a TeamError");
}

async function linkDirectory(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EINVAL") return false;
    throw error;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agent-team-activity-path-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("lowercase Windows drive paths", () => {
  it("binds and reads a native member through lowercase drive paths", async () => {
    const workspace = await makeWorkspace("lower-drive");
    const lowerWorkspace = lowercaseDrive(workspace);
    const conversationId = randomUUID();
    const memberId = "native-lower-drive";
    const board = new TaskBoard({ workspaceRoot: lowerWorkspace, boardId: "lower-drive" });
    try {
      expect(foldedCase(board.workspaceRoot)).toBe(foldedCase(workspace));
      if (process.platform === "win32") {
        expect(driveOf(board.workspaceRoot)).toBe((driveOf(workspace) ?? "").toLowerCase());
      } else {
        expect(board.workspaceRoot).toBe(workspace);
      }

      await bindNativeMember(board, { conversationId, memberId, role: "worker" });

      const binding = await findNativeBinding(lowerWorkspace, ".agent-team", conversationId);
      expect(binding).not.toBeNull();
      expect(binding?.conversation_id).toBe(conversationId);
      expect(binding?.member_id).toBe(memberId);
      expect(binding?.board_id).toBe("lower-drive");
      expect(binding?.role).toBe("worker");

      const document = await readBoardActivity(lowerWorkspace, ".agent-team", "lower-drive");
      expect(document).not.toBeNull();
      expect(document?.board_id).toBe("lower-drive");
      expect(document?.members.some((member) => member.member_id === memberId)).toBe(true);

      const persisted = await readFile(
        path.join(workspace, ".agent-team", "native-bindings.json"),
        "utf8",
      );
      expect(persisted).toContain(conversationId);

      await updateBoardActivity(
        { workspaceRoot: lowerWorkspace, stateDir: board.stateDir, boardId: "lower-drive" },
        (latest) => {
          expect(latest.members.some((member) => member.member_id === memberId)).toBe(true);
        },
      );
    } finally {
      await board.close();
    }
  });

  it("resolves a hook workspace from lowercase drive paths", async () => {
    const workspace = await makeWorkspace("lower-drive-hook");
    const lowerWorkspace = lowercaseDrive(workspace);
    const stateDir = path.join(workspace, ".agent-team");

    const explicit = await resolveHookWorkspace(
      { cwd: lowerWorkspace, workspacePaths: [lowerWorkspace] },
      { AGENT_TEAM_STATE_DIR: lowercaseDrive(stateDir) },
    );
    expect(explicit).not.toBeNull();
    expect(foldedCase(explicit?.workspaceRoot ?? "")).toBe(foldedCase(workspace));
    expect(foldedCase(explicit?.stateDir ?? "")).toBe(foldedCase(stateDir));

    const defaulted = await resolveHookWorkspace({ cwd: lowerWorkspace, workspacePaths: [lowerWorkspace] }, {});
    expect(defaulted).not.toBeNull();
    expect(foldedCase(defaulted?.workspaceRoot ?? "")).toBe(foldedCase(workspace));
    expect(foldedCase(defaulted?.stateDir ?? "")).toBe(foldedCase(stateDir));
  });
});

describe("unsafe state directories", () => {
  it("rejects a state directory outside the workspace and fails reads closed", async () => {
    const workspace = await makeWorkspace("outside-state");
    const outside = path.join(root, "outside-store");
    await mkdir(outside, { recursive: true });

    const constructorError = await captureTeamError(
      () => new TaskBoard({ workspaceRoot: workspace, boardId: "outside-state", stateDir: outside }),
    );
    expect(constructorError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(constructorError.details).toMatchObject({ field: "state_dir" });

    const writeError = await captureTeamError(() =>
      updateBoardActivity({ workspaceRoot: workspace, stateDir: outside, boardId: "outside-state" }, () => {}),
    );
    expect(writeError.code).toBe("TEAM_INVALID_ARGUMENT");

    expect(await readBoardActivity(workspace, outside, "outside-state")).toBeNull();
    expect(await findNativeBinding(workspace, outside, randomUUID())).toBeNull();
    const hook = await resolveHookWorkspace(
      { cwd: workspace, workspacePaths: [workspace] },
      { AGENT_TEAM_STATE_DIR: outside },
    );
    expect(hook).toBeNull();
    expect(await exists(path.join(outside, "outside-state"))).toBe(false);
  });

  it("rejects a state directory equal to the workspace root", async () => {
    const workspace = await makeWorkspace("root-state");

    const constructorError = await captureTeamError(
      () => new TaskBoard({ workspaceRoot: workspace, boardId: "root-state", stateDir: "." }),
    );
    expect(constructorError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(constructorError.details).toMatchObject({ field: "state_dir" });

    const writeError = await captureTeamError(() =>
      updateBoardActivity({ workspaceRoot: workspace, stateDir: ".", boardId: "root-state" }, () => {}),
    );
    expect(writeError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(await readBoardActivity(workspace, ".", "root-state")).toBeNull();
  });
});

describe("linked state directories", () => {
  it("refuses a state directory that is a junction to another directory", async ({ skip }) => {
    const workspace = await makeWorkspace("junction-state");
    const target = path.join(root, "junction-target");
    await mkdir(target, { recursive: true });
    const link = path.join(workspace, ".agent-team");
    skip(!(await linkDirectory(target, link)), "directory links are unavailable on this host");

    expect((await lstat(link)).isSymbolicLink()).toBe(true);

    const constructorError = await captureTeamError(
      () => new TaskBoard({ workspaceRoot: workspace, boardId: "junction-state" }),
    );
    expect(constructorError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(constructorError.details).toMatchObject({ field: "state_dir" });

    const writeError = await captureTeamError(() =>
      updateBoardActivity({ workspaceRoot: workspace, stateDir: ".agent-team", boardId: "junction-state" }, () => {}),
    );
    expect(writeError.code).toBe("TEAM_INVALID_ARGUMENT");

    expect(await readBoardActivity(workspace, ".agent-team", "junction-state")).toBeNull();
    expect(await findNativeBinding(workspace, ".agent-team", randomUUID())).toBeNull();
    const hook = await resolveHookWorkspace(
      { cwd: workspace, workspacePaths: [workspace] },
      { AGENT_TEAM_STATE_DIR: path.join(workspace, ".agent-team") },
    );
    expect(hook).toBeNull();
    expect(await exists(path.join(target, "junction-state"))).toBe(false);
    expect(await exists(path.join(target, "native-bindings.json"))).toBe(false);
  });

  it("refuses an ancestor junction on the state directory path", async ({ skip }) => {
    const workspace = await makeWorkspace("junction-ancestor");
    const target = path.join(root, "ancestor-target");
    await mkdir(target, { recursive: true });
    const nested = path.join(workspace, "nested");
    await mkdir(nested, { recursive: true });
    const link = path.join(nested, "linked");
    skip(!(await linkDirectory(target, link)), "directory links are unavailable on this host");

    const stateDir = path.join("nested", "linked");
    const constructorError = await captureTeamError(
      () => new TaskBoard({ workspaceRoot: workspace, boardId: "junction-ancestor", stateDir }),
    );
    expect(constructorError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(constructorError.details).toMatchObject({ field: "state_dir" });

    const writeError = await captureTeamError(() =>
      updateBoardActivity({ workspaceRoot: workspace, stateDir, boardId: "junction-ancestor" }, () => {}),
    );
    expect(writeError.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(await readBoardActivity(workspace, stateDir, "junction-ancestor")).toBeNull();
    expect(await findNativeBinding(workspace, stateDir, randomUUID())).toBeNull();
    expect(await exists(path.join(target, "junction-ancestor"))).toBe(false);
  });
});

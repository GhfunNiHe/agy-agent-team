import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { completeTaskWithGate } from "../src/external/completion-gate.js";
import { runVerifyCommand } from "../src/external/verify-gate.js";
import { runVerifyOnce, type VerifyLeaseOptions } from "../src/external/verify-lease.js";
import { TaskBoard } from "../src/task-board.js";

const command = "node verify-fixture.cjs";
const caller = "ext:worker";
const redact = (text: string) => text;

// Use a marker handshake instead of guessing when the shell and Node have started.
// The local command is bounded even if the release marker or cancellation never arrives.
function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agent-team-e1-verify-"));
  const starts = join(workspaceRoot, "verify-starts.txt");
  const release = () => writeFileSync(join(workspaceRoot, "verify-release"), "");
  writeFileSync(join(workspaceRoot, "verify-fixture.cjs"), [
    'const fs = require("node:fs");',
    'fs.appendFileSync("verify-starts.txt", "x");',
    'setInterval(() => { if (fs.existsSync("verify-release")) process.exit(0); }, 10);',
    "setTimeout(() => process.exit(1), 5000);",
  ].join("\n"));
  const stateDir = join(workspaceRoot, ".agent-team");
  const options: VerifyLeaseOptions = {
    command, workspaceRoot, stateDir, boardId: "default", taskId: "task-1", revision: 1, attempt: 1, redact,
  };
  const attempts = () => existsSync(starts) ? readFileSync(starts, "utf8").length : 0;
  const waitForStarts = (count: number) => vi.waitFor(() => expect(attempts()).toBe(count), { timeout: 3000 });
  const cacheFiles = () => {
    const dir = join(stateDir, "verify-leases", options.boardId);
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  };
  const pending: Promise<unknown>[] = [];
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.push(promise);
    void promise.catch(() => undefined);
    return promise;
  };
  onTestFinished(async () => {
    try {
      release();
      await Promise.allSettled(pending);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  return { options, workspaceRoot, release, attempts, waitForStarts, cacheFiles, track };
}

describe("E1-14 verify cancellation", () => {
  it("cancels the first and joining waiters independently of a surviving waiter", async () => {
    const { options, release, attempts, waitForStarts, track } = fixture();
    const firstController = new AbortController();
    const joinerController = new AbortController();
    const first = track(runVerifyOnce({ ...options, signal: firstController.signal }));
    const survivor = track(runVerifyOnce(options));
    await waitForStarts(1);
    const joiner = track(runVerifyOnce({ ...options, signal: joinerController.signal }));

    joinerController.abort();
    await expect(joiner).resolves.toMatchObject({ passed: false, aborted: true });
    firstController.abort();
    await expect(first).resolves.toMatchObject({ passed: false, aborted: true });

    release();
    await expect(survivor).resolves.toMatchObject({ passed: true, aborted: false });
    await expect(runVerifyOnce(options)).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(1);
  });

  it("retires an all-canceled flight and reruns the same lease without reusing an abort", async () => {
    const { options, release, attempts, waitForStarts, cacheFiles, track } = fixture();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = track(runVerifyOnce({ ...options, signal: firstController.signal }));
    const second = track(runVerifyOnce({ ...options, signal: secondController.signal }));
    await waitForStarts(1);

    firstController.abort();
    await expect(first).resolves.toMatchObject({ passed: false, aborted: true });
    secondController.abort();
    await expect(second).resolves.toMatchObject({ passed: false, aborted: true });
    expect(cacheFiles()).toEqual([]);

    const retry = track(runVerifyOnce(options));
    // The first fixture cannot finish normally before release, so a second start
    // before that marker proves the canceled attempt did not hold up the retry.
    await waitForStarts(2);
    expect(cacheFiles()).toEqual([]);
    release();
    await expect(retry).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(2);
    expect(cacheFiles()).toHaveLength(1);
  });

  it("ignores a legacy cached abort and replaces it with a fresh result", async () => {
    const { options, workspaceRoot, release, attempts, cacheFiles, track } = fixture();
    release();
    await expect(track(runVerifyOnce(options))).resolves.toMatchObject({ passed: true, aborted: false });
    const [cacheFile] = cacheFiles();
    if (cacheFile === undefined) throw new Error("fixture did not cache the initial pass");
    const cachePath = join(workspaceRoot, ".agent-team", "verify-leases", options.boardId, cacheFile);
    const initial = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
    writeFileSync(cachePath, JSON.stringify({ ...initial, passed: false, aborted: true }));

    await expect(track(runVerifyOnce(options))).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(2);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({ passed: true, aborted: false });
  });

  it("reports abort distinctly when an active verify command is interrupted", async () => {
    const { options, waitForStarts, track } = fixture();
    const controller = new AbortController();
    const running = track(runVerifyCommand({ ...options, signal: controller.signal }));
    await waitForStarts(1);
    controller.abort();
    await expect(running).resolves.toMatchObject({
      passed: false, timedOut: false, aborted: true, summary: "verify_cmd aborted",
    });
  });

  it("leaves a canceled completion in progress without a strike or cache and completes on the same revision", async () => {
    const { workspaceRoot, waitForStarts, attempts, release, cacheFiles, track } = fixture();
    const home = join(workspaceRoot, "home");
    mkdirSync(home);
    for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"]) vi.stubEnv(name, home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const board = new TaskBoard({ workspaceRoot });
    onTestFinished(() => board.close());
    const task = await board.createTask({ subject: "Verify cancellation", description: "Run the local check", verifyCmd: command });
    const claimed = await board.updateTask({ taskId: task.id, expectedRevision: task.revision, caller, action: "claim" });
    const recordVerifyFailure = vi.spyOn(board, "recordVerifyFailure");
    const onVerifyBlocked = vi.fn();
    const onTaskCompleted = vi.fn();
    const options = { board, taskId: task.id, expectedRevision: claimed.revision, caller, verifyMaxFailures: 1, redact, onVerifyBlocked, onTaskCompleted };
    const controller = new AbortController();
    const completion = track(completeTaskWithGate({ ...options, signal: controller.signal }));
    await waitForStarts(1);
    await delay(50);
    controller.abort();

    await expect(completion).rejects.toBe(controller.signal.reason);
    const unchanged = await board.getTask({ taskId: task.id });
    expect(unchanged).toMatchObject({ status: "in_progress", revision: claimed.revision });
    // The compact task view omits zero-valued counters.
    expect(unchanged.verify_failures ?? 0).toBe(0);
    expect(unchanged.verify_total_failures ?? 0).toBe(0);
    expect(unchanged.verify_attempts ?? 0).toBe(0);
    expect(recordVerifyFailure).not.toHaveBeenCalled();
    expect(onVerifyBlocked).not.toHaveBeenCalled();
    expect(onTaskCompleted).not.toHaveBeenCalled();
    expect(cacheFiles()).toEqual([]);

    const retry = track(completeTaskWithGate(options));
    await waitForStarts(2);
    release();
    await expect(retry).resolves.toMatchObject({
      task: { status: "completed", accepted: true, verify_attempts: 1 },
      verifyOutcome: { passed: true, aborted: false },
    });
    expect(onTaskCompleted).toHaveBeenCalledTimes(1);
    expect(attempts()).toBe(2);
    expect(cacheFiles()).toHaveLength(1);
  });
});

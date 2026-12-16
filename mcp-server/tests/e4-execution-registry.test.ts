import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_SCHEMA, executionFileName, readExecutionEvidence, readExecutionSnapshot,
  writeExecutionSnapshot, type ExecutionSnapshot,
} from "../src/external/execution-registry.js";

const started = Date.parse("2026-01-01T00:00:00Z");
const at = (ms: number) => new Date(started + ms).toISOString();
const original: ExecutionSnapshot = {
  schema: EXECUTION_SCHEMA, board_key: "test", board_id: "test", workspace_root: "workspace", state_root: "state",
  member_id: "ext:worker", instance_id: "first", pid: process.pid, generation: started,
  status: "running", started_at: at(0), heartbeat_at: at(10), workspace_mode: "inherit",
};
const newer: ExecutionSnapshot = {
  ...original, instance_id: "second", generation: started + 1, started_at: at(1), heartbeat_at: at(1),
};

describe("P3-8: execution snapshot ordering", () => {
  let directory: string;
  let target: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "agy-e4-registry-"));
    target = join(directory, executionFileName(original.member_id));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("rejects an older generation even with a later heartbeat or tombstone", async () => {
    await writeExecutionSnapshot(directory, original);
    await writeExecutionSnapshot(directory, newer);
    await expect(writeExecutionSnapshot(directory, original)).rejects.toThrow(/stale/i);
    await expect(writeExecutionSnapshot(directory, { ...original, status: "terminated" })).rejects.toThrow(/stale/i);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(newer);
    expect(await readdir(directory)).toEqual([executionFileName(original.member_id)]);
  });

  it("rejects a different owner colliding in the same millisecond", async () => {
    await writeExecutionSnapshot(directory, original);
    await expect(writeExecutionSnapshot(directory, { ...original, instance_id: "peer" })).rejects.toThrow(/stale/i);
    await expect(writeExecutionSnapshot(directory, { ...original, pid: process.pid + 1, heartbeat_at: at(11) }))
      .rejects.toThrow(/stale/i);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(original);
  });

  it("allows same-tick owner transitions but never regresses a heartbeat or resurrects a tombstone", async () => {
    const idle = { ...original, status: "idle" } as const;
    const terminated = { ...original, status: "terminated" } as const;
    await writeExecutionSnapshot(directory, original);
    await writeExecutionSnapshot(directory, idle);
    await expect(writeExecutionSnapshot(directory, { ...original, heartbeat_at: at(9) })).rejects.toThrow(/stale/i);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(idle);
    await writeExecutionSnapshot(directory, terminated);
    await expect(writeExecutionSnapshot(directory, original)).rejects.toThrow(/stale/i);
    await expect(writeExecutionSnapshot(directory, { ...original, heartbeat_at: at(11) })).rejects.toThrow(/stale/i);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(terminated);
    await writeExecutionSnapshot(directory, newer);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(newer);
  });

  it("publishes an owner tombstone without regressing the heartbeat after clock rollback", async () => {
    await writeExecutionSnapshot(directory, original);
    const ended = { ...original, status: "terminated", heartbeat_at: at(5) } as const;
    await expect(writeExecutionSnapshot(directory, { ...ended, instance_id: "peer" })).rejects.toThrow(/stale/i);
    await writeExecutionSnapshot(directory, ended);
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual({ ...original, status: "terminated" });
    expect(ended.heartbeat_at).toBe(at(5));
  });

  it("repairs corrupt evidence and orders legacy v1 snapshots without optional fields", async () => {
    expect(await readExecutionEvidence(directory, original.member_id)).toEqual({ snapshot: null, degraded: false });
    await writeFile(target, "{");
    expect(await readExecutionEvidence(directory, original.member_id)).toEqual({ snapshot: null, degraded: true });
    await writeExecutionSnapshot(directory, newer);
    await expect(writeExecutionSnapshot(directory, original)).rejects.toThrow(/stale/i);
    expect(await readExecutionEvidence(directory, original.member_id)).toEqual({ snapshot: newer, degraded: false });
  });

  it("refuses to replace oversized evidence as if it were missing", async () => {
    await writeFile(target, " ".repeat(64 * 1024 + 1));
    await expect(writeExecutionSnapshot(directory, original)).rejects.toThrow(/unsafe/i);
    expect(await readExecutionEvidence(directory, original.member_id)).toEqual({ snapshot: null, degraded: true });
    expect(await readdir(directory)).toEqual([executionFileName(original.member_id)]);
  });

  it("compares the staged generation against a peer that published before lock acquisition", async () => {
    const pending = { ...original };
    const acquire = lockfile.lock;
    const spy = vi.spyOn(lockfile, "lock").mockImplementationOnce(async (file, options) => {
      await writeExecutionSnapshot(directory, newer);
      // Reusing the input object must not make the already staged old bytes eligible.
      Object.assign(pending, newer);
      return acquire(file, options);
    });
    try {
      await expect(writeExecutionSnapshot(directory, pending)).rejects.toThrow(/stale/i);
      expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(newer);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not publish outside the member file lock held by a competing writer", async () => {
    const release = await lockfile.lock(target, { realpath: false });
    try {
      await expect(writeExecutionSnapshot(directory, original)).rejects.toMatchObject({ code: "ELOCKED" });
      expect(await readExecutionSnapshot(directory, original.member_id)).toBeNull();
    } finally {
      await release();
    }
    await writeExecutionSnapshot(directory, newer);
    expect(await readdir(directory)).toEqual([executionFileName(original.member_id)]);
  });

  it("keeps the newest generation under concurrent independent writes", async () => {
    const results = await Promise.allSettled([newer, original, newer, original].map(
      snapshot => writeExecutionSnapshot(directory, snapshot),
    ));
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[2]?.status).toBe("fulfilled");
    expect(await readExecutionSnapshot(directory, original.member_id)).toEqual(newer);
    expect(await readdir(directory)).toEqual([executionFileName(original.member_id)]);
  });
});

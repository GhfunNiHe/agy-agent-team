/** Cross-process evidence that an external member is (or is no longer) executing. */
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { WORKSPACE_TOOL_NAMES, type WorkspaceToolName } from "./config.js";

const TOOL_NAME_SET: ReadonlySet<string> = new Set(WORKSPACE_TOOL_NAMES);

/** Version tag of the on-disk execution snapshot. */
export const EXECUTION_SCHEMA = "agent-team/execution/v1";
/** How often a live runtime refreshes the heartbeat of its members. */
export const EXECUTION_HEARTBEAT_MS = 10_000;
/** A heartbeat older than this is no longer proof of life. */
export const EXECUTION_TTL_MS = 30_000;
/** Largest snapshot file that is still considered valid. */
const MAX_SNAPSHOT_BYTES = 64 * 1024;

/** Lifecycle of one member execution as observed by its owning runtime process. */
export type ExecutionStatus = "running" | "idle" | "blocked" | "terminated" | "failed";

/** One persisted snapshot: which process currently drives which member. */
export interface ExecutionSnapshot {
  schema: typeof EXECUTION_SCHEMA;
  board_key: string;
  board_id: string;
  workspace_root: string;
  state_root: string;
  member_id: string;
  instance_id: string;
  pid: number;
  generation: number;
  status: ExecutionStatus;
  started_at: string;
  heartbeat_at: string;
  workspace_mode: "inherit" | "worktree";
  workspace_path?: string;
  review_task_id?: string;
  /** Revision pinned when a fresh-context reviewer was started. */
  review_task_revision?: number;
  read_only?: boolean;
  allowed_tools?: readonly WorkspaceToolName[];
  /** Effective per-prompt turn limit, including model and runtime defaults. */
  max_turns?: number;
  requested_max_turns?: number;
  max_total_tokens?: number;
  max_cost_usd?: number;
  auto_claim?: boolean;
}

/** Identity of this runtime process, stable for its whole lifetime. */
export interface ProcessInstanceIdentity {
  instanceId: string;
  pid: number;
  startedAt: string;
}

const PROCESS_INSTANCE: ProcessInstanceIdentity = {
  instanceId: randomBytes(12).toString("hex"),
  pid: process.pid,
  startedAt: new Date().toISOString(),
};

export function processInstance(): ProcessInstanceIdentity {
  return PROCESS_INSTANCE;
}

/** Directory holding one snapshot per member of one board. */
export function executionDirectory(boardDir: string): string {
  return path.join(boardDir, "instances");
}

/** Stable snapshot file name for a member id (never the raw id). */
export function executionFileName(memberId: string): string {
  return createHash("sha256").update(memberId, "utf8").digest("hex").slice(0, 32) + ".json";
}

/** True when the process exists; EPERM means it exists but belongs to another user. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function parseSnapshot(text: string): ExecutionSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const snapshot = value as Record<string, unknown>;
  if (snapshot.schema !== EXECUTION_SCHEMA) return null;
  const status = snapshot.status;
  if (status !== "running" && status !== "idle" && status !== "blocked" && status !== "terminated" && status !== "failed") return null;
  const workspaceMode = snapshot.workspace_mode;
  if (workspaceMode !== "inherit" && workspaceMode !== "worktree") return null;
  const strings = ["board_key", "board_id", "workspace_root", "state_root", "member_id", "instance_id", "started_at", "heartbeat_at"];
  for (const key of strings) {
    if (typeof snapshot[key] !== "string" || (snapshot[key] as string).length === 0) return null;
  }
  if (!Number.isSafeInteger(snapshot.pid) || (snapshot.pid as number) <= 0) return null;
  if (!Number.isSafeInteger(snapshot.generation) || (snapshot.generation as number) < 0) return null;
  const parsed: ExecutionSnapshot = {
    schema: EXECUTION_SCHEMA,
    board_key: snapshot.board_key as string,
    board_id: snapshot.board_id as string,
    workspace_root: snapshot.workspace_root as string,
    state_root: snapshot.state_root as string,
    member_id: snapshot.member_id as string,
    instance_id: snapshot.instance_id as string,
    pid: snapshot.pid as number,
    generation: snapshot.generation as number,
    status,
    started_at: snapshot.started_at as string,
    heartbeat_at: snapshot.heartbeat_at as string,
    workspace_mode: workspaceMode,
  };
  if (snapshot.workspace_path !== undefined) {
    if (typeof snapshot.workspace_path !== "string" || snapshot.workspace_path.trim().length === 0) return null;
    parsed.workspace_path = snapshot.workspace_path;
  }
  if (typeof snapshot.review_task_id === "string" && snapshot.review_task_id.length > 0) parsed.review_task_id = snapshot.review_task_id;
  if (snapshot.review_task_revision !== undefined) {
    if (!Number.isSafeInteger(snapshot.review_task_revision) || (snapshot.review_task_revision as number) < 1
      || parsed.review_task_id === undefined) return null;
    parsed.review_task_revision = snapshot.review_task_revision as number;
  }
  if (snapshot.read_only !== undefined) {
    if (typeof snapshot.read_only !== "boolean") return null;
    parsed.read_only = snapshot.read_only;
  }
  if (snapshot.allowed_tools !== undefined) {
    if (!Array.isArray(snapshot.allowed_tools) || snapshot.allowed_tools.length > WORKSPACE_TOOL_NAMES.length) {
      return null;
    }
    const tools: WorkspaceToolName[] = [];
    const seen = new Set<string>();
    for (const item of snapshot.allowed_tools) {
      if (typeof item !== "string" || !TOOL_NAME_SET.has(item)) return null;
      if (!seen.has(item)) {
        seen.add(item);
        tools.push(item as WorkspaceToolName);
      }
    }
    parsed.allowed_tools = tools;
  }
  if (snapshot.requested_max_turns !== undefined) {
    if (typeof snapshot.requested_max_turns !== "number" || !Number.isSafeInteger(snapshot.requested_max_turns) || snapshot.requested_max_turns < 1 || snapshot.requested_max_turns > 1000) {
      return null;
    }
    parsed.requested_max_turns = snapshot.requested_max_turns;
  }
  if (snapshot.max_turns !== undefined) {
    if (typeof snapshot.max_turns !== "number" || !Number.isSafeInteger(snapshot.max_turns) || snapshot.max_turns < 1 || snapshot.max_turns > 1000) {
      return null;
    }
    parsed.max_turns = snapshot.max_turns;
  }
  if (snapshot.max_total_tokens !== undefined) {
    if (typeof snapshot.max_total_tokens !== "number" || !Number.isSafeInteger(snapshot.max_total_tokens) || snapshot.max_total_tokens < 1) {
      return null;
    }
    parsed.max_total_tokens = snapshot.max_total_tokens;
  }
  if (snapshot.max_cost_usd !== undefined) {
    if (typeof snapshot.max_cost_usd !== "number" || !Number.isFinite(snapshot.max_cost_usd) || snapshot.max_cost_usd <= 0) {
      return null;
    }
    parsed.max_cost_usd = snapshot.max_cost_usd;
  }
  if (snapshot.auto_claim !== undefined) {
    if (typeof snapshot.auto_claim !== "boolean") return null;
    parsed.auto_claim = snapshot.auto_claim;
  }
  return parsed;
}

/** A writer may repair malformed JSON, but must not mistake I/O failure for absence. */
async function readSnapshotFile(target: string, memberId: string): Promise<ExecutionSnapshot | null> {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SNAPSHOT_BYTES) throw new Error("Unsafe execution snapshot");
    const file = await open(target, "r");
    let text: string;
    try {
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
    const snapshot = parseSnapshot(text);
    return snapshot !== null && snapshot.member_id === memberId ? snapshot : null;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** Reads one member snapshot; corrupt or unsafe files are simply absent. */
export async function readExecutionSnapshot(directory: string, memberId: string): Promise<ExecutionSnapshot | null> {
  return readSnapshotFile(path.join(directory, executionFileName(memberId)), memberId).catch(() => null);
}

/** One member's on-disk evidence, keeping "absent" and "damaged" distinguishable. */
export interface ExecutionEvidence {
  readonly snapshot: ExecutionSnapshot | null;
  /** True when a file exists but cannot be trusted: incomplete evidence, never proof of death. */
  readonly degraded: boolean;
}

/**
 * Reads one member's snapshot plus whether the evidence is trustworthy. A corrupt,
 * oversized or hard-linked file (or an unreadable directory) is degraded: callers
 * must treat the member as unknown instead of dead.
 */
export async function readExecutionEvidence(directory: string, memberId: string): Promise<ExecutionEvidence> {
  const target = path.join(directory, executionFileName(memberId));
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SNAPSHOT_BYTES) return { snapshot: null, degraded: true };
    const file = await open(target, "r");
    let text: string;
    try {
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
    const snapshot = parseSnapshot(text);
    if (snapshot === null || snapshot.member_id !== memberId) return { snapshot: null, degraded: true };
    return { snapshot, degraded: false };
  } catch (error) {
    if (missing(error)) return { snapshot: null, degraded: false };
    return { snapshot: null, degraded: true };
  }
}

/** Reads every snapshot of one board; unreadable entries are skipped. */
export async function listExecutionSnapshots(directory: string): Promise<ExecutionSnapshot[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const snapshots: ExecutionSnapshot[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/u.test(name)) continue;
    const target = path.join(directory, name);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SNAPSHOT_BYTES) continue;
      const file = await open(target, "r");
      let text: string;
      try {
        text = await file.readFile("utf8");
      } finally {
        await file.close();
      }
      const snapshot = parseSnapshot(text);
      if (snapshot !== null && executionFileName(snapshot.member_id) === name) snapshots.push(snapshot);
    } catch {
      // Handled by scanExecutionSnapshots() as degraded evidence.
    }
  }
  return snapshots;
}

/** Result of scanning a whole instance directory. */
export interface ExecutionScan {
  readonly snapshots: ExecutionSnapshot[];
  /** True when the directory or at least one entry could not be read: evidence is incomplete. */
  readonly degraded: boolean;
}

/**
 * Scans one board's instance directory while reporting degraded evidence. A
 * missing directory is the normal first-run state (not degraded); an unreadable
 * directory or an unparseable/unsafe snapshot file is degraded, so recovery and
 * takeover treat the affected members as unknown instead of dead.
 */
export async function scanExecutionSnapshots(directory: string): Promise<ExecutionScan> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (missing(error)) return { snapshots: [], degraded: false };
    return { snapshots: [], degraded: true };
  }
  const snapshots: ExecutionSnapshot[] = [];
  let degraded = false;
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/u.test(name)) continue;
    const target = path.join(directory, name);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SNAPSHOT_BYTES) {
        degraded = true;
        continue;
      }
      const file = await open(target, "r");
      let text: string;
      try {
        text = await file.readFile("utf8");
      } finally {
        await file.close();
      }
      const snapshot = parseSnapshot(text);
      if (snapshot === null || executionFileName(snapshot.member_id) !== name) {
        degraded = true;
        continue;
      }
      snapshots.push(snapshot);
    } catch {
      degraded = true;
    }
  }
  return { snapshots, degraded };
}

function orderSnapshot(current: ExecutionSnapshot, next: ExecutionSnapshot): ExecutionSnapshot {
  // generation is the member creation time, not the time of the last heartbeat.
  if (next.generation > current.generation) return next;
  // Two owners can start in the same millisecond. Keep the first owner; its
  // serialized writes may legitimately change status during a single tick.
  if (next.generation < current.generation || next.instance_id !== current.instance_id || next.pid !== current.pid
    || (current.status === "terminated" && next.status !== "terminated")) {
    throw new Error("Stale execution snapshot");
  }
  if (Date.parse(next.heartbeat_at) < Date.parse(current.heartbeat_at)) {
    // The owner stops heartbeats after termination. Clock rollback must not leave it alive on disk.
    if (next.status !== "terminated" || current.status === "terminated") throw new Error("Stale execution snapshot");
    return { ...next, heartbeat_at: current.heartbeat_at };
  }
  return next;
}

/** A rejected write must fail run-start persistence, not report a silent success. */
export async function writeExecutionSnapshot(directory: string, input: ExecutionSnapshot): Promise<void> {
  // Pin the compared fields to the same data staged for publication across awaits.
  const snapshot = { ...input };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, executionFileName(snapshot.member_id));
  const lockInfo = await lstat(target + ".lock").catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (lockInfo && !lockInfo.isDirectory()) throw new Error("Unsafe execution snapshot lock");
  const temporary = path.join(directory, ".tmp-" + process.pid + "-" + randomBytes(8).toString("hex"));
  let compromised: Error | undefined;
  const release = await lockfile.lock(target, {
    realpath: false, stale: 30_000, update: 10_000,
    retries: { retries: 10, minTimeout: 5, maxTimeout: 50, randomize: true },
    onCompromised(error) { compromised = error; },
  });
  let created = false;
  try {
    const current = await readSnapshotFile(target, snapshot.member_id);
    const next = current ? orderSnapshot(current, snapshot) : snapshot;
    const file = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await file.writeFile(JSON.stringify(next) + "\n", "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    if (compromised) throw compromised;
    await rename(temporary, target);
  } catch (error) {
    if (created) await unlink(temporary).catch(() => undefined);
    throw error;
  } finally {
    await release().catch(() => undefined);
  }
}

/** Removes a member snapshot; a missing file is already gone. */
export async function removeExecutionSnapshot(directory: string, memberId: string): Promise<void> {
  await unlink(path.join(directory, executionFileName(memberId))).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
}

/** Liveness verdict for one snapshot: only alive blocks recovery, unknown is reported as-is. */
export type ExecutionVerdict = "alive" | "unknown" | "dead";

/** True when the file name and content belong together. */
export function isExecutionSnapshotFile(name: string, memberId: string): boolean {
  return executionFileName(memberId) === name;
}

/** Resolves the heartbeat TTL, honoring the test override. */
export function executionTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_TEAM_EXECUTION_TTL_MS;
  if (raw !== undefined && /^[0-9]+$/u.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1_000 && parsed <= 3_600_000) return parsed;
  }
  return EXECUTION_TTL_MS;
}

/** True when this process owns the snapshot (its own members are always alive). */
export function isOwnExecution(snapshot: ExecutionSnapshot, instance: ProcessInstanceIdentity = PROCESS_INSTANCE): boolean {
  return snapshot.instance_id === instance.instanceId && snapshot.pid === instance.pid;
}

/**
 * Classifies one snapshot without touching the disk.
 * - dead: a tombstone, no snapshot (legacy state), or a process that no longer exists.
 * - alive: this process owns a non-terminated snapshot, or the pid is alive with a
 *   fresh heartbeat.
 * - unknown: a live pid with a stale or future heartbeat (clock skew); recovery must
 *   never write on unknown evidence.
 */
export function classifyExecution(
  snapshot: ExecutionSnapshot | null,
  options: { now?: number; ttlMs?: number; instance?: ProcessInstanceIdentity } = {},
): ExecutionVerdict {
  if (snapshot === null) return "dead";
  // A tombstone wins over ownership: this process may have stopped the member just
  // now, and its own record must not look alive through the snapshot.
  if (snapshot.status === "terminated") return "dead";
  const instance = options.instance ?? PROCESS_INSTANCE;
  if (isOwnExecution(snapshot, instance)) return "alive";
  if (!isProcessAlive(snapshot.pid)) return "dead";
  const heartbeat = Date.parse(snapshot.heartbeat_at);
  if (!Number.isFinite(heartbeat)) return "unknown";
  const ttl = options.ttlMs ?? executionTtlMs();
  const now = options.now ?? Date.now();
  const age = now - heartbeat;
  // A heartbeat in the future means the clocks disagree; neither alive nor dead.
  if (age < 0) return "unknown";
  return age <= ttl ? "alive" : "unknown";
}

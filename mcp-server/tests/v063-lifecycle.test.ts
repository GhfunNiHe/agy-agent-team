/**
 * v0.6.3 lifecycle fixes (hermetic).
 *
 * Covers the cross-process liveness evidence used by task recovery and by
 * "retry on another model": a peer that is still alive keeps its work, a peer
 * whose pid is gone is recovered once, stale heartbeats and damaged snapshot
 * files are unknown (never death), concurrent recoveries interrupt a task only
 * once, a task's siblings are never silently transferred by a retry, delivery
 * queues are bounded, only one control command may run per member, and review
 * recovery never re-dispatches a reviewer when it cannot prove a safe handover.
 *
 * Every case runs in its own temporary workspace with an in-process scripted
 * provider stream: no socket, no user configuration, no credential.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

import { TaskBoard } from '../src/task-board.js';
import type { ListTasksInput } from '../src/task-board.js';
import {
  EXECUTION_SCHEMA,
  executionDirectory,
  executionFileName,
  writeExecutionSnapshot,
} from '../src/external/execution-registry.js';
import type { ExecutionSnapshot } from '../src/external/execution-registry.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { MemberSnapshot, SpawnMemberArgs } from '../src/external/runtime.js';

/** Neutral placeholder credential value; never a real or key-shaped secret. */
const KEY_VALUE = 'test-val-123';
/** Board id used by every case. */
const BOARD_ID = 'default';
/** Execution evidence TTL used by the runtime when AGENT_TEAM_EXECUTION_TTL_MS is unset. */
const STALE_HEARTBEAT_ISO = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

const TEMP_ROOTS: string[] = [];
const BOARDS: TaskBoard[] = [];
const RUNTIMES: ExternalRuntime[] = [];

const ASSISTANT_USAGE: Usage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

afterEach(async () => {
  for (const runtime of RUNTIMES.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of BOARDS.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of TEMP_ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(label = 'agent-team-v063-'): string {
  const root = mkdtempSync(join(tmpdir(), label));
  TEMP_ROOTS.push(root);
  return root;
}

function boardFor(root: string, boardId = BOARD_ID): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId });
  BOARDS.push(board);
  return board;
}

function modelEntry(): Record<string, unknown> {
  return {
    protocol: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1',
    apiKey: KEY_VALUE,
  };
}

function writeModels(root: string, models: Record<string, unknown>): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models }));
}

function runtimeFor(streamFn: StreamFn): ExternalRuntime {
  // Point the global model registry at a directory with no models.json, so a
  // developer's real HOME configuration is never read by these tests.
  const isolated = tempRoot('agent-team-v063-global-');
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
    env: { ...process.env },
    globalConfigPath: join(isolated, 'models.json'),
    streamFn,
  });
  RUNTIMES.push(runtime);
  return runtime;
}

function spawnArgs(overrides: Partial<SpawnMemberArgs> = {}): SpawnMemberArgs {
  return {
    name: 'worker',
    modelAlias: 'agent',
    rolePrompt: 'You do the work assigned on the team board.',
    initialMessage: 'Begin the assigned work.',
    workspaceMode: 'inherit',
    ...overrides,
  };
}

function assistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    api: 'openai-completions',
    provider: EXTERNAL_MODEL_PROVIDER_ID,
    model: 'model-1',
    usage: ASSISTANT_USAGE,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

/** A provider stream that answers one assistant turn without any network. */
function streamText(text: string): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = assistantMessage(text);
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  };
}

interface ControlledStream {
  readonly streamFn: StreamFn;
  readonly count: () => number;
  finish: (text: string) => void;
}

/** A stream that stays open until the test finishes it. */
function controlledStream(): ControlledStream {
  const pending: Array<(text: string) => void> = [];
  const streamFn: StreamFn = (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    let finished = false;
    const finish = (text: string): void => {
      if (finished) return;
      finished = true;
      const message = assistantMessage(text);
      const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
      stream.push({ type: 'start', partial });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
    };
    options?.signal?.addEventListener('abort', () => {
      if (finished) return;
      finished = true;
      const message: AssistantMessage = {
        ...assistantMessage(''),
        stopReason: 'aborted',
        errorMessage: 'Request was aborted',
      };
      stream.push({ type: 'error', reason: 'aborted', error: message });
    }, { once: true });
    pending.push(finish);
    return stream;
  };
  return {
    streamFn,
    count: () => pending.length,
    finish: (text: string): void => {
      const last = pending.at(-1);
      if (last === undefined) throw new Error('no provider stream has been started');
      last(text);
    },
  };
}

interface ScriptedCall {
  readonly index: number;
  readonly context: Parameters<StreamFn>[1];
}

/** A provider stream that answers scripted turns without any network. */
function scriptedStream(handler: (call: ScriptedCall) => AssistantMessage): StreamFn {
  let calls = 0;
  return (_model, context) => {
    const stream = createAssistantMessageEventStream();
    const message = handler({ index: calls, context });
    calls += 1;
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
    stream.end();
    return stream;
  };
}

/** One assistant turn that asks a board tool to act on a task. */
function toolCallMessage(name: string, args: Record<string, string | number | boolean>): AssistantMessage {
  return {
    ...assistantMessage(''),
    content: [{ type: 'toolCall', id: 'tc-' + name, name, arguments: args }],
    stopReason: 'toolUse',
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

async function waitForIdle(
  runtime: ExternalRuntime,
  board: TaskBoard,
  memberId: string,
  timeoutMs = 8000,
): Promise<MemberSnapshot> {
  let snapshot: MemberSnapshot | undefined;
  await waitFor(async () => {
    snapshot = (await runtime.status(board, memberId)) as MemberSnapshot;
    return snapshot.status !== 'running';
  }, 'member ' + memberId + ' to settle', timeoutMs);
  if (snapshot === undefined) throw new Error('the member snapshot was never read');
  return snapshot;
}

/** Directory holding this board's persisted execution snapshots. */
function instancesOf(board: TaskBoard): string {
  return executionDirectory(join(board.stateDir, board.boardId));
}

/**
 * Reads one snapshot this runtime wrote, so a foreign process can be simulated with
 * exactly the board identity and paths the runtime itself uses.
 */
function snapshotTemplate(board: TaskBoard): ExecutionSnapshot {
  const directory = instancesOf(board);
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const parsed = JSON.parse(readFileSync(join(directory, name), 'utf8')) as ExecutionSnapshot;
    if (parsed.schema === EXECUTION_SCHEMA) return parsed;
  }
  throw new Error('the runtime wrote no execution snapshot');
}

// Each simulated peer incarnation has its own creation time, even when its
// heartbeat is intentionally stale. Keep the fixture clock in the past.
let nextPeerGeneration = Date.now() - 2 * 60 * 60 * 1000;

/** Writes the snapshot of a different process driving one foreign member. */
async function writeForeignSnapshot(
  board: TaskBoard,
  template: ExecutionSnapshot,
  overrides: Partial<ExecutionSnapshot> & { readonly member_id: string },
): Promise<void> {
  const generation = nextPeerGeneration++;
  const snapshot: ExecutionSnapshot = {
    ...template,
    instance_id: 'peer-process-' + overrides.member_id,
    pid: process.pid,
    status: 'running',
    generation,
    started_at: new Date(generation).toISOString(),
    heartbeat_at: new Date().toISOString(),
    workspace_mode: 'inherit',
    ...overrides,
  };
  delete snapshot.review_task_id;
  await writeExecutionSnapshot(instancesOf(board), snapshot);
}

async function claimedTask(board: TaskBoard, owner: string, subject: string) {
  const task = await board.createTask({ subject, description: 'Work owned by ' + owner + '.', caller: 'lead' });
  return board.updateTask({
    taskId: task.id,
    expectedRevision: task.revision,
    action: 'claim',
    caller: owner,
    callerRole: 'member',
  });
}

interface FlatTask {
  readonly id: string;
  readonly status: string;
  readonly owner: string | null;
  readonly revision: number;
  readonly status_reason?: string;
}

/** Every task matching a filter, across list pages (one page holds at most 100). */
async function allTasks(
  board: TaskBoard,
  filter: Omit<ListTasksInput, 'cursor' | 'limit'> = {},
): Promise<FlatTask[]> {
  const tasks: FlatTask[] = [];
  let cursor = 0;
  for (;;) {
    const page = await board.listTasks({ ...filter, cursor, limit: 100 });
    for (const task of page.tasks) {
      tasks.push({
        id: task.id,
        status: task.status,
        owner: task.owner,
        revision: task.revision,
        ...(task.status_reason === undefined ? {} : { status_reason: task.status_reason }),
      });
    }
    if (typeof page.next_cursor !== 'number' || page.next_cursor <= cursor) break;
    cursor = page.next_cursor;
  }
  return tasks;
}

/** Counts tasks matching a filter across every list page. */
async function countTasks(
  board: TaskBoard,
  filter: Omit<ListTasksInput, 'cursor' | 'limit'> = {},
): Promise<number> {
  return (await allTasks(board, filter)).length;
}

/** The user text carried by the latest provider request of a scripted stream. */
function lastUserPrompt(context: Parameters<StreamFn>[1]): string {
  const messages = context.messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    const content: unknown = message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((block) => (
        typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string'
          ? block.text
          : ''
      ))
      .join('\n');
  }
  return '';
}

describe('cross-process liveness evidence', () => {
  it('keeps work owned by a live peer runtime and recovers it only after that peer dies', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the local provider request');
    const template = snapshotTemplate(board);

    const task = await claimedTask(board, 'ext:peer', 'Peer owned work');
    await writeForeignSnapshot(board, template, { member_id: 'ext:peer' });

    // The peer's pid is alive and its heartbeat is fresh: this process must not
    // steal or interrupt the task, even though it has no local record of the member.
    expect((await runtime.recoverInterruptedTasks(board)).recovered).toEqual([]);
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      status: 'in_progress',
      owner: 'ext:peer',
    });

    // The peer exits. Its heartbeat stops and its pid no longer exists, so the same
    // entry point recovers the task on the very next pass (no restart required).
    await writeForeignSnapshot(board, template, { member_id: 'ext:peer', pid: 999999 });
    expect((await runtime.recoverInterruptedTasks(board)).recovered).toEqual([task.id]);
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      status: 'interrupted',
      status_reason: 'runtime_disconnected',
      owner: 'ext:peer',
    });
    // Recovery is not lossy: a second pass reports nothing new.
    expect((await runtime.recoverInterruptedTasks(board)).recovered).toEqual([]);

    stream.finish('Local work finished.');
    await waitForIdle(runtime, board, member.member_id);
  }, 30_000);

  it('treats a stale heartbeat as unknown and a terminated tombstone as a kill', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the local provider request');
    const template = snapshotTemplate(board);

    const stale = await claimedTask(board, 'ext:stale', 'Stale heartbeat work');
    await writeForeignSnapshot(board, template, {
      member_id: 'ext:stale',
      heartbeat_at: STALE_HEARTBEAT_ISO(),
    });
    const killed = await claimedTask(board, 'ext:gone', 'Killed peer work');
    await writeForeignSnapshot(board, template, {
      member_id: 'ext:gone',
      pid: 999999,
      status: 'terminated',
    });

    const recovered = await runtime.recoverInterruptedTasks(board);
    // A live pid with an expired heartbeat is unknown: never proof of death.
    expect(recovered.recovered).toEqual([killed.id]);
    expect(await board.getTask({ taskId: stale.id })).toMatchObject({ status: 'in_progress' });
    expect(await board.getTask({ taskId: killed.id })).toMatchObject({
      status: 'interrupted',
      status_reason: 'member_killed',
    });

    stream.finish('Local work finished.');
    await waitForIdle(runtime, board, member.member_id);
  }, 30_000);

  it('treats a damaged instance file as unknown evidence, never as death', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the local provider request');

    const task = await claimedTask(board, 'ext:broken', 'Work with damaged evidence');
    mkdirSync(instancesOf(board), { recursive: true });
    writeFileSync(join(instancesOf(board), executionFileName('ext:broken')), '{not valid json', 'utf8');

    expect((await runtime.recoverInterruptedTasks(board)).recovered).toEqual([]);
    expect(await board.getTask({ taskId: task.id })).toMatchObject({ status: 'in_progress' });
    expect(readFileSync(join(instancesOf(board), executionFileName('ext:broken')), 'utf8')).toBe('{not valid json');

    stream.finish('Local work finished.');
    await waitForIdle(runtime, board, member.member_id);
  }, 30_000);

  it('interrupts each abandoned task once when two runtimes recover concurrently', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const first = runtimeFor(stream.streamFn);
    const member = await first.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the local provider request');
    const template = snapshotTemplate(board);
    const second = runtimeFor(streamText('unused'));

    const task = await claimedTask(board, 'ext:abandoned', 'Abandoned work');
    await writeForeignSnapshot(board, template, { member_id: 'ext:abandoned', pid: 999999 });

    const [left, right] = await Promise.all([
      first.recoverInterruptedTasks(board),
      second.recoverInterruptedTasks(board),
    ]);
    // The cross-process recovery lock makes the pair deliver exactly one report;
    // the task is interrupted exactly once either way.
    expect([...left.recovered, ...right.recovered]).toEqual([task.id]);
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      status: 'interrupted',
      status_reason: 'runtime_disconnected',
    });

    stream.finish('Local work finished.');
    await waitForIdle(first, board, member.member_id);
  }, 30_000);
});

describe('bounded delivery queues', () => {
  it('rejects the seventeenth queued message for one member', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the provider request');

    for (let index = 0; index < 16; index += 1) {
      const queued = await runtime.message(board, {
        memberId: member.member_id,
        message: 'queued-' + index,
        deliveryMode: 'follow_up',
      });
      expect(queued.delivery).toBe('queued_follow_up');
    }
    await expect(runtime.message(board, {
      memberId: member.member_id,
      message: 'queued-16',
      deliveryMode: 'follow_up',
    })).rejects.toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT',
      details: { reason: 'queued_messages', limit: 16 },
    });

    await runtime.kill(board, member.member_id);
  }, 30_000);

  it('rejects a message that would exceed the queued byte budget', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the provider request');

    const chunk = 'x'.repeat(16 * 1024);
    for (let index = 0; index < 4; index += 1) {
      const queued = await runtime.message(board, {
        memberId: member.member_id,
        message: chunk,
        deliveryMode: 'follow_up',
      });
      expect(queued.delivery).toBe('queued_follow_up');
    }
    // 4 * 16384 bytes already fill the 64 KiB budget exactly.
    await expect(runtime.message(board, {
      memberId: member.member_id,
      message: chunk,
      deliveryMode: 'follow_up',
    })).rejects.toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT',
      details: { reason: 'queued_message_bytes', limit: 64 * 1024, used: 4 * 16 * 1024 },
    });

    await runtime.kill(board, member.member_id);
  }, 30_000);
});

describe('one control command per member', () => {
  it('leaves an equal-reason block from an older run untouched even for the same owner', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stale = await claimedTask(board, 'ext:worker', 'An older run');
    const before = await board.markTaskBlocked({ taskId: stale.id, reason: 'budget_limit_reached' });
    const current = await claimedTask(board, 'ext:worker', 'Current run');
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 1 }));
    await waitFor(() => stream.count() === 1, 'first request');
    stream.finish('budget pause');
    expect((await waitForIdle(runtime, board, member.member_id)).status).toBe('blocked');
    await runtime.continueMember(board, member.member_id, { extraTurns: 2, extraTokens: 100_000 });
    await waitFor(() => stream.count() === 2, 'second request');
    expect(await board.getTask({ taskId: current.id })).toMatchObject({ status: 'in_progress', revision: 4 });
    expect(await board.getTask({ taskId: stale.id })).toMatchObject({ status: 'blocked', revision: before!.revision, status_reason: 'budget_limit_reached' });
    stream.finish('done');
    await waitForIdle(runtime, board, member.member_id);
  });

  it('rejects a second concurrent continuation', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the first provider request');
    stream.finish('First run done.');
    await waitForIdle(runtime, board, member.member_id);

    const first = runtime.continueMember(board, member.member_id, { extraTurns: 1 });
    await expect(runtime.continueMember(board, member.member_id, { extraTurns: 1 })).rejects.toMatchObject({
      code: 'TEAM_CONFLICT',
      details: { reason: 'control-in-flight' },
    });
    await waitFor(() => stream.count() === 2, 'the continued provider request');
    stream.finish('Continued run done.');
    expect((await first).member_id).toBe(member.member_id);
    await waitForIdle(runtime, board, member.member_id);

    await runtime.kill(board, member.member_id);
  }, 30_000);
});

describe('retry on another model refuses unproven owners', () => {
  it('refuses while the previous owner is alive, then succeeds and keeps its siblings', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry(), beta: { ...modelEntry(), modelId: 'model-beta' } });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the local provider request');
    const template = snapshotTemplate(board);

    const task = await claimedTask(board, 'ext:old', 'Retry me');
    const sibling = await claimedTask(board, 'ext:old', 'Sibling work');
    await writeForeignSnapshot(board, template, { member_id: 'ext:old' });

    await expect(runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: 'beta' })).rejects.toMatchObject({
      code: 'TEAM_CONFLICT',
      details: { reason: 'owner-running-elsewhere' },
    });
    expect((await board.getTask({ taskId: task.id })).revision).toBe(task.revision);

    // A live pid with an expired heartbeat cannot be proven dead either.
    await writeForeignSnapshot(board, template, {
      member_id: 'ext:old',
      heartbeat_at: STALE_HEARTBEAT_ISO(),
    });
    await expect(runtime.retryTaskWithModel(board, { taskId: task.id, modelAlias: 'beta' })).rejects.toMatchObject({
      code: 'TEAM_CONFLICT',
      details: { reason: 'owner-liveness-unknown' },
    });
    expect((await board.getTask({ taskId: task.id })).revision).toBe(task.revision);

    // The owner is now provably dead: the retry may take over the one task, but it
    // must never transfer the owner's other work (the sibling stays untouched).
    await writeForeignSnapshot(board, template, { member_id: 'ext:old', pid: 999999 });
    const result = await runtime.retryTaskWithModel(board, {
      taskId: task.id,
      modelAlias: 'beta',
      streamFn: streamText('Second attempt finished.'),
    });
    expect(result).toMatchObject({
      task_id: task.id,
      previous_owner: 'ext:old',
      previous_owner_stopped: false,
      workspace_mode: 'inherit',
      sibling_tasks: [sibling.id],
    });
    const assigned = await board.getTask({ taskId: task.id });
    expect(assigned).toMatchObject({ status: 'in_progress', owner: result.member_id });
    expect(assigned.revision).toBe(result.revision);
    expect(await board.getTask({ taskId: sibling.id })).toMatchObject({
      status: 'in_progress',
      owner: 'ext:old',
    });

    await waitForIdle(runtime, board, result.member_id);
    await runtime.kill(board, result.member_id);
    stream.finish('Local work finished.');
    await waitForIdle(runtime, board, member.member_id);
  }, 30_000);
});

describe('snapshot-bound member resumption', () => {
  it('E1-12: proves permissions and turns before restoring a legacy snapshot with tighter limits', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const owner = runtimeFor(streamText('Work started.'));
    const { member_id: memberId } = await owner.spawn(board, spawnArgs({
      readOnly: true, allowedTools: ['read_file'], maxTurns: 4, maxTotalTokens: 5000,
    }));
    await waitForIdle(owner, board, memberId);
    await owner.kill(board, memberId);
    await owner.close();
    const snapshot = snapshotTemplate(board);
    expect(snapshot).toMatchObject({ status: 'terminated', requested_max_turns: 4, max_turns: 4 });

    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const args = {
      memberId, modelAlias: 'agent', rolePrompt: 'Resume persisted work.',
      readOnly: true, allowedTools: [] as const, maxTurns: 2, maxTotalTokens: 3000,
    };
    await expect(runtime.resumeInterruptedMember(board, { ...args, memberId: 'ext:absent' }))
      .rejects.toMatchObject({ code: 'TEAM_CONFLICT', details: { reason: 'permissions-unproven' } });
    const incomplete = [
      [{ read_only: undefined }, 'permissions-unproven'],
      [{ allowed_tools: undefined }, 'permissions-unproven'],
      [{ max_turns: undefined, requested_max_turns: undefined }, 'budget-unproven'],
    ] as const;
    for (const [fields, reason] of incomplete) {
      await writeExecutionSnapshot(instancesOf(board), { ...snapshot, ...fields });
      await expect(runtime.resumeInterruptedMember(board, args))
        .rejects.toMatchObject({ code: 'TEAM_CONFLICT', details: { reason } });
    }
    expect(stream.count()).toBe(0);

    // Legacy evidence with an explicitly requested turn limit still proves the ceiling.
    await writeExecutionSnapshot(instancesOf(board), { ...snapshot, max_turns: undefined });
    await runtime.resumeInterruptedMember(board, args);
    await waitFor(() => stream.count() === 1, 'resumed legacy member turn');
    stream.finish('Resumed within the tighter limit.');
    expect(await waitForIdle(runtime, board, memberId)).toMatchObject({
      read_only: true, allowed_tools: [], max_turns: 2, budget: { turns: { limit: 2 }, tokens: { limit: 3000 } },
    });
  });
});

describe('conservative review recovery', () => {
  it.each([
    ['observe', 'local'],
    ['observe', 'peer'],
    ['redispatch', 'local'],
    ['redispatch', 'peer'],
  ] as const)('E1-11: %s settles revision 4 despite the %s live revision 2 reviewer', async (mode, location) => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const ownerRuntime = runtimeFor(stream.streamFn);

    const draft = await board.createTask({
      subject: 'Revision-pinned review', description: 'Review the submitted work.', reviewModel: 'agent', caller: 'lead',
    });
    const task = await board.updateTask({
      taskId: draft.id, expectedRevision: draft.revision, action: 'claim', caller: 'ext:author', callerRole: 'member',
    });
    expect(task.revision).toBe(2);
    const reviewName = (revision: number) => `rev-${task.id.replace('-', '')}-r1-v${revision}`;
    const older = await ownerRuntime.spawn(board, spawnArgs({
      name: reviewName(task.revision),
      readOnly: true,
      reviewTaskId: task.id,
      reviewTaskRevision: task.revision,
      reviewWorkerId: `orphan:${task.id}`,
    }));
    await waitFor(() => stream.count() === 1, 'older review turn');
    const prior = snapshotTemplate(board);
    expect(prior).toMatchObject({
      member_id: older.member_id, review_task_id: task.id, review_task_revision: 2, status: 'running',
    });

    const edited = await board.updateTask({
      taskId: task.id, action: 'edit', expectedRevision: task.revision, caller: 'lead',
      callerRole: 'lead', description: 'Evidence changed before the next submission.',
    });
    const submitted = await board.updateTask({
      taskId: task.id, action: 'complete', expectedRevision: edited.revision, caller: 'ext:author',
      callerRole: 'member', output: 'Current delivery.',
    });
    expect(submitted).toMatchObject({ revision: 4, status: 'completed', review_status: 'in_review' });
    if (location === 'peer') {
      const generation = prior.generation + 1;
      await writeExecutionSnapshot(instancesOf(board), {
        ...prior, instance_id: 'live-review-peer', generation,
        started_at: new Date(generation).toISOString(), heartbeat_at: new Date().toISOString(),
      });
    }
    await writeExecutionSnapshot(instancesOf(board), {
      ...prior, member_id: `ext:${reviewName(submitted.revision)}`, instance_id: 'terminated-review-peer',
      review_task_revision: submitted.revision, status: 'terminated',
    });

    const recovery = location === 'local' ? ownerRuntime : runtimeFor(stream.streamFn);
    expect(await recovery.recoverReviewTasks(board, mode)).toEqual({
      redispatched: [], pending_reviews: [task.id],
    });
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      revision: 5, status: 'blocked', status_reason: 'review_interrupted', review_verdict: 'invalid',
      accepted: false, output: 'Current delivery.',
    });
    expect(stream.count()).toBe(1);
    expect(await ownerRuntime.status(board, older.member_id)).toMatchObject({ status: 'running' });
  });

  it('reports a review it cannot safely re-dispatch without touching the task', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('unused'));

    const task = await board.createTask({
      subject: 'Reviewed work',
      description: 'Completed work that is waiting for its review.',
      reviewModel: 'missing-reviewer',
      caller: 'lead',
    });
    const claimed = await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'ext:author',
      callerRole: 'member',
    });
    const completed = await board.updateTask({
      taskId: task.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'ext:author',
      callerRole: 'member',
    });
    expect(completed).toMatchObject({ status: 'completed', review_status: 'in_review' });

    // The review model is not configured, so no reviewer can be spawned: the task is
    // reported for a Lead decision and its revision/state stay exactly as recorded.
    const recovered = await runtime.recoverReviewTasks(board);
    expect(recovered.redispatched).toEqual([]);
    expect(recovered.pending_reviews).toEqual([task.id]);
    const after = await board.getTask({ taskId: task.id });
    expect(after).toMatchObject({ status: 'completed', review_status: 'in_review', revision: completed.revision });
  }, 30_000);
});

describe('bulk board enumeration', () => {
  it('blocks and resumes every owned task beyond one list page and keeps an unrelated verify block', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);

    // 101 tasks have to be budget-blocked so that the last one sits on the second
    // list page; the first task carries an unrelated verify block.
    const drafts: Array<{ key: string; subject: string; description: string; writeScopes?: string[] }> = Array.from(
      { length: 102 },
      (_, index) => ({
        key: 'bulk-' + (index + 1),
        subject: 'Bulk job ' + (index + 1),
        description: 'Bulk work item ' + (index + 1) + '.',
        ...(index === 101 ? { writeScopes: ['src/last.ts'] } : {}),
      }),
    );
    await board.proposePlan({ tasks: drafts }, true);
    for (let index = 1; index <= 102; index += 1) {
      await board.updateTask({
        taskId: 'task-' + index,
        expectedRevision: 1,
        action: 'claim',
        caller: 'ext:bulk',
        callerRole: 'member',
      });
    }
    // P1-05: a verify block is a decision, not spare capacity. It is recorded while
    // the task is still in progress so the guarded resume can never clear it later.
    const verifyBlocked = await board.recordVerifyFailure({
      taskId: 'task-1',
      expectedRevision: 2,
      caller: 'ext:bulk',
      callerRole: 'member',
      maxFailures: 1,
    });
    expect(verifyBlocked).toMatchObject({ blocked: true, failures: 1 });

    // One token is spent by the role prompt alone, so the first run ends over budget.
    const member = await runtime.spawn(board, spawnArgs({ name: 'bulk', maxTotalTokens: 1 }));
    await waitFor(() => stream.count() === 1, 'the budget-limited provider request');
    stream.finish('The first budget window is spent.');

    await waitFor(
      async () => await countTasks(board, { status: 'blocked', owner: member.member_id }) === 102,
      'every owned task to settle blocked',
      30_000,
    );
    const blocked = await allTasks(board, { status: 'blocked', owner: member.member_id });
    const budgetBlocked = blocked.filter((task) => task.id !== 'task-1');
    expect(budgetBlocked).toHaveLength(101);
    // The 101st in-progress row lives on the second list page: it must be blocked too.
    expect(budgetBlocked.some((task) => task.id === 'task-102')).toBe(true);
    for (const task of budgetBlocked) expect(task.status_reason).toBe('budget_limit_reached');
    expect(blocked.find((task) => task.id === 'task-1')?.status_reason).toBe('verify_cmd_failed');

    // The continuation resumes only this member's budget blocks; the unrelated verify
    // block stays blocked even though it shares the same owner.
    await runtime.continueMember(board, member.member_id, { extraTurns: 1, extraTokens: 100_000 });
    const resumed = await allTasks(board, { status: 'in_progress', owner: member.member_id });
    expect(resumed.map((task) => task.id).sort()).toEqual(
      Array.from({ length: 101 }, (_, index) => 'task-' + (index + 2)).sort(),
    );
    expect(await board.getTask({ taskId: 'task-1' })).toMatchObject({
      status: 'blocked',
      status_reason: 'verify_cmd_failed',
    });
    // The last resumed task keeps its write authorization across the page boundary.
    expect(await board.getTask({ taskId: 'task-102' })).toMatchObject({
      status: 'in_progress',
      owner: member.member_id,
      write_scopes: ['src/last.ts'],
    });
    expect((await board.readMemberWork(member.member_id)).scopes).toContain('src/last.ts');

    await waitFor(() => stream.count() === 2, 'the continued provider request');
    stream.finish('The continued budget window is spent.');
    await waitForIdle(runtime, board, member.member_id, 20_000);
    await runtime.kill(board, member.member_id);
  }, 60_000);

  it('auto-claims a read-only task that only appears after twenty write-scoped tasks', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const drafts: Array<{ key: string; subject: string; description: string; writeScopes?: string[] }> = Array.from(
      { length: 21 },
      (_, index) => (
        index < 20
          ? {
            key: 'write-' + (index + 1),
            subject: 'Write job ' + (index + 1),
            description: 'This task needs write access.',
            writeScopes: ['src/w' + (index + 1) + '.ts'],
          }
          : {
            key: 'audit-last',
            subject: 'Read-only audit',
            description: 'This task needs no write access.',
          }
      ),
    );
    await board.proposePlan({ tasks: drafts }, true);
    const current = await board.createTask({
      subject: 'Current audit',
      description: 'The task the auditor is already running.',
      caller: 'lead',
    });
    const claimed = await board.updateTask({
      taskId: current.id,
      expectedRevision: current.revision,
      action: 'claim',
      caller: 'ext:auditor',
      callerRole: 'member',
    });

    const prompts: string[] = [];
    const streamFn = scriptedStream((call) => {
      if (call.index === 0) {
        return toolCallMessage('team_task_update', {
          task_id: claimed.id,
          expected_revision: claimed.revision,
          action: 'complete',
          output: 'Audit complete.',
        });
      }
      prompts.push(lastUserPrompt(call.context));
      return assistantMessage('Continuing.');
    });
    const runtime = runtimeFor(streamFn);
    const member = await runtime.spawn(board, spawnArgs({ name: 'auditor', readOnly: true, autoClaim: true, streamFn }));

    await waitFor(
      async () => (await board.getTask({ taskId: 'task-21' })).owner === member.member_id,
      'the 21st ready task to be auto-claimed',
      20_000,
    );
    expect(await board.getTask({ taskId: 'task-21' })).toMatchObject({
      status: 'in_progress',
      owner: member.member_id,
    });
    await waitFor(() => prompts.some((text) => text.includes('task-21')), 'the auto-claimed follow-up prompt');
    const stillPending = await allTasks(board, { status: 'pending' });
    expect(stillPending).toHaveLength(20);
    for (const task of stillPending) expect(task.owner).toBeNull();

    await waitForIdle(runtime, board, member.member_id, 20_000);
    await runtime.kill(board, member.member_id);
  }, 60_000);

  it('auto-claims a read-only task that only appears after one hundred write-scoped tasks', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const drafts: Array<{ key: string; subject: string; description: string; writeScopes?: string[] }> = Array.from(
      { length: 101 },
      (_, index) => (
        index < 100
          ? {
            key: 'write-' + (index + 1),
            subject: 'Write job ' + (index + 1),
            description: 'This task needs write access.',
            writeScopes: ['src/w' + (index + 1) + '.ts'],
          }
          : {
            key: 'audit-last',
            subject: 'Read-only audit',
            description: 'This task needs no write access.',
          }
      ),
    );
    await board.proposePlan({ tasks: drafts }, true);
    const current = await board.createTask({
      subject: 'Current audit',
      description: 'The task the auditor is already running.',
      caller: 'lead',
    });
    const claimed = await board.updateTask({
      taskId: current.id,
      expectedRevision: current.revision,
      action: 'claim',
      caller: 'ext:auditor',
      callerRole: 'member',
    });

    const prompts: string[] = [];
    const streamFn = scriptedStream((call) => {
      if (call.index === 0) {
        return toolCallMessage('team_task_update', {
          task_id: claimed.id,
          expected_revision: claimed.revision,
          action: 'complete',
          output: 'Audit complete.',
        });
      }
      prompts.push(lastUserPrompt(call.context));
      return assistantMessage('Continuing.');
    });
    const runtime = runtimeFor(streamFn);
    const member = await runtime.spawn(board, spawnArgs({ name: 'auditor', readOnly: true, autoClaim: true, streamFn }));

    await waitFor(
      async () => (await board.getTask({ taskId: 'task-101' })).owner === member.member_id,
      'the 101st ready task to be auto-claimed',
      20_000,
    );
    expect(await board.getTask({ taskId: 'task-101' })).toMatchObject({
      status: 'in_progress',
      owner: member.member_id,
    });
    await waitFor(() => prompts.some((text) => text.includes('task-101')), 'the auto-claimed follow-up prompt');
    const stillPending = await allTasks(board, { status: 'pending' });
    expect(stillPending).toHaveLength(100);
    for (const task of stillPending) expect(task.owner).toBeNull();

    await waitForIdle(runtime, board, member.member_id, 20_000);
    await runtime.kill(board, member.member_id);
  }, 60_000);
});

describe('recovery ownership races', () => {
  it('visits the next orphan on the first scan when an earlier task completes', async () => {
    const board = boardFor(tempRoot());
    const runtime = runtimeFor(streamText('unused'));
    const first = await claimedTask(board, 'ext:author', 'Finishes during recovery');
    const orphan = await claimedTask(board, 'ext:dead', 'Next page');
    const pages: string[][] = [];
    const cursors: Array<number | undefined> = [];
    const adapter = Object.create(board) as TaskBoard;
    Object.defineProperty(adapter, 'listTasks', {
      value: async (input: ListTasksInput) => {
        const page = await board.listTasks({ ...input, limit: 1 });
        cursors.push(input.afterTaskNumber);
        pages.push(page.tasks.map(task => task.id));
        if (pages.length === 1) {
          await board.updateTask({
            taskId: first.id, expectedRevision: first.revision, action: 'complete',
            caller: 'ext:author', callerRole: 'member',
          });
        }
        return page;
      },
    });

    const result = await runtime.recoverInterruptedTasks(adapter);
    // A later stabilisation pass must not mask a skipped page in the initial scan.
    expect(cursors.slice(0, 2)).toEqual([0, 1]);
    expect(pages.slice(0, 2)).toEqual([[first.id], [orphan.id]]);
    expect(result.recovered).toEqual([orphan.id]);
    expect((await board.getTask({ taskId: first.id })).status).toBe('completed');
  });

  it('interrupts only tasks still owned by the dead member and leaves a reassigned revision alone', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('unused'));
    const drifted = await claimedTask(board, 'ext:stale', 'Reassigned while recovering');
    const orphan = await claimedTask(board, 'ext:dead', 'Orphaned by a dead process');

    // The board changes ownership between the recovery scan and its compare-and-set:
    // the stale expected revision must make the interrupt a no-op.
    let interleaved = false;
    const adapter = Object.create(board) as TaskBoard;
    Object.defineProperty(adapter, 'listTasks', {
      configurable: true,
      value: async (input: ListTasksInput) => {
        const page = await board.listTasks(input);
        if (!interleaved && input.status === 'in_progress' && input.owner === undefined) {
          interleaved = true;
          await board.updateTask({
            taskId: drifted.id,
            expectedRevision: drifted.revision,
            action: 'reassign',
            caller: 'lead',
            callerRole: 'lead',
            owner: 'ext:newer',
          });
        }
        return page;
      },
    });

    const recovered = await runtime.recoverInterruptedTasks(adapter);
    expect(recovered.recovered).toEqual([orphan.id]);
    expect(await board.getTask({ taskId: orphan.id })).toMatchObject({
      status: 'interrupted',
      owner: 'ext:dead',
      status_reason: 'runtime_disconnected',
    });
    expect(await board.getTask({ taskId: drifted.id })).toMatchObject({
      status: 'in_progress',
      owner: 'ext:newer',
      revision: drifted.revision + 1,
    });
  }, 30_000);
});

describe('A2 P0-4 (R09-R10) recovery reason isolation and dependency reopen guards', () => {
  it('R09: resumes only the turn-paused task while keeping verify failures and review exhaustion intact', async () => {
    const root = tempRoot();
    writeModels(root, { agent: { ...modelEntry(), maxTurns: 1 } });
    const board = boardFor(root);
    const stream = controlledStream();
    runtimeFor(stream.streamFn);

    // Three tasks owned by the same member:
    // (a) turn-paused, (b) verify_cmd_failed (with failure count), (c) review_max_rounds_exceeded.
    const pausedTask = await claimedTask(board, 'ext:worker', 'Turn-paused task');
    const verifyTask = await claimedTask(board, 'ext:worker', 'Verify-failed task');
    const verifyResult = await board.recordVerifyFailure({
      taskId: verifyTask.id,
      expectedRevision: verifyTask.revision,
      caller: 'ext:worker',
      callerRole: 'member',
      maxFailures: 1,
    });
    expect(verifyResult).toMatchObject({ blocked: true, failures: 1 });

    const reviewCreated = await board.createTask({
      subject: 'Review-exhausted task',
      description: 'Exhausted all automated review rounds.',
      reviewModel: 'agent',
      maxReviewRounds: 1,
      caller: 'lead',
    });
    const reviewClaimed = await board.updateTask({
      taskId: reviewCreated.id,
      expectedRevision: reviewCreated.revision,
      action: 'claim',
      caller: 'ext:worker',
      callerRole: 'member',
    });
    const reviewCompleted = await board.updateTask({
      taskId: reviewCreated.id,
      expectedRevision: reviewClaimed.revision,
      action: 'complete',
      caller: 'ext:worker',
      callerRole: 'member',
      output: 'Submitted for review.',
    });
    await board.recordReviewOutcome({
      taskId: reviewCreated.id,
      expectedRevision: reviewCompleted.revision,
      reviewStatus: 'changes_requested',
      reviewRounds: 1,
      blockReason: 'review_max_rounds_exceeded',
      reviewOutput: 'CHANGES_REQUESTED (P1): still missing checks.',
    });
    const reviewBlockedBefore = await board.getTask({ taskId: reviewCreated.id });
    expect(reviewBlockedBefore).toMatchObject({
      status: 'blocked',
      status_reason: 'review_max_rounds_exceeded',
      owner: 'ext:worker',
    });

    // Spawn worker with 1-turn limit; a tool-call turn hits the turn ceiling and pauses pausedTask.
    let turn = 0;
    const turnCeilingStream = scriptedStream(() => {
      turn += 1;
      if (turn === 1) return toolCallMessage('team_task_list', {});
      return assistantMessage('Continued work finished.');
    });
    const turnRuntime = runtimeFor(turnCeilingStream);
    const member = await turnRuntime.spawn(board, spawnArgs({ maxTurns: 1, streamFn: turnCeilingStream }));
    expect((await waitForIdle(turnRuntime, board, member.member_id)).status).toBe('blocked');
    await waitFor(
      async () => (await board.getTask({ taskId: pausedTask.id })).status === 'blocked',
      'pausedTask marked blocked',
    );
    expect(await board.getTask({ taskId: pausedTask.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'budget_limit_reached',
    });

    // Granting turns resumes ONLY pausedTask; verifyTask keeps its block + failure count, reviewTask stays blocked.
    await turnRuntime.continueMember(board, member.member_id, { extraTurns: 2 });
    await waitForIdle(turnRuntime, board, member.member_id);
    expect(await board.getTask({ taskId: pausedTask.id })).toMatchObject({ status: 'in_progress', owner: 'ext:worker' });
    const verifyAfter = await board.getTask({ taskId: verifyTask.id });
    expect(verifyAfter).toMatchObject({ status: 'blocked', status_reason: 'verify_cmd_failed', verify_failures: 1 });
    expect(await board.getTask({ taskId: reviewCreated.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'review_max_rounds_exceeded',
      revision: reviewBlockedBefore.revision,
    });
  }, 30_000);

  it('R09: recovers compaction_failed and disconnected runs without clearing verify/review blocks', async () => {
    const root = tempRoot();
    writeModels(root, { agent: { ...modelEntry(), contextWindow: 8_192 } });
    const board = boardFor(root);

    // Part A: disconnected recovery via resumeInterruptedMember resumes only interrupted tasks.
    const deadInterrupted = await claimedTask(board, 'ext:crash', 'Interrupted work');
    await board.markTaskInterrupted({
      taskId: deadInterrupted.id,
      reason: 'runtime_disconnected',
      expectedOwner: 'ext:crash',
      expectedRevision: deadInterrupted.revision,
    });
    const deadVerify = await claimedTask(board, 'ext:crash', 'Verify blocked on dead owner');
    await board.recordVerifyFailure({
      taskId: deadVerify.id,
      expectedRevision: deadVerify.revision,
      caller: 'ext:crash',
      callerRole: 'member',
      maxFailures: 1,
    });
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const anchor = await runtime.spawn(board, spawnArgs({ name: 'anchor' }));
    await waitFor(() => stream.count() === 1, 'anchor turn');
    const template = snapshotTemplate(board);
    await writeForeignSnapshot(board, template, { member_id: 'ext:crash', pid: 999999 });

    const resumed = await runtime.resumeInterruptedMember(board, {
      memberId: 'ext:crash',
      modelAlias: 'agent',
      rolePrompt: 'Resume disconnected work.',
    });
    expect(resumed.resumed_tasks).toEqual([deadInterrupted.id]);
    expect(await board.getTask({ taskId: deadInterrupted.id })).toMatchObject({ status: 'in_progress', owner: 'ext:crash' });
    expect(await board.getTask({ taskId: deadVerify.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'verify_cmd_failed',
      verify_failures: 1,
    });
    await waitFor(() => stream.count() === 2, 'resumed member turn');
    stream.finish('Resumed cleanly.');
    await waitForIdle(runtime, board, 'ext:crash');
    await runtime.kill(board, 'ext:crash');
    await runtime.kill(board, anchor.member_id);

    // Part B: compaction_failed requires retryCompaction=true and resumes only compaction_failed tasks.
    const compTask = await claimedTask(board, 'ext:compact', 'Compaction task');
    const compVerify = await claimedTask(board, 'ext:compact', 'Unrelated verify block');
    await board.recordVerifyFailure({
      taskId: compVerify.id,
      expectedRevision: compVerify.revision,
      caller: 'ext:compact',
      callerRole: 'member',
      maxFailures: 1,
    });
    let compactionAttempts = 0;
    const compactStream: StreamFn = (_model, context) => {
      const s = createAssistantMessageEventStream();
      const isCompaction = JSON.stringify(context.messages).includes('Conversation segment to compact');
      if (isCompaction) {
        compactionAttempts += 1;
        if (compactionAttempts === 1) {
          const errMsg: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: 'openai-completions',
            provider: EXTERNAL_MODEL_PROVIDER_ID,
            model: 'model-1',
            usage: ASSISTANT_USAGE,
            stopReason: 'error',
            errorMessage: 'simulated compaction failure',
            timestamp: Date.now(),
          };
          s.push({ type: 'error', reason: 'error', error: errMsg });
          s.end(errMsg);
          return s;
        }
        const summary = assistantMessage('Summary: keep working on compTask.');
        s.push({ type: 'start', partial: { ...summary, content: [], stopReason: 'pending' } });
        s.push({ type: 'done', reason: 'stop', message: summary });
        s.end(summary);
        return s;
      }
      const ok: AssistantMessage = {
        ...assistantMessage('Large reply ' + 'payload '.repeat(1400)),
        usage: { ...ASSISTANT_USAGE, input: 3500, output: 1000, totalTokens: 4500 },
      };
      s.push({ type: 'start', partial: { ...ok, content: [], stopReason: 'pending' } });
      s.push({ type: 'done', reason: 'stop', message: ok });
      s.end(ok);
      return s;
    };
    const compRuntime = runtimeFor(compactStream);
    // Two prompts push transcript past the 8192 window threshold (4097) so inter-turn compaction runs and fails once.
    const compactMember = await compRuntime.spawn(board, spawnArgs({
      name: 'compact',
      initialMessage: 'first context payload '.repeat(350),
      maxTurns: 4,
    }));
    await waitForIdle(compRuntime, board, compactMember.member_id);
    await compRuntime.message(board, {
      memberId: compactMember.member_id,
      message: 'second context payload '.repeat(350),
    });
    const blockedSnap = await waitForIdle(compRuntime, board, compactMember.member_id);
    expect(blockedSnap).toMatchObject({ status: 'blocked', block_reason: 'compaction_failed' });
    await waitFor(
      async () => (await board.getTask({ taskId: compTask.id })).status === 'blocked',
      'compTask marked blocked for compaction_failed',
    );
    expect(await board.getTask({ taskId: compTask.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'compaction_failed',
    });
    await expect(compRuntime.continueMember(board, compactMember.member_id, { extraTurns: 1 })).rejects.toMatchObject({
      code: 'TEAM_CONFLICT',
      details: { reason: 'compaction_failed' },
    });
    await compRuntime.continueMember(board, compactMember.member_id, { extraTurns: 2, retryCompaction: true });
    await waitForIdle(compRuntime, board, compactMember.member_id);
    expect(await board.getTask({ taskId: compTask.id })).toMatchObject({ status: 'in_progress', owner: 'ext:compact' });
    expect(await board.getTask({ taskId: compVerify.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'verify_cmd_failed',
      verify_failures: 1,
    });
  }, 30_000);

  it('R10: refuses to resume a paused dependent task after its upstream dependency is reopened', async () => {
    const root = tempRoot();
    writeModels(root, { agent: modelEntry() });
    const board = boardFor(root);

    const upstream = await board.createTask({ subject: 'Upstream', description: 'Prereq', caller: 'lead' });
    const upClaimed = await board.updateTask({
      taskId: upstream.id, expectedRevision: upstream.revision, action: 'claim', caller: 'ext:up', callerRole: 'member',
    });
    const upDone = await board.updateTask({
      taskId: upstream.id, expectedRevision: upClaimed.revision, action: 'complete', caller: 'ext:up', callerRole: 'member', output: 'done',
    });

    const downstream = await board.createTask({
      subject: 'Downstream', description: 'Depends on upstream', blockedBy: [upstream.id], caller: 'lead',
    });
    const downClaimed = await board.updateTask({
      taskId: downstream.id, expectedRevision: downstream.revision, action: 'claim', caller: 'ext:worker', callerRole: 'member',
    });
    const independent = await claimedTask(board, 'ext:worker', 'Independent task');

    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 1 }));
    await waitFor(() => stream.count() === 1, 'initial budget-limited turn');
    stream.finish('Paused on token budget.');
    expect((await waitForIdle(runtime, board, member.member_id)).status).toBe('blocked');
    await waitFor(
      async () => (await board.getTask({ taskId: downClaimed.id })).status === 'blocked'
        && (await board.getTask({ taskId: independent.id })).status === 'blocked',
      'both tasks marked blocked',
    );

    // Lead reopens upstream while downstream is paused.
    await board.updateTask({
      taskId: upstream.id, expectedRevision: upDone.revision, action: 'reopen', caller: 'lead', callerRole: 'lead',
    });

    // Continuing the worker resumes only the independent task; downstream remains blocked because upstream is incomplete.
    await runtime.continueMember(board, member.member_id, { extraTurns: 2, extraTokens: 100_000 });
    await waitFor(() => stream.count() === 2, 'continued turn');
    expect(await board.getTask({ taskId: independent.id })).toMatchObject({ status: 'in_progress', owner: 'ext:worker' });
    expect(await board.getTask({ taskId: downClaimed.id })).toMatchObject({
      status: 'blocked',
      status_reason: 'budget_limit_reached',
      owner: 'ext:worker',
    });

    stream.finish('Done.');
    await waitForIdle(runtime, board, member.member_id);
  }, 30_000);
});

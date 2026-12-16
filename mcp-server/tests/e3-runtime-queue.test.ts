import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';

import { bindNativeMember } from '../src/activity.js';
import { TaskBoard } from '../src/task-board.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime, type MemberSnapshot } from '../src/external/runtime.js';
import type { WakeInput } from '../src/wake-queue.js';

const ROOTS: string[] = [];
const BOARDS: TaskBoard[] = [];
const RUNTIMES: ExternalRuntime[] = [];

afterEach(async () => {
  for (const runtime of RUNTIMES.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of BOARDS.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-queue-'));
  ROOTS.push(root);
  return root;
}

function boardFor(root: string): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId: 'default' });
  BOARDS.push(board);
  return board;
}

function writeModels(root: string): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: { agent: {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1', apiKey: 'test-val-123',
  } } }));
}

function writeSmallWindowModels(root: string): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: { agent: {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1', apiKey: 'test-val-123', contextWindow: 4096, maxTokens: 512,
  } } }));
}

function runtimeFor(streamFn: StreamFn, wakeWriter?: (event: WakeInput) => Promise<unknown>): ExternalRuntime {
  const isolated = tempRoot();
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
    env: { ...process.env },
    globalConfigPath: join(isolated, 'models.json'),
    streamFn,
    ...(wakeWriter === undefined ? {} : { wakeWriter }),
  });
  RUNTIMES.push(runtime);
  return runtime;
}

function assistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions',
    provider: EXTERNAL_MODEL_PROVIDER_ID, model: 'model-1',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: Date.now(),
  };
}

interface HeldTurn {
  finish(text: string): void;
  fail(text: string): void;
}

interface ControlledStream {
  readonly streamFn: StreamFn;
  readonly turns: HeldTurn[];
  readonly contexts: Parameters<StreamFn>[1][];
  calls(): number;
}

/** A provider stream that stays open until the test settles or fails a specific turn. */
function controlledStream(): ControlledStream {
  const turns: HeldTurn[] = [];
  const contexts: Parameters<StreamFn>[1][] = [];
  const streamFn: StreamFn = (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    contexts.push(context);
    let settled = false;
    const finish = (text: string): void => {
      if (settled) return;
      settled = true;
      const message = assistantMessage(text);
      stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
    };
    const fail = (text: string): void => {
      if (settled) return;
      settled = true;
      const message: AssistantMessage = {
        ...assistantMessage(''), content: [], stopReason: 'error', errorMessage: text,
      };
      stream.push({ type: 'error', reason: 'error', error: message });
      stream.end(message);
    };
    options?.signal?.addEventListener('abort', () => {
      if (settled) return;
      settled = true;
      const message: AssistantMessage = {
        ...assistantMessage(''), content: [], stopReason: 'aborted', errorMessage: 'Request was aborted',
      };
      stream.push({ type: 'error', reason: 'aborted', error: message });
    }, { once: true });
    turns.push({ finish, fail });
    return stream;
  };
  return { streamFn, turns, contexts, calls: () => turns.length };
}

interface RuntimeRecord {
  readonly memberId: string;
  status: string;
  readonly agent: {
    hasQueuedMessages(): boolean;
    readonly state: { readonly messages: AgentMessage[] };
  } | null;
  turnsThisPrompt: number;
  promptTurnLimit: number;
  compactionCount: number;
  lastCompactionSummary: string | null;
  blockReason: string | null;
}

interface RuntimeInternals {
  boardState(board: TaskBoard): { members: Map<string, RuntimeRecord> };
  pendingQueuedMessages(record: RuntimeRecord): number;
  queuedByteCount(record: RuntimeRecord): number;
  followUps: WeakMap<RuntimeRecord, Set<unknown>>;
  queuedReworkOrigins: WeakMap<object, { taskId: string; revision: number }>;
  deliverReviewRework(worker: RuntimeRecord, taskId: string, revision: number, message: string): Promise<void>;
  compactAndRetryOverflow(record: RuntimeRecord): Promise<void>;
}

function internalsFor(runtime: ExternalRuntime): RuntimeInternals {
  return runtime as unknown as RuntimeInternals;
}

function settled<T extends object>(value: T | { deleted: true }): T {
  if ('deleted' in value) throw new Error('unexpected deleted task receipt');
  return value as T;
}

function textUser(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

/** Queues a review rework through the real source-bound delivery path. */
async function queueBoundRework(
  board: TaskBoard, internals: RuntimeInternals, worker: RuntimeRecord,
  workerId: string, subject: string,
): Promise<{ taskId: string; revision: number }> {
  const draft = await board.createTask({
    subject, description: 'Work whose queued review rework must survive or be compensated explicitly.',
    reviewModel: 'agent', maxReviewRounds: 2, caller: 'lead',
  });
  const claimed = settled(await board.updateTask({
    taskId: draft.id, expectedRevision: draft.revision, action: 'claim',
    caller: workerId, callerRole: 'member',
  }));
  await internals.deliverReviewRework(worker, draft.id, claimed.revision, 'Queued source-bound review rework.');
  expect(internals.pendingQueuedMessages(worker)).toBe(1);
  expect(internals.queuedByteCount(worker)).toBeGreaterThan(0);
  expect(worker.agent?.hasQueuedMessages()).toBe(true);
  return { taskId: draft.id, revision: claimed.revision };
}

function overflowMessages(): AgentMessage[] {
  return [
    textUser('P'.repeat(1000)),
    textUser('R'.repeat(4000)),
    textUser('R'.repeat(4000)),
    textUser('R'.repeat(1000)),
  ];
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

const SPAWN = {
  name: 'worker', modelAlias: 'agent',
  rolePrompt: 'You do the work assigned on the team board.',
  initialMessage: 'Begin the assigned work.', workspaceMode: 'inherit' as const,
};

describe('E3 P2-6 follow-up queue cleanup on non-idle terminals', () => {
  it('clears the SDK queue and reserved bytes after an error terminal without replaying the follow-up', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the first provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned member was not registered');

    const queued = await runtime.message(board, {
      memberId: spawned.member_id,
      message: 'must not be replayed after the error '.repeat(20),
      deliveryMode: 'follow_up',
    });
    expect(queued.delivery).toBe('queued_follow_up');
    expect(internals.pendingQueuedMessages(record)).toBe(1);
    expect(internals.queuedByteCount(record)).toBeGreaterThan(0);
    expect(record.agent?.hasQueuedMessages()).toBe(true);

    stream.turns[0]!.fail('provider rejected the run');
    await waitFor(async () =>
      ((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status === 'failed',
      'failed terminal status');
    await waitFor(() => internals.pendingQueuedMessages(record) === 0, 'terminal follow-up cleanup');

    expect(internals.followUps.get(record)?.size ?? 0).toBe(0);
    expect(internals.queuedByteCount(record)).toBe(0);
    expect(record.agent?.hasQueuedMessages()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.calls()).toBe(1);
  }, 30_000);

  it('keeps delivering a queued follow-up across a normal idle boundary', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the first provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned member was not registered');

    await runtime.message(board, {
      memberId: spawned.member_id,
      message: 'queued follow-up that must still be delivered',
      deliveryMode: 'follow_up',
    });
    expect(internals.pendingQueuedMessages(record)).toBe(1);
    stream.turns[0]!.finish('First response done.');
    await waitFor(() => stream.calls() === 2, 'the follow-up turn after normal idle');
    expect(JSON.stringify(stream.contexts[1]?.messages)).toContain('queued follow-up that must still be delivered');
    stream.turns[1]!.finish('Second response done.');
    await waitFor(async () =>
      ((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status === 'idle',
      'final idle status');

    expect(stream.calls()).toBe(2);
    expect(internals.pendingQueuedMessages(record)).toBe(0);
    expect(internals.queuedByteCount(record)).toBe(0);
    expect(record.agent?.hasQueuedMessages()).toBe(false);
  }, 30_000);

  it('interrupts the source-bound rework revision and wakes Lead when an error terminal discards it', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, {
      conversationId: '4c7e7b3e-84ab-4fb2-9b0f-3fd0e92b8ae1',
      memberId: 'lead',
      role: 'lead',
    });
    const wakes: WakeInput[] = [];
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn, async (event) => { wakes.push(event); });
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the worker provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned worker was not registered');

    const draft = await board.createTask({
      subject: 'Queued rework compensation',
      description: 'Completed work whose queued review rework must not be lost silently.',
      reviewModel: 'agent', maxReviewRounds: 2, caller: 'lead',
    });
    const claimed = settled(await board.updateTask({
      taskId: draft.id, expectedRevision: draft.revision, action: 'claim',
      caller: spawned.member_id, callerRole: 'member',
    }));
    const completed = settled(await board.updateTask({
      taskId: draft.id, expectedRevision: claimed.revision, action: 'complete',
      caller: spawned.member_id, callerRole: 'member', output: 'Delivered work.',
    }));
    if (!('status' in completed)) throw new Error('completion unexpectedly returned a deleted task receipt');
    expect(completed.review_status).toBe('in_review');
    // Recovery only dispatches a reviewer for an idle author that owns a lease.
    stream.turns[0]!.finish('Initial work turn finished.');
    await waitFor(async () =>
      ((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status === 'idle',
      'idle author before review dispatch');

    const recovered = await runtime.recoverReviewTasks(board);
    expect(recovered.redispatched).toContain(draft.id);
    await waitFor(() => stream.calls() === 2, 'the fresh-context reviewer turn');
    // The author becomes busy again while the reviewer is still running, so the
    // changes_requested verdict has to queue its rework on the active stream.
    await runtime.message(board, {
      memberId: spawned.member_id,
      message: 'Start another worker turn while the review is pending.',
    });
    await waitFor(() => stream.calls() === 3, 'worker turn during pending review');
    stream.turns[1]!.finish('CHANGES_REQUESTED (P1): fix the queued rework path');
    await waitFor(() => internals.pendingQueuedMessages(record) === 1, 'queued rework delivery');

    const reworked = await board.getTask({ taskId: draft.id });
    expect(reworked).toMatchObject({
      status: 'in_progress', owner: spawned.member_id,
      review_status: 'changes_requested', review_rounds: 1,
    });
    const reworkRevision = reworked.revision;
    const interruptSpy = vi.spyOn(board, 'markTaskInterrupted');
    stream.turns[2]!.fail('provider connection lost after rework was queued');
    await waitFor(async () =>
      ((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status === 'failed',
      'failed worker terminal status');
    await waitFor(() => internals.pendingQueuedMessages(record) === 0, 'rework terminal cleanup');
    await waitFor(() => wakes.some((event) => event.kind === 'error'
      && event.summary.includes('Pending review rework for ' + draft.id)), 'Lead rework wake');

    expect(interruptSpy).toHaveBeenCalledWith({
      taskId: draft.id, expectedRevision: reworkRevision,
      expectedOwner: spawned.member_id, reason: 'review_interrupted',
    });
    expect(await board.getTask({ taskId: draft.id })).toMatchObject({
      status: 'interrupted', owner: spawned.member_id,
      status_reason: 'review_interrupted', revision: reworkRevision + 1,
    });
    const alerts = wakes.filter((event) => event.summary.includes('Pending review rework for ' + draft.id));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'error', boardId: 'default', memberId: spawned.member_id });
    expect(alerts[0]?.summary).toContain('Lead must check the board.');
    expect(internals.followUps.get(record)?.size ?? 0).toBe(0);
    expect(internals.queuedByteCount(record)).toBe(0);
    expect(record.agent?.hasQueuedMessages()).toBe(false);
    expect(stream.calls()).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.calls()).toBe(3);
  }, 30_000);

  it('compensates source-bound rework and alerts Lead before the budget block on overflow retry', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, {
      conversationId: '4c7e7b3e-84ab-4fb2-9b0f-3fd0e92b8ae1',
      memberId: 'lead', role: 'lead',
    });
    const wakes: WakeInput[] = [];
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn, async (event) => { wakes.push(event); });
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the worker provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned worker was not registered');
    const { taskId, revision } = await queueBoundRework(
      board, internals, record, spawned.member_id, 'Budget-blocked queued rework',
    );
    const interruptSpy = vi.spyOn(board, 'markTaskInterrupted');

    record.turnsThisPrompt = record.promptTurnLimit - 1;
    stream.turns[0]!.fail('context_length_exceeded: maximum context length reached');
    const genericText = 'hit context overflow and its prompt budget is already spent';
    await waitFor(() => wakes.some((event) => event.summary.includes(genericText)), 'generic budget wake');

    expect(stream.calls()).toBe(1);
    expect(internals.pendingQueuedMessages(record)).toBe(0);
    expect(internals.queuedByteCount(record)).toBe(0);
    expect(record.agent?.hasQueuedMessages()).toBe(false);
    expect(interruptSpy).toHaveBeenCalledWith({
      taskId, expectedRevision: revision, expectedOwner: spawned.member_id, reason: 'review_interrupted',
    });
    expect(await board.getTask({ taskId })).toMatchObject({
      status: 'interrupted', owner: spawned.member_id,
      status_reason: 'review_interrupted', revision: revision + 1,
    });
    expect(record.status).toBe('blocked');
    expect(record.blockReason).toBe('budget_limit_reached');
    expect(((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status).toBe('blocked');

    const alerts = wakes.filter((event) => event.summary.includes('Pending review rework for ' + taskId));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'error', boardId: 'default', memberId: spawned.member_id });
    const alertIndex = wakes.indexOf(alerts[0]!);
    const genericIndex = wakes.findIndex((event) => event.summary.includes(genericText));
    expect(alertIndex).toBeGreaterThanOrEqual(0);
    expect(genericIndex).toBeGreaterThan(alertIndex);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await board.getTask({ taskId })).status).toBe('interrupted');
    expect(stream.calls()).toBe(1);
  }, 30_000);

  it('compensates source-bound rework and alerts Lead before the compaction-failed block', async () => {
    const root = tempRoot();
    writeSmallWindowModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, {
      conversationId: '4c7e7b3e-84ab-4fb2-9b0f-3fd0e92b8ae1',
      memberId: 'lead', role: 'lead',
    });
    const wakes: WakeInput[] = [];
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn, async (event) => { wakes.push(event); });
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the worker provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned worker was not registered');
    const { taskId, revision } = await queueBoundRework(
      board, internals, record, spawned.member_id, 'Compaction-failed queued rework',
    );
    if (record.agent === null) throw new Error('the spawned agent was not attached');
    record.agent.state.messages.splice(0, record.agent.state.messages.length, ...overflowMessages());
    const interruptSpy = vi.spyOn(board, 'markTaskInterrupted');

    stream.turns[0]!.fail('context_length_exceeded: maximum context length reached');
    await waitFor(() => stream.calls() === 2, 'the overflow compaction provider request');
    stream.turns[1]!.fail('compaction provider unavailable');
    const genericText = `${'compaction_failed'}: ${spawned.member_id} hit context overflow and compaction retry failed.`;
    await waitFor(() => wakes.some((event) => event.summary.includes(genericText)), 'generic compaction-failed wake');

    expect(record.compactionCount).toBe(0);
    expect(internals.pendingQueuedMessages(record)).toBe(0);
    expect(internals.queuedByteCount(record)).toBe(0);
    expect(record.agent?.hasQueuedMessages()).toBe(false);
    expect(interruptSpy).toHaveBeenCalledWith({
      taskId, expectedRevision: revision, expectedOwner: spawned.member_id, reason: 'review_interrupted',
    });
    expect(await board.getTask({ taskId })).toMatchObject({
      status: 'interrupted', owner: spawned.member_id,
      status_reason: 'review_interrupted', revision: revision + 1,
    });
    expect(record.status).toBe('blocked');
    expect(record.blockReason).toBe('compaction_failed');
    expect(((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status).toBe('blocked');

    const alerts = wakes.filter((event) => event.summary.includes('Pending review rework for ' + taskId));
    expect(alerts).toHaveLength(1);
    const alertIndex = wakes.indexOf(alerts[0]!);
    const genericIndex = wakes.findIndex((event) => event.summary.includes(genericText));
    expect(alertIndex).toBeGreaterThanOrEqual(0);
    expect(genericIndex).toBeGreaterThan(alertIndex);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await board.getTask({ taskId })).status).toBe('interrupted');
    expect(stream.calls()).toBe(2);
  }, 30_000);

  it('keeps a queued rework and its source revision on the successful overflow retry path', async () => {
    const root = tempRoot();
    writeSmallWindowModels(root);
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const spawned = await runtime.spawn(board, SPAWN);
    await waitFor(() => stream.calls() === 1, 'the worker provider turn');
    const internals = internalsFor(runtime);
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('the spawned worker was not registered');
    const { taskId, revision } = await queueBoundRework(
      board, internals, record, spawned.member_id, 'Surviving queued rework',
    );
    if (record.agent === null) throw new Error('the spawned agent was not attached');
    record.agent.state.messages.splice(0, record.agent.state.messages.length, ...overflowMessages());
    const queuedMessage = [...(internals.followUps.get(record) ?? [])][0] as object;
    expect(internals.queuedReworkOrigins.get(queuedMessage)).toEqual({ taskId, revision });
    const bytesBefore = internals.queuedByteCount(record);
    const continuation = vi.spyOn(
      runtime as unknown as { startContinuation: (...args: unknown[]) => unknown },
      'startContinuation',
    ).mockReturnValue({ mode: 'continue' });

    stream.turns[0]!.fail('context_length_exceeded: maximum context length reached');
    await waitFor(() => stream.calls() === 2, 'the overflow compaction provider request');
    stream.turns[1]!.finish('Short overflow recovery summary.');
    await waitFor(() => continuation.mock.calls.length === 1, 'successful overflow continuation');

    expect(record.compactionCount).toBe(1);
    expect(record.lastCompactionSummary).toBe('Short overflow recovery summary.');
    expect(continuation).toHaveBeenCalledTimes(1);
    expect(internals.pendingQueuedMessages(record)).toBe(1);
    expect(internals.queuedByteCount(record)).toBe(bytesBefore);
    expect(record.agent?.hasQueuedMessages()).toBe(true);
    expect(internals.queuedReworkOrigins.get(queuedMessage)).toEqual({ taskId, revision });
    expect((await board.getTask({ taskId })).status).toBe('in_progress');
    expect(stream.calls()).toBe(2);
    continuation.mockRestore();
  }, 30_000);
});

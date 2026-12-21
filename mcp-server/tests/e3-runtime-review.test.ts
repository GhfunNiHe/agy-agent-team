import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

import { bindNativeMember, readBoardActivity } from '../src/activity.js';
import { recordReviewWithPolicy } from '../src/approval-actions.js';
import { createNodeJournalFs } from '../src/journal.js';
import { TaskBoard } from '../src/task-board.js';
import { buildUiSnapshot } from '../src/ui/snapshot.js';
import type { ToolContext } from '../src/tools/context.js';
import { registerUiControls } from '../src/tools/ui-controls.js';
import { MAX_OUTPUT_LENGTH, type TaskReviewVerdict } from '../src/types.js';
import { MAX_SUMMARY_LENGTH as WAKE_LIMIT, type WakeInput } from '../src/wake-queue.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime, type MemberSnapshot } from '../src/external/runtime.js';

const ROOTS: string[] = [];
const BOARDS: TaskBoard[] = [];
const RUNTIMES: ExternalRuntime[] = [];

afterEach(async () => {
  for (const runtime of RUNTIMES.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of BOARDS.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-review-'));
  ROOTS.push(root);
  return root;
}

function boardFor(root: string, boardId = 'default'): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId });
  BOARDS.push(board);
  return board;
}

function writeModels(root: string, protocol = 'openai-completions'): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: { agent: {
    protocol, baseUrl: protocol === 'anthropic-messages' ? 'http://127.0.0.1:19187' : 'https://api.example.test/v1',
    ...(protocol === 'anthropic-messages' ? { pricing: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } : {}),
    modelId: 'model-1', apiKey: 'test-val-123',
  } } }));
}

function runtimeFor(streamFn: StreamFn | undefined, wakes: WakeInput[] = []): ExternalRuntime {
  const isolated = tempRoot();
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
    wakeWriter: async event => { wakes.push(event); },
    env: { ...process.env },
    globalConfigPath: join(isolated, 'models.json'),
    streamFn,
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

/** Holds a provider turn open so the spawned reviewer cannot mutate the board mid-assertion. */
function heldStream(): { streamFn: StreamFn; calls: () => number } {
  let calls = 0;
  const streamFn: StreamFn = (_model, _context, options) => {
    calls += 1;
    const stream = createAssistantMessageEventStream();
    options?.signal?.addEventListener('abort', () => {
      stream.push({ type: 'error', reason: 'aborted', error: {
        ...assistantMessage(''), stopReason: 'aborted', errorMessage: 'aborted',
      } });
    }, { once: true });
    return stream;
  };
  return { streamFn, calls: () => calls };
}

async function claimed(board: TaskBoard, maxReviewRounds: number) {
  const draft = await board.createTask({
    subject: 'Review round boundary',
    description: 'Completed work awaiting its fresh-context review.',
    reviewModel: 'agent', maxReviewRounds, caller: 'lead',
  });
  const claimed = await board.updateTask({
    taskId: draft.id, expectedRevision: draft.revision, action: 'claim',
    caller: 'ext:worker', callerRole: 'member',
  });
  const completed = await board.updateTask({
    taskId: draft.id, expectedRevision: claimed.revision, action: 'complete',
    caller: 'ext:worker', callerRole: 'member', output: 'Delivered work.',
  });
  return { id: draft.id, completed };
}

const approval = 'APPROVED: checked';
const changes = 'CHANGES_REQUESTED (P1): cannot be approved until fixed';
const tail = '\n\tChanges_Requested ( p0/P1 ) : broken';
const longChanges = changes.padEnd(MAX_OUTPUT_LENGTH - 3, '改') + 'END';

function replyStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.end(message);
  return stream;
}

interface ReviewCase {
  label: string;
  text: string;
  verdict: TaskReviewVerdict;
  stored?: string;
  stop?: AssistantMessage['stopReason'];
  tool?: 'success' | 'failure' | 'truncated';
  legacyStop?: boolean;
}

const cases: ReviewCase[] = [
  ...[999, 1000, 1001, 2500, 16383, 16384, 16385].map((size): ReviewCase => ({
    label: `normal stop at ${size}`, text: approval.padEnd(size - 3, '查') + 'END',
    verdict: size > MAX_OUTPUT_LENGTH ? 'invalid' : 'approved',
  })),
  { label: 'mixed conflict', text: 'Approved: ok\nchanges_requested (p1): fix', verdict: 'invalid' },
  { label: 'reverse conflict', text: changes + '\r\n\u3000aPproVeD\t: ok', verdict: 'invalid' },
  { label: 'last allowed line', text: approval.padEnd(MAX_OUTPUT_LENGTH - tail.length, '查') + tail, verdict: 'invalid' },
  { label: 'conflict past limit', text: approval.padEnd(MAX_OUTPUT_LENGTH, '查') + tail, verdict: 'invalid' },
  { label: 'ordinary English', text: approval + '\nNo changes_requested: previously approved.', verdict: 'approved' },
  { label: 'complete change request', text: longChanges, verdict: 'changes_requested' },
  { label: 'trailing whitespace counts', text: approval.padEnd(MAX_OUTPUT_LENGTH + 1), verdict: 'invalid' },
  { label: 'redaction cannot shrink to fit', text: approval + ' sk-' + 'x'.repeat(MAX_OUTPUT_LENGTH), verdict: 'invalid' },
  { label: 'redaction cannot grow past limit', text: (approval + ' api_key=demo ').padEnd(MAX_OUTPUT_LENGTH, '文'), verdict: 'invalid' },
  { label: 'redaction cannot hide a conflict', text: approval + '\nAuthorization:\nCHANGES_REQUESTED: fix', verdict: 'invalid' },
  { label: 'redacted full evidence', text: approval.padEnd(1800, '文') + ' test-val-123 END',
    stored: approval.padEnd(1800, '文') + ' [redacted] END', verdict: 'approved' },
  ...(['length', 'error', 'aborted', 'deferred', 'toolUse'] as const).map((stop): ReviewCase => ({
    label: `unfinished ${stop}`, text: approval, stop, verdict: 'invalid',
  })),
  { label: 'tool failure followed by approval', tool: 'failure', text: approval, verdict: 'invalid' },
  { label: 'incomplete tool followed by approval', tool: 'truncated', text: approval, verdict: 'invalid' },
  { label: 'early rejection then approval', tool: 'success', text: approval, verdict: 'approved' },
  { label: 'legacy stop with a real tool then approval', tool: 'success', legacyStop: true, text: approval, verdict: 'approved' },
  { label: 'early approval then rejection', tool: 'success', text: changes, verdict: 'changes_requested' },
  { label: 'early approval then silence', tool: 'success', text: '', verdict: 'invalid' },
];

describe('U001/U002 automatic settlement on complete reviewer evidence', () => {
  it.each(cases)('$label', async ({ text, verdict, stop, tool, legacyStop, stored = text }) => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, { conversationId: '6f0c4d21-8b7e-4f39-a5c2-1d9e7b3a8c40', memberId: 'lead', role: 'lead' });
    const { id, completed } = await claimed(board, 1);
    const child = await board.createTask({ subject: 'Downstream', description: 'Wait for review.', blockedBy: [id] });
    const wakes: WakeInput[] = [];
    let calls = 0;
    let toolError: boolean | undefined;
    const runtime = runtimeFor((_model, context) => {
      if (++calls === 1 && tool) {
        const early = assistantMessage(text === approval ? changes : approval);
        early.stopReason = tool === 'truncated' ? 'length' : 'toolUse';
        if (legacyStop) early.stopReason = 'stop';
        early.content.push({ type: 'toolCall', id: 'inspect', name: 'team_task_get',
          arguments: { task_id: tool === 'failure' ? 'task-999' : id } });
        return replyStream(early);
      }
      const last = context.messages.at(-1);
      if (last?.role === 'toolResult') toolError = last.isError;
      return replyStream({ ...assistantMessage(text), stopReason: stop ?? 'stop' });
    }, wakes);
    expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [id], pending_reviews: [] });
    const result = await runtime.wait(board, { mode: 'all' });
    expect(result.reason).toBe('ready');
    const [reviewer] = result.members;
    expect(reviewer?.usage.total_tokens).toBe(tool ? 30 : 15);
    expect(reviewer?.last_summary?.length ?? 0).toBeLessThanOrEqual(1000);
    if (verdict !== 'invalid') expect(reviewer?.last_summary).toHaveLength(Math.min(1000, stored.length));
    expect(calls).toBe(tool ? 2 : 1);
    if (tool) expect(toolError).toBe(tool !== 'success');
    await expect.poll(async () => (await board.getTask({ taskId: id })).review_status).not.toBe('in_review');
    await runtime.close();
    await board.close();

    const restart = boardFor(root);
    const detail = await restart.getTask({ taskId: id, includeReviewText: true });
    const accepted = verdict === 'approved';
    expect(detail).toMatchObject({ revision: completed.revision + 1, output: 'Delivered work.', accepted,
      review_verdict: verdict, review_attempts: 1, review_history: [{ round: 1, verdict, model: 'agent' }] });
    expect(detail.review_history?.[0]?.text).toBe(detail.review_output);
    expect((await restart.getTask({ taskId: id })).review_history?.[0]).not.toHaveProperty('text');
    if (verdict !== 'invalid') expect(detail.review_output).toBe(stored);
    else expect(detail.status_reason).toBe('review_invalid_verdict');
    expect(wakes.map(w => w.kind)).toEqual([accepted ? 'completed' : 'error']);
    expect(wakes[0]!.summary.length).toBeLessThanOrEqual(WAKE_LIMIT);
    const dir = join(board.stateDir, board.boardId, 'external');
    const log = readdirSync(dir).find(file => file.endsWith('.jsonl'))!;
    const end = readFileSync(join(dir, log), 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(row => row.event === 'run_end');
    expect(end.stop_reason).toBe(stop ?? 'stop');
    expect(end.summary?.length ?? 0).toBeLessThanOrEqual(500);
    const claim = restart.updateTask({ taskId: child.id, expectedRevision: child.revision, action: 'claim', caller: 'ext:next' });
    if (accepted) {
      await expect(claim).resolves.toMatchObject({ status: 'in_progress' });
      expect(detail.review_accepted_revision).toBe(detail.revision);
      expect(detail.review_evidence_digest).toMatch(/^[a-f0-9]{16}$/u);
    } else {
      await expect(claim).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED', details: { unfinished_dependencies: [id] } });
      expect(detail.review_accepted_revision).toBeUndefined();
      expect(detail.review_evidence_digest).toBeUndefined();
    }
  });

  it.each([
    ['follow_up', 'length'], ['steering', 'length'],
    ['follow_up', 'deferred'], ['follow_up', 'toolUse'],
    ['steering', 'stop'], // The provider explicitly reports a failure despite stop.
  ] as const)('keeps an interrupted review invalid across %s after %s', async (deliveryMode, stopReason) => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id } = await claimed(board, 1);
    const child = await board.createTask({ subject: 'Next', description: 'Needs approval.', blockedBy: [id] });
    const first = createAssistantMessageEventStream();
    let calls = 0;
    const runtime = runtimeFor(() => ++calls === 1 ? first : replyStream(assistantMessage(approval)));
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([id]);
    const queued = await runtime.message(board, { memberId: 'ext:rev-task1-r1-v3', message: 'Continue checking.', deliveryMode });
    expect(queued.delivery).toBe(`queued_${deliveryMode}`);
    first.end({ ...assistantMessage(changes), stopReason, ...(stopReason === 'stop' ? { errorMessage: 'inspection failed' } : {}) });
    await expect.poll(async () => (await board.getTask({ taskId: id })).review_status).not.toBe('in_review');
    expect(calls).toBe(2);
    await runtime.close();
    await board.close();
    const restarted = boardFor(root);
    expect(await restarted.getTask({ taskId: id })).toMatchObject({ accepted: false, status: 'blocked',
      review_verdict: 'invalid', status_reason: 'review_invalid_verdict', review_attempts: 1 });
    await expect(restarted.updateTask({ taskId: child.id, expectedRevision: child.revision, action: 'claim', caller: 'ext:next' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED', details: { unfinished_dependencies: [id] } });
  });

  it('rejects a legacy status summary without a completed reviewer reply', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id, completed } = await claimed(board, 1);
    const runtime = runtimeFor(() => replyStream(assistantMessage(approval)));
    // Reproduce a summary-only record: this member never ran as the task reviewer.
    const { member_id } = await runtime.spawn(board, { name: 'legacy', modelAlias: 'agent',
      rolePrompt: 'Reader', initialMessage: 'Read.', readOnly: true, autoClaim: false });
    expect((await runtime.wait(board)).members[0]?.last_summary).toBe(approval);
    const internal = runtime as unknown as {
      boardState(b: TaskBoard): { members: Map<string, Record<string, unknown>> };
      finalizeAutomatedReview(record: Record<string, unknown>): Promise<void>;
    };
    const record = internal.boardState(board).members.get(member_id)!;
    record.reviewTaskId = id;
    record.reviewTaskRevision = completed.revision;
    await internal.finalizeAutomatedReview(record);
    expect(await board.getTask({ taskId: id })).toMatchObject({ accepted: false, review_verdict: 'invalid',
      status: 'blocked', status_reason: 'review_invalid_verdict' });
  });

  it('persists the full final change request when the rework budget is exhausted', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id, completed } = await claimed(board, 1);
    const rework = await board.recordReviewOutcome({ taskId: id, expectedRevision: completed.revision,
      reviewStatus: 'changes_requested', reviewRounds: 1, reopen: true, reworkOwner: 'ext:worker', reviewOutput: changes });
    await board.updateTask({ taskId: id, expectedRevision: rework!.revision, action: 'complete', caller: 'ext:worker', output: 'Fix' });
    const runtime = runtimeFor(() => replyStream(assistantMessage(longChanges)));
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([id]);
    await expect.poll(async () => (await board.getTask({ taskId: id })).status).toBe('blocked');
    await runtime.close();
    await board.close();
    const detail = await boardFor(root).getTask({ taskId: id, includeReviewText: true });
    expect(detail).toMatchObject({ review_verdict: 'changes_requested', status_reason: 'review_max_rounds_exceeded',
      review_attempts: 2, accepted: false, output: 'Fix' });
    expect(detail.review_output).toBe(longChanges);
    expect(detail.review_history?.map(row => row.text)).toEqual([changes, longChanges]);
  });

  it('discards a late approval even after another submission re-enters review', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id, completed } = await claimed(board, 1);
    const stream = createAssistantMessageEventStream();
    const runtime = runtimeFor(() => stream);
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([id]);
    const pending = await board.updateTask({ taskId: id, expectedRevision: completed.revision, action: 'reopen', caller: 'lead', callerRole: 'lead' });
    const author = await board.updateTask({ taskId: id, expectedRevision: pending.revision, action: 'claim', caller: 'ext:worker' });
    const next = await board.updateTask({ taskId: id, expectedRevision: author.revision, action: 'complete', caller: 'ext:worker', output: 'New work' });
    stream.end(assistantMessage(approval));
    await expect.poll(async () => (await runtime.wait(board, { memberIds: ['ext:rev-task1-r1-v3'] })).members[0]?.status).toBe('killed');
    await runtime.close();
    await board.close();
    const fresh = await boardFor(root).getTask({ taskId: id, includeReviewText: true });
    expect(fresh).toMatchObject({ revision: next.revision, output: 'New work', accepted: false, review_status: 'in_review' });
    expect(fresh.review_history).toBeUndefined();
    expect(fresh.review_accepted_revision).toBeUndefined();
  });

  it('hands the author a bounded rework message without clipping the stored rationale', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const runtime = runtimeFor(() => replyStream(assistantMessage(longChanges)));
    let prompt = '';
    await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Start.',
      workspaceMode: 'inherit', autoClaim: false, streamFn: (_model, context) => {
        prompt = JSON.stringify(context.messages.at(-1));
        return replyStream(assistantMessage('Ready.'));
      } });
    expect((await runtime.wait(board)).reason).toBe('ready');
    const { id } = await claimed(board, 1);
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([id]);
    await expect.poll(async () => (await runtime.wait(board, { memberIds: ['ext:rev-task1-r1-v3'] })).members[0]?.status).toBe('killed');
    expect(prompt).toContain('team_task_get');
    expect(prompt).toContain('review_output');
    const task = await board.getTask({ taskId: id, includeReviewText: true });
    expect(task).toMatchObject({ status: 'in_progress', owner: 'ext:worker', review_output: longChanges, accepted: false });
    expect(task.review_history?.[0]?.text).toBe(longChanges);
  });
});

describe('P1-1 resubmission after automated review exhaustion', () => {
  const resubmittedOutput = 'New delivery after manual changes.';

  async function setup() {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, { conversationId: randomUUID(), memberId: 'lead', role: 'lead' });
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(() => replyStream(assistantMessage(changes)), wakes);
    return { root, board, runtime, errors: () => wakes.filter(w => w.kind === 'error') };
  }

  async function workerGate(runtime: ExternalRuntime, board: TaskBoard) {
    await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Start.',
      workspaceMode: 'inherit', autoClaim: false, streamFn: () => replyStream(assistantMessage('Ready.')) });
    expect((await runtime.wait(board, { memberIds: ['ext:worker'] })).reason).toBe('ready');
    const internal = runtime as unknown as {
      boardState(b: TaskBoard): { members: Map<string, unknown> };
      review: { triggerAutomatedReviewIfConfigured(worker: unknown, id: string, revision: number): Promise<string> };
    };
    const worker = internal.boardState(board).members.get('ext:worker');
    return (task: { id: string; revision: number }) =>
      internal.review.triggerAutomatedReviewIfConfigured(worker, task.id, task.revision);
  }

  function manualVerdict(board: TaskBoard, task: { id: string; revision: number }, reviewVerdict: 'approved' | 'changes_requested') {
    return recordReviewWithPolicy(board, { taskId: task.id, expectedRevision: task.revision, reviewVerdict },
      { source: 'ui' }, { env: {}, home: board.workspaceRoot });
  }

  async function resubmit(board: TaskBoard, held: { id: string; revision: number }, round: number) {
    const pending = await manualVerdict(board, held, 'changes_requested');
    expect(pending).toMatchObject({ status: 'pending', owner: null, review_rounds: round });
    const author = { taskId: pending.id, caller: 'ext:worker', callerRole: 'member' as const };
    const work = await board.updateTask({ ...author, expectedRevision: pending.revision, action: 'claim' });
    const completed = await board.updateTask({ ...author, expectedRevision: work.revision, action: 'complete', output: resubmittedOutput });
    if (!('status' in completed)) throw new Error('Expected a completed task');
    expect(completed).toMatchObject({ status: 'completed', review_status: 'in_review', review_rounds: round, output: resubmittedOutput });
    return completed;
  }

  async function seedResubmission(board: TaskBoard, round: number) {
    const { id, completed } = await claimed(board, 1);
    const held = await board.recordReviewOutcome({ taskId: id, expectedRevision: completed.revision,
      reviewStatus: 'changes_requested', reviewRounds: round - 1, reviewOutput: changes,
      blockReason: 'review_max_rounds_exceeded', manualReviewRequired: true });
    return resubmit(board, held!, round);
  }

  it('lets the Lead approve the new delivery after automated exhaustion and a manual change request', async () => {
    const { board, runtime, errors } = await setup();
    const trigger = await workerGate(runtime, board);
    const { id, completed } = await claimed(board, 1);
    const rework = await board.recordReviewOutcome({ taskId: id, expectedRevision: completed.revision,
      reviewStatus: 'changes_requested', reviewRounds: 1, reopen: true, reworkOwner: 'ext:worker', reviewOutput: changes });
    await board.updateTask({ taskId: id, expectedRevision: rework!.revision, action: 'complete', caller: 'ext:worker', output: 'First fix.' });
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([id]);
    await expect.poll(() => errors().length).toBe(1);
    const initial = await board.getTask({ taskId: id });
    expect(initial).toMatchObject({ status: 'blocked', status_reason: 'review_max_rounds_exceeded',
      review_eligibility: 'manual_required', review_rounds: 2 });

    const delivered = await resubmit(board, initial, 3);
    expect(await trigger(delivered)).toBe('deferred');
    const held = await board.getTask({ taskId: id });
    expect(held).toMatchObject({ status: 'blocked', status_reason: 'review_max_rounds_exceeded',
      review_eligibility: 'manual_required', review_rounds: 3, accepted: false, output: resubmittedOutput });
    expect(held.review_history).toEqual(delivered.review_history);
    expect(held.review_attempts).toBe(delivered.review_attempts);
    expect(errors().slice(1)).toMatchObject([{ summary: expect.stringContaining('review this submission manually') }]);
    await expect(manualVerdict(board, held, 'approved')).resolves.toMatchObject({
      status: 'completed', accepted: true, review_rounds: 4, output: resubmittedOutput });
  });

  it('recovers an exhausted in-review submission without redispatching or waking twice', async () => {
    const { board, runtime, errors } = await setup();
    const delivered = await seedResubmission(board, 3);
    const taskId = delivered.id;
    expect(await runtime.recoverReviewTasks(board, 'observe')).toEqual({ redispatched: [], pending_reviews: [taskId] });
    expect(await board.getTask({ taskId })).toMatchObject({ revision: delivered.revision, status: 'completed', review_status: 'in_review' });
    expect(errors()).toEqual([]);

    expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: [taskId] });
    const held = await board.getTask({ taskId, includeReviewText: true });
    expect(held).toMatchObject({ revision: delivered.revision + 1, status: 'blocked',
      status_reason: 'review_max_rounds_exceeded', review_eligibility: 'manual_required', review_rounds: 3,
      output: resubmittedOutput, review_output: expect.stringContaining('review this submission manually') });
    expect(held.review_history?.at(-1)?.round).toBe(3);
    expect(held.review_attempts).toBe(delivered.review_attempts);
    expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: [] });
    expect(errors()).toMatchObject([{ summary: expect.stringContaining(held.review_output!) }]);
  });

  it.each([9, 10])('preserves the manual round cap when re-completing after round %i', async round => {
    const { board, runtime, errors } = await setup();
    const trigger = await workerGate(runtime, board);
    const delivered = await seedResubmission(board, round);
    expect(await trigger(delivered)).toBe('deferred');
    const held = await board.getTask({ taskId: delivered.id });
    expect(held).toMatchObject({ status: 'blocked', status_reason: 'review_max_rounds_exceeded',
      review_eligibility: round === 9 ? 'manual_required' : 'not_required', review_rounds: round,
      accepted: false, output: resubmittedOutput });
    expect(held.review_history?.at(-1)?.round).toBe(round);
    if (round === 9) {
      expect(errors()).toMatchObject([{ summary: expect.stringContaining('review this submission manually') }]);
      await expect(manualVerdict(board, held, 'approved')).resolves.toMatchObject({ accepted: true, review_rounds: 10 });
    } else {
      expect(errors()).toMatchObject([{ summary: expect.stringMatching(/10-round review limit.*action=reopen/u) }]);
      await expect(manualVerdict(board, held, 'approved')).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' });
      await expect(board.updateTask({ taskId: held.id, expectedRevision: held.revision, action: 'reopen',
        caller: 'lead', callerRole: 'lead' })).resolves.toMatchObject({ status: 'pending', review_rounds: 0 });
    }
  });

  it('rejects disabling history on a fresh in-review submission with rounds still available', async () => {
    const board = boardFor(tempRoot());
    const { id: taskId } = await claimed(board, 1);
    const before = await board.getTask({ taskId, includeReviewText: true });
    expect(before).toMatchObject({ status: 'completed', review_status: 'in_review', max_review_rounds: 1 });
    expect(before.review_rounds ?? 0).toBe(0);
    const journalPath = join(board.stateDir, board.boardId, 'journal.jsonl');
    const journalBefore = readFileSync(journalPath, 'utf8');
    await expect(board.recordReviewOutcome({ taskId, expectedRevision: before.revision,
      reviewStatus: 'changes_requested', blockReason: 'review_max_rounds_exceeded', manualReviewRequired: true,
      appendHistory: false })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', details: { field: 'append_history' } });
    expect(await board.getTask({ taskId, includeReviewText: true })).toEqual(before);
    expect(readFileSync(journalPath, 'utf8')).toBe(journalBefore);
  });

  it.each([
    { manualReviewRequired: false },
    { blockReason: 'review_interrupted' },
    { reviewStatus: 'passed' },
    { reviewRounds: 10 },
    { reviewVerdict: 'invalid' },
    { reviewVerdict: 'approved' },
  ] as const)('rejects an invalid history-free manual hold: %o', async override => {
    const board = boardFor(tempRoot());
    const { id: taskId } = await seedResubmission(board, 3);
    const before = await board.getTask({ taskId, includeReviewText: true });
    const journalPath = join(board.stateDir, board.boardId, 'journal.jsonl');
    const journalBefore = readFileSync(journalPath, 'utf8');
    await expect(board.recordReviewOutcome({ taskId, expectedRevision: before.revision,
      reviewStatus: 'changes_requested', blockReason: 'review_max_rounds_exceeded', manualReviewRequired: true,
      appendHistory: false, ...override })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', details: { field: 'append_history' } });
    expect(await board.getTask({ taskId, includeReviewText: true })).toEqual(before);
    expect(readFileSync(journalPath, 'utf8')).toBe(journalBefore);
  });

  it.each([['submit', 'stale'], ['recover', 'stale'], ['submit', 'null'], ['recover', 'null']] as const)(
    'does not wake the Lead when the %s hold is %s', async (path, result) => {
      const { root, board, runtime, errors } = await setup();
      const trigger = path === 'submit' ? await workerGate(runtime, board) : undefined;
      const delivered = await seedResubmission(board, 3);
      const taskId = delivered.id;
      const save = board.recordReviewOutcome.bind(board);
      const write = vi.spyOn(board, 'recordReviewOutcome').mockImplementationOnce(async input => {
        if (result === 'null') return null;
        const peer = boardFor(root);
        await peer.updateTask({ taskId, expectedRevision: delivered.revision, action: 'reopen', caller: 'lead', callerRole: 'lead' });
        return save(input); // Real stale-revision failure after the peer won the race.
      });
      if (trigger) expect(await trigger(delivered)).toBe('deferred');
      else expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: result === 'null' ? [taskId] : [] });
      expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId, expectedRevision: delivered.revision,
        reviewRounds: 3, manualReviewRequired: true, appendHistory: false }));
      expect(await board.getTask({ taskId })).toMatchObject(result === 'stale'
        ? { status: 'pending', revision: delivered.revision + 1 }
        : { status: 'completed', revision: delivered.revision, review_status: 'in_review' });
      expect(errors()).toEqual([]);
    });
});

function anthropicSse(reason: string, text: string, tool?: { name: string; id: string; args: object }) {
  const events = [
    { type: 'message_start', message: { id: 'msg1', type: 'message', role: 'assistant', model: 'model-1',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: tool
      ? { type: 'tool_use', id: tool.id, name: tool.name, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1000 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

async function reviewBoard(root: string, boardId: string) {
  const board = boardFor(root, boardId);
  await bindNativeMember(board, { conversationId: randomUUID(), memberId: 'lead', role: 'lead' });
  const draft = await board.createTask({ subject: 'Candidate', description: 'Review.', writeScopes: ['src.txt'],
    reviewModel: 'agent', maxReviewRounds: 1 });
  const taskId = draft.id;
  const child = await board.createTask({ subject: 'Consumer', description: 'Wait.', blockedBy: [taskId] });
  const author = { caller: 'ext:worker', callerRole: 'member' as const, taskId };
  const claim = await board.updateTask({ ...author, action: 'claim', expectedRevision: draft.revision });
  const submit = { action: 'complete', task_id: taskId, expected_revision: claim.revision, output: 'Delivered.' };
  return { board, taskId, child, author, submit };
}

// Only the live lease mapping is synthetic. Exercise both real gates after replay.
async function gates(board: TaskBoard, taskId: string, child: { id: string; revision: number }, tree: string) {
  const context = {
    assertActive: () => undefined, boardFor: async () => board, verifyRedactorFor: async () => (s: string) => s,
    currentRuntime: Promise.resolve({ getWorktreePath: () => tree, status: async () => ({ created_at: 1000 }) }),
  } as unknown as ToolContext;
  const controls = registerUiControls(context, () => board);
  const check = await controls.handleRuntimeControlTool('team_ui_worktree_check', { workspace_root: board.workspaceRoot,
    board_id: board.boardId, task_id: taskId, member_id: 'ext:worker', strategy: 'squash' }, new AbortController().signal)
    .catch(error => ({ error: error.code }));
  const claim = await board.updateTask({ taskId: child.id, expectedRevision: child.revision, action: 'claim',
    caller: 'ext:next', callerRole: 'member' }).then(t => 'status' in t ? t.status : 'deleted', error => error.code);
  return { check, claim };
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe('A3 P2-01 task review notices outlive their reviewer', () => {
  it.each(['normal', 'kill', 'close', 'stale', 'rejected', 'rework'] as const)(
    'settles a held recordReviewOutcome with the right Lead notice: %s', async mode => {
      const root = tempRoot();
      writeModels(root);
      const board = boardFor(root);
      const conversationId = randomUUID();
      await bindNativeMember(board, { conversationId, memberId: 'lead', role: 'lead' });
      const wakes: WakeInput[] = [];
      const runtime = runtimeFor(() => replyStream(assistantMessage(mode === 'rework' ? changes : approval)), wakes);
      let workerTurns = 0;
      if (mode === 'rework') {
        // Keep the original author reachable until the atomic handoff is attempted.
        await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Start.',
          workspaceMode: 'inherit', autoClaim: false, streamFn: () => {
            workerTurns++;
            return replyStream(assistantMessage('Ready.'));
          } });
        expect((await runtime.wait(board, { memberIds: ['ext:worker'] })).reason).toBe('ready');
      }
      const { id: taskId, completed } = await claimed(board, 1);
      const reviewerId = `ext:rev-${taskId.replace(/-/g, '')}-r1-v${completed.revision}`;
      const reviewNotices = () => mode !== 'rework' ? wakes : wakes.filter(wake => wake.memberId === reviewerId ||
        (wake.kind === 'error' && wake.summary.includes(taskId)));
      const hold = barrier();
      const save = board.recordReviewOutcome.bind(board);
      const write = vi.spyOn(board, 'recordReviewOutcome').mockImplementation(async input => {
        await hold.wait;
        // Model the no-write rejection and the atomic handoff's owner CAS refusal.
        if (mode === 'rejected' || mode === 'rework') return null;
        return save(input);
      });
      const retire = vi.spyOn(runtime as unknown as { retireReviewer(record: unknown): Promise<void> }, 'retireReviewer');
      let doneRevision = completed.revision;
      let closing: Promise<void> | undefined;
      try {
        expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([taskId]);
        await expect.poll(() => write.mock.calls.length).toBe(1);
        expect(await board.getTask({ taskId })).toMatchObject({ revision: completed.revision, accepted: false, review_status: 'in_review' });
        expect(reviewNotices()).toEqual([]);
        if (mode === 'stale') {
          // Advance the actual board revision after the reviewer has entered the write.
          const pending = await board.updateTask({ taskId, expectedRevision: completed.revision,
            action: 'reopen', caller: 'lead', callerRole: 'lead' });
          const author = await board.updateTask({ taskId, expectedRevision: pending.revision,
            action: 'claim', caller: 'ext:worker' });
          const newer = await board.updateTask({ taskId, expectedRevision: author.revision,
            action: 'complete', caller: 'ext:worker', output: 'Newer work.' });
          doneRevision = newer.revision;
        }
        if (mode === 'close') {
          // close() starts termination synchronously. Do not require it to finish before the write.
          closing = runtime.close();
        } else if (mode !== 'normal') {
          expect((await runtime.kill(board, reviewerId)).status).toBe('killed');
        }
      } finally {
        hold.release();
        await closing;
      }
      // This path has already awaited its wake write before reaching retirement.
      await expect.poll(() => retire.mock.calls.length).toBe(1);
      await retire.mock.results[0]!.value;
      await runtime.close();
      const accepted = mode === 'normal' || mode === 'kill' || mode === 'close';
      expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId, expectedRevision: completed.revision,
        ...(mode === 'rework' ? { reopen: true, reworkOwner: 'ext:worker', reviewVerdict: 'changes_requested' }
          : { reviewVerdict: 'approved' }),
      }));
      const saved = await board.getTask({ taskId, includeReviewText: true });
      expect(saved).toMatchObject({ status: 'completed', accepted, revision: doneRevision + Number(accepted),
        review_status: accepted ? 'passed' : 'in_review', output: mode === 'stale' ? 'Newer work.' : 'Delivered work.' });
      if (accepted) {
        expect(saved).toMatchObject({ review_verdict: 'approved', review_output: approval });
        expect(reviewNotices()).toMatchObject([{ conversationId, memberId: reviewerId, kind: 'completed',
          summary: expect.stringContaining(`Review approved ${taskId}`) }]);
      } else {
        expect(saved.review_history).toBeUndefined();
        if (mode === 'rework') {
          expect(workerTurns).toBe(1);
          expect(reviewNotices()).toMatchObject([{ conversationId, memberId: reviewerId, kind: 'error',
            summary: expect.stringMatching(/Rework of task-1 could not be handed to ext:worker; Lead must/) }]);
        } else expect(reviewNotices()).toEqual([]);
      }
    });

  it('still suppresses an ordinary turn completion wake when its member is killed', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    await bindNativeMember(board, { conversationId: randomUUID(), memberId: 'lead', role: 'lead' });
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(() => replyStream(assistantMessage('Ordinary work finished.')), wakes);
    const hold = barrier();
    const read = board.readMemberWork.bind(board);
    const pending = vi.spyOn(board, 'readMemberWork').mockImplementation(async memberId => {
      await hold.wait;
      return read(memberId);
    });
    const queue = vi.spyOn(runtime as unknown as { queueWake(record: { memberId: string }, kind: WakeInput['kind'],
      text: string): Promise<void> }, 'queueWake');
    try {
      await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Start.',
        workspaceMode: 'inherit', autoClaim: false });
      await expect.poll(() => pending.mock.calls.length).toBe(1);
      expect(pending).toHaveBeenCalledExactlyOnceWith('ext:worker');
      expect((await runtime.kill(board, 'ext:worker')).status).toBe('killed');
    } finally {
      hold.release();
    }
    await expect.poll(() => queue.mock.calls.length).toBe(1);
    expect(queue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ memberId: 'ext:worker' }),
      'completed', 'Ordinary work finished.');
    await queue.mock.results[0]!.value;
    expect(wakes).toEqual([]);
  });
});

describe('1C real anthropic-messages review', () => {
  // Share only the immutable Git fixture. Each case has its own board and runtime.
  let root: string;
  let tree: string;
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'review-sse-'));
    root = join(dir, 'main');
    tree = join(dir, 'change');
    mkdirSync(root);
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=', ...args], { cwd });
    git(root, 'init', '-b', 'main');
    writeFileSync(join(root, '.gitignore'), '.agent-team/\n');
    writeFileSync(join(root, 'src.txt'), 'base\n');
    git(root, 'add', '.gitignore', 'src.txt');
    git(root, 'commit', '-m', 'base');
    git(root, 'worktree', 'add', '--detach', tree, 'HEAD');
    writeFileSync(join(tree, 'src.txt'), 'changed\n');
    git(tree, 'commit', '-am', 'change');
    writeModels(root, 'anthropic-messages');
    return () => rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['recover', 'pause_turn', 2500, 'direct'], ['submit', 'pause_turn', 32, 'direct'],
    ['recover', 'pause_turn', 32, 'direct'], ['submit', 'pause_turn', 2500, 'direct'],
    ['recover', 'pause_turn', 2500, 'follow_up'], ['submit', 'pause_turn', 2500, 'steering'],
    ['recover', 'max_tokens', 2500, 'direct'], ['submit', 'max_tokens', 2500, 'direct'],
    ['recover', 'end_turn', 2500, 'direct'], ['submit', 'end_turn', 2500, 'direct'],
  ] as const)('%s %s %i %s', async (path, reason, size, mode) => {
    const boardId = `${path}-${reason}-${size}-${mode}`;
    const { board, taskId, child, author, submit } = await reviewBoard(root, boardId);
    const text = approval.padEnd(size, '核');
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(undefined, wakes);
    let reviews = 0;
    let submitted = false;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (String(init.body).includes('independent Fresh-Context Reviewer')) {
        const first = ++reviews === 1;
        if (first && mode !== 'direct') await hold;
        return anthropicSse(first ? reason : 'end_turn', text);
      }
      if (submitted) return anthropicSse('end_turn', 'Submitted.');
      submitted = true;
      return anthropicSse('tool_use', '', { name: 'team_task_update', id: 'submit01', args: submit });
    });
    if (path === 'recover') {
      await board.updateTask({ ...author, action: 'complete', expectedRevision: submit.expected_revision, output: submit.output });
      expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([taskId]);
    } else {
      await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Submit.',
        autoClaim: false, workspaceMode: 'inherit' });
    }
    if (mode !== 'direct') {
      try {
        await expect.poll(() => reviews).toBe(1);
        const queued = await runtime.message(board, { memberId: 'ext:rev-task1-r1-v3', message: 'Check.', deliveryMode: mode });
        expect(queued.delivery).toBe(`queued_${mode}`);
      } finally { release(); }
    }
    await expect.poll(() => wakes.some(w => w.memberId.startsWith('ext:rev-'))).toBe(true);
    await runtime.close();
    await board.close();
    const restart = boardFor(root, boardId);
    const task = await restart.getTask({ taskId, includeReviewText: true });
    const { check, claim } = await gates(restart, taskId, child, tree);
    const accepted = reason === 'end_turn';
    expect(reviews).toBe(mode === 'direct' ? 1 : 2);
    expect(submitted).toBe(path === 'submit');
    expect({ accepted: task.accepted, verdict: task.review_verdict, claim, check,
      completed: wakes.some(w => w.kind === 'completed') }).toMatchObject({ accepted, completed: accepted,
      verdict: accepted ? 'approved' : 'invalid', claim: accepted ? 'in_progress' : 'TEAM_TASK_BLOCKED',
      check: accepted ? { can_merge: true, confirmation_id: expect.any(String) } : { error: 'TEAM_CONFLICT' } });
    expect(task).toMatchObject({ revision: 4, output: submit.output, review_attempts: 1 });
    if (accepted) {
      expect(task.review_accepted_revision).toBe(task.revision);
      expect(task.review_history?.[0]?.text).toBe(text);
    } else {
      expect(check).not.toHaveProperty('confirmation_id');
      expect(task.review_accepted_revision).toBeUndefined();
      expect(task.status_reason).toBe('review_invalid_verdict');
      expect(wakes.some(w => w.kind === 'error')).toBe(true);
    }
  });

  it.each([[2500, false], [16384, false], [16384, true]] as const)(
    'isolated author receives %i units or escalates when over budget: %s', async (size, limited) => {
      const { board, taskId, submit } = await reviewBoard(root, `handoff-${size}-${limited}`);
      const marker = '唯一中段🛠️-739';
      const feedback = (changes.padEnd(size / 2, '改') + marker).padEnd(size - 3, '查') + 'END';
      const wakes: WakeInput[] = [];
      const runtime = runtimeFor(undefined, wakes);
      let submitted = false;
      let notice = '';
      let authorRequest = '';
      let lookup = false;
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const body = String(init.body);
        if (body.includes('independent Fresh-Context Reviewer')) return anthropicSse('end_turn', feedback);
        if (!submitted) {
          submitted = true;
          return anthropicSse('tool_use', '', { name: 'team_task_update', id: 'submit01', args: submit });
        }
        const last = JSON.parse(body).messages.at(-1).content;
        if (JSON.stringify(last).includes('[Review rework ')) {
          notice = typeof last === 'string' ? last : last[0].text;
          if (!body.includes(marker) && notice.includes('team_task_get')) {
            lookup = true;
            return anthropicSse('tool_use', '', { name: 'team_task_get', id: 'lookup01', args: { task_id: taskId } });
          }
          authorRequest = body;
        } else if (lookup && JSON.stringify(last).includes('lookup01')) authorRequest = body;
        return anthropicSse('end_turn', 'Acknowledged.');
      });
      const worker = await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author',
        initialMessage: 'Submit.', workspaceMode: 'worktree', autoClaim: false, ...(limited ? { maxTotalTokens: 3000 } : {}) });
      expect(worker.workspace_path).not.toBe(root);
      await expect.poll(() => !!authorRequest || wakes.some(w => w.kind === 'error')).toBe(true);
      const task = await board.getTask({ taskId, includeReviewText: true });
      expect(task).toMatchObject({ owner: 'ext:worker', review_output: feedback, accepted: false,
        review_verdict: 'changes_requested', review_history: [{ text: feedback }] });
      expect(wakes.every(w => w.summary.length <= WAKE_LIMIT && !w.summary.includes(marker))).toBe(true);
      if (limited) {
        expect(task).toMatchObject({ status: 'interrupted', status_reason: 'review_interrupted' });
        expect(notice).toBe('');
        expect(wakes.some(w => w.kind === 'error' && w.summary.includes('Lead'))).toBe(true);
      } else {
        expect(task.status).toBe('in_progress');
        expect(notice.length).toBeLessThanOrEqual(1200);
        expect(notice).not.toContain(marker);
        expect({ middle: authorRequest.includes(marker), full: authorRequest.includes(feedback),
          outside: authorRequest.includes('outside this isolated worktree') }).toEqual({ middle: true, full: true, outside: false });
        expect(notice).toContain(`${taskId}@${task.revision}`);
      }
    });

  const deliveryModes = ['busy', 'tokens', 'cost', 'reassign', 'failed', 'idle-error', 'disconnect', 'broken-stream'] as const;
  it.each(deliveryModes)('long handoff at dispatch: %s', async mode => {
    const workspace = tempRoot();
    writeModels(workspace, 'anthropic-messages');
    const { board, taskId, submit } = await reviewBoard(workspace, 'delivery');
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(undefined, wakes);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let submitted = false;
    let replies = 0;
    const requests: string[] = [];
    let later = '';
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      if (body.includes('Unrelated new request')) {
        later = body;
        return anthropicSse('end_turn', 'Ready.');
      }
      if (body.includes('independent Fresh-Context Reviewer')) {
        if (mode === 'idle-error') await hold;
        return anthropicSse('end_turn', longChanges);
      }
      if (!submitted) {
        submitted = true;
        return anthropicSse('tool_use', '', { name: 'team_task_update', id: 'submit01', args: submit });
      }
      if (++replies === 1) {
        if (mode !== 'idle-error') await hold;
      } else {
        requests.push(body);
        if (mode === 'disconnect') throw new TypeError('synthetic connection failure');
        if (mode === 'broken-stream') return new Response(new ReadableStream({
          pull(controller) { controller.error(new Error('synthetic stream interruption')); },
        }), { headers: { 'content-type': 'text/event-stream' } });
        if (mode === 'failed' || mode === 'idle-error') return anthropicSse('refusal', 'Cannot process.');
      }
      return anthropicSse('end_turn', 'Ready.');
    });
    await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Submit.',
      autoClaim: false, workspaceMode: 'inherit', ...(mode === 'tokens' ? { maxTotalTokens: 5000 } : {}),
      ...(mode === 'cost' ? { maxCostUsd: 0.005 } : {}) });
    try {
      await expect.poll(() => replies).toBe(1);
      if (mode === 'idle-error') {
        await runtime.wait(board, { memberIds: ['ext:worker'] });
      } else {
        await expect.poll(async () => (await runtime.status(board, 'ext:rev-task1-r1-v3') as { status: string }).status).toBe('killed');
        if (mode === 'reassign') {
          await board.updateTask({ taskId, action: 'reassign', owner: 'ext:other', expectedRevision: 4, caller: 'lead', callerRole: 'lead' });
        }
      }
    } finally { release(); }
    await expect.poll(() => requests.length > 0 || wakes.some(w => w.kind === 'error')).toBe(true);
    const sent = mode === 'busy' || mode === 'failed' || mode === 'idle-error' || mode === 'disconnect' || mode === 'broken-stream';
    expect(requests.map(r => r.includes(longChanges))).toEqual(sent ? [true] : []);
    if (sent) expect(requests[0]).toContain('Please fix and re-complete');
    if (mode !== 'busy') await expect.poll(() => wakes.some(w => w.kind === 'error' && w.summary.includes('Lead'))).toBe(true);
    const task = await board.getTask({ taskId, includeReviewText: true });
    expect(task).toMatchObject({ accepted: false, review_history: [{ text: longChanges }] });
    if (mode === 'reassign') expect(task).toMatchObject({ status: 'in_progress', owner: 'ext:other', revision: 5 });
    else if (mode === 'busy') expect(task).toMatchObject({ status: 'in_progress', owner: 'ext:worker', revision: 4 });
    else expect(task).toMatchObject({ status: 'interrupted', status_reason: 'review_interrupted' });
    if (mode !== 'busy') {
      expect(wakes.filter(w => w.kind === 'error' && w.summary.includes('Pending review rework'))).toHaveLength(1);
      await runtime.message(board, { memberId: 'ext:worker', message: 'Unrelated new request' });
      await expect.poll(() => later.length).toBeGreaterThan(0);
      expect(later.includes(longChanges)).toBe(false);
      expect(later.includes('Please fix and re-complete')).toBe(false);
      expect(later.includes('Full review_output follows')).toBe(false);
      expect(later.includes('[Review rework ')).toBe(false);
    }
  });

  // A refused request leaves the transport idle while the paid summary is still pending.
  it.each(['alone', 'later', 'replacement', 'reassign', 'edit', 'queued', 'kill'] as const)(
    '1D overflow during long rework: %s', async mode => {
      const { board, taskId, submit } = await reviewBoard(root, `overflow-${mode}`);
      const next = await board.createTask({ subject: 'Second draft', description: 'Review B.',
        reviewModel: 'agent', maxReviewRounds: 1 });
      const claim = await board.updateTask({ taskId: next.id, action: 'claim', expectedRevision: next.revision,
        caller: 'ext:worker', callerRole: 'member' });
      const second = { ...submit, task_id: next.id, expected_revision: claim.revision };
      const bodyA = (changes.padEnd(1250, '查') + 'A-DIAG-729').padEnd(2500, '甲');
      const bodyB = (changes.padEnd(1250, '改') + 'B-DIAG-914').padEnd(2500, '乙');
      const wakes: WakeInput[] = [];
      const runtime = runtimeFor(undefined, wakes);
      const interrupt = vi.spyOn(board, 'markTaskInterrupted');
      const compact = vi.spyOn(runtime as unknown as { compactAndRetryOverflow(r: unknown): Promise<void> },
        'compactAndRetryOverflow');
      const holdA = barrier(), holdB = barrier(), summary = barrier();
      const refuse = barrier();
      const queued = mode === 'queued' || mode === 'kill';
      const author: string[] = [], summaries: string[] = [];
      const noticesBeforeRequest: number[] = [];
      const replacement = mode === 'replacement';
      let summarySignal: RequestInit['signal'];
      let reviews = 0;
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const body = String(init.body);
        if (body.includes('Conversation segment to compact:')) {
          summarySignal = init.signal;
          summaries.push(body);
          await summary.wait;
          return anthropicSse('end_turn', 'Compressed history.');
        }
        if (body.includes('independent Fresh-Context Reviewer')) {
          const isB = body.includes('Second draft');
          reviews++;
          await (isB ? holdB : holdA).wait;
          return anthropicSse('end_turn', isB ? bodyB : bodyA);
        }
        const index = author.push(body) - 1;
        if (summaries.length) noticesBeforeRequest.push(wakes.filter(w => w.kind === 'error' && w.summary.includes(taskId)).length);
        if (!index || (index === 1 && (replacement || queued))) {
          return anthropicSse('tool_use', '', { name: 'team_task_update', id: `submit${index}`, args: index ? second : submit });
        }
        if (!summaries.length && body.includes(bodyA)) {
          if (queued) await refuse.wait;
          return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error',
            message: 'prompt is too long' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return anthropicSse('end_turn', 'Ready.');
      });
      const memberId = 'ext:worker';
      try {
        const worker = await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author',
          initialMessage: 'Submit assigned work.', workspaceMode: 'worktree', autoClaim: false });
        expect(worker.workspace_path).not.toBe(root);
        await expect.poll(() => reviews).toBe(replacement || queued ? 2 : 1);
        await runtime.wait(board, { memberIds: [memberId] });
        holdA.release();
        const queues = runtime as unknown as {
          boardState(board: TaskBoard): { members: Map<string, unknown> };
          queuedByteCount(record: unknown): number;
        };
        const member = queues.boardState(board).members.get(memberId);
        if (queued) {
          await expect.poll(() => author.at(-1)?.includes(bodyA)).toBe(true);
          holdB.release();
          await expect.poll(() => queues.queuedByteCount(member)).toBeGreaterThan(Buffer.byteLength(bodyB));
          if (mode === 'queued') await runtime.message(board, { memberId, message: 'Keep ordinary follow-up', deliveryMode: 'follow_up' });
          refuse.release();
        }
        await expect.poll(() => summaries.length).toBe(1);
        expect(author.at(-1)!.includes(bodyA)).toBe(true);
        expect(author.at(-1)!.includes(`[Review rework ${taskId}@4]`)).toBe(true);
        const refused = author.length;
        if (mode === 'reassign' || mode === 'edit') {
          await board.updateTask({ taskId, expectedRevision: 4, caller: 'lead', callerRole: 'lead',
            ...(mode === 'reassign' ? { action: 'reassign', owner: 'ext:other' } : { action: 'edit', subject: 'Revised' }) });
        }
        if (mode === 'kill') {
          expect((await runtime.kill(board, memberId)).status).toBe('killed');
        } else if (mode !== 'alone') {
          if (replacement) holdB.release();
          else await runtime.message(board, { memberId, message: 'Independent new turn' });
          await expect.poll(() => author.length > refused || wakes.some(w => w.kind === 'error' && !w.summary.includes(taskId))).toBe(true);
          await runtime.wait(board, { memberIds: [memberId] });
          await runtime.status(board, memberId); // Flush the new window before the old summary settles.
        }
        expect(summarySignal?.aborted).toBe(mode !== 'alone');
        summary.release();
        expect(compact).toHaveBeenCalledOnce();
        await compact.mock.results[0]!.value;
        // The automatic continuation settles after the summary promise returns.
        if (mode === 'alone') await expect.poll(() => wakes.some(w => w.kind === 'error' && w.summary.includes(taskId))).toBe(true);
        await runtime.wait(board, { mode: 'all' });
        const later = author.slice(refused);
        if (mode === 'kill') {
          expect(later).toEqual([]);
          expect(queues.queuedByteCount(member)).toBe(0);
          const ended = await runtime.status(board, memberId) as MemberSnapshot;
          const activity = await readBoardActivity(root, '.agent-team', board.boardId);
          expect(ended.usage_by_model).toMatchObject([{ requests: author.length + 1, total_tokens: (author.length - 1) * 1010 }]);
          expect(ended.usage.total_tokens).toBe((author.length - 1) * 1010);
          expect(activity?.members.find(m => m.member_id === memberId)?.usage_by_model).toEqual(ended.usage_by_model);
          expect(interrupt).toHaveBeenCalledTimes(2);
          for (const id of [taskId, next.id]) {
            expect(await board.getTask({ taskId: id })).toMatchObject({ status: 'interrupted', status_reason: 'member_killed',
              revision: 5, accepted: false, review_output: id === taskId ? bodyA : bodyB });
            expect(wakes.filter(w => w.kind === 'error' && w.summary.includes(id))).toHaveLength(1);
          }
          expect((await runtime.recoverInterruptedTasks(board)).recovered.sort()).toEqual([taskId, next.id].sort());
          expect((await runtime.recoverInterruptedTasks(board)).recovered).toEqual([]);
          const resumed = await runtime.resumeInterruptedMember(board, { memberId, modelAlias: 'agent', rolePrompt: 'Author' });
          expect(resumed.resumed_tasks.sort()).toEqual([taskId, next.id].sort());
          await runtime.wait(board, { memberIds: [memberId] });
          expect(author.slice(refused)).toHaveLength(1);
          expect(/DIAG-|Please fix and re-complete/.test(author.at(-1)!)).toBe(false);
          return;
        }
        expect(later).toHaveLength(mode === 'alone' ? 0 : queued ? 2 : 1);
        expect(noticesBeforeRequest).toEqual(later.map(() => 1));
        if (queued) {
          expect(later[1]!.includes('Keep ordinary follow-up')).toBe(true);
          expect(later.some(s => s.includes('B-DIAG-914') || s.includes('Please fix and re-complete'))).toBe(false);
          expect(queues.queuedByteCount(member)).toBe(0);
          await expect.poll(() => wakes.filter(w => w.kind === 'error' && w.summary.includes(next.id)).length).toBe(1);
          expect(await board.getTask({ taskId: next.id })).toMatchObject({ revision: 5, accepted: false,
            status: 'interrupted', status_reason: 'review_interrupted', review_output: bodyB });
        }
        expect([...summaries, ...later].some(s => s.includes('A-DIAG-729') || s.includes(`[Review rework ${taskId}@`))).toBe(false);
        if (replacement) {
          expect(later[0]!.includes(bodyB) && later[0]!.includes(`[Review rework ${next.id}@4]`)).toBe(true);
          expect(await board.getTask({ taskId: next.id })).toMatchObject({ status: 'in_progress', revision: 4,
            owner: memberId, accepted: false, review_output: bodyB });
        } else if (mode !== 'alone') {
          expect(later[0]!.includes('Independent new turn')).toBe(true);
          expect(/Please fix and re-complete|Full review_output follows/.test(later[0]!)).toBe(false);
        }
        const old = await board.getTask({ taskId, includeReviewText: true });
        const changed = mode === 'edit' || mode === 'reassign';
        expect(old).toMatchObject({ revision: 5, accepted: false, review_output: bodyA, review_history: [{ text: bodyA }],
          owner: mode === 'reassign' ? 'ext:other' : memberId, status: changed ? 'in_progress' : 'interrupted' });
        expect(interrupt).toHaveBeenCalledTimes(queued ? 2 : 1);
        for (const id of queued ? [taskId, next.id] : [taskId]) {
          expect(interrupt).toHaveBeenCalledWith({ taskId: id, expectedRevision: 4, expectedOwner: memberId, reason: 'review_interrupted' });
        }
        const taskAlerts = () => wakes.filter(w => w.kind === 'error' && w.summary.includes(taskId));
        await expect.poll(() => taskAlerts().length).toBe(1);
        const alerts = taskAlerts();
        expect(alerts).toHaveLength(1);
        expect(alerts[0]!.summary).toContain(changed ? 'ownership or revision changed' : 'task is interrupted');
        expect(wakes.every(w => w.summary.length <= WAKE_LIMIT && !w.summary.includes('DIAG-'))).toBe(true);
        const status = await runtime.status(board, memberId) as MemberSnapshot;
        // The 400 and a cancelled summary count as requests, but report no usage.
        const successfulResponses = mode === 'alone' ? author.length : author.length - 1;
        expect(status.usage_by_model).toMatchObject([{ requests: author.length + 1, total_tokens: successfulResponses * 1010 }]);
        expect(status.usage.total_tokens).toBe(successfulResponses * 1010);
        expect(status.prompt_usage.total_tokens).toBe(queued ? 2020 : 1010);
        expect(status.prompt_usage.cost.total).toBeCloseTo(queued ? 0.00202 : 0.00101, 8);
        const activity = await readBoardActivity(root, '.agent-team', board.boardId);
        const saved = activity?.members.find(m => m.member_id === memberId);
        expect(saved?.usage_by_model).toEqual(status.usage_by_model);
        const node = (await buildUiSnapshot(board)).nodes.find(n => n.id === memberId);
        expect(node?.cost_usd).toBeCloseTo(successfulResponses * 0.00101, 8);
      } finally {
        holdA.release(); holdB.release(); refuse.release(); summary.release();
      }
    });

  it('1D preserves an over-budget handoff alert when the reviewer is killed during the write', async () => {
    const { board, taskId, submit } = await reviewBoard(root, 'reviewer-kill-budget');
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(undefined, wakes);
    const retire = vi.spyOn(runtime as unknown as { retireReviewer(r: unknown): Promise<void> }, 'retireReviewer');
    const save = board.recordReviewOutcome.bind(board);
    let killed = false;
    const write = vi.spyOn(board, 'recordReviewOutcome').mockImplementation(async input => {
      killed = (await runtime.kill(board, 'ext:rev-task1-r1-v3')).status === 'killed';
      return save(input);
    });
    const interrupt = vi.spyOn(board, 'markTaskInterrupted');
    const review = barrier();
    let calls = 0;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (String(init.body).includes('independent Fresh-Context Reviewer')) {
        await review.wait;
        return anthropicSse('end_turn', longChanges);
      }
      return ++calls === 1 ? anthropicSse('tool_use', '', { name: 'team_task_update', id: 'submit', args: submit })
        : anthropicSse('end_turn', 'Ready.');
    });
    try {
      await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Submit.',
        workspaceMode: 'inherit', autoClaim: false, maxTotalTokens: 3000 });
      await runtime.wait(board, { memberIds: ['ext:worker'] });
    } finally { review.release(); }
    await expect.poll(() => retire.mock.calls.length).toBe(1);
    await retire.mock.results[0]!.value;
    expect(killed).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(calls).toBe(2);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith({ taskId, expectedRevision: 4, expectedOwner: 'ext:worker',
      reason: 'review_interrupted' });
    expect(await board.getTask({ taskId })).toMatchObject({ status: 'interrupted', revision: 5, accepted: false, review_output: longChanges });
    expect(wakes.filter(w => w.kind === 'error')).toMatchObject([{ summary: expect.stringMatching(/Rework delivery.*task-1.*budget.*interrupted/) }]);
  });

  it.each(['submit', 'redispatch', 'observe', 'final'] as const)('mixed review rounds: %s', async path => {
    const { board, taskId, child, author, submit } = await reviewBoard(root, `rounds-${path}`);
    const rounds = path === 'final' ? 1 : 10;
    for (let n = 1; n <= rounds; n++) {
      const done = await board.updateTask({ ...author, action: 'complete', expectedRevision: submit.expected_revision, output: `v${n}` });
      const back = await board.updateTask({ taskId, expectedRevision: done.revision, caller: 'lead', callerRole: 'lead',
        action: 'review', reviewVerdict: 'changes_requested', reviewOutput: `fix ${n}` });
      expect(back).toMatchObject({ status: 'pending', review_rounds: n });
      submit.expected_revision = (await board.updateTask({ ...author, action: 'claim', expectedRevision: back.revision })).revision;
    }
    const before = await board.getTask({ taskId, includeReviewText: true });
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(undefined, wakes);
    let reviews = 0;
    let submitted = false;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (String(init.body).includes('independent Fresh-Context Reviewer')) {
        reviews++;
        return anthropicSse('end_turn', approval);
      }
      if (submitted) return anthropicSse('end_turn', 'Submitted.');
      submitted = true;
      return anthropicSse('tool_use', '', { name: 'team_task_update', id: 'submit01', args: submit });
    });
    if (path === 'submit' || path === 'final') {
      await runtime.spawn(board, { name: 'worker', modelAlias: 'agent', rolePrompt: 'Author', initialMessage: 'Submit.',
        autoClaim: false, workspaceMode: 'inherit' });
      expect((await runtime.wait(board, { mode: 'all' })).reason).toBe('ready');
      if (path === 'final') await expect.poll(() => wakes.some(w => w.kind === 'completed')).toBe(true);
    } else {
      await board.updateTask({ ...author, action: 'complete', expectedRevision: submit.expected_revision, output: submit.output });
      expect(await runtime.recoverReviewTasks(board, path)).toEqual({ redispatched: [], pending_reviews: [taskId] });
    }
    await runtime.close();
    await board.close();
    const restart = boardFor(root, `rounds-${path}`);
    const task = await restart.getTask({ taskId, includeReviewText: true });
    const { check, claim } = await gates(restart, taskId, child, tree);
    if (path === 'final') {
      expect(reviews).toBe(1);
      expect(task).toMatchObject({ accepted: true, review_rounds: 2, review_status: 'caught_and_fixed' });
      expect(check).toMatchObject({ can_merge: true, confirmation_id: expect.any(String) });
      expect(claim).toBe('in_progress');
      return;
    }
    expect(task).toMatchObject({ review_rounds: 10, review_attempts: 10, accepted: false,
      ...(path === 'observe' ? { revision: 33, status: 'completed', review_status: 'in_review', review_eligibility: 'unknown' }
        : { revision: 34, status: 'blocked', status_reason: 'review_max_rounds_exceeded',
          review_status: 'changes_requested', review_eligibility: 'not_required' }) });
    expect(task.review_history).toEqual(before.review_history);
    expect(task.review_history?.map(row => row.round)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(check).toMatchObject({ error: 'TEAM_CONFLICT' });
    expect(check).not.toHaveProperty('confirmation_id');
    expect(claim).toBe('TEAM_TASK_BLOCKED');
    expect(wakes.some(w => w.kind === 'completed')).toBe(false);
    expect(reviews).toBe(0);
    if (path === 'observe') expect(wakes).toEqual([]);
    else expect(wakes.filter(w => w.kind === 'error')).toMatchObject([{ summary: expect.stringMatching(/10.*Lead.*reopen/i) }]);
  });
});

describe('1C offline author settlement', () => {
  it.each([32, 2500].flatMap(size => ['success', 'stale', 'null', 'failure'].map(result => ({ size, result }))))(
    '$result when returning $size units', async ({ size, result }) => {
      const root = tempRoot();
      writeModels(root);
      const board = boardFor(root);
      await bindNativeMember(board, { conversationId: randomUUID(), memberId: 'lead', role: 'lead' });
      const { id: taskId, completed } = await claimed(board, 1);
      const text = 'CHANGES_REQUESTED: fix'.padEnd(size, '文');
      const record = board.recordReviewOutcome.bind(board);
      const write = vi.spyOn(board, 'recordReviewOutcome').mockImplementation(async input => {
        if (result === 'null') return null;
        if (result === 'failure') throw new Error('journal write failed');
        if (result === 'stale') {
          const peer = boardFor(root);
          const pending = await peer.updateTask({ taskId, expectedRevision: completed.revision, action: 'reopen',
            caller: 'lead', callerRole: 'lead' });
          const next = await peer.updateTask({ taskId, expectedRevision: pending.revision, action: 'claim', caller: 'ext:worker' });
          await peer.updateTask({ taskId, expectedRevision: next.revision, action: 'complete', caller: 'ext:worker', output: 'New' });
        }
        return record(input);
      });
      const wakes: WakeInput[] = [];
      const runtime = runtimeFor(() => replyStream(assistantMessage(text)), wakes);
      expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([taskId]);
      await expect.poll(async () => (await runtime.wait(board, { memberIds: ['ext:rev-task1-r1-v3'] })).members[0]?.status).toBe('killed');
      await runtime.close();
      await board.close();
      expect(write).toHaveBeenCalledOnce();
      const task = await boardFor(root).getTask({ taskId, includeReviewText: true });
      expect(task.accepted).toBe(false);
      if (result === 'success') {
        expect(task).toMatchObject({ revision: 4, status: 'blocked', status_reason: 'review_interrupted', review_output: text });
        expect(wakes).toMatchObject([{ kind: 'error', summary: expect.stringContaining('author is gone') }]);
      } else {
        expect(task).toMatchObject({ revision: result === 'stale' ? 6 : 3, review_status: 'in_review',
          output: result === 'stale' ? 'New' : 'Delivered work.' });
        expect(task.review_history).toBeUndefined();
        if (result === 'failure') {
          expect(wakes).toMatchObject([{ kind: 'error', summary: expect.stringMatching(/Could not record review.*journal write failed/) }]);
          expect(wakes[0]!.summary).not.toContain('author is gone');
        } else expect(wakes).toEqual([]);
      }
    });
});

describe('1D offline author at journal settlement', () => {
  it.each([32, 2500].flatMap(size => ['commit', 'kill-commit', 'failure', 'kill-failure', 'kill-null', 'kill-stale',
    'kill-fsync', 'kill-verify']
    .map(mode => ({ mode, size }))))('$mode with $size units', async ({ mode, size }) => {
    const root = tempRoot();
    writeModels(root);
    const fs = createNodeJournalFs();
    const board = new TaskBoard({ workspaceRoot: root, boardId: 'default', fs });
    BOARDS.push(board);
    const conversationId = randomUUID();
    await bindNativeMember(board, { conversationId, memberId: 'lead', role: 'lead' });
    const { id: taskId, completed } = await claimed(board, 1);
    const text = 'CHANGES_REQUESTED: fix'.padEnd(size, '文');
    const wakes: WakeInput[] = [];
    const runtime = runtimeFor(() => replyStream(assistantMessage(text)), wakes);
    const memberId = 'ext:rev-task1-r1-v3';
    const internals = runtime as unknown as {
      retireReviewer(reviewer: unknown): Promise<void>;
      queueWake(reviewer: unknown, kind: 'message', text: string): Promise<void>;
    };
    const retire = vi.spyOn(internals, 'retireReviewer');
    const record = board.recordReviewOutcome.bind(board);
    const append = vi.spyOn(fs, 'appendAll');
    let killed = false;
    const write = vi.spyOn(board, 'recordReviewOutcome').mockImplementation(async input => {
      if (mode.startsWith('kill-')) killed = (await runtime.kill(board, memberId)).status === 'killed';
      if (mode === 'kill-null') return null;
      if (mode === 'kill-stale') {
        const peer = boardFor(root);
        const reopened = await peer.updateTask({ taskId, action: 'reopen', expectedRevision: completed.revision,
          caller: 'lead', callerRole: 'lead' });
        const next = await peer.updateTask({ taskId, action: 'claim', expectedRevision: reopened.revision, caller: 'ext:worker' });
        await peer.updateTask({ taskId, action: 'complete', expectedRevision: next.revision, caller: 'ext:worker', output: 'New' });
      }
      if (mode.endsWith('failure')) append.mockImplementationOnce(() => { throw new Error('synthetic disk failure'); });
      if (mode === 'kill-fsync') vi.spyOn(fs, 'fsync').mockImplementationOnce(() => { throw new Error('sync failed'); });
      if (mode === 'kill-verify') {
        const sync = fs.fsync;
        vi.spyOn(fs, 'fsync').mockImplementationOnce(file => {
          sync(file);
          vi.spyOn(fs, 'stat').mockImplementationOnce(() => { throw new Error('stat failed'); });
        });
      }
      return record(input);
    });
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([taskId]);
    // kill resolves before the outstanding journal operation. Await the original finalizer too.
    await expect.poll(() => retire.mock.calls.length).toBe(1);
    await retire.mock.results[0]!.value;
    await internals.queueWake(retire.mock.calls[0]![0], 'message', 'ordinary member message');
    await runtime.close();
    await board.close();
    expect(killed).toBe(mode.startsWith('kill-'));
    expect(write).toHaveBeenCalledOnce();
    expect(retire).toHaveBeenCalledOnce();
    const stale = mode === 'kill-stale';
    const committed = mode.endsWith('commit');
    const failed = mode.endsWith('failure');
    const appended = mode === 'kill-fsync' || mode === 'kill-verify';
    expect(append).toHaveBeenCalledTimes(committed || failed || appended ? 1 : 0);
    const task = await boardFor(root).getTask({ taskId, includeReviewText: true });
    expect(task).toMatchObject({ accepted: false, output: stale ? 'New' : 'Delivered work.' });
    if (committed || appended) {
      expect(task).toMatchObject({ revision: 4, status: 'blocked', status_reason: 'review_interrupted',
        review_status: 'changes_requested', review_output: text, review_history: [{ round: 1, text }] });
    } else {
      expect(task).toMatchObject({ revision: stale ? 6 : 3, status: 'completed', review_status: 'in_review' });
      expect(task.review_history).toBeUndefined();
    }
    if (appended) {
      expect(wakes).toMatchObject([{ conversationId, memberId, kind: 'error', summary: expect.stringContaining(taskId) }]);
      expect(wakes[0]!.summary).toContain(mode === 'kill-fsync' ? 'durability unconfirmed' : 'verification failed after sync');
      expect(wakes[0]!.summary).not.toMatch(/Could not record|author is gone/);
    } else if (committed || failed) {
      expect(wakes).toMatchObject([{ conversationId, memberId, kind: 'error', summary: expect.stringContaining(taskId) }]);
      expect(wakes[0]!.summary).toContain(committed ? 'author is gone' : `Could not record review of ${taskId}: journal append failed`);
      expect(wakes[0]!.summary).not.toContain(committed ? 'Could not record' : 'author is gone');
      expect(wakes[0]!.summary.length).toBeLessThanOrEqual(WAKE_LIMIT);
    } else expect(wakes).toEqual([]);
  });
});

describe('E3 P2-3 review-round recovery boundary', () => {
  it('re-dispatches the final review when currentRounds equals a positive maxReviewRounds', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id, completed } = await claimed(board, 1);
    const reworked = await board.recordReviewOutcome({
      taskId: id, expectedRevision: completed.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true,
      reworkOwner: 'ext:worker', reviewOutput: 'Fix the reported issue.',
    });
    expect(reworked).not.toBeNull();
    const resubmitted = await board.updateTask({
      taskId: id, expectedRevision: reworked!.revision, action: 'complete',
      caller: 'ext:worker', callerRole: 'member', output: 'Fixed work.',
    });
    if (!('status' in resubmitted)) throw new Error('completion unexpectedly returned a deleted task receipt');
    expect(resubmitted).toMatchObject({ status: 'completed', review_status: 'in_review' });
    expect(resubmitted.review_rounds).toBe(1);

    const stream = heldStream();
    const runtime = runtimeFor(stream.streamFn);
    const result = await runtime.recoverReviewTasks(board);
    expect(result).toEqual({ redispatched: [id], pending_reviews: [] });
    expect(stream.calls()).toBe(1);
  }, 30_000);

  it('never re-dispatches at maxReviewRounds zero', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    // A zero cap normally makes a completed task accepted before recovery is
    // relevant. Present the same in-review projection as the boundary case so
    // recovery itself is forced to enforce the zero cap.
    const { id, completed } = await claimed(board, 1);
    const inReview = await board.recordReviewOutcome({
      taskId: id, expectedRevision: completed.revision, reviewStatus: 'in_review',
    });
    expect(inReview).not.toBeNull();
    const originalGetTask = board.getTask.bind(board);
    const zeroCap = vi.spyOn(board, 'getTask').mockImplementation(async (input) => ({
      ...(await originalGetTask(input)), max_review_rounds: 0, accepted: false,
    }));
    try {
      const stream = heldStream();
      const runtime = runtimeFor(stream.streamFn);
      expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: [id] });
      expect(stream.calls()).toBe(0);
    } finally {
      zeroCap.mockRestore();
    }
  }, 30_000);

  it('does not re-dispatch once currentRounds is above maxReviewRounds', async () => {
    const root = tempRoot();
    writeModels(root);
    const board = boardFor(root);
    const { id, completed } = await claimed(board, 1);
    const reworked = await board.recordReviewOutcome({
      taskId: id, expectedRevision: completed.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 2, reopen: true,
      reworkOwner: 'ext:worker', reviewOutput: 'Beyond the configured maximum.',
    });
    const resubmitted = await board.updateTask({
      taskId: id, expectedRevision: reworked!.revision, action: 'complete',
      caller: 'ext:worker', callerRole: 'member', output: 'Work after an over-limit round.',
    });
    if (!('status' in resubmitted)) throw new Error('completion unexpectedly returned a deleted task receipt');
    expect(resubmitted.review_status).toBe('in_review');

    const stream = heldStream();
    const runtime = runtimeFor(stream.streamFn);
    expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: [id] });
    expect(stream.calls()).toBe(0);
  }, 30_000);
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';

import { TaskBoard } from '../src/task-board.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime, type MemberSnapshot, type SpawnMemberArgs } from '../src/external/runtime.js';
import { computeCompactionThreshold, estimateTranscriptTokens } from '../src/external/compaction.js';

const ROOTS: string[] = [];
const BOARDS: TaskBoard[] = [];
const RUNTIMES: ExternalRuntime[] = [];
const RELEASE_GATES = new Set<() => void>();

afterEach(async () => {
  for (const release of RELEASE_GATES) release();
  RELEASE_GATES.clear();
  for (const runtime of RUNTIMES.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of BOARDS.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-compaction-'));
  ROOTS.push(root);
  return root;
}

function boardFor(root: string): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId: 'default' });
  BOARDS.push(board);
  return board;
}

function writeSmallWindowModels(root: string, allowLeadRelay = false): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: { agent: {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1', apiKey: 'test-val-123', contextWindow: 4096, maxTokens: 512,
    ...(allowLeadRelay ? { allowedTools: ['team_send_message'] } : {}),
  } } }));
}

function runtimeFor(streamFn: StreamFn): ExternalRuntime {
  const isolated = tempRoot();
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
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

function textUser(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

interface CompactionPolicy {
  compactionEffectiveWindowCap: number;
  compactionThresholdRatio: number;
  compactionReserveTokens: number;
  compactionKeepRecentTokens: number;
}

interface RuntimeRecord {
  readonly policy: CompactionPolicy;
  readonly config: { readonly contextWindow: number };
  readonly compactionCount: number;
  readonly lastCompactionSummary: string | null;
  readonly agent: { readonly state: { readonly messages: AgentMessage[] } } | null;
}

interface RuntimeInternals {
  boardState(board: TaskBoard): { members: Map<string, RuntimeRecord> };
  transformContext(record: RuntimeRecord, messages: AgentMessage[]): Promise<AgentMessage[]>;
  compactionDeferred: WeakMap<RuntimeRecord, unknown>;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

describe('E3 P2-4 automatic compaction paid-summary hysteresis', () => {
  it('stops repeating a rejected paid summary until transcript growth clears the watermark', async () => {
    const root = tempRoot();
    writeSmallWindowModels(root);
    const board = boardFor(root);
    const hugeSummary = 'H'.repeat(5000);
    const acceptedSummary = 'Short approved handoff summary.';
    const summaryTexts = [hugeSummary, acceptedSummary];
    let summaryCalls = 0;
    const streamFn: StreamFn = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = context.messages.some((message) => message.role === 'system' && typeof message.content === 'string' && message.content.includes('precise context compactor'));
      let text = 'Ready for the assigned work.';
      if (isCompaction) {
        text = summaryTexts[summaryCalls] ?? acceptedSummary;
        summaryCalls += 1;
      }
      const message = assistantMessage(text);
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    };
    const runtime = runtimeFor(streamFn);
    const spawned = await runtime.spawn(board, {
      name: 'worker', modelAlias: 'agent',
      rolePrompt: 'You do the work assigned on the team board.',
      initialMessage: 'Begin the assigned work.', workspaceMode: 'inherit',
    });
    await waitFor(async () => (await runtime.status(board, spawned.member_id) as MemberSnapshot).status === 'idle', 'initial idle');
    const internals = runtime as unknown as RuntimeInternals;
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('spawned record was not registered');
    const threshold = computeCompactionThreshold(record.config.contextWindow, record.policy).threshold;
    expect(record.config.contextWindow).toBe(4096);

    const messages: AgentMessage[] = [
      textUser('P'.repeat(1000)),
      textUser('R'.repeat(4000)),
      textUser('R'.repeat(4000)),
      textUser('R'.repeat(1000)),
    ];
    expect(estimateTranscriptTokens(messages)).toBeGreaterThanOrEqual(threshold);
    const untouched = JSON.stringify(messages);

    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(1);
    expect(record.compactionCount).toBe(0);
    expect(JSON.stringify(messages)).toBe(untouched);
    expect(internals.compactionDeferred.get(record)).toBeDefined();

    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(1);

    messages.push(textUser('s'.repeat(100)));
    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(1);

    messages.push(textUser('g'.repeat(5000)));
    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(2);
    expect(record.compactionCount).toBe(1);
    expect(record.lastCompactionSummary).toBe(acceptedSummary);
    expect(internals.compactionDeferred.get(record)).toBeUndefined();
  }, 30_000);

  it('does not set a paid-summary watermark when split selection exits before calling the provider', async () => {
    const root = tempRoot();
    writeSmallWindowModels(root);
    const board = boardFor(root);
    let summaryCalls = 0;
    const streamFn: StreamFn = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = context.messages.some((message) => message.role === 'system' && typeof message.content === 'string' && message.content.includes('precise context compactor'));
      if (isCompaction) summaryCalls += 1;
      const message = assistantMessage(isCompaction ? 'Tiny summary.' : 'Ready for the assigned work.');
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    };
    const runtime = runtimeFor(streamFn);
    const spawned = await runtime.spawn(board, {
      name: 'worker', modelAlias: 'agent',
      rolePrompt: 'You do the work assigned on the team board.',
      initialMessage: 'Begin the assigned work.', workspaceMode: 'inherit',
    });
    await waitFor(async () => (await runtime.status(board, spawned.member_id) as MemberSnapshot).status === 'idle', 'initial idle');
    const internals = runtime as unknown as RuntimeInternals;
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('spawned record was not registered');
    const threshold = computeCompactionThreshold(record.config.contextWindow, record.policy).threshold;

    // The suffix reaches keep-recent at index 1, leaving only a tiny prefix to
    // summarize. compactConversation returns null for prefixTokens < 128 before
    // any provider request; this must not set the paid-summary watermark.
    const messages: AgentMessage[] = [
      textUser('a'.repeat(20)),
      textUser('b'.repeat(440)),
      textUser('c'.repeat(7800)),
      textUser('d'.repeat(120)),
    ];
    expect(estimateTranscriptTokens(messages)).toBeGreaterThanOrEqual(threshold);
    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(0);
    expect(internals.compactionDeferred.get(record)).toBeUndefined();

    // A modest append (well below the 1024-token retry growth) moves the split
    // boundary one message right, creating a valid prefix. The paid call must run.
    messages.push(textUser('e'.repeat(800)));
    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(1);
    expect(record.compactionCount).toBe(1);
    expect(record.lastCompactionSummary).toBe('Tiny summary.');
  }, 30_000);

  it('bypasses the automatic watermark for context-overflow recovery', async () => {
    const root = tempRoot();
    writeSmallWindowModels(root);
    const board = boardFor(root);
    const summaryTexts = ['H'.repeat(5000), 'Overflow recovery summary.'];
    let summaryCalls = 0;
    const streamFn: StreamFn = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = context.messages.some((message) => message.role === 'system' && typeof message.content === 'string' && message.content.includes('precise context compactor'));
      const text = isCompaction ? (summaryTexts[summaryCalls++] ?? summaryTexts[1]!) : 'Ready for the assigned work.';
      const message = assistantMessage(text);
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    };
    const runtime = runtimeFor(streamFn);
    const spawned = await runtime.spawn(board, {
      name: 'worker', modelAlias: 'agent',
      rolePrompt: 'You do the work assigned on the team board.',
      initialMessage: 'Begin the assigned work.', workspaceMode: 'inherit',
    });
    await waitFor(async () => (await runtime.status(board, spawned.member_id) as MemberSnapshot).status === 'idle', 'initial idle');
    const internals = runtime as unknown as RuntimeInternals & {
      compactAndRetryOverflow(record: RuntimeRecord): Promise<void>;
    };
    const record = internals.boardState(board).members.get(spawned.member_id);
    if (record === undefined) throw new Error('spawned record was not registered');
    const messages: AgentMessage[] = [
      textUser('P'.repeat(1000)),
      textUser('R'.repeat(4000)),
      textUser('R'.repeat(4000)),
      textUser('R'.repeat(1000)),
    ];
    await internals.transformContext(record, messages);
    expect(summaryCalls).toBe(1);
    expect(internals.compactionDeferred.get(record)).toBeDefined();
    if (record.agent === null) throw new Error('spawned agent was not attached');
    record.agent.state.messages.splice(0, record.agent.state.messages.length, ...messages);
    const continuation = vi.spyOn(
      runtime as unknown as { startContinuation: (...args: unknown[]) => unknown },
      'startContinuation',
    ).mockReturnValue({ mode: 'continue' });

    await internals.compactAndRetryOverflow(record);

    expect(summaryCalls).toBe(2);
    expect(record.compactionCount).toBe(1);
    expect(record.lastCompactionSummary).toBe('Overflow recovery summary.');
    expect(internals.compactionDeferred.get(record)).toBeUndefined();
    expect(continuation).toHaveBeenCalledTimes(1);
    continuation.mockRestore();
  }, 30_000);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function providerError(errorMessage: string): AssistantMessage {
  return { ...assistantMessage(''), content: [], stopReason: 'error', errorMessage };
}

const OVERFLOW = 'context_length_exceeded: maximum context length reached';
const RECOVERY_SUMMARY = 'Recovered earlier work.';

interface GatedRequest {
  readonly summary: boolean;
  readonly signal: AbortSignal | undefined;
  readonly aborted: Promise<void>;
  readonly onAbort: () => void;
  reply(message: AssistantMessage): void;
}

/** Local provider with independent request-entry and response gates. */
function gatedProvider() {
  let calls = 0;
  const requests = new Map<number, ReturnType<typeof deferred<GatedRequest>>>();
  function entry(index: number) {
    let gate = requests.get(index);
    if (!gate) {
      gate = deferred<GatedRequest>();
      requests.set(index, gate);
    }
    return gate;
  }
  const streamFn: StreamFn = async (_model, context, options) => {
    const summary = JSON.stringify(context.messages).includes('Conversation segment to compact:');
    const response = deferred<AssistantMessage>();
    const abort = deferred<void>();
    const signal = options?.signal;
    const endAborted = () => response.resolve({ ...providerError('Cancelled by test.'), stopReason: 'aborted' });
    RELEASE_GATES.add(endAborted);
    const onAbort = vi.fn(() => {
      abort.resolve(undefined);
      // Summaries deliberately ignore the abort for their response, to model a
      // provider that acknowledges cancellation but still sends a late result.
      if (!summary) endAborted();
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    entry(calls++).resolve({ summary, signal, onAbort, aborted: abort.promise, reply: response.resolve });
    const message = await response.promise;
    RELEASE_GATES.delete(endAborted);
    signal?.removeEventListener('abort', onAbort);
    const stream = createAssistantMessageEventStream();
    const reason = message.stopReason;
    if (reason === 'error' || reason === 'aborted') {
      stream.push({ type: 'error', reason, error: message });
    } else {
      stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: reason === 'toolUse' ? 'toolUse' : 'stop', message });
    }
    stream.end(message);
    return stream;
  };
  return { streamFn, request: (index: number) => entry(index).promise, count: () => calls };
}

interface OverflowInternals extends RuntimeInternals {
  compactAndRetryOverflow(record: RuntimeRecord): Promise<void>;
  startRun(record: RuntimeRecord, text: string): void;
}

function watchMembers(runtime: ExternalRuntime, board: TaskBoard, memberIds: string[], mode: 'all' | 'any' = 'all') {
  const wait = runtime.wait(board, { memberIds, mode, timeoutSeconds: 10 });
  // If an assertion fails before the await, teardown will cancel this wait.
  void wait.catch(() => undefined);
  return wait;
}

function beforeNextTurn<T>(promise: Promise<T>) {
  return Promise.race([promise, nextEventLoopTurn('still pending')]);
}

async function prepareOverflow(budget: Pick<SpawnMemberArgs, 'maxTurns' | 'maxTotalTokens'> = {}, allowLeadRelay = false) {
  const root = tempRoot();
  writeSmallWindowModels(root, allowLeadRelay);
  const board = boardFor(root);
  const provider = gatedProvider();
  const runtime = runtimeFor(provider.streamFn);
  const { member_id: memberId } = await runtime.spawn(board, {
    name: 'worker', modelAlias: 'agent', workspaceMode: 'inherit',
    rolePrompt: 'Work on the assigned test task.', initialMessage: 'Start the work.', ...budget,
  });
  const seedWait = watchMembers(runtime, board, [memberId]);
  (await provider.request(0)).reply(assistantMessage('Seed reply with enough history for overflow recovery.'));
  expect(await seedWait).toMatchObject({ reason: 'ready', members: [{ status: 'idle' }] });
  await runtime.message(board, { memberId, message: 'Continue the work.' });
  const overflow = await provider.request(1);
  expect(overflow.summary).toBe(false);
  return { board, runtime, memberId, provider, overflow };
}

async function holdOverflow(fixture: Awaited<ReturnType<typeof prepareOverflow>>) {
  const { board, runtime, memberId, provider, overflow } = fixture;
  const internals = runtime as unknown as OverflowInternals;
  const record = internals.boardState(board).members.get(memberId);
  if (!record) throw new Error('missing overflow test member');
  // Capture the real recovery completion so a late reply is checked *after* it
  // is processed, not just after being sent to the provider boundary.
  const retrySpy = vi.spyOn(internals, 'compactAndRetryOverflow');
  const oldWait = watchMembers(runtime, board, [memberId]);
  overflow.reply(providerError(OVERFLOW));
  const summary = await provider.request(2);
  expect(summary.summary).toBe(true);
  const recovery = retrySpy.mock.results[0]?.value as Promise<void> | undefined;
  retrySpy.mockRestore();
  if (!recovery) throw new Error('overflow recovery did not start');
  return { summary, recovery, oldWait, internals, record };
}

describe('A2 P1-03 overflow recovery lifecycle', () => {
  it('keeps old and new waiters pending across peer activity, wakes any on a message, and resumes exactly once', async () => {
    const fixture = await prepareOverflow({}, true);
    const { runtime, board, memberId, provider } = fixture;
    const peerProvider = gatedProvider();
    const { member_id: peerId } = await runtime.spawn(board, {
      name: 'peer', modelAlias: 'agent', workspaceMode: 'inherit', allowedTools: ['team_send_message'],
      rolePrompt: 'Report a progress update.', initialMessage: 'Start peer work.', streamFn: peerProvider.streamFn,
    });
    const peerStart = await peerProvider.request(0);
    const peerWait = watchMembers(runtime, board, [peerId]);
    const { summary, recovery, oldWait } = await holdOverflow(fixture);
    const newWait = watchMembers(runtime, board, [memberId]);
    const anyWait = watchMembers(runtime, board, [memberId, peerId], 'any');

    expect.soft(await beforeNextTurn(oldWait), 'pre-overflow wait while summary is held').toBe('still pending');
    expect.soft(await beforeNextTurn(newWait), 'new wait while summary is held').toBe('still pending');
    expect.soft(await runtime.status(board, memberId)).toMatchObject({ status: 'running' });

    const text = 'Peer progress while the worker summarizes.';
    peerStart.reply({ ...assistantMessage(''), stopReason: 'toolUse', content: [{
      type: 'toolCall', id: 'peer-progress', name: 'team_send_message', arguments: { to: 'lead', message: text },
    }] });
    const peerFinish = await peerProvider.request(1);
    expect.soft(await anyWait).toMatchObject({
      reason: 'message', members: [{ member_id: memberId, status: 'running' }, { member_id: peerId, status: 'running' }],
      messages: [{ member_id: peerId, summary: text }],
    });
    peerFinish.reply(assistantMessage('Peer completed its work.'));
    expect(await peerWait).toMatchObject({ reason: 'ready', members: [{ status: 'idle' }] });
    expect.soft(await beforeNextTurn(oldWait), 'pre-overflow wait after peer became idle').toBe('still pending');
    expect.soft(await beforeNextTurn(newWait), 'new wait after peer became idle').toBe('still pending');

    summary.reply(assistantMessage(RECOVERY_SUMMARY));
    await recovery;
    const continuation = await provider.request(3);
    expect(continuation.summary).toBe(false);
    expect.soft(await beforeNextTurn(oldWait)).toBe('still pending');
    expect.soft(await beforeNextTurn(newWait)).toBe('still pending');
    continuation.reply(assistantMessage('Completed after compaction.'));
    for (const wait of [oldWait, newWait]) {
      expect.soft(await wait).toMatchObject({ reason: 'ready', members: [{
        status: 'idle', compaction_count: 1, last_summary: 'Completed after compaction.',
        usage: { total_tokens: 60 }, prompt_usage: { total_tokens: 45 },
      }] });
    }
    expect(provider.count()).toBe(4); // seed, overflow, summary, one continuation
  }, 30_000);

  it.each(['kill', 'close'] as const)('passes %s cancellation to the summary and ignores a late successful reply', async (action) => {
    const fixture = await prepareOverflow();
    const { runtime, board, memberId, provider } = fixture;
    const { summary, recovery, oldWait, record } = await holdOverflow(fixture);
    const waitOutcome = oldWait.then((result) => result, (error: unknown) => error);
    const termination = action === 'kill' ? runtime.kill(board, memberId) : runtime.close();
    // A shutdown may join recovery. Let the fake provider return only after
    // cancellation is observed or shutdown has already returned without it.
    await Promise.race([summary.aborted, termination]);
    expect.soft(summary.onAbort).toHaveBeenCalledTimes(1);
    expect.soft(summary.signal?.aborted).toBe(true);
    summary.reply(assistantMessage(RECOVERY_SUMMARY));
    await Promise.all([recovery, termination]);

    if (action === 'kill') {
      expect(await waitOutcome).toMatchObject({ reason: 'ready', members: [{ status: 'killed' }] });
      expect(await runtime.status(board, memberId)).toMatchObject({ status: 'killed' });
    } else {
      expect(await waitOutcome).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', message: expect.stringContaining('cancelled') });
    }
    expect(provider.count()).toBe(3);
    expect(record.compactionCount).toBe(0);
    expect(record.lastCompactionSummary).toBeNull();
  }, 30_000);

  it('aborts a superseded generation and leaves the replacement turn intact after a late summary', async () => {
    const fixture = await prepareOverflow();
    const { runtime, board, memberId, provider } = fixture;
    const { summary, recovery, oldWait, internals, record } = await holdOverflow(fixture);
    // Force the actual fresh-round transition without depending on a public
    // delivery racing past the busy check while recovery owns the member.
    internals.startRun(record, 'Replacement generation.');
    const replacement = await provider.request(3);
    expect(replacement.summary).toBe(false);
    const replacementWait = watchMembers(runtime, board, [memberId]);
    expect.soft(summary.onAbort).toHaveBeenCalledTimes(1);
    expect.soft(summary.signal?.aborted).toBe(true);
    summary.reply(assistantMessage(RECOVERY_SUMMARY));
    await recovery;

    expect.soft(await beforeNextTurn(replacementWait)).toBe('still pending');
    expect.soft(await runtime.status(board, memberId)).toMatchObject({ status: 'running' });
    expect(record.compactionCount).toBe(0);
    expect(record.lastCompactionSummary).toBeNull();
    const transcript = JSON.stringify(record.agent?.state.messages);
    expect(transcript).toContain('Replacement generation.');
    expect(transcript).not.toContain(RECOVERY_SUMMARY);
    replacement.reply(assistantMessage('Replacement finished.'));
    for (const wait of [oldWait, replacementWait]) {
      expect(await wait).toMatchObject({ reason: 'ready', members: [{ status: 'idle', last_summary: 'Replacement finished.' }] });
    }
    expect(provider.count()).toBe(4);
  }, 30_000);

  it('settles old and new waiters with a real block when the summary fails', async () => {
    const fixture = await prepareOverflow();
    const { runtime, board, memberId, provider } = fixture;
    const { summary, recovery, oldWait } = await holdOverflow(fixture);
    const newWait = watchMembers(runtime, board, [memberId]);
    expect.soft(await beforeNextTurn(newWait)).toBe('still pending');
    summary.reply(providerError('Local summary provider failed.'));
    await recovery;
    for (const wait of [oldWait, newWait]) {
      expect.soft(await wait).toMatchObject({ reason: 'ready', members: [{
        status: 'blocked', block_reason: 'compaction_failed', last_error: expect.stringContaining('Local summary provider failed.'),
      }] });
    }
    expect(provider.count()).toBe(3);
  }, 30_000);

  it('settles waiters with a budget block without starting an unaffordable summary', async () => {
    const { runtime, board, memberId, provider, overflow } = await prepareOverflow({ maxTurns: 1 });
    const wait = watchMembers(runtime, board, [memberId]);
    overflow.reply(providerError(OVERFLOW));
    expect(await wait).toMatchObject({ reason: 'ready', members: [{
      status: 'blocked', block_reason: 'budget_limit_reached', budget: { exhausted: ['turns'] },
    }] });
    expect(provider.count()).toBe(2);
  }, 30_000);

  it('settles waiters with a budget block when paid summarization exhausts the prompt window', async () => {
    const fixture = await prepareOverflow({ maxTotalTokens: 1000 });
    const { runtime, board, memberId, provider } = fixture;
    const { summary, recovery, oldWait } = await holdOverflow(fixture);
    const newWait = watchMembers(runtime, board, [memberId]);
    const reply = assistantMessage(RECOVERY_SUMMARY);
    summary.reply({ ...reply, usage: { ...reply.usage, input: 980, output: 5, totalTokens: 985 } });
    await recovery;
    for (const wait of [oldWait, newWait]) {
      expect.soft(await wait).toMatchObject({ reason: 'ready', members: [{
        status: 'blocked', block_reason: 'budget_limit_reached', budget: { exhausted: ['tokens'] },
        prompt_usage: { total_tokens: 1000 },
      }] });
    }
    expect(provider.count()).toBe(3);
  }, 30_000);
});

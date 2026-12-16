import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@earendil-works/pi-agent-core';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message, TextContent, ToolCall } from '@earendil-works/pi-ai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ExternalRuntime, type MemberSnapshot, type SpawnMemberArgs } from '../src/external/runtime.js';
import { TaskBoard } from '../src/task-board.js';

const text = (value: string): TextContent => ({ type: 'text', text: value });
const MEMBER_ID = 'ext:worker';

type Reply = Pick<AssistantMessage, 'content' | 'errorMessage'> & {
  stopReason?: 'stop' | 'toolUse' | 'error' | 'aborted';
  tokens?: number;
};

interface ProviderRequest {
  readonly modelId: string;
  readonly messages: Message[];
  readonly signal: AbortSignal | undefined;
  readonly summary: boolean;
  reply(value: Reply): void;
}

function userTexts(messages: readonly Message[]): string[] {
  return messages.flatMap(message => message.role !== 'user' ? []
    : typeof message.content === 'string' ? [message.content]
      : message.content.flatMap(block => block.type === 'text' ? [block.text] : []));
}

// Like the existing runtime fixtures, script the SDK stream but leave the agent,
// the on-disk task board and the tools real. No per-version Runtime internals.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-runtime-boundaries-'));
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  const globalConfigPath = join(home, 'models.json');
  const boards: TaskBoard[] = [];
  const pending = new Set<() => void>();
  let runtime: ExternalRuntime | undefined;
  onTestFinished(async () => {
    try {
      for (const cancel of pending) cancel();
      await runtime?.close();
    } finally {
      try {
        await Promise.all(boards.map(board => board.close()));
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  for (const dir of [workspace, home, temp]) mkdirSync(dir);
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, temp);
  const model = {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', apiKey: 'synthetic-boundaries-marker',
    contextWindow: 128_000, maxTokens: 4096, maxTurns: 12, reasoningEffort: 'off',
    allowedTools: ['write_file'], pricing: { input: 1, output: 1 },
  };
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    primary: { ...model, modelId: 'boundary-primary' },
    secondary: { ...model, modelId: 'boundary-secondary' },
  } }), 'utf8');

  function provider() {
    const requests: ProviderRequest[] = [];
    const streamFn: StreamFn = (model, context, options) => {
      const stream = createAssistantMessageEventStream();
      const messages = structuredClone(context.messages);
      const summary = userTexts(messages).some(value => value.startsWith('Conversation segment to compact:'));
      const signal = options?.signal;
      function reply({ content, errorMessage, stopReason = 'stop', tokens = 5 }: Reply): void {
        if (!pending.delete(cancel)) return;
        signal?.removeEventListener('abort', cancel);
        const cost = tokens / 1_000_000;
        const message: AssistantMessage = {
          role: 'assistant', content, stopReason, errorMessage, timestamp: Date.now(),
          api: model.api, provider: model.provider, model: model.id,
          usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
            cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } },
        };
        if (stopReason === 'aborted' || stopReason === 'error') {
          stream.push({ type: 'error', reason: stopReason, error: message });
        } else {
          stream.push({ type: 'done', reason: stopReason, message });
        }
        stream.end(message);
      }
      const cancel = () => reply({ content: [], stopReason: 'aborted', errorMessage: 'Cancelled fixture request.', tokens: 0 });
      pending.add(cancel);
      requests.push({ modelId: model.id, messages, signal, summary, reply });
      // The summary request deliberately allows a provider reply after cancellation.
      if (!summary) {
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
      }
      return stream;
    };
    return { streamFn, requests, async request(index: number) {
      await expect.poll(() => requests.length, { timeout: 5_000 }).toBeGreaterThan(index);
      return requests[index]!;
    } };
  }
  const primary = provider();
  runtime = new ExternalRuntime({
    policyText: 'Use only the isolated fixture workspace.', home, globalConfigPath, env: {},
    streamFn: primary.streamFn, wakeWriter: async () => undefined,
  });
  function board(boardId: string): TaskBoard {
    const board = new TaskBoard({ workspaceRoot: workspace, stateDir: '.agent-team', boardId });
    boards.push(board);
    return board;
  }
  return { runtime, workspace, board, primary, provider };
}

const spawnArgs = {
  name: 'worker', modelAlias: 'primary', rolePrompt: 'Run the fixture.', workspaceMode: 'inherit', allowedTools: [],
} as const satisfies Omit<SpawnMemberArgs, 'initialMessage'>;

function waitForWorker(runtime: ExternalRuntime, board: TaskBoard) {
  return runtime.wait(board, { memberIds: [MEMBER_ID], mode: 'all', timeoutSeconds: 10 });
}

function writeCall(id: string, path: string, content: string): ToolCall {
  return { type: 'toolCall', id, name: 'write_file', arguments: { path, content } };
}

describe('ExternalRuntime boundary parity', () => {
  it('rechecks edited task scope at the actual write as well as before the next tool call', async () => {
    const fx = fixture();
    const board = fx.board('scopes');
    const previousPath = 'before/report.txt';
    const newPath = 'after/report.txt';
    const task = await board.createTask({
      subject: 'Move the write scope', description: 'Change the write scope while the same agent is in use.',
      writeScopes: ['before'], caller: 'lead',
    });
    const claimed = await board.updateTask({
      taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: MEMBER_ID, callerRole: 'member',
    });
    if ('deleted' in claimed) throw new Error('fixture claim unexpectedly deleted its task');
    await fx.runtime.spawn(board, {
      ...spawnArgs, initialMessage: 'Write the report.', allowedTools: ['write_file'],
    });
    (await fx.primary.request(0)).reply({
      stopReason: 'toolUse', content: [writeCall('first-write', previousPath, 'original')],
    });
    const second = await fx.primary.request(1);
    expect(second.messages.filter(message => message.role === 'toolResult')).toMatchObject([
      { toolCallId: 'first-write', isError: false, details: { path: previousPath, created: true } },
    ]);
    expect(readFileSync(join(fx.workspace, previousPath), 'utf8')).toBe('original');

    const readWork = board.readMemberWork.bind(board);
    const scopeChange = vi.spyOn(board, 'readMemberWork').mockImplementationOnce(async memberId => {
      // The pre-call gate sees the old consistent read. The actual tool must not reuse it.
      const oldWork = await readWork(memberId);
      await board.updateTask({
        taskId: task.id, expectedRevision: claimed.revision, action: 'edit', caller: 'lead', callerRole: 'lead',
        writeScopes: ['after'],
      });
      return oldWork;
    });
    let third: ProviderRequest;
    try {
      second.reply({
        stopReason: 'toolUse', content: [
          writeCall('stale-at-execution', previousPath, 'must not overwrite'),
          writeCall('blocked-before-execution', previousPath, 'must not overwrite either'),
          writeCall('new-scope', newPath, 'new report'),
        ],
      });
      third = await fx.primary.request(2);
    } finally {
      scopeChange.mockRestore();
    }
    expect(third.messages.filter(message => message.role === 'toolResult').slice(1)).toMatchObject([
      {
        toolCallId: 'stale-at-execution', isError: true,
        content: [text(`Error [TEAM_UNAUTHORIZED]: "${previousPath}" is outside the write_scopes of your current task; only your claimed task's write_scopes may be written`)],
        details: { error: { code: 'TEAM_UNAUTHORIZED', reason: 'out-of-write-scope', path: previousPath } },
      },
      {
        toolCallId: 'blocked-before-execution', isError: true,
        content: [text(`TEAM_UNAUTHORIZED: write target is outside your claimed task's allowed write_scopes. Allowed write_scopes: after. Blocked target: ${previousPath}`)],
      },
      { toolCallId: 'new-scope', isError: false, details: { path: newPath, created: true } },
    ]);
    expect(readFileSync(join(fx.workspace, previousPath), 'utf8')).toBe('original');
    expect(readFileSync(join(fx.workspace, newPath), 'utf8')).toBe('new report');
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      owner: MEMBER_ID, status: 'in_progress', revision: claimed.revision + 1, write_scopes: ['after'],
    });
    third.reply({ content: [text('Tools settled.')] });
    expect(await waitForWorker(fx.runtime, board)).toMatchObject({
      reason: 'ready', members: [{ status: 'idle', turn_count: 3 }],
    });
  }, 30_000);

  it('rolls back a failed enqueue and releases exactly one UTF-8 slot while isolating same-name boards', async () => {
    const fx = fixture();
    const left = fx.board('left');
    const right = fx.board('right');
    const rightProvider = fx.provider();
    expect((await fx.runtime.spawn(left, { ...spawnArgs, initialMessage: 'left start' })).member_id).toBe(MEMBER_ID);
    expect((await fx.runtime.spawn(right, {
      ...spawnArgs, initialMessage: 'right start', streamFn: rightProvider.streamFn,
    })).member_id).toBe(MEMBER_ID);
    const leftStart = await fx.primary.request(0);
    const rightStart = await rightProvider.request(0);

    // One ASCII label and 5,461 three-byte characters make 16 KiB per message.
    const large = (label: string) => label + '界'.repeat(5_461);
    const send = (board: TaskBoard, message: string, deliveryMode: 'follow_up' | 'steering' = 'follow_up') =>
      fx.runtime.message(board, { memberId: MEMBER_ID, message, deliveryMode });
    const full = {
      code: 'TEAM_INVALID_ARGUMENT', details: { reason: 'queued_message_bytes', used: 65_536, limit: 65_536 },
    };
    expect(await send(left, large('a'))).toMatchObject({ delivery: 'queued_follow_up', status: 'running', turn_count: 0 });
    const failure = new Error('Synthetic follow-up enqueue failed.');
    const enqueue = vi.spyOn(Agent.prototype, 'followUp').mockImplementationOnce(() => { throw failure; });
    try {
      await expect(send(left, large('x'))).rejects.toBe(failure);
    } finally {
      enqueue.mockRestore();
    }
    expect(await send(left, large('b'), 'steering')).toMatchObject({ delivery: 'queued_steering' });
    for (const label of ['c', 'd']) {
      expect(await send(left, large(label))).toMatchObject({ delivery: 'queued_follow_up' });
    }
    await expect(send(left, '!')).rejects.toMatchObject(full);
    expect(await send(right, large('z'))).toMatchObject({ delivery: 'queued_follow_up', turn_count: 0 });

    leftStart.reply({ content: [text('left start finished')] });
    const steering = await fx.primary.request(1);
    expect(userTexts(steering.messages)).toEqual(['left start', large('b')]);
    // One drained steering message freed one slot, neither zero nor two.
    expect(await send(left, large('e'))).toMatchObject({ delivery: 'queued_follow_up', turn_count: 1 });
    await expect(send(left, '!')).rejects.toMatchObject(full);
    steering.reply({ content: [text('steering finished')] });
    const expected = ['left start', large('b')];
    for (const [index, label] of ['a', 'c', 'd', 'e'].entries()) {
      const request = await fx.primary.request(index + 2);
      expected.push(large(label));
      expect(userTexts(request.messages)).toEqual(expected);
      request.reply({ content: [text(`reply ${label}`)] });
    }
    expect(await waitForWorker(fx.runtime, left)).toMatchObject({
      reason: 'ready', members: [{ status: 'idle', turn_count: 6, last_summary: 'reply e' }],
    });
    expect(fx.primary.requests).toHaveLength(6);
    expect(rightProvider.requests).toHaveLength(1);
    expect(await fx.runtime.status(right, MEMBER_ID)).toMatchObject({ status: 'running', turn_count: 0 });
    rightStart.reply({ content: [text('right start finished')] });
    const rightFollowUp = await rightProvider.request(1);
    expect(userTexts(rightFollowUp.messages)).toEqual(['right start', large('z')]);
    rightFollowUp.reply({ content: [text('right finished')] });
    expect(await waitForWorker(fx.runtime, right)).toMatchObject({
      reason: 'ready', members: [{ status: 'idle', turn_count: 2, last_summary: 'right finished' }],
    });
    expect(rightProvider.requests).toHaveLength(2);
  }, 30_000);

  it('meters a cancelled overflow summary to its issuing model without touching the replacement window', async () => {
    const fx = fixture();
    const board = fx.board('usage');
    await fx.runtime.spawn(board, { ...spawnArgs, initialMessage: 'Seed the transcript for overflow recovery.' });
    (await fx.primary.request(0)).reply({ content: [text('Seed complete.')], tokens: 11 });
    expect(await waitForWorker(fx.runtime, board)).toMatchObject({
      reason: 'ready', members: [{ status: 'idle', prompt_usage: { total_tokens: 11 } }],
    });
    await fx.runtime.message(board, { memberId: MEMBER_ID, message: 'Simulate overflow.' });
    (await fx.primary.request(1)).reply({
      content: [], stopReason: 'error', errorMessage: 'context_length_exceeded: maximum context length reached', tokens: 17,
    });
    const lateSummary = await fx.primary.request(2);
    expect(lateSummary).toMatchObject({ modelId: 'boundary-primary', summary: true, signal: { aborted: false } });
    await expect(fx.runtime.switchModel(board, MEMBER_ID, 'secondary')).rejects.toMatchObject({
      code: 'TEAM_CONFLICT', details: { member_id: MEMBER_ID, reason: 'already-running' },
    });

    expect(await fx.runtime.message(board, { memberId: MEMBER_ID, message: 'Replace the failed prompt.' })).toEqual({
      member_id: MEMBER_ID, delivery: 'woken', status: 'running', turn_count: 2,
    });
    const replacement = await fx.primary.request(3);
    expect(lateSummary.signal?.aborted).toBe(true);
    expect(replacement).toMatchObject({ modelId: 'boundary-primary', summary: false });
    replacement.reply({ content: [text('Replacement completed.')], tokens: 7 });
    expect(await waitForWorker(fx.runtime, board)).toMatchObject({
      reason: 'ready', members: [{ status: 'idle', usage: { total_tokens: 35 }, prompt_usage: { total_tokens: 7 } }],
    });
    expect(await fx.runtime.switchModel(board, MEMBER_ID, 'secondary')).toMatchObject({
      previous_model_alias: 'primary', model_alias: 'secondary', status: 'idle',
    });

    const lateText = 'Late paid summary must never be replayed.';
    lateSummary.reply({ content: [text(lateText)], tokens: 37 });
    const current = async () => await fx.runtime.status(board, MEMBER_ID) as MemberSnapshot;
    await expect.poll(async () => (await current()).usage.total_tokens, { timeout: 5_000 }).toBe(72);
    const afterLate = await current();
    expect(afterLate).toMatchObject({
      model_alias: 'secondary', status: 'idle', turn_count: 3, last_summary: 'Replacement completed.',
      prompt_usage: { total_tokens: 7 },
      usage_by_model: [{ model_alias: 'primary', requests: 4, total_tokens: 72, cost_usd: expect.closeTo(0.000072, 10) }],
    });
    expect(afterLate).not.toHaveProperty('compaction_count');

    await fx.runtime.message(board, { memberId: MEMBER_ID, message: 'Use the new model.' });
    const switched = await fx.primary.request(4);
    expect(switched).toMatchObject({ modelId: 'boundary-secondary', summary: false });
    expect(userTexts(switched.messages)).toContain('Replace the failed prompt.');
    expect(JSON.stringify(switched.messages)).not.toContain(lateText);
    switched.reply({ content: [text('New model completed.')], tokens: 13 });
    expect(await waitForWorker(fx.runtime, board)).toMatchObject({
      reason: 'ready', members: [{
        status: 'idle', turn_count: 4, last_summary: 'New model completed.',
        usage: { total_tokens: 85 }, prompt_usage: { total_tokens: 13 },
        usage_by_model: [
          { model_alias: 'primary', requests: 4, total_tokens: 72 },
          { model_alias: 'secondary', requests: 1, total_tokens: 13 },
        ],
      }],
    });
    expect(fx.primary.requests).toHaveLength(5);
  }, 30_000);
});

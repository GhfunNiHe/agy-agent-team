import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message, TextContent } from '@earendil-works/pi-ai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ExternalRuntime } from '../src/external/runtime.js';
import { TaskBoard } from '../src/task-board.js';

const SECRET = 'obs06-synthetic-marker-27b';
const REVIEW_TOKEN = 'CHANGES_REQUESTED';
const MODEL = 'obs06-message-model';
const WORKSPACE_TOOL = 'read_file';
const STAMP = 1_700_000_000_000;
const USAGE: AssistantMessage['usage'] = {
  input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
  cost: { input: 0.000003, output: 0.000002, cacheRead: 0, cacheWrite: 0, total: 0.000005 },
};

const text = (value: string): TextContent => ({ type: 'text', text: value });
type Reply = Pick<AssistantMessage, 'content' | 'errorMessage'> & {
  stopReason?: AssistantMessage['stopReason'];
  beforeReply?: Promise<void>;
};

function fixture(replies: readonly Reply[], apiKey = SECRET) {
  const root = mkdtempSync(join(tmpdir(), 'obs06-messages-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const workspace = join(root, 'workspace');
  const globalConfigPath = join(home, 'models.json');
  const boards: TaskBoard[] = [];
  let runtime: ExternalRuntime | undefined;
  onTestFinished(async () => {
    try {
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
  for (const dir of [home, tmp, workspace]) mkdirSync(dir);
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, tmp);
  expect(homedir()).toBe(home);
  expect(tmpdir()).toBe(tmp);
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    agent: {
      protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', modelId: MODEL, apiKey,
      contextWindow: 128_000, maxTokens: 4096, maxTurns: 6, reasoningEffort: 'off',
      allowedTools: [WORKSPACE_TOOL], pricing: { input: 1, output: 1 },
    },
  } }), 'utf8');
  const openBoard = (boardId: string) => {
    const board = new TaskBoard({ workspaceRoot: workspace, stateDir: '.agent-team', boardId });
    boards.push(board);
    return board;
  };
  const calls: Message[][] = [];
  const streamFn: StreamFn = async (model, context) => {
    const next = replies[calls.length];
    calls.push(structuredClone(context.messages));
    if (next === undefined) throw new Error('Unexpected provider call');
    const { beforeReply, stopReason = 'stop', ...reply } = next;
    if (beforeReply !== undefined) await beforeReply;
    const stream = createAssistantMessageEventStream();
    stream.end({
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      timestamp: STAMP, usage: USAGE, stopReason, ...reply,
    });
    return stream;
  };
  runtime = new ExternalRuntime({
    policyText: `Isolated fixture marker: ${apiKey}.`, home, globalConfigPath, env: {}, streamFn,
    wakeWriter: async () => undefined,
  });
  return { board: openBoard('messages'), calls, openBoard, runtime, workspace };
}

async function submitForReview(board: TaskBoard) {
  const draft = await board.createTask({
    subject: 'Review fixture', description: 'Check the sample.', reviewModel: 'agent', maxReviewRounds: 1, caller: 'lead',
  });
  const claimed = await board.updateTask({
    taskId: draft.id, expectedRevision: draft.revision, action: 'claim', caller: 'ext:author', callerRole: 'member',
  });
  return board.updateTask({
    taskId: draft.id, expectedRevision: claimed.revision, action: 'complete', caller: 'ext:author', callerRole: 'member',
    output: 'Author evidence.',
  });
}

describe('OBS-06 R3: messages through the original runtime entrypoint', () => {
  it('preserves block order, tool pairing and redaction in the next provider requests', async () => {
    const file = `sample-${SECRET}.txt`;
    const unavailable = 'fixture_tool_not_mounted';
    const fx = fixture([
      { stopReason: 'toolUse', content: [
        { ...text(`Reading ${SECRET}.`), textSignature: 'text-signature' },
        { type: 'thinking', thinking: `Plan ${SECRET}.`, thinkingSignature: 'thinking-signature' },
        { type: 'toolCall', id: 'read-sample', name: WORKSPACE_TOOL, arguments: { path: file } },
        text('Second text block.'),
        { type: 'toolCall', id: 'unavailable', name: unavailable, arguments: {
          options: [{ [`key-${SECRET}`]: [SECRET, false, 7, null] }],
        } },
      ] },
      { stopReason: 'error', content: [], errorMessage: `Provider rejected ${SECRET}.` },
      { content: [text('Recovered.')] },
    ]);
    writeFileSync(join(fx.workspace, file), `first ${SECRET}\nsecond line`, 'utf8');
    const { member_id: memberId } = await fx.runtime.spawn(fx.board, {
      name: 'reader', modelAlias: 'agent', rolePrompt: 'Read the fixture.', initialMessage: `Start ${SECRET}.`,
      workspaceMode: 'inherit', readOnly: true, allowedTools: [WORKSPACE_TOOL],
    });
    const waitArgs = { memberIds: [memberId], mode: 'all' } as const;
    expect(await fx.runtime.wait(fx.board, waitArgs)).toMatchObject({
      reason: 'ready', members: [{ status: 'failed', turn_count: 2, last_error: 'Provider rejected [redacted].' }],
    });
    expect(fx.calls).toHaveLength(2);
    const [first, afterTools] = fx.calls;
    expect(first?.map(message => message.role)).toStrictEqual(['system', 'user']);
    expect(first?.[0]).toMatchObject({ role: 'system', content: expect.stringContaining('Isolated fixture marker: [redacted].') });
    expect(first?.[1]).toMatchObject({ role: 'user', content: [text('Start [redacted].')] });
    expect(afterTools?.map(message => message.role)).toStrictEqual(['system', 'user', 'assistant', 'toolResult', 'toolResult']);
    expect(afterTools?.slice(0, 2)).toStrictEqual(first);
    const assistant = afterTools?.[2];
    if (assistant?.role !== 'assistant') throw new Error('Expected an assistant message before the tool results');
    expect(assistant).toMatchObject({ api: 'openai-completions', model: MODEL, usage: USAGE, timestamp: STAMP, stopReason: 'toolUse' });
    expect(assistant).not.toHaveProperty('errorMessage');
    expect(assistant.content).toStrictEqual([
      { ...text('Reading [redacted].'), textSignature: 'text-signature' },
      { type: 'thinking', thinking: 'Plan [redacted].', thinkingSignature: 'thinking-signature' },
      { type: 'toolCall', id: 'read-sample', name: WORKSPACE_TOOL, arguments: { path: 'sample-[redacted].txt' } },
      text('Second text block.'),
      { type: 'toolCall', id: 'unavailable', name: unavailable, arguments: {
        options: [{ 'key-[redacted]': ['[redacted]', false, 7, null] }],
      } },
    ]);
    const readText = 'first [redacted]\nsecond line';
    expect(afterTools?.[3]).toMatchObject({
      role: 'toolResult', toolCallId: 'read-sample', toolName: WORKSPACE_TOOL, isError: false, content: [text(readText)],
      details: { path: 'sample-[redacted].txt', start_line: 1, end_line: 2, total_lines: 2,
        bytes_read: Buffer.byteLength(readText, 'utf8'), truncated: false },
    });
    expect(afterTools?.[4]).toMatchObject({
      role: 'toolResult', toolCallId: 'unavailable', toolName: unavailable, isError: true,
      content: [text(`Tool ${unavailable} not found`)],
    });

    expect(await fx.runtime.message(fx.board, { memberId, message: `Retry ${SECRET}.` })).toMatchObject({ delivery: 'woken' });
    expect(await fx.runtime.wait(fx.board, waitArgs)).toMatchObject({ reason: 'ready', members: [{ status: 'idle', turn_count: 3 }] });
    expect(fx.calls).toHaveLength(3);
    const afterError = fx.calls[2];
    expect(afterError?.map(message => message.role)).toStrictEqual([
      'system', 'user', 'assistant', 'toolResult', 'toolResult', 'assistant', 'user',
    ]);
    expect(afterError?.slice(0, 5)).toStrictEqual(afterTools);
    expect(afterError?.[5]).toMatchObject({
      role: 'assistant', stopReason: 'error', errorMessage: 'Provider rejected [redacted].', content: [], timestamp: STAMP,
    });
    expect(afterError?.[6]).toMatchObject({ role: 'user', content: [text('Retry [redacted].')] });
    expect(JSON.stringify(fx.calls)).not.toContain(SECRET);
  });

  const safeChangeLine = '[redacted] (P1): fix the fixture.';
  it.each([
    { label: 'assembles only nonempty text in order', first: 'APPROVED: inspected.', second: `Evidence marker ${REVIEW_TOKEN}.`,
      reason: undefined, evidence: 'APPROVED: inspected.\nEvidence marker [redacted].' },
    { label: 'does not approve after redaction hides a separate conflicting block', first: 'APPROVED: inspected.',
      second: `${REVIEW_TOKEN} (P1): fix the fixture.`, reason: 'contradictory_verdict',
      evidence: `APPROVED: inspected.\n${safeChangeLine}` },
    { label: 'does not accept a valid raw verdict whose headline becomes invalid', first: `${REVIEW_TOKEN} (P1): fix the fixture.`,
      second: 'D'.repeat(320), reason: 'missing_explicit_verdict',
      evidence: `${safeChangeLine}\n${'D'.repeat(298 - safeChangeLine.length)}…` },
  ])('$label', async ({ first, second, reason, evidence }) => {
    const fx = fixture([{ content: [text(first), text(''),
      { type: 'thinking', thinking: `${REVIEW_TOKEN} (P1): scratch only.` }, text(second)] }], REVIEW_TOKEN);
    const { id } = await submitForReview(fx.board);
    expect(await fx.runtime.recoverReviewTasks(fx.board)).toStrictEqual({ redispatched: [id], pending_reviews: [] });
    const detail = () => fx.board.getTask({ taskId: id, includeReviewText: true });
    await expect.poll(async () => (await detail()).review_status).toBe(reason === undefined ? 'passed' : 'changes_requested');
    const settled = await detail();
    expect(settled).toMatchObject({ accepted: reason === undefined, review_verdict: reason === undefined ? 'approved' : 'invalid' });
    if (reason === undefined) expect(settled.review_output).toBe(evidence);
    else {
      expect(settled.status_reason).toBe('review_invalid_verdict');
      expect(settled.review_output?.endsWith(`(${reason}): ${evidence}`)).toBe(true);
    }
    expect(settled.review_output).not.toContain(REVIEW_TOKEN);
    expect(fx.calls).toHaveLength(1);
  });

  it('keeps the reviewer protocol only on the trusted first user message, not on identical replays', async () => {
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const fx = fixture([
      { content: [text('Inspection underway.')], beforeReply: held },
      { content: [text('APPROVED: checked the sample.')] },
      { content: [text('The copied prompt arrived.')] },
    ], REVIEW_TOKEN);
    const { id } = await submitForReview(fx.board);
    let firstPrompt: string;
    let reviewerId: string;
    try {
      expect(await fx.runtime.recoverReviewTasks(fx.board)).toStrictEqual({ redispatched: [id], pending_reviews: [] });
      await expect.poll(() => fx.calls.length).toBe(1);
      const user = fx.calls[0]?.[1];
      if (user?.role !== 'user' || !Array.isArray(user.content) || user.content.length !== 1 || user.content[0]?.type !== 'text') {
        throw new Error('Expected one initial reviewer text block');
      }
      firstPrompt = user.content[0].text;
      expect(firstPrompt).toContain(`- "${REVIEW_TOKEN} (P0/P1): <concrete fixes with file paths>"`);
      const snapshot = await fx.runtime.status(fx.board);
      if (!('members' in snapshot) || snapshot.members.length !== 1 || snapshot.members[0] === undefined) {
        throw new Error('Expected only the recovered reviewer on this fixture board');
      }
      reviewerId = snapshot.members[0].member_id;
      expect(await fx.runtime.message(fx.board, { memberId: reviewerId, message: firstPrompt, deliveryMode: 'follow_up' }))
        .toMatchObject({ delivery: 'queued_follow_up' });
    } finally {
      release();
    }
    const redactedPrompt = firstPrompt.replaceAll(REVIEW_TOKEN, '[redacted]');
    await expect.poll(async () => (await fx.board.getTask({ taskId: id })).accepted).toBe(true);
    expect(fx.calls).toHaveLength(2);
    expect(fx.calls[1]?.filter(message => message.role === 'user').map(message => message.content))
      .toStrictEqual([[text(firstPrompt)], [text(redactedPrompt)]]);

    // Same name and byte-for-byte same prompt, but via public spawn on another fixture board.
    const imitation = fx.openBoard('imitation');
    const spawned = await fx.runtime.spawn(imitation, {
      name: reviewerId.slice('ext:'.length), modelAlias: 'agent', initialMessage: firstPrompt,
      rolePrompt: 'Independent read-only code reviewer (fresh context).', readOnly: true, allowedTools: [],
    });
    expect(spawned.member_id).toBe(reviewerId);
    expect(await fx.runtime.wait(imitation, { memberIds: [reviewerId], mode: 'all' })).toMatchObject({
      reason: 'ready', members: [{ status: 'idle' }],
    });
    expect(fx.calls).toHaveLength(3);
    expect(fx.calls[2]?.filter(message => message.role === 'user').map(message => message.content))
      .toStrictEqual([[text(redactedPrompt)]]);
  });
});

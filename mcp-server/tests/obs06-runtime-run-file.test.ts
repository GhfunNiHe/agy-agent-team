import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { SpawnMemberArgs } from '../src/external/runtime.js';
import { TaskBoard } from '../src/task-board.js';
import { TeamError } from '../src/types.js';
import type { TeamErrorCode } from '../src/types.js';

const NAME = 'run-file-worker';
const MEMBER_ID = `ext:${NAME}`;
const MEMBER_HASH = createHash('sha256').update(MEMBER_ID, 'utf8').digest('hex');
const RUN_FILENAME = `ext%3A${NAME}-${MEMBER_HASH.slice(0, 12)}.jsonl`;
// Also use the synthetic key as a tool name. The spawned event receives that
// array unredacted, so this exercises record redaction beyond the reply summary.
const SECRET = 'read_file';
const REPLY_TAIL = "\r\n路径 C:\\fixture\\notes.txt 🧪";
const ORIGINAL_REPLY = `初次响应 ${SECRET}${REPLY_TAIL}`;
const REDACTED_REPLY = `初次响应 [redacted]${REPLY_TAIL}`;
const LOCK_SENTINEL = 'synthetic lock blocker';
const SPAWN: SpawnMemberArgs = {
  name: NAME, modelAlias: 'agent', rolePrompt: 'Work on the fixture.', initialMessage: 'Begin here.',
  workspaceMode: 'inherit', readOnly: true, allowedTools: [SECRET], maxTurns: 4,
};
const RESUME = { memberId: MEMBER_ID, modelAlias: 'agent', rolePrompt: 'Resume the fixture.' };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'obs06-run-file-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const workspace = join(root, 'workspace');
  const globalConfigPath = join(home, 'models.json');
  const runtimes: ExternalRuntime[] = [];
  let boardToClose: TaskBoard | undefined;
  onTestFinished(async () => {
    try {
      for (const runtime of runtimes) await runtime.close();
    } finally {
      try {
        await boardToClose?.close();
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  for (const dir of [home, tmp, workspace]) mkdirSync(dir);
  // The runtime's Web redactor also resolves configuration from os.homedir().
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'APPDATA']) vi.stubEnv(key, home);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, tmp);
  expect(homedir()).toBe(home);
  expect(tmpdir()).toBe(tmp);
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    agent: {
      protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', modelId: 'obs06-run-file-model',
      apiKey: SECRET, allowedTools: [SECRET], maxTurns: 4, contextWindow: 128_000, maxTokens: 4096,
      reasoningEffort: 'off', pricing: { input: 1, output: 1 },
    },
  } }), 'utf8');
  const board = new TaskBoard({ workspaceRoot: workspace, boardId: 'run-file', stateDir: '.agent-team' });
  boardToClose = board;
  const boardDir = join(board.stateDir, board.boardId);
  const externalDir = join(boardDir, 'external');
  const runPath = join(externalDir, RUN_FILENAME);

  function openRuntime(text = 'Unexpected provider call.', beforeReply?: Promise<void>) {
    const calls: Message[][] = [];
    const streamFn: StreamFn = async (model, context) => {
      calls.push(structuredClone(context.messages));
      if (beforeReply !== undefined) await beforeReply;
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now(),
        usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
          cost: { input: 0.000003, output: 0.000002, cacheRead: 0, cacheWrite: 0, total: 0.000005 } },
      };
      stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    };
    const runtime = new ExternalRuntime({
      policyText: 'Isolated run-file fixture.', home, globalConfigPath, env: {}, streamFn,
      wakeWriter: async () => undefined,
    });
    runtimes.push(runtime);
    return { runtime, calls };
  }

  function blockExecutionSnapshotWrite() {
    // This file blocks only publication of this fixture member's snapshot. A
    // previously written termination snapshot is still readable for authorization.
    const instances = join(boardDir, 'instances');
    mkdirSync(instances, { recursive: true });
    const lockPath = join(instances, `${MEMBER_HASH.slice(0, 32)}.json.lock`);
    writeFileSync(lockPath, LOCK_SENTINEL, { encoding: 'utf8', flag: 'wx' });
    return lockPath;
  }

  return { root, board, externalDir, runPath, openRuntime, blockExecutionSnapshotWrite };
}

type Fixture = ReturnType<typeof fixture>;

function parseEvents(bytes: Buffer, events: readonly string[]) {
  expect(bytes.at(-1)).toBe(0x0a);
  expect(bytes.includes(0x0d)).toBe(false);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  expect(text).not.toContain(SECRET);
  // Remove exactly the final LF, not empty or malformed records in the body.
  const rows = text.slice(0, -1).split('\n').map((line, index) => {
    expect(Buffer.byteLength(line, 'utf8') + 1, `JSONL row ${index + 1}, including LF`).toBeLessThanOrEqual(4096);
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Expected a JSONL object on row ${index + 1}`);
    }
    const row = value as Record<string, unknown>;
    expect(row.member_id).toBe(MEMBER_ID);
    expect(typeof row.ts).toBe('string');
    return row;
  });
  expect(rows.map(({ event }) => event)).toStrictEqual(events);
  return rows;
}

async function expectTeamError(call: Promise<unknown>, code: TeamErrorCode, message: string, details: object) {
  const error = await call.then(
    () => { throw new Error(`Expected rejection: ${code}`); },
    (reason: unknown) => reason,
  );
  if (!(error instanceof TeamError)) throw error;
  expect({ code: error.code, message: error.message, details: error.details }).toStrictEqual({ code, message, details });
}

async function expectIdle(fx: Fixture, runtime: ExternalRuntime) {
  const result = await runtime.wait(fx.board, { memberIds: [MEMBER_ID], mode: 'all' });
  expect(result.reason).toBe('ready');
  expect(result.members).toHaveLength(1);
  expect(result.members[0]).toMatchObject({ member_id: MEMBER_ID, status: 'idle' });
}

async function createTerminatedRun(fx: Fixture) {
  const { runtime, calls } = fx.openRuntime(ORIGINAL_REPLY);
  expect(await runtime.spawn(fx.board, SPAWN)).toMatchObject({ member_id: MEMBER_ID, status: 'running' });
  await expectIdle(fx, runtime);
  expect(await runtime.kill(fx.board, MEMBER_ID)).toMatchObject({ member_id: MEMBER_ID, status: 'killed' });
  await runtime.close();
  expect(calls).toHaveLength(1);
  expect(readdirSync(fx.externalDir)).toStrictEqual([RUN_FILENAME]);
  const bytes = readFileSync(fx.runPath);
  const [spawned, turn, end, killed] = parseEvents(bytes, ['spawned', 'turn', 'run_end', 'killed']);
  expect(spawned).toMatchObject({ allowed_tools: ['[redacted]'] });
  expect(turn).toMatchObject({ turn: 1, stop_reason: 'stop' });
  expect(end).toMatchObject({ summary: REDACTED_REPLY, stop_reason: 'stop' });
  expect(killed).toMatchObject({ turn_count: 1, workspace_removed: false });
  return bytes;
}

function appendedBytes(fx: Fixture, prefix: Buffer) {
  expect(readdirSync(fx.externalDir)).toStrictEqual([RUN_FILENAME]);
  const bytes = readFileSync(fx.runPath);
  expect(bytes.subarray(0, prefix.length)).toStrictEqual(prefix);
  return bytes.subarray(prefix.length);
}

describe('OBS-06 R4: run records through the original runtime entrypoint', () => {
  it('rejects a fresh runtime spawning the same name without sending a request or touching the old record', async () => {
    const fx = fixture();
    const prefix = await createTerminatedRun(fx);
    const { runtime, calls } = fx.openRuntime();
    await expectTeamError(runtime.spawn(fx.board, SPAWN), 'TEAM_EXTERNAL_MEMBER_EXISTS',
      `external teammate ${MEMBER_ID} already has a run record in this board; spawn it under another name`,
      { member_id: MEMBER_ID, reason: 'existing-run-record', record_path: fx.runPath });
    expect(await runtime.status(fx.board)).toStrictEqual({ members: [] });
    await runtime.close();
    expect(calls).toStrictEqual([]);
    expect(readdirSync(fx.externalDir)).toStrictEqual([RUN_FILENAME]);
    expect(readFileSync(fx.runPath)).toStrictEqual(prefix);
  });

  it('appends an authorized resume at the same path, in order, and drains through close', async () => {
    const fx = fixture();
    const prefix = await createTerminatedRun(fx);
    let finishReply!: () => void;
    const beforeReply = new Promise<void>(resolve => { finishReply = resolve; });
    const { runtime, calls } = fx.openRuntime(`继续响应 ${SECRET}`, beforeReply);
    try {
      // The old run's real termination evidence authorizes this call. Hold the
      // provider result until the resume receipt so no scheduler race can order the rows.
      expect(await runtime.resumeInterruptedMember(fx.board, RESUME)).toMatchObject({
        member_id: MEMBER_ID, status: 'running', resumed_tasks: [], resumed_messages: 2,
      });
    } finally {
      finishReply();
    }
    await expectIdle(fx, runtime);
    await runtime.close();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.at(-1)?.role).toBe('user');
    expect(JSON.stringify(calls[0])).toContain('Assistant: 初次响应 [redacted]');
    const [spawned, resumed, turn, end, killed] = parseEvents(appendedBytes(fx, prefix), [
      'spawned', 'resumed', 'turn', 'run_end', 'killed',
    ]);
    expect(spawned).toMatchObject({ model_alias: 'agent', workspace_mode: 'inherit', allowed_tools: ['[redacted]'] });
    expect(resumed).toMatchObject({ resumed_tasks: [], resumed_messages: 2 });
    expect(turn).toMatchObject({ turn: 1, stop_reason: 'stop' });
    expect(end).toMatchObject({ summary: '继续响应 [redacted]', stop_reason: 'stop' });
    expect(killed).toMatchObject({ turn_count: 1, workspace_removed: false });
  });

  it('refuses a hard-linked run record on both spawn and authorized resume without altering either name', async () => {
    const fx = fixture();
    const prefix = await createTerminatedRun(fx);
    const alias = join(fx.root, 'linked-record.jsonl');
    linkSync(fx.runPath, alias);
    expect(lstatSync(fx.runPath).nlink).toBe(2);
    const { runtime, calls } = fx.openRuntime();
    const details = { path: fx.runPath, reason: 'unsafe-run-record' };
    const message = 'the external teammate run record is not a regular file';
    await expectTeamError(runtime.spawn(fx.board, SPAWN), 'TEAM_STATE_CORRUPT', message, details);
    await expectTeamError(runtime.resumeInterruptedMember(fx.board, RESUME), 'TEAM_STATE_CORRUPT', message, details);
    expect(await runtime.status(fx.board)).toStrictEqual({ members: [] });
    await runtime.close();
    expect(calls).toStrictEqual([]);
    expect(readdirSync(fx.externalDir)).toStrictEqual([RUN_FILENAME]);
    expect(lstatSync(fx.runPath).nlink).toBe(2);
    expect(readFileSync(fx.runPath)).toStrictEqual(prefix);
    expect(readFileSync(alias)).toStrictEqual(prefix);
  });

  it.each(['spawn', 'resume'] as const)('cleans up after %s fails to persist execution evidence', async (mode) => {
    const fx = fixture();
    const prefix = mode === 'resume' ? await createTerminatedRun(fx) : null;
    const lockPath = fx.blockExecutionSnapshotWrite();
    const { runtime, calls } = fx.openRuntime();
    await expectTeamError(prefix === null ? runtime.spawn(fx.board, SPAWN) : runtime.resumeInterruptedMember(fx.board, RESUME),
      'TEAM_CONFLICT', `external teammate ${MEMBER_ID} cannot start: its execution evidence could not be persisted`,
      { member_id: MEMBER_ID, reason: 'execution-evidence-unavailable' });
    expect(await runtime.status(fx.board)).toStrictEqual({ members: [] });
    await runtime.close();
    expect(calls).toStrictEqual([]);
    expect(readFileSync(lockPath, 'utf8')).toBe(LOCK_SENTINEL);
    if (prefix === null) {
      expect(readdirSync(fx.externalDir)).toStrictEqual([]);
    } else {
      // The failed restoration closes/drains but never discards an existing run.
      parseEvents(appendedBytes(fx, prefix), ['spawned']);
    }
  });
});

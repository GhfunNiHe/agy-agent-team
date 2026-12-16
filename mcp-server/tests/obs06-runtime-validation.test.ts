import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { MessageMemberArgs, ResumeInterruptedMemberArgs, SpawnMemberArgs } from '../src/external/runtime.js';
import { TaskBoard } from '../src/task-board.js';
import { TeamError } from '../src/types.js';
import type { TeamErrorCode } from '../src/types.js';

const INVALID = 'TEAM_INVALID_ARGUMENT';
const EFFORT = 'reasoning_effort must be off, low, medium, high, xhigh or max.';
const MEMBER_ID = 'member_id must look like ext:<name>';
const NOT_FOUND = 'The requested external teammate is not registered on this board.';
const REVIEW = 'A reviewer requires a pinned task revision, worker and fresh read-only context.';
const REPLY = 'Synthetic reply.';
const BOARD_TOOLS = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update', 'team_member_message'];

const spawnArgs: SpawnMemberArgs = {
  name: 'member', modelAlias: 'worker', rolePrompt: 'Work on the fixture.', initialMessage: 'Begin here.',
};
const reviewArgs = { reviewTaskId: ' task-1 ', reviewWorkerId: ' orphan:task-1 ', reviewTaskRevision: 1, readOnly: true };
const paddedText = ' \t' + '文'.repeat(16_380) + ' \n';

interface ProviderCall {
  modelId: string;
  tools: string[];
  userText: string[];
  systemPrompt: string;
  effort: string | undefined;
  finish: () => void;
}

function fixture(hold = false) {
  const root = mkdtempSync(join(tmpdir(), 'obs06-validation-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const workspace = join(root, 'workspace');
  const modelsPath = join(home, 'models.json');
  const runtimes: ExternalRuntime[] = [];
  let boardToClose: TaskBoard | undefined;
  onTestFinished(async () => {
    try {
      for (const runtime of runtimes) await runtime.close();
      await boardToClose?.close();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
  for (const dir of [home, tmp, workspace]) mkdirSync(dir);
  // The runtime's model/Web redactors can also consult os.homedir().
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, tmp);
  expect(homedir()).toBe(home);
  expect(tmpdir()).toBe(tmp);
  const board = new TaskBoard({ workspaceRoot: workspace, boardId: 'validation', stateDir: '.agent-team' });
  boardToClose = board;
  const boardDir = join(board.stateDir, board.boardId);
  mkdirSync(boardDir, { recursive: true }); // resume takes its lock before validating arguments
  const externalDir = join(boardDir, 'external');
  const runRecords = () => existsSync(externalDir) ? readdirSync(externalDir)
    .filter((name) => name.endsWith('.jsonl')).sort()
    .map((name) => ({ name, content: readFileSync(join(externalDir, name)) })) : [];

  const model = {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', apiKey: 'fixture-value-012345',
    contextWindow: 128_000, maxTokens: 4096, maxTurns: 2, pricing: { input: 1, output: 1 },
  };
  const validModels = JSON.stringify({ models: {
    worker: { ...model, modelId: 'synthetic-worker', reasoningEffort: 'low',
      allowedTools: ['list_dir', 'run_command', 'read_file', 'edit_file'] },
    limited: { ...model, modelId: 'synthetic-limited', allowedTools: ['read_file'] },
  } });
  const writeModels = (document = validModels) => writeFileSync(modelsPath, document, 'utf8');
  writeModels();

  function newRuntime() {
    const calls: ProviderCall[] = [];
    let started: (call: ProviderCall) => void = () => undefined;
    const firstCall = new Promise<ProviderCall>((resolve) => { started = resolve; });
    const streamFn: StreamFn = (descriptor, context, options) => {
      const stream = createAssistantMessageEventStream();
      let finished = false;
      const complete = (aborted: boolean) => {
        if (finished) return;
        finished = true;
        options?.signal?.removeEventListener('abort', abort);
        const message: AssistantMessage = {
          role: 'assistant', api: descriptor.api, provider: descriptor.provider, model: descriptor.id,
          content: aborted ? [] : [{ type: 'text', text: REPLY }],
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
            cost: { input: 0.00001, output: 0.000005, cacheRead: 0, cacheWrite: 0, total: 0.000015 } },
          stopReason: aborted ? 'aborted' : 'stop', timestamp: Date.now(),
        };
        stream.end(message);
      };
      const abort = () => complete(true);
      if (options?.signal?.aborted) abort();
      else options?.signal?.addEventListener('abort', abort, { once: true });
      const call: ProviderCall = {
        modelId: descriptor.id, tools: getCurrentTools(context.messages).map(({ name }) => name),
        userText: context.messages.flatMap((message) => message.role !== 'user' ? [] :
          typeof message.content === 'string' ? [message.content] :
            message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])),
        systemPrompt: getCurrentSystemPrompt(context.messages), effort: options?.reasoning, finish: () => complete(false),
      };
      calls.push(call);
      started(call);
      if (!hold) call.finish();
      return stream;
    };
    const runtime = new ExternalRuntime({ policyText: 'Synthetic fixture policy.', home, globalConfigPath: modelsPath,
      env: {}, streamFn, wakeWriter: async () => undefined });
    runtimes.push(runtime);
    return { runtime, calls, firstCall };
  }
  return { board, modelsPath, writeModels, runRecords, newRuntime, ...newRuntime() };
}

async function rejectsWith(call: Promise<unknown>, code: TeamErrorCode, message: string, details: object = {}) {
  const error: unknown = await call.then(
    () => { throw new Error(`Expected rejection: ${code}: ${message}`); },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TeamError);
  if (!(error instanceof TeamError)) throw error;
  expect({ code: error.code, message: error.message, details: error.details }).toStrictEqual({ code, message, details });
}

type Fixture = ReturnType<typeof fixture>;

async function expectNoNewRun(fx: Fixture, previousRecords: ReturnType<Fixture['runRecords']> = []) {
  expect(await fx.runtime.status(fx.board)).toStrictEqual({ members: [] });
  expect(fx.calls).toStrictEqual([]);
  expect(fx.runRecords()).toStrictEqual(previousRecords);
}

async function settled(fx: Fixture, memberId: string) {
  const result = await fx.runtime.wait(fx.board, { memberIds: [memberId], mode: 'all' });
  expect(result.reason).toBe('ready');
  expect(result.members).toHaveLength(1);
  const member = result.members[0]!;
  expect(member.status).toBe('idle');
  return member;
}

type InvalidSpawn = [label: string, changes: Record<string, unknown>, message: string, details?: object];
const invalidSpawn: InvalidSpawn[] = [
  ['unknown key before invalid name', { name: ' ', stray: true }, 'spawn does not accept the argument stray', { field: 'stray' }],
  ['internal renderedReview cannot be forged', { ...reviewArgs, renderedReview: true },
    'spawn does not accept the argument renderedReview', { field: 'renderedReview' }],
  ...[' member ', 'a'.repeat(65)].map((name): InvalidSpawn => [name.length === 65 ? '65-char name' : 'padded name', { name },
    'name must be 1-64 characters of letters, digits, dot, dash or underscore and start with a letter or digit', { field: 'name' }]),
  ['raw model alias length', { modelAlias: ' ' + 'a'.repeat(256) },
    'model_alias must be a configured model alias', { field: 'model_alias' }],
  ['whitespace model alias reaches registry', { modelAlias: ' \t ' }, 'model_alias must be a non-empty string', { field: 'model_alias' }],
  ...([['rolePrompt', 'role_prompt'], ['initialMessage', 'initial_message']] as const).flatMap(([key, field]) => [
    ['blank', ' \t\n '], ['over raw limit', paddedText + ' '],
  ].map(([label, value]): InvalidSpawn => [`${field} ${label}`, { [key]: value }, `${field} must be 1-16384 characters`, { field }])),
  ['unknown workspace mode', { workspaceMode: 'detached' }, 'workspace_mode must be inherit or worktree', { field: 'workspace_mode' }],
  ['non-boolean role lock', { readOnly: 'true' }, 'read_only must be a boolean', { field: 'read_only' }],
  ['non-boolean auto-claim', { autoClaim: 1 }, 'auto_claim must be a boolean', { field: 'auto_claim' }],
  ['unknown context mode', { contextMode: 'inherit' }, 'context_mode must be fresh or fork', { field: 'context_mode' }],
  ['blank fork source even in fresh context', { forkFromMemberId: ' \t ' },
    'fork_from_member_id must be a non-empty string', { field: 'fork_from_member_id' }],
  ['a tool array is mandatory when explicit', { allowedTools: 'read_file' },
    'allowed_tools must be an array of workspace tool names', { field: 'allowed_tools' }],
  ['tool name before turn effort', { allowedTools: ['team_task_get'], reasoningEffort: 'turbo' },
    'allowed_tools may only contain read_file, edit_file, write_file, run_command, list_dir, grep_search, find_files, git_status, git_diff, web_fetch, web_search, team_send_message',
    { field: 'allowed_tools' }],
  ['model-only minimal effort', { reasoningEffort: 'minimal' }, EFFORT],
  ['turn effort does not trim', { reasoningEffort: ' high ' }, EFFORT],
  ...([
    ['maxTurns', 'max_turns', 'must be a positive integer no larger than 1000', [0, 1001, 1.5, NaN, Infinity, '1']],
    ['maxTotalTokens', 'max_total_tokens', 'must be a positive integer', [0, -1, 1.5, 2 ** 53, NaN, Infinity, '1']],
    ['maxCostUsd', 'max_cost_usd', 'must be a positive finite number', [0, -0.125, NaN, Infinity, '1']],
  ] as const).flatMap(([key, field, problem, values]) => values.map((value): InvalidSpawn => [
    `${field} rejects ${JSON.stringify(typeof value)} ${String(value)}`, { [key]: value }, `${field} ${problem}`, { field },
  ])),
  ...Object.entries({
    'missing task id': { reviewTaskId: undefined }, 'missing worker id': { reviewWorkerId: undefined },
    'missing revision': { reviewTaskRevision: undefined }, 'blank task id': { reviewTaskId: ' \t ' },
    'blank worker id': { reviewWorkerId: '  ' }, 'zero revision': { reviewTaskRevision: 0 },
    'fractional revision': { reviewTaskRevision: 1.5 }, 'unsafe revision': { reviewTaskRevision: 2 ** 53 },
    'writable role before tools and effort': { readOnly: false, allowedTools: false, reasoningEffort: 'turbo' },
    'worktree not inherit': { workspaceMode: 'worktree' }, 'fork not fresh': { contextMode: 'fork' },
    'auto-claim opt-in': { autoClaim: true },
  }).map(([label, changes]): InvalidSpawn => [`review: ${label}`, { ...reviewArgs, ...changes }, REVIEW]),
  ['non-function streamFn', { streamFn: 42 }, 'streamFn must be a function', { field: 'streamFn' }],
  ['blank toolWorkspaceRoot', { toolWorkspaceRoot: ' \t\n ' },
    'toolWorkspaceRoot must be a non-empty string', { field: 'toolWorkspaceRoot' }],
];

describe('OBS-06 R1: runtime validation through the original façade', () => {
  it.each(invalidSpawn)('rejects %s without reserving or starting a member', async (_label, changes, message, details) => {
    const fx = fixture();
    // Simulate untyped inputs without replacing the actual ExternalRuntime method.
    await rejectsWith(fx.runtime.spawn(fx.board, { ...spawnArgs, ...changes }), INVALID, message, details);
    await expectNoNewRun(fx);
  });

  it('validates ordinary spawn before loading its configuration', async () => {
    const fx = fixture();
    fx.writeModels('[]');
    await rejectsWith(fx.runtime.spawn(fx.board, [] as unknown as SpawnMemberArgs), INVALID,
      'spawn arguments must be an object', { field: 'args' });
    await rejectsWith(fx.runtime.spawn(fx.board, { ...spawnArgs, rolePrompt: ' ' }), INVALID,
      'role_prompt must be 1-16384 characters', { field: 'role_prompt' });
    await rejectsWith(fx.runtime.spawn(fx.board, { ...spawnArgs, modelAlias: 'not-configured' }), INVALID,
      'global models config root must be a JSON object', { field: 'global_models_config', path: fx.modelsPath });
    await expectNoNewRun(fx);
  });

  it.each([
    { label: 'omitted tools and minimum turns', alias: 'worker', args: { maxTurns: 1, modelAlias: ' WORKER ',
      initialMessage: paddedText, rolePrompt: paddedText, reasoningEffort: 'xhigh', maxTotalTokens: 20_000, maxCostUsd: 0.125 },
    allowed: ['list_dir', 'read_file', 'edit_file'], mounted: ['read_file', 'edit_file', 'list_dir'] },
    { label: 'explicitly empty tools and maximum turns', alias: 'worker', args: { allowedTools: [], maxTurns: 1000 },
      allowed: [], mounted: [] },
    { label: 'duplicates, disallowed expansion and explicit command opt-in', alias: 'worker',
      args: { allowedTools: ['run_command', 'list_dir', 'write_file', 'read_file', 'list_dir', 'read_file'] },
      allowed: ['list_dir', 'run_command', 'read_file'], mounted: ['read_file', 'run_command', 'list_dir'] },
    { label: 'command opt-in cannot widen the configured tools', alias: 'limited',
      args: { modelAlias: 'limited', allowedTools: ['run_command', 'write_file', 'read_file'] },
      allowed: ['read_file'], mounted: ['read_file'] },
  ] satisfies { label: string; alias: string; args: Partial<SpawnMemberArgs>; allowed: string[]; mounted: string[] }[])
  ('preserves $label at the provider boundary', async ({ alias, args, allowed, mounted }) => {
    const fx = fixture();
    const input: SpawnMemberArgs = { ...spawnArgs, ...args };
    const result = await fx.runtime.spawn(fx.board, input);
    expect(result).toStrictEqual({ member_id: 'ext:member', status: 'running', model_alias: alias,
      protocol: 'openai-completions', workspace_path: fx.board.workspaceRoot });
    const member = await settled(fx, result.member_id);
    expect(member).toMatchObject({ turn_count: 1, last_summary: REPLY, allowed_tools: allowed, max_turns: input.maxTurns ?? 2 });
    expect(member.budget.tokens?.limit).toBe(input.maxTotalTokens);
    expect(member.budget.cost?.limit).toBe(input.maxCostUsd);
    expect(fx.calls).toHaveLength(1);
    const call = await fx.firstCall;
    expect(call.tools).toStrictEqual([...mounted, ...BOARD_TOOLS]);
    expect(call.userText).toStrictEqual([input.initialMessage]);
    expect(call.systemPrompt.endsWith(`\nAssigned role:\n${input.rolePrompt}`)).toBe(true);
    if (input.reasoningEffort !== undefined) expect(call.effort).toBe(input.reasoningEffort);
    expect(fx.runRecords()).toHaveLength(1);
  });

  it('keeps the current text ahead of the fork handoff and preserves a padded wake message', async () => {
    const fx = fixture();
    await fx.runtime.spawn(fx.board, { ...spawnArgs, name: 'source' });
    await settled(fx, 'ext:source');
    const result = await fx.runtime.spawn(fx.board, { ...spawnArgs, contextMode: 'fork', forkFromMemberId: ' ext:source \t',
      initialMessage: ' \tStart the new task. \n' });
    await settled(fx, result.member_id);
    const first = ' \tStart the new task. \n\n\n---\n' +
      '[Forked Context Handoff from ext:source (worker) | source_workspace: main workspace | reference only, not a file transfer]' +
      `\n\n## 前序摘要\n${REPLY}`;
    expect(fx.calls[1]?.userText).toStrictEqual([first]);
    expect(fx.calls[1]?.tools).toStrictEqual(['read_file', 'edit_file', 'list_dir', ...BOARD_TOOLS]);
    expect(await fx.runtime.message(fx.board, { memberId: ' ext:member \t', message: paddedText })).toStrictEqual({
      member_id: 'ext:member', delivery: 'woken', status: 'running', turn_count: 1,
    });
    expect((await settled(fx, result.member_id)).turn_count).toBe(2);
    expect(fx.calls.map(({ userText }) => userText)).toStrictEqual([[spawnArgs.initialMessage], [first], [first, paddedText]]);
  });

  it('allows a pinned read-only reviewer but still redacts ordinary spawn text', async () => {
    const fx = fixture(true);
    const result = await fx.runtime.spawn(fx.board, { ...spawnArgs, ...reviewArgs, autoClaim: false,
      initialMessage: ' \tReview fixture-value-012345 only. \n' });
    expect(result).toStrictEqual({ member_id: 'ext:member', status: 'running', model_alias: 'worker',
      protocol: 'openai-completions', workspace_path: fx.board.workspaceRoot });
    const call = await fx.firstCall;
    expect(call.tools).toStrictEqual(['read_file', 'list_dir', 'team_task_get', 'team_task_list']);
    expect(call.userText).toStrictEqual([' \tReview [redacted] only. \n']);
    expect(call.systemPrompt).toContain('- Read-only role: do not modify files.');
    expect(await fx.runtime.status(fx.board, 'ext:member')).toMatchObject({
      read_only: true, workspace_mode: 'inherit', allowed_tools: ['list_dir', 'read_file'],
    });
  });

  it('recovers a review only after model config is valid, preserving the internally rendered first prompt', async () => {
    const fx = fixture(true);
    const task = await fx.board.createTask({ subject: 'Review artifact', description: 'Authorization:',
      reviewModel: 'worker', maxReviewRounds: 1, caller: 'lead' });
    const claimed = await fx.board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'claim',
      caller: 'ext:author', callerRole: 'member' });
    const submitted = await fx.board.updateTask({ taskId: task.id, expectedRevision: claimed.revision, action: 'complete',
      caller: 'ext:author', callerRole: 'member', output: 'Synthetic evidence.' });
    expect(submitted).toMatchObject({ status: 'completed', review_status: 'in_review' });
    fx.writeModels('[]');
    expect(await fx.runtime.recoverReviewTasks(fx.board)).toStrictEqual({ redispatched: [], pending_reviews: [task.id] });
    await expectNoNewRun(fx);
    fx.writeModels();
    expect(await fx.runtime.recoverReviewTasks(fx.board)).toStrictEqual({ redispatched: [task.id], pending_reviews: [] });
    const call = await fx.firstCall;
    expect(call.tools).toStrictEqual(['read_file', 'list_dir', 'team_task_get', 'team_task_list']);
    expect(call.userText).toHaveLength(1);
    expect(call.userText[0]?.split('\n')[0]).toBe(
      `You are an independent Fresh-Context Reviewer for ${task.id}@revision ${submitted.revision} (Review artifact).`,
    );
    // Each field is redacted separately: a whole-prompt pass would hide the next line's first word.
    expect(call.userText[0]).toContain('Acceptance description (bounded): Authorization:\n' +
      'Recorded verification evidence (claim to re-check, not proof): none recorded.');
  });

  it('validates member id, message text, effort, then lookup (and query id before registry)', async () => {
    const fx = fixture();
    fx.writeModels('[]');
    const missing = { memberId: ' ext:absent ', message: 'Valid text.' };
    const badEffort = 'turbo' as MessageMemberArgs['reasoningEffort'];
    await rejectsWith(fx.runtime.message(fx.board, { ...missing, memberId: ' ext: ', message: ' ', reasoningEffort: badEffort }),
      INVALID, MEMBER_ID, { field: 'member_id' });
    await rejectsWith(fx.runtime.message(fx.board, { ...missing, message: 42 as unknown as string, reasoningEffort: badEffort }),
      INVALID, 'message must be a string', { field: 'message' });
    await rejectsWith(fx.runtime.message(fx.board, { ...missing, message: ' \t\n ', reasoningEffort: badEffort }),
      INVALID, 'message must not be empty', { field: 'message' });
    await rejectsWith(fx.runtime.message(fx.board, { ...missing, message: paddedText + ' ', reasoningEffort: badEffort }),
      INVALID, 'message must be at most 16384 characters', { field: 'message' });
    await rejectsWith(fx.runtime.message(fx.board, { ...missing, reasoningEffort: badEffort }), INVALID, EFFORT);
    await rejectsWith(fx.runtime.message(fx.board, missing), 'TEAM_EXTERNAL_MEMBER_NOT_FOUND', NOT_FOUND, { reason: 'not-found' });
    await rejectsWith(fx.runtime.status(fx.board, 42 as unknown as string), INVALID, 'member_id must be a string', { field: 'member_id' });
    await rejectsWith(fx.runtime.memberTranscript(fx.board, ' invalid '), INVALID, MEMBER_ID, { field: 'member_id' });
    await rejectsWith(fx.runtime.memberTranscript(fx.board, missing.memberId), INVALID,
      'global models config root must be a JSON object', { field: 'global_models_config', path: fx.modelsPath });
    await expectNoNewRun(fx);
  });

  it('checks resume id and previous permissions before config, then config before validating spawn fields', async () => {
    const fx = fixture();
    await fx.runtime.spawn(fx.board, spawnArgs);
    await settled(fx, 'ext:member');
    await fx.runtime.kill(fx.board, 'ext:member');
    const records = fx.runRecords();
    expect(records).toHaveLength(1);
    const receiver = { ...fx, ...fx.newRuntime() };
    const malformed: ResumeInterruptedMemberArgs = { memberId: ' ext:member ', modelAlias: 'worker', rolePrompt: ' ', maxTurns: 0 };
    fx.writeModels('[]');
    await rejectsWith(receiver.runtime.resumeInterruptedMember(fx.board, { ...malformed, memberId: 'invalid' }),
      INVALID, MEMBER_ID, { field: 'member_id' });
    await rejectsWith(receiver.runtime.resumeInterruptedMember(fx.board, { ...malformed, memberId: 'ext:absent' }),
      'TEAM_CONFLICT', "Cannot resume without evidence of the previous member's permissions.", { reason: 'permissions-unproven' });
    await rejectsWith(receiver.runtime.resumeInterruptedMember(fx.board, malformed), INVALID,
      'global models config root must be a JSON object', { field: 'global_models_config', path: fx.modelsPath });
    fx.writeModels();
    await rejectsWith(receiver.runtime.resumeInterruptedMember(fx.board, malformed), INVALID,
      'role_prompt must be 1-16384 characters', { field: 'role_prompt' });
    await expectNoNewRun(receiver, records);
  });

  it('keeps switch and continue validation on opposite sides of member lookup', async () => {
    const fx = fixture(true);
    const { runtime, board } = fx;
    await rejectsWith(runtime.switchModel(board, 'invalid', ' \t '), INVALID,
      'model_alias must be a non-empty string', { field: 'model_alias' });
    await rejectsWith(runtime.switchModel(board, 'invalid', ' ' + 'a'.repeat(256)), INVALID,
      'model_alias is too long', { field: 'model_alias' });
    await rejectsWith(runtime.switchModel(board, 'invalid', 'limited'), INVALID, MEMBER_ID, { field: 'member_id' });
    await rejectsWith(runtime.continueMember(board, 'invalid', { extraTurns: 0 }), INVALID, MEMBER_ID, { field: 'member_id' });
    await rejectsWith(runtime.continueMember(board, ' ext:absent ', { extraTurns: 0 }), 'TEAM_EXTERNAL_MEMBER_NOT_FOUND',
      NOT_FOUND, { reason: 'not-found' });
    await expectNoNewRun(fx);

    const { member_id: id } = await runtime.spawn(board, spawnArgs);
    const call = await fx.firstCall;
    fx.writeModels('[]');
    await rejectsWith(runtime.switchModel(board, id, 'limited'), 'TEAM_CONFLICT',
      'external teammate ext:member is still running; let the current turn settle before switching its model',
      { member_id: id, reason: 'already-running' });
    await rejectsWith(runtime.continueMember(board, id, { extraTurns: 0, retryCompaction: true }), 'TEAM_CONFLICT',
      'external teammate ext:member is still running; let it settle before continuing', { member_id: id, reason: 'already-running' });
    call.finish();
    await settled(fx, id);
    await rejectsWith(runtime.switchModel(board, id, 'limited'), INVALID,
      'global models config root must be a JSON object', { field: 'global_models_config', path: fx.modelsPath });
    await rejectsWith(runtime.continueMember(board, id, { retryCompaction: true, extraTurns: 0 }), 'TEAM_CONFLICT',
      'There is no failed compaction to retry.', { reason: 'not-compaction-blocked' });
    await rejectsWith(runtime.continueMember(board, id, { extraTurns: 0, extraTokens: 1.5, extraCostUsd: Infinity }),
      INVALID, 'extraTurns must be an integer between 1 and 1000', { field: 'extraTurns' });
    await rejectsWith(runtime.continueMember(board, id, { extraTurns: 1, extraTokens: 1.5, extraCostUsd: Infinity }),
      INVALID, 'extraTokens must be a positive integer', { field: 'extraTokens' });
    await rejectsWith(runtime.continueMember(board, id, { extraTurns: 1, extraTokens: 1, extraCostUsd: Infinity }),
      INVALID, 'extraCostUsd must be a positive finite number', { field: 'extraCostUsd' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.runRecords()).toHaveLength(1);
    const snapshot = await runtime.status(board, id);
    expect(snapshot).toMatchObject({ member_id: id, model_alias: 'worker', status: 'idle', turn_count: 1 });
    fx.writeModels();
    expect(await runtime.switchModel(board, ' ext:member ', ' LIMITED ')).toStrictEqual({ member_id: id,
      previous_model_alias: 'worker', model_alias: 'limited', protocol: 'openai-completions', status: 'idle',
      max_turns: 2, default_effort: 'off' });
  });
});

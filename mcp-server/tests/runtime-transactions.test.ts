import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage } from '@earendil-works/pi-ai';
import { expect, it, onTestFinished, vi } from 'vitest';
import { bindNativeMember } from '../src/activity.js';
import * as execution from '../src/external/execution-registry.js';
import { ExternalRuntime, type SpawnMemberArgs } from '../src/external/runtime.js';
import * as workspaces from '../src/external/workspace-tools.js';
import { TaskBoard } from '../src/task-board.js';
import type { CompactTaskView } from '../src/types.js';
import * as taskDiff from '../src/ui/task-diff.js';
import type { WakeInput } from '../src/wake-queue.js';

const WORKER = 'ext:worker';
const LEAD_CONVERSATION = '6f0c4d21-8b7e-4f39-a5c2-1d9e7b3a8c40';
const SPAWN: SpawnMemberArgs = {
  name: 'worker', modelAlias: 'worker', rolePrompt: 'Work on the fixture.', initialMessage: 'Begin fixture work.',
  workspaceMode: 'inherit', readOnly: true, allowedTools: ['read_file'], maxTurns: 4, maxTotalTokens: 4096,
};
const POLL = { timeout: 5_000 };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'runtime-transactions-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const checkout = join(root, 'checkout');
  for (const directory of [home, workspace, checkout]) mkdirSync(directory);
  // The completion gate and Web redactor also resolve policy/config from homedir().
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'APPDATA']) vi.stubEnv(key, home);
  const configPath = join(home, 'models.json');
  const model = {
    protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', apiKey: 'fixture-placeholder',
    allowedTools: ['read_file', 'write_file'], maxTurns: 8,
  };
  writeFileSync(configPath, JSON.stringify({ models: {
    worker: { ...model, modelId: 'fixture-worker' },
    reviewer: { ...model, modelId: 'fixture-reviewer' },
    replacement: { ...model, modelId: 'fixture-replacement' },
  } }));
  const board = new TaskBoard({ workspaceRoot: workspace, boardId: 'transactions', stateDir: '.agent-team' });
  const boardDir = join(board.stateDir, board.boardId);
  const instances = execution.executionDirectory(boardDir);
  const runtimes: ExternalRuntime[] = [];
  onTestFinished(async () => {
    try {
      try {
        for (const runtime of runtimes) await runtime.close();
      } finally { await board.close(); }
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  function openRuntime(streamFn: StreamFn, wakeWriter: (input: WakeInput) => Promise<void> = async () => {}) {
    const runtime = new ExternalRuntime({
      policyText: 'Isolated transaction fixture.', home, globalConfigPath: configPath, env: {}, streamFn, wakeWriter,
    });
    runtimes.push(runtime);
    return runtime;
  }
  return { board, boardDir, checkout, instances, openRuntime };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function reply(
  model: Parameters<StreamFn>[0], content: string | AssistantMessage['content'], reason: 'stop' | 'toolUse' = 'stop',
) {
  const message: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, stopReason: reason,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
  stream.push({ type: 'done', reason, message });
  stream.end(message);
  return stream;
}

async function claim(board: TaskBoard, draft: CompactTaskView) {
  return board.updateTask({
    taskId: draft.id, expectedRevision: draft.revision, action: 'claim', caller: WORKER, callerRole: 'member',
  });
}

async function waitIdle(runtime: ExternalRuntime, board: TaskBoard, memberId = WORKER) {
  expect(await runtime.wait(board, { memberIds: [memberId], mode: 'all', timeoutSeconds: 5 })).toMatchObject({
    reason: 'ready', members: [{ member_id: memberId, status: 'idle' }],
  });
}

it('commits a submitted review before the single approval wake and next claim, even if the reviewer is killed', async () => {
  const { board, openRuntime } = fixture();
  await bindNativeMember(board, { conversationId: LEAD_CONVERSATION, memberId: 'lead', role: 'lead' });
  const review = await board.createTask({
    subject: 'Review this change', description: 'Check the submission.', reviewModel: 'reviewer', maxReviewRounds: 1,
  });
  const task = await claim(board, review);
  const next = await board.createTask({ subject: 'Next', description: 'Follow the accepted work.', blockedBy: [task.id] });
  const spare = await board.createTask({ subject: 'Spare', description: 'Do not claim a second task.' });
  const verdict = gate();
  const approvalWake = gate();
  const wakes: WakeInput[] = [];
  let reviewRequests = 0;
  let workerRequests = 0;
  let nextPrompt: unknown;
  const runtime = openRuntime(async (model, context) => {
    if (model.id === 'fixture-reviewer') {
      reviewRequests++;
      await verdict.wait;
      return reply(model, 'APPROVED: checked');
    }
    if (++workerRequests === 1) return reply(model, [{
      type: 'toolCall', id: 'submit', name: 'team_task_update',
      arguments: { action: 'complete', task_id: task.id, expected_revision: task.revision, output: 'Submitted work.' },
    }], 'toolUse');
    if (workerRequests === 3) nextPrompt = context.messages.at(-1);
    return reply(model, 'Standing by.');
  }, async event => {
    wakes.push(event);
    if (event.summary.startsWith('Review approved ')) await approvalWake.wait;
  });
  const approvals = () => wakes.filter(wake => wake.kind === 'completed');

  try {
    await runtime.spawn(board, { ...SPAWN, autoClaim: true });
    await expect.poll(() => reviewRequests, POLL).toBe(1);
    await waitIdle(runtime, board);
    const submitted = task.revision + 1;
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      revision: submitted, status: 'completed', accepted: false, review_status: 'in_review',
    });
    expect(await runtime.recoverReviewTasks(board)).toEqual({ redispatched: [], pending_reviews: [] });
    expect(wakes.filter(wake => wake.summary.startsWith('Submitted '))).toMatchObject([{
      memberId: WORKER, kind: 'message', summary: expect.stringContaining('not accepted yet'),
    }]);
    expect(approvals()).toEqual([]);
    expect(await board.getTask({ taskId: spare.id })).toMatchObject({ owner: null, status: 'pending' });

    verdict.release();
    await expect.poll(() => approvals().length, POLL).toBe(1);
    expect(await board.getTask({ taskId: task.id, includeReviewText: true })).toMatchObject({
      revision: submitted + 1, status: 'completed', accepted: true, review_status: 'passed', review_rounds: 1,
      review_verdict: 'approved', review_output: 'APPROVED: checked', output: 'Submitted work.',
    });
    expect(await board.getTask({ taskId: next.id })).toMatchObject({ owner: null, revision: next.revision });
    const [wake] = approvals();
    expect(wake).toMatchObject({ conversationId: LEAD_CONVERSATION, boardId: board.boardId,
      summary: `Review approved ${task.id} (passed).` });
    expect(await runtime.kill(board, wake!.memberId)).toMatchObject({ status: 'killed' });
  } finally {
    verdict.release();
    approvalWake.release();
  }

  await expect.poll(() => nextPrompt, POLL).toBeDefined();
  expect(JSON.stringify(nextPrompt)).toContain(`[Auto-Claimed Next Ready Task: ${next.id}]`);
  await waitIdle(runtime, board);
  expect(await board.getTask({ taskId: next.id })).toMatchObject({ owner: WORKER, status: 'in_progress', revision: next.revision + 1 });
  expect(await board.getTask({ taskId: spare.id })).toMatchObject({ owner: null, status: 'pending', revision: spare.revision });
  await runtime.close();
  expect(reviewRequests).toBe(1);
  expect(workerRequests).toBe(3);
  expect(approvals()).toHaveLength(1);
}, 20_000);

it('waits for the in-flight heartbeat and old tombstone before restoring proved execution rights', async () => {
  const { board, boardDir, instances, openRuntime } = fixture();
  const task = await claim(board, await board.createTask({ subject: 'Interrupted work', description: 'Resume the saved owner.' }));
  // Leave filesystem/lock timeouts real; advance just the runtime interval and timestamps.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const heartbeat = gate();
  let heartbeatEntered = false;
  const persisted: execution.ExecutionSnapshot[] = [];
  const publish = execution.writeExecutionSnapshot;
  vi.spyOn(execution, 'writeExecutionSnapshot').mockImplementation(async (directory, snapshot) => {
    if (snapshot.member_id === WORKER && snapshot.status === 'idle' && !heartbeatEntered) {
      heartbeatEntered = true;
      await heartbeat.wait;
    }
    await publish(directory, snapshot);
    persisted.push(snapshot);
  });
  const runtime = openRuntime(model => reply(model, 'Original turn.'));
  await runtime.spawn(board, SPAWN);
  await waitIdle(runtime, board);
  const original = await execution.readExecutionSnapshot(instances, WORKER);
  expect(original).toMatchObject({ status: 'running', read_only: true, allowed_tools: ['read_file'] });

  let killed: ReturnType<ExternalRuntime['kill']> | undefined;
  let resumed: Promise<unknown> | undefined;
  const requests: Array<{ task: CompactTaskView; snapshot: execution.ExecutionSnapshot | null; tools: string[] }> = [];
  const resumeArgs = {
    memberId: WORKER, modelAlias: 'replacement', rolePrompt: 'Resume safely.',
    readOnly: false, allowedTools: ['read_file', 'write_file'] as const, maxTurns: 8, maxTotalTokens: 8192,
    streamFn: (async (model, context) => {
      requests.push({
        task: await board.getTask({ taskId: task.id }),
        snapshot: await execution.readExecutionSnapshot(instances, WORKER),
        tools: getCurrentTools(context.messages).map(tool => tool.name),
      });
      return reply(model, 'Resumed turn.');
    }) satisfies StreamFn,
  };
  try {
    vi.advanceTimersByTime(execution.EXECUTION_HEARTBEAT_MS);
    await expect.poll(() => heartbeatEntered, POLL).toBe(true);
    killed = runtime.kill(board, WORKER);
    resumed = runtime.resumeInterruptedMember(board, resumeArgs).catch((error: unknown) => error);
    await expect.poll(() => existsSync(join(boardDir, 'recovery.lock')), POLL).toBe(true);
    await expect(runtime.resumeInterruptedMember(board, resumeArgs)).rejects.toMatchObject({
      code: 'TEAM_CONFLICT', message: 'Recovery or a handover is in progress; refresh before resuming.',
    });
    await expect.poll(async () => (await board.getTask({ taskId: task.id })).status, POLL).toBe('interrupted');
    expect(await execution.readExecutionSnapshot(instances, WORKER)).toEqual(original);
    expect(requests).toEqual([]);
  } finally { heartbeat.release(); }

  expect(await killed).toMatchObject({ member_id: WORKER, status: 'killed' });
  expect(await resumed).toMatchObject({ member_id: WORKER, status: 'running', resumed_tasks: [task.id], model_alias: 'replacement' });
  await waitIdle(runtime, board);
  expect(persisted.map(snapshot => snapshot.status)).toEqual(['running', 'idle', 'terminated', 'running']);
  expect(persisted[1]).toMatchObject({ generation: original?.generation });
  expect(Date.parse(persisted[1]!.heartbeat_at)).toBeGreaterThan(Date.parse(original!.heartbeat_at));
  expect(persisted[2]).toMatchObject({ generation: original?.generation });
  expect(requests).toMatchObject([{
    task: { owner: WORKER, status: 'in_progress', revision: task.revision + 2 },
    snapshot: { status: 'running', read_only: true, allowed_tools: ['read_file'], max_turns: 4, max_total_tokens: 4096 },
  }]);
  expect(requests[0]?.snapshot?.generation).toBeGreaterThan(original!.generation);
  expect(requests[0]?.tools).toContain('read_file');
  expect(requests[0]?.tools).not.toContain('write_file');
  expect(existsSync(join(boardDir, 'recovery.lock'))).toBe(false);
}, 20_000);

it.each(['unchanged', 'reassigned'] as const)('compensates a failed handover only if its assignment is %s', async (mode) => {
  const { board, checkout, openRuntime } = fixture();
  const cleanup = vi.fn(async () => ({ removed: true }));
  const prepare = vi.spyOn(workspaces, 'prepareWorkspace').mockImplementation(async () => {
    throw new Error('The successor must adopt the reserved checkout.');
  }).mockResolvedValueOnce({ path: checkout, cleanup });
  let replacementRequests = 0;
  const runtime = openRuntime(model => {
    if (model.id === 'fixture-replacement') replacementRequests++;
    return reply(model, 'Standing by.');
  });
  await runtime.spawn(board, { ...SPAWN, workspaceMode: 'worktree' });
  await waitIdle(runtime, board);
  // No write scopes: attribution has nothing to probe, and no real Git is needed.
  const task = await claim(board, await board.createTask({ subject: 'Retry work', description: 'Keep the original checkout.' }));
  const failure = gate();
  const order: string[] = [];
  let successor: string | undefined;
  const publish = execution.writeExecutionSnapshot;
  vi.spyOn(execution, 'writeExecutionSnapshot').mockImplementation(async (directory, snapshot) => {
    if (!successor && snapshot.member_id.startsWith('ext:retry-') && snapshot.status === 'running') {
      successor = snapshot.member_id;
      order.push('successor startup');
      await failure.wait;
      throw new Error('Synthetic execution snapshot failure.');
    }
    await publish(directory, snapshot);
    if (snapshot.member_id === WORKER && snapshot.status === 'terminated') order.push('old tombstone');
  });
  const interrupt = vi.spyOn(board, 'markTaskInterrupted');
  const retry = runtime.retryTaskWithModel(board, {
    taskId: task.id, modelAlias: 'replacement', expectedRevision: task.revision, expectedOwner: WORKER,
  }).catch((error: unknown) => error);
  const assignedRevision = task.revision + 1;
  const nextOwner = 'ext:other';
  try {
    await expect.poll(() => successor, POLL).toBeDefined();
    expect(order).toEqual(['old tombstone', 'successor startup']);
    expect(await board.getTask({ taskId: task.id })).toMatchObject({
      owner: successor, status: 'in_progress', revision: assignedRevision,
    });
    expect(await runtime.status(board, WORKER)).toMatchObject({ status: 'killed' });
    expect(runtime.activeWorktreePaths(board.workspaceRoot)).toEqual([checkout]);
    expect(cleanup).not.toHaveBeenCalled();
    if (mode === 'reassigned') {
      await board.updateTask({ taskId: task.id, expectedRevision: assignedRevision, action: 'reassign',
        caller: 'lead', callerRole: 'lead', owner: nextOwner });
    }
  } finally {
    failure.release();
    await retry;
  }
  expect(await retry).toMatchObject({ code: 'TEAM_CONFLICT', details: {
    member_id: successor, reason: 'execution-evidence-unavailable',
  } });
  expect(replacementRequests).toBe(0);
  expect(interrupt).toHaveBeenCalledExactlyOnceWith({
    taskId: task.id, expectedOwner: successor, expectedRevision: assignedRevision, reason: 'retry_spawn_failed',
  });
  const after = await board.getTask({ taskId: task.id });
  expect(after.revision).toBe(assignedRevision + 1);
  expect(runtime.activeWorktreePaths(board.workspaceRoot)).toEqual([checkout]);
  expect(cleanup).not.toHaveBeenCalled();
  if (mode === 'unchanged') {
    expect(after).toMatchObject({ owner: successor, status: 'interrupted', status_reason: 'retry_spawn_failed' });
    const adopted = await runtime.retryTaskWithModel(board, {
      taskId: task.id, modelAlias: 'replacement', expectedRevision: after.revision, expectedOwner: successor,
    });
    expect(adopted).toMatchObject({ task_id: task.id, revision: after.revision + 1, previous_owner: successor,
      previous_owner_stopped: false, workspace_mode: 'worktree', workspace_path: checkout, previous_worktree_path: checkout });
    expect(runtime.getWorktreePath(board, adopted.member_id)).toBe(checkout);
    await waitIdle(runtime, board, adopted.member_id);
    expect(replacementRequests).toBe(1);
  } else {
    expect(after).toMatchObject({ owner: nextOwner, status: 'in_progress' });
    expect(after.status_reason).toBeUndefined();
  }
  await runtime.close();
  expect(prepare).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(runtime.activeWorktreePaths(board.workspaceRoot)).toEqual([]);
}, 20_000);

it.each(['kill', 'reassign'] as const)('refuses a retry when %s wins during its preflight', async (action) => {
  const { board, openRuntime } = fixture();
  let providerRequests = 0;
  const runtime = openRuntime(model => { providerRequests++; return reply(model, 'Standing by.'); });
  await runtime.spawn(board, SPAWN);
  await waitIdle(runtime, board);
  const task = await claim(board, await board.createTask({ subject: 'Stale retry', description: 'Race the preflight.' }));
  const preflight = gate();
  const diff = taskDiff.getScopedTaskDiff;
  const probe = vi.spyOn(taskDiff, 'getScopedTaskDiff').mockImplementationOnce(async (...args) => {
    await preflight.wait;
    return diff(...args);
  });
  const retry = runtime.retryTaskWithModel(board, {
    taskId: task.id, modelAlias: 'replacement', expectedRevision: task.revision, expectedOwner: WORKER,
  }).catch((error: unknown) => error);
  try {
    await expect.poll(() => probe.mock.calls.length, POLL).toBe(1);
    if (action === 'kill') {
      expect(await runtime.kill(board, WORKER)).toMatchObject({ member_id: WORKER, status: 'killed' });
    } else {
      await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'reassign',
        caller: 'lead', callerRole: 'lead', owner: 'ext:other' });
    }
  } finally {
    preflight.release();
    await retry;
  }
  const after = await board.getTask({ taskId: task.id });
  expect(after.revision).toBe(task.revision + 1);
  if (action === 'kill') {
    expect(await retry).toMatchObject({ code: 'TEAM_CONFLICT', message: 'The source workspace changed during preflight; refresh before retrying.' });
    expect(after).toMatchObject({ owner: WORKER, status: 'interrupted', status_reason: 'member_killed' });
    expect(await runtime.recoverInterruptedTasks(board)).toEqual({ recovered: [task.id] });
    expect(await runtime.recoverInterruptedTasks(board)).toEqual({ recovered: [] });
  } else {
    expect(await retry).toMatchObject({ code: 'TEAM_TASK_STALE_REVISION', details: {
      task_id: task.id, expected_revision: task.revision, current_revision: after.revision,
    } });
    expect(after).toMatchObject({ owner: 'ext:other', status: 'in_progress' });
    expect(await runtime.status(board, WORKER)).toMatchObject({ status: 'idle' });
  }
  expect(providerRequests).toBe(1);
}, 20_000);

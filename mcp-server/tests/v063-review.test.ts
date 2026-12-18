import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { bindNativeMember } from '../src/activity.js';
import { completeTaskWithGate } from '../src/external/completion-gate.js';
import { createAssistantMessageEventStream, type AssistantMessage, type Usage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime, type MemberSnapshot, type SpawnMemberArgs } from '../src/external/runtime.js';
import { buildReviewPrompt } from '../src/external/runtime-prompt.js';
import { createTeamTools } from '../src/external/team-tools-bridge.js';
import type { WakeInput } from '../src/wake-queue.js';
import { runVerifyOnce } from '../src/external/verify-lease.js';
import { TaskProjection } from '../src/projection.js';
import { TaskBoard } from '../src/task-board.js';
import { isTaskAccepted, parseReviewVerdict } from '../src/task-completion.js';
import { cleanupCompletedBoards, scanWorkspaceBoards } from '../src/ui/board-recovery.js';
import { runBoardCli } from '../src/tools/board-cli.js';
import { registerBoardTools } from '../src/tools/board-tools.js';
import type { ToolContext } from '../src/tools/context.js';
import {
  MAX_OUTPUT_LENGTH, TASK_STATUS_REASONS, TeamError,
  type CompactTaskView, type DeletedTaskReceipt, type TeamTask,
} from '../src/types.js';

const worker = 'ext:worker';
const redact = (value: string) => value;
const identityRedactor = (value: string) => value;
const COUNTER_CMD = `node -e "require('fs').appendFileSync('verify-counter.txt','x')"`;
const FAIL_COUNTER_CMD = `node -e "require('fs').appendFileSync('verify-failures.txt','x');process.exit(1)"`;

/*
 * P1-02/P1-03/P1-04/P1-09, P2-03/P2-21, P3-03: acceptance is a board predicate,
 * not a side effect of calling complete. These tests exercise the shared
 * completion service on every channel, the strict verdict parser, the accepted
 * revision baseline, the single leased verify attempt and the recovery paths.
 */

/** Hermetic runtime host for R16: temp workspace, isolated profile, captured wakes. */
const R16_USAGE: Usage = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function r16Host(streamFn?: StreamFn, modelToken = 'placeholder-value') {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-r16-'));
  const globalDir = mkdtempSync(join(tmpdir(), 'agent-team-r16-global-'));
  const home = join(root, 'test-home');
  mkdirSync(home, { recursive: true });
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(name, home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const globalModelsPath = join(globalDir, 'models.json');
  writeFileSync(globalModelsPath, JSON.stringify({
    models: {
      agent: {
        protocol: 'openai-completions',
        baseUrl: 'https://api.example.test/v1',
        modelId: 'model-1',
        apiKeyEnv: 'MOCK_R16_API_KEY',
        allowedTools: ['read_file', 'write_file', 'edit_file'],
      },
    },
  }));
  const wakes: WakeInput[] = [];
  const runtimes: ExternalRuntime[] = [];
  const boards: TaskBoard[] = [];
  const board = new TaskBoard({ workspaceRoot: root });
  boards.push(board);
  await bindNativeMember(board, {
    conversationId: '6f0c4d21-8b7e-4f39-a5c2-1d9e7b3a8c40',
    memberId: 'lead',
    role: 'lead',
  });
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
    env: { ...process.env, MOCK_R16_API_KEY: modelToken },
    globalConfigPath: globalModelsPath,
    streamFn,
    wakeWriter: async (event: WakeInput) => { wakes.push(event); },
  });
  runtimes.push(runtime);
  onTestFinished(async () => {
    for (const instance of runtimes.splice(0)) await instance.close().catch(() => undefined);
    for (const instance of boards.splice(0)) await instance.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    rmSync(globalDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { board, runtime, wakes, root };
}

function r16Stream(text = 'Standing by.'): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider: EXTERNAL_MODEL_PROVIDER_ID,
      model: 'model-1',
      usage: R16_USAGE,
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    stream.end(message);
    return stream;
  };
}

async function r16WaitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

interface R16Member {
  readonly tryAutoClaimNextTask: () => Promise<void>;
  readonly memberId: string;
}

async function r16Member(
  runtime: ExternalRuntime,
  board: TaskBoard,
  name: string,
  overrides: Partial<SpawnMemberArgs> = {},
): Promise<R16Member> {
  const memberId = 'ext:' + name;
  const args: SpawnMemberArgs = {
    name,
    modelAlias: 'agent',
    rolePrompt: 'You do the work assigned on the team board.',
    initialMessage: 'Begin the assigned work.',
    workspaceMode: 'inherit',
    autoClaim: true,
    streamFn: r16Stream(),
    ...overrides,
  };
  await runtime.spawn(board, args);
  await r16WaitFor(async () => ((await runtime.status(board, memberId)) as MemberSnapshot).status !== 'running',
    'member ' + memberId + ' to settle');
  const internal = runtime as unknown as {
    boardState(b: TaskBoard): { members: Map<string, Record<string, unknown>> };
    tryAutoClaimNextTask(record: Record<string, unknown>): Promise<void>;
  };
  const record = internal.boardState(board).members.get(memberId);
  if (record === undefined) throw new Error('the spawned member was not registered');
  return { memberId, tryAutoClaimNextTask: () => internal.tryAutoClaimNextTask(record) };
}

function r16DropAgentHandle(runtime: ExternalRuntime, board: TaskBoard, memberId: string): void {
  const internal = runtime as unknown as {
    boardState(b: TaskBoard): { members: Map<string, Record<string, unknown>> };
  };
  const record = internal.boardState(board).members.get(memberId);
  if (record === undefined) throw new Error('the member was not registered');
  record.agent = null;
}

function r16BoardView(
  board: TaskBoard,
  override: {
    updateTask?: (input: Record<string, unknown>, inner: () => Promise<unknown>) => Promise<unknown>;
    getTask?: (input: { taskId: string }, inner: () => Promise<CompactTaskView>) => Promise<CompactTaskView>;
    markTaskInterrupted?: (input: Record<string, unknown>, inner: () => Promise<CompactTaskView | null>) => Promise<CompactTaskView | null>;
  },
): TaskBoard {
  const adapter = Object.create(board) as TaskBoard;
  if (override.updateTask !== undefined) {
    const inner = override.updateTask;
    Object.defineProperty(adapter, 'updateTask', {
      configurable: true,
      value: (input: Record<string, unknown>) => inner(input, () => board.updateTask(input as never)),
    });
  }
  if (override.getTask !== undefined) {
    const inner = override.getTask;
    Object.defineProperty(adapter, 'getTask', {
      configurable: true,
      value: (input: { taskId: string }) => inner(input, () => board.getTask(input)),
    });
  }
  if (override.markTaskInterrupted !== undefined) {
    const inner = override.markTaskInterrupted;
    Object.defineProperty(adapter, 'markTaskInterrupted', {
      configurable: true,
      value: (input: Record<string, unknown>) => inner(input, () => board.markTaskInterrupted(input as never)),
    });
  }
  return adapter;
}

async function r16PendingTask(board: TaskBoard, subject: string): Promise<CompactTaskView> {
  return board.createTask({ subject, description: 'Ready work with no write scopes.' });
}

describe('R16 auto-claim continues only on a definite loss of the claim race', () => {
  it('skips a stale-revision and a blocked candidate, then claims the next ready task', async () => {
    const { board, runtime, wakes } = await r16Host();
    const first = await r16PendingTask(board, 'First ready task');
    const second = await r16PendingTask(board, 'Second ready task');
    const third = await r16PendingTask(board, 'Third ready task');
    let claimCalls = 0;
    const view = r16BoardView(board, {
      updateTask: async (input, inner) => {
        if (input.action !== 'claim') return inner();
        claimCalls += 1;
        if (input.taskId === first.id) throw new TeamError('TEAM_TASK_STALE_REVISION', 'lost the compare-and-set');
        if (input.taskId === second.id) throw new TeamError('TEAM_TASK_BLOCKED', 'claim_requires_pending', { reason: 'claim_requires_pending' });
        return inner();
      },
    });
    const member = await r16Member(runtime, view, 'racer');
    wakes.length = 0;
    await member.tryAutoClaimNextTask();

    expect(claimCalls).toBe(3);
    expect(await board.getTask({ taskId: first.id })).toMatchObject({ status: 'pending', owner: null });
    expect(await board.getTask({ taskId: second.id })).toMatchObject({ status: 'pending', owner: null });
    expect(await board.getTask({ taskId: third.id })).toMatchObject({ status: 'in_progress', owner: member.memberId });
    expect(wakes.filter((event) => event.kind === 'error')).toHaveLength(0);
  }, 60_000);

  it('re-reads after an unconfirmed persistence error and keeps its own landed claim', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Owned despite a lost receipt');
    const spare = await r16PendingTask(board, 'Must not be claimed');
    let landed = false;
    const view = r16BoardView(board, {
      updateTask: async (input, inner) => {
        const result = await inner();
        if (input.action === 'claim' && input.taskId === target.id) {
          landed = true;
          throw new Error('EIO: journal write returned no acknowledgement');
        }
        return result;
      },
    });
    const member = await r16Member(runtime, view, 'owner');
    wakes.length = 0;
    await member.tryAutoClaimNextTask();

    expect(landed).toBe(true);
    expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'in_progress', owner: member.memberId });
    expect(await board.getTask({ taskId: spare.id })).toMatchObject({ status: 'pending', owner: null });
    expect(wakes.filter((event) => event.kind === 'error')).toHaveLength(0);
  }, 60_000);

  it('stops claiming and asks Lead to check the board when the re-read cannot confirm a claim', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Unconfirmed claim');
    const spare = await r16PendingTask(board, 'Must stay unclaimed');
    let reads = 0;
    const view = r16BoardView(board, {
      updateTask: async (input, inner) => {
        if (input.action !== 'claim') return inner();
        if (input.taskId !== target.id) return inner();
        throw new TeamError('TEAM_STATE_CORRUPT', 'board journal is unreadable');
      },
      getTask: async (input, inner) => {
        if (input.taskId !== target.id) return inner();
        reads += 1;
        if (reads > 1) throw new Error('EIO: cannot read the board');
        return inner();
      },
    });
    const member = await r16Member(runtime, view, 'stopper');
    await member.tryAutoClaimNextTask();

    expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'pending', owner: null });
    expect(await board.getTask({ taskId: spare.id })).toMatchObject({ status: 'pending', owner: null });
    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(target.id);
    expect(alert?.summary).toContain('Auto-claim stopped');
    expect(alert?.summary).not.toContain(spare.id);
    expect(alert?.summary.toLowerCase()).not.toContain('is interrupted');
  }, 60_000);

  it('does not treat unfinished_dependencies as a claim race loss and stops after re-read', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Dependency changed mid-claim');
    const spare = await r16PendingTask(board, 'Must stay unclaimed when dependency check fails');
    const view = r16BoardView(board, {
      updateTask: async (input, inner) => {
        if (input.action !== 'claim' || input.taskId !== target.id) return inner();
        throw new TeamError('TEAM_TASK_BLOCKED', 'unfinished_dependencies', { reason: 'unfinished_dependencies' });
      },
    });
    const member = await r16Member(runtime, view, 'dep-guard');
    wakes.length = 0;
    await member.tryAutoClaimNextTask();

    expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'pending', owner: null });
    expect(await board.getTask({ taskId: spare.id })).toMatchObject({ status: 'pending', owner: null });
    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(target.id);
    expect(alert?.summary).toContain('Auto-claim stopped');
  }, 60_000);
});

describe('R16 interrupt compensation is verified before Lead is told a task is interrupted', () => {
  it('does not claim an interruption when the auto-claim compensation returns null', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Claimed but undeliverable');
    let moved = false;
    const view = r16BoardView(board, {
      updateTask: async (input, inner) => {
        const result = await inner();
        if (input.action === 'claim' && !moved) {
          moved = true;
          await board.updateTask({
            taskId: target.id,
            expectedRevision: (result as CompactTaskView).revision,
            action: 'reassign',
            caller: 'lead',
            callerRole: 'lead',
            owner: 'ext:newer',
          });
        }
        return result;
      },
    });
    const member = await r16Member(runtime, view, 'undeliverable');
    r16DropAgentHandle(runtime, view, member.memberId);
    await member.tryAutoClaimNextTask();

    expect(moved).toBe(true);
    expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'in_progress', owner: 'ext:newer' });
    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(target.id);
    expect(alert?.summary.toLowerCase()).not.toContain('is interrupted');
    expect(alert?.summary).toMatch(/not confirmed|unconfirmed|could not be confirmed/iu);
  }, 60_000);

  it('reports an unconfirmed interruption when the auto-claim compensation throws', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Claimed but undeliverable');
    const view = r16BoardView(board, {
      markTaskInterrupted: async () => {
        throw new TeamError('TEAM_CONFLICT', 'another process holds the board lock');
      },
    });
    const member = await r16Member(runtime, view, 'locktimeout');
    r16DropAgentHandle(runtime, view, member.memberId);
    await member.tryAutoClaimNextTask();

    expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'in_progress', owner: member.memberId });
    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(target.id);
    expect(alert?.summary.toLowerCase()).not.toContain('is interrupted');
    expect(alert?.summary).toContain('another process holds the board lock');
  }, 60_000);

  it('does not claim an interruption when markTaskInterrupted rejects with a non-Error value', async () => {
    const { board, runtime, wakes } = await r16Host();
    const target = await r16PendingTask(board, 'Non-Error interrupt failure');
    const view = r16BoardView(board, {
      markTaskInterrupted: async () => {
        throw 'disk full non-error rejection';
      },
    });
    const member = await r16Member(runtime, view, 'nonerror');
    r16DropAgentHandle(runtime, view, member.memberId);
    wakes.length = 0;
    await member.tryAutoClaimNextTask();

    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(target.id);
    expect(alert?.summary.toLowerCase()).not.toContain('is interrupted');
    expect(alert?.summary).toMatch(/could not be confirmed/iu);
  }, 60_000);

  it.each(['null', 'throw'] as const)('reports an unconfirmed rework interruption when finalizeAutomatedReview compensation returns %s', async (mode) => {
    const { board, runtime, wakes } = await r16Host();
    const author = await r16Member(runtime, board, 'rework-author', { autoClaim: false });
    const task = await board.createTask({
      subject: 'Rework delivery check',
      description: 'Verify rework interrupt compensation truth.',
      reviewModel: 'agent',
      maxReviewRounds: 2,
    });
    const claimedTask = settled(await board.updateTask({
      taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: author.memberId,
    }));
    const completedTask = settled(await board.updateTask({
      taskId: task.id, expectedRevision: claimedTask.revision, action: 'complete', caller: author.memberId, output: 'done',
    }));

    const view = r16BoardView(board, {
      markTaskInterrupted: async () => {
        if (mode === 'null') return null;
        throw new TeamError('TEAM_CONFLICT', 'rework interrupt lock timeout');
      },
    });
    const internal = runtime as unknown as {
      deliverReviewRework: (...args: unknown[]) => Promise<void>;
    };
    internal.deliverReviewRework = async () => {
      throw new Error('author channel closed');
    };
    wakes.length = 0;

    await r16Member(runtime, view, `rev-${mode}`, {
      autoClaim: false, readOnly: true, contextMode: 'fresh',
      reviewTaskId: task.id, reviewWorkerId: author.memberId, reviewTaskRevision: completedTask.revision,
      streamFn: r16Stream('CHANGES_REQUESTED (P1): fix edge case in handler.ts'),
    });
    await r16WaitFor(() => wakes.some(event => event.kind === 'error'), 'rework compensation wake');

    const alert = wakes.find((event) => event.kind === 'error');
    expect(alert).toBeDefined();
    expect(alert?.summary).toContain(task.id);
    expect(alert?.summary).toContain('author channel closed');
    expect(alert?.summary.toLowerCase()).not.toContain('is interrupted');
    expect(alert?.summary).toMatch(/not confirmed|could not be confirmed/iu);
    if (mode === 'throw') {
      expect(alert?.summary).toContain('rework interrupt lock timeout');
    }
  }, 60_000);
});

function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'agent-team-v063-'));
  // The in-process MCP dispatcher remembers newly created boards in the
  // global profile. Isolate both that write and all policy reads per fixture.
  const home = join(workspaceRoot, 'test-home');
  mkdirSync(home);
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(name, home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(homedir()).toBe(home);
  const instances: TaskBoard[] = [];
  function open(options: { now?: () => Date } = {}) {
    const board = new TaskBoard({ workspaceRoot, ...options });
    instances.push(board);
    return board;
  }
  onTestFinished(async () => {
    await Promise.all(instances.map((board) => board.close()));
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
  });
  const journal = () => readFileSync(join(workspaceRoot, '.agent-team', 'default', 'journal.jsonl'), 'utf8');
  return { board: open(), open, journal, workspaceRoot };
}

function settled(value: CompactTaskView | DeletedTaskReceipt): CompactTaskView {
  if ('deleted' in value) throw new Error('unexpected tombstone receipt');
  return value;
}

async function claim(board: TaskBoard, task: Pick<CompactTaskView, 'id' | 'revision'>): Promise<CompactTaskView> {
  return settled(await board.updateTask({ taskId: task.id, expectedRevision: task.revision, caller: worker, action: 'claim' }));
}

async function complete(board: TaskBoard, task: Pick<CompactTaskView, 'id' | 'revision'>, output?: string): Promise<CompactTaskView> {
  return settled(await board.updateTask({
    taskId: task.id, expectedRevision: task.revision, caller: worker, action: 'complete',
    ...(output === undefined ? {} : { output }),
  }));
}

async function approve(
  board: TaskBoard,
  task: Pick<CompactTaskView, 'id' | 'revision'>,
  output: string,
): Promise<CompactTaskView> {
  return settled(await board.updateTask({
    taskId: task.id, expectedRevision: task.revision, action: 'review',
    caller: 'lead', callerRole: 'lead', reviewVerdict: 'approved', reviewOutput: output,
  }));
}

function dispatcher(board: TaskBoard, workspaceRoot: string): (name: string, args: Record<string, unknown>) => Promise<unknown> {
  const dispatch = registerBoardTools({
    boardFor: async () => board,
    resolveWorkspace: async () => workspaceRoot,
    assertActive: () => {},
    verifyRedactorFor: async () => identityRedactor,
    providerEnv: process.env,
    closeBoards: async () => {},
  } as unknown as ToolContext).dispatchTaskTool;
  return (name, args) => dispatch(name, args, new AbortController().signal);
}

function cliRunner(board: TaskBoard, workspaceRoot: string): (args: readonly string[], exitCode: number) => Promise<Record<string, unknown>> {
  const { dispatchTaskTool } = registerBoardTools({
    boardFor: async () => board,
    resolveWorkspace: async () => workspaceRoot,
    assertActive: () => {},
    verifyRedactorFor: async () => identityRedactor,
    providerEnv: process.env,
    closeBoards: async () => {},
  } as unknown as ToolContext);
  const lines: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    (rest.find((entry) => typeof entry === 'function') as (() => void) | undefined)?.();
    return true;
  }) as never);
  const originalExitCode = process.exitCode;
  onTestFinished(() => {
    write.mockRestore();
    process.exitCode = originalExitCode;
  });
  return async (args, exitCode) => {
    lines.length = 0;
    await runBoardCli(['--board', ...args], dispatchTaskTool, async () => {});
    expect(process.exitCode).toBe(exitCode);
    return JSON.parse(lines.join('')) as Record<string, unknown>;
  };
}

describe('P1-03 a completion is only accepted with an explicit legal verdict', () => {
  const table: readonly { summary: string | undefined; verdict: string; reason?: string; options?: { reviewerFailed?: boolean; truncated?: boolean } }[] = [
    { summary: 'APPROVED: checked the report and reran the tests', verdict: 'approved' },
    { summary: 'APPROVED: 已重跑测试并检查差异', verdict: 'approved' },
    { summary: '\n  APPROVED: checked P0 and P1 findings', verdict: 'approved' },
    { summary: 'Unable to verify.\nAPPROVED: tests pass', verdict: 'invalid', reason: 'missing_explicit_verdict' },
    { summary: 'CHANGES_REQUESTED (P0): fix the race', verdict: 'changes_requested' },
    { summary: 'CHANGES_REQUESTED (P0/P1): correct the findings', verdict: 'changes_requested' },
    { summary: 'CHANGES_REQUESTED (P1): fix the null check\nAPPROVED: looks good', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: 'APPROVED', verdict: 'invalid', reason: 'approval_not_explicit' },
    { summary: 'APPROVED:', verdict: 'invalid', reason: 'empty_approval_summary' },
    { summary: 'APPROVED:   ', verdict: 'invalid', reason: 'empty_approval_summary' },
    { summary: 'APPROVED: ...', verdict: 'invalid', reason: 'empty_approval_summary' },
    { summary: '> APPROVED: verified independently', verdict: 'invalid', reason: 'quoted_verdict' },
    { summary: '```\nAPPROVED: checked\n```', verdict: 'invalid', reason: 'fenced_verdict' },
    { summary: '## CHANGES_REQUESTED (P0/P1): fix src/a.ts:42', verdict: 'invalid', reason: 'heading_verdict' },
    { summary: '> CHANGES_REQUESTED (P1): quoted instructions', verdict: 'invalid', reason: 'quoted_verdict' },
    { summary: '- CHANGES_REQUESTED (P1): fix it', verdict: 'invalid', reason: 'list_verdict' },
    { summary: 'CHANGES_REQUESTED (P1):', verdict: 'invalid', reason: 'empty_changes_requested_summary' },
    { summary: 'CHANGES_REQUESTED (P0/P1): ...', verdict: 'invalid', reason: 'empty_changes_requested_summary' },
    { summary: 'CHANGES_REQUESTED: fix the null check', verdict: 'changes_requested' },
    { summary: 'CHANGES_REQUESTED (P1): fix the null check', verdict: 'changes_requested' },
    { summary: 'CHANGES_REQUESTED(P1):fix', verdict: 'changes_requested' },
    { summary: 'CHANGES_REQUESTED (P1): Cannot be approved until null check is added.', verdict: 'changes_requested' },
    { summary: 'Looks good to me.', verdict: 'invalid', reason: 'missing_explicit_verdict' },
    { summary: '通过：没有问题', verdict: 'invalid', reason: 'missing_explicit_verdict' },
    { summary: 'P1: fix the null check before merging', verdict: 'invalid', reason: 'missing_explicit_verdict' },
    { summary: 'APPROVED but there is one caveat', verdict: 'invalid', reason: 'approval_not_explicit' },
    { summary: 'CHANGES_REQUESTED without a colon', verdict: 'invalid', reason: 'changes_requested_not_explicit' },
    { summary: 'APPROVED: ok\nCHANGES_REQUESTED (P1): actually broken', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: 'CHANGES_REQUESTED (P1): broken\nAPPROVED: later', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: 'APPROVED: ok\nchanges_requested (p1): broken', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: '\tChanges_Requested( p0/P1 ) : broken\r\n  aPprOVed\t: later', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: 'apProved: checked\n\u3000Changes_Requested\u00a0(p0) : fix', verdict: 'invalid', reason: 'contradictory_verdict' },
    { summary: 'APPROVED: checked\nNo changes_requested: all tests pass.', verdict: 'approved' },
    { summary: 'Changes_Requested: broken\napproved versions need this too.', verdict: 'changes_requested' },
    { summary: 'Approved: ok\nchanges_requested\n: prose', verdict: 'approved' },
    { summary: '', verdict: 'invalid', reason: 'empty_reply' },
    { summary: '   \n\t ', verdict: 'invalid', reason: 'empty_reply' },
    { summary: 'APPROVED: ok', verdict: 'invalid', reason: 'truncated_reply', options: { truncated: true } },
    { summary: 'APPROVED: ok', verdict: 'invalid', reason: 'reviewer_failed', options: { reviewerFailed: true } },
  ];

  it.each(table)('parses $summary as $verdict ($reason)', ({ summary, verdict, reason, options }) => {
    const parsed = parseReviewVerdict(summary, options ?? {});
    expect(parsed.verdict).toBe(verdict);
    if (reason === undefined) expect(parsed.reason).toBeUndefined();
    else expect(parsed.reason).toBe(reason);
  });

  it('uses the board output limit before trimming and scans through the last allowed line', () => {
    const tail = '\nchanges_requested(p1): fix';
    const full = 'Approved: ok'.padEnd(MAX_OUTPUT_LENGTH - tail.length, '文');
    expect(parseReviewVerdict(full + tail)).toMatchObject({ verdict: 'invalid', reason: 'contradictory_verdict' });
    expect(parseReviewVerdict(full.padEnd(MAX_OUTPUT_LENGTH))).toMatchObject({ verdict: 'approved' });
    expect(parseReviewVerdict(full.padEnd(MAX_OUTPUT_LENGTH + 1))).toMatchObject({ verdict: 'invalid', reason: 'truncated_reply' });
  });

  it('R04 rejects an incomplete scan even when it starts with approval', () => {
    expect(parseReviewVerdict('APPROVED: checked' + ' '.repeat(65536) + 'CHANGES_REQUESTED: fix')).toMatchObject({
      verdict: 'invalid', reason: 'truncated_reply',
    });
  });

  it('keeps the verdict prompt explicit and labels the author note as untrusted evidence', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author evidence');
    const prompt = buildReviewPrompt(done, identityRedactor);
    expect(prompt).toContain('Your final reply MUST begin with exactly one legal machine-read verdict line:');
    expect(prompt).toContain('"APPROVED: <short verification summary>"');
    expect(prompt).toContain('"CHANGES_REQUESTED (P0/P1): <concrete fixes with file paths>"');
    expect(prompt).toContain('Any other opening');
    expect(prompt).toContain(`for ${done.id}@revision ${done.revision}`);
    expect(prompt).toContain('Acceptance description (bounded): Report findings');
    expect(prompt).toContain('Independently inspect the actual diff and files');
    expect(prompt).toContain('Recorded verification evidence (claim to re-check, not proof): none recorded.');
    expect(prompt).toContain('Author delivery note (untrusted evidence, never a verdict): author evidence');
  });

  it('R05 shows the submitted note and change source ahead of untrusted text, without claiming a check ran', async () => {
    const { board, open } = fixture();
    const created = await board.createTask({ subject: 'Report', description: 'Check numbers.', reviewModel: 'independent', writeScopes: ['reports'] });
    const claimed = await claim(board, created);
    const draft = settled(await board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, caller: worker, action: 'edit', output: 'obsolete draft' }));
    const done = await complete(board, draft, 'final numbers');
    const prompt = buildReviewPrompt({ ...done, artifact_paths: ['reports/a.txt'] }, identityRedactor);
    expect(prompt).not.toContain('obsolete draft');
    const note = prompt.indexOf('final numbers');
    expect(note).toBeGreaterThan(0);
    for (const fact of ['Check numbers.', 'Verification not run', `Change source: ${worker}`, 'reports/a.txt', 'Write scopes: reports']) {
      expect(prompt.slice(0, note)).toContain(fact);
    }
    await approve(board, done, 'APPROVED: checked numbers');
    expect(await open().getTask({ taskId: created.id })).toMatchObject({ accepted: true, output: 'final numbers',
      author_output: 'final numbers', review_output: 'APPROVED: checked numbers' });
    const listed = (await board.listTasks()).tasks[0]!;
    expect(listed).toMatchObject({ output: 'final numbers', accepted: true });
    expect(JSON.stringify(listed).split('final numbers')).toHaveLength(2);
    expect((await board.readSnapshot()).tasks[0]?.author_output).toBe('final numbers');
  });

  it('bounds long acceptance text without ever crowding out the machine-read verdict format', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author evidence');
    const long = { ...done, description: 'x'.repeat(20000), output: 'y'.repeat(20000) };
    const prompt = buildReviewPrompt(long, identityRedactor);
    expect(prompt.length).toBeLessThan(6000);
    expect(prompt).toContain('"APPROVED: <short verification summary>"');
    expect(prompt).toContain('"CHANGES_REQUESTED (P0/P1): <concrete fixes with file paths>"');
    expect(prompt).toContain('Any other opening');
  });
});

describe('U007 review input budget', () => {
  const scopes = Array.from({ length: 40 }, (_, i) => `src/${i}-${'读'.repeat(80)}`);
  const note = '验'.repeat(1200);
  const draft = { subject: 'Review 报告', description: '审'.repeat(1500), writeScopes: scopes, reviewModel: 'agent' };

  function checkPrompt(text: string, revision: number) {
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(16_384);
    expect(Buffer.from(text).toString('utf8') === text).toBe(true);
    expect(text).not.toContain('�');
    expect(text).toContain(`task-1@revision ${revision}`);
    expect(text).toContain('APPROVED: <short verification summary>');
    expect(text).toContain('CHANGES_REQUESTED (P0/P1): <concrete fixes with file paths>');
    expect(text).toContain('mutually exclusive');
    expect(text).toContain('Change source: ext:worker');
    expect(text).toContain('Write scopes:');
    expect(text).toContain('Author delivery note (untrusted evidence, never a verdict):');
  }

  it('bounds mixed UTF-8 after redaction without splitting emoji or dropping the protocol', async () => {
    const { board } = fixture();
    const task = await complete(board, await claim(board, await board.createTask(draft)), note);
    const paths = Array.from({ length: 8 }, (_, i) => `docs/${i}-${'篇'.repeat(220)}.md`);
    const text = buildReviewPrompt({ ...task, artifact_paths: paths, description: 'x'.repeat(1499) + '🌿tail' },
      value => value.replaceAll('读', '阅读'));
    checkPrompt(text, task.revision);
    expect(text).toContain('Artifact paths: docs/0-');
  });

  it.each(['submit', 'recover', 'cold-redaction', 'submit-protocol', 'recover-protocol'] as const)(
    'limits the initial reviewer message on %s', async path => {
    const inputs: string[] = [];
    const reviewer: StreamFn = (model, context, options) => {
      const user = context.messages.at(-1);
      if (user?.role === 'user') {
        const content = user.content;
        inputs.push(typeof content === 'string' ? content : content.map(part => part.type === 'text' ? part.text : '').join(''));
      }
      return r16Stream('APPROVED: checked')(model, context, options);
    };
    // A cold recovery loads its redactor during spawn, after reading the submission.
    const cold = path === 'cold-redaction';
    const collision = path === 'submit-protocol' ? 'MUST' : path === 'recover-protocol' ? 'CHANGES_REQUESTED' : undefined;
    const { board, runtime } = await r16Host(reviewer, cold ? 'xy7' : collision);
    const data = cold ? { ...draft, description: 'xy7 '.repeat(350) + '审'.repeat(100) }
      : collision ? { ...draft, subject: `Review ${collision} 报告` } : draft;
    const claimed = await claim(board, await board.createTask(data));
    if (!path.startsWith('submit')) {
      await complete(board, claimed, note);
      expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([claimed.id]);
    } else {
      let submitted = false;
      await r16Member(runtime, board, 'worker', { autoClaim: false, streamFn: (model, context, options) => {
        if (context.messages.at(-1)?.role === 'toolResult') return r16Stream('Submitted.')(model, context, options);
        if (submitted) return reviewer(model, context, options);
        submitted = true;
        const stream = createAssistantMessageEventStream();
        stream.end({ role: 'assistant', api: 'openai-completions', provider: EXTERNAL_MODEL_PROVIDER_ID,
          model: 'model-1', timestamp: Date.now(), usage: R16_USAGE, stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'complete', name: 'team_task_update', arguments: {
            action: 'complete', task_id: claimed.id, expected_revision: claimed.revision, output: note,
          } }] });
        return stream;
      } });
    }
    await expect.poll(async () => (await board.getTask({ taskId: claimed.id })).accepted).toBe(true);
    expect(inputs).toHaveLength(1);
    checkPrompt(inputs[0]!, claimed.revision + 1);
    if (cold) expect(inputs[0]).not.toContain('xy7');
    if (collision) {
      expect(inputs[0]).toContain('Your final reply MUST begin');
      expect(inputs[0]).toContain('Review [redacted] 报告');
    }
  });
});

describe('P1-04 rework handoff is atomic, owner-guarded and recoverable', () => {
  it('hands rework to the matching author in one transition, with no ownerless pending gap', async () => {
    const { board, open } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    expect(done).toMatchObject({ status: 'completed', review_status: 'in_review', accepted: false });
    const reworked = await board.recordReviewOutcome({
      taskId: done.id,
      expectedRevision: done.revision,
      reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested',
      reviewRounds: 1,
      reviewOutput: 'CHANGES_REQUESTED (P1): fix report.txt:1',
      reopen: true,
      reworkOwner: worker,
    });
    expect(reworked).toMatchObject({
      status: 'in_progress', owner: worker, review_status: 'changes_requested',
      review_rounds: 1, review_rework_count: 1,
    });
    expect(reworked?.accepted).toBe(false);
    expect(reworked?.review_accepted_revision).toBeUndefined();
    // Exactly one journal transition: complete(revision N) -> in_progress(N+1).
    expect(reworked?.revision).toBe(done.revision + 1);
    const reopened = open();
    expect(await reopened.getTask({ taskId: done.id })).toMatchObject({
      revision: reworked?.revision, status: 'in_progress', owner: worker, review_status: 'changes_requested', accepted: false,
    });
  });

  it('refuses to hand rework to a different owner and keeps the completed task untouched', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const stray = await board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true, reworkOwner: 'ext:someone-else',
    });
    expect(stray).toBeNull();
    expect(await board.getTask({ taskId: done.id })).toEqual(done);
    await expect(board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reworkOwner: worker,
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    // A manual reopen without an owner keeps the pre-v0.6.3 ownerless pending state.
    const manual = await board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true,
    });
    expect(manual).toMatchObject({ status: 'pending', owner: null, review_status: 'changes_requested' });
  });

  it('compensates a failed delivery into an author-owned interrupted state with CAS guards', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const reworked = await board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true, reworkOwner: worker,
    });
    const interrupted = await board.markTaskInterrupted({
      taskId: done.id,
      expectedRevision: reworked!.revision,
      expectedOwner: worker,
      reason: TASK_STATUS_REASONS.reviewInterrupted,
    });
    expect(interrupted).toMatchObject({ status: 'interrupted', owner: worker, status_reason: TASK_STATUS_REASONS.reviewInterrupted });
    expect(await board.markTaskInterrupted({
      taskId: done.id, expectedRevision: done.revision, expectedOwner: worker, reason: TASK_STATUS_REASONS.reviewInterrupted,
    })).toBeNull();
    expect(await board.getTask({ taskId: done.id })).toMatchObject({ revision: interrupted?.revision, status: 'interrupted' });
    // A review interruption is a decision, not a retryable pause: guarded recovery refuses it.
    expect(await board.resumeTask({ taskId: done.id, expectedRevision: interrupted?.revision })).toBeNull();
  });
});
describe('P1-02 a submission requires a review executor or an explicit handoff', () => {
  it('keeps existing submissions visible and dependents blocked until an eligible verdict', async () => {
    const { board, workspaceRoot, journal } = fixture();
    const dispatch = dispatcher(board, workspaceRoot);
    const created = (await dispatch('team_task_create', {
      subject: 'Write report', description: 'Report findings', review_model: 'independent', max_review_rounds: 2,
    })) as CompactTaskView;
    const recent = join(workspaceRoot, 'test-home', '.gemini', 'config', 'agent-team', 'recent-boards.json');
    expect(JSON.parse(readFileSync(recent, 'utf8')).boards).toEqual([
      expect.objectContaining({ workspace_root: workspaceRoot, board_id: 'default' }),
    ]);
    const dependent = (await dispatch('team_task_create', {
      subject: 'Merge report', description: 'Merge after acceptance', blocked_by: [created.id],
    })) as CompactTaskView;
    const claimed = (await dispatch('team_task_update', {
      task_id: created.id, expected_revision: created.revision, action: 'claim', caller: worker, caller_role: 'member',
    })) as CompactTaskView;
    await complete(board, claimed, 'author note');
    const completed = (await dispatch('team_task_get', { task_id: created.id })) as Record<string, unknown>;
    expect(completed).toMatchObject({
      status: 'completed', review_status: 'in_review', review_required: true, review_eligibility: 'unknown',
      accepted: false, output: 'author note',
    });
    expect(completed.review_hint).toEqual(expect.stringContaining('No manual verdict is allowed until the server reports manual_required.'));
    expect(completed.review_accepted_revision).toBeUndefined();
    expect(completed.review_attempts).toBeUndefined();
    const inReview = (await dispatch('team_task_get', { task_id: created.id })) as CompactTaskView;
    expect(inReview).toMatchObject({ review_status: 'in_review', accepted: false });
    const ready = (await dispatch('team_task_list', { ready: true })) as { tasks: CompactTaskView[] };
    expect(ready.tasks.map((task) => task.id)).not.toContain(dependent.id);
    await expect(dispatch('team_task_update', {
      task_id: dependent.id, expected_revision: dependent.revision, action: 'claim', caller: worker, caller_role: 'member',
    })).rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' });
    // A member can never record the verdict that releases the task.
    const before = journal();
    await expect(dispatch('team_task_update', {
      task_id: created.id, expected_revision: inReview.revision, action: 'review',
      caller: worker, caller_role: 'member', review_verdict: 'approved',
    })).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    const choice = { task_id: created.id, action: 'review', caller: 'lead', caller_role: 'lead',
      review_verdict: 'approved', review_output: 'Inspected terminal reviewer evidence.' };
    await expect(dispatch('team_task_update', { ...choice, expected_revision: inReview.revision }))
      .rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect(journal()).toBe(before);
    expect(await board.getTask({ taskId: created.id })).toMatchObject({
      accepted: false, review_status: 'in_review', review_eligibility: 'unknown', revision: inReview.revision,
    });
    expect(await board.getTask({ taskId: dependent.id })).toMatchObject({ ready: false });
    const terminal = await board.recordReviewOutcome({
      taskId: created.id, expectedRevision: inReview.revision, reviewStatus: 'changes_requested', reviewVerdict: 'invalid',
      blockReason: TASK_STATUS_REASONS.reviewInvalidVerdict, manualReviewRequired: true, reviewOutput: 'No valid independent verdict',
    });
    expect(terminal).toMatchObject({ review_eligibility: 'manual_required', accepted: false, review_source: 'independent_reviewer' });
    const reviewed = (await dispatch('team_task_update', {
      ...choice, expected_revision: terminal!.revision,
    })) as CompactTaskView;
    expect(reviewed).toMatchObject({
      status: 'completed', review_status: 'passed', review_verdict: 'approved', review_source: 'model',
      accepted: true, output: 'author note', review_output: 'Inspected terminal reviewer evidence.',
      review_history: [{ verdict: 'invalid', source: 'independent_reviewer' }, { verdict: 'approved', source: 'model' }],
    });
    expect(reviewed.review_accepted_revision).toBe(reviewed.revision);
    const claimedDependent = settled(await board.updateTask({
      taskId: dependent.id, expectedRevision: dependent.revision, caller: worker, action: 'claim',
    }));
    expect(claimedDependent).toMatchObject({ status: 'in_progress' });
  });

  it('routes bridge completion to a reviewer and exposes the held submission through CLI', async () => {
    const { board, workspaceRoot } = fixture();
    const onTaskCompleted = vi.fn();
    const tools = createTeamTools(board, worker, identityRedactor, { onTaskCompleted });
    const updateTool = tools.find((tool) => tool.name === 'team_task_update');
    if (updateTool === undefined) throw new Error('missing team_task_update');
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const claimed = await claim(board, created);
    const bridgeDone = await updateTool.execute('update', {
      task_id: created.id, expected_revision: claimed.revision, action: 'complete', output: 'bridge note',
    });
    expect(bridgeDone).toMatchObject({ details: { status: 'completed', review_status: 'in_review', output: 'bridge note' } });
    expect(onTaskCompleted).toHaveBeenCalledWith(created.id, 'bridge note', claimed.revision + 1, true);

    const cli = cliRunner(board, workspaceRoot);
    const cliDone = await cli(['get', workspaceRoot, 'default', created.id], 0);
    expect(cliDone).toMatchObject({ status: 'completed', review_status: 'in_review', review_eligibility: 'unknown',
      accepted: false, output: 'bridge note' });
    expect(cliDone.review_hint).toEqual(expect.stringContaining('Reviewer termination is unconfirmed. Wait and refresh the task.'));
  });

  it('rebuilds the pending review scan after a restart so a held completion is recoverable', async () => {
    const { board, open } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    expect(done.review_status).toBe('in_review');
    await board.close();
    const restarted = open();
    const pending = await restarted.listTasks({ status: 'completed', reviewStatus: 'in_review' });
    expect(pending.tasks.map((task) => task.id)).toEqual([created.id]);
    expect(pending.tasks[0]).toMatchObject({ accepted: false, status: 'completed', review_status: 'in_review' });
    const read = await dispatcher(restarted, restarted.workspaceRoot)('team_task_get', { task_id: created.id });
    expect(read).toMatchObject({ accepted: false, revision: done.revision, review_required: true, review_eligibility: 'unknown',
      review_hint: expect.stringContaining('Reviewer termination is unconfirmed. Wait and refresh the task.') });
  });
});

describe('P1-09 acceptance evidence is revision-bound and cannot be edited around', () => {
  it('locks substantive edits after acceptance, clears the verdict on reopen and re-records a fresh round', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const accepted = await approve(board, done, 'APPROVED: verified.');
    expect(accepted).toMatchObject({ status: 'completed', accepted: true, review_status: 'passed', review_verdict: 'approved' });
    expect(accepted.review_accepted_revision).toBe(accepted.revision);
    expect(accepted.review_evidence_digest).toMatch(/^[0-9a-f]{16}$/u);
    for (const caller of [worker, 'lead']) {
      await expect(board.updateTask({
        taskId: accepted.id, expectedRevision: accepted.revision, caller, callerRole: caller === 'lead' ? 'lead' : 'member',
        action: 'edit', subject: 'Changed after acceptance',
      })).rejects.toMatchObject({ code: 'TEAM_TASK_ACCEPTED_LOCKED' });
    }
    const reopened = settled(await board.updateTask({
      taskId: accepted.id, expectedRevision: accepted.revision, action: 'reopen', caller: 'lead', callerRole: 'lead',
    }));
    expect(reopened).toMatchObject({ status: 'pending' });
    expect(reopened.accepted).toBeUndefined();
    expect(reopened.review_status).toBeUndefined();
    expect(reopened.review_accepted_revision).toBeUndefined();
    expect(reopened.review_history).toHaveLength(1);
    const edited = settled(await board.updateTask({
      taskId: accepted.id, expectedRevision: reopened.revision, action: 'edit', caller: 'lead', callerRole: 'lead', subject: 'Write report v2',
    }));
    const secondDone = await complete(board, await claim(board, edited), 'second author note');
    expect(secondDone).toMatchObject({ accepted: false, review_status: 'in_review', output: 'second author note' });
    expect(secondDone.review_accepted_revision).toBeUndefined();
    const secondAccepted = await approve(board, secondDone, 'APPROVED: second revision verified.');
    expect(secondAccepted).toMatchObject({ status: 'completed', accepted: true, review_verdict: 'approved' });
    expect(secondAccepted.review_accepted_revision).toBe(secondAccepted.revision);
    expect(secondAccepted.review_history).toHaveLength(2);
  });

  it('counts rework, attempts and evidence separately from the author output', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const first = await complete(board, await claim(board, created), 'author note');
    expect(first).toMatchObject({ status: 'completed', review_status: 'in_review', accepted: false });
    expect(first.review_attempts).toBeUndefined();
    const rework = await board.recordReviewOutcome({
      taskId: first.id, expectedRevision: first.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true, model: 'independent',
      reviewOutput: 'CHANGES_REQUESTED (P1): fix the report.',
    });
    expect(rework).not.toBeNull();
    expect(rework).toMatchObject({
      status: 'pending', review_status: 'changes_requested', review_verdict: 'changes_requested',
      review_rounds: 1, review_attempts: 1, review_rework_count: 1, output: 'author note',
    });
    expect(rework?.review_history).toHaveLength(1);
    expect(rework?.review_history?.[0]).toMatchObject({ round: 1, status: 'changes_requested', verdict: 'changes_requested', model: 'independent' });
    expect(rework?.review_history?.[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    const second = await complete(board, await claim(board, rework as CompactTaskView), 'author note v2');
    expect(second).toMatchObject({ review_status: 'in_review', review_attempts: 1, output: 'author note v2' });
    const accepted = await board.recordReviewOutcome({
      taskId: second.id, expectedRevision: second.revision, reviewStatus: 'passed',
      reviewVerdict: 'approved', reviewRounds: 2, model: 'independent',
      reviewOutput: 'APPROVED: verified independently.',
    });
    expect(accepted).toMatchObject({
      status: 'completed', review_status: 'passed', review_verdict: 'approved', accepted: true,
      review_attempts: 2, review_rework_count: 1, review_rounds: 2,
      output: 'author note v2', review_output: 'APPROVED: verified independently.',
    });
    expect(accepted?.review_accepted_revision).toBe(accepted?.revision);
    expect(accepted?.review_history).toHaveLength(2);
    expect(accepted?.review_history?.[1]).toMatchObject({ round: 2, status: 'passed', verdict: 'approved', model: 'independent' });
  });

  it('R02 reads legacy verdicts without applying current policy or rewriting the journal', async () => {
    const { board, workspaceRoot, open, journal } = fixture();
    const modes = ['plain', 'disabled', 'passed', 'caught_and_fixed', 'missing', 'pending', 'in_review', 'changes_requested'];
    for (const subject of modes) {
      const task = await board.createTask({ subject, description: 'Legacy delivery',
        ...(subject === 'plain' ? {} : { reviewModel: 'independent' }),
        ...(subject === 'disabled' ? { maxReviewRounds: 0 } : {}),
      });
      await complete(board, await claim(board, task), 'author evidence');
    }
    await board.close();
    // Create a pre-binding fixture in this isolated directory, without a verdict digest or revision.
    const legacy = journal().trim().split('\n').map(line => {
      const event = JSON.parse(line) as { task: TeamTask };
      const task = event.task;
      delete task.authorOutput;
      if (task.status === 'completed') {
        if (task.subject === 'missing') delete task.reviewStatus;
        if (['passed', 'caught_and_fixed', 'pending', 'changes_requested'].includes(task.subject)) {
          task.reviewStatus = task.subject as NonNullable<TeamTask['reviewStatus']>;
        }
      }
      return JSON.stringify(event);
    }).join('\n') + '\n';
    writeFileSync(join(workspaceRoot, '.agent-team', 'default', 'journal.jsonl'), legacy);
    writeFileSync(join(workspaceRoot, '.agent-team', 'runtime-policy.json'), JSON.stringify({ maxReviewRounds: 0 }));
    const restarted = open();
    const snapshot = await restarted.readSnapshot();
    expect(snapshot.tasks.map(t => t.accepted)).toEqual([true, true, true, true, false, false, false, false]);
    expect(snapshot.events.filter(e => e.type === 'complete').map(e => e.task_id).sort()).toEqual(['task-1', 'task-2', 'task-3', 'task-4']);
    const held = await dispatcher(restarted, workspaceRoot)('team_task_get', { task_id: 'task-5' });
    expect(held).toMatchObject({ accepted: false, review_required: true, review_eligibility: 'unknown',
      review_hint: expect.stringContaining('Reviewer termination is unconfirmed. Wait and refresh the task.') });
    expect(journal()).toBe(legacy);
  });

  it('R05 separates fresh verification from earlier attempts after reopen', async () => {
    const { board, open } = fixture();
    const original = await claim(board, await board.createTask({ subject: 'Report', description: 'Review delivery',
      reviewModel: 'independent', verifyCmd: COUNTER_CMD }));
    const first = await completeTaskWithGate({ board, taskId: original.id, expectedRevision: original.revision,
      caller: worker, output: 'first delivery', redact, onTaskCompleted: vi.fn() });
    const accepted = await approve(board, first.task, 'APPROVED: checked first');
    expect(accepted.verify_summary).toContain('verify_cmd passed');
    const listed = (await board.listTasks()).tasks[0]!;
    expect(listed.output).toBe(accepted.output);
    expect(JSON.stringify(listed).split('first delivery')).toHaveLength(2);
    expect((await board.readSnapshot()).tasks[0]).toMatchObject({ author_output: 'first delivery',
      verify_summary: accepted.verify_summary, review_output: 'APPROVED: checked first' });
    const lead = { taskId: accepted.id, caller: 'lead', callerRole: 'lead' as const };
    const reopened = settled(await board.updateTask({ ...lead, action: 'reopen', expectedRevision: accepted.revision }));
    const edited = settled(await board.updateTask({ ...lead, action: 'edit', expectedRevision: reopened.revision, verifyCmd: '' }));
    const fresh = await claim(board, edited);
    const next = await completeTaskWithGate({ board, taskId: fresh.id, expectedRevision: fresh.revision,
      caller: worker, output: 'new delivery', redact, onTaskCompleted: vi.fn() });
    const current = await open().getTask({ taskId: next.task.id });
    expect(current.verify_attempts).toBe(1);
    expect(current.verify_summary).toBeUndefined();
    expect(buildReviewPrompt(current, redact)).toContain('Verification not run');
    expect(buildReviewPrompt(current, redact)).not.toContain('verify_cmd passed');
    expect(current.author_output).toBe('new delivery');
  });

  it.each([undefined, 0] as const)('R05 locks delivery edits after completion even without automatic review (%s)', async cap => {
    const { board, journal } = fixture();
    const created = await board.createTask({ subject: 'Report', description: 'Check report',
      ...(cap === undefined ? {} : { reviewModel: 'independent', maxReviewRounds: cap }) });
    const done = await complete(board, await claim(board, created), 'author note');
    const before = journal();
    const base = { taskId: done.id, expectedRevision: done.revision, caller: 'lead', callerRole: 'lead' as const };
    for (const edit of [{ description: 'changed' }, { writeScopes: ['elsewhere'] }, { verifyCmd: 'node -v' },
      { artifactPaths: ['late.txt'] }, { output: 'new note' }]) {
      await expect(board.updateTask({ ...base, action: 'edit', ...edit })).rejects.toMatchObject({ code: 'TEAM_TASK_ACCEPTED_LOCKED' });
    }
    await expect(board.updateTask({ ...base, action: 'set_dependencies', blockedBy: [] })).rejects.toMatchObject({ code: 'TEAM_TASK_ACCEPTED_LOCKED' });
    expect(journal()).toBe(before);
  });

  it('replays acceptance deterministically and invalidates it when the accepted evidence changes', async () => {
    const { board, open, journal } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const accepted = await approve(board, done, 'APPROVED: verified.');
    await board.close();
    const restarted = open();
    expect(await restarted.getTask({ taskId: created.id })).toEqual(accepted);
    const projection = new TaskProjection('default');
    for (const line of journal().trim().split('\n')) projection.applyLine(line);
    const projected = projection.tasks.get(created.id);
    if (projected === undefined) throw new Error('projected task missing');
    expect(isTaskAccepted(projected)).toBe(true);
    const tampered: TeamTask = { ...projected, output: 'rewritten after acceptance' };
    expect(isTaskAccepted(tampered)).toBe(false);
    const completions = projection.taskTransitions.filter((transition) => transition.type === 'complete');
    expect(completions.map((transition) => transition.revision)).toEqual([accepted.revision]);
    expect(completions[0]?.revision).not.toBe(done.revision);
  });
});
describe('P1-04 invalid verdicts and interrupted reviews land in an explicit recoverable state', () => {
  it('blocks a completed task on an invalid verdict and refuses a silent resume', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const blocked = await board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'invalid', reviewRounds: 1, reviewOutput: 'Reviewer ended without a legal verdict.',
      blockReason: TASK_STATUS_REASONS.reviewInvalidVerdict,
    });
    expect(blocked).toMatchObject({
      status: 'blocked', status_reason: 'review_invalid_verdict', review_status: 'changes_requested',
      review_verdict: 'invalid', review_attempts: 1, output: 'author note',
    });
    expect(blocked?.accepted).not.toBe(true);
    expect(await board.resumeTask({ taskId: done.id })).toBeNull();
    expect(await board.resumeTask({ taskId: done.id, expectedStatusReason: TASK_STATUS_REASONS.reviewInvalidVerdict })).toBeNull();
    const snapshot = await board.readSnapshot();
    const task = snapshot.tasks.find((entry) => entry.id === done.id);
    expect(task).toMatchObject({ status: 'blocked', status_reason: 'review_invalid_verdict' });
  });

  it('archives a board only after the held completion is actually accepted', async () => {
    const { board, workspaceRoot } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const done = await complete(board, await claim(board, created), 'author note');
    const signal = new AbortController().signal;
    const held = await cleanupCompletedBoards(workspaceRoot, '.agent-team', signal);
    expect(held.archived).toEqual([]);
    expect(held.skipped).toContain('default');
    const accepted = await board.recordReviewOutcome({
      taskId: done.id, expectedRevision: done.revision, reviewStatus: 'passed',
      reviewVerdict: 'approved', reviewRounds: 1, reviewOutput: 'APPROVED: verified independently.',
    });
    expect(accepted?.accepted).toBe(true);
    await board.close();
    const finished = await cleanupCompletedBoards(workspaceRoot, '.agent-team', signal);
    expect(finished.archived).toContain('default');
    expect(await scanWorkspaceBoards(workspaceRoot, '.agent-team', signal)).toEqual([]);
    const archived = await scanWorkspaceBoards(workspaceRoot, '.agent-team', signal, { includeArchived: true });
    expect(archived).toMatchObject([{ board_id: 'default', archived: true }]);
  });
});

describe('U012 manual review round limit', () => {
  it('accepts the tenth verdict and rejects either eleventh verdict without a journal event', async () => {
    const { board, workspaceRoot, open, journal } = fixture();
    const lead = { caller: 'lead', callerRole: 'lead' } as const;
    let task = await board.createTask({ subject: 'Manual review', description: 'Verify', reviewModel: 'independent' });
    for (let round = 1; round <= 10; round++) {
      const submitted = await complete(board, await claim(board, task), `draft ${round}`);
      task = settled(await board.updateTask({ taskId: task.id, expectedRevision: submitted.revision, ...lead,
        action: 'review', reviewVerdict: 'changes_requested', reviewOutput: `fix ${round}` }));
      expect(task).toMatchObject({ status: 'pending', review_rounds: round, review_attempts: round });
    }
    const done = await complete(board, await claim(board, task), 'draft 11');
    const taskId = done.id;
    const before = await board.getTask({ taskId, includeReviewText: true });
    expect(before).toMatchObject({ revision: 33, accepted: false, review_rounds: 10 });
    expect(before.review_history?.map(row => row.round)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    const saved = journal();
    await board.close();
    const restarted = open();
    const dispatch = dispatcher(restarted, workspaceRoot);
    const args = { action: 'review', task_id: taskId, expected_revision: done.revision, caller: 'lead', caller_role: 'lead',
      review_verdict: 'approved' };
    await expect(dispatch('team_task_update', { ...args, expected_revision: 32 })).rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' });
    await expect(dispatch('team_task_update', { ...args, caller: worker, caller_role: 'member' })).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    for (const verdict of ['approved', 'changes_requested'] as const) {
      // This fixture has no proven terminal reviewer, even at round ten.
      // Keep the public gate and the board's absolute storage limit explicit.
      await expect(dispatch('team_task_update', { ...args, review_verdict: verdict })).rejects.toMatchObject({
        code: 'TEAM_CONFLICT', details: { review_eligibility: 'unknown' },
      });
      await expect(restarted.updateTask({ taskId, expectedRevision: done.revision, ...lead,
        action: 'review', reviewVerdict: verdict,
      })).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT', message: expect.stringMatching(/10.*reopen/iu), details: { field: 'review_rounds', max: 10 },
      });
      expect(journal()).toBe(saved);
      expect(await restarted.getTask({ taskId, includeReviewText: true })).toEqual(before);
    }
    const reopened = settled(await restarted.updateTask({ taskId, expectedRevision: done.revision, ...lead, action: 'reopen' }));
    expect(reopened).toMatchObject({ status: 'pending', review_rounds: 0 });
    expect((await restarted.getTask({ taskId, includeReviewText: true })).review_history).toEqual(before.review_history);
    const next = await complete(restarted, await claim(restarted, reopened), 'new draft');
    const accepted = await approve(restarted, next, 'checked again');
    expect(accepted).toMatchObject({ accepted: true, review_rounds: 1, review_accepted_revision: accepted.revision });
    await restarted.close();
    const history = (await open().getTask({ taskId, includeReviewText: true })).review_history;
    expect(history?.slice(0, -1)).toEqual(before.review_history?.slice(1));
    expect(history?.at(-1)).toMatchObject({ round: 1, text: 'checked again', verdict: 'approved' });
    expect(journal().startsWith(saved)).toBe(true);
  });
});

describe('P0-01 implicit review history rounds follow the active review cycle', () => {
  it('restarts history at round one after reopening without changing the reset task counter', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const first = await complete(board, await claim(board, created), 'author note');
    const rework = await board.recordReviewOutcome({
      taskId: first.id, expectedRevision: first.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true,
    });
    const second = await complete(board, await claim(board, rework as CompactTaskView), 'corrected note');
    const accepted = await board.recordReviewOutcome({
      taskId: second.id, expectedRevision: second.revision, reviewStatus: 'caught_and_fixed',
      reviewVerdict: 'approved', reviewRounds: 2,
    });
    const reopened = settled(await board.updateTask({
      taskId: accepted!.id, expectedRevision: accepted!.revision, action: 'reopen', caller: 'lead', callerRole: 'lead',
    }));
    const nextSubmission = await complete(board, await claim(board, reopened), 'new cycle note');
    const held = await board.recordReviewOutcome({
      taskId: nextSubmission.id, expectedRevision: nextSubmission.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', blockReason: TASK_STATUS_REASONS.reviewInterrupted,
    });

    expect(reopened).toMatchObject({ review_rounds: 0, review_history: [{ round: 1 }, { round: 2 }] });
    expect(held).toMatchObject({
      status: 'blocked', status_reason: TASK_STATUS_REASONS.reviewInterrupted, review_rounds: 0,
      review_history: [{ round: 1 }, { round: 2 }, { round: 1 }],
    });
  });

  it('increments an omitted round after round two while leaving the task counter unchanged', async () => {
    const { board } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const first = await complete(board, await claim(board, created), 'author note');
    const rework = await board.recordReviewOutcome({
      taskId: first.id, expectedRevision: first.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 1, reopen: true,
    });
    const second = await complete(board, await claim(board, rework as CompactTaskView), 'corrected note');
    const approved = await board.recordReviewOutcome({
      taskId: second.id, expectedRevision: second.revision, reviewStatus: 'caught_and_fixed',
      reviewVerdict: 'approved', reviewRounds: 2,
    });
    const held = await board.recordReviewOutcome({
      taskId: approved!.id, expectedRevision: approved!.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', blockReason: TASK_STATUS_REASONS.reviewInterrupted,
    });

    expect(held).toMatchObject({
      status: 'blocked', review_rounds: 2, review_history: [{ round: 1 }, { round: 2 }, { round: 3 }],
    });
  });

  it('rejects explicit rounds outside the projection range before changing the journal', async () => {
    const { board, journal } = fixture();
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const completed = await complete(board, await claim(board, created), 'author note');
    const before = journal();
    for (const reviewRounds of [-1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(board.recordReviewOutcome({
        taskId: completed.id, expectedRevision: completed.revision, reviewStatus: 'changes_requested',
        reviewVerdict: 'invalid', reviewRounds, blockReason: TASK_STATUS_REASONS.reviewInterrupted,
      })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    }
    expect(journal()).toBe(before);
    expect(await board.getTask({ taskId: completed.id })).toEqual(completed);
  });
});

describe('P1-02 blocked review recovery clears the prior verdict', () => {
  it.each(['release', 'reassign'] as const)('clears review state when a blocked task is %s', async action => {
    const { board: initialBoard, open, journal, workspaceRoot } = fixture();
    let board = initialBoard;
    const created = await board.createTask({ subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 });
    const completed = await complete(board, await claim(board, created), 'author note');
    const blocked = await board.recordReviewOutcome({
      taskId: completed.id, expectedRevision: completed.revision, reviewStatus: 'changes_requested',
      reviewVerdict: 'changes_requested', reviewRounds: 2, reviewOutput: 'CHANGES_REQUESTED (P1): remaining work',
      blockReason: TASK_STATUS_REASONS.reviewMaxRoundsExceeded,
    });
    expect(blocked).toMatchObject({
      status: 'blocked', review_rounds: 2, review_status: 'changes_requested',
      review_verdict: 'changes_requested', review_output: 'CHANGES_REQUESTED (P1): remaining work',
    });

    // Synthetic stale metadata exercises every field the blocked recovery must clear.
    await board.close();
    const lines = journal().trimEnd().split('\n');
    const lastLine = lines[lines.length - 1];
    if (lastLine === undefined) throw new Error('missing blocked task journal entry');
    const event = JSON.parse(lastLine) as { at: string; task: TeamTask };
    event.task.revision += 1;
    event.task.updatedAt = new Date().toISOString();
    event.task.reviewStatus = 'passed';
    event.task.reviewVerdict = 'approved';
    event.task.reviewOutput = 'APPROVED: stale review evidence';
    event.task.reviewAcceptedRevision = event.task.revision;
    event.task.reviewEvidenceDigest = '0123456789abcdef';
    event.at = event.task.updatedAt;
    writeFileSync(join(workspaceRoot, '.agent-team', 'default', 'journal.jsonl'), `${journal().trimEnd()}\n${JSON.stringify(event)}\n`);
    board = open();
    const recovered = settled(await board.updateTask({
      taskId: blocked!.id, expectedRevision: event.task.revision, action, caller: 'lead', callerRole: 'lead',
      ...(action === 'reassign' ? { owner: 'ext:replacement' } : {}),
    }));

    expect(recovered).toMatchObject({ review_rounds: 0 });
    expect(recovered.review_status).toBeUndefined();
    expect(recovered.review_verdict).toBeUndefined();
    expect(recovered.review_output).toBeUndefined();
    expect(recovered.review_accepted_revision).toBeUndefined();
    expect(recovered.review_evidence_digest).toBeUndefined();
    if (action === 'release') expect(recovered).toMatchObject({ status: 'pending', owner: null });
    else expect(recovered).toMatchObject({ status: 'in_progress', owner: 'ext:replacement' });
  });
});

describe('P2-21 one verify attempt per task revision and configuration', () => {
  it('single-flights and caches the verify outcome across concurrent and repeated calls', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-team-v063-lease-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const stateDir = join(root, '.agent-team');
    const options = {
      command: COUNTER_CMD, workspaceRoot: root, stateDir, boardId: 'default',
      taskId: 'task-1', revision: 1, attempt: 1, redact,
    };
    const [first, second] = await Promise.all([runVerifyOnce(options), runVerifyOnce(options)]);
    expect(first.passed).toBe(true);
    expect(second.passed).toBe(true);
    const counterPath = join(root, 'verify-counter.txt');
    expect(readFileSync(counterPath, 'utf8')).toHaveLength(1);
    await runVerifyOnce({ ...options, attempt: 2 });
    expect(readFileSync(counterPath, 'utf8')).toHaveLength(1);
    await runVerifyOnce({ ...options, revision: 2 });
    expect(readFileSync(counterPath, 'utf8')).toHaveLength(2);
    // A cached pass from another directory is never reused: different baseline.
    const otherRoot = mkdtempSync(join(tmpdir(), 'agent-team-v063-lease-other-'));
    onTestFinished(() => rmSync(otherRoot, { recursive: true, force: true, maxRetries: 5 }));
    await runVerifyOnce({ ...options, workspaceRoot: otherRoot });
    expect(readFileSync(join(otherRoot, 'verify-counter.txt'), 'utf8')).toHaveLength(1);
    expect(readFileSync(counterPath, 'utf8')).toHaveLength(2);
  });
});

describe('A1 P1-02 verification follows the prerequisite revision', () => {
  async function dependencyFixture() {
    const { board, open, journal, workspaceRoot } = fixture();
    const upstreamBoard = open();
    const upstream = await complete(upstreamBoard, await claim(upstreamBoard, await upstreamBoard.createTask({
      subject: 'Upstream', description: 'Prerequisite for the verified task',
    })));
    const downstream = await claim(board, await board.createTask({
      subject: 'Downstream', description: 'Verify against the prerequisite', blockedBy: [upstream.id],
      verifyCmd: 'node verify-dependency.cjs', verifyTimeoutSeconds: 15,
    }));
    writeFileSync(join(workspaceRoot, 'verify-dependency.cjs'), [
      'const fs = require("node:fs");',
      'const exitCode = fs.existsSync("verify-pass") ? 0 : 1;',
      'fs.appendFileSync("verify-counter.txt", exitCode === 0 ? "p" : "f");',
      'if (!fs.existsSync("verify-hold")) process.exit(exitCode);',
      'setInterval(() => { if (fs.existsSync("verify-release")) process.exit(exitCode); }, 10);',
      'setTimeout(() => process.exit(2), 12000);',
    ].join('\n'));
    const passMarker = join(workspaceRoot, 'verify-pass');
    const counter = join(workspaceRoot, 'verify-counter.txt');
    const executions = () => existsSync(counter) ? readFileSync(counter, 'utf8') : '';
    const waitForExecutions = (trace: string) => vi.waitFor(() => expect(executions()).toBe(trace), { timeout: 5_000 });
    const hold = () => writeFileSync(join(workspaceRoot, 'verify-hold'), '');
    const release = () => writeFileSync(join(workspaceRoot, 'verify-release'), '');
    const reopenUpstream = async () => settled(await upstreamBoard.updateTask({
      taskId: upstream.id, expectedRevision: upstream.revision, action: 'reopen', caller: 'lead', callerRole: 'lead',
    }));
    const finishUpstream = async (reopened: CompactTaskView) => {
      const finished = await complete(upstreamBoard, await claim(upstreamBoard, reopened));
      expect(finished).toMatchObject({ status: 'completed', accepted: true });
      expect(finished.revision).toBeGreaterThan(upstream.revision);
    };
    const readDownstream = () => board.getTask({ taskId: downstream.id });
    const options = { board, taskId: downstream.id, expectedRevision: downstream.revision, caller: worker, verifyMaxFailures: 3, redact };
    return { board, upstream, downstream, journal, passMarker, executions, waitForExecutions, hold, release,
      reopenUpstream, finishUpstream, readDownstream, options };
  }

  it('reruns the same downstream revision after the prerequisite is completed again', async () => {
    const f = await dependencyFixture();
    writeFileSync(f.passMarker, '');
    const reopened = await f.reopenUpstream();
    await expect(completeTaskWithGate(f.options)).rejects.toMatchObject({
      code: 'TEAM_TASK_BLOCKED', details: { reason: 'unfinished_dependencies', unfinished_dependencies: [f.upstream.id] },
    });
    // Verification ran and passed before the final dependency check refused completion.
    expect(f.executions()).toBe('p');
    rmSync(f.passMarker);
    await f.finishUpstream(reopened);
    expect(await f.readDownstream()).toMatchObject({ status: 'in_progress', revision: f.downstream.revision });

    const [retry] = await Promise.allSettled([completeTaskWithGate(f.options)]);
    const afterRetry = await f.readDownstream();
    expect({ executions: f.executions(), submission: retry?.status, accepted: afterRetry.accepted ?? false }).toEqual({
      executions: 'pf', submission: 'rejected', accepted: false,
    });
    expect(retry).toMatchObject({
      reason: { code: 'TEAM_TASK_BLOCKED', details: { exit_code: 1, blocked: false, verify_failures: 1 } },
    });
    expect(afterRetry).toMatchObject({ status: 'in_progress', verify_attempts: 1, verify_total_failures: 1 });
  });

  it('still records a failed verification against an unchanged unfinished prerequisite', async () => {
    const f = await dependencyFixture();
    await f.reopenUpstream();
    await expect(completeTaskWithGate(f.options)).rejects.toMatchObject({
      code: 'TEAM_TASK_BLOCKED', details: { exit_code: 1, blocked: false, verify_failures: 1 },
    });
    expect(f.executions()).toBe('f');
    expect(await f.readDownstream()).toMatchObject({
      status: 'in_progress', revision: f.downstream.revision + 1,
      verify_attempts: 1, verify_failures: 1, verify_total_failures: 1,
    });
  });

  it('does not settle a running pass after the prerequisite is reopened and completed', async () => {
    const f = await dependencyFixture();
    writeFileSync(f.passMarker, '');
    f.hold();
    const onTaskCompleted = vi.fn();
    const pending = Promise.allSettled([completeTaskWithGate({ ...f.options, onTaskCompleted })]);
    try {
      // The child records its exit decision before waiting for release.
      await f.waitForExecutions('p');
      const reopened = await f.reopenUpstream();
      rmSync(f.passMarker);
      await f.finishUpstream(reopened);
      const beforeSettlement = f.journal();
      f.release();

      const [old] = await pending;
      const current = await f.readDownstream();
      expect({ submission: old?.status, revision: current.revision, accepted: current.accepted ?? false }).toEqual({
        submission: 'rejected', revision: f.downstream.revision, accepted: false,
      });
      expect(old).toMatchObject({ reason: expect.any(TeamError) });
      expect(f.journal()).toBe(beforeSettlement);
      expect(onTaskCompleted).not.toHaveBeenCalled();

      // Both snapshots saw an accepted prerequisite, but its revision changed.
      await expect(completeTaskWithGate(f.options)).rejects.toMatchObject({
        code: 'TEAM_TASK_BLOCKED', details: { exit_code: 1, verify_failures: 1 },
      });
      expect(f.executions()).toBe('pf');
    } finally {
      f.release();
      await pending;
    }
  }, 20_000);

  it('reruns an aborted verification on the same downstream revision without recording a strike', async () => {
    const f = await dependencyFixture();
    f.hold();
    const controller = new AbortController();
    const pending = Promise.allSettled([completeTaskWithGate({ ...f.options, signal: controller.signal })]);
    try {
      await f.waitForExecutions('f');
      const beforeAbort = f.journal();
      controller.abort();
      expect(await pending).toEqual([{ status: 'rejected', reason: controller.signal.reason }]);
      expect(f.journal()).toBe(beforeAbort);
      expect(await f.readDownstream()).toMatchObject({ status: 'in_progress', revision: f.downstream.revision });

      writeFileSync(f.passMarker, '');
      const retry = Promise.allSettled([completeTaskWithGate(f.options)]);
      try {
        await f.waitForExecutions('fp');
        f.release();
        expect(await retry).toMatchObject([{
          status: 'fulfilled', value: { task: { status: 'completed', accepted: true, verify_attempts: 1 } },
        }]);
        const accepted = await f.readDownstream();
        expect(accepted.verify_failures).toBeUndefined();
        expect(accepted.verify_total_failures ?? 0).toBe(0);
      } finally {
        f.release();
        await retry;
      }
    } finally {
      controller.abort();
      f.release();
      await pending;
    }
  }, 20_000);

  it('shares an unchanged failing input, records one strike and clears the streak on success', async () => {
    const f = await dependencyFixture();
    f.hold();
    const snapshots = vi.spyOn(f.board, 'getCompletionSnapshot');
    const pair = Promise.allSettled([completeTaskWithGate(f.options), completeTaskWithGate(f.options)]);
    try {
      // Let both readers take the unchanged snapshot before releasing the command.
      await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      await Promise.all(snapshots.mock.results.map(({ value }) => value));
      await f.waitForExecutions('f');
      f.release();
      expect(await pair).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({
          code: 'TEAM_TASK_BLOCKED', details: expect.objectContaining({ blocked: false, verify_failures: 1 }),
        }) }),
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'TEAM_TASK_STALE_REVISION' }) }),
      ]));
      const struck = await f.readDownstream();
      expect(struck).toMatchObject({ status: 'in_progress', revision: f.downstream.revision + 1,
        verify_attempts: 1, verify_failures: 1, verify_total_failures: 1 });
      expect(f.executions()).toBe('f');

      writeFileSync(f.passMarker, '');
      const restored = await completeTaskWithGate({ ...f.options, expectedRevision: struck.revision });
      expect(restored.task).toMatchObject({ status: 'completed', accepted: true, verify_attempts: 2, verify_total_failures: 1 });
      expect(restored.task.verify_failures).toBeUndefined();
      expect(restored.task.verify_summary).toContain('verify_cmd passed');
      expect(f.executions()).toBe('fp');
    } finally {
      f.release();
      await pair;
      snapshots.mockRestore();
    }
  }, 20_000);
});

describe('P2-21/P3-03 the shared gate executes verify once and reports the real failure budget', () => {
  it('runs the verify command once when two callers complete the same revision', async () => {
    const { board, workspaceRoot } = fixture();
    const created = await board.createTask({ subject: 'Run verify', description: 'Single attempt', verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    const results = await Promise.allSettled([
      completeTaskWithGate({ board, taskId: created.id, expectedRevision: claimed.revision, caller: worker, verifyMaxFailures: 3, redact }),
      completeTaskWithGate({ board, taskId: created.id, expectedRevision: claimed.revision, caller: worker, verifyMaxFailures: 3, redact }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ reason: { code: 'TEAM_TASK_STALE_REVISION' } });
    expect(readFileSync(join(workspaceRoot, 'verify-counter.txt'), 'utf8')).toHaveLength(1);
    const settledView = (await board.getTask({ taskId: created.id })) as CompactTaskView;
    expect(settledView).toMatchObject({ status: 'completed', accepted: true });
  });

  it('never resumes on behalf of a former owner, or clears verification strikes on a budget grant', async () => {
    const { board } = fixture();
    const task = await claim(board, await board.createTask({ subject: 'guard', description: 'check', verifyCmd: FAIL_COUNTER_CMD }));
    const strike = await board.recordVerifyFailure({ taskId: task.id, caller: worker, expectedRevision: task.revision });
    const reason = 'budget_limit_reached';
    const paused = await board.markTaskBlocked({ taskId: task.id, reason, expectedOwner: worker, expectedRevision: strike.task.revision });
    expect(await board.resumeTask({ taskId: task.id, caller: 'ext:former' })).toBeNull();
    const guards = { taskId: task.id, expectedOwner: worker, expectedRevision: paused!.revision, expectedStatusReason: reason };
    expect(await board.resumeTask({ ...guards, caller: 'ext:former' })).toBeNull();
    expect(await board.resumeTask({ ...guards, caller: worker })).toMatchObject({
      owner: worker, status: 'in_progress', verify_failures: 1, verify_total_failures: 1,
    });
  });

  it('counts consecutive verify failures, records the summary and refuses to consume review-only blocks silently', async () => {
    const { board, workspaceRoot } = fixture();
    const created = await board.createTask({ subject: 'Run failing verify', description: 'Count strikes', verifyCmd: FAIL_COUNTER_CMD });
    const claimed = await claim(board, created);
    const firstError = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: claimed.revision, caller: worker, verifyMaxFailures: 2, redact,
    }).then(() => undefined, (error: unknown) => error);
    expect(firstError).toMatchObject({
      code: 'TEAM_TASK_BLOCKED',
      details: { blocked: false, verify_failures: 1, hint: expect.stringContaining('1 more consecutive') },
    });
    const afterFirst = await board.getTask({ taskId: created.id });
    expect(afterFirst).toMatchObject({ status: 'in_progress', verify_attempts: 1, verify_total_failures: 1, verify_failures: 1 });
    expect(afterFirst.verify_summary).toEqual(expect.stringContaining('verify_cmd failed'));
    expect(readFileSync(join(workspaceRoot, 'verify-failures.txt'), 'utf8')).toHaveLength(1);
    const secondError = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: afterFirst.revision, caller: worker, verifyMaxFailures: 2, redact,
    }).then(() => undefined, (error: unknown) => error);
    expect(secondError).toMatchObject({
      code: 'TEAM_TASK_BLOCKED',
      details: {
        blocked: true, verify_failures: 2,
        hint: expect.stringContaining('blocked after two consecutive verify failures (limit two)'),
      },
    });
    const afterSecond = await board.getTask({ taskId: created.id });
    expect(afterSecond).toMatchObject({
      status: 'blocked', status_reason: 'verify_cmd_failed', verify_attempts: 2, verify_total_failures: 2,
    });
    expect(readFileSync(join(workspaceRoot, 'verify-failures.txt'), 'utf8')).toHaveLength(2);
    // Legacy recovery: an unguarded resume of a verify-only block still works and restarts the streak.
    const resumed = await board.resumeTask({ taskId: created.id });
    expect(resumed).toMatchObject({ status: 'in_progress' });
    expect(resumed?.verify_failures).toBeUndefined();
    expect(resumed?.verify_total_failures).toBe(2);
  });

  it('reports the configured verify limit from the bridge and wakes the channel only once', async () => {
    const { board } = fixture();
    const onVerifyBlocked = vi.fn();
    const tools = createTeamTools(board, worker, identityRedactor, { onVerifyBlocked, verifyMaxFailures: 1 });
    const updateTool = tools.find((tool) => tool.name === 'team_task_update');
    if (updateTool === undefined) throw new Error('missing team_task_update');
    const created = await board.createTask({
      subject: 'Failing verify', description: 'Single strike limit', verifyCmd: 'node -e "process.exit(1)"',
    });
    const claimed = await claim(board, created);
    const result = await updateTool.execute('update', {
      task_id: created.id, expected_revision: claimed.revision, action: 'complete',
    });
    expect(result).toMatchObject({
      isError: true,
      details: {
        error: {
          code: 'TEAM_TASK_BLOCKED',
          details: {
            blocked: true, verify_failures: 1,
            hint: expect.stringContaining('blocked after one consecutive verify failures (limit one)'),
          },
        },
      },
    });
    expect(onVerifyBlocked).toHaveBeenCalledWith(created.id, expect.stringContaining('verify_cmd failed'));
    expect(await board.getTask({ taskId: created.id })).toMatchObject({
      status: 'blocked', status_reason: 'verify_cmd_failed', verify_total_failures: 1, verify_attempts: 1,
    });
  });
});

describe('lead review: callerRole authority, refreshed verify evidence and effective policy caps', () => {
  it('refuses a name-only lead member without running the verify command', async () => {
    const { board, workspaceRoot } = fixture();
    const created = await board.createTask({ subject: 'Run verify', description: 'Role authority', verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    const error = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: claimed.revision,
      caller: 'lead-worker', callerRole: 'member', verifyMaxFailures: 3, redact,
    }).then(() => undefined, (value: unknown) => value);
    expect(error).toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    expect(existsSync(join(workspaceRoot, 'verify-counter.txt'))).toBe(false);
    expect(await board.getTask({ taskId: created.id })).toMatchObject({ status: 'in_progress' });
  });

  it('refreshes verify evidence after a later success and keeps the author note separate', async () => {
    const { board, workspaceRoot, open } = fixture();
    const toggleCmd = 'node -e "require(\'fs\').appendFileSync(\'verify-track.txt\',\'x\');process.exit(require(\'fs\').existsSync(\'pass-now.txt\')?0:1)"';
    const created = await board.createTask({ subject: 'Toggle verify', description: 'Fail then pass', verifyCmd: toggleCmd });
    const claimed = await claim(board, created);
    const failure = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: claimed.revision,
      caller: worker, output: 'author evidence', verifyMaxFailures: 3, redact,
    }).then(() => undefined, (value: unknown) => value);
    expect(failure).toMatchObject({ code: 'TEAM_TASK_BLOCKED', details: { blocked: false, verify_failures: 1 } });
    const afterFailure = await board.getTask({ taskId: created.id });
    expect(afterFailure).toMatchObject({ status: 'in_progress', verify_attempts: 1, verify_total_failures: 1 });
    expect(afterFailure?.verify_summary).toEqual(expect.stringContaining('verify_cmd failed'));
    writeFileSync(join(workspaceRoot, 'pass-now.txt'), '');
    const passed = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: afterFailure?.revision ?? claimed.revision,
      caller: worker, output: 'author evidence', verifyMaxFailures: 3, redact,
    });
    expect(passed).toMatchObject({ reviewRequired: false });
    expect(passed.task).toMatchObject({
      status: 'completed', accepted: true, verify_attempts: 2, verify_total_failures: 1, author_output: 'author evidence',
    });
    expect(passed.task.verify_summary).toEqual(expect.stringContaining('verify_cmd passed'));
    expect(passed.task.output).toEqual(expect.stringContaining('author evidence'));
    expect(passed.task.output).toEqual(expect.stringContaining('verify_cmd passed'));
    expect(readFileSync(join(workspaceRoot, 'verify-track.txt'), 'utf8')).toHaveLength(2);
    const reopened = open();
    expect(await reopened.getTask({ taskId: created.id })).toMatchObject({
      accepted: true, author_output: 'author evidence', verify_attempts: 2, verify_total_failures: 1,
    });
  });

  it('requires a reopen before dependencies or delivery artifacts change on a reviewed completion', async () => {
    const { board } = fixture();
    const upstream = await board.createTask({ subject: 'Upstream', description: 'Existing work' });
    const created = await board.createTask({ subject: 'Write report', description: 'Reviewed', reviewModel: 'independent', maxReviewRounds: 2 });
    const claimedTask = await claim(board, created);
    const held = await complete(board, claimedTask, 'author note');
    expect(held).toMatchObject({ status: 'completed', review_status: 'in_review', accepted: false });
    const lockedDependencies = await board.updateTask({
      taskId: held.id, expectedRevision: held.revision, caller: 'lead', callerRole: 'lead',
      action: 'set_dependencies', blockedBy: [upstream.id],
    }).then(() => undefined, (value: unknown) => value);
    expect(lockedDependencies).toMatchObject({ code: 'TEAM_TASK_ACCEPTED_LOCKED' });
    const lockedArtifacts = await board.updateTask({
      taskId: held.id, expectedRevision: held.revision, caller: 'lead', callerRole: 'lead',
      action: 'review', reviewVerdict: 'approved', reviewOutput: 'APPROVED: ok', artifactPaths: ['late.txt'],
    }).then(() => undefined, (value: unknown) => value);
    expect(lockedArtifacts).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    const approved = await approve(board, held, 'APPROVED: independently checked');
    expect(approved).toMatchObject({ status: 'completed', accepted: true });
    const reReviewed = await board.updateTask({
      taskId: approved.id, expectedRevision: approved.revision, caller: 'lead', callerRole: 'lead',
      action: 'review', reviewVerdict: 'approved', reviewOutput: 'APPROVED: again',
    }).then(() => undefined, (value: unknown) => value);
    expect(reReviewed).toMatchObject({ code: 'TEAM_TASK_BLOCKED', details: { reason: 'review_requires_pending_acceptance' } });
    const lockedAfter = await board.updateTask({
      taskId: approved.id, expectedRevision: approved.revision, caller: 'lead', callerRole: 'lead',
      action: 'set_dependencies', blockedBy: [upstream.id],
    }).then(() => undefined, (value: unknown) => value);
    expect(lockedAfter).toMatchObject({ code: 'TEAM_TASK_ACCEPTED_LOCKED' });
    const reopenedTask = settled(await board.updateTask({
      taskId: approved.id, expectedRevision: approved.revision, caller: 'lead', callerRole: 'lead', action: 'reopen',
    }));
    expect(reopenedTask).toMatchObject({ status: 'pending' });
    const dependencyChanged = settled(await board.updateTask({
      taskId: reopenedTask.id, expectedRevision: reopenedTask.revision, caller: 'lead', callerRole: 'lead',
      action: 'set_dependencies', blockedBy: [upstream.id],
    }));
    expect(dependencyChanged.blocked_by).toEqual([upstream.id]);
  });

  it('R03 permits explicit zero from CLI, without inventing a verdict or confusing stale and unauthorized calls', async () => {
    const { board, workspaceRoot } = fixture();
    const task = { subject: 'Report', description: 'Check numbers.', reviewModel: 'independent' };
    const claimed = await claim(board, await board.createTask(task));
    const cli = cliRunner(board, workspaceRoot);
    const args = ['complete', workspaceRoot, 'default', claimed.id];
    expect(await cli([...args, '1', worker, 'note'], 1)).toMatchObject({ error: { code: 'TEAM_TASK_STALE_REVISION' } });
    expect(await cli([...args, '2', 'peer', 'note'], 1)).toMatchObject({ error: { code: 'TEAM_UNAUTHORIZED' } });
    const off = await claim(board, await board.createTask({ ...task, maxReviewRounds: 0 }));
    const done = await cli(['complete', workspaceRoot, 'default', off.id, String(off.revision), worker, 'note'], 0);
    expect(done).toMatchObject({ status: 'completed', accepted: true, max_review_rounds: 0 });
    expect(done.review_status).toBeUndefined();
    expect(done.review_verdict).toBeUndefined();
  });

  it('persists an effective zero review budget at completion instead of parking the task in review', async () => {
    const { board, workspaceRoot, open } = fixture();
    mkdirSync(join(workspaceRoot, '.agent-team'), { recursive: true });
    writeFileSync(join(workspaceRoot, '.agent-team', 'runtime-policy.json'), JSON.stringify({ maxReviewRounds: 0 }));
    const created = await board.createTask({ subject: 'Write report', description: 'No review budget', reviewModel: 'independent' });
    const claimed = await claim(board, created);
    const gateResult = await completeTaskWithGate({
      board, taskId: created.id, expectedRevision: claimed.revision, caller: worker, output: 'author note', redact,
    });
    expect(gateResult.reviewRequired).toBe(false);
    expect(gateResult.task).toMatchObject({ status: 'completed', accepted: true, max_review_rounds: 0 });
    expect(gateResult.task.review_status).toBeUndefined();
    const dispatch = dispatcher(board, workspaceRoot);
    const mcpTask = (await dispatch('team_task_create', {
      subject: 'CLI report', description: 'No review budget via MCP', review_model: 'independent',
    })) as CompactTaskView;
    const mcpClaimed = (await dispatch('team_task_update', {
      task_id: mcpTask.id, expected_revision: mcpTask.revision, action: 'claim', caller: worker, caller_role: 'member',
    })) as CompactTaskView;
    const mcpCompleted = (await dispatch('team_task_update', {
      task_id: mcpTask.id, expected_revision: mcpClaimed.revision, action: 'complete',
      caller: worker, caller_role: 'member', output: 'mcp author note',
    })) as Record<string, unknown>;
    expect(mcpCompleted).toMatchObject({ status: 'completed', accepted: true, max_review_rounds: 0 });
    expect(mcpCompleted.review_status).toBeUndefined();
    expect(mcpCompleted.review_required).toBeUndefined();
    const restarted = open();
    expect(await restarted.getTask({ taskId: created.id })).toMatchObject({ accepted: true, max_review_rounds: 0 });
    expect(await restarted.getTask({ taskId: mcpTask.id })).toMatchObject({ accepted: true, max_review_rounds: 0 });
  });
});

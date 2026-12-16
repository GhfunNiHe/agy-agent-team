import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createTeamTools } from '../src/external/team-tools-bridge.js';
import * as verifyGate from '../src/external/verify-gate.js';
import { TaskProjection } from '../src/projection.js';
import { TaskBoard } from '../src/task-board.js';
import { boundedListSummary, toModelTaskListPage } from '../src/task-view.js';
import { runBoardCli } from '../src/tools/board-cli.js';
import { registerBoardTools } from '../src/tools/board-tools.js';
import type { ToolContext } from '../src/tools/context.js';
import type {
  CompactTaskView, TaskListModelView, TeamPlan, TeamPlanReceipt, TeamPlanView, TeamTask,
} from '../src/types.js';

const draft = { key: 'write', subject: 'Write report', description: 'Report findings', reviewModel: 'independent', maxReviewRounds: 2 };
const worker = 'ext:worker';

function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'agent-team-v060-'));
  const instances: TaskBoard[] = [];
  function open() {
    const board = new TaskBoard({ workspaceRoot });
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

async function update(
  board: TaskBoard,
  task: Pick<CompactTaskView, 'id' | 'revision'>,
  action: 'claim' | 'complete' | 'edit' | 'release' | 'reopen',
  artifactPaths?: string[],
): Promise<CompactTaskView> {
  const result = await board.updateTask({
    taskId: task.id, expectedRevision: task.revision, caller: worker, action, artifactPaths,
  });
  if ('deleted' in result) throw new Error('unexpected tombstone');
  return result;
}

describe('review settings and revision-bound verdicts', () => {
  it('rejects malformed draft options, then replays the approved review settings on plans and tasks', async () => {
    const { board, open } = fixture();
    for (const options of [{ reviewModel: ' untrimmed' }, { reviewModel: 'bad\nmodel' }, { maxReviewRounds: -1 }, { maxReviewRounds: 4 }]) {
      await expect(board.proposePlan({ tasks: [{ ...draft, ...options }] })).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
      });
    }
    const pending = await board.proposePlan({ tasks: [draft, { ...draft, key: 'disabled', maxReviewRounds: 0 }] });
    expect(pending).toMatchObject({ status: 'draft', revision: 1 });
    const settings = { review_model: draft.reviewModel, max_review_rounds: draft.maxReviewRounds };
    expect(pending.tasks[0]).toMatchObject(settings);
    await board.close();
    const approver = open();
    const approved = await approver.decidePlan({
      expectedRevision: pending.revision, decision: 'approve', caller: 'lead', callerRole: 'lead',
    });
    await approver.close();
    const restarted = open();
    expect(await restarted.getPlan()).toEqual(approved);
    expect((await restarted.readSnapshot()).tasks).toMatchObject([
      { id: 'task-1', ...settings },
      { id: 'task-2', review_model: draft.reviewModel, max_review_rounds: 0 },
    ]);
  });

  it('rejects changing a review model at approval or omitting a materialized round limit', async () => {
    const { board, journal } = fixture();
    await board.proposePlan({ tasks: [draft] }, true);
    const [proposed, approved] = journal().trim().split('\n');
    if (!proposed || !approved) throw new Error('missing auto-approval batch');
    for (const target of ['plan', 'batch']) {
      const event = JSON.parse(approved) as { plan: TeamPlan; taskBatch: TeamTask[] };
      if (target === 'plan') event.plan.tasks[0]!.reviewModel = 'substitute';
      else delete event.taskBatch[0]!.maxReviewRounds;
      const projection = new TaskProjection('default');
      projection.applyLine(proposed);
      expect(() => projection.applyLine(JSON.stringify(event))).toThrow(/does not match|do not match|must not change/);
      expect(projection.plan?.status).toBe('draft');
      expect(projection.tasks.size).toBe(0);
    }
  });

  it('retains automatic rework rounds but clears manual reopen and refuses late verdicts even after another completion', async () => {
    const { board, open, journal } = fixture();
    const initial = await board.createTask(draft);
    const taskId = initial.id;
    const first = await update(board, await update(board, initial, 'claim'), 'complete', ['report.md']);
    const rework = await board.recordReviewOutcome({
      taskId, expectedRevision: first.revision, reviewStatus: 'changes_requested', reviewRounds: 1, reopen: true,
    });
    expect(rework).toMatchObject({ status: 'pending', review_status: 'changes_requested', review_rounds: 1 });
    const corrected = await update(board, await update(board, rework!, 'claim'), 'complete');
    const passed = await board.recordReviewOutcome({
      taskId, expectedRevision: corrected.revision, reviewStatus: 'caught_and_fixed', reviewRounds: 2,
    });
    const reopened = await update(board, passed!, 'reopen');
    await board.close();
    const restarted = open();
    const pending = await restarted.getTask({ taskId });
    expect(pending).toEqual(reopened);
    expect(pending).toMatchObject({ status: 'pending', review_rounds: 0, review_model: draft.reviewModel, artifact_paths: ['report.md'] });
    expect(pending.review_status).toBeUndefined();
    await expect(restarted.recordReviewOutcome({ taskId, reviewStatus: 'passed', expectedRevision: corrected.revision }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' });
    const verdict = { taskId, reviewStatus: 'passed' as const };
    await expect(restarted.recordReviewOutcome({ ...verdict, expectedRevision: pending.revision }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' });
    const fresh = await update(restarted, await update(restarted, pending, 'claim'), 'complete');
    const before = journal();
    await expect(restarted.recordReviewOutcome({ ...verdict, expectedRevision: corrected.revision }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION', details: { current_revision: fresh.revision } });
    // @ts-expect-error Untyped callers must not be able to bypass CAS either.
    await expect(restarted.recordReviewOutcome(verdict)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    expect(journal()).toBe(before);
    expect(await restarted.getTask({ taskId })).toEqual(fresh);
  });

  it('releases a review-blocked task into a fresh review cycle but keeps automatic rework rounds', async () => {
    const { board, open } = fixture();
    const created = await board.createTask(draft);
    const completed = await update(board, await update(board, created, 'claim'), 'complete');
    const blocked = await board.recordReviewOutcome({
      taskId: created.id, expectedRevision: completed.revision,
      reviewStatus: 'changes_requested', reviewRounds: 3, blockReason: 'review_max_rounds_exceeded',
    });
    expect(blocked).toMatchObject({
      status: 'blocked', review_status: 'changes_requested', review_rounds: 3,
      review_model: draft.reviewModel, max_review_rounds: draft.maxReviewRounds,
    });
    const released = await update(board, blocked!, 'release');
    expect(released).toMatchObject({
      status: 'pending', review_model: draft.reviewModel, max_review_rounds: draft.maxReviewRounds, review_rounds: 0,
    });
    expect(released.review_status).toBeUndefined();
    // The next completion starts a new review cycle instead of re-blocking at once.
    const next = await update(board, await update(board, released, 'claim'), 'complete');
    const rework = await board.recordReviewOutcome({
      taskId: created.id, expectedRevision: next.revision, reviewStatus: 'changes_requested', reviewRounds: 1, reopen: true,
    });
    expect(rework).toMatchObject({ status: 'pending', review_status: 'changes_requested', review_rounds: 1 });
    // Releasing an in_progress task preserves the bounded automatic rework counter.
    const stillActive = await update(board, await update(board, rework!, 'claim'), 'release');
    expect(stillActive).toMatchObject({ status: 'pending', review_rounds: 1, review_status: 'changes_requested' });
    await board.close();
    const restarted = open();
    expect(await restarted.getTask({ taskId: created.id })).toEqual(stillActive);
  });
});

describe('artifact-first handoff', () => {
  it('merges deduplicated edit/complete paths through handoff, journal, listing and restart', async () => {
    const { board, open, journal } = fixture();
    const first = await update(board, await board.createTask(draft), 'claim');
    const edited = await update(board, first, 'edit', ['./report.md', 'dir\\notes.md', 'report.md']);
    const reclaimed = await update(board, await update(board, edited, 'release'), 'claim');
    const paths = ['report.md', 'dir/notes.md', '.agent-team/artifacts/default/分析.md'];
    const done = await update(board, reclaimed, 'complete', paths.slice(1));
    expect(done.artifact_paths).toEqual(paths);
    await board.close();
    const restarted = open();
    expect(journal()).toContain(`"artifact_paths":${JSON.stringify(paths)}`);
    const detail = await restarted.getTask({ taskId: first.id });
    expect(detail.artifact_paths).toEqual(paths);
    detail.artifact_paths?.push('mutating-the-result.md');
    expect((await restarted.listTasks()).tasks[0]?.artifact_paths).toEqual(paths);
    expect((await restarted.readSnapshot()).tasks[0]?.artifact_paths).toEqual(paths);
  });

  it('enforces the aggregate bound under CAS and rejects invalid edits without touching previous evidence', async () => {
    const { board, journal } = fixture();
    const active = await update(board, await board.createTask(draft), 'claim');
    const paths = Array.from({ length: 8 }, (_, index) => `${index}.txt`);
    const edited = await update(board, active, 'edit', paths);
    const original = journal();
    for (const invalid of [['dir/../outside'], ['9.txt'], ['sub\u001bdir/file']]) {
      await expect(update(board, edited, 'complete', invalid)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    }
    expect(journal()).toBe(original);
    expect((await update(board, edited, 'complete', paths)).artifact_paths).toEqual(paths);
  });

  it('checks aggregate path limits before verify_cmd and reports the exact verified completion revision', async () => {
    const { board, journal } = fixture();
    const verify = vi.spyOn(verifyGate, 'runVerifyCommand').mockResolvedValue({
      passed: true, exitCode: 0, timedOut: false, aborted: false, durationMs: 1, output: '', summary: 'verify_cmd passed',
    });
    onTestFinished(() => { verify.mockRestore(); });
    const initial = await board.createTask({ ...draft, verifyCmd: 'node --version' });
    const paths = Array.from({ length: 8 }, (_, index) => `${index}.txt`);
    const edited = await update(board, await update(board, initial, 'claim'), 'edit', paths);
    const onTaskCompleted = vi.fn();
    const complete = createTeamTools(board, worker, (text) => text, { onTaskCompleted })
      .find((tool) => tool.name === 'team_task_update')!;
    const args = { task_id: edited.id, expected_revision: edited.revision, action: 'complete' };
    const before = journal();
    const overflow = await complete.execute('update', { ...args, artifact_paths: ['extra.txt'] });
    expect(overflow).toMatchObject({ isError: true, details: { error: { code: 'TEAM_INVALID_ARGUMENT' } } });
    expect(journal()).toBe(before);
    expect(onTaskCompleted).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    const done = await complete.execute('update', { ...args, artifact_paths: paths });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(done.details).toMatchObject({ status: 'completed', artifact_paths: paths });
    expect(onTaskCompleted).toHaveBeenCalledWith(edited.id, expect.stringContaining('verify_cmd passed'), edited.revision + 1, true);
  });

  it('exposes bounded schemas, redacts paths, rejects unsafe peer references and notifies only after completion', async () => {
    const { board, journal } = fixture();
    const active = await update(board, await board.createTask(draft), 'claim');
    const onTaskCompleted = vi.fn();
    const sendPeerMessage = vi.fn(async () => ({
      delivered: true, to_member_id: 'ext:peer', count_for_task: 1, max_messages: 3,
    }));
    const tools = createTeamTools(board, worker, (value) => value.replaceAll('SECRET', '[redacted]'), {
      onTaskCompleted, sendPeerMessage,
    });
    const complete = tools.find((tool) => tool.name === 'team_task_update')!;
    const peer = tools.find((tool) => tool.name === 'team_member_message')!;
    for (const tool of [complete, peer]) {
      expect(tool.parameters).toMatchObject({
        properties: { artifact_paths: { type: 'array', maxItems: 8, items: { maxLength: 240 } } },
      });
    }
    const target = { to_member_id: 'ext:peer', message: 'Read the report', task_id: active.id };
    const params = { task_id: active.id, action: 'complete', expected_revision: active.revision, output: 'done' };
    const before = journal();
    for (const artifact_paths of [['../outside'], ['C:/file'], ['x'.repeat(241)], Array(9).fill('a')]) {
      for (const result of [await peer.execute('msg', { ...target, artifact_paths }), await complete.execute('update', { ...params, artifact_paths })]) {
        expect(result).toMatchObject({ isError: true, details: { error: { code: 'TEAM_INVALID_ARGUMENT' } } });
      }
    }
    expect(sendPeerMessage).not.toHaveBeenCalled();
    expect(onTaskCompleted).not.toHaveBeenCalled();
    expect(journal()).toBe(before);
    const artifact_paths = ['./dir/SECRET.md', 'dir\\SECRET.md'];
    await peer.execute('msg', { ...target, artifact_paths });
    expect(sendPeerMessage).toHaveBeenCalledWith({
      fromMemberId: worker, toMemberId: 'ext:peer', taskId: active.id,
      message: 'Read the report\nartifact_paths: ["dir/[redacted].md"]',
    });
    expect(journal()).toBe(before);
    const result = await complete.execute('update', { ...params, artifact_paths });
    expect(result.details).toMatchObject({ status: 'completed', artifact_paths: ['dir/[redacted].md'] });
    expect(onTaskCompleted).toHaveBeenCalledWith(active.id, 'done', active.revision + 1, true);
    expect(journal()).not.toContain('SECRET');
  });
});

describe('sandboxed --board fallback', () => {
  it('passes repeatable artifact flags through the CLI without weakening the positional contract', async () => {
    const { board, workspaceRoot } = fixture();
    const { dispatchTaskTool } = registerBoardTools({
      boardFor: async () => board,
      resolveWorkspace: async () => workspaceRoot,
      assertActive: () => {},
      verifyRedactorFor: async () => (value: string) => value,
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
    const cli = async (args: readonly string[], exitCode: number): Promise<any> => {
      lines.length = 0;
      await runBoardCli(['--board', ...args], dispatchTaskTool, async () => {});
      expect(process.exitCode).toBe(exitCode);
      expect(lines.join('')).toMatch(/\n$/u);
      return JSON.parse(lines.join(''));
    };
    const gated = await update(board, await board.createTask(draft), 'claim');
    const flags = ['--artifact', 'report.md', '--artifact', './dir/notes.md'];
    const refused = await cli(['complete', workspaceRoot, 'default', gated.id, String(gated.revision), worker, 'done', ...flags], 1);
    expect(refused.error).toMatchObject({ code: 'TEAM_REVIEW_EXECUTOR_UNAVAILABLE', details: { retryable: false } });
    expect(await board.getTask({ taskId: gated.id })).toEqual(gated);
    const first = await update(board, await board.createTask({ ...draft, maxReviewRounds: 0 }), 'claim');
    const progress = await cli([
      'progress', workspaceRoot, 'default', first.id, String(first.revision), worker, 'halfway', '--artifact', 'draft.md',
    ], 0);
    expect(progress).toMatchObject({ status: 'in_progress', artifact_paths: ['draft.md'] });
    const done = await cli([
      'complete', workspaceRoot, 'default', first.id, String(progress.revision), worker, 'done',
      ...flags,
    ], 0);
    expect(done).toMatchObject({ status: 'completed', artifact_paths: ['draft.md', 'report.md', 'dir/notes.md'] });
    expect(done).toMatchObject({ accepted: true, max_review_rounds: 0 });
    expect(done.review_status).toBeUndefined();
    expect((await board.getTask({ taskId: first.id })).artifact_paths).toEqual(['draft.md', 'report.md', 'dir/notes.md']);
    const plain = await update(board, await board.createTask({ subject: 'No artifacts', description: 'Plain task' }), 'claim');
    const completed = await cli([
      'complete', workspaceRoot, 'default', plain.id, String(plain.revision), worker, 'done without artifacts',
    ], 0);
    expect(completed).toMatchObject({ status: 'completed' });
    expect(completed.artifact_paths).toBeUndefined();
    const before = await board.getTask({ taskId: first.id });
    const excess = await cli([
      'complete', workspaceRoot, 'default', first.id, String(before.revision), worker, 'done', 'extra',
    ], 1);
    expect(excess).toEqual({ error: {
      code: 'TEAM_INVALID_ARGUMENT', message: '--board complete expects 6 argument(s).',
      details: {
        command: 'complete', expected_arguments: '6', received_arguments: 7,
        usage: expect.stringContaining('node <entry> --board list'),
      },
    } });
    const missing = await cli([
      'complete', workspaceRoot, 'default', first.id, String(before.revision), worker, 'done', '--artifact',
    ], 1);
    expect(missing.error).toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', message: '--board --artifact expects a workspace-relative path.',
    });
    const unknown = await cli([
      'progress', workspaceRoot, 'default', first.id, String(before.revision), worker, 'again', '--json',
    ], 1);
    expect(unknown.error).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', message: 'Unknown --board option --json.' });
    expect(await board.getTask({ taskId: first.id })).toEqual(before);
  });
});

/** Deterministic ASCII filler of an exact length. */
function ascii(length: number, label: string): string {
  const seed = `${label}:`;
  return seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
}

describe('R14 model-facing throttling keeps internal and CLI surfaces intact', () => {
  function boardTools() {
    const instance = fixture();
    const { dispatchTaskTool, dispatchPlanTool } = registerBoardTools({
      boardFor: async () => instance.board,
      resolveWorkspace: async () => instance.workspaceRoot,
      assertActive: () => {},
      verifyRedactorFor: async () => (value: string) => value,
      providerEnv: process.env,
      closeBoards: async () => {},
    } as unknown as ToolContext);
    return { ...instance, dispatchTaskTool, dispatchPlanTool };
  }

  /** Captures one `--board` invocation and returns its parsed JSON line. */
  function captureCli(dispatchTaskTool: ReturnType<typeof registerBoardTools>['dispatchTaskTool']) {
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
    return async (args: readonly string[]): Promise<any> => {
      lines.length = 0;
      await runBoardCli(['--board', ...args], dispatchTaskTool, async () => {});
      expect(process.exitCode).toBe(0);
      expect(lines.join('')).toMatch(/\n$/u);
      return JSON.parse(lines.join(''));
    };
  }

  it('summarizes long evidence for models while team_task_get, the snapshot and --board list stay lossless', async () => {
    const { board, workspaceRoot, dispatchTaskTool } = boardTools();
    const signal = new AbortController().signal;
    const longOutput = ascii(4096, 'output');
    const longReview = ascii(4096, 'review');

    // task-1: a handoff that retains 4 KiB of progress text.
    const handoffTask = await board.createTask({ subject: 'Hand over', description: 'Write the report' });
    const claimed = await board.updateTask({
      taskId: handoffTask.id, expectedRevision: handoffTask.revision, caller: worker, action: 'claim',
    });
    const edited = await board.updateTask({
      taskId: claimed.id, expectedRevision: claimed.revision, caller: worker, action: 'edit', output: longOutput,
    });
    await board.updateTask({
      taskId: edited.id, expectedRevision: edited.revision, caller: worker, action: 'release',
    });

    // task-2: an accepted task with a long reviewer rationale and a review trail.
    const reviewed = await board.createTask({
      subject: 'Reviewed', description: 'Reviewable work', reviewModel: 'auditor', maxReviewRounds: 2,
    });
    const reviewClaimed = await board.updateTask({
      taskId: reviewed.id, expectedRevision: reviewed.revision, caller: worker, action: 'claim',
    });
    const completed = await board.updateTask({
      taskId: reviewClaimed.id, expectedRevision: reviewClaimed.revision, caller: worker, action: 'complete',
      output: longOutput,
    });
    await board.updateTask({
      taskId: completed.id, expectedRevision: completed.revision, caller: 'lead', callerRole: 'lead',
      action: 'review', reviewVerdict: 'approved', reviewOutput: longReview,
    });

    const internal = await board.listTasks({ limit: 20 });
    expect(internal.tasks[0]?.output).toBe(longOutput);
    expect(internal.tasks[0]?.handoff?.from_output).toBe(longOutput);
    expect(internal.tasks[1]?.review_output).toBe(longReview);
    expect(internal.tasks[1]?.review_history).toHaveLength(1);

    const model = (await dispatchTaskTool('team_task_list', { limit: 20 }, signal)) as TaskListModelView;
    // The dispatcher applies exactly the shared projection to the internal page.
    expect(JSON.stringify(model)).toBe(JSON.stringify(toModelTaskListPage(internal)));
    expect(model.total).toBe(2);
    expect(model.next_cursor).toBeNull();
    expect(model.tasks[0]?.output).toBe(boundedListSummary(longOutput));
    expect(model.tasks[0]?.handoff).toEqual({
      from_owner: worker,
      from_output: boundedListSummary(longOutput),
    });
    expect(model.tasks[1]?.review_output).toBe(boundedListSummary(longReview));
    expect(model.tasks[1]?.review_status).toBe('passed');
    expect(model.tasks[1]?.review_verdict).toBe('approved');
    expect(model.tasks[1]?.accepted).toBe(true);
    expect(model.tasks[1]).not.toHaveProperty('review_history');

    const before = Buffer.byteLength(JSON.stringify(internal), 'utf8');
    const after = Buffer.byteLength(JSON.stringify(model), 'utf8');
    expect(after).toBeLessThan(before * 0.2);

    // team_task_get stays the lossless read for one task.
    const gotHandoff = (await dispatchTaskTool('team_task_get', { task_id: handoffTask.id }, signal)) as CompactTaskView;
    expect(gotHandoff.output).toBe(longOutput);
    expect(gotHandoff.handoff?.from_output).toBe(longOutput);
    const gotReviewed = (await dispatchTaskTool('team_task_get', { task_id: reviewed.id }, signal)) as CompactTaskView;
    expect(gotReviewed.review_output).toBe(longReview);
    expect(gotReviewed.review_history).toHaveLength(1);
    expect(gotReviewed.output).toBe(longOutput);

    // External members get the same bounded page through the in-process bridge.
    const bridgeList = createTeamTools(board, worker, (value) => value).find((tool) => tool.name === 'team_task_list')!;
    const bridged = await bridgeList.execute('list', { limit: 20 });
    expect(bridged.details).toEqual(model);

    // The UI snapshot keeps every character.
    expect((await board.readSnapshot()).tasks[0]?.output).toBe(longOutput);

    // The published --board list CLI keeps the unthrottled internal page.
    const cli = captureCli(dispatchTaskTool);
    const cliList = await cli(['list', workspaceRoot, 'default']);
    expect(cliList).toEqual(JSON.parse(JSON.stringify(internal)));
    expect(cliList.tasks[0].output).toBe(longOutput);
    expect(cliList.tasks[1].review_history).toHaveLength(1);
  }, 60_000);

  it('keeps pagination identical on both surfaces', async () => {
    const { board, dispatchTaskTool } = boardTools();
    const signal = new AbortController().signal;
    for (let index = 1; index <= 3; index += 1) {
      await board.createTask({ subject: `Task ${index}`, description: 'Paged' });
    }
    const first = (await dispatchTaskTool('team_task_list', { limit: 2 }, signal)) as TaskListModelView;
    expect(first.total).toBe(3);
    expect(first.next_cursor).toBe(2);
    expect(first.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    const second = (await dispatchTaskTool('team_task_list', { limit: 2, cursor: 2 }, signal)) as TaskListModelView;
    expect(second.total).toBe(3);
    expect(second.next_cursor).toBeNull();
    expect(second.tasks.map((task) => task.id)).toEqual(['task-3']);
  }, 30_000);

  it('returns an approval receipt while drafts, rejections and team_plan_get keep every description', async () => {
    const { board, dispatchPlanTool } = boardTools();
    const signal = new AbortController().signal;
    // Pin the mode so the draft/reject branches are deterministic regardless of host env.
    const previousMode = process.env.AGENT_TEAM_APPROVAL_MODE;
    process.env.AGENT_TEAM_APPROVAL_MODE = 'follow-host';
    onTestFinished(() => {
      if (previousMode === undefined) delete process.env.AGENT_TEAM_APPROVAL_MODE;
      else process.env.AGENT_TEAM_APPROVAL_MODE = previousMode;
    });
    const tasks = Array.from({ length: 20 }, (_, index) => ({
      key: `step-${index + 1}`,
      subject: `Step ${index + 1}`,
      description: ascii(1000, `desc-${index + 1}`),
      write_scopes: ['mcp-server/src'],
      ...(index === 1 ? { blocked_by: ['step-1'] } : {}),
    }));

    const draftView = (await dispatchPlanTool('team_plan_propose', { tasks }, signal)) as TeamPlanView;
    expect(draftView.status).toBe('draft');
    expect(draftView.tasks[0]?.description).toHaveLength(1000);
    expect(draftView.tasks[0]?.task_id).toBeNull();

    const receipt = (await dispatchPlanTool('team_plan_decide', {
      expected_revision: draftView.revision, decision: 'approve', caller: 'lead', caller_role: 'lead',
    }, signal)) as TeamPlanReceipt;
    expect(receipt).toMatchObject({ status: 'approved', revision: 2, decided_by: 'lead', decision: 'approve' });
    expect(receipt.tasks).toHaveLength(20);
    expect(receipt.tasks[0]).toEqual({
      key: 'step-1', task_id: 'task-1', subject: 'Step 1', write_scopes: ['mcp-server/src'],
    });
    expect(receipt.tasks[1]).toMatchObject({ key: 'step-2', task_id: 'task-2', blocked_by: ['step-1'] });
    for (const task of receipt.tasks) expect(task).not.toHaveProperty('description');
    expect(receipt.note).toContain('team_plan_get');
    expect(receipt.note).toContain('team_task_get');

    // Same plan data: the full TeamPlanView against the receipt the model reads.
    const approvedView = await board.getPlan();
    expect(approvedView?.tasks[0]?.description).toHaveLength(1000);
    const before = Buffer.byteLength(JSON.stringify(approvedView), 'utf8');
    const after = Buffer.byteLength(JSON.stringify(receipt), 'utf8');
    expect(before).toBeGreaterThan(20_000);
    expect(after).toBeLessThan(before * 0.2);

    // team_plan_get still returns the complete draft text.
    const got = (await dispatchPlanTool('team_plan_get', {}, signal)) as { plan: TeamPlanView };
    expect(got.plan.tasks).toHaveLength(20);
    expect(got.plan.tasks[0]?.description).toHaveLength(1000);
    expect(got.plan.tasks[0]?.task_id).toBe('task-1');

    // A rejection keeps the full view: the caller must read why it was refused.
    const second = boardTools();
    const secondSignal = new AbortController().signal;
    const secondDraft = (await second.dispatchPlanTool('team_plan_propose', { tasks }, secondSignal)) as TeamPlanView;
    const rejected = (await second.dispatchPlanTool('team_plan_decide', {
      expected_revision: secondDraft.revision, decision: 'reject', caller: 'lead', caller_role: 'lead',
    }, secondSignal)) as TeamPlanView;
    expect(rejected.status).toBe('rejected');
    expect(rejected.tasks[0]?.description).toHaveLength(1000);
    expect(rejected).not.toHaveProperty('note');

    // Auto mode approves on propose and answers with the same bounded receipt.
    process.env.AGENT_TEAM_APPROVAL_MODE = 'auto';
    const auto = (await second.dispatchPlanTool('team_plan_propose', { tasks }, secondSignal)) as TeamPlanReceipt;
    expect(auto).toMatchObject({ status: 'approved', note: expect.stringContaining('team_task_get') });
    expect(auto.tasks).toHaveLength(20);
    expect(auto.tasks[0]).not.toHaveProperty('description');
    expect(auto.decided_by).toBe('lead (auto)');
  }, 60_000);
});

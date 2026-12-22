import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';

import { MAX_DESCRIPTION_LENGTH, MAX_SUBJECT_LENGTH, createTaskViewIndex, toCompactTaskView, toIndexedCompactTaskView } from '../src/task-view';
import { TaskBoard } from '../src/task-board';
import { DEFAULT_VERIFY_MAX_FAILURES, DEFAULT_VERIFY_TIMEOUT_SECONDS, TeamError } from '../src/types';
import type { CompactTaskView, TeamTask } from '../src/types';

type BoardOptions = ConstructorParameters<typeof TaskBoard>[0];

const tempRoots: string[] = [];
const openBoards: TaskBoard[] = [];

function makeWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'agent-team-board-'));
  tempRoots.push(workspace);
  return workspace;
}

function openBoard(options: BoardOptions): TaskBoard {
  const board = new TaskBoard(options);
  openBoards.push(board);
  return board;
}

function createWorkspaceBoard(options: { boardId?: string; maxTasks?: number } = {}): {
  board: TaskBoard;
  workspace: string;
} {
  const workspace = makeWorkspace();
  const board = openBoard({
    workspaceRoot: workspace,
    boardId: options.boardId ?? 'default',
    maxTasks: options.maxTasks,
  });
  return { board, workspace };
}

async function createTask(board: TaskBoard, subject = 'task'): Promise<CompactTaskView> {
  return board.createTask({ subject, description: `${subject} description` });
}

async function claimTask(
  board: TaskBoard,
  task: { id: string; revision: number },
  caller = 'alice',
): Promise<CompactTaskView> {
  const result = await board.updateTask({
    taskId: task.id,
    expectedRevision: task.revision,
    action: 'claim',
    caller,
    callerRole: 'member',
  });
  if ('deleted' in result) throw new Error('a claim must never delete a task');
  return result;
}

async function captureTeamError(promise: Promise<unknown>): Promise<TeamError> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof TeamError)) throw error;
    return error;
  }
  throw new Error('expected the operation to fail with a TeamError');
}

function readJournal(workspace: string, boardId = 'default'): string {
  const file = join(workspace, '.agent-team', boardId, 'journal.jsonl');
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function journalLines(workspace: string, boardId = 'default'): string[] {
  return readJournal(workspace, boardId)
    .split('\n')
    .filter((line) => line.length > 0);
}

afterEach(async () => {
  while (openBoards.length > 0) {
    const board = openBoards.pop();
    if (!board) continue;
    try {
      await board.close();
    } catch {
      // best effort cleanup
    }
  }
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (!root) continue;
    rmSync(root, { recursive: true, force: true });
  }
});

describe('revisions and CAS', () => {
  it('claims a pending task and bumps the revision', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'parser');
    expect(created).toMatchObject({
      id: 'task-1',
      revision: 1,
      status: 'pending',
      owner: null,
      blocked_by: [],
      write_scopes: [],
    });

    const claimed = await claimTask(board, created);
    expect(claimed).toMatchObject({ id: 'task-1', revision: 2, status: 'in_progress', owner: 'alice' });
  });

  it('rejects a stale sequential claim', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'parser');
    const claimed = await claimTask(board, created, 'alice');

    const error = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: 1,
        action: 'claim',
        caller: 'bob',
        callerRole: 'member',
      }),
    );
    expect(error.code).toBe('TEAM_TASK_STALE_REVISION');
    expect(error.details).toMatchObject({
      task_id: created.id,
      expected_revision: 1,
      current_revision: claimed.revision,
    });
  });

  it('allows exactly one winner in a concurrent claim race', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const created = await createTask(board, 'race');
    const results = await Promise.allSettled([
      board.updateTask({
        taskId: created.id,
        expectedRevision: 1,
        action: 'claim',
        caller: 'alice',
        callerRole: 'member',
      }),
      board.updateTask({
        taskId: created.id,
        expectedRevision: 1,
        action: 'claim',
        caller: 'bob',
        callerRole: 'member',
      }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const rejection = rejected[0];
    if (!rejection) throw new Error('expected one rejected claim');
    const reason = rejection.reason;
    expect(reason).toBeInstanceOf(TeamError);
    if (!(reason instanceof TeamError)) throw new Error('expected a TeamError rejection');
    expect(reason.code).toBe('TEAM_TASK_STALE_REVISION');
    expect(reason.details).toMatchObject({ current_revision: 2 });

    const final = await board.getTask({ taskId: created.id });
    expect(final.revision).toBe(2);
    expect(final.status).toBe('in_progress');
    expect(journalLines(workspace)).toHaveLength(2);
  });

  it('rejects stale updates for every mutating action and leaves state untouched', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const created = await createTask(board, 'guarded');
    const claimed = await claimTask(board, created, 'alice');
    const before = readJournal(workspace);

    const attempts: Array<() => Promise<unknown>> = [
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'release', caller: 'alice', callerRole: 'member' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'complete', caller: 'alice', callerRole: 'member', output: 'done' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'edit', caller: 'alice', callerRole: 'member', subject: 'edited' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'set_dependencies', caller: 'lead', callerRole: 'lead', blockedBy: [] }),
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'reassign', caller: 'lead', callerRole: 'lead', owner: 'carol' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: 1, action: 'delete', caller: 'lead', callerRole: 'lead' }),
    ];
    for (const attempt of attempts) {
      const error = await captureTeamError(attempt());
      expect(error.code).toBe('TEAM_TASK_STALE_REVISION');
    }

    expect(readJournal(workspace)).toBe(before);
    const current = await board.getTask({ taskId: created.id });
    expect(current).toMatchObject({ revision: claimed.revision, status: 'in_progress', owner: 'alice' });
  });

  it('rejects updates without an expected revision', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'invalid');
    const args = {
      taskId: created.id,
      action: 'claim',
      caller: 'alice',
      callerRole: 'member',
    } as unknown as Parameters<TaskBoard['updateTask']>[0];
    const error = await captureTeamError(board.updateTask(args));
    expect(error.code).toBe('TEAM_INVALID_ARGUMENT');
  });
});

describe('dependencies and DAG', () => {
  it.each(['in_progress', 'blocked', 'interrupted'] as const)(
    'rechecks upstream tasks under the journal lock before resuming/completing a %s task',
    async (state) => {
      const { board, workspace } = createWorkspaceBoard();
      const up = await claimTask(board, await createTask(board, 'upstream'));
      const finished = await board.updateTask({
        taskId: up.id, expectedRevision: up.revision, action: 'complete', caller: 'alice',
      });
      const down = await claimTask(board, await board.createTask({
        subject: 'downstream', description: 'depends on upstream', blockedBy: [up.id],
      }));
      if (state === 'blocked') await board.markTaskBlocked({ taskId: down.id, reason: 'retry' });
      if (state === 'interrupted') await board.markTaskInterrupted({ taskId: down.id });
      const before = await board.getTask({ taskId: down.id });
      const other = openBoard({ workspaceRoot: workspace });
      const reopened = await other.updateTask({
        taskId: up.id, expectedRevision: finished.revision, action: 'reopen', caller: 'alice',
      });
      const original = readJournal(workspace);
      const complete = () => board.updateTask({ taskId: down.id, expectedRevision: before.revision, action: 'complete', caller: 'alice' });
      const attempt = () => state === 'in_progress' ? complete() : board.resumeTask({ taskId: down.id });
      await expect(attempt()).rejects.toMatchObject({
        code: 'TEAM_TASK_BLOCKED', details: { reason: 'unfinished_dependencies', unfinished_dependencies: [up.id] },
      });
      expect(readJournal(workspace)).toBe(original);
      expect(await board.getTask({ taskId: down.id })).toEqual(before);
      const reclaimed = await claimTask(other, reopened);
      await other.updateTask({
        taskId: up.id, expectedRevision: reclaimed.revision, action: 'complete', caller: 'alice',
      });
      await expect(attempt()).resolves.toMatchObject({ status: state === 'in_progress' ? 'completed' : 'in_progress' });
    },
  );

  it('blocks a claim until every dependency is completed', async () => {
    const { board } = createWorkspaceBoard();
    const first = await createTask(board, 'first');
    const second = await board.createTask({ subject: 'second', description: 'details', blockedBy: [first.id] });

    const blocked = await captureTeamError(
      board.updateTask({
        taskId: second.id,
        expectedRevision: second.revision,
        action: 'claim',
        caller: 'bob',
        callerRole: 'member',
      }),
    );
    expect(blocked.code).toBe('TEAM_TASK_BLOCKED');
    expect(blocked.details).toMatchObject({
      task_id: second.id,
      unfinished_dependencies: [first.id],
      reason: 'unfinished_dependencies',
    });

    const memberRelink = await captureTeamError(
      board.updateTask({
        taskId: second.id,
        expectedRevision: second.revision,
        action: 'set_dependencies',
        caller: 'bob',
        callerRole: 'member',
        blockedBy: [],
      }),
    );
    expect(memberRelink.code).toBe('TEAM_UNAUTHORIZED');
    expect(memberRelink.details).toMatchObject({ action: 'set_dependencies', required_role: 'lead' });

    const claimedFirst = await claimTask(board, first, 'alice');
    const completed = await board.updateTask({
      taskId: first.id,
      expectedRevision: claimedFirst.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    expect('deleted' in completed).toBe(false);

    const claimedSecond = await claimTask(board, second, 'bob');
    expect(claimedSecond.status).toBe('in_progress');
    expect(claimedSecond.blocked_by).toEqual([first.id]);
  });

  it('detects dependency cycles and rejects self dependencies', async () => {
    const { board } = createWorkspaceBoard();
    const first = await createTask(board, 'first');
    const second = await createTask(board, 'second');

    const linked = await board.updateTask({
      taskId: first.id,
      expectedRevision: first.revision,
      action: 'set_dependencies',
      caller: 'lead',
      callerRole: 'lead',
      blockedBy: [second.id],
    });
    expect('deleted' in linked).toBe(false);

    const cycle = await captureTeamError(
      board.updateTask({
        taskId: second.id,
        expectedRevision: second.revision,
        action: 'set_dependencies',
        caller: 'lead',
        callerRole: 'lead',
        blockedBy: [first.id],
      }),
    );
    expect(cycle.code).toBe('TEAM_TASK_CYCLE_DETECTED');

    if ('deleted' in linked) throw new Error('set_dependencies must not delete');
    const selfCycle = await captureTeamError(
      board.updateTask({
        taskId: first.id,
        expectedRevision: linked.revision,
        action: 'set_dependencies',
        caller: 'lead',
        callerRole: 'lead',
        blockedBy: [first.id],
      }),
    );
    expect(selfCycle.code).toBe('TEAM_TASK_CYCLE_DETECTED');
    expect(selfCycle.details).toMatchObject({ task_id: first.id, cycle: [first.id, first.id] });

    const untouched = await board.getTask({ taskId: second.id });
    expect(untouched.blocked_by).toEqual([]);
    expect(untouched.revision).toBe(second.revision);
  });

  it('rejects references to missing and deleted tasks', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const before = readJournal(workspace);
    const missingOnCreate = await captureTeamError(
      board.createTask({ subject: 'broken', description: 'details', blockedBy: ['task-99'] }),
    );
    expect(missingOnCreate.code).toBe('TEAM_TASK_NOT_FOUND');
    expect(missingOnCreate.details).toMatchObject({ task_id: 'task-99', dependency: 'task-99', field: 'blocked_by' });
    expect(readJournal(workspace)).toBe(before);
    expect((await board.listTasks()).total).toBe(0);

    const target = await createTask(board, 'target');
    const nested = await createTask(board, 'nested');
    const nestedOnEdit = await captureTeamError(
      board.updateTask({
        taskId: nested.id,
        expectedRevision: nested.revision,
        action: 'set_dependencies',
        caller: 'lead',
        callerRole: 'lead',
        blockedBy: ['task-99'],
      }),
    );
    expect(nestedOnEdit.code).toBe('TEAM_TASK_NOT_FOUND');
    expect(nestedOnEdit.details).toMatchObject({ task_id: 'task-99', dependency: 'task-99', field: 'blocked_by' });

    const deleted = await board.updateTask({
      taskId: target.id,
      expectedRevision: target.revision,
      action: 'delete',
      caller: 'lead',
      callerRole: 'lead',
    });
    expect('deleted' in deleted).toBe(true);

    const missingOnUpdate = await captureTeamError(
      board.updateTask({
        taskId: target.id,
        expectedRevision: 2,
        action: 'set_dependencies',
        caller: 'lead',
        callerRole: 'lead',
        blockedBy: [],
      }),
    );
    expect(missingOnUpdate.code).toBe('TEAM_TASK_NOT_FOUND');

    const created = await createTask(board, 'fresh');
    const missingDependency = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: created.revision,
        action: 'set_dependencies',
        caller: 'lead',
        callerRole: 'lead',
        blockedBy: [target.id],
      }),
    );
    expect(missingDependency.code).toBe('TEAM_TASK_NOT_FOUND');
  });

  it('filters tasks that are ready to start', async () => {
    const { board } = createWorkspaceBoard();
    const first = await createTask(board, 'first');
    const dependent = await board.createTask({
      subject: 'dependent',
      description: 'details',
      blockedBy: [first.id],
    });
    const free = await createTask(board, 'free');

    let ready = await board.listTasks({ ready: true });
    expect(ready.tasks.map((task) => task.id)).toEqual([first.id, free.id]);

    const claimedFirst = await claimTask(board, first);
    ready = await board.listTasks({ ready: true });
    expect(ready.tasks.map((task) => task.id)).toEqual([free.id]);

    await board.updateTask({
      taskId: first.id,
      expectedRevision: claimedFirst.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    ready = await board.listTasks({ ready: true });
    expect(ready.tasks.map((task) => task.id)).toEqual([dependent.id, free.id]);
  });
});

describe('permissions', () => {
  it('only allows the lead to reassign a task', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'owned');

    const denied = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: created.revision,
        action: 'reassign',
        caller: 'alice',
        callerRole: 'member',
        owner: 'bob',
      }),
    );
    expect(denied.code).toBe('TEAM_UNAUTHORIZED');

    const reassigned = await board.updateTask({
      taskId: created.id,
      expectedRevision: created.revision,
      action: 'reassign',
      caller: 'lead',
      callerRole: 'lead',
      owner: 'bob',
    });
    expect('deleted' in reassigned).toBe(false);
    if (!('deleted' in reassigned)) {
      expect(reassigned.owner).toBe('bob');
      expect(reassigned.revision).toBe(2);
    }
  });

  it('requires the current owner or the lead for mutations', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'guarded');
    const claimed = await claimTask(board, created, 'alice');

    const attempts: Array<() => Promise<unknown>> = [
      () => board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, action: 'release', caller: 'bob', callerRole: 'member' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, action: 'complete', caller: 'bob', callerRole: 'member', output: 'done' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, action: 'edit', caller: 'bob', callerRole: 'member', subject: 'edited' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, action: 'delete', caller: 'bob', callerRole: 'member' }),
      () => board.updateTask({ taskId: created.id, expectedRevision: claimed.revision, action: 'reopen', caller: 'bob', callerRole: 'member' }),
    ];
    for (const attempt of attempts) {
      const error = await captureTeamError(attempt());
      expect(error.code).toBe('TEAM_UNAUTHORIZED');
    }

    const edited = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'alice',
      callerRole: 'member',
      subject: 'edited',
    });
    expect('deleted' in edited).toBe(false);
    if ('deleted' in edited) throw new Error('edit must not delete');
    expect(edited).toMatchObject({ revision: 3, subject: 'edited' });

    const completed = await board.updateTask({
      taskId: created.id,
      expectedRevision: edited.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    expect('deleted' in completed).toBe(false);
    if ('deleted' in completed) throw new Error('complete must not delete');
    expect(completed).toMatchObject({ status: 'completed', output: 'done' });
  });

  it('lets the owner release a task back to pending', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'releasable');
    const claimed = await claimTask(board, created, 'alice');
    const released = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'release',
      caller: 'alice',
      callerRole: 'member',
    });
    expect('deleted' in released).toBe(false);
    if (!('deleted' in released)) {
      expect(released).toMatchObject({ status: 'pending', owner: null, revision: 3 });
    }
  });

  it('lets the lead complete a teammates task', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'review');
    const claimed = await claimTask(board, created, 'bob');
    const completed = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'lead',
      callerRole: 'lead',
      output: 'approved',
    });
    expect('deleted' in completed).toBe(false);
    if (!('deleted' in completed)) {
      expect(completed).toMatchObject({ status: 'completed', owner: 'bob', output: 'approved' });
    }
  });

  it('rejects claiming a task that is no longer pending', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'claimed');
    const claimed = await claimTask(board, created, 'alice');

    const inProgress = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: claimed.revision,
        action: 'claim',
        caller: 'bob',
        callerRole: 'member',
      }),
    );
    expect(inProgress.code).toBe('TEAM_TASK_BLOCKED');
    expect(inProgress.details).toMatchObject({ status: 'in_progress', reason: 'claim_requires_pending' });

    await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    const completed = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: 3,
        action: 'claim',
        caller: 'bob',
        callerRole: 'member',
      }),
    );
    expect(completed.code).toBe('TEAM_TASK_BLOCKED');
    expect(completed.details).toMatchObject({ status: 'completed', reason: 'claim_requires_pending' });
  });
});

describe('tombstones', () => {
  it('treats deleted tasks as absent for reads and writes', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'gone');
    const receipt = await board.updateTask({
      taskId: created.id,
      expectedRevision: created.revision,
      action: 'delete',
      caller: 'lead',
      callerRole: 'lead',
    });
    expect(receipt).toEqual({ deleted: true, id: created.id, revision: 2 });

    const missing = await captureTeamError(board.getTask({ taskId: created.id }));
    expect(missing.code).toBe('TEAM_TASK_NOT_FOUND');
    expect(missing.details).toMatchObject({ reason: 'deleted' });

    const edited = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: 2,
        action: 'edit',
        caller: 'lead',
        callerRole: 'lead',
        subject: 'again',
      }),
    );
    expect(edited.code).toBe('TEAM_TASK_NOT_FOUND');

    const reopened = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: 2,
        action: 'reopen',
        caller: 'lead',
        callerRole: 'lead',
      }),
    );
    expect(reopened.code).toBe('TEAM_TASK_NOT_FOUND');

    const listed = await board.listTasks();
    expect(listed.total).toBe(0);
    expect(listed.tasks).toEqual([]);
  });
});

describe('limits, tombstones and restart', () => {
  it('enforces maxTasks for active tasks only and never reuses ids', async () => {
    const { board } = createWorkspaceBoard({ maxTasks: 2 });
    const first = await createTask(board, 'first');
    await createTask(board, 'second');

    const atLimit = await captureTeamError(board.createTask({ subject: 'third', description: 'details' }));
    expect(atLimit.code).toBe('TEAM_TASK_LIMIT_EXCEEDED');

    const claimedFirst = await claimTask(board, first, 'alice');
    await board.updateTask({
      taskId: first.id,
      expectedRevision: claimedFirst.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    const completedStillCounts = await captureTeamError(board.createTask({ subject: 'fourth', description: 'details' }));
    expect(completedStillCounts.code).toBe('TEAM_TASK_LIMIT_EXCEEDED');

    const memberDelete = await captureTeamError(
      board.updateTask({
        taskId: first.id,
        expectedRevision: 3,
        action: 'delete',
        caller: 'alice',
        callerRole: 'member',
      }),
    );
    expect(memberDelete.code).toBe('TEAM_UNAUTHORIZED');
    expect(memberDelete.details).toMatchObject({
      action: 'delete',
      caller: 'alice',
      required_role: 'lead',
    });

    await board.updateTask({
      taskId: first.id,
      expectedRevision: 3,
      action: 'delete',
      caller: 'lead',
      callerRole: 'lead',
    });
    const third = await createTask(board, 'third');
    expect(third.id).toBe('task-3');
    expect((await board.listTasks()).total).toBe(2);
  });

  it('replays the journal after a restart', async () => {
    const workspace = makeWorkspace();
    const firstBoard = openBoard({ workspaceRoot: workspace });
    const first = await createTask(firstBoard, 'first');
    const second = await firstBoard.createTask({ subject: 'second', description: 'details', blockedBy: [first.id] });
    const claimedFirst = await claimTask(firstBoard, first, 'alice');
    await firstBoard.updateTask({
      taskId: first.id,
      expectedRevision: claimedFirst.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'verified',
    });
    const claimedSecond = await claimTask(firstBoard, second, 'bob');
    await firstBoard.updateTask({
      taskId: second.id,
      expectedRevision: claimedSecond.revision,
      action: 'delete',
      caller: 'lead',
      callerRole: 'lead',
    });
    await firstBoard.close();

    const reopened = openBoard({ workspaceRoot: workspace });
    const listed = await reopened.listTasks();
    expect(listed.total).toBe(1);
    expect(listed.tasks[0]).toMatchObject({ id: 'task-1', status: 'completed', output: 'verified' });

    const missing = await captureTeamError(reopened.getTask({ taskId: 'task-2' }));
    expect(missing.code).toBe('TEAM_TASK_NOT_FOUND');

    const created = await reopened.createTask({ subject: 'third', description: 'details' });
    expect(created.id).toBe('task-3');
  });

  it('filters, paginates and validates list arguments', async () => {
    const { board } = createWorkspaceBoard();
    const first = await createTask(board, 'first');
    const second = await createTask(board, 'second');
    const third = await createTask(board, 'third');
    const fourth = await createTask(board, 'fourth');
    const fifth = await createTask(board, 'fifth');
    const claimedFirst = await claimTask(board, first, 'alice');
    const grantScopes = await board.updateTask({
      taskId: first.id,
      expectedRevision: claimedFirst.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      writeScopes: ['src/scope'],
    });
    const narrowed = await captureTeamError(
      board.updateTask({
        taskId: first.id,
        expectedRevision: grantScopes.revision,
        action: 'edit',
        caller: 'alice',
        callerRole: 'member',
        writeScopes: [],
      }),
    );
    expect(narrowed.code).toBe('TEAM_UNAUTHORIZED');
    expect(narrowed.details).toMatchObject({ action: 'edit', caller: 'alice', required_role: 'lead' });

    const widened = await captureTeamError(board.updateTask({
      taskId: first.id,
      expectedRevision: grantScopes.revision,
      action: 'edit',
      caller: 'alice',
      callerRole: 'member',
      writeScopes: ['src/scope', 'src/extra'],
    }));
    expect(widened.code).toBe('TEAM_UNAUTHORIZED');

    const leadNarrowed = await board.updateTask({
      taskId: first.id,
      expectedRevision: grantScopes.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      writeScopes: [],
    });
    expect(leadNarrowed).toMatchObject({ write_scopes: [] });

    const claimedSecond = await claimTask(board, second, 'alice');
    await board.updateTask({
      taskId: second.id,
      expectedRevision: claimedSecond.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    await board.updateTask({
      taskId: third.id,
      expectedRevision: third.revision,
      action: 'delete',
      caller: 'lead',
      callerRole: 'lead',
    });

    const all = await board.listTasks();
    expect(all.total).toBe(4);
    expect(all.tasks.map((task) => task.id)).toEqual([first.id, second.id, fourth.id, fifth.id]);
    expect(all.next_cursor).toBeNull();

    const pending = await board.listTasks({ status: 'pending' });
    expect(pending.tasks.map((task) => task.id)).toEqual([fourth.id, fifth.id]);
    const inProgress = await board.listTasks({ status: 'in_progress' });
    expect(inProgress.tasks.map((task) => task.id)).toEqual([claimedFirst.id]);

    const owned = await board.listTasks({ owner: 'alice' });
    expect(owned.tasks.map((task) => task.id)).toEqual([first.id, second.id]);
    const unowned = await board.listTasks({ unowned: true });
    expect(unowned.tasks.map((task) => task.id)).toEqual([fourth.id, fifth.id]);
    const ready = await board.listTasks({ ready: true });
    expect(ready.tasks.map((task) => task.id)).toEqual([fourth.id, fifth.id]);

    const ownedOnly = await board.listTasks({ unowned: false });
    expect(ownedOnly.tasks.map((task) => task.id)).toEqual([first.id, second.id]);
    const notReady = await board.listTasks({ ready: false });
    expect(notReady.tasks.map((task) => task.id)).toEqual([first.id, second.id]);

    const conflicting = await captureTeamError(board.listTasks({ owner: 'alice', unowned: true }));
    expect(conflicting.code).toBe('TEAM_INVALID_ARGUMENT');
    const conflictingFalse = await captureTeamError(board.listTasks({ owner: 'alice', unowned: false }));
    expect(conflictingFalse.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(conflictingFalse.details).toMatchObject({ fields: ['owner', 'unowned'] });

    const pageBoard = createWorkspaceBoard().board;
    for (let index = 0; index < 5; index += 1) {
      await createTask(pageBoard, `page-${index}`);
    }
    const firstPage = await pageBoard.listTasks({ limit: 2 });
    expect(firstPage.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    expect(firstPage.next_cursor).toBe(2);
    const secondPage = await pageBoard.listTasks({ limit: 2, cursor: firstPage.next_cursor ?? undefined });
    expect(secondPage.tasks.map((task) => task.id)).toEqual(['task-3', 'task-4']);
    expect(secondPage.next_cursor).toBe(4);
    const lastPage = await pageBoard.listTasks({ limit: 2, cursor: secondPage.next_cursor ?? undefined });
    expect(lastPage.tasks.map((task) => task.id)).toEqual(['task-5']);
    expect(lastPage.next_cursor).toBeNull();

    const tooLarge = await captureTeamError(pageBoard.listTasks({ limit: 101 }));
    expect(tooLarge.code).toBe('TEAM_INVALID_ARGUMENT');
    const tooSmall = await captureTeamError(pageBoard.listTasks({ limit: 0 }));
    expect(tooSmall.code).toBe('TEAM_INVALID_ARGUMENT');
  });

  it('rejects invalid and oversized fields without touching the journal', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const empty = await captureTeamError(board.createTask({ subject: '', description: '' }));
    expect(empty.code).toBe('TEAM_INVALID_ARGUMENT');

    const beforeSubject = readJournal(workspace);
    const longSubject = await captureTeamError(
      board.createTask({ subject: 's'.repeat(MAX_SUBJECT_LENGTH + 1), description: 'details' }),
    );
    expect(longSubject.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(readJournal(workspace)).toBe(beforeSubject);

    const beforeDescription = readJournal(workspace);
    const longDescription = await captureTeamError(
      board.createTask({ subject: 'valid', description: 'd'.repeat(MAX_DESCRIPTION_LENGTH + 1) }),
    );
    expect(longDescription.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(readJournal(workspace)).toBe(beforeDescription);

    const created = await createTask(board, 'output');
    const claimed = await claimTask(board, created);
    const beforeOutput = readJournal(workspace);
    const longOutput = await captureTeamError(
      board.updateTask({
        taskId: created.id,
        expectedRevision: claimed.revision,
        action: 'complete',
        caller: 'alice',
        callerRole: 'member',
        output: 'o'.repeat(16385),
      }),
    );
    expect(longOutput.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(readJournal(workspace)).toBe(beforeOutput);

    const maxSubject = await board.createTask({ subject: 's'.repeat(MAX_SUBJECT_LENGTH), description: 'details' });
    expect(maxSubject.subject).toHaveLength(MAX_SUBJECT_LENGTH);
    const maxDescription = await board.createTask({
      subject: 'max-description',
      description: 'd'.repeat(MAX_DESCRIPTION_LENGTH),
    });
    const reloaded = await board.getTask({ taskId: maxDescription.id });
    expect(reloaded.description).toHaveLength(MAX_DESCRIPTION_LENGTH);
  });
});

describe('write scopes', () => {
  it('rejects absolute, drive-letter and traversing scopes without touching the journal', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const before = readJournal(workspace);
    const absolute = await captureTeamError(
      board.createTask({ subject: 'absolute', description: 'details', writeScopes: ['/etc/passwd'] }),
    );
    expect(absolute.code).toBe('TEAM_INVALID_WRITE_SCOPE');
    const drive = await captureTeamError(
      board.createTask({ subject: 'drive', description: 'details', writeScopes: ['C:/Windows'] }),
    );
    expect(drive.code).toBe('TEAM_INVALID_WRITE_SCOPE');
    const traversal = await captureTeamError(
      board.createTask({ subject: 'traversal', description: 'details', writeScopes: ['src/../../etc'] }),
    );
    expect(traversal.code).toBe('TEAM_INVALID_WRITE_SCOPE');
    expect(readJournal(workspace)).toBe(before);
    expect((await board.listTasks()).total).toBe(0);
  });

  it('normalizes scopes and warns about overlaps with in-progress tasks only', async () => {
    const { board } = createWorkspaceBoard();
    const owner = await createTask(board, 'owner');
    const claimed = await claimTask(board, owner, 'alice');
    const scoped = await board.updateTask({
      taskId: owner.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      writeScopes: ['./src/api/'],
    });
    if ('deleted' in scoped) throw new Error('edit must not delete');
    expect(scoped.write_scopes).toEqual(['src/api']);

    const rival = await board.createTask({
      subject: 'rival',
      description: 'details',
      writeScopes: ['src/api/parser.ts', 'docs'],
    });
    expect(rival.write_scopes).toEqual(['src/api/parser.ts', 'docs']);
    expect(rival.write_scope_overlaps).toEqual([
      { taskId: owner.id, owner: 'alice', overlappingScopes: ['src/api'] },
    ]);

    const fetched = await board.getTask({ taskId: rival.id });
    expect(fetched.write_scope_overlaps).toHaveLength(1);
    const listed = await board.listTasks({ status: 'pending' });
    expect(listed.tasks[0]?.write_scope_overlaps).toHaveLength(1);

    await board.updateTask({
      taskId: owner.id,
      expectedRevision: scoped.revision,
      action: 'complete',
      caller: 'alice',
      callerRole: 'member',
      output: 'done',
    });
    const afterCompletion = await board.getTask({ taskId: rival.id });
    expect(afterCompletion.write_scope_overlaps).toBeUndefined();
  });
});

describe('shared task-view index', () => {
  it('matches every field of the per-task path on 256 tasks with dense overlaps', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const statuses = ['deleted', 'interrupted', 'blocked', 'pending', 'in_progress',
      'in_progress', 'in_progress', 'in_progress'] as const;
    const tasks = Array.from({ length: 256 }, (_, index): TeamTask => {
      const n = index + 1;
      const status = n <= 2 ? 'completed' : statuses[n % statuses.length]!;
      const writeScopes = n % 16 === 6 ? ['src/sharedness'] : n % 16 === 7 ? []
        : n === 3 ? ['src/shared', 'src/shared/parser.ts']
          : n % 2 === 0 ? ['src/shared', 'src/shared/lexer.ts', 'notes']
            : ['src/shared/parser.ts', 'Src/Shared', 'src/shared/parser.ts', 'SRC/shared', 'src/sharedness'];
      const blockedBy = n === 3 ? ['task-1'] : n === 11 ? ['task-2']
        : n === 19 ? ['task-8'] : n === 27 ? ['task-1', 'task-257'] : [];
      return {
        id: `task-${n}`,
        subject: `Task ${n}`,
        description: `Details for task ${n}`,
        revision: n,
        status,
        ownerId: status === 'in_progress' ? `worker-${n}` : null,
        ownerName: status === 'in_progress' && n % 2 !== 0 ? `Worker ${n}` : null,
        blockedBy,
        writeScopes,
        createdAt: at,
        updatedAt: at,
        ...(n === 2 ? { reviewModel: 'reviewer' } : {}),
      };
    });
    const visible = tasks.filter((task) => task.status !== 'deleted');
    // Deliberately out of numeric order: overlap warning ordering must not depend on insertion.
    const allTasks = [...tasks].reverse();
    const legacyStart = performance.now();
    const legacy = visible.map((task) => toCompactTaskView(task, allTasks));
    const legacyMs = performance.now() - legacyStart;
    const indexedStart = performance.now();
    const index = createTaskViewIndex(allTasks);
    const indexed = visible.map((task) => toIndexedCompactTaskView(task, index));
    const indexedMs = performance.now() - indexedStart;

    expect(indexed).toStrictEqual(legacy);
    const view = (n: number) => indexed.find((task) => task.id === `task-${n}`);
    expect(view(3)?.ready).toBe(true);
    expect(view(11)?.ready).toBe(false); // Completed, but not accepted.
    expect(view(19)?.ready).toBe(false); // Deleted blocker.
    expect(view(27)?.ready).toBe(false); // Missing blocker.
    const warnings = view(3)?.write_scope_overlaps;
    expect(warnings).toHaveLength(96);
    expect(warnings?.slice(0, 2)).toStrictEqual([
      { taskId: 'task-4', owner: 'worker-4', overlappingScopes: ['src/shared', 'src/shared/lexer.ts'] },
      { taskId: 'task-5', owner: 'Worker 5', overlappingScopes: ['src/shared/parser.ts', 'Src/Shared', 'SRC/shared'] },
    ]);
    expect(warnings?.map((warning) => warning.taskId)).not.toContain('task-6'); // Not a slash-delimited match.
    expect(view(5)?.write_scope_overlaps?.map((warning) => warning.taskId)).not.toContain('task-5');
    expect(indexed.filter((task) => task.status !== 'pending' && task.status !== 'in_progress')
      .every((task) => task.write_scope_overlaps === undefined)).toBe(true);
    console.info(`256-task compact views: legacy ${legacyMs.toFixed(2)} ms; shared index (including build) ${indexedMs.toFixed(2)} ms`);
  });

  it('uses the whole board as overlap candidates for filtered list pages and snapshots', async () => {
    const { board } = createWorkspaceBoard();
    const createScoped = (subject: string, writeScopes: string[]) => board.createTask({ subject, description: subject, writeScopes });
    const first = await claimTask(board, await createScoped('first', ['src/shared/foo.ts', 'src']), 'alice');
    const second = await claimTask(board, await createScoped('second', ['src/shared/foo.ts']), 'bob');
    const pending = await createScoped('pending', ['SRC/shared']);
    const removed = await createScoped('removed', ['src']);
    await board.updateTask({
      taskId: removed.id, expectedRevision: removed.revision, action: 'delete', caller: 'lead', callerRole: 'lead',
    });
    const expected = [
      { taskId: first.id, owner: 'alice', overlappingScopes: ['src/shared/foo.ts', 'src'] },
      { taskId: second.id, owner: 'bob', overlappingScopes: ['src/shared/foo.ts'] },
    ];

    const page = await board.listTasks({ status: 'pending', limit: 1 });
    expect(page).toMatchObject({ total: 1, next_cursor: null, tasks: [{ id: pending.id, write_scope_overlaps: expected }] });
    const snapshot = await board.readSnapshot();
    expect(snapshot.tasks.map((task) => task.id)).toStrictEqual([first.id, second.id, pending.id]);
    expect(snapshot.tasks[2]?.write_scope_overlaps).toStrictEqual(expected);
  });
});

/**
 * v0.4.0 M1 state machine: the blocked and interrupted statuses, the verify_cmd
 * three-strike gate and the lead-only verify settings. Every case runs on a
 * throwaway workspace created by createWorkspaceBoard().
 */
describe('M1 blocked, interrupted and verify state machine', () => {
  async function createVerified(
    board: TaskBoard,
    overrides: { verifyCmd?: string; verifyTimeoutSeconds?: number } = {},
  ): Promise<CompactTaskView> {
    return board.createTask({
      subject: 'verified work',
      description: 'Completion is proven by a deterministic verify command.',
      verifyCmd: overrides.verifyCmd ?? 'node verify.cjs',
      ...(overrides.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: overrides.verifyTimeoutSeconds }),
    });
  }

  async function claimAs(
    board: TaskBoard,
    task: { id: string; revision: number },
    caller: string,
  ): Promise<CompactTaskView> {
    const result = await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller,
      callerRole: 'member',
    });
    if ('deleted' in result) throw new Error('a claim must never delete a task');
    return result;
  }

  it('carries verify_cmd and verify_timeout_seconds from create through read and list', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createVerified(board, { verifyTimeoutSeconds: 45 });
    expect(created).toMatchObject({
      id: 'task-1',
      revision: 1,
      status: 'pending',
      verify_cmd: 'node verify.cjs',
      verify_timeout_seconds: 45,
    });
    expect(created.verify_failures).toBeUndefined();
    expect(created.status_reason).toBeUndefined();

    const fetched = await board.getTask({ taskId: created.id });
    expect(fetched.verify_cmd).toBe('node verify.cjs');
    const listed = await board.listTasks({ status: 'pending' });
    expect(listed.tasks[0]).toMatchObject({ verify_cmd: 'node verify.cjs', verify_timeout_seconds: 45 });
  });

  it('leaves verify_timeout_seconds unset by default and rejects an out-of-range one', async () => {
    const { board } = createWorkspaceBoard();
    const plain = await createVerified(board);
    expect(plain.verify_cmd).toBe('node verify.cjs');
    expect(plain.verify_timeout_seconds).toBeUndefined();
    expect(DEFAULT_VERIFY_TIMEOUT_SECONDS).toBe(60);
    for (const bad of [0, 301, 1.5, '30']) {
      const error = await captureTeamError(board.createTask({
        subject: 'bad timeout',
        description: 'timeout must be an integer between 1 and 300',
        verifyTimeoutSeconds: bad as unknown as number,
      }));
      expect(error.code).toBe('TEAM_INVALID_ARGUMENT');
    }
  });

  it('only lets the lead change or clear verify_cmd and verify_timeout_seconds', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createVerified(board);
    const claimed = await claimAs(board, created, 'alice');

    const memberCmd = await captureTeamError(board.updateTask({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'alice',
      callerRole: 'member',
      verifyCmd: 'node other.cjs',
    }));
    expect(memberCmd.code).toBe('TEAM_UNAUTHORIZED');
    expect(memberCmd.details).toMatchObject({ required_role: 'lead', action: 'edit' });

    const memberTimeout = await captureTeamError(board.updateTask({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'alice',
      callerRole: 'member',
      verifyTimeoutSeconds: 5,
    }));
    expect(memberTimeout.code).toBe('TEAM_UNAUTHORIZED');

    const leadCmd = await board.updateTask({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      verifyCmd: 'node other.cjs',
      verifyTimeoutSeconds: 5,
    });
    if ('deleted' in leadCmd) throw new Error('edit must not delete a task');
    expect(leadCmd).toMatchObject({ verify_cmd: 'node other.cjs', verify_timeout_seconds: 5, status: 'in_progress' });

    const cleared = await board.updateTask({
      taskId: claimed.id,
      expectedRevision: leadCmd.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      verifyCmd: '',
    });
    if ('deleted' in cleared) throw new Error('edit must not delete a task');
    expect(cleared.verify_cmd).toBeUndefined();
    expect(cleared.verify_timeout_seconds).toBe(5);
  });

  it('blocks a task with verify_cmd_failed after three consecutive verify failures', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createVerified(board);
    const claimed = await claimAs(board, created, 'alice');
    expect(DEFAULT_VERIFY_MAX_FAILURES).toBe(3);

    const first = await board.recordVerifyFailure({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      caller: 'alice',
      callerRole: 'member',
      output: 'verify_cmd failed (exit 1)',
    });
    expect(first).toMatchObject({ blocked: false, failures: 1 });
    expect(first.task).toMatchObject({ status: 'in_progress', verify_failures: 1 });
    expect(first.task.status_reason).toBeUndefined();

    const second = await board.recordVerifyFailure({
      taskId: first.task.id,
      expectedRevision: first.task.revision,
      caller: 'alice',
      output: 'verify_cmd failed (exit 1)',
    });
    expect(second).toMatchObject({ blocked: false, failures: 2 });
    expect(second.task).toMatchObject({ status: 'in_progress', verify_failures: 2 });

    const third = await board.recordVerifyFailure({
      taskId: second.task.id,
      expectedRevision: second.task.revision,
      caller: 'alice',
      output: 'verify_cmd failed (exit 1)',
    });
    expect(third).toMatchObject({ blocked: true, failures: 3 });
    expect(third.task).toMatchObject({
      status: 'blocked',
      verify_failures: 3,
      status_reason: 'verify_cmd_failed',
      output: 'verify_cmd failed (exit 1)',
    });

    // A blocked task refuses further verify records until it is resumed.
    const afterBlock = await captureTeamError(board.recordVerifyFailure({
      taskId: third.task.id,
      expectedRevision: third.task.revision,
      caller: 'alice',
    }));
    expect(afterBlock.code).toBe('TEAM_TASK_BLOCKED');
    expect(afterBlock.details).toMatchObject({ reason: 'verify_requires_in_progress' });

    const resumed = await board.resumeTask({ taskId: third.task.id, caller: 'alice' });
    expect(resumed).toMatchObject({ status: 'in_progress', owner: 'alice', revision: third.task.revision + 1 });
    expect(resumed?.status_reason).toBeUndefined();
    expect(resumed?.verify_failures).toBeUndefined();

    // The counter restarts from zero after a resume.
    const next = await board.recordVerifyFailure({
      taskId: third.task.id,
      expectedRevision: resumed?.revision ?? 0,
      caller: 'alice',
    });
    expect(next).toMatchObject({ blocked: false, failures: 1 });
  });

  it('honours a custom maxFailures and refuses a foreign caller', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createVerified(board);
    const claimed = await claimAs(board, created, 'alice');

    const foreign = await captureTeamError(board.recordVerifyFailure({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      caller: 'bob',
      callerRole: 'member',
    }));
    expect(foreign.code).toBe('TEAM_UNAUTHORIZED');
    expect(foreign.details).toMatchObject({ required: 'owner_or_lead' });

    const single = await board.recordVerifyFailure({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      caller: 'alice',
      maxFailures: 1,
    });
    expect(single).toMatchObject({ blocked: true, failures: 1 });
    expect(single.task).toMatchObject({ status: 'blocked', status_reason: 'verify_cmd_failed' });
  });

  it('marks in-progress tasks blocked or interrupted and ignores other states', async () => {
    const { board } = createWorkspaceBoard();
    const created = await createTask(board, 'unverified work');

    const pending = await board.markTaskBlocked({ taskId: created.id, reason: 'budget_limit_reached' });
    expect(pending).toBeNull();
    expect(await board.markTaskInterrupted({ taskId: created.id })).toBeNull();

    const claimed = await claimAs(board, created, 'alice');
    const blockedTask = await board.markTaskBlocked({ taskId: claimed.id, reason: 'budget_limit_reached' });
    expect(blockedTask).toMatchObject({
      id: claimed.id,
      revision: claimed.revision + 1,
      status: 'blocked',
      status_reason: 'budget_limit_reached',
      owner: 'alice',
    });
    expect(await board.markTaskBlocked({ taskId: claimed.id, reason: 'again' })).toBeNull();

    await board.resumeTask({ taskId: claimed.id });
    const interrupted = await board.markTaskInterrupted({ taskId: claimed.id });
    expect(interrupted).toMatchObject({
      status: 'interrupted',
      status_reason: 'runtime_disconnected',
      owner: 'alice',
    });

    // An interrupted task is not in_progress: further marks are no-ops and
    // completion is refused until it is resumed.
    expect(await board.markTaskBlocked({ taskId: claimed.id, reason: 'late' })).toBeNull();
    expect(await board.markTaskInterrupted({ taskId: claimed.id })).toBeNull();
    const completion = await captureTeamError(board.updateTask({
      taskId: claimed.id,
      expectedRevision: interrupted?.revision ?? 0,
      action: 'complete',
      caller: 'alice',
      output: 'done',
    }));
    expect(completion.code).toBe('TEAM_TASK_BLOCKED');
    expect(completion.details).toMatchObject({ reason: 'complete_requires_in_progress' });
  });

  it('releases, reopens and reassigns tasks out of blocked and interrupted', async () => {
    const { board } = createWorkspaceBoard();
    const source = await createTask(board, 'unverified work');
    const claimed = await claimAs(board, source, 'alice');
    const blockedTask = await board.markTaskBlocked({ taskId: claimed.id, reason: 'budget_limit_reached' });

    const released = await board.updateTask({
      taskId: claimed.id,
      expectedRevision: blockedTask?.revision ?? 0,
      action: 'release',
      caller: 'alice',
    });
    if ('deleted' in released) throw new Error('release must not delete a task');
    expect(released).toMatchObject({ status: 'pending', owner: null });
    expect(released.status_reason).toBeUndefined();

    const reclaimed = await claimAs(board, released, 'bob');
    const interrupted = await board.markTaskInterrupted({ taskId: reclaimed.id });
    const reopened = await board.updateTask({
      taskId: reclaimed.id,
      expectedRevision: interrupted?.revision ?? 0,
      action: 'reopen',
      caller: 'lead',
      callerRole: 'lead',
    });
    if ('deleted' in reopened) throw new Error('reopen must not delete a task');
    expect(reopened).toMatchObject({ status: 'pending', owner: null });
    expect(reopened.status_reason).toBeUndefined();

    const reassignSource = await claimAs(board, reopened, 'carol');
    const blockedAgain = await board.markTaskBlocked({ taskId: reassignSource.id, reason: 'budget_limit_reached' });
    const reassigned = await board.updateTask({
      taskId: reassignSource.id,
      expectedRevision: blockedAgain?.revision ?? 0,
      action: 'reassign',
      caller: 'lead',
      callerRole: 'lead',
      owner: 'dave',
    });
    if ('deleted' in reassigned) throw new Error('reassign must not delete a task');
    expect(reassigned).toMatchObject({ status: 'in_progress', owner: 'dave' });
    expect(reassigned.status_reason).toBeUndefined();
  });

  it('filters blocked and interrupted tasks and never reports them ready', async () => {
    const { board } = createWorkspaceBoard();
    const first = await createTask(board, 'first work');
    const second = await createTask(board, 'second work');
    const claimedFirst = await claimAs(board, first, 'alice');
    const claimedSecond = await claimAs(board, second, 'bob');
    await board.markTaskBlocked({ taskId: claimedFirst.id, reason: 'budget_limit_reached' });
    await board.markTaskInterrupted({ taskId: claimedSecond.id });

    const blocked = await board.listTasks({ status: 'blocked' });
    expect(blocked.tasks.map((task) => task.id)).toEqual([claimedFirst.id]);
    expect(blocked.tasks[0]?.status_reason).toBe('budget_limit_reached');
    const interrupted = await board.listTasks({ status: 'interrupted' });
    expect(interrupted.tasks.map((task) => task.id)).toEqual([claimedSecond.id]);
    expect(interrupted.tasks[0]?.status_reason).toBe('runtime_disconnected');
    expect((await board.listTasks({ status: 'in_progress' })).tasks).toEqual([]);
    expect((await board.listTasks({ status: 'blocked' })).tasks[0]?.ready).toBe(false);
    expect((await board.listTasks({ owner: 'alice' })).tasks[0]?.status).toBe('blocked');
  });

  it('replays blocked and interrupted states with reasons and verify fields after a restart', async () => {
    const { board, workspace } = createWorkspaceBoard();
    const created = await createVerified(board, { verifyTimeoutSeconds: 20 });
    const claimed = await claimAs(board, created, 'alice');
    const blockedTask = await board.recordVerifyFailure({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      caller: 'alice',
      maxFailures: 1,
      output: 'verify_cmd failed (exit 1)',
    });
    const kept = await createTask(board, 'kept work');
    const claimedKept = await claimAs(board, kept, 'bob');
    await board.markTaskInterrupted({ taskId: claimedKept.id, reason: 'runtime_disconnected' });
    await board.close();
    const boardIndex = openBoards.indexOf(board);
    if (boardIndex >= 0) openBoards.splice(boardIndex, 1);

    const replayed = openBoard({ workspaceRoot: workspace, boardId: 'default' });
    const blockedAfter = await replayed.getTask({ taskId: blockedTask.task.id });
    expect(blockedAfter).toMatchObject({
      status: 'blocked',
      status_reason: 'verify_cmd_failed',
      verify_cmd: 'node verify.cjs',
      verify_timeout_seconds: 20,
      verify_failures: 1,
    });
    const interruptedAfter = await replayed.getTask({ taskId: claimedKept.id });
    expect(interruptedAfter).toMatchObject({ status: 'interrupted', status_reason: 'runtime_disconnected' });
    const resumed = await replayed.resumeTask({ taskId: claimedKept.id });
    expect(resumed).toMatchObject({ status: 'in_progress', owner: 'bob' });
  });
});

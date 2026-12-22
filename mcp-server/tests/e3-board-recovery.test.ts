import { execFile } from 'node:child_process';
import {
  copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, rmdirSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { lstat as lstatFile, open as openFile, rename as renameFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fstatSync: vi.fn(fs.fstatSync), lstatSync: vi.fn(fs.lstatSync), rmdirSync: vi.fn(fs.rmdirSync) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});

const recoveryProbe = vi.hoisted(() => ({ review: 0, interrupted: 0 }));

vi.mock('../src/external/runtime.js', () => ({
  ExternalRuntime: class {
    async recoverReviewTasks(): Promise<void> {
      recoveryProbe.review += 1;
    }
    async recoverInterruptedTasks(): Promise<void> {
      recoveryProbe.interrupted += 1;
    }
  },
}));

import { completeTaskWithGate } from '../src/external/completion-gate.js';
import { TaskBoard, type CreateTaskInput } from '../src/task-board.js';
import { createToolContext } from '../src/tools/context.js';
import { TeamError, type CompactTaskView, type DeletedTaskReceipt } from '../src/types.js';
import {
  archiveBoard, BOARD_ARCHIVE_FILE, cleanupCompletedBoards, isBoardArchived, unarchiveBoardIfArchived,
} from '../src/ui/board-recovery.js';

const realNodeFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const execFileAsync = promisify(execFile);

const worker = 'ext:worker';
const COUNTER_CMD = `node -e "require('fs').appendFileSync('verify-counter.txt','x')"`;
const redact = (value: string): string => value;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup must not hide the assertion that failed.
    }
  }
  vi.mocked(fstatSync).mockReset();
  vi.mocked(lstatSync).mockReset();
  vi.mocked(rmdirSync).mockReset();
  vi.mocked(lstatFile).mockReset();
  vi.mocked(openFile).mockReset();
  vi.mocked(renameFile).mockReset();
  vi.restoreAllMocks();
  recoveryProbe.review = 0;
  recoveryProbe.interrupted = 0;
});

function newWorkspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

function trackBoard(board: TaskBoard): TaskBoard {
  cleanups.push(async () => {
    await board.close();
  });
  return board;
}

function boardFixture() {
  const workspaceRoot = newWorkspace('agent-team-e3-board-');
  const open = (): TaskBoard => trackBoard(new TaskBoard({ workspaceRoot }));
  return { workspaceRoot, board: open(), open };
}

function journalPath(board: TaskBoard): string {
  return join(board.stateDir, board.boardId, 'journal.jsonl');
}

function counterPath(workspaceRoot: string): string {
  return join(workspaceRoot, 'verify-counter.txt');
}

function settled(value: CompactTaskView | DeletedTaskReceipt): CompactTaskView {
  if ('deleted' in value) throw new Error('unexpected tombstone receipt');
  return value;
}

async function rejectionOf(promise: Promise<unknown>): Promise<TeamError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TeamError);
    return error as TeamError;
  }
  throw new Error('expected the operation to reject');
}

async function makeTask(
  board: TaskBoard,
  subject: string,
  extras: Partial<CreateTaskInput> = {},
): Promise<CompactTaskView> {
  return board.createTask({ subject, description: subject + ' description', ...extras });
}

async function claim(
  board: TaskBoard,
  task: Pick<CompactTaskView, 'id' | 'revision'>,
  caller: string = worker,
): Promise<CompactTaskView> {
  return settled(await board.updateTask({
    taskId: task.id, expectedRevision: task.revision, action: 'claim', caller,
  }));
}

interface MutableTaskEvent {
  type?: string;
  task?: { id?: string; ownerId?: string | null; ownerName?: string | null };
}

/** Rewrite the last recorded task event to a legacy pair of distinct owner identities. */
function rewriteLastTaskOwners(
  board: TaskBoard,
  taskId: string,
  owners: { ownerId: string; ownerName: string },
): void {
  const file = journalPath(board);
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  let changed = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const rawLine = lines[index];
    if (rawLine === undefined) continue;
    const event = JSON.parse(rawLine) as MutableTaskEvent;
    const task = event.task;
    if (event.type === 'task' && task !== undefined && task.id === taskId) {
      task.ownerId = owners.ownerId;
      task.ownerName = owners.ownerName;
      lines[index] = JSON.stringify(event);
      changed = true;
      break;
    }
  }
  if (!changed) throw new Error('task event was not found for legacy owner rewrite');
  writeFileSync(file, lines.join('\n') + '\n', 'utf8');
}

describe('P2-1 completion gate preconditions', () => {
  it.each([
    { matched: 'ownerId', ownerId: worker, ownerName: 'Worker Display' },
    { matched: 'ownerName', ownerId: 'legacy-worker-id', ownerName: worker },
  ])('uses either raw legacy owner identity and runs verify_cmd for $matched', async ({ ownerId, ownerName }) => {
    const { board, workspaceRoot, open } = boardFixture();
    const created = await makeTask(board, 'Legacy owner identity', { verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    await board.close();
    rewriteLastTaskOwners(board, created.id, { ownerId, ownerName });
    const reopened = open();
    const completed = await completeTaskWithGate({
      board: reopened, taskId: created.id, expectedRevision: claimed.revision,
      caller: worker, verifyMaxFailures: 3, redact,
    });
    expect(completed.reviewRequired).toBe(false);
    expect(completed.task).toMatchObject({ status: 'completed', verify_attempts: 1 });
    expect(readFileSync(counterPath(workspaceRoot), 'utf8')).toBe('x');
  });

  it('keeps R03 closed for a legacy ownerId-only task that has verify_cmd', async () => {
    const { board, workspaceRoot, open } = boardFixture();
    const created = await makeTask(board, 'Reviewed legacy identity', {
      verifyCmd: COUNTER_CMD, reviewModel: 'independent', maxReviewRounds: 2,
    });
    const claimed = await claim(board, created);
    await board.close();
    rewriteLastTaskOwners(board, created.id, { ownerId: worker, ownerName: 'Worker Display' });
    const reopened = open();
    const before = readFileSync(journalPath(reopened), 'utf8');
    const error = await rejectionOf(completeTaskWithGate({
      board: reopened, taskId: created.id, expectedRevision: claimed.revision,
      caller: worker, verifyMaxFailures: 3, redact,
    }));
    expect(error.code).toBe('TEAM_REVIEW_EXECUTOR_UNAVAILABLE');
    expect(error.details).toEqual({ task_id: created.id, current_revision: claimed.revision, retryable: false });
    expect(existsSync(counterPath(workspaceRoot))).toBe(false);
    expect(await reopened.getTask({ taskId: created.id })).toMatchObject({
      status: 'in_progress', revision: claimed.revision,
    });
    expect(readFileSync(journalPath(reopened), 'utf8')).toBe(before);
  });

  it('rejects stale before verify, updateTask or permission with native details', async () => {
    const { board, workspaceRoot } = boardFixture();
    const created = await makeTask(board, 'Stale guarded', { verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    const staleRevision = claimed.revision - 1;
    expect(staleRevision).toBeGreaterThanOrEqual(1);
    const updateSpy = vi.spyOn(board, 'updateTask');
    const error = await rejectionOf(completeTaskWithGate({
      board, taskId: created.id, expectedRevision: staleRevision,
      caller: worker, verifyMaxFailures: 3, redact,
    }));
    expect(error.code).toBe('TEAM_TASK_STALE_REVISION');
    expect(error.message).toBe(`task ${created.id} is at revision ${claimed.revision}`);
    expect(error.details).toEqual({
      task_id: created.id, expected_revision: staleRevision, current_revision: claimed.revision,
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(existsSync(counterPath(workspaceRoot))).toBe(false);
    expect(await board.getTask({ taskId: created.id })).toMatchObject({
      status: 'in_progress', revision: claimed.revision,
    });
    const precedence = await rejectionOf(completeTaskWithGate({
      board, taskId: created.id, expectedRevision: staleRevision,
      caller: 'intruder', verifyMaxFailures: 3, redact,
    }));
    expect(precedence.code).toBe('TEAM_TASK_STALE_REVISION');
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('rejects a non-in-progress task before verify_cmd or updateTask', async () => {
    const { board, workspaceRoot } = boardFixture();
    const created = await makeTask(board, 'Already completed', { verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    const completed = settled(await board.updateTask({
      taskId: created.id, expectedRevision: claimed.revision, action: 'complete', caller: worker, output: 'done',
    }));
    expect(completed.status).toBe('completed');
    const updateSpy = vi.spyOn(board, 'updateTask');
    const error = await rejectionOf(completeTaskWithGate({
      board, taskId: created.id, expectedRevision: completed.revision,
      caller: worker, verifyMaxFailures: 3, redact,
    }));
    expect(error.code).toBe('TEAM_TASK_BLOCKED');
    expect(error.message).toBe(`task ${created.id} cannot be updated: complete_requires_in_progress`);
    expect(error.details).toEqual({
      task_id: created.id, status: 'completed', reason: 'complete_requires_in_progress',
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(existsSync(counterPath(workspaceRoot))).toBe(false);
  });

  it('rejects an unauthorized caller with native details before verify_cmd or updateTask', async () => {
    const { board, workspaceRoot } = boardFixture();
    const created = await makeTask(board, 'Owned task', { verifyCmd: COUNTER_CMD });
    const claimed = await claim(board, created);
    const updateSpy = vi.spyOn(board, 'updateTask');
    const error = await rejectionOf(completeTaskWithGate({
      board, taskId: created.id, expectedRevision: claimed.revision,
      caller: 'intruder', verifyMaxFailures: 3, redact,
    }));
    expect(error.code).toBe('TEAM_UNAUTHORIZED');
    expect(error.message).toBe(`caller is not allowed to complete task ${created.id}`);
    expect(error.details).toEqual({
      task_id: created.id, action: 'complete', caller: 'intruder', required: 'owner_or_lead',
    });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(existsSync(counterPath(workspaceRoot))).toBe(false);
    expect(await board.getTask({ taskId: created.id })).toMatchObject({
      status: 'in_progress', revision: claimed.revision,
    });
  });
});

describe('P2-2 keyset listTasks', () => {
  it('keeps legacy offset cursor and next_cursor behavior unchanged', async () => {
    const { board } = boardFixture();
    for (let index = 1; index <= 5; index += 1) {
      await makeTask(board, 'Legacy offset task ' + index);
    }
    const first = await board.listTasks({ limit: 2 });
    expect(first.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    expect(first.total).toBe(5);
    expect(first.next_cursor).toBe(2);
    expect(Object.keys(first).sort()).toEqual(['next_cursor', 'tasks', 'total']);
    const second = await board.listTasks({ cursor: 2, limit: 2 });
    expect(second.tasks.map((task) => task.id)).toEqual(['task-3', 'task-4']);
    expect(second.total).toBe(5);
    expect(second.next_cursor).toBe(4);
    expect(Object.prototype.hasOwnProperty.call(second, 'next_after_task_number')).toBe(false);
    const third = await board.listTasks({ cursor: 4, limit: 2 });
    expect(third.tasks.map((task) => task.id)).toEqual(['task-5']);
    expect(third.total).toBe(5);
    expect(third.next_cursor).toBeNull();
  });

  it('filters before applying a strictly greater numeric taskIdNumber keyset', async () => {
    const { board } = boardFixture();
    const created: CompactTaskView[] = [];
    for (let index = 1; index <= 5; index += 1) {
      created.push(await makeTask(board, 'Filtered keyset task ' + index));
    }
    await claim(board, created[1]!);
    await claim(board, created[3]!);
    const first = await board.listTasks({ status: 'in_progress', afterTaskNumber: 0, limit: 1 });
    expect(first.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(first.total).toBe(2);
    expect(first.next_cursor).toBeNull();
    expect(first.next_after_task_number).toBe(2);
    const fromGap = await board.listTasks({ status: 'in_progress', afterTaskNumber: 1, limit: 1 });
    expect(fromGap.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(fromGap.next_after_task_number).toBe(2);
    const second = await board.listTasks({ status: 'in_progress', afterTaskNumber: 2, limit: 1 });
    expect(second.tasks.map((task) => task.id)).toEqual(['task-4']);
    expect(second.total).toBe(2);
    expect(second.next_cursor).toBeNull();
    expect(second.next_after_task_number).toBeNull();
    const exhausted = await board.listTasks({ status: 'in_progress', afterTaskNumber: 4, limit: 5 });
    expect(exhausted.tasks).toEqual([]);
    expect(exhausted.total).toBe(2);
    expect(exhausted.next_cursor).toBeNull();
    expect(exhausted.next_after_task_number).toBeNull();
    const beyond = await board.listTasks({ status: 'in_progress', afterTaskNumber: Number.MAX_SAFE_INTEGER, limit: 5 });
    expect(beyond.tasks).toEqual([]);
    expect(beyond.next_after_task_number).toBeNull();
  });

  it('matches exact pages and returns null at the last page or empty result', async () => {
    const { board } = boardFixture();
    const empty = await board.listTasks({ afterTaskNumber: 0, limit: 10 });
    expect(empty).toEqual({ tasks: [], total: 0, next_cursor: null, next_after_task_number: null });
    for (let index = 1; index <= 4; index += 1) {
      await makeTask(board, 'Exact page task ' + index);
    }
    const first = await board.listTasks({ afterTaskNumber: 0, limit: 2 });
    expect(first.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    expect(first.total).toBe(4);
    expect(first.next_cursor).toBeNull();
    expect(first.next_after_task_number).toBe(2);
    const second = await board.listTasks({ afterTaskNumber: 2, limit: 2 });
    expect(second.tasks.map((task) => task.id)).toEqual(['task-3', 'task-4']);
    expect(second.total).toBe(4);
    expect(second.next_cursor).toBeNull();
    expect(second.next_after_task_number).toBeNull();
    const single = await board.listTasks({ afterTaskNumber: 1, limit: 1 });
    expect(single.tasks.map((task) => task.id)).toEqual(['task-2']);
    expect(single.next_after_task_number).toBe(2);
    const filteredEmpty = await board.listTasks({ status: 'completed', afterTaskNumber: 0, limit: 10 });
    expect(filteredEmpty).toEqual({ tasks: [], total: 0, next_cursor: null, next_after_task_number: null });
  });

  it('does not skip an in-progress task when an earlier task completes between keyset pages', async () => {
    const { board } = boardFixture();
    for (let index = 1; index <= 5; index += 1) {
      const task = await makeTask(board, 'Concurrent keyset task ' + index);
      await claim(board, task, index === 3 ? 'ext:orphan' : 'worker');
    }
    const listPage = (afterTaskNumber: number) => board.listTasks({ status: 'in_progress', afterTaskNumber, limit: 2 });
    const first = await listPage(0);
    expect(first.tasks.map(({ id }) => id)).toEqual(['task-1', 'task-2']);
    expect(first.total).toBe(5);
    expect(first.next_cursor).toBeNull();
    expect(first.next_after_task_number).toBe(2);

    const completed = settled(await board.updateTask({
      taskId: 'task-1', expectedRevision: first.tasks[0]!.revision, action: 'complete',
      caller: 'worker', output: 'concurrently completed between keyset pages',
    }));
    expect(completed.status).toBe('completed');

    const second = await listPage(first.next_after_task_number!);
    expect(second.tasks.map(({ id }) => id)).toEqual(['task-3', 'task-4']);
    expect(second.tasks[0]).toMatchObject({ status: 'in_progress', owner: 'ext:orphan' });
    expect(second.total).toBe(4);
    expect(second.next_cursor).toBeNull();
    expect(second.next_after_task_number).toBe(4);
    const third = await listPage(second.next_after_task_number!);
    expect(third.tasks.map(({ id }) => id)).toEqual(['task-5']);
    expect(third.next_cursor).toBeNull();
    expect(third.next_after_task_number).toBeNull();
    expect(await board.getTask({ taskId: 'task-1' })).toMatchObject({ status: 'completed' });
    expect(await board.getTask({ taskId: 'task-3' })).toMatchObject({ status: 'in_progress', owner: 'ext:orphan' });
  });

  it('rejects invalid or conflicting keyset cursors without changing legacy cursor calls', async () => {
    const { board } = boardFixture();
    await makeTask(board, 'Cursor validation task');
    const invalidInputs: unknown[] = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null];
    for (const invalid of invalidInputs) {
      const error = await rejectionOf(board.listTasks({ afterTaskNumber: invalid as number }));
      expect(error.code).toBe('TEAM_INVALID_ARGUMENT');
      expect(error.message).toBe('after_task_number must be a non-negative integer');
      expect(error.details).toEqual({ field: 'after_task_number' });
    }
    const conflict = await rejectionOf(board.listTasks({ cursor: 0, afterTaskNumber: 0 }));
    expect(conflict.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(conflict.message).toBe('cursor and after_task_number are mutually exclusive');
    expect(conflict.details).toEqual({ fields: ['cursor', 'after_task_number'] });
    const legacy = await board.listTasks({ cursor: 0, limit: 1 });
    expect(legacy.tasks.map((task) => task.id)).toEqual(['task-1']);
    expect(legacy.next_cursor).toBeNull();
  });
});

describe('P2-2 ensureBoardRecovered scan', () => {
  it('finds the ext: owner in one snapshot when an earlier task completes during the scan', async () => {
    const workspaceRoot = newWorkspace('agent-team-e3-recovery-');
    const server = { getClientCapabilities: () => ({}) } as unknown as Parameters<typeof createToolContext>[0];
    const context = createToolContext(server, true);
    cleanups.push(async () => {
      await context.closeBoards();
    });
    const seed = trackBoard(new TaskBoard({
      workspaceRoot, stateDir: context.stateDir, maxTasks: context.maxTasks,
    }));
    const created: CompactTaskView[] = [];
    for (let index = 1; index <= 5; index += 1) {
      created.push(await makeTask(seed, 'Recovery task ' + index));
    }
    for (let index = 0; index < created.length; index += 1) {
      await claim(seed, created[index]!, index === 2 ? 'ext:orphan' : 'worker');
    }
    await seed.close();

    const listTasks = vi.spyOn(TaskBoard.prototype, 'listTasks');
    const originalReadSnapshot = TaskBoard.prototype.readSnapshot;
    let scannedTaskIds: string[] = [];
    let completedDuringScan = false;
    const readSnapshot = vi.spyOn(TaskBoard.prototype, 'readSnapshot').mockImplementation(async function (this: TaskBoard) {
      const snapshot = await originalReadSnapshot.call(this);
      scannedTaskIds = snapshot.tasks.map(({ id }) => id);
      const first = snapshot.tasks.find(({ id }) => id === 'task-1');
      if (first?.status !== 'in_progress') throw new Error('expected task-1 to be in progress in the snapshot');
      // Complete after the snapshot was read, before recovery can consume it.
      settled(await this.updateTask({
        taskId: first.id, expectedRevision: first.revision, action: 'complete',
        caller: 'worker', output: 'concurrently completed during recovery scan',
      }));
      completedDuringScan = true;
      return snapshot;
    });

    const recovered = await context.boardFor({ workspace_root: workspaceRoot }, new AbortController().signal);
    expect(recovered).toBeInstanceOf(TaskBoard);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(listTasks).toHaveBeenCalledTimes(0);
    expect(scannedTaskIds).toEqual(created.map(({ id }) => id));
    expect(completedDuringScan).toBe(true);
    expect(recoveryProbe.interrupted).toBe(1);
    expect(recoveryProbe.review).toBe(0);
    expect(await recovered.getTask({ taskId: 'task-1' })).toMatchObject({ status: 'completed' });
    expect(await recovered.getTask({ taskId: 'task-3' })).toMatchObject({ status: 'in_progress', owner: 'ext:orphan' });
  });
});

async function completedBoardFixture() {
  const fixture = boardFixture();
  const claimed = await claim(fixture.board, await makeTask(fixture.board, 'Completed work'));
  const done = settled(await fixture.board.updateTask({
    taskId: claimed.id, expectedRevision: claimed.revision, action: 'complete',
    caller: worker, output: 'done',
  }));
  expect(done).toMatchObject({ status: 'completed', accepted: true });
  return { ...fixture, workspaceRoot: fixture.board.workspaceRoot, done };
}

describe('completed board cleanup race', () => {
  it.each(['create', 'reopen'] as const)('skips work activated by %s during the liveness probe', async (action) => {
    const { workspaceRoot, board, done, open } = await completedBoardFixture();
    const writer = open();
    let archivedAfterUnarchive: boolean | undefined;
    const probe = vi.fn(async () => {
      if (action === 'create') {
        await makeTask(writer, 'New work');
      } else {
        await writer.updateTask({
          taskId: done.id, expectedRevision: done.revision, action: 'reopen',
          caller: 'lead', callerRole: 'lead',
        });
      }
      // Match the tool order: the journal commit precedes best-effort unarchive.
      await unarchiveBoardIfArchived(writer);
      archivedAfterUnarchive = (await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).archived;
      return false;
    });

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal, undefined, probe);
    expect(probe).toHaveBeenCalledExactlyOnceWith(board.boardId, join(board.stateDir, board.boardId));
    expect(archivedAfterUnarchive).toBe(false);
    expect({
      ...result,
      archive: await isBoardArchived(workspaceRoot, board.stateDir, board.boardId),
      tasks: (await open().listTasks()).tasks.map(({ status }) => status),
    }).toEqual({
      archived: [], skipped: [board.boardId], archive: { archived: false },
      tasks: action === 'create' ? ['completed', 'pending'] : ['pending'],
    });
  });

  it('archives a finished board once and lets a later task reactivate it', async () => {
    const { workspaceRoot, board, open } = await completedBoardFixture();
    const cleanup = () => cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(await cleanup()).toEqual({ archived: [board.boardId], skipped: [] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toMatchObject({ archived: true });
    expect(await cleanup()).toEqual({ archived: [], skipped: [] });

    const writer = open();
    const pending = await makeTask(writer, 'New work after archive');
    await unarchiveBoardIfArchived(writer);
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    expect((await open().listTasks()).tasks.map(({ status }) => status)).toEqual(['completed', 'pending']);
    expect(pending.status).toBe('pending');
  });

  it('holds the writer lock during the final replay and archive rename across processes', async () => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const journal = journalPath(board);
    const marker = join(board.stateDir, board.boardId, BOARD_ARCHIVE_FILE);
    const lockedReads: boolean[] = [];
    let childVerdict: string | undefined;
    vi.mocked(openFile).mockImplementation(async (path, flags, mode) => {
      if (path === journal) lockedReads.push(existsSync(`${journal}.lock`));
      return realFs.open(path, flags, mode);
    });
    vi.mocked(renameFile).mockImplementation(async (from, to) => {
      if (to === marker) {
        // A fresh process tries the same atomic lock with no retries while
        // rename is paused. No observation depends on a scheduling delay.
        const script = [
          "const { lock } = require('proper-lockfile');",
          "lock(process.argv[1], { realpath: false, retries: 0 }).then(",
          "  async release => { await release(); process.stdout.write('acquired'); },",
          "  error => { if (error.code !== 'ELOCKED') throw error; process.stdout.write(error.code); },",
          ");",
        ].join('\n');
        const child = await execFileAsync(process.execPath, ['-e', script, journal], { timeout: 5_000 });
        childVerdict = child.stdout.toString();
      }
      return realFs.rename(from, to);
    });

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(lockedReads).toEqual([false, true]);
    expect(childVerdict).toBe('ELOCKED');
    expect(result).toEqual({ archived: [board.boardId], skipped: [] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toMatchObject({ archived: true });
    expect(existsSync(`${journal}.lock`)).toBe(false);
  }, 10_000);

  it.each(['abort', 'rename failure'] as const)('releases the writer lock after %s without leaving a marker', async (fault) => {
    const { workspaceRoot, board, open } = await completedBoardFixture();
    const controller = new AbortController();
    const boardDir = join(board.stateDir, board.boardId);
    const marker = join(boardDir, BOARD_ARCHIVE_FILE);
    const lock = `${journalPath(board)}.lock`;
    let lockedDuringFault: boolean | undefined;
    if (fault === 'abort') {
      vi.mocked(openFile).mockImplementation(async (path, flags, mode) => {
        const handle = await realFs.open(path, flags, mode);
        if (String(path).startsWith(`${marker}.tmp-`)) {
          lockedDuringFault = existsSync(lock);
          controller.abort();
        }
        return handle;
      });
    } else {
      vi.mocked(renameFile).mockImplementation(async (from, to) => {
        if (to !== marker) return realFs.rename(from, to);
        lockedDuringFault = existsSync(lock);
        throw new Error('injected failure before marker commit');
      });
    }

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, controller.signal);
    expect(lockedDuringFault).toBe(true);
    expect(result).toEqual({ archived: [], skipped: fault === 'abort' ? [] : [board.boardId] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    expect(readdirSync(boardDir)).toEqual(['journal.jsonl']);
    expect(existsSync(lock)).toBe(false);
    await makeTask(open(), 'Writer after failed cleanup');
    expect((await open().listTasks()).tasks.map(({ status }) => status)).toEqual(['completed', 'pending']);
  });

  it.each(['owns lock', 'replacement lock', 'descriptor stat'] as const)('handles EIO after lock mkdir (%s)', async (mode) => {
    const { workspaceRoot, board, open } = await completedBoardFixture();
    const lock = `${journalPath(board)}.lock`;
    const parked = join(workspaceRoot, 'parked-lock');
    let injected = false;
    let replacementInode: bigint | undefined;
    const ioError = Object.assign(new Error('injected post-mkdir stat error'), { code: 'EIO' });
    if (mode === 'descriptor stat') {
      vi.mocked(fstatSync).mockImplementation((fd, options) => {
        const stat = realNodeFs.fstatSync(fd, options);
        if (!injected && stat.isDirectory() && existsSync(lock)) {
          injected = true;
          throw ioError;
        }
        return stat;
      });
    } else {
      vi.mocked(lstatSync).mockImplementation((path, options) => {
        if (!injected && path === lock && existsSync(lock)) {
          injected = true;
          if (mode === 'replacement lock') {
            renameSync(lock, parked);
            mkdirSync(lock);
            replacementInode = realNodeFs.lstatSync(lock, { bigint: true }).ino;
          }
          throw ioError;
        }
        return realNodeFs.lstatSync(path, options);
      });
    }

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(injected).toBe(true);
    expect(result).toEqual({ archived: [], skipped: [board.boardId] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    if (mode === 'replacement lock') {
      expect(realNodeFs.lstatSync(lock, { bigint: true }).ino).toBe(replacementInode);
      expect(existsSync(parked)).toBe(true);
    } else {
      expect(existsSync(lock)).toBe(false);
      expect(await makeTask(open(), 'Writer after failed lock acquisition')).toMatchObject({ status: 'pending' });
      expect((await open().listTasks()).tasks.map(({ status }) => status)).toEqual(['completed', 'pending']);
    }
  });

  it('leaves an unidentified journal lock alone when both descriptor stats fail', async () => {
    const { workspaceRoot, board, open } = await completedBoardFixture();
    const boardDir = join(board.stateDir, board.boardId);
    const lock = `${journalPath(board)}.lock`;
    const failedDescriptors: number[] = [];
    let identity: { dev: bigint; ino: bigint } | undefined;
    const ioError = Object.assign(new Error('injected failure identifying the new lock'), { code: 'EIO' });
    vi.mocked(fstatSync).mockImplementation((fd, options) => {
      const stat = realNodeFs.fstatSync(fd, options);
      if (failedDescriptors.length < 2 && stat.isDirectory() && existsSync(lock)) {
        const named = realNodeFs.lstatSync(lock, { bigint: true });
        if (stat.dev === named.dev && stat.ino === named.ino) {
          identity ??= { dev: named.dev, ino: named.ino };
          failedDescriptors.push(fd);
          throw ioError;
        }
      }
      return stat;
    });
    vi.mocked(rmdirSync).mockClear();

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(failedDescriptors).toHaveLength(2);
    expect(failedDescriptors[0]).toBe(failedDescriptors[1]);
    expect(result).toEqual({ archived: [], skipped: [board.boardId] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    expect(readdirSync(boardDir).sort()).toEqual(['journal.jsonl', 'journal.jsonl.lock']);
    expect(rmdirSync).not.toHaveBeenCalled();
    expect(identity).toBeDefined();
    expect(realNodeFs.lstatSync(lock, { bigint: true })).toMatchObject(identity!);

    // Simulate an abandoned lock becoming stale without a timed wait; a task
    // writer (not cleanup) should then be able to acquire and release it.
    utimesSync(lock, new Date(0), new Date(0));
    expect(await makeTask(open(), 'Writer after the unidentified lock became stale')).toMatchObject({ status: 'pending' });
    expect(existsSync(lock)).toBe(false);
  });

  it('does not disturb a writer lock when cancellation has a null reason during acquisition', async () => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const controller = new AbortController();
    const journal = journalPath(board);
    const originalLock = lockfile.lock.bind(lockfile);
    const release = await originalLock(journal, { realpath: false });
    try {
      const acquire = vi.spyOn(lockfile, 'lock').mockImplementationOnce((path, options) => {
        const attempt = originalLock(path, options);
        controller.abort(null);
        return attempt;
      });
      const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, controller.signal);
      expect(acquire).toHaveBeenCalledOnce();
      expect(result).toEqual({ archived: [], skipped: [] });
      expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
      expect(existsSync(`${journal}.lock`)).toBe(true);
    } finally {
      await release();
    }
    expect(existsSync(`${journal}.lock`)).toBe(false);
  });

  it('keeps a racing writer lock when the stale probe saw an older lock', async () => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const lock = `${journalPath(board)}.lock`;
    const parked = join(workspaceRoot, 'previous-lock');
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    let replacementInode: bigint | undefined;
    vi.mocked(lstatSync).mockImplementation((path, options) => {
      const old = realNodeFs.lstatSync(path, options);
      if (path === lock && replacementInode === undefined) {
        // Another process can reclaim the old lock after stat but before rmdir.
        renameSync(lock, parked);
        mkdirSync(lock);
        replacementInode = realNodeFs.lstatSync(lock, { bigint: true }).ino;
      }
      return old;
    });

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(replacementInode).toBeDefined();
    expect({ ...result, marker: await isBoardArchived(workspaceRoot, board.stateDir, board.boardId) }).toEqual({
      archived: [], skipped: [board.boardId], marker: { archived: false },
    });
    expect(realNodeFs.lstatSync(lock, { bigint: true }).ino).toBe(replacementInode);
    expect(rmdirSync).not.toHaveBeenCalled();
  });

  it('does not route an EEXIST cancellation reason into the stale probe', async () => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const controller = new AbortController();
    const lock = `${journalPath(board)}.lock`;
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    const original = realNodeFs.lstatSync(lock, { bigint: true });
    const originalLock = lockfile.lock.bind(lockfile);
    const acquire = vi.spyOn(lockfile, 'lock').mockImplementationOnce((path, options) => {
      const attempt = originalLock(path, options);
      controller.abort(Object.assign(new Error('cancelled with a system error'), { code: 'EEXIST' }));
      return attempt;
    });

    // Exclude the seed writer's normal inspection of its own lock.
    vi.mocked(lstatSync).mockClear();
    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, controller.signal);
    expect(acquire).toHaveBeenCalledOnce();
    expect(result).toEqual({ archived: [], skipped: [] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    expect(vi.mocked(lstatSync).mock.calls.some(([path]) => path === lock)).toBe(false);
    expect(rmdirSync).not.toHaveBeenCalled();
    expect(realNodeFs.lstatSync(lock, { bigint: true }).ino).toBe(original.ino);
  });

  it.each(['cleanup', 'manual archive'] as const)('reports a committed marker when the directory recheck fails after %s', async (mode) => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const boardDir = join(board.stateDir, board.boardId);
    const marker = join(boardDir, BOARD_ARCHIVE_FILE);
    let renamed = false;
    let injected = false;
    const diagnostic = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.mocked(renameFile).mockImplementation(async (from, to) => {
      await realFs.rename(from, to);
      if (to === marker) renamed = true;
    });
    vi.mocked(lstatFile).mockImplementation(async (path, options) => {
      if (path === boardDir && renamed && !injected) {
        injected = true;
        throw Object.assign(new Error('injected directory recheck failure after rename'), { code: 'EIO' });
      }
      return realFs.lstat(path, options);
    });

    const result = mode === 'cleanup'
      ? await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal)
      : await archiveBoard(workspaceRoot, board.stateDir, board.boardId, true);
    expect(injected).toBe(true);
    const archive = await isBoardArchived(workspaceRoot, board.stateDir, board.boardId);
    expect(archive).toMatchObject({ archived: true, archivedAt: expect.any(String) });
    expect(readdirSync(boardDir).sort()).toEqual([BOARD_ARCHIVE_FILE, 'journal.jsonl']);
    expect(result).toEqual(mode === 'cleanup'
      ? { archived: [board.boardId], skipped: [] }
      : { board_id: board.boardId, archived: true, archived_at: archive.archivedAt });
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(`Could not verify the board directory for ${board.boardId} after its archive marker was committed.\n`);
  });

  it.each(['transient', 'replacement'] as const)('handles %s release failure after marker commit', async (mode) => {
    const { workspaceRoot, board, open } = await completedBoardFixture();
    const lock = `${journalPath(board)}.lock`;
    const parked = join(workspaceRoot, 'released-lock');
    let injected = false;
    let replacementInode: bigint | undefined;
    const diagnostic = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.mocked(rmdirSync).mockImplementation((path, options) => {
      if (!injected && path === lock) {
        injected = true;
        if (mode === 'replacement') {
          renameSync(lock, parked);
          mkdirSync(lock);
          replacementInode = realNodeFs.lstatSync(lock, { bigint: true }).ino;
        }
        throw Object.assign(new Error('injected lock release error'), { code: 'EIO' });
      }
      return realNodeFs.rmdirSync(path, options);
    });

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(injected).toBe(true);
    expect(result).toEqual({ archived: [board.boardId], skipped: [] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toMatchObject({ archived: true });
    if (mode === 'replacement') {
      expect(realNodeFs.lstatSync(lock, { bigint: true }).ino).toBe(replacementInode);
      expect(diagnostic).toHaveBeenCalledWith(`Could not safely release the cleanup journal lock for board ${board.boardId}.\n`);
    } else {
      expect(existsSync(lock)).toBe(false);
      const writer = open();
      expect(await makeTask(writer, 'Writer after a recovered release')).toMatchObject({ status: 'pending' });
      await unarchiveBoardIfArchived(writer);
      expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    }
  });

  it.each(['missing', 'hard-linked'] as const)('does not archive or recreate a journal made %s during the probe', async (mode) => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const journal = journalPath(board);
    const linkedJournal = join(workspaceRoot, 'linked-journal.jsonl');
    const before = readFileSync(journal);
    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal, undefined, async () => {
      if (mode === 'missing') unlinkSync(journal);
      else linkSync(journal, linkedJournal);
      return false;
    });

    expect(result).toEqual({ archived: [], skipped: [board.boardId] });
    expect(await isBoardArchived(workspaceRoot, board.stateDir, board.boardId)).toEqual({ archived: false });
    expect(existsSync(`${journal}.lock`)).toBe(false);
    if (mode === 'missing') expect(existsSync(journal)).toBe(false);
    else expect(readFileSync(linkedJournal)).toEqual(before);
  });

  it('does not touch a replacement board lock installed during acquisition', async () => {
    const { workspaceRoot, board } = await completedBoardFixture();
    const boardDir = join(board.stateDir, board.boardId);
    const parked = join(workspaceRoot, 'parked-board');
    const journal = journalPath(board);
    const replacementLock = `${journal}.lock`;
    const stale = new Date(0);
    const originalLock = lockfile.lock.bind(lockfile);
    const acquire = vi.spyOn(lockfile, 'lock').mockImplementationOnce((path, options) => {
      renameSync(boardDir, parked);
      mkdirSync(boardDir);
      copyFileSync(join(parked, 'journal.jsonl'), journal);
      mkdirSync(replacementLock);
      utimesSync(replacementLock, stale, stale);
      return originalLock(path, options);
    });

    const result = await cleanupCompletedBoards(workspaceRoot, board.stateDir, new AbortController().signal);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ archived: [], skipped: [board.boardId] });
    expect(existsSync(replacementLock)).toBe(true);
    expect(existsSync(join(parked, BOARD_ARCHIVE_FILE))).toBe(false);
    expect(existsSync(join(boardDir, BOARD_ARCHIVE_FILE))).toBe(false);
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { TaskBoard } from '../src/task-board';
import type { TaskTransition } from '../src/types';

const boardId = 'snapshot';
const emptySnapshot = { board_id: boardId, tasks: [], plan: null, events: [], updated_at: null };
const taskInput = { subject: 'New task', description: 'Snapshot fixture' };
const at = (day: number) => `2026-05-0${day}T00:00:00.000Z`;

function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'agent-team-readonly-snapshot-'));
  const stateDir = join(workspaceRoot, '.agent-team');
  const boardDir = join(stateDir, boardId);
  const journalPath = join(boardDir, 'journal.jsonl');
  const boards: TaskBoard[] = [];
  onTestFinished(async () => {
    try {
      await Promise.all(boards.map((board) => board.close()));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
  const open = (now = () => new Date(at(1))) => {
    const board = new TaskBoard({ workspaceRoot, boardId, now });
    boards.push(board);
    return board;
  };
  const seedJournal = (content = '') => {
    mkdirSync(boardDir, { recursive: true });
    writeFileSync(journalPath, content, 'utf8');
  };
  return { workspaceRoot, stateDir, boardDir, journalPath, open, seedJournal };
}

describe('Batch 1 read-only board snapshots', () => {
  it.each([false, true])('does not materialize a missing board (state directory exists: %s)', async (hasStateDir) => {
    const { stateDir, boardDir, journalPath, open } = fixture();
    if (hasStateDir) mkdirSync(stateDir);
    const board = open();

    expect(await board.readSnapshot()).toStrictEqual(emptySnapshot);
    expect(existsSync(stateDir)).toBe(hasStateDir);
    expect(existsSync(boardDir)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);

    const created = await board.createTask(taskInput);
    expect(await board.readSnapshot()).toMatchObject({ tasks: [{ id: created.id }], updated_at: at(1) });
  });

  it('leaves an existing zero-byte journal unchanged and observes a later write', async () => {
    const { boardDir, journalPath, open, seedJournal } = fixture();
    seedJournal();
    const board = open();

    expect(await board.readSnapshot()).toStrictEqual(emptySnapshot);
    expect(readFileSync(journalPath, 'utf8')).toBe('');
    expect(readdirSync(boardDir)).toEqual(['journal.jsonl']);

    const created = await board.createTask(taskInput);
    const { tasks } = await board.listTasks();
    expect(tasks.map((task) => task.id)).toEqual([created.id]);
    expect(await board.readSnapshot()).toStrictEqual({
      ...emptySnapshot, tasks: tasks.map((task) => ({ ...task, updated_at: at(1) })), updated_at: at(1),
    });
  });

  it('replays tasks, plan and copied transitions and refreshes after a peer append', async () => {
    const { boardDir, journalPath, open } = fixture();
    let day = 1;
    const writer = open(() => new Date(at(day)));
    const draft = await writer.proposePlan({ tasks: [
      { key: 'first', subject: 'First', description: 'Plan fixture' },
      { key: 'second', subject: 'Second', description: 'Depends on first', blockedBy: ['first'] },
    ] });
    const reader = open();
    expect(await reader.readSnapshot()).toStrictEqual({ ...emptySnapshot, plan: draft, updated_at: at(1) });

    const plan = await writer.decidePlan({ decision: 'approve', expectedRevision: draft.revision, caller: 'lead', callerRole: 'lead' });
    day = 2;
    const claimed = await writer.updateTask({
      taskId: 'task-1', expectedRevision: 1, action: 'claim', caller: 'alice', callerRole: 'member',
    });
    const removed = await writer.createTask(taskInput);
    day = 3;
    await writer.updateTask({
      taskId: removed.id, expectedRevision: removed.revision, action: 'delete', caller: 'lead', callerRole: 'lead',
    });

    const before = readFileSync(journalPath, 'utf8');
    const { tasks } = await writer.listTasks();
    expect(tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    const expected = {
      board_id: boardId,
      tasks: tasks.map((task) => ({ ...task, updated_at: task.id === 'task-1' ? at(2) : at(1) })),
      plan,
      events: [{ type: 'claim', task_id: 'task-1', revision: claimed.revision, at: at(2), owner: 'alice' }],
      updated_at: at(2), // The later tombstone must not affect this timestamp.
    };
    const snapshot = await reader.readSnapshot();
    expect(snapshot).toStrictEqual(expected);
    expect(snapshot.events[0]).toBeDefined();
    snapshot.events[0]!.owner = 'mutated copy';
    expect(await reader.readSnapshot()).toStrictEqual(expected);
    expect(readFileSync(journalPath, 'utf8')).toBe(before);
    expect(readdirSync(boardDir)).toEqual(['journal.jsonl']);

    day = 4;
    const added = await writer.createTask(taskInput);
    const refreshed = await reader.readSnapshot();
    expect(refreshed.tasks.slice(0, -1)).toEqual(expected.tasks);
    expect(refreshed.tasks.at(-1)).toMatchObject({ id: added.id, updated_at: at(4) });
    expect(refreshed).toMatchObject({ plan, events: expected.events, updated_at: at(4) });
  });

  it('isolates journal read callbacks from the transition array and its events', async () => {
    const { open } = fixture();
    const board = open();
    const created = await board.createTask(taskInput);
    const claimed = await board.updateTask({
      taskId: created.id, expectedRevision: created.revision, action: 'claim', caller: 'alice', callerRole: 'member',
    });
    const before = await board.readSnapshot();
    expect(before.events).toStrictEqual([
      { task_id: created.id, type: 'claim', revision: claimed.revision, at: at(1), owner: 'alice' },
    ]);

    // Use the board's journal so both reads exercise the same in-memory projection.
    const journal = board['journal'];
    await journal.read(({ taskTransitions }) => {
      const mutable = taskTransitions as TaskTransition[];
      const event = mutable[0]!;
      event.owner = 'tampered';
      mutable.push({ ...event, type: 'release', revision: event.revision + 1, owner: null });
    });

    expect.soft(await journal.read(({ taskTransitions }) => taskTransitions)).toStrictEqual(before.events);
    expect(await board.readSnapshot()).toStrictEqual(before);
  });

  it('rejects a lock-only state without creating the journal', async () => {
    const { boardDir, journalPath, open } = fixture();
    mkdirSync(`${journalPath}.lock`, { recursive: true });

    await expect(open().readSnapshot()).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED', details: { phase: 'lock' },
    });
    expect(readdirSync(boardDir)).toEqual(['journal.jsonl.lock']);
  });

  it('reports journal corruption instead of returning an empty snapshot', async () => {
    const { journalPath, open, seedJournal } = fixture();
    seedJournal('not a journal event\n');

    await expect(open().readSnapshot()).rejects.toMatchObject({ code: 'TEAM_STATE_CORRUPT', details: { line: 1 } });
    expect(readFileSync(journalPath, 'utf8')).toBe('not a journal event\n');
  });

  it('rejects a symlink introduced after board construction', async () => {
    const { workspaceRoot, stateDir, open } = fixture();
    const board = open();
    const target = join(workspaceRoot, 'link-target');
    mkdirSync(target);
    symlinkSync(target, stateDir, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(board.readSnapshot()).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', details: { field: 'state_dir' } });
    expect(readdirSync(target)).toEqual([]);
  });

  it.each([false, true])('rejects a previously read journal disappearing (contains tasks: %s)', async (hasTask) => {
    const { journalPath, open, seedJournal } = fixture();
    seedJournal();
    if (hasTask) await open().createTask(taskInput);
    const reader = open();
    expect((await reader.readSnapshot()).tasks).toHaveLength(hasTask ? 1 : 0);
    rmSync(journalPath);

    await expect(reader.readSnapshot()).rejects.toMatchObject({
      code: 'TEAM_STATE_CORRUPT', details: { reason: 'journal file disappeared' },
    });
    expect(existsSync(journalPath)).toBe(false);
  });
});

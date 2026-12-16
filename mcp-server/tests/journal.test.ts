import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeJournalFs, TaskJournal } from '../src/journal';
import { TaskProjection } from '../src/projection';
import { TaskBoard } from '../src/task-board';
import { registerBoardTools } from '../src/tools/board-tools.js';
import type { ToolContext } from '../src/tools/context.js';
import { registerUiTools } from '../src/tools/ui-tools.js';
import { TeamError } from '../src/types';
import { scanWorkspaceBoards } from '../src/ui/board-recovery.js';
import type { JournalFs } from '../src/journal';
import type { CompactTaskView, TeamTask } from '../src/types';

type BoardOptions = ConstructorParameters<typeof TaskBoard>[0];

const NOW = '2026-12-08T00:00:00.000Z';
const UNTERMINATED_EVENT = '{"v":1,"type":"task"';
const tempRoots: string[] = [];
const openBoards: TaskBoard[] = [];

function makeWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'agent-team-journal-'));
  tempRoots.push(workspace);
  return workspace;
}

function openBoard(options: BoardOptions): TaskBoard {
  const board = new TaskBoard(options);
  openBoards.push(board);
  return board;
}

function createBoard(options: { boardId?: string; fs?: JournalFs } = {}): { board: TaskBoard; workspace: string } {
  const workspace = makeWorkspace();
  return { board: openBoard({ workspaceRoot: workspace, boardId: options.boardId, fs: options.fs }), workspace };
}

function journalFile(workspace: string, boardId = 'default', stateDir = '.agent-team'): string {
  return join(workspace, stateDir, boardId, 'journal.jsonl');
}

function readJournalText(workspace: string, boardId = 'default'): string {
  const file = journalFile(workspace, boardId);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8');
}

function readJournalLines(workspace: string, boardId = 'default'): string[] {
  return readJournalText(workspace, boardId)
    .split('\n')
    .filter((line) => line.length > 0);
}

let sequence = 0;

function makeTeamTask(overrides: Partial<TeamTask> = {}): TeamTask {
  sequence += 1;
  const task: TeamTask = {
    id: overrides.id ?? `task-${sequence}`,
    revision: overrides.revision ?? 1,
    subject: overrides.subject ?? 'subject',
    description: overrides.description ?? 'description',
    status: overrides.status ?? 'pending',
    ownerId: overrides.ownerId !== undefined ? overrides.ownerId : null,
    ownerName: overrides.ownerName !== undefined ? overrides.ownerName : null,
    blockedBy: overrides.blockedBy ?? [],
    writeScopes: overrides.writeScopes ?? [],
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
  };
  if (overrides.output !== undefined) task.output = overrides.output;
  return task;
}

function makeEvent(task: TeamTask): string {
  return JSON.stringify({ v: 1, type: 'task', at: new Date().toISOString(), task });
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
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('journal persistence and replay', () => {
  it('rejects an invalid trailing event before appending or publishing any of the batch', async () => {
    const { board, workspace } = createBoard();
    await board.createTask({ subject: 'existing', description: 'still readable' });
    const original = readJournalText(workspace);
    const journal = new TaskJournal({ workspaceRoot: workspace, boardId: 'default' });
    const next = makeTeamTask({ id: 'task-2' });
    const third = makeTeamTask({ id: 'task-3' });
    try {
      for (const invalid of [
        makeEvent({ ...third, reviewModel: ' spaced ' }),
        makeEvent({ ...third, artifact_paths: ['../unsafe'] }),
        makeEvent({ ...third, artifact_paths: ['dir/a', 'dir/a'] }),
        makeEvent({ ...third, artifact_paths: ['./not-canonical'] }),
        makeEvent(third).replace('{', '{\n'), // Valid JSON, but not a single JSONL event.
      ]) {
        await expect(journal.transact((tx) => {
          tx.append(makeEvent(next));
          tx.append(invalid);
        })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', details: { phase: 'precheck' } });
        expect(readJournalText(workspace)).toBe(original);
        expect(await journal.transact((tx) => tx.nextTaskId)).toBe(2);
      }
      await journal.transact((tx) => tx.append(makeEvent({ ...next, artifact_paths: ['result.md'] })));
    } finally {
      await journal.close();
    }
    const restarted = openBoard({ workspaceRoot: workspace });
    expect((await restarted.listTasks()).tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
    expect((await restarted.getTask({ taskId: next.id })).artifact_paths).toEqual(['result.md']);
  });

  it('rejects malformed review aliases before they reach the journal and preserves old tasks', async () => {
    const { board, workspace } = createBoard();
    const input = { subject: 'valid', description: 'never lost' };
    const first = await board.createTask(input);
    const original = readJournalText(workspace);
    for (const reviewModel of ['', ' ', ' model', 'model ', '\tmodel', 'mo\ndel', 'mo\u0000del', 'mo\u007fdel', 'x'.repeat(129)]) {
      await expect(board.createTask({ ...input, reviewModel })).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT', details: { field: 'review_model' },
      });
      expect(readJournalText(workspace)).toBe(original);
    }
    await board.close();
    const restarted = openBoard({ workspaceRoot: workspace });
    expect(await restarted.getTask({ taskId: first.id })).toEqual(first);
    expect((await restarted.createTask({ ...input, reviewModel: 'scope/model' })).id).toBe('task-2');
  });

  it('appends one complete task snapshot per line to the default journal path', async () => {
    const { board, workspace } = createBoard();
    const created = await board.createTask({ subject: 'parser', description: 'implement the parser' });

    const file = journalFile(workspace);
    expect(existsSync(file)).toBe(true);
    const lines = readJournalLines(workspace);
    expect(lines).toHaveLength(1);
    const raw = lines[0] ?? '';
    expect(raw.includes('\n')).toBe(false);
    const event = JSON.parse(raw) as { v: number; type: string; at: string; task: TeamTask };
    expect(event.v).toBe(1);
    expect(event.type).toBe('task');
    expect(event.at).toBeTypeOf('string');
    expect(event.task).toMatchObject({ id: created.id, revision: 1, status: 'pending' });
    expect(readJournalText(workspace).endsWith('\n')).toBe(true);
  });

  it('supports an overridden state directory inside the workspace', async () => {
    const workspace = makeWorkspace();
    const board = openBoard({ workspaceRoot: workspace, stateDir: 'meta' });
    await board.createTask({ subject: 'custom-state', description: 'details' });
    expect(existsSync(join(workspace, 'meta', 'default', 'journal.jsonl'))).toBe(true);
    expect(readJournalText(workspace)).toBe('');
  });

  it('keeps separate boards in separate journals', async () => {
    const workspace = makeWorkspace();
    const alpha = openBoard({ workspaceRoot: workspace, boardId: 'alpha' });
    const beta = openBoard({ workspaceRoot: workspace, boardId: 'beta' });

    const taskAlpha = await alpha.createTask({ subject: 'alpha', description: 'details' });
    const taskBeta = await beta.createTask({ subject: 'beta', description: 'details' });
    expect(taskAlpha.id).toBe('task-1');
    expect(taskBeta.id).toBe('task-1');
    expect(readJournalLines(workspace, 'alpha')).toHaveLength(1);
    expect(readJournalLines(workspace, 'beta')).toHaveLength(1);
    expect(existsSync(journalFile(workspace, 'default'))).toBe(false);
  });

  it('replays the journal for a new board instance and continues the id sequence', async () => {
    const workspace = makeWorkspace();
    const first = openBoard({ workspaceRoot: workspace });
    const created = await first.createTask({ subject: 'persisted', description: 'first' });
    const claimed = await first.updateTask({
      taskId: created.id,
      expectedRevision: created.revision,
      action: 'claim',
      caller: 'alice',
      callerRole: 'member',
    });
    expect('deleted' in claimed).toBe(false);
    await first.close();

    const reopened = openBoard({ workspaceRoot: workspace });
    const listed = await reopened.listTasks();
    expect(listed.total).toBe(1);
    expect(listed.tasks[0]).toMatchObject({ id: 'task-1', status: 'in_progress', owner: 'alice', revision: 2 });
    const next = await reopened.createTask({ subject: 'next', description: 'details' });
    expect(next.id).toBe('task-2');
    expect(readJournalLines(workspace)).toHaveLength(3);
  });

  it('incrementally replays entries appended by another board instance', async () => {
    const workspace = makeWorkspace();
    const reader = openBoard({ workspaceRoot: workspace });
    await reader.listTasks();
    const writer = openBoard({ workspaceRoot: workspace });

    const external = await writer.createTask({ subject: 'external', description: 'details' });
    const seen = await reader.listTasks();
    expect(seen.total).toBe(1);
    expect(seen.tasks[0]?.id).toBe(external.id);

    const next = await reader.createTask({ subject: 'next', description: 'details' });
    expect(next.id).toBe('task-2');
    expect(readJournalLines(workspace)).toHaveLength(2);
  });

  it('applies valid events appended externally', async () => {
    const { board, workspace } = createBoard();
    await board.createTask({ subject: 'seed', description: 'details' });
    const file = journalFile(workspace);

    const external = makeTeamTask({ id: 'task-2', subject: 'external', writeScopes: ['src/api'] });
    appendFileSync(file, `${makeEvent(external)}\n`);
    const listed = await board.listTasks();
    expect(listed.total).toBe(2);
    expect(listed.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);

    const updated = {
      ...external,
      revision: 2,
      status: 'in_progress' as const,
      ownerId: 'external-member',
      ownerName: 'External Member',
      writeScopes: [],
    };
    appendFileSync(file, `${makeEvent(updated)}\n`);
    const fetched = await board.getTask({ taskId: 'task-2' });
    expect(fetched).toMatchObject({ revision: 2, status: 'in_progress', owner: 'External Member' });

    const next = await board.createTask({ subject: 'next', description: 'details' });
    expect(next.id).toBe('task-3');
  });

  it('fails every operation when the journal contains an invalid line and never appends', async () => {
    const { board, workspace } = createBoard();
    await board.createTask({ subject: 'seed', description: 'details' });
    const file = journalFile(workspace);
    appendFileSync(file, 'this is not a jsonl event\n');
    const before = readJournalText(workspace);

    const listed = await captureTeamError(board.listTasks());
    expect(listed.code).toBe('TEAM_STATE_CORRUPT');
    expect(listed.details).toMatchObject({ line: 2 });
    expect(String(listed.details.path)).toContain('journal.jsonl');
    expect(String(listed.details.reason)).toContain('JSON');

    const fetched = await captureTeamError(board.getTask({ taskId: 'task-1' }));
    expect(fetched.code).toBe('TEAM_STATE_CORRUPT');
    const created = await captureTeamError(board.createTask({ subject: 'next', description: 'details' }));
    expect(created.code).toBe('TEAM_STATE_CORRUPT');
    const updated = await captureTeamError(
      board.updateTask({
        taskId: 'task-1',
        expectedRevision: 1,
        action: 'claim',
        caller: 'alice',
        callerRole: 'member',
      }),
    );
    expect(updated.code).toBe('TEAM_STATE_CORRUPT');

    expect(readJournalText(workspace)).toBe(before);
  });

  it('treats a syntactically valid but malformed event as corruption', async () => {
    const { board, workspace } = createBoard();
    await board.createTask({ subject: 'seed', description: 'details' });
    appendFileSync(journalFile(workspace), `${JSON.stringify({ v: 1, type: 'task', at: NOW, task: { id: 'task-9' } })}\n`);
    const error = await captureTeamError(board.listTasks());
    expect(error.code).toBe('TEAM_STATE_CORRUPT');
    expect(error.details).toMatchObject({ line: 2 });
  });

  it('reports corruption when a malformed line sits between valid events', async () => {
    const { board, workspace } = createBoard();
    await board.createTask({ subject: 'seed', description: 'details' });
    const file = journalFile(workspace);
    appendFileSync(file, 'garbage between events\n');
    appendFileSync(file, `${makeEvent(makeTeamTask({ id: 'task-2' }))}\n`);
    const before = readJournalText(workspace);
    const error = await captureTeamError(board.listTasks());
    expect(error.code).toBe('TEAM_STATE_CORRUPT');
    expect(error.details).toMatchObject({ line: 2 });
    expect(readJournalText(workspace)).toBe(before);
  });

  it('fails closed on an unterminated final line and never rewrites the journal', async () => {
    const { board, workspace } = createBoard();
    const seed = await board.createTask({ subject: 'seed', description: 'details' });
    const file = journalFile(workspace);
    appendFileSync(file, UNTERMINATED_EVENT);
    const before = readFileSync(file);

    const listed = await captureTeamError(board.listTasks());
    expect(listed.code).toBe('TEAM_STATE_CORRUPT');
    expect(readFileSync(file)).toEqual(before);

    const created = await captureTeamError(board.createTask({ subject: 'next', description: 'details' }));
    expect(created.code).toBe('TEAM_STATE_CORRUPT');
    expect(readFileSync(file)).toEqual(before);

    const repaired = before.subarray(0, before.length - UNTERMINATED_EVENT.length);
    writeFileSync(file, repaired);
    const reopened = openBoard({ workspaceRoot: workspace });
    const recovered = await reopened.listTasks();
    expect(recovered.total).toBe(1);
    expect(recovered.tasks[0]?.id).toBe(seed.id);
  });

  it('reports unconfirmed persistence when fsync fails on create but the appended bytes are re-read', async () => {
    const workspace = makeWorkspace();
    const failingFs: JournalFs = {
      ...createNodeJournalFs(),
      fsync: () => {
        throw new Error('injected fsync failure');
      },
    };
    const fragile = openBoard({ workspaceRoot: workspace, fs: failingFs });
    const error = await captureTeamError(fragile.createTask({ subject: 'durable', description: 'details' }));
    expect(error.code).toBe('TEAM_TASK_PERSISTENCE_UNCONFIRMED');
    expect(error.details).toMatchObject({ task_id: 'task-1', revision: 1, applied: true });
    expect(readJournalLines(workspace)).toHaveLength(1);

    const reopened = openBoard({ workspaceRoot: workspace });
    const fetched = await reopened.getTask({ taskId: 'task-1' });
    expect(fetched).toMatchObject({ id: 'task-1', revision: 1, status: 'pending' });
  });

  it('reports unconfirmed persistence when fsync fails on update but the append is visible to a new board', async () => {
    const workspace = makeWorkspace();
    const seed = openBoard({ workspaceRoot: workspace });
    const created = await seed.createTask({ subject: 'durable', description: 'details' });
    const failingFs: JournalFs = {
      ...createNodeJournalFs(),
      fsync: () => {
        throw new Error('injected fsync failure');
      },
    };
    const fragile = openBoard({ workspaceRoot: workspace, fs: failingFs });
    const error = await captureTeamError(
      fragile.updateTask({
        taskId: created.id,
        expectedRevision: created.revision,
        action: 'claim',
        caller: 'alice',
        callerRole: 'member',
      }),
    );
    expect(error.code).toBe('TEAM_TASK_PERSISTENCE_UNCONFIRMED');
    expect(error.details).toMatchObject({ task_id: created.id, revision: 2, applied: true });
    expect(readJournalLines(workspace)).toHaveLength(2);

    const reopened = openBoard({ workspaceRoot: workspace });
    const fetched = await reopened.getTask({ taskId: created.id });
    expect(fetched).toMatchObject({ id: created.id, revision: 2, status: 'in_progress', owner: 'alice' });
  });
  it('rejects a symlinked state directory instead of following it', async () => {
    const workspace = makeWorkspace();
    const board = openBoard({ workspaceRoot: workspace });
    const created = await board.createTask({ subject: 'seed', description: 'details' });

    const stateDir = join(workspace, '.agent-team');
    const realStateDir = join(workspace, 'real-state');
    renameSync(stateDir, realStateDir);
    try {
      symlinkSync(realStateDir, stateDir, 'junction');
    } catch (error) {
      // Some platforms refuse to create links without elevation; nothing to assert there.
      const code = (error as { code?: string }).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'EINVAL') return;
      throw error;
    }

    let constructorError: unknown;
    try {
      new TaskBoard({ workspaceRoot: workspace });
    } catch (error) {
      constructorError = error;
    }
    expect(constructorError).toBeInstanceOf(TeamError);
    expect((constructorError as TeamError).code).toBe('TEAM_INVALID_ARGUMENT');
    expect((constructorError as TeamError).details).toMatchObject({ field: 'state_dir' });

    // The already-open board re-checks every path on each transaction.
    const live = await captureTeamError(board.getTask({ taskId: created.id }));
    expect(live.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(live.details).toMatchObject({ field: 'state_dir' });
  });

  it('rejects a symlinked journal file instead of following it', async () => {
    const workspace = makeWorkspace();
    const board = openBoard({ workspaceRoot: workspace });
    const created = await board.createTask({ subject: 'seed', description: 'details' });

    const file = journalFile(workspace);
    const realFile = join(workspace, 'real-journal.jsonl');
    renameSync(file, realFile);
    try {
      symlinkSync(realFile, file, 'file');
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'EINVAL') return;
      throw error;
    }

    const live = await captureTeamError(board.getTask({ taskId: created.id }));
    expect(live.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(live.details).toMatchObject({ field: 'state_dir' });
    expect(readFileSync(realFile, 'utf8')).toBe(readJournalText(workspace));
  });
});

describe('concurrency', () => {
  it('serializes twenty parallel creates from one board instance', async () => {
    const { board, workspace } = createBoard();
    const created: CompactTaskView[] = await Promise.all(
      Array.from({ length: 20 }, (_, index) => board.createTask({ subject: `parallel-${index}`, description: 'details' })),
    );
    expect(created.map((task) => task.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `task-${index + 1}`),
    );
    const lines = readJournalLines(workspace);
    expect(lines).toHaveLength(20);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(existsSync(`${journalFile(workspace)}.lock`)).toBe(false);
  });

  it('serializes creates and claim races across two board instances on one directory', async () => {
    const workspace = makeWorkspace();
    const first = openBoard({ workspaceRoot: workspace });
    const second = openBoard({ workspaceRoot: workspace });

    const creations: Array<Promise<CompactTaskView>> = [];
    for (let index = 0; index < 6; index += 1) {
      const board = index % 2 === 0 ? first : second;
      creations.push(board.createTask({ subject: `cross-${index}`, description: 'details' }));
    }
    const created = await Promise.all(creations);
    expect(created.map((task) => task.id).sort()).toEqual([
      'task-1',
      'task-2',
      'task-3',
      'task-4',
      'task-5',
      'task-6',
    ]);
    expect(readJournalLines(workspace)).toHaveLength(6);

    const claimed = await Promise.allSettled([
      first.updateTask({ taskId: 'task-1', expectedRevision: 1, action: 'claim', caller: 'alice', callerRole: 'member' }),
      second.updateTask({ taskId: 'task-1', expectedRevision: 1, action: 'claim', caller: 'bob', callerRole: 'member' }),
    ]);
    const fulfilled = claimed.filter((result) => result.status === 'fulfilled');
    const rejected = claimed.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0];
    if (!rejection) throw new Error('expected one stale claim');
    expect(rejection.reason).toBeInstanceOf(TeamError);
    if (rejection.reason instanceof TeamError) {
      expect(rejection.reason.code).toBe('TEAM_TASK_STALE_REVISION');
    }
    expect(readJournalLines(workspace)).toHaveLength(7);
    expect(existsSync(`${journalFile(workspace)}.lock`)).toBe(false);
  });
});

const READ_PLAN_TASK = { key: 'seed', subject: 'Synthetic seed', description: 'Replay this plan task' };
const readCases = [
  {
    tool: 'team_plan_get',
    empty: { plan: null },
    persisted: {
      plan: {
        status: 'approved', revision: 2,
        tasks: [{ ...READ_PLAN_TASK, task_id: 'task-1' }],
      },
    },
  },
  {
    tool: 'team_task_list',
    empty: { tasks: [], total: 0, next_cursor: null },
    persisted: {
      tasks: [{ id: 'task-1', revision: 1, status: 'pending', subject: READ_PLAN_TASK.subject }],
      total: 1, next_cursor: null,
    },
  },
] as const;

function bindMcpRead(board: TaskBoard, tool: (typeof readCases)[number]['tool']) {
  // Use the same dispatchers as the stdio MCP entry point, bound only to a throwaway board.
  const boardFor: ToolContext['boardFor'] = async () => board;
  const { dispatchTaskTool, dispatchPlanTool } = registerBoardTools({ boardFor } as ToolContext);
  const dispatch = tool === 'team_plan_get' ? dispatchPlanTool : dispatchTaskTool;
  return () => dispatch(tool, { workspace_root: board.workspaceRoot }, new AbortController().signal);
}

function seedJournalFile(workspace: string, contents = ''): string {
  const file = journalFile(workspace);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

describe.each(readCases)('MCP $tool journal reads', ({ tool, empty, persisted }) => {
  it('returns an empty result without creating .agent-team or journal.jsonl', async () => {
    const { board, workspace } = createBoard();
    const read = bindMcpRead(board, tool);
    expect(readdirSync(workspace)).toEqual([]);

    // A dispatch failure is distinct from the filesystem side effect that reproduces OBS-09.
    expect(await read()).toEqual(empty);
    expect({ entries: readdirSync(workspace), journalExists: existsSync(journalFile(workspace)) }).toEqual({
      entries: [], journalExists: false,
    });

    // The cached board must still accept its own first write after a truly absent read.
    await board.proposePlan({ tasks: [READ_PLAN_TASK] }, true);
    expect(await read()).toMatchObject(persisted);
  });

  it('reads an existing zero-byte journal without changing it', async () => {
    const workspace = makeWorkspace();
    const file = seedJournalFile(workspace);
    const board = openBoard({ workspaceRoot: workspace });

    expect(await bindMcpRead(board, tool)()).toEqual(empty);
    expect(readFileSync(file, 'utf8')).toBe('');
    expect(readdirSync(dirname(file))).toEqual(['journal.jsonl']);
  });

  it('replays an existing valid journal without appending', async () => {
    const { board: writer, workspace } = createBoard();
    await writer.proposePlan({ tasks: [READ_PLAN_TASK] }, true);
    const before = readFileSync(journalFile(workspace));
    const reader = openBoard({ workspaceRoot: workspace });

    expect(await bindMcpRead(reader, tool)()).toMatchObject(persisted);
    expect(readFileSync(journalFile(workspace))).toEqual(before);
  });

  it('reports a corrupt journal instead of an empty result', async () => {
    const workspace = makeWorkspace();
    const malformed = 'not a journal event\n';
    const file = seedJournalFile(workspace, malformed);
    const board = openBoard({ workspaceRoot: workspace });

    await expect(bindMcpRead(board, tool)()).rejects.toMatchObject({
      code: 'TEAM_STATE_CORRUPT', details: { line: 1 },
    });
    expect(readFileSync(file, 'utf8')).toBe(malformed);
  });

  it('does not collapse a journal inspection denial into absence', async () => {
    const workspace = realpathSync(makeWorkspace());
    const denied = seedJournalFile(workspace);
    const nodeFs = createNodeJournalFs();
    const fs: JournalFs = {
      ...nodeFs,
      // Mirror exists() collapsing EACCES into false, without touching host permissions.
      exists: (target) => target !== denied && nodeFs.exists(target),
      lstat: (target) => {
        if (target === denied) throw Object.assign(new Error('injected access denial'), { code: 'EACCES' });
        return nodeFs.lstat!(target);
      },
    };
    const board = openBoard({ workspaceRoot: workspace, fs });

    await expect(bindMcpRead(board, tool)()).rejects.toMatchObject({ code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' });
    expect(readFileSync(denied, 'utf8')).toBe('');
  });

  it('rejects a state directory link introduced after the board opens', async () => {
    const { board, workspace } = createBoard();
    const target = join(workspace, 'link-target');
    mkdirSync(target);
    symlinkSync(target, join(workspace, '.agent-team'), process.platform === 'win32' ? 'junction' : 'dir');

    await expect(bindMcpRead(board, tool)()).rejects.toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', details: { field: 'state_dir' },
    });
    expect(readdirSync(target)).toEqual([]);
  });

  it('does not report an empty board past an existing journal lock', async () => {
    const { board, workspace } = createBoard();
    const file = journalFile(workspace);
    mkdirSync(`${file}.lock`, { recursive: true });
    expect(existsSync(file)).toBe(false);

    const error = await captureTeamError(bindMcpRead(board, tool)());
    expect(['TEAM_TASK_PERSISTENCE_UNCONFIRMED', 'TEAM_STATE_CORRUPT']).toContain(error.code);
  });

  it('rejects the disappearance of a previously read zero-byte journal', async () => {
    const workspace = makeWorkspace();
    const file = seedJournalFile(workspace);
    const read = bindMcpRead(openBoard({ workspaceRoot: workspace }), tool);
    expect(await read()).toEqual(empty);
    renameSync(file, join(workspace, 'moved-journal.jsonl'));

    await expect(read()).rejects.toMatchObject({
      code: 'TEAM_STATE_CORRUPT', details: { reason: 'journal file disappeared' },
    });
    expect(existsSync(file)).toBe(false);
  });

  it('observes a complete first write when another board instance races the read', async () => {
    const { board: reader, workspace } = createBoard();
    const writer = openBoard({ workspaceRoot: workspace });
    const read = bindMcpRead(reader, tool);
    expect(readdirSync(workspace)).toEqual([]);

    const [during] = await Promise.all([read(), writer.proposePlan({ tasks: [READ_PLAN_TASK] }, true)]);
    const after = await read();
    expect(after).toMatchObject(persisted);
    expect([empty, after]).toContainEqual(during);
    expect(await bindMcpRead(openBoard({ workspaceRoot: workspace }), tool)()).toEqual(after);
    expect(readJournalLines(workspace)).toHaveLength(2);
    expect(existsSync(`${journalFile(workspace)}.lock`)).toBe(false);
  });
});

function openThroughUiTool(board: TaskBoard, uiHost: boolean) {
  const context = {
    server: { getClientCapabilities: () => uiHost ? { extensions: { 'io.modelcontextprotocol/ui': {} } } : {} },
    boardFor: async () => board,
    assertActive: (signal: AbortSignal) => signal.throwIfAborted(),
    providerEnv: {},
  };
  return registerUiTools(context as unknown as ToolContext).dispatchUiTool('team_ui_open', {
    workspace_root: board.workspaceRoot, board_id: board.boardId,
  }, new AbortController().signal);
}

function stubUiHome() {
  const home = makeWorkspace();
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(key, home);
}

describe.each([
  { client: 'without UI extension', uiHost: false },
  { client: 'with UI extension', uiHost: true },
])('MCP team_ui_open $client', ({ uiHost }) => {
  beforeEach(stubUiHome);
  afterEach(() => { vi.unstubAllEnvs(); });

  it('reports journal preparation denial once instead of returning a successful empty board', async () => {
    const mkdirp = vi.fn(() => {
      throw Object.assign(new Error('synthetic journal mkdirp denial'), { code: 'EACCES' });
    });
    const { board, workspace } = createBoard({ fs: { ...createNodeJournalFs(), mkdirp } });

    expect(await board.listTasks()).toEqual({ tasks: [], total: 0, next_cursor: null });
    expect(await board.getPlan()).toBeNull();
    expect(mkdirp).not.toHaveBeenCalled();
    expect(readdirSync(workspace)).toEqual([]);

    await expect(openThroughUiTool(board, uiHost)).rejects.toMatchObject({
      name: 'TeamError', code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED', details: { phase: 'prepare' },
    });
    expect(mkdirp).toHaveBeenCalledTimes(1);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it('opens and makes an empty board discoverable when preparation is allowed', async () => {
    const { board, workspace } = createBoard();
    expect(readdirSync(workspace)).toEqual([]);

    const result = await openThroughUiTool(board, uiHost);
    expect(result.isError).not.toBe(true);
    if (uiHost) {
      expect(result.structuredContent).toEqual({ board_id: board.boardId });
      expect(result._meta?.view_token).toEqual(expect.any(String));
    } else {
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('expected a text snapshot');
      expect(JSON.parse(content.text)).toMatchObject({ board_id: board.boardId, tasks: [], task_count: 0 });
    }
    expect(readFileSync(journalFile(workspace), 'utf8')).toBe('');
    expect(await scanWorkspaceBoards(board.workspaceRoot, board.stateDir, new AbortController().signal)).toMatchObject([
      { workspace_root: board.workspaceRoot, board_id: board.boardId, task_count: 0 },
    ]);
  });
});

describe('MCP team_ui_open legacy snapshot compatibility', () => {
  beforeEach(stubUiHome);
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['absent', 'unsupported'] as const)('uses the paged list when readSnapshot is %s', async (mode) => {
    const { board } = createBoard();
    const task = await board.createTask({ subject: 'Legacy board task', description: 'Synthetic paged data' });
    const listTasks = vi.fn(board.listTasks.bind(board));
    const legacy = {
      workspaceRoot: board.workspaceRoot, stateDir: board.stateDir, boardId: board.boardId, listTasks,
      ...(mode === 'absent' ? {} : {
        readSnapshot: async () => {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Full snapshots are not supported by this adapter.', { field: 'snapshot' });
        },
      }),
    };

    const result = await openThroughUiTool(legacy as unknown as TaskBoard, false);
    expect(result.isError).not.toBe(true);
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('expected a text snapshot');
    expect(JSON.parse(content.text)).toMatchObject({
      board_id: board.boardId, tasks: [{ id: task.id, subject: task.subject }], task_count: 1,
    });
    expect(listTasks).toHaveBeenCalledTimes(1);
  });
});

describe('task projection', () => {
  it('applies valid lines and records corruption without applying the corrupt line', () => {
    const projection = new TaskProjection('default');
    const pending = makeTeamTask({ id: 'task-1', status: 'pending' });
    projection.applyLine(makeEvent(pending));
    expect(projection.tasks.get('task-1')?.status).toBe('pending');
    expect(projection.nextTaskNumber).toBe(2);
    expect(projection.linesApplied).toBe(1);
    expect(projection.corruption).toBeNull();

    const completed = { ...pending, revision: 2, status: 'completed' as const, ownerId: 'alice', ownerName: 'Alice', output: 'done' };
    projection.applyLine(makeEvent(completed));
    expect(projection.tasks.get('task-1')).toMatchObject({ status: 'completed', revision: 2 });
    expect(projection.linesApplied).toBe(2);
    expect(projection.nextTaskNumber).toBe(2);

    expect(() => projection.applyLine('not a valid event')).toThrow(TeamError);
    expect(projection.corruption).toMatchObject({ line: 3 });
    expect(projection.corruption?.reason).toBeTypeOf('string');
    expect(projection.linesApplied).toBe(2);

    expect(() => projection.applyLine(makeEvent(makeTeamTask({ id: 'task-2' })))).toThrow(TeamError);
  });
});

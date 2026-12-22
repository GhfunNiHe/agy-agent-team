import { execFile, execFileSync, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { TaskJournal } from '../src/journal.js';
import { TaskBoard } from '../src/task-board.js';
import { createToolContext } from '../src/tools/context.js';
import type { TeamTask } from '../src/types.js';
import { getScopedTaskDiff } from '../src/ui/task-diff.js';
import { checkWorktreeMergeConflicts, type WorktreeTaskBinding } from '../src/worktree-merge.js';

type GitProbe = 'repository' | 'status' | 'head' | 'stat' | 'patch' | 'history' | 'merge-tree' | 'net' | 'worktree';
type GitCall = { probe: GitProbe; args: string[]; options: ExecFileOptionsWithStringEncoding; started: number; finished?: number };
type GitFault = 'failed' | 'aborted' | 'timeout';

const gitTrace = vi.hoisted(() => ({
  calls: [] as GitCall[],
  faults: {} as Partial<Record<GitProbe, GitFault>>,
  tick: 0,
}));

function identifyGitProbe(args: string[]): GitProbe {
  if (args.includes('--is-inside-work-tree')) return 'repository';
  if (args.includes('rev-parse')) return 'head';
  if (args.includes('status')) return 'status';
  if (args.includes('--stat')) return 'stat';
  if (args.includes('--patch')) return 'patch';
  if (args.includes('merge-tree')) return 'merge-tree';
  if (args.includes('--name-only')) return args.some(arg => arg.includes('...')) ? 'history' : 'net';
  return 'worktree';
}

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    execFile: (file: string, args: string[], options: ExecFileOptionsWithStringEncoding,
      callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
      if (file !== 'git') return original.execFile(file, args, options, callback);
      const call: GitCall = { probe: identifyGitProbe(args), args, options, started: ++gitTrace.tick };
      gitTrace.calls.push(call);
      const complete = (error: ExecFileException | null, stdout: string, stderr: string) => {
        call.finished = ++gitTrace.tick;
        callback(error, stdout, stderr);
      };
      const fault = gitTrace.faults[call.probe];
      if (fault !== undefined) {
        const error = Object.assign(new Error('injected Git failure'), fault === 'aborted'
          ? { name: 'AbortError' }
          : fault === 'timeout' ? { killed: true } : { code: 128 });
        queueMicrotask(() => complete(error, '', ''));
        return;
      }
      return original.execFile(file, args, options, complete);
    },
  };
});

const recovery = vi.hoisted(() => ({
  load: vi.fn(), review: vi.fn(async (_board: TaskBoard, _mode: string) => {}),
  interrupted: vi.fn(async (_board: TaskBoard) => {}),
}));
vi.mock('../src/external/runtime.js', () => {
  recovery.load();
  return { ExternalRuntime: class {
    recoverReviewTasks = recovery.review;
    recoverInterruptedTasks = recovery.interrupted;
  } };
});

afterEach(() => {
  gitTrace.calls.length = 0;
  gitTrace.faults = {};
  gitTrace.tick = 0;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function workspace(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-batch5-git-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', '-c', 'color.ui=false', ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  } });
}

function init(root: string, commit = true) {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'src.txt'), 'baseline\n');
  writeFileSync(join(root, 'other.txt'), 'other baseline\n');
  git(root, 'add', '--', 'src.txt', 'other.txt');
  if (commit) git(root, 'commit', '-qm', 'base');
}

async function taskDiffFixture(root: string) {
  const board = new TaskBoard({ workspaceRoot: root, boardId: 'batch5-diff', stateDir: '.agent-team' });
  onTestFinished(() => board.close());
  const task = await board.createTask({ subject: 'Review the diff', description: 'Fixture', writeScopes: ['src.txt', 'other.txt'] });
  return {
    board, taskId: task.id,
    common: { task_id: task.id, revision: task.revision, scoped: true, worktree: false, truncated: false },
  };
}

function assertRound(calls: GitCall[], names: GitProbe[]) {
  expect(calls.map(call => call.probe)).toEqual(names);
  expect(Math.max(...calls.map(call => call.started))).toBeLessThan(Math.min(...calls.map(call => call.finished!)));
}

function replaySerially(call: GitCall): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', call.args, call.options, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
  });
}

describe('Batch 5 scoped task diff', () => {
  it('matches a serial replay of five real Git probes and overlaps them in two rounds', async () => {
    const root = workspace();
    init(root);
    const { board, taskId, common } = await taskDiffFixture(root);
    writeFileSync(join(root, 'src.txt'), 'staged-only\n');
    git(root, 'add', '--', 'src.txt');
    writeFileSync(join(root, 'src.txt'), 'final version\n');
    writeFileSync(join(root, 'other.txt'), 'other edit\n');

    const parallel: number[] = [];
    const serial: number[] = [];
    for (let sample = 0; sample < 3; sample++) {
      gitTrace.calls.length = 0;
      const start = performance.now();
      const summary = await getScopedTaskDiff(board, { taskId });
      parallel.push(performance.now() - start);
      const calls = gitTrace.calls.slice();
      expect(calls).toHaveLength(5);
      assertRound(calls.slice(0, 3), ['repository', 'status', 'head']);
      assertRound(calls.slice(3), ['stat', 'patch']);
      expect(calls[3]!.started).toBeGreaterThan(Math.max(...calls.slice(0, 3).map(call => call.finished!)));

      const serialStart = performance.now();
      const output: Partial<Record<GitProbe, string>> = {};
      for (const call of calls) output[call.probe] = await replaySerially(call);
      serial.push(performance.now() - serialStart);
      expect(output.repository?.trim()).toBe('true');
      expect(output.status?.trimEnd().split(/\r?\n/u)).toEqual([' M other.txt', 'MM src.txt']);
      expect(summary).toEqual({ ...common, available: true,
        files: [{ path: 'other.txt', status: 'M' }, { path: 'src.txt', status: 'MM' }],
        stat: output.stat?.replace(/\r\n/gu, '\n').trimEnd(), patch: output.patch?.replace(/\r\n/gu, '\n').trimEnd(),
      });
      expect(summary.patch).toContain('+final version');
      expect(summary.patch).not.toContain('staged-only');
    }
    const median = (values: number[]) => values.sort((a, b) => a - b)[1]!.toFixed(1);
    // Structural scheduling assertions above, not machine-dependent latency, are the regression gate.
    console.info(`[batch5-git] real Git n=3, parallel median ${median(parallel)}ms; serial replay median ${median(serial)}ms`);

    const fileSpec = ['--', ':(literal)src.txt', ':(exclude,literal)src.txt/'];
    const diff = (mode: string) => git(root, 'diff', 'HEAD', mode, '--no-ext-diff', '--no-textconv', ...fileSpec)
      .replace(/\r\n/gu, '\n').trimEnd();
    expect(await getScopedTaskDiff(board, { taskId, file_path: 'src.txt' })).toEqual({
      ...common, available: true, file_path: 'src.txt', files: [{ path: 'src.txt', status: 'MM' }],
      stat: diff('--stat'), patch: diff('--patch'),
    });
  }, 20_000);

  it('keeps cached-before-unstaged output on unborn HEAD', async () => {
    const root = workspace();
    init(root, false);
    const { board, taskId, common } = await taskDiffFixture(root);
    writeFileSync(join(root, 'src.txt'), 'working-tree edit\n');
    const diff = (mode: string) => [['--cached'], []].map(base => git(root, '--literal-pathspecs',
      'diff', ...base, mode, '--no-ext-diff', '--no-textconv', '--', 'src.txt', 'other.txt')).join('')
      .replace(/\r\n/gu, '\n').trimEnd();
    const summary = await getScopedTaskDiff(board, { taskId });
    expect(summary).toEqual({ ...common, available: true,
      files: [{ path: 'other.txt', status: 'A' }, { path: 'src.txt', status: 'AM' }],
      stat: diff('--stat'), patch: diff('--patch'),
    });
    assertRound(gitTrace.calls.slice(3), ['stat', 'stat', 'patch', 'patch']);
  });

  it('reports a non-repository before its failing sibling probes and launches no Git for a pre-aborted signal', async () => {
    const { board, taskId, common } = await taskDiffFixture(workspace());
    const empty = { ...common, available: false, files: [], stat: '', patch: '' };
    expect(await getScopedTaskDiff(board, { taskId })).toEqual({ ...empty,
      message: '当前工作区不是 Git 仓库', message_i18n: { key: 'backend.taskDiff.notRepository' },
    });
    assertRound(gitTrace.calls, ['repository', 'status', 'head']);
    gitTrace.calls.length = 0;
    expect(await getScopedTaskDiff(board, { taskId, signal: AbortSignal.abort() })).toEqual({ ...empty,
      message: '请求已取消，未读取 Git 差异', message_i18n: { key: 'backend.taskDiff.aborted' },
    });
    expect(gitTrace.calls).toEqual([]);
  });

  it('preserves precedence when sibling Git probes fail or abort', async () => {
    const root = workspace();
    init(root);
    const { board, taskId } = await taskDiffFixture(root);
    writeFileSync(join(root, 'src.txt'), 'edit\n');
    const cases: [Partial<Record<GitProbe, GitFault>>, string, GitProbe[]][] = [
      [{ repository: 'failed', status: 'aborted' }, 'notRepository', []],
      [{ status: 'failed', head: 'aborted' }, 'failed', []],
      [{ status: 'aborted', head: 'failed' }, 'aborted', []],
      [{ head: 'failed' }, 'failed', []],
      [{ stat: 'aborted', patch: 'failed' }, 'aborted', ['stat', 'patch']],
      [{ stat: 'failed', patch: 'aborted' }, 'partial', ['stat', 'patch']],
      [{ patch: 'aborted' }, 'aborted', ['stat', 'patch']],
    ];
    for (const [faults, key, nextRound] of cases) {
      gitTrace.calls.length = 0;
      gitTrace.faults = faults;
      const result = await getScopedTaskDiff(board, { taskId });
      expect(gitTrace.calls.map(call => call.probe), JSON.stringify(faults)).toEqual(['repository', 'status', 'head', ...nextRound]);
      expect(result, JSON.stringify(faults)).toMatchObject({ message_i18n: { key: `backend.taskDiff.${key}` }, patch: '' });
      if (key === 'partial') {
        expect(result).toMatchObject({ available: true, partial: true, stat: '', files: [{ path: 'src.txt', status: 'M' }] });
        expect(await getScopedTaskDiff(board, { taskId, file_path: 'src.txt' })).toMatchObject({
          available: false, files: [], stat: '', patch: '', message_i18n: { key: 'backend.taskDiff.singleFileFailed' },
        });
      } else {
        expect(result).toMatchObject({ available: false, stat: '', files: [] });
      }
    }
  }, 20_000);
});

describe('Batch 5 linked-worktree conflict preflight', () => {
  function fixture() {
    const workspaceRoot = workspace();
    const worktreePath = join(workspace(), 'worktree');
    init(workspaceRoot);
    git(workspaceRoot, 'worktree', 'add', '-q', '--detach', worktreePath, 'HEAD');
    const task: WorktreeTaskBinding = {
      workspaceRoot, stateDir: join(workspaceRoot, '.agent-team'), boardId: 'batch5-merge', taskId: 'task-1',
      taskRevision: 2, owner: 'ext:fixture', memberId: 'ext:fixture', leaseCreatedAt: 1,
    };
    return { paths: { workspaceRoot, worktreePath }, task };
  }

  it.each([false, true])('skips history and merge-tree on a shared HEAD (dirty=%s), preserving task refusal', async dirty => {
    const { paths, task } = fixture();
    if (dirty) writeFileSync(join(paths.worktreePath, 'src.txt'), 'dirty worktree\n');
    const base = { ok: true, available: true, can_merge: false, worktree_dirty: dirty,
      historical_changed_files: dirty ? ['src.txt'] : [], changed_files: [], committed_changed_files: [],
    };
    for (const binding of [{}, { task, writeScopes: ['src.txt'] }, { task, writeScopes: [] }]) {
      gitTrace.calls.length = 0;
      const result = await checkWorktreeMergeConflicts({ ...paths, ...binding });
      const key = binding.writeScopes?.length === 0 ? 'taskUnscoped' : dirty ? 'uncommittedSameHead' : 'noNewCommits';
      expect(result).toMatchObject({ ...base, message_i18n: { key: `backend.worktree.${key}` } });
      expect(result.worktree_head).toBe(result.main_head);
      expect(result).not.toHaveProperty('confirmation_id');
      expect(gitTrace.calls.map(call => call.probe)).toEqual(['worktree', 'head', 'head', 'status', 'status']);
    }
  }, 20_000);

  it('overlaps historical diff and merge-tree only when needed, preserving conflict and scope results', async () => {
    const { paths, task } = fixture();
    writeFileSync(join(paths.worktreePath, 'src.txt'), 'member commit\n');
    git(paths.worktreePath, 'commit', '-qam', 'member commit');
    const check = async (writeScopes: string[]) => {
      gitTrace.calls.length = 0;
      return checkWorktreeMergeConflicts({ ...paths, task, writeScopes });
    };
    const clean = await check(['src.txt']);
    expect(clean).toMatchObject({ ok: true, can_merge: true, has_conflicts: false,
      conflict_files: [], changed_files: ['src.txt'], committed_changed_files: ['src.txt'], historical_changed_files: ['src.txt'],
      message_i18n: { key: 'backend.worktree.preflightPassed' }, confirmation_id: expect.any(String),
    });
    assertRound(gitTrace.calls.slice(5, 7), ['history', 'merge-tree']);
    expect(gitTrace.calls[7]?.probe).toBe('net');

    const outside = await check(['other.txt']);
    expect(outside).toMatchObject({ ok: true, can_merge: false, out_of_scope_files: ['src.txt'],
      message_i18n: { key: 'backend.worktree.outOfScope' },
    });
    expect(outside).not.toHaveProperty('confirmation_id');

    writeFileSync(join(paths.workspaceRoot, 'src.txt'), 'conflicting main commit\n');
    git(paths.workspaceRoot, 'commit', '-qam', 'main commit');
    const conflict = await check(['other.txt']);
    expect(conflict).toMatchObject({ ok: true, can_merge: false, has_conflicts: true,
      conflict_files: ['src.txt'], out_of_scope_files: ['src.txt'], committed_changed_files: [],
      message_i18n: { key: 'backend.worktree.conflictFiles' },
    });
    assertRound(gitTrace.calls.slice(5), ['history', 'merge-tree']);

    expect(await check([])).toMatchObject({ ok: true, can_merge: false, has_conflicts: false,
      historical_changed_files: ['src.txt'], changed_files: [], message_i18n: { key: 'backend.worktree.taskUnscoped' },
    });
    expect(gitTrace.calls.slice(5).map(call => call.probe)).toEqual(['history']);

    gitTrace.faults = { history: 'failed', 'merge-tree': 'timeout' };
    expect(await check(['src.txt'])).toMatchObject({ ok: false, available: true, can_merge: false,
      historical_changed_files: [], message_i18n: { key: 'backend.worktree.gitChanges' },
    });
    assertRound(gitTrace.calls.slice(5), ['history', 'merge-tree']);
    expect(await check([])).toMatchObject({ ok: false, message_i18n: { key: 'backend.worktree.gitChanges' } });
    expect(gitTrace.calls.slice(5).map(call => call.probe)).toEqual(['history']);
    gitTrace.faults = { 'merge-tree': 'timeout' };
    expect(await check(['src.txt'])).toMatchObject({ ok: false, historical_changed_files: ['src.txt'],
      message_i18n: { key: 'backend.worktree.preflightTimeout' },
    });
    expect(git(paths.workspaceRoot, 'status', '--porcelain')).toBe('');
    expect(git(paths.worktreePath, 'status', '--porcelain')).toBe('');
  }, 20_000);
});

describe('Batch 5 lazy board recovery', () => {
  function fixture() {
    const workspace_root = workspace();
    const server = { getClientCapabilities: () => ({}) } as Parameters<typeof createToolContext>[0];
    const context = createToolContext(server, true);
    onTestFinished(() => context.closeBoards());
    const read = vi.spyOn(TaskBoard.prototype, 'readSnapshot');
    const lists = vi.spyOn(TaskBoard.prototype, 'listTasks');
    const journalRead = vi.spyOn(TaskJournal.prototype, 'read');
    const board_id = 'batch5-recovery';
    const journal = join(workspace_root, context.stateDir, board_id, 'journal.jsonl');
    const getBoard = () => context.boardFor({ workspace_root, board_id }, new AbortController().signal);
    return { context, journal, read, lists, journalRead, getBoard };
  }

  it('reads 256 actual journal tasks once for concurrent callers, then recovers reviews before interrupted tasks', async () => {
    const { getBoard, journal, read, lists, journalRead } = fixture();
    mkdirSync(dirname(journal), { recursive: true });
    const at = '2026-05-01T00:00:00.000Z';
    const contents = Array.from({ length: 256 }, (_, index) => {
      const review = index === 254;
      const ownerId = index >= 254 ? 'ext:fixture' : 'worker';
      const pending: TeamTask = {
        id: `task-${index + 1}`, status: 'pending', revision: 1,
        subject: 'Recovery fixture', description: 'Recovery fixture', ownerId: null, ownerName: null,
        blockedBy: [], writeScopes: [], createdAt: at, updatedAt: at,
        ...(review ? { reviewModel: 'fixture-reviewer' } : {}),
      };
      const claimed: TeamTask = { ...pending, status: 'in_progress', revision: 2, ownerId, ownerName: ownerId };
      const revisions: TeamTask[] = [pending, claimed];
      if (review) revisions.push({ ...claimed, status: 'completed', revision: 3, reviewStatus: 'in_review' });
      return revisions.map(task => JSON.stringify({ v: 1, type: 'task', at, task }) + '\n').join('');
    }).join('');
    writeFileSync(journal, contents);
    const [first, second] = await Promise.all([getBoard(), getBoard()]);
    expect(second).toBe(first);
    const snapshot = await read.mock.results[0]?.value;
    expect(snapshot?.tasks).toHaveLength(256);
    expect(snapshot?.tasks.slice(-2)).toMatchObject([
      { id: 'task-255', status: 'completed', review_status: 'in_review' },
      { id: 'task-256', status: 'in_progress', owner: 'ext:fixture' },
    ]);
    expect(read).toHaveBeenCalledOnce();
    expect(journalRead).toHaveBeenCalledOnce();
    expect(lists).not.toHaveBeenCalled();
    expect(recovery.load).toHaveBeenCalledOnce();
    expect(recovery.review).toHaveBeenCalledExactlyOnceWith(first, 'observe');
    expect(recovery.interrupted).toHaveBeenCalledExactlyOnceWith(first);
    expect(recovery.review).toHaveBeenCalledBefore(recovery.interrupted);
    expect(readFileSync(journal, 'utf8')).toBe(contents);
  });

  it.each([false, true])('does not load the external runtime for a missing/empty journal (exists=%s)', async exists => {
    const { context, getBoard, journal, read, lists, journalRead } = fixture();
    if (exists) {
      mkdirSync(dirname(journal), { recursive: true });
      writeFileSync(journal, '');
    }
    await getBoard();
    expect(context.currentRuntime).toBeUndefined();
    expect(recovery.load).not.toHaveBeenCalled();
    expect(recovery.review).not.toHaveBeenCalled();
    expect(recovery.interrupted).not.toHaveBeenCalled();
    expect(lists).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(exists ? 1 : 0);
    expect(journalRead).toHaveBeenCalledTimes(exists ? 1 : 0);
    expect(existsSync(journal)).toBe(exists);
    if (!exists) expect(existsSync(dirname(journal))).toBe(false);
  });
});

import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVITY_FILE_NAME } from '../src/activity.js';
import { TaskProjection } from '../src/projection.js';
import type { TeamTask } from '../src/types.js';
import {
  boardSummaryCacheStats,
  cleanupCompletedBoards,
  resetBoardSummaryCachesForTest,
  scanWorkspaceBoards,
  shouldSkipBoardCleanup,
} from '../src/ui/board-recovery.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), realpath: vi.fn(fs.realpath) };
});

const STATE_DIR = '.agent-team';
const AT = '2026-01-01T00:00:00.000Z';
const LEAD_A = 'a0000000-0000-4000-8000-000000000000';
const LEAD_B = 'b0000000-0000-4000-8000-000000000000';
const signal = () => new AbortController().signal;
const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
let root: string;

function task(id: number, status: TeamTask['status'] = 'pending', revision = 1): TeamTask {
  const owner = status === 'pending' || status === 'deleted' ? null : 'lead';
  return {
    id: `task-${id}`, status, revision, ownerId: owner, ownerName: owner, subject: `Task ${id}`,
    description: 'Work to do', blockedBy: [], writeScopes: [], createdAt: AT, updatedAt: AT,
  };
}

function event(task: TeamTask): string {
  return `${JSON.stringify({ v: 1, type: 'task', at: AT, task })}\n`;
}

function activity(boardId: string, state = 'coding', conversationId = LEAD_A): string {
  return JSON.stringify({
    board_id: boardId, lead_conversation_id: conversationId, updated_at: AT,
    members: [{
      member_id: 'ext:worker', label: 'Worker', kind: 'external', role: 'worker', state,
      state_at: AT, updated_at: AT, logs: [],
    }],
  });
}

function fixture(boardId = 'board', stateDir = STATE_DIR, body = event(task(1))) {
  const boardDir = join(root, stateDir, boardId);
  mkdirSync(boardDir, { recursive: true });
  const journal = join(boardDir, 'journal.jsonl');
  const activityFile = join(boardDir, ACTIVITY_FILE_NAME);
  writeFileSync(journal, body);
  writeFileSync(activityFile, activity(boardId));
  return { boardDir, journal, activityFile };
}

function scan(stateDir = STATE_DIR) {
  return scanWorkspaceBoards(root, stateDir, signal(), { includeArchived: true });
}

function withFrozenTimes(stat: BigIntStats, old: BigIntStats): BigIntStats {
  return Object.assign(stat, { mtimeNs: old.mtimeNs, ctimeNs: old.ctimeNs, mtime: old.mtime });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'team-board-summary-cache-')));
  resetBoardSummaryCachesForTest();
});

afterEach(() => {
  vi.mocked(lstat).mockReset();
  vi.mocked(open).mockReset();
  vi.mocked(realpath).mockReset();
  vi.restoreAllMocks();
  resetBoardSummaryCachesForTest();
  rmSync(root, { recursive: true, force: true });
});

describe('Batch 1 board summary caches', () => {
  it('reuses parsed summaries on repeated multi-board scans, with identical results and isolated values', async () => {
    const revisions = 2500;
    const body = Array.from({ length: revisions }, (_, i) => event({
      ...task(1, i === 0 ? 'pending' : 'in_progress', i + 1), description: '工作'.repeat(420),
    })).join('');
    fixture('alpha', STATE_DIR, body);
    fixture('beta', STATE_DIR, body + event(task(2)));
    const archived = fixture('gamma');
    writeFileSync(join(archived.boardDir, 'archive.json'), JSON.stringify({ archived: true, archived_at: AT }));

    const replay = vi.spyOn(TaskProjection.prototype, 'applyLine');
    const expected = await scan();
    expect(expected).toHaveLength(3);
    expect(expected.find((board) => board.board_id === 'alpha')).toMatchObject({ task_count: 1, active_task_count: 1 });
    expect(expected.find((board) => board.board_id === 'beta')).toMatchObject({ task_count: 2, lead_conversation_id: LEAD_A });
    expect(expected.find((board) => board.board_id === 'gamma')).toMatchObject({ archived: true, archived_at: AT });
    expect(replay).toHaveBeenCalledTimes(2 * revisions + 2);
    replay.mockRestore();

    const coldMs: number[] = [];
    const warmMs: number[] = [];
    const warmRounds = 5;
    let journalHits = 0;
    let activityHits = 0;
    // No timing threshold: workload/OS/CI noise must not make the test flaky.
    for (let i = 0; i < warmRounds; i += 1) {
      resetBoardSummaryCachesForTest();
      let start = performance.now();
      const cold = await scan();
      coldMs.push(performance.now() - start);
      expect(cold).toEqual(expected);
      start = performance.now();
      const warm = await scan();
      warmMs.push(performance.now() - start);
      expect(warm).toEqual(expected);
      const stats = boardSummaryCacheStats();
      journalHits += stats.journal.hits;
      activityHits += stats.activity.hits;
      expect(warm[0]).not.toBe(cold[0]);
      Object.assign(warm[0]!, { task_count: -1, running_member_count: -1, lead_conversation_id: 'mutated' });
      expect(await scan()).toEqual(expected);
    }
    expect(journalHits).toBe(warmRounds * expected.length);
    expect(activityHits).toBe(warmRounds * expected.length);
    const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    console.info(`[board-summary] ${expected.length} boards, ${warmRounds} paired scans, journal hits=${journalHits}, activity hits=${activityHits}; median cold=${median(coldMs).toFixed(2)} ms, warm=${median(warmMs).toFixed(2)} ms`);
  });

  it('reflects newly appended tasks and status changes, and cleanup cannot archive freshly changed work', async () => {
    const { journal } = fixture('board', STATE_DIR, event(task(1)) + event(task(1, 'completed', 2)));
    expect(await scan()).toMatchObject([{ task_count: 1 }]);
    expect(await scan()).toMatchObject([{ task_count: 1 }]);
    const keepLive = vi.fn(async () => true);
    expect(await cleanupCompletedBoards(root, STATE_DIR, signal(), undefined, keepLive)).toEqual({ archived: [], skipped: ['board'] });
    expect(keepLive).toHaveBeenCalledTimes(1); // Before append, this board is eligible for archival.
    appendFileSync(journal, event(task(2)));
    const cleanup = await cleanupCompletedBoards(root, STATE_DIR, signal());
    expect(cleanup).toEqual({ archived: [], skipped: ['board'] });
    expect(boardSummaryCacheStats().journal.hits).toBe(1);
    expect(await scan()).toMatchObject([{ task_count: 2 }]);
    expect(boardSummaryCacheStats().journal.hits).toBe(1);
    appendFileSync(journal, event(task(2, 'in_progress', 2)));
    expect(await scan()).toMatchObject([{ task_count: 2, active_task_count: 1 }]);
    expect(boardSummaryCacheStats().journal.hits).toBe(1);
  });

  it('does not reuse stale summaries after equal-length in-place edits even with identical reported timestamps', async () => {
    const { journal, activityFile } = fixture('board', STATE_DIR, event(task(1)) + event(task(1, 'in_progress', 2)));
    const frozen = new Map([journal, activityFile].map((file) => [file, lstatSync(file, { bigint: true })]));
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const stat = await realFs.lstat(path, options);
      const old = frozen.get(String(path));
      return old && typeof stat.size === 'bigint' ? withFrozenTimes(stat as BigIntStats, old) : stat;
    });
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await realFs.open(path, flags, mode);
      const old = frozen.get(String(path));
      if (old !== undefined) {
        const originalStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (options) => {
          const stat = await originalStat(options);
          return typeof stat.size === 'bigint' ? withFrozenTimes(stat as BigIntStats, old) : stat;
        });
      }
      return handle;
    });

    expect(await scan()).toMatchObject([{ active_task_count: 1, running_member_count: 1, lead_conversation_id: LEAD_A }]);
    await scan();
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { hits: 1 }, activity: { hits: 1 } });

    const oldJournal = event(task(1)) + event(task(1, 'in_progress', 2));
    const newJournal = event(task(1)) + event({ ...task(1, 'completed', 2), description: 'Work to do!!' });
    const newActivity = activity('board', 'idle', LEAD_B).replace('"idle"', '"idle"  ');
    expect(Buffer.byteLength(newJournal)).toBe(Buffer.byteLength(oldJournal));
    expect(Buffer.byteLength(newActivity)).toBe(Buffer.byteLength(activity('board')));
    writeFileSync(journal, newJournal, { flag: 'r+' });
    writeFileSync(activityFile, newActivity, { flag: 'r+' });
    const [changed] = await scan();
    expect(changed).toMatchObject({ task_count: 1, lead_conversation_id: LEAD_B });
    expect(changed?.active_task_count).toBeUndefined();
    expect(changed?.running_member_count).toBeUndefined();
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { hits: 1 }, activity: { hits: 1 } });
    expect(await scan()).toEqual([changed]);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { hits: 2 }, activity: { hits: 2 } });
  });

  it('updates the activity summary and clears it on deletion or corrupt JSON', async () => {
    const { activityFile } = fixture();
    expect(await scan()).toMatchObject([{ running_member_count: 1, lead_conversation_id: LEAD_A }]);
    writeFileSync(activityFile, activity('board', 'completed', LEAD_B));
    let [board] = await scan();
    expect(board?.lead_conversation_id).toBe(LEAD_B);
    expect(board?.running_member_count).toBeUndefined();
    unlinkSync(activityFile);
    [board] = await scan();
    expect(board?.lead_conversation_id).toBeUndefined();
    expect(boardSummaryCacheStats().activity.entries).toBe(0);
    writeFileSync(activityFile, activity('board'));
    await scan();
    writeFileSync(activityFile, '{');
    [board] = await scan();
    expect(board?.running_member_count).toBeUndefined();
    expect(board?.lead_conversation_id).toBeUndefined();
    expect(boardSummaryCacheStats().activity.entries).toBe(0);
  });

  it('drops journal entries on corrupt JSONL, truncation and deletion, without retaining failures', async () => {
    const { journal } = fixture();
    const warm = async () => {
      writeFileSync(journal, event(task(1)));
      expect(await scan()).toMatchObject([{ task_count: 1 }]);
      expect(boardSummaryCacheStats().journal.entries).toBe(1);
    };
    await warm();
    appendFileSync(journal, '{bad JSON}\n');
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
    await warm();
    truncateSync(journal, Buffer.byteLength(event(task(1))) - 1);
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
    await warm();
    truncateSync(journal, 0);
    expect(await scan()).toMatchObject([{ task_count: 0 }]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
    await warm();
    unlinkSync(journal);
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
  });

  it('refuses replacement symlinks for either cached file, when the platform allows creating them', async ({ skip }) => {
    const { journal, activityFile } = fixture();
    const source = fixture('board', 'other-state');
    await scan();
    unlinkSync(activityFile);
    try {
      symlinkSync(source.activityFile, activityFile, 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        skip(`symlink unavailable: ${(error as NodeJS.ErrnoException).code}`);
        return;
      }
      throw error;
    }
    expect((await scan())[0]?.lead_conversation_id).toBeUndefined();
    expect(boardSummaryCacheStats().activity.entries).toBe(0);
    unlinkSync(journal);
    symlinkSync(source.journal, journal, 'file');
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
  });

  it('retains hard-link and byte-limit checks for already cached files', async () => {
    const { journal, activityFile } = fixture();
    await scan();
    linkSync(activityFile, join(root, 'other-activity'));
    expect((await scan())[0]?.running_member_count).toBeUndefined();
    expect(boardSummaryCacheStats().activity.entries).toBe(0);
    unlinkSync(join(root, 'other-activity'));
    await scan();
    truncateSync(activityFile, 256 * 1024 + 1);
    expect((await scan())[0]?.lead_conversation_id).toBeUndefined();
    expect(boardSummaryCacheStats().activity.entries).toBe(0);
    linkSync(journal, join(root, 'other-journal'));
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
    unlinkSync(join(root, 'other-journal'));
    expect(await scan()).toHaveLength(1);
    truncateSync(journal, 32 * 1024 * 1024 + 1);
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats().journal.entries).toBe(0);
  });

  it('fails closed when the named file is replaced between lstat and open or a cached-file read fails', async () => {
    const { journal, activityFile } = fixture();
    await scan();
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      if (path === journal) {
        renameSync(journal, `${journal}.old`);
        writeFileSync(journal, event(task(1)));
      }
      const handle = await realFs.open(path, flags, mode);
      if (path === activityFile) vi.spyOn(handle, 'read').mockRejectedValue(new Error('File read failed'));
      return handle;
    });
    expect(await scan()).toEqual([]);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 0, hits: 0 }, activity: { entries: 0, hits: 0 } });
  });

  it('caps both LRUs, refreshes their order on hits, and isolates paths with the same board ID', async () => {
    const { limit } = boardSummaryCacheStats();
    for (let i = 0; i < limit; i += 1) {
      fixture('same', `state-${i}`);
      expect(await scan(`state-${i}`)).toHaveLength(1);
    }
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: limit, hits: 0 }, activity: { entries: limit, hits: 0 } });
    await scan('state-0');
    fixture('same', 'overflow', event(task(1)) + event(task(2)));
    expect(await scan('overflow')).toMatchObject([{ task_count: 2 }]);
    expect(await scan('state-0')).toMatchObject([{ task_count: 1 }]);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: limit, hits: 2 }, activity: { entries: limit, hits: 2 } });
    await scan('state-1'); // Oldest untouched entry, now a miss.
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: limit, hits: 2 }, activity: { entries: limit, hits: 2 } });
  }, 15_000);

  it.each(['workspace', 'intermediate', 'state', 'board'] as const)('rejects a redirected %s directory and evicts its summaries', async (level) => {
    const workspace = join(root, 'workspace');
    const middle = join(workspace, 'nested');
    const state = join(middle, STATE_DIR);
    const board = join(state, 'board');
    const redirect = join(root, 'empty');
    const dirs = { workspace, intermediate: middle, state, board };
    mkdirSync(board, { recursive: true });
    mkdirSync(redirect);
    writeFileSync(join(board, 'journal.jsonl'), event(task(1)));
    writeFileSync(join(board, ACTIVITY_FILE_NAME), activity('board'));
    const scanNested = () => scanWorkspaceBoards(workspace, join('nested', STATE_DIR), signal());
    expect(await scanNested()).toMatchObject([{ task_count: 1, lead_conversation_id: LEAD_A }]);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 1 }, activity: { entries: 1 } });

    const directory = dirs[level];
    renameSync(directory, join(root, 'parked'));
    symlinkSync(redirect, directory, process.platform === 'win32' ? 'junction' : 'dir');
    vi.mocked(open).mockClear();
    expect(await scanNested()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 0 }, activity: { entries: 0 } });
  });

  it('rejects a canonical path redirect even if lstat reports a directory', async () => {
    const { boardDir } = fixture();
    await scan();
    vi.mocked(realpath).mockImplementation(async (path, options) => {
      if (path === boardDir) return join(root, 'unexpected-canonical-directory');
      return realFs.realpath(path, options);
    });
    vi.mocked(open).mockClear();
    expect(await scan()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 0 }, activity: { entries: 0 } });
  });

  it.each(['before read', 'after read'] as const)('rejects a directory identity change %s even if all leaf metadata is unchanged', async (stage) => {
    const { boardDir, journal } = fixture();
    await scan();
    const driftPath = stage === 'before read' ? join(root, STATE_DIR) : boardDir;
    let identityChanged = false;
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const stat = await realFs.lstat(path, options);
      if (path === driftPath && identityChanged && typeof stat.ino === 'bigint') {
        return Object.assign(stat, { ino: stat.ino + 1n });
      }
      return stat;
    });
    let journalReads = 0;
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      const handle = await realFs.open(path, flags, mode);
      if (path === journal) {
        if (stage === 'before read') identityChanged = true;
        const read = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation((...args) => {
          journalReads += 1;
          identityChanged = true;
          return Reflect.apply(read, handle, args);
        });
      }
      return handle;
    });
    expect(await scan()).toEqual([]);
    expect(identityChanged).toBe(true);
    if (stage === 'before read') expect(journalReads).toBe(0);
    else expect(journalReads).toBeGreaterThan(0);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 0, hits: 0 }, activity: { entries: 0 } });
  });

  it('does not write an archive marker if the checked directory changes after journal replay', async () => {
    const { boardDir } = fixture('board', STATE_DIR, event(task(1)) + event(task(1, 'completed', 2)));
    await scan();
    let identityChanged = false;
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const stat = await realFs.lstat(path, options);
      if (path === boardDir && identityChanged && typeof stat.ino === 'bigint') {
        return Object.assign(stat, { ino: stat.ino + 1n });
      }
      return stat;
    });
    const hasLiveMembers = vi.fn(async () => {
      identityChanged = true;
      return false;
    });
    const result = await cleanupCompletedBoards(root, STATE_DIR, signal(), undefined, hasLiveMembers);
    expect(hasLiveMembers).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ archived: [], skipped: ['board'] });
    expect(existsSync(join(boardDir, 'archive.json'))).toBe(false);
    expect(boardSummaryCacheStats()).toMatchObject({ journal: { entries: 0 }, activity: { entries: 0 } });
  });

  it('always reads cleanup activity independently, including states the summary does not count', async () => {
    const { boardDir, activityFile } = fixture();
    writeFileSync(activityFile, activity('board', 'completed'));
    await scan();
    const opts = { workspaceRoot: root, stateDir: STATE_DIR, boardId: 'board', boardDir, home: root, signal: signal() };
    expect(await shouldSkipBoardCleanup(opts)).toBe(false);
    writeFileSync(activityFile, activity('board', 'idle'));
    expect(await shouldSkipBoardCleanup(opts)).toBe(true);
    expect(boardSummaryCacheStats().activity).toEqual({ entries: 1, hits: 0 });
    writeFileSync(activityFile, 'corrupt');
    expect(await shouldSkipBoardCleanup(opts)).toBe(true);
  });
});

import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createNodeJournalFs, TaskJournal, type JournalFs } from '../src/journal';
import { TaskProjection } from '../src/projection';
import { TaskBoard } from '../src/task-board';
import type { TeamTask } from '../src/types';

const at = '2026-05-01T00:00:00.000Z';

function task(number = 1, overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: `task-${number}`, revision: 1, status: 'pending', subject: 'before', description: 'Journal fixture',
    ownerId: null, ownerName: null, blockedBy: [], writeScopes: ['work/one'], createdAt: at, updatedAt: at,
    ...overrides,
  };
}

function line(value: TeamTask): string {
  return JSON.stringify({ v: 1, type: 'task', at, task: value });
}

function fixture(lines: string[] = [line(task())]) {
  const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'agy-batch3-journal-')));
  const boardId = 'bench';
  const path = join(workspaceRoot, '.agent-team', boardId, 'journal.jsonl');
  const openables: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    try {
      await Promise.all(openables.map((open) => open.close()));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  mkdirSync(dirname(path), { recursive: true });
  seed(path, lines);
  return {
    path,
    open(fs?: JournalFs) {
      const journal = new TaskJournal({ workspaceRoot, boardId, ...(fs === undefined ? {} : { fs }) });
      openables.push(journal);
      return journal;
    },
    board() {
      const board = new TaskBoard({ workspaceRoot, boardId });
      openables.push(board);
      return board;
    },
  };
}

function seed(path: string, lines: string[]) {
  writeFileSync(path, lines.map((entry) => `${entry}\n`).join(''), 'utf8');
}

function advancePastMetadataWindow() {
  const realNow = Date.now.bind(Date);
  return vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 3000);
}

async function sample(count: number, run: (index: number) => Promise<unknown>) {
  const start = performance.now();
  const samples: number[] = [];
  for (let index = 0; index < count; index++) {
    const before = performance.now();
    await run(index);
    samples.push(performance.now() - before);
  }
  const elapsedMs = performance.now() - start;
  samples.sort((left, right) => left - right);
  return { opsSec: count * 1000 / elapsedMs, medianMs: samples[Math.floor(count / 2)]!, p95Ms: samples[Math.floor(count * .95)]! };
}

function format(result: Awaited<ReturnType<typeof sample>>) {
  return `${result.opsSec.toFixed(0)} ops/s, p50=${result.medianMs.toFixed(3)} ms, p95=${result.p95Ms.toFixed(3)} ms`;
}

function projectionSize(journal: TaskJournal) {
  return journal.read(({ tasks }) => tasks.size);
}

afterEach(() => { vi.restoreAllMocks(); });

describe('Batch 3 journal reads', () => {
  it('takes no locks on steady hot reads and measures against forced locked reads', async () => {
    const { open } = fixture();
    const now = advancePastMetadataWindow();
    const fast = open();
    // Custom stat seams must still run on equal-size reads, providing the lock baseline.
    const locked = open(createNodeJournalFs());
    expect(await projectionSize(fast)).toBe(1);
    expect(await projectionSize(locked)).toBe(1);
    const lock = vi.spyOn(lockfile, 'lock');
    const count = 150;
    const slowSample = await sample(count, () => projectionSize(locked));
    expect(lock).toHaveBeenCalledTimes(count);
    lock.mockClear();
    const fastSample = await sample(count, () => projectionSize(fast));
    expect(lock).not.toHaveBeenCalled();
    now.mockRestore();
    console.info(`[batch3-journal] hot ${format(fastSample)}; forced lock ${format(slowSample)}`);
  });

  it('verifies a recent equal-length observation under lock before making it hot', async () => {
    const { open } = fixture();
    const reader = open();
    expect(await projectionSize(reader)).toBe(1);
    const lock = vi.spyOn(lockfile, 'lock');
    expect(await projectionSize(reader)).toBe(1);
    expect(lock).toHaveBeenCalledOnce();
    const now = advancePastMetadataWindow();
    expect(await projectionSize(reader)).toBe(1);
    expect(lock).toHaveBeenCalledTimes(2);
    expect(await projectionSize(reader)).toBe(1);
    expect(lock).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('falls back while a peer holds the real lock and sees the completed write', async () => {
    const { open, path } = fixture();
    const reader = open();
    expect(await projectionSize(reader)).toBe(1);
    const writer = open();
    const next = line(task(2));
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: () => void;
    const finishWrite = new Promise<void>((resolve) => { finish = resolve; });
    const writing = writer.transact(async (tx) => {
      entered();
      await finishWrite;
      tx.append(next);
    });
    await holding;
    const lock = vi.spyOn(lockfile, 'lock');
    const read = projectionSize(reader);
    try {
      await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
      expect(existsSync(`${path}.lock`)).toBe(true);
    } finally {
      finish();
      await writing;
    }
    await expect(read).resolves.toBe(2);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('replays a stable, complete multibyte append with no lock', async () => {
    const { path, open } = fixture();
    const reader = open();
    expect(await projectionSize(reader)).toBe(1);
    const lock = vi.spyOn(lockfile, 'lock');
    appendFileSync(path, `${line(task(2, { subject: '尾部 😀' }))}\n`);
    expect(await reader.read(({ tasks }) => tasks.get('task-2')?.subject)).toBe('尾部 😀');
    expect(lock).not.toHaveBeenCalled();
  });

  it.each(['partial line', 'short read', 'read error', 'stat error', 'invalid line', 'late lock'] as const)(
    'lets locked replay decide after a speculative %s', async (mode) => {
      const { path, open } = fixture();
      const fs = createNodeJournalFs();
      const readFrom = vi.fn<JournalFs['readFrom']>(fs.readFrom);
      const stat = vi.fn<JournalFs['stat']>(fs.stat);
      const reader = open({ ...fs, stat, readFrom });
      expect(await projectionSize(reader)).toBe(1);
      readFrom.mockClear();
      stat.mockClear();
      const full = `${line(task(2))}\n`;
      const split = Math.floor(full.length / 2);
      appendFileSync(path, mode === 'partial line' ? full.slice(0, split) : full);
      if (mode === 'short read') readFrom.mockReturnValueOnce('');
      if (mode === 'read error') readFrom.mockImplementationOnce(() => { throw new Error('transient read'); });
      if (mode === 'stat error') stat.mockImplementationOnce(() => { throw new Error('transient stat'); });
      if (mode === 'invalid line') readFrom.mockReturnValueOnce(`${'x'.repeat(full.length - 1)}\n`);
      if (mode === 'late lock') readFrom.mockImplementationOnce((file, offset, bytes, observed) => {
        const result = fs.readFrom(file, offset, bytes, observed);
        mkdirSync(`${path}.lock`);
        return result;
      });
      const realLock = lockfile.lock.bind(lockfile);
      const lock = vi.spyOn(lockfile, 'lock').mockImplementationOnce((file, options) => {
        if (mode === 'partial line') appendFileSync(path, full.slice(split));
        if (mode === 'late lock') rmSync(`${path}.lock`, { recursive: true });
        return realLock(file, options);
      });
      expect(await projectionSize(reader)).toBe(2);
      expect(lock).toHaveBeenCalledOnce();
      expect(stat).toHaveBeenCalledTimes(2);
      expect(readFrom).toHaveBeenCalledTimes(mode === 'stat error' ? 1 : 2);
      expect(await reader.read(({ tasks }) => tasks.get('task-2')?.revision)).toBe(1);
    },
  );

  it.each([
    ['truncate', 'journal was truncated'], ['edit', 'journal changed without growing'],
    ['restore-mtime', 'journal changed without growing'], ['remove', 'journal file disappeared'],
    ['replace', 'journal file was replaced'],
  ] as const)('rejects %s in authoritative locked replay', async (mode, reason) => {
    const original = line(task());
    const modified = line(task(1, { subject: 'edited' }));
    expect(Buffer.byteLength(modified)).toBe(Buffer.byteLength(original));
    const { path, open } = fixture([original]);
    // Integral timestamps round-trip through utimesSync on NTFS and POSIX.
    const oldMtime = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(path, oldMtime, oldMtime);
    const reader = open();
    expect(await projectionSize(reader)).toBe(1);
    if (mode === 'truncate') truncateSync(path, 0);
    if (mode === 'edit' || mode === 'restore-mtime') seed(path, [modified]);
    if (mode === 'restore-mtime') {
      utimesSync(path, oldMtime, oldMtime);
      expect(statSync(path).mtimeMs).toBe(oldMtime.getTime());
    }
    if (mode === 'remove') rmSync(path);
    if (mode === 'replace') {
      renameSync(path, `${path}.old`);
      seed(path, [original]);
      utimesSync(path, oldMtime, oldMtime);
    }
    const lock = vi.spyOn(lockfile, 'lock');
    const error = { code: 'TEAM_STATE_CORRUPT', details: { reason } };
    await expect(projectionSize(reader)).rejects.toMatchObject(error);
    expect(lock).toHaveBeenCalledOnce();
    await expect(projectionSize(reader)).rejects.toMatchObject(error);
    expect(existsSync(path)).toBe(mode !== 'remove');
  });

  it('does not create a journal in a lock-only state', async () => {
    const { path, open } = fixture([]);
    rmSync(path);
    mkdirSync(`${path}.lock`);
    const lock = vi.spyOn(lockfile, 'lock');
    await expect(projectionSize(open())).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED', details: { phase: 'lock' },
    });
    expect(lock).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  });

  it('still rejects a board-directory symlink on a warmed cache before taking a lock', async () => {
    const { path, open } = fixture();
    const now = advancePastMetadataWindow();
    const reader = open();
    expect(await projectionSize(reader)).toBe(1);
    const directory = dirname(path);
    const moved = `${directory}.moved`;
    renameSync(directory, moved);
    symlinkSync(moved, directory, process.platform === 'win32' ? 'junction' : 'dir');
    const lock = vi.spyOn(lockfile, 'lock');
    await expect(projectionSize(reader)).rejects.toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', details: { field: 'state_dir' },
    });
    expect(lock).not.toHaveBeenCalled();
    now.mockRestore();
  });
});

describe('Batch 3 projection forks', () => {
  const claimed = task(1, { revision: 2, status: 'in_progress', ownerId: 'alice', ownerName: 'Alice' });

  it('shares untouched frozen tasks but isolates callback and board timelines, task views, and failed dry runs', async () => {
    const { open, board } = fixture([line(task()), line(task(2)), line(claimed)]);
    const journal = open();
    const snapshot = await journal.read((view) => view);
    const before = snapshot.tasks.get('task-1')!;
    const untouched = snapshot.tasks.get('task-2');
    expect(Reflect.set(before, 'subject', 'mutated')).toBe(false);
    expect(Reflect.set(before.writeScopes, 0, 'mutated')).toBe(false);
    expect('set' in snapshot.tasks).toBe(false);
    snapshot.tasks.forEach((_task, _id, map) => expect('set' in map).toBe(false));
    snapshot.taskTransitions[0]!.owner = 'mutated';
    snapshot.taskTransitions.pop();

    const reader = board();
    const boardView = await reader.readSnapshot();
    boardView.events[0]!.owner = 'mutated';
    expect(Reflect.set(boardView.events, 'length', 0)).toBe(true);
    boardView.tasks[0]!.write_scopes[0] = 'mutated';
    expect((await reader.readSnapshot()).events).toMatchObject([{ owner: 'alice', type: 'claim' }]);
    expect((await reader.readSnapshot()).tasks[0]?.write_scopes).toEqual(['work/one']);

    const released = task(1, { revision: 3 });
    await expect(journal.transact((tx) => {
      tx.append(line(released));
      tx.append('invalid event after valid release');
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', details: { phase: 'precheck' } });
    expect(await journal.read(({ tasks }) => tasks.get('task-1'))).toBe(before);
    expect(await journal.read(({ taskTransitions }) => taskTransitions)).toMatchObject([{ owner: 'alice', type: 'claim' }]);

    await journal.transact((tx) => tx.append(line(released)));
    const after = await journal.read((view) => view);
    expect(after.tasks.get('task-1')).not.toBe(before);
    expect(after.tasks.get('task-2')).toBe(untouched);
    expect(snapshot.tasks.get('task-1')).toBe(before);
    expect(after.taskTransitions.map((event) => event.type)).toEqual(['claim', 'release']);
  });

  it('measures clone and durable single-task append on a 256-task board', async () => {
    const historySource = { path: 'output.txt', revision: 1, recorded_by: 'alice', workspace_mode: 'main', recorded_at: at } as const;
    const rows = Array.from({ length: 256 }, (_, index) => task(index + 1, {
      artifact_paths: ['output.txt'], artifactSources: [{ ...historySource }],
      artifactHistory: Array.from({ length: 8 }, () => ({
        artifact_paths: ['output.txt'], recorded_by: 'alice', revision: 1, workspace_mode: 'main', recorded_at: at,
        reason: 'replaced', sources: [{ ...historySource }],
      })),
      reviewHistory: Array.from({ length: 8 }, (_, round) => ({
        at, round: round + 1, status: 'changes_requested', verdict: 'changes_requested', text: 'evidence '.repeat(30),
      })),
    }));
    const lines = rows.map(line);
    const projection = new TaskProjection('bench');
    for (const entry of lines) projection.applyLine(entry);
    const { open } = fixture(lines);
    const legacy = fixture(lines).open();
    const optimized = open();
    await projectionSize(legacy);
    await projectionSize(optimized);

    // Replay the old clone's per-task copies in the same checkout. Keep the
    // same lock/fsync for both append samples, and avoid a second Map copy in the baseline.
    const cowClone = TaskProjection.prototype.clone;
    function cloneWithLegacyCopies(this: TaskProjection): TaskProjection {
      const fork = cowClone.call(this);
      const tasks = new Map<string, TeamTask>();
      for (const [id, row] of this.tasks) {
        tasks.set(id, {
          ...row, blockedBy: [...row.blockedBy], writeScopes: [...row.writeScopes],
          artifact_paths: [...row.artifact_paths!],
          artifactSources: row.artifactSources!.map((source) => ({ ...source })),
          artifactHistory: row.artifactHistory!.map((entry) => ({
            ...entry, artifact_paths: [...entry.artifact_paths], sources: entry.sources!.map((source) => ({ ...source })),
          })),
          reviewHistory: row.reviewHistory!.map((entry) => ({ ...entry })),
        });
      }
      fork['taskMap'] = tasks;
      fork['taskMapShared'] = false;
      fork['taskMapView'] = undefined;
      return fork;
    }
    const append = (journal: TaskJournal, index: number) => journal.transact((tx) => {
      tx.append(line({ ...rows[0]!, revision: index + 2 }));
    });
    const cloneLegacy = await sample(250, async () => cloneWithLegacyCopies.call(projection));
    let appendLegacy: Awaited<ReturnType<typeof sample>>;
    TaskProjection.prototype.clone = cloneWithLegacyCopies;
    try {
      appendLegacy = await sample(50, (index) => append(legacy, index));
    } finally {
      TaskProjection.prototype.clone = cowClone;
    }
    const cloneCow = await sample(250, async () => projection.clone());
    const appendCow = await sample(50, (index) => append(optimized, index));
    expect(await optimized.read(({ tasks }) => tasks.get('task-1')?.revision)).toBe(51);
    expect(await legacy.read(({ tasks }) => tasks.get('task-1')?.revision)).toBe(51);
    console.info(`[batch3-journal] 256 tasks clone legacy ${format(cloneLegacy)}; COW ${format(cloneCow)}`);
    console.info(`[batch3-journal] 256 tasks durable append legacy ${format(appendLegacy)}; COW ${format(appendCow)}`);
  });
});

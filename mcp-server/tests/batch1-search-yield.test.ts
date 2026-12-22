import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PathLike } from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  createWorkspaceSearchTools,
  MAX_GREP_FILE_BYTES,
  TRUNCATION_MARKER,
} from '../src/external/workspace-search-tools.js';

const hooks = vi.hoisted(() => ({
  onStat: undefined as ((file: string) => void) | undefined,
  onOpen: undefined as ((file: string) => void) | undefined,
  workers: 0,
  terminations: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync(file: PathLike) {
      hooks.onStat?.(basename(String(file)));
      return fs.lstatSync(file);
    },
    openSync(file: PathLike, flags: number) {
      hooks.onOpen?.(basename(String(file)));
      return fs.openSync(file, flags);
    },
  };
});

vi.mock('node:worker_threads', async (importOriginal) => {
  const workers = await importOriginal<typeof import('node:worker_threads')>();
  class CountingWorker extends workers.Worker {
    constructor(...args: ConstructorParameters<typeof workers.Worker>) {
      super(...args);
      hooks.workers += 1;
    }
    override terminate(): Promise<number> {
      hooks.terminations += 1;
      return super.terminate();
    }
  }
  return { ...workers, Worker: CountingWorker };
});

const roots: string[] = [];
const FILE_COUNT = 256;

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-batch1-yield-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  hooks.onStat = undefined;
  hooks.onOpen = undefined;
  hooks.workers = 0;
  hooks.terminations = 0;
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runSearch(root: string, name: 'find_files' | 'grep_search', args: object, signal?: AbortSignal) {
  const [tool] = createWorkspaceSearchTools({ workspaceRoot: root, allowedTools: [name], redact: (text) => text });
  if (tool === undefined) throw new Error(`missing search tool: ${name}`);
  return tool.execute('batch1-search', args, signal);
}

function textOf(result: Awaited<ReturnType<typeof runSearch>>): string {
  expect(result.isError, JSON.stringify(result.details)).toBeFalsy();
  const content = result.content[0];
  if (content?.type !== 'text') throw new Error('missing search result text');
  return content.text;
}

function indexedName(prefix: string, index: number, suffix: string): string {
  return `${prefix}${String(index).padStart(3, '0')}${suffix}`;
}

// Schedule from the first operation in the specific phase under test. Checking
// the operation count prevents unrelated worker startup/cleanup from masking
// a scan that doesn't yield until after opening every candidate.
function observeWork(schedule: (callback: () => void) => void, onTurn?: () => void) {
  let count = 0;
  let observed: number | undefined;
  return {
    step() {
      count += 1;
      if (count === 1) {
        schedule(() => {
          observed = count;
          onTurn?.();
        });
      }
    },
    get count() { return count; },
    get observed() { return observed; },
  };
}

describe('cooperative workspace search', { timeout: 20_000 }, () => {
  it('runs timers during directory traversal and preserves breadth-first selection, sort and totals', async () => {
    const root = tempRoot();
    const dirs = 160;
    for (let index = dirs - 1; index >= 0; index -= 1) {
      const directory = join(root, indexedName('dir-', index, ''));
      mkdirSync(directory);
      writeFileSync(join(directory, 'needle.txt'), 'needle');
    }
    writeFileSync(join(root, 'needle.txt'), 'needle');
    for (const skipped of ['.hidden', 'node_modules']) {
      const directory = join(root, skipped);
      mkdirSync(directory);
      writeFileSync(join(directory, 'needle.txt'), 'excluded');
    }
    const work = observeWork((callback) => { setTimeout(callback, 0); });
    hooks.onStat = (file) => { if (file === 'needle.txt') work.step(); };

    const result = await runSearch(root, 'find_files', { pattern: 'needle.txt', max_results: 3 });
    expect(work.observed).toBeDefined();
    expect(work.observed).toBeLessThan(work.count);
    expect(textOf(result)).toBe('dir-000/needle.txt\ndir-001/needle.txt\nneedle.txt' + TRUNCATION_MARKER);
    expect(result.details).toEqual({
      pattern: 'needle.txt', files_returned: 3, total_files: dirs + 1, files_visited: dirs * 2 + 2, truncated: true,
    });
  });

  it('stops partway through statting and visiting the files in one wide directory', async () => {
    const root = tempRoot();
    const files = Array.from({ length: FILE_COUNT }, (_, index) => indexedName('file-', index, '.txt'));
    for (const file of files) writeFileSync(join(root, file), 'needle');
    const controller = new AbortController();
    const work = observeWork(setImmediate, () => controller.abort());
    hooks.onStat = (file) => { if (file.startsWith('file-')) work.step(); };

    const result = await runSearch(root, 'find_files', { pattern: '*.txt', max_results: 1 }, controller.signal);
    expect(work.observed).toBe(work.count);
    expect(work.count).toBeGreaterThan(0);
    expect(work.count).toBeLessThan(FILE_COUNT);
    const truncated = work.count > 1;
    expect(textOf(result)).toBe(files[0] + (truncated ? TRUNCATION_MARKER : ''));
    expect(result.details).toEqual({
      pattern: '*.txt', files_returned: 1, total_files: work.count, files_visited: work.count, truncated,
    });
  });

  it.each([false, true])('lets an immediate run during literal scanning (abort=%s)', async (abort) => {
    const root = tempRoot();
    for (let index = FILE_COUNT - 1; index >= 0; index -= 1) {
      const text = index === 0 ? 'miss\r\nNeedle\nneedle again\n'
        : index === 100 || index === FILE_COUNT - 1 ? 'needle\n' : 'miss\n';
      writeFileSync(join(root, indexedName('file-', index, '.txt')), text);
    }
    const controller = new AbortController();
    const work = observeWork(setImmediate, () => { if (abort) controller.abort(); });
    hooks.onOpen = (file) => { if (file.startsWith('file-')) work.step(); };

    const result = await runSearch(root, 'grep_search', { pattern: 'needle', max_results: 3 }, controller.signal);
    expect(work.observed).toBeDefined();
    expect(work.observed).toBeLessThan(FILE_COUNT);
    expect(work.count).toBe(abort ? work.observed : FILE_COUNT);
    const hits = ['file-000.txt:2: Needle', 'file-000.txt:3: needle again'];
    if (work.count > 100) hits.push('file-100.txt:1: needle');
    expect(textOf(result)).toBe(hits.join('\n') + (abort ? '' : TRUNCATION_MARKER));
    expect(result.details).toEqual({
      pattern: 'needle', regex: false, files_searched: work.count,
      files_matched: abort ? (work.count > 100 ? 2 : 1) : 3,
      matches: hits.length, hits: hits.length, skipped_binary: 0, skipped_large: 0, skipped_unreadable: 0,
      skipped_linked: 0, truncated: !abort,
    });
    expect(hooks.workers).toBe(0);
  });

  it.each([false, true])('yields even when regex candidates are skipped, and disposes the worker (abort=%s)', async (abort) => {
    const root = tempRoot();
    writeFileSync(join(root, '000-text.txt'), 'needle\n');
    writeFileSync(join(root, '001-large.txt'), 'needle');
    truncateSync(join(root, '001-large.txt'), MAX_GREP_FILE_BYTES + 1);
    writeFileSync(join(root, '002-unreadable.txt'), 'needle');
    for (let index = 0; index < FILE_COUNT; index += 1) {
      writeFileSync(join(root, indexedName('bin-', index, '.dat')), Buffer.from([0, 1, 2]));
    }
    const controller = new AbortController();
    const work = observeWork(setImmediate, () => { if (abort) controller.abort(); });
    hooks.onOpen = (file) => {
      if (file === '002-unreadable.txt') {
        throw Object.assign(new Error('fixture is unreadable'), { code: 'EACCES' });
      }
      if (file.startsWith('bin-')) work.step();
    };

    const result = await runSearch(root, 'grep_search', { pattern: '^needle$', regex: true }, controller.signal);
    expect(work.observed).toBeDefined();
    expect(work.observed).toBeLessThan(FILE_COUNT);
    expect(work.count).toBe(abort ? work.observed : FILE_COUNT);
    expect(textOf(result)).toBe('000-text.txt:1: needle');
    expect(result.details).toEqual({
      pattern: '^needle$', regex: true, files_searched: 1, files_matched: 1,
      matches: 1, hits: 1, skipped_binary: work.count, skipped_large: 1, skipped_unreadable: 1,
      skipped_linked: 0, truncated: false,
    });
    expect(hooks.workers).toBe(1);
    expect(hooks.terminations).toBe(1);
  });

  it('uses the time budget even before hitting the step limit', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'first.txt'), 'needle\n');
    writeFileSync(join(root, 'second.txt'), 'needle\n');
    vi.useFakeTimers({ toFake: ['performance'] });
    const work = observeWork(setImmediate);
    hooks.onOpen = (file) => {
      work.step();
      if (file === 'first.txt') vi.advanceTimersByTime(12);
    };

    const result = await runSearch(root, 'grep_search', { pattern: 'needle' });
    expect(work.observed).toBe(1);
    expect(work.count).toBe(2);
    expect(textOf(result)).toBe('first.txt:1: needle\nsecond.txt:1: needle');
  });

  it('does not yield for short low-cost searches', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'small.txt'), 'needle\n');
    // Freeze only the budget clock to keep this independent of disk/CI load.
    vi.useFakeTimers({ toFake: ['performance'] });
    let fired = false;
    const later = new Promise<void>((resolve) => {
      setImmediate(() => { fired = true; resolve(); });
    });

    expect(textOf(await runSearch(root, 'find_files', { pattern: '*.txt' }))).toBe('small.txt');
    expect(textOf(await runSearch(root, 'grep_search', { pattern: 'needle' }))).toBe('small.txt:1: needle');
    expect(fired).toBe(false);
    await later;
  });
});

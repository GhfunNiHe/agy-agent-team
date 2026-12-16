import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import lockfile from 'proper-lockfile';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { spillTextIfNeeded } from '../src/external/spill-store.js';

const MiB = 1024 * 1024;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'e4-spill-'));
  roots.push(root);
  const dir = join(root, '.agent-team', 'b1', 'spill');
  mkdirSync(dir, { recursive: true });
  const file = (id: string) => join(dir, `${id}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}.log`);
  function seed(id: string, mtime: number, bytes = 1): string {
    const target = file(id);
    writeFileSync(target, 'x');
    if (bytes !== 1) truncateSync(target, bytes);
    utimesSync(target, mtime, mtime);
    return target;
  }
  function spill(id: string, text = 'value', boardId = 'b1') {
    return spillTextIfNeeded({
      workspaceRoot: root, boardId, id, text, thresholdBytes: 1,
      redact: (value) => value.replaceAll('PRIVATE', '**'),
    });
  }
  return { root, dir, file, seed, spill };
}

describe('E4 P3-8 spill quotas', () => {
  it('serializes concurrent writes and evicts only the oldest managed logs above 128 files', async () => {
    const { root, dir, file, seed, spill } = fixture();
    const old = Array.from({ length: 128 }, (_, i) => seed(`log-${127 - i}`, 1000 + i));
    const unrelated = join(dir, 'notes.log');
    writeFileSync(unrelated, 'keep');
    utimesSync(unrelated, 1, 1);
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, file('junction'), 'junction');
    writeFileSync(join(outside, 'keep'), 'original');
    linkSync(join(outside, 'keep'), file('linked'));
    utimesSync(file('linked'), 1, 1);
    const ids = ['a', 'b', 'c', 'd'];
    const results = await Promise.all(ids.map((id) => spill(id)));
    expect(results.map((r) => r.spillPath)).toEqual(ids.map(file));
    expect(old.filter(existsSync)).toEqual(old.slice(4));
    expect(readdirSync(dir)).toHaveLength(128 + 3);
    expect(readFileSync(unrelated, 'utf8')).toBe('keep');
    expect(lstatSync(file('junction')).isSymbolicLink()).toBe(true);
    expect(lstatSync(file('linked')).nlink).toBe(2);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('original');
  });

  it('queues local writers before the process lock and recovers after a failed write', async () => {
    const { dir, file, spill } = fixture();
    const acquire = lockfile.lock;
    let active = 0;
    let peak = 0;
    const lock = vi.spyOn(lockfile, 'lock').mockImplementation(async (path, options) => {
      peak = Math.max(peak, ++active);
      const release = await acquire(path, options);
      return async () => { await release(); active--; };
    });
    try {
      const ids = ['a', 'b', 'c', 'd'];
      const results = await Promise.all(ids.map(id => spill(id)));
      expect(results.map(result => result.spillPath)).toEqual(ids.map(file));
      expect(lock).toHaveBeenCalledTimes(ids.length);
      expect(active).toBe(0);
      expect(peak).toBe(1);
      lock.mockRejectedValueOnce(new Error('lock unavailable'));
      const pair = await Promise.all(['first', 'second'].map(id => spill(id, 'PRIVATE text')));
      expect(pair.filter(r => r.spillPath)).toHaveLength(1);
      expect(pair.every(r => !r.text.includes('PRIVATE'))).toBe(true);
      expect(readdirSync(dir)).toHaveLength(5);
      expect((await spill('next')).spillPath).toBe(file('next'));
    } finally { lock.mockRestore(); }
  });

  it('counts redacted UTF-8 bytes and replaces the same id without double charging at 32 MiB', async () => {
    const { dir, file, seed, spill } = fixture();
    const oldest = seed('z', 1000, 3);
    const next = seed('a', 1001, 3);
    const keep = seed('keep', 1002, 32 * MiB - 11);
    seed('same', 999, 5);
    const saved = await spill('same', '汉PRIVATE');
    expect(saved.spillPath).toBe(file('same'));
    expect(readFileSync(file('same'), 'utf8')).toBe('汉**');
    expect(readdirSync(dir)).toHaveLength(4);
    expect((await spill('new', '汉字')).spillPath).toBe(file('new'));
    expect([oldest, next, keep].map(existsSync)).toEqual([false, false, true]);
    expect(readdirSync(dir)).toHaveLength(3);
  });

  it('falls back to a bounded redacted preview above 8 MiB without evicting saved output', async () => {
    const { dir, seed, spill } = fixture();
    const previous = seed('same', 1000);
    const result = await spill('same', 'PRIVATE' + 'x'.repeat(8 * MiB) + 'PRIVATE');
    expect(result.spilled).toBe(true);
    expect(result.spillPath).toBeUndefined();
    expect(result.relativeSpillPath).toBeUndefined();
    expect(result.text).toContain('could not be saved');
    expect(result.text).not.toContain('PRIVATE');
    expect(result.text.length).toBeLessThan(4096);
    expect(readFileSync(previous, 'utf8')).toBe('x');
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('falls back without touching a linked lock directory', async () => {
    const { dir, root, spill } = fixture();
    const destination = join(root, 'empty');
    mkdirSync(destination);
    symlinkSync(destination, `${dir}.lock`, 'junction');
    const result = await spill('new', 'PRIVATE');
    expect(result.spillPath).toBeUndefined();
    expect(result.text).not.toContain('PRIVATE');
    expect(lstatSync(`${dir}.lock`).isSymbolicLink()).toBe(true);
    expect(readdirSync(destination)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses linked destinations and a board id escaping its state directory', async () => {
    const { root, file, spill } = fixture();
    const original = join(root, 'original');
    writeFileSync(original, 'keep');
    linkSync(original, file('linked'));
    expect((await spill('linked')).spillPath).toBeUndefined();
    expect(lstatSync(original).nlink).toBe(2);
    expect((await spill('bad', 'value', '..')).spillPath).toBeUndefined();
    expect(existsSync(join(root, 'spill'))).toBe(false);
  });
});

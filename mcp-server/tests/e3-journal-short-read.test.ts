import * as nodeFs from 'node:fs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeJournalFs } from '../src/journal.js';
import { TaskBoard } from '../src/task-board.js';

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

function tempFile(contents: Buffer | string): string {
  const root = newWorkspace('agent-team-e3-journal-file-');
  const file = join(root, 'journal-fixture.txt');
  writeFileSync(file, contents);
  return file;
}

/** Wraps the real OS file reads with a seam that returns at most `maxBytes` per call. */
function shortReadFileSystem(maxBytes: number) {
  const state = { calls: 0 };
  const fs = createNodeJournalFs({
    readSync(fd, buffer, offset, length, position) {
      state.calls += 1;
      return nodeFs.readSync(fd, buffer, offset, Math.min(length, maxBytes), position);
    },
  });
  return { fs, state };
}

describe('P2-13 JournalFs short reads', () => {
  it('reassembles a multibyte UTF-8 payload from repeated short reads', () => {
    const text = '第一行\n😀 emoji 测试\n' + 'abcdefghij'.repeat(20) + '\n';
    const bytes = Buffer.byteLength(text, 'utf8');
    expect(bytes).toBeGreaterThan(100);
    const file = tempFile(Buffer.from(text, 'utf8'));
    const reader = shortReadFileSystem(3);

    expect(reader.fs.readFrom(file, 0, bytes)).toBe(text);
    expect(reader.state.calls).toBeGreaterThan(1);
  });

  it('honors byte position and reads to EOF across short chunks', () => {
    const buffer = Buffer.from('0123456789abcdefghij', 'utf8');
    const file = tempFile(buffer);
    const reader = shortReadFileSystem(2);

    expect(reader.fs.readFrom(file, 3, 6)).toBe('345678');
    expect(reader.state.calls).toBe(3);
    expect(reader.fs.readFrom(file, 4, 100)).toBe(buffer.subarray(4).toString('utf8'));
    expect(reader.state.calls).toBeGreaterThan(3);
  });

  it('keeps zero-length, partial-to-EOF and out-of-range reads unchanged', () => {
    const file = tempFile(Buffer.from('abcdef', 'utf8'));
    const zero = shortReadFileSystem(2);
    expect(zero.fs.readFrom(file, 0, 0)).toBe('');
    expect(zero.state.calls).toBe(0);

    const partial = shortReadFileSystem(2);
    expect(partial.fs.readFrom(file, 4, 10)).toBe('ef');
    expect(partial.state.calls).toBeGreaterThan(1);

    const atEof = shortReadFileSystem(2);
    expect(atEof.fs.readFrom(file, 6, 4)).toBe('');
    expect(atEof.state.calls).toBe(1);

    const pastEof = shortReadFileSystem(2);
    expect(pastEof.fs.readFrom(file, 100, 4)).toBe('');
    expect(pastEof.state.calls).toBe(1);
  });

  it('reads a complete journal through the injected short-read seam on board recovery', async () => {
    const workspaceRoot = newWorkspace('agent-team-e3-journal-board-');
    const seed = trackBoard(new TaskBoard({ workspaceRoot }));
    const created = await seed.createTask({ subject: 'Persisted after short reads', description: 'journal recovery payload' });
    await seed.close();

    const reader = shortReadFileSystem(5);
    const reopened = trackBoard(new TaskBoard({ workspaceRoot, fs: reader.fs }));
    const listed = await reopened.listTasks();
    expect(listed.total).toBe(1);
    expect(listed.tasks[0]).toMatchObject({ id: created.id, subject: created.subject, revision: created.revision });
    expect(reader.state.calls).toBeGreaterThan(1);
  });
});

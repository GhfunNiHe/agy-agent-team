import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Consumer {
  ready: Promise<void>;
  pending: number;
  run(): Promise<void>;
  stop(): Promise<void>;
  flush(): Promise<void>;
}
interface WakeOptions {
  directory: string;
  send: (conversation: string, prompt: string) => Promise<void>;
  debounceMs?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  now?: () => number;
}
const POLL_MS = 37_341;
const MAX_QUEUE_BYTES = 128 * 1024;
const CONVERSATION = '3f1c2b9e-7d4a-4c61-9b2e-5a6f70819243';
const SAME_MTIME = new Date('2025-01-01T00:00:00.000Z');
let createWakeConsumer: (options: WakeOptions) => Consumer;
let root: string;
const consumers: Consumer[] = [];

beforeAll(async () => {
  ({ createWakeConsumer } = await import(pathToFileURL(resolve(__dirname, '../../sidecars/team-wake/index.mjs')).href));
});
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'batch5-sidecar-'))); });
afterEach(async () => {
  try {
    await Promise.all(consumers.splice(0).map((consumer) => consumer.stop()));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

function write(path: string, contents: string | Buffer) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, contents);
  return path;
}
function overwriteByte(path: string, offset: number, byte: string) {
  const fd = fs.openSync(path, 'r+');
  try { expect(fs.writeSync(fd, Buffer.from(byte), 0, 1, offset)).toBe(1); }
  finally { fs.closeSync(fd); }
  fs.utimesSync(path, SAME_MTIME, SAME_MTIME);
}
function record(n: number, summary = 'fixture wake') {
  return {
    eventId: `evt_${String(n).padStart(26, '0')}`, conversationId: CONVERSATION, boardId: 'example',
    memberId: 'reviewer', kind: 'completed', createdAt: '2026-01-01T00:00:00.000Z', summary,
  };
}
const line = (value: ReturnType<typeof record>) => JSON.stringify(value) + '\n';
const queuePath = (directory = root) => join(directory, 'wake-queue.jsonl');
const statePath = (directory = root) => join(directory, 'wake-sidecar-state.json');
const readState = () => JSON.parse(fs.readFileSync(statePath(), 'utf8')) as { delivered: string[]; failed: string[] };
const recorder = () => vi.fn(async (_conversation: string, _prompt: string) => undefined);

async function startWake(options: Partial<WakeOptions> = {}) {
  const consumer = createWakeConsumer({ directory: root, pollIntervalMs: POLL_MS, debounceMs: 0, send: recorder(), ...options });
  consumers.push(consumer);
  void consumer.run().catch(() => undefined);
  await consumer.ready;
  return consumer;
}
function queueParseCount() {
  const parse = vi.spyOn(JSON, 'parse');
  return () => parse.mock.calls.filter(([text]) => typeof text === 'string' && text.startsWith('{"eventId":"evt_')).length;
}
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

describe('wake queue byte cache', () => {
  it('reads and compares the full 128 KiB each round but parses, decodes and scans coverage only once', async () => {
    const entries = Array.from({ length: 256 }, (_, n) => record(n, 'notice '.repeat(42)));
    const firstBytes = entries.map(line).join('');
    entries[0]!.summary += 'x'.repeat(MAX_QUEUE_BYTES - Buffer.byteLength(firstBytes));
    const path = write(queuePath(), entries.map(line).join(''));
    expect(fs.statSync(path).size).toBe(MAX_QUEUE_BYTES);
    write(statePath(), JSON.stringify({ version: 1, delivered: entries.map(({ eventId }) => eventId) }) + '\n');
    const parses = queueParseCount();
    const open = vi.spyOn(fs, 'openSync');
    const equals = vi.spyOn(Buffer.prototype, 'equals');
    const decode = vi.spyOn(Buffer.prototype, 'toString');
    const covers = vi.spyOn(Set.prototype, 'has');
    syncBuiltinESMExports();
    const largeDecodes = () => decode.mock.contexts.filter((buffer) => Buffer.isBuffer(buffer) && buffer.length === MAX_QUEUE_BYTES).length;
    const coverageChecks = covers.mock.calls; // Retain counts before Vitest assertions can themselves call Set.has.
    const eventChecks = () => coverageChecks.filter(([id]) => typeof id === 'string' && id.startsWith('evt_')).length;
    const send = recorder();
    const consumer = await startWake({ send });
    expect(parses()).toBe(entries.length);
    expect(largeDecodes()).toBe(1);
    const initialCoverageChecks = eventChecks();
    expect(initialCoverageChecks).toBe(entries.length);

    const rounds = 20;
    for (let n = 0; n < rounds; n++) await consumer.flush();
    expect(parses()).toBe(entries.length); // Before: (rounds + 1) * entries.length = 5,376 parses.
    expect(largeDecodes()).toBe(1);
    expect(eventChecks()).toBe(initialCoverageChecks);
    expect(equals.mock.calls.filter(([bytes]) => Buffer.isBuffer(bytes) && bytes.length === MAX_QUEUE_BYTES)).toHaveLength(rounds);
    const queueOpens = open.mock.calls.filter(([file]) => file === path);
    expect(queueOpens).toHaveLength(rounds + 1);
    if (process.platform !== 'win32') {
      const required = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
      expect(queueOpens.every(([, flags]) => (Number(flags) & required) === required)).toBe(true);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('delivers a one-byte in-place event ID change despite an unchanged size, inode and mtime', async () => {
    const original = record(1);
    const contents = line(original);
    const path = write(queuePath(), contents);
    fs.utimesSync(path, SAME_MTIME, SAME_MTIME);
    const before = fs.statSync(path, { bigint: true });
    const send = recorder();
    const parses = queueParseCount();
    const consumer = await startWake({ send });
    await consumer.flush();
    overwriteByte(path, contents.indexOf(original.eventId) + original.eventId.length - 1, '2');
    const after = fs.statSync(path, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    await consumer.flush();
    await consumer.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(parses()).toBe(2);
    expect(readState().delivered).toEqual([original.eventId, record(2).eventId]);
  });

  it.each(['missing', 'truncated', 'over limit', 'hard-linked'] as const)('invalidates cached events on a %s queue', async (kind) => {
    const original = line(record(1));
    const path = write(queuePath(), original);
    const send = recorder();
    const parses = queueParseCount();
    const consumer = await startWake({ send });
    await consumer.flush();
    expect(parses()).toBe(1);
    if (kind === 'missing') fs.unlinkSync(path);
    else if (kind === 'truncated') write(path, line(record(2)) + '{"unfinished":');
    else if (kind === 'hard-linked') {
      fs.unlinkSync(path);
      fs.linkSync(write(join(root, 'alias'), line(record(2))), path);
    } else write(path, Buffer.concat([Buffer.from(line(record(2))), Buffer.alloc(MAX_QUEUE_BYTES, 0x0a)]));
    await consumer.flush();
    expect(parses()).toBe(1); // The otherwise valid prefix was not decoded into events.
    expect(send).toHaveBeenCalledTimes(1);
    expect(consumer.pending).toBe(0);

    if (kind === 'hard-linked') fs.unlinkSync(path);
    write(path, original);
    await consumer.flush();
    expect(parses()).toBe(2); // The exact same bytes must be parsed again, not reused.
    expect(send).toHaveBeenCalledTimes(1);
    write(path, original + line(record(2)));
    await consumer.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(readState().delivered).toEqual([record(1).eventId, record(2).eventId]);
  });

  it('dispatches due pending work and prunes a failure recorded after an absent queue has settled', async () => {
    let time = Date.now();
    const deliver = gate();
    const send = recorder().mockImplementation(async () => { await deliver.wait; throw new Error('fixture failure'); });
    const path = write(queuePath(), line(record(1)));
    const consumer = await startWake({ send, now: () => time, debounceMs: 10, maxAttempts: 1 });
    try {
      time += 9;
      await consumer.flush();
      expect(consumer.pending).toBe(1);
      expect(send).not.toHaveBeenCalled();
      time++;
      write(path, '{"truncated":');
      await consumer.flush();
      expect(send).not.toHaveBeenCalled();
      write(path, line(record(1)));
      const sending = consumer.flush();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      fs.unlinkSync(path);
      const absent = consumer.flush();
      await Promise.resolve(); // flush has observed the missing queue but still waits for the active send.
      deliver.release();
      await Promise.all([absent, sending]);
      expect(readState()).toMatchObject({ failed: [record(1).eventId], delivered: [] });
      expect(JSON.parse(fs.readFileSync(join(root, 'dead-letter.jsonl'), 'utf8'))).toMatchObject({
        eventIds: [record(1).eventId], attempts: 1, category: 'unclassified',
      });
      await consumer.flush(); // Same missing version: the late failure must invalidate the fast path.
      await consumer.stop();
      expect(readState()).toMatchObject({ failed: [], delivered: [] });
      expect(send).toHaveBeenCalledOnce();
    } finally { deliver.release(); }
  });

  it('does not share identical queue bytes or coverage across two consumers', async () => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    const original = line(record(1));
    write(queuePath(first), original);
    write(queuePath(second), original);
    const parses = queueParseCount();
    const sendFirst = recorder();
    const sendSecond = recorder();
    const a = await startWake({ directory: first, send: sendFirst });
    const b = await startWake({ directory: second, send: sendSecond });
    for (let round = 0; round < 3; round++) await Promise.all([a.flush(), b.flush()]);
    expect(parses()).toBe(2);
    expect(sendFirst).toHaveBeenCalledOnce();
    expect(sendSecond).toHaveBeenCalledOnce();
    write(queuePath(first), line(record(2)));
    await Promise.all([a.flush(), b.flush()]);
    expect(parses()).toBe(3);
    expect(sendFirst).toHaveBeenCalledTimes(2);
    expect(sendSecond).toHaveBeenCalledOnce();
  });
});

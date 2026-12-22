import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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
interface WebServer {
  start(): Promise<{ url: string }>;
  close(): Promise<void>;
}

const POLL_MS = 37_341;
const MAX_QUEUE_BYTES = 128 * 1024;
const CONVERSATION = '3f1c2b9e-7d4a-4c61-9b2e-5a6f70819243';
const SAME_MTIME = new Date('2025-01-01T00:00:00.000Z');
let createWakeConsumer: (options: WakeOptions) => Consumer;
let createSidecarWebServer: (options: Record<string, unknown>) => WebServer;
let root: string;
const consumers: Consumer[] = [];
const servers: WebServer[] = [];
const streams: Stream[] = [];

beforeAll(async () => {
  ({ createWakeConsumer } = await import(pathToFileURL(resolve(__dirname, '../../sidecars/team-wake/index.mjs')).href));
  ({ createSidecarWebServer } = await import(pathToFileURL(resolve(__dirname, '../../sidecars/team-wake/web-ui.mjs')).href));
});
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'batch5-sidecar-'))); });
afterEach(async () => {
  try {
    const opened = streams.splice(0);
    for (const stream of opened) stream.abort();
    await Promise.all([
      ...opened.map(({ done }) => done),
      ...consumers.splice(0).map((consumer) => consumer.stop()),
      ...servers.splice(0).map((server) => server.close()),
    ]);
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

interface StreamEvent { name: string; data: Record<string, unknown> }
interface Stream {
  events: StreamEvent[];
  abort(): void;
  ended: boolean;
  error: unknown;
  done: Promise<void>;
}
function openStream(url: string, scope: Record<string, string>): Stream {
  const controller = new AbortController();
  const events: StreamEvent[] = [];
  const stream: Stream = { events, abort: () => controller.abort(), ended: false, error: undefined, done: Promise.resolve() };
  stream.done = (async () => {
    try {
      const response = await fetch(`${url}/api/events?${new URLSearchParams(scope)}`, { signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`Unexpected SSE status: ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
          const [, name, data] = /^event: (.+)\ndata: (.+)$/u.exec(buffer.slice(0, end)) ?? [];
          if (name !== undefined && data !== undefined) events.push({ name, data: JSON.parse(data) });
          buffer = buffer.slice(end + 2);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) stream.error = error;
    } finally { stream.ended = true; }
  })();
  streams.push(stream);
  return stream;
}
async function waitEvent(stream: Stream, name: string, predicate: (data: StreamEvent['data']) => boolean = () => true) {
  let event: StreamEvent | undefined;
  await vi.waitFor(() => {
    expect(stream.error).toBeUndefined();
    event = stream.events.find((entry) => entry.name === name && predicate(entry.data));
    expect(event).toBeDefined();
  });
  return event!.data;
}

async function startWeb(options: Record<string, unknown> = {}) {
  const theme = join(root, 'themes');
  write(join(theme, 'app_storage.json'), '{"theme":"dark"}');
  const server = createSidecarWebServer({
    home: root, hostThemeDirs: [theme], htmlPath: join(root, 'unused.html'), heartbeatMs: 60_000,
    bridge: { isWorkspaceAuthorized: () => true }, ...options,
  });
  servers.push(server);
  return server.start();
}

const configDir = () => join(root, '.gemini', 'config', 'agent-team');
const boardsDir = (workspace: string) => join(workspace, '.agent-team');

describe('asynchronous Web UI signatures', () => {
  it('broadcasts board-local changes and each global signature change to the right scopes', async () => {
    const workspace = join(root, 'workspace');
    const state = boardsDir(workspace);
    const firstBoard = write(join(state, 'first', 'journal'), 'first');
    write(join(state, 'second', 'journal'), 'second');
    const { url } = await startWeb({ pollMs: 35 });
    const a = openStream(url, { workspace, board_id: 'first' });
    const b = openStream(url, { workspace, board_id: 'second' });
    const global = openStream(url, {});
    const listeners = [a, b, global];
    await Promise.all(listeners.map((stream) => waitEvent(stream, 'host_theme')));
    write(firstBoard, 'changed length');
    expect(await waitEvent(a, 'snapshot_changed')).toMatchObject({ workspace_root: workspace, board_id: 'first' });
    fs.mkdirSync(join(state, 'third'));
    for (const stream of [a, b]) {
      expect(await waitEvent(stream, 'boards_changed')).toMatchObject({ workspace_root: workspace, boards: ['first', 'second', 'third'] });
    }
    const globalChanges = (stream: Stream) => stream.events.filter(({ name, data }) => name === 'boards_changed' && data.global === true);
    for (const [i, file] of ['recent-boards.json', 'active-workspace.json', join('runtime-control', 'fixture.json')].entries()) {
      write(join(configDir(), file), '{}');
      await vi.waitFor(() => listeners.forEach((stream) => expect(globalChanges(stream)).toHaveLength(i + 1)));
    }
    expect(globalChanges(global).at(-1)?.data).toMatchObject({ workspace_root: null, boards: [] });
    expect(b.events.some(({ name }) => name === 'snapshot_changed')).toBe(false);
    expect(listeners.every((stream) => !stream.ended)).toBe(true);
  });

  it('bounds concurrent stats, keeps HTTP responsive, and drops reads for revoked or disconnected clients', async () => {
    const workspaces = [join(root, 'revoked'), join(root, 'disconnected')];
    const parent = workspaces.map((workspace) => join(boardsDir(workspace), 'first'));
    const files = 70;
    for (const dir of parent) for (let i = 0; i < files; i++) write(join(dir, String(i).padStart(3, '0')), 'initial');
    const recentPath = write(join(configDir(), 'recent-boards.json'), '{}');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clearing = vi.spyOn(globalThis, 'clearInterval');
    const syncStat = vi.spyOn(fs, 'statSync');
    const syncReadDir = vi.spyOn(fs, 'readdirSync');
    // This test drives exactly one poll per scope, independent of OS watcher timings.
    vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
    const allowed = new Set(workspaces);
    const native = vi.fn(async () => []);
    const originalStat = fs.promises.stat;
    const held = gate();
    let block = false;
    const starts = [0, 0];
    let globalReads = 0;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (path, options) => {
      if (block && path === recentPath) globalReads++;
      const index = parent.findIndex((dir) => typeof path === 'string' && dirname(path) === dir);
      const heldStat = block && index >= 0;
      if (heldStat) {
        starts[index] = (starts[index] ?? 0) + 1;
        await held.wait;
      }
      const info = await originalStat(path, options);
      // Vary the fingerprint without triggering an independent fs.watch round.
      if (heldStat && typeof info.size === 'number') info.size++;
      return info;
    });
    syncBuiltinESMExports();
    try {
      const { url } = await startWeb({
        pollMs: POLL_MS,
        bridge: { isWorkspaceAuthorized: (workspace: string) => allowed.has(workspace), readNativeSubagentActivity: native },
      });
      const revoked = openStream(url, { workspace: workspaces[0]!, board_id: 'first' });
      await waitEvent(revoked, 'host_theme');
      const disconnected = openStream(url, { workspace: workspaces[1]!, board_id: 'first' });
      await waitEvent(disconnected, 'host_theme');
      const polls = intervals.mock.calls.flatMap(([callback, ms], i) => ms === POLL_MS
        ? [{ tick: () => callback(), handle: intervals.mock.results[i]!.value }] : []);
      expect(polls).toHaveLength(2);
      native.mockClear();
      block = true;
      // The stat promises are held without blocking the JS thread.
      polls.forEach(({ tick }) => tick());
      await vi.waitFor(() => expect(starts).toEqual([64, 64]));
      expect(globalReads).toBe(2);
      expect((await fetch(`${url}/health`)).status).toBe(200);
      expect(starts).toEqual([64, 64]);

      allowed.delete(workspaces[0]!);
      disconnected.abort();
      await vi.waitFor(() => expect(clearing).toHaveBeenCalledWith(polls[1]!.handle));
      held.release();
      expect(await waitEvent(revoked, 'boards_changed')).toEqual({ boards: [], global: true, at: expect.any(String) });
      await Promise.all([revoked.done, disconnected.done]);
      await vi.waitFor(() => expect(starts).toEqual([files, files]));
      expect(native).not.toHaveBeenCalled();
      expect(syncStat.mock.calls.some(([path]) => typeof path === 'string' && path.startsWith(root)
        && path !== join(root, 'unused.html'))).toBe(false);
      expect(syncReadDir.mock.calls.some(([path]) => typeof path === 'string' && path.startsWith(root))).toBe(false);
      expect(revoked.events.map(({ name }) => name)).toEqual(['ready', 'host_theme', 'boards_changed']);
      expect(disconnected.events.map(({ name }) => name)).toEqual(['ready', 'host_theme']);
    } finally { held.release(); }
  });
});

describe('task board HTML cache', () => {
  it('hits steady-state cache, refreshes fixed-mtime edits, and preserves one distinct token per server', async () => {
    const source = '<html><head></head><body>version-A</body></html>';
    const htmlPath = write(join(root, 'ui.html'), source);
    fs.utimesSync(htmlPath, SAME_MTIME, SAME_MTIME);
    await sleep(60); // Wait past the Windows writing window for the warm-cache assertion.
    const reads = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    const readsOfHtml = () => reads.mock.calls.filter(([path]) => path === htmlPath).length;
    const { url } = await startWeb({ htmlPath });
    const first = await fetch(url);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    const initial = await first.text();
    const tokens = (text: string) => [...text.matchAll(/<meta name="agent-team-token" content="([a-f0-9]{64})">/gu)].map((m) => m[1]);
    expect(tokens(initial)).toHaveLength(1);
    expect((await (await fetch(url)).text()) === initial).toBe(true);
    const head = await fetch(url, { method: 'HEAD' });
    expect(await head.text()).toBe('');
    expect(Number(head.headers.get('content-length'))).toBe(Buffer.byteLength(initial));
    expect(readsOfHtml()).toBe(1);

    const before = fs.statSync(htmlPath, { bigint: true });
    overwriteByte(htmlPath, source.indexOf('version-A') + 'version-'.length, 'B');
    const after = fs.statSync(htmlPath, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    const updated = await (await fetch(url)).text();
    expect(updated.includes('version-B')).toBe(true);
    expect(tokens(updated)).toHaveLength(1);
    expect(tokens(updated)[0] === tokens(initial)[0]).toBe(true);
    expect(readsOfHtml()).toBe(2);

    const second = await startWeb({ htmlPath });
    const other = await (await fetch(second.url)).text();
    expect(other.includes('version-B')).toBe(true);
    expect(tokens(other)).toHaveLength(1);
    expect(tokens(other)[0] !== tokens(initial)[0]).toBe(true);
    expect(fs.readFileSync(htmlPath, 'utf8')).toBe(source.replace('version-A', 'version-B'));
    fs.unlinkSync(htmlPath);
    expect((await fetch(url)).status).toBe(503);
  });
});

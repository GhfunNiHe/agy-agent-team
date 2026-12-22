import { type BigIntStats, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ACTIVITY_FILE_NAME, MAX_ACTIVITY_BYTES, MAX_ACTIVITY_MEMBERS, readBoardActivity, updateBoardActivity, type ActivityDocument, type ActivityMember, type ActivityState } from '../src/activity.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { BoardState, MemberRecord } from '../src/external/runtime-state.js';
import type { TaskBoard } from '../src/task-board.js';
import type { TeamTask } from '../src/types.js';
import { boardSummaryCacheStats, resetBoardSummaryCachesForTest, scanWorkspaceBoards } from '../src/ui/board-recovery.js';
import { appendBounded, MAX_QUEUE_BYTES, MAX_QUEUE_EVENTS, readWakeConsumerHealth, SIDECAR_CONFIG_FILE_NAME, sidecarEnabled, TEAM_WAKE_SIDECAR_ID, WAKE_CONSUMER_STATE_FILE_NAME, WAKE_QUEUE_FILE_NAME, type WakeEvent } from '../src/wake-queue.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof fsp>() }));
const realFs = await vi.importActual<typeof fsp>('node:fs/promises');
const AT = '2026-09-18T10:00:00.000Z';
const STATE = '.agent-team';
const BOARD = 'board-fixture';
const CONVERSATION = 'a0000000-0000-4000-8000-000000000000';
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'team-batch4-runtime-')));
  resetBoardSummaryCachesForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetBoardSummaryCachesForTest();
  rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Even ctime is frozen in these tests: a metadata-only cache cannot pass on
// platforms where ctime would normally distinguish the in-place edits for us.
function freezeFileTimes(files: readonly string[]) {
  const before = new Map(files.map((file) => [file, lstatSync(file, { bigint: true })]));
  const freeze = (stat: BigIntStats, file: string) => {
    const old = before.get(file);
    if (old !== undefined) Object.assign(stat, { mtimeNs: old.mtimeNs, ctimeNs: old.ctimeNs });
    return stat;
  };
  vi.spyOn(fsp, 'lstat').mockImplementation((async (file: string, options?: { bigint: boolean }) => {
    if (options?.bigint) return freeze(await realFs.lstat(file, { bigint: true }), file);
    return realFs.lstat(file);
  }) as typeof fsp.lstat);
  vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await realFs.open(file, flags, mode);
    const name = String(file);
    if (before.has(name)) {
      const stat = handle.stat.bind(handle);
      handle.stat = (async (options?: { bigint: boolean }) => options?.bigint
        ? freeze(await stat({ bigint: true }), name)
        : stat()) as typeof handle.stat;
    }
    return handle;
  });
}

function overwriteSameLength(file: string, next: string) {
  const before = lstatSync(file);
  expect(Buffer.byteLength(next)).toBe(before.size);
  writeFileSync(file, next);
  utimesSync(file, before.atime, before.mtime);
  expect(lstatSync(file).ino).toBe(before.ino);
}

function wakeEvent(id: number, summary = 'before'): WakeEvent {
  return { eventId: 'evt_' + String(id).padStart(25, '0'), conversationId: CONVERSATION,
    boardId: BOARD, memberId: 'ext:worker', kind: 'message', summary, createdAt: AT };
}

function wakeFixture() {
  const config = join(root, '.gemini', 'config');
  const dir = join(config, 'agent-team');
  mkdirSync(dir, { recursive: true });
  expect(TEAM_WAKE_SIDECAR_ID).not.toBeNull();
  writeFileSync(join(config, SIDECAR_CONFIG_FILE_NAME), JSON.stringify({ sidecars: { [TEAM_WAKE_SIDECAR_ID!]: { enabled: true } } }));
  const queue = join(dir, WAKE_QUEUE_FILE_NAME);
  const consumer = join(dir, WAKE_CONSUMER_STATE_FILE_NAME);
  const stateText = (pid: number) => JSON.stringify({ heartbeatAt: AT, pid,
    lastFailure: { at: AT, category: 'fixture', eventIds: [wakeEvent(1).eventId] },
  });
  writeFileSync(queue, JSON.stringify(wakeEvent(1)) + '\n');
  writeFileSync(consumer, stateText(100));
  return { queue, consumer, stateText, health: () => readWakeConsumerHealth({ home: root, clock: { now: () => new Date(AT) } }) };
}

function slowAppend(previous: readonly WakeEvent[], record: WakeEvent): WakeEvent[] {
  const events: WakeEvent[] = [];
  const seen = new Set([record.eventId]);
  for (let i = previous.length - 1; i >= 0 && events.length < MAX_QUEUE_EVENTS - 1; i--) {
    const row = previous[i]!;
    if (seen.has(row.eventId)) continue;
    seen.add(row.eventId);
    events.unshift(row);
  }
  events.push(record);
  while (events.length > 1 && Buffer.byteLength(events.map((row) => JSON.stringify(row)).join('\n') + '\n') > MAX_QUEUE_BYTES) events.shift();
  return events;
}

describe('wake queue bounded I/O and parsing', () => {
  it('opens the queue and heartbeat concurrently through asynchronous handles', async () => {
    const { queue, consumer, health } = wakeFixture();
    const gate = deferred();
    const started = new Set<string>();
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const name = String(file);
      if (name === queue || name === consumer) {
        started.add(name);
        await gate.promise;
      }
      return realFs.open(file, flags, mode);
    });
    expect(sidecarEnabled(root)).toBe(true); // The original synchronous API remains synchronous.
    const reading = health();
    try {
      await vi.waitFor(() => expect(started).toEqual(new Set([queue, consumer])));
    } finally {
      gate.resolve();
      await reading;
    }
    expect(await reading).toMatchObject({ enabled: true, ready: true, pending: 1, pid: 100 });
  });

  it('reuses isolated parses, rehashes both raw files, and rejects a replaced or non-private leaf', async () => {
    const { queue, consumer, health, stateText } = wakeFixture();
    freezeFileTimes([queue, consumer]);
    const parse = vi.spyOn(JSON, 'parse');
    const dataParses = () => parse.mock.calls.filter(([text]) => typeof text === 'string'
      && (text.includes('"eventId":') || text.includes('"heartbeatAt":'))).length;
    const first = await health();
    expect(dataParses()).toBe(2);
    first.unconfirmed[0]!.summary = 'local mutation';
    first.last_failure!.event_ids.push('local mutation');
    const warm = await health();
    expect(dataParses()).toBe(2);
    expect(warm.unconfirmed[0]!.summary).toBe('before');
    expect(warm.last_failure!.event_ids).toEqual([wakeEvent(1).eventId]);
    overwriteSameLength(queue, JSON.stringify(wakeEvent(1, 'after!')) + '\n');
    overwriteSameLength(consumer, stateText(200));
    expect(await health()).toMatchObject({ pid: 200, unconfirmed: [{ summary: 'after!' }] });
    expect(dataParses()).toBe(4);

    renameSync(queue, queue + '.old');
    writeFileSync(queue, JSON.stringify(wakeEvent(2, 'latest')) + '\n');
    expect(await health()).toMatchObject({ cursor: wakeEvent(2).eventId });
    linkSync(consumer, consumer + '.hardlink');
    unlinkSync(queue);
    expect(await health()).toMatchObject({ status: 'starting', unconfirmed: [] });
  });

  it('matches count, UTF-8 byte boundaries, newest duplicates and the single oversized exception in linear serialization work', () => {
    const newest = wakeEvent(999, 'newest');
    const many = Array.from({ length: 10_000 }, (_, i) => wakeEvent(i % 430, '🌍及\n'.repeat((i % 10) * 27)));
    const cases = [[], many, many.slice(0, 16), Array.from({ length: 350 }, (_, i) => wakeEvent(i))];
    const exact = { ...newest, summary: '' };
    exact.summary = 'a'.repeat(MAX_QUEUE_BYTES - Buffer.byteLength(JSON.stringify(exact)) - Buffer.byteLength(JSON.stringify(wakeEvent(1))) - 2);
    expect(appendBounded([wakeEvent(1)], exact)).toHaveLength(2);
    expect(appendBounded([wakeEvent(1)], { ...exact, summary: exact.summary + 'a' })).toHaveLength(1);
    expect(appendBounded(many, { ...newest, summary: '漢'.repeat(MAX_QUEUE_BYTES) })).toEqual(slowAppend(many, { ...newest, summary: '漢'.repeat(MAX_QUEUE_BYTES) }));
    for (const rows of cases) expect(appendBounded(rows, newest)).toEqual(slowAppend(rows, newest));
    const expected = slowAppend(many, newest);
    const stringify = vi.spyOn(JSON, 'stringify');
    const actual = appendBounded(many, newest);
    const serializations = stringify.mock.calls.length;
    stringify.mockRestore();
    expect(actual).toEqual(expected);
    expect(serializations).toBeLessThanOrEqual(MAX_QUEUE_EVENTS);
    expect(Buffer.byteLength(actual.map((row) => JSON.stringify(row)).join('\n') + '\n')).toBeLessThanOrEqual(MAX_QUEUE_BYTES);
    const measure = (run: typeof appendBounded) => {
      const start = performance.now();
      for (let i = 0; i < 6; i++) run(many, newest);
      return performance.now() - start;
    };
    console.info(`[batch4 wake] 6 appends to 10k rows: baseline=${measure(slowAppend).toFixed(2)} ms, linear=${measure(appendBounded).toFixed(2)} ms (${serializations} serializations/append)`);
  });
});

function activityMember(overrides: Partial<ActivityMember> = {}): ActivityMember {
  return { member_id: 'ext:worker', label: 'Worker', kind: 'external', role: 'worker', state: 'thinking',
    state_at: AT, updated_at: AT, logs: [{ at: AT, label: 'original log', state: 'thinking' }], ...overrides };
}

function activityFixture() {
  const directory = join(root, STATE, BOARD);
  mkdirSync(directory, { recursive: true });
  return { directory, file: join(directory, ACTIVITY_FILE_NAME) };
}

describe('activity parse cache', () => {
  it('normalizes fresh isolated values against the current caller redactor on a cache hit', async () => {
    const { file } = activityFixture();
    const unredacted = 'fixture-alpha-' + 'm'.repeat(320) + '-fixture-beta';
    const fixtureText = (alias: string) => JSON.stringify({ board_id: BOARD, updated_at: AT,
      members: [activityMember({ model_alias: alias, usage_by_model: [{ model_alias: alias, protocol: 'openai-completions',
        requests: 1, input_tokens: 2, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 5, priced: false }] })],
    });
    writeFileSync(file, fixtureText(unredacted));
    freezeFileTimes([file]);
    const parse = vi.spyOn(JSON, 'parse');
    const parses = () => parse.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('"board_id":"' + BOARD + '"')).length;
    let active = 'fixture-alpha';
    let replacement = 'caller-one';
    const redact = (text: string) => text.includes(active) ? replacement : text;
    const read = () => readBoardActivity(root, STATE, BOARD, redact);
    const first = await read();
    expect(first?.members[0]?.model_alias).toBe('caller-one');
    expect(first?.members[0]?.usage_by_model?.[0]?.model_alias).toBe('caller-one');
    first!.members[0]!.logs[0]!.label = 'local mutation';
    first!.members[0]!.usage_by_model![0]!.requests = 77;
    active = 'fixture-beta';
    replacement = 'rotated-caller';
    const next = await read();
    expect(parses()).toBe(1);
    expect(next?.members[0]).toMatchObject({ model_alias: 'rotated-caller',
      logs: [{ label: 'original log' }], usage_by_model: [{ model_alias: 'rotated-caller', requests: 1 }] });
    expect((await readBoardActivity(root, STATE, BOARD))?.members[0]?.model_alias).toBeUndefined();
    expect(parses()).toBe(1);

    active = 'fixture-omega';
    replacement = 'rewritten-caller';
    overwriteSameLength(file, fixtureText(unredacted.replace('alpha', 'omega')));
    expect((await read())?.members[0]?.model_alias).toBe('rewritten-caller');
    expect(parses()).toBe(2);
  });

  it('does not serve a warmed entry through a redirected directory or hardlinked leaf', async () => {
    const { directory, file } = activityFixture();
    writeFileSync(file, JSON.stringify({ board_id: BOARD, members: [activityMember()] }));
    const read = () => readBoardActivity(root, STATE, BOARD);
    expect(await read()).not.toBeNull();
    linkSync(file, file + '.hardlink');
    expect(await read()).toBeNull();
    unlinkSync(file + '.hardlink');
    expect(await read()).not.toBeNull();
    renameSync(directory, join(root, 'redirected'));
    symlinkSync(join(root, 'redirected'), directory, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await read()).toBeNull();
  });

  it('fits multibyte activity using the previous oldest-message/last-member trim order', async () => {
    const { file } = activityFixture();
    const members = Array.from({ length: MAX_ACTIVITY_MEMBERS }, (_, i) => activityMember({
      member_id: `ext:${String(i).padStart(3, '0')}`, label: '畫'.repeat(128),
      logs: Array.from({ length: 10 }, () => ({ at: AT, state: 'thinking', label: '音'.repeat(62), tool: '測'.repeat(62) })),
    }));
    const messages = [{ at: AT, from: 'ext:worker', to: 'lead' }];
    const original: ActivityDocument = { version: 1, board_id: BOARD, updated_at: AT, members, messages };
    const expected = structuredClone(original);
    while (Buffer.byteLength(JSON.stringify(expected) + '\n') > MAX_ACTIVITY_BYTES) {
      const last = expected.members.at(-1)!;
      if (expected.messages.length > 0) expected.messages.shift();
      else if (last.logs.length > 0) last.logs.shift();
      else expected.members.pop();
    }
    expect(expected.members.length).toBeLessThan(members.length);
    await updateBoardActivity({ workspaceRoot: root, stateDir: STATE, boardId: BOARD }, (document) => { Object.assign(document, original); });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(expected);
  });
});

interface RuntimeActivitySeam {
  noteActivity(record: MemberRecord, state: ActivityState, tool?: string): void;
  boardState(board: TaskBoard): BoardState;
  writeActivity(state: BoardState): Promise<void>;
  flushActivity(state: BoardState): Promise<void>;
  queueWake(record: MemberRecord, kind: 'message', text: string): Promise<void>;
  activityTimers: Map<BoardState, NodeJS.Timeout>;
}

it('batches routine runtime states; critical states, observers and shutdown cancel the unref’d timer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const runtime = new ExternalRuntime({ policyText: 'Use fixture policy only.', env: {} });
  const seam = runtime as unknown as RuntimeActivitySeam;
  const board = { workspaceRoot: root, stateDir: join(root, STATE), boardId: BOARD } as TaskBoard;
  const state = seam.boardState(board);
  const record = { state, memberId: 'ext:worker', activityLogs: [], redact: (text: string) => text } as unknown as MemberRecord;
  const written: ActivityState[] = [];
  const writes = vi.spyOn(seam, 'writeActivity').mockImplementation(async () => { written.push(record.activityState); });
  const active = () => seam.noteActivity(record, 'thinking');
  try {
    active();
    const timer = seam.activityTimers.get(state);
    expect(timer?.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    for (let i = 0; i < 100; i++) seam.noteActivity(record, 'reading', 'read_file');
    expect(record.activityLogs).toHaveLength(10);
    expect(seam.activityTimers.get(state)).toBe(timer);
    await vi.advanceTimersByTimeAsync(39);
    expect(writes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(['reading']);
    expect(vi.getTimerCount()).toBe(0);

    for (const critical of ['completed', 'error', 'blocked', 'idle'] as const) {
      active();
      seam.noteActivity(record, critical);
      expect(seam.activityTimers.size).toBe(0);
      await state.activityChain;
      expect(written.at(-1)).toBe(critical);
    }
    for (const operation of [
      () => seam.flushActivity(state),
      () => runtime.status(board),
      () => seam.queueWake(record, 'message', 'fixture notice'),
      () => expect(runtime.kill(board, 'ext:missing')).rejects.toMatchObject({ code: 'TEAM_EXTERNAL_MEMBER_NOT_FOUND' }),
      () => runtime.close(),
    ]) {
      active();
      const count = writes.mock.calls.length;
      const settled = operation();
      expect(seam.activityTimers.size).toBe(0);
      await settled;
      expect(writes).toHaveBeenCalledTimes(count + 1);
    }
    expect(vi.getTimerCount()).toBe(0);
    const count = writes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toHaveBeenCalledTimes(count);
  } finally {
    await runtime.close();
  }
});

function journalLine(id: number): string {
  const task: TeamTask = { id: `task-${id}`, subject: `Item ${id}`, description: 'Fixture', ownerId: null,
    ownerName: null, status: 'pending', revision: 1, blockedBy: [], writeScopes: [], createdAt: AT, updatedAt: AT };
  return JSON.stringify({ v: 1, type: 'task', at: AT, task }) + '\n';
}

function boardFixtures(count: number, lines = 1): string[] {
  const names = Array.from({ length: count }, (_, i) => `board-${String(i).padStart(2, '0')}`);
  const body = Array.from({ length: lines }, (_, i) => journalLine(i + 1)).join('');
  for (const board of names.slice().reverse()) {
    const dir = join(root, STATE, board);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'journal.jsonl');
    writeFileSync(file, body);
    utimesSync(file, new Date(AT), new Date(AT));
  }
  return names;
}

describe('board recovery concurrency', () => {
  it('bounds concurrent journal I/O and preserves sorted, cacheable output regardless of completion order', async () => {
    const names = boardFixtures(12);
    let active = 0;
    let peak = 0;
    let serial = true;
    let tail = Promise.resolve();
    let parallelOpens = 0;
    const parallelGate = deferred();
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (basename(String(file)) !== 'journal.jsonl') return realFs.open(file, flags, mode);
      const openJournal = async () => {
        peak = Math.max(peak, ++active);
        try {
          if (!serial && ++parallelOpens <= 4) {
            if (parallelOpens === 4) parallelGate.resolve();
            await parallelGate.promise;
          }
          await delay(String(file).includes('board-00') ? 18 : 12);
          return await realFs.open(file, flags, mode);
        } finally { active -= 1; }
      };
      if (!serial) return openJournal();
      const open = tail.then(openJournal);
      tail = open.then(() => undefined);
      return open;
    });
    const scan = () => scanWorkspaceBoards(root, STATE, new AbortController().signal);
    let start = performance.now();
    const baseline = await scan();
    const serialMs = performance.now() - start;
    expect(peak).toBe(1);
    resetBoardSummaryCachesForTest();
    serial = false;
    start = performance.now();
    const scanning = scan();
    try {
      await vi.waitFor(() => expect(peak).toBe(4));
    } finally {
      parallelGate.resolve();
      await scanning;
    }
    const boards = await scanning;
    const parallelMs = performance.now() - start;
    expect(peak).toBe(4);
    expect(boards).toEqual(baseline);
    expect(boards.map((board) => board.board_id)).toEqual(names);
    expect(await scan()).toEqual(boards);
    expect(boardSummaryCacheStats().journal.hits).toBe(names.length);
    console.info(`[batch4 board scan] ${names.length} cold boards with controlled journal-open latency: serialized=${serialMs.toFixed(2)} ms, parallel=${parallelMs.toFixed(2)} ms (peak=${peak})`);
  });

  it('stops scheduling more boards on abort and stops replay after a pending journal read', async () => {
    boardFixtures(12, 1400);
    const controller = new AbortController();
    const journalReads = new Map<string, number>();
    const opens = vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await realFs.open(file, flags, mode);
      const name = String(file);
      if (basename(name) === 'journal.jsonl') {
        const read = handle.read.bind(handle);
        handle.read = ((...args: [Buffer, number, number, number]) => {
          journalReads.set(name, (journalReads.get(name) ?? 0) + 1);
          controller.abort();
          return read(...args);
        }) as typeof handle.read;
      }
      return handle;
    });
    expect(await scanWorkspaceBoards(root, STATE, controller.signal)).toEqual([]);
    expect(journalReads.size).toBeGreaterThan(0);
    expect([...journalReads.values()]).toEqual([...journalReads.values()].map(() => 1));
    expect(opens.mock.calls.filter(([file]) => basename(String(file)) === 'journal.jsonl').length).toBeLessThanOrEqual(4);
    const checks = vi.spyOn(fsp, 'lstat');
    expect(await scanWorkspaceBoards(root, STATE, controller.signal)).toEqual([]);
    expect(checks).not.toHaveBeenCalled();
  });
});

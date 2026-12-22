import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Sidecar {
  start(): Promise<{ url: string }>;
  close(): Promise<void>;
}
interface WebUiModule {
  createSidecarWebServer(options: Record<string, unknown>): Sidecar;
  readHostTheme(dirs: string[]): { theme: string; background?: string; source: string } | null;
}

const POLL_MS = 27193;
const HEARTBEAT_MS = 37819;
const FIRST_CONVERSATION = '3f1c2b9e-7d4a-4c61-9b2e-5a6f70819243';
const SECOND_CONVERSATION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
let webUi: WebUiModule;
let root: string;
let server: Sidecar | undefined;
const controllers: AbortController[] = [];

beforeAll(async () => {
  webUi = await import(pathToFileURL(resolve('sidecars/team-wake/web-ui.mjs')).href) as WebUiModule;
});
beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'sidecar-sse-perf-')); });
afterEach(async () => {
  try {
    for (const controller of controllers.splice(0)) controller.abort();
    await server?.close();
  } finally {
    server = undefined;
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function write(path: string, text: string): string {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
  return path;
}

interface StreamEvent { name: string; data: Record<string, unknown> }
function connect(url: string, scope: { workspace?: string; board_id?: string; conversation_id?: string } = {}) {
  const controller = new AbortController();
  controllers.push(controller);
  const events: StreamEvent[] = [];
  const result = { events, status: 0, ended: false, abort: () => controller.abort() };
  void (async () => {
    try {
      const response = await fetch(`${url}/api/events?${new URLSearchParams(scope)}`, { signal: controller.signal });
      result.status = response.status;
      if (!response.ok || !response.body) return;
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const [, name, json] = /^event: (.+)\ndata: (.+)$/u.exec(buffer.slice(0, end)) ?? [];
          buffer = buffer.slice(end + 2);
          if (name !== undefined && json !== undefined) events.push({ name, data: JSON.parse(json) });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally { result.ended = true; }
  })().catch(() => { result.status = -1; });
  return result;
}

type Stream = ReturnType<typeof connect>;
async function waitForRegistration(...streams: Stream[]) {
  // HTTP headers acknowledge registration; ready waits for the sample we drive.
  await vi.waitFor(() => {
    for (const stream of streams) expect(stream.status).toBe(200);
  });
}

async function event(stream: Stream, name: string) {
  await vi.waitFor(() => expect(stream.events.some((entry) => entry.name === name)).toBe(true));
  return stream.events.find((entry) => entry.name === name)!.data;
}

function observeSseResources() {
  const watchers: { path: string; close: ReturnType<typeof vi.fn>; wake: () => void }[] = [];
  const originalWatch = fs.watch;
  vi.spyOn(fs, 'watch').mockImplementation((
    path: fs.PathLike,
    options: BufferEncoding | fs.WatchOptionsWithStringEncoding | fs.WatchListener<string> | null | undefined,
    listener?: fs.WatchListener<string>,
  ) => {
    if (typeof path !== 'string' || !path.startsWith(root)) {
      return typeof options === 'function' ? originalWatch(path, options) : originalWatch(path, options, listener);
    }
    const notify = typeof options === 'function' ? options : listener;
    const close = vi.fn();
    watchers.push({ path, close, wake: () => notify?.('change', 'fixture') });
    // Control watcher notifications in these counting tests. The existing
    // sidecar suite separately covers real fs.watch / polling integration.
    return Object.assign(new EventEmitter(), { close }) as unknown as fs.FSWatcher;
  });
  syncBuiltinESMExports();
  const interval = vi.spyOn(globalThis, 'setInterval');
  const originalTimeout = setTimeout;
  // Run polling explicitly. Hold the debounce open to test cancellation
  // without sleeping or racing a real 60 ms deadline on loaded machines.
  const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation(
    (callback, delay, ...args) => originalTimeout(callback, delay === 60 ? POLL_MS : delay, ...args),
  );
  const clearInterval = vi.spyOn(globalThis, 'clearInterval');
  const clearTimeout = vi.spyOn(globalThis, 'clearTimeout');
  const intervals = (ms: number) => interval.mock.calls.flatMap(([tick, delay], i) => delay === ms
    ? [{ tick: () => tick(), handle: interval.mock.results[i]!.value }] : []);
  return {
    watchers, intervals, clearInterval, clearTimeout,
    debounces: () => timeout.mock.calls.flatMap(([, delay], i) => delay === 60 ? [timeout.mock.results[i]!.value] : []),
  };
}

async function start(bridge: Record<string, unknown>) {
  const config = join(root, '.gemini', 'config', 'agent-team');
  fs.mkdirSync(join(config, 'runtime-control'), { recursive: true });
  const themes = join(root, 'themes');
  write(join(themes, 'app_storage.json'), '{"theme":"dark"}');
  server = webUi.createSidecarWebServer({
    bridge, home: root, hostThemeDirs: [themes], htmlPath: join(root, 'unused.html'),
    pollMs: POLL_MS, heartbeatMs: HEARTBEAT_MS,
  });
  return { ...(await server.start()), config };
}

function boardPath(workspace: string) {
  const path = join(workspace, '.agent-team', 'example');
  fs.mkdirSync(path, { recursive: true });
  return path;
}

describe('shared SSE rounds', () => {
  it('shares watches, scans, polling and native serialization and preserves per-client seeds and conversations', async () => {
    const resources = observeSseResources();
    const workspace = join(root, 'workspace');
    const board = boardPath(workspace);
    const scan = vi.spyOn(fs.promises, 'readdir');
    syncBuiltinESMExports();
    let activity: unknown[] = [];
    const readNativeSubagentActivity = vi.fn(async () => activity);
    const { url, config } = await start({ isWorkspaceAuthorized: () => true, readNativeSubagentActivity });
    const scope = { workspace, board_id: 'example' };
    const first = connect(url, { ...scope, conversation_id: FIRST_CONVERSATION });
    expect(await event(first, 'host_theme')).toEqual({ theme: 'dark', source: 'app_storage.json' });

    // A real change predates the joiners' first observation: the first
    // client must see it, but the new clients must not replay it.
    write(join(board, 'journal'), 'started');
    const serialized = vi.fn(() => 'first change');
    activity = [{ toJSON: serialized }];
    const second = connect(url, { ...scope, conversation_id: SECOND_CONVERSATION.toUpperCase() });
    const third = connect(url, scope);
    await waitForRegistration(second, third);
    expect(resources.watchers.map(({ path }) => path).sort()).toEqual([
      dirname(board), board, config, join(config, 'runtime-control'),
    ].sort());
    expect(resources.intervals(POLL_MS)).toHaveLength(1);
    expect(resources.intervals(HEARTBEAT_MS)).toHaveLength(1);
    const { tick } = resources.intervals(POLL_MS)[0]!;
    tick();
    await Promise.all([event(second, 'ready'), event(third, 'ready')]);
    await Promise.all([event(first, 'native_activity'), event(second, 'host_theme'), event(third, 'host_theme')]);
    expect(first.events.map(({ name }) => name)).toContain('snapshot_changed');
    for (const stream of [second, third]) {
      expect(stream.events.map(({ name }) => name)).toEqual(['ready', 'host_theme']);
    }

    readNativeSubagentActivity.mockClear();
    scan.mockClear();
    serialized.mockReturnValue('next change').mockClear();
    tick();
    const [secondNative, thirdNative] = await Promise.all([event(second, 'native_activity'), event(third, 'native_activity')]);
    await vi.waitFor(() => expect(first.events.filter(({ name }) => name === 'native_activity')).toHaveLength(2));
    const firstNative = first.events.filter(({ name }) => name === 'native_activity').at(-1)!.data;
    for (const data of [firstNative, secondNative, thirdNative]) {
      expect(data).toMatchObject({ workspace_root: workspace, board_id: 'example', activity: ['next change'], at: expect.any(String) });
    }
    expect(firstNative.conversation_id).toBe(FIRST_CONVERSATION);
    expect(secondNative.conversation_id).toBe(SECOND_CONVERSATION);
    expect(thirdNative).not.toHaveProperty('conversation_id');
    expect(readNativeSubagentActivity.mock.calls).toHaveLength(1);
    expect(serialized).toHaveBeenCalledTimes(1);
    for (const path of [dirname(board), board, join(config, 'runtime-control')]) {
      expect(scan.mock.calls.filter(([directory]) => directory === path)).toHaveLength(1);
    }
  });

  it('releases pending debounce, watchers, poll and heartbeat on last disconnect or server close, including unbound scopes', async () => {
    const resources = observeSseResources();
    const { url } = await start({});
    const first = connect(url);
    // Finish the auto-started round before joining and manually driving the next one.
    await Promise.all([event(first, 'ready'), event(first, 'host_theme')]);
    const second = connect(url);
    await waitForRegistration(second);
    expect(resources.watchers).toHaveLength(2);
    expect(resources.intervals(POLL_MS)).toHaveLength(1);
    expect(resources.intervals(HEARTBEAT_MS)).toHaveLength(1);
    const poll = resources.intervals(POLL_MS)[0]!;
    const heartbeat = resources.intervals(HEARTBEAT_MS)[0]!;
    poll.tick();
    await Promise.all([event(second, 'ready'), event(second, 'host_theme')]);
    first.abort();
    await vi.waitFor(() => expect(first.ended).toBe(true));
    for (const watcher of resources.watchers) expect(watcher.close).not.toHaveBeenCalled();
    expect(resources.clearInterval).not.toHaveBeenCalledWith(poll.handle);

    const prior = resources.debounces().length;
    for (const watcher of resources.watchers) watcher.wake();
    const pending = resources.debounces().slice(prior);
    expect(pending).toHaveLength(1);
    second.abort();
    await vi.waitFor(() => {
      for (const watcher of resources.watchers) expect(watcher.close).toHaveBeenCalledTimes(1);
    });
    expect(resources.clearInterval).toHaveBeenCalledWith(poll.handle);
    expect(resources.clearInterval).toHaveBeenCalledWith(heartbeat.handle);
    expect(resources.clearTimeout).toHaveBeenCalledWith(pending[0]);

    const reopened = connect(url);
    await event(reopened, 'host_theme');
    expect(resources.watchers).toHaveLength(4);
    const newWatchers = resources.watchers.slice(2);
    newWatchers[0]!.wake();
    const shutdownPending = resources.debounces().at(-1);
    await server!.close();
    await vi.waitFor(() => expect(reopened.ended).toBe(true));
    for (const watcher of newWatchers) expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(resources.clearInterval).toHaveBeenCalledWith(resources.intervals(POLL_MS)[1]!.handle);
    expect(resources.clearInterval).toHaveBeenCalledWith(resources.intervals(HEARTBEAT_MS)[1]!.handle);
    expect(resources.clearTimeout).toHaveBeenCalledWith(shutdownPending);
  });

  it.each(['before delivery', 'while a read is still pending'])('rechecks revoked workspace authorization %s and isolates other subscriptions', async (scenario) => {
    const resources = observeSseResources();
    const workspace = join(root, 'revoked');
    const otherWorkspace = join(root, 'unaffected');
    const revokedBoard = boardPath(workspace);
    boardPath(otherWorkspace);
    const authorized = new Set([workspace, otherWorkspace]);
    const isWorkspaceAuthorized = vi.fn((candidate: string) => authorized.has(candidate));
    let held: Promise<unknown[]> | undefined;
    let release!: (value: unknown[]) => void;
    const readNativeSubagentActivity = vi.fn(async (candidate: string) => candidate === workspace
      ? held ?? [] : [{ project: 'unaffected' }]);
    const { url } = await start({ isWorkspaceAuthorized, readNativeSubagentActivity });
    const scope = { workspace, board_id: 'example' };
    const first = connect(url, scope);
    await event(first, 'host_theme');
    const revokedPoll = resources.intervals(POLL_MS)[0]!;
    const second = connect(url, scope);
    const other = connect(url, { workspace: otherWorkspace, board_id: 'example' });
    await waitForRegistration(second);
    revokedPoll.tick();
    await event(second, 'ready');
    await Promise.all([second, other].map((stream) => event(stream, 'host_theme')));
    expect(resources.intervals(POLL_MS)).toHaveLength(2);
    held = new Promise((resolveHeld) => { release = resolveHeld; });
    const nativeReads = readNativeSubagentActivity.mock.calls.length;
    revokedPoll.tick();
    await vi.waitFor(() => expect(readNativeSubagentActivity).toHaveBeenCalledTimes(nativeReads + 1));
    expect(readNativeSubagentActivity).toHaveBeenLastCalledWith(workspace, 'example');
    authorized.delete(workspace);
    isWorkspaceAuthorized.mockClear();
    if (scenario === 'before delivery') {
      // Resolve before the next poll/watch callback: the broadcast-side
      // recheck must prevent the already-read contents from being sent.
      release([{ project: 'revoked content' }]);
    } else {
      // Revocation cannot wait on a pending bridge call, either.
      revokedPoll.tick();
    }
    for (const stream of [first, second]) {
      expect(await event(stream, 'boards_changed')).toEqual({ boards: [], global: true, at: expect.any(String) });
      await vi.waitFor(() => expect(stream.ended).toBe(true));
      expect(stream.events.map(({ name }) => name)).toEqual(['ready', 'host_theme', 'boards_changed']);
    }
    if (scenario !== 'before delivery') release([{ project: 'revoked content' }]);
    expect(isWorkspaceAuthorized.mock.calls.filter(([candidate]) => candidate === workspace)).toHaveLength(2);
    expect(other.ended).toBe(false);
    expect(other.events.map(({ name }) => name)).toEqual(['ready', 'host_theme']);
    expect(resources.watchers.find(({ path }) => path === revokedBoard)!.close).toHaveBeenCalledTimes(1);
    const forbidden = connect(url, scope);
    await vi.waitFor(() => expect(forbidden.ended).toBe(true));
    expect(forbidden.status).toBe(403);
  });
});

describe('host theme file metadata cache', () => {
  it('uses per-path hits for all three files and invalidates on equal-length edits, replacement and deletion', async () => {
    const local = join(root, 'local');
    const other = join(root, 'other');
    const storage = write(join(local, 'User', 'globalStorage', 'storage.json'), '{"theme":"Dark","themeBackground":"#222"}');
    const settings = write(join(local, 'User', 'settings.json'), '{ // JSONC\n "workbench.colorTheme": "Dark ",\n}');
    const app = write(join(local, 'app_storage.json'), '{"theme":"dark","hubSurfaceBackgroundColor":"#333"}');
    const isolated = write(join(other, 'app_storage.json'), '{"theme":"light"}');
    // Use established metadata for the hit assertion; Windows deliberately
    // bypasses caching newly written files during its write timestamp window.
    await sleep(55);
    const reads = vi.spyOn(fs, 'readFileSync');
    syncBuiltinESMExports();
    const readCount = (path: string) => reads.mock.calls.filter(([file]) => file === path).length;
    expect(webUi.readHostTheme([local])).toMatchObject({ theme: 'dark', background: '#222222' });
    expect(webUi.readHostTheme([local])).toMatchObject({ theme: 'dark', background: '#222222' });
    for (const path of [storage, settings, app]) expect(readCount(path)).toBe(1);
    expect(webUi.readHostTheme([other])).toEqual({ theme: 'light', source: 'app_storage.json' });
    expect(readCount(isolated)).toBe(1);

    const oldSize = fs.statSync(settings).size;
    fs.writeFileSync(settings, '{ // JSONC\n "workbench.colorTheme": "Light",\n}');
    expect(fs.statSync(settings).size).toBe(oldSize);
    expect(webUi.readHostTheme([local])).toEqual({ theme: 'light', source: 'settings.json' });
    fs.writeFileSync(settings, '{ // JSONC\n "workbench.colorTheme": "Dark ",\n}');
    expect(webUi.readHostTheme([local])).toEqual({ theme: 'dark', background: '#222222', source: 'settings.json' });
    expect(readCount(settings)).toBe(3);
    fs.unlinkSync(settings);
    expect(webUi.readHostTheme([local])).toEqual({ theme: 'dark', background: '#222222', source: 'storage.json' });
    fs.rmSync(storage);
    fs.mkdirSync(storage);
    expect(webUi.readHostTheme([local])).toEqual({ theme: 'dark', background: '#333333', source: 'app_storage.json' });
    const replacement = write(join(local, 'replacement.json'), '{"theme":"dark","hubSurfaceBackgroundColor":"#ccc"}');
    const originalTime = fs.statSync(app).mtime;
    fs.utimesSync(replacement, originalTime, originalTime);
    fs.renameSync(replacement, app);
    expect(webUi.readHostTheme([local])).toEqual({ theme: 'dark', background: '#cccccc', source: 'app_storage.json' });
    fs.unlinkSync(app);
    expect(webUi.readHostTheme([local])).toBeNull();
    expect(webUi.readHostTheme([other])).toEqual({ theme: 'light', source: 'app_storage.json' });
    expect(readCount(isolated)).toBe(1);
  });
});

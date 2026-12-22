/**
 * E2-4 / P1-15 and E2-7 / P1-11 regressions for the Sidecar web bridge.
 *
 * Every fixture lives inside a per-suite temp root and the user home is
 * redirected before the bridge reads global avatar locations. No real board,
 * config, models, or backup files are touched.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIVITY_COMPLETED_MS, ACTIVITY_FILE_NAME, MAX_ACTIVITY_BYTES, MAX_ACTIVITY_MEMBERS, NATIVE_BINDINGS_FILE_NAME, updateBoardActivity } from '../src/activity.js';
import { TranscriptStore } from '../src/external/transcripts.js';
import { startRuntimeControlServer } from '../src/runtime-control.js';
import { createSidecarWebBridge } from '../src/sidecar-web-bridge.js';
import type { SidecarWebBridge } from '../src/sidecar-web-bridge.js';
import { TaskBoard } from '../src/task-board.js';
import { scanWorkspaceBoards } from '../src/ui/board-recovery.js';

const SESSION_ROOT = mkdtempSync(join(tmpdir(), 'agent-team-e2-workspace-bridge-'));
const SESSION_HOME = join(SESSION_ROOT, 'home');
const STATE_DIR = '.agent-team';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;
const SAVED_ENV = new Map<string, string | undefined>();
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==';

type ExternalMemberState = 'idle' | 'blocked' | 'completed' | 'error';

function signal(): AbortSignal {
  return new AbortController().signal;
}

function makeWorkspace(prefix: string): string {
  return mkdtempSync(join(SESSION_ROOT, prefix));
}

function makeBridge(
  workspace: string,
  env: NodeJS.ProcessEnv = { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: workspace },
): SidecarWebBridge {
  return createSidecarWebBridge({
    stateDir: STATE_DIR,
    home: SESSION_HOME,
    brainDir: join(SESSION_ROOT, 'brain'),
    env,
  });
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

async function createCompletedBoard(workspace: string, boardId: string): Promise<void> {
  const board = new TaskBoard({ workspaceRoot: workspace, boardId, stateDir: STATE_DIR });
  try {
    const created = await board.createTask({ subject: 'Finished work', description: 'Completed before cleanup.', caller: 'lead' });
    const claimed = await board.updateTask({
      taskId: created.id, expectedRevision: created.revision, action: 'claim', caller: 'lead', callerRole: 'lead',
    });
    await board.updateTask({
      taskId: claimed.id, expectedRevision: claimed.revision, action: 'complete', caller: 'lead', callerRole: 'lead', output: 'checks passed',
    });
  } finally {
    await board.close();
  }
}

async function addExternalMember(workspace: string, boardId: string, memberId: string, state: ExternalMemberState): Promise<void> {
  const at = new Date(Date.now() - 2 * ACTIVITY_COMPLETED_MS).toISOString();
  await updateBoardActivity({ workspaceRoot: workspace, stateDir: STATE_DIR, boardId }, (document) => {
    document.members.push({
      member_id: memberId,
      label: memberId.replace(/^ext:/u, ''),
      kind: 'external',
      role: 'worker',
      state,
      state_at: at,
      updated_at: at,
      logs: [],
    });
  });
}

beforeAll(() => {
  mkdirSync(SESSION_HOME, { recursive: true });
  for (const key of ENV_KEYS) {
    SAVED_ENV.set(key, process.env[key]);
    process.env[key] = SESSION_HOME;
  }
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const saved = SAVED_ENV.get(key);
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
  rmSync(SESSION_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function writeRotationWebConfig(directory: string, value: string): void {
  const apiKey = value;
  writeFileSync(join(directory, 'web-tools.json'), JSON.stringify({
    search: [{ kind: 'search', id: 'fixture', displayName: 'Fixture search', endpoint: 'https://search.example.test/find',
      method: 'POST', authType: 'bearer', resultsPath: 'results', apiKey }],
  }), { mode: 0o600 });
}

async function withNativeActivityEvents(
  workspace: string,
  boardId: string,
  bridge: SidecarWebBridge,
  run: (nextNativeEvent: () => Promise<{ activity: unknown }>) => Promise<void>,
): Promise<void> {
  // Wait until the first bridge poll has seeded the old signature, so the
  // next delivery from the real SSE endpoint must be a genuine change event.
  const { createSidecarWebServer } = await import(new URL('../../sidecars/team-wake/web-ui.mjs', import.meta.url).href);
  let seeded!: () => void;
  const baseline = new Promise<void>(resolve => { seeded = resolve; });
  const server = createSidecarWebServer({ home: SESSION_HOME, pollMs: 50, bridge: {
    ...bridge,
    async readNativeSubagentActivity(root: string, board: string) {
      const activity = await bridge.readNativeSubagentActivity(root, board);
      seeded();
      return activity;
    },
  } });
  const controller = new AbortController();
  try {
    const { url } = await server.start();
    // A loopback server's ephemeral port can be on Fetch's blocked-port list.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(`${url}/api/events?workspace=${encodeURIComponent(workspace)}&board_id=${boardId}`, {
        headers: { accept: 'text/event-stream' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      }, resolve).once('error', reject);
    });
    expect(response.statusCode).toBe(200);
    const stream = response.setEncoding('utf8')[Symbol.asyncIterator]();
    let pending = '';
    async function nextNativeEvent() {
      const prefix = 'event: native_activity\ndata: ';
      for (;;) {
        let boundary: number;
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const message = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          if (message.startsWith(prefix)) return JSON.parse(message.slice(prefix.length));
        }
        const { done, value } = await stream.next();
        if (done) throw new Error('SSE ended before the native activity change');
        pending += value;
      }
    }
    await baseline;
    await run(nextNativeEvent);
  } finally {
    controller.abort();
    await server.close();
  }
}

describe('Sidecar credential rotation', () => {
  it('re-redacts task diffs and unchanged transcript pages after Web config and ENV rotation', async () => {
    const workspace = makeWorkspace('rotation-');
    const boardId = 'rotation';
    const memberId = 'ext:worker';
    const env = { AGENT_TEAM_WORKSPACE_ROOT: workspace, DEEPSEEK_API_KEY: 'old-env-fixture!' };
    const bridge = makeBridge(workspace, env);
    const board = new TaskBoard({ workspaceRoot: workspace, boardId, stateDir: STATE_DIR });
    const literalValue = 'rotated-web-fixture!';
    const envValue = 'rotated-env-fixture!';
    const text = (left: string, right: string) => `Comparison: ${left} and ${right}`;
    const historical = text(literalValue, envValue);
    const statePath = join(workspace, STATE_DIR);
    const writeConfig = (value: string) => writeRotationWebConfig(statePath, value);
    const transcript = new TranscriptStore(workspace, boardId, memberId, value => value, STATE_DIR);
    const binding = { workspace_root: workspace, board_id: boardId };
    const readPage = (cursor: Record<string, unknown>) => bridge.handleTool('team_ui_member_transcript', {
      ...binding, member_id: memberId, limit: 1, ...cursor,
    });
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], {
      cwd: workspace, env: { ...gitEnv, HOME: SESSION_HOME, GIT_CONFIG_NOSYSTEM: '1' }, windowsHide: true,
    });
    try {
      mkdirSync(statePath);
      writeConfig('old-web-fixture!');
      git('init', '--quiet');
      writeFileSync(join(workspace, 'evidence.txt'), `${historical}\n`);
      git('add', '--', 'evidence.txt');
      const task = await board.createTask({ subject: 'Check fixture', description: historical, writeScopes: ['evidence.txt'] });
      const readDiff = () => bridge.handleTool('team_ui_task_diff', { ...binding, task_id: task.id });
      transcript.append([historical, historical].map(content => ({ role: 'user', content })));
      await transcript.flush();

      async function expectRedaction(expected: string, cursor: Record<string, unknown>, index: number, hidden: string[] = []) {
        const [diff, page] = await Promise.all([readDiff(), readPage(cursor)]);
        const response = JSON.stringify({ diff, page });
        for (const value of hidden) expect.soft(response).not.toContain(value);
        expect.soft(diff).toMatchObject({ available: true, description: expected, patch: expect.stringContaining(`+${expected}`) });
        expect.soft(page).toMatchObject({
          first_index: 0, latest_index: 1, next_index: index, has_more: index === 0, has_older: index === 1,
          entries: [{ index, blocks: [{ kind: 'text', text: expected }] }],
        });
      }

      await expectRedaction(historical, { tail: true }, 1);
      writeConfig(literalValue);
      await expectRedaction(text('[redacted]', envValue), { before_index: 1 }, 0, [literalValue]);
      env.DEEPSEEK_API_KEY = envValue;
      const hidden = [literalValue, envValue];
      await expectRedaction(text('[redacted]', '[redacted]'), { after_index: 0 }, 1, hidden);

      // One unreadable source must not disable literal or ENV protection from the other.
      const modelsPath = join(statePath, 'models.json');
      writeFileSync(modelsPath, '{', { mode: 0o600 });
      await expectRedaction(text('[redacted]', '[redacted]'), { tail: true }, 1, hidden);
      const modelFixtureKey = Object.fromEntries([['api' + 'Key', literalValue]]);
      writeFileSync(modelsPath, JSON.stringify({ models: { fixture: {
        protocol: 'openai-completions', baseUrl: 'https://model.example.test/v1', modelId: 'fixture-model', ...modelFixtureKey,
      } } }), { mode: 0o600 });
      writeFileSync(join(statePath, 'web-tools.json'), '{', { mode: 0o600 });
      await expectRedaction(text('[redacted]', '[redacted]'), { tail: true }, 1, hidden);
    } finally {
      await Promise.all([board.close(), bridge.close()]);
    }
  }, 15_000);

  it('rebuilds native snapshots and events across ENV and Web rotation, including an unreadable tail', async () => {
    const workspace = makeWorkspace('native-rotation-');
    const boardId = 'rotation';
    const memberId = 'native:worker';
    const conversationId = '7c2b3d4e-5f60-4a1b-9c2d-3e4f5a6b7c8d';
    const env: NodeJS.ProcessEnv = { AGENT_TEAM_WORKSPACE_ROOT: workspace };
    const bridge = makeBridge(workspace, env);
    const statePath = join(workspace, STATE_DIR);
    const directory = join(SESSION_ROOT, 'brain', conversationId, '.system_generated', 'logs');
    const transcript = join(directory, 'transcript.jsonl');
    const envValue = 'native-env-fixture!';
    const webValue = 'native-web-fixture!';
    const unavailableValue = 'unavailable-native-fixture!';
    const toolPrefix = 't'.repeat(68);
    const line = (entry: Record<string, string>) => JSON.stringify(entry) + '\n';
    const original = line({ role: 'assistant', text: `ENV: ${envValue}` })
      + line({ role: 'tool', name: toolPrefix + envValue, text: `Web: ${webValue}` })
      + line({ role: 'assistant', text: `Later: ${unavailableValue}` });
    mkdirSync(directory, { recursive: true });
    mkdirSync(statePath, { recursive: true });
    writeFileSync(transcript, original);
    writeFileSync(join(statePath, NATIVE_BINDINGS_FILE_NAME), JSON.stringify({
      bindings: [{ board_id: boardId, member_id: memberId, conversation_id: conversationId, role: 'worker' }],
    }));

    const requestSnapshot = () => bridge.handleTool('team_ui_get_snapshot', { workspace_root: workspace, board_id: boardId });
    const entries = (value: Record<string, unknown>) => expect.objectContaining({ entries: expect.arrayContaining([value]) });
    try {
      const initial = await requestSnapshot();
      expect(initial.native_activity).toEqual([entries({ kind: 'assistant', text: `ENV: ${envValue}` })]);
      await withNativeActivityEvents(workspace, boardId, bridge, async (nextNativeEvent) => {
        // Credentials can rotate without a single byte of the transcript changing.
        env.DEEPSEEK_API_KEY = envValue;
        const [rotated, event] = await Promise.all([requestSnapshot(), nextNativeEvent()]);
        const expected = [expect.objectContaining({ entries: expect.arrayContaining([
          { kind: 'assistant', text: 'ENV: [redacted]' },
          { kind: 'tool', tool: toolPrefix + '[redacted]', text: `Web: ${webValue}` },
        ]) })];
        expect(rotated.native_activity).toEqual(expected);
        expect(event.activity).toEqual(expected);
        expect(JSON.stringify({ rotated, event })).not.toContain(envValue.slice(0, 12));
      });

      // A config rotation plus an append must also refresh the historical prefix.
      writeRotationWebConfig(statePath, webValue);
      appendFileSync(transcript, line({ role: 'assistant', text: 'appended after configuration change' }));
      const appended = await requestSnapshot();
      expect(appended.native_activity).toEqual([expect.objectContaining({ entries: expect.arrayContaining([
        { kind: 'tool', tool: toolPrefix + '[redacted]', text: 'Web: [redacted]' },
        { kind: 'assistant', text: 'appended after configuration change' },
      ]) })]);
      expect(JSON.stringify(appended)).not.toContain(webValue);

      // Rotating while the source is unavailable must not return old summaries.
      rmSync(transcript);
      env.TAVILY_API_KEY = unavailableValue;
      const unavailable = await requestSnapshot();
      expect(unavailable.native_activity).toEqual([expect.objectContaining({ available: false, entries: [] })]);
      expect(JSON.stringify(unavailable)).not.toContain(unavailableValue);
      writeFileSync(transcript, original);
      const recovered = await requestSnapshot();
      expect(recovered.native_activity).toEqual([entries({ kind: 'assistant', text: 'Later: [redacted]' })]);
      expect(JSON.stringify(recovered)).not.toContain(unavailableValue);
    } finally {
      await bridge.close();
    }
  }, 20_000);

  it('re-redacts a cached native snapshot and SSE event after a 300 KiB models.json appears', async () => {
    const workspace = makeWorkspace('large-model-rotation-');
    const boardId = 'rotation';
    const conversationId = '5e4d3c2b-1a60-4f8e-9b2d-3c4d5e6f7a8b';
    const bridge = makeBridge(workspace, { AGENT_TEAM_WORKSPACE_ROOT: workspace });
    const statePath = join(workspace, STATE_DIR);
    const modelsPath = join(statePath, 'models.json');
    const directory = join(SESSION_ROOT, 'brain', conversationId, '.system_generated', 'logs');
    const transcript = join(directory, 'transcript.jsonl');
    const modelValue = 'large-model-rotation-fixture!';
    const original = JSON.stringify({ role: 'assistant', text: `Model: ${modelValue}` }) + '\n';
    const getSnapshot = () => bridge.handleTool('team_ui_get_snapshot', { workspace_root: workspace, board_id: boardId });
    try {
      mkdirSync(directory, { recursive: true });
      mkdirSync(statePath, { recursive: true });
      writeFileSync(transcript, original);
      writeFileSync(join(statePath, NATIVE_BINDINGS_FILE_NAME), JSON.stringify({
        bindings: [{ board_id: boardId, member_id: 'native:worker', conversation_id: conversationId, role: 'worker' }],
      }));
      expect(existsSync(modelsPath)).toBe(false);
      expect((await getSnapshot()).native_activity).toMatchObject([{ entries: [{ text: `Model: ${modelValue}` }] }]);
      await withNativeActivityEvents(workspace, boardId, bridge, async (nextNativeEvent) => {
        const modelFixtureKey = Object.fromEntries([['api' + 'Key', modelValue]]);
        const config = JSON.stringify({ models: { fixture: {
          protocol: 'openai-completions', baseUrl: 'https://model.example.test/v1', modelId: 'fixture-model', ...modelFixtureKey,
        } } }).padEnd(300 * 1024, ' ');
        writeFileSync(modelsPath, config, { mode: 0o600 });
        const snapshot = await getSnapshot();
        const expected = [{ entries: [{ kind: 'assistant', text: '[redacted]' }] }];
        expect(snapshot.native_activity).toMatchObject(expected);
        const event = await nextNativeEvent();
        expect(event.activity).toMatchObject(expected);
        expect(JSON.stringify({ snapshot, event })).not.toContain(modelValue);
      });

      // A non-file config must bypass the cache even though it cannot supply a credential.
      rmSync(modelsPath);
      expect((await getSnapshot()).native_activity).toMatchObject([{ entries: [{ text: `Model: ${modelValue}` }] }]);
      mkdirSync(modelsPath);
      rmSync(transcript);
      expect((await getSnapshot()).native_activity).toMatchObject([{ available: false, entries: [] }]);
      writeFileSync(transcript, original);
      expect((await getSnapshot()).native_activity).toMatchObject([{ available: true, entries: [{ text: `Model: ${modelValue}` }] }]);
      rmSync(transcript);
      expect((await getSnapshot()).native_activity).toMatchObject([{ available: false, entries: [] }]);
    } finally {
      await bridge.close();
    }
  }, 20_000);
  it('refreshes native snapshots and SSE after a 300 KiB global models.json returns to one link', async () => {
    const workspace = makeWorkspace('global-model-link-rotation-');
    const home = mkdtempSync(join(SESSION_ROOT, 'model-link-home-'));
    const boardId = 'rotation';
    const conversationId = '46eaf5f2-ac23-4ba4-976d-c19c7257ae99';
    const bridge = createSidecarWebBridge({
      home, stateDir: STATE_DIR, brainDir: join(SESSION_ROOT, 'brain'),
      env: { AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    const statePath = join(workspace, STATE_DIR);
    const configDir = join(home, '.gemini', 'config', 'agent-team');
    const modelsPath = join(configDir, 'models.json');
    const extraLink = join(configDir, 'models-link.json');
    const directory = join(SESSION_ROOT, 'brain', conversationId, '.system_generated', 'logs');
    const transcript = join(directory, 'transcript.jsonl');
    const modelValue = 'global-model-link-fixture!';
    const line = (text: string) => JSON.stringify({ role: 'assistant', text }) + '\n';
    const original = line(`Original: ${modelValue}`);
    const modelFixtureKey = Object.fromEntries([['api' + 'Key', modelValue]]);
    const config = JSON.stringify({ models: { fixture: {
      protocol: 'openai-completions', baseUrl: 'https://model.example.test/v1', modelId: 'fixture-model', ...modelFixtureKey,
    } } }).padEnd(300 * 1024, ' ');
    const getSnapshot = () => bridge.handleTool('team_ui_get_snapshot', { workspace_root: workspace, board_id: boardId });
    const hidden = { kind: 'assistant', text: '[redacted]' };
    try {
      mkdirSync(directory, { recursive: true });
      mkdirSync(statePath, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      writeFileSync(modelsPath, config, { mode: 0o600 });
      linkSync(modelsPath, extraLink);
      writeFileSync(transcript, original);
      writeFileSync(join(statePath, NATIVE_BINDINGS_FILE_NAME), JSON.stringify({
        bindings: [{ board_id: boardId, member_id: 'native:worker', conversation_id: conversationId, role: 'worker' }],
      }));

      // Neither credential reader accepts this large multi-link file. The
      // visible entry must not be cached: a failed re-read has no fallback.
      expect((await getSnapshot()).native_activity).toMatchObject([{ entries: [{ text: `Original: ${modelValue}` }] }]);
      rmSync(transcript);
      expect((await getSnapshot()).native_activity).toMatchObject([{ available: false, entries: [] }]);
      writeFileSync(transcript, original);
      expect((await getSnapshot()).native_activity).toMatchObject([{ entries: [{ text: `Original: ${modelValue}` }] }]);

      // Restore ConfigFiles eligibility without changing any config bytes.
      rmSync(extraLink);
      const restored = await getSnapshot();
      expect(restored.native_activity).toMatchObject([{ entries: [hidden] }]);
      expect(JSON.stringify(restored)).not.toContain(modelValue);
      await withNativeActivityEvents(workspace, boardId, bridge, async (nextNativeEvent) => {
        appendFileSync(transcript, line(`Appended: ${modelValue}`));
        const event = await nextNativeEvent();
        expect(event.activity).toMatchObject([{ entries: [hidden, hidden] }]);
        expect(JSON.stringify(event)).not.toContain(modelValue);
      });
    } finally {
      await bridge.close();
    }
  }, 20_000);
});

describe('E2-4 sidecar board cleanup', () => {
  it('skips unsafe or malformed raw activity without a peer, but archives other finished boards', async () => {
    const workspace = makeWorkspace('uncertain-');
    const bridge = makeBridge(workspace);
    try {
      const at = new Date().toISOString();
      const member = {
        member_id: 'ext:worker', label: 'Worker', kind: 'external', role: 'worker',
        state: 'completed', state_at: at, updated_at: at, logs: [],
      };
      const invalidActivity = {
        'invalid-json': '{',
        'invalid-root': '[]',
        'invalid-members': '{"members":null}',
        'invalid-member': '{"members":[[]]}',
        'missing-member-id': '{"members":[{"kind":"external","state":"coding"}]}',
        'invalid-member-id': JSON.stringify({ members: [{ ...member, member_id: 'not an id' }] }),
        'invalid-kind': JSON.stringify({ members: [{ ...member, kind: 'unknown' }] }),
        'invalid-role': JSON.stringify({ members: [{ ...member, role: 'unknown' }] }),
        'invalid-state': JSON.stringify({ members: [{ ...member, state: 'unknown' }] }),
        'invalid-tail': JSON.stringify({ members: [
          ...Array.from({ length: MAX_ACTIVITY_MEMBERS }, (_, i) => ({ ...member, member_id: `ext:worker-${i}` })),
          { ...member, state_at: 'invalid' },
        ] }),
        'oversize': '{"members":[]}' + ' '.repeat(MAX_ACTIVITY_BYTES),
      };
      const kept = [...Object.keys(invalidActivity), 'non-regular', 'hard-linked'];
      const archived = ['finished', 'no-members'];
      for (const boardId of [...kept, ...archived]) await createCompletedBoard(workspace, boardId);
      const activityPath = (boardId: string) => join(workspace, STATE_DIR, boardId, ACTIVITY_FILE_NAME);
      for (const [boardId, content] of Object.entries(invalidActivity)) writeFileSync(activityPath(boardId), content);
      mkdirSync(activityPath('non-regular'));
      const shared = join(workspace, 'shared-activity.json');
      writeFileSync(shared, '{"members":[]}');
      linkSync(shared, activityPath('hard-linked'));
      writeFileSync(activityPath('no-members'), '{}');

      const result = await bridge.handleTool('team_ui_boards_cleanup', { workspace_root: workspace }, { workspaceRoots: [workspace] });
      expect(stringList(result.skipped).sort()).toEqual(kept.sort());
      expect(stringList(result.archived).sort()).toEqual(archived.sort());
      for (const boardId of kept) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(false);
      for (const boardId of archived) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('skips a board when multiple live runtimes claim it with conflicting member evidence', async () => {
    const workspace = makeWorkspace('conflicting-');
    const bridge = makeBridge(workspace);
    const peers: Awaited<ReturnType<typeof startRuntimeControlServer>>[] = [];
    try {
      await createCompletedBoard(workspace, 'conflicting');
      await createCompletedBoard(workspace, 'finished');
      for (const status of ['error', 'killed']) {
        peers.push(await startRuntimeControlServer({
          home: SESSION_HOME, workspaceRoot: workspace, stateDir: STATE_DIR, version: '1.0.0',
          handler: async () => ({}),
          describe: ({ boardId }) => boardId === 'conflicting' ? {
            board_id: boardId, workspace_root: workspace, members: [{ member_id: 'ext:peer', status }],
          } : undefined,
        }));
      }
      const result = await bridge.handleTool('team_ui_boards_cleanup', { workspace_root: workspace }, { workspaceRoots: [workspace] });
      expect(result.skipped).toEqual(['conflicting']);
      expect(result.archived).toEqual(['finished']);
      expect(existsSync(join(workspace, STATE_DIR, 'conflicting', 'archive.json'))).toBe(false);
    } finally {
      await Promise.all([...peers.map(peer => peer.close()), bridge.close()]);
    }
  });

  it('skips finished boards that still hold idle or blocked external members', async () => {
    const workspace = makeWorkspace('cleanup-');
    const bridge = makeBridge(workspace);
    try {
      const boards: ReadonlyArray<[string, string, ExternalMemberState]> = [
        ['done-board', 'ext:done-worker', 'completed'],
        ['error-board', 'ext:error-worker', 'error'],
        ['blocked-board', 'ext:blocked-worker', 'blocked'],
        ['idle-board', 'ext:idle-worker', 'idle'],
      ];
      for (const [boardId, memberId, state] of boards) {
        await createCompletedBoard(workspace, boardId);
        await addExternalMember(workspace, boardId, memberId, state);
      }

      const cleanup = await bridge.handleTool(
        'team_ui_boards_cleanup',
        { workspace_root: workspace },
        { workspaceRoots: [workspace] },
      );
      expect(stringList(cleanup.archived).slice().sort()).toEqual(['done-board', 'error-board']);
      expect(stringList(cleanup.skipped).slice().sort()).toEqual(['blocked-board', 'idle-board']);

      const visible = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
      expect(visible.map((board) => board.board_id).sort()).toEqual(['blocked-board', 'idle-board']);
      const all = await scanWorkspaceBoards(workspace, STATE_DIR, signal(), { includeArchived: true });
      expect(all.map((board) => board.board_id).sort()).toEqual(['blocked-board', 'done-board', 'error-board', 'idle-board']);
      expect(all.find((board) => board.board_id === 'done-board')?.archived).toBe(true);
      expect(all.find((board) => board.board_id === 'error-board')?.archived).toBe(true);
      expect(all.find((board) => board.board_id === 'blocked-board')?.archived).toBeUndefined();
      expect(all.find((board) => board.board_id === 'idle-board')?.archived).toBeUndefined();

      for (const archived of ['done-board', 'error-board']) {
        expect(existsSync(join(workspace, STATE_DIR, archived, 'archive.json'))).toBe(true);
      }
      for (const kept of ['blocked-board', 'idle-board']) {
        expect(existsSync(join(workspace, STATE_DIR, kept, 'archive.json'))).toBe(false);
      }
    } finally {
      await bridge.close();
    }
  });
});

describe('E2-7 sidecar avatar upload', () => {
  const uploadBase = {
    avatar_key: 'hero',
    label: 'Hero',
    accent: '#112233',
    display_mode: 'portrait',
    rendering: 'smooth',
    png: PNG_1X1,
  } as const;

  it('rejects a missing pack_id with a structured argument error before creating avatar directories', async () => {
    const workspace = makeWorkspace('missing-pack-');
    const bridge = makeBridge(workspace);
    try {
      await expect(bridge.handleTool(
        'team_ui_avatar_upload',
        { workspace_root: workspace, scope: 'workspace', ...uploadBase },
        { workspaceRoots: [workspace] },
      )).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
        details: { issues: expect.arrayContaining([expect.objectContaining({ path: ['pack_id'] })]) },
      });
    } finally {
      await bridge.close();
    }

    const workspacePacks = join(workspace, STATE_DIR, 'avatar-packs');
    const globalPacks = join(SESSION_HOME, '.gemini', 'config', 'agent-team', 'avatar-packs');
    expect(existsSync(join(workspacePacks, 'undefined'))).toBe(false);
    expect(existsSync(join(globalPacks, 'undefined'))).toBe(false);
    expect(existsSync(workspacePacks)).toBe(false);
  });

  it('rejects a missing avatar_key before creating the pack directory', async () => {
    const workspace = makeWorkspace('missing-key-');
    const bridge = makeBridge(workspace);
    try {
      await expect(bridge.handleTool(
        'team_ui_avatar_upload',
        {
          workspace_root: workspace,
          scope: 'workspace',
          pack_id: 'e2-missing-key',
          ...uploadBase,
          avatar_key: undefined,
        },
        { workspaceRoots: [workspace] },
      )).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
        details: { issues: expect.arrayContaining([expect.objectContaining({ path: ['avatar_key'] })]) },
      });
    } finally {
      await bridge.close();
    }

    const workspacePacks = join(workspace, STATE_DIR, 'avatar-packs');
    expect(existsSync(join(workspacePacks, 'e2-missing-key'))).toBe(false);
    expect(existsSync(join(workspacePacks, 'undefined'))).toBe(false);
    expect(existsSync(workspacePacks)).toBe(false);
  });

  it('accepts board routing for an avatar upload but rejects unknown payload fields', async () => {
    const workspace = makeWorkspace('routed-');
    const bridge = makeBridge(workspace);
    const args = { workspace_root: workspace, board_id: 'default', scope: 'workspace', pack_id: 'routed', ...uploadBase };
    const context = { workspaceRoots: [workspace] };
    try {
      await expect(bridge.handleTool('team_ui_avatar_upload', { ...args, extra: true }, context))
        .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
      expect(existsSync(join(workspace, STATE_DIR, 'avatar-packs'))).toBe(false);
      await expect(bridge.handleTool('team_ui_avatar_upload', args, context)).resolves.toMatchObject({ ok: true });
      expect(existsSync(join(workspace, STATE_DIR, 'avatar-packs', 'routed', 'pack.json'))).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('passes the resolved default scope to avatar upload', async () => {
    const workspace = makeWorkspace('default-scope-');
    const bridge = makeBridge(workspace);
    try {
      const result = await bridge.handleTool(
        'team_ui_avatar_upload',
        { workspace_root: workspace, pack_id: 'e2-default-scope', ...uploadBase },
        { workspaceRoots: [workspace] },
      );
      expect(result).toMatchObject({ ok: true });
    } finally {
      await bridge.close();
    }

    const globalPack = join(SESSION_HOME, '.gemini', 'config', 'agent-team', 'avatar-packs', 'e2-default-scope');
    const packPath = join(globalPack, 'pack.json');
    expect(existsSync(packPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(packPath, 'utf8')) as { id?: unknown; avatars?: Record<string, unknown> };
    expect(manifest.id).toBe('e2-default-scope');
    expect(manifest.avatars?.hero).toBeDefined();
    expect(existsSync(join(workspace, STATE_DIR, 'avatar-packs'))).toBe(false);
  });
});

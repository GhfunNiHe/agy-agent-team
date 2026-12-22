/**
 * v0.4.0 M2 Aux Pane Sidecar Web UI suite (hermetic).
 *
 * Exercises `sidecars/team-wake/web-ui.mjs` end to end over a real loopback
 * listener: the loopback-only bind guard, the HTML shell (root and member deep
 * links), the `POST /api/tool` bridge surface and the `/api/events` SSE stream
 * (ready, board/snapshot changes, native transcript tail, silent degradation).
 * The UI bundle is built into a temp directory from the real `mcp-server/ui`
 * sources, so `dist/ui/task-board.html` is never required and nothing is written
 * outside the temp tree.
 *
 * Isolation contract: the server, the bridge, the board state and the Antigravity
 * "brain" directory all live under one fresh `mkdtemp` session root, and every
 * case re-points `HOME`, `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` at the
 * session home, so no test can touch the host's real `~/.gemini/config`.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request, ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build, transform } from 'esbuild';

import { updateBoardActivity } from '../src/activity.js';
import { createSidecarWebBridge } from '../src/sidecar-web-bridge.js';
import type { SidecarWebBridge } from '../src/sidecar-web-bridge.js';
import { TaskBoard } from '../src/task-board.js';

/** Shape of the factory exported by `sidecars/team-wake/web-ui.mjs`. */
interface AuxPaneServer {
  readonly port: number;
  start(): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

interface WebUiModule {
  createSidecarWebServer(options?: Record<string, unknown>): AuxPaneServer;
}

const SESSION_ROOT = mkdtempSync(join(tmpdir(), 'agent-team-m2-sidecar-'));
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;
const SAVED_ENV = new Map<string, string | undefined>();
const CONVERSATION_ID = '7c2b3d4e-5f60-4a1b-9c2d-3e4f5a6b7c8d';
const OTHER_CONVERSATION_ID = '3f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const STATE_DIR = '.agent-team';
const NATIVE_MEMBER = 'native:worker-a';

let webUi: WebUiModule;
let bridge: SidecarWebBridge;
let server: AuxPaneServer;
let baseUrl = '';
let sessionToken = '';
let home = '';
let brainDir = '';
let htmlPath = '';
let workspaceSnap = '';
let workspaceSse = '';
const OPEN_BOARDS: TaskBoard[] = [];

function makeTemp(prefix: string): string {
  return mkdtempSync(join(SESSION_ROOT, prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error('timed out waiting for ' + label);
}

function trackBoard(board: TaskBoard): TaskBoard {
  OPEN_BOARDS.push(board);
  return board;
}

function openBoard(workspaceRoot: string, boardId = 'default'): TaskBoard {
  return trackBoard(new TaskBoard({ workspaceRoot, boardId }));
}

/** Do not add boards to the shared snapshot fixture (which asserts its exact inventory). */
function decisionWorkspace(board_id: string): string {
  const workspace_root = makeTemp('sec-decision-ws-');
  const file = join(home, '.gemini', 'config', 'agent-team', 'recent-boards.json');
  const document = JSON.parse(readFileSync(file, 'utf8')) as { boards: unknown[] };
  document.boards.push({ workspace_root, board_id, updated_at: '2001-01-01T00:00:00.000Z' });
  writeFileSync(file, JSON.stringify(document));
  return workspace_root;
}

function isolatedEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
}

/** Rebuilds the shipped UI shell from `mcp-server/ui` into a temp file. */
async function buildAuxPaneHtml(target: string): Promise<string> {
  const uiDir = resolve('mcp-server/ui');
  const [template, ...sources] = await Promise.all([
    readFileSync(join(uiDir, 'task-board.html'), 'utf8'),
    readFileSync(join(uiDir, 'styles.css'), 'utf8'),
    readFileSync(join(uiDir, 'transcript.css'), 'utf8'),
    readFileSync(join(uiDir, 'model-settings.css'), 'utf8'),
    readFileSync(join(uiDir, 'web-settings.css'), 'utf8'),
    readFileSync(join(uiDir, 'avatar-settings.css'), 'utf8'),
  ]);
  const browser = await build({
    absWorkingDir: resolve('.'),
    entryPoints: ['mcp-server/ui/main.ts'],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    write: false,
    minify: true,
  });
  const script = browser.outputFiles[0]?.text;
  if (script === undefined) throw new Error('the UI bundle produced no script');
  const css = await transform(sources.join('\n'), { loader: 'css', target: 'es2022', minify: true });
  const escapeRawText = (text: string, tag: string): string =>
    text.replace(new RegExp('</' + tag, 'gi'), (match) => '<\\/' + match.slice(2));
  const html = template
    .replace('<!-- INLINE_STYLES -->', () => '<style>' + escapeRawText(css.code, 'style') + '</style>')
    .replace('<!-- INLINE_SCRIPT -->', () => '<script>' + escapeRawText(script, 'script') + '</script>');
  writeFileSync(target, html);
  return target;
}

function writeNativeBinding(workspace: string, boardId: string, memberId: string, conversationId: string): void {
  const directory = join(workspace, STATE_DIR);
  mkdirSync(directory, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(join(directory, 'native-bindings.json'), JSON.stringify({
    version: 1,
    bindings: [{
      conversation_id: conversationId,
      member_id: memberId,
      board_id: boardId,
      role: 'worker',
      created_at: at,
      updated_at: at,
    }],
  }) + '\n');
}

function nativeTranscriptFile(conversationId: string): string {
  return join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

beforeAll(async () => {
  home = makeTemp('home-');
  brainDir = join(home, '.gemini', 'antigravity', 'brain');
  mkdirSync(brainDir, { recursive: true });

  const loaded: unknown = await import(pathToFileURL(resolve('sidecars/team-wake/web-ui.mjs')).href);
  webUi = loaded as WebUiModule;

  htmlPath = await buildAuxPaneHtml(join(SESSION_ROOT, 'aux-pane.html'));
  bridge = createSidecarWebBridge({ stateDir: STATE_DIR, home, brainDir, env: isolatedEnv() });
  server = webUi.createSidecarWebServer({
    port: 0,
    host: '127.0.0.1',
    htmlPath,
    bridge,
    stateDir: STATE_DIR,
    home,
    brainDir,
    pollMs: 40,
    heartbeatMs: 1_000,
  });
  const started = await server.start();
  baseUrl = started.url;
  const html = await (await fetch(baseUrl + '/')).text();
  sessionToken = /<meta name="agent-team-token" content="([a-f0-9]{64})"/u.exec(html)?.[1] ?? '';
  expect(started.port).toBeGreaterThan(0);
  expect(baseUrl).toBe('http://127.0.0.1:' + started.port);

  // Snapshot workspace: an empty "default" board plus a conversation-matched one.
  workspaceSnap = makeTemp('snapshot-ws-');
  const pending = openBoard(workspaceSnap, 'default');
  await pending.createTask({ subject: 'pending work', description: 'not started yet', caller: 'lead' });
  await pending.close();
  const matched = openBoard(workspaceSnap, 'conv-board');
  const matchedTask = await matched.createTask({
    subject: 'matched work',
    description: 'in progress on the bound conversation',
    caller: 'lead',
  });
  await matched.updateTask({
    taskId: matchedTask.id,
    expectedRevision: matchedTask.revision,
    action: 'claim',
    caller: 'lead',
    callerRole: 'lead',
  });
  await matched.close();
  await updateBoardActivity(
    { workspaceRoot: workspaceSnap, stateDir: STATE_DIR, boardId: 'conv-board' },
    (document) => {
      document.lead_conversation_id = CONVERSATION_ID;
    },
  );

  // SSE workspace: one journal-only board that live writes can grow.
  workspaceSse = makeTemp('sse-ws-');
  const sseBoard = openBoard(workspaceSse, 'default');
  await sseBoard.createTask({ subject: 'initial work', description: 'seeds the journal', caller: 'lead' });
  await sseBoard.close();
}, 120_000);

beforeEach(() => {
  SAVED_ENV.clear();
  for (const key of ENV_KEYS) SAVED_ENV.set(key, process.env[key]);
  for (const key of ENV_KEYS) process.env[key] = home;
  const config = join(home, '.gemini', 'config', 'agent-team');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'recent-boards.json'), JSON.stringify({
    boards: [workspaceSnap, workspaceSse].map(workspace_root => ({
      workspace_root, board_id: 'historical', updated_at: '2001-01-01T00:00:00.000Z',
    })),
  }));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const previous = SAVED_ENV.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  SAVED_ENV.clear();
});

afterAll(async () => {
  while (OPEN_BOARDS.length > 0) {
    const board = OPEN_BOARDS.pop();
    if (board === undefined) continue;
    await Promise.resolve(board.close()).catch(() => undefined);
  }
  await server?.close().catch(() => undefined);
  await bridge?.close().catch(() => undefined);
  rmSync(SESSION_ROOT, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

async function postTool(
  name: string,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
  origin?: string,
  token = sessionToken,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(baseUrl + '/api/tool', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Agent-Team-Token': token,
      origin: origin ?? baseUrl,
    },
    body: JSON.stringify({ name, arguments: args, context }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function resultOf(body: Record<string, unknown>): Record<string, unknown> {
  const value = body.result;
  if (value === null || typeof value !== 'object') throw new Error('the tool result is missing');
  return value as Record<string, unknown>;
}

interface SseEvent {
  event: string;
  data: string;
}

interface SseStream {
  events: SseEvent[];
  status: () => number;
  ended: () => boolean;
  abort: () => void;
  waitFor: (name: string, predicate?: (data: unknown) => boolean, timeoutMs?: number) => Promise<SseEvent>;
}

function openSse(url: string): SseStream {
  const events: SseEvent[] = [];
  const controller = new AbortController();
  let statusCode = 0;
  let ended = false;
  void (async () => {
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
      statusCode = response.status;
      const body = response.body;
      if (body === null) {
        ended = true;
        return;
      }
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const nameLine = /(?:^|\n)event: ([^\n]+)/u.exec(chunk);
          const dataLine = /(?:^|\n)data: ([^\n]*)/u.exec(chunk);
          if (nameLine?.[1] !== undefined) events.push({ event: nameLine[1], data: dataLine?.[1] ?? '' });
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Aborted by the test or closed by the server: both are expected.
    } finally {
      ended = true;
    }
  })();
  return {
    events,
    status: () => statusCode,
    ended: () => ended,
    abort: () => controller.abort(),
    async waitFor(name, predicate, timeoutMs = 10_000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        for (const candidate of events) {
          if (candidate.event !== name) continue;
          if (predicate === undefined) return candidate;
          let parsed: unknown;
          try {
            parsed = JSON.parse(candidate.data);
          } catch {
            parsed = undefined;
          }
          if (predicate(parsed)) return candidate;
        }
        await sleep(20);
      }
      throw new Error(
        'timed out waiting for the ' + name + ' SSE event; saw [' + events.map((entry) => entry.event).join(', ') + ']',
      );
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Listener guard                                                             */
/* -------------------------------------------------------------------------- */

describe('loopback-only listener', () => {
  it('refuses to bind anything but a loopback address', () => {
    for (const host of ['0.0.0.0', '192.168.1.10', 'board.example.test', '::']) {
      let error: unknown;
      try {
        webUi.createSidecarWebServer({ host });
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeDefined();
      expect((error as Error).message).toContain('loopback');
    }
    let portError: unknown;
    try {
      webUi.createSidecarWebServer({ port: 70_000 });
    } catch (thrown) {
      portError = thrown;
    }
    expect(portError).toBeDefined();
    expect((portError as Error).message).toContain('port');
  });
});

/* -------------------------------------------------------------------------- */
/* Static shell and health                                                    */
/* -------------------------------------------------------------------------- */

describe('HTML shell and health probe', () => {
  it('serves /health on loopback', async () => {
    const response = await fetch(baseUrl + '/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, mode: 'sidecar-aux-pane' });
  });

  it('serves the built UI on / and on a member deep link', async () => {
    const root = await fetch(baseUrl + '/');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toContain('text/html');
    expect(root.headers.get('cache-control')).toBe('no-store');
    expect(root.headers.get('x-content-type-options')).toBe('nosniff');
    const html = await root.text();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(sessionToken.length).toBe(64);
    expect(html.includes('<meta name="agent-team-token" content="' + sessionToken + '">')).toBe(true);
    expect(html).toContain('<title>Agent Team</title>');
    expect(Buffer.byteLength(html, 'utf8')).toBeGreaterThan(10_000);

    const memberUrl = baseUrl + '/member/default/' + encodeURIComponent('ext:reviewer')
      + '?workspace=' + encodeURIComponent(workspaceSnap);
    const member = await fetch(memberUrl);
    expect(member.status).toBe(200);
    expect(member.headers.get('content-type')).toContain('text/html');
    expect(await member.text()).toBe(html);

    const head = await fetch(baseUrl + '/member/default/ext%3Areviewer?workspace='
      + encodeURIComponent(workspaceSnap), { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toContain('text/html');
  });

  it('rejects malformed member routes with 400', async () => {
    for (const path of [
      '/member/default/',
      '/member/',
      '/member',
      '/member/default',
      '/member/' + encodeURIComponent('bad board') + '/' + encodeURIComponent('ext:reviewer'),
      '/member/default/' + encodeURIComponent('bad member*'),
      '/member/default/ext%3Areviewer?workspace=relative%2Fpath',
    ]) {
      const response = await fetch(baseUrl + path);
      expect(response.status).toBe(400);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.ok).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* POST /api/tool                                                            */
/* -------------------------------------------------------------------------- */

describe('POST /api/tool', () => {
  it('keeps legacy Web settings editable without allowing global credential registration', async () => {
    const state = { workspace_root: workspaceSnap };
    const globalFile = join(home, '.gemini', 'config', 'agent-team', 'web-tools.json');
    const workspaceFile = join(workspaceSnap, STATE_DIR, 'web-tools.json');
    const original = '  {"routes": {"fallback":true}}\n';
    const draft = { kind: 'search', id: 'legacy-web', displayName: 'Legacy web', endpoint: 'https://legacy.invalid/search',
      method: 'POST', authType: 'bearer', apiKeyEnv: 'AGY_SIDECAR_WEB_FIXTURE', resultsPath: 'items' };
    expect(existsSync(globalFile)).toBe(false);
    expect(existsSync(workspaceFile)).toBe(false);
    writeFileSync(globalFile, original, { mode: 0o600 });
    writeFileSync(workspaceFile, JSON.stringify({ search: [draft] }), { mode: 0o600 });
    try {
      const denied = await postTool('team_ui_web_config_save', { ...state, scope: 'global', change: { provider: draft } }, {});
      expect(denied.status).toBe(200);
      expect(denied.body).toMatchObject({ ok: false, error: { code: 'TEAM_INVALID_ARGUMENT',
        message: expect.stringMatching(/protected global Web settings/iu) } });
      expect(JSON.stringify(denied.body)).not.toContain(draft.apiKeyEnv);
      expect(readFileSync(globalFile, 'utf8')).toBe(original);
      const listed = await postTool('team_ui_web_config_get', { ...state, scope: 'workspace' }, {});
      expect(listed.status).toBe(200);
      expect(resultOf(listed.body)).toMatchObject({ search: expect.arrayContaining([expect.objectContaining({ id: draft.id,
        configOrigin: 'workspace', credential: { configured: false, envDetected: false, literalSaved: false,
          envVar: draft.apiKeyEnv, authorizationRequired: true } })]) });
      const deleted = await postTool('team_ui_web_config_delete', { ...state, scope: 'workspace', kind: draft.kind, id: draft.id }, {});
      expect(deleted.body).toMatchObject({ ok: true });
      expect(JSON.stringify(resultOf(deleted.body))).not.toContain(draft.id);
      expect(readFileSync(globalFile, 'utf8')).toBe(original);
    } finally {
      unlinkSync(globalFile);
      unlinkSync(workspaceFile);
    }
  });

  it('requires the instance token, matching loopback authority and JSON media type', async () => {
    const valid = { origin: baseUrl, 'content-type': 'Application/JSON; charset=utf-8', 'x-agent-team-token': sessionToken };
    const body = JSON.stringify({ name: 'team_ui_bootstrap' });
    const cases: [Record<string, string>, number][] = [
      [{ origin: baseUrl, 'content-type': 'application/json' }, 403],
      [{ ...valid, 'x-agent-team-token': 'wrong' }, 403],
      [{ ...valid, 'x-agent-team-token': '0'.repeat(64) }, 403],
      [{ ...valid, origin: '' }, 403],
      [{ ...valid, origin: 'null' }, 403],
      [{ ...valid, origin: 'http://localhost:' + server.port }, 403],
      [{ origin: 'vscode-webview://evil', 'content-type': 'application/json' }, 403],
      [{ ...valid, origin: 'vscode-webview://antigravity-aux-pane' }, 403],
      [{ ...valid, 'content-type': '' }, 415],
      [{ ...valid, 'content-type': 'text/json' }, 415],
      [{ ...valid, 'content-type': 'application/jsonp' }, 415],
      [valid, 200],
    ];
    for (const [headers, expected] of cases) {
      const res = await fetch(baseUrl + '/api/tool', { method: 'POST', headers, body });
      expect(res.status).toBe(expected);
      if (expected === 403) expect(await res.json()).toMatchObject({ ok: false, error: { code: 'TEAM_UNAUTHORIZED' } });
      if (expected === 200) expect(await res.json()).toMatchObject({ ok: true });
    }
    const preflight = await fetch(baseUrl + '/api/tool', { method: 'OPTIONS', headers: { origin: baseUrl } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-agent-team-token');
  });

  it('rejects empty Host before dispatch', async () => {
    const status = await new Promise<number | undefined>((resolveStatus, reject) => {
      const req = request(baseUrl + '/api/tool', {
        method: 'POST', setHost: false,
        headers: { host: '', origin: baseUrl, 'content-type': 'application/json', 'x-agent-team-token': sessionToken },
      }, response => { response.resume(); resolveStatus(response.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify({ name: 'team_ui_bootstrap' }));
    });
    expect(status).toBe(403);
  });

  it('decides an exact draft only under the independent Sidecar session', async () => {
    const board_id = 'sidecar-sec-plan';
    const workspace = decisionWorkspace(board_id);
    const seed = openBoard(workspace, board_id);
    const plan = await seed.proposePlan({ tasks: [{ key: 'one', subject: 'Draft', description: 'UI-visible body' }] });
    const target = { workspace_root: workspace, board_id };
    const choice = { ...target, expected_revision: plan.revision, decision: 'reject' };
    expect(await postTool('team_ui_plan_decide', { ...choice, view_token: 'a'.repeat(43) }, {}, baseUrl, 'invalid'))
      .toMatchObject({ status: 403, body: { ok: false, error: { code: 'TEAM_UNAUTHORIZED' } } });
    expect(await postTool('team_ui_plan_decide', choice, {}, 'http://localhost:' + server.port))
      .toMatchObject({ status: 403, body: { ok: false, error: { code: 'TEAM_UNAUTHORIZED' } } });
    expect(await postTool('team_ui_plan_decide', { ...choice, caller_role: 'lead' }, {}))
      .toMatchObject({ body: { ok: false, error: { code: 'TEAM_INVALID_ARGUMENT' } } });
    expect(await seed.getPlan()).toMatchObject({ revision: 1, status: 'draft', decision_source: null });
    const page = await postTool('team_ui_get_snapshot', { ...target, plan_detail: { revision: 1, offset: 0 } }, {});
    expect(resultOf(page.body)).toEqual({ revision: 1, offset: 0, total: 1, next_offset: null, draft_tasks: [{
      key: 'one', subject: 'Draft', description: 'UI-visible body', blocked_by: [], write_scopes: [],
      verify_cmd: null, verify_timeout_seconds: null, review_model: null, max_review_rounds: null, task_id: null,
    }] });
    const decided = await postTool('team_ui_plan_decide', choice, {});
    expect(decided.body).toEqual({ ok: true, result: {
      status: 'rejected', revision: 2, decision: 'reject', decision_source: 'ui', task_count: 1,
    } });
    expect(await postTool('team_ui_plan_decide', choice, {})).toMatchObject({
      body: { ok: false, error: { code: 'TEAM_PLAN_STALE_REVISION' } },
    });
    expect(await seed.getPlan()).toMatchObject({ revision: 2, status: 'rejected', decision_source: 'ui' });
  });

  it('requires terminal review evidence for the exact revision and preserves the dependency gate', async () => {
    const board_id = 'sidecar-sec-review';
    const workspace = decisionWorkspace(board_id);
    const seed = openBoard(workspace, board_id);
    const target = { workspace_root: workspace, board_id };
    async function submitted(subject: string) {
      const task = await seed.createTask({ subject, description: 'existing delivery', reviewModel: 'independent', maxReviewRounds: 1 });
      const state = { taskId: task.id, caller: 'ext:author' };
      const claimed = await seed.updateTask({ ...state, action: 'claim', expectedRevision: task.revision });
      const completed = await seed.updateTask({ ...state, action: 'complete', expectedRevision: claimed.revision, output: 'author proof' });
      return { id: task.id, revision: completed.revision };
    }
    const unknown = await submitted('old unresolved reviewer');
    const exhausted = await submitted('confirmed automatic cap');
    const capped = await submitted('absolute ten-round cap');
    const modified = await submitted('new evidence invalidates eligibility');
    for (const [task, rounds] of [[exhausted, 2], [capped, 10], [modified, 2]] as const) {
      await seed.recordReviewOutcome({
        taskId: task.id, expectedRevision: task.revision, reviewStatus: 'changes_requested', reviewVerdict: 'changes_requested',
        reviewRounds: rounds, model: 'independent', reviewOutput: 'P1 evidence stays in the audit trail',
        blockReason: 'review_max_rounds_exceeded', manualReviewRequired: true,
      });
    }
    const edit = await seed.updateTask({
      taskId: modified.id, expectedRevision: modified.revision + 1, action: 'edit',
      caller: 'lead', callerRole: 'lead', output: 'different delivery',
    });
    const dependency = await seed.createTask({ subject: 'Dependent', description: 'waits for accepted evidence', blockedBy: [exhausted.id] });
    expect(dependency.ready).toBe(false);
    await expect(seed.updateTask({ taskId: dependency.id, expectedRevision: dependency.revision, action: 'claim', caller: 'next' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_BLOCKED' });
    await seed.close();

    const snapshot = await postTool('team_ui_get_snapshot', target, {});
    expect(resultOf(snapshot.body).tasks).toMatchObject([
      { id: unknown.id, review_eligibility: 'unknown', accepted: false },
      { id: exhausted.id, review_eligibility: 'manual_required', review_source: 'independent_reviewer',
        review_history: [{ source: 'independent_reviewer', verdict: 'changes_requested' }] },
      { id: capped.id, review_eligibility: 'not_required', accepted: false },
      { id: modified.id, review_eligibility: 'unknown', accepted: false },
      { id: dependency.id, ready: false },
    ]);
    const choose = (task_id: string, expected_revision: number, verdict = 'approved') => postTool('team_ui_task_review', {
      ...target, task_id, expected_revision, review_verdict: verdict, review_output: 'Operator inspected the evidence',
    }, {});
    expect(await choose(unknown.id, unknown.revision)).toMatchObject({ body: { ok: false, error: { code: 'TEAM_CONFLICT' } } });
    expect(await choose(capped.id, capped.revision + 1)).toMatchObject({ body: { ok: false, error: { code: 'TEAM_TASK_BLOCKED' } } });
    expect(await choose(modified.id, modified.revision + 1)).toMatchObject({ body: { ok: false, error: { code: 'TEAM_TASK_STALE_REVISION' } } });
    expect(await choose(modified.id, edit.revision)).toMatchObject({ body: { ok: false, error: { code: 'TEAM_CONFLICT' } } });
    expect(await choose(exhausted.id, exhausted.revision + 1)).toMatchObject({
      body: { ok: true, result: { task_id: exhausted.id, revision: exhausted.revision + 2, status: 'completed',
        accepted: true, review_status: 'caught_and_fixed', review_rounds: 3, review_source: 'ui' } },
    });
    expect(await choose(exhausted.id, exhausted.revision + 1)).toMatchObject({ body: { ok: false, error: { code: 'TEAM_TASK_STALE_REVISION' } } });
    const reopened = openBoard(workspace, board_id);
    expect(await reopened.getTask({ taskId: dependency.id })).toMatchObject({ ready: true });
    expect(await reopened.getTask({ taskId: exhausted.id, includeReviewText: true })).toMatchObject({
      accepted: true, output: 'author proof', review_history: [
        { source: 'independent_reviewer', text: 'P1 evidence stays in the audit trail' },
        { source: 'ui', text: 'Operator inspected the evidence' },
      ],
    });
  });

  it('does not authorize a workspace from request context, board arguments or SSE', async () => {
    const other = makeTemp('unknown-');
    const args = { workspace_root: other, board_id: 'default' };
    const context = { workspace_roots: [other] };
    for (const name of ['team_ui_bootstrap', 'team_ui_select_board', 'team_ui_board_archive']) {
      const response = name === 'team_ui_bootstrap' ? await postTool(name, {}, context) : await postTool(name, args, {});
      expect(response.body).toMatchObject({ ok: false, error: { code: 'TEAM_UNAUTHORIZED' } });
    }
    await expect(bridge.handleTool('team_ui_select_board', args)).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    const stream = await fetch(baseUrl + '/api/events?workspace=' + encodeURIComponent(other) + '&board_id=default');
    try { expect(stream.status).toBe(403); } finally { await stream.body?.cancel(); }
    expect(existsSync(join(other, STATE_DIR))).toBe(false);
  });

  it('refuses a cross-origin request', async () => {
    const response = await postTool('team_ui_bootstrap', {}, {}, 'http://evil.example');
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ ok: false, error: { code: 'TEAM_UNAUTHORIZED' } });
    const options = await fetch(baseUrl + '/api/tool', {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example' },
    });
    expect(options.status).toBe(403);
  });

  it('returns an empty selection for explicit empty workspace_roots instead of leaking boards', async () => {
    rmSync(join(home, '.gemini', 'config', 'agent-team', 'recent-boards.json'), { force: true });
    const response = await postTool('team_ui_bootstrap', {}, { workspace_roots: [] });
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(resultOf(response.body)).toEqual({
      boards: [],
      needs_selection: true,
      sidecar_mode: true,
      runtime_connected: false,
    });
    // The populated workspace of this suite exists, yet none of its boards leaked.
    const response2 = await postTool('team_ui_bootstrap', { include_archived: true }, {});
    expect(response2.body.ok).toBe(true);
    expect(resultOf(response2.body).boards).toEqual([]);
  });

  it('bootstraps a populated workspace and selects the matched conversation board', async () => {
    const response = await postTool(
      'team_ui_bootstrap',
      {},
      { workspace_roots: [workspaceSnap], conversation_id: CONVERSATION_ID },
    );
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    const result = resultOf(response.body);
    const boards = (result.boards ?? []) as Record<string, unknown>[];
    expect(boards.length).toBe(2);
    expect(result.board_id).toBe('conv-board');
    expect(result.workspace_root).toBe(realpathSync(workspaceSnap));
    expect(result.sidecar_mode).toBe(true);
    for (const board of boards) expect(board.workspace_root).toBe(realpathSync(workspaceSnap));
    const matched = boards.find((board) => board.board_id === 'conv-board');
    expect(matched).toMatchObject({
      lead_conversation_id: CONVERSATION_ID,
      active_task_count: 1,
      task_count: 1,
    });
    const idle = boards.find((board) => board.board_id === 'default');
    expect(idle).toMatchObject({ task_count: 1 });
    expect(idle?.active_task_count).toBeUndefined();

    // No conversation hint: the active board still wins over the idle one.
    const noHint = await postTool('team_ui_bootstrap', {}, { workspace_roots: [workspaceSnap] });
    expect(noHint.body.ok).toBe(true);
    expect(resultOf(noHint.body).board_id).toBe('conv-board');
  });

  it('enables the Sidecar in an isolated host config and preserves every key', async () => {
    const configDirectory = join(home, '.gemini', 'config');
    mkdirSync(configDirectory, { recursive: true });
    const configFile = join(configDirectory, 'config.json');
    writeFileSync(configFile, JSON.stringify({
      theme: 'dark',
      sidecars: {
        'other/plugin': { enabled: false },
        'rein1t--agent-team/team-wake': { enabled: true },
        'agent-team/team-wake': { custom: 42 },
      },
    }));

    const before = await postTool('team_ui_approval_get', { workspace_root: workspaceSnap }, {});
    expect(before.body.ok).toBe(true);
    expect(resultOf(before.body)).toMatchObject({ sidecar_enabled: false, sidecar_id: 'agent-team/team-wake' });
    const response = await postTool('team_ui_sidecar_enable', {}, {});
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    const result = resultOf(response.body);
    expect(result.enabled).toBe(true);
    expect(result.created).toBe(false);
    expect(result.path).toBe(configFile);
    expect(result.sidecar_id).toBe('agent-team/team-wake');
    const document: unknown = JSON.parse(readFileSync(configFile, 'utf8'));
    expect(document).toEqual({
      theme: 'dark',
      sidecars: {
        'other/plugin': { enabled: false },
        'rein1t--agent-team/team-wake': { enabled: true },
        'agent-team/team-wake': { custom: 42, enabled: true },
      },
    });
    const after = await postTool('team_ui_approval_get', { workspace_root: workspaceSnap }, {});
    expect(after.body.ok).toBe(true);
    expect(resultOf(after.body)).toMatchObject({ sidecar_enabled: true, sidecar_id: 'agent-team/team-wake' });
  });

  it('returns a snapshot with native activity', async () => {
    const response = await postTool(
      'team_ui_get_snapshot',
      { workspace_root: workspaceSnap, board_id: 'conv-board' },
      { workspace_roots: [workspaceSnap] },
    );
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    const result = resultOf(response.body);
    expect(result.board_id).toBe('conv-board');
    expect(result.archived).toBe(false);
    expect(Array.isArray(result.native_activity)).toBe(true);
    expect(result.native_activity).toEqual([]);
    const tasks = (result.tasks ?? []) as { id?: string; status?: string }[];
    expect(tasks.map((task) => task.status)).toEqual(['in_progress']);
    const nodes = (result.nodes ?? []) as { id?: string }[];
    expect(nodes.length).toBeGreaterThan(0);
  });

  it('reports an unknown tool as a redacted error envelope', async () => {
    const response = await postTool('team_ui_not_a_tool', {}, {});
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(false);
    expect(response.body.error).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
  });

  it('dispatches only exact avatar import RPC names without releasing an active stage on invalid calls', async () => {
    const scope = { workspace_root: workspaceSnap, scope: 'workspace' };
    const context = { workspace_roots: [workspaceSnap] };
    const packRoot = join(workspaceSnap, STATE_DIR, 'avatar-packs');
    const manifest = { schemaVersion: 2, id: 'sidecar-art', name: 'Sidecar art', avatars: { test: { src: 'test.png' } } };
    async function invoke(name: string, args: Record<string, unknown>) {
      const response = await postTool(name, args, context);
      expect(response.status).toBe(200);
      return response.body;
    }
    const failure = (code: string) => ({ ok: false, error: { code } });
    const begin = 'team_ui_avatar_import_begin';
    const files = 'team_ui_avatar_import_files';
    const commit = 'team_ui_avatar_import_commit';
    const abort = 'team_ui_avatar_import_abort';
    const untrustedRoot = makeTemp('untrusted-import-');
    expect(await invoke(begin, { ...scope, workspace_root: untrustedRoot, manifest }))
      .toMatchObject(failure('TEAM_UNAUTHORIZED'));
    expect(existsSync(join(untrustedRoot, STATE_DIR))).toBe(false);

    const started = await invoke(begin, { ...scope, manifest });
    expect(started.ok).toBe(true);
    const { import_id } = resultOf(started);
    expect(resultOf(started)).toEqual({
      import_id: expect.stringMatching(/^[a-f0-9]{32}$/u), pack_id: 'sidecar-art', expected_files: ['test.png'],
    });
    const handle = { ...scope, import_id };
    const stage = '.staging-' + import_id;
    const png = readFileSync(resolve('mcp-server/src/assets/avatar-packs/chibi-doll/kimi.png')).toString('base64');
    const batch = { ...handle, files: [{ name: 'test.png', png }] };
    for (const [name, args] of [
      ['team_ui_avatar_pack_import_begin', { ...scope, manifest: { ...manifest, id: 'old-sidecar' } }],
      ['team_ui_avatar_pack_import_files', batch],
      ['team_ui_avatar_pack_import_commit', { ...handle, activate: true }],
      ['team_ui_avatar_pack_import_abort', handle],
      ['team_ui_avatar_pack_import_misspelled', handle],
      ['team_ui_avatar_import_abort_extra', handle],
    ] as const) {
      expect(await invoke(name, args), name).toMatchObject(failure('TEAM_INVALID_ARGUMENT'));
    }
    expect(await invoke(abort, { ...handle, scope: 'global' })).toMatchObject(failure('TEAM_UNAUTHORIZED'));
    expect(await invoke(abort, { ...handle, workspace_root: workspaceSse })).toMatchObject(failure('TEAM_UNAUTHORIZED'));
    expect(await invoke(files, { ...handle, files: [] })).toMatchObject(failure('TEAM_INVALID_ARGUMENT'));
    expect(readdirSync(packRoot)).toEqual([stage]);
    expect(readdirSync(join(packRoot, stage))).toEqual([]);

    expect(await invoke(files, batch)).toEqual({ ok: true, result: { ok: true } });
    expect(await invoke(commit, { ...handle, activate: true })).toEqual({
      ok: true, result: { ok: true, pack_id: 'sidecar-art' },
    });
    expect(readFileSync(join(packRoot, 'sidecar-art', 'test.png')).toString('base64')).toBe(png);
    expect(await invoke('team_ui_avatar_pack_get', { ...scope, pack_scope: 'workspace', pack_id: 'sidecar-art' })).toMatchObject({
      ok: true, result: { avatars: { test: { src: 'data:image/png;base64,' + png } } },
    });
    const replacement = await invoke(begin, { ...scope, manifest, overwrite: true });
    expect(replacement.ok).toBe(true);
    const replacementId = resultOf(replacement).import_id;
    expect(replacementId).toEqual(expect.stringMatching(/^[a-f0-9]{32}$/u));
    expect(readdirSync(packRoot).sort()).toEqual(['.staging-' + replacementId, 'sidecar-art']);
    expect(await invoke(abort, { ...handle, import_id: replacementId })).toEqual({ ok: true, result: { ok: true } });
    expect(readdirSync(packRoot)).toEqual(['sidecar-art']);
    expect(await invoke('team_ui_avatar_pack_delete', { ...scope, pack_id: 'sidecar-art' })).toEqual({
      ok: true, result: { ok: true, pack_id: 'sidecar-art' },
    });
    expect(readdirSync(packRoot)).toEqual([]);
  });

  it('enforces strict per-project isolation in Sidecar without mixing other projects', async () => {
    const configDir = join(home, '.gemini', 'config', 'agent-team');
    const recentFile = join(configDir, 'recent-boards.json');
    const activeFile = join(configDir, 'active-workspace.json');
    const wsOld = makeTemp('bot-ws-');
    const wsActive = makeTemp('agy-ws-');
    try {
      const oldBoard = openBoard(wsOld, 'accept-handoff-02');
      const oldTask = await oldBoard.createTask({ subject: 'stale task', description: 'abandoned', caller: 'lead' });
      await oldBoard.updateTask({
        taskId: oldTask.id, expectedRevision: oldTask.revision,
        action: 'claim', caller: 'lead', callerRole: 'lead',
      });
      await oldBoard.close();
      await updateBoardActivity({ workspaceRoot: wsOld, stateDir: STATE_DIR, boardId: 'accept-handoff-02' }, (doc) => {
        doc.updated_at = '2026-01-01T10:00:00.000Z';
      });

      const activeBoard = openBoard(wsActive, 'default');
      await activeBoard.createTask({ subject: 'current work', description: 'active project', caller: 'lead' });
      await activeBoard.close();
      await updateBoardActivity({ workspaceRoot: wsActive, stateDir: STATE_DIR, boardId: 'default' }, (doc) => {
        doc.lead_conversation_id = OTHER_CONVERSATION_ID;
      });

      mkdirSync(configDir, { recursive: true });
      writeFileSync(recentFile, JSON.stringify({
        boards: [
          { workspace_root: wsActive, board_id: 'default', updated_at: new Date(Date.now() + 60_000).toISOString() },
          { workspace_root: wsOld, board_id: 'accept-handoff-02', updated_at: '2026-01-01T10:00:00.000Z' },
        ],
      }));
      writeFileSync(activeFile, JSON.stringify({
        workspace_root: wsActive,
        conversation_id: OTHER_CONVERSATION_ID,
        updated_at: new Date().toISOString(),
      }));

      // 1) When host explicitly passes workspace_roots: [wsOld], Sidecar returns ONLY wsOld (never mixes wsActive).
      const scopedOld = await postTool('team_ui_bootstrap', {}, { workspace_roots: [wsOld] });
      expect(scopedOld.body.ok).toBe(true);
      const scopedOldResult = resultOf(scopedOld.body);
      expect(scopedOldResult.workspace_root).toBe(realpathSync(wsOld));
      expect(scopedOldResult.board_id).toBe('accept-handoff-02');
      const oldBoards = (scopedOldResult.boards ?? []) as Array<{ workspace_root?: string }>;
      expect(oldBoards.length).toBe(1);
      expect(oldBoards.every((b) => b.workspace_root === realpathSync(wsOld))).toBe(true);

      // 2) Without host workspace_roots, Sidecar locks strictly to active-workspace.json (wsActive only, never mixes wsOld)
      //    and exposes both known workspaces for the dedicated project switcher.
      const activeOnly = await postTool('team_ui_bootstrap', {}, { workspace_roots: [] });
      expect(activeOnly.body.ok).toBe(true);
      const activeOnlyResult = resultOf(activeOnly.body);
      expect(activeOnlyResult.workspace_root).toBe(realpathSync(wsActive));
      expect(activeOnlyResult.board_id).toBe('default');
      const activeBoards = (activeOnlyResult.boards ?? []) as Array<{ workspace_root?: string }>;
      expect(activeBoards.length).toBe(1);
      expect(activeBoards.every((b) => b.workspace_root === realpathSync(wsActive))).toBe(true);
      const wsList = (activeOnlyResult.workspaces ?? []) as Array<{ workspace_root?: string }>;
      expect(wsList.some((w) => w.workspace_root === realpathSync(wsActive))).toBe(true);
      expect(wsList.some((w) => w.workspace_root === realpathSync(wsOld))).toBe(true);

      // 2b) Explicit switch_workspace_root switches to wsOld with strict isolation, then switches back to wsActive.
      const switchedOld = await postTool('team_ui_bootstrap', { switch_workspace_root: wsOld }, { workspace_roots: [] });
      expect(switchedOld.body.ok).toBe(true);
      expect(resultOf(switchedOld.body)).toMatchObject({
        workspace_root: realpathSync(wsOld),
        board_id: 'accept-handoff-02',
      });
      expect(((resultOf(switchedOld.body).boards ?? []) as Array<{ workspace_root?: string }>)
        .every((b) => b.workspace_root === realpathSync(wsOld))).toBe(true);
      const switchedBack = await postTool('team_ui_bootstrap', { switch_workspace_root: wsActive }, { workspace_roots: [] });
      expect(switchedBack.body.ok).toBe(true);
      expect(resultOf(switchedBack.body)).toMatchObject({
        workspace_root: realpathSync(wsActive),
        board_id: 'default',
      });

      // 3) Archiving all boards in wsActive stays strictly in wsActive and NEVER leaks wsOld.
      const arch = await postTool('team_ui_board_archive', { workspace_root: wsActive, board_id: 'default', archived: true }, {});
      expect(arch.body.ok).toBe(true);
      const afterArchive = await postTool('team_ui_bootstrap', {}, { workspace_roots: [] });
      expect(afterArchive.body.ok).toBe(true);
      expect(resultOf(afterArchive.body)).toMatchObject({
        boards: [],
        needs_selection: true,
        active_workspace_root: realpathSync(wsActive),
      });
    } finally {
      rmSync(recentFile, { force: true });
      rmSync(activeFile, { force: true });
    }
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/events (SSE)                                                      */
/* -------------------------------------------------------------------------- */

describe('SSE event stream', () => {
  const idlePollMs = 600_000;

  function gate() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  }

  async function baselineFixture() {
    const privateHome = makeTemp('sse-baseline-home-');
    const directory = join(privateHome, '.gemini', 'config', 'agent-team', 'runtime-control');
    const descriptor = join(directory, 'descriptor.json');
    mkdirSync(directory, { recursive: true });
    writeFileSync(descriptor, JSON.stringify({ instance: 'initial' }));
    const authorize = vi.fn(() => true);
    const dedicated = webUi.createSidecarWebServer({ htmlPath, home: privateHome, pollMs: idlePollMs,
      bridge: { isWorkspaceAuthorized: authorize } });
    const { url } = await dedicated.start();
    const endpoint = url + '/api/events?workspace=' + encodeURIComponent(workspaceSse) + '&board_id=ready-baseline';
    return { dedicated, endpoint, descriptor, authorize };
  }

  function observeBaseline(descriptor: string, ...holds: ReturnType<typeof gate>[]) {
    const originalStat = fsPromises.stat;
    let samples = 0;
    const stat = vi.spyOn(fsPromises, 'stat').mockImplementation(async (path, options) => {
      if (path === descriptor) await holds[samples++]?.wait;
      return originalStat(path, options);
    });
    syncBuiltinESMExports();
    return { samples: () => samples, restore: () => {
      for (const hold of holds) hold.release();
      stat.mockRestore();
      syncBuiltinESMExports();
    } };
  }

  it('waits for each stream’s baseline even when a new client joins an in-flight sample', async () => {
    const { dedicated, endpoint, descriptor, authorize } = await baselineFixture();
    const initial = gate(), joined = gate();
    const baseline = observeBaseline(descriptor, initial, joined);
    const writes = vi.spyOn(ServerResponse.prototype, 'write');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const readyWrites = () => writes.mock.calls.filter(([chunk], index) => {
      const response = writes.mock.contexts[index] as ServerResponse;
      return response.req.url?.includes('board_id=ready-baseline') && typeof chunk === 'string' && chunk.startsWith('event: ready\n');
    }).length;
    const first = openSse(endpoint);
    let second: SseStream | undefined;
    try {
      await waitFor(() => first.status() === 200 && baseline.samples() === 1, 'initial asynchronous baseline stat');
      expect(readyWrites()).toBe(0);

      const beforeJoin = authorize.mock.calls.length;
      second = openSse(endpoint);
      // The joiner’s debounce runs (reauthorizing both streams) while the first stat is held.
      await waitFor(() => second?.status() === 200 && authorize.mock.calls.length >= beforeJoin + 3, 'joiner debounce during initial sample');
      expect(baseline.samples()).toBe(1);
      expect(readyWrites()).toBe(0);

      initial.release();
      await first.waitFor('ready');
      await waitFor(() => baseline.samples() === 2, 'a new baseline round for the joiner');
      expect(readyWrites()).toBe(1);
      joined.release();
      await second.waitFor('ready');
      expect(readyWrites()).toBe(2);

      writeFileSync(descriptor, JSON.stringify({ instance: 'replacement' }));
      // Drive the existing poll callback so notification does not depend on fs.watch support.
      const poll = intervals.mock.calls.find(([, delay]) => delay === idlePollMs)?.[0];
      expect(poll).toBeDefined();
      poll?.();
      await Promise.all([first, second].map(async stream => {
        const changed = await stream.waitFor('boards_changed', data => (data as { global?: boolean })?.global === true);
        expect(JSON.parse(changed.data)).toMatchObject({ global: true, workspace_root: realpathSync(workspaceSse) });
      }));
      expect(readyWrites()).toBe(2);
    } finally {
      first.abort();
      second?.abort();
      baseline.restore();
      writes.mockRestore();
      intervals.mockRestore();
      await dedicated.close();
    }
  });

  it('releases an unseeded group when the last client disconnects', async () => {
    const { dedicated, endpoint, descriptor } = await baselineFixture();
    const baseline = observeBaseline(descriptor, gate());
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const stream = openSse(endpoint);
    let replacement: SseStream | undefined;
    try {
      await waitFor(() => stream.status() === 200 && baseline.samples() === 1, 'a held baseline for the disconnecting client');
      const index = intervals.mock.calls.findIndex(([, delay]) => delay === idlePollMs);
      expect(index).toBeGreaterThanOrEqual(0);
      const poll = intervals.mock.results[index]?.value;
      expect(poll).toBeDefined();
      stream.abort();
      await waitFor(() => clear.mock.calls.some(([timer]) => timer === poll), 'the disconnected group’s poll timer to clear');
      await waitFor(() => stream.ended(), 'the unready stream to end');
      expect(stream.events).toEqual([]);

      // A reconnect on the same key must not be chained to the discarded, held scan.
      replacement = openSse(endpoint);
      await replacement.waitFor('ready');
      expect(baseline.samples()).toBe(2);
    } finally {
      stream.abort();
      replacement?.abort();
      baseline.restore();
      intervals.mockRestore();
      clear.mockRestore();
      await dedicated.close();
    }
  });

  it('announces readiness, board changes, snapshot changes and native growth', async () => {
    const eventsUrl = baseUrl + '/api/events?workspace=' + encodeURIComponent(workspaceSse)
      + '&board_id=default&conversation_id=' + CONVERSATION_ID;
    const stream = openSse(eventsUrl);
    try {
      const ready = await stream.waitFor('ready');
      expect(stream.status()).toBe(200);
      expect(JSON.parse(ready.data)).toEqual({ ok: true });

      // A new board directory under .agent-team changes the board list.
      mkdirSync(join(workspaceSse, STATE_DIR, 'second'), { recursive: true });
      writeFileSync(join(workspaceSse, STATE_DIR, 'second', 'journal.jsonl'), '');
      const boardsChanged = await stream.waitFor('boards_changed');
      const boardsPayload = JSON.parse(boardsChanged.data) as { boards?: string[]; workspace_root?: string };
      expect(boardsPayload.boards).toEqual(expect.arrayContaining(['default', 'second']));
      expect(boardsPayload.workspace_root).toBe(realpathSync(workspaceSse));

      // A write inside the open board changes its snapshot fingerprint.
      const board = openBoard(workspaceSse, 'default');
      await board.createTask({ subject: 'live change', description: 'triggers the snapshot event', caller: 'lead' });
      await board.close();
      const snapshotChanged = await stream.waitFor('snapshot_changed');
      expect(JSON.parse(snapshotChanged.data)).toMatchObject({
        board_id: 'default',
        workspace_root: realpathSync(workspaceSse),
      });

      // Native transcript growth is announced once a non-Lead binding exists.
      const transcript = nativeTranscriptFile(CONVERSATION_ID);
      mkdirSync(join(transcript, '..'), { recursive: true });
      writeFileSync(transcript, JSON.stringify({
        role: 'assistant',
        text: 'native step one',
        timestamp: new Date().toISOString(),
      }) + '\n');
      writeNativeBinding(workspaceSse, 'default', NATIVE_MEMBER, CONVERSATION_ID);
      const native = await stream.waitFor('native_activity', (data) => {
        const value = data as { activity?: { entries?: { text?: string }[] }[] } | undefined;
        const entries = value?.activity?.[0]?.entries ?? [];
        return entries.some((entry) => entry.text === 'native step one');
      });
      const nativePayload = JSON.parse(native.data) as {
        board_id?: string;
        workspace_root?: string;
        conversation_id?: string;
        activity?: { member_id?: string; role?: string; available?: boolean; entries?: { kind?: string; text?: string }[] }[];
      };
      expect(nativePayload.board_id).toBe('default');
      expect(nativePayload.conversation_id).toBe(CONVERSATION_ID);
      expect(nativePayload.activity).toHaveLength(1);
      expect(nativePayload.activity?.[0]).toMatchObject({ member_id: NATIVE_MEMBER, role: 'worker', available: true });

      // The Lead conversation is never projected as teammate activity.
      const leadOnly = await bridge.readNativeSubagentActivity(workspaceSse, 'default');
      expect(leadOnly.map((entry) => entry.member_id)).toEqual([NATIVE_MEMBER]);

      // Silent degradation: malformed lines and a vanished transcript never throw,
      // keep the last good entries and leave the stream usable.
      writeFileSync(transcript, 'not-json\n{"role":"unknown","text":"ignored"}\n');
      const degraded = await bridge.readNativeSubagentActivity(workspaceSse, 'default');
      expect(Array.isArray(degraded)).toBe(true);
      expect(degraded[0]?.entries.some((entry) => entry.text === 'native step one')).toBe(true);
      unlinkSync(transcript);
      const missing = await bridge.readNativeSubagentActivity(workspaceSse, 'default');
      expect(Array.isArray(missing)).toBe(true);
      expect(missing[0]?.available).toBe(true);
      expect(stream.events.every((entry) => entry.event !== 'error')).toBe(true);
      expect(stream.ended()).toBe(false);

      // The stream still delivers after the degraded native poll.
      mkdirSync(join(workspaceSse, STATE_DIR, 'third'), { recursive: true });
      writeFileSync(join(workspaceSse, STATE_DIR, 'third', 'journal.jsonl'), '');
      const third = await stream.waitFor('boards_changed', (data) => {
        const value = data as { boards?: string[] } | undefined;
        return value?.boards?.includes('third') === true;
      });
      expect(JSON.parse(third.data)).toMatchObject({ workspace_root: realpathSync(workspaceSse) });
      expect(stream.ended()).toBe(false);
    } finally {
      stream.abort();
    }
  }, 60_000);

  it('announces global boards_changed when a runtime descriptor changes in place', async () => {
    const directory = join(home, '.gemini', 'config', 'agent-team', 'runtime-control');
    const descriptor = join(directory, 'sse-test.json');
    mkdirSync(directory, { recursive: true });
    writeFileSync(descriptor, JSON.stringify({ instance: 'initial' }));
    const stream = openSse(baseUrl + '/api/events?workspace=' + encodeURIComponent(workspaceSse) + '&board_id=default');
    try {
      await stream.waitFor('ready');
      expect(stream.events.some(({ event }) => event === 'boards_changed')).toBe(false);
      writeFileSync(descriptor, JSON.stringify({ instance: 'replacement' }));
      const changed = await stream.waitFor('boards_changed', data => (data as { global?: boolean })?.global === true);
      expect(JSON.parse(changed.data)).toMatchObject({ global: true, workspace_root: realpathSync(workspaceSse) });
      expect(stream.ended()).toBe(false);
    } finally {
      stream.abort();
      rmSync(descriptor, { force: true });
    }
  });

  it('announces global boards_changed over SSE when another project updates recent-boards.json', async () => {
    const recentFile = join(home, '.gemini', 'config', 'agent-team', 'recent-boards.json');
    const stream = openSse(baseUrl + '/api/events?workspace=' + encodeURIComponent(workspaceSse) + '&board_id=default');
    try {
      await stream.waitFor('ready');
      mkdirSync(join(home, '.gemini', 'config', 'agent-team'), { recursive: true });
      writeFileSync(recentFile, JSON.stringify({
        boards: [{ workspace_root: workspaceSnap, board_id: 'conv-board', updated_at: new Date().toISOString() }],
      }));
      const changed = await stream.waitFor('boards_changed', (data) => {
        const rec = data as { global?: boolean } | undefined;
        return rec?.global === true;
      });
      expect(JSON.parse(changed.data)).toMatchObject({ global: true });
    } finally {
      stream.abort();
      rmSync(recentFile, { force: true });
    }
  }, 20_000);

  it('rejects a relative workspace or an unsafe board id on the stream route', async () => {
    const relative = await fetch(baseUrl + '/api/events?workspace=relative%2Fpath');
    expect(relative.status).toBe(400);
    const badBoard = await fetch(baseUrl + '/api/events?board_id=' + encodeURIComponent('bad board'));
    expect(badBoard.status).toBe(400);
  });

  it('echoes Access-Control-Allow-Origin for an allowed vscode-webview Origin on /api/events', async () => {
    const origin = 'vscode-webview://antigravity-aux-pane';
    const controller = new AbortController();
    try {
      const response = await fetch(baseUrl + '/api/events', {
        headers: { Origin: origin },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('vary')).toBe('Origin');
    } finally {
      controller.abort();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Shutdown                                                                   */
/* -------------------------------------------------------------------------- */

describe('clean shutdown', () => {
  it('releases the port and closes active SSE connections', async () => {
    const dedicated = webUi.createSidecarWebServer({
      port: 0,
      host: '127.0.0.1',
      htmlPath,
      bridge,
      stateDir: STATE_DIR,
      home,
      brainDir,
      pollMs: 40,
      heartbeatMs: 1_000,
    });
    const started = await dedicated.start();
    const origin = 'http://127.0.0.1:' + started.port;
    const secondHtml = await (await fetch(origin + '/')).text();
    expect(secondHtml.includes(sessionToken)).toBe(false);
    const stream = openSse(origin + '/api/events?workspace=' + encodeURIComponent(workspaceSse));
    await stream.waitFor('ready');
    const health = await fetch(origin + '/health');
    expect(health.status).toBe(200);
    expect(dedicated.port).toBe(started.port);

    await dedicated.close();
    expect(dedicated.port).toBe(0);
    await waitFor(() => stream.ended(), 'the SSE connection to end');
    expect(stream.ended()).toBe(true);

    let refused = false;
    try {
      await fetch(origin + '/health');
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);

    // Closing twice is safe; starting a closed server is refused.
    await dedicated.close();
    let restartError: unknown;
    try {
      await dedicated.start();
    } catch (thrown) {
      restartError = thrown;
    }
    expect(restartError).toBeDefined();
    expect((restartError as Error).message).toContain('closed');
    stream.abort();
  }, 60_000);

  it('keeps the shared server healthy after the dedicated instance closed', async () => {
    const response = await fetch(baseUrl + '/health');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.mode).toBe('sidecar-aux-pane');
    expect(existsSync(htmlPath)).toBe(true);
    expect(realpathSync(home).length).toBeGreaterThan(0);
    expect(OTHER_CONVERSATION_ID).not.toBe(CONVERSATION_ID);
  });
});

/**
 * E2-4 / P1-15 and E2-7 / P1-11 regressions for MCP App board reads, cleanup and avatar settings.
 *
 * Every fixture lives inside a per-suite temp root and the user home is
 * redirected before the App reads global avatar locations. No real board,
 * config, models, or backup files are touched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIVITY_COMPLETED_MS, ACTIVITY_FILE_NAME, MAX_ACTIVITY_BYTES, MAX_ACTIVITY_MEMBERS, updateBoardActivity } from '../src/activity.js';
import { createMcpAppFixture } from "./mcp-app-fixture.js";
import { loadModelRegistry } from "../src/external/config.js";
import { createWebRedactor } from "../src/external/web-config.js";
import { TranscriptStore } from '../src/external/transcripts.js';
import { startRuntimeControlServer } from '../src/runtime-control.js';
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

function makeApp(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env) {
  return createMcpAppFixture({ workspaceRoot, stateDir: STATE_DIR, env, home: SESSION_HOME,
    verifyRedactorFor: async () => createWebRedactor({ workspaceRoot, env, home: SESSION_HOME }, loadModelRegistry(workspaceRoot, { env }).redact),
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

describe('MCP App credential rotation', () => {
  it('re-redacts task diffs and unchanged transcripts after Web config changes and an ENV-rotated restart', async () => {
    const workspace = makeWorkspace('rotation-');
    const boardId = 'rotation';
    const memberId = 'ext:worker';
    const env = { AGENT_TEAM_WORKSPACE_ROOT: workspace, DEEPSEEK_API_KEY: 'old-env-fixture!' };
    let app = makeApp(workspace, env);
    const board = new TaskBoard({ workspaceRoot: workspace, boardId, stateDir: STATE_DIR });
    const literalValue = 'rotated-web-fixture!';
    const envValue = 'rotated-env-fixture!';
    const text = (left: string, right: string) => `Comparison: ${left} and ${right}`;
    const historical = text(literalValue, envValue);
    const statePath = join(workspace, STATE_DIR);
    const writeConfig = (value: string) => writeRotationWebConfig(statePath, value);
    const transcript = new TranscriptStore(workspace, boardId, memberId, value => value, STATE_DIR);
    const readPage = (cursor: Record<string, unknown>) => app.call(boardId, 'team_ui_member_transcript', {
      member_id: memberId, limit: 1, ...cursor,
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
      const readDiff = () => app.call(boardId, 'team_ui_task_diff', { task_id: task.id });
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
      // The running MCP runtime captures its model environment at startup.
      await app.close();
      env.DEEPSEEK_API_KEY = envValue;
      app = makeApp(workspace, env);
      const hidden = [literalValue, envValue];
      await expectRedaction(text('[redacted]', '[redacted]'), { after_index: 0 }, 1, hidden);

      // The retained snapshot projection also keeps Web redaction when the model file is unreadable.
      await updateBoardActivity({ workspaceRoot: workspace, stateDir: STATE_DIR, boardId }, document => {
        const at = new Date().toISOString();
        document.members.push({ member_id: memberId, label: "Fixture", kind: "external", role: "worker",
          state: "idle", state_at: at, updated_at: at, logs: [{ at, state: "idle", label: historical }] });
      });
      writeFileSync(join(statePath, "models.json"), "{", { mode: 0o600 });
      const snap = await app.call(boardId, "team_ui_get_snapshot");
      const serialized = JSON.stringify(snap);
      expect(serialized).toContain(text("[redacted]", "[redacted]"));
      for (const value of hidden) expect(serialized).not.toContain(value);
    } finally {
      await Promise.all([board.close(), app.close()]);
    }
  }, 15_000);

});

describe('E2-4 MCP App board cleanup', () => {
  it('skips unsafe or malformed raw activity without a peer, but archives other finished boards', async () => {
    const workspace = makeWorkspace('uncertain-');
    const app = makeApp(workspace);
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

      const result = await app.call('finished', 'team_ui_boards_cleanup');
      expect(stringList(result.skipped).sort()).toEqual(kept.sort());
      expect(stringList(result.archived).sort()).toEqual(archived.sort());
      for (const boardId of kept) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(false);
      for (const boardId of archived) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('skips a board when multiple live runtimes claim it with conflicting member evidence', async () => {
    const workspace = makeWorkspace('conflicting-');
    const app = makeApp(workspace);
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
      const result = await app.call('finished', 'team_ui_boards_cleanup');
      expect(result.skipped).toEqual(['conflicting']);
      expect(result.archived).toEqual(['finished']);
      expect(existsSync(join(workspace, STATE_DIR, 'conflicting', 'archive.json'))).toBe(false);
    } finally {
      await Promise.all([...peers.map(peer => peer.close()), app.close()]);
    }
  });

  it('skips finished boards that still hold idle or blocked external members', async () => {
    const workspace = makeWorkspace('cleanup-');
    const app = makeApp(workspace);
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

      const cleanup = await app.call('done-board', 'team_ui_boards_cleanup');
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
      await app.close();
    }
  });
});

describe('E2-7 MCP App avatar upload', () => {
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
    const app = makeApp(workspace);
    try {
      await expect(app.call('default',
        'team_ui_avatar_upload',
        { scope: 'workspace', ...uploadBase },
      )).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
        details: { issues: expect.arrayContaining([expect.objectContaining({ path: ['pack_id'] })]) },
      });
    } finally {
      await app.close();
    }

    const workspacePacks = join(workspace, STATE_DIR, 'avatar-packs');
    const globalPacks = join(SESSION_HOME, '.gemini', 'config', 'agent-team', 'avatar-packs');
    expect(existsSync(join(workspacePacks, 'undefined'))).toBe(false);
    expect(existsSync(join(globalPacks, 'undefined'))).toBe(false);
    expect(existsSync(workspacePacks)).toBe(false);
  });

  it('rejects a missing avatar_key before creating the pack directory', async () => {
    const workspace = makeWorkspace('missing-key-');
    const app = makeApp(workspace);
    try {
      await expect(app.call('default',
        'team_ui_avatar_upload',
        {
          scope: 'workspace',
          pack_id: 'e2-missing-key',
          ...uploadBase,
          avatar_key: undefined,
        },
      )).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
        details: { issues: expect.arrayContaining([expect.objectContaining({ path: ['avatar_key'] })]) },
      });
    } finally {
      await app.close();
    }

    const workspacePacks = join(workspace, STATE_DIR, 'avatar-packs');
    expect(existsSync(join(workspacePacks, 'e2-missing-key'))).toBe(false);
    expect(existsSync(join(workspacePacks, 'undefined'))).toBe(false);
    expect(existsSync(workspacePacks)).toBe(false);
  });

  it('uses a bound view for an avatar upload and rejects explicit routing fields', async () => {
    const workspace = makeWorkspace('routed-');
    const app = makeApp(workspace);
    const args = { scope: 'workspace', pack_id: 'routed', ...uploadBase };
    try {
      await expect(app.call('default', 'team_ui_avatar_upload', { ...args, workspace_root: workspace }))
        .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
      expect(existsSync(join(workspace, STATE_DIR, 'avatar-packs'))).toBe(false);
      await app.call('default', 'team_ui_avatar_upload', args);
      expect(existsSync(join(workspace, STATE_DIR, 'avatar-packs', 'routed', 'pack.json'))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('passes the resolved default scope to avatar upload', async () => {
    const workspace = makeWorkspace('default-scope-');
    const app = makeApp(workspace);
    try {
      await app.call('default', 'team_ui_avatar_upload', { pack_id: 'e2-default-scope', ...uploadBase });
    } finally {
      await app.close();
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

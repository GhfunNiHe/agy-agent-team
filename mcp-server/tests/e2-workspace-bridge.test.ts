/**
 * E2-4 / P1-15 and E2-7 / P1-11 regressions for the Sidecar web bridge.
 *
 * Every fixture lives inside a per-suite temp root and the user home is
 * redirected before the bridge reads global avatar locations. No real board,
 * config, models, or backup files are touched.
 */
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIVITY_COMPLETED_MS, ACTIVITY_FILE_NAME, MAX_ACTIVITY_BYTES, MAX_ACTIVITY_MEMBERS, updateBoardActivity } from '../src/activity.js';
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

function makeBridge(workspace: string): SidecarWebBridge {
  return createSidecarWebBridge({
    stateDir: STATE_DIR,
    home: SESSION_HOME,
    brainDir: join(SESSION_ROOT, 'brain'),
    env: { ...process.env, AGENT_TEAM_WORKSPACE_ROOT: workspace },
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

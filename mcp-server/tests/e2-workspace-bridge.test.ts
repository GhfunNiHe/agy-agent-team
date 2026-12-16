/**
 * E2-4 / P1-15 and E2-7 / P1-11 regressions for the Sidecar web bridge.
 *
 * Every fixture lives inside a per-suite temp root and the user home is
 * redirected before the bridge reads global avatar locations. No real board,
 * config, models, or backup files are touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTIVITY_FILE_NAME, updateBoardActivity } from '../src/activity.js';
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
  const at = new Date().toISOString();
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
  it('skips only the finished board whose activity cannot be read', async () => {
    const workspace = makeWorkspace('uncertain-');
    const bridge = makeBridge(workspace);
    try {
      await createCompletedBoard(workspace, 'uncertain');
      await createCompletedBoard(workspace, 'finished');
      writeFileSync(join(workspace, STATE_DIR, 'uncertain', ACTIVITY_FILE_NAME), '{');
      const result = await bridge.handleTool('team_ui_boards_cleanup', { workspace_root: workspace }, { workspaceRoots: [workspace] });
      expect(result.skipped).toEqual(['uncertain']);
      expect(result.archived).toEqual(['finished']);
      expect(existsSync(join(workspace, STATE_DIR, 'uncertain', 'archive.json'))).toBe(false);
    } finally {
      await bridge.close();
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

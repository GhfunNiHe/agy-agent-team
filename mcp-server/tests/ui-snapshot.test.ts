import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { bindNativeMember, readBoardActivity, recordNativeActivity, updateBoardActivity } from '../src/activity';
import { TaskBoard } from '../src/task-board';
import { buildUiSnapshot } from '../src/ui/snapshot';
import type { UiNode, UiSnapshot } from '../src/ui/contract';

type BoardOptions = ConstructorParameters<typeof TaskBoard>[0];

const CONVERSATION_A = '3f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const CONVERSATION_B = '7c2b3d4e-5f60-4a1b-9c2d-3e4f5a6b7c8d';

const tempRoots: string[] = [];
const openBoards: TaskBoard[] = [];

function makeWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'agent-team-ui-snapshot-'));
  tempRoots.push(workspace);
  return workspace;
}

function openBoard(options: BoardOptions): TaskBoard {
  const board = new TaskBoard(options);
  openBoards.push(board);
  return board;
}

function createBoard(): { board: TaskBoard; workspace: string } {
  const workspace = makeWorkspace();
  return { board: openBoard({ workspaceRoot: workspace, boardId: 'default' }), workspace };
}

function nodeById(snapshot: UiSnapshot, id: string): UiNode | undefined {
  return snapshot.nodes.find((node) => node.id === id);
}

afterEach(async () => {
  while (openBoards.length > 0) {
    const board = openBoards.pop();
    if (!board) continue;
    try {
      await board.close();
    } catch {
      // best effort cleanup
    }
  }
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

describe('buildUiSnapshot activity identity', () => {
  it('keeps cache counters across activity writes and weights the hit rate by tokens', async () => {
    const { board } = createBoard();
    const at = new Date().toISOString();
    const samples = [
      { input_tokens: 100, output_tokens: 20 },
      { input_tokens: 20, output_tokens: 30, cache_read_tokens: 80, cache_write_tokens: 2 },
    ];
    for (const [index, usage] of samples.entries()) {
      await updateBoardActivity(board, (doc) => {
        doc.members.push({
          kind: 'external', role: 'worker', member_id: `ext:w${index}`, label: `w${index}`,
          state: 'idle', updated_at: at, state_at: at, logs: [], usage,
        });
      });
      const snap = await buildUiSnapshot(board, {});
      expect(snap.nodes.find((n) => n.label === `w${index}`)?.usage).toEqual(usage);
      if (index === 0) expect(snap.totals?.cache_hit_rate).toBeUndefined();
      else expect(snap.totals).toMatchObject({
        total_tokens: 252, cache_read_tokens: 80, cache_write_tokens: 2, cache_hit_rate: 0.4,
      });
    }
  });

  it('counts cached input even when a synthetic lead displaces the last visible member', async () => {
    const { board } = createBoard();
    const at = new Date().toISOString();
    await updateBoardActivity(board, (doc) => {
      for (let index = 0; index < 128; index++) {
        const id = `w${String(index).padStart(3, "0")}`;
        doc.members.push({
          kind: "external", role: "worker", member_id: `ext:${id}`, label: id,
          state: "idle", updated_at: at, state_at: at, logs: [],
          usage: { input_tokens: 1, output_tokens: 0, cache_read_tokens: index === 127 ? 128 : 0 },
        });
      }
    });
    const snapshot = await buildUiSnapshot(board, {});
    expect(snapshot.nodes).toHaveLength(128);
    expect(snapshot.totals).toMatchObject({ total_tokens: 256, cache_read_tokens: 128, cache_hit_rate: 0.5 });
  });

  it('renders the persisted native member label with its task and blocked log', async () => {
    const { board, workspace } = createBoard();
    await bindNativeMember(board, {
      conversationId: CONVERSATION_A,
      memberId: 'worker-b',
      role: 'worker',
    });
    const task = await board.createTask({
      subject: 'blocked write',
      description: 'blocked write fixture',
      caller: 'lead',
    });
    await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'worker-b',
      callerRole: 'member',
    });
    const recorded = await recordNativeActivity(workspace, board.stateDir, CONVERSATION_A, {
      state: 'blocked',
      tool: 'write_file',
      modelName: 'claude-sonnet-4',
    });
    expect(recorded).toBe(true);

    const snapshot = await buildUiSnapshot(board, {});
    const node = nodeById(snapshot, 'worker-b');
    expect(node).toBeDefined();
    expect(node?.kind).toBe('native');
    expect(node?.label).toBe('worker-b');
    expect(node).toMatchObject({ model_name: 'claude-sonnet-4', avatar_key: 'claude' });
    expect(node?.state).toBe('blocked');
    expect(Date.parse(node?.created_at ?? '')).toBeGreaterThan(0);
    expect(Date.parse(node?.created_at ?? '')).toBeLessThanOrEqual(Date.parse(node?.updated_at ?? ''));
    expect(node?.task_ids).toEqual([task.id]);
    expect(node?.logs.some((log) => log.state === 'blocked' && log.tool === 'write_file')).toBe(true);
  });

  it('falls back to the task owner label when no activity member is bound', async () => {
    const { board } = createBoard();
    const task = await board.createTask({
      subject: 'unbound owner',
      description: 'owner fallback fixture',
      caller: 'lead',
    });
    await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'worker-c',
      callerRole: 'member',
    });

    const snapshot = await buildUiSnapshot(board, {});
    const node = nodeById(snapshot, 'worker-c');
    expect(node).toBeDefined();
    expect(node?.label).toBe('worker-c');
    expect(node?.task_ids).toEqual([task.id]);
  });

  it('redacts a credential-shaped native member identity', async () => {
    const { board } = createBoard();
    await bindNativeMember(board, {
      conversationId: CONVERSATION_B,
      memberId: 'sk-ant-api03-secretsecret',
      role: 'worker',
    });

    const snapshot = await buildUiSnapshot(board, {});
    for (const node of snapshot.nodes) {
      expect(node.id).not.toContain('sk-ant');
      expect(node.label).not.toContain('sk-ant');
      expect(node.logs.every((log) => !log.label.includes('sk-ant'))).toBe(true);
    }
    const opaque = snapshot.nodes.find((node) => node.id.startsWith('member-'));
    expect(opaque).toBeDefined();
    expect(opaque?.label).toBe('[redacted]');
  });
});

describe('buildUiSnapshot zero and unpriced costs', () => {
  const at = new Date().toISOString();
  const row = (model_alias: string, priced: boolean, cost_usd?: number) => ({
    model_alias, protocol: 'openai-completions', requests: 1, input_tokens: 100, output_tokens: 50,
    cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 150, priced,
    ...(cost_usd === undefined ? {} : { cost_usd }),
  });

  it('preserves explicit zero and keeps mixed unknown rows partial', async () => {
    const { board } = createBoard();
    await updateBoardActivity(board, (doc) => {
      doc.members.push({
        kind: 'external', role: 'worker', member_id: 'ext:mixed', label: 'mixed', state: 'idle',
        state_at: at, updated_at: at, logs: [], model_alias: 'mixed',
        usage: { input_tokens: 200, output_tokens: 100 },
        usage_by_model: [row('free', true, 0), row('unknown', false)],
      });
    });
    const stored = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    const storedMixed = stored?.members.find((member) => member.member_id === 'ext:mixed');
    expect(storedMixed?.usage_by_model?.[0]?.cost_usd).toBe(0);
    expect(storedMixed?.usage_by_model?.[1]?.cost_usd).toBeUndefined();
    expect(storedMixed?.cost_usd).toBeUndefined();

    const snapshot = await buildUiSnapshot(board, {});
    const node = nodeById(snapshot, 'ext:mixed');
    expect(node).toMatchObject({ cost_partial: true });
    expect(node).not.toHaveProperty('cost_usd');
    expect(snapshot.totals).toMatchObject({ total_tokens: 300, cost_usd: 0, cost_partial: true, share_basis: 'tokens' });
    const free = snapshot.totals?.by_model?.find((item) => item.alias === 'free');
    const unknown = snapshot.totals?.by_model?.find((item) => item.alias === 'unknown');
    expect(free).toMatchObject({ total_tokens: 150, cost_usd: 0 });
    expect(free).not.toHaveProperty('cost_partial');
    expect(unknown).toMatchObject({ total_tokens: 150, cost_partial: true });
    expect(unknown).not.toHaveProperty('cost_usd');
  });

  it('keeps legacy unknown costs partial while recognizing explicit zero without usage_by_model', async () => {
    const { board } = createBoard();
    await updateBoardActivity(board, (doc) => {
      doc.members.push(
        { kind: 'external', role: 'worker', member_id: 'ext:old-paid', label: 'old-paid', state: 'idle',
          state_at: at, updated_at: at, logs: [], model_alias: 'old-paid',
          usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 2 },
        { kind: 'external', role: 'worker', member_id: 'ext:old-unknown', label: 'old-unknown', state: 'idle',
          state_at: at, updated_at: at, logs: [], model_alias: 'old-unknown',
          usage: { input_tokens: 100, output_tokens: 50 } },
        { kind: 'external', role: 'worker', member_id: 'ext:zero', label: 'zero', state: 'idle',
          state_at: at, updated_at: at, logs: [], model_alias: 'zero',
          usage: { input_tokens: 100, output_tokens: 50 }, cost_usd: 0 },
      );
    });
    const stored = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    expect(stored?.members.find((member) => member.member_id === 'ext:old-paid')?.cost_usd).toBe(2);
    expect(stored?.members.find((member) => member.member_id === 'ext:old-unknown')?.cost_usd).toBeUndefined();
    expect(stored?.members.find((member) => member.member_id === 'ext:zero')?.cost_usd).toBe(0);

    const snapshot = await buildUiSnapshot(board, {});
    const oldPaid = nodeById(snapshot, 'ext:old-paid');
    const oldUnknown = nodeById(snapshot, 'ext:old-unknown');
    const zero = nodeById(snapshot, 'ext:zero');
    expect(oldPaid).toMatchObject({ cost_usd: 2 });
    expect(oldPaid).not.toHaveProperty('cost_partial');
    expect(oldUnknown).not.toHaveProperty('cost_usd');
    expect(zero).toMatchObject({ cost_usd: 0 });
    expect(zero).not.toHaveProperty('cost_partial');
    expect(snapshot.totals).toMatchObject({ total_tokens: 450, cost_usd: 2, cost_partial: true, share_basis: 'tokens' });
    const byModel = snapshot.totals?.by_model ?? [];
    const paidRow = byModel.find((item) => item.alias === 'old-paid');
    expect(paidRow).toMatchObject({ total_tokens: 150, cost_usd: 2 });
    expect(paidRow).not.toHaveProperty('cost_partial');
    const legacyUnknownRow = byModel.find((item) => item.alias === 'old-unknown');
    expect(legacyUnknownRow).toMatchObject({ total_tokens: 150, cost_partial: true });
    expect(legacyUnknownRow).not.toHaveProperty('cost_usd');
    const zeroRow = byModel.find((item) => item.alias === 'zero');
    expect(zeroRow).toMatchObject({ total_tokens: 150, cost_usd: 0 });
    expect(zeroRow).not.toHaveProperty('cost_partial');
  });
});
describe('buildUiSnapshot draft preview', () => {
  it('projects a redacted subject and write scope without materializing the draft tasks', async () => {
    const { board } = createBoard();
    const secret = 'sk-ant-api03-secretsecret';
    const draft = await board.proposePlan({ tasks: [{
      key: 'local-preview', subject: 'Review ' + secret, description: 'Do not include this body.',
      writeScopes: ['src/evidence.txt'],
    }] });
    const snapshot = await buildUiSnapshot(board, {});
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.plan).toEqual({
      status: 'draft', revision: draft.revision, task_count: 1,
      draft_tasks: [{ key: 'local-preview', subject: 'Review [redacted]', write_scopes: ['src/evidence.txt'] }],
    });
    expect(JSON.stringify(snapshot.plan)).not.toContain(secret);
    expect(JSON.stringify(snapshot.plan)).not.toContain('Do not include this body.');
    expect(snapshot.events.at(-1)).toMatchObject({ kind: 'plan', label: expect.stringContaining('waiting for approval') });
    expect((await board.getPlan())?.status).toBe('draft');
  });
});

describe('buildUiSnapshot activity timeline', () => {
  it('orders task claim and completion entries chronologically per owner', async () => {
    const { board, workspace } = createBoard();
    const task = await board.createTask({
      subject: 'timeline claim',
      description: 'timeline fixture',
      caller: 'lead',
    });
    const claimed = await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'worker-d',
      callerRole: 'member',
    });
    await board.updateTask({
      taskId: task.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'worker-d',
      callerRole: 'member',
    });

    await board.close();
    const reopened = openBoard({ workspaceRoot: workspace, boardId: board.boardId });
    const snapshot = await buildUiSnapshot(reopened, {});
    const taskEvents = snapshot.events.filter((event) => event.task_id === task.id);
    expect(taskEvents.map((event) => event.label)).toEqual([
      "Task task-1 · claimed task", "Task task-1 · completed task",
    ]);
    expect(taskEvents.map((event) => event.kind)).toEqual(['claim', 'complete']);
    expect(taskEvents.every((event) => event.member_id === 'worker-d')).toBe(true);
    const latest = taskEvents[taskEvents.length - 1];
    expect(snapshot.events.at(-1)).toEqual(latest);
    expect(nodeById(snapshot, 'worker-d')?.logs).toEqual([expect.objectContaining({ label: 'Task task-1 · completed' })]);
    expect(Date.parse(latest?.at ?? '')).toBeGreaterThan(0);
    const labels = taskEvents.map((event) => event.label);
    for (const label of labels) {
      expect(label).not.toContain('timeline claim');
      expect(label.length).toBeLessThanOrEqual(96);
    }
    const times = snapshot.events.map((event) => Date.parse(event.at));
    expect(times).toEqual([...times].sort((left, right) => left - right));
  });

  it('bounds the timeline and never leaks a task subject or credential', async () => {
    const { board } = createBoard();
    const created: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const task = await board.createTask({
        subject: 'sk-ant-api03-secretsecret worker task',
        description: 'secret fixture',
        caller: 'lead',
      });
      created.push(task.id);
      await board.updateTask({
        taskId: task.id,
        expectedRevision: task.revision,
        action: 'claim',
        caller: 'worker-e',
        callerRole: 'member',
      });
    }

    const snapshot = await buildUiSnapshot(board, {});
    expect(snapshot.events.length).toBeGreaterThan(0);
    expect(snapshot.events.length).toBeLessThanOrEqual(80);
    const serialized = JSON.stringify(snapshot.events);
    expect(serialized).not.toContain('sk-ant');
    expect(serialized).not.toContain('secret fixture');
    expect(serialized).not.toContain('worker task');
    for (const event of snapshot.events) {
      expect(typeof event.id).toBe('string');
      expect(event.id.length).toBeGreaterThan(0);
      expect(event.label.length).toBeGreaterThan(0);
      expect(event.label.length).toBeLessThanOrEqual(96);
      expect(Number.isFinite(Date.parse(event.at))).toBe(true);
    }
  });
});

import { describe, expect, it } from 'vitest';
import type { ActivityMember } from '../src/activity.js';
import type { WorkspaceToolName } from '../src/external/config.js';
import { EXECUTION_SCHEMA, type ExecutionStatus } from '../src/external/execution-registry.js';
import {
  executionSnapshotOf, memberListSnapshot, mergeActivityMembers, statusToExecution,
  type ExternalMemberStatus, type memberSnapshot,
} from '../src/external/runtime-projection.js';
import { emptyUsageTotals, type ModelUsageBucket } from '../src/external/runtime-usage.js';
import { RUNTIME_POLICY_DEFAULTS } from '../src/runtime-policy.js';

const started = Date.parse('2026-01-01T00:00:00Z');
const at = (ms: number) => new Date(ms).toISOString();
const allowedTools = Object.freeze<WorkspaceToolName[]>(['read_file']);
const workspaceRoot = '/fixture/workspace';
type ProjectionSource = Parameters<typeof memberSnapshot>[0];

function liveMember(memberId: string, createdAt: number): ProjectionSource {
  const record: ProjectionSource = {
    memberId, createdAt, updatedAt: createdAt + 1, modelAlias: 'fixture-model', protocol: 'openai-completions',
    workspacePath: workspaceRoot, workspaceMode: 'inherit', status: 'idle', killed: false, agent: null,
    turnCount: 1, allowedTools, usage: emptyUsageTotals(), promptUsage: emptyUsageTotals(),
    turnsThisPrompt: 1, promptTurnLimit: 6, costUnmeasurable: false, usageByModel: new Map<string, ModelUsageBucket>(),
    redact: (value) => value, lastSummary: null, lastError: null, readOnly: false, blockReason: null,
    maxTurns: 6, policy: RUNTIME_POLICY_DEFAULTS, autoContinueCount: 0, compactionCount: 0,
    activityState: 'completed', activityStateAt: at(createdAt + 1), activityLogs: [],
  };
  return Object.freeze(record);
}

function storedMember(memberId: string, createdAt: number): ActivityMember {
  return {
    member_id: memberId, label: memberId, kind: 'external', role: 'worker', state: 'thinking', logs: [],
    created_at: at(createdAt), state_at: at(createdAt), updated_at: at(createdAt),
  };
}

describe('OBS-06 R5 runtime projections', () => {
  it('sorts member snapshots by generation then member ID without changing the input', () => {
    const records = Object.freeze([
      liveMember('ext:a_b', started + 1), liveMember('ext:z', started), liveMember('ext:a-b', started + 1),
    ]);
    const { members } = memberListSnapshot(records.values());
    expect(members.map(({ member_id, created_at }) => [member_id, created_at])).toStrictEqual([
      ['ext:z', started], ['ext:a-b', started + 1], ['ext:a_b', started + 1],
    ]);
    expect(records.map(({ memberId }) => memberId)).toStrictEqual(['ext:a_b', 'ext:z', 'ext:a-b']);
    expect(members[0]?.allowed_tools).toStrictEqual(['read_file']);
    expect(members[0]?.allowed_tools).not.toBe(allowedTools);
  });

  it('preserves native activity and replaces only equal or older stored generations in place', () => {
    const native = Object.freeze<ActivityMember>({ ...storedMember('native-worker', started), kind: 'native' });
    const existing = Object.freeze([
      storedMember('ext:stale-local', started + 2), native,
      storedMember('ext:newer-local', started), storedMember('ext:same-generation', started + 1),
    ]);
    const records = [
      liveMember('ext:same-generation', started + 1), liveMember('ext:newer-local', started + 1),
      liveMember('ext:stale-local', started + 1), liveMember('ext:z-new', started + 2), liveMember('ext:a-new', started),
    ];
    const merged = mergeActivityMembers(existing, records.values(), new Map<string, number>());
    expect(merged.map(({ member_id, state, created_at }) => [member_id, state, created_at])).toStrictEqual([
      ['ext:stale-local', 'thinking', at(started + 2)],
      ['native-worker', 'thinking', at(started)],
      ['ext:newer-local', 'completed', at(started + 1)],
      ['ext:same-generation', 'completed', at(started + 1)],
      ['ext:z-new', 'completed', at(started + 2)],
      ['ext:a-new', 'completed', at(started)],
    ]);
    expect(merged[0]).toStrictEqual(existing[0]);
    expect(merged[1]).toStrictEqual(native);
  });

  it('purges only the stored member with the exact generation', () => {
    const older = storedMember('ext:older', started - 1);
    const exact = storedMember('ext:exact', started);
    const newer = storedMember('ext:newer', started + 1);
    const purged = new Map([[older.member_id, started], [exact.member_id, started], [newer.member_id, started]]);
    expect(mergeActivityMembers([older, exact, newer], [], purged)).toStrictEqual([older, newer]);
  });

  const mappings: [ExternalMemberStatus, ExecutionStatus][] = [
    ['running', 'running'], ['idle', 'idle'], ['blocked', 'blocked'],
    ['interrupted', 'running'], ['failed', 'failed'], ['killed', 'terminated'],
  ];
  it.each(mappings)('maps member status %s to execution status %s', (status, expected) => {
    expect(statusToExecution(status)).toBe(expected);
  });

  it('projects execution evidence, configured limits and only retained workspace paths', () => {
    const board = { key: 'fixture-key', boardId: 'fixture', workspaceRoot, stateDir: '/fixture/state' };
    const evidence: Parameters<typeof executionSnapshotOf>[3] = {
      schema: EXECUTION_SCHEMA, instanceId: 'fixture-instance', pid: 1234, heartbeatAt: at(started + 5),
    };
    const record = { ...liveMember('ext:worker', started), workspaceLease: null, killResult: null, autoClaim: false };
    const idle = executionSnapshotOf(record, board, statusToExecution(record.status), evidence);
    expect(idle).toStrictEqual({
      schema: EXECUTION_SCHEMA, board_key: board.key, board_id: board.boardId, workspace_root: workspaceRoot,
      state_root: board.stateDir, member_id: 'ext:worker', instance_id: evidence.instanceId, pid: 1234,
      generation: started, status: 'idle', started_at: at(started), heartbeat_at: at(started + 5),
      workspace_mode: 'inherit', read_only: false, allowed_tools: ['read_file'], max_turns: 6, auto_claim: false,
    });
    expect(idle.allowed_tools).not.toBe(record.allowedTools);

    const worktree = '/fixture/worktree';
    const currentGrant = { maxTotalTokens: 8192, maxCostUsd: 1.25 };
    const active = executionSnapshotOf({
      ...record, ...currentGrant, workspaceMode: 'worktree', workspacePath: worktree, workspaceLease: { references: 1 },
      readOnly: true, autoClaim: true, requestedMaxTurns: 4, configuredMaxTotalTokens: 4096, configuredMaxCostUsd: 0.25,
      reviewTaskId: 'task-1', reviewTaskRevision: 3,
    }, board, 'running', evidence);
    expect(active).toStrictEqual({
      ...idle, status: 'running', workspace_mode: 'worktree', workspace_path: worktree, read_only: true, auto_claim: true,
      requested_max_turns: 4, max_total_tokens: 4096, max_cost_usd: 0.25, review_task_id: 'task-1', review_task_revision: 3,
    });

    const terminal = (removed: boolean) => executionSnapshotOf({
      ...record, workspaceMode: 'worktree', workspacePath: worktree, killResult: { workspace_removed: removed },
    }, board, 'terminated', evidence);
    const tombstone = { ...idle, status: 'terminated', workspace_mode: 'worktree' };
    expect(terminal(false)).toStrictEqual({ ...tombstone, workspace_path: worktree });
    expect(terminal(true)).toStrictEqual(tombstone);
  });
});

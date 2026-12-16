import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LIST_LIMIT,
  LIST_SUMMARY_TRUNCATION_MARKER,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIST_LIMIT,
  MAX_LIST_SUMMARY_CHARS,
  MAX_OWNER_LENGTH,
  MAX_OUTPUT_LENGTH,
  MAX_SUBJECT_LENGTH,
  MAX_WRITE_SCOPE_LENGTH,
  TeamError,
} from '../src/types';
import {
  PLAN_RECEIPT_NOTE,
  TaskGraphError,
  assertTaskGraphCandidate,
  boundedListSummary,
  collectWriteScopeOverlaps,
  isTaskStatus,
  normalizeActor,
  normalizeArtifactPaths,
  normalizeWriteScope,
  normalizeWriteScopes,
  requiredText,
  taskReady,
  toCompactTaskView,
  toDeletedTaskReceipt,
  toModelTaskListItem,
  toModelTaskListPage,
  toPlanReceipt,
  toPlanView,
  writeScopesOverlap,
} from '../src/task-view';
import type { CompactTaskView, TeamPlan, TeamPlanTask, TeamTask } from '../src/types';

const NOW = '2026-12-08T00:00:00.000Z';
const BS = '\\';
let sequence = 0;

function makeTask(overrides: Partial<TeamTask> = {}): TeamTask {
  sequence += 1;
  const task: TeamTask = {
    id: overrides.id ?? `task-${sequence}`,
    revision: overrides.revision ?? 1,
    subject: overrides.subject ?? 'subject',
    description: overrides.description ?? 'description',
    status: overrides.status ?? 'pending',
    ownerId: overrides.ownerId !== undefined ? overrides.ownerId : null,
    ownerName: overrides.ownerName !== undefined ? overrides.ownerName : null,
    blockedBy: overrides.blockedBy ?? [],
    writeScopes: overrides.writeScopes ?? [],
    createdAt: overrides.createdAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
  };
  if (overrides.output !== undefined) task.output = overrides.output;
  return task;
}

function expectTeamError(run: () => unknown, code: string): TeamError {
  try {
    run();
  } catch (error) {
    if (!(error instanceof TeamError)) throw error;
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`expected the operation to throw ${code}`);
}

function expectGraphError(run: () => void): TaskGraphError {
  try {
    run();
  } catch (error) {
    if (!(error instanceof TaskGraphError)) throw error;
    return error;
  }
  throw new Error('expected a TaskGraphError');
}

describe('normalizeWriteScope', () => {
  it('normalizes directory prefixes and file paths', () => {
    expect(normalizeWriteScope('./src/api/')).toBe('src/api');
    expect(normalizeWriteScope('src/api')).toBe('src/api');
    expect(normalizeWriteScope('src/api///')).toBe('src/api');
    expect(normalizeWriteScope('src/api/parser.ts')).toBe('src/api/parser.ts');
  });

  it('normalizes windows separators to forward slashes', () => {
    expect(normalizeWriteScope(`src${BS}api`)).toBe('src/api');
    expect(normalizeWriteScope(`src${BS}api${BS}parser.ts`)).toBe('src/api/parser.ts');
  });

  it('rejects absolute paths', () => {
    const absolutePaths = [
      '/etc',
      '/',
      'C:/Windows',
      'C:\\Windows',
      '\\\\server\\share',
      '//server/share',
    ];
    for (const absolutePath of absolutePaths) {
      expectTeamError(() => normalizeWriteScope(absolutePath), 'TEAM_INVALID_WRITE_SCOPE');
    }
  });

  it('rejects parent directory traversal segments', () => {
    const traversalPaths = [
      '..',
      '../src',
      'src/../api',
      'src/api/..',
      `src${BS}..${BS}api`,
      `..${BS}src`,
    ];
    for (const traversalPath of traversalPaths) {
      expectTeamError(() => normalizeWriteScope(traversalPath), 'TEAM_INVALID_WRITE_SCOPE');
    }
  });

  it('rejects empty scopes and empty path segments', () => {
    const invalid = ['', '   ', './', 'src//api', 'src/./api', 'src/.'];
    for (const scope of invalid) {
      expectTeamError(() => normalizeWriteScope(scope), 'TEAM_INVALID_WRITE_SCOPE');
    }
  });

  it('rejects segments that are not portable to windows', () => {
    const invalid = ['src/api.', 'src/api ', 'con', 'src/aux.txt', 'src/a:b', 'src/a|b'];
    for (const scope of invalid) {
      expectTeamError(() => normalizeWriteScope(scope), 'TEAM_INVALID_WRITE_SCOPE');
    }
  });

  it('rejects non-string and oversized scopes', () => {
    expectTeamError(() => normalizeWriteScope(42), 'TEAM_INVALID_WRITE_SCOPE');
    expectTeamError(
      () => normalizeWriteScope('a'.repeat(MAX_WRITE_SCOPE_LENGTH + 1)),
      'TEAM_INVALID_WRITE_SCOPE',
    );
  });
});

describe('normalizeWriteScopes', () => {
  it('normalizes each scope, deduplicates and preserves first-seen order', () => {
    expect(normalizeWriteScopes(['src/api', './src/api/', 'src/api/parser.ts'])).toEqual([
      'src/api',
      'src/api/parser.ts',
    ]);
    expect(normalizeWriteScopes(['b', 'a'])).toEqual(['b', 'a']);
    expect(normalizeWriteScopes([])).toEqual([]);
  });

  it('propagates the invalid-scope error', () => {
    expectTeamError(() => normalizeWriteScopes(['src', '../escape']), 'TEAM_INVALID_WRITE_SCOPE');
  });
});

describe('normalizeArtifactPaths', () => {
  it('preserves first-seen order and normalizes portable references without opening files', () => {
    expect(normalizeArtifactPaths(undefined)).toEqual([]);
    expect(normalizeArtifactPaths(['./dir/分析 报告.md', `dir${BS}分析 报告.md`, 'abc..md', 'a'.repeat(240)]))
      .toEqual(['dir/分析 报告.md', 'abc..md', 'a'.repeat(240)]);
  });

  it('rejects malformed lists, traversal, absolute paths, controls and other non-portable references', () => {
    for (const value of [null, 'md', [null], [42], Array(9).fill('same.md')]) {
      expectTeamError(() => normalizeArtifactPaths(value), 'TEAM_INVALID_ARGUMENT');
    }
    for (const path of [
      '', '.', ' ', 'x'.repeat(241), '//host/share', '/root', 'C:/tmp/doc', 'D:relative', `${BS}${BS}host${BS}share`,
      '../doc', 'sub/../doc', `sub${BS}..${BS}doc`, 'file:///etc', 'dir/file:stream', 'dir/nul.txt', 'dir./a', 'dir/',
      'dir//file', 'file.md\n', 'dir/\u0000a', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\tb',
    ]) {
      expectTeamError(() => normalizeArtifactPaths([path]), 'TEAM_INVALID_ARGUMENT');
    }
  });
});

describe('normalizeActor', () => {
  it('trims actor names and enforces the owner bound', () => {
    expect(normalizeActor('  team-worker:parser  ')).toBe('team-worker:parser');
    expect(normalizeActor('x'.repeat(MAX_OWNER_LENGTH))).toHaveLength(MAX_OWNER_LENGTH);
    expectTeamError(() => normalizeActor(''), 'TEAM_INVALID_ARGUMENT');
    expectTeamError(
      () => normalizeActor('x'.repeat(MAX_OWNER_LENGTH + 1)),
      'TEAM_INVALID_ARGUMENT',
    );
  });
});

describe('writeScopesOverlap', () => {
  it('detects equal scopes and segment-prefix containment in both directions', () => {
    expect(writeScopesOverlap('src/api', 'src/api')).toBe(true);
    expect(writeScopesOverlap('src', 'src/api')).toBe(true);
    expect(writeScopesOverlap('src/api', 'src')).toBe(true);
    expect(writeScopesOverlap('src/api/parser.ts', 'src/api')).toBe(true);
  });

  it('does not treat sibling names as overlapping', () => {
    expect(writeScopesOverlap('src/api', 'src/api2')).toBe(false);
    expect(writeScopesOverlap('src/api', 'src/web')).toBe(false);
  });

  it('compares case-insensitively', () => {
    expect(writeScopesOverlap('SRC/API', 'src/api')).toBe(true);
  });
});

describe('taskReady', () => {
  it('depends only on completed blockers, leaving status gating to the caller', () => {
    const done = makeTask({ id: 'task-1', status: 'completed' });
    const pendingBlocker = makeTask({ id: 'task-2', status: 'pending' });
    const readyTask = makeTask({ id: 'task-3', status: 'pending', blockedBy: ['task-1'] });
    const blockedTask = makeTask({ id: 'task-4', status: 'pending', blockedBy: ['task-2'] });
    const inProgress = makeTask({ id: 'task-5', status: 'in_progress' });
    const completed = makeTask({ id: 'task-6', status: 'completed' });
    const tasks = new Map([done, pendingBlocker, readyTask, blockedTask, inProgress, completed].map((task) => [task.id, task]));

    expect(taskReady(tasks, readyTask)).toBe(true);
    expect(taskReady(tasks, pendingBlocker)).toBe(true);
    expect(taskReady(tasks, blockedTask)).toBe(false);
    // taskReady answers the dependency question only; pending-only gating lives in the views.
    expect(taskReady(tasks, inProgress)).toBe(true);
    expect(taskReady(tasks, completed)).toBe(true);

    const allTasks = [...tasks.values()];
    expect(toCompactTaskView(readyTask, allTasks).ready).toBe(true);
    expect(toCompactTaskView(inProgress, allTasks).ready).toBe(false);
    expect(toCompactTaskView(completed, allTasks).ready).toBe(false);
  });

  it('treats a missing blocker as not ready', () => {
    const task = makeTask({ id: 'task-1', blockedBy: ['task-404'] });
    const tasks = new Map([[task.id, task]]);
    expect(taskReady(tasks, task)).toBe(false);
  });
});

describe('collectWriteScopeOverlaps', () => {
  it('reports overlapping in-progress tasks for pending and in-progress tasks', () => {
    const running = makeTask({
      id: 'task-1',
      status: 'in_progress',
      ownerId: 'alice',
      ownerName: 'Alice',
      writeScopes: ['src/api'],
    });
    const pending = makeTask({ id: 'task-2', status: 'pending', writeScopes: ['src/api/parser.ts'] });
    const warnings = collectWriteScopeOverlaps(pending, [running, pending]);
    expect(warnings).toEqual([
      { taskId: 'task-1', owner: 'Alice', overlappingScopes: ['src/api'] },
    ]);
  });

  it('ignores completed, deleted and self tasks', () => {
    const current = makeTask({ id: 'task-1', status: 'in_progress', writeScopes: ['src/api'] });
    const completed = makeTask({ id: 'task-2', status: 'completed', writeScopes: ['src/api'] });
    const deleted = makeTask({ id: 'task-3', status: 'deleted', writeScopes: ['src/api'] });
    expect(collectWriteScopeOverlaps(current, [current, completed, deleted])).toEqual([]);
  });

  it('returns no warnings for non-overlapping scopes', () => {
    const running = makeTask({ id: 'task-1', status: 'in_progress', writeScopes: ['src/api'] });
    const pending = makeTask({ id: 'task-2', status: 'pending', writeScopes: ['docs'] });
    expect(collectWriteScopeOverlaps(pending, [running, pending])).toEqual([]);
  });

  it('sorts warnings by numeric task id', () => {
    const later = makeTask({ id: 'task-10', status: 'in_progress', writeScopes: ['src'] });
    const earlier = makeTask({ id: 'task-2', status: 'in_progress', writeScopes: ['src/api'] });
    const pending = makeTask({ id: 'task-3', status: 'pending', writeScopes: ['src/api/parser.ts'] });
    const warnings = collectWriteScopeOverlaps(pending, [later, pending, earlier]);
    expect(warnings.map((warning) => warning.taskId)).toEqual(['task-2', 'task-10']);
  });
});

describe('toCompactTaskView', () => {
  it('maps owner, dependencies, readiness and write scopes', () => {
    const dependency = makeTask({ id: 'task-1', status: 'completed' });
    const task = makeTask({
      id: 'task-2',
      revision: 3,
      subject: 'parser',
      description: 'implement the parser',
      status: 'pending',
      ownerId: 'alice',
      ownerName: 'Alice',
      blockedBy: ['task-1'],
      writeScopes: ['src/api'],
    });
    const view = toCompactTaskView(task, [dependency, task]);
    expect(view).toMatchObject({
      id: 'task-2',
      revision: 3,
      subject: 'parser',
      status: 'pending',
      owner: 'Alice',
      blocked_by: ['task-1'],
      ready: true,
      write_scopes: ['src/api'],
    });
    expect(view.description).toBeUndefined();
    expect(view.write_scope_overlaps).toBeUndefined();
  });

  it('includes the description only when requested', () => {
    const task = makeTask({ id: 'task-1', description: 'details' });
    const view = toCompactTaskView(task, [task], { includeDescription: true });
    expect(view.description).toBe('details');
  });

  it('falls back to ownerId when ownerName is absent', () => {
    const task = makeTask({ id: 'task-1', ownerId: 'ext:deepseek-coder-1', ownerName: null });
    const view = toCompactTaskView(task, [task]);
    expect(view.owner).toBe('ext:deepseek-coder-1');
  });

  it('embeds overlap warnings and completion output', () => {
    const running = makeTask({ id: 'task-1', status: 'in_progress', writeScopes: ['src/api'] });
    const pending = makeTask({ id: 'task-2', status: 'pending', writeScopes: ['src/api/parser.ts'] });
    const view = toCompactTaskView(pending, [running, pending]);
    expect(view.write_scope_overlaps).toEqual([
      { taskId: 'task-1', owner: null, overlappingScopes: ['src/api'] },
    ]);

    const completed = makeTask({ id: 'task-3', status: 'completed', output: 'done' });
    expect(toCompactTaskView(completed, [completed]).output).toBe('done');
  });

  it('rejects a deleted task', () => {
    const deleted = makeTask({ id: 'task-1', status: 'deleted' });
    const error = expectTeamError(
      () => toCompactTaskView(deleted, [deleted]),
      'TEAM_TASK_NOT_FOUND',
    );
    expect(error.details).toMatchObject({ task_id: 'task-1', reason: 'deleted' });
  });
});

describe('toDeletedTaskReceipt', () => {
  it('returns the tombstone receipt', () => {
    const task = makeTask({ id: 'task-7', revision: 4, status: 'deleted' });
    expect(toDeletedTaskReceipt(task)).toEqual({ deleted: true, id: 'task-7', revision: 4 });
  });
});

describe('assertTaskGraphCandidate', () => {
  it('accepts a candidate whose dependencies exist and stay acyclic', () => {
    const first = makeTask({ id: 'task-1', status: 'completed' });
    const candidate = makeTask({ id: 'task-2', blockedBy: ['task-1'] });
    expect(() => assertTaskGraphCandidate([first], candidate)).not.toThrow();
  });

  it('rejects missing, duplicate and deleted dependencies', () => {
    const first = makeTask({ id: 'task-1', status: 'completed' });
    const missing = makeTask({ id: 'task-2', blockedBy: ['task-99'] });
    const missingError = expectGraphError(() => assertTaskGraphCandidate([first], missing));
    expect(missingError.violation).toBe('missing');
    expect(missingError.blockerId).toBe('task-99');

    const duplicate = makeTask({ id: 'task-3', blockedBy: ['task-1', 'task-1'] });
    const duplicateError = expectGraphError(() => assertTaskGraphCandidate([first], duplicate));
    expect(duplicateError.violation).toBe('duplicate');

    const deleted = makeTask({ id: 'task-4', status: 'deleted' });
    const deletedDependency = makeTask({ id: 'task-5', blockedBy: ['task-4'] });
    const deletedError = expectGraphError(() => assertTaskGraphCandidate([deleted], deletedDependency));
    expect(deletedError.violation).toBe('missing');
  });

  it('rejects self and indirect dependency cycles', () => {
    const self = makeTask({ id: 'task-1' });
    const selfError = expectGraphError(() =>
      assertTaskGraphCandidate([], { ...self, blockedBy: ['task-1'] }),
    );
    expect(selfError.violation).toBe('cycle');

    const first = makeTask({ id: 'task-1', blockedBy: [] });
    const second = makeTask({ id: 'task-2', blockedBy: ['task-1'] });
    const candidate = { ...first, blockedBy: ['task-2'] };
    const cycleError = expectGraphError(() => assertTaskGraphCandidate([first, second], candidate));
    expect(cycleError.violation).toBe('cycle');
  });

  it('skips deleted tasks during validation', () => {
    // A tombstone may keep dangling references; it is neither validated nor traversed.
    const deleted = makeTask({ id: 'task-1', status: 'deleted', blockedBy: ['task-99'] });
    const candidate = makeTask({ id: 'task-2' });
    expect(() => assertTaskGraphCandidate([deleted], candidate)).not.toThrow();

    // A live task that still points at a tombstone is a missing dependency.
    const live = makeTask({ id: 'task-3', blockedBy: ['task-1'] });
    const missing = expectGraphError(() => assertTaskGraphCandidate([deleted, live], makeTask({ id: 'task-4' })));
    expect(missing.violation).toBe('missing');
    expect(missing.blockerId).toBe('task-1');
  });
});

describe('text validation and limits', () => {
  it('trims and bounds required text', () => {
    expect(requiredText('  hello  ', 'subject', MAX_SUBJECT_LENGTH)).toBe('hello');
    expect(requiredText('x'.repeat(MAX_SUBJECT_LENGTH), 'subject', MAX_SUBJECT_LENGTH)).toHaveLength(
      MAX_SUBJECT_LENGTH,
    );
    expectTeamError(() => requiredText('', 'subject', MAX_SUBJECT_LENGTH), 'TEAM_INVALID_ARGUMENT');
    expectTeamError(() => requiredText('   ', 'subject', MAX_SUBJECT_LENGTH), 'TEAM_INVALID_ARGUMENT');
    expectTeamError(() => requiredText(42, 'subject', MAX_SUBJECT_LENGTH), 'TEAM_INVALID_ARGUMENT');
    expectTeamError(
      () => requiredText('x'.repeat(MAX_SUBJECT_LENGTH + 1), 'subject', MAX_SUBJECT_LENGTH),
      'TEAM_INVALID_ARGUMENT',
    );
  });

  it('recognizes the documented task statuses', () => {
    for (const status of ['pending', 'in_progress', 'completed', 'blocked', 'interrupted', 'deleted']) {
      expect(isTaskStatus(status)).toBe(true);
    }
    expect(isTaskStatus('unknown')).toBe(false);
    expect(isTaskStatus(undefined)).toBe(false);
  });

  it('exposes the shared limits', () => {
    expect(MAX_SUBJECT_LENGTH).toBe(200);
    expect(MAX_DESCRIPTION_LENGTH).toBe(16384);
    expect(MAX_OUTPUT_LENGTH).toBe(16384);
    expect(MAX_LIST_LIMIT).toBe(100);
    expect(DEFAULT_LIST_LIMIT).toBe(50);
  });
});

/** Deterministic ASCII filler of an exact length. */
function ascii(length: number, label: string): string {
  const seed = `${label}:`;
  return seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
}

/** True when a string contains an unpaired surrogate half. */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Exactly what `TaskBoard.listTasks` returns before R14 throttling: the internal
 * compact view per task, with only a duplicate author note dropped from list pages.
 */
function rawListPage(tasks: readonly TeamTask[]): {
  tasks: CompactTaskView[];
  total: number;
  next_cursor: number | null;
} {
  return {
    tasks: tasks.map((task) => {
      const view = toCompactTaskView(task, tasks, { includeDescription: false });
      if (view.author_output && (view.output === view.author_output || view.output?.startsWith(view.author_output + '\n'))) {
        delete view.author_output;
      }
      return view;
    }),
    total: tasks.length,
    next_cursor: null,
  };
}

/** A completed, reviewed task whose every long evidence field is 4,096 bytes. */
function evidenceTask(index: number): TeamTask {
  return {
    id: `task-${index}`,
    revision: 3,
    subject: `Job ${index}`,
    description: 'Draft the status report',
    status: 'completed',
    ownerId: 'ext:worker',
    ownerName: 'ext:worker',
    blockedBy: [],
    writeScopes: [`mcp-server/src/module-${index}.ts`],
    createdAt: NOW,
    updatedAt: NOW,
    output: ascii(4096, `output-${index}`),
    authorOutput: ascii(4096, `author-${index}`),
    reviewOutput: ascii(4096, `review-${index}`),
    verifySummary: ascii(4096, `verify-${index}`),
    handoff: { from_owner: 'ext:previous', from_output: ascii(4096, `handoff-${index}`) },
    reviewStatus: 'passed',
    reviewVerdict: 'approved',
    reviewRounds: 1,
    reviewAttempts: 1,
    maxReviewRounds: 2,
    reviewModel: 'auditor',
    reviewAcceptedRevision: 3,
    verifyAttempts: 2,
    verifyTotalFailures: 1,
    artifact_paths: ['reports/status.md'],
    reviewHistory: Array.from({ length: 8 }, (_, round) => ({
      round: round + 1,
      status: 'passed' as const,
      verdict: 'approved' as const,
      model: 'auditor',
      at: NOW,
    })),
  };
}

describe('R14 model-facing task list projection', () => {
  const tasks = Array.from({ length: 50 }, (_, index) => evidenceTask(index + 1));
  const rawPage = rawListPage(tasks);
  const modelPage = toModelTaskListPage(rawPage);

  it('keeps at least 80% of the bytes out of a 50-task page of 4,096-character evidence', () => {
    const before = Buffer.byteLength(JSON.stringify(rawPage), 'utf8');
    const after = Buffer.byteLength(JSON.stringify(modelPage), 'utf8');
    // The unthrottled page carries 50 * 5 long evidence fields plus review trails.
    expect(before).toBeGreaterThan(1_000_000);
    expect(after).toBeLessThan(before * 0.2);
  });

  it('reduces a 50-task page with only 4,096-character ASCII outputs by at least 80%', () => {
    const outputOnlyTasks = Array.from({ length: 50 }, (_, index) =>
      makeTask({
        id: `task-${index + 1}`,
        revision: 2,
        subject: `Output job ${index + 1}`,
        status: 'completed',
        ownerId: 'ext:worker',
        ownerName: 'ext:worker',
        output: ascii(4096, `single-${index + 1}`),
      }),
    );
    const rawSinglePage = rawListPage(outputOnlyTasks);
    const modelSinglePage = toModelTaskListPage(rawSinglePage);
    const before = Buffer.byteLength(JSON.stringify(rawSinglePage), 'utf8');
    const after = Buffer.byteLength(JSON.stringify(modelSinglePage), 'utf8');
    expect(before).toBeGreaterThan(50 * 4096);
    expect(after).toBeLessThanOrEqual(before * 0.2);
  });

  it('keeps routing, ownership, review counters, artifacts and handoff identity per item', () => {
    expect(modelPage.total).toBe(50);
    expect(modelPage.next_cursor).toBeNull();
    expect(modelPage.tasks).toHaveLength(50);
    const item = modelPage.tasks[0]!;
    expect(item).toMatchObject({
      id: 'task-1',
      revision: 3,
      subject: 'Job 1',
      status: 'completed',
      owner: 'ext:worker',
      blocked_by: [],
      ready: false,
      write_scopes: ['mcp-server/src/module-1.ts'],
      accepted: true,
      review_status: 'passed',
      review_verdict: 'approved',
      review_rounds: 1,
      max_review_rounds: 2,
      review_model: 'auditor',
      verify_attempts: 2,
      verify_total_failures: 1,
      artifact_paths: ['reports/status.md'],
      handoff: { from_owner: 'ext:previous' },
    });
    const boundedLength = MAX_LIST_SUMMARY_CHARS + Array.from(LIST_SUMMARY_TRUNCATION_MARKER).length;
    for (const field of ['output', 'author_output', 'review_output', 'verify_summary'] as const) {
      expect(item[field]!.endsWith(LIST_SUMMARY_TRUNCATION_MARKER)).toBe(true);
      expect(Array.from(item[field]!)).toHaveLength(boundedLength);
    }
    expect(item.output).toBe(boundedListSummary(ascii(4096, 'output-1')));
    expect(item.handoff?.from_output).toBe(boundedListSummary(ascii(4096, 'handoff-1')));
    // The review trail is the one dropped field; the counters above replace it.
    expect(item).not.toHaveProperty('review_history');
    expect(item).not.toHaveProperty('description');
  });

  it('returns short text unchanged and marks only what it has to shorten', () => {
    expect(boundedListSummary('')).toBe('');
    expect(boundedListSummary('final numbers')).toBe('final numbers');
    const exact = 'x'.repeat(MAX_LIST_SUMMARY_CHARS);
    expect(boundedListSummary(exact)).toBe(exact);
    expect(boundedListSummary('y'.repeat(MAX_LIST_SUMMARY_CHARS + 1))).toBe(
      `${'y'.repeat(MAX_LIST_SUMMARY_CHARS)}${LIST_SUMMARY_TRUNCATION_MARKER}`,
    );
    // A short page stays byte-identical, so every existing short-output assertion holds.
    const short = makeTask({ status: 'pending', output: 'final numbers' });
    const raw = rawListPage([short]);
    expect(toModelTaskListPage(raw)).toEqual(raw);
  });

  it('counts code points so Chinese text and emoji surrogate pairs stay intact', () => {
    const chinese = '报告内容'.repeat(500);
    const bounded = boundedListSummary(chinese);
    expect(hasLoneSurrogate(bounded)).toBe(false);
    expect(bounded.endsWith(LIST_SUMMARY_TRUNCATION_MARKER)).toBe(true);
    expect(bounded.startsWith('报告内容')).toBe(true);
    expect(Array.from(bounded)).toHaveLength(
      MAX_LIST_SUMMARY_CHARS + Array.from(LIST_SUMMARY_TRUNCATION_MARKER).length,
    );
    // 160 code points of 3-byte text: the bound is characters, never bytes.
    expect(Buffer.byteLength(bounded, 'utf8')).toBeGreaterThan(MAX_LIST_SUMMARY_CHARS * 2);

    const emoji = '👨‍👩‍👧‍👦🚀'.repeat(200);
    const boundedEmoji = boundedListSummary(emoji);
    expect(hasLoneSurrogate(boundedEmoji)).toBe(false);
    expect(Buffer.from(boundedEmoji, 'utf8').toString('utf8')).toBe(boundedEmoji);
    expect(boundedEmoji.startsWith('👨‍👩‍👧‍👦🚀')).toBe(true);

    // The same guarantee holds through a whole item, not just the helper.
    const long = makeTask({ status: 'completed', output: emoji });
    const item = toModelTaskListItem(toCompactTaskView(long, [long], { includeDescription: false }));
    expect(hasLoneSurrogate(item.output!)).toBe(false);
    expect(item.output!.endsWith(LIST_SUMMARY_TRUNCATION_MARKER)).toBe(true);
  });

  it('passes pagination through untouched and leaves an empty page identical', () => {
    expect(toModelTaskListPage({ tasks: [], total: 23, next_cursor: null })).toEqual({
      tasks: [],
      total: 23,
      next_cursor: null,
    });
    expect(toModelTaskListPage({ tasks: [], total: 23, next_cursor: 20 })).toEqual({
      tasks: [],
      total: 23,
      next_cursor: 20,
    });
    const paged = toModelTaskListPage({ ...rawListPage([evidenceTask(1), evidenceTask(2)]), total: 5, next_cursor: 2 });
    expect(paged.total).toBe(5);
    expect(paged.next_cursor).toBe(2);
    expect(paged.tasks.map((task) => task.id)).toEqual(['task-1', 'task-2']);
  });

  it('keeps an empty output and an optional-field-free task minimal', () => {
    const empty = makeTask({ status: 'pending' });
    empty.output = '';
    expect(toModelTaskListItem(toCompactTaskView(empty, [empty], { includeDescription: false }))).toEqual({
      id: empty.id,
      revision: 1,
      subject: 'subject',
      status: 'pending',
      owner: null,
      blocked_by: [],
      ready: true,
      write_scopes: [],
      output: '',
    });

    const plain = makeTask({ status: 'in_progress', ownerId: 'ext:worker', ownerName: 'ext:worker' });
    expect(toModelTaskListItem(toCompactTaskView(plain, [plain], { includeDescription: false }))).toEqual({
      id: plain.id,
      revision: 1,
      subject: 'subject',
      status: 'in_progress',
      owner: 'ext:worker',
      blocked_by: [],
      ready: false,
      write_scopes: [],
    });
  });

  it('keeps write-scope overlap warnings so the model can still avoid conflicts', () => {
    const left = makeTask({ status: 'in_progress', ownerId: 'ext:left', ownerName: 'ext:left', writeScopes: ['mcp-server/src'] });
    const right = makeTask({ status: 'in_progress', ownerId: 'ext:right', ownerName: 'ext:right', writeScopes: ['mcp-server/src/app.ts'] });
    const item = toModelTaskListItem(toCompactTaskView(left, [left, right], { includeDescription: false }));
    expect(item.write_scope_overlaps).toEqual([
      { taskId: right.id, owner: 'ext:right', overlappingScopes: ['mcp-server/src/app.ts'] },
    ]);
  });
});

describe('R14 approval receipt projection', () => {
  function approvedPlan(): TeamPlan {
    return {
      revision: 2,
      status: 'approved',
      createdAt: NOW,
      updatedAt: NOW,
      decidedAt: NOW,
      decidedBy: 'lead',
      decision: 'approve',
      tasks: Array.from({ length: 20 }, (_, index): TeamPlanTask => ({
        key: `step-${index + 1}`,
        subject: `Step ${index + 1}`,
        description: ascii(1000, `desc-${index + 1}`),
        blockedBy: index === 1 ? ['step-1'] : [],
        writeScopes: ['mcp-server/src'],
        taskId: `task-${index + 1}`,
      })),
    };
  }

  it('keeps at least 80% of the bytes out of a 20-task receipt of 1,000-character descriptions', () => {
    const view = toPlanView(approvedPlan());
    const before = Buffer.byteLength(JSON.stringify(view), 'utf8');
    const after = Buffer.byteLength(JSON.stringify(toPlanReceipt(view)), 'utf8');
    expect(before).toBeGreaterThan(20_000);
    expect(after).toBeLessThan(before * 0.2);
  });

  it('omits only the descriptions and points at the lossless reads', () => {
    const receipt = toPlanReceipt(toPlanView(approvedPlan()));
    expect(receipt).toMatchObject({
      status: 'approved',
      revision: 2,
      created_at: NOW,
      updated_at: NOW,
      decided_at: NOW,
      decided_by: 'lead',
      decision: 'approve',
    });
    expect(receipt.tasks).toHaveLength(20);
    expect(receipt.tasks[0]).toEqual({
      key: 'step-1',
      task_id: 'task-1',
      subject: 'Step 1',
      write_scopes: ['mcp-server/src'],
    });
    expect(receipt.tasks[1]).toMatchObject({ key: 'step-2', task_id: 'task-2', blocked_by: ['step-1'] });
    for (const task of receipt.tasks) expect(task).not.toHaveProperty('description');
    expect(receipt.note).toBe(PLAN_RECEIPT_NOTE);
    expect(receipt.note).toContain('team_plan_get');
    expect(receipt.note).toContain('team_task_get');
  });

  it('keeps the complete description in the draft view the approver actually reads', () => {
    const draft = toPlanView({
      ...approvedPlan(),
      status: 'draft',
      revision: 1,
      decidedAt: null,
      decidedBy: null,
      decision: null,
      tasks: approvedPlan().tasks.map((task) => ({ ...task, taskId: null })),
    });
    expect(draft.status).toBe('draft');
    expect(draft.tasks[0]?.description).toHaveLength(1000);
    expect(draft.tasks[0]?.task_id).toBeNull();
  });
});

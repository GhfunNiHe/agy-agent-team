import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { buildReviewPrompt } from '../src/external/runtime-prompt.js';
import { TaskProjection } from '../src/projection.js';
import { TaskBoard } from '../src/task-board.js';
import { toModelTaskListPage } from '../src/task-view.js';
import { MAX_OUTPUT_LENGTH, MAX_REVIEW_HISTORY, type CompactTaskView, type DeletedTaskReceipt } from '../src/types.js';

const worker = 'ext:author';
const lead = { caller: 'lead', callerRole: 'lead' } as const;

function updated(task: CompactTaskView | DeletedTaskReceipt | null): CompactTaskView {
  if (!task || 'deleted' in task) throw new Error('Expected a live task');
  return task;
}

async function deliver(board: TaskBoard, pending: CompactTaskView, output: string) {
  const claim = updated(await board.updateTask({ taskId: pending.id, expectedRevision: pending.revision, caller: worker, action: 'claim' }));
  return updated(await board.updateTask({
    taskId: pending.id, expectedRevision: claim.revision, caller: worker, action: 'complete', output,
  }));
}

async function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'agent-team-review-text-'));
  const instances: TaskBoard[] = [];
  function open() {
    const board = new TaskBoard({ workspaceRoot });
    instances.push(board);
    return board;
  }
  onTestFinished(async () => {
    await Promise.all(instances.map(board => board.close()));
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
  });
  const board = open();
  const pending = await board.createTask({
    subject: 'Deliver', description: 'Check the report', reviewModel: 'auditor', maxReviewRounds: 2,
  });
  const done = await deliver(board, pending, 'Original delivery');
  const taskId = done.id;
  const journal = () => readFileSync(join(board.stateDir, board.boardId, 'journal.jsonl'), 'utf8');
  return { board, open, done, taskId, journal };
}

describe('v0.7.0 per-attempt review rationales', () => {
  it('retains distinct automated and manual verdicts across rework and restart, only on detail reads', async () => {
    const { board, done, taskId, open, journal } = await fixture();
    const first = 'CHANGES_REQUESTED (P1): private-first-round\n\n## 修正\n- `foo`';
    const second = 'APPROVED: private-second-round\n\n```ts\nassert(ok);\n```';
    const rework = updated(await board.recordReviewOutcome({
      taskId, expectedRevision: done.revision, reviewStatus: 'changes_requested', reviewRounds: 1,
      model: 'auditor', reviewOutput: first, reopen: true,
    }));
    expect(rework.review_history?.[0]).not.toHaveProperty('text');
    const next = await deliver(board, rework, 'Revised delivery');
    expect(JSON.stringify(next)).not.toContain('private-first-round');
    const accepted = updated(await board.updateTask({
      taskId, expectedRevision: next.revision, ...lead, action: 'review', reviewVerdict: 'approved',
      reviewOutput: `  ${second}  `,
    }));
    expect(accepted).toMatchObject({ accepted: true, output: 'Revised delivery', review_output: second, review_attempts: 2 });
    const saved = journal();
    await board.close();
    const restarted = open();
    const detail = await restarted.getTask({ taskId, includeReviewText: true });
    expect(detail.review_history).toMatchObject([
      { round: 1, status: 'changes_requested', verdict: 'changes_requested', model: 'auditor', text: first },
      { round: 2, status: 'caught_and_fixed', verdict: 'approved', text: second },
    ]);
    detail.review_history![0]!.text = 'changed by caller';
    const fresh = await restarted.getTask({ taskId, includeReviewText: true });
    expect(fresh.review_history?.[0]?.text).toBe(first);
    const current = await restarted.getTask({ taskId });
    expect(current).toEqual(accepted);
    const page = await restarted.listTasks();
    const snapshot = await restarted.readSnapshot();
    for (const view of [current, page.tasks[0]!, snapshot.tasks[0]!]) {
      expect(view.review_history).toHaveLength(2);
      for (const row of view.review_history!) expect(row).not.toHaveProperty('text');
      expect(JSON.stringify(view)).not.toContain('private-first-round');
    }
    expect(toModelTaskListPage(page).tasks[0]).not.toHaveProperty('review_history');
    const prompt = buildReviewPrompt(fresh, value => value);
    expect(prompt).not.toContain('private-first-round');
    expect(prompt).not.toContain('private-second-round');
    expect(journal()).toBe(saved);
  });

  it('keeps the manual size check, bounds legacy output and omits text on a new cycle without a rationale', async () => {
    const { board, done, taskId } = await fixture();
    const limit = '文'.repeat(MAX_OUTPUT_LENGTH);
    await expect(board.updateTask({
      taskId, expectedRevision: done.revision, ...lead, action: 'review', reviewVerdict: 'approved', reviewOutput: limit + '!',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    const result = updated(await board.recordReviewOutcome({
      taskId, expectedRevision: done.revision, reviewStatus: 'passed', output: limit + '!',
    }));
    expect(result.review_output).toBe(limit);
    const pending = updated(await board.updateTask({
      taskId, expectedRevision: result.revision, ...lead, action: 'reopen',
    }));
    const next = await deliver(board, pending, 'New cycle');
    await board.updateTask({
      taskId, expectedRevision: next.revision, ...lead, action: 'review', reviewVerdict: 'approved',
    });
    const detail = await board.getTask({ taskId, includeReviewText: true });
    expect(detail.review_history).toMatchObject([{ round: 1, text: limit }, { round: 1 }]);
    expect(detail.review_history?.[1]).not.toHaveProperty('text');
  });

  it('does not append reservations and evicts the oldest text along with its metadata', async () => {
    const { board, done, taskId } = await fixture();
    let task = updated(await board.recordReviewOutcome({
      taskId, expectedRevision: done.revision, reviewStatus: 'in_review',
    }));
    expect(task.review_history).toBeUndefined();
    for (let round = 1; round <= MAX_REVIEW_HISTORY + 1; round++) {
      task = updated(await board.recordReviewOutcome({
        taskId, expectedRevision: task.revision, reviewStatus: 'changes_requested', reviewRounds: round,
        reviewVerdict: 'invalid', reviewOutput: `attempt ${round}`, output: 'ignored legacy field',
      }));
    }
    const detail = await board.getTask({ taskId, includeReviewText: true });
    expect(detail.review_history).toMatchObject(Array.from({ length: MAX_REVIEW_HISTORY }, (_, i) => ({
      round: i + 2, text: `attempt ${i + 2}`, verdict: 'invalid',
    })));
  });

  it('replays old metadata-only rows and rejects malformed new text without losing the previous revision', async () => {
    const { board, done, taskId, journal } = await fixture();
    await board.recordReviewOutcome({
      taskId, expectedRevision: done.revision, reviewStatus: 'passed', reviewOutput: 'Current rationale',
    });
    const lines = journal().trimEnd().split('\n');
    const event = JSON.parse(lines.pop()!);
    const before = new TaskProjection(board.boardId);
    for (const line of lines) before.applyLine(line);
    delete event.task.reviewHistory[0].text;
    const legacy = before.clone();
    legacy.applyLine(JSON.stringify(event));
    expect(legacy.tasks.get(taskId)?.reviewHistory?.[0]).not.toHaveProperty('text');
    expect(legacy.tasks.get(taskId)?.reviewOutput).toBe('Current rationale');
    for (const bad of [null, 7, { secret: 'unexpected object' }, 'x'.repeat(MAX_OUTPUT_LENGTH + 1)]) {
      const broken = before.clone();
      event.task.reviewHistory[0].text = bad;
      expect(() => broken.applyLine(JSON.stringify(event))).toThrow('reviewHistory[0].text is invalid');
      expect(broken.tasks.get(taskId)?.revision).toBe(done.revision);
    }
  });
});

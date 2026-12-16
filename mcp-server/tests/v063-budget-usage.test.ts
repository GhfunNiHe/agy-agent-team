/**
 * v0.6.3 budget/usage regressions (P1-08) and small-window compaction limits (P2-22).
 *
 * Pure helpers are asserted directly; the runtime cases use a scripted Mock Agent
 * stream, so no socket is opened and no real credential is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

import { TaskBoard } from '../src/task-board.js';
import { TeamError } from '../src/types.js';
import {
  compactConversation,
  computeCompactionThreshold,
  effectiveKeepRecentTokens,
  estimateTranscriptTokens,
  selectCompactionSplit,
} from '../src/external/compaction.js';
import { loadModelRegistry, type WorkspaceToolName } from '../src/external/config.js';
import { memberCapability, type MemberBudgetEvidence } from '../src/external/member-capabilities.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { modelUsageSnapshot } from '../src/external/runtime-projection.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { MemberSnapshot, SpawnMemberArgs } from '../src/external/runtime.js';
import { RUNTIME_POLICY_DEFAULTS } from '../src/runtime-policy.js';
import { buildUiSnapshot } from '../src/ui/snapshot.js';
import {
  BUDGET_LIMIT_REASON,
  budgetBlockerHint,
  budgetBreakdown,
  budgetExceededByUsage,
  budgetStatus,
  emptyUsageTotals,
  modelUsageKey,
  raisePromptBudget,
  type ModelUsageBucket,
  type UsageTotals,
} from '../src/external/runtime-usage.js';

const API_KEY = 'sk-budget-secret-1234567890';
const ENV_NAME = 'AGY_AGENT_TEAM_BUDGET_KEY';
const BOUND_KEY = 'sk-budget-bound-0987654321';

const tempRoots: string[] = [];
const boards: TaskBoard[] = [];
const runtimes: ExternalRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of boards.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(label = 'agent-team-budget-'): string {
  const root = mkdtempSync(join(tmpdir(), label));
  tempRoots.push(root);
  return root;
}

function boardFor(root: string): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root });
  boards.push(board);
  return board;
}

interface ModelEntryInput {
  protocol?: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
  baseUrl?: string;
  modelId?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  contextWindow?: number;
  maxTurns?: number;
  allowedTools?: readonly WorkspaceToolName[];
  /** Raw shape on purpose: these tests also feed invalid pricing blocks to the loader. */
  pricing?: Record<string, unknown>;
}

function entry(overrides: ModelEntryInput = {}): Record<string, unknown> {
  return {
    protocol: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1',
    apiKey: API_KEY,
    maxTurns: 2,
    ...overrides,
  };
}

function writeConfig(root: string, models: Record<string, unknown>): void {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models }));
}

function writeGlobalConfig(models: Record<string, unknown>): string {
  const dir = tempRoot('agent-team-budget-global-');
  const file = join(dir, 'models.json');
  writeFileSync(file, JSON.stringify({ models }));
  return file;
}

function runtimeFor(streamFn: StreamFn): ExternalRuntime {
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate.',
    globalConfigPath: writeGlobalConfig({ trusted: entry({ apiKey: BOUND_KEY, apiKeyEnv: ENV_NAME }) }),
    env: { [ENV_NAME]: BOUND_KEY },
    streamFn,
  });
  runtimes.push(runtime);
  return runtime;
}

function assistantMessage(text: string, usage?: Partial<Usage>): AssistantMessage {
  return {
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    api: 'openai-completions',
    provider: EXTERNAL_MODEL_PROVIDER_ID,
    model: 'model-1',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      ...usage,
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

/** One deterministic assistant reply without any network. */
function streamText(text: string, usage?: Partial<Usage>): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = assistantMessage(text, usage);
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

async function waitForIdle(
  runtime: ExternalRuntime,
  board: TaskBoard,
  memberId: string,
  timeoutMs = 8000,
): Promise<MemberSnapshot> {
  let snapshot: MemberSnapshot | undefined;
  await waitFor(async () => {
    snapshot = (await runtime.status(board, memberId)) as MemberSnapshot;
    return snapshot.status !== 'running';
  }, 'member ' + memberId + ' to become idle', timeoutMs);
  if (snapshot === undefined) throw new Error('member snapshot was never read');
  return snapshot;
}

async function captureError(promise: Promise<unknown>): Promise<TeamError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TeamError) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

function spawnArgs(overrides: Partial<SpawnMemberArgs> = {}): SpawnMemberArgs {
  return {
    name: 'agent',
    modelAlias: 'agent',
    rolePrompt: 'You write tests.',
    initialMessage: 'Say hello.',
    workspaceMode: 'inherit',
    ...overrides,
  };
}

function totals(totalTokens: number, costTotal = 0): UsageTotals {
  const value = emptyUsageTotals();
  value.input = totalTokens;
  value.totalTokens = totalTokens;
  value.costTotal = costTotal;
  return value;
}

describe('P2-22 compaction limits for small context windows', () => {
  it('keeps a compacts-able threshold above the tiny-window collapse on every supported window', () => {
    const defaults = RUNTIME_POLICY_DEFAULTS;
    const windows = [8_192, 16_384, 32_768, 128_000, 400_000, 1_000_000];
    const seen: { window: number; threshold: number }[] = [];
    for (const window of windows) {
      const { effectiveWindow, threshold } = computeCompactionThreshold(window, defaults);
      expect(threshold).toBeGreaterThan(1);
      expect(threshold).toBeLessThanOrEqual(effectiveWindow);
      expect(effectiveWindow - threshold).toBeGreaterThan(0);
      seen.push({ window, threshold });
    }
    expect(seen[0]!.threshold).toBe(4_097);
    expect(seen[1]!.threshold).toBe(8_193);
    expect(seen[2]!.threshold).toBe(16_385);
    expect(seen[3]!.threshold).toBe(102_400);
    expect(seen[4]!.threshold).toBe(320_000);
    expect(seen[5]!.threshold).toBe(320_000);
  });

  it('caps an oversized inherited reserve and keep-recent budget to the effective window', () => {
    const defaults = RUNTIME_POLICY_DEFAULTS;
    expect(computeCompactionThreshold(8_192, { ...defaults, compactionReserveTokens: 999_999 }).threshold).toBe(4_097);
    expect(computeCompactionThreshold(16_384, {
      ...defaults, compactionEffectiveWindowCap: 16_384, compactionThresholdRatio: 0.5, compactionReserveTokens: 13_384,
    }).threshold).toBe(8_192);
    expect(effectiveKeepRecentTokens(8_192, defaults)).toBe(4_096);
    expect(effectiveKeepRecentTokens(16_384, defaults)).toBe(8_192);
    expect(effectiveKeepRecentTokens(32_768, defaults)).toBe(16_384);
    expect(effectiveKeepRecentTokens(128_000, defaults)).toBe(20_000);
    expect(effectiveKeepRecentTokens(undefined, defaults)).toBe(20_000);
    for (const window of [8_192, 16_384, 32_768]) {
      expect(effectiveKeepRecentTokens(window, defaults)).toBeLessThanOrEqual(window / 2);
    }
  });

  it('still refuses to split a toolResult away from its toolCall', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: {} }], usage: { totalTokens: 40 } },
      { role: 'toolResult', toolName: 'read_file', content: [{ type: 'text', text: 'x'.repeat(400) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ] as never;
    expect(selectCompactionSplit(messages, 50)).toBe(1);
  });
});

describe('P1-08 prompt-window budget helpers', () => {
  it('reports only exhausted dimensions with a usable detail and actionable hint', () => {
    expect(budgetStatus({ turnsThisPrompt: 0, promptTurnLimit: 2, promptUsage: emptyUsageTotals() })).toEqual([]);
    const turns = budgetStatus({ turnsThisPrompt: 2, promptTurnLimit: 2, promptUsage: emptyUsageTotals() });
    expect(turns.map((status) => status.dimension)).toEqual(['turns']);
    expect(budgetBlockerHint(turns[0]!)).toContain('continue_turns');
    const tokens = budgetStatus({
      turnsThisPrompt: 0, promptTurnLimit: 5, promptUsage: totals(15), maxTotalTokens: 10,
    });
    expect(tokens).toMatchObject([{ dimension: 'tokens', used: 15, limit: 10, exhausted: true }]);
    expect(budgetBlockerHint(tokens[0]!)).toContain('continue_tokens');
    const unverifiable = budgetStatus({
      turnsThisPrompt: 0, promptTurnLimit: 5, promptUsage: totals(15), maxCostUsd: 5, costUnmeasurable: true,
    });
    expect(unverifiable).toMatchObject([{ dimension: 'cost', exhausted: true }]);
    expect(unverifiable[0]!.detail).toContain('no pricing');
    const hint = budgetBlockerHint(unverifiable[0]!);
    expect(hint).toContain('USD budget cannot be verified');
    expect(hint).toContain('max_cost_usd');
    // A USD ceiling cannot be reopened by granting tokens: an unmeasurable price is
    // not a token problem, so the hint must name the price configuration instead.
    expect(hint).not.toContain('continue_tokens');
    expect(hint).toContain('models.json');
    const priced = budgetStatus({
      turnsThisPrompt: 0, promptTurnLimit: 5, promptUsage: totals(15, 0.04), maxCostUsd: 0.03,
    });
    expect(priced.map((status) => status.dimension)).toEqual(['cost']);
    expect(budgetBlockerHint(priced[0]!)).toContain('continue_cost_usd');
  });

  it('blocks a USD ceiling when tokens arrived without any measurable cost', () => {
    const record = { promptUsage: totals(15), maxCostUsd: 5, costUnmeasurable: false };
    expect(budgetExceededByUsage(record)).toBe(false);
    record.costUnmeasurable = true;
    expect(budgetExceededByUsage(record)).toBe(true);
    expect(budgetExceededByUsage({ promptUsage: totals(15, 0.04), maxCostUsd: 0.03 })).toBe(true);
    expect(budgetExceededByUsage({ promptUsage: totals(15, 0.02), maxCostUsd: 0.03 })).toBe(false);
    expect(budgetExceededByUsage({ promptUsage: totals(15) })).toBe(false);
  });

  it('distinguishes genuine cost exhaustion from missing pricing using the prompt breakdown alone', () => {
    const record = { turnsThisPrompt: 1, promptTurnLimit: 3, maxCostUsd: 5 };
    const unpriced = budgetBreakdown({ ...record, promptUsage: totals(15), costUnmeasurable: true });
    const measured = budgetBreakdown({ ...record, promptUsage: totals(15, 5) });
    expect(unpriced.cost).toMatchObject({ used: 0, limit: 5, exhausted: true });
    expect(unpriced.cost?.detail).toContain('no pricing');
    expect(measured.cost).toMatchObject({ used: 5, limit: 5, exhausted: true });
    expect(measured.cost?.detail).toBeUndefined();
    expect(unpriced).not.toHaveProperty('can_continue');
    expect(measured).not.toHaveProperty('can_continue');

    const project = (budget: MemberBudgetEvidence) => memberCapability({
      member_id: 'ext:worker', status: 'blocked', block_reason: BUDGET_LIMIT_REASON, budget,
    });
    const gate = { can_continue: false, can_continue_reason: 'budget_cost_requires_lead' };
    expect.soft(project(unpriced)).toMatchObject({ ...gate, budget_cost_reason: 'unmeasurable' });
    expect.soft(project(measured)).toMatchObject({ ...gate, budget_cost_reason: 'exhausted' });
    expect(JSON.stringify(project(unpriced))).not.toContain(unpriced.cost!.detail!);
    const contradictory = { ...measured, cost: { ...measured.cost!, exhausted: false } };
    for (const incomplete of [{ exhausted: ['cost'] }, contradictory]) {
      expect(project(incomplete)).toMatchObject(gate);
      expect(project(incomplete)).not.toHaveProperty('budget_cost_reason');
    }
  });

  it('withholds the cost explanation when the summary contradicts the prompt window without relaxing its gate', () => {
    const record = { turnsThisPrompt: 1, promptTurnLimit: 3, maxCostUsd: 5 };
    const measured = budgetBreakdown({ ...record, promptUsage: totals(15, 5) });
    const unpriced = budgetBreakdown({ ...record, promptUsage: totals(15), costUnmeasurable: true });
    const conflicts: MemberBudgetEvidence[] = [
      { ...measured, exceeded: false, can_continue: true },
      { ...unpriced, exceeded: false, can_continue: false },
      { ...measured, exhausted: [], can_continue: true },
      { ...measured, cost: { ...measured.cost!, exhausted: false }, can_continue: true },
      { ...measured, can_continue: false },
      { ...unpriced, can_continue: true },
    ];
    for (const [index, budget] of conflicts.entries()) {
      const capability = memberCapability({ member_id: 'ext:worker', status: 'blocked', block_reason: BUDGET_LIMIT_REASON, budget });
      expect(capability).toMatchObject({ can_continue: false, can_continue_reason: 'budget_cost_requires_lead', budget_exhausted: ['cost'] });
      expect.soft(capability, `contradictory cost evidence ${index}`).not.toHaveProperty('budget_cost_reason');
    }
  });

  it('extends the current window instead of replacing what was already spent', () => {
    const record = { maxTotalTokens: 10, maxCostUsd: 0.01, promptUsage: totals(15, 0.02) };
    raisePromptBudget(record, { tokens: 20, costUsd: 0.05 });
    expect(record.maxTotalTokens).toBe(35);
    expect(record.maxCostUsd).toBeCloseTo(0.07, 10);
    const fresh: { maxTotalTokens?: number; maxCostUsd?: number; promptUsage: UsageTotals } = {
      promptUsage: emptyUsageTotals(),
    };
    raisePromptBudget(fresh, { tokens: 20, costUsd: 0.05 });
    expect(fresh.maxTotalTokens).toBe(20);
    expect(fresh.maxCostUsd).toBeCloseTo(0.05, 10);
    expect(() => raisePromptBudget({ promptUsage: emptyUsageTotals() }, { tokens: 0 })).toThrow(RangeError);
    expect(() => raisePromptBudget({ promptUsage: emptyUsageTotals() }, { tokens: 1.5 })).toThrow(RangeError);
    expect(() => raisePromptBudget({ promptUsage: emptyUsageTotals() }, { costUsd: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(budgetBreakdown({ turnsThisPrompt: 1, promptTurnLimit: 2, promptUsage: emptyUsageTotals() }).dimensions).toHaveLength(1);
  });

  it('keeps per-model usage totals in sync with the member ledger when buckets are merged', () => {
    const buckets = new Map<string, ModelUsageBucket>();
    for (let index = 0; index < 20; index += 1) {
      const alias = 'model-' + index;
      const bucket: ModelUsageBucket = {
        modelAlias: alias,
        protocol: 'openai-completions',
        requests: index + 1,
        usage: totals(10, 0.01),
        priced: true,
      };
      buckets.set(modelUsageKey(bucket.protocol, alias), bucket);
    }
    const snapshot = modelUsageSnapshot(buckets);
    expect(snapshot).toHaveLength(16);
    expect(snapshot.at(-1)).toMatchObject({ model_alias: 'other', protocol: 'other' });
    expect(snapshot.reduce((sum, item) => sum + item.total_tokens, 0)).toBe(200);
    expect(snapshot.reduce((sum, item) => sum + item.requests, 0)).toBe(210);
    expect(snapshot.reduce((sum, item) => sum + (item.cost_usd ?? 0), 0)).toBeCloseTo(0.2, 10);
    const unpriced = new Map<string, ModelUsageBucket>();
    unpriced.set('openai-completions\u0000a', {
      modelAlias: 'a', protocol: 'openai-completions', requests: 1, usage: totals(5), priced: false,
    });
    expect(modelUsageSnapshot(unpriced)[0]).toMatchObject({ priced: false });
    // Explicit zero pricing keeps a 0 cost once token usage proves the response was accounted for.
    const zeroPriced = new Map<string, ModelUsageBucket>();
    zeroPriced.set('openai-completions\u0000free', {
      modelAlias: 'free', protocol: 'openai-completions', requests: 1, usage: totals(150), priced: true,
    });
    expect(modelUsageSnapshot(zeroPriced)[0]).toMatchObject({
      model_alias: 'free', requests: 1, total_tokens: 150, priced: true, cost_usd: 0,
    });
    // A request bucket exists before the response arrives: priced=true + requests=1 alone is not a cost.
    const pending = new Map<string, ModelUsageBucket>();
    pending.set('openai-completions\u0000pending', {
      modelAlias: 'pending', protocol: 'openai-completions', requests: 1, usage: emptyUsageTotals(), priced: true,
    });
    const pendingRow = modelUsageSnapshot(pending)[0];
    expect(pendingRow).toMatchObject({ model_alias: 'pending', requests: 1, total_tokens: 0, priced: true });
    expect(pendingRow).not.toHaveProperty('cost_usd');
  });
});

describe('E4 turn JSONL accounting', () => {
  function readTurns(root: string) {
    const directory = join(root, '.agent-team', 'default', 'external');
    const files = readdirSync(directory).filter(name => name.endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    return readFileSync(join(directory, files[0]!), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.event === 'turn');
  }

  it('separates prompt and cumulative usage across grants and new prompts without changing legacy turn fields', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 3 }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Ready.', {
      cost: { input: 0.125, output: 0.125, cacheRead: 0, cacheWrite: 0, total: 0.25 },
    }));
    const { member_id } = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 10 }));
    expect((await waitForIdle(runtime, board, member_id)).status).toBe('blocked');
    await runtime.continueMember(board, member_id, { extraTokens: 20 });
    expect((await waitForIdle(runtime, board, member_id)).status).toBe('idle');
    await runtime.message(board, { memberId: member_id, message: 'Next prompt.' });
    expect((await waitForIdle(runtime, board, member_id)).status).toBe('blocked');
    await runtime.close();
    const turns = readTurns(root);
    expect(turns).toMatchObject([
      { turn: 1, prompt_turn: 1, prompt_total_tokens: 15, prompt_cost_usd: 0.25, cumulative_total_tokens: 15, cumulative_cost_usd: 0.25 },
      { turn: 2, prompt_turn: 2, prompt_total_tokens: 30, prompt_cost_usd: 0.50, cumulative_total_tokens: 30, cumulative_cost_usd: 0.50 },
      { turn: 3, prompt_turn: 1, prompt_total_tokens: 15, prompt_cost_usd: 0.25, cumulative_total_tokens: 45, cumulative_cost_usd: 0.75 },
    ]);
    // Historical readers only know these mixed-scope fields.
    expect(turns.map(row => [row.total_tokens, row.cost_usd])).toEqual([[15, 0.25], [30, 0.50], [45, 0.25]]);
  });

  it.each([true, false])('distinguishes priced zero from missing prices in turn logs (priced: %s)', async priced => {
    const root = tempRoot();
    writeConfig(root, { agent: entry(priced ? { pricing: { input: 0, output: 0 } } : {}) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Ready.'));
    const { member_id } = await runtime.spawn(board, spawnArgs());
    expect((await waitForIdle(runtime, board, member_id)).status).toBe('idle');
    await runtime.close();
    expect(readTurns(root)).toMatchObject([{
      prompt_cost_usd: 0, prompt_cost_estimable: priced, cumulative_cost_usd: 0, cumulative_cost_estimable: priced,
    }]);
  });
});

it('keeps the sixteenth model visible and groups only a real overflow', () => {
  const buckets = new Map<string, ModelUsageBucket>();
  for (let i = 16; i >= 0; i -= 1) {
    if (i === 0) {
      expect(modelUsageSnapshot(buckets).at(-1)).toMatchObject({ model_alias: 'model-1', total_tokens: 1, cost_usd: 0 });
    }
    const modelAlias = `model-${i}`;
    buckets.set(modelAlias, { modelAlias, protocol: 'openai-completions', requests: 1, usage: totals(i), priced: i > 0 });
  }
  const overflow = modelUsageSnapshot(buckets);
  expect(overflow).toHaveLength(16);
  expect(overflow.at(-1)).toMatchObject({ model_alias: 'other', requests: 2, total_tokens: 1, priced: false, cost_usd: 0 });
});

describe('P1-08 runtime budget windows', () => {
  it('preflights oversized inputs without spending, limits output, and settles all four token classes', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 5, pricing: { input: 1, output: 4 } }) });
    const board = boardFor(root);
    const limits: (number | undefined)[] = [];
    const runtime = runtimeFor((model, context, options) => {
      limits.push(options?.maxTokens);
      return streamText('Ok', { input: 11, output: 3, cacheRead: 14, cacheWrite: 7, totalTokens: 35,
        cost: { input: 0.000011, output: 0.000012, cacheRead: 0, cacheWrite: 0, total: 0.000023 },
      })(model, context, options);
    });
    const initialMessage = 'long user input '.repeat(800);
    for (const grant of [{ maxTotalTokens: 100 }, { maxCostUsd: 0.0001 }]) {
      await expect(runtime.spawn(board, spawnArgs({ initialMessage, ...grant }))).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT', details: { reason: 'prompt-input-over-budget' },
      });
    }
    expect(limits).toEqual([]);
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 100, maxCostUsd: 0.0002 }));
    const result = await waitForIdle(runtime, board, member.member_id);
    expect(limits).toHaveLength(1);
    expect(limits[0]).toBeGreaterThanOrEqual(1);
    expect(limits[0]).toBeLessThanOrEqual(50);
    expect(result).toMatchObject({ status: 'idle', prompt_usage: { total_tokens: 35, cache_read: 14, cache_write: 7 },
      usage_by_model: [{ requests: 1, total_tokens: 35, cache_read_tokens: 14, cache_write_tokens: 7 }] });
    await expect(runtime.message(board, { memberId: member.member_id, message: initialMessage }))
      .rejects.toMatchObject({ details: { reason: 'prompt-input-over-budget' } });
    expect(limits).toHaveLength(1);
  });

  it('runs four short prompts with no paid summaries on a default 16k window', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ contextWindow: 16_384 }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Tiny response.'));
    const member = await runtime.spawn(board, spawnArgs());
    for (let turn = 1; turn <= 4; turn += 1) {
      if (turn > 1) await runtime.message(board, { memberId: member.member_id, message: 'Next.' });
      const snapshot = await waitForIdle(runtime, board, member.member_id);
      expect(snapshot).toMatchObject({ status: 'idle', usage: { total_tokens: 15 * turn },
        usage_by_model: [{ requests: turn, total_tokens: 15 * turn }] });
      expect(snapshot.compaction_count ?? 0).toBe(0);
    }
  });

  it('opens a fresh token window for every new prompt instead of reusing the lifetime total', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 3 }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Ready.'));
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 20 }));
    const first = await waitForIdle(runtime, board, member.member_id);
    expect(first.status).toBe('idle');
    expect(first.prompt_usage.total_tokens).toBe(15);
    expect(first.budget).toMatchObject({ exhausted: [], exceeded: false });
    await runtime.message(board, { memberId: member.member_id, message: 'Second prompt.' });
    const second = await waitForIdle(runtime, board, member.member_id);
    expect(second.status).toBe('idle');
    expect(second.usage.total_tokens).toBe(30);
    expect(second.prompt_usage.total_tokens).toBe(15);
    expect(second.budget.tokens).toMatchObject({ used: 15, limit: 20, exhausted: false });
  }, 20_000);

  it('pauses on the token window and only reopens it with a token grant', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 3 }) });
    const board = boardFor(root);
    const stream = vi.fn(streamText('Ready.'));
    const runtime = runtimeFor(stream);
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 10 }));
    const blocked = await waitForIdle(runtime, board, member.member_id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.block_reason).toBe(BUDGET_LIMIT_REASON);
    expect(blocked.budget).toMatchObject({ exhausted: ['tokens'] });
    expect(blocked.budget.tokens).toMatchObject({ used: 15, limit: 10, exhausted: true });
    expect(blocked.budget.hints?.[0]).toContain('continue_tokens');
    expect(blocked.last_error).toContain('token budget exhausted');
    const turnOnly = await captureError(runtime.continueMember(board, member.member_id, { extraTurns: 2, source: 'leader' }));
    expect(turnOnly.code).toBe('TEAM_CONFLICT');
    expect(turnOnly.details).toMatchObject({ reason: BUDGET_LIMIT_REASON, dimension: 'tokens' });
    expect(turnOnly.message).toContain('continue_tokens');
    expect(await runtime.status(board, member.member_id)).toEqual(blocked);
    expect(stream).toHaveBeenCalledTimes(1);
    await runtime.continueMember(board, member.member_id, { extraTokens: 20 });
    const resumed = await waitForIdle(runtime, board, member.member_id);
    expect(resumed.status).toBe('idle');
    expect(resumed.prompt_usage.total_tokens).toBe(30);
    expect(resumed.usage.total_tokens).toBe(30);
    expect(resumed.budget.tokens).toMatchObject({ used: 30, limit: 35, exhausted: false });
  }, 20_000);

  it('stops an unpriced USD ceiling after the first response with an actionable hint', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 3 }) });
    const board = boardFor(root);
    const stream = vi.fn(streamText('Ready.'));
    const runtime = runtimeFor(stream);
    const member = await runtime.spawn(board, spawnArgs({ maxCostUsd: 5 }));
    const blocked = await waitForIdle(runtime, board, member.member_id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.block_reason).toBe(BUDGET_LIMIT_REASON);
    expect(blocked.cost_estimable).toBe(false);
    expect(blocked.budget).toMatchObject({ exhausted: ['cost'], can_continue: false });
    expect(blocked.budget.cost).toMatchObject({ used: 0, limit: 5, exhausted: true });
    expect(blocked.budget.cost?.detail).toContain('no pricing');
    expect(blocked.budget.hints?.[0]).toContain('USD budget cannot be verified');
    expect(blocked.last_error).toContain('USD budget cannot be verified');
    const tokenGrant = await captureError(
      runtime.continueMember(board, member.member_id, { extraTurns: 2, extraTokens: 50, source: 'leader' }),
    );
    expect(tokenGrant.code).toBe('TEAM_CONFLICT');
    expect(tokenGrant.details).toMatchObject({ reason: BUDGET_LIMIT_REASON, dimension: 'cost' });
    expect(await runtime.status(board, member.member_id)).toEqual(blocked);
    expect(stream).toHaveBeenCalledTimes(1);
    const costGrant = await captureError(
      runtime.continueMember(board, member.member_id, { extraTurns: 2, extraCostUsd: 5, source: 'leader' }),
    );
    expect(costGrant.code).toBe('TEAM_CONFLICT');
    expect(costGrant.details).toMatchObject({ dimension: 'cost' });
    expect(await runtime.status(board, member.member_id)).toEqual(blocked);
    expect(stream).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('accounts an explicitly reported cost and lets a USD grant extend the window', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ maxTurns: 3 }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Ready.', {
      cost: { input: 0.005, output: 0.015, cacheRead: 0, cacheWrite: 0, total: 0.02 },
    }));
    const member = await runtime.spawn(board, spawnArgs({ maxCostUsd: 0.01 }));
    const blocked = await waitForIdle(runtime, board, member.member_id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.cost_estimable).toBe(true);
    expect(blocked.usage.cost.total).toBeCloseTo(0.02, 10);
    expect(blocked.prompt_usage.cost.total).toBeCloseTo(0.02, 10);
    expect(blocked.budget).toMatchObject({ exhausted: ['cost'], can_continue: true });
    expect(blocked.budget.cost).toMatchObject({ used: 0.02, limit: 0.01, exhausted: true });
    await runtime.continueMember(board, member.member_id, { extraCostUsd: 0.05 });
    const resumed = await waitForIdle(runtime, board, member.member_id);
    expect(resumed.status).toBe('idle');
    expect(resumed.prompt_usage.cost.total).toBeCloseTo(0.04, 10);
    expect(resumed.budget.cost?.limit).toBeCloseTo(0.07, 10);
  }, 20_000);

  it('estimates request cost from configured per-million-token pricing and enforces the USD ceiling', async () => {
    const root = tempRoot();
    // pi-ai multiplies model.cost (USD per million tokens) by the reported tokens.
    writeConfig(root, { agent: entry({ maxTurns: 3, pricing: { input: 2, output: 4 } }) });
    const board = boardFor(root);
    let requests = 0;
    const streamFn: StreamFn = (model, context, options) => {
      requests += 1;
      const inputCost = (model.cost.input / 1_000_000) * 10;
      const outputCost = (model.cost.output / 1_000_000) * 15;
      return streamText('Ready.', {
        cost: { input: inputCost, output: outputCost, cacheRead: 0, cacheWrite: 0, total: inputCost + outputCost },
      })(model, context, options);
    };
    const runtime = runtimeFor(streamFn);
    const loose = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 20, maxCostUsd: 0.0001 }));
    const idle = await waitForIdle(runtime, board, loose.member_id);
    expect(idle.status).toBe('idle');
    expect(idle.cost_estimable).toBe(true);
    expect(idle.prompt_usage.cost.total).toBeCloseTo(0.00008, 12);
    expect(idle.budget.cost?.exhausted).toBe(false);
    expect(idle.budget.cost?.limit).toBeCloseTo(0.0001, 12);
    expect(requests).toBe(1);

    const tight = await runtime.spawn(board, spawnArgs({ name: 'reviewer', maxCostUsd: 0.00003 }));
    const blocked = await waitForIdle(runtime, board, tight.member_id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.cost_estimable).toBe(true);
    expect(blocked.prompt_usage.cost.total).toBeCloseTo(0.00008, 12);
    expect(blocked.budget).toMatchObject({ exhausted: ['cost'], can_continue: true });
    expect(blocked.budget.cost?.exhausted).toBe(true);
    expect(blocked.budget.cost?.used).toBeCloseTo(0.00008, 12);
    expect(blocked.last_error).toContain('USD budget exhausted');
    expect(blocked.budget.hints?.[0]).toContain('continue_cost_usd');
    // The exhausted stream must not send another request to the provider.
    expect(requests).toBe(2);
    const tokenGrant = await captureError(runtime.continueMember(board, tight.member_id, {
      extraTurns: 2, extraTokens: 50, source: 'leader',
    }));
    expect(tokenGrant).toMatchObject({ code: 'TEAM_CONFLICT', details: { reason: BUDGET_LIMIT_REASON, dimension: 'cost' } });
    expect(await runtime.status(board, tight.member_id)).toEqual(blocked);
    expect(requests).toBe(2);
    await runtime.continueMember(board, tight.member_id, { extraCostUsd: 0.0001 });
    const resumed = await waitForIdle(runtime, board, tight.member_id);
    expect(resumed.status).toBe('idle');
    expect(resumed.prompt_usage.cost.total).toBeCloseTo(0.00016, 12);
    // The grant stacks on the larger of the configured window and what was already
    // spent, so an already-overdrawn window still receives the full increment.
    expect(resumed.budget.cost?.limit).toBeCloseTo(0.00018, 12);
    expect(requests).toBe(3);
  }, 20_000);

  it('rejects unusable pricing entries while loading models.json', () => {
    const root = tempRoot();
    const globalConfigPath = writeGlobalConfig({});
    writeConfig(root, { agent: entry({ pricing: { input: -1 } }) });
    expect(() => loadModelRegistry(root, { globalConfigPath })).toThrow(/pricing\.input/u);
    writeConfig(root, { agent: entry({ pricing: {} }) });
    expect(() => loadModelRegistry(root, { globalConfigPath })).toThrow(/at least one/u);
    writeConfig(root, { agent: entry({ pricing: { input: '2' } }) });
    expect(() => loadModelRegistry(root, { globalConfigPath })).toThrow(/pricing\.input/u);
    writeConfig(root, { agent: entry({ pricing: { input: 2, output: 4 } }) });
    expect(loadModelRegistry(root, { globalConfigPath }).getModel('agent').pricing).toEqual({
      input: 2, output: 4, cacheRead: 0, cacheWrite: 0,
    });
  });

  it('E1-13: a model switch preserves the exhausted two-turn window and permits continue', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ maxTurns: 2 }),
      reader: {
        protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', modelId: 'reader-model', apiKey: API_KEY,
      },
    });
    writeFileSync(join(root, '.agent-team', 'runtime-policy.json'), JSON.stringify({
      modelPolicies: { reader: { defaultMaxTurns: 10 } },
    }));
    const board = boardFor(root);
    let calls = 0;
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        ...assistantMessage(''),
        api: model.api,
        model: model.id,
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: `list-${++calls}`, name: 'team_task_list', arguments: {} }],
      };
      stream.push({ type: 'start', partial: { ...message, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'toolUse', message });
      stream.end(message);
      return stream;
    };
    const runtime = runtimeFor(streamFn);
    const { member_id: memberId } = await runtime.spawn(board, spawnArgs());
    const blocked = await waitForIdle(runtime, board, memberId);
    expect(blocked).toMatchObject({
      status: 'blocked', budget: { turns: { used: 2, limit: 2, exhausted: true }, exhausted: ['turns'] },
    });
    expect(await runtime.switchModel(board, memberId, 'reader')).toMatchObject({ max_turns: 10 });
    const switched = (await runtime.status(board, memberId)) as MemberSnapshot;
    expect(switched).toMatchObject({ model_alias: 'reader', max_turns: 10, status: 'blocked' });
    expect(switched.budget).toEqual(blocked.budget);
    expect(memberCapability(switched).can_continue).toBe(true);
    expect(calls).toBe(2);
  });

  it('records the real per-model distribution across a model switch without touching the open window', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ maxTurns: 2 }),
      reader: {
        protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', modelId: 'reader-model', apiKey: API_KEY,
      },
    });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('Ready.'));
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 20 }));
    const first = await waitForIdle(runtime, board, member.member_id);
    expect(first.prompt_usage.total_tokens).toBe(15);
    const switched = await runtime.switchModel(board, member.member_id, 'reader');
    expect(switched.max_turns).toBe(60);
    expect(switched.default_effort).toBe('off');
    const afterSwitch = (await runtime.status(board, member.member_id)) as MemberSnapshot;
    expect(afterSwitch.model_alias).toBe('reader');
    expect(afterSwitch.max_turns).toBe(60);
    expect(afterSwitch.prompt_usage.total_tokens).toBe(15);
    await runtime.message(board, { memberId: member.member_id, message: 'Continue on the new model.' });
    const final = await waitForIdle(runtime, board, member.member_id);
    expect(final.status).toBe('idle');
    const byModel = final.usage_by_model ?? [];
    expect(byModel).toHaveLength(2);
    expect(byModel.map((item) => item.model_alias).sort()).toEqual(['agent', 'reader']);
    expect(byModel.reduce((sum, item) => sum + item.requests, 0)).toBe(2);
    expect(byModel.reduce((sum, item) => sum + item.total_tokens, 0)).toBe(30);
    expect(byModel.every((item) => item.priced === false)).toBe(true);
  }, 20_000);
});

describe('A2 P0-5 (R12-R13) retry budgets, accounting and pricing fixtures', () => {
  it('R12: compares in-place switch, same-prompt continue and model-retry windows on a 4000-token ceiling after 3000 used', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ maxTurns: 5 }),
      beta: entry({ modelId: 'model-beta', maxTurns: 5 }),
    });
    const board = boardFor(root);
    const task = await board.createTask({ subject: 'Budget comparison', description: 'Compare windows', caller: 'lead' });
    const claimed = await board.updateTask({
      taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: 'ext:agent', callerRole: 'member',
    });

    const runtime = runtimeFor(streamText('Step ok.', { input: 2000, output: 1000, totalTokens: 3000 }));
    const member = await runtime.spawn(board, spawnArgs({ maxTotalTokens: 4000 }));
    const afterFirst = await waitForIdle(runtime, board, member.member_id);
    expect(afterFirst).toMatchObject({
      status: 'idle',
      prompt_usage: { total_tokens: 3000 },
      usage: { total_tokens: 3000 },
      budget: { tokens: { used: 3000, limit: 4000, exhausted: false } },
    });

    // 1) In-place switchModel preserves the open prompt window (3000 used / 4000 limit => 1000 remaining).
    await runtime.switchModel(board, member.member_id, 'beta');
    const afterSwitch = (await runtime.status(board, member.member_id)) as MemberSnapshot;
    expect(afterSwitch).toMatchObject({
      model_alias: 'beta',
      prompt_usage: { total_tokens: 3000 },
      usage: { total_tokens: 3000 },
      budget: { tokens: { used: 3000, limit: 4000, exhausted: false } },
    });

    // 2) Same-prompt continue keeps the 3000 already spent and extends the ceiling (+2000 => 6000).
    await runtime.continueMember(board, member.member_id, { extraTurns: 1, extraTokens: 2000 });
    const afterContinue = await waitForIdle(runtime, board, member.member_id);
    expect(afterContinue).toMatchObject({
      status: 'blocked',
      prompt_usage: { total_tokens: 6000 },
      usage: { total_tokens: 6000 },
      budget: { tokens: { used: 6000, limit: 6000, exhausted: true } },
    });

    // 3) Reassign-retry starts a fresh member with a fresh prompt window inheriting the configured 4000 ceiling (not 1000 remainder).
    const retryStream = streamText('Retry ok.', { input: 600, output: 400, totalTokens: 1000 });
    const retried = await runtime.retryTaskWithModel(board, {
      taskId: claimed.id,
      modelAlias: 'beta',
      streamFn: retryStream,
    });
    const afterRetry = await waitForIdle(runtime, board, retried.member_id);
    expect(afterRetry).toMatchObject({
      status: 'idle',
      prompt_usage: { total_tokens: 1000 },
      usage: { total_tokens: 1000 },
      budget: { tokens: { used: 1000, limit: 4000, exhausted: false } },
    });
  }, 25_000);

  it('R12: accounts 2x4910 normal turns + 1210 compaction = 11030, plus failed compaction usage and overflow retry without drop or double-count', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ contextWindow: 8_192, maxTurns: 6 }),
      beta: entry({ modelId: 'model-beta', contextWindow: 8_192, maxTurns: 6 }),
    });
    const board = boardFor(root);

    // Scenario 1: 2 normal turns x 4910 + 1 compaction x 1210 = 11030 exact, plus overflow retry accounting.
    let normalCalls = 0;
    const accountingStream: StreamFn = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = JSON.stringify(context.messages).includes('Conversation segment to compact');
      if (isCompaction) {
        const summary = assistantMessage('Compacted summary of earlier work.', {
          input: 1000, output: 210, totalTokens: 1210,
        });
        stream.push({ type: 'start', partial: { ...summary, content: [], stopReason: 'pending' } });
        stream.push({ type: 'done', reason: 'stop', message: summary });
        stream.end(summary);
        return stream;
      }
      normalCalls += 1;
      const replyText = normalCalls === 1
        ? 'Large first reply ' + 'detail '.repeat(1400)
        : 'Second reply after compaction.';
      const reply = assistantMessage(replyText, {
        input: 4000, output: 910, totalTokens: 4910,
      });
      stream.push({ type: 'start', partial: { ...reply, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'stop', message: reply });
      stream.end(reply);
      return stream;
    };
    const runtime = runtimeFor(accountingStream);
    // Turn 1 (4910) builds enough transcript history; prompt 2 triggers inter-turn compaction (1210) + turn 2 (4910) = 11030.
    const member = await runtime.spawn(board, spawnArgs({
      initialMessage: 'first prompt ' + 'alpha '.repeat(400),
    }));
    const afterFirst = await waitForIdle(runtime, board, member.member_id);
    expect(afterFirst.status).toBe('idle');
    expect(afterFirst.usage.total_tokens).toBe(4_910);
    await runtime.message(board, {
      memberId: member.member_id,
      message: 'second prompt ' + 'beta '.repeat(400),
    });
    const settled = await waitForIdle(runtime, board, member.member_id);
    expect(settled.status).toBe('idle');
    expect(settled.compaction_count).toBe(1);
    expect(settled.usage.total_tokens).toBe(11_030);
    expect(settled.usage_by_model).toEqual([
      expect.objectContaining({ model_alias: 'agent', requests: 3, total_tokens: 11_030 }),
    ]);

    // Scenario 1b: overflow retry triggers compaction and retry turn without losing or double-counting usage.
    let overflowTurn = 0;
    const overflowRuntime = runtimeFor((_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = JSON.stringify(context.messages).includes('Conversation segment to compact');
      if (isCompaction) {
        const summary = assistantMessage('Overflow compacted summary.', {
          input: 500, output: 100, totalTokens: 600,
        });
        stream.push({ type: 'start', partial: { ...summary, content: [], stopReason: 'pending' } });
        stream.push({ type: 'done', reason: 'stop', message: summary });
        stream.end(summary);
        return stream;
      }
      overflowTurn += 1;
      if (overflowTurn === 1) {
        const seed = assistantMessage('Seed reply ' + 'word '.repeat(250), { input: 300, output: 100, totalTokens: 400 });
        stream.push({ type: 'start', partial: { ...seed, content: [], stopReason: 'pending' } });
        stream.push({ type: 'done', reason: 'stop', message: seed });
        stream.end(seed);
        return stream;
      }
      if (overflowTurn === 2) {
        const overflowErr: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: 'openai-completions',
          provider: EXTERNAL_MODEL_PROVIDER_ID,
          model: 'model-1',
          usage: { input: 450, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'error',
          errorMessage: 'context_length_exceeded: maximum context length reached',
          timestamp: Date.now(),
        };
        stream.push({ type: 'error', reason: 'error', error: overflowErr });
        stream.end(overflowErr);
        return stream;
      }
      const recovered = assistantMessage('Recovered after overflow.', { input: 200, output: 100, totalTokens: 300 });
      stream.push({ type: 'start', partial: { ...recovered, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'stop', message: recovered });
      stream.end(recovered);
      return stream;
    });
    const ovMember = await overflowRuntime.spawn(board, spawnArgs({ name: 'overflow-worker', initialMessage: 'Turn 1 seed.' }));
    await waitForIdle(overflowRuntime, board, ovMember.member_id);
    await overflowRuntime.message(board, { memberId: ovMember.member_id, message: 'Turn 2 triggers overflow.' });
    const ovSettled = await waitForIdle(overflowRuntime, board, ovMember.member_id);
    expect(ovSettled.status).toBe('idle');
    expect(ovSettled.compaction_count).toBe(1);
    // 400 (turn 1) + 500 (overflow error) + 600 (compaction) + 300 (retry turn) = 1800 exact.
    expect(ovSettled.usage.total_tokens).toBe(1800);
    expect(ovSettled.prompt_usage.total_tokens).toBe(1400);
    expect(ovSettled.usage_by_model).toEqual([
      expect.objectContaining({ model_alias: 'agent', requests: 4, total_tokens: 1800 }),
    ]);

    // Scenario 2: compaction fails with provider-reported usage -> still counted once, never dropped.
    let failCompactionCalls = 0;
    const failCompactionStream: StreamFn = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      const isCompaction = JSON.stringify(context.messages).includes('Conversation segment to compact');
      if (isCompaction) {
        failCompactionCalls += 1;
        const failedSummary: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: 'openai-completions',
          provider: EXTERNAL_MODEL_PROVIDER_ID,
          model: 'model-1',
          usage: { input: 700, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 750, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'error',
          errorMessage: 'upstream compaction error',
          timestamp: Date.now(),
        };
        stream.push({ type: 'error', reason: 'error', error: failedSummary });
        stream.end(failedSummary);
        return stream;
      }
      const seed = assistantMessage('Seed reply ' + 'detail '.repeat(1400), { input: 3500, output: 1000, totalTokens: 4500 });
      stream.push({ type: 'start', partial: { ...seed, content: [], stopReason: 'pending' } });
      stream.push({ type: 'done', reason: 'stop', message: seed });
      stream.end(seed);
      return stream;
    };
    const failRuntime = runtimeFor(failCompactionStream);
    const failMember = await failRuntime.spawn(board, spawnArgs({
      name: 'comp-fail',
      initialMessage: 'first context '.repeat(350),
    }));
    await waitForIdle(failRuntime, board, failMember.member_id);
    await failRuntime.message(board, { memberId: failMember.member_id, message: 'second context '.repeat(350) });
    const blocked = await waitForIdle(failRuntime, board, failMember.member_id);
    expect(blocked).toMatchObject({ status: 'blocked', block_reason: 'compaction_failed' });
    expect(failCompactionCalls).toBe(1);
    expect(blocked.usage.total_tokens).toBe(5_250);
    expect(blocked.prompt_usage.total_tokens).toBe(750);
  }, 25_000);

  it('R13: allows explicitly zero-priced models under maxCostUsd while blocking unknown pricing and keeping UI non-free', async () => {
    const root = tempRoot();
    writeConfig(root, {
      free: entry({ modelId: 'free-model', maxTurns: 4, pricing: { input: 0, output: 0 } }),
      unknown: entry({ modelId: 'unknown-model', maxTurns: 4 }),
    });
    const board = boardFor(root);
    let freeRequests = 0;
    let unknownRequests = 0;
    const runtime = runtimeFor((model, context, options) => {
      if (model.id === 'free-model') {
        freeRequests += 1;
        return streamText('Zero priced ok.', {
          input: 100, output: 50, totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        })(model, context, options);
      }
      unknownRequests += 1;
      return streamText('Unknown price ok.', {
        input: 100, output: 50, totalTokens: 150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      })(model, context, options);
    });

    // 1) Explicit zero pricing: priced=true, cost_estimable=true, not blocked by maxCostUsd across multiple prompts.
    const freeMember = await runtime.spawn(board, spawnArgs({
      name: 'free-worker',
      modelAlias: 'free',
      maxCostUsd: 0.01,
    }));
    const freeFirst = await waitForIdle(runtime, board, freeMember.member_id);
    expect(freeFirst).toMatchObject({
      status: 'idle',
      cost_estimable: true,
      usage: { total_tokens: 150, cost: { total: 0 } },
      budget: { exhausted: [], exceeded: false },
      usage_by_model: [{ model_alias: 'free', requests: 1, total_tokens: 150, priced: true, cost_usd: 0 }],
    });
    await runtime.message(board, { memberId: freeMember.member_id, message: 'Second zero-priced prompt.' });
    const freeSecond = await waitForIdle(runtime, board, freeMember.member_id);
    expect(freeSecond.status).toBe('idle');
    expect(freeRequests).toBe(2);

    // 2) Unknown pricing: blocks after first measurable-less response, sends no second request, UI does not treat as free.
    const unknownMember = await runtime.spawn(board, spawnArgs({
      name: 'unknown-worker',
      modelAlias: 'unknown',
      maxCostUsd: 0.01,
    }));
    const unknownBlocked = await waitForIdle(runtime, board, unknownMember.member_id);
    expect(unknownRequests).toBe(1);
    expect(unknownBlocked).toMatchObject({
      status: 'blocked',
      block_reason: BUDGET_LIMIT_REASON,
      cost_estimable: false,
      budget: { exhausted: ['cost'], can_continue: false },
      usage_by_model: [{ model_alias: 'unknown', requests: 1, total_tokens: 150, priced: false }],
    });
    expect(freeFirst.usage_by_model?.[0]?.cost_usd).toBe(0);
    expect(unknownBlocked.usage_by_model?.[0]?.cost_usd).toBeUndefined();

    // Snapshot / UI projection must keep explicit zero for the free model, mark unknown pricing as partial,
    // and never turn an unpriced model into $0.
    const uiSnap = await buildUiSnapshot(board);
    const unknownNode = uiSnap.nodes.find((node) => node.id === unknownMember.member_id);
    const freeNode = uiSnap.nodes.find((node) => node.id === freeMember.member_id);
    expect(unknownNode?.cost_partial).toBe(true);
    expect(unknownNode?.cost_usd).toBeUndefined();
    expect(freeNode?.cost_partial).toBeFalsy();
    expect(freeNode?.cost_usd).toBe(0);
    expect(uiSnap.totals?.cost_partial).toBe(true);
    expect(uiSnap.totals?.cost_usd).toBe(0);
    expect(uiSnap.totals?.share_basis).toBe('tokens');
    const unknownShare = uiSnap.totals?.by_model?.find((item) => item.alias === 'unknown');
    const freeShare = uiSnap.totals?.by_model?.find((item) => item.alias === 'free');
    expect(unknownShare?.cost_partial).toBe(true);
    expect(unknownShare?.cost_usd).toBeUndefined();
    expect(unknownShare).not.toHaveProperty('cost_usd');
    expect(freeShare?.cost_partial).toBeFalsy();
    expect(freeShare?.cost_usd).toBe(0);
    expect(freeNode).not.toHaveProperty('cost_partial');
  }, 25_000);

  it('R13 edge cases: rejects NaN, null, negative cost and zero-breakdown paid usage without poisoning totals', async () => {
    const root = tempRoot();
    writeConfig(root, {
      free: entry({ modelId: 'free-model', allowedTools: ['read_file'], pricing: { input: 0, output: 0 } }),
      paid: entry({ modelId: 'paid-model', allowedTools: ['read_file'], pricing: { input: 2, output: 4 } }),
    });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('fallback'));

    const cases: Array<{ name: string; modelAlias: string; usage: unknown }> = [
      {
        name: 'null-cost',
        modelAlias: 'free',
        usage: { input: 100, output: 50, totalTokens: 150, cost: null },
      },
      {
        name: 'nan-cost',
        modelAlias: 'paid',
        usage: { input: 100, output: 50, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: Number.NaN } },
      },
      {
        name: 'negative-zero-price',
        modelAlias: 'free',
        usage: { input: 100, output: 50, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: -0.5 } },
      },
      {
        name: 'paid-zero-breakdown',
        modelAlias: 'paid',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      },
    ];

    for (const item of cases) {
      const member = await runtime.spawn(board, spawnArgs({
        name: item.name,
        modelAlias: item.modelAlias,
        maxCostUsd: 0.5,
        streamFn: streamText('done', item.usage as Partial<Usage>),
      }));
      const blocked = await waitForIdle(runtime, board, member.member_id);
      expect(blocked, item.name).toMatchObject({
        status: 'blocked',
        block_reason: BUDGET_LIMIT_REASON,
        cost_estimable: false,
        budget: { exhausted: ['cost'], can_continue: false },
      });
      expect(Number.isFinite(blocked.usage.cost.total)).toBe(true);
      expect(blocked.usage.cost.total).toBe(0);
      expect(blocked.usage_by_model?.[0]?.priced).toBe(false);
    }
  }, 25_000);

  it('R12 consistency: temporary continue budget on an unbounded member is not inherited by retry', async () => {
    const root = tempRoot();
    writeConfig(root, {
      worker: entry({ modelId: 'worker-model', allowedTools: ['read_file'], maxTurns: 1 }),
      backup: entry({ modelId: 'backup-model', allowedTools: ['read_file'], maxTurns: 3 }),
    });
    const board = boardFor(root);
    const task = await board.createTask({
      subject: 'Unbounded continue retry task',
      description: 'Verify temporary continue token cap does not leak to retry.',
      writeScopes: ['src/app.ts'],
    });
    let calls = 0;
    const streamFn: StreamFn = (model, context, options) => {
      calls += 1;
      if (calls === 1) {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'tc-1', name: 'team_task_list', arguments: {} }],
          api: model.api,
          provider: EXTERNAL_MODEL_PROVIDER_ID,
          model: model.id,
          usage: {
            input: 100, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 200,
            cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        };
        const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
        stream.push({ type: 'start', partial });
        stream.push({ type: 'done', reason: 'toolUse', message });
        stream.end(message);
        return stream;
      }
      return streamText('settled', {
        input: 50, output: 50, totalTokens: 100,
        cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 },
      })(model, context, options);
    };
    const runtime = runtimeFor(streamFn);
    const original = await runtime.spawn(board, spawnArgs({
      name: 'unbounded',
      modelAlias: 'worker',
      readOnly: true,
      allowedTools: ['read_file'],
      streamFn,
    }));
    await waitForIdle(runtime, board, original.member_id);
    await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: original.member_id,
      callerRole: 'member',
    });
    await runtime.continueMember(board, original.member_id, { extraTurns: 2, extraTokens: 500, extraCostUsd: 0.25 });
    const continued = await waitForIdle(runtime, board, original.member_id);
    expect(continued.budget.tokens?.limit).toBe(700);
    expect(continued.budget.cost?.limit).toBeCloseTo(0.252, 6);

    const retried = await runtime.retryTaskWithModel(board, {
      taskId: task.id,
      modelAlias: 'backup',
      streamFn: streamText('retried', {
        input: 50, output: 50, totalTokens: 100,
        cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 },
      }),
    });
    const successor = await waitForIdle(runtime, board, retried.member_id);
    expect(successor.budget.tokens).toBeUndefined();
    expect(successor.budget.cost).toBeUndefined();
  }, 25_000);
});

describe('B P1-2 (R15) compaction post-stats and long Chinese summary event metadata', () => {
  it('R15: compactConversation drops stale pre-compaction assistant usage so tokens_after and subsequent estimates stay accurate', async () => {
    const model = {
      id: 'test-model',
      name: 'test-model',
      api: 'openai-completions' as const,
      provider: EXTERNAL_MODEL_PROVIDER_ID,
      baseUrl: 'https://api.example.test/v1',
      reasoning: false,
      input: ['text'] as ('text' | 'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_000,
      maxTokens: 2_048,
    };
    const longPrefix = 'Old context payload '.repeat(400);
    const messages = [
      { role: 'user' as const, content: `Turn 1: ${longPrefix}`, timestamp: 1 },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Reply 1: acknowledged old context.' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 12_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 12_500,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop' as const,
        timestamp: 2,
      },
      { role: 'user' as const, content: 'Recent task instruction: preserve this verbatim.', timestamp: 3 },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Recent short ack.' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 90_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 90_200,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop' as const,
        timestamp: 4,
      },
    ];

    const result = await compactConversation({
      messages,
      model,
      streamFn: streamText('Compact summary of turn 1.'),
      policy: {
        compactionReserveTokens: 2_000,
        compactionKeepRecentTokens: 200,
        compactionEffectiveWindowCap: 128_000,
        compactionThresholdRatio: 0.85,
      },
      redact: (text) => text,
      contextWindow: 16_000,
    });

    expect(result).not.toBeNull();
    expect(result!.entry.tokens_before).toBeGreaterThanOrEqual(90_000);
    expect(result!.entry.tokens_after).toBeLessThan(2_000);
    expect(estimateTranscriptTokens(result!.messages)).toBe(result!.entry.tokens_after);
  });

  it('R15: preserves compaction event metadata in JSONL within 4096 UTF-8 bytes for long Chinese summaries and keeps 3-request continuity', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ contextWindow: 16_000, maxTurns: 10 }),
    });
    const board = boardFor(root);
    const capturedUserTexts: string[] = [];
    const longChineseSummary = `核心进度总结：已完成模块拆解与边界核查。${'中文摘要详情记录🚀'.repeat(280)}`;
    expect(Buffer.byteLength(longChineseSummary, 'utf8')).toBeGreaterThan(6_000);

    let mainCalls = 0;
    let summaryCalls = 0;
    const streamFn: StreamFn = (model, context, options) => {
      const joined = context.messages
        .map((m) => typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((c) => ('text' in c ? c.text : '')).join('')
            : '')
        .join('\n');
      if (joined.includes('Conversation segment to compact:')) {
        summaryCalls += 1;
        return streamText(longChineseSummary, { input: 300, output: 200, totalTokens: 500 })(model, context, options);
      }
      mainCalls += 1;
      capturedUserTexts.push(joined);
      if (mainCalls === 1) {
        return streamText(`First long answer ${'payload '.repeat(250)}`, {
          input: 14_500, output: 500, totalTokens: 15_000,
        })(model, context, options);
      }
      if (mainCalls === 2) {
        return streamText('Second reply after compaction.', {
          input: 1_200, output: 100, totalTokens: 1_300,
        })(model, context, options);
      }
      return streamText('Third reply cleanly continued.', {
        input: 1_500, output: 100, totalTokens: 1_600,
      })(model, context, options);
    };

    const runtime = runtimeFor(streamFn);
    const member = await runtime.spawn(board, spawnArgs({
      name: 'r15-cjk',
      initialMessage: `ORIGINAL_HISTORY_SENTINEL ${'alpha-beta '.repeat(400)}`,
      streamFn,
    }));
    await waitForIdle(runtime, board, member.member_id);

    await runtime.message(board, { memberId: member.member_id, message: 'SECOND_INSTRUCTION_KEEP' });
    await waitForIdle(runtime, board, member.member_id);

    await runtime.message(board, { memberId: member.member_id, message: 'THIRD_INSTRUCTION_KEEP' });
    const settled = await waitForIdle(runtime, board, member.member_id);
    expect(settled.compaction_count).toBe(1);
    expect(summaryCalls).toBe(1);
    expect(mainCalls).toBe(3);

    expect(capturedUserTexts[0]).toContain('ORIGINAL_HISTORY_SENTINEL');
    expect(capturedUserTexts[1]).not.toContain('ORIGINAL_HISTORY_SENTINEL');
    expect(capturedUserTexts[1]).toContain('[Context Compacted');
    expect(capturedUserTexts[1]).toContain('SECOND_INSTRUCTION_KEEP');
    expect(capturedUserTexts[2]).not.toContain('ORIGINAL_HISTORY_SENTINEL');
    expect(capturedUserTexts[2]).toContain('THIRD_INSTRUCTION_KEEP');
    expect((capturedUserTexts[2]!.match(/\[Context Compacted/gu) ?? []).length).toBe(1);

    await runtime.close();
    const externalDir = join(root, '.agent-team', 'default', 'external');
    const runFiles = readdirSync(externalDir).filter((f) => f.endsWith('.jsonl'));
    expect(runFiles.length).toBeGreaterThan(0);
    const rawLines = readFileSync(join(externalDir, runFiles[0]!), 'utf8').split('\n').filter(Boolean);
    for (const line of rawLines) {
      expect(Buffer.byteLength(`${line}\n`, 'utf8')).toBeLessThanOrEqual(4096);
    }
    const parsedEvents = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const compactionEvent = parsedEvents.find((e) => e.event === 'compaction');
    expect(compactionEvent).toBeDefined();
    expect(compactionEvent?.tokens_before).toBeGreaterThanOrEqual(15_000);
    expect(Number(compactionEvent?.tokens_after)).toBeLessThan(Number(compactionEvent?.tokens_before));
    expect(typeof compactionEvent?.summarized_count).toBe('number');
    expect(compactionEvent?.summary_truncated).toBe(true);
    expect(typeof compactionEvent?.summary).toBe('string');
    expect(String(compactionEvent?.summary)).toContain('核心进度总结');
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(String(compactionEvent?.summary))).toBe(false);
    expect(parsedEvents.some((e) => e.event === 'truncated')).toBe(false);
  }, 25_000);
});

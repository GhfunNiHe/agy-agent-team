/** Provider accounting and budget decisions, independent of agent lifecycle and I/O. */
import type { Usage } from "@earendil-works/pi-ai";

/** Credential-free usage totals reported by status(). */
export interface UsageSnapshot {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  cost: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total: number;
  };
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costInput: number;
  costOutput: number;
  costRead: number;
  costWrite: number;
  costTotal: number;
}

export const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function emptyUsageTotals(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costInput: 0,
    costOutput: 0,
    costRead: 0,
    costWrite: 0,
    costTotal: 0,
  };
}

export function nonNegativeFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function addUsage(totals: UsageTotals, usage: Usage | undefined): void {
  if (usage === undefined || usage === null) return;
  const input = nonNegativeFiniteNumber(usage.input);
  const output = nonNegativeFiniteNumber(usage.output);
  const cacheRead = usage.cacheRead === undefined ? 0 : nonNegativeFiniteNumber(usage.cacheRead);
  const cacheWrite = usage.cacheWrite === undefined ? 0 : nonNegativeFiniteNumber(usage.cacheWrite);
  const totalTokens = nonNegativeFiniteNumber(usage.totalTokens);
  if (input !== null) totals.input += input;
  if (output !== null) totals.output += output;
  if (cacheRead !== null) totals.cacheRead += cacheRead;
  if (cacheWrite !== null) totals.cacheWrite += cacheWrite;
  if (totalTokens !== null) totals.totalTokens += totalTokens;
  const cost = usage.cost;
  if (cost === undefined || cost === null) return;
  const costTotal = nonNegativeFiniteNumber(cost.total);
  const costInput = cost.input === undefined ? 0 : nonNegativeFiniteNumber(cost.input);
  const costOutput = cost.output === undefined ? 0 : nonNegativeFiniteNumber(cost.output);
  const costRead = cost.cacheRead === undefined ? 0 : nonNegativeFiniteNumber(cost.cacheRead);
  const costWrite = cost.cacheWrite === undefined ? 0 : nonNegativeFiniteNumber(cost.cacheWrite);
  if (costTotal === null || costInput === null || costOutput === null || costRead === null || costWrite === null) {
    return;
  }
  totals.costInput += costInput;
  totals.costOutput += costOutput;
  totals.costRead += costRead;
  totals.costWrite += costWrite;
  totals.costTotal += costTotal;
}

export function usageSnapshot(totals: UsageTotals): UsageSnapshot {
  return {
    input: totals.input,
    output: totals.output,
    cache_read: totals.cacheRead,
    cache_write: totals.cacheWrite,
    total_tokens: totals.totalTokens,
    cost: {
      input: totals.costInput,
      output: totals.costOutput,
      cache_read: totals.costRead,
      cache_write: totals.costWrite,
      total: totals.costTotal,
    },
  };
}

/** The precise dimension that exhausted a prompt window. */
export type BudgetDimension = "turns" | "tokens" | "cost";

/** Stable reason string written to blockReason and run-file events. */
export const BUDGET_LIMIT_REASON = "budget_limit_reached";
export const COMPACTION_FAILED_REASON = "compaction_failed";

/** One dimension of the per-prompt budget, with its live usage. */
export interface BudgetDimensionStatus {
  dimension: BudgetDimension;
  used: number;
  limit: number;
  exhausted: boolean;
  /** Extra explanation, for example why a USD ceiling cannot be measured. */
  detail?: string;
}

/**
 * Per-model request accounting for one prompt window. `priced` is false as soon as
 * any request for the model reported tokens without a measurable cost, which is
 * the normal outcome for an endpoint whose pricing is unknown.
 */
export interface ModelUsageBucket {
  modelAlias: string;
  protocol: string;
  requests: number;
  usage: UsageTotals;
  priced: boolean;
}

/** Stable map key for one protocol/alias pair (NUL cannot appear in either). */
export function modelUsageKey(protocol: string, modelAlias: string): string {
  return `${protocol}\u0000${modelAlias}`;
}

/** Record fields the budget helpers read; kept structural so tests can pass literals. */
export interface BudgetRecord {
  turnsThisPrompt: number;
  promptTurnLimit: number;
  promptUsage: UsageTotals;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  /** Set when the current model reported no usable price and models.json has no pricing. */
  costUnmeasurable?: boolean;
}

/** True when the per-prompt turn budget is spent. */
export function budgetExceededByTurns(record: { turnsThisPrompt: number; promptTurnLimit: number }): boolean {
  return record.turnsThisPrompt >= record.promptTurnLimit;
}

/**
 * Token and cost ceilings for ONE prompt window. A continuation extends the same
 * window, so it must never start with a fresh allowance: only a new prompt
 * (startRun) or a spawn opens a new window.
 */
export function budgetExceededByUsage(record: {
  promptUsage: UsageTotals;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  costUnmeasurable?: boolean;
}): boolean {
  if (record.maxTotalTokens !== undefined && record.promptUsage.totalTokens >= record.maxTotalTokens) return true;
  if (record.maxCostUsd === undefined) return false;
  if (record.costUnmeasurable === true) return true;
  return record.promptUsage.costTotal >= record.maxCostUsd;
}

/**
 * Reports every exhausted dimension of the current prompt window. A USD ceiling
 * that can never be verified (no per-model pricing, no reported cost) is itself
 * exhausted: the runtime must stop instead of spending unbounded money.
 */
export function budgetStatus(record: {
  turnsThisPrompt: number;
  promptTurnLimit: number;
  promptUsage: UsageTotals;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  costUnmeasurable?: boolean;
}): BudgetDimensionStatus[] {
  return budgetBreakdown(record).dimensions.filter((status) => status.exhausted);
}

/** Every configured dimension of the current prompt window, exhausted or not. */
export interface BudgetBreakdown {
  turns: BudgetDimensionStatus;
  tokens?: BudgetDimensionStatus;
  cost?: BudgetDimensionStatus;
  dimensions: BudgetDimensionStatus[];
  exhausted: BudgetDimension[];
  exceeded: boolean;
}

export function budgetBreakdown(record: {
  turnsThisPrompt: number;
  promptTurnLimit: number;
  promptUsage: UsageTotals;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  costUnmeasurable?: boolean;
}): BudgetBreakdown {
  const turns: BudgetDimensionStatus = {
    dimension: "turns",
    used: record.turnsThisPrompt,
    limit: record.promptTurnLimit,
    exhausted: record.turnsThisPrompt >= record.promptTurnLimit,
  };
  const dimensions: BudgetDimensionStatus[] = [turns];
  let tokens: BudgetDimensionStatus | undefined;
  if (record.maxTotalTokens !== undefined) {
    tokens = {
      dimension: "tokens",
      used: record.promptUsage.totalTokens,
      limit: record.maxTotalTokens,
      exhausted: record.promptUsage.totalTokens >= record.maxTotalTokens,
    };
    dimensions.push(tokens);
  }
  let cost: BudgetDimensionStatus | undefined;
  if (record.maxCostUsd !== undefined) {
    cost = {
      dimension: "cost",
      used: record.promptUsage.costTotal,
      limit: record.maxCostUsd,
      exhausted: false,
    };
    if (record.costUnmeasurable === true) {
      cost.exhausted = true;
      cost.detail = "the provider reported no cost and models.json has no pricing for this model";
    } else if (record.promptUsage.costTotal >= record.maxCostUsd) {
      cost.exhausted = true;
    }
    dimensions.push(cost);
  }
  const exhausted = dimensions.filter((status) => status.exhausted).map((status) => status.dimension);
  return {
    turns,
    ...(tokens === undefined ? {} : { tokens }),
    ...(cost === undefined ? {} : { cost }),
    dimensions,
    exhausted,
    exceeded: exhausted.length > 0,
  };
}

/**
 * Grants extra budget to the CURRENT prompt window. The grant is added to the
 * existing ceiling; without an existing ceiling the already spent amount becomes
 * the base, so a grant can never shrink the window retroactively. Callers validate
 * the grant value first (positive, finite, integer tokens).
 */
export function raisePromptBudget(
  record: { maxTotalTokens?: number; maxCostUsd?: number; promptUsage: UsageTotals },
  grant: { tokens?: number; costUsd?: number },
): void {
  if (grant.tokens !== undefined) {
    if (!Number.isSafeInteger(grant.tokens) || grant.tokens <= 0) throw new RangeError("tokens grant must be a positive integer");
    // Base the new ceiling on whichever is larger: the old ceiling or what was
    // actually spent. A window that overshot its limit still receives the full grant.
    const base = Math.max(record.maxTotalTokens ?? 0, record.promptUsage.totalTokens);
    record.maxTotalTokens = base + grant.tokens;
  }
  if (grant.costUsd !== undefined) {
    if (typeof grant.costUsd !== "number" || !Number.isFinite(grant.costUsd) || grant.costUsd <= 0) {
      throw new RangeError("costUsd grant must be a positive finite number");
    }
    const base = Math.max(record.maxCostUsd ?? 0, record.promptUsage.costTotal);
    record.maxCostUsd = base + grant.costUsd;
  }
}

/** Formats a USD amount without exponent notation and without noisy trailing zeros. */
function usd(value: number): string {
  const text = value.toFixed(4).replace(/\.?0+$/u, "");
  return text === "" ? "0" : text;
}

/**
 * One actionable sentence for an exhausted dimension, shared by status surfaces and
 * the continuation gate. Callers prepend their member id / reason prefix.
 */
export function budgetBlockerHint(status: BudgetDimensionStatus): string {
  if (status.dimension === "turns") {
    return `turn budget exhausted (${status.used}/${status.limit} turns in this prompt); continue_turns raises it for a paused member`;
  }
  if (status.dimension === "tokens") {
    return `token budget exhausted (${status.used}/${status.limit} tokens in this prompt); authorize continue_tokens to extend this window`;
  }
  if (status.detail !== undefined) {
    return `USD budget cannot be verified: ${status.detail}. The request stream is suspended because an unmeasurable cost ceiling must never run unbounded; add USD pricing for this model in models.json, use a provider that reports billed cost, or clear max_cost_usd`;
  }
  return `USD budget exhausted ($${usd(status.used)}/$${usd(status.limit)} in this prompt); authorize continue_cost_usd to extend this window`;
}

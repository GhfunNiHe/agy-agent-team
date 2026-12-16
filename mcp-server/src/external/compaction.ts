/**
 * Inter-Turn Automatic Context Compaction for External Teammates (v0.5.0 M1).
 *
 * Reference: earendil-works/pi compaction.md & Issue #6879.
 * - Effective window cap: `min(contextWindow, compactionEffectiveWindowCap)` (default 400,000).
 * - Trigger threshold: `min(effectiveWindow * ratio, effectiveWindow - reserveTokens)`
 *   (default `min(effectiveWindow * 0.80, effectiveWindow - 16_384)`).
 *   Never subtracts `maxTokens` so high-output models do not prematurely compact.
 * - Keeps the most recent `compactionKeepRecentTokens` (default 20,000) verbatim
 *   without splitting toolCall / toolResult pairs.
 * - Runs a pure tool-less, non-reasoning summarization call via `pi-ai` streamFn.
 * - Returns an immutable `CompactionEntry` for append-only JSONL auditing.
 */
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { normalizeContext, type Api, type AssistantMessage, type Context, type Message, type Model, type Usage } from "@earendil-works/pi-ai";
import type { RuntimePolicy } from "../runtime-policy.js";
import type { Redactor } from "./config.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const COMPACTION_SYSTEM_PROMPT = [
  "You are a precise context compactor for an autonomous coding teammate.",
  "Summarize the conversation history below into a compact, factual handoff so work can continue seamlessly without re-reading everything.",
  "Output ONLY the structured summary using these exact headings:",
  "## 目标",
  "## 约束",
  "## 当前进展",
  "## 关键决策",
  "## 下一步",
  "## 累计修改文件清单",
  "Be concise, preserve exact file paths, symbol names, error messages, and verification results. Never invent facts.",
].join("\n");

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[_ ]length[_ ]exceeded/iu,
  /maximum context length/iu,
  /context window/iu,
  /prompt is too long/iu,
  /input is too long/iu,
  /too many tokens/iu,
  /exceeds? (?:the )?(?:model'?s? )?(?:max(?:imum)? )?(?:context|token) (?:length|limit|window)/iu,
  /request too large/iu,
  /tokens? exceeds? (?:the )?limit/iu,
];

const MAX_SERIALIZED_ITEM_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 16_000;

export type CompactionPolicySlice = Pick<
  RuntimePolicy,
  | "compactionEffectiveWindowCap"
  | "compactionThresholdRatio"
  | "compactionReserveTokens"
  | "compactionKeepRecentTokens"
>;

export interface CompactionEntry {
  readonly type: "compaction";
  readonly ts: string;
  readonly tokens_before: number;
  readonly tokens_after: number;
  readonly first_kept_index: number;
  readonly summarized_count: number;
  readonly summary: string;
  readonly modified_files?: readonly string[];
}

export interface CompactConversationOptions {
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  readonly apiKey?: string;
  readonly policy: CompactionPolicySlice;
  readonly redact: Redactor;
  /** Real model context window; used to cap keep-recent so a compacted view always saves room. */
  readonly contextWindow?: number;
  readonly previousSummary?: string;
  /** Set for a real provider overflow, where even a small saving may matter. */
  readonly overflow?: boolean;
  /** Settle billed usage before validating the summary, including error/empty replies. */
  readonly onUsage?: (usage: Usage | undefined) => void;
  readonly modifiedFiles?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface CompactConversationResult {
  readonly messages: AgentMessage[];
  readonly entry: CompactionEntry;
  /** Real usage of the summarization request; callers must account for it as a paid request. */
  readonly usage?: Usage;
}

/**
 * Computes the compaction trigger threshold from the model's context window.
 * Deliberately never subtracts `maxTokens` to avoid premature compaction.
 */
export function computeCompactionThreshold(
  contextWindow: number,
  policy: Pick<CompactionPolicySlice, "compactionEffectiveWindowCap" | "compactionThresholdRatio" | "compactionReserveTokens">,
): { effectiveWindow: number; threshold: number } {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 128_000;
  const effectiveWindow = Math.min(safeWindow, policy.compactionEffectiveWindowCap);
  const ratioBound = Math.floor(effectiveWindow * policy.compactionThresholdRatio);
  // A reserve inherited from a larger model must never consume a small window: keep at
  // least half of the effective window usable for real turns, otherwise the threshold
  // collapses to 1 and every short message triggers a paid summarization request.
  const reserve = Math.min(policy.compactionReserveTokens, Math.max(1, Math.floor(effectiveWindow / 2) - 1));
  const reserveBound = Math.max(1, effectiveWindow - reserve);
  const threshold = Math.max(1, Math.min(ratioBound, reserveBound));
  return { effectiveWindow, threshold };
}

/**
 * Caps the keep-recent budget to half of the effective window. An inherited 20K
 * default must not exceed an 8K/16K window, where it would summarize almost the
 * whole transcript on the first trigger and defeat the purpose of retaining context.
 */
export function effectiveKeepRecentTokens(
  contextWindow: number | undefined,
  policy: CompactionPolicySlice,
): number {
  const window = contextWindow === undefined ? 128_000 : contextWindow;
  const { effectiveWindow } = computeCompactionThreshold(window, policy);
  return Math.min(policy.compactionKeepRecentTokens, Math.max(1_024, Math.floor(effectiveWindow / 2)));
}

/** True when a provider error message indicates context window overflow. */
export function isContextOverflowError(errorMessage: string | undefined): boolean {
  if (typeof errorMessage !== "string" || errorMessage.length === 0) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

function messageTextLength(message: AgentMessage): number {
  const record = message as unknown as Record<string, unknown>;
  const content = record.content;
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (part === null || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      if (typeof item.text === "string") total += item.text.length;
      else if (typeof item.thinking === "string") total += item.thinking.length;
      else if (item.type === "toolCall") {
        total += typeof item.name === "string" ? item.name.length : 16;
        try {
          total += JSON.stringify(item.arguments ?? {}).length;
        } catch {
          total += 64;
        }
      } else {
        total += 256;
      }
    }
    return total;
  }
  return 64;
}

/**
 * Drops the provider usage of one message a compaction keeps verbatim.
 *
 * That usage was billed for a request whose input still contained the whole prefix
 * the new summary replaces, so keeping it makes the compacted transcript re-anchor
 * on the summarized history: `tokens_after` would repeat `tokens_before` and the
 * next turn would immediately spend another summary. Every other field is kept, so
 * the provider payload and the stored transcript are unchanged.
 */
function dropStaleUsage(message: AgentMessage): AgentMessage {
  const record = message as unknown as Record<string, unknown>;
  if (record.role !== "assistant" || !("usage" in record)) return message;
  const clone: Record<string, unknown> = { ...record };
  delete clone.usage;
  return clone as unknown as AgentMessage;
}

/** Deterministic token estimate for a single message (char/4 + overhead). */
export function estimateMessageTokens(message: AgentMessage): number {
  return Math.max(16, Math.ceil(messageTextLength(message) / 4) + 12);
}

/**
 * Estimates total transcript tokens, anchoring on the latest assistant message's
 * real provider usage when available and adding char/4 estimates for newer messages.
 */
export function estimateTranscriptTokens(messages: readonly AgentMessage[]): number {
  let anchorIndex = -1;
  let anchorTokens = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as unknown as Record<string, unknown>;
    if (msg.role === "assistant" && msg.usage && typeof msg.usage === "object") {
      const usage = msg.usage as Record<string, unknown>;
      const input = typeof usage.input === "number" ? usage.input : 0;
      const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
      const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
      const output = typeof usage.output === "number" ? usage.output : 0;
      const total = input + cacheRead + cacheWrite + output;
      if (total > 0) {
        anchorIndex = i;
        anchorTokens = total;
        break;
      }
    }
  }
  let trailing = 0;
  for (let i = anchorIndex + 1; i < messages.length; i += 1) {
    trailing += estimateMessageTokens(messages[i]!);
  }
  return anchorTokens + trailing;
}

function isToolResultMessage(message: AgentMessage): boolean {
  const role = (message as unknown as Record<string, unknown>).role;
  return role === "toolResult";
}

function isSystemMessage(message: AgentMessage): boolean {
  const role = (message as unknown as Record<string, unknown>).role;
  return role === "system";
}

/**
 * Finds `firstKeptIndex` so that `messages.slice(firstKeptIndex)` retains at least
 * `keepRecentTokens` (or at least the latest turn) without splitting a `toolResult`
 * from its triggering `assistant` tool-call message. Returns `-1` if nothing can be
 * safely compacted.
 */
export function selectCompactionSplit(
  messages: readonly AgentMessage[],
  keepRecentTokens: number,
): number {
  let start = 0;
  while (start < messages.length && isSystemMessage(messages[start]!)) start += 1;
  if (messages.length - start <= 2) return -1;

  let keptTokens = 0;
  let splitIndex = messages.length;
  for (let i = messages.length - 1; i >= start; i -= 1) {
    keptTokens += estimateMessageTokens(messages[i]!);
    splitIndex = i;
    if (keptTokens >= keepRecentTokens && i > start) {
      break;
    }
  }

  // Never leave a dangling toolResult at the start of the kept suffix: walk back
  // until splitIndex points at a non-toolResult message (e.g. the assistant/user turn).
  while (splitIndex > start && isToolResultMessage(messages[splitIndex]!)) {
    splitIndex -= 1;
  }

  // If walking back reached start, we cannot compact anything cleanly; try advancing
  // forward to keep at least the final non-toolResult turn if possible.
  if (splitIndex <= start) {
    let fallback = messages.length - 1;
    while (fallback > start && isToolResultMessage(messages[fallback]!)) fallback -= 1;
    if (fallback <= start) return -1;
    splitIndex = fallback;
  }

  return splitIndex > start ? splitIndex : -1;
}

function serializeForSummary(messages: readonly AgentMessage[], redact: Redactor): string {
  const lines: string[] = [];
  for (const message of messages) {
    const record = message as unknown as Record<string, unknown>;
    const role = typeof record.role === "string" ? record.role : "unknown";
    const content = record.content;
    let body = "";
    if (typeof content === "string") {
      body = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (part === null || typeof part !== "object") continue;
        const item = part as Record<string, unknown>;
        if (item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        } else if (item.type === "toolCall") {
          const name = typeof item.name === "string" ? item.name : "tool";
          let argsText = "";
          try {
            argsText = JSON.stringify(item.arguments ?? {});
          } catch {
            argsText = "{}";
          }
          parts.push(`[toolCall ${name}(${sliceSurrogateSafe(argsText, 0, 400)})]`);
        }
      }
      body = parts.join("\n");
    }
    const safe = redact(body).trim();
    if (safe.length === 0) continue;
    const bounded = safe.length > MAX_SERIALIZED_ITEM_CHARS
      ? `${sliceSurrogateSafe(safe, 0, MAX_SERIALIZED_ITEM_CHARS)}…`
      : safe;
    const toolName = role === "toolResult" && typeof record.toolName === "string" ? `(${record.toolName})` : "";
    lines.push(`[${role}${toolName}]: ${bounded}`);
  }
  return lines.join("\n\n");
}

function extractAssistantText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.trim().length > 0) {
      parts.push(block.text.trim());
    }
  }
  return parts.join("\n\n").trim();
}

/**
 * Summarizes the older prefix of `messages` with a tool-less, non-reasoning LLM call
 * and returns the compacted message array plus an immutable `CompactionEntry`.
 */
export async function compactConversation(
  options: CompactConversationOptions,
): Promise<CompactConversationResult | null> {
  const { messages, model, streamFn, apiKey, policy, redact, signal } = options;
  const tokensBefore = estimateTranscriptTokens(messages);

  let leadingSystemCount = 0;
  while (leadingSystemCount < messages.length && isSystemMessage(messages[leadingSystemCount]!)) {
    leadingSystemCount += 1;
  }

  const keepRecentTokens = effectiveKeepRecentTokens(options.contextWindow, policy);
  const splitIndex = selectCompactionSplit(messages, keepRecentTokens);
  if (splitIndex < 0) return null;

  const toSummarize = messages.slice(leadingSystemCount, splitIndex);
  if (toSummarize.length === 0) return null;
  // A previous provider usage anchor may be large even when the only removable
  // prefix is a one-line prompt. Do not pay to turn it into a longer summary.
  const prefixTokens = toSummarize.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  if (!options.overflow && prefixTokens < 128) return null;

  // The committed transcript already contains the previous summary. Include the
  // full version exactly once (the per-item serializer would truncate it).
  const prior = options.previousSummary?.trim();
  const firstContent = toSummarize[0]?.content;
  const containsPrior = prior && Array.isArray(firstContent) && firstContent.some(part =>
    part.type === "text" && part.text.startsWith("[Context Compacted — earlier ") && part.text.endsWith(prior));
  const serialized = serializeForSummary(containsPrior ? toSummarize.slice(1) : toSummarize, redact);
  if (!options.overflow && containsPrior && !serialized.trim()) return null;
  const promptParts: string[] = [];
  if (options.previousSummary && options.previousSummary.trim().length > 0) {
    promptParts.push("Existing earlier summary to update:\n" + redact(options.previousSummary.trim()));
  }
  if (options.modifiedFiles && options.modifiedFiles.length > 0) {
    promptParts.push("Known modified files so far:\n- " + options.modifiedFiles.join("\n- "));
  }
  promptParts.push("Conversation segment to compact:\n" + serialized);

  const userMessage: Message = {
    role: "user",
    content: [{ type: "text", text: promptParts.join("\n\n") }],
    timestamp: Date.now(),
  };

  const compactionContext: Context = {
    systemPrompt: COMPACTION_SYSTEM_PROMPT,
    messages: [userMessage],
  };

  const stream = await Promise.resolve(
    streamFn(model, normalizeContext(compactionContext), {
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }),
  );

  let finalMessage: AssistantMessage | undefined;
  for await (const event of stream) {
    if (event.type === "done") {
      finalMessage = event.message;
    } else if (event.type === "error") {
      options.onUsage?.(event.error.usage);
      throw new Error(event.error.errorMessage || "Compaction stream failed.");
    }
  }

  if (!finalMessage) {
    finalMessage = await stream.result();
  }
  options.onUsage?.(finalMessage.usage);
  if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
    throw new Error(finalMessage.errorMessage || `Compaction ended with ${finalMessage.stopReason}.`);
  }

  const rawSummary = extractAssistantText(finalMessage);
  if (rawSummary.length === 0) {
    throw new Error("Compaction produced an empty summary.");
  }

  const redactedSummary = redact(rawSummary);
  const summaryPoints = Array.from(redactedSummary);
  const summary = summaryPoints.length <= MAX_SUMMARY_CHARS
    ? redactedSummary
    : summaryPoints.slice(0, MAX_SUMMARY_CHARS).join("");
  const summaryMessage: AgentMessage = {
    role: "user",
    content: [
      {
        type: "text",
        text: `[Context Compacted — earlier ${toSummarize.length} messages summarized]\n\n${summary}`,
      },
    ],
    timestamp: Date.now(),
  };

  const keptLeading = messages.slice(0, leadingSystemCount);
  // A message kept verbatim still carries the usage of a request whose input held the
  // whole summarized prefix. Dropping it keeps the compacted transcript measurable by
  // its own content, so `tokens_after` and the next turn's estimate stop re-anchoring
  // on the pre-compaction history.
  const keptRecent = messages.slice(splitIndex).map(dropStaleUsage);
  if (!options.overflow && estimateMessageTokens(summaryMessage) >= prefixTokens) return null;
  const compactedMessages: AgentMessage[] = [...keptLeading, summaryMessage, ...keptRecent];
  const tokensAfter = compactedMessages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

  const entry: CompactionEntry = {
    type: "compaction",
    ts: new Date().toISOString(),
    tokens_before: tokensBefore,
    tokens_after: tokensAfter,
    first_kept_index: splitIndex,
    summarized_count: toSummarize.length,
    summary,
    ...(options.modifiedFiles && options.modifiedFiles.length > 0
      ? { modified_files: [...options.modifiedFiles] }
      : {}),
  };

  return {
    messages: compactedMessages,
    entry,
    ...(finalMessage.usage === undefined ? {} : { usage: finalMessage.usage }),
  };
}

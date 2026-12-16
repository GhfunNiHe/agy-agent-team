/** Pure transcript redaction and assistant reply helpers for the external runtime. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ImageContent,
  JsonObject,
  JsonValue,
  Message,
  TextContent,
  TranscriptContext,
} from "@earendil-works/pi-ai";

import { isRecord } from "../hooks/shared.js";
import { parseReviewVerdict } from "../task-completion.js";
import type { TaskReviewVerdict } from "../types.js";
import { redactValue, type Redactor } from "./config.js";
import { boundedText } from "./runtime-projection.js";

type AssistantBlock = AssistantMessage["content"][number];

function redactTextContent(content: string | TextContent[], redact: Redactor): string | TextContent[] {
  if (typeof content === "string") return redact(content);
  return content.map((block) => ({ ...block, text: redact(block.text) }));
}

function redactBlocks(content: (TextContent | ImageContent)[], redact: Redactor): (TextContent | ImageContent)[] {
  return content.map((block) => (block.type === "text" ? { ...block, text: redact(block.text) } : block));
}

function redactUserContent(
  content: string | (TextContent | ImageContent)[],
  redact: Redactor,
): string | (TextContent | ImageContent)[] {
  if (typeof content === "string") return redact(content);
  return redactBlocks(content, redact);
}

function redactAssistantBlock(block: AssistantBlock, redact: Redactor): AssistantBlock {
  if (block.type === "text") return { ...block, text: redact(block.text) };
  if (block.type === "thinking") return { ...block, thinking: redact(block.thinking) };
  const sanitized = redactValue(block.arguments, redact);
  return { ...block, arguments: isRecord(sanitized) ? (sanitized as JsonObject) : block.arguments };
}

/** Sanitizes one transcript message while keeping its exact shape. */
function redactMessage(message: Message, redact: Redactor): Message {
  switch (message.role) {
    case "system": {
      const content = redactTextContent(message.content, redact);
      const sections = message.sections;
      if (sections === undefined) return { ...message, content };
      const sanitized: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(sections)) {
        sanitized[redact(key)] = value === null ? null : redact(value);
      }
      return { ...message, content, sections: sanitized };
    }
    case "user":
      return { ...message, content: redactUserContent(message.content, redact) };
    case "assistant":
      return {
        ...message,
        content: message.content.map((block) => redactAssistantBlock(block, redact)),
        ...(message.errorMessage === undefined ? {} : { errorMessage: redact(message.errorMessage) }),
      };
    case "toolResult": {
      const details =
        message.details === undefined ? undefined : (redactValue(message.details, redact) as JsonValue);
      return {
        ...message,
        content: redactBlocks(message.content, redact),
        ...(details === undefined ? {} : { details }),
      };
    }
    default:
      return message;
  }
}

/**
 * Sanitizes the whole transcript right before it reaches a provider, including the
 * system message that carries the policy, the role prompt and the tool declarations.
 */
export function redactTranscript(context: TranscriptContext, redact: Redactor, reviewPrompt?: string): TranscriptContext {
  let firstUser = true;
  const messages = context.messages.map((message) => {
    if (firstUser && message.role === "user" && reviewPrompt !== undefined) {
      firstUser = false;
      // Only the exact, internally rendered first user message is field-redacted.
      // Never trust a reviewer ID, a text prefix or a subsequent user message.
      const content = message.content;
      if (typeof content === "string" ? content === reviewPrompt
        : content.length === 1 && content[0]?.type === "text" && content[0].text === reviewPrompt) {
        return message;
      }
    }
    return redactMessage(message, redact);
  });
  return { ...context, messages };
}

export function assistantText(message: AssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.length > 0) parts.push(block.text);
  }
  return parts.join("\n");
}

interface ReviewReply {
  verdict: TaskReviewVerdict;
  reason?: string;
  text: string;
}

/** Redaction must neither turn an invalid reply into a pass nor hide a conflict.
 * Keep only the bounded, redacted evidence, never the raw parser headline. */
export function reviewReply(message: AssistantMessage, redact: Redactor): ReviewReply {
  const raw = assistantText(message);
  const original = parseReviewVerdict(raw);
  const text = redact(raw);
  const safe = raw === text ? original : parseReviewVerdict(text);
  if (original.verdict === "invalid" || original.verdict !== safe.verdict) {
    return { verdict: "invalid", reason: original.reason ?? safe.reason ?? "redacted_verdict", text: boundedText(text, 300) };
  }
  return { verdict: safe.verdict, text };
}

export function countToolCalls(message: AssistantMessage): number {
  let count = 0;
  for (const block of message.content) {
    if (block.type === "toolCall") count += 1;
  }
  return count;
}

export function lastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === "assistant") return message;
  }
  return null;
}

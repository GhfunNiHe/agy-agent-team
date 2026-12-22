import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { conservativeRedact, REDACTED, redactCredentialShapes, type Redactor } from '../external/redaction-shapes.js';
import type { UiI18nDescriptor } from '../ui/display-helpers.js';
import { toolResult } from './shared.js';

export const opaqueViewToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const uiBoundArgs = z.strictObject({ view_token: opaqueViewToken });
export const uiTaskId = z.string().min(1).max(64);
export const configScopeArgs = z.enum(['workspace', 'global']).default('global');
export const uiScopeArgs = uiBoundArgs.extend({ scope: configScopeArgs });

/** The App can receive only text content. A projection can omit data not needed by the text-only view. */
export function uiResult(body: Record<string, unknown>, options: {
  acknowledgement?: Record<string, unknown>;
  textFallback?: Record<string, unknown>;
  token?: string;
} = {}): CallToolResult {
  return {
    ...toolResult(options.acknowledgement ?? options.textFallback ?? body), structuredContent: body,
    ...(options.token === undefined ? {} : { _meta: { view_token: options.token } }),
  };
}

/** Protect human-facing fallback diagnostics even without a matching configured credential. */
export function uiTextRedactor(redact: Redactor): Redactor {
  return value => {
    try {
      return conservativeRedact(redactCredentialShapes(redact(value)));
    } catch {
      return REDACTED;
    }
  };
}

export function uiTextDescriptor(descriptor: UiI18nDescriptor | undefined, redact: Redactor): UiI18nDescriptor | undefined {
  if (descriptor === undefined || descriptor.params === undefined) return descriptor;
  return { key: descriptor.key, params: Object.fromEntries(Object.entries(descriptor.params)
    .map(([key, value]) => [key, typeof value === 'string' ? redact(value) : value])) };
}

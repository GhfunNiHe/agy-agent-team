import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { toolResult } from './shared.js';

export const opaqueViewToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const uiBoundArgs = z.strictObject({ view_token: opaqueViewToken });
export const uiTaskId = z.string().min(1).max(64);
export const configScopeArgs = z.enum(['workspace', 'global']).default('global');
export const uiScopeArgs = uiBoundArgs.extend({ scope: configScopeArgs });

export function uiResult(body: Record<string, unknown>, options: { text?: Record<string, unknown>; token?: string } = {}): CallToolResult {
  return {
    ...toolResult(options.text ?? body), structuredContent: body,
    ...(options.token === undefined ? {} : { _meta: { view_token: options.token } }),
  };
}

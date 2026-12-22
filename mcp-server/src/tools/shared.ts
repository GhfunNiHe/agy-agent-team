import { ToolSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { TeamError } from '../types.js';

export const boardFields = {
  board_id: z.string().describe('Board ID (default: default).').optional(),
  workspace_root: z.string().describe('Approved absolute workspace shared by the team.').optional(),
};
export const externalMemberId = z.string().min(5).max(68).describe('Spawned ext:<name>.');

function describeToolInput(schema: z.ZodObject): Tool['inputSchema'] {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
  return ToolSchema.shape.inputSchema.parse(inputSchema);
}

export function describeTool(name: string, description: string, schema: z.ZodObject, readOnly = false): Tool {
  return {
    name, description, inputSchema: describeToolInput(schema),
    annotations: { readOnlyHint: readOnly },
  };
}

/** Names and annotations are cheap; routing never needs to read the wire schema. */
export function deferTool(
  name: string, description: string, schema: z.ZodObject, readOnly = false, meta?: Tool['_meta'],
): Tool {
  let input: Tool['inputSchema'] | undefined;
  return {
    name, description,
    get inputSchema() { return input ??= describeToolInput(schema); },
    set inputSchema(replacement) { input = replacement; },
    annotations: { readOnlyHint: readOnly },
    ...(meta === undefined ? {} : { _meta: meta }),
  };
}

export { validateExternal } from './validate.js';

interface BoardErrorEnvelope {
  error: { code: string; message: string; details: Record<string, unknown> };
}

export function errorEnvelope(error: unknown): BoardErrorEnvelope {
  if (error instanceof TeamError) {
    return { error: { code: error.code, message: error.message, details: { ...error.details } } };
  }
  return { error: { code: 'TEAM_INTERNAL_ERROR', message: 'The task board operation failed unexpectedly.', details: {} } };
}

export function toolResult(value: unknown, isError = false): CallToolResult {
  return { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(value) }] };
}

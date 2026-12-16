import { ToolSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { TeamError } from '../types.js';

export const boardFields = {
  board_id: z.string().describe('Board ID (default: default).').optional(),
  workspace_root: z.string().describe('Approved absolute workspace shared by the team.').optional(),
};
export const externalMemberId = z.string().min(5).max(68).describe('Spawned ext:<name>.');

export function describeTool(name: string, description: string, schema: z.ZodObject, readOnly = false): Tool {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
  return {
    name, description, inputSchema: ToolSchema.shape.inputSchema.parse(inputSchema),
    annotations: { readOnlyHint: readOnly },
  };
}

export function validateExternal<T>(
  schema: z.ZodType<T>,
  args: unknown,
  hintForIssues?: (issues: readonly z.core.$ZodIssue[]) => string | undefined,
): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    // Issue messages can quote arbitrary user input (e.g. unknown JSON keys).
    const hint = hintForIssues?.(parsed.error.issues);
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid external teammate arguments.', {
      issues: parsed.error.issues.map(({ path, code }) => ({ path: path.map(String), code })),
      ...(hint === undefined ? {} : { hint }),
    });
  }
  return parsed.data;
}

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

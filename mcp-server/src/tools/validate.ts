import type { z } from 'zod/v4';
import { TeamError } from '../types.js';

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

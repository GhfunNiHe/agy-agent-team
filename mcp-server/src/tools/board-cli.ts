import { TeamError } from '../types.js';
import type { registerBoardTools } from './board-tools.js';
import { errorEnvelope } from './shared.js';

/*
 * Sandboxed fallback for native Antigravity subagents that only get
 * run_command: one deterministic, non-interactive task board command. Every
 * operation is positional (no JSON, no generic shell or eval); progress and
 * complete accept repeatable trailing --artifact <path> flags so the fallback
 * still registers the M5 handoff artifacts. stdout carries exactly one compact
 * JSON line and errors use the same envelope as MCP.
 *
 * Any command-line argument selects this mode and is validated immediately, so
 * a typo fails fast with one JSON line instead of silently waiting on stdio.
 * The MCP server starts only when the entry receives no arguments at all.
 */

const BOARD_CLI_LIST_LIMIT = 20;
const BOARD_CLI_USAGE = [
  'node <entry> --board list <workspace_root> <board_id> [cursor]',
  'node <entry> --board get <workspace_root> <board_id> <task_id>',
  'node <entry> --board claim <workspace_root> <board_id> <task_id> <expected_revision> <caller>',
  'node <entry> --board progress <workspace_root> <board_id> <task_id> <expected_revision> <caller> <output> [--artifact <path>]... [--replace-artifacts]',
  'node <entry> --board complete <workspace_root> <board_id> <task_id> <expected_revision> <caller> <output> [--artifact <path>]... [--replace-artifacts]',
].join(' | ');

const BOARD_CLI_ARTIFACT_FLAG = '--artifact';
/**
 * P1-4 (R17): replace the current artifact set instead of merging into it. It is a
 * flag, so the historical six-positional contract of progress/complete is intact.
 */
const BOARD_CLI_REPLACE_ARTIFACTS_FLAG = '--replace-artifacts';

type BoardCommandVerb = 'list' | 'get' | 'claim' | 'progress' | 'complete';

interface BoardCliRequest {
  readonly verb: BoardCommandVerb;
  readonly positionals: readonly string[];
  readonly artifactPaths: readonly string[];
  readonly replaceArtifactPaths: boolean;
}

const BOARD_CLI_ARITY: Readonly<Record<BoardCommandVerb, { readonly min: number; readonly max: number }>> = {
  list: { min: 2, max: 3 },
  get: { min: 3, max: 3 },
  claim: { min: 5, max: 5 },
  progress: { min: 6, max: 6 },
  complete: { min: 6, max: 6 },
};

function isBoardCommandVerb(value: string | undefined): value is BoardCommandVerb {
  return value === 'list' || value === 'get' || value === 'claim' || value === 'progress' || value === 'complete';
}

function positionalArgument(positionals: readonly string[], index: number): string {
  const value = positionals[index];
  if (value === undefined) {
    // Unreachable after the arity check; fail instead of sending "undefined".
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'Missing required --board argument.', { index });
  }
  return value;
}

function arityError(
  verb: BoardCommandVerb,
  arity: { readonly min: number; readonly max: number },
  received: number,
): TeamError {
  const expected = arity.min === arity.max ? `${arity.min}` : `${arity.min} or ${arity.max}`;
  return new TeamError('TEAM_INVALID_ARGUMENT', `--board ${verb} expects ${expected} argument(s).`, {
    command: verb, expected_arguments: expected, received_arguments: received, usage: BOARD_CLI_USAGE,
  });
}

/** Decimal digits only: rejects signs, fractions, hex, exponents and whitespace. */
function integerArgument(raw: string, field: 'cursor' | 'expected_revision', minimum: number): number {
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < minimum) {
    const expected = field === 'cursor' ? 'a non-negative integer' : 'a positive integer';
    throw new TeamError('TEAM_INVALID_ARGUMENT', `${field} must be ${expected}`, { field, value: raw });
  }
  return value;
}

function parseBoardCli(argv: readonly string[]): BoardCliRequest {
  if (argv[0] !== '--board') {
    throw new TeamError('TEAM_INVALID_ARGUMENT', '--board must be the first argument.', { usage: BOARD_CLI_USAGE });
  }
  const verb = argv[1];
  if (!isBoardCommandVerb(verb)) {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown --board command. Expected list, get, claim, progress or complete.', {
      command: verb ?? null, usage: BOARD_CLI_USAGE,
    });
  }
  const arity = BOARD_CLI_ARITY[verb];
  const tokens = argv.slice(2);
  if (verb !== 'progress' && verb !== 'complete') {
    if (tokens.length < arity.min || tokens.length > arity.max) throw arityError(verb, arity, tokens.length);
    return { verb, positionals: tokens, artifactPaths: [], replaceArtifactPaths: false };
  }
  // progress/complete: six fixed positional arguments, then repeatable artifact flags.
  if (tokens.length < arity.min) throw arityError(verb, arity, tokens.length);
  const positionals = tokens.slice(0, arity.min);
  const extras = tokens.slice(arity.min);
  const artifactPaths: string[] = [];
  let replaceArtifactPaths = false;
  for (let index = 0; index < extras.length; index += 1) {
    const option = extras[index]!;
    if (option === BOARD_CLI_REPLACE_ARTIFACTS_FLAG) {
      replaceArtifactPaths = true;
      continue;
    }
    if (option !== BOARD_CLI_ARTIFACT_FLAG) {
      // A bare word keeps the historical arity diagnostic; an unknown flag names itself.
      if (!option.startsWith('--')) throw arityError(verb, arity, tokens.length);
      throw new TeamError('TEAM_INVALID_ARGUMENT', `Unknown --board option ${option}.`, {
        command: verb, option, usage: BOARD_CLI_USAGE,
      });
    }
    const artifactPath = extras[index + 1];
    if (artifactPath === undefined || artifactPath.length === 0 || artifactPath.startsWith('--')) {
      throw new TeamError('TEAM_INVALID_ARGUMENT', '--board --artifact expects a workspace-relative path.', {
        command: verb, option, usage: BOARD_CLI_USAGE,
      });
    }
    artifactPaths.push(artifactPath);
    index += 1;
  }
  return { verb, positionals, artifactPaths, replaceArtifactPaths };
}

type DispatchTaskTool = ReturnType<typeof registerBoardTools>['dispatchTaskTool'];

async function dispatchBoardCommand(request: BoardCliRequest, signal: AbortSignal, dispatchTaskTool: DispatchTaskTool): Promise<unknown> {
  const { verb, positionals, artifactPaths } = request;
  const workspaceRoot = positionalArgument(positionals, 0);
  const boardId = positionalArgument(positionals, 1);
  switch (verb) {
    case 'list': {
      const cursor = positionals[2];
      return dispatchTaskTool('team_task_list', {
        workspace_root: workspaceRoot, board_id: boardId, limit: BOARD_CLI_LIST_LIMIT,
        ...(cursor === undefined ? {} : { cursor: integerArgument(cursor, 'cursor', 0) }),
        // R14: the published CLI JSON keeps the full internal page; only the model
        // facing MCP/bridge surface is throttled.
      }, signal, { modelProjection: false });
    }
    case 'get':
      return dispatchTaskTool('team_task_get', {
        workspace_root: workspaceRoot, board_id: boardId,
        task_id: positionalArgument(positionals, 2),
      }, signal);
    case 'claim':
      return dispatchTaskTool('team_task_update', {
        workspace_root: workspaceRoot, board_id: boardId,
        task_id: positionalArgument(positionals, 2),
        expected_revision: integerArgument(positionalArgument(positionals, 3), 'expected_revision', 1),
        action: 'claim',
        caller: positionalArgument(positionals, 4),
        caller_role: 'member',
      }, signal);
    case 'progress':
    case 'complete':
      return dispatchTaskTool('team_task_update', {
        workspace_root: workspaceRoot, board_id: boardId,
        task_id: positionalArgument(positionals, 2),
        expected_revision: integerArgument(positionalArgument(positionals, 3), 'expected_revision', 1),
        action: verb === 'progress' ? 'edit' : 'complete',
        caller: positionalArgument(positionals, 4),
        caller_role: 'member',
        output: positionalArgument(positionals, 5),
        ...(artifactPaths.length === 0 ? {} : { artifact_paths: [...artifactPaths] }),
        ...(request.replaceArtifactPaths ? { replace_artifact_paths: true } : {}),
      }, signal);
  }
}

function writeStdoutLine(line: string): Promise<void> {
  return new Promise((resolvePromise) => {
    // The callback fires once the line is handed to the OS, so a piped stdout
    // is never truncated by the process exiting right after the write.
    process.stdout.write(`${line}\n`, () => resolvePromise());
  });
}

export async function runBoardCli(
  argv: readonly string[], dispatchTaskTool: DispatchTaskTool, closeBoards: () => Promise<void>,
): Promise<void> {
  let result: unknown;
  let exitCode = 0;
  try {
    const request = parseBoardCli(argv);
    result = await dispatchBoardCommand(request, new AbortController().signal, dispatchTaskTool);
  } catch (error) {
    if (!(error instanceof TeamError)) console.error('Unexpected task board error:', error);
    result = errorEnvelope(error);
    exitCode = 1;
  } finally {
    await closeBoards();
  }
  await writeStdoutLine(JSON.stringify(result));
  process.exitCode = exitCode;
}

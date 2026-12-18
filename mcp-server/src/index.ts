import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { TaskBoard } from './task-board.js';
import { normalizeBoardId, TeamError } from './types.js';
import { PLUGIN_VERSION, UI_RESOURCE_URI } from './ui/contract.js';
import { memberBudgetSummaryOf, memberContinuationEvidenceOf, promptTurnBudgetOf } from './external/member-capabilities.js';
import { ConfiguredJsonError } from './external/provider-diagnostic.js';
import {
  sameStateDir,
  startRuntimeControlServer,
  type RuntimeControlBoardView,
  type RuntimeControlServerHandle,
} from './runtime-control.js';
import { createToolContext } from './tools/context.js';
import { errorEnvelope, toolResult } from './tools/shared.js';
import { LEGACY_APPROVAL_MODE_TOOL, registerBoardTools, taskTools, planTools } from './tools/board-tools.js';
import { registerMemberTools, externalTools, nativeBindTool } from './tools/member-tools.js';
import { registerUiTools, uiTools, htmlResource, readUiResource, providerProbeTools } from './tools/ui-tools.js';
import { runBoardCli } from './tools/board-cli.js';

const SERVER_NAME = 'agent-team-task-board';
const SERVER_VERSION = PLUGIN_VERSION;
const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {}, resources: {} } });
const userArguments = process.argv.slice(2);
const context = createToolContext(server, userArguments.length === 0);
const { dispatchTaskTool, dispatchPlanTool } = registerBoardTools(context);
const { dispatchMemberTool, closeEphemeralBoards } = registerMemberTools(context);
const { dispatchUiTool, handleRuntimeControlTool } = registerUiTools(context);
let runtimeControlServer: RuntimeControlServerHandle | undefined;

/**
 * Answers a capability probe with this process's live view of one board. Only the
 * runtime that actually holds the members can answer; a process without those
 * members returns an empty list, which the caller treats as no match instead of
 * claiming the UI can operate them (P2-10).
 */
async function describeRuntimeBoard(query: {
  workspaceRoot?: string;
  boardId?: string;
  stateDir?: string;
}): Promise<RuntimeControlBoardView | undefined> {
  const active = context.currentRuntime;
  const workspaceRoot = query.workspaceRoot ?? process.env.AGENT_TEAM_WORKSPACE_ROOT;
  if (active === undefined || workspaceRoot === undefined || query.boardId === undefined) return undefined;
  // A different state directory means a different board journal, so this process
  // is not the instance that holds the caller's members.
  const ownRoot = process.env.AGENT_TEAM_WORKSPACE_ROOT ?? workspaceRoot;
  if (query.stateDir !== undefined && !sameStateDir(workspaceRoot, query.stateDir, ownRoot, context.stateDir)) return undefined;
  let board: TaskBoard | undefined;
  try {
    const runtime = await active;
    board = new TaskBoard({
      workspaceRoot,
      boardId: normalizeBoardId(query.boardId),
      stateDir: query.stateDir ?? context.stateDir,
      maxTasks: context.maxTasks,
    });
    const snapshot = await runtime.status(board);
    if (!('members' in snapshot)) return undefined;
    const members = snapshot.members.map((member) => ({
      member_id: member.member_id,
      status: member.status,
      ...(member.model_alias === '' ? {} : { model_alias: member.model_alias }),
      created_at: member.created_at,
      ...memberContinuationEvidenceOf(member),
      ...promptTurnBudgetOf(member),
      ...(member.block_reason === undefined ? {} : { block_reason: member.block_reason }),
      ...(member.continue_turn_increment === undefined ? {} : { continue_turn_increment: member.continue_turn_increment }),
      ...(member.read_only === undefined ? {} : { read_only: member.read_only }),
      budget: memberBudgetSummaryOf(member.budget),
    }));
    return { board_id: board.boardId, workspace_root: board.workspaceRoot, members };
  } catch {
    return undefined;
  } finally {
    if (board !== undefined) await board.close().catch(() => undefined);
  }
}
async function shutdownMcp(): Promise<void> {
  if (context.closing) return;
  context.beginShutdown();
  // A broken provider or child process must not prevent MCP restarts indefinitely.
  const deadline = setTimeout(() => process.exit(1), 10_000).unref();
  try {
    await runtimeControlServer?.close().catch(() => undefined);
    runtimeControlServer = undefined;
    await server.close();
  } finally {
    try {
      const runtime = await context.currentRuntime;
      await runtime?.close();
    } catch {
      process.stderr.write('Could not close external teammates cleanly.\n');
    } finally {
      await closeEphemeralBoards();
      await context.closeBoards();
      clearTimeout(deadline);
    }
  }
}

async function startMcpServer(): Promise<void> {
  const externalToolNames = new Set([...externalTools, nativeBindTool].map(({ name }) => name));
  const planToolNames = new Set(planTools.map(({ name }) => name));
  const uiToolNames = new Set(uiTools.map(({ name }) => name));
  const modelOnly = (tool: Tool): Tool => ({ ...tool, _meta: { ...tool._meta, ui: { visibility: ['model'] } } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...taskTools, ...externalTools, ...planTools, nativeBindTool].map(modelOnly).concat(uiTools),
  }));
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [htmlResource] }));
  server.setRequestHandler(ReadResourceRequestSchema, (request) => {
    if (request.params.uri !== UI_RESOURCE_URI) throw new McpError(ErrorCode.InvalidParams, 'Unknown Agent Team resource.');
    return readUiResource();
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: rawArgs = {} } = request.params;
    const external = externalToolNames.has(name);
    const ui = uiToolNames.has(name);
    const plan = planToolNames.has(name);
    try {
      if (ui) return await dispatchUiTool(name, rawArgs, signal);
      if (plan || name === LEGACY_APPROVAL_MODE_TOOL) return toolResult(await dispatchPlanTool(name, rawArgs, signal));
      return toolResult(external ? await dispatchMemberTool(name, rawArgs, signal) : await dispatchTaskTool(name, rawArgs, signal));
    } catch (error) {
      // Do not emit provider, file-system or runtime errors with sensitive details.
      if (!(error instanceof TeamError)) {
        if (external || ui || plan) {
          process.stderr.write('Unexpected Agent Team request error.\n');
          return toolResult({ error: { code: 'TEAM_INTERNAL_ERROR', message: 'The Agent Team operation failed unexpectedly.', details: {} } }, true);
        }
        process.stderr.write('Unexpected task board error.\n');
      }
      if (ui && error instanceof TeamError) {
        // Settings probes expose only the transport's closed, de-identified diagnostic.
        const safe = providerProbeTools.has(name) && error instanceof ConfiguredJsonError
          ? new ConfiguredJsonError(error.category, error.httpStatus) : new TeamError(error.code, error.message);
        return toolResult(errorEnvelope(safe), true);
      }
      return toolResult(errorEnvelope(error), true);
    }
  });
  const stop = () => {
    void shutdownMcp().catch(() => { process.exitCode = 1; });
  };
  server.onclose = stop;
  process.stdin.once('end', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    runtimeControlServer = await startRuntimeControlServer({
      version: SERVER_VERSION,
      workspaceRoot: process.env.AGENT_TEAM_WORKSPACE_ROOT,
      stateDir: context.stateDir,
      handler: handleRuntimeControlTool,
      describe: describeRuntimeBoard,
    });
  } catch {
    // Control channel is advisory; MCP stdio must still start even if loopback bind fails.
  }
  await server.connect(new StdioServerTransport());
}

// Only the argument-free entry is an MCP stdio server. Any other argument goes
// through the CLI parser, which answers with one JSON line and a nonzero exit
// code instead of hanging on stdio after a typo such as "--baord".
if (userArguments.length > 0) {
  void runBoardCli(userArguments, dispatchTaskTool, context.closeBoards).catch((error: unknown) => {
    console.error('Cannot run the task board command:', error);
    process.exitCode = 1;
  });
} else {
  startMcpServer().catch((error: unknown) => {
    console.error('Cannot start agent-team MCP server:', error);
    process.exitCode = 1;
  });
}

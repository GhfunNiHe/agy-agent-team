import { ExternalRuntime } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiTools } from "../src/tools/ui-tools.js";

/** In-process App dispatch with real view capabilities and isolated board/runtime fixtures. */
export function createMcpAppFixture({ workspaceRoot, stateDir = ".agent-team", env = process.env, home,
  verifyRedactorFor = async () => (text: string) => text,
}: { workspaceRoot: string; stateDir?: string; env?: NodeJS.ProcessEnv; home?: string;
  verifyRedactorFor?: ToolContext["verifyRedactorFor"]; }) {
  const signal = new AbortController().signal;
  const boards = new Map<string, TaskBoard>();
  const tokens = new Map<string, Promise<string>>();
  let runtime: Promise<ExternalRuntime> | undefined;
  const context = {
    server: { getClientCapabilities: () => ({ extensions: { "io.modelcontextprotocol/ui": {} } }) },
    stateDir, providerEnv: env, verifyRedactorFor,
    appWorkspace: (hint: string) => hint === workspaceRoot ? hint : undefined,
    hostRoots: async () => ({ kind: "scoped", roots: [workspaceRoot] }),
    assertActive: (request: AbortSignal) => request.throwIfAborted(),
    boardFor: async ({ board_id = "default" }: { board_id?: string }) => {
      let board = boards.get(board_id);
      if (!board) {
        board = new TaskBoard({ workspaceRoot, boardId: board_id, stateDir });
        boards.set(board_id, board);
      }
      return board;
    },
    externalRuntime: () => runtime ??= Promise.resolve(new ExternalRuntime({ policyText: "Fixture policy", env, ...(home ? { home } : {}) })),
    get currentRuntime() { return runtime; },
  } as unknown as ToolContext;
  const api = registerUiTools(context);
  return {
    async call(boardId: string, name: string, args: Record<string, unknown> = {}) {
      let opening = tokens.get(boardId);
      if (opening === undefined) {
        opening = api.dispatchUiTool("team_ui_open", { workspace_root: workspaceRoot, board_id: boardId }, signal).then((result) => {
          const token = result._meta?.view_token;
          if (typeof token !== "string") throw new Error("The App did not issue a view token.");
          return token;
        });
        tokens.set(boardId, opening);
      }
      const result = await api.dispatchUiTool(name, { ...args, view_token: await opening }, signal);
      return result.structuredContent ?? {};
    },
    async close() {
      try { await (await runtime)?.close(); }
      finally { await Promise.all([...boards.values()].map((board) => board.close())); }
    },
  };
}

/**
 * In-process Streamable HTTP MCP bridge for Codex CLI external teammates.
 *
 * Binds strictly to 127.0.0.1 on an ephemeral OS-assigned port with a per-session
 * 256-bit Bearer token passed only via child env (`bearer_token_env_var`), and
 * exposes the exact member-scoped `AgentTool[]` built by `RuntimeTools` (pinned
 * `caller = ext:<name>`, `caller_role = "member"`, fixed board/workspace, live
 * `onTaskCompleted` review trigger, `verify_cmd` gate, peer messaging, and redaction).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { isJsonObject } from "../state-files.js";
import type { Redactor } from "./config.js";

export const CODEX_MCP_SERVER_NAME = "agent_team";
export const CODEX_MCP_TOKEN_ENV = "AGENT_TEAM_CODEX_MCP_TOKEN";

const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const READ_ONLY_BOARD_TOOLS = new Set(["team_task_get", "team_task_list"]);

export interface CodexMemberMcpBridgeOptions {
  readonly tools: readonly AgentTool[];
  readonly redact: Redactor;
  readonly beforeCall?: (toolName: string) => string | undefined;
  readonly onAfterMutate?: (toolName: string) => void;
}

export interface CodexMemberMcpEndpoint {
  readonly url: string;
  readonly token: string;
}

function constantTimeTokenMatch(header: string | undefined, expectedBearer: string): boolean {
  if (typeof header !== "string") return false;
  const actual = Buffer.from(header, "utf8");
  const expected = Buffer.from(expectedBearer, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const done = (result: { ok: true; value: unknown } | { ok: false; status: number }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        done({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ ok: true, value: text.trim().length === 0 ? null : JSON.parse(text) });
      } catch {
        done({ ok: false, status: 400 });
      }
    });
    req.on("error", () => done({ ok: false, status: 400 }));
  });
}

export class CodexMemberMcpBridge {
  private tools: readonly AgentTool[];
  private readonly redact: Redactor;
  private readonly beforeCall?: (toolName: string) => string | undefined;
  private readonly onAfterMutate?: (toolName: string) => void;
  private readonly token = randomBytes(32).toString("hex");
  private readonly expectedAuth = `Bearer ${this.token}`;
  private readonly inflight = new AbortController();
  private server: Server | null = null;
  private endpoint: CodexMemberMcpEndpoint | null = null;
  private closed = false;
  private callCounter = 0;

  constructor(options: CodexMemberMcpBridgeOptions) {
    this.tools = [...options.tools];
    this.redact = options.redact;
    this.beforeCall = options.beforeCall;
    this.onAfterMutate = options.onAfterMutate;
  }

  updateTools(tools: readonly AgentTool[]): void {
    this.tools = [...tools];
  }

  getEndpoint(): CodexMemberMcpEndpoint | null {
    return this.endpoint;
  }

  async start(): Promise<CodexMemberMcpEndpoint> {
    if (this.closed) throw new Error("Codex member MCP bridge is closed.");
    if (this.endpoint !== null) return this.endpoint;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== "number") {
      server.close();
      throw new Error("Unable to bind loopback port for Codex member MCP bridge.");
    }
    this.server = server;
    this.endpoint = { url: `http://127.0.0.1:${addr.port}${MCP_PATH}`, token: this.token };
    return this.endpoint;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.inflight.abort();
    const srv = this.server;
    this.server = null;
    this.endpoint = null;
    if (srv === null) return;
    await new Promise<void>((resolve) => {
      try {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? "/").split("?", 1)[0];
    if (pathname !== MCP_PATH) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (!constantTimeTokenMatch(req.headers.authorization, this.expectedAuth)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (method !== "POST") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, parsed.status, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const msg = parsed.value;
    if (!isJsonObject(msg)) {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }

    const id = msg.id;
    const rpcMethod = typeof msg.method === "string" ? msg.method : "";
    // JSON-RPC notifications carry no `id` and expect 202 Accepted with no body.
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    const params = isJsonObject(msg.params) ? msg.params : {};
    if (rpcMethod === "initialize") {
      const requestedVersion = typeof params.protocolVersion === "string" && params.protocolVersion.trim().length > 0
        ? params.protocolVersion.trim()
        : DEFAULT_PROTOCOL_VERSION;
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "agent-team-member", version: "1.2.0" },
        },
      });
      return;
    }

    if (rpcMethod === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (rpcMethod === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        },
      });
      return;
    }

    if (rpcMethod === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const tool = this.tools.find((entry) => entry.name === toolName);
      if (!tool) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{
              type: "text",
              text: JSON.stringify({ error: { code: "TEAM_INVALID_ARGUMENT", message: `Unknown team tool: ${this.redact(toolName)}`, details: {} } }),
            }],
          },
        });
        return;
      }

      const blockedReason = this.beforeCall?.(tool.name);
      if (blockedReason !== undefined) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{
              type: "text",
              text: JSON.stringify({ error: { code: "TEAM_CONFLICT", message: this.redact(blockedReason), details: {} } }),
            }],
          },
        });
        return;
      }

      const callId = `codex-mcp-${++this.callCounter}`;
      const args = isJsonObject(params.arguments) ? params.arguments : {};
      try {
        const result = await tool.execute(callId, args, this.inflight.signal);
        if (!READ_ONLY_BOARD_TOOLS.has(tool.name)) {
          this.onAfterMutate?.(tool.name);
        }
        const rawContent = Array.isArray(result?.content) ? result.content : [];
        const content = rawContent.map((block) =>
          isJsonObject(block) && block.type === "text" && typeof block.text === "string"
            ? { type: "text", text: this.redact(block.text) }
            : block,
        );
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content,
            ...(result?.isError === true ? { isError: true } : {}),
          },
        });
      } catch (error) {
        const message = this.redact(error instanceof Error ? error.message : "Team tool execution failed.");
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{
              type: "text",
              text: JSON.stringify({ error: { code: "TEAM_INTERNAL_ERROR", message, details: {} } }),
            }],
          },
        });
      }
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${this.redact(rpcMethod)}` },
    });
  }
}

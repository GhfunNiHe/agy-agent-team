import { t } from "./i18n/index.js";
export { backendMessage, resolveBackendText } from "./snapshot-reader.js";
import { ZH_CN } from "./i18n/locales/zh-CN.js";
import { PostMessageTransport, type App } from "@modelcontextprotocol/ext-apps";
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function normalizeTheme(context: Record<string, unknown>): Record<string, unknown> {
  if (!("theme" in context)) return context;
  const { theme: raw, ...rest } = context;
  const theme = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  return theme === "light" || theme === "dark" ? { ...rest, theme } : rest;
}

/** Normalize only host-context fields before the Apps SDK validates its theme enum. */
export function normalizeHostTheme(message: JSONRPCMessage, initializeId?: RequestId): JSONRPCMessage {
  if ("method" in message && message.method === "ui/notifications/host-context-changed") {
    const context = record(message.params);
    if (context !== undefined) return { ...message, params: normalizeTheme(context) };
  }
  if ("result" in message && message.id === initializeId) {
    const context = record(message.result.hostContext);
    if (context !== undefined) return { ...message, result: { ...message.result, hostContext: normalizeTheme(context) } };
  }
  return message;
}

/** Retain the SDK source-window validation and only adapt its accepted theme spelling. */
export class HostPostMessageTransport implements Transport {
  private readonly transport: PostMessageTransport;
  private initializeId?: RequestId;
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];

  constructor(target: Window, source: Window) {
    this.transport = new PostMessageTransport(target, source);
    this.transport.onmessage = (message, extra) => {
      const init = this.initializeId;
      if (!("method" in message) && "id" in message && message.id === init) this.initializeId = undefined;
      this.onmessage?.(normalizeHostTheme(message, init), extra);
    };
    this.transport.onerror = (error) => this.onerror?.(error);
    this.transport.onclose = () => this.onclose?.();
  }

  start(): Promise<void> { return this.transport.start(); }
  close(): Promise<void> { return this.transport.close(); }
  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if ("method" in message && message.method === "ui/initialize" && "id" in message) this.initializeId = message.id;
    return this.transport.send(message, options);
  }
}

// Kept as a default-locale export; interactive renderers use the live getter.
export const HOST_MESSAGE_UNAVAILABLE = ZH_CN["chrome.sync.messageUnavailable"];
export function hostMessageUnavailable(): string { return t("chrome.sync.messageUnavailable"); }

export function canSendHostMessage(app: Pick<App, "getHostCapabilities">): boolean {
  // MCP Apps negotiates message modalities separately from context updates.
  return Boolean(app?.getHostCapabilities?.()?.message?.text);
}

export async function deliverHostMessage(
  app: Pick<App, "getHostCapabilities" | "sendMessage">, text: string,
): Promise<boolean> {
  if (!canSendHostMessage(app)) return false;
  const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  return result?.isError !== true;
}

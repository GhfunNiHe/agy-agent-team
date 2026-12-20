import { t } from "./i18n/index.js";
import { backendMessage } from "./snapshot-reader.js";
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

/* -------------------------------------------------------------------------- */
/* Sidecar Aux Pane transport (v0.4.0 M2)                                      */
/* -------------------------------------------------------------------------- */

/**
 * The standalone Aux Pane page is served by the loopback Sidecar
 * (`sidecars/team-wake/web-ui.mjs`), so the very same `main.ts` bundle can talk
 * to it without an Apps-SDK handshake. Everything below is additive: the
 * `HostPostMessageTransport` above stays the MCP App iframe path, and
 * `isSidecarWebUi()` is what lets `main.ts` pick one transport with no other
 * branching.
 */

const LOOPBACK_ORIGIN_PATTERN = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/iu;
const STANDALONE_BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const STANDALONE_MEMBER_ID = /^(?:ext:|native:)?[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const FILE_URI_PREFIX = /^file:\/\//iu;
const DRIVE_LETTER_PATH = /^\/[A-Za-z]:[\\/]/u;
const BARE_WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const MAX_STANDALONE_ID_CHARS = 128;
const MAX_WORKSPACE_ROOTS = 10;
const MAX_URI_CHARS = 8 * 1024;
const MAX_HOST_MESSAGE_CHARS = 64 * 1024;
const MAX_EVENT_BUFFER_CHARS = 256 * 1024;

/** One MCP text content block, the only block kind the board view reads. */
export interface SidecarToolContent {
  type: string;
  text?: string;
}

/** MCP-compatible `CallToolResult` subset returned by {@link SidecarHostBridge.callTool}. */
export interface SidecarToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: SidecarToolContent[];
  _meta?: Record<string, unknown>;
}

/** Live event stream selection for {@link SidecarHostBridge.subscribeEvents}. */
export interface SidecarEventParams {
  workspaceRoot?: string;
  boardId?: string;
  conversationId?: string;
}

/** Incremental SSE callbacks; every handler is optional. */
export interface SidecarEventHandlers {
  onSnapshotChanged?: () => void;
  onBoardsChanged?: () => void;
  onNativeActivity?: (data: unknown) => void;
  onHostTheme?: (data: unknown) => void;
  onOpen?: () => void;
  onError?: () => void;
}

/** Host notifications the Aux Pane page forwards from the Antigravity host. */
export interface SidecarHostEventHandlers {
  onWorkspaceChange?: (roots: string[]) => void;
  onThemeChange?: (theme: "light" | "dark", cssVariables?: Record<string, string>) => void;
  onConversationChange?: (conversationId: string) => void;
}

/** A parsed `/member/<boardId>/<memberId>?workspace=...` standalone route. */
export interface StandaloneMemberRoute {
  boardId: string;
  memberId: string;
  workspaceRoot?: string;
}

/** Optional per-call controls. */
export interface SidecarToolCallOptions {
  signal?: AbortSignal;
  timeout?: number;
}

/** The client surface `main.ts` consumes when {@link isSidecarWebUi} is true. */
export interface SidecarHostBridge {
  /**
   * Calls one `team_ui_*` tool through `POST /api/tool`, forwarding the current
   * workspace roots and conversation id, and returns an MCP-compatible result so
   * the board view needs no Sidecar-specific code path.
   */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: SidecarToolCallOptions,
  ): Promise<SidecarToolResult>;
  /** Opens `GET /api/events` and returns an unsubscribe function. */
  subscribeEvents(params: SidecarEventParams, handlers: SidecarEventHandlers): () => void;
  setWorkspaceRoots(roots: readonly string[]): void;
  getWorkspaceRoots(): string[];
  setConversationId(id: string | undefined): void;
  getConversationId(): string | undefined;
  /** Subscribes to `workspace-change`, `theme-change` and `conversation-change`. */
  onHostEvent(handlers: SidecarHostEventHandlers): () => void;
  /** Opens `conversation://`/`file://` links through the host, or no-ops. */
  openDeepLink(uri: string): void;
  /** Sends a prompt to the host when the host exposes an agent bridge. */
  sendHostPrompt(text: string): Promise<boolean>;
  /** Relative standalone member URL served by the Sidecar. */
  memberStandaloneUrl(boardId: string, memberId: string, workspaceRoot?: string): string;
}

// Kept as a default-locale export; interactive renderers use the live getter.
export const HOST_MESSAGE_UNAVAILABLE = ZH_CN["chrome.sync.messageUnavailable"];
export function hostMessageUnavailable(): string { return t("chrome.sync.messageUnavailable"); }

export function canSendHostMessage(app: Pick<App, "getHostCapabilities">, bridge: SidecarHostBridge | null): boolean {
  // MCP Apps negotiates content modalities per connection. Context updates are
  // not messages and must not be used as a fallback. Sidecar has its own bridge.
  return Boolean(bridge || app?.getHostCapabilities?.()?.message?.text);
}

export async function deliverHostMessage(
  app: Pick<App, "getHostCapabilities" | "sendMessage">, bridge: SidecarHostBridge | null, text: string,
): Promise<boolean> {
  if (bridge) return bridge.sendHostPrompt(text);
  if (!canSendHostMessage(app, bridge)) return false;
  const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
  return result?.isError !== true;
}

/** Injectable seams for tests and for a Sidecar on another loopback port. */
export interface SidecarHttpTransportOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  eventSourceFactory?: (url: string) => EventSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function browserWindow(): Window | undefined {
  return typeof window === "undefined" ? undefined : window;
}

/** Host-injected `window.sidecar` bridge, if this build exposes one. */
interface SidecarHostApi {
  getWorkspaceUris?: () => unknown;
  getConversationId?: () => unknown;
  conversationId?: unknown;
  onWorkspaceChange?: (listener: (roots: unknown) => void) => unknown;
  onConversationChange?: (listener: (id: unknown) => void) => unknown;
  getTheme?: () => unknown;
  theme?: unknown;
  onThemeChange?: (listener: (theme: unknown) => void) => unknown;
  on?: (event: string, listener: (payload: unknown) => void) => unknown;
  ui?: {
    getTheme?: () => unknown;
    theme?: unknown;
    onThemeChange?: (listener: (theme: unknown) => void) => unknown;
  };
  openUri?: (uri: string) => unknown;
  agent?: { sendMessage?: (text: string) => unknown };
}

function sidecarHostApi(): SidecarHostApi | undefined {
  const view = browserWindow();
  if (view === undefined) return undefined;
  const value = (view as unknown as { sidecar?: unknown }).sidecar;
  return isRecord(value) ? value as unknown as SidecarHostApi : undefined;
}

/** True only for a page actually served over loopback HTTP by the Sidecar. */
export function isSidecarWebUi(): boolean {
  const view = browserWindow();
  if (view === undefined || view.location === undefined || view.location === null) return false;
  const protocol = typeof view.location.protocol === "string" ? view.location.protocol.toLowerCase() : "";
  if (protocol !== "http:" && protocol !== "https:") return false;
  const hostname = typeof view.location.hostname === "string" ? view.location.hostname.toLowerCase() : "";
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

function readWorkspaceQuery(search: string): string | undefined {
  if (typeof search !== "string" || search.length === 0) return undefined;
  let value: string | null;
  try {
    value = new URLSearchParams(search.startsWith("?") ? search : "?" + search).get("workspace");
  } catch { return undefined; }
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > 4096 ? undefined : trimmed;
}

function readConversationQuery(search: string): string | undefined {
  if (typeof search !== "string" || search.length === 0) return undefined;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search : "?" + search);
    const value = params.get("conversation_id") ?? params.get("conversationId") ?? params.get("conversation");
    if (value === null) return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 || trimmed.length > 128 ? undefined : trimmed;
  } catch { return undefined; }
}

/**
 * Parses `/member/<boardId>/<memberId>?workspace=<encoded>` from a location.
 * Returns `null` on every other route or when either identifier is malformed.
 */
export function parseStandaloneMemberRoute(loc?: Location): StandaloneMemberRoute | null {
  const target = loc ?? browserWindow()?.location;
  if (target === undefined || target === null) return null;
  const pathname = typeof target.pathname === "string" ? target.pathname : "";
  const match = /^\/member\/([^/]+)\/([^/]+)\/?$/u.exec(pathname);
  if (match === null) return null;
  const rawBoard = match[1];
  const rawMember = match[2];
  if (rawBoard === undefined || rawMember === undefined) return null;
  if (rawBoard.length > MAX_STANDALONE_ID_CHARS || rawMember.length > MAX_STANDALONE_ID_CHARS) return null;
  let boardId: string;
  let memberId: string;
  try {
    boardId = decodeURIComponent(rawBoard);
    memberId = decodeURIComponent(rawMember);
  } catch { return null; }
  if (!STANDALONE_BOARD_ID.test(boardId) || !STANDALONE_MEMBER_ID.test(memberId)) return null;
  const workspaceRoot = readWorkspaceQuery(typeof target.search === "string" ? target.search : "");
  return workspaceRoot === undefined ? { boardId, memberId } : { boardId, memberId, workspaceRoot };
}

/** `file://` URI (or an absolute path) to a filesystem path. */
function hostUriToPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URI_CHARS) return undefined;
  if (!FILE_URI_PREFIX.test(text)) {
    // A plain path is forwarded only when it is absolute; URLs and relative
    // strings are not workspace roots.
    const absolute = DRIVE_LETTER_PATH.test(text) || BARE_WINDOWS_DRIVE_PATH.test(text) || text.startsWith("/") || text.startsWith("\\\\");
    return absolute ? text : undefined;
  }
  const rest = text.slice("file://".length);
  const slash = rest.indexOf("/");
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  let remainder = slash < 0 ? "" : rest.slice(slash);
  if (authority.length > 0 && authority.toLowerCase() !== "localhost") remainder = "//" + authority + remainder;
  let decoded: string;
  try { decoded = decodeURIComponent(remainder); } catch { decoded = remainder; }
  if (DRIVE_LETTER_PATH.test(decoded)) decoded = decoded.slice(1);
  return decoded.length === 0 ? undefined : decoded;
}

/** Bounded, de-duplicated roots out of a `workspaceUris`-shaped value. */
function readWorkspaceUris(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const roots: string[] = [];
  for (const item of list.slice(0, MAX_WORKSPACE_ROOTS)) {
    const root = hostUriToPath(item);
    if (root === undefined || roots.includes(root)) continue;
    roots.push(root);
  }
  return roots;
}

/** Host notification payload as a record, accepting an object or JSON text. */
function hostMessageRecord(data: unknown): Record<string, unknown> | undefined {
  if (isRecord(data)) return data;
  if (typeof data !== "string" || data.length === 0 || data.length > MAX_HOST_MESSAGE_CHARS) return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message.slice(0, 400);
  if (typeof error === "string" && error.length > 0) return error.slice(0, 400);
  return t("hostTransport.describeError.copy");
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value === undefined ? null : value);
    return typeof text === "string" ? text : "null";
  } catch { return "null"; }
}

/** An `isError` result shaped exactly like an MCP `CallToolResult`. */
function toolFailure(code: string, message: string, details?: Record<string, unknown>): SidecarToolResult {
  const error: Record<string, unknown> = { code, message };
  if (details !== undefined) error.details = details;
  return {
    isError: true,
    structuredContent: { error },
    content: [{ type: "text", text: safeStringify({ ok: false, error }) }],
  };
}

async function readJsonRecord(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await response.text();
    if (text.length === 0) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function normalizeBaseUrl(value: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) return "";
  if (!LOOPBACK_ORIGIN_PATTERN.test(text)) return "";
  return text.replace(/\/+$/u, "");
}

function defaultBaseUrl(): string {
  const view = browserWindow();
  if (view === undefined || view.location === undefined || view.location === null) return "";
  const origin = typeof view.location.origin === "string" ? view.location.origin : "";
  return LOOPBACK_ORIGIN_PATTERN.test(origin) ? origin : "";
}

function eventSourceFactory(): ((url: string) => EventSource) | undefined {
  const value = (globalThis as unknown as { EventSource?: unknown }).EventSource;
  if (typeof value !== "function") return undefined;
  const Ctor = value as new (url: string) => EventSource;
  return (url: string) => new Ctor(url);
}

/**
 * SSE reader over `fetch`, used only when the environment has no `EventSource`
 * (an embedded webview without it, or the Node test runner). It understands the
 * same `ready` / `snapshot_changed` / `boards_changed` / `native_activity`
 * events and the same `: ping` heartbeat.
 */
function streamEventsWithFetch(
  url: string,
  handlers: SidecarEventHandlers,
  fetchImpl: typeof fetch,
): () => void {
  const controller = new AbortController();
  let closed = false;
  const dispatch = (eventName: string, data: string): void => {
    if (closed) return;
    if (eventName === "ready") handlers.onOpen?.();
    else if (eventName === "snapshot_changed") handlers.onSnapshotChanged?.();
    else if (eventName === "boards_changed") handlers.onBoardsChanged?.();
    else if (eventName === "native_activity") {
      let parsed: unknown = data;
      try { parsed = JSON.parse(data) as unknown; } catch { /* keep the raw text */ }
      handlers.onNativeActivity?.(parsed);
    } else if (eventName === "host_theme") {
      let parsed: unknown = data;
      try { parsed = JSON.parse(data) as unknown; } catch { /* keep the raw text */ }
      handlers.onHostTheme?.(parsed);
    }
  };
  void (async () => {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: "text/event-stream" },
        cache: "no-store",
        signal: controller.signal,
      });
      const body = response.body;
      if (!response.ok || body === null) {
        handlers.onError?.();
        return;
      }
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventName = "message";
      let data: string[] = [];
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done === true) break;
        if (chunk.value === undefined) continue;
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length > MAX_EVENT_BUFFER_CHARS) buffer = buffer.slice(-MAX_EVENT_BUFFER_CHARS);
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline).replace(/\r$/u, "");
          buffer = buffer.slice(newline + 1);
          if (line.length === 0) {
            if (data.length > 0) dispatch(eventName, data.join("\n"));
            eventName = "message";
            data = [];
            continue;
          }
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /u, "");
          if (field === "event") eventName = value;
          else if (field === "data") {
            data.push(value);
            if (data.length > 64) data.shift();
          }
        }
      }
      if (!closed) handlers.onError?.();
    } catch {
      if (!closed) handlers.onError?.();
    }
  })();
  return () => {
    if (closed) return;
    closed = true;
    try { controller.abort(); } catch { /* the stream is already gone */ }
  };
}

/**
 * Creates the Sidecar Aux Pane client: HTTP tool calls, SSE events, host
 * notifications, deep links and the standalone member URL.
 */
export function createSidecarHttpTransport(options: SidecarHttpTransportOptions = {}): SidecarHostBridge {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? defaultBaseUrl());
  const token = baseUrl !== "" && baseUrl === defaultBaseUrl()
    ? browserWindow()?.document?.querySelector<HTMLMetaElement>('meta[name="agent-team-token"]')?.content
    : undefined;
  const endpoint = (path: string): string => (baseUrl.length === 0 ? path : baseUrl + path);
  let workspaceRoots: string[] = [];
  let conversationId: string | undefined;
  const hostThemeListeners = new Set<(theme: "light" | "dark", cssVariables?: Record<string, string>) => void>();
  let activeEventStreams = 0;

  function toHostThemeCssVars(candidate: unknown): Record<string, string> | undefined {
    if (!isRecord(candidate)) return undefined;
    const bg = typeof candidate.background === "string" ? candidate.background.trim() : "";
    if (/^#[0-9a-f]{3,8}$/iu.test(bg)) {
      return { "--color-background-primary": bg };
    }
    return undefined;
  }

  function notifyHostTheme(candidate: unknown): void {
    const theme = parseHostThemeValue(candidate);
    if (theme === undefined) return;
    const cssVars = toHostThemeCssVars(candidate);
    for (const listener of hostThemeListeners) {
      try { listener(theme, cssVars); } catch { /* ignore listener errors */ }
    }
  }

  function normalizeRoots(values: readonly string[]): string[] {
    const roots: string[] = [];
    for (const value of values) {
      if (typeof value !== "string") continue;
      const text = value.trim();
      if (text.length === 0 || roots.includes(text)) continue;
      roots.push(text);
      if (roots.length >= MAX_WORKSPACE_ROOTS) break;
    }
    return roots;
  }

  function probedWorkspaceRoots(): string[] {
    try {
      const api = sidecarHostApi();
      const probe = api?.getWorkspaceUris;
      if (typeof probe !== "function") return [];
      return readWorkspaceUris(probe.call(api));
    } catch { return []; }
  }

  function probedConversationId(): string | undefined {
    try {
      const api = sidecarHostApi();
      const raw = typeof api?.getConversationId === "function"
        ? api.getConversationId.call(api)
        : api?.conversationId;
      return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
    } catch { return undefined; }
  }

  // Seed from the host probe first (authoritative) and then from query params,
  // so a standalone member deep link or host-launched pane resolves immediately.
  const probed = probedWorkspaceRoots();
  if (probed.length > 0) {
    workspaceRoots = probed;
  } else {
    const fromQuery = readWorkspaceQuery(browserWindow()?.location?.search ?? "");
    workspaceRoots = normalizeRoots(fromQuery === undefined ? [] : [fromQuery]);
  }
  conversationId = probedConversationId() ?? readConversationQuery(browserWindow()?.location?.search ?? "");

  function setWorkspaceRoots(roots: readonly string[]): void {
    workspaceRoots = normalizeRoots(Array.isArray(roots) ? roots : []);
  }

  function getWorkspaceRoots(): string[] {
    return [...workspaceRoots];
  }

  function setConversationId(id: string | undefined): void {
    conversationId = typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
  }

  function getConversationId(): string | undefined {
    return conversationId;
  }

  async function callTool(
    name: string,
    args?: Record<string, unknown>,
    callOptions?: SidecarToolCallOptions,
  ): Promise<SidecarToolResult> {
    const toolName = typeof name === "string" ? name.trim() : "";
    if (toolName.length === 0) return toolFailure("TEAM_INVALID_ARGUMENT", t("hostTransport.callTool.toolFailure"));
    const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (fetchImpl === undefined) return toolFailure("TEAM_UNAVAILABLE", t("hostTransport.callTool.toolFailure2"));
    const context: Record<string, unknown> = { workspace_roots: [...workspaceRoots] };
    if (conversationId !== undefined) context.conversation_id = conversationId;
    // One deadline covers the request *and* the body: a Sidecar that accepts the
    // connection but never finishes the JSON answer must not hang the pane.
    const controller = new AbortController();
    const externalSignal = callOptions?.signal;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectDeadline: ((reason: Error) => void) | undefined;
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const abortForDeadline = (): void => {
      try { controller.abort(); } catch { /* the request is already aborted */ }
    };
    const onTimeout = (): void => {
      timedOut = true;
      abortForDeadline();
      rejectDeadline?.(new Error(t("hostTransport.onTimeout.rejectDeadline")));
    };
    const onExternalAbort = (): void => {
      abortForDeadline();
      rejectDeadline?.(new Error(t("hostTransport.onExternalAbort.rejectDeadline")));
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timeoutMs = callOptions?.timeout;
    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(onTimeout, timeoutMs);
    }
    const init: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json",
        ...(token ? { "X-Agent-Team-Token": token } : {}),
      },
      redirect: "error",
      // The document uses no-referrer. Retain a non-opaque Origin on the
      // same-origin POST without exposing a referrer to any other origin.
      referrerPolicy: "same-origin",
      body: JSON.stringify({ name: toolName, arguments: args ?? {}, context }),
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    };
    let payload: Record<string, unknown> | undefined;
    try {
      // A fetch implementation that ignores `signal` still settles through the race.
      payload = await Promise.race([
        fetchImpl(endpoint("/api/tool"), init).then((response) => readJsonRecord(response)),
        deadline,
      ]);
    } catch (error) {
      return toolFailure(
        "TEAM_UNAVAILABLE",
        timedOut ? t("hostTransport.onTimeout.rejectDeadline") : describeError(error),
        timedOut ? { timed_out: true } : undefined,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal !== undefined) externalSignal.removeEventListener("abort", onExternalAbort);
      abortForDeadline();
    }
    if (timedOut) return toolFailure("TEAM_UNAVAILABLE", t("hostTransport.onTimeout.rejectDeadline"), { timed_out: true });
    if (payload === undefined) {
      return toolFailure("TEAM_INTERNAL_ERROR", t("hostTransport.callTool.toolFailure3"));
    }
    if (payload.ok === true) {
      const result = payload.result;
      const structured = isRecord(result) ? result : {};
      return {
        structuredContent: structured,
        content: [{ type: "text", text: safeStringify(result) }],
      };
    }
    const error = isRecord(payload.error) ? payload.error : {};
    const code = typeof error.code === "string" && error.code.length > 0 ? error.code : "TEAM_INTERNAL_ERROR";
    const message = backendMessage(error, t("hostTransport.callTool.message"));
    return toolFailure(code, message, isRecord(error.details) ? error.details : undefined);
  }

  function subscribeEvents(params: SidecarEventParams, handlers: SidecarEventHandlers): () => void {
    const query = new URLSearchParams();
    const workspaceRoot = params.workspaceRoot ?? workspaceRoots[0];
    if (workspaceRoot !== undefined) query.set("workspace", workspaceRoot);
    const boardId = params.boardId ?? parseStandaloneMemberRoute()?.boardId;
    if (boardId !== undefined) query.set("board_id", boardId);
    const conversation = params.conversationId ?? conversationId;
    if (conversation !== undefined) query.set("conversation_id", conversation);
    const suffix = query.toString();
    const url = endpoint("/api/events") + (suffix.length === 0 ? "" : "?" + suffix);
    const factory = options.eventSourceFactory ?? eventSourceFactory();
    if (factory === undefined) {
      const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
      if (fetchImpl === undefined) {
        handlers.onError?.();
        return () => undefined;
      }
      activeEventStreams += 1;
      const stopFetch = streamEventsWithFetch(url, {
        ...handlers,
        onHostTheme: (payload) => { notifyHostTheme(payload); handlers.onHostTheme?.(payload); },
      }, fetchImpl);
      return () => { activeEventStreams = Math.max(0, activeEventStreams - 1); stopFetch(); };
    }
    let stream: EventSource;
    try {
      stream = factory(url);
    } catch {
      handlers.onError?.();
      return () => undefined;
    }
    const listeners: Array<{ type: string; listener: EventListener }> = [];
    let opened = false;
    const open = (): void => {
      if (opened) return;
      opened = true;
      handlers.onOpen?.();
    };
    const add = (type: string, callback: () => void): void => {
      const listener: EventListener = () => { callback(); };
      listeners.push({ type, listener });
      stream.addEventListener(type, listener);
    };
    add("open", open);
    add("ready", open);
    add("snapshot_changed", () => { handlers.onSnapshotChanged?.(); });
    add("boards_changed", () => { handlers.onBoardsChanged?.(); });
    // `native_activity` needs its payload, so it keeps a dedicated listener.
    const nativeListener: EventListener = (event: Event) => {
      const message = event as MessageEvent;
      const data: unknown = (message as { data?: unknown }).data;
      let parsed: unknown = data;
      if (typeof data === "string" && data.length > 0) {
        try { parsed = JSON.parse(data) as unknown; } catch { parsed = data; }
      }
      handlers.onNativeActivity?.(parsed);
    };
    stream.addEventListener("native_activity", nativeListener);
    listeners.push({ type: "native_activity", listener: nativeListener });
    const hostThemeListener: EventListener = (event: Event) => {
      const message = event as MessageEvent;
      const data: unknown = (message as { data?: unknown }).data;
      let parsed: unknown = data;
      if (typeof data === "string" && data.length > 0) {
        try { parsed = JSON.parse(data) as unknown; } catch { parsed = data; }
      }
      notifyHostTheme(parsed);
      handlers.onHostTheme?.(parsed);
    };
    stream.addEventListener("host_theme", hostThemeListener);
    listeners.push({ type: "host_theme", listener: hostThemeListener });
    activeEventStreams += 1;
    const errorListener: EventListener = () => { handlers.onError?.(); };
    stream.addEventListener("error", errorListener);
    listeners.push({ type: "error", listener: errorListener });
    return () => {
      activeEventStreams = Math.max(0, activeEventStreams - 1);
      for (const entry of listeners) stream.removeEventListener(entry.type, entry.listener);
      try { stream.close(); } catch { /* the stream may already be closed */ }
    };
  }

  function parseCssColorLuminance(color: string | undefined): number | undefined {
    if (typeof color !== "string") return undefined;
    const raw = color.trim().toLowerCase();
    if (raw.length === 0) return undefined;
    let red: number | undefined;
    let green: number | undefined;
    let blue: number | undefined;
    let alpha = 1;
    const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/u.exec(raw);
    if (hex !== null) {
      const digits = hex[1] ?? "";
      if (digits.length === 3 || digits.length === 4) {
        red = Number.parseInt(digits[0]! + digits[0]!, 16);
        green = Number.parseInt(digits[1]! + digits[1]!, 16);
        blue = Number.parseInt(digits[2]! + digits[2]!, 16);
        if (digits.length === 4) alpha = Number.parseInt(digits[3]! + digits[3]!, 16) / 255;
      } else if (digits.length === 6 || digits.length === 8) {
        red = Number.parseInt(digits.slice(0, 2), 16);
        green = Number.parseInt(digits.slice(2, 4), 16);
        blue = Number.parseInt(digits.slice(4, 6), 16);
        if (digits.length === 8) alpha = Number.parseInt(digits.slice(6, 8), 16) / 255;
      }
    } else {
      const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/u.exec(raw);
      if (rgb !== null) {
        red = Number(rgb[1]);
        green = Number(rgb[2]);
        blue = Number(rgb[3]);
        if (rgb[4] !== undefined) {
          alpha = rgb[4].endsWith("%") ? Number(rgb[4].slice(0, -1)) / 100 : Number(rgb[4]);
        }
      }
    }
    if (red === undefined || green === undefined || blue === undefined || !Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue) || !Number.isFinite(alpha) || alpha < 0.78) {
      return undefined;
    }
    const linear = (byte: number) => {
      const c = Math.max(0, Math.min(255, byte)) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
  }

  function extractCssVariables(payload: Record<string, unknown>): Record<string, string> | undefined {
    const styles = isRecord(payload.styles) ? payload.styles : undefined;
    const candidate = isRecord(payload.cssVariables) ? payload.cssVariables
      : isRecord(payload.css_variables) ? payload.css_variables
        : isRecord(payload.variables) ? payload.variables
          : isRecord(styles?.variables) ? styles.variables
            : undefined;
    if (candidate === undefined) return undefined;
    const vars: Record<string, string> = {};
    let count = 0;
    for (const [key, value] of Object.entries(candidate)) {
      if (!key.startsWith("--") || typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed.length === 0 || trimmed.length > 256) continue;
      vars[key] = trimmed;
      count += 1;
      if (count >= 128) break;
    }
    return count > 0 ? vars : undefined;
  }

  function inferThemeFromVariables(vars: Record<string, string> | undefined): "light" | "dark" | undefined {
    if (vars === undefined) return undefined;
    for (const key of [
      "--color-background-primary",
      "--vscode-editor-background",
      "--background",
      "--content",
      "--sidebar",
      "--card",
      "--bg",
      "--vscode-sideBar-background",
    ]) {
      const lum = parseCssColorLuminance(vars[key]);
      if (lum !== undefined) return lum < 0.179 ? "dark" : "light";
    }
    return undefined;
  }

  function parseHostThemeValue(value: unknown): "light" | "dark" | undefined {
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "light" || normalized === "vs" || normalized.includes("light")) return "light";
      if (normalized === "dark" || normalized === "hc-black" || normalized.includes("dark")) return "dark";
      return undefined;
    }
    if (isRecord(value)) {
      const named = parseHostThemeValue(
        value.theme ?? value.colorScheme ?? value.color_scheme ?? value.themeKind ?? value.theme_kind ?? value.mode ?? value.appearance,
      );
      if (named !== undefined) return named;
      if (typeof value.isDark === "boolean") return value.isDark ? "dark" : "light";
      if (typeof value.dark === "boolean") return value.dark ? "dark" : "light";
      const fromVars = inferThemeFromVariables(extractCssVariables(value));
      if (fromVars !== undefined) return fromVars;
    }
    return undefined;
  }

  function applyHostMessage(data: unknown, handlers: SidecarHostEventHandlers): void {
    const record = hostMessageRecord(data);
    if (record === undefined) return;
    const rawType = typeof record.type === "string" ? record.type
      : typeof record.kind === "string" ? record.kind
        : typeof record.method === "string" ? record.method : "";
    const type = rawType.trim().toLowerCase().replace(/[_\s]+/gu, "-");
    if (type.length === 0) return;
    const payload = isRecord(record.payload) ? record.payload
      : isRecord(record.params) ? record.params : record;
    if (type === "workspace-change" || type === "workspace-changed") {
      const roots = readWorkspaceUris(payload.workspaceUris ?? payload.workspace_uris
        ?? payload.workspaceUri ?? payload.workspace_uri);
      if (roots.length === 0) return;
      workspaceRoots = roots;
      handlers.onWorkspaceChange?.([...roots]);
      return;
    }
    if (
      type === "theme-change"
      || type === "theme-changed"
      || type === "theme"
      || type === "color-theme-change"
      || type === "color-theme-changed"
      || type === "host-context"
      || type === "host-context-changed"
      || type === "ui/notifications/host-context-changed"
    ) {
      const cssVariables = extractCssVariables(payload);
      const theme = parseHostThemeValue(payload) ?? inferThemeFromVariables(cssVariables);
      if (theme !== undefined) handlers.onThemeChange?.(theme, cssVariables);
      const rawRoots = payload.workspaceUris ?? payload.workspace_uris ?? payload.workspaceUri ?? payload.workspace_uri;
      if (rawRoots !== undefined) {
        const roots = readWorkspaceUris(rawRoots);
        if (roots.length > 0 && roots.join("\u0000") !== workspaceRoots.join("\u0000")) {
          workspaceRoots = roots;
          handlers.onWorkspaceChange?.([...roots]);
        }
      }
      const rawConv = payload.conversationId ?? payload.conversation_id ?? payload.conversation;
      if (typeof rawConv === "string" && rawConv.trim().length > 0 && rawConv.trim() !== conversationId) {
        conversationId = rawConv.trim();
        handlers.onConversationChange?.(conversationId);
      }
      return;
    }
    if (type === "conversation-change" || type === "conversation-changed") {
      const raw = payload.conversationId ?? payload.conversation_id ?? payload.conversation;
      if (typeof raw !== "string" || raw.trim().length === 0) return;
      conversationId = raw.trim();
      handlers.onConversationChange?.(conversationId);
    }
  }

  function onHostEvent(handlers: SidecarHostEventHandlers): () => void {
    const view = browserWindow();
    if (view === undefined) return () => undefined;
    const listener: EventListener = (event: Event) => {
      const msgEvent = event as MessageEvent;
      if (
        msgEvent.source !== null
        && msgEvent.source !== view.parent
        && msgEvent.source !== view.top
        && msgEvent.source !== view
      ) return;
      applyHostMessage(msgEvent.data, handlers);
    };
    view.addEventListener("message", listener);
    // Replay any host messages received before boot() attached this listener.
    try {
      const early = (view as unknown as { __agentTeamEarlyHostMessages?: unknown[] }).__agentTeamEarlyHostMessages;
      if (Array.isArray(early) && early.length > 0) {
        const queued = early.splice(0, early.length);
        for (const msg of queued) applyHostMessage(msg, handlers);
      }
    } catch { /* ignore */ }
    // A host that injects `window.sidecar` can answer without a round trip.
    const seeds = probedWorkspaceRoots();
    if (seeds.length > 0 && seeds.join("\u0000") !== workspaceRoots.join("\u0000")) {
      workspaceRoots = seeds;
      handlers.onWorkspaceChange?.([...seeds]);
    }
    const seededConversation = probedConversationId();
    if (seededConversation !== undefined && seededConversation !== conversationId) {
      conversationId = seededConversation;
      handlers.onConversationChange?.(seededConversation);
    }
    const disposeThemeListeners: Array<() => void> = [];
    const themeCallback = handlers.onThemeChange;
    if (themeCallback !== undefined) {
      hostThemeListeners.add(themeCallback);
      disposeThemeListeners.push(() => { hostThemeListeners.delete(themeCallback); });
    }
    const fetchHostTheme = (): void => {
      const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
      if (fetchImpl === undefined) return;
      void Promise.resolve(fetchImpl(endpoint("/api/host-theme"), {
        headers: { accept: "application/json" },
        cache: "no-store",
      })).then(async (res) => {
        if (!res.ok) return;
        const body = await res.json().catch(() => null);
        if (body !== null) notifyHostTheme(body);
      }).catch(() => undefined);
    };
    fetchHostTheme();
    if (typeof setInterval === "function" && typeof clearInterval === "function") {
      const timer = setInterval(() => {
        if (activeEventStreams === 0) fetchHostTheme();
      }, 2500);
      disposeThemeListeners.push(() => { clearInterval(timer); });
    }
    const emitTheme = (candidate: unknown): void => {
      const cssVariables = isRecord(candidate) ? extractCssVariables(candidate) : undefined;
      const theme = parseHostThemeValue(candidate) ?? inferThemeFromVariables(cssVariables);
      if (theme !== undefined) handlers.onThemeChange?.(theme, cssVariables);
    };
    const probeThemeSource = (source: { getTheme?: () => unknown; theme?: unknown; onThemeChange?: (listener: (theme: unknown) => void) => unknown } | undefined): void => {
      if (source === undefined) return;
      if (typeof source.getTheme === "function") {
        const result = source.getTheme();
        if (result !== null && typeof result === "object" && "then" in result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).then(emitTheme).catch(() => undefined);
        } else {
          emitTheme(result);
        }
      } else if (source.theme !== undefined) {
        emitTheme(source.theme);
      }
      if (typeof source.onThemeChange === "function") {
        const sub = source.onThemeChange(emitTheme);
        if (typeof sub === "function") disposeThemeListeners.push(sub as () => void);
      }
    };
    try {
      const api = sidecarHostApi();
      if (api !== undefined) {
        probeThemeSource(api);
        probeThemeSource(api.ui);
        const emitWorkspace = (candidate: unknown): void => {
          const roots = readWorkspaceUris(
            isRecord(candidate)
              ? (candidate.workspaceUris ?? candidate.workspace_uris ?? candidate.workspaceUri ?? candidate.workspace_uri)
              : candidate,
          );
          if (roots.length === 0 || roots.join("\u0000") === workspaceRoots.join("\u0000")) return;
          workspaceRoots = roots;
          handlers.onWorkspaceChange?.([...roots]);
        };
        const emitConversation = (candidate: unknown): void => {
          const raw = isRecord(candidate)
            ? (candidate.conversationId ?? candidate.conversation_id ?? candidate.conversation)
            : candidate;
          if (typeof raw !== "string" || raw.trim().length === 0 || raw.trim() === conversationId) return;
          conversationId = raw.trim();
          handlers.onConversationChange?.(conversationId);
        };
        if (typeof api.onWorkspaceChange === "function") {
          const sub = api.onWorkspaceChange(emitWorkspace);
          if (typeof sub === "function") disposeThemeListeners.push(sub as () => void);
        }
        if (typeof api.onConversationChange === "function") {
          const sub = api.onConversationChange(emitConversation);
          if (typeof sub === "function") disposeThemeListeners.push(sub as () => void);
        }
        if (typeof api.on === "function") {
          for (const [event, fn] of [
            ["theme-change", emitTheme],
            ["workspace-change", emitWorkspace],
            ["conversation-change", emitConversation],
          ] as const) {
            const sub = api.on(event, fn);
            if (typeof sub === "function") disposeThemeListeners.push(sub as () => void);
          }
        }
      }
    } catch { /* ignore unsupported host bridge probe */ }
    try {
      const search = typeof view.location?.search === "string" ? view.location.search : "";
      if (search.length > 0) {
        const params = new URLSearchParams(search.startsWith("?") ? search : "?" + search);
        emitTheme(params.get("theme") ?? params.get("colorScheme") ?? params.get("color_scheme"));
      }
    } catch { /* ignore malformed search string */ }
    return () => {
      view.removeEventListener("message", listener);
      for (const dispose of disposeThemeListeners) {
        try { dispose(); } catch { /* ignore */ }
      }
    };
  }

  function openDeepLink(uri: string): void {
    const target = typeof uri === "string" ? uri.trim() : "";
    if (target.length === 0 || target.length > MAX_URI_CHARS) return;
    try {
      const api = sidecarHostApi();
      const openUri = api?.openUri;
      if (typeof openUri === "function") {
        void Promise.resolve(openUri.call(api, target)).catch(() => undefined);
        return;
      }
    } catch { /* fall through to the parent frame */ }
    try { browserWindow()?.parent?.postMessage({ type: "open-uri", uri: target }, "*"); }
    catch { /* a cross-origin parent refuses the call; deep links simply no-op */ }
  }

  async function sendHostPrompt(text: string): Promise<boolean> {
    const value = typeof text === "string" ? text.trim() : "";
    if (value.length === 0) return false;
    try {
      const api = sidecarHostApi();
      const agent = api?.agent;
      const send = agent?.sendMessage;
      if (typeof send === "function") {
        return (await send.call(agent, value)) !== false;
      }
    } catch { /* fall through to the parent frame */ }
    try {
      const view = browserWindow();
      const parent: Window | null | undefined = view?.parent;
      // A top-level window is its own parent: posting would deliver the prompt
      // back to this page and falsely report a handover. Only an embedded
      // parent frame counts as a host-bound handover.
      if (view === undefined || parent === undefined || parent === null || parent === view) return false;
      if (typeof parent.postMessage !== "function") return false;
      parent.postMessage({ type: "send-message", text: value }, "*");
      return true;
    } catch { return false; }
  }

  function memberStandaloneUrl(boardId: string, memberId: string, workspaceRoot?: string): string {
    const board = encodeURIComponent(typeof boardId === "string" ? boardId : "");
    const member = encodeURIComponent(typeof memberId === "string" ? memberId : "");
    const query = typeof workspaceRoot === "string" && workspaceRoot.trim().length > 0
      ? "?workspace=" + encodeURIComponent(workspaceRoot.trim()) : "";
    return "/member/" + board + "/" + member + query;
  }

  return {
    callTool,
    subscribeEvents,
    setWorkspaceRoots,
    getWorkspaceRoots,
    setConversationId,
    getConversationId,
    onHostEvent,
    openDeepLink,
    sendHostPrompt,
    memberStandaloneUrl,
  };
}

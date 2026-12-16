import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import * as tls from "node:tls";

const MAX_PROXY_HEADER = 16 * 1024;
const CERTIFICATE_CODES = new Set([
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "INVALID_CA", "CERT_CHAIN_TOO_LONG",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_REJECTED", "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE", "INVALID_PURPOSE",
]);

function safeCode(error: unknown): string | undefined {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" && (CERTIFICATE_CODES.has(code) ||
    /^ERR_(?:TLS|SSL)_[A-Z0-9_]{1,80}$/u.test(code) || code === "ETIMEDOUT" ||
    code === "ERR_SOCKET_CONNECTION_TIMEOUT") ? code : undefined;
}

export class ConfiguredProxyError extends Error {
  readonly code?: string;

  constructor(error?: unknown) {
    super("The configured proxy could not establish a connection.");
    this.name = "ConfiguredProxyError";
    this.code = safeCode(error);
  }
}

const unbracket = (host: string): string => host.startsWith("[") ? host.slice(1, -1) : host;
const dnsIdentity = (host: string): string => host.replace(/\.$/u, "");
const cancelled = (): Error => new Error("The provider connection was cancelled or timed out.");

function bypassesProxy(target: URL, noProxy: string): boolean {
  const hostname = dnsIdentity(unbracket(target.hostname));
  const family = isIP(hostname);
  const port = Number(target.port || (target.protocol === "http:" ? 80 : 443));
  return noProxy.split(/[\s,]+/u).some((entry) => {
    if (entry === "*") return true;
    if (!entry) return false;
    let host = entry;
    let matchPort: string | undefined;
    if (entry.startsWith("[")) {
      const parts = /^\[([^\]]+)\](?::(\d+))?$/u.exec(entry);
      if (!parts?.[1] || isIP(parts[1]) !== 6) return false;
      host = parts[1];
      matchPort = parts[2];
    } else if (entry.includes(":") && isIP(entry) !== 6) {
      const parts = /^([^:]+):(\d+)$/u.exec(entry);
      if (!parts?.[1]) return false;
      host = parts[1];
      matchPort = parts[2];
    }
    if (matchPort !== undefined && Number(matchPort) !== port) return false;
    host = host.replace(/^\./u, "").replace(/\.$/u, "");
    if (!host || (/[\\/%\[\]@?#:*]/u.test(host) && isIP(host) !== 6)) return false;
    try {
      const match = unbracket(new URL(`https://${isIP(host) === 6 ? `[${host}]` : host}`).hostname);
      return hostname === match || (family === 0 && isIP(match) === 0 && hostname.endsWith(`.${match}`));
    } catch {
      return false;
    }
  });
}

function proxyAuthorization(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  try {
    const user = decodeURIComponent(proxy.username);
    const password = decodeURIComponent(proxy.password);
    if (user.includes(":") || /[\u0000-\u001f\u007f]/u.test(user + password)) throw new ConfiguredProxyError();
    return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
  } catch {
    throw new ConfiguredProxyError();
  }
}

function assertProxyUrl(proxy: URL): void {
  if ((proxy.protocol !== "http:" && proxy.protocol !== "https:") || !proxy.hostname || proxy.pathname !== "/" ||
    proxy.href.includes("?") || proxy.href.includes("#") || proxy.port === "0") throw new ConfiguredProxyError();
}

function parseProxyValue(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  if (!/^https?:\/\/[^/?#]/iu.test(value) || /[\\\u0000-\u0020\u007f]/u.test(value)) throw new ConfiguredProxyError();
  try {
    const proxy = new URL(value);
    assertProxyUrl(proxy);
    proxyAuthorization(proxy);
    return proxy;
  } catch {
    throw new ConfiguredProxyError();
  }
}

/** Resolve only the explicit environment configuration; never use an OS proxy or global agent. */
export function selectConfiguredProxy(target: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  if (target.protocol !== "https:") return undefined;
  if (bypassesProxy(target, env.no_proxy?.trim() || env.NO_PROXY?.trim() || "")) return undefined;
  const value = env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || env.http_proxy?.trim() || env.HTTP_PROXY?.trim();
  return parseProxyValue(value);
}

/** Resolve explicit HTTP_PROXY for plain HTTP requests when allowed by policy. */
export function selectConfiguredHttpProxy(target: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  if (target.protocol !== "http:") return undefined;
  if (bypassesProxy(target, env.no_proxy?.trim() || env.NO_PROXY?.trim() || "")) return undefined;
  const value = env.http_proxy?.trim() || env.HTTP_PROXY?.trim();
  return parseProxyValue(value);
}

function tlsIdentity(hostname: string): Pick<tls.ConnectionOptions, "servername" | "rejectUnauthorized" | "checkServerIdentity"> {
  const identity = dnsIdentity(hostname);
  return {
    servername: isIP(identity) ? "" : identity,
    rejectUnauthorized: true,
    checkServerIdentity: (_hostname, certificate) => tls.checkServerIdentity(identity, certificate),
  };
}

// Node transfers ownership of the socket on CONNECT and removes its HTTP error listener.
// Keep a handler on the detached layers even between phases of the request and during cleanup.
function ignoreDetachedSocketError(): void {}

function openTunnel(proxy: URL, authority: string, signal: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) throw new ConfiguredProxyError();
    const headers: http.OutgoingHttpHeaders = { host: authority };
    const authorization = proxyAuthorization(proxy);
    if (authorization) headers["proxy-authorization"] = authorization;
    const secure = proxy.protocol === "https:";
    const hostname = unbracket(proxy.hostname);
    let request: http.ClientRequest | undefined;
    let transferred = false;
    const fail = (error?: Error) => {
      if (transferred) return;
      reject(new ConfiguredProxyError(error));
      request?.destroy();
    };
    try {
      request = (secure ? https : http).request({
        ...(secure ? tlsIdentity(hostname) : {}),
        hostname, port: proxy.port || undefined, agent: false, method: "CONNECT", path: authority,
        headers, signal, maxHeaderSize: MAX_PROXY_HEADER,
      });
      request.once("error", fail);
      request.once("close", () => fail());
      request.once("connect", (response, socket, head) => {
        socket.on("error", ignoreDetachedSocketError);
        const status = response.statusCode ?? 0;
        // Before our TLS ClientHello, a CONNECT peer has no tunnel data to send.
        if (signal.aborted || status < 200 || status >= 300 || head.length > 0) {
          socket.destroy();
          fail();
          return;
        }
        transferred = true;
        resolve(socket);
      });
      request.end();
    } catch (error) {
      fail(error instanceof Error ? error : undefined);
    }
  });
}

function providerConnectionError(error?: unknown): Error {
  const code = safeCode(error);
  return Object.assign(new Error("The provider connection failed."), code ? { code } : {});
}

function secureTunnel(socket: Duplex, hostname: string, signal: AbortSignal): Promise<tls.TLSSocket> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    let encrypted: tls.TLSSocket;
    try {
      encrypted = tls.connect({ socket, ...tlsIdentity(hostname), ALPNProtocols: ["http/1.1"] });
    } catch (error) {
      reject(providerConnectionError(error));
      return;
    }
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      encrypted.removeListener("error", fail);
      encrypted.removeListener("close", close);
      encrypted.removeListener("secureConnect", ready);
    };
    const fail = (error?: Error) => {
      cleanup();
      encrypted.destroy();
      reject(signal.aborted ? cancelled() : providerConnectionError(error));
    };
    const abort = () => fail();
    const close = () => fail();
    const ready = () => {
      cleanup();
      resolve(encrypted);
    };
    encrypted.on("error", ignoreDetachedSocketError);
    encrypted.once("error", fail);
    encrypted.once("close", close);
    encrypted.once("secureConnect", ready);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** The caller restricts this path to prevalidated, settings-selected HTTPS providers. */
export async function requestViaConfiguredProxy(
  target: URL, proxy: URL, options: https.RequestOptions & { signal: AbortSignal }, body?: string,
): Promise<http.IncomingMessage> {
  if (target.protocol !== "https:") throw new ConfiguredProxyError();
  assertProxyUrl(proxy);
  const hostname = unbracket(target.hostname);
  const port = target.port || "443";
  const authority = `${target.hostname}:${port}`;
  const { signal } = options;
  // Pass only the authority and proxy authentication to CONNECT, never the origin options.
  const socket = await openTunnel(proxy, authority, signal);
  let encrypted: tls.TLSSocket | undefined;
  let agent: https.Agent | undefined;
  const dispose = () => {
    agent?.destroy();
    encrypted?.destroy();
    socket.destroy();
  };
  try {
    const connection = await secureTunnel(socket, hostname, signal);
    encrypted = connection;
    if (signal.aborted) throw cancelled();
    const originAgent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
    agent = originAgent;
    // This agent belongs to a single origin request. It cannot open another connection.
    originAgent.createConnection = () => connection;
    return await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = https.request({
        hostname, port, agent: originAgent, signal, method: options.method,
        path: options.path ?? target.pathname + target.search, headers: options.headers, maxHeaderSize: options.maxHeaderSize,
      }, (response) => {
        response.once("end", dispose);
        response.once("close", dispose);
        resolve(response);
      });
      request.once("error", (error) => reject(signal.aborted ? cancelled() : providerConnectionError(error)));
      request.once("close", () => reject(providerConnectionError()));
      request.end(body);
    });
  } catch (error) {
    dispose();
    throw signal.aborted ? cancelled() : providerConnectionError(error);
  }
}

/** Forward a plain HTTP request in absolute-form through a configured HTTP(S) proxy. */
export function requestHttpViaConfiguredProxy(
  target: URL, proxy: URL, options: http.RequestOptions & { signal: AbortSignal },
): Promise<http.IncomingMessage> {
  if (target.protocol !== "http:") return Promise.reject(new ConfiguredProxyError());
  assertProxyUrl(proxy);
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const baseHeaders = options.headers && !Array.isArray(options.headers)
      ? (options.headers as http.OutgoingHttpHeaders)
      : {};
    const headers: http.OutgoingHttpHeaders = { ...baseHeaders, Host: target.host };
    const authorization = proxyAuthorization(proxy);
    if (authorization) headers["proxy-authorization"] = authorization;
    const secure = proxy.protocol === "https:";
    const proxyHost = unbracket(proxy.hostname);
    let settled = false;
    const fail = (error?: Error) => {
      if (settled) return;
      settled = true;
      reject(signal.aborted ? cancelled() : new ConfiguredProxyError(error));
    };
    try {
      const request = (secure ? https : http).request({
        ...(secure ? tlsIdentity(proxyHost) : {}),
        hostname: proxyHost, port: proxy.port || undefined, agent: false,
        method: options.method ?? "GET", path: target.href,
        headers, signal, maxHeaderSize: options.maxHeaderSize ?? MAX_PROXY_HEADER,
      }, (response) => {
        settled = true;
        resolve(response);
      });
      request.once("error", fail);
      request.once("close", () => fail());
      request.end();
    } catch (error) {
      fail(error instanceof Error ? error : undefined);
    }
  });
}

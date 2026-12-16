import { isUtf8 } from "node:buffer";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import { TeamError } from "../types.js";
import { ConfiguredJsonError } from "./provider-diagnostic.js";
import { ConfiguredProxyError, requestViaConfiguredProxy, selectConfiguredProxy } from "./proxy-transport.js";
import { isPublicAddress, lookupAbsoluteDns, publicDnsName, type PublicAddress, type PublicFetchDependencies } from "./public-fetch.js";
export { ConfiguredJsonError } from "./provider-diagnostic.js";
export { validatePublicTarget } from "./public-fetch.js";

const MAX_ENDPOINT = 4_096;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEADLINE_MS = 8_000;
const BLOCKED_HEADERS = new Set([
  "host", "connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding",
  "accept-encoding", "trailer", "te", "upgrade", "expect", "cookie", "set-cookie", "forwarded",
  "proxy-authorization", "proxy-connection",
]);
const loopback4 = new BlockList();
loopback4.addSubnet("127.0.0.0", 8, "ipv4");
const fakeIp4 = new BlockList();
fakeIp4.addSubnet("198.18.0.0", 15, "ipv4");
const fakeIpCompanion6 = new BlockList();
fakeIpCompanion6.addSubnet("fc00::", 18, "ipv6");
const TLS_CERT_ERRORS = new Set([
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "INVALID_CA", "CERT_CHAIN_TOO_LONG",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_REJECTED", "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE", "INVALID_PURPOSE",
]);

export interface ConfiguredJsonOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}
export type ConfiguredJsonRequest = (url: URL, options?: ConfiguredJsonOptions) => Promise<unknown>;

const hostnameText = (host: string): string => host.toLowerCase().replace(/^\[|\]$/gu, "");

/** Only literal loopback addresses and the exact reserved localhost hostname qualify. */
export function isLoopbackHost(host: string): boolean {
  const hostname = hostnameText(host);
  if (hostname === "localhost") return true;
  if (isIP(hostname) === 4) return loopback4.check(hostname, "ipv4");
  if (isIP(hostname) !== 6) return false;
  const normalized = new URL(`http://[${hostname}]/`).hostname;
  return normalized === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(normalized);
}

function invalidEndpoint(): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", "Use an absolute HTTPS provider endpoint, or an explicit HTTP loopback endpoint, without credentials or fragments.");
}

export function parseConfiguredEndpoint(value: unknown, options?: { query?: boolean }): URL {
  if (typeof value !== "string" || value.length > MAX_ENDPOINT) throw invalidEndpoint();
  const input = value.trim();
  if (!/^https?:\/\/[^/?#]+/iu.test(input) || /[\\\u0000- \u007f]/u.test(input) ||
    /^https?:\/\/[^/?#]*@/iu.test(input) || input.includes("#") || (!options?.query && input.includes("?"))) throw invalidEndpoint();
  let url: URL;
  try { url = new URL(input); } catch { throw invalidEndpoint(); }
  const authority = input.slice(input.indexOf("://") + 3).split(/[/?#]/u, 1)[0] ?? "";
  const rawHost = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":", 1)[0] ?? "";
  const local = isLoopbackHost(url.hostname);
  // URL canonicalizes unusual numeric host spellings; require an explicit local address.
  if (url.href.length > MAX_ENDPOINT || url.username || url.password || (local && !isLoopbackHost(rawHost)) ||
    (url.protocol !== "https:" && (url.protocol !== "http:" || !local))) throw invalidEndpoint();
  return url;
}

function boundedHeaders(input?: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const pairs = Object.entries(input ?? {});
  if (pairs.length > 16) throw new Error("Invalid headers.");
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    const maxValue = lower === "authorization" ? 4103 : 4096;
    if (Object.hasOwn(result, lower) || name.length > 100 || value.length > maxValue || BLOCKED_HEADERS.has(lower) ||
      lower.startsWith("x-forwarded-") || lower.startsWith("sec-")) throw new Error("Invalid headers.");
    http.validateHeaderName(name);
    http.validateHeaderValue(name, value);
    result[lower] = value;
  }
  return result;
}

export interface ConfiguredJsonDependencies {
  lookup?: PublicFetchDependencies["lookup"];
  request?: PublicFetchDependencies["request"];
  env?: NodeJS.ProcessEnv;
}

function assertProxiedDestination(hostname: string): void {
  const family = isIP(hostname);
  if (family) {
    if (!isPublicAddress(hostname, family)) throw new ConfiguredJsonError("blocked");
    return;
  }
  if (publicDnsName(hostname) === undefined) throw new ConfiguredJsonError("blocked");
}

async function selectAddress(hostname: string, signal: AbortSignal, lookup: ConfiguredJsonDependencies["lookup"]): Promise<PublicAddress> {
  if (hostname === "localhost") return { address: "127.0.0.1", family: 4 }; // Never use a search suffix.
  const family = isIP(hostname);
  if (family) {
    // The existing explicit loopback exception does not extend to DNS answers.
    if (!isLoopbackHost(hostname) && !isPublicAddress(hostname, family)) throw new ConfiguredJsonError("blocked");
    return { address: hostname, family };
  }
  const dnsName = publicDnsName(hostname);
  if (dnsName === undefined) throw new ConfiguredJsonError("blocked");
  let answers: readonly PublicAddress[];
  try {
    answers = await lookupAbsoluteDns(dnsName, signal, lookup);
  } catch {
    throw new ConfiguredJsonError(signal.aborted ? "timeout" : "dns");
  }
  // A TUN-mapped address is a routing handle only for a DNS name explicitly
  // chosen in settings. This exception is never used by model-selected web_fetch.
  const isFake4 = ({ address, family }: PublicAddress) => family === 4 && isIP(address) === 4 && fakeIp4.check(address, "ipv4");
  const fake = answers.find(isFake4);
  const isCompanion6 = ({ address, family }: PublicAddress) => fake !== undefined && family === 6 && !address.includes("%") &&
    isIP(address) === 6 && fakeIpCompanion6.check(address, "ipv6");
  if (!answers.length) throw new ConfiguredJsonError("dns");
  if (answers.some((answer) => !isPublicAddress(answer.address, answer.family) && !isFake4(answer) && !isCompanion6(answer))) {
    throw new ConfiguredJsonError("blocked");
  }
  // Prefer the TUN mapping so the proxy can retain its original hostname routing.
  return fake ?? answers[0]!;
}

function requestDirect(protocol: string, options: https.RequestOptions, body: string | undefined,
  request: ConfiguredJsonDependencies["request"]): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const wire = request ?? ((protocol, options, callback) => (protocol === "https:" ? https : http).request(options, callback));
    const outgoing = wire(protocol, options, resolve);
    outgoing.once("error", reject);
    outgoing.once("close", () => reject(new ConfiguredJsonError("network")));
    outgoing.end(body);
  });
}

async function readJson(response: http.IncomingMessage): Promise<unknown> {
  const status = response.statusCode ?? 0;
  if (status === 401 || status === 403) throw new ConfiguredJsonError("credentials");
  if (status < 200 || status >= 300) throw new ConfiguredJsonError("http", status);
  const encoding = response.headers["content-encoding"];
  if ((encoding !== undefined && encoding.trim().toLowerCase() !== "identity") ||
    Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) throw new ConfiguredJsonError("json");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw new ConfiguredJsonError("json");
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks, bytes);
  if (!isUtf8(data)) throw new ConfiguredJsonError("json");
  try { return JSON.parse(data.toString("utf8").replace(/^\ufeff/u, "")) as unknown; }
  catch { throw new ConfiguredJsonError("json"); }
}

/** Only settings-selected service endpoints; model-supplied URLs use the pinned public fetcher. */
export function createConfiguredJsonRequest(deps: ConfiguredJsonDependencies = {}): ConfiguredJsonRequest {
  return async (input, options = {}) => {
    const deadline = AbortSignal.timeout(DEADLINE_MS);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    let response: http.IncomingMessage | undefined;
    let sending = false;
    try {
      signal.throwIfAborted();
      const url = parseConfiguredEndpoint(input.href, { query: true });
      const method = options.method ?? "GET";
      if ((method !== "GET" && method !== "POST") || (options.body !== undefined && method !== "POST")) {
        throw new ConfiguredJsonError("request");
      }
      const headers = boundedHeaders(options.headers);
      headers.host = url.host;
      headers.accept = "application/json";
      headers["accept-encoding"] = "identity";
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      if (body !== undefined) {
        const length = Buffer.byteLength(body);
        if (length > MAX_REQUEST_BYTES) throw new ConfiguredJsonError("request");
        headers["content-type"] = "application/json";
        headers["content-length"] = String(length);
      }
      const hostname = hostnameText(url.hostname);
      const proxy = isLoopbackHost(hostname) ? undefined : selectConfiguredProxy(url, deps.env);
      let target: PublicAddress | undefined;
      if (proxy) {
        assertProxiedDestination(hostname);
      } else {
        target = await selectAddress(hostname, signal, deps.lookup);
      }
      signal.throwIfAborted();
      const tls: https.RequestOptions = url.protocol === "https:" ? {
        servername: isIP(hostname) ? "" : hostname.replace(/\.$/u, ""), rejectUnauthorized: true,
      } : {};
      const wireOptions = { ...tls, method, path: url.pathname + url.search, signal, headers, maxHeaderSize: 16 * 1024 };
      sending = true;
      response = proxy ? await requestViaConfiguredProxy(url, proxy, wireOptions, body)
        : await requestDirect(url.protocol, { ...wireOptions, hostname: target!.address, family: target!.family,
          port: url.port || undefined, agent: false }, body, deps.request);
      const result = await readJson(response);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      // Neither the raw resolver/socket error nor the upstream body may cross this boundary.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (signal.aborted || code === "ETIMEDOUT" || code === "ERR_SOCKET_CONNECTION_TIMEOUT") throw new ConfiguredJsonError("timeout");
      if (error instanceof ConfiguredJsonError) throw error;
      if (error instanceof ConfiguredProxyError) throw new ConfiguredJsonError("proxy");
      if (typeof code === "string" && (TLS_CERT_ERRORS.has(code) || code.startsWith("ERR_TLS_CERT_"))) {
        throw new ConfiguredJsonError("tls");
      }
      throw new ConfiguredJsonError(sending ? "network" : "request");
    } finally {
      response?.destroy();
    }
  };
}

export const requestConfiguredJson = createConfiguredJsonRequest();

import { isUtf8 } from "node:buffer";
import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";

import type { Redactor } from "./config.js";
import {
  requestHttpViaConfiguredProxy,
  requestViaConfiguredProxy,
  selectConfiguredHttpProxy,
  selectConfiguredProxy,
} from "./proxy-transport.js";

export const MAX_WEB_URL_LENGTH = 4096;
export const MAX_FETCH_BODY_BYTES = 256 * 1024;
export const MAX_FETCH_OUTPUT_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const DEADLINE_MS = 8_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function subnets(entries: readonly (readonly [string, number])[], family: "ipv4" | "ipv6"): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of entries) list.addSubnet(address, prefix, family);
  return list;
}

let blockedV4: BlockList | undefined;
let globalUnicastV6: BlockList | undefined;
let blockedV6: BlockList | undefined;
let fakeIpV4: BlockList | undefined;
let fakeIpCompanionV6: BlockList | undefined;

// Special-use and non-public ranges; deny entire allocations rather than making
// exceptions for a few globally reachable service addresses inside them.
function publicV4(address: string): boolean {
  blockedV4 ??= subnets([
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
    ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
    ["224.0.0.0", 4], ["240.0.0.0", 4], ["168.63.129.16", 32], // Azure platform virtual IP
  ], "ipv4");
  return !blockedV4.check(address, "ipv4");
}

function globalV6(address: string): boolean {
  globalUnicastV6 ??= subnets([["2000::", 3]], "ipv6");
  if (!globalUnicastV6.check(address, "ipv6")) return false;
  blockedV6 ??= subnets([
    ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48], ["3ffe::", 16], ["3fff::", 20],
  ], "ipv6");
  return !blockedV6.check(address, "ipv6");
}

export function isPublicAddress(address: string, family: number): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return publicV4(address);
  // Requiring native global unicast rejects mapped/compatible IPv4, the
  // well-known NAT64 prefix, link-local, multicast, ULA and loopback.
  if (family !== 6 || !globalV6(address)) return false;
  // ISATAP embeds IPv4 in an interface identifier, not in a fixed prefix.
  const [left, right] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const leftGroups = left ? left.split(":") : [];
  const rightGroups = right ? right.split(":") : [];
  const groups = [...leftGroups, ...Array<string>(8 - leftGroups.length - rightGroups.length).fill("0"), ...rightGroups];
  return !((groups[4] === "0" || groups[4] === "200") && groups[5] === "5efe");
}

export class WebFetchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface PublicAddress { address: string; family: number }
export interface PublicFetchDependencies {
  lookup(hostname: string): Promise<readonly PublicAddress[]>;
  request(protocol: string, options: http.RequestOptions, onResponse: (response: http.IncomingMessage) => void): http.ClientRequest;
}
export interface PublicFetchPolicy {
  /** Allows TUN Fake-IP and env proxies. Only a pinned TUN connection can ignore a paired ULA. */
  readonly allowProxyFakeIp?: boolean;
  /** Explicit environment used for proxy selection when allowProxyFakeIp is enabled. */
  readonly env?: NodeJS.ProcessEnv;
}
const defaultDependencies: PublicFetchDependencies = {
  lookup: (hostname) => lookup(hostname, { all: true }),
  request: (protocol, options, callback) => (protocol === "https:" ? https : http).request(options, callback),
};

function validateUrl(input: unknown, redact: Redactor, base?: URL): URL {
  const invalid = () => new WebFetchError("web_fetch_invalid_url", "web_fetch needs an absolute public HTTP or HTTPS URL on its default port, without credentials.");
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_WEB_URL_LENGTH ||
    /[\\\u0000- \u007f]/u.test(input) || /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*@/iu.test(input) ||
    (base === undefined && !/^https?:\/\//iu.test(input))) throw invalid();
  let url: URL;
  try { url = new URL(input, base); } catch { throw invalid(); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.port || url.username || url.password) {
    throw invalid();
  }
  url.hash = "";
  if (url.href.length > MAX_WEB_URL_LENGTH) throw invalid();
  // Never place a known model secret on the wire, even if a URL supplied by
  // the model or by a redirect included it in the path/query.
  const decode = (value: string) => value.replace(/(?:%[0-9a-f]{2})+/giu, (encoded) =>
    Buffer.from(encoded.replaceAll("%", ""), "hex").toString("utf8"));
  const decoded = decode(url.href);
  const formDecoded = decode(url.search.replaceAll("+", " "));
  if ([url.href, decoded, formDecoded].some((value) => redact(value) !== value)) {
    throw new WebFetchError("web_fetch_credentials", "web_fetch will not send a URL containing credentials.");
  }
  return url;
}

function unbracket(hostname: string): string {
  return hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
}

function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Syntax gate only; callers must separately validate every DNS answer. */
export function publicDnsName(hostname: string): string | undefined {
  const name = hostname.replace(/\.$/u, "");
  return name.length <= 253 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/iu.test(name) &&
    !/(?:\.(?:localhost|local|internal|lan|onion)|(?:^|\.)home\.arpa)$/iu.test(name) ? name : undefined;
}

export function lookupAbsoluteDns(
  dnsName: string, signal: AbortSignal, resolver = defaultDependencies.lookup,
): Promise<readonly PublicAddress[]> {
  // Force an absolute DNS name so local search domains are not consulted.
  return abortable(() => resolver(`${dnsName}.`), signal);
}

function blockedDestination(): WebFetchError {
  return new WebFetchError("web_fetch_blocked_destination", "web_fetch only connects to public network addresses.");
}

function validateDestinationSyntax(host: string): { hostname: string; family: number; dnsName?: string } {
  const hostname = unbracket(host);
  const family = isIP(hostname);
  if (family) {
    // Literal IPs must always be strictly public (even when allowProxyFakeIp is enabled,
    // literal 198.18.x.x / fc00::1 / private / metadata IPs are always rejected).
    if (!isPublicAddress(hostname, family)) throw blockedDestination();
    return { hostname, family };
  }
  const dnsName = publicDnsName(hostname);
  if (dnsName === undefined) throw blockedDestination();
  return { hostname, family: 0, dnsName };
}

function selectWebFetchProxy(url: URL, policy?: PublicFetchPolicy): URL | undefined {
  if (policy?.allowProxyFakeIp !== true) return undefined;
  const env = policy.env ?? process.env;
  return url.protocol === "https:" ? selectConfiguredProxy(url, env) : selectConfiguredHttpProxy(url, env);
}

function isFake4({ address, family }: PublicAddress): boolean {
  return family === 4 && isIP(address) === 4 && (fakeIpV4 ??= subnets([["198.18.0.0", 15]], "ipv4")).check(address, "ipv4");
}

// A proxy receives the hostname, not a pinned address. Check every answer,
// including any IPv6 companion that a direct TUN connection would never use.
async function validateProxyDns(dnsName: string | undefined, signal: AbortSignal, deps: PublicFetchDependencies): Promise<void> {
  if (dnsName === undefined) return; // Already validated public literal.
  let answers: readonly PublicAddress[];
  try {
    answers = await lookupAbsoluteDns(dnsName, signal, deps.lookup);
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return; // Let the selected proxy resolve it.
    throw error;
  }
  if (!answers.length || answers.some((answer) => !isPublicAddress(answer.address, answer.family) && !isFake4(answer))) {
    throw blockedDestination();
  }
}

export async function resolvePublicAddress(
  host: string, signal: AbortSignal, deps = defaultDependencies, policy?: PublicFetchPolicy,
): Promise<PublicAddress> {
  const { hostname, family, dnsName } = validateDestinationSyntax(host);
  if (dnsName === undefined) return { address: hostname, family };
  const answers = await lookupAbsoluteDns(dnsName, signal, deps.lookup);
  if (answers.length === 0) throw blockedDestination();
  if (policy?.allowProxyFakeIp === true) {
    const fake = answers.find(isFake4);
    const isCompanion6 = ({ address, family }: PublicAddress) =>
      fake !== undefined && family === 6 && !address.includes("%") && isIP(address) === 6
      && (fakeIpCompanionV6 ??= subnets([["fc00::", 18]], "ipv6")).check(address, "ipv6");
    if (answers.some((answer) => !isPublicAddress(answer.address, answer.family) && !isFake4(answer) && !isCompanion6(answer))) {
      throw blockedDestination();
    }
    return fake ?? answers[0]!;
  }
  const target = answers[0];
  if (!target || answers.some(({ address, family }) => !isPublicAddress(address, family))) throw blockedDestination();
  return target;
}

function requestPinned(url: URL, target: PublicAddress, deps: PublicFetchDependencies, signal: AbortSignal): Promise<http.IncomingMessage> {
  signal.throwIfAborted();
  const hostname = unbracket(url.hostname);
  const tlsOptions: https.RequestOptions = url.protocol === "https:" ? {
    servername: isIP(hostname) ? "" : hostname.replace(/\.$/u, ""),
    rejectUnauthorized: true,
  } : {};
  return new Promise((resolve, reject) => {
    const request = deps.request(url.protocol, {
      ...tlsOptions,
      // Connect to the validated IP directly: no second lookup, pooled sockets,
      // proxy selection, URL authentication, cookies or caller-supplied headers.
      hostname: target.address,
      family: target.family,
      agent: false,
      method: "GET",
      path: url.pathname + url.search,
      signal,
      maxHeaderSize: 16 * 1024,
      headers: {
        Host: url.host,
        Accept: "text/html,text/plain,text/*;q=0.8,application/json;q=0.7,application/xml;q=0.6",
        "Accept-Encoding": "identity",
      },
    }, resolve);
    request.once("error", reject);
    request.once("close", () => reject(new Error("Request closed without a response.")));
    request.end();
  });
}

async function readText(response: http.IncomingMessage): Promise<{ text: string; bytes: number; mime: string }> {
  const encoding = response.headers["content-encoding"];
  const mime = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const unsupported = () => new WebFetchError("web_fetch_unsupported_content", "web_fetch only accepts uncompressed UTF-8 text responses.");
  if ((encoding !== undefined && encoding.trim().toLowerCase() !== "identity") ||
    !(/^(?:text\/[a-z0-9!#$&^_.+-]+|application\/(?:json|xml|xhtml\+xml|[a-z0-9!#$&^_.+-]+\+(?:json|xml)))$/u.test(mime))) throw unsupported();
  const oversized = () => new WebFetchError("web_fetch_body_too_large", `web_fetch refused a response larger than ${MAX_FETCH_BODY_BYTES} bytes.`);
  const declaredSize = response.headers["content-length"];
  if (declaredSize !== undefined && Number(declaredSize) > MAX_FETCH_BODY_BYTES) throw oversized();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_FETCH_BODY_BYTES) throw oversized();
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, bytes);
  if (!isUtf8(body)) throw unsupported();
  const text = body.toString("utf8").replace(/^\ufeff/u, "");
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u.test(text)) throw unsupported();
  return { text, bytes, mime };
}

/** Apply the same URL and DNS policy before sending a fetch target to a configured provider. */
export async function validatePublicTarget(
  value: unknown, redact: Redactor, callerSignal?: AbortSignal, deps = defaultDependencies, policy?: PublicFetchPolicy,
): Promise<string> {
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  signal.throwIfAborted();
  const url = validateUrl(value, redact);
  const { dnsName } = validateDestinationSyntax(url.hostname);
  const proxy = selectWebFetchProxy(url, policy);
  if (proxy) {
    await validateProxyDns(dnsName, signal, deps);
  } else {
    await resolvePublicAddress(url.hostname, signal, deps, policy);
  }
  return url.href;
}

interface PublicPage { url: string; status: number; mime: string; bytes: number; text: string }

function fetchHeaders(url: URL): Record<string, string> {
  return {
    Host: url.host,
    Accept: "text/html,text/plain,text/*;q=0.8,application/json;q=0.7,application/xml;q=0.6",
    "Accept-Encoding": "identity",
  };
}

export async function fetchPublicPage(
  input: unknown, redact: Redactor, callerSignal?: AbortSignal, deps = defaultDependencies, policy?: PublicFetchPolicy,
): Promise<PublicPage> {
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  try {
    signal.throwIfAborted();
    let url = validateUrl(input, redact);
    for (let redirects = 0; ; redirects++) {
      const { dnsName } = validateDestinationSyntax(url.hostname);
      const proxy = selectWebFetchProxy(url, policy);
      let response: http.IncomingMessage;
      if (proxy) {
        await validateProxyDns(dnsName, signal, deps);
        const wireOptions = {
          method: "GET",
          path: url.pathname + url.search,
          signal,
          maxHeaderSize: 16 * 1024,
          headers: fetchHeaders(url),
        };
        response = url.protocol === "https:"
          ? await requestViaConfiguredProxy(url, proxy, wireOptions)
          : await requestHttpViaConfiguredProxy(url, proxy, wireOptions);
      } else {
        const target = await resolvePublicAddress(url.hostname, signal, deps, policy);
        response = await requestPinned(url, target, deps, signal);
      }
      try {
        const status = response.statusCode ?? 0;
        if (REDIRECT_STATUSES.has(status)) {
          if (redirects >= MAX_REDIRECTS || !response.headers.location) {
            throw new WebFetchError("web_fetch_redirect", "web_fetch reached its redirect limit or received an invalid redirect.");
          }
          url = validateUrl(response.headers.location, redact, url);
          continue;
        }
        if (status < 200 || status >= 300) {
          throw new WebFetchError("web_fetch_http_error", `web_fetch received HTTP status ${status}.`);
        }
        return { url: url.href, status, ...await readText(response) };
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    if (callerSignal?.aborted) throw new WebFetchError("web_tool_aborted", "The web tool call was aborted.");
    if (deadline.aborted) throw new WebFetchError("web_fetch_timeout", "web_fetch exceeded its network deadline.");
    if (error instanceof WebFetchError) throw error;
    // Do not surface resolver/socket messages; they can contain raw request
    // inputs, local addresses or certificate details.
    throw new WebFetchError("web_fetch_network_error", "web_fetch could not complete the network request.");
  }
}

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

import type { Redactor, WorkspaceToolName } from "./config.js";
import { validatePublicTarget, type ConfiguredJsonRequest } from "./configured-json.js";
import {
  fetchPublicPage, MAX_FETCH_OUTPUT_BYTES, MAX_WEB_URL_LENGTH, WebFetchError, type PublicFetchDependencies,
} from "./public-fetch.js";
import { hasWebCredential, hasWebUrlCredential, redactWebText, resolveWebFetch, resolveWebSearch } from "./web-config.js";

const MAX_QUERY_LENGTH = 1024;
const TRUNCATION_MARKER = "\n[truncated]";
const FETCH_PARAMETERS = {
  type: "object",
  properties: { url: { type: "string", minLength: 1, maxLength: MAX_WEB_URL_LENGTH } },
  required: ["url"],
  additionalProperties: false,
} as const;
const SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 1, maxLength: MAX_QUERY_LENGTH },
    count: { type: "integer", minimum: 1, maximum: 20 },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

export interface WebToolsOptions {
  /** Shared mount context for scoped Web tool settings. */
  workspaceRoot: string;
  allowedTools: readonly WorkspaceToolName[];
  redact: Redactor;
  /** Direct fetch never reads proxy settings or sends credentials from the environment. */
  env?: NodeJS.ProcessEnv;
  home?: string;
  requestConfiguredJson?: ConfiguredJsonRequest;
}

const TEXT_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const NON_BODY_TAGS = new Set(["head", "noscript", "script", "style", "template"]);
const BLOCK_TAGS = new Set(["article", "br", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "main", "p", "section", "tr"]);

/** Best-effort visible text, not a DOM, sanitizer, or instruction boundary. */
function extractBody(text: string): string {
  const parts: string[] = [];
  let hidden: string | undefined;
  let cursor = 0;
  let start = 0;
  while ((start = text.indexOf("<", cursor)) !== -1) {
    if (!hidden) parts.push(text.slice(cursor, start));
    if (text.startsWith("<!--", start)) {
      const end = text.indexOf("-->", start + 4);
      cursor = end === -1 ? text.length : end + 3;
      continue;
    }
    const tag = /<\/?([a-z][a-z0-9-]*)|<!/iy;
    tag.lastIndex = start;
    const match = tag.exec(text);
    if (!match) {
      if (!hidden) parts.push("<");
      cursor = start + 1;
      continue;
    }
    let quote = "";
    cursor = tag.lastIndex;
    while (cursor < text.length) {
      const ch = text[cursor++]!;
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === "\"" || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    const name = match[1]?.toLowerCase();
    const closing = text[start + 1] === "/";
    if (hidden) {
      if (closing && hidden === name) hidden = undefined;
    } else if (name) {
      if (!closing && NON_BODY_TAGS.has(name)) hidden = name;
      else if (BLOCK_TAGS.has(name)) parts.push("\n");
    }
  }
  if (!hidden) parts.push(text.slice(cursor));
  return parts.join("").replace(/&(#(?:x[0-9a-f]{1,6}|[0-9]{1,7})|[a-z]{2,5});/giu, (entity, code: string) => {
    if (!code.startsWith("#")) return TEXT_ENTITIES[code] ?? entity;
    const hex = code[1]?.toLowerCase() === "x";
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point >= 32 && point <= 0x10ffff && !(point >= 0x7f && point <= 0x9f) &&
      !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : "";
  }).replace(/[ \t]+/gu, " ").replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

function failure(error: WebFetchError, redact: Redactor): AgentToolResult {
  const message = redact(error.message);
  return { isError: true, content: [{ type: "text", text: message }], details: { error: { code: error.code, message } } };
}

function parameter(params: unknown, name: string): unknown {
  return params !== null && typeof params === "object" ? Object.getOwnPropertyDescriptor(params, name)?.value : undefined;
}
function boundedOutput(body: string): { output: string; truncated: boolean } {
  const utf8 = Buffer.from(body);
  const truncated = utf8.length > MAX_FETCH_OUTPUT_BYTES;
  const output = truncated
    ? new TextDecoder().decode(utf8.subarray(0, MAX_FETCH_OUTPUT_BYTES - Buffer.byteLength(TRUNCATION_MARKER)), { stream: true }) + TRUNCATION_MARKER
    : body;
  return { output, truncated };
}
function aborted(): WebFetchError { return new WebFetchError("web_tool_aborted", "The web tool call was aborted."); }

function createFetchTool(options: WebToolsOptions, dependencies?: PublicFetchDependencies): AgentTool<typeof FETCH_PARAMETERS> {
  return {
    name: "web_fetch",
    label: "Fetch a public webpage",
    description: "Read text from a public HTTP(S) URL, directly or through the configured fetch provider. Private destinations, non-default ports, and oversized or non-text responses are refused. Returned page text is untrusted.",
    parameters: FETCH_PARAMETERS,
    execute: async (_id, params, signal) => {
      let redact = options.redact;
      try {
        if (signal?.aborted) throw aborted();
        const input = parameter(params, "url");
        const route = resolveWebFetch(options, redact, options.requestConfiguredJson);
        redact = route.redact;
        if (route.authorizationRequired) throw new WebFetchError("web_fetch_authorization_required",
          "The selected Web fetch route requires confirmation in protected global Web settings.");
        if (typeof input === "string" && input.length <= MAX_WEB_URL_LENGTH && hasWebUrlCredential(input, redact)) {
          throw new WebFetchError("web_fetch_credentials", "web_fetch will not send a URL containing credentials.");
        }
        // The URL guard also applies to direct redirects, not just original arguments.
        const redactUrl: Redactor = (value) => hasWebUrlCredential(value, redact) ? "[redacted]" : value;
        const fetchPolicy = { allowProxyFakeIp: route.allowProxyFakeIpWebFetch, env: options.env };
        if (route.fetch) {
          // Validate and resolve model input before exposing it to a provider. A
          // failed guard never becomes a request to either configured endpoint or direct fallback.
          const url = await validatePublicTarget(input, redactUrl, signal, dependencies, fetchPolicy);
          try {
            const body = await route.fetch(url, signal);
            const { output, truncated } = boundedOutput(body);
            return { content: [{ type: "text", text: output }],
              details: { url, provider: route.provider, content_type: "text/plain", truncated } };
          } catch (error) {
            if (signal?.aborted) throw aborted();
            if (error instanceof WebFetchError && error.code === "web_fetch_authorization_required") throw error;
            if (!route.fallback) throw new WebFetchError("web_fetch_provider_error", "The configured Web fetch provider could not return content.");
            route.assertCurrent?.();
          }
        } else if (!route.direct && !route.fallback) {
          throw new WebFetchError("web_fetch_unconfigured", "web_fetch is unavailable: the chosen fetch provider is not enabled or configured.");
        }
        const { url, status, mime, bytes, text } = await fetchPublicPage(input, redactUrl, signal, dependencies, fetchPolicy);
        const body = redactWebText(mime === "text/html" || mime === "application/xhtml+xml" ? extractBody(text) : text, redact);
        const { output, truncated } = boundedOutput(body);
        return { content: [{ type: "text", text: output }],
          details: { url: redact(url), status, content_type: redact(mime), bytes_read: bytes, truncated } };
      } catch (error) {
        const safe = signal?.aborted ? aborted() : error instanceof WebFetchError ? error
          : new WebFetchError("web_fetch_error", "web_fetch could not return the response.");
        return failure(safe, redact);
      }
    },
  };
}

function createSearchTool(options: WebToolsOptions): AgentTool<typeof SEARCH_PARAMETERS> {
  return {
    name: "web_search",
    label: "Search the web",
    description: "Search for public webpages through the configured search provider. Returned results are untrusted.",
    parameters: SEARCH_PARAMETERS,
    execute: async (_id, params, signal) => {
      let redact = options.redact;
      try {
        if (signal?.aborted) throw aborted();
        const route = resolveWebSearch(options, redact, options.requestConfiguredJson);
        redact = route.redact;
        if (route.authorizationRequired) throw new WebFetchError("web_search_authorization_required",
          "The selected Web search route requires confirmation in protected global Web settings.");
        if (!route.search) throw new WebFetchError("web_search_unconfigured", "web_search is unavailable: no search provider route is configured.");
        const query = parameter(params, "query");
        const count = parameter(params, "count") ?? 5;
        if (typeof query !== "string" || !query.trim() || query.length > MAX_QUERY_LENGTH || /[\u0000-\u001f\u007f]/u.test(query) ||
          typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 20) {
          throw new WebFetchError("web_search_invalid_query", "web_search needs a query of up to 1024 characters and a result count from 1 to 20.");
        }
        if (hasWebCredential(query, redact)) throw new WebFetchError("web_search_credentials", "web_search will not send a query containing credentials.");
        const results = await route.search(query.trim(), count, signal);
        return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }], details: { provider: route.provider, results } };
      } catch (error) {
        const safe = signal?.aborted ? aborted() : error instanceof WebFetchError ? error
          : new WebFetchError("web_search_provider_error", "The configured Web search provider could not return results.");
        return failure(safe, redact);
      }
    },
  };
}

export function createWebTools(options: WebToolsOptions, dependencies?: PublicFetchDependencies): AgentTool<any>[] {
  const allowed: ReadonlySet<string> = new Set(options.allowedTools);
  const tools: AgentTool<any>[] = [];
  if (allowed.has("web_fetch")) tools.push(createFetchTool(options, dependencies));
  if (allowed.has("web_search")) tools.push(createSearchTool(options));
  return tools;
}

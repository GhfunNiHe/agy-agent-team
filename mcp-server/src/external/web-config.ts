import { redactionRuleFingerprint } from './redaction-rule-fingerprint.js';
import type { RedactionRuleObserver } from './redaction-shapes.js';
import { isIP } from 'node:net';
import { createScopedConfigReader } from '../runtime-policy.js';
import { ConfigFiles, type ConfigScope, type JsonObject } from '../state-files.js';
import { TeamError } from '../types.js';
import { uiI18n, type UiI18nDescriptor } from '../ui/display-helpers.js';
import type { Redactor } from './config.js';
import { isLoopbackHost, parseConfiguredEndpoint, requestConfiguredJson, type ConfiguredJsonRequest } from './configured-json.js';
import { ConfiguredJsonError } from './provider-diagnostic.js';
import { createModelSettingsRedactor, resolveModelProviderCredential } from './provider-credentials.js';
import { fetchPublicPage, isPublicAddress, MAX_WEB_URL_LENGTH, WebFetchError, type PublicFetchDependencies } from './public-fetch.js';

export interface WebContext { workspaceRoot: string; env?: NodeJS.ProcessEnv; home?: string }
export type WebKind = 'search' | 'fetch';
export interface WebDraft {
  kind: WebKind; id: string; displayName: string; endpoint: string; method: 'GET' | 'POST';
  authType: 'bearer' | 'header' | 'query' | 'none'; authName?: string; apiKey?: string; apiKeyEnv?: string;
  clearKey?: boolean; enabled?: boolean; reuseDeepSeekKey?: boolean; requestTemplate?: string;
  resultsPath?: string; titleField?: string; urlField?: string; snippetField?: string; publishedField?: string; contentPath?: string;
}
export interface WebRoutes { search: string; fetch: string; fallback: boolean; allowProxyFakeIpWebFetch: boolean }
export interface WebConfigChange { provider?: WebDraft; routes?: Partial<WebRoutes> }
export interface WebProviderSummary extends Omit<WebDraft, 'apiKey' | 'clearKey'> {
  credential: { configured: boolean; keyPreview?: string; envVar?: string; envDetected: boolean; readonly literalSaved: boolean;
    readonly authorizationRequired?: true; readonly protectedBinding?: true };
  /** The layer supplying the effective row, independent of whether its ID has a preset. */
  readonly configOrigin: ConfigScope | 'builtin';
  preset?: boolean;
  displayName_i18n?: UiI18nDescriptor;
}
export interface WebConfig { search: WebProviderSummary[]; fetch: WebProviderSummary[]; routes: WebRoutes }

type Provider = Omit<WebDraft, 'clearKey' | 'enabled'> & { enabled: boolean };
type TemplateData = null | boolean | number | string | TemplateData[] | { [key: string]: TemplateData };
interface Layer {
  search: Map<string, Provider>; fetch: Map<string, Provider>; routes: Partial<WebRoutes>;
  /** Preserve untouched rows, and distinguish user-written ENV bindings from inferred preset defaults. */
  originals: Map<Provider, JsonObject>;
}
interface LayerView {
  readonly search: ReadonlyMap<string, Provider>; readonly fetch: ReadonlyMap<string, Provider>;
  readonly routes: Readonly<Partial<WebRoutes>>; readonly originals: ReadonlyMap<Provider, JsonObject>;
}
interface InputValues { query?: string; count?: number; url?: string }
type PathField = 'resultsPath' | 'titleField' | 'urlField' | 'snippetField' | 'publishedField' | 'contentPath';
const PATH_FIELDS: readonly PathField[] = ['resultsPath', 'titleField', 'urlField', 'snippetField', 'publishedField', 'contentPath'];
const FILE = 'web-tools.json';
const KINDS: readonly WebKind[] = ['search', 'fetch'];
const ROUTES: WebRoutes = { search: 'auto', fetch: 'http', fallback: false, allowProxyFakeIpWebFetch: true };
const MAX_ROWS = 32;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TEMPLATE_BYTES = 4096;
const MAX_TEMPLATE_NODES = 256;
const MAX_TEMPLATE_DEPTH = 12;
const MAX_EXPANDED_BYTES = 64 * 1024;
const MAX_RESULT_ROWS = 100;
const MAX_KEY_LENGTH = 4096;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const ENV = /^[a-z_][a-z_0-9]{0,127}$/iu;
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/iu;
const PARAM = /^[a-z0-9_][a-z0-9_.-]{0,63}$/iu;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const BAD_PATH_PART = new Set(['__proto__', 'prototype', 'constructor']);
const FORBIDDEN_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'authorization', 'connection', 'content-encoding',
  'content-length', 'content-type', 'cookie', 'cookie2', 'expect', 'host', 'keep-alive', 'origin',
  'referer', 'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'user-agent', 'via', 'forwarded',
  'range', 'if-range', 'x-real-ip', 'x-http-method', 'x-http-method-override', 'x-method-override', 'x-original-url', 'x-rewrite-url',
]);
const CREDENTIAL_PARAM = /^(?:x[-_.]api[-_.]key|api[-_.]?key|(?:access|auth|id|refresh)[-_.]?token|client[-_.]?secret|token|authorization|auth|password|secret|credential|signature|key|x-amz-(?:signature|credential|security-token))$/iu;
const REDACTED = '[redacted]';
const MASK = '••••••••';
const AUTHORIZATION_REQUIRED = 'This Web credential binding requires confirmation in protected global Web settings.';
const EXAMPLE_URL = 'https://example.com/';
const EXAMPLE_QUERY = 'Example Domain';

function preset(kind: WebKind, id: string, displayName: string, endpoint: string, method: WebDraft['method'],
  authType: WebDraft['authType'], extra: Partial<Provider> = {}): Provider {
  return { kind, id, displayName, endpoint, method, authType, enabled: false, ...extra };
}
const PRESETS: Record<WebKind, readonly Provider[]> = {
  search: [
    preset('search', 'bocha', '博查 AI 搜索 (Bocha)', 'https://api.bochaai.com/v1/web-search', 'POST', 'bearer', {
      apiKeyEnv: 'BOCHA_API_KEY', resultsPath: 'data.webPages.value', titleField: 'name', urlField: 'url',
      snippetField: 'summary', publishedField: 'datePublished',
    }),
    preset('search', 'anysearch', 'AnySearch', 'https://api.anysearch.com/v1/search', 'POST', 'bearer', {
      apiKeyEnv: 'ANYSEARCH_API_KEY', resultsPath: 'data.results', titleField: 'title', urlField: 'url', snippetField: 'snippet',
    }),
    preset('search', 'deepseek', 'DeepSeek Search API', 'https://api.deepseek.com/v1/tools/search', 'POST', 'bearer', {
      apiKeyEnv: 'DEEPSEEK_API_KEY', resultsPath: 'results', titleField: 'title', urlField: 'url', snippetField: 'snippet',
    }),
    preset('search', 'tavily', 'Tavily', 'https://api.tavily.com/search', 'POST', 'query', {
      apiKeyEnv: 'TAVILY_API_KEY', authName: 'api_key', resultsPath: 'results', titleField: 'title', urlField: 'url', snippetField: 'content',
    }),
    preset('search', 'brave', 'Brave Search', 'https://api.search.brave.com/res/v1/web/search', 'GET', 'header', {
      apiKeyEnv: 'BRAVE_API_KEY', authName: 'X-Subscription-Token', resultsPath: 'web.results', titleField: 'title',
      urlField: 'url', snippetField: 'description', publishedField: 'age',
    }),
    preset('search', 'searxng', '自建 SearXNG', 'http://127.0.0.1:8080/search?format=json', 'GET', 'none', {
      resultsPath: 'results', titleField: 'title', urlField: 'url', snippetField: 'content',
    }),
  ],
  fetch: [
    preset('fetch', 'http', 'HTTP（直连抓取）', EXAMPLE_URL, 'GET', 'none', { enabled: true }),
    preset('fetch', 'deepseek', 'DeepSeek Fetch API', 'https://api.deepseek.com/v1/tools/fetch', 'POST', 'bearer', {
      apiKeyEnv: 'DEEPSEEK_API_KEY', contentPath: 'markdown',
    }),
    preset('fetch', 'anysearch', 'AnySearch Extract', 'https://api.anysearch.com/v1/extract', 'POST', 'bearer', {
      apiKeyEnv: 'ANYSEARCH_API_KEY', contentPath: 'data.content',
    }),
  ],
};

function invalid(message: string, key: string): never {
  throw new TeamError('TEAM_INVALID_ARGUMENT', message, { message_i18n: uiI18n(key) });
}
function isRecord(value: unknown): value is JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  // Ignore prototype members and accessors, even on injected/test responses.
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}
function findPreset(kind: WebKind, id: string): Provider | undefined { return PRESETS[kind].find((row) => row.id === id); }
function normalizeId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value) || BAD_PATH_PART.has(value.toLowerCase())) invalid('Invalid Web provider ID.', 'backend.webConfig.error.providerId');
  return value.toLowerCase();
}
function normalizeKind(value: unknown): WebKind {
  if (value !== 'search' && value !== 'fetch') invalid('Invalid Web provider kind.', 'backend.webConfig.error.providerKind');
  return value;
}
function bool(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  return invalid('Web settings contain an invalid boolean.', 'backend.webConfig.error.invalidBoolean');
}
function pathParts(value: string): string[] | undefined {
  if (!value || value.length > 180) return undefined;
  const parts = value.split('.');
  return parts.length <= 8 && parts.every((part) => /^[a-z0-9_$-]{1,64}$/iu.test(part) && !BAD_PATH_PART.has(part)) ? parts : undefined;
}
function fieldAt(value: unknown, path: string | undefined): unknown {
  if (path === undefined) return undefined;
  const parts = pathParts(path);
  if (parts === undefined) return undefined;
  for (const part of parts) {
    if (Array.isArray(value) && !/^(?:0|[1-9][0-9]{0,5})$/u.test(part)) return undefined;
    value = own(value, part);
  }
  return value;
}
function tokenNames(kind: WebKind): readonly string[] { return kind === 'search' ? ['query', 'count'] : ['url']; }
function validateTokens(value: string, kind: WebKind): void {
  const rest = value.replace(/\{\{([a-z]+)\}\}/gu, (match, name: string) => tokenNames(kind).includes(name) ? '' : match);
  if (rest.includes('{{') || rest.includes('}}')) invalid('Web templates contain an unsupported placeholder.', 'backend.webConfig.error.unsupportedPlaceholder');
}
function parseTemplate(value: string, kind: WebKind, method: WebDraft['method']): TemplateData {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return invalid('Web request template must be valid JSON.', 'backend.webConfig.error.invalidJson'); }
  if (!isRecord(parsed) && (method !== 'POST' || !Array.isArray(parsed))) {
    return invalid('A GET template must be a JSON object; a POST template must be a JSON object or array.', 'backend.webConfig.error.invalidTemplateShape');
  }
  let nodes = 0;
  const visit = (part: unknown, depth: number): void => {
    if (++nodes > MAX_TEMPLATE_NODES || depth > MAX_TEMPLATE_DEPTH) invalid('Web request template is too complex.', 'backend.webConfig.error.templateComplexity');
    if (typeof part === 'number' && !Number.isFinite(part)) invalid('Web request template contains an invalid number.', 'backend.webConfig.error.invalidTemplateNumber');
    if (typeof part === 'string') validateTokens(part, kind);
    else if (Array.isArray(part)) part.forEach((entry) => visit(entry, depth + 1));
    else if (isRecord(part)) for (const [key, entry] of Object.entries(part)) {
      if (BAD_PATH_PART.has(key) || key.includes('{{') || key.includes('}}') || CONTROL.test(key) || key.length > 128) {
        invalid('Web template placeholders are only allowed in values.', 'backend.webConfig.error.templatePlaceholderPosition');
      }
      visit(entry, depth + 1);
    }
  };
  if (method === 'GET') {
    for (const [name, entry] of Object.entries(parsed)) {
      if (!PARAM.test(name) || CREDENTIAL_PARAM.test(name) || !['boolean', 'string', 'number'].includes(typeof entry)) {
        invalid('GET template entries must be safe named query parameters with scalar values.', 'backend.webConfig.error.invalidQueryEntries');
      }
    }
  }
  visit(parsed, 0);
  return parsed as TemplateData;
}
function decodePercent(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/giu, (part) => Buffer.from(part.replaceAll('%', ''), 'hex').toString('utf8'));
}
function normalizedEndpoint(value: unknown, kind: WebKind): URL {
  const url = parseConfiguredEndpoint(value, { query: true });
  if (/\{\{|\}\}/u.test(decodePercent(url.origin + url.pathname))) invalid('Web template placeholders are only allowed in values.', 'backend.webConfig.error.templatePlaceholderPosition');
  for (const [name, param] of url.searchParams) {
    if (!PARAM.test(name) || (CREDENTIAL_PARAM.test(name) && param !== '')) invalid('Keep Web endpoint credentials in the credential settings.', 'backend.webConfig.error.endpointCredential');
    validateTokens(param, kind);
  }
  return url;
}
function validateHeader(value: string): void {
  const lower = value.toLowerCase();
  if (!TOKEN.test(value) || FORBIDDEN_HEADERS.has(lower) || /^(?:proxy-|sec-|x-forwarded-)/u.test(lower)) {
    invalid('Web authentication header is reserved or invalid.', 'backend.webConfig.error.reservedAuthHeader');
  }
}
function readKey(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > MAX_KEY_LENGTH || !/^[\x20-\x7e]+$/u.test(value)) {
    invalid('Web API key is invalid or too long.', 'backend.webConfig.error.invalidApiKey');
  }
  return value.trim() || undefined;
}
function envName(name: string): string { return process.platform === 'win32' ? name.toLowerCase() : name; }
function envDescriptor(context: WebContext, name: string): PropertyDescriptor | undefined {
  const env = context.env ?? process.env;
  const exact = Object.getOwnPropertyDescriptor(env, name);
  if (exact !== undefined || process.platform !== 'win32') return exact;
  // Unlike Object.keys, enumerating names never inspects unrelated descriptors.
  const match = Object.getOwnPropertyNames(env).find((candidate) => envName(candidate) === envName(name));
  return match === undefined ? undefined : Object.getOwnPropertyDescriptor(env, match);
}
function readEnvKey(context: WebContext, name: string | undefined): string | undefined {
  if (!name) return undefined;
  try { return readKey(envDescriptor(context, name)?.value); } catch { return undefined; }
}
function suppliedLiteral(value: unknown): string | undefined {
  const key = own(value, 'apiKey');
  return typeof key === 'string' && key.length <= MAX_KEY_LENGTH ? key.trim() || undefined : undefined;
}
function normalizeProvider(value: unknown): Provider {
  if (!isRecord(value)) invalid('Web provider must be an object.', 'backend.webConfig.error.providerObject');
  const kind = normalizeKind(own(value, 'kind'));
  const id = normalizeId(own(value, 'id'));
  if (id === 'auto' || id === 'http') invalid('The built-in Web route cannot be changed.', 'backend.webConfig.error.builtinRouteChange');
  const builtin = findPreset(kind, id);
  const displayName = own(value, 'displayName');
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 120 || CONTROL.test(displayName)) {
    invalid('Web provider display name must be 1–120 characters.', 'backend.webConfig.error.displayNameLength');
  }
  const url = normalizedEndpoint(own(value, 'endpoint'), kind);
  const method = own(value, 'method');
  if (method !== 'GET' && method !== 'POST') invalid('Web request method must be GET or POST.', 'backend.webConfig.error.method');
  let authType = own(value, 'authType');
  if (authType !== 'bearer' && authType !== 'header' && authType !== 'query' && authType !== 'none') invalid('Invalid Web authentication mode.', 'backend.webConfig.error.authMode');
  const loopback = isLoopbackHost(url.hostname);
  if (loopback) authType = 'none';
  const enabled = bool(own(value, 'enabled')) ?? true;
  const row: Provider = { kind, id, displayName: displayName.trim(), endpoint: url.href, method, authType: authType as WebDraft['authType'], enabled };
  const reuse = bool(own(value, 'reuseDeepSeekKey'));
  if (authType !== 'none') {
    if (url.protocol !== 'https:') invalid('Web credentials require HTTPS.', 'backend.webConfig.error.credentialHttps');
    const apiKey = readKey(own(value, 'apiKey'));
    if (apiKey !== undefined) row.apiKey = apiKey;
    const env = own(value, 'apiKeyEnv');
    if (env !== undefined && env !== '') {
      if (typeof env !== 'string' || !ENV.test(env)) invalid('Invalid Web API key environment variable name.', 'backend.webConfig.error.credentialEnvName');
      row.apiKeyEnv = env;
    } else if (env === '') {
      // Persist an explicit opt-out instead of silently restoring the preset's ENV on the next read.
      row.apiKeyEnv = '';
    } else if (builtin !== undefined && builtin.apiKeyEnv && new URL(builtin.endpoint).origin === url.origin) {
      row.apiKeyEnv = builtin.apiKeyEnv;
    }
    if (reuse) {
      if (!builtin || id !== 'deepseek' || url.origin !== 'https://api.deepseek.com' || authType !== 'bearer') {
        invalid('Model credential reuse is limited to the official DeepSeek HTTPS provider.', 'backend.webConfig.error.reuseDeepSeekOnly');
      }
      row.reuseDeepSeekKey = true;
    }
    const builtinAuthName = builtin && builtin.authType === authType ? builtin.authName : undefined;
    if (authType === 'header' || authType === 'query') {
      const name = own(value, 'authName') ?? builtinAuthName;
      if (typeof name !== 'string') invalid('Web authentication requires a header or query parameter name.', 'backend.webConfig.error.authName');
      if (authType === 'header') validateHeader(name);
      else if (!PARAM.test(name) || [...url.searchParams.keys()].some((param) => param.toLowerCase() === name.toLowerCase())) {
        invalid('Web authentication query parameter is invalid or already present.', 'backend.webConfig.error.authQuery');
      }
      row.authName = name;
    }
  } else if (reuse && !loopback) {
    invalid('Model credential reuse requires official DeepSeek bearer authentication.', 'backend.webConfig.error.reuseDeepSeekBearer');
  }
  const template = own(value, 'requestTemplate');
  if (template !== undefined && template !== '') {
    if (typeof template !== 'string' || Buffer.byteLength(template) > MAX_TEMPLATE_BYTES) invalid('Web request template is too large.', 'backend.webConfig.error.templateSize');
    const parsed = parseTemplate(template, kind, method);
    if (method === 'GET' && row.authType === 'query' && Object.keys(parsed as JsonObject).some((name) => name.toLowerCase() === row.authName!.toLowerCase())) {
      invalid('Keep Web template credentials in the credential settings.', 'backend.webConfig.error.templateCredential');
    }
    row.requestTemplate = template;
  }
  for (const field of PATH_FIELDS) {
    const path = own(value, field);
    if (path === undefined || path === '') continue;
    if (typeof path !== 'string' || !pathParts(path)) invalid('Invalid dotted path in Web response mapping.', 'backend.webConfig.error.responsePath');
    row[field] = path;
  }
  if (kind === 'search' && !builtin && !row.resultsPath) invalid('Custom search providers require a results path.', 'backend.webConfig.error.resultsPath');
  if (kind === 'fetch' && !builtin && !row.contentPath) invalid('Custom fetch providers require a content path.', 'backend.webConfig.error.contentPath');
  return row;
}

function parseRoutes(value: unknown): Partial<WebRoutes> {
  if (value === undefined) return {};
  if (!isRecord(value)) invalid('Web routes must be an object.', 'backend.webConfig.error.routesObject');
  const result: Partial<WebRoutes> = {};
  for (const kind of KINDS) {
    const id = own(value, kind);
    if (id !== undefined) result[kind] = normalizeId(id);
  }
  const fallback = bool(own(value, 'fallback'));
  if (fallback !== undefined) result.fallback = fallback;
  const allowProxyFakeIpWebFetch = bool(own(value, 'allowProxyFakeIpWebFetch'));
  if (allowProxyFakeIpWebFetch !== undefined) result.allowProxyFakeIpWebFetch = allowProxyFakeIpWebFetch;
  return result;
}
function emptyLayer(): Layer { return { search: new Map(), fetch: new Map(), routes: {}, originals: new Map() }; }
function readDocument(value: JsonObject | null): Layer {
  const layer = emptyLayer();
  if (value === null) return layer;
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_FILE_BYTES) invalid('Web settings file is too large.', 'backend.webConfig.error.fileSize');
  layer.routes = parseRoutes(own(value, 'routes'));
  for (const kind of KINDS) {
    const rows = own(value, kind);
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.length > MAX_ROWS) invalid('Web settings contain too many providers or invalid provider rows.', 'backend.webConfig.error.providerCount');
    for (const item of rows) {
      const row = normalizeProvider(item);
      if (row.kind !== kind || layer[kind].has(row.id)) invalid('Web settings contain duplicate or mismatched provider rows.', 'backend.webConfig.error.duplicateProvider');
      layer[kind].set(row.id, row);
      layer.originals.set(row, item as JsonObject);
    }
  }
  return layer;
}
function configFiles(context: WebContext, scope: ConfigScope): ConfigFiles {
  if (scope !== 'global' && scope !== 'workspace') invalid('Invalid Web configuration scope.', 'backend.webConfig.error.scope');
  return new ConfigFiles(scope, context.workspaceRoot, context.home);
}
const readWebFile = createScopedConfigReader<LayerView>(FILE, (raw) => {
  const layer = readDocument(raw);
  for (const row of rowsOf(layer)) Object.freeze(row);
  Object.freeze(layer.routes);
  return layer;
});
function readLayer(context: WebContext, scope: ConfigScope, allowMissingRoot = false): LayerView {
  try { return readWebFile(scope, context.workspaceRoot, context.home) ?? emptyLayer(); }
  catch (error) {
    if (allowMissingRoot && (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return emptyLayer();
    if (error instanceof TeamError) throw error;
    return invalid('Unable to read Web settings safely.', 'backend.webConfig.error.readSafely');
  }
}
function mergeLayers(global: LayerView, project: LayerView): Layer {
  return { search: new Map([...global.search, ...project.search]), fetch: new Map([...global.fetch, ...project.fetch]),
    routes: { ...global.routes, ...project.routes }, originals: new Map() };
}
function rowsOf(layer: LayerView): Provider[] { return [...layer.search.values(), ...layer.fetch.values()]; }
function allProviders(kind: WebKind, layer: LayerView): Provider[] {
  const rows = new Map(PRESETS[kind].map((row) => [row.id, row]));
  for (const row of layer[kind].values()) rows.set(row.id, row);
  return [...rows.values()];
}
/** Built-in auth placement is part of the same binding comparison as the endpoint and auth field. */
function tavilyBodyAuth(row: Provider): boolean {
  return row.kind === 'search' && row.id === 'tavily' && row.method === 'POST' && !row.requestTemplate &&
    new URL(row.endpoint).origin === 'https://api.tavily.com' && row.authName === 'api_key';
}
function getQueryBinding(row: Provider): string {
  if (row.method !== 'GET') return '';
  const params = new URL(row.endpoint).searchParams;
  if (!params.size) return '';
  // Match callProvider: a GET template replaces named URL parameters; defaults
  // only do so if the endpoint itself has no placeholders. Ignore newly added
  // query names here; they are request inputs, not part of the configured URL.
  const values = row.requestTemplate ? parseTemplate(row.requestTemplate, row.kind, 'GET') as JsonObject
    : [...params.values()].some((value) => value.includes('{{')) ? {}
      : defaultInput(row, { query: '{{query}}', count: '{{count}}', url: '{{url}}' });
  return JSON.stringify([...new Set(params.keys())].filter((key) => Object.hasOwn(values, key)).map((key) => [key, String(values[key])]));
}
function sameTarget(row: Provider, other: Provider | undefined): boolean {
  if (!other || row.kind !== other.kind || row.id !== other.id || row.endpoint !== other.endpoint ||
    row.method !== other.method || row.authType !== other.authType || tavilyBodyAuth(row) !== tavilyBodyAuth(other) ||
    getQueryBinding(row) !== getQueryBinding(other)) return false;
  return row.authType === 'header' ? row.authName?.toLowerCase() === other.authName?.toLowerCase() : row.authName === other.authName;
}
function presetTarget(row: Provider): Provider | undefined {
  const fixed = findPreset(row.kind, row.id);
  return sameTarget(row, fixed) ? fixed : undefined;
}
function sameEnv(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && envName(left) === envName(right));
}
function globalEnvBinding(global: LayerView, row: Provider): string | undefined {
  const bound = global[row.kind].get(row.id);
  if (bound && sameTarget(row, bound) && own(global.originals.get(bound), 'apiKeyEnv') === bound.apiKeyEnv) return bound.apiKeyEnv;
  return undefined;
}
function envAuthorized(global: LayerView, row: Provider, env: string): boolean {
  return sameEnv(env, presetTarget(row)?.apiKeyEnv) || sameEnv(env, globalEnvBinding(global, row));
}
function bindingAllowed(global: LayerView, row: Provider): boolean {
  if (row.authType === 'none') return true;
  if (row.reuseDeepSeekKey && (row.id !== 'deepseek' || !presetTarget(row))) return false;
  return !row.apiKeyEnv || envAuthorized(global, row, row.apiKeyEnv);
}

// Model helpers look up names, not a Web credential allowance. A targeted ENV view
// keeps their case-insensitive fallback from inspecting unrelated Web descriptors.
function modelEnvView(context: WebContext, allowed: (name: string) => boolean): NodeJS.ProcessEnv {
  const lookup = (name: PropertyKey): PropertyDescriptor | undefined => {
    if (typeof name !== 'string' || !allowed(name)) return undefined;
    const descriptor = envDescriptor(context, name);
    return descriptor && 'value' in descriptor ? { configurable: true, enumerable: true, value: descriptor.value } : undefined;
  };
  return new Proxy(Object.create(null) as NodeJS.ProcessEnv, {
    getOwnPropertyDescriptor: (_target, name) => lookup(name),
    get: (_target, name) => lookup(name)?.value,
  });
}
interface ProviderCredential { key?: string; envDetected: boolean; authorizationRequired?: true }
function providerCredential(context: WebContext, global: LayerView, row: Provider): ProviderCredential {
  if (!bindingAllowed(global, row)) return { envDetected: false, authorizationRequired: true };
  if (row.authType === 'none') return { envDetected: false };
  let blockedReuse = false;
  let modelKey: string | undefined;
  if (row.reuseDeepSeekKey) {
    const env = modelEnvView(context, (name) => {
      if (envAuthorized(global, row, name)) return true;
      blockedReuse = true;
      return false;
    });
    try { modelKey = readKey(resolveModelProviderCredential({ ...context, env }, 'deepseek')); } catch { /* No reusable key. */ }
  }
  const envKey = readEnvKey(context, row.apiKeyEnv);
  const key = modelKey ?? row.apiKey ?? envKey;
  return key === undefined && blockedReuse ? { envDetected: false, authorizationRequired: true } : { key, envDetected: envKey !== undefined };
}
function shapeRedaction(value: string): string {
  return value.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, REDACTED)
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, `$1${REDACTED}`)
    .replace(/((?:^|[?&;\s"'])\s*(?:api[-_]?key|access[-_]?token|client[-_]?secret|authorization|password|token|secret)["']?\s*[:=]\s*["']?)([^\s&#;"'<>]{4,})/giu,
      (match: string, prefix: string, key: string) => /^(?:bearer|basic|digest)$/iu.test(key) ? match : `${prefix}${REDACTED}`);
}
function secretRedactor(previous: Redactor, secrets: readonly (string | undefined)[]): Redactor {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    variants.add(secret);
    for (const encoded of [encodeURIComponent(secret), new URLSearchParams({ value: secret }).toString().slice(6),
      Buffer.from(secret).toString('hex').replace(/../gu, '%$&')]) {
      variants.add(encoded);
      variants.add(encoded.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()));
    }
  }
  const ordered = [...variants].sort((left, right) => right.length - left.length);
  return (value) => {
    let result = value;
    for (const secret of ordered) result = result.replaceAll(secret, REDACTED);
    return previous(shapeRedaction(result));
  };
}
function layerRedactor(context: WebContext, global: LayerView, project: LayerView, effective: LayerView, previous: Redactor,
  additional: readonly (string | undefined)[] = [], observeRules?: RedactionRuleObserver): Redactor {
  // An independently authorized global row may still have secrets in historical
  // logs even when a project overrides it. Never collect ENV from a blocked row.
  const rows = [...new Set([...rowsOf(global), ...rowsOf(project), ...KINDS.flatMap((kind) => allProviders(kind, effective))])];
  const literals = [...global.originals.values(), ...project.originals.values()].map(suppliedLiteral);
  const envs = new Set(rows.filter((row) => bindingAllowed(global, row)).flatMap((row) => row.apiKeyEnv ? [row.apiKeyEnv] : []));
  const sources = [...additional, ...literals, ...rows.map((row) => row.apiKey), ...[...envs].map((name) => readEnvKey(context, name))];
  observeRules?.(redactionRuleFingerprint(sources));
  return secretRedactor(previous, sources);
}
const identity: Redactor = (value) => value;
function maybeLayer(context: WebContext, scope: ConfigScope, observeRules?: RedactionRuleObserver): LayerView {
  try { return readLayer(context, scope, true); } catch { observeRules?.(""); return emptyLayer(); }
}
function modelRedactor(context: WebContext, previous: Redactor, strict: boolean, observeRules?: RedactionRuleObserver): Redactor {
  try { return createModelSettingsRedactor({ ...context, env: modelEnvView(context, () => true) }, previous, observeRules); } catch {
    observeRules?.("");
    if (strict) invalid('Unable to verify Web settings against saved model credentials.', 'backend.webConfig.error.verifyCredentials');
    return previous;
  }
}
export function createWebRedactor(context: WebContext, previous: Redactor, observeRules?: RedactionRuleObserver): Redactor {
  const global = maybeLayer(context, 'global', observeRules);
  const project = maybeLayer(context, 'workspace', observeRules);
  return layerRedactor(context, global, project, mergeLayers(global, project), modelRedactor(context, previous, false, observeRules), [], observeRules);
}
function checkVariants(value: string, check: (text: string) => boolean): boolean {
  let decoded = value;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (check(decoded)) return true;
    if (decoded.includes('+') && check(decodePercent(decoded.replaceAll('+', ' ')))) return true;
    const next = decodePercent(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return false;
}
export function hasWebCredential(value: string, redact: Redactor): boolean {
  return checkVariants(value, (text) => /\[redacted\]|•{4,}/iu.test(text) || redact(text) !== text);
}
export function redactWebText(value: string, redact: Redactor): string {
  const safe = redact(value);
  // An unusual percent-encoded key must not survive in a summary or response.
  return checkVariants(safe, (text) => redact(text) !== text) ? REDACTED : safe;
}
/** Block marked or known secrets as well as credential-bearing URLs even when the key is unsaved. */
export function hasWebUrlCredential(value: string, redact: Redactor): boolean {
  if (hasWebCredential(value, redact)) return true;
  try {
    const url = new URL(value);
    return [...url.searchParams].some(([name, param]) => Boolean(param) && CREDENTIAL_PARAM.test(name));
  } catch { return false; }
}
function checkTemplateFields(part: unknown, redact: Redactor): void {
  if ((typeof part === 'string' || typeof part === 'number') && hasWebCredential(String(part), redact)) {
    invalid('Keep credentials out of Web request values.', 'backend.webConfig.error.requestCredential');
  }
  if (part !== null && typeof part === 'object') for (const [key, value] of Object.entries(part)) {
    if (hasWebCredential(key, redact)) invalid('Keep credentials out of Web request values.', 'backend.webConfig.error.requestCredential');
    checkTemplateFields(value, redact);
  }
}
function checkTemplateAuthFields(part: TemplateData): void {
  if (part !== null && typeof part === 'object') for (const [key, value] of Object.entries(part)) {
    if (CREDENTIAL_PARAM.test(key) && value !== null && value !== '') invalid('Keep Web template credentials in credential settings.', 'backend.webConfig.error.templateCredentialWithoutArticle');
    checkTemplateAuthFields(value);
  }
}
function assertPublicFields(row: Provider, redact: Redactor): void {
  const { apiKey: _key, ...fields } = row;
  for (const value of Object.values(fields)) {
    if (typeof value === 'string' && hasWebCredential(value, redact)) invalid('Keep credentials out of Web provider fields and templates.', 'backend.webConfig.error.providerFieldCredential');
  }
  const endpoint = new URL(row.endpoint);
  for (const [, value] of endpoint.searchParams) if (hasWebCredential(value, redact)) invalid('Keep credentials out of Web endpoint parameters.', 'backend.webConfig.error.endpointParamCredential');
  if (row.requestTemplate) {
    const template = parseTemplate(row.requestTemplate, row.kind, row.method);
    checkTemplateAuthFields(template);
    checkTemplateFields(template, redact);
  }
}
const DISPLAY_NAME_KEYS: Readonly<Partial<Record<string, string>>> = {
  bocha: 'backend.webConfig.displayName.bocha',
  searxng: 'backend.webConfig.displayName.searxng',
  http: 'backend.webConfig.displayName.http',
};

function summarized(row: Provider, context: WebContext, global: LayerView, redact: Redactor,
  configOrigin: WebProviderSummary['configOrigin']): WebProviderSummary {
  const { apiKey: _key, ...fields } = row;
  const visible = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, typeof value === 'string' ? redactWebText(value, redact) : value])) as Omit<Provider, 'apiKey'>;
  // Parsed JSON may contain escaped characters and span multiple lexical strings.
  if (row.requestTemplate && visible.requestTemplate === row.requestTemplate) {
    try { assertPublicFields(row, redact); } catch { visible.requestTemplate = REDACTED; }
  }
  const { key, envDetected, authorizationRequired } = providerCredential(context, global, row);
  const configured = key !== undefined;
  const displayNameKey = configOrigin === 'builtin' && visible.displayName === row.displayName ? DISPLAY_NAME_KEYS[row.id] : undefined;
  return { ...visible, configOrigin,
    ...(displayNameKey === undefined ? {} : { displayName_i18n: uiI18n(displayNameKey) }),
    credential: { configured, ...(configured ? { keyPreview: MASK } : {}),
    ...(row.apiKeyEnv ? { envVar: redactWebText(row.apiKeyEnv, redact) } : {}),
    envDetected, literalSaved: row.apiKey !== undefined, ...(authorizationRequired ? { authorizationRequired } : {}),
    ...(configOrigin === 'global' && protectedBinding(row, global) ? { protectedBinding: true } : {}) },
    ...(findPreset(row.kind, row.id) ? { preset: true } : {}) };
}

export function listWebConfig(context: WebContext, scope: ConfigScope): WebConfig {
  if (scope !== 'global' && scope !== 'workspace') invalid('Invalid Web configuration scope.', 'backend.webConfig.error.scope');
  const global = readLayer(context, 'global');
  const project = readLayer(context, 'workspace', scope === 'global');
  const layer = scope === 'global' ? global : mergeLayers(global, project);
  const redact = layerRedactor(context, global, project, layer, modelRedactor(context, identity, true));
  const routes: WebRoutes = { ...ROUTES, ...layer.routes };
  const summarizeKind = (kind: WebKind): WebProviderSummary[] => allProviders(kind, layer).map((row) => {
    const configOrigin = scope === 'workspace' && project[kind].has(row.id) ? 'workspace'
      : global[kind].has(row.id) ? 'global' : 'builtin';
    return summarized(row, context, global, redact, configOrigin);
  });
  return { search: summarizeKind('search'), fetch: summarizeKind('fetch'),
    routes: {
      search: redactWebText(routes.search, redact),
      fetch: redactWebText(routes.fetch, redact),
      fallback: routes.fallback,
      allowProxyFakeIpWebFetch: routes.allowProxyFakeIpWebFetch,
    } };
}
function originMatches(row: Provider, previous: Provider): boolean {
  return new URL(previous.endpoint).origin === new URL(row.endpoint).origin;
}
function assertAllowedBinding(global: LayerView, row: Provider, previous?: Provider): void {
  if (bindingAllowed(global, row)) return;
  if (previous && !originMatches(row, previous) && sameEnv(row.apiKeyEnv, previous.apiKeyEnv)) {
    invalid('Confirmation in protected global Web settings is required when changing the Web provider origin.', 'backend.webConfig.error.confirmOriginChange');
  }
  invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
}
function retainEnvOptOut(row: Provider, input: unknown, prior: Provider | undefined): void {
  if (row.authType !== 'none' && prior?.apiKeyEnv === '' && own(input, 'apiKeyEnv') === undefined) row.apiKeyEnv = '';
}
function protectedBinding(row: Provider | undefined, stored?: LayerView): boolean {
  if (!row) return false;
  // A legacy preset with an inferred ENV at a changed endpoint has no custom
  // authorization to protect. Only an explicit saved binding can establish it.
  return Boolean(row.apiKey || row.reuseDeepSeekKey || (row.apiKeyEnv && !sameEnv(row.apiKeyEnv, presetTarget(row)?.apiKeyEnv) &&
    (!stored || globalEnvBinding(stored, row))));
}
function assertGlobalWrite(global: LayerView, row: Provider, prior: Provider | undefined): void {
  // Choosing the global settings scope is not proof of the user's authorization.
  // Neither add, revoke, nor retarget a protected binding through this API.
  if ((protectedBinding(row) || protectedBinding(prior, global)) && (!prior || !sameTarget(row, prior) ||
    row.apiKey !== prior.apiKey || Boolean(row.reuseDeepSeekKey) !== Boolean(prior.reuseDeepSeekKey) ||
    envName(row.apiKeyEnv ?? '') !== envName(prior.apiKeyEnv ?? ''))) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
}
function documentOf(layer: Layer): JsonObject {
  const stored = (kind: WebKind) => [...layer[kind].values()].map((row) => layer.originals.get(row) ?? row);
  const document = { search: stored('search'), fetch: stored('fetch'), routes: layer.routes };
  if (layer.search.size > MAX_ROWS || layer.fetch.size > MAX_ROWS || Buffer.byteLength(JSON.stringify(document)) > MAX_FILE_BYTES) {
    invalid('Web settings contain too many providers or the file is too large.', 'backend.webConfig.error.saveSize');
  }
  return document;
}
async function changeLayer(context: WebContext, scope: ConfigScope, update: (layer: Layer, other: LayerView) => void): Promise<WebConfig> {
  try {
    await configFiles(context, scope).update(FILE, (document) => {
      const layer = readDocument(document);
      const other = readLayer(context, scope === 'workspace' ? 'global' : 'workspace', scope === 'global');
      update(layer, other);
      return documentOf(layer);
    });
  } catch (error) {
    if (error instanceof TeamError) throw error;
    return invalid('Unable to save Web settings safely.', 'backend.webConfig.error.saveSafely');
  }
  return listWebConfig(context, scope);
}
export async function saveWebConfig(context: WebContext, scope: ConfigScope, change: WebConfigChange): Promise<WebConfig> {
  if (!isRecord(change)) invalid('Web settings change must be an object.', 'backend.webConfig.error.changeObject');
  const input = own(change, 'provider');
  const provider = input === undefined ? undefined : normalizeProvider(input);
  const clear = bool(own(input, 'clearKey'));
  const routes = parseRoutes(own(change, 'routes'));
  if (clear && provider?.apiKey) invalid('Choose either a new Web API key or clear the saved key.', 'backend.webConfig.error.chooseCredential');
  return changeLayer(context, scope, (layer, other) => {
    const [global, project] = scope === 'global' ? [layer, other] : [other, layer];
    const literal = suppliedLiteral(input);
    const effective = scope === 'global' ? mergeLayers(global, emptyLayer()) : mergeLayers(global, project);
    let key: string | undefined;
    if (provider) {
      const local = layer[provider.kind].get(provider.id);
      const prior = local ?? (scope === 'workspace' ? other[provider.kind].get(provider.id) : undefined);
      retainEnvOptOut(provider, input, prior);
      assertAllowedBinding(global, provider, prior);
      // Saving a workspace override must never copy a global literal. An existing
      // workspace-local key can still be retained for same-origin workspace edits.
      if (!clear && provider.authType !== 'none' && provider.apiKey === undefined && local?.apiKey &&
        (scope === 'global' ? sameTarget(provider, local) : originMatches(provider, local))) provider.apiKey = local.apiKey;
      if (scope === 'global') assertGlobalWrite(global, provider, local);
      // Check model reuse before any broader redaction. The operator's model
      // binding alone cannot authorize a new Web ENV destination.
      if (provider.reuseDeepSeekKey) {
        const credential = providerCredential(context, global, provider);
        if (credential.authorizationRequired) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
        key = credential.key;
      }
      effective[provider.kind].set(provider.id, provider);
    }
    for (const kind of KINDS) if (routes[kind] !== undefined) {
      const selected = allProviders(kind, effective).find(({ id }) => id === routes[kind]);
      if (selected && providerCredential(context, global, selected).authorizationRequired) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
    }
    const redact = layerRedactor(context, global, project, effective, modelRedactor(context, identity, true), [literal, key]);
    if (provider) assertPublicFields(provider, redact);
    for (const key of KINDS) if (routes[key] !== undefined && hasWebCredential(routes[key]!, redact)) {
      invalid('Keep credentials out of Web routes.', 'backend.webConfig.error.routeCredential');
    }
    if (provider) layer[provider.kind].set(provider.id, provider);
    layer.routes = { ...layer.routes, ...routes };
  });
}
export async function deleteWebProvider(context: WebContext, scope: ConfigScope, kind: WebKind, id: string): Promise<WebConfig> {
  kind = normalizeKind(kind);
  id = normalizeId(id);
  if (id === 'auto' || id === 'http') invalid('The built-in Web route cannot be deleted.', 'backend.webConfig.error.builtinRouteDelete');
  return changeLayer(context, scope, (layer) => {
    if (scope === 'global' && protectedBinding(layer[kind].get(id), layer)) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
    modelRedactor(context, identity, true);
    layer[kind].delete(id);
    if (layer.routes[kind] === id) delete layer.routes[kind];
  });
}

function substitute(value: string, input: InputValues): string | number {
  if (value === '{{count}}') return input.count ?? 5;
  return value.replace(/\{\{(query|count|url)\}\}/gu, (_match, name: keyof InputValues) => String(input[name] ?? ''));
}
function render(part: TemplateData, input: InputValues): TemplateData {
  if (typeof part === 'string') return substitute(part, input);
  if (Array.isArray(part)) return part.map((entry) => render(entry, input));
  if (part !== null && typeof part === 'object') {
    return Object.fromEntries(Object.entries(part).map(([key, value]) => [key, render(value, input)]));
  }
  return part;
}
function defaultInput(row: Provider, values: { query?: string; count?: number | string; url?: string }): JsonObject {
  if (row.kind === 'fetch') return { url: values.url };
  const { query, count } = values;
  switch (row.id) {
    case 'bocha': if (row.method === 'POST') return { query, count, summary: true }; break;
    case 'anysearch': if (row.method === 'POST') return { query, max_results: count }; break;
    case 'deepseek': if (row.method === 'POST') return { query, count, need_content: true }; break;
    case 'tavily': if (row.method === 'POST') return { query, max_results: count }; break;
    case 'brave': if (row.method === 'GET') return { q: query, count }; break;
    case 'searxng': if (row.method === 'GET') return { q: query }; break;
  }
  return { query, count };
}
async function callProvider(row: Provider, key: string | undefined, input: InputValues, redact: Redactor,
  signal: AbortSignal | undefined, request: ConfiguredJsonRequest): Promise<unknown> {
  if (signal?.aborted) invalid('Web provider test or request was cancelled.', 'backend.webConfig.error.requestCancelled');
  assertPublicFields(row, redact);
  if (row.authType !== 'none' && key === undefined) invalid('Web provider has no configured credential.', 'backend.webConfig.error.missingCredential');
  const endpoint = new URL(row.endpoint);
  const params = [...endpoint.searchParams];
  if (params.some(([, param]) => /\{\{/u.test(param))) {
    endpoint.search = '';
    for (const [name, value] of params) endpoint.searchParams.append(name, String(substitute(value, input)));
  }
  const payload = row.requestTemplate ? render(parseTemplate(row.requestTemplate, row.kind, row.method), input) : defaultInput(row, input);
  checkTemplateFields(input, redact);
  checkTemplateFields(payload, redact);
  let body: unknown;
  if (row.method === 'POST') {
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_EXPANDED_BYTES) invalid('Expanded Web request is too large.', 'backend.webConfig.error.expandedSize');
    body = payload;
  } else if (row.requestTemplate || !params.some(([, param]) => /\{\{/u.test(param))) {
    for (const [name, value] of Object.entries(payload as JsonObject)) endpoint.searchParams.set(name, String(value));
  }
  // The template can only write parsed values, never a different origin or path.
  // Check before adding the one credential the operator explicitly opted to send.
  if (hasWebCredential(endpoint.href, redact)) invalid('Web request URL contains credentials outside its configured authentication.', 'backend.webConfig.error.requestUrlCredential');
  const headers: Record<string, string> = Object.create(null);
  if (key !== undefined) {
    if (row.authType === 'bearer') headers.Authorization = `Bearer ${key}`;
    if (row.authType === 'header') headers[row.authName!] = key;
    if (row.authType === 'query') {
      // The official Tavily POST preset accepts api_key in its JSON payload.
      if (tavilyBodyAuth(row)) {
        body = { ...(body as JsonObject), api_key: key };
      } else endpoint.searchParams.set(row.authName!, key);
    }
  }
  if (endpoint.href.length > MAX_WEB_URL_LENGTH) invalid('Expanded Web provider URL is too long.', 'backend.webConfig.error.expandedUrlLength');
  try {
    return await request(endpoint, { method: row.method, headers, body, signal });
  } catch (error) {
    // Do not propagate raw client errors or uncommitted credentials. The
    // transport diagnostic carries only a fixed category and optional status.
    if (error instanceof ConfiguredJsonError) throw error;
    if (signal?.aborted) return invalid('Web provider test or request was cancelled.', 'backend.webConfig.error.requestCancelled');
    return invalid('Web provider request failed. Check the endpoint and credential settings.', 'backend.webConfig.error.requestFailed');
  }
}

const RESULT_ALTERNATIVES: Readonly<Record<string, readonly string[]>> = {
  bocha: ['webPages.value'],
};
const CONTENT_ALTERNATIVES: Readonly<Record<string, readonly string[]>> = {
  deepseek: ['data.markdown', 'content', 'data.content'],
  anysearch: ['data.markdown', 'data.text', 'content', 'markdown'],
};
export interface WebSearchResult { title: string; url: string; snippet: string; published?: string }
function textField(source: unknown, paths: readonly (string | undefined)[]): string | undefined {
  for (const path of paths) {
    const value = fieldAt(source, path);
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}
function safeResultUrl(value: string, redact: Redactor): string | undefined {
  if (value.length > MAX_WEB_URL_LENGTH || !/^https?:\/\/[^/?#]+/iu.test(value) || /[\\\u0000- \u007f]/u.test(value) ||
    /^https?:\/\/[^/?#]*@/iu.test(value) || hasWebUrlCredential(value, redact)) return undefined;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
    const family = isIP(host);
    if (url.username || url.password || url.port || hasWebUrlCredential(url.href, redact) ||
      (family ? !isPublicAddress(host, family) : !host.includes('.') || /(?:\.(?:localhost|local|internal|lan|onion)|\.home\.arpa)$/iu.test(host))) {
      return undefined;
    }
    return url.href;
  } catch { return undefined; }
}
function extractSearch(row: Provider, response: unknown, count: number, redact: Redactor): WebSearchResult[] {
  const builtin = findPreset('search', row.id);
  const paths = row.resultsPath ? [row.resultsPath] : [builtin?.resultsPath, ...((builtin && RESULT_ALTERNATIVES[row.id]) ?? [])];
  if (row.resultsPath && row.resultsPath === builtin?.resultsPath) paths.push(...(RESULT_ALTERNATIVES[row.id] ?? []));
  let rows: unknown[] | undefined;
  for (const path of paths) {
    const found = fieldAt(response, path);
    if (Array.isArray(found)) { rows = found; break; }
  }
  if (rows === undefined) invalid('Web search response did not contain the configured results array.', 'backend.webConfig.error.searchResults');
  const results: WebSearchResult[] = [];
  for (let index = 0; index < Math.min(rows.length, MAX_RESULT_ROWS) && results.length < count; index++) {
    const entry = own(rows, String(index));
    const rawUrl = textField(entry, [row.urlField ?? builtin?.urlField ?? 'url']);
    const url = rawUrl === undefined ? undefined : safeResultUrl(rawUrl.trim(), redact);
    if (!url) continue;
    const title = textField(entry, row.titleField ? [row.titleField] : [builtin?.titleField, 'title', 'name']) ?? url;
    const snippet = textField(entry, row.snippetField ? [row.snippetField] : [builtin?.snippetField, 'snippet', 'summary', 'description', 'content']) ?? '';
    const published = textField(entry, [row.publishedField ?? builtin?.publishedField]);
    results.push({ title: redactWebText(title, redact).trim().slice(0, 300), url,
      snippet: redactWebText(snippet, redact).trim().slice(0, 1000),
      ...(published ? { published: redactWebText(published, redact).trim().slice(0, 80) } : {}) });
  }
  if (rows.length !== 0 && results.length === 0) invalid('Web search response did not contain any usable result URLs.', 'backend.webConfig.error.searchResultUrls');
  return results;
}
function extractFetch(row: Provider, response: unknown, redact: Redactor): string {
  const builtin = findPreset('fetch', row.id);
  const paths = [row.contentPath ?? builtin?.contentPath];
  if (builtin && (!row.contentPath || row.contentPath === builtin.contentPath)) paths.push(...(CONTENT_ALTERNATIVES[row.id] ?? []));
  const body = textField(response, paths);
  if (body === undefined) invalid('Web fetch response did not contain the configured content text.', 'backend.webConfig.error.fetchContent');
  return redactWebText(body, redact);
}

interface RuntimeRoute { provider?: string; redact: Redactor; authorizationRequired?: true }
interface SearchRoute extends RuntimeRoute { search?: (query: string, count: number, signal?: AbortSignal) => Promise<WebSearchResult[]> }
interface FetchRoute extends RuntimeRoute {
  fetch?: (url: string, signal?: AbortSignal) => Promise<string>;
  assertCurrent?: () => void;
  fallback: boolean; direct: boolean; allowProxyFakeIpWebFetch: boolean;
}
function resolveRoute(context: WebContext, kind: WebKind, previous: Redactor, withRedaction = true) {
  const global = readLayer(context, 'global', true);
  const project = readLayer(context, 'workspace', true);
  const layer = mergeLayers(global, project);
  const routes: WebRoutes = { ...ROUTES, ...layer.routes };
  const id = routes[kind];
  const candidates = allProviders(kind, layer);
  const selected = id === 'auto' ? candidates.filter((row) => row.enabled && row.id !== 'http') : candidates.filter((row) => row.id === id);
  let denied = false;
  let route: { row: Provider; key?: string } | undefined;
  for (const row of selected) {
    if (!bindingAllowed(global, row)) { denied = true; continue; }
    if (!row.enabled) continue;
    const { key, authorizationRequired } = providerCredential(context, global, row);
    if (authorizationRequired) { denied = true; continue; }
    if (row.authType === 'none' || key !== undefined) { route = { row, key }; break; }
  }
  if (!route && denied) return { routes, redact: previous, authorizationRequired: true as const };
  if (!route && id === 'auto' && kind === 'fetch') route = { row: candidates.find((row) => row.id === 'http')! };
  if (!withRedaction) return { route, routes, redact: previous };
  const redact = layerRedactor(context, global, project, layer, modelRedactor(context, previous, Boolean(route && route.row.id !== 'http')), [route?.key]);
  return { route, routes, redact };
}
export function resolveWebSearch(context: WebContext, previous: Redactor, request = requestConfiguredJson): SearchRoute {
  const { route, redact, authorizationRequired } = resolveRoute(context, 'search', previous);
  if (!route) return { redact, authorizationRequired };
  const { row, key } = route;
  return { provider: redactWebText(row.id, redact), redact, search: async (query, count, signal) =>
    extractSearch(row, await callProvider(row, key, { query, count }, redact, signal, request), count, redact) };
}
export function resolveWebFetch(context: WebContext, previous: Redactor, request = requestConfiguredJson): FetchRoute {
  const { route, routes, redact, authorizationRequired } = resolveRoute(context, 'fetch', previous);
  const fallback = routes.fallback;
  const allowProxyFakeIpWebFetch = routes.allowProxyFakeIpWebFetch;
  if (!route) return { redact, fallback: fallback && !authorizationRequired, direct: false, allowProxyFakeIpWebFetch, authorizationRequired };
  const { row, key } = route;
  if (row.id === 'http') return { redact, fallback, direct: true, allowProxyFakeIpWebFetch };
  // Target DNS validation may suspend the caller. Never dispatch (or fall back
  // after a network failure) with a stale selection or revoked saved binding.
  const assertCurrent = () => {
    const ref = () => new WebFetchError('web_fetch_authorization_required',
      'The selected Web fetch route changed or requires confirmation in protected global Web settings.');
    let latest: ReturnType<typeof resolveRoute>;
    try { latest = resolveRoute(context, 'fetch', previous, false); } catch { throw ref(); }
    const current = latest.route;
    if (!current || !sameTarget(row, current.row) || key !== current.key ||
      envName(row.apiKeyEnv ?? '') !== envName(current.row.apiKeyEnv ?? '') ||
      row.apiKey !== current.row.apiKey || row.reuseDeepSeekKey !== current.row.reuseDeepSeekKey ||
      (fallback && !latest.routes.fallback)) throw ref();
  };
  return { provider: redactWebText(row.id, redact), redact, fallback, direct: false, allowProxyFakeIpWebFetch, assertCurrent,
    fetch: async (url, signal) => {
      assertCurrent();
      return extractFetch(row, await callProvider(row, key, { url }, redact, signal, request), redact);
    } };
}

export async function testWebProvider(context: WebContext, scope: ConfigScope, draft: WebDraft, signal?: AbortSignal,
  request = requestConfiguredJson, dependencies?: PublicFetchDependencies): Promise<{ ok: true; count: number }> {
  if (scope !== 'global' && scope !== 'workspace') invalid('Invalid Web configuration scope.', 'backend.webConfig.error.scope');
  if (signal?.aborted) invalid('Web provider test was cancelled.', 'backend.webConfig.error.testCancelled');
  if (draft?.kind === 'fetch' && draft.id === 'http') {
    const global = readLayer(context, 'global', true);
    const project = readLayer(context, 'workspace', true);
    const merged = scope === 'global' ? global : mergeLayers(global, project);
    const allowProxyFakeIp = { ...ROUTES, ...merged.routes }.allowProxyFakeIpWebFetch;
    try {
      await fetchPublicPage(EXAMPLE_URL, createWebRedactor(context, identity), signal, dependencies, {
        allowProxyFakeIp,
        env: context.env,
      });
      return { ok: true, count: 1 };
    } catch { return invalid('Direct Web fetch test could not fetch the public probe page.', 'backend.webConfig.error.probePage'); }
  }
  const row = normalizeProvider(draft);
  const global = readLayer(context, 'global');
  const project = readLayer(context, 'workspace', scope === 'global');
  const layer = scope === 'global' ? global : mergeLayers(global, project);
  const prior = layer[row.kind].get(row.id);
  const clear = bool(own(draft, 'clearKey'));
  if (clear && row.apiKey) invalid('Choose either a new Web API key or clear the saved key.', 'backend.webConfig.error.chooseCredential');
  retainEnvOptOut(row, draft, prior);
  assertAllowedBinding(global, row, prior);
  if (prior?.apiKey && !clear && row.apiKey === undefined && row.authType !== 'none') {
    if (!sameTarget(row, prior)) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
    row.apiKey = prior.apiKey;
  }
  const { key, authorizationRequired } = providerCredential(context, global, row);
  if (authorizationRequired) invalid(AUTHORIZATION_REQUIRED, 'backend.webConfig.error.authorizationRequired');
  const redact = layerRedactor(context, global, project, layer, modelRedactor(context, identity, true),
    [key, row.apiKey, suppliedLiteral(draft), readEnvKey(context, row.apiKeyEnv)]);
  if (row.kind === 'search') {
    const data = await callProvider(row, key, { query: EXAMPLE_QUERY, count: 1 }, redact, signal, request);
    return { ok: true, count: extractSearch(row, data, 1, redact).length };
  }
  // This settings-only probe sends a fixed public URL to the operator-selected
  // service; it never connects to the probe URL here. Model-supplied fetch URLs
  // still go through the strict address guard in web-tools.ts.
  const data = await callProvider(row, key, { url: EXAMPLE_URL }, redact, signal, request);
  extractFetch(row, data, redact);
  return { ok: true, count: 1 };
}

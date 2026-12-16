import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfiguredJsonRequest } from '../src/external/configured-json.js';
import { saveModelProvider } from '../src/external/provider-settings.js';
import type { PublicFetchDependencies } from '../src/external/public-fetch.js';
import { createWebRedactor, deleteWebProvider, listWebConfig, saveWebConfig, testWebProvider as probe,
  type WebContext, type WebDraft } from '../src/external/web-config.js';
import { createWebTools } from '../src/external/web-tools.js';

const LITERAL = 'fixture-WebCredential!789';
const ENVIRONMENT = 'fixture-WebEnvironment!456';
const MODEL = 'fixture-ModelCredential!123';
const ENV_NAME = 'AGY_TEST_WEB_CREDENTIAL';
const URL = 'https://example.com/article';
const RESULT = { title: 'Article', name: 'Article', url: URL, snippet: 'Article preview' };
const roots: string[] = [];
const identity = (value: string) => value;
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(env: NodeJS.ProcessEnv = {}): WebContext {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-web-'));
  roots.push(root);
  const workspaceRoot = join(root, 'workspace');
  const home = join(root, 'home');
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  return { workspaceRoot, home, env };
}
function settingsFile(context: WebContext, global = false): string {
  return global ? join(context.home!, '.gemini', 'config', 'agent-team', 'web-tools.json')
    : join(context.workspaceRoot, '.agent-team', 'web-tools.json');
}
function provider(patch: Partial<WebDraft> = {}): WebDraft {
  return { kind: 'search', id: 'custom', displayName: 'Fixture search', endpoint: 'https://search.example.test/find',
    method: 'POST', authType: 'none', resultsPath: 'data.matches', ...patch };
}
function fetchProvider(patch: Partial<WebDraft> = {}): WebDraft {
  return { kind: 'fetch', id: 'reader', displayName: 'Fixture reader', endpoint: 'https://reader.example.test/read',
    method: 'POST', authType: 'none', contentPath: 'data.page.text', ...patch };
}
function builtIn(context: WebContext, kind: 'search' | 'fetch', id: string, patch: Partial<WebDraft> = {}): WebDraft {
  const { credential: _credential, preset: _preset, configOrigin: _origin, ...row } = listWebConfig(context, 'workspace')[kind].find((value) => value.id === id)!;
  return { ...row, enabled: true, ...patch };
}
function mockNetwork(text = 'fallback content') {
  const lookup = vi.fn<PublicFetchDependencies['lookup']>().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  const request = vi.fn<PublicFetchDependencies['request']>((_protocol, _options, onResponse) => {
    const res = Object.assign(Readable.from([Buffer.from(text)]), { statusCode: 200, headers: { 'content-type': 'text/plain' } });
    return Object.assign(new EventEmitter(), { end: () => onResponse(res as unknown as IncomingMessage) }) as unknown as ClientRequest;
  });
  return { lookup, request };
}
function mount(context: WebContext, request: ConfiguredJsonRequest, network = mockNetwork()) {
  const tools = createWebTools({ ...context, redact: identity, allowedTools: ['web_search', 'web_fetch'], requestConfiguredJson: request }, network);
  return { search: tools.find((tool) => tool.name === 'web_search')!, fetch: tools.find((tool) => tool.name === 'web_fetch')! };
}

describe('scoped Web provider settings', () => {
  it('publishes disabled presets and never implicitly activates credentials', async () => {
    const context = fixture({ DEEPSEEK_API_KEY: ENVIRONMENT });
    const config = listWebConfig(context, 'workspace');
    expect(config.routes).toEqual({ search: 'auto', fetch: 'http', fallback: false, allowProxyFakeIpWebFetch: true });
    expect(config.search.map((row) => row.id)).toEqual(['bocha', 'anysearch', 'deepseek', 'tavily', 'brave', 'searxng']);
    expect(config.fetch.map((row) => row.id)).toEqual(['http', 'deepseek', 'anysearch']);
    expect(config.fetch[0]).toMatchObject({ enabled: true, preset: true, configOrigin: 'builtin', authType: 'none' });
    expect(config.search.find((row) => row.id === 'deepseek')).toMatchObject({ enabled: false, configOrigin: 'builtin',
      credential: { configured: true, envDetected: true, literalSaved: false } });
    const request = vi.fn<ConfiguredJsonRequest>();
    const network = mockNetwork();
    const { fetch, search } = mount(context, request, network);
    expect((await search.execute('id', { query: 'fixture text' })).details.error.code).toBe('web_search_unconfigured');
    expect((await fetch.execute('id', { url: URL })).details).toMatchObject({ url: URL, status: 200 });
    expect(network.request).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it('distinguishes indiscernible disabled preset overrides by kind and scope without persisting summary fields', async () => {
    const context = fixture();
    const search = builtIn(context, 'search', 'anysearch', { enabled: false });
    const fetch = builtIn(context, 'fetch', 'anysearch', { enabled: false });
    const row = (scope: 'global' | 'workspace', kind: 'search' | 'fetch') => listWebConfig(context, scope)[kind]
      .find(({ id }) => id === 'anysearch');
    for (const kind of ['search', 'fetch'] as const) {
      expect(row('workspace', kind)).toMatchObject({ preset: true, configOrigin: 'builtin', enabled: false,
        credential: { configured: false, literalSaved: false } });
    }
    await saveWebConfig(context, 'global', { provider: search });
    await saveWebConfig(context, 'workspace', { provider: fetch });
    expect(row('global', 'search')).toMatchObject({ preset: true, configOrigin: 'global', enabled: false });
    expect(row('workspace', 'search')).toMatchObject({ preset: true, configOrigin: 'global', enabled: false });
    expect(row('global', 'fetch')).toMatchObject({ preset: true, configOrigin: 'builtin', enabled: false });
    expect(row('workspace', 'fetch')).toMatchObject({ preset: true, configOrigin: 'workspace', enabled: false });
    await saveWebConfig(context, 'workspace', { provider: search });
    expect(row('workspace', 'search')).toMatchObject({ preset: true, configOrigin: 'workspace', enabled: false });
    for (const global of [true, false]) {
      const stored = readFileSync(settingsFile(context, global), 'utf8');
      expect(stored).not.toMatch(/"(?:preset|configOrigin|credential|literalSaved)"/u);
    }
    await deleteWebProvider(context, 'workspace', 'search', 'anysearch');
    expect(row('workspace', 'search')).toMatchObject({ configOrigin: 'global', enabled: false });
    await deleteWebProvider(context, 'global', 'search', 'anysearch');
    expect(row('workspace', 'search')).toMatchObject({ configOrigin: 'builtin', enabled: false });
    expect(row('workspace', 'fetch')).toMatchObject({ configOrigin: 'workspace', enabled: false });
  });

  it('merges per-provider and per-route overrides and reveals global settings after deleting a workspace row', async () => {
    const context = fixture();
    await saveWebConfig(context, 'global', { provider: provider({ displayName: 'Global search' }), routes: { search: 'custom', fallback: true, allowProxyFakeIpWebFetch: false } });
    await saveWebConfig(context, 'workspace', { provider: provider({ displayName: 'Workspace search', enabled: false }), routes: { fallback: false, allowProxyFakeIpWebFetch: true } });
    await saveWebConfig(context, 'global', { provider: fetchProvider(), routes: { fetch: 'reader' } });
    const global = listWebConfig(context, 'global');
    const project = listWebConfig(context, 'workspace');
    expect(global.routes).toEqual({ search: 'custom', fetch: 'reader', fallback: true, allowProxyFakeIpWebFetch: false });
    expect(project.routes).toEqual({ search: 'custom', fetch: 'reader', fallback: false, allowProxyFakeIpWebFetch: true });
    expect(global.search.find((row) => row.id === 'custom')).toMatchObject({ displayName: 'Global search', configOrigin: 'global', enabled: true });
    expect(project.search.find((row) => row.id === 'custom')).toMatchObject({ displayName: 'Workspace search', configOrigin: 'workspace', enabled: false });
    expect(project.fetch.find((row) => row.id === 'reader')).toMatchObject({ configOrigin: 'global' });
    expect((await deleteWebProvider(context, 'workspace', 'search', 'custom')).search.find((row) => row.id === 'custom'))
      .toMatchObject({ displayName: 'Global search', configOrigin: 'global' });
    expect((await deleteWebProvider(context, 'global', 'search', 'custom')).routes.search).toBe('auto');
  });

  it('writes a masked credential, keeps an empty update only on the saved origin and scope, then supports clearing', async () => {
    const context = fixture({ [ENV_NAME]: ENVIRONMENT });
    const first = provider({ authType: 'bearer', apiKey: LITERAL });
    await saveWebConfig(context, 'workspace', { provider: first });
    const same = await saveWebConfig(context, 'workspace', { provider: { ...first, endpoint: 'https://SEARCH.example.test:443/new', apiKey: '' } });
    expect(same.search.find((row) => row.id === 'custom')?.credential)
      .toEqual({ configured: true, keyPreview: '••••••••', envDetected: false, literalSaved: true });
    expect(JSON.stringify(same)).not.toContain(LITERAL);
    const file = settingsFile(context);
    expect(readFileSync(file, 'utf8')).toContain(LITERAL);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const environmentOnly = await saveWebConfig(context, 'global', { provider: { ...first, apiKey: '', apiKeyEnv: ENV_NAME } });
    expect(environmentOnly.search.find((row) => row.id === 'custom')).toMatchObject({ configOrigin: 'global',
      credential: { configured: true, envDetected: true, literalSaved: false } });
    expect(JSON.stringify(environmentOnly)).not.toContain(ENVIRONMENT);
    await expect(saveWebConfig(context, 'global', { provider: { ...first, apiKey: '', apiKeyEnv: ENV_NAME, endpoint: 'https://other.example.test' } })).rejects.toThrow(/changing the Web provider origin/u);
    await saveWebConfig(context, 'workspace', { provider: { ...first, apiKey: '', endpoint: 'https://other.example.test' } });
    expect(readFileSync(file, 'utf8')).not.toContain(LITERAL);
    await saveWebConfig(context, 'workspace', { provider: { ...first, apiKey: 'fresh-fixture-key!987' } });
    const clear = await saveWebConfig(context, 'workspace', { provider: { ...first, apiKey: '', clearKey: true } });
    expect(clear.search.find((row) => row.id === 'custom')?.credential).toEqual({ configured: false, envDetected: false, literalSaved: false });
    expect(createWebRedactor(context, identity)(ENVIRONMENT)).not.toContain(ENVIRONMENT);
  });

  it('can test an inherited literal but never copies it when saving a workspace override', async () => {
    const context = fixture();
    const draft = provider({ authType: 'bearer' });
    await saveWebConfig(context, 'global', { provider: { ...draft, apiKey: LITERAL } });
    const inherited = listWebConfig(context, 'workspace');
    expect(inherited.search.find((row) => row.id === 'custom')).toMatchObject({ configOrigin: 'global',
      credential: { configured: true, literalSaved: true, envDetected: false } });
    expect(JSON.stringify(inherited)).not.toContain(LITERAL);
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ data: { matches: [RESULT] } });
    await expect(probe(context, 'workspace', draft, undefined, request)).resolves.toEqual({ ok: true, count: 1 });
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({ Authorization: `Bearer ${LITERAL}` });
    expect(existsSync(settingsFile(context))).toBe(false);
    const project = await saveWebConfig(context, 'workspace', { provider: draft });
    expect(project.search.find((row) => row.id === 'custom')).toMatchObject({ configOrigin: 'workspace',
      credential: { configured: false, literalSaved: false } });
    expect(JSON.stringify(project)).not.toContain(LITERAL);
    expect(readFileSync(settingsFile(context, true), 'utf8')).toContain(LITERAL);
    expect(readFileSync(settingsFile(context), 'utf8')).not.toContain(LITERAL);
    await expect(probe(context, 'workspace', draft, undefined, request)).rejects.toThrow(/no configured credential/u);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects public copies of saved model keys, Web keys, and system transport headers', async () => {
    const context = fixture({ [ENV_NAME]: ENVIRONMENT });
    await saveModelProvider(context, 'global', { id: 'test', displayName: 'Fixture model', baseUrl: 'https://model.example.test/v1',
      apiKey: MODEL, protocol: 'openai-completions' });
    const enc = Buffer.from(LITERAL).toString('hex').replace(/../gu, '%$&');
    for (const patch of [
      { apiKey: LITERAL, authType: 'bearer', displayName: `Copy ${LITERAL}` },
      { apiKey: LITERAL, authType: 'bearer', endpoint: `https://search.example.test/${enc}` },
      { apiKeyEnv: ENV_NAME, authType: 'bearer', requestTemplate: JSON.stringify({ value: ENVIRONMENT }) },
      { displayName: `Copy ${MODEL}` },
      { requestTemplate: JSON.stringify({ value: MODEL }).replace('!', '\\u0021') },
      { apiKey: LITERAL, authType: 'none', displayName: `Ignored ${LITERAL}` },
      { apiKey: LITERAL, authType: 'bearer', endpoint: 'http://127.0.0.1:8080', requestTemplate: JSON.stringify({ q: LITERAL }) },
      { requestTemplate: JSON.stringify({ body: { access_token: 'unsaved' } }) },
      { endpoint: 'http://remote.example.test/find' },
      { endpoint: 'https://user:guess@remote.example.test/find' },
      { endpoint: 'https://remote.example.test/find?signature=unsaved' },
      ...['Host', 'Authorization', 'Content-Length', 'Transfer-Encoding', 'Cookie', 'X-Forwarded-Host'].map((authName) => ({
        authType: 'header', authName, apiKey: LITERAL,
      })),
    ] as Partial<WebDraft>[]) {
      const request = vi.fn<ConfiguredJsonRequest>();
      const draft = provider(patch);
      await expect(saveWebConfig(context, 'workspace', { provider: draft })).rejects.toThrow();
      await expect(probe(context, 'workspace', draft, undefined, request)).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();
    }
    const file = settingsFile(context);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ search: [provider({ displayName: MODEL, requestTemplate: JSON.stringify({ q: MODEL }) }),
      provider({ id: 'legacy-loopback', endpoint: 'http://localhost:8080', displayName: LITERAL, apiKey: LITERAL })] }));
    const listed = JSON.stringify(listWebConfig(context, 'workspace'));
    for (const secret of [MODEL, LITERAL]) expect(listed).not.toContain(secret);
  });

  it('discards all credential settings on loopback and sends an unauthenticated fixed probe', async () => {
    const context = fixture({ [ENV_NAME]: ENVIRONMENT });
    const row = builtIn(context, 'search', 'searxng', { authType: 'header', authName: 'X-Test-Key', apiKey: LITERAL, apiKeyEnv: ENV_NAME });
    const result = await saveWebConfig(context, 'workspace', { provider: row });
    expect(result.search.find((entry) => entry.id === 'searxng')).toMatchObject({ authType: 'none', credential: { configured: false, envDetected: false } });
    const file = readFileSync(settingsFile(context), 'utf8');
    for (const secret of [LITERAL, ENV_NAME, 'X-Test-Key']) expect(file).not.toContain(secret);
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ results: [RESULT] });
    await expect(probe(context, 'workspace', row, undefined, request)).resolves.toEqual({ ok: true, count: 1 });
    expect(request.mock.calls[0]![0].href).toBe('http://127.0.0.1:8080/search?format=json&q=Example+Domain');
    expect(request.mock.calls[0]![1]).toMatchObject({ method: 'GET', headers: {}, body: undefined });
  });

  it('bounds rows and fails closed on malformed configuration', async () => {
    const context = fixture();
    const file = settingsFile(context);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ search: Array.from({ length: 33 }, (_, i) => provider({ id: `p${i}` })) }));
    expect(() => listWebConfig(context, 'workspace')).toThrow(/too many providers/u);
    await expect(saveWebConfig(context, 'workspace', { routes: { search: 'custom' } })).rejects.toThrow(/too many providers/u);
    const request = vi.fn<ConfiguredJsonRequest>();
    expect((await mount(context, request).search.execute('id', { query: 'fixture' })).isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Web provider requests with offline transports', () => {
  it.each([
    ['bocha', { webPages: { value: [RESULT] } }, { query: 'Example Domain', count: 1, summary: true }],
    ['anysearch', { data: { results: [RESULT] } }, { query: 'Example Domain', max_results: 1 }],
    ['deepseek', { results: [RESULT] }, { query: 'Example Domain', count: 1, need_content: true }],
  ] as const)('builds and extracts the official %s search probe', async (id, payload, body) => {
    const context = fixture();
    const draft = builtIn(context, 'search', id, { apiKey: LITERAL });
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue(payload);
    await expect(probe(context, 'workspace', draft, undefined, request)).resolves.toEqual({ ok: true, count: 1 });
    expect(request.mock.calls[0]![0].href).toBe(draft.endpoint);
    expect(request.mock.calls[0]![1]).toMatchObject({ method: 'POST', body, headers: { Authorization: `Bearer ${LITERAL}` } });
  });

  it('maps Brave and Tavily authentication without exposing credential-bearing URLs', async () => {
    const context = fixture();
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValueOnce({ web: { results: [RESULT] } }).mockResolvedValueOnce({ results: [RESULT] });
    await probe(context, 'workspace', builtIn(context, 'search', 'brave', { apiKey: LITERAL }), undefined, request);
    await probe(context, 'workspace', builtIn(context, 'search', 'tavily', { apiKey: LITERAL }), undefined, request);
    expect(request.mock.calls[0]![0].searchParams.get('q')).toBe('Example Domain');
    expect(request.mock.calls[0]![1]?.headers).toEqual({ 'X-Subscription-Token': LITERAL });
    expect(request.mock.calls[1]![0].search).toBe('');
    expect(request.mock.calls[1]![1]?.body).toEqual({ query: 'Example Domain', max_results: 1, api_key: LITERAL });
  });

  it('substitutes custom GET values on a fixed endpoint and bounded own-property paths only', async () => {
    const context = fixture();
    const draft = provider({ method: 'GET', endpoint: 'https://search.example.test/find?from={{count}}', authType: 'query',
      authName: 'fixture_key', apiKey: LITERAL, requestTemplate: '{"keywords":"{{query}}","limit":"{{count}}"}',
      resultsPath: 'outer.pages.0.matches', titleField: 'fields.label', urlField: 'fields.link', snippetField: 'fields.text' });
    await saveWebConfig(context, 'workspace', { provider: draft, routes: { search: 'custom' } });
    const inherit = Object.create({ link: 'https://example.com/not-own' });
    const asset = { fields: { link: URL, label: `Visible ${LITERAL}`, text: 'Content' } };
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ outer: { pages: [{ matches: [{ fields: inherit }, asset] }] } });
    const query = 'sample "quoted" &next=literal #fragment {{count}}';
    const result = await mount(context, request).search.execute('id', { query, count: 2, neverSend: 'fixture private context' });
    const [endpoint, options] = request.mock.calls[0]!;
    expect(endpoint.origin + endpoint.pathname).toBe('https://search.example.test/find');
    expect(Object.fromEntries(endpoint.searchParams)).toEqual({ from: '2', keywords: query, limit: '2', fixture_key: LITERAL });
    expect(options).toMatchObject({ method: 'GET', body: undefined, headers: {} });
    expect(result.details.results).toEqual([{ title: 'Visible [redacted]', url: URL, snippet: 'Content' }]);
    expect(JSON.stringify(result)).not.toContain(LITERAL);
    expect(JSON.stringify([endpoint, options])).not.toContain('fixture private context');
  });

  it('uses typed POST templates and blocks both marked and known credentials in model queries and result URLs', async () => {
    const context = fixture();
    await saveWebConfig(context, 'workspace', { provider: provider({ authType: 'header', authName: 'X-Fixture', apiKey: LITERAL,
      requestTemplate: '{"q":"{{query}}","n":"{{count}}","flags":[true,null]}', }), routes: { search: 'custom' } });
    const raw = Buffer.from(LITERAL).toString('hex').replace(/../gu, '%$&');
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ data: { matches: [
      { ...RESULT, url: `https://example.com/${raw}` }, { ...RESULT, url: 'https://example.com/?key=1' },
      { ...RESULT, url: 'http://192.168.0.1/' }, { ...RESULT, snippet: `Echo ${raw}` },
    ] } });
    const { search } = mount(context, request);
    for (const query of [LITERAL, raw, 'masked [redacted] marker']) {
      expect((await search.execute('id', { query })).details.error.code).toBe('web_search_credentials');
    }
    expect(request).not.toHaveBeenCalled();
    const query = 'neither structure nor endpoint /?x=1';
    const result = await search.execute('id', { query, count: 4 });
    expect(request.mock.calls[0]![1]).toMatchObject({ method: 'POST', headers: { 'X-Fixture': LITERAL }, body: { q: query, n: 4, flags: [true, null] } });
    expect(result.details.results).toEqual([{ title: 'Article', url: URL, snippet: 'Echo [redacted]' }]);
    const upstreamFailure = vi.fn<ConfiguredJsonRequest>().mockRejectedValue(new Error(`echoed ${LITERAL}`));
    const error = await mount(context, upstreamFailure).search.execute('id', { query });
    expect(error.details.error.code).toBe('web_search_provider_error');
    expect(JSON.stringify(error)).not.toContain(LITERAL);
  });

  it('rejects unsafe template and path structures without contacting the endpoint', async () => {
    const context = fixture();
    const request = vi.fn<ConfiguredJsonRequest>();
    for (const patch of [
      { endpoint: 'https://search.example.test/{{query}}' },
      { endpoint: 'https://search.example.test/?{{query}}=constant' },
      { requestTemplate: '{"{{query}}": 1}' },
      { requestTemplate: '{"text":"{{url}}"}' },
      { requestTemplate: '{"__proto__": {"value": 1}}' },
      { requestTemplate: '{"n":1e500}' },
      { method: 'GET', requestTemplate: '{"nested":{"q":"{{query}}"}}' },
      { resultsPath: 'matches.constructor.values' },
      { resultsPath: 'a.b.c.d.e.f.g.h.i' },
    ] as Partial<WebDraft>[]) await expect(probe(context, 'workspace', provider(patch), undefined, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    const inherited = Object.create({ data: { matches: [RESULT] } });
    request.mockResolvedValue(inherited);
    await expect(probe(context, 'workspace', provider(), undefined, request)).rejects.toThrow(/configured results array/u);
  });

  it('sends only a normalized and DNS-validated public target to remote fetch providers', async () => {
    const context = fixture({ [ENV_NAME]: ENVIRONMENT });
    await saveWebConfig(context, 'workspace', { provider: fetchProvider({ authType: 'bearer', apiKeyEnv: ENV_NAME,
      requestTemplate: '{"target":"{{url}}"}' }), routes: { fetch: 'reader', fallback: true } });
    const network = mockNetwork();
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ data: { page: { text: `Fetched ${ENVIRONMENT}` } } });
    const { fetch } = mount(context, request, network);
    for (const url of ['http://127.0.0.1/', 'https://example.com/?key=1', `https://example.com/${ENVIRONMENT}`, 'https://example.com/%5Bredacted%5D']) {
      expect((await fetch.execute('id', { url })).isError).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
    network.lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
    expect((await fetch.execute('id', { url: 'https://private.example.test/' })).details.error.code).toBe('web_fetch_blocked_destination');
    expect(request).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
    const configResult = await fetch.execute('id', { url: 'https://EXAMPLE.com:443/article#fragment', hidden: 'never forwarded' });
    expect(network.lookup).toHaveBeenLastCalledWith('example.com.');
    expect(network.lookup.mock.invocationCallOrder.at(-1)!).toBeLessThan(request.mock.invocationCallOrder[0]!);
    expect(request.mock.calls[0]![1]).toMatchObject({ body: { target: URL }, headers: { Authorization: `Bearer ${ENVIRONMENT}` } });
    expect(configResult).toMatchObject({ details: { url: URL, provider: 'reader' }, content: [{ type: 'text', text: 'Fetched [redacted]' }] });
    expect(network.request).not.toHaveBeenCalled();
  });

  it('only falls back on opt-in remote failure and catches cancelled calls', async () => {
    const context = fixture();
    await saveWebConfig(context, 'workspace', { provider: fetchProvider(), routes: { fetch: 'reader' } });
    const request = vi.fn<ConfiguredJsonRequest>().mockRejectedValue(new Error(`Invalid response ${LITERAL}`));
    const network = mockNetwork();
    const { fetch } = mount(context, request, network);
    const error = await fetch.execute('id', { url: URL });
    expect(error.details.error.code).toBe('web_fetch_provider_error');
    expect(JSON.stringify(error)).not.toContain(LITERAL);
    expect(network.request).not.toHaveBeenCalled();
    await saveWebConfig(context, 'workspace', { routes: { fallback: true } });
    const result = await fetch.execute('id', { url: URL });
    expect(result.content[0]).toMatchObject({ text: 'fallback content' });
    expect(network.request).toHaveBeenCalledTimes(1);
    const cancelled = await fetch.execute('id', { url: URL }, AbortSignal.abort());
    expect(cancelled.details.error.code).toBe('web_tool_aborted');
    expect(request).toHaveBeenCalledTimes(2);
    expect(network.request).toHaveBeenCalledTimes(1);
  });

  it('uses governed DeepSeek reuse and parses both remote fetch presets on fixed probes', async () => {
    const context = fixture();
    await saveModelProvider(context, 'global', { id: 'deepseek', displayName: 'Fixture DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
      apiKey: MODEL, protocol: 'openai-completions' });
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValueOnce({ markdown: 'DeepSeek content' }).mockResolvedValueOnce({ data: { content: 'AnySearch content' } });
    const network = mockNetwork();
    const deepseek = builtIn(context, 'fetch', 'deepseek', { reuseDeepSeekKey: true, apiKey: LITERAL });
    const anysearch = builtIn(context, 'fetch', 'anysearch', { apiKey: LITERAL });
    await expect(probe(context, 'workspace', deepseek, undefined, request, network)).resolves.toEqual({ ok: true, count: 1 });
    await expect(probe(context, 'workspace', anysearch, undefined, request, network)).resolves.toEqual({ ok: true, count: 1 });
    expect(request.mock.calls.map(([target, options]) => [target.href, options?.body, options?.headers?.Authorization])).toEqual([
      [deepseek.endpoint, { url: 'https://example.com/' }, `Bearer ${MODEL}`],
      [anysearch.endpoint, { url: 'https://example.com/' }, `Bearer ${LITERAL}`],
    ]);
    await expect(probe(context, 'workspace', { ...deepseek, endpoint: 'https://other.example.test/v1' }, undefined, request, network)).rejects.toThrow(/official DeepSeek/u);
    expect(request).toHaveBeenCalledTimes(2);
    // The immutable example URL is handed only to the selected provider;
    // settings diagnostics cannot fail on a lookup for that unrelated domain.
    expect(network.lookup).not.toHaveBeenCalled();
    expect(network.request).not.toHaveBeenCalled();
  });

  it('tests the direct HTTP preset with the fixed public URL rather than the supplied endpoint', async () => {
    const context = fixture();
    const request = vi.fn<ConfiguredJsonRequest>();
    const network = mockNetwork();
    await expect(probe(context, 'workspace', builtIn(context, 'fetch', 'http', { endpoint: 'http://127.0.0.1/' }), undefined, request, network))
      .resolves.toEqual({ ok: true, count: 1 });
    expect(request).not.toHaveBeenCalled();
    expect(network.lookup).toHaveBeenCalledWith('example.com.');
    expect(network.request.mock.calls[0]![1]).toMatchObject({ method: 'GET', path: '/', servername: 'example.com' });
  });
});

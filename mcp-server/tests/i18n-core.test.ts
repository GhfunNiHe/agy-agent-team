import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSidecarWebBridge } from '../src/sidecar-web-bridge.js';
import { readUiPreferences, saveUiPreferences, type UiLocale } from '../src/ui/preferences.js';
import { EN } from '../ui/i18n/locales/en.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
// Load the DOM-aware UI module at runtime: the server tsconfig must not acquire
// lib.dom globals from this test. tsconfig.ui.json independently checks the module.
const uiModuleUrl = pathToFileURL(join(repo, 'mcp-server/ui/i18n/index.ts')).href;
const {
  applyStaticI18n, formatDateTime, formatNumber, getLocale, LOCALE_CACHE_KEY, LocaleCalibration,
  normalizeLocale, onLocaleChange, readLocaleCache, readStartupLocaleHints, resolveInitialLocale, resolveLocale, setLocale,
  t, tCompact, writeLocaleCache,
} = await import(uiModuleUrl);
const prefsGet = 'team_ui_preferences_get';
const prefsSave = 'team_ui_preferences_save';
const preference = (locale: string) => ({ schemaVersion: 1, locale });
const scratch: string[] = [];

async function temp(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-team-i18n-'));
  scratch.push(directory);
  return directory;
}

beforeEach(() => { vi.stubGlobal('localStorage', undefined); });

afterEach(async () => {
  setLocale('zh-CN');
  vi.unstubAllGlobals();
  await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('global UI preferences', () => {
  it('defaults without writing, persists a strict v1 object, and keeps homes isolated', async () => {
    const home = await temp();
    const otherHome = await temp();
    const file = join(home, '.gemini', 'config', 'agent-team', 'ui-preferences.json');
    expect(readUiPreferences(home)).toEqual(preference('auto'));
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(saveUiPreferences({ locale: 'en' }, home)).resolves.toEqual(preference('en'));
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(preference('en'));
    expect(readUiPreferences(otherHome)).toEqual(preference('auto'));
    for (const bad of [{ locale: 'en-US' }, { locale: 'en', extra: 1 }, null]) {
      await expect(saveUiPreferences(bad, home)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    }
    expect(readUiPreferences(home)).toEqual(preference('en'));
    for (const bad of ['{', '{"schemaVersion":1,"locale":"fr"}', '{"schemaVersion":2,"locale":"en"}']) {
      await writeFile(file, bad);
      expect(() => readUiPreferences(home)).toThrow(expect.objectContaining({ code: 'TEAM_INVALID_ARGUMENT' }));
      await expect(saveUiPreferences({ locale: 'zh-CN' }, home)).resolves.toEqual(preference('zh-CN'));
      expect(readUiPreferences(home)).toEqual(preference('zh-CN'));
    }
  });

  it('round-trips through real application-only MCP tools and the authenticated Sidecar HTTP bridge', async () => {
    const home = await temp();
    const workspace = await temp();
    const bundleDir = await temp();
    const entry = join(bundleDir, 'mcp.cjs');
    await build({ entryPoints: [resolve(repo, 'mcp-server/src/index.ts')], outfile: entry, bundle: true, platform: 'node', format: 'cjs', target: 'node22' });
    const client = new Client({ name: 'agent-team-i18n-test', version: '1.0.0' }, {
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } },
    });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [entry], cwd: workspace,
      env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, AGENT_TEAM_WORKSPACE_ROOT: workspace },
    });
    const { createSidecarWebServer } = await import(pathToFileURL(resolve(repo, 'sidecars/team-wake/web-ui.mjs')).href) as {
      createSidecarWebServer(options: Record<string, unknown>): {
        start(): Promise<{ url: string }>;
        close(): Promise<void>;
      };
    };
    const htmlPath = join(bundleDir, 'fixture.html');
    await writeFile(htmlPath, '<!doctype html><html><head></head><body></body></html>');
    const bridge = createSidecarWebBridge({ home, env: { AGENT_TEAM_WORKSPACE_ROOT: workspace } });
    const sidecar = createSidecarWebServer({ port: 0, host: '127.0.0.1', htmlPath, bridge, home });
    try {
      await client.connect(transport, { timeout: 5_000 });
      const { tools } = await client.listTools();
      for (const name of [prefsGet, prefsSave]) {
        expect(tools.find((tool) => tool.name === name)).toMatchObject({
          _meta: { ui: { visibility: ['app'], resourceUri: 'ui://task-board' } },
          inputSchema: { required: expect.arrayContaining(['view_token']) },
          annotations: { readOnlyHint: name === prefsGet },
        });
      }
      const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
      const opened = await call('team_ui_open', { workspace_root: workspace, board_id: 'locale-test' });
      const view = opened._meta?.view_token;
      expect(view).toEqual(expect.any(String));
      expect(await call(prefsGet, { view_token: 'a'.repeat(43) })).toMatchObject({ isError: true });
      expect(await call(prefsSave, { view_token: view, locale: 'fr' })).toMatchObject({ isError: true });
      expect((await call(prefsGet, { view_token: view })).structuredContent).toEqual({ preferences: preference('auto') });
      expect((await call(prefsSave, { view_token: view, locale: 'en' })).structuredContent).toEqual({ preferences: preference('en') });

      const { url } = await sidecar.start();
      const html = await (await fetch(`${url}/`)).text();
      const session = /<meta name="agent-team-token" content="([a-f0-9]{64})"/u.exec(html)?.[1];
      expect(session).toEqual(expect.any(String));
      const post = (name: string, args: Record<string, unknown> = {}, authorized = true) => fetch(`${url}/api/tool`, {
        method: 'POST',
        headers: { origin: url, 'content-type': 'application/json', ...(authorized ? { 'x-agent-team-token': session! } : {}) },
        body: JSON.stringify({ name, arguments: args }),
      });
      expect((await post(prefsSave, { locale: 'auto' }, false)).ok).toBe(false);
      expect(await (await post(prefsGet)).json()).toEqual({ ok: true, result: { preferences: preference('en') } });
      expect(await (await post(prefsSave, { locale: 'en-US' })).json()).toMatchObject({ ok: false, error: { code: 'TEAM_INVALID_ARGUMENT' } });
      expect(await (await post(prefsSave, { locale: 'zh-CN', workspace_root: workspace, board_id: 'locale-test' })).json())
        .toEqual({ ok: true, result: { preferences: preference('zh-CN') } });
      expect((await call(prefsGet, { view_token: view })).structuredContent).toEqual({ preferences: preference('zh-CN') });
    } finally {
      await transport.close();
      await sidecar.close();
      await bridge.close();
    }
  }, 20_000);
});

describe('locale runtime', () => {
  it('normalizes hints and resolves every precedence tier', () => {
    expect(normalizeLocale(' zH-Hant-TW ')).toBe('zh-CN');
    expect(normalizeLocale('EN_gb')).toBe('en');
    expect(normalizeLocale(12)).toBeNull();
    expect(normalizeLocale('fr')).toBeNull();
    expect(resolveLocale({ preference: 'zh-CN', urlLang: 'en-US', hostLocale: 'en', browserLanguages: ['en'] })).toBe('zh-CN');
    expect(resolveLocale({ preference: 'en', urlLang: 'zh', hostLocale: 'zh', browserLanguages: ['zh'] })).toBe('en');
    expect(resolveLocale({ preference: 'auto', urlLang: 'en-US', hostLocale: 'zh', browserLanguages: ['zh'] })).toBe('en');
    expect(resolveLocale({ preference: 'auto', urlLang: 'fr', hostLocale: 'en-GB', browserLanguages: ['zh'] })).toBe('en');
    expect(resolveLocale({ preference: 'en-US', hostLocale: 'fr', browserLanguages: ['ja', 'en', 'zh'] })).toBe('en');
    expect(resolveLocale({ browserLanguages: ['zh', 'en'] })).toBe('zh-CN');
    expect(resolveLocale({ browserLanguages: ['fr'] })).toBe('zh-CN');
    expect(resolveLocale()).toBe('zh-CN');
  });

  it('captures the startup URL and falls back from navigator.languages to navigator.language', () => {
    vi.stubGlobal('location', { search: '?other=1&lang=en-GB' });
    vi.stubGlobal('navigator', { languages: ['fr'], language: 'zh-Hans' });
    const hints = readStartupLocaleHints();
    expect(hints).toEqual({ urlLang: 'en-GB', browserLanguages: ['fr', 'zh-Hans'] });
    vi.stubGlobal('location', { search: '' });
    expect(resolveLocale(readStartupLocaleHints())).toBe('zh-CN');
    const calibration = new LocaleCalibration('zh-CN', () => undefined, hints);
    calibration.updateHints({ hostLocale: 'zh' });
    expect(calibration.accept(calibration.begin()!, 'auto')).toBe(true);
    expect(calibration.current).toBe('en');
    calibration.noteUserChoice('zh-CN');
    expect(calibration.current).toBe('zh-CN');
  });

  it('uses an effective localStorage value only until calibration and tolerates blocked storage', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) };
    vi.stubGlobal('localStorage', storage);
    expect(readLocaleCache()).toBeNull();
    writeLocaleCache('en');
    expect(data.get(LOCALE_CACHE_KEY)).toBe('en');
    expect(resolveInitialLocale({ browserLanguages: ['zh'] })).toBe('en');
    expect(resolveInitialLocale({ urlLang: 'zh-HK', browserLanguages: ['en'] })).toBe('zh-CN');
    expect(resolveInitialLocale({ preference: 'auto', browserLanguages: ['zh'] })).toBe('zh-CN');
    const calibration = new LocaleCalibration(resolveInitialLocale({}), setLocale, { browserLanguages: ['zh'] });
    expect(calibration.accept(calibration.begin()!, 'auto')).toBe(true);
    expect(readLocaleCache()).toBe('zh-CN');
    data.set(LOCALE_CACHE_KEY, 'auto');
    expect(readLocaleCache()).toBeNull();
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); },
    });
    expect(readLocaleCache()).toBeNull();
    expect(() => writeLocaleCache('en')).not.toThrow();
  });

  it('rejects superseded, aborted, malformed and post-user-choice backend results', () => {
    const applied: UiLocale[] = [];
    const calibration = new LocaleCalibration('zh-CN', (locale: UiLocale) => applied.push(locale), { browserLanguages: ['zh'] });
    const older = calibration.begin()!;
    const recent = calibration.begin()!;
    calibration.abort(older);
    expect(calibration.accept(older, 'zh-CN')).toBe(false);
    expect(calibration.accept(recent, 'en')).toBe(true);
    expect(calibration.accept(recent, 'zh-CN')).toBe(false);
    expect(calibration.accept(calibration.begin()!, 'en-GB')).toBe(false);
    const aborted = calibration.begin()!;
    calibration.abort(aborted);
    expect(calibration.accept(aborted, 'auto')).toBe(false);
    const pending = calibration.begin()!;
    calibration.noteUserChoice('auto');
    expect(calibration.accept(pending, 'en')).toBe(false);
    expect(calibration.begin()).toBeNull();
    expect(calibration.preference).toBe('auto');
    expect(calibration.current).toBe('zh-CN');
    calibration.updateHints({ hostLocale: 'en-US' });
    expect(calibration.current).toBe('en');
    calibration.noteUserChoice('zh-CN');
    calibration.updateHints({ hostLocale: 'en-GB' });
    expect(applied).toEqual(['en', 'zh-CN', 'en', 'zh-CN']);
  });

  it('notifies subscribers, formats with Intl and interpolates literal non-recursive text', () => {
    const changes = vi.fn();
    const unsubscribe = onLocaleChange(changes);
    try {
      setLocale('en');
      setLocale('en');
      expect(changes).toHaveBeenCalledExactlyOnceWith('en');
      expect(getLocale()).toBe('en');
      const literal = '<b>{count}</b> $&';
      expect(t('common.itemCount', { count: literal })).toBe(`${literal} items`);
      expect(t('common.itemCount', Object.create({ count: 1 }))).toBe('{count} items');
      expect(tCompact('common.itemCount', { count: 7 })).toBe('7');
      expect(tCompact('common.close')).toBe('Close');
      expect(formatNumber(1234, { maximumFractionDigits: 0 })).toBe(new Intl.NumberFormat('en').format(1234));
      const opts = { dateStyle: 'full', timeZone: 'UTC' } as const;
      expect(formatDateTime(0, opts)).toBe(new Intl.DateTimeFormat('en', opts).format(0));
      unsubscribe();
      setLocale('zh-CN');
      expect(tCompact('common.itemCount', { count: 7 })).toBe('7 项');
      expect(formatDateTime(new Date(0), opts)).toBe(new Intl.DateTimeFormat('zh-CN', opts).format(0));
      expect(changes).toHaveBeenCalledTimes(1);
    } finally { unsubscribe(); }
  });

  it('applies static translations via textContent and attributes, with reversible compact titles', () => {
    const doc = { documentElement: { lang: '' } };
    const attrs = new Map(Object.entries({
      'data-i18n': 'common.openInBrowser', 'data-i18n-title': 'common.close',
      'data-i18n-aria': 'common.openInBrowser', 'data-i18n-placeholder': 'common.loading', 'data-i18n-compact': '',
    }));
    let compact = true;
    const node = {
      nodeType: 1, ownerDocument: doc, textContent: '', matches: () => true, querySelectorAll: () => [],
      hasAttribute: (name: string) => attrs.has(name), getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => attrs.set(name, value), removeAttribute: (name: string) => attrs.delete(name),
      closest: () => ({ getAttribute: () => String(compact) }),
      set innerHTML(_: string) { throw new Error('unsafe HTML write'); },
    };
    const original = EN['common.openInBrowser'];
    const literal = '<em>Readable text, not markup</em>';
    EN['common.openInBrowser'] = literal;
    try {
      setLocale('en');
      applyStaticI18n(node);
      expect(doc.documentElement.lang).toBe('en');
      expect(node.textContent).toBe('Open ↗');
      expect(attrs.get('title')).toBe(literal);
      expect(attrs.get('aria-label')).toBe(literal);
      expect(attrs.get('placeholder')).toBe('Loading…');
      compact = false;
      const subtree = { nodeType: 9, ...doc, querySelectorAll: () => [node] };
      applyStaticI18n(subtree);
      expect(node.textContent).toBe(literal);
      expect(attrs.get('title')).toBe('Close');
      attrs.set('data-i18n', 'constructor');
      applyStaticI18n(node);
      expect(node.textContent).toBe(literal);
    } finally { EN['common.openInBrowser'] = original; }
  });
});

describe('verify-i18n CLI', () => {
  const script = join(repo, 'scripts', 'verify-i18n.mjs');
  function verify(args: string[] = [], entry = script) {
    return spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  }

  it('passes repository locales and rejects duplicate, missing, extra, malformed and unsafe fixture entries', async () => {
    const valid = verify();
    expect(valid.stderr).toBe('');
    expect(valid.status).toBe(0);
    expect(valid.stdout).toMatch(/i18n verified: \d+ locale keys/u);
    const root = await temp();
    const copied = join(root, 'scripts', 'verify-i18n.mjs');
    const dir = join(root, 'mcp-server', 'ui', 'i18n');
    await Promise.all([mkdir(join(root, 'scripts')), mkdir(join(dir, 'locales'), { recursive: true })]);
    await Promise.all([
      cp(script, copied), cp(join(repo, 'mcp-server/ui/i18n/glossary.json'), join(dir, 'glossary.json')),
      writeFile(join(dir, 'locales/zh-CN.ts'), "export const ZH_CN = { 'test.term': '审批模式 MCP {name}', 'test.missing': '无' } as const;"),
      writeFile(join(dir, 'locales/en.ts'), [
        'export const EN = {', "'test.term': 'First',", '"test.term": "<span {{who}} %s>",', "'test.extra': 'Extra',", '};',
      ].join('\n')),
    ]);
    const failed = verify([], copied);
    expect(failed.status).toBe(1);
    for (const issue of ['duplicate key test.term', 'missing key test.missing', 'unexpected key test.extra', 'HTML tags',
      'illegal placeholder syntax', 'illegal printf placeholder', 'placeholder mismatch', 'A-class term', 'B-class term']) {
      expect(failed.stderr).toContain(issue);
    }
  });

  it('checks trusted batch anchors, optional compact exceptions and both overflow budgets', async () => {
    const root = await temp();
    const source = join(root, 'batch-01.json');
    const batch = join(root, 'batch-01.translated.json');
    const original = { key: 'test.topology', source: '成员拓扑 MCP {count}', placeholders: ['count'], uiSlot: 'header',
      context: 'Narrow title', sec002a: true, maxChars: 25, compactMaxChars: 11, allowCompactOverride: true };
    const translated = { ...original, translation: 'Team Topology MCP {count}', compactTranslation: 'MCP {count}' };
    await writeFile(source, JSON.stringify({ batchId: '01', entries: [original] }));
    await writeFile(batch, JSON.stringify({ batchId: '01', entries: [translated] }));
    const valid = verify(['--batch', batch]);
    expect(valid.stderr).toBe('');
    expect(valid.status).toBe(0);
    expect(valid.stdout).toContain('1 batch entries');
    await writeFile(batch, JSON.stringify({ batchId: '02', entries: [
      { ...translated, maxChars: 999, context: 'Replaced', translation: 'Team Topology MCP {count}!', compactTranslation: 'Other {count}' },
      translated, { ...translated, key: 'unexpected' },
    ] }));
    const failed = verify(['--batch', batch, '--anchors', source]);
    expect(failed.status).toBe(1);
    for (const issue of ['read-only manifest fields changed', 'duplicate key test.topology', 'unexpected key unexpected',
      'read-only anchor maxChars changed', 'read-only anchor context changed', 'A-class term must retain "MCP"',
      'test.topology: maxChars overflow (len=26, max=25, overBy=1)', 'compactMaxChars overflow (len=13, max=11, overBy=2)']) {
      expect(failed.stderr).toContain(issue);
    }
  });
});

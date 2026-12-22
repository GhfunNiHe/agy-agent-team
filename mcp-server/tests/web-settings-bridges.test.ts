import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSidecarWebBridge } from '../src/sidecar-web-bridge.js';
import { createToolContext } from '../src/tools/context.js';
import { registerUiTools } from '../src/tools/ui-tools.js';

const { wire } = vi.hoisted(() => ({ wire: vi.fn() }));
vi.mock('../src/external/configured-json.js', async (original) => ({
  ...await original<typeof import('../src/external/configured-json.js')>(), requestConfiguredJson: wire,
}));

const ENV_NAME = 'AGY_WEB_BRIDGE_FIXTURE';
const SECRET = 'fixture-WebBridgeValue!147';
const DRAFT = { kind: 'search', id: 'bridge-fixture', displayName: 'Bridge fixture', endpoint: 'https://service.invalid/search',
  method: 'POST', authType: 'bearer', apiKeyEnv: ENV_NAME, resultsPath: 'items' };
const REPLY = { items: [{ title: 'Fixture article', url: 'https://example.com/article' }] };
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  wire.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-web-bridge-'));
  roots.push(root);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const file = join(home, '.gemini', 'config', 'agent-team', 'web-tools.json');
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(workspace);
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) vi.stubEnv(name, home);
  const original = '  {"routes": {"fetch": "http"}}\n';
  writeFileSync(file, original, { mode: 0o600 });
  const access: string[] = [];
  const count = (name: PropertyKey, how: string) => {
    if (typeof name === 'string' && name.toLowerCase() === ENV_NAME.toLowerCase()) access.push(how);
  };
  const env: NodeJS.ProcessEnv = new Proxy({ AGENT_TEAM_WORKSPACE_ROOT: workspace, [ENV_NAME]: SECRET }, {
    get(target, name, receiver) { count(name, 'value'); return Reflect.get(target, name, receiver); },
    has(target, name) { count(name, 'presence'); return Reflect.has(target, name); },
    getOwnPropertyDescriptor(target, name) { count(name, 'descriptor'); return Reflect.getOwnPropertyDescriptor(target, name); },
  });
  wire.mockResolvedValue(REPLY);
  return { home, workspace, env, file, original, access };
}

describe('Web settings bridge credential authorization (no transport)', () => {
  it.each(['MCP Apps', 'Sidecar'] as const)('%s cannot turn its global scope selection into authorization', async (entry) => {
    const f = fixture();
    const server = new Server({ name: 'web-bridge-test', version: '1' });
    vi.spyOn(server, 'getClientCapabilities').mockReturnValue({ extensions: { 'io.modelcontextprotocol/ui': {} } });
    const context = createToolContext(server, false);
    const { dispatchUiTool } = registerUiTools({ ...context, providerEnv: f.env });
    const sidecar = createSidecarWebBridge({ home: f.home, env: f.env });
    const signal = new AbortController().signal;
    try {
      const rootArgs = { workspace_root: f.workspace };
      const opened = entry === 'MCP Apps' ? await dispatchUiTool('team_ui_open', rootArgs, signal) : undefined;
      const token = opened?._meta?.view_token;
      if (entry === 'MCP Apps') expect(typeof token).toBe('string');
      const call = async (suffix: string, args: Record<string, unknown>) => {
        const name = 'team_ui_web_config_' + suffix;
        if (entry === 'Sidecar') return sidecar.handleTool(name, { ...rootArgs, scope: 'global', ...args });
        const result = await dispatchUiTool(name, { view_token: token, scope: 'global', ...args }, signal);
        expect(result.isError).not.toBe(true);
        expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
        expect(JSON.stringify(result)).not.toContain(SECRET);
        return result.structuredContent;
      };
      for (const [suffix, args] of [['test', { draft: DRAFT }], ['save', { change: { provider: DRAFT } }]] as const) {
        const error: unknown = await call(suffix, args).then(() => undefined, (cause: unknown) => cause);
        expect.soft(error).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', message: expect.stringMatching(/protected global Web settings/iu) });
        expect.soft(String(error).includes(SECRET) || String(error).includes(ENV_NAME)).toBe(false);
      }
      expect.soft(f.access).toHaveLength(0);
      expect.soft(wire).not.toHaveBeenCalled();
      expect.soft(readFileSync(f.file, 'utf8') === f.original).toBe(true);

      // An operator can establish the binding out of band; the same view can then use, but not redefine, it.
      writeFileSync(f.file, JSON.stringify({ search: [DRAFT] }), { mode: 0o600 });
      const listed = await call('get', {});
      expect(listed).toMatchObject({ search: expect.arrayContaining([expect.objectContaining({ id: DRAFT.id,
        configOrigin: 'global', credential: expect.objectContaining({ configured: true, envDetected: true }) })]) });
      expect(JSON.stringify(listed)).not.toContain(SECRET);
      await expect(call('test', { draft: DRAFT })).resolves.toEqual({ ok: true, count: 1 });
      expect(wire.mock.calls.at(-1)?.[1]?.headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    } finally {
      await sidecar.close();
      await context.closeBoards();
      await server.close();
    }
  });
});

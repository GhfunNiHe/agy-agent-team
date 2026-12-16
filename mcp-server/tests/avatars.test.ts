import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

import { loadAvatars } from '../src/ui/avatars';

const fixture = new URL('./fixtures/pixel-avatar/deepseek.png', import.meta.url);
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'avatar-probe-'));
  roots.push(root);
  return root;
}

function layer(dir: string, label: string, accent: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'deepseek.png'), readFileSync(fixture));
  writeFileSync(join(dir, 'avatars.json'), JSON.stringify({ defaultSize: 64, mapping: { deepseek: { label, accent, src: 'deepseek.png' } } }));
}

async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try { return await run(); } finally {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      const value = saved[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

it('global only', async () => {
  const home = scratch();
  const workspace = join(home, 'project');
  mkdirSync(workspace);
  layer(join(home, '.gemini', 'config', 'agent-team', 'avatars'), 'Global', '#111111');
  const avatars = await withHome(home, () => loadAvatars(workspace));
  expect(avatars.deepseek?.label).toBe('Global');
});

it('project overrides global', async () => {
  const home = scratch();
  const workspace = scratch();
  layer(join(home, '.gemini', 'config', 'agent-team', 'avatars'), 'Global', '#111111');
  layer(join(workspace, '.agent-team', 'avatars'), 'Project', '#222222');
  const avatars = await withHome(home, () => loadAvatars(workspace));
  expect(avatars.deepseek?.label).toBe('Project');
});

it('corrupt project falls back to global', async () => {
  const home = scratch();
  const workspace = scratch();
  layer(join(home, '.gemini', 'config', 'agent-team', 'avatars'), 'Global', '#111111');
  const project = join(workspace, '.agent-team', 'avatars');
  layer(project, 'Broken', '#333333');
  writeFileSync(join(project, 'deepseek.png'), Buffer.from('not a png'));
  const avatars = await withHome(home, () => loadAvatars(workspace));
  expect(avatars.deepseek?.label).toBe('Global');
});

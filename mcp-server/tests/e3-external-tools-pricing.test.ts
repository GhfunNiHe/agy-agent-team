import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadModelRegistry } from '../src/external/config.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-pricing-'));
  roots.push(root);
  return root;
}

function registryWith(pricing: Record<string, unknown> | undefined) {
  const root = tempRoot();
  mkdirSync(join(root, '.agent-team'), { recursive: true });
  const entry: Record<string, unknown> = {
    protocol: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1',
    apiKey: 'sk-e3-pricing-test-0123456789abcdef',
  };
  if (pricing !== undefined) entry.pricing = pricing;
  writeFileSync(join(root, '.agent-team', 'models.json'), JSON.stringify({ models: { agent: entry } }));
  return loadModelRegistry(root, { globalConfigPath: join(root, 'absent-global-models.json'), env: {} });
}

describe('pricing requires both input and output', () => {
  it.each([
    ['input only', { input: 2 }],
    ['output only', { output: 4 }],
    ['cache-only', { cacheRead: 1, cacheWrite: 2 }],
    ['explicit zero input only', { input: 0 }],
    ['explicit zero output only', { output: 0 }],
  ])('rejects %s instead of treating a missing direction as free', (_label, pricing) => {
    expect(() => registryWith(pricing)).toThrow(/pricing.*(?:input|output)/iu);
  });

  it('accepts explicit zero rates for both required directions', () => {
    expect(registryWith({ input: 0, output: 0 }).getModel('agent').pricing).toEqual({
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    });
    expect(registryWith({ input: 0, output: 3, cacheRead: 1 }).getModel('agent').pricing).toEqual({
      input: 0, output: 3, cacheRead: 1, cacheWrite: 0,
    });
  });

  it('keeps pricing optional and leaves an omitted block unpriced', () => {
    expect(registryWith(undefined).getModel('agent').pricing).toBeUndefined();
  });
});

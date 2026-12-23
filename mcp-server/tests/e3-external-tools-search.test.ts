import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

const workerStats = vi.hoisted(() => ({ created: 0, terminated: 0 }));
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  class CountingWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerStats.created += 1;
    }
    override terminate(): Promise<number> {
      workerStats.terminated += 1;
      return super.terminate();
    }
  }
  return { ...actual, Worker: CountingWorker };
});

import { createWorkspaceSearchTools } from '../src/external/workspace-search-tools.js';

const roots: string[] = [];
beforeEach(() => { workerStats.created = 0; workerStats.terminated = 0; });
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-search-'));
  roots.push(root);
  return root;
}

function searchTools(root: string): AgentTool<any>[] {
  return createWorkspaceSearchTools({
    workspaceRoot: root,
    allowedTools: ['grep_search', 'find_files', 'list_dir'],
    redact: (text: string) => text,
    env: { PATH: process.env.PATH ?? '', PATHEXT: process.env.PATHEXT ?? '' },
  }) as unknown as AgentTool<any>[];
}

function toolNamed(tools: readonly AgentTool<any>[], name: string): AgentTool<any> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error('missing tool ' + name);
  return tool;
}

async function runGrep(tools: readonly AgentTool<any>[], args: Record<string, unknown>): Promise<AgentToolResult<any>> {
  return toolNamed(tools, 'grep_search').execute('e3-call', args);
}

function detailsOf(result: { details?: unknown }): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function textOf(result: AgentToolResult<any>): string {
  return result.content[0]?.type === 'text' ? result.content[0].text : '';
}

describe('grep_search literal scan stays in-process', () => {
  it('searches literal text without spawning a worker and keeps literal/regex/case semantics', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'a.*b\nab\nALPHA XXB\nNeedle\nneedle\n');
    const tools = searchTools(root);

    const literal = await runGrep(tools, { pattern: 'a.*b' });
    expect(literal.isError).toBeFalsy();
    expect(detailsOf(literal)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 1 });
    expect(textOf(literal)).toContain('a.txt:1: a.*b');
    expect(textOf(literal)).not.toContain('a.txt:2:');
    expect(workerStats.created).toBe(0);

    const escapedRegex = await runGrep(tools, { pattern: '^a\\.\\*b$', regex: true });
    expect(escapedRegex.isError).toBeFalsy();
    expect(detailsOf(escapedRegex)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 1 });
    expect(textOf(escapedRegex)).toContain('a.txt:1: a.*b');

    const regex = await runGrep(tools, { pattern: '^a.*b$', regex: true });
    expect(regex.isError).toBeFalsy();
    expect(detailsOf(regex)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 3 });
    expect(textOf(regex)).toContain('a.txt:1: a.*b');
    expect(textOf(regex)).toContain('a.txt:2: ab');
    expect(textOf(regex)).toContain('a.txt:3: ALPHA XXB');

    const workersBeforeLiterals = workerStats.created;
    expect(detailsOf(await runGrep(tools, { pattern: 'needle' })).matches).toBe(2);
    expect(detailsOf(await runGrep(tools, { pattern: 'needle', case_sensitive: true })).matches).toBe(1);
    expect(workerStats.created).toBe(workersBeforeLiterals);
    expect(detailsOf(await runGrep(tools, { pattern: '(?i)NEEDLE', regex: true })).matches).toBe(2);
    expect(workerStats).toEqual({ created: 3, terminated: 3 });
  }, 20_000);

  it('keeps literal matches on both line-ending styles consistent with a regex', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'w.txt'), 'first needle\r\nsecond\nneedle last');
    const tools = searchTools(root);
    const literal = await runGrep(tools, { pattern: 'needle' });
    const regex = await runGrep(tools, { pattern: 'needle', regex: true });
    expect(detailsOf(literal)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 2 });
    expect(detailsOf(regex)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 2 });
    expect(workerStats.created).toBe(1);
  }, 20_000);
});

describe('default workspace search traversal skips generated directories', () => {
  it.each(['dist', 'build', '.next', 'target', '.venv', 'coverage'])(
    'skips %s by default but searches explicit targets and child workspaces', async (directory) => {
      const root = tempRoot();
      const generated = join(root, directory);
      const child = join(generated, 'nested');
      mkdirSync(child, { recursive: true });
      writeFileSync(join(root, 'source.txt'), 'needle normal source');
      writeFileSync(join(child, 'generated.txt'), 'needle generated result');
      // Explicitly selecting the parent must not relax the existing protected-file rules.
      writeFileSync(join(child, '.env'), 'needle credential fixture');
      const tools = searchTools(root);
      const find = (within: AgentTool<any>[], path?: string) => toolNamed(within, 'find_files').execute('e3-call', {
        pattern: '*.txt', ...(path ? { path } : {}),
      });
      const normalGrep = await runGrep(tools, { pattern: 'needle' });
      expect(normalGrep.isError).toBeFalsy();
      expect(detailsOf(normalGrep)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 1 });
      expect(textOf(normalGrep)).toBe('source.txt:1: needle normal source');
      expect(textOf(await find(tools))).toBe('source.txt');
      for (const path of [directory, `${directory}/nested`]) {
        const explicit = await runGrep(tools, { pattern: 'needle', path });
        expect(explicit.isError).toBeFalsy();
        expect(detailsOf(explicit)).toMatchObject({ files_searched: 1, files_matched: 1, matches: 1 });
        expect(textOf(explicit)).toBe(`${directory}/nested/generated.txt:1: needle generated result`);
        expect(textOf(await find(tools, path))).toBe(`${directory}/nested/generated.txt`);
      }
      const childTools = searchTools(child);
      expect(textOf(await runGrep(childTools, { pattern: 'needle' }))).toBe('generated.txt:1: needle generated result');
      expect(textOf(await find(childTools))).toBe('generated.txt');
      const protectedFile = await runGrep(tools, { pattern: 'needle', path: `${directory}/nested/.env` });
      expect(protectedFile.isError).toBe(true);
      expect(detailsOf(protectedFile)).toMatchObject({ error: { code: 'TEAM_UNAUTHORIZED' } });
    },
  );
});

describe('grep_search regex worker reuse', () => {
  it('uses one worker for every file in a regex call and terminates it exactly once', async () => {
    const root = tempRoot();
    for (let index = 0; index < 3; index += 1) writeFileSync(join(root, 'hit-' + index + '.txt'), 'needle\n');
    writeFileSync(join(root, 'miss.txt'), 'nothing\n');
    const result = await runGrep(searchTools(root), { pattern: 'needle', regex: true });
    expect(result.isError).toBeFalsy();
    expect(detailsOf(result)).toMatchObject({ files_searched: 4, files_matched: 3, matches: 3 });
    expect(workerStats).toEqual({ created: 1, terminated: 1 });

    const again = await runGrep(searchTools(root), { pattern: 'needle', regex: true });
    expect(again.isError).toBeFalsy();
    expect(workerStats).toEqual({ created: 2, terminated: 2 });
  }, 20_000);

  it('terminates a timed-out worker before returning and leaves later calls usable', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'evil.txt'), 'a'.repeat(80) + '!\n');
    const tools = searchTools(root);
    const timedOut = await runGrep(tools, { pattern: '^(a+)+$', regex: true });
    expect(timedOut.isError).toBe(true);
    expect(detailsOf(timedOut).error).toMatchObject({ code: 'TEAM_INVALID_ARGUMENT', reason: 'pattern-timeout' });
    expect(workerStats.created).toBe(1);
    expect(workerStats.terminated).toBe(1);

    const ordinary = await runGrep(tools, { pattern: '^a+!$', regex: true });
    expect(ordinary.isError).toBeFalsy();
    expect(detailsOf(ordinary).matches).toBe(1);
    expect(workerStats).toEqual({ created: 2, terminated: 2 });
  }, 20_000);
});

describe('workspace root identity is rechecked on every call', () => {
  it('rejects a re-created workspace root after the first call cached its realpath', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'before.txt'), 'before');
    const tools = searchTools(root);
    const first = await toolNamed(tools, 'list_dir').execute('e3-list-1', {});
    expect(first.isError).toBeFalsy();
    expect(textOf(first)).toContain('before.txt');

    const moved = root + '-moved';
    roots.push(moved);
    renameSync(root, moved);
    symlinkSync(moved, root, 'junction');
    writeFileSync(join(moved, 'decoy.txt'), 'decoy');
    const second = await runGrep(tools, { pattern: 'before' });
    expect(second.isError).toBe(true);
    expect(detailsOf(second).error.code).toBe('TEAM_UNAUTHORIZED');
    expect(textOf(second)).not.toContain('decoy.txt');
  }, 20_000);
});

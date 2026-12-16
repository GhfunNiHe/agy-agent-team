/**
 * Read-only discovery tools for external team members (SPEC Phase 3.3, items 1-5).
 *
 * Every fixture is a local temporary directory, so this suite never touches a real
 * workspace, a real repository or the network. The security cases are the point of
 * the suite: path escapes, symbolic and hard links, protected and credential
 * paths, binary and oversized files, pathological regular expressions and git
 * output that must stay read-only and redacted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

import { WORKSPACE_TOOL_NAMES } from '../src/external/config.js';
import type { WorkspaceToolName } from '../src/external/config.js';
import {
  GREP_MATCH_TIMEOUT_MS,
  MAX_GREP_ENTRY_BYTES,
  MAX_GREP_FILE_BYTES,
  MAX_RESULT_ENTRIES,
  createWorkspaceSearchTools,
} from '../src/external/workspace-search-tools.js';

const SECRET_KEY = 'sk-workspace-secret-abcdefghijklmnop';

const tempRoots: string[] = [];
const GIT_TEST_TIMEOUT_MS = 30_000;

afterEach(() => {
  // Windows can hold a directory briefly after git exits; retry instead of failing the suite.
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempRoot(label = 'agent-team-search-'): string {
  const root = mkdtempSync(join(tmpdir(), label));
  tempRoots.push(root);
  return root;
}

function redact(text: string): string {
  return text.split(SECRET_KEY).join('[redacted]');
}

function allTools(root: string, protectedPaths: readonly string[] = []): AgentTool<any>[] {
  return createWorkspaceSearchTools({
    workspaceRoot: root,
    allowedTools: [...WORKSPACE_TOOL_NAMES],
    redact,
    protectedPaths: [...protectedPaths],
    env: { PATH: process.env.PATH ?? '', PATHEXT: process.env.PATHEXT ?? '' },
  }) as unknown as AgentTool<any>[];
}

function textOf(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  if (first === undefined || first.type !== 'text') throw new Error('expected a text tool result');
  return first.text;
}

function detailsOf(result: { details?: unknown }): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

function failureCodeOf(result: { details?: unknown }): unknown {
  const details = result.details as { error?: { code?: unknown } } | undefined;
  return details?.error?.code;
}

function toolNamed(tools: readonly AgentTool<any>[], name: string): AgentTool<any> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error('missing tool ' + name);
  return tool;
}

async function runTool(
  tools: readonly AgentTool<any>[],
  name: string,
  args: Record<string, unknown>,
): Promise<AgentToolResult<any>> {
  return toolNamed(tools, name).execute('call-1', args);
}

function hasGit(): boolean {
  const result = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  return result.status === 0;
}

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true },
  );
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + String(result.stderr));
}

function initRepo(root: string): void {
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'initial']);
}

describe('createWorkspaceSearchTools mounting', () => {
  it('mounts only the five local discovery tools', () => {
    const root = tempRoot();
    const forbidden = ['web_fetch', 'web_search', 'team_send_message', 'run_command', 'edit_file', 'write_file'];
    for (const allowedTools of [
      [...WORKSPACE_TOOL_NAMES],
      [...WORKSPACE_TOOL_NAMES, 'run_command', 'web_search'] as WorkspaceToolName[],
    ]) {
      const tools = createWorkspaceSearchTools({ workspaceRoot: root, allowedTools, redact }) as unknown as AgentTool<any>[];
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        ['find_files', 'git_diff', 'git_status', 'grep_search', 'list_dir'],
      );
      for (const name of forbidden) expect(tools.some((tool) => tool.name === name)).toBe(false);
    }
  });

  it('mounts nothing when no discovery tool is allowed', () => {
    const root = tempRoot();
    expect(createWorkspaceSearchTools({ workspaceRoot: root, allowedTools: ['read_file'], redact })).toEqual([]);
  });

  it('refuses an unknown option and a missing root before touching the disk', () => {
    expect(() =>
      createWorkspaceSearchTools({
        workspaceRoot: '/does/not/exist',
        allowedTools: ['list_dir'],
        redact,
        surprise: true,
      } as unknown as Parameters<typeof createWorkspaceSearchTools>[0]),
    ).toThrow(/surprise/u);
    expect(createWorkspaceSearchTools({ workspaceRoot: '/does/not/exist', allowedTools: ['list_dir'], redact })).toHaveLength(1);
  });
});

describe('list_dir', () => {
  it('lists directories first, marks them with a slash and hides protected names', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'zebra.txt'), 'z\n');
    writeFileSync(join(root, 'src', 'index.ts'), 'export {};\n');
    writeFileSync(join(root, '.env'), 'TOKEN=1\n');
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(root, 'server.pem'), '-----BEGIN PRIVATE KEY-----\n');
    const result = await runTool(allTools(root), 'list_dir', {});
    const details = detailsOf(result);
    expect(details.path).toBe('.');
    expect(details.directories).toBe(1);
    expect(details.files).toBe(1);
    expect(details.skipped).toBe(3);
    expect(textOf(result).split('\n')).toEqual(['src/', 'zebra.txt']);
  });

  it('never follows a symbolic link', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'real'));
    writeFileSync(join(root, 'real', 'inside.txt'), 'inside\n');
    try {
      symlinkSync(join(root, 'real', 'inside.txt'), join(root, 'link.txt'), 'file');
      symlinkSync(join(root, 'real'), join(root, 'linkdir'), 'dir');
    } catch {
      return;
    }
    const tools = allTools(root);
    expect(textOf(await runTool(tools, 'list_dir', {}))).not.toContain('link');
    for (const pathArgument of ['link.txt', 'linkdir']) {
      expect((await runTool(tools, 'list_dir', { path: pathArgument })).isError).toBe(true);
    }
  });

  it('refuses traversal, absolute, escaped and protected paths', async () => {
    const root = tempRoot();
    mkdirSync(join(root, '.agent-team'));
    writeFileSync(join(root, '.agent-team', 'state.json'), '{}');
    const tools = allTools(root);
    for (const pathArgument of [
      '..',
      '../outside',
      join(root, 'real'),
      'C:\\Windows',
      '/etc',
      'ctrl\u0001name',
      '.agent-team',
      '.agent-team/state.json',
      '.git',
      '.env',
    ]) {
      const result = await runTool(tools, 'list_dir', { path: pathArgument });
      expect(result.isError, 'expected "' + pathArgument + '" to be refused').toBe(true);
      expect(['TEAM_INVALID_ARGUMENT', 'TEAM_UNAUTHORIZED']).toContain(failureCodeOf(result));
    }
  });

  it('reports a missing directory without a host path', async () => {
    const root = tempRoot();
    const result = await runTool(allTools(root), 'list_dir', { path: 'missing' });
    expect(result.isError).toBe(true);
    expect(failureCodeOf(result)).toBe('TEAM_INVALID_ARGUMENT');
    expect(textOf(result)).not.toContain(root);
  });
});

describe('grep_search', () => {
  it('returns matching lines as paths with 1-based line numbers', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.ts'), 'const a = 1;\nconst needle = 2;\nconst c = 3;\n');
    writeFileSync(join(root, 'b.txt'), 'nothing here\n');
    const result = await runTool(allTools(root), 'grep_search', { pattern: 'needle' });
    expect(detailsOf(result).files_matched).toBe(1);
    expect(detailsOf(result).matches).toBe(1);
    expect(textOf(result)).toContain('src/a.ts:2: const needle = 2;');
  });

  it('treats a keyword as a literal and only honours regex', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'a.*b\nab\n');
    const tools = allTools(root);
    const literal = textOf(await runTool(tools, 'grep_search', { pattern: 'a.*b' }));
    expect(literal).toContain('a.txt:1: a.*b');
    expect(literal).not.toContain('a.txt:2:');
    const expression = textOf(await runTool(tools, 'grep_search', { pattern: '^a.*b$', regex: true }));
    expect(expression).toContain('a.txt:2: ab');
  });

  it('honours case_sensitive and the (?i) prefix', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'Needle\nneedle\n');
    const tools = allTools(root);
    async function check(args: Record<string, unknown>, expected: number) {
      const result = await runTool(tools, 'grep_search', args);
      const error = detailsOf(result).error as { code?: string; reason?: string } | undefined;
      // Keep raw content, paths and unknown error values out of the assertion message.
      const code = ['TEAM_INVALID_ARGUMENT', 'TEAM_UNAUTHORIZED', 'TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE']
        .find(value => value === error?.code);
      const reason = ['pattern-timeout', 'pattern-failed', 'invalid-regex', 'not-found', 'permission-denied',
        'protected-directory', 'protected-file', 'protected-path', 'symbolic-link', 'not-a-regular-file',
        'not-a-directory', 'outside-workspace'].find(value => value === error?.reason);
      const diagnostic = `grep_search isError=${result.isError === true} code=${code ?? 'other'} reason=${reason ?? 'other'}`;
      expect(result.isError, diagnostic).toBeFalsy();
      expect(detailsOf(result).matches, diagnostic).toBe(expected);
    }
    await check({ pattern: 'needle' }, 2);
    await check({ pattern: 'Needle', case_sensitive: true }, 1);
    await check({ pattern: '(?i)NEEDLE', regex: true }, 2);
  });

  it('clips an overlong hit line on a UTF-8 boundary instead of returning nothing', async () => {
    const root = tempRoot();
    const line = 'needle!' + 'é'.repeat(5000);
    writeFileSync(join(root, 'long.txt'), line + '\n');
    const result = await runTool(allTools(root), 'grep_search', { pattern: 'needle' });
    const output = textOf(result);
    const prefix = 'long.txt:1: ';
    expect(output.startsWith(prefix)).toBe(true);
    const clipped = output.slice(prefix.length);
    expect(Buffer.byteLength(clipped, 'utf8')).toBeLessThanOrEqual(MAX_GREP_ENTRY_BYTES);
    expect(clipped).not.toContain('\ufffd');
    expect(clipped).toBe('needle!' + 'é'.repeat(4092));
  });

  it('skips binary and oversized files instead of reading them', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'image.bin'), Buffer.from([0x00, 0x01, 0x02, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));
    writeFileSync(join(root, 'big.txt'), Buffer.alloc(MAX_GREP_FILE_BYTES + 1024, 0x6e));
    writeFileSync(join(root, 'small.txt'), 'needle\n');
    const result = await runTool(allTools(root), 'grep_search', { pattern: 'needle' });
    const details = detailsOf(result);
    expect(details.skipped_binary).toBe(1);
    expect(details.skipped_large).toBe(1);
    expect(textOf(result)).toContain('small.txt:1: needle');
    expect(textOf(result)).not.toContain('image.bin');
    expect(textOf(result)).not.toContain('big.txt');
  });

  it('never reads a file that has more than one hard link', async () => {
    if (process.platform === 'win32') return;
    const root = tempRoot();
    writeFileSync(join(root, 'original.txt'), 'needle\n');
    try {
      linkSync(join(root, 'original.txt'), join(root, 'linked.txt'));
    } catch {
      return;
    }
    const output = textOf(await runTool(allTools(root), 'grep_search', { pattern: 'needle' }));
    expect(output).not.toContain('original.txt');
    expect(output).not.toContain('linked.txt');
  });

  it('requests nonblocking, no-follow POSIX opens before checking the scan descriptor', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'scan.txt'), 'needle');
    const fs = await import('node:fs');
    const noFollow = fs.constants.O_NOFOLLOW ?? 0x20000;
    const nonBlock = fs.constants.O_NONBLOCK ?? 0x800;
    const observed: number[] = [];
    vi.resetModules();
    try {
      vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }));
      vi.doMock('node:fs', () => ({ ...fs,
        constants: { ...fs.constants, O_NOFOLLOW: noFollow, O_NONBLOCK: nonBlock },
        openSync(path: string, flags: number) {
          observed.push(flags);
          return fs.openSync(path, fs.constants.O_RDONLY);
        },
      }));
      const { createWorkspaceSearchTools: create } = await import('../src/external/workspace-search-tools.js');
      const tools = create({ workspaceRoot: root, allowedTools: ['grep_search'], redact });
      const result = await runTool(tools, 'grep_search', { pattern: 'needle' });
      expect(textOf(result)).toContain('scan.txt:1: needle');
      expect(observed).toEqual([fs.constants.O_RDONLY | noFollow | nonBlock]);
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('bounds a catastrophic backtracking expression by its deadline', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'evil.txt'), 'a'.repeat(64) + '!\n');
    const startedAt = Date.now();
    const result = await runTool(allTools(root), 'grep_search', { pattern: '^(a+)+$', regex: true });
    expect(Date.now() - startedAt).toBeLessThan(GREP_MATCH_TIMEOUT_MS * 50);
    if (result.isError === true) {
      expect(failureCodeOf(result)).toBe('TEAM_INVALID_ARGUMENT');
    } else {
      expect(textOf(result)).not.toContain('evil.txt');
    }
  });

  it('refuses an invalid, an empty and an oversized pattern', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    for (const [pattern, regex] of [['(', true], ['', false], ['a'.repeat(1024), false]] as const) {
      const result = await runTool(tools, 'grep_search', { pattern, regex });
      expect(result.isError, 'expected "' + pattern + '" to be refused').toBe(true);
      expect(failureCodeOf(result)).toBe('TEAM_INVALID_ARGUMENT');
    }
  });

  it('never searches a protected or escaped path', async () => {
    const root = tempRoot();
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'needle\n');
    writeFileSync(join(root, '.env'), 'needle\n');
    writeFileSync(join(root, 'ok.txt'), 'needle\n');
    const tools = allTools(root);
    const everything = textOf(await runTool(tools, 'grep_search', { pattern: 'needle' }));
    expect(everything).toContain('ok.txt:1: needle');
    expect(everything).not.toContain('.env');
    expect(everything).not.toContain('.git');
    for (const pathArgument of ['.git', '.env', '..', '/']) {
      const result = await runTool(tools, 'grep_search', { pattern: 'needle', path: pathArgument });
      expect(result.isError, 'expected "' + pathArgument + '" to be refused').toBe(true);
    }
  });

  it('redacts a configured credential from its output', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'leak.txt'), 'key=' + SECRET_KEY + '\n');
    const output = textOf(await runTool(allTools(root), 'grep_search', { pattern: 'key=' }));
    expect(output).not.toContain(SECRET_KEY);
    expect(output).toContain('[redacted]');
  });

  it('redacts the full hit before clipping a value across the byte boundary', async () => {
    const root = tempRoot();
    const prefix = 'needle '.padEnd(MAX_GREP_ENTRY_BYTES - 16, 'x');
    writeFileSync(join(root, 'long.txt'), prefix + SECRET_KEY + 'y'.repeat(32));
    const result = await runTool(allTools(root), 'grep_search', { pattern: 'needle' });
    expect(textOf(result)).not.toContain(SECRET_KEY.slice(0, 16));
    expect(textOf(result)).toBe('long.txt:1: ' + prefix + '[redacted]yyyyyy');
  });
});

describe('find_files', () => {
  it('matches names with *, ?, [...] and {a,b} in the searched directory', async () => {
    const root = tempRoot();
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'src', 'index.ts'), '');
    writeFileSync(join(root, 'test', 'index.ts'), '');
    writeFileSync(join(root, 'README.md'), '');
    writeFileSync(join(root, 'notes.txt'), '');
    const tools = allTools(root);
    expect(textOf(await runTool(tools, 'find_files', { pattern: '*.ts' })).split('\n').sort()).toEqual([
      'src/index.ts',
      'test/index.ts',
    ]);
    expect(textOf(await runTool(tools, 'find_files', { pattern: 'inde?.ts' })).split('\n')).toHaveLength(2);
    expect(textOf(await runTool(tools, 'find_files', { pattern: '*.{md,txt}' })).split('\n').sort()).toEqual([
      'README.md',
      'notes.txt',
    ]);
    expect(textOf(await runTool(tools, 'find_files', { pattern: '[R]*.md' }))).toBe('README.md');
    expect(textOf(await runTool(tools, 'find_files', { pattern: 'index.ts', path: 'src' }))).toBe('src/index.ts');
  });

  it('matches brace groups followed by more tokens in the same name', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    for (const name of ['foo.ts', 'bar.ts', 'baz.ts', 'a_1.txt', 'b_2.txt', 'a_3.txt', 'x_1.txt']) {
      writeFileSync(join(root, name), '');
    }
    expect(textOf(await runTool(tools, 'find_files', { pattern: '{foo,bar}.ts' })).split('\n').sort()).toEqual([
      'bar.ts',
      'foo.ts',
    ]);
    expect(textOf(await runTool(tools, 'find_files', { pattern: '{a,b}_{1,2}.txt' })).split('\n').sort()).toEqual([
      'a_1.txt',
      'b_2.txt',
    ]);
  });

  it('matches Unicode class ranges, negated classes and literal code points', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    for (const name of ['a🌿.txt', 'b🧪.txt', 'cZ.txt']) writeFileSync(join(root, name), '');
    expect(textOf(await runTool(tools, 'find_files', { pattern: '?[🌱-🌿].txt' }))).toBe('a🌿.txt');
    expect(textOf(await runTool(tools, 'find_files', { pattern: '?[!A-𐀀].txt' }))).toBe('a🌿.txt\nb🧪.txt');
    expect(textOf(await runTool(tools, 'find_files', { pattern: 'a🌿.txt' }))).toBe('a🌿.txt');
  });

  it('keeps wildcard and wide Unicode class matching within the name budget', async () => {
    const root = tempRoot();
    const name = 'a'.repeat(45);
    writeFileSync(join(root, name), '');
    const tools = allTools(root);
    const wideClass = '[ -\u{10FFFF}]';
    const start = performance.now();
    const noMatch = await runTool(tools, 'find_files', { pattern: '*a'.repeat(6) + '*.txt' });
    const match = await runTool(tools, 'find_files', { pattern: wideClass.repeat(8) + '*' });
    expect(performance.now() - start).toBeLessThan(50);
    expect(noMatch.isError).toBeFalsy();
    expect(detailsOf(noMatch)).toMatchObject({ files_returned: 0 });
    expect(textOf(match)).toBe(name);
  });

  it('refuses a pattern that names a path or is malformed', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    for (const pattern of ['../*', 'src/*.ts', 'src\\*.ts', '', '[abc', '{a']) {
      const result = await runTool(tools, 'find_files', { pattern });
      expect(result.isError, 'expected "' + pattern + '" to be refused').toBe(true);
      expect(failureCodeOf(result)).toBe('TEAM_INVALID_ARGUMENT');
    }
  });

  it('never returns a protected, hidden or linked file', async () => {
    const root = tempRoot();
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), '');
    writeFileSync(join(root, '.secret'), '');
    writeFileSync(join(root, 'key.pem'), '');
    writeFileSync(join(root, 'keep.txt'), '');
    // Neither alias has priority: both have nlink=2. Keep the expected file independent.
    writeFileSync(join(root, 'shared.txt'), 'linked');
    linkSync(join(root, 'shared.txt'), join(root, 'keep-link.txt'));
    const output = textOf(await runTool(allTools(root), 'find_files', { pattern: '*' }));
    expect(output).toBe('keep.txt');
    expect(textOf(await runTool(allTools(root), 'list_dir', {}))).toBe('keep.txt');
    const search = await runTool(allTools(root), 'grep_search', { pattern: 'linked' });
    expect(detailsOf(search)).toMatchObject({ files_searched: 1, skipped_linked: 2, matches: 0 });
  });
});

// These real Git fixtures start several processes per test; keep the product timeouts unchanged.
describe('git_status and git_diff', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  it('refuses to run outside a repository without leaking the host path', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    mkdirSync(join(root, 'work'));
    const result = await runTool(allTools(join(root, 'work')), 'git_status', {});
    expect(result.isError).toBe(true);
    expect(failureCodeOf(result)).toBe('TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE');
    expect(textOf(result)).not.toContain(root);
  });

  it('reports the branch and the changed files with the unusual ones hidden', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'tracked.txt'), 'one\n');
    writeFileSync(join(root, 'keep.txt'), 'keep\n');
    initRepo(root);
    writeFileSync(join(root, 'tracked.txt'), 'two\n');
    writeFileSync(join(root, 'new.txt'), 'new\n');
    writeFileSync(join(root, '.env'), 'TOKEN=' + SECRET_KEY + '\n');
    const tools = allTools(root);
    const result = await runTool(tools, 'git_status', {});
    const details = detailsOf(result);
    expect(details.branch).toBe('main');
    expect(details.entries).toBe(2);
    expect(details.untracked).toBe(1);
    const text = textOf(result);
    expect(text).toContain('tracked.txt');
    expect(text).toContain('new.txt');
    expect(text).not.toContain('.env');
    expect(text).not.toContain(SECRET_KEY);
  });

  it('keeps unstaged changes separate and omits protected paths from the patch and counts', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old-visible' + '\n');
    writeFileSync(join(root, '.env'), 'private-old-synthetic' + '\n');
    writeFileSync(join(root, 'notes.txt'), 'staged-old-visible' + '\n');
    initRepo(root);
    writeFileSync(join(root, '.env'), 'private-new-synthetic' + '\n');
    writeFileSync(join(root, 'notes.txt'), 'staged-new-visible' + '\n');
    git(root, ['add', 'notes.txt']);
    writeFileSync(join(root, 'a.txt'), 'new-visible' + '\n');
    const result = await runTool(allTools(root), 'git_diff', { max_bytes: 4096 });
    const text = textOf(result);
    expect(text).toContain('-old-visible');
    expect(text).toContain('+new-visible');
    expect(text).not.toMatch(/private-(?:old|new)-synthetic|\.env|notes\.txt/u);
    expect(detailsOf(result)).toMatchObject({ path: null, files_changed: 1, insertions: 1, deletions: 1, truncated: false });
  });

  it('honours a small byte budget instead of returning a whole diff', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old' + '\n');
    initRepo(root);
    writeFileSync(join(root, 'a.txt'), 'x'.repeat(6000) + '\n');
    const result = await runTool(allTools(root), 'git_diff', { max_bytes: 256 });
    expect(detailsOf(result).bytes).toBeLessThanOrEqual(256);
    expect(detailsOf(result).truncated).toBe(true);
    expect(textOf(result)).toContain('[truncated]');
  });

  it('keeps real line breaks when a multi-line diff is clipped to the byte budget', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'alpha\nbeta\n');
    initRepo(root);
    writeFileSync(join(root, 'a.txt'), 'ALPHA\nBETA\n' + 'x'.repeat(600) + '\n');
    const result = await runTool(allTools(root), 'git_diff', { max_bytes: 256 });
    const text = textOf(result);
    expect(text.split('\n')).toEqual(
      expect.arrayContaining(['diff --git a/a.txt b/a.txt', '-alpha', '-beta', '+ALPHA', '+BETA']),
    );
    expect(text).toContain('\n--- a/a.txt');
    expect(text).not.toContain('\\n');
    expect(text.endsWith('\n[truncated]')).toBe(true);
    expect(detailsOf(result).bytes).toBeLessThanOrEqual(256);
    expect(detailsOf(result).truncated).toBe(true);
  });

  it('clips an overlong first diff line at a UTF-8 boundary instead of returning no changes', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    const longName = 'long-' + 'n'.repeat(131) + '.txt';
    writeFileSync(join(root, longName), 'old\n');
    initRepo(root);
    writeFileSync(join(root, longName), 'new\n');
    const result = await runTool(allTools(root), 'git_diff', { max_bytes: 256 });
    const text = textOf(result);
    expect(text.startsWith('diff --git a/' + longName.slice(0, 16))).toBe(true);
    expect(text).not.toContain('[no changes]');
    expect(text.endsWith('\n[truncated]')).toBe(true);
    expect(text).not.toContain('\ufffd');
    const details = detailsOf(result);
    expect(Number(details.bytes)).toBeGreaterThan(0);
    expect(Number(details.bytes)).toBeLessThanOrEqual(256);
    expect(details.truncated).toBe(true);
  });

  it('ignores repository helper settings and leaves the index unchanged', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old' + '\n');
    initRepo(root);
    git(root, ['config', 'diff.external', 'git --version']);
    git(root, ['config', 'core.fsmonitor', 'git --version']);
    const index = readFileSync(join(root, '.git', 'index'));
    writeFileSync(join(root, 'a.txt'), 'new' + '\n');
    const tools = allTools(root);
    const status = await runTool(tools, 'git_status', {});
    const diff = await runTool(tools, 'git_diff', {});
    expect(textOf(status)).toContain(' M a.txt');
    expect(textOf(diff)).toContain('+new');
    expect(textOf(diff)).not.toContain('git version');
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  });

  it('shows a staged control change but no staged credential or protected prefix', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    mkdirSync(join(root, 'docs'));
    mkdirSync(join(root, 'docs', 'Team Private'));
    writeFileSync(join(root, 'docs', 'café [note].txt'), 'old' + '\n');
    initRepo(root);
    writeFileSync(join(root, 'docs', '.env'), 'staged-env-synthetic' + '\n');
    writeFileSync(join(root, 'docs', 'Team Private', 'draft.txt'), 'staged-prefix-synthetic' + '\n');
    writeFileSync(join(root, 'docs', 'café [note].txt'), 'new-visible' + '\n');
    git(root, ['add', '-A']);
    const tools = allTools(root, ['docs/team private']);
    for (const path of ['docs', 'docs/café [note].txt']) {
      const result = await runTool(tools, 'git_diff', { path, staged: true });
      expect(textOf(result)).toContain('+new-visible');
      expect(textOf(result)).not.toMatch(/staged-(?:env|prefix)-synthetic|\.env|Team Private/u);
      expect(detailsOf(result)).toMatchObject({ path, files_changed: 1, insertions: 1, deletions: 1 });
    }
    const status = await runTool(tools, 'git_status', { path: 'docs' });
    expect(textOf(status)).toContain('café [note].txt');
    expect(textOf(status)).not.toMatch(/\.env|Team Private/u);
  });

  it('keeps diff text and changed names that only resemble a protected prefix', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'notes.txt'), 'old line one\nold line two\nold line three\n');
    writeFileSync(join(root, 'env'), 'old env value\n');
    initRepo(root);
    writeFileSync(join(root, 'notes.txt'), 'const a = 1;\nconst env = 2;\nconst src = 3;\n');
    writeFileSync(join(root, 'env'), 'new env value\n');
    const tools = allTools(root, ['src/env/private']);
    const result = await runTool(tools, 'git_diff', {});
    const text = textOf(result);
    expect(text.split('\n')).toEqual(
      expect.arrayContaining([
        'diff --git a/env b/env',
        '+const a = 1;',
        '+const env = 2;',
        '+const src = 3;',
        '+new env value',
      ]),
    );
    expect(detailsOf(result)).toMatchObject({ files_changed: 2, truncated: false });
  });

  it('shows changes from both visible files without unchanged context lines', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.md'), ['  unchanged-one', 'two', '  unchanged-three', ''].join('\n'));
    writeFileSync(join(root, 'b.md'), ['  unchanged-left', 'middle', '  unchanged-right', ''].join('\n'));
    initRepo(root);
    writeFileSync(join(root, 'a.md'), ['  unchanged-one', 'two changed', '  unchanged-three', ''].join('\n'));
    writeFileSync(join(root, 'b.md'), ['  unchanged-left', 'middle changed', '  unchanged-right', ''].join('\n'));
    const result = await runTool(allTools(root), 'git_diff', {});
    const text = textOf(result);
    expect(text).toContain('a.md');
    expect(text).toContain('b.md');
    expect(text).toContain('+two changed');
    expect(text).toContain('+middle changed');
    expect(text).not.toMatch(/^ .*unchanged-/mu);
  });

  it.each([
    ['filter.name.with.dots.clean', 'local'],
    ['filter.name.process', 'included'],
    ['filter.name.smudge', 'worktree'],
    ['diff.name.textconv', 'included'],
    ['diff.name.command', 'local'],
  ] as const)('refuses the %s driver from %s config before status or diff', async (key, source) => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old' + '\n');
    initRepo(root);
    if (source === 'included') {
      git(root, ['config', 'include.path', 'included-config']);
      git(root, ['config', '--file', join(root, '.git', 'included-config'), key, 'git --version']);
    } else if (source === 'worktree') {
      git(root, ['config', 'extensions.worktreeConfig', 'true']);
      git(root, ['config', '--worktree', key, 'git --version']);
    } else {
      git(root, ['config', key, 'git --version']);
    }
    writeFileSync(join(root, 'a.txt'), 'new' + '\n');
    const tools = allTools(root);
    for (const name of ['git_status', 'git_diff']) {
      const result = await runTool(tools, name, {});
      expect(failureCodeOf(result), textOf(result)).toBe('TEAM_UNAUTHORIZED');
      expect(textOf(result)).not.toContain(root);
    }
  });

  it('returns no changes for a clean worktree', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old' + '\n');
    initRepo(root);
    const result = await runTool(allTools(root), 'git_diff', {});
    expect(textOf(result)).toContain('[no changes]');
    expect(detailsOf(result).files_changed).toBe(0);
  });

  it('refuses a pathspec that is too large instead of quoting it', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old\n');
    initRepo(root);
    const longPath = 'dir/' + 'a'.repeat(3000) + '/' + 'b'.repeat(1000) + '.txt';
    const result = await runTool(allTools(root), 'git_diff', { path: longPath });
    expect(result.isError).toBe(true);
    expect(failureCodeOf(result)).toBe('TEAM_INVALID_ARGUMENT');
  });

  it('refuses an escaped, absolute or protected diff path', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old\n');
    initRepo(root);
    const tools = allTools(root);
    for (const pathArgument of ['..', '/etc/passwd', '.env', '.git/config']) {
      const result = await runTool(tools, 'git_diff', { path: pathArgument });
      expect(result.isError, 'expected "' + pathArgument + '" to be refused').toBe(true);
      expect(['TEAM_INVALID_ARGUMENT', 'TEAM_UNAUTHORIZED']).toContain(failureCodeOf(result));
    }
  });

  it('refuses an unknown argument and an out-of-range budget', async () => {
    if (!hasGit()) return;
    const root = tempRoot();
    writeFileSync(join(root, 'a.txt'), 'old\n');
    initRepo(root);
    const tools = allTools(root);
    expect((await runTool(tools, 'git_diff', { shell: true })).isError).toBe(true);
    expect((await runTool(tools, 'git_diff', { max_bytes: 1 })).isError).toBe(true);
    expect((await runTool(tools, 'git_status', { staged: true })).isError).toBe(true);
  });
});

describe('shared result limits', () => {
  it('caps find_files and grep_search at the documented maximum', async () => {
    const root = tempRoot();
    for (let index = 0; index < MAX_RESULT_ENTRIES + 5; index += 1) {
      writeFileSync(join(root, 'file-' + String(index) + '.txt'), 'needle\n');
    }
    const tools = allTools(root);
    const found = await runTool(tools, 'find_files', { pattern: '*.txt' });
    expect(detailsOf(found).files_returned).toBeLessThanOrEqual(MAX_RESULT_ENTRIES);
    expect(detailsOf(found).truncated).toBe(true);
    const searched = await runTool(tools, 'grep_search', { pattern: 'needle' });
    expect(detailsOf(searched).hits).toBeLessThanOrEqual(MAX_RESULT_ENTRIES);
  });

  it('mounts one tool for one allowed name', () => {
    const root = tempRoot();
    const tools = createWorkspaceSearchTools({
      workspaceRoot: root,
      allowedTools: ['grep_search'],
      redact,
    }) as unknown as AgentTool<any>[];
    expect(tools.map((tool) => tool.name)).toEqual(['grep_search']);
  });
});

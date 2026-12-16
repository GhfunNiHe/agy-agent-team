import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

import { redactCredentialShapes, type Redactor } from '../src/external/config.js';
import {
  MAX_READ_BYTES,
  TRUNCATION_MARKER,
  createWorkspaceTools,
} from '../src/external/workspace-tools.js';
import type { ReadFileDetails } from '../src/external/workspace-tools.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'workspace-read-window-'));
  roots.push(root);
  return root;
}

function readTool(root: string, redact: Redactor = (text) => text): AgentTool<any> {
  const tool = createWorkspaceTools({ workspaceRoot: root, allowedTools: ['read_file'], redact })
    .find((candidate) => candidate.name === 'read_file');
  if (tool === undefined) throw new Error('missing read_file tool');
  return tool;
}

function textOf(result: AgentToolResult<any>): string {
  const first = result.content[0];
  if (first === undefined || first.type !== 'text') throw new Error('expected a text result');
  return first.text;
}

interface ReadPage { text: string; details: ReadFileDetails }

async function readPage(tool: AgentTool<any>, args: Record<string, unknown>): Promise<ReadPage> {
  const result = await tool.execute('call-1', args);
  expect(result.isError).toBeFalsy();
  const text = textOf(result);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_READ_BYTES);
  const details = result.details as ReadFileDetails;
  expect(details.bytes_read).toBe(Buffer.byteLength(text, 'utf8'));
  return { text, details };
}

/** Strips the trailing marker; the marker is not a body line and metadata must match the body. */
function bodyLines(page: ReadPage): string[] {
  const marked = page.text.endsWith(TRUNCATION_MARKER);
  expect(marked).toBe(page.details.truncated);
  if (marked) expect(page.text.split(TRUNCATION_MARKER).length - 1).toBe(1);
  const body = marked ? page.text.slice(0, -TRUNCATION_MARKER.length) : page.text;
  const lines = body.split('\n');
  expect(lines).toHaveLength(page.details.end_line - page.details.start_line + 1);
  return lines;
}

function expectRedactionMappingFailure(result: AgentToolResult<any>): void {
  expect(result.isError).toBe(true);
  const error = (result.details as { error: Record<string, unknown> }).error;
  expect(error).toMatchObject({
    code: 'TEAM_INVALID_ARGUMENT',
    reason: 'redaction-line-mismatch',
    total_lines: 3,
    redacted_lines: 2,
  });
  const text = textOf(result);
  expect(text).not.toContain('firstpart');
  expect(text).not.toContain('secondpart');
}

async function readAllPages(tool: AgentTool<any>, path: string, startOffset = 1) {
  const lines: string[] = [];
  const pages: ReadPage[] = [];
  let offset = startOffset;
  for (let guard = 0; guard < 32; guard += 1) {
    const page = await readPage(tool, { path, offset });
    pages.push(page);
    expect(page.details.start_line).toBe(offset);
    lines.push(...bodyLines(page));
    if (!page.details.truncated) return { lines, pages };
    expect(page.details.end_line).toBeGreaterThanOrEqual(offset);
    offset = page.details.end_line + 1;
  }
  throw new Error('read_file paging did not converge');
}

function asciiLines(count: number, lineBytes: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const prefix = 'line-' + String(index + 1).padStart(3, '0') + ' ';
    return prefix + 'a'.repeat(lineBytes - prefix.length);
  });
}

describe('read_file window paging', () => {
  it('returns whole lines up to 256 KiB and pages 200 x 2 KiB ASCII without gaps', async () => {
    const root = tempRoot();
    const source = asciiLines(200, 2048);
    writeFileSync(join(root, 'wide.txt'), source.join('\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'wide.txt' });
    expect(first.details).toMatchObject({ start_line: 1, total_lines: 200, end_line: 127, truncated: true });
    expect(first.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(bodyLines(first)).toEqual(source.slice(0, 127));
    const all = await readAllPages(tool, 'wide.txt');
    expect(all.pages).toHaveLength(2);
    expect(all.lines).toEqual(source);
  });

  it('returns the untruncated 200 x 1 KiB control in a single page', async () => {
    const root = tempRoot();
    const source = asciiLines(200, 1024);
    writeFileSync(join(root, 'narrow.txt'), source.join('\n'));
    const page = await readPage(readTool(root), { path: 'narrow.txt' });
    expect(page.details).toMatchObject({ start_line: 1, end_line: 200, total_lines: 200, truncated: false });
    expect(page.text).toBe(source.join('\n'));
    expect(bodyLines(page)).toEqual(source);
  });

  it('pages from a non-1 offset using the real returned end_line', async () => {
    const root = tempRoot();
    const source = asciiLines(200, 2048);
    writeFileSync(join(root, 'wide.txt'), source.join('\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'wide.txt', offset: 43 });
    expect(first.details).toMatchObject({ start_line: 43, end_line: 169, truncated: true });
    expect(bodyLines(first)).toEqual(source.slice(42, 169));
    const rest = await readAllPages(tool, 'wide.txt', first.details.end_line + 1);
    expect(rest.lines).toEqual(source.slice(169));
  });

  it('normalizes CRLF, keeps empty lines and does not require a final newline', async () => {
    const root = tempRoot();
    const source = ['first CRLF line', '', '', 'fourth line'];
    writeFileSync(join(root, 'crlf.txt'), source.join('\r\n'));
    const page = await readPage(readTool(root), { path: 'crlf.txt' });
    expect(page.details).toMatchObject({ start_line: 1, end_line: 4, total_lines: 4, truncated: false });
    expect(page.text).toBe(source.join('\n'));
    expect(page.text).not.toContain('\r');
    expect(bodyLines(page)).toEqual(source);
  });

  it('pages a CRLF sample with empty lines and preserves both without a final newline', async () => {
    const root = tempRoot();
    const lines: string[] = [];
    for (let index = 1; index <= 180; index += 1) {
      lines.push(index % 2 === 0 ? '' : 'row-' + String(index).padStart(3, '0') + ' ' + 'z'.repeat(3060));
    }
    writeFileSync(join(root, 'rows.txt'), lines.join('\r\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'rows.txt' });
    expect(first.details.start_line).toBe(1);
    expect(first.details.end_line).toBeLessThan(180);
    expect(first.details.truncated).toBe(true);
    expect(first.text).not.toContain('\r');
    expect(bodyLines(first)).toEqual(lines.slice(0, first.details.end_line));
    const all = await readAllPages(tool, 'rows.txt');
    expect(all.pages.length).toBeGreaterThan(1);
    expect(all.lines).toEqual(lines);
    expect(all.lines.filter((line) => line === '')).toHaveLength(90);
  });

  it('pages multi-byte UTF-8 lines on whole-line boundaries without splitting characters', async () => {
    const root = tempRoot();
    const source = Array.from({ length: 200 }, (_, index) => {
      const prefix = '行' + String(index + 1).padStart(3, '0') + '-';
      return prefix + '汉'.repeat(680) + 'a';
    });
    expect(source.every((line) => Buffer.byteLength(line, 'utf8') === 2048)).toBe(true);
    writeFileSync(join(root, 'utf8.txt'), source.join('\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'utf8.txt' });
    expect(first.details).toMatchObject({ start_line: 1, end_line: 127, truncated: true });
    expect(first.text).not.toContain('\uFFFD');
    expect(Buffer.from(first.text, 'utf8').toString('utf8')).toBe(first.text);
    expect(bodyLines(first)).toEqual(source.slice(0, 127));
    const all = await readAllPages(tool, 'utf8.txt');
    expect(all.lines).toEqual(source);
  });

  it('does not count the truncation marker as a body line and keeps limit paging', async () => {
    const root = tempRoot();
    const source = ['one', 'two', '', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    writeFileSync(join(root, 'ten.txt'), source.join('\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'ten.txt', offset: 3, limit: 4 });
    expect(first.details).toMatchObject({ start_line: 3, end_line: 6, total_lines: 10, truncated: true });
    expect(first.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(first.text.split(TRUNCATION_MARKER).length - 1).toBe(1);
    expect(bodyLines(first)).toEqual(source.slice(2, 6));
    const next = await readPage(tool, { path: 'ten.txt', offset: first.details.end_line + 1, limit: 4 });
    expect(next.details).toMatchObject({ start_line: 7, end_line: 10, total_lines: 10, truncated: false });
    expect(next.text.endsWith(TRUNCATION_MARKER)).toBe(false);
    expect(bodyLines(next)).toEqual(source.slice(6));
    const past = await tool.execute('call-1', { path: 'ten.txt', offset: 11 });
    expect(past.isError).toBeFalsy();
    expect(textOf(past)).toBe('[no content: line 11 is past the end of 10 lines]');
    expect(past.details).toMatchObject({ start_line: 11, end_line: 10, total_lines: 10, bytes_read: 0, truncated: false });
  });

  it('refuses a single line larger than 256 KiB explicitly instead of looping or skipping', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'huge.txt'), 'a'.repeat(300 * 1024));
    const tool = readTool(root);
    const result = await tool.execute('call-1', { path: 'huge.txt' });
    expect(result.isError).toBe(true);
    const error = (result.details as { error: Record<string, unknown> }).error;
    expect(error).toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', reason: 'line-too-large',
      line: 1, line_bytes: 300 * 1024, limit_bytes: MAX_READ_BYTES,
    });
    const message = String(error.message);
    expect(message).toMatch(/line 1\b/u);
    expect(message).toContain(String(300 * 1024));
    expect(message).toContain(String(MAX_READ_BYTES));
    expect(textOf(result)).toContain('TEAM_INVALID_ARGUMENT');
    expect(textOf(result)).not.toContain('aaaa');
    const again = await tool.execute('call-1', { path: 'huge.txt' });
    expect(again.isError).toBe(true);
    expect((again.details as { error: Record<string, unknown> }).error).toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', reason: 'line-too-large', line: 1, line_bytes: 300 * 1024,
    });
  });

  it('reports an overlong line inside a file without silently skipping it', async () => {
    const root = tempRoot();
    const source = ['top', 'b'.repeat(300 * 1024), 'tail'];
    writeFileSync(join(root, 'middle.txt'), source.join('\n'));
    const tool = readTool(root);
    const first = await readPage(tool, { path: 'middle.txt' });
    expect(first.details).toMatchObject({ start_line: 1, end_line: 1, total_lines: 3, truncated: true });
    expect(bodyLines(first)).toEqual(['top']);
    const second = await tool.execute('call-1', { path: 'middle.txt', offset: first.details.end_line + 1 });
    expect(second.isError).toBe(true);
    expect((second.details as { error: Record<string, unknown> }).error).toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', reason: 'line-too-large',
      line: 2, line_bytes: 300 * 1024, limit_bytes: MAX_READ_BYTES,
    });
  });

  it('measures an overlong multi-byte line in bytes rather than characters', async () => {
    const root = tempRoot();
    const line = '汉'.repeat(100_000);
    expect(line.length).toBe(100_000);
    expect(Buffer.byteLength(line, 'utf8')).toBe(300_000);
    writeFileSync(join(root, 'wide-line.txt'), line);
    const result = await readTool(root).execute('call-1', { path: 'wide-line.txt' });
    expect(result.isError).toBe(true);
    expect((result.details as { error: Record<string, unknown> }).error).toMatchObject({
      code: 'TEAM_INVALID_ARGUMENT', reason: 'line-too-large',
      line: 1, line_bytes: 300_000, limit_bytes: MAX_READ_BYTES,
    });
  });

  it('keeps redaction and the byte limit while paging redacted lines', async () => {
    const root = tempRoot();
    const raw = asciiLines(200, 2048).map((line) => line.slice(0, 17) + 'PRIVATE' + line.slice(24));
    const expected = raw.map((line) => line.replace('PRIVATE', '[redacted]'));
    writeFileSync(join(root, 'private.txt'), raw.join('\n'));
    const tool = readTool(root, (text) => text.split('PRIVATE').join('[redacted]'));
    const first = await readPage(tool, { path: 'private.txt' });
    expect(first.details).toMatchObject({ start_line: 1, end_line: 127, truncated: true });
    expect(first.text).not.toContain('PRIVATE');
    expect(first.text).toContain('[redacted]');
    expect(bodyLines(first)).toEqual(expected.slice(0, 127));
    const all = await readAllPages(tool, 'private.txt');
    expect(all.lines).toEqual(expected);
    expect(all.lines.join('\n')).not.toContain('PRIVATE');
  });

  it('keeps cross-page Bearer redaction context at the byte truncation boundary', async () => {
    const root = tempRoot();
    const bearerLine = 'x'.repeat(262125) + ' Bearer';
    expect(Buffer.byteLength(bearerLine, 'utf8')).toBe(262132);
    writeFileSync(join(root, 'bearer-byte.txt'), [bearerLine, 'ABCDEFGH', 'tail'].join('\n'));
    const tool = readTool(root, redactCredentialShapes);
    const first = await readPage(tool, { path: 'bearer-byte.txt' });
    expect(first.details).toMatchObject({ start_line: 1, end_line: 1, total_lines: 3, truncated: true });
    expect(bodyLines(first)).toEqual([bearerLine]);
    expect(first.text).not.toContain('ABCDEFGH');
    const rest = await readAllPages(tool, 'bearer-byte.txt', first.details.end_line + 1);
    expect(rest.pages).toHaveLength(1);
    expect(rest.pages.every((page) => !page.text.includes('ABCDEFGH'))).toBe(true);
    expect(rest.lines).toEqual(['[redacted]', 'tail']);
  });

  it('keeps cross-page Bearer redaction context at the limit boundary', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'bearer-limit.txt'), ['prefix Bearer', 'ABCDEFGH', 'tail'].join('\n'));
    const tool = readTool(root, redactCredentialShapes);
    const first = await readPage(tool, { path: 'bearer-limit.txt', limit: 1 });
    expect(first.details).toMatchObject({ start_line: 1, end_line: 1, total_lines: 3, truncated: true });
    expect(bodyLines(first)).toEqual(['prefix Bearer']);
    expect(first.text).not.toContain('ABCDEFGH');
    const second = await readPage(tool, { path: 'bearer-limit.txt', offset: first.details.end_line + 1, limit: 1 });
    expect(second.details).toMatchObject({ start_line: 2, end_line: 2, total_lines: 3, truncated: true });
    expect(bodyLines(second)).toEqual(['[redacted]']);
    expect(second.text).not.toContain('ABCDEFGH');
    const third = await readPage(tool, { path: 'bearer-limit.txt', offset: second.details.end_line + 1, limit: 1 });
    expect(third.details).toMatchObject({ start_line: 3, end_line: 3, total_lines: 3, truncated: false });
    expect(bodyLines(third)).toEqual(['tail']);
  });

  it('fails explicitly when multiline redaction changes the line count at the limit boundary', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'multiline-limit.txt'), ['firstpart', 'secondpart', 'tail'].join('\n'));
    const secret = 'firstpart\nsecondpart';
    const redact: Redactor = (text) => redactCredentialShapes(text.split(secret).join('[redacted]'));
    const tool = readTool(root, redact);
    expectRedactionMappingFailure(await tool.execute('call-1', { path: 'multiline-limit.txt', limit: 2 }));
    expectRedactionMappingFailure(await tool.execute('call-1', { path: 'multiline-limit.txt', offset: 2, limit: 2 }));
  });

  it('fails explicitly when multiline redaction changes the line count at the byte boundary', async () => {
    const root = tempRoot();
    const prefix = 'x'.repeat(262120);
    writeFileSync(join(root, 'multiline-byte.txt'), [prefix + 'firstpart', 'secondpart', 'tail'].join('\n'));
    const secret = 'firstpart\nsecondpart';
    const redact: Redactor = (text) => redactCredentialShapes(text.split(secret).join('[redacted]'));
    const tool = readTool(root, redact);
    expectRedactionMappingFailure(await tool.execute('call-1', { path: 'multiline-byte.txt' }));
  });

  it('fails explicitly without truncation when multiline redaction changes the line count', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'multiline-full.txt'), ['firstpart', 'secondpart', 'tail'].join('\n'));
    const secret = 'firstpart\nsecondpart';
    const redact: Redactor = (text) => redactCredentialShapes(text.split(secret).join('[redacted]'));
    const tool = readTool(root, redact);
    expectRedactionMappingFailure(await tool.execute('call-1', { path: 'multiline-full.txt' }));
    expectRedactionMappingFailure(await tool.execute('call-1', { path: 'multiline-full.txt', offset: 2 }));
  });
});

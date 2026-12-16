import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

import { redactCredentialShapes, type Redactor } from '../src/external/config.js';
import {
  MAX_COMMAND_OUTPUT_BYTES,
  TRUNCATION_MARKER,
  createWorkspaceTools,
} from '../src/external/workspace-tools.js';

const SECRET = 'configured-boundary-secret-0123456789ABCDEF';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-team-e3-command-'));
  roots.push(root);
  return root;
}

function commandTool(root: string, redact: Redactor): AgentTool<any> {
  const tool = createWorkspaceTools({
    workspaceRoot: root,
    allowedTools: ['run_command'],
    redact,
    env: process.env,
  }).find((candidate) => candidate.name === 'run_command');
  if (tool === undefined) throw new Error('missing run_command tool');
  return tool;
}

function textOf(result: AgentToolResult<any>): string {
  return result.content[0]?.type === 'text' ? result.content[0].text : '';
}

function detailsOf(result: { details?: unknown }): Record<string, any> {
  return (result.details ?? {}) as Record<string, any>;
}

function markerCount(text: string): number {
  return text.split(TRUNCATION_MARKER).length - 1;
}

function payloadOf(text: string, channel: 'stdout' | 'stderr'): string {
  const heading = '\n' + channel + ':\n';
  const headingStart = text.indexOf(heading);
  expect(headingStart).toBeGreaterThanOrEqual(0);
  const start = headingStart + heading.length;
  const end = text.indexOf('\n' + TRUNCATION_MARKER, start);
  return text.slice(start, end === -1 ? undefined : end);
}

function literalRedactor(secret: string): Redactor {
  return (text: string) => text.split(secret).join('[redacted]');
}

function writeBoundaryEmitter(root: string, channel: 'stdout' | 'stderr', prefixLength: number, secret: string, fill = 65): string {
  const script = [
    'const secret = ' + JSON.stringify(secret) + ';',
    'const data = Buffer.concat([',
    '  Buffer.alloc(' + String(prefixLength) + ', ' + fill + '),',
    "  Buffer.from(secret, 'utf8'),",
    "  Buffer.from('AFTER', 'utf8'),",
    ']);',
    "process." + channel + ".write(data);",
  ].join('\n');
  writeFileSync(join(root, 'emit.cjs'), script);
  return script;
}

describe('run_command redaction across the 64 KiB output boundary', () => {
  const offsets = [5, 12, Math.floor(SECRET.length / 2), SECRET.length - 1];
  it.each(offsets)('removes the secret prefix when %i characters fit in the captured head', async (offset) => {
    const root = tempRoot();
    const prefixLength = MAX_COMMAND_OUTPUT_BYTES - offset;
    writeBoundaryEmitter(root, 'stdout', prefixLength, SECRET);
    const result = await commandTool(root, literalRedactor(SECRET)).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_truncated: true, stderr_truncated: false, stderr_bytes: 0 });
    expect(details.stdout_bytes).toBe(prefixLength + Buffer.byteLength(SECRET) + 'AFTER'.length);
    const text = textOf(result);
    expect(text.includes(SECRET.slice(0, offset))).toBe(false);
    expect(text.includes(SECRET)).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    const payload = payloadOf(text, 'stdout');
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
    expect(payload).toContain('[redacted]');
    if (offset === 5) {
      expect(payload.endsWith('[redacted]')).toBe(true);
      expect(Buffer.byteLength(payload, 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES);
    }
  }, 30_000);

  it('also redacts a prefix in stderr without affecting stdout or either truncation marker', async () => {
    const root = tempRoot();
    const offset = Math.floor(SECRET.length / 2);
    const prefixLength = MAX_COMMAND_OUTPUT_BYTES - offset;
    writeBoundaryEmitter(root, 'stderr', prefixLength, SECRET);
    const result = await commandTool(root, literalRedactor(SECRET)).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_bytes: 0, stdout_truncated: false, stderr_truncated: true });
    expect(details.stderr_bytes).toBe(prefixLength + Buffer.byteLength(SECRET) + 'AFTER'.length);
    const text = textOf(result);
    expect(text.includes(SECRET.slice(0, offset))).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    expect(text).toContain('stdout:\n(empty)');
    const payload = payloadOf(text, 'stderr');
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
    expect(payload).toContain('[redacted]');
  }, 30_000);

  it('uses the same overlap for the largest configured credential as well', async () => {
    const root = tempRoot();
    const longSecret = 'Z'.repeat(4096);
    const offset = 2048;
    const prefixLength = MAX_COMMAND_OUTPUT_BYTES - offset;
    writeBoundaryEmitter(root, 'stdout', prefixLength, longSecret);
    const result = await commandTool(root, literalRedactor(longSecret)).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details.stdout_truncated).toBe(true);
    expect(details.stdout_bytes).toBe(prefixLength + 4096 + 'AFTER'.length);
    const text = textOf(result);
    expect(text.includes('ZZZZZZZZZZZZZZZZ')).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    expect(Buffer.byteLength(payloadOf(text, 'stdout'), 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
  }, 30_000);

  it('recognises a bounded prefix with the shipped credential-shape redactor', async () => {
    const root = tempRoot();
    const shapeSecret = 'sk-e3boundary-0123456789abcdefghij';
    const offset = 5;
    const prefixLength = MAX_COMMAND_OUTPUT_BYTES - offset;
    writeBoundaryEmitter(root, 'stdout', prefixLength, shapeSecret, 45);
    const result = await commandTool(root, redactCredentialShapes).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text.includes('sk-e3')).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    const payload = payloadOf(text, 'stdout');
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
    expect(payload.endsWith('[redacted]')).toBe(true);
    expect(Buffer.byteLength(payload, 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES);
  }, 30_000);

  it('redacts a maximum-length multibyte credential straddling the output boundary without exceeding it', async () => {
    const root = tempRoot();
    const multibyteSecret = '密'.repeat(4096);
    const prefixLength = MAX_COMMAND_OUTPUT_BYTES - 1;
    writeBoundaryEmitter(root, 'stdout', prefixLength, multibyteSecret);
    const result = await commandTool(root, literalRedactor(multibyteSecret)).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_truncated: true, stderr_truncated: false });
    expect(multibyteSecret.length).toBe(4096);
    expect(Buffer.byteLength(multibyteSecret, 'utf8')).toBe(12288);
    expect(details.stdout_bytes).toBe(prefixLength + Buffer.byteLength(multibyteSecret, 'utf8') + 'AFTER'.length);
    const text = textOf(result);
    expect(text.includes('密')).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    const payload = payloadOf(text, 'stdout');
    expect(Buffer.byteLength(payload, 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES);
    expect(payload.endsWith('[redacted]')).toBe(true);
  }, 30_000);

  it('does not expose a second credential cut at the end of the overlap tail after earlier redactions shrink the output', async () => {
    const root = tempRoot();
    const firstSecret = 'Q'.repeat(4096);
    const secondSecret = 'second-boundary-credential-0123456789ABCDEF';
    const capturedSecondPrefix = 24;
    const overlapBytes = 16 * 1024;
    const captureLimit = MAX_COMMAND_OUTPUT_BYTES + overlapBytes;
    const leadLength = 100;
    const fillerLength = captureLimit - leadLength - firstSecret.length * 5 - capturedSecondPrefix;
    const script = [
      'const firstSecret = "Q".repeat(4096);',
      'const secondSecret = ' + JSON.stringify(secondSecret) + ';',
      'process.stdout.write(Buffer.concat([',
      '  Buffer.alloc(' + leadLength + ', 112),',
      '  Buffer.from(firstSecret.repeat(5), "utf8"),',
      '  Buffer.alloc(' + fillerLength + ', 102),',
      '  Buffer.from(secondSecret, "utf8").subarray(0, ' + capturedSecondPrefix + '),',
      ']));',
    ].join('\n');
    writeFileSync(join(root, 'emit.cjs'), script);
    const redact: Redactor = (text: string) =>
      text.split(firstSecret).join('[redacted]').split(secondSecret).join('[redacted]');
    const result = await commandTool(root, redact).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_truncated: true, stderr_truncated: false });
    expect(details.stdout_bytes).toBe(captureLimit);
    const text = textOf(result);
    expect(text.includes(secondSecret.slice(0, capturedSecondPrefix))).toBe(false);
    expect(text.includes('second-boundary')).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    expect(Buffer.byteLength(payloadOf(text, 'stdout'), 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
  }, 30_000);

  it('keeps the overlap-tail guard when output exceeds the full 80 KiB capture window', async () => {
    const root = tempRoot();
    const firstSecret = 'Q'.repeat(4096);
    const secondSecret = 'second-boundary-credential-0123456789ABCDEF';
    const capturedSecondPrefix = 24;
    const overlapBytes = 16 * 1024;
    const captureLimit = MAX_COMMAND_OUTPUT_BYTES + overlapBytes;
    const leadLength = 100;
    const fillerLength = captureLimit - leadLength - firstSecret.length * 5 - capturedSecondPrefix;
    const outsideCapture = 'OUTSIDE-CAPTURE';
    const script = [
      'const firstSecret = "Q".repeat(4096);',
      'const secondSecret = ' + JSON.stringify(secondSecret) + ';',
      'process.stdout.write(Buffer.concat([',
      '  Buffer.alloc(' + leadLength + ', 112),',
      '  Buffer.from(firstSecret.repeat(5), "utf8"),',
      '  Buffer.alloc(' + fillerLength + ', 102),',
      '  Buffer.from(secondSecret, "utf8").subarray(0, ' + capturedSecondPrefix + '),',
      '  Buffer.from(' + JSON.stringify(outsideCapture) + ', "utf8"),',
      ']));',
    ].join('\n');
    writeFileSync(join(root, 'emit.cjs'), script);
    const redact: Redactor = (text: string) =>
      text.split(firstSecret).join('[redacted]').split(secondSecret).join('[redacted]');
    const result = await commandTool(root, redact).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_truncated: true, stderr_truncated: false });
    expect(details.stdout_bytes).toBe(captureLimit + outsideCapture.length);
    expect(details.stdout_bytes).toBeGreaterThan(80 * 1024);
    const text = textOf(result);
    expect(text.includes(secondSecret.slice(0, capturedSecondPrefix))).toBe(false);
    expect(text.includes('second-boundary')).toBe(false);
    expect(text.includes(outsideCapture)).toBe(false);
    expect(text).toContain('[redacted]');
    expect(markerCount(text)).toBe(1);
    expect(Buffer.byteLength(payloadOf(text, 'stdout'), 'utf8')).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
  }, 30_000);

  it('keeps ordinary stdout and stderr truncation and marker semantics unchanged', async () => {
    const root = tempRoot();
    const body = [
      "process.stdout.write(Buffer.concat([Buffer.alloc(" + (MAX_COMMAND_OUTPUT_BYTES + 100) + ", 65), Buffer.from('STDOUT-TAIL')]));",
      "process.stderr.write(Buffer.concat([Buffer.alloc(" + (MAX_COMMAND_OUTPUT_BYTES + 50) + ", 66), Buffer.from('STDERR-TAIL')]));",
    ].join('\n');
    writeFileSync(join(root, 'emit.cjs'), body);
    const result = await commandTool(root, (text: string) => text).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ exit_code: 0, stdout_truncated: true, stderr_truncated: true });
    expect(details.stdout_bytes).toBe(MAX_COMMAND_OUTPUT_BYTES + 100 + 'STDOUT-TAIL'.length);
    expect(details.stderr_bytes).toBe(MAX_COMMAND_OUTPUT_BYTES + 50 + 'STDERR-TAIL'.length);
    const text = textOf(result);
    expect(text.includes('A'.repeat(MAX_COMMAND_OUTPUT_BYTES))).toBe(true);
    expect(text.includes('B'.repeat(MAX_COMMAND_OUTPUT_BYTES))).toBe(true);
    expect(text.includes('STDOUT-TAIL')).toBe(false);
    expect(text.includes('STDERR-TAIL')).toBe(false);
    expect(markerCount(text)).toBe(2);
    expect(Buffer.byteLength(payloadOf(text, 'stdout'), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES);
    expect(Buffer.byteLength(payloadOf(text, 'stderr'), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES);
  }, 30_000);

  it('does not clip or mark a short command result', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'emit.cjs'), "process.stdout.write('hello 世界\\n'); process.stderr.write('oops\\n');");
    const result = await commandTool(root, (text: string) => text).execute('e3-command', { program: 'node', args: ['emit.cjs'] });
    const details = detailsOf(result);
    expect(result.isError).toBeFalsy();
    expect(details).toMatchObject({ stdout_truncated: false, stderr_truncated: false });
    expect(textOf(result)).toContain('hello 世界');
    expect(textOf(result)).toContain('oops');
    expect(markerCount(textOf(result))).toBe(0);
  }, 30_000);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { spillTextIfNeeded } from '../src/external/spill-store.js';
import { TranscriptStore, transcriptPage } from '../src/external/transcripts.js';
import { boundedText } from '../src/external/runtime-projection.js';
import { sliceSurrogateSafe } from '../src/external/utf16-slice.js';

const identity = (value: string): string => value;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'e3-runtime-text-'));
  roots.push(root);
  return root;
}

function hasLoneSurrogate(value: string): boolean {
  for (let at = 0; at < value.length; at += 1) {
    const unit = value.charCodeAt(at);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(at + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      at += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('E3 P2-5 surrogate-safe truncation', () => {
  it('adjusts only a boundary that would split a surrogate pair', () => {
    const text = 'ab😀cd';
    expect(sliceSurrogateSafe(text, 0, 3)).toBe('ab');
    expect(sliceSurrogateSafe(text, 3)).toBe('cd');
    expect(sliceSurrogateSafe(text, 0, 4)).toBe('ab😀');
    expect(sliceSurrogateSafe(text, -100)).toBe(text);
    expect(sliceSurrogateSafe(text, -3)).toBe('cd');
    expect(sliceSurrogateSafe(text, 0, 2)).toBe('ab');
    expect(sliceSurrogateSafe(text, 5, 6)).toBe('d');
  });

  it('boundedText stays within its display budget without a lone surrogate', () => {
    const result = boundedText('x'.repeat(9) + '😀' + 'tail', 11);
    expect(result.length).toBeLessThanOrEqual(11);
    expect(result.startsWith('x'.repeat(9))).toBe(true);
    expect(result.endsWith('\u2026')).toBe(true);
    expect(hasLoneSurrogate(result)).toBe(false);
  });

  it('a text block cut at the 16,384 text tier does not retain half an emoji', () => {
    const page = transcriptPage([{
      role: 'user',
      content: [{ type: 'text', text: 'x'.repeat(16383) + '😀z' }],
    }], identity);
    const block = page.entries[0]?.blocks[0];
    expect(block).toBeDefined();
    expect(block!.text.length).toBeLessThanOrEqual(16384);
    expect(block!.text.length).toBe(16383);
    expect(block!.truncated).toBe(true);
    expect(hasLoneSurrogate(block!.text)).toBe(false);
  });

  it('a thinking block cut at the 16,384 text tier keeps the full pair that fits', () => {
    const input = 'x'.repeat(16382) + '😀z';
    const page = transcriptPage([{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: input }],
    }], identity);
    const block = page.entries[0]?.blocks[0];
    expect(block?.kind).toBe('thinking');
    expect(block!.text).toBe('x'.repeat(16382) + '😀');
    expect(block!.text.length).toBe(16384);
    expect(block!.truncated).toBe(true);
    expect(hasLoneSurrogate(block!.text)).toBe(false);
  });

  it('a tool block still cuts at 4,096 and never retains half an emoji', () => {
    const page = transcriptPage([
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'read_file', arguments: 'x'.repeat(4095) }],
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read_file',
        content: [{ type: 'text', text: 'x'.repeat(4095) + '😀z' }],
        isError: false,
      },
    ], identity);
    const call = page.entries[0]?.blocks[0];
    expect(call?.kind).toBe('tool_call');
    expect(call!.text.length).toBe(4096);
    expect(call!.truncated).toBe(true);
    expect(hasLoneSurrogate(call!.text)).toBe(false);
    const result = page.entries[1]?.blocks[0];
    expect(result?.kind).toBe('tool_result');
    expect(result!.text.length).toBe(4095);
    expect(result!.truncated).toBe(true);
    expect(hasLoneSurrogate(result!.text)).toBe(false);
  });

  it('a single overlong line keeps an explicit TAIL preview and valid code points', async () => {
    const root = tempRoot();
    const text = 'a' + '😀'.repeat(200) + 'TAIL_MARKER';
    const result = await spillTextIfNeeded({
      workspaceRoot: root,
      boardId: 'b1',
      id: 'single-line',
      text,
      redact: identity,
      thresholdBytes: 100,
      previewBytes: 600,
    });
    expect(result.spilled).toBe(true);
    const [beforeTail, tail = ''] = result.text.split('--- TAIL ---');
    expect(beforeTail).toContain('--- HEAD ---');
    expect(tail).toContain('TAIL_MARKER');
    expect(tail).toContain('😀');
    expect(hasLoneSurrogate(result.text)).toBe(false);
  });

  it.each(['LF', 'CRLF'] as const)('an overlong line with a trailing %s keeps the TAIL preview', async (newline) => {
    const root = tempRoot();
    const eol = newline === 'CRLF' ? '\r\n' : '\n';
    const text = 'a' + '😀'.repeat(200) + 'TAIL_MARKER' + eol;
    const result = await spillTextIfNeeded({
      workspaceRoot: root,
      boardId: 'b1',
      id: 'single-line-trailing-' + newline,
      text,
      redact: identity,
      thresholdBytes: 100,
      previewBytes: 600,
    });
    expect(result.spilled).toBe(true);
    const [, tail = ''] = result.text.split('--- TAIL ---');
    expect(tail).toContain('TAIL_MARKER');
    expect(tail).toContain('😀');
    expect(hasLoneSurrogate(result.text)).toBe(false);
  });
});

describe('P-1 tiered transcript retention limits', () => {
  it('applies the 16,384 tier to text and thinking and the 4,096 tier to tools', () => {
    for (const size of [4096, 4097, 9000, 16384, 16385]) {
      const textExpected = Math.min(size, 16384);
      const textBlock = transcriptPage([{ role: 'user', content: 'x'.repeat(size) }], identity).entries[0]?.blocks[0];
      expect(textBlock!.text.length).toBe(textExpected);
      expect(textBlock!.truncated).toBe(size > 16384 ? true : undefined);

      const thinkingBlock = transcriptPage([{
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 't'.repeat(size) }],
      }], identity).entries[0]?.blocks[0];
      expect(thinkingBlock?.kind).toBe('thinking');
      expect(thinkingBlock!.text.length).toBe(textExpected);
      expect(thinkingBlock!.truncated).toBe(size > 16384 ? true : undefined);

      const resultBlock = transcriptPage([{
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read_file',
        content: [{ type: 'text', text: 'r'.repeat(size) }],
        isError: false,
      }], identity).entries[0]?.blocks[0];
      expect(resultBlock?.kind).toBe('tool_result');
      expect(resultBlock!.text.length).toBe(Math.min(size, 4096));
      expect(resultBlock!.truncated).toBe(size > 4096 ? true : undefined);
    }
  });

  it('cuts a Chinese or emoji block at 16,384 characters without breaking a code point', () => {
    const chinese = transcriptPage([{ role: 'user', content: '中'.repeat(16385) }], identity).entries[0]?.blocks[0];
    expect(chinese!.text).toBe('中'.repeat(16384));
    expect(chinese!.text.length).toBe(16384);
    expect(chinese!.truncated).toBe(true);
    expect(hasLoneSurrogate(chinese!.text)).toBe(false);

    const emoji = transcriptPage([{
      role: 'assistant',
      content: [{ type: 'thinking', thinking: '思'.repeat(16383) + '😀z' }],
    }], identity).entries[0]?.blocks[0];
    expect(emoji!.text.length).toBe(16383);
    expect(emoji!.truncated).toBe(true);
    expect(hasLoneSurrogate(emoji!.text)).toBe(false);
  });
});

describe('E3 P2-14 transcript cursors', () => {
  it('transcriptPage reports latest_index -1 for empty or all-invalid messages at any base', () => {
    for (const baseIndex of [0, 5]) {
      const empty = transcriptPage([], identity, undefined, 20, baseIndex);
      expect(empty.entries).toEqual([]);
      expect(empty.latest_index).toBe(-1);
      expect(empty.first_index).toBe(-1);
      expect(empty.has_older).toBe(false);
      const invalid = transcriptPage([{ role: 'system', content: [] }], identity, undefined, 20, baseIndex);
      expect(invalid.entries).toEqual([]);
      expect(invalid.latest_index).toBe(-1);
      expect(invalid.first_index).toBe(-1);
    }
  });

  it('transcriptPage reports the last valid message index when messages exist', () => {
    const page = transcriptPage([
      { role: 'user', content: 'hello' },
      { role: 'system', content: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ], identity);
    expect(page.entries.map((entry) => entry.index)).toEqual([0, 1]);
    expect(page.latest_index).toBe(1);
    expect(page.first_index).toBe(0);
  });

  it('nextIndex sees a newly appended message before an explicit flush', async () => {
    const root = tempRoot();
    const store = new TranscriptStore(root, 'board1', 'member1', identity);
    expect(await store.nextIndex()).toBe(0);
    const flush = vi.spyOn(store, 'flush');
    store.append([{ role: 'user', content: [{ type: 'text', text: 'freshly queued' }] }]);
    await expect(store.nextIndex()).resolves.toBe(1);
    expect(flush).toHaveBeenCalled();
  });

  it('nextIndex rejects when its flush fails rather than returning a stale index', async () => {
    const root = tempRoot();
    const store = new TranscriptStore(root, 'board1', 'member1', identity);
    vi.spyOn(store, 'flush').mockRejectedValueOnce(new Error('flush unavailable'));
    await expect(store.nextIndex()).rejects.toThrow('flush unavailable');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { buildForkHandoff, resumeContextOf } from '../src/external/runtime-context.js';
import type { TranscriptEntry } from '../src/external/transcripts.js';

const identity = (text: string): string => text;
const redactFixture = (text: string): string => text.replaceAll('fixture-value', '[redacted]');
const emptySource = {
  memberId: 'ext:source',
  modelAlias: 'worker',
  workspaceMode: 'worktree',
  lastSummary: null,
  lastCompactionSummary: null,
  modifiedFiles: new Set<string>(),
} as const;
const header = '[Forked Context Handoff from ext:source (worker) | source_workspace: worktree (isolated checkout; not auto-merged) | reference only, not a file transfer]';
const fileSection = '\n\n## 累计修改文件清单\n';
const savedContext = (body: string): string =>
  `Saved context from your interrupted run:\n\n${body}\n\nContinue from where you stopped.`;

describe('OBS-06 R5 fork handoff', () => {
  it('short-circuits zero budget and distinguishes absent, unknown, and empty sources', () => {
    const members = new Map([[emptySource.memberId, emptySource]]);
    const lookup = vi.spyOn(members, 'get');
    const redact = vi.fn(redactFixture);

    expect(buildForkHandoff(members, emptySource.memberId, redact, 0)).toBeNull();
    expect(buildForkHandoff(members, undefined, redact, 10)).toBe('[Forked C…');
    expect(buildForkHandoff(members, ' \t ', redact, 300)).toBe(
      '[Forked Context Handoff — source missing: no fork_from_member_id provided; rely on current task instructions and board artifacts.]',
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(redact).not.toHaveBeenCalled();

    expect(buildForkHandoff(members, ' ext:fixture-value ', redact, 300)).toBe(
      '[Forked Context Handoff from ext:[redacted] — source missing: source member is unavailable on this board; no prior summary or file list inherited. Path references are not file transfers or merges.]',
    );
    expect(buildForkHandoff(members, emptySource.memberId, redact, 300)).toBe(
      `${header}\n\n(Source member has no recorded summary or modified files yet.)`,
    );
  });

  it('prefers the compaction summary and bounds redacted output without changing inputs', () => {
    const paths = ['src/fixture-value.ts', ...Array.from({ length: 17 }, (_, i) => `src/改动-${i + 1}.ts`)];
    const summary = `fixture-value ${'x'.repeat(4_200)}`;
    const source = Object.freeze({ ...emptySource, lastSummary: 'older reply',
      lastCompactionSummary: `  ${summary} \n`, modifiedFiles: new Set(paths) });
    const members = new Map([[source.memberId, source]]);
    const redact = vi.fn(redactFixture);
    const listed = ['- src/[redacted].ts', ...paths.slice(1, 16).map(path => `- ${path}`),
      '- … (+2 more files omitted, total 18)'].join('\n');

    expect(buildForkHandoff(members, source.memberId, redact, 9_000)).toBe(
      `${header}\n\n## 前序摘要\n[redacted] ${'x'.repeat(3_988)}…${fileSection}${listed}`,
    );
    expect(redact.mock.calls).toStrictEqual([[source.memberId], ...paths.map(path => [path]), [summary]]);
    expect([...source.modifiedFiles]).toStrictEqual(paths);
    expect([...members.keys()]).toStrictEqual([source.memberId]);
    expect(members.get(source.memberId)).toBe(source);

    const fallback = new Map([[source.memberId, { ...source, lastCompactionSummary: null, lastSummary: summary }]]);
    // This budget allows the shortened summary, one redacted path, and the omission footer.
    expect(buildForkHandoff(fallback, source.memberId, redactFixture, header.length + 200)).toBe(
      `${header}\n\n## 前序摘要\n[redacted] ${'x'.repeat(98)}…${fileSection}- src/[redacted].ts\n- … (+17 more files omitted, total 18)`,
    );
  });

  it('fits a path and its omission footer exactly, then falls back to the footer or header', () => {
    const source = { ...emptySource, modifiedFiles: new Set(['src/源.ts', `src/${'z'.repeat(64)}.ts`]) };
    const members = new Map([[source.memberId, source]]);
    const onePath = `${header}${fileSection}- src/源.ts\n- … (+1 more files omitted, total 2)`;
    const footerOnly = `${header}${fileSection}- … (+2 more files omitted, total 2)`;

    expect(buildForkHandoff(members, source.memberId, identity, onePath.length)).toBe(onePath);
    expect(buildForkHandoff(members, source.memberId, identity, onePath.length - 1)).toBe(footerOnly);
    expect(buildForkHandoff(members, source.memberId, identity, footerOnly.length)).toBe(footerOnly);
    expect(buildForkHandoff(members, source.memberId, identity, footerOnly.length - 1)).toBe(header);
  });
});

describe('OBS-06 R5 resume context', () => {
  it('replays only nonempty user and assistant text, in order, and redacts the assembled message', () => {
    const entries: readonly TranscriptEntry[] = [
      { index: 0, role: 'user', blocks: [{ kind: 'text', text: '  Start  ' }, { kind: 'text', text: '  here' }] },
      { index: 1, role: 'toolResult', blocks: [{ kind: 'text', text: 'ignore this role' }] },
      { index: 2, role: 'assistant', blocks: [{ kind: 'thinking', text: 'private reasoning' },
        { kind: 'tool_call', text: 'tool arguments' }, { kind: 'text', text: '  Fixed fixture-value \n' }] },
      { index: 3, role: 'assistant', blocks: [{ kind: 'text', text: ' \t ' }] },
      { index: 4, role: 'user', blocks: [{ kind: 'text', text: 'Continue' }] },
    ];
    const before = structuredClone(entries);
    const redact = vi.fn(redactFixture);

    expect(resumeContextOf(entries, redact)).toStrictEqual({
      text: savedContext('User: Start  \n  here\n\nAssistant: Fixed [redacted]\n\nUser: Continue'), count: 3,
    });
    expect(redact.mock.calls).toStrictEqual([[
      savedContext('User: Start  \n  here\n\nAssistant: Fixed fixture-value\n\nUser: Continue'),
    ]]);
    expect(entries).toStrictEqual(before);
  });

  it('returns an empty replay without calling the redactor when no usable text exists', () => {
    const redact = vi.fn(identity);
    expect(resumeContextOf([], redact)).toStrictEqual({ text: '', count: 0 });
    expect(resumeContextOf([
      { index: 0, role: 'assistant', blocks: [{ kind: 'thinking', text: 'not resumable' }] },
    ], redact)).toStrictEqual({ text: '', count: 0 });
    expect(redact).not.toHaveBeenCalled();
  });

  it.each([
    { fill: 11_995, retained: '😀', label: 'keeps a pair that fits' },
    { fill: 11_996, retained: '', label: 'drops a split pair' },
  ])('takes a 12,000-code-unit suffix and $label without reducing the count', ({ fill, retained }) => {
    const tail = `${'后'.repeat(fill)}尾🧪`;
    const entries: readonly TranscriptEntry[] = [
      { index: 0, role: 'user', blocks: [{ kind: 'text', text: 'Earlier request' }] },
      { index: 1, role: 'assistant', blocks: [{ kind: 'text', text: `Earlier reply😀${tail}` }] },
    ];

    expect(resumeContextOf(entries, identity)).toStrictEqual({ text: savedContext(retained + tail), count: 2 });
  });

  it('applies the 16,384-code-unit limit after redaction expands the replay', () => {
    const head = `${'x'.repeat(16_381)}😀`;
    expect(resumeContextOf([
      { index: 0, role: 'user', blocks: [{ kind: 'text', text: 'Continue' }] },
    ], text => head + text)).toStrictEqual({ text: `${head}…`, count: 1 });
  });
});

/** Read-only prompt context projections for external teammates. */
import type { Redactor } from "./config.js";
import { boundedText } from "./runtime-projection.js";
import { MAX_STEER_MESSAGE_LENGTH } from "./runtime-validation.js";
import type { TranscriptEntry } from "./transcripts.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

/** Largest slice of the saved transcript replayed into a resumed member context. */
const RESUME_CONTEXT_CHARS = 12_000;

interface ForkSource {
  readonly memberId: string;
  readonly modelAlias: string;
  readonly workspaceMode: "inherit" | "worktree";
  readonly lastCompactionSummary: string | null;
  readonly lastSummary: string | null;
  readonly modifiedFiles: ReadonlySet<string>;
}

/**
 * Builds a redacted, budget-bounded handoff summary for `contextMode: "fork"`.
 * P1-4 (R17): never exceeds `maxChars` so the caller's current task instructions
 * stay intact; caps listed paths with an explicit omitted count and states clearly
 * when the fork source is missing or has no recorded context.
 */
export function buildForkHandoff(
  members: ReadonlyMap<string, ForkSource>,
  sourceMemberId: string | undefined,
  redact: Redactor,
  maxChars: number,
): string | null {
  if (maxChars <= 0) return null;
  if (!sourceMemberId || sourceMemberId.trim().length === 0) {
    return boundedText(
      "[Forked Context Handoff — source missing: no fork_from_member_id provided; rely on current task instructions and board artifacts.]",
      maxChars,
    );
  }
  const safeSourceId = redact(sourceMemberId.trim());
  const source = members.get(sourceMemberId);
  if (!source) {
    return boundedText(
      `[Forked Context Handoff from ${safeSourceId} — source missing: source member is unavailable on this board; no prior summary or file list inherited. Path references are not file transfers or merges.]`,
      maxChars,
    );
  }
  const workspaceNote = source.workspaceMode === "worktree"
    ? "worktree (isolated checkout; not auto-merged)"
    : "main workspace";
  const header = `[Forked Context Handoff from ${source.memberId} (${source.modelAlias}) | source_workspace: ${workspaceNote} | reference only, not a file transfer]`;
  if (header.length >= maxChars) return boundedText(header, maxChars);

  const rawSummary = (source.lastCompactionSummary ?? source.lastSummary)?.trim() ?? "";
  const files = [...source.modifiedFiles].map((file) => redact(file));
  if (rawSummary.length === 0 && files.length === 0) {
    return boundedText(
      `${header}\n\n(Source member has no recorded summary or modified files yet.)`,
      maxChars,
    );
  }

  const parts: string[] = [header];
  let remaining = maxChars - header.length;

  const MAX_FORK_PATHS = 16;
  const MAX_FORK_SUMMARY_CHARS = 4_000;
  // Reserve space for the file list section when modified files exist so
  // a long summary cannot wipe out both the path sample and the omitted count.
  const reserveForFiles = files.length > 0 ? Math.min(Math.floor(remaining * 0.4), 1_600) : 0;

  if (rawSummary.length > 0) {
    const prefix = "\n\n## 前序摘要\n";
    const summaryBudget = Math.min(MAX_FORK_SUMMARY_CHARS, remaining - reserveForFiles - prefix.length);
    if (summaryBudget >= 24) {
      const body = boundedText(redact(rawSummary), summaryBudget);
      parts.push(`## 前序摘要\n${body}`);
      remaining -= prefix.length + body.length;
    }
  }

  if (files.length > 0) {
    const sectionTitle = "## 累计修改文件清单（仅参考，不代表已传输或已合入）\n";
    const sep = "\n\n";
    if (remaining > sep.length + sectionTitle.length + 16) {
      const bodyBudget = remaining - sep.length - sectionTitle.length;
      const cap = Math.min(files.length, MAX_FORK_PATHS);
      const shown: string[] = [];
      let used = 0;
      for (let i = 0; i < cap; i += 1) {
        const line = `- ${files[i]!}`;
        const omittedAfterThis = files.length - (shown.length + 1);
        const footerReserve = omittedAfterThis > 0
          ? `\n- … (+${omittedAfterThis} more files omitted, total ${files.length})`.length
          : 0;
        const lineCost = (shown.length > 0 ? 1 : 0) + line.length;
        if (used + lineCost + footerReserve > bodyBudget) break;
        shown.push(line);
        used += lineCost;
      }
      const omitted = files.length - shown.length;
      if (omitted > 0) {
        const footer = `- … (+${omitted} more files omitted, total ${files.length})`;
        if (shown.length === 0) {
          if (footer.length <= bodyBudget) shown.push(footer);
        } else {
          shown.push(footer);
        }
      }
      if (shown.length > 0) {
        parts.push(`${sectionTitle}${shown.join("\n")}`);
      }
    }
  }

  return boundedText(parts.join("\n\n"), maxChars);
}

export function resumeContextOf(entries: readonly TranscriptEntry[], redact: Redactor): { text: string; count: number } {
  const lines: string[] = [];
  let count = 0;
  for (const entry of entries) {
    if (entry.role !== "user" && entry.role !== "assistant") continue;
    const text = entry.blocks
      .filter((block) => block.kind === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (text.length === 0) continue;
    count += 1;
    lines.push((entry.role === "user" ? "User: " : "Assistant: ") + text);
  }
  if (count === 0) return { text: "", count: 0 };
  const saved = sliceSurrogateSafe(lines.join("\n\n"), -RESUME_CONTEXT_CHARS);
  const text = boundedText(
    redact("Saved context from your interrupted run:\n\n" + saved + "\n\nContinue from where you stopped."),
    MAX_STEER_MESSAGE_LENGTH,
  );
  return { text, count };
}

// P1-03: a reviewer verdict must never be presented as the author's delivery.
// New snapshots carry separate evidence; older ones only have output, so the
// UI detects the documented verdict prefix and labels it honestly instead.

import type { UiTask } from "../src/ui/contract.js";

export type ReviewVerdict = "approved" | "changes_requested" | "invalid";

export interface ReviewHistoryEntry {
  round?: number;
  status?: string;
  verdict?: string;
  model?: string;
  at?: string;
  text?: string;
}

export interface ReviewEvidenceTask extends Pick<UiTask, "output" | "review_status"> {
  verify_cmd?: string;
  verify_failures?: number;
  verify_summary?: string;
  verify_attempts?: number;
  verify_total_failures?: number;
  review_model?: string;
  review_rounds?: number;
  max_review_rounds?: number;
  review_output?: string;
  review_verdict?: ReviewVerdict | string;
  review_attempts?: number;
  review_rework_count?: number;
  review_history?: readonly ReviewHistoryEntry[];
  accepted?: boolean;
}

const VERDICT_PREFIX = /^\s*(APPROVED|CHANGES_REQUESTED)\b/u;

export function verdictLabel(verdict: string | undefined): string {
  if (verdict === "approved") return "通过";
  if (verdict === "changes_requested") return "退回返工";
  if (verdict === "invalid") return "无效判词";
  if (verdict === "passed") return "通过";
  if (verdict === "caught_and_fixed") return "已拦截并修复";
  if (verdict === "in_review") return "审阅中";
  if (verdict === "pending") return "待审阅";
  return verdict ?? "待审阅";
}

/** Old backends replaced output with the verdict; detect the documented prefix. */
export function isLegacyVerdictOutput(task: ReviewEvidenceTask): boolean {
  if (task.review_output !== undefined && task.review_output.trim().length > 0) return false;
  if (typeof task.output !== "string") return false;
  return VERDICT_PREFIX.test(task.output);
}

export interface AuthorOutputView {
  title: string;
  text: string;
  caveat: string | null;
}

/** Returns null when no author delivery is available (never show a verdict here). */
export function authorOutput(task: ReviewEvidenceTask): AuthorOutputView | null {
  if (typeof task.output !== "string" || task.output.length === 0) return null;
  if (isLegacyVerdictOutput(task)) return null;
  return { title: "任务输出（作者交付）", text: task.output, caveat: null };
}

export interface VerdictView {
  title: string;
  text: string;
  badge: string;
  meta: string;
  legacy: boolean;
}

export function verdictView(task: ReviewEvidenceTask): VerdictView | null {
  const separate = typeof task.review_output === "string" && task.review_output.trim().length > 0
    ? task.review_output
    : null;
  const legacy = separate === null && isLegacyVerdictOutput(task);
  const text = separate ?? (legacy ? String(task.output) : "");
  if (!text) return null;
  const badge = verdictLabel(
    typeof task.review_verdict === "string" && task.review_verdict.length > 0 ? task.review_verdict : undefined,
  );
  const meta = [
    task.review_model ? "审阅模型：" + task.review_model : "",
    "轮次：" + String(task.review_rounds ?? 0) + "/" + String(task.max_review_rounds ?? 2),
    task.review_attempts ? "尝试：" + String(task.review_attempts) : "",
    task.review_rework_count ? "返工：" + String(task.review_rework_count) : "",
  ].filter(Boolean).join(" · ");
  return {
    title: separate !== null
      ? "审阅判词（本轮）"
      : "最近审阅判词（旧版后端覆盖了作者输出）",
    text,
    badge,
    meta,
    legacy,
  };
}

export interface ReviewRow {
  title: string;
  detail: string;
  text?: string;
}

/** Per-round evidence: structured history when present, otherwise one summary row. */
export function reviewRows(task: ReviewEvidenceTask): ReviewRow[] {
  const history = task.review_history ?? [];
  if (history.length > 0) {
    return history.map((entry, index) => {
      const round = entry.round ?? index + 1;
      const status = entry.status ? "状态：" + verdictLabel(entry.status) : "";
      const verdict = entry.verdict ? "判词：" + verdictLabel(entry.verdict) : "";
      const model = entry.model ? "模型：" + entry.model : "";
      return {
        title: "第 " + String(round) + " 轮 · " + verdictLabel(entry.verdict ?? entry.status),
        detail: [status, verdict, model].filter(Boolean).join(" · "),
        ...(entry.text ? { text: entry.text } : {}),
      };
    });
  }
  if (task.review_status === undefined) return [];
  return [{
    title: "审阅门禁 · " + verdictLabel(task.review_status),
    detail: "轮次：" + String(task.review_rounds ?? 0) + "/" + String(task.max_review_rounds ?? 2),
  }];
}

export interface VerifyView {
  title: string;
  lines: string[];
}

/** Verification evidence is listed next to (not inside) the author output. */
export function verifyEvidence(task: ReviewEvidenceTask): VerifyView | null {
  const lines = [
    task.verify_cmd ? "命令：" + task.verify_cmd : "",
    task.verify_failures ? "连续失败：" + String(task.verify_failures) : "",
    task.verify_attempts ? "验证尝试：" + String(task.verify_attempts) : "",
    task.verify_total_failures ? "累计失败：" + String(task.verify_total_failures) : "",
  ].filter(Boolean);
  const summary = typeof task.verify_summary === "string" && task.verify_summary.trim().length > 0
    ? task.verify_summary
    : null;
  if (lines.length === 0 && summary === null) return null;
  return { title: "验证证据", lines: summary === null ? lines : [...lines, summary] };
}

export function acceptanceLabel(task: ReviewEvidenceTask): string | null {
  return task.accepted === true ? "已验收" : null;
}

/** Do not infer a pass from task completion, acceptance, or a missing failure counter. */
export function verifyStatus(task: ReviewEvidenceTask): string {
  if (task.verify_failures) return `连续失败 ${task.verify_failures} 次`;
  const firstLine = task.verify_summary?.trim().split(/\r?\n/u, 1)[0];
  if (firstLine) return firstLine;
  return task.verify_attempts ? `已尝试 ${task.verify_attempts} 次` : "暂无验证结果";
}

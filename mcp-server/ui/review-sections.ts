// P1-03: a reviewer verdict must never be presented as the author's delivery.
// New snapshots carry separate evidence; older ones only have output, so the
// UI detects the documented verdict prefix and labels it honestly instead.

import type { UiTask } from "../src/ui/contract.js";

export type ReviewVerdict = "approved" | "changes_requested" | "invalid";

/** Server-computed availability for a manual verdict on this exact task revision. */
export type ReviewEligibility = "not_required" | "active" | "unknown" | "manual_required";

/** Unknown or malformed values fail closed: they are never treated as manual_required. */
export function reviewEligibilityOf(value: unknown): ReviewEligibility | undefined {
  return value === "not_required" || value === "active" || value === "unknown" || value === "manual_required"
    ? value
    : undefined;
}

export function reviewEligibilityLabel(eligibility: ReviewEligibility): string {
  if (eligibility === "manual_required") return "等待人工复核";
  if (eligibility === "active") return "自动审阅进行中";
  if (eligibility === "unknown") return "审阅状态未知";
  return "无需人工复核";
}

/** Active/unknown are read-only: only manual_required may render a verdict control. */
export function reviewEligibilityHint(eligibility: ReviewEligibility): string {
  if (eligibility === "active") {
    return "自动审阅进行中：服务端确认存在活跃的审阅实例。当前仅可读取审阅记录，不能提交人工判词。";
  }
  if (eligibility === "unknown") {
    return "审阅状态未知：服务端无法确认自动审阅已经结束。当前仅可读取审阅记录，不能提交人工判词；请等待或刷新。";
  }
  if (eligibility === "manual_required") {
    return "服务端确认自动审阅已结束且该修订需要人工裁决。请核对本修订的交付、验证记录与审阅历史；人工判词仅对此修订生效。";
  }
  return "";
}

/** Provenance for one review-history row: the stamped channel, never a person's identity. */
export type ReviewHistorySource = "ui" | "model" | "independent_reviewer" | "legacy_unknown";
/** Provenance for a decided plan; independent reviewers never decide plans. */
export type PlanDecisionSource = "ui" | "model" | "automatic_policy" | "legacy_unknown";

/** Missing or unrecognized review provenance is historical, never inferred from a model alias. */
export function reviewHistorySourceOf(value: unknown): ReviewHistorySource {
  return value === "ui" || value === "model" || value === "independent_reviewer" || value === "legacy_unknown"
    ? value : "legacy_unknown";
}

/** Missing or unrecognized plan provenance is historical, never inferred from who was connected. */
export function planDecisionSourceOf(value: unknown): PlanDecisionSource {
  return value === "ui" || value === "model" || value === "automatic_policy" || value === "legacy_unknown"
    ? value : "legacy_unknown";
}

const provenanceLabels: Record<ReviewHistorySource | PlanDecisionSource, string> = {
  ui: "来源：看板 UI 通道",
  model: "来源：模型判词",
  automatic_policy: "来源：自动审批策略",
  independent_reviewer: "来源：独立 reviewer",
  legacy_unknown: "来源：历史记录（来源未知）",
};

/** Provenance channel label only — never an identity or proof that a natural person acted. */
export function reviewSourceLabel(source: unknown): string | null {
  if (source === "ui" || source === "model" || source === "independent_reviewer" || source === "legacy_unknown") {
    return provenanceLabels[source];
  }
  return null;
}

export function reviewHistorySourceLabel(value: unknown): string {
  return provenanceLabels[reviewHistorySourceOf(value)];
}

export function planDecisionSourceLabel(value: unknown): string {
  return provenanceLabels[planDecisionSourceOf(value)];
}

export interface ReviewHistoryEntry {
  round?: number;
  status?: string;
  verdict?: string;
  model?: string;
  at?: string;
  text?: string;
  /** Stamped channel provenance; missing historical rows are shown as legacy_unknown. */
  source?: ReviewHistorySource;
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
  review_eligibility?: ReviewEligibility;
  review_source?: string;
  review_hint?: string;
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
      // The reader/taskEvidence normalize every row to a channel value (old rows
      // become legacy_unknown); a raw caller that supplies no provenance keeps
      // the historical detail shape instead of guessing an actor.
      const source = entry.source === undefined ? "" : reviewHistorySourceLabel(entry.source);
      return {
        title: "第 " + String(round) + " 轮 · " + verdictLabel(entry.verdict ?? entry.status),
        detail: [status, verdict, model, source].filter(Boolean).join(" · "),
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

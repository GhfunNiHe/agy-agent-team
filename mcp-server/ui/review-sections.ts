import { formatDateTime, formatNumber, t, type I18nKey, type I18nParams } from "./i18n/index.js";
// P1-03: a reviewer verdict must never be presented as the author's delivery.
// New snapshots carry separate evidence; older ones only have output, so the
// UI detects the documented verdict prefix and labels it honestly instead.

import type { UiTask } from "../src/ui/contract.js";

import { ZH_CN } from "./i18n/locales/zh-CN.js";

function descriptorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function resolveBackendText(value: unknown, fallback: string): string {
  const desc = descriptorRecord(value);
  const key = desc?.key;
  if (typeof key !== "string" || !Object.hasOwn(ZH_CN, key)) return fallback;
  const raw = descriptorRecord(desc?.params);
  const params: Record<string, I18nParams[string]> = Object.create(null);
  for (const [name, entry] of Object.entries(raw ?? {})) {
    if (typeof entry === "string" || typeof entry === "boolean" || typeof entry === "bigint" || typeof entry === "number") params[name] = entry;
  }
  return t(key as I18nKey, params);
}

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
  if (eligibility === "manual_required") return t("review.reviewEligibilityLabel.copy");
  if (eligibility === "active") return t("review.reviewEligibilityLabel.copy2");
  if (eligibility === "unknown") return t("review.reviewEligibilityLabel.copy3");
  return t("review.reviewEligibilityLabel.copy4");
}

/** Active/unknown are read-only: only manual_required may render a verdict control. */
export function reviewEligibilityHint(eligibility: ReviewEligibility): string {
  if (eligibility === "active") {
    return t("review.reviewEligibilityHint.copy");
  }
  if (eligibility === "unknown") {
    return t("review.reviewEligibilityHint.copy2");
  }
  if (eligibility === "manual_required") {
    return t("review.reviewEligibilityHint.copy3");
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

const provenanceLabels: Record<ReviewHistorySource | PlanDecisionSource, I18nKey> = {
  ui: "review.ui",
  model: "review.model",
  automatic_policy: "review.automaticPolicy",
  independent_reviewer: "review.independentReviewer",
  legacy_unknown: "review.legacyUnknown",
};

/** Provenance channel label only — never an identity or proof that a natural person acted. */
export function reviewSourceLabel(source: unknown): string | null {
  if (source === "ui" || source === "model" || source === "independent_reviewer" || source === "legacy_unknown") {
    return t(provenanceLabels[source]);
  }
  return null;
}

export function reviewHistorySourceLabel(value: unknown): string {
  return t(provenanceLabels[reviewHistorySourceOf(value)]);
}

export function planDecisionSourceLabel(value: unknown): string {
  return t(provenanceLabels[planDecisionSourceOf(value)]);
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
  if (verdict === "approved") return t("review.verdictLabel.copy");
  if (verdict === "changes_requested") return t("review.verdictLabel.copy2");
  if (verdict === "invalid") return t("review.verdictLabel.copy3");
  if (verdict === "passed") return t("review.verdictLabel.copy");
  if (verdict === "caught_and_fixed") return t("board.review.fixed");
  if (verdict === "in_review") return t("board.review.inProgress");
  if (verdict === "pending") return t("review.verdictLabel.copy4");
  return verdict ?? t("review.verdictLabel.copy4");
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
  return { title: t("review.authorOutput.authorOutput"), text: task.output, caveat: null };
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
    task.review_model ? t("board.review.model", { model: task.review_model }) : "",
    t("review.verdictView.meta", { rounds: formatNumber(task.review_rounds ?? 0), maxRounds: String(task.max_review_rounds ?? 2) }),
    task.review_attempts ? t("review.verdictView.meta2", { reviewAttempts: formatNumber(task.review_attempts) }) : "",
    task.review_rework_count ? t("review.verdictView.meta3", { reviewReworkCount: formatNumber(task.review_rework_count) }) : "",
  ].filter(Boolean).join(" · ");
  return {
    title: separate !== null
      ? t("review.verdictView.currentVerdict")
      : t("review.verdictView.legacyVerdict"),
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
      const status = entry.status ? t("review.reviewRows.status", { verdict: verdictLabel(entry.status) }) : "";
      const verdict = entry.verdict ? t("review.reviewRows.verdict", { verdict: verdictLabel(entry.verdict) }) : "";
      const model = entry.model ? t("review.reviewRows.model", { model: entry.model }) : "";
      // The reader/taskEvidence normalize every row to a channel value (old rows
      // become legacy_unknown); a raw caller that supplies no provenance keeps
      // the historical detail shape instead of guessing an actor.
      const source = entry.source === undefined ? "" : reviewHistorySourceLabel(entry.source);
      return {
        title: t("review.reviewRows.title", { round: formatNumber(round), verdict: verdictLabel(entry.verdict ?? entry.status) }),
        detail: [status, verdict, model, source].filter(Boolean).join(" · "),
        ...(entry.text ? { text: entry.text } : {}),
      };
    });
  }
  if (task.review_status === undefined) return [];
  return [{
    title: t("review.reviewRows.title2", { verdict: verdictLabel(task.review_status) }),
    detail: t("review.verdictView.meta", { rounds: formatNumber(task.review_rounds ?? 0), maxRounds: String(task.max_review_rounds ?? 2) }),
  }];
}

export interface VerifyView {
  title: string;
  lines: string[];
}

/** Verification evidence is listed next to (not inside) the author output. */
export function verifyEvidence(task: ReviewEvidenceTask): VerifyView | null {
  const lines = [
    task.verify_cmd ? t("review.verifyEvidence.lines", { verifyCmd: task.verify_cmd }) : "",
    task.verify_failures ? t("review.verifyEvidence.lines2", { verifyFailures: formatNumber(task.verify_failures) }) : "",
    task.verify_attempts ? t("review.verifyEvidence.lines3", { verifyAttempts: formatNumber(task.verify_attempts) }) : "",
    task.verify_total_failures ? t("review.verifyEvidence.lines4", { verifyTotalFailures: formatNumber(task.verify_total_failures) }) : "",
  ].filter(Boolean);
  const summary = typeof task.verify_summary === "string" && task.verify_summary.trim().length > 0
    ? task.verify_summary
    : null;
  if (lines.length === 0 && summary === null) return null;
  return { title: t("review.verifyEvidence.verifyEvidence"), lines: summary === null ? lines : [...lines, summary] };
}

export function acceptanceLabel(task: ReviewEvidenceTask): string | null {
  return task.accepted === true ? t("review.acceptanceLabel.accepted") : null;
}

/** Do not infer a pass from task completion, acceptance, or a missing failure counter. */
export function verifyStatus(task: ReviewEvidenceTask): string {
  if (task.verify_failures) return t("review.verifyStatus.copy", { verifyFailures: task.verify_failures });
  const firstLine = task.verify_summary?.trim().split(/\r?\n/u, 1)[0];
  if (firstLine) return firstLine;
  return task.verify_attempts ? t("review.verifyStatus.copy2", { verifyAttempts: task.verify_attempts }) : t("review.verifyStatus.copy3");
}

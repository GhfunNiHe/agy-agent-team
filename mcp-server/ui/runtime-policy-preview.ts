import { formatNumber, getLocale, t } from "./i18n/index.js";
/**
 * Pure local projection of the runtime-policy form draft.
 *
 * The preview only explains how many fixed increments a new member would have
 * left after exhausting its first window. It never submits, mutates or widens
 * policy, and it does not claim to be a model or member final allowance.
 */

export const MAX_AUTO_CONTINUE_TOTAL_TURNS = 2000;

const FIELD_LIMITS = {
  defaultMaxTurns: { min: 1, max: 1000, label: "settings.policy.defaultMaxTurns" },
  readOnlyMaxTurns: { min: 1, max: 1000, label: "settings.policy.readOnlyMaxTurns" },
  continueTurnIncrement: { min: 1, max: 500, label: "settings.policy.continueTurnIncrement" },
  maxAutoContinues: { min: 0, max: 10, label: "settings.policy.maxAutoContinues" },
  autoContinueMaxTotalTurns: { min: 1, max: 2000, label: "settings.policy.autoContinueMaxTotalTurns" },
} as const;

export type RuntimePolicyPreviewKey = keyof typeof FIELD_LIMITS;
export type RuntimePolicyPreviewApproval = "strict" | "other" | "unobservable";
export type RuntimePolicyPreviewScope = "global" | "workspace";

export interface RuntimePolicyPreviewDraft {
  readonly values: Record<RuntimePolicyPreviewKey, string>;
  readonly allowLeaderAutoContinue: boolean;
  readonly allowLeaderAutoContinueVisible: boolean;
  readonly approval: RuntimePolicyPreviewApproval;
}

export interface RuntimePolicyPreviewRoleLine {
  readonly key: "programming" | "readOnly";
  readonly text: string;
}

export interface RuntimePolicyPreviewModel {
  readonly heading: string;
  readonly roles: readonly RuntimePolicyPreviewRoleLine[];
  readonly notes: readonly string[];
  readonly error: string | null;
}

function parseBoundedInteger(raw: string | undefined, limits: { min: number; max: number }): number | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < limits.min || value > limits.max) return null;
  return value;
}

function roleLine(roleLabel: string, initial: number, increment: number, maxContinues: number, cap: number): string {
  const expected = Math.max(0, Math.min(maxContinues, Math.floor((cap - initial) / increment)));
  const base = t("runtimePolicy.preview.roleLine.base", { roleLabel, initial: formatNumber(initial, { useGrouping: false }), maxContinues: formatNumber(maxContinues, { useGrouping: false }), increment: formatNumber(increment, { useGrouping: false }), cap: formatNumber(cap, { useGrouping: false }), expected: formatNumber(expected, { useGrouping: false }) });
  if (maxContinues === 0 || expected >= maxContinues) return base;
  const required = initial + maxContinues * increment;
  if (required > MAX_AUTO_CONTINUE_TOTAL_TURNS) {
    return t("runtimePolicy.preview.roleLine.copy", { base, maxContinues: formatNumber(maxContinues, { useGrouping: false }), required: formatNumber(required, { useGrouping: false }), maxAutoContinueTotalTurns: formatNumber(MAX_AUTO_CONTINUE_TOTAL_TURNS, { useGrouping: false }) });
  }
  return t("runtimePolicy.preview.roleLine.copy2", { base, maxContinues: formatNumber(maxContinues, { useGrouping: false }), required: formatNumber(required, { useGrouping: false }) });
}

export function buildRuntimePolicyPreview(scope: RuntimePolicyPreviewScope, draft: RuntimePolicyPreviewDraft): RuntimePolicyPreviewModel {
  const scopeLabel = scope === "global" ? t("runtimePolicy.preview.buildRuntimePolicyPreview.scopeLabel") : t("runtimePolicy.preview.buildRuntimePolicyPreview.scopeLabel2");
  const heading = t("runtimePolicy.preview.buildRuntimePolicyPreview.heading", { scopeLabel });
  const parsed = {} as Record<RuntimePolicyPreviewKey, number>;
  const invalid: string[] = [];
  for (const key of Object.keys(FIELD_LIMITS) as RuntimePolicyPreviewKey[]) {
    const value = parseBoundedInteger(draft.values[key], FIELD_LIMITS[key]);
    if (value === null) invalid.push(t(FIELD_LIMITS[key].label));
    else parsed[key] = value;
  }
  if (invalid.length > 0) {
    return {
      heading,
      roles: [],
      notes: [],
      error: t("runtimePolicy.preview.buildRuntimePolicyPreview.error", { invalid: new Intl.ListFormat(getLocale()).format(invalid) }),
    };
  }
  const notes: string[] = [];
  if (draft.allowLeaderAutoContinueVisible && !draft.allowLeaderAutoContinue) {
    notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push"));
  }
  if (parsed.maxAutoContinues === 0) {
    notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push2"));
  }
  if (draft.approval === "strict") {
    notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push3"));
  } else if (draft.approval === "unobservable") {
    notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push4"));
  }
  notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push5"));
  notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push6"));
  notes.push(t("runtimePolicy.preview.buildRuntimePolicyPreview.push7"));
  return {
    heading,
    roles: [
      { key: "programming", text: roleLine(t("runtimePolicy.preview.buildRuntimePolicyPreview.text"), parsed.defaultMaxTurns, parsed.continueTurnIncrement, parsed.maxAutoContinues, parsed.autoContinueMaxTotalTurns) },
      { key: "readOnly", text: roleLine(t("memberDetail.updateMetrics.chip"), parsed.readOnlyMaxTurns, parsed.continueTurnIncrement, parsed.maxAutoContinues, parsed.autoContinueMaxTotalTurns) },
    ],
    notes,
    error: null,
  };
}

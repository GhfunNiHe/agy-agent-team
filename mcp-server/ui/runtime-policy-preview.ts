/**
 * Pure local projection of the runtime-policy form draft.
 *
 * The preview only explains how many fixed increments a new member would have
 * left after exhausting its first window. It never submits, mutates or widens
 * policy, and it does not claim to be a model or member final allowance.
 */

export const MAX_AUTO_CONTINUE_TOTAL_TURNS = 2000;

const FIELD_LIMITS = {
  defaultMaxTurns: { min: 1, max: 1000, label: "编程默认轮数" },
  readOnlyMaxTurns: { min: 1, max: 1000, label: "只读默认轮数" },
  continueTurnIncrement: { min: 1, max: 500, label: "单次续跑增量" },
  maxAutoContinues: { min: 0, max: 10, label: "Leader 自动续跑上限" },
  autoContinueMaxTotalTurns: { min: 1, max: 2000, label: "自动续跑累计轮数上限" },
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

function roleLine(roleLabel: "编程" | "只读", initial: number, increment: number, maxContinues: number, cap: number): string {
  const expected = Math.max(0, Math.min(maxContinues, Math.floor((cap - initial) / increment)));
  const base = `${roleLabel}初始 ${initial} 轮。Leader 最多可追加 ${maxContinues} 次，每次 ${increment} 轮；累计上限 ${cap}。用满首窗后预计可追加 ${expected} 次。`;
  if (maxContinues === 0 || expected >= maxContinues) return base;
  const required = initial + maxContinues * increment;
  if (required > MAX_AUTO_CONTINUE_TOTAL_TURNS) {
    return base + `如希望预留 ${maxContinues} 次，累计上限至少为 ${required}；但超出允许范围（最大 ${MAX_AUTO_CONTINUE_TOTAL_TURNS}），当前不可达。`;
  }
  return base + `如希望预留 ${maxContinues} 次，累计上限至少为 ${required}。`;
}

export function buildRuntimePolicyPreview(scope: RuntimePolicyPreviewScope, draft: RuntimePolicyPreviewDraft): RuntimePolicyPreviewModel {
  const scopeLabel = scope === "global" ? "全局作用域" : "当前项目作用域";
  const heading = `当前预览：${scopeLabel}基础策略（按当前表单值；含未保存草稿时按草稿计算）`;
  const parsed = {} as Record<RuntimePolicyPreviewKey, number>;
  const invalid: string[] = [];
  for (const key of Object.keys(FIELD_LIMITS) as RuntimePolicyPreviewKey[]) {
    const value = parseBoundedInteger(draft.values[key], FIELD_LIMITS[key]);
    if (value === null) invalid.push(FIELD_LIMITS[key].label);
    else parsed[key] = value;
  }
  if (invalid.length > 0) {
    return {
      heading,
      roles: [],
      notes: [],
      error: `无法估算：请检查${invalid.join("、")}是否为空、非整数或超出允许范围。`,
    };
  }
  const notes: string[] = [];
  if (draft.allowLeaderAutoContinueVisible && !draft.allowLeaderAutoContinue) {
    notes.push("Leader 自动续跑已关闭：不会自动续跑。");
  }
  if (parsed.maxAutoContinues === 0) {
    notes.push("Leader 自动续跑上限为 0 次：不会自动续跑。");
  }
  if (draft.approval === "strict") {
    notes.push("严格审批下，Leader 自动续跑会被拒绝。");
  } else if (draft.approval === "unobservable") {
    notes.push("审批状态不可观测：实际能否自动续跑取决于运行时审批设置。");
  }
  notes.push("仅按轮数估算：新成员用满首窗、每次跑满再按固定增量计算的轮数空间，不是系统自动续跑承诺。");
  notes.push("仅预览当前作用域基础策略，不含模型/供应商覆盖或显式派工 max_turns，不代表某个模型或成员的最终额度。");
  notes.push("累计上限不会截短初始额度。");
  return {
    heading,
    roles: [
      { key: "programming", text: roleLine("编程", parsed.defaultMaxTurns, parsed.continueTurnIncrement, parsed.maxAutoContinues, parsed.autoContinueMaxTotalTurns) },
      { key: "readOnly", text: roleLine("只读", parsed.readOnlyMaxTurns, parsed.continueTurnIncrement, parsed.maxAutoContinues, parsed.autoContinueMaxTotalTurns) },
    ],
    notes,
    error: null,
  };
}

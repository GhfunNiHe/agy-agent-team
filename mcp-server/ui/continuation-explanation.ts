import type { UiNode } from "../src/ui/contract.js";

// The frozen runtime policy is capped at 500; the legacy action contract also accepts larger increments.
const MAX_FROZEN_CONTINUE_INCREMENT = 500;

function fixedGrantCheck(used: number, increment: number, cap: number): string {
  const next = used + increment;
  const sum = Number.isSafeInteger(next) ? ` = ${next}` : "";
  return `${used} + ${increment}${sum}，${increment > cap - used ? "超过" : "未超过"}累计上限 ${cap} 轮`;
}

/** Describes the turn rules only; never decides whether an action is available. */
export function continuationExplanation(node: UiNode, runtimeConnected: boolean): string[] {
  const source = "初始额度来源未知。";
  const {
    turn_count: total, turns_used: used, max_turns: limit, continue_turn_increment: increment,
    auto_continue_count: grants, max_auto_continues: maxGrants,
    auto_continue_max_total_turns: cap, allow_leader_auto_continue: enabled,
  } = node;
  if (!runtimeConnected || (total === undefined && grants === undefined && maxGrants === undefined
    && cap === undefined && enabled === undefined)) {
    return [source + "缺少成员的实时续跑证据，不估算次数。"];
  }

  const lines = [`Leader 续跑已用 ${grants ?? "—"} / ${maxGrants ?? "—"} 次；累计上限 ${cap ?? "—"} 轮。`];
  if (enabled === false) {
    lines.push("该成员的运行策略已关闭 Leader 续跑。");
  } else if (grants !== undefined && maxGrants !== undefined && grants >= maxGrants) {
    lines.push("已达 Leader 续跑次数上限。");
  } else if (enabled !== true || grants === undefined || maxGrants === undefined
    || total === undefined || cap === undefined || increment === undefined) {
    lines.push("续跑证据不完整，不估算次数。");
  } else if (used !== undefined && used > total) {
    lines.push("当前窗口用量高于累计用量，续跑证据不一致，不估算次数。");
  } else if (!Number.isSafeInteger(increment) || increment < 1 || increment > MAX_FROZEN_CONTINUE_INCREMENT) {
    lines.push("固定增量超出运行策略允许范围，不估算次数。");
  } else {
    let check = `按固定 +${increment} 轮计算，若现在申请：${fixedGrantCheck(total, increment, cap)}。`;
    if (used === undefined || limit === undefined) {
      check += "无法核算用满当前窗口后的额度。";
    } else if (used < limit) {
      const atWindowEnd = total + (limit - used);
      check += Number.isSafeInteger(atWindowEnd)
        ? `当前窗口未用完；若用满，${fixedGrantCheck(atWindowEnd, increment, cap)}。`
        : "当前窗口未用完；无法核算用满后的额度。";
    }
    lines.push(check + "这里只核算轮数；其他申请量需重算。");
  }
  lines.push(source + "当前审批模式未上报。即使聊天已获准，Leader 仍须通过运行时校验；严格审批禁止 Leader 续跑。手动续跑不占 Leader 次数、不受其累计上限限制，仍须校验状态和预算。");
  return lines;
}

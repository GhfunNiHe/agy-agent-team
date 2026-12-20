import { formatNumber, t } from "./i18n/index.js";
import type { UiNode } from "../src/ui/contract.js";

// The frozen runtime policy is capped at 500; the legacy action contract also accepts larger increments.
const MAX_FROZEN_CONTINUE_INCREMENT = 500;

function fixedGrantCheck(used: number, increment: number, cap: number): string {
  const next = used + increment;
  const sum = Number.isSafeInteger(next) ? ` = ${formatNumber(next, { useGrouping: false })}` : "";
  return t(increment > cap - used ? "runtimePolicy.continuation.fixedGrantCheck.copy" : "runtimePolicy.continuation.fixedGrantCheck.copy2", {
    used: formatNumber(used, { useGrouping: false }), increment: formatNumber(increment, { useGrouping: false }), sum, cap: formatNumber(cap, { useGrouping: false }),
  });
}

/** Describes the turn rules only; never decides whether an action is available. */
export function continuationExplanation(node: UiNode, runtimeConnected: boolean): string[] {
  const source = t("runtimePolicy.continuation.continuationExplanation.source");
  const {
    turn_count: total, turns_used: used, max_turns: limit, continue_turn_increment: increment,
    auto_continue_count: grants, max_auto_continues: maxGrants,
    auto_continue_max_total_turns: cap, allow_leader_auto_continue: enabled,
  } = node;
  if (!runtimeConnected || (total === undefined && grants === undefined && maxGrants === undefined
    && cap === undefined && enabled === undefined)) {
    return [t("runtimePolicy.continuation.continuationExplanation.copy", { source })];
  }

  const lines = [t("runtimePolicy.continuation.continuationExplanation.lines", {
    grants: grants === undefined ? "—" : formatNumber(grants, { useGrouping: false }),
    maxGrants: maxGrants === undefined ? "—" : formatNumber(maxGrants, { useGrouping: false }),
    cap: cap === undefined ? "—" : formatNumber(cap, { useGrouping: false }),
  })];
  if (enabled === false) {
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push"));
  } else if (grants !== undefined && maxGrants !== undefined && grants >= maxGrants) {
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push2"));
  } else if (enabled !== true || grants === undefined || maxGrants === undefined
    || total === undefined || cap === undefined || increment === undefined) {
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push3"));
  } else if (used !== undefined && used > total) {
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push4"));
  } else if (!Number.isSafeInteger(increment) || increment < 1 || increment > MAX_FROZEN_CONTINUE_INCREMENT) {
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push5"));
  } else {
    let check = t("runtimePolicy.continuation.continuationExplanation.check", { increment: formatNumber(increment, { useGrouping: false }), outcome: fixedGrantCheck(total, increment, cap) });
    if (used === undefined || limit === undefined) {
      check += t("runtimePolicy.continuation.continuationExplanation.check2");
    } else if (used < limit) {
      const atWindowEnd = total + (limit - used);
      check += Number.isSafeInteger(atWindowEnd)
        ? t("runtimePolicy.continuation.continuationExplanation.check3", { outcome: fixedGrantCheck(atWindowEnd, increment, cap) })
        : t("runtimePolicy.continuation.continuationExplanation.check4");
    }
    lines.push(t("runtimePolicy.continuation.continuationExplanation.push6", { check }));
  }
  lines.push(t("runtimePolicy.continuation.continuationExplanation.push7", { source }));
  return lines;
}

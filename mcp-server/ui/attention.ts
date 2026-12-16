import type { UiEvent, UiNode, UiSnapshot, UiTask } from "../src/ui/contract";

/** Only propose a grant when it would actually reopen this member's prompt. */
export function budgetNotice(snapshot: UiSnapshot, previous: UiSnapshot): string {
  const blocked = snapshot.nodes.filter(node => node.block_reason === "budget_limit_reached" || node.budget_exhausted?.length);
  const fresh = blocked.filter(node => !previous.nodes.some(old => old.id === node.id && old.block_reason === "budget_limit_reached"));
  const node = fresh.length === 1 ? fresh[0] : undefined;
  const limits = node?.budget_exhausted;
  if (limits?.includes("cost") || limits?.includes("tokens")) {
    const affected = [limits.includes("tokens") && "Token", limits.includes("cost") && "费用"].filter(Boolean).join("、");
    return `${affected}预算已达上限或无法核价。仅加轮数不能继续，请让 Lead 核实额度。`;
  }
  const step = node?.continue_turn_increment ?? snapshot.continue_turn_increment;
  return node?.can_continue && step ? `外部队友已达到轮次上限，可增加 ${step} 轮继续。`
    : "外部队友已达到预算上限，请让 Lead 核对轮次、Token 和费用限额。";
}

export function verifyNotice(snapshot: UiSnapshot, previous: UiSnapshot): string {
  const fresh = snapshot.tasks.filter(task => task.status === "blocked" && task.status_reason === "verify_cmd_failed"
    && !previous.tasks.some(old => old.id === task.id && old.status_reason === "verify_cmd_failed"));
  const failures = fresh.length === 1 ? fresh[0]?.verify_failures : undefined;
  return `任务 verify_cmd 连续失败${failures ? ` ${failures} 次` : ""}已进入阻塞，请查看验证日志。`;
}

export type AttentionTarget =
  | { kind: "plan" }
  | { kind: "member"; memberId: string }
  | { kind: "task"; taskId: string };

export interface AttentionItem {
  id: string;
  /** Stable signature incorporating timestamp/detail so dismissing an old alert won't suppress new alerts. */
  signature: string;
  priority: 0 | 1 | 2;
  priorityLabel: "P0" | "P1" | "P2";
  tone: "rose" | "amber";
  title: string;
  detail: string;
  actionLabel: string;
  target: AttentionTarget;
}

export interface AttentionScope {
  workspaceRoot?: string | null;
  boardId?: string | null;
}

/**
 * Side-channel parse completeness recorded by snapshot-reader for the objects it
 * returns. readSnapshot fills public defaults for missing/invalid/truncated input,
 * so Attention P-3 needs proof of what was explicit in the raw payload. Kept in a
 * WeakMap by output object identity so the public snapshot shape stays unchanged,
 * and kept in this DOM-free module so Node-side typecheck never pulls DOM views in.
 */
export interface SnapshotCompleteness {
  /** Raw top-level tasks was an array with every entry parsed and none truncated. */
  tasks: boolean;
  /** Raw top-level task_count was a finite number matching the raw tasks array length. */
  taskCount: boolean;
}

export interface NodeCompleteness {
  /** Raw node kind was explicitly one of the valid literals. */
  kind: boolean;
  /** Raw node can_message was an explicit boolean. */
  canMessage: boolean;
  /** Raw node task_ids was a complete array of strings (no invalid entries, not truncated). */
  taskIds: boolean;
}

interface SnapshotOrigin {
  evidence: SnapshotCompleteness;
  sourceNodes: readonly UiNode[];
  sourceTasks: readonly UiTask[];
}

interface NodeOriginRecord {
  origin: SnapshotOrigin;
  completeness: NodeCompleteness;
}

// Bind the evidence to the snapshot, its nodes/tasks arrays and every produced node,
// because real UI code shallow-copies the top-level snapshot (main.ts native_activity)
// while keeping the same arrays and node objects.
const snapshotOrigins = new WeakMap<object, SnapshotOrigin>();
const nodeOrigins = new WeakMap<object, NodeOriginRecord>();

/** Called once by snapshot-reader after parsing; never exposed on serialized snapshots. */
export function registerSnapshotCompleteness(
  snapshot: UiSnapshot,
  evidence: SnapshotCompleteness,
  nodeEvidence: ReadonlyArray<readonly [UiNode, NodeCompleteness]>,
): void {
  const origin: SnapshotOrigin = {
    evidence,
    sourceNodes: snapshot.nodes,
    sourceTasks: snapshot.tasks,
  };
  snapshotOrigins.set(snapshot, origin);
  if (typeof snapshot.nodes === "object" && snapshot.nodes !== null) snapshotOrigins.set(snapshot.nodes, origin);
  if (typeof snapshot.tasks === "object" && snapshot.tasks !== null) snapshotOrigins.set(snapshot.tasks, origin);
  for (const [node, completeness] of nodeEvidence) nodeOrigins.set(node, { origin, completeness });
}

function snapshotOriginOf(snapshot: UiSnapshot | null | undefined): SnapshotOrigin | null {
  if (typeof snapshot !== "object" || snapshot === null) return null;
  const direct = snapshotOrigins.get(snapshot);
  if (direct) return direct;
  if (Array.isArray(snapshot.nodes)) {
    const byNodes = snapshotOrigins.get(snapshot.nodes);
    if (byNodes) return byNodes;
  }
  if (Array.isArray(snapshot.tasks)) {
    const byTasks = snapshotOrigins.get(snapshot.tasks);
    if (byTasks) return byTasks;
  }
  return null;
}

export function readSnapshotCompleteness(snapshot: UiSnapshot | null | undefined): SnapshotCompleteness | null {
  return snapshotOriginOf(snapshot)?.evidence ?? null;
}

export function readNodeCompleteness(
  snapshot: UiSnapshot | null | undefined,
  node: UiNode | null | undefined,
): NodeCompleteness | null {
  if (typeof node !== "object" || node === null) return null;
  const origin = snapshotOriginOf(snapshot);
  if (!origin) return null;
  const record = nodeOrigins.get(node);
  if (!record || record.origin !== origin) return null;
  return record.completeness;
}

const APPROVAL_REASON_RE = /approv|permis|confirm|auth|high.?risk|scope|审批|放行|权限|越界/iu;
const TURN_RATIO_RE = /(\d{1,4}\s*\/\s*\d{1,4})/u;

/** Where an approver confirms a permission/high-risk request; never a one-click grant. */
const CONFIRM_HINT = "请在 Lead 对话或宿主审批窗口确认";

/** Appends the confirmation location unless the reason already names a concrete place. */
function withConfirmHint(reason: string): string {
  if (/Lead\s*对话|宿主审批窗口/u.test(reason)) return reason;
  const trimmed = reason.replace(/[\s。；，,;]+$/u, "");
  return `${trimmed}，${CONFIRM_HINT}`;
}

function isApprovalReason(reason: string | undefined): boolean {
  return typeof reason === "string" && reason.length > 0 && APPROVAL_REASON_RE.test(reason);
}

/** Extract the most specific single-line error or block reason for a member node. */
export function extractNodeErrorSummary(node: UiNode): string {
  if (node.block_reason && node.block_reason.trim()) return node.block_reason.trim();
  const logs = Array.isArray(node.logs) ? node.logs : [];
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const entry = logs[i];
    if (entry && (entry.state === "error" || entry.state === "blocked") && entry.label?.trim()) {
      return entry.label.trim();
    }
  }
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const label = logs[i]?.label?.trim();
    if (label) return label;
  }
  return node.can_continue ? "可续跑或发送纠偏指令" : "执行已中断，点击查看详情与关联任务";
}

function findOwnerNode(task: UiTask, nodes: readonly UiNode[]): UiNode | undefined {
  for (const node of nodes) {
    if (Array.isArray(node.task_ids) && node.task_ids.includes(task.id)) return node;
  }
  if (task.owner) {
    return nodes.find((node) => node.id === task.owner || node.label === task.owner);
  }
  return undefined;
}

const KNOWN_TASK_STATUSES: ReadonlySet<string> = new Set([
  "pending", "in_progress", "completed", "blocked", "interrupted",
]);

/**
 * True only when the snapshot proves a historical external error node has no real
 * action left and no unfinished linked task, so its node-level P2 would only
 * repeat a dead "立即介入" call to action. Any missing or unverifiable evidence
 * (runtime disconnected, missing capability, truncated task list, unknown
 * association) conservatively keeps the node-level P2.
 */
function isInactiveHistoricalErrorNode(node: UiNode, snapshot: UiSnapshot): boolean {
  if (node.kind !== "external" || node.state !== "error") return false;
  // Capability flags are only authoritative when the runtime channel explicitly reported connected.
  if (snapshot.runtime_connected !== true) return false;
  // Missing can_message is unknown, not proof that the member cannot be messaged.
  if (node.can_message !== false) return false;
  if (
    node.can_continue === true
    || node.can_resume === true
    || node.can_switch_model === true
    || node.can_kill === true
  ) {
    return false;
  }
  if (!Array.isArray(node.task_ids) || !Array.isArray(snapshot.tasks)) return false;
  // Without a finite unfiltered count equal to the visible list, omitted tasks may still be unfinished.
  if (typeof snapshot.task_count !== "number" || !Number.isFinite(snapshot.task_count)) return false;
  if (snapshot.task_count !== snapshot.tasks.length) return false;
  // Snapshots parsed by readSnapshot carry side-channel completeness evidence bound to
  // the snapshot, its nodes/tasks arrays and each produced node. Any hit means the
  // object came from readSnapshot: filled defaults (kind="external", can_message=false,
  // task_ids=[], tasks=[], task_count fallback) must never be treated as explicit proof
  // of no action, and shallow copies are only trusted while they keep the exact arrays
  // and node objects readSnapshot produced (replaced arrays/nodes stay conservative).
  const origin = snapshotOriginOf(snapshot)
    ?? (typeof node === "object" && node !== null ? nodeOrigins.get(node)?.origin : undefined)
    ?? null;
  if (origin) {
    if (!origin.evidence.tasks || !origin.evidence.taskCount) return false;
    const nodeRecord = nodeOrigins.get(node);
    if (!nodeRecord || nodeRecord.origin !== origin) return false;
    if (snapshot.nodes !== origin.sourceNodes || snapshot.tasks !== origin.sourceTasks) return false;
    if (
      !nodeRecord.completeness.kind
      || !nodeRecord.completeness.canMessage
      || !nodeRecord.completeness.taskIds
    ) {
      return false;
    }
  }
  const linkedTaskIds = new Set(node.task_ids);
  const presentTaskIds = new Set<string>();
  for (const task of snapshot.tasks) {
    if (!task || typeof task.id !== "string") return false;
    presentTaskIds.add(task.id);
  }
  // A node task id outside the visible list leaves the association unverifiable.
  for (const taskId of linkedTaskIds) {
    if (!presentTaskIds.has(taskId)) return false;
  }
  for (const task of snapshot.tasks) {
    const linked = linkedTaskIds.has(task.id)
      || (typeof task.owner === "string" && task.owner.length > 0 && (task.owner === node.id || task.owner === node.label));
    if (!linked) continue;
    if (!KNOWN_TASK_STATUSES.has(task.status)) return false;
    if (task.status !== "completed") return false;
  }
  return true;
}

/**
 * Aggregate prioritized Human-on-the-Loop interrupt items from the current snapshot.
 * Ordering: P0 (permission/high-risk) > P1 (draft plan) > P2 (blocked/interrupted/error).
 */
export function collectAttentionItems(snapshot: UiSnapshot | null, scope?: AttentionScope): AttentionItem[] {
  if (!snapshot) return [];
  // Scope every signature by project + board so dismissing an alert in one project
  // can never hide the same node/task ID in another project or board.
  const prefix = JSON.stringify([scope?.workspaceRoot ?? "", scope?.boardId || snapshot.board_id || ""]) + "|";
  const items: AttentionItem[] = [];
  const seenNodes = new Set<string>();
  const seenTasks = new Set<string>();

  // P0: Permission / high-risk request awaiting a human confirmation
  for (const node of snapshot.nodes) {
    if (node.state === "blocked" && isApprovalReason(node.block_reason)) {
      seenNodes.add(node.id);
      const detail = withConfirmHint(node.block_reason || "等待人工确认高危操作或工具权限");
      items.push({
        id: `p0:node:${node.id}`,
        signature: `${prefix}p0:node:${node.id}:${node.updated_at ?? ""}:${detail}`,
        priority: 0,
        priorityLabel: "P0",
        tone: "rose",
        title: `${node.label} 待权限确认`,
        detail,
        actionLabel: "查看原因",
        target: { kind: "member", memberId: node.id },
      });
    }
  }
  for (const task of snapshot.tasks) {
    const scopeBlocked = task.has_scope_conflict === true && task.status !== "completed";
    const approvalBlocked = task.status === "blocked" && isApprovalReason(task.status_reason);
    if (scopeBlocked || approvalBlocked) {
      seenTasks.add(task.id);
      const owner = findOwnerNode(task, snapshot.nodes);
      if (owner) seenNodes.add(owner.id);
      // A scope overlap is an advisory warning, never a confirmed interception, so
      // only the approval case may state that a human decision is pending.
      const ownerNote = owner ? `负责人：${owner.label}` : "";
      const reason = task.status_reason || ownerNote;
      const detail = approvalBlocked
        ? withConfirmHint(reason || "需人工确认后继续")
        : [reason, "写域与其他任务存在 advisory 重叠告警，请查看详情核对"].filter(Boolean).join("；");
      items.push({
        id: `p0:task:${task.id}`,
        signature: `${prefix}p0:task:${task.id}:r${task.revision ?? 0}:${detail}`,
        priority: 0,
        priorityLabel: "P0",
        tone: "rose",
        title: approvalBlocked
          ? `任务 ${task.subject} 等待权限确认`
          : `任务 ${task.subject} 存在写域冲突告警`,
        detail,
        actionLabel: "查看原因",
        target: owner ? { kind: "member", memberId: owner.id } : { kind: "task", taskId: task.id },
      });
    }
  }

  // P1: Draft plan awaiting a Lead decision in the conversation
  if (snapshot.plan?.status === "draft") {
    items.push({
      id: `p1:plan:${snapshot.plan.revision}`,
      signature: `${prefix}p1:plan:${snapshot.plan.revision}:${snapshot.plan.task_count}`,
      priority: 1,
      priorityLabel: "P1",
      tone: "amber",
      title: `计划草稿 v${snapshot.plan.revision} 待审批`,
      detail: `${snapshot.plan.task_count} 项任务待在 Lead 对话中确认（批准仅创建任务，不会自动开始执行）`,
      actionLabel: "查看计划",
      target: { kind: "plan" },
    });
  }

  // P2: Blocked / interrupted tasks & blocked / error nodes
  for (const task of snapshot.tasks) {
    if (seenTasks.has(task.id)) continue;
    if (task.status !== "blocked" && task.status !== "interrupted") continue;
    seenTasks.add(task.id);
    const owner = findOwnerNode(task, snapshot.nodes);
    if (owner) seenNodes.add(owner.id);
    const reason = task.status_reason
      || (task.verify_failures ? `verify 连续失败 ${task.verify_failures} 次` : "")
      || (owner ? extractNodeErrorSummary(owner) : "")
      || (task.status === "interrupted" ? "执行已中断，等待恢复或重试" : "任务处于阻塞状态");
    const detail = owner ? `${owner.label} · ${reason}` : reason;
    items.push({
      id: `p2:task:${task.id}`,
      signature: `${prefix}p2:task:${task.id}:r${task.revision ?? 0}:${task.status}:${reason}`,
      priority: 2,
      priorityLabel: "P2",
      tone: "amber",
      title: `${task.status === "interrupted" ? "任务已中断" : "任务已阻塞"}：${task.subject}`,
      detail,
      actionLabel: "立即介入",
      target: owner ? { kind: "member", memberId: owner.id } : { kind: "task", taskId: task.id },
    });
  }

  for (const node of snapshot.nodes) {
    if (seenNodes.has(node.id)) continue;
    if (node.state !== "blocked" && node.state !== "error") continue;
    // P-3: a historical external error node with no action and no unfinished linked task
    // keeps its record/logs but no longer raises a dead "立即介入" P2.
    if (isInactiveHistoricalErrorNode(node, snapshot)) continue;
    seenNodes.add(node.id);
    const detail = extractNodeErrorSummary(node);
    items.push({
      id: `p2:node:${node.id}`,
      signature: `${prefix}p2:node:${node.id}:${node.state}:${node.updated_at ?? ""}:${detail}`,
      priority: 2,
      priorityLabel: "P2",
      tone: "amber",
      title: `${node.label} ${node.state === "error" ? "发生异常" : "已阻塞"}`,
      detail,
      actionLabel: "立即介入",
      target: { kind: "member", memberId: node.id },
    });
  }

  items.sort((a, b) => a.priority - b.priority);
  return items;
}

/** Responsive default for M4 Compact Crew Strip: < 680px defaults to compact unless overridden. */
export function resolveCrewCompact(viewportWidth: number, manualOverride: boolean | null): boolean {
  if (manualOverride !== null) return manualOverride;
  return viewportWidth < 680;
}

/** Extract a concise turn ratio badge (e.g. "18/60") from a node's recent logs when available. */
export function extractTurnBadge(node: UiNode): string {
  const logs = Array.isArray(node.logs) ? node.logs : [];
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const label = logs[i]?.label ?? "";
    const match = TURN_RATIO_RE.exec(label);
    if (match?.[1]) return match[1].replace(/\s+/gu, "");
  }
  return "";
}

/**
 * Resolve which attention signatures should be dismissed when clicking the dismiss button:
 * - Collapsed banner: dismisses ALL current attention items.
 * - Expanded banner: dismisses ONLY the targeted item.
 */
export function collectDismissSignatures(
  items: readonly AttentionItem[],
  expanded: boolean,
  targetSignature?: string,
): string[] {
  if (!expanded) return items.map((item) => item.signature);
  if (targetSignature) return [targetSignature];
  return items[0] ? [items[0].signature] : [];
}

export type ActivityFilterMode = "all" | "lead" | "others";

export const ACTIVITY_FILTER_OPTIONS: ReadonlyArray<{ readonly id: ActivityFilterMode; readonly label: string }> = [
  { id: "all", label: "全部" },
  { id: "lead", label: "Team Lead" },
  { id: "others", label: "其他" },
];

/** Filter live activity events by fixed 3-bucket role filter ("all" | "lead" | "others"). */
export function filterActivityEvents(
  events: readonly UiEvent[],
  nodes: readonly UiNode[],
  tasks: readonly UiTask[],
  filter: ActivityFilterMode,
): UiEvent[] {
  if (filter === "all") return [...events];
  const leadIds = new Set<string>();
  const leadLabels = new Set<string>();
  for (const node of nodes) {
    if (node.kind === "lead") {
      leadIds.add(node.id);
      leadLabels.add(node.label);
    }
  }
  const taskById = new Map<string, UiTask>();
  for (const task of tasks) taskById.set(task.id, task);

  const isLeadEvent = (event: UiEvent): boolean => {
    if (event.member_id) return leadIds.has(event.member_id) || leadLabels.has(event.member_id);
    if (event.task_id) {
      const owner = taskById.get(event.task_id)?.owner;
      if (owner) return leadIds.has(owner) || leadLabels.has(owner);
    }
    return event.kind === "plan";
  };

  return events.filter((event) => (filter === "lead" ? isLeadEvent(event) : !isLeadEvent(event)));
}

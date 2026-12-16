import { type ViewContext } from "./view-context.js";
import { type UiSurfaceStyle } from "./liquid-glass.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { el, setText } from "./view-utils.js";
import { buildRuntimePolicyPreview, type RuntimePolicyPreviewApproval } from "./runtime-policy-preview.js";

interface ScopeDraft {
  keys: Record<string, string>;
  allow?: boolean;
}

const SCOPE_DRAFT_LIMIT = 8;
const DEFAULT_MAX_AUTO_CONTINUES = 2;
const DEFAULT_AUTO_CONTINUE_MAX_TOTAL_TURNS = 120;

function formatAutoContinueGuardrail(
  hasEffective: boolean,
  maxAutoContinues?: unknown,
  autoContinueMaxTotalTurns?: unknown,
): string {
  if (
    hasEffective
    && typeof maxAutoContinues === "number"
    && Number.isInteger(maxAutoContinues)
    && maxAutoContinues >= 0
    && typeof autoContinueMaxTotalTurns === "number"
    && Number.isInteger(autoContinueMaxTotalTurns)
    && autoContinueMaxTotalTurns >= 1
  ) {
    return `允许 Leader 自动续跑（当前生效护栏：最多 ${maxAutoContinues} 次 / 累计 ${autoContinueMaxTotalTurns} 轮）`;
  }
  return `允许 Leader 自动续跑（默认参考护栏：最多 ${DEFAULT_MAX_AUTO_CONTINUES} 次 / 累计 ${DEFAULT_AUTO_CONTINUE_MAX_TOTAL_TURNS} 轮）`;
}

export function createRuntimePolicyView(ctx: ViewContext, actions: {
  applySurfaceStyle(style: UiSurfaceStyle): void;
  runPoll(): Promise<void>;
}) {
  const { state, elements, callServerTool, showToast } = ctx;
  const { applySurfaceStyle, runPoll } = actions;

  let runtimePolicyReqSeq = 0;
  let loaded: Record<string, number | boolean> | null = null;
  let saving = false;
  const inputs = [...elements.policyGrid.querySelectorAll<HTMLInputElement>("input[data-policy-key]")];
  const allow = elements.policyAllowAutoContinue;
  const selectedScope = () => elements.policyScope.value === "workspace" ? "workspace" : "global";
  // Unsaved edits survive scope switches. Entries are keyed by `scope|board`; a
  // global-scope edit is board-independent and may be restored on another board.
  const scopeDrafts = new Map<string, ScopeDraft>();
  let viewedScope: "global" | "workspace" = selectedScope();
  let loadedBoardKey = "";
  let captureSuspended = 0;
  let confirmedDraftKeys: { provisional: string; known: string } | null = null;
  const scopeDraftKey = (scope: string, boardKey: string) => `${scope}|${boardKey}`;
  const provisionalBoardKey = (token: string, board: string) => `\u0000${token}\u0000${board}`;

  function confirmedBoardKey(scope: string, boardKey: string): string {
    return scope === "workspace" && confirmedDraftKeys?.provisional === boardKey ? confirmedDraftKeys.known : boardKey;
  }

  function draftBoardIdentity(scope: "global" | "workspace", token: string, root = (state.workspaceRoot ?? "").trim()): string {
    const board = (state.boardId ?? "").trim();
    const knownKey = `${root}\u0000${board}`;
    const temporaryKey = provisionalBoardKey(token, board);
    if (!root) return scope === "workspace" ? confirmedBoardKey(scope, temporaryKey) : knownKey;

    // A new root proves the identity of this token and board only. Promote its
    // draft once, even when the global form is selected during the transition.
    const provisional = scopeDraftKey("workspace", temporaryKey);
    const draft = scopeDrafts.get(provisional);
    if (draft) {
      scopeDrafts.delete(provisional);
      const confirmed = scopeDraftKey("workspace", knownKey);
      scopeDrafts.delete(confirmed);
      scopeDrafts.set(confirmed, draft);
    }
    return knownKey;
  }

  function promoteConfirmedWorkspaceDraft(boundRoot?: string): void {
    const { token, workspaceRoot, boardId, destroyed } = state;
    const root = (workspaceRoot ?? "").trim() || boundRoot?.trim();
    const board = (boardId ?? "").trim();
    if (destroyed || !token || !root || !board) return;
    const provisional = provisionalBoardKey(token, board);
    if (boundRoot !== undefined && confirmedDraftKeys?.provisional === provisional) return;
    confirmedDraftKeys = { provisional, known: draftBoardIdentity("workspace", token, root) };
  }

  /** Older UI fixtures can omit the preview node; render only when the real page exposes it. */
  function previewElement(): HTMLElement | null {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
    return document.querySelector<HTMLElement>("#runtime-policy-preview");
  }

  function previewApproval(): RuntimePolicyPreviewApproval {
    const approval = state.approval;
    const settings = approval?.settings;
    if (approval?.status !== "ready" || approval.saving || !settings) return "unobservable";
    return settings.mode === "strict" ? "strict" : "other";
  }

  function clearRuntimePolicyPreview(): void {
    previewElement()?.replaceChildren();
  }

  function refreshRuntimePolicyPreview(): void {
    const preview = previewElement();
    if (!preview) return;
    if (!loaded) {
      preview.replaceChildren();
      return;
    }
    const value = (key: string) => inputs.find(input => input.dataset.policyKey === key)?.value ?? "";
    const model = buildRuntimePolicyPreview(selectedScope(), {
      values: {
        defaultMaxTurns: value("defaultMaxTurns"),
        readOnlyMaxTurns: value("readOnlyMaxTurns"),
        continueTurnIncrement: value("continueTurnIncrement"),
        maxAutoContinues: value("maxAutoContinues"),
        autoContinueMaxTotalTurns: value("autoContinueMaxTotalTurns"),
      },
      allowLeaderAutoContinue: allow.checked,
      allowLeaderAutoContinueVisible: loaded.allowLeaderAutoContinue !== undefined,
      approval: previewApproval(),
    });
    const nodes: HTMLElement[] = [];
    const heading = el("p", "runtime-policy-preview-head");
    heading.textContent = model.heading;
    nodes.push(heading);
    if (model.error !== null) {
      const error = el("p", "runtime-policy-preview-error");
      error.textContent = model.error;
      nodes.push(error);
    } else {
      for (const role of model.roles) {
        const line = el("p", "runtime-policy-preview-role");
        line.dataset.previewRole = role.key;
        line.textContent = role.text;
        nodes.push(line);
      }
      for (const note of model.notes) {
        const item = el("p", "runtime-policy-preview-note");
        item.textContent = note;
        nodes.push(item);
      }
    }
    preview.replaceChildren(...nodes);
  }

  function enableForm(enabled: boolean): void {
    elements.policySaveBtn.disabled = !enabled;
    elements.policyResetBtn.disabled = !enabled;
    elements.policyScope.disabled = !enabled;
    allow.disabled = !enabled || loaded?.allowLeaderAutoContinue === undefined;
    for (const input of inputs) input.disabled = !enabled || loaded?.[input.dataset.policyKey!] === undefined;
  }

  function invalidateRuntimePolicy(): void {
    if (!captureSuspended) captureScopeDraft();
    // Session teardown stashes the active form before dropping its local binding.
    if (!state.token || state.destroyed) confirmedDraftKeys = null;
    ++runtimePolicyReqSeq;
    saving = false;
    loaded = null;
    loadedBoardKey = "";
    enableForm(false);
    allow.checked = false;
    setText(elements.policyAllowAutoContinueLabel, formatAutoContinueGuardrail(false));
    for (const input of inputs) input.value = "";
    clearRuntimePolicyPreview();
    setText(elements.policyEffective, "");
    setText(elements.policyStatus, "选择看板后可编辑运行策略。");
  }

  /** Stash only edits relative to the baseline; keep raw invalid input for correction. */
  function captureScopeDraft(): void {
    if (!loaded) return;
    const entry: ScopeDraft = { keys: Object.create(null) as Record<string, string> };
    for (const input of inputs) {
      const key = input.dataset.policyKey!;
      const baseline = loaded[key];
      const value = input.value;
      if (typeof baseline !== "number" || (value.trim() && Number(value) === baseline)) continue;
      entry.keys[key] = value;
    }
    const baselineAllow = loaded.allowLeaderAutoContinue;
    if (typeof baselineAllow === "boolean" && allow.checked !== baselineAllow) {
      entry.allow = allow.checked;
    }
    // Reverting by hand must not resurrect an older stashed edit later.
    scopeDrafts.delete(scopeDraftKey(viewedScope, loadedBoardKey));
    if (Object.keys(entry.keys).length === 0 && entry.allow === undefined) return;
    // A live form may have loaded before its token and board acquired a root.
    const draftKey = scopeDraftKey(viewedScope, confirmedBoardKey(viewedScope, loadedBoardKey));
    scopeDrafts.delete(draftKey);
    scopeDrafts.set(draftKey, entry);
    while (scopeDrafts.size > SCOPE_DRAFT_LIMIT) {
      const oldest = scopeDrafts.keys().next().value;
      if (oldest === undefined) break;
      scopeDrafts.delete(oldest);
    }
  }

  function dropScopeDrafts(scope: string, boardKey: string): void {
    if (scope === "global") {
      // A global save affects every board, so no board may resurrect an old global draft.
      for (const key of [...scopeDrafts.keys()]) {
        if (key.startsWith("global|")) scopeDrafts.delete(key);
      }
      return;
    }
    // A workspace save only clears the draft of the board that was saved.
    scopeDrafts.delete(scopeDraftKey(scope, boardKey));
    scopeDrafts.delete(scopeDraftKey(scope, confirmedBoardKey(scope, boardKey)));
  }

  /** Re-apply a stashed edit for this scope; global edits follow the user across boards. */
  function restoreScopeDraft(scope: "global" | "workspace", boardKey: string): boolean {
    if (!loaded) return false;
    let draftKey = scopeDraftKey(scope, boardKey);
    if (!scopeDrafts.has(draftKey) && scope === "global") {
      for (const key of scopeDrafts.keys()) {
        if (key.startsWith("global|")) draftKey = key;
      }
    }
    const entry = scopeDrafts.get(draftKey);
    if (!entry) return false;
    // The active form now owns this draft. Stash it again only when leaving it.
    scopeDrafts.delete(draftKey);
    for (const input of inputs) {
      const key = input.dataset.policyKey!;
      const value = entry.keys[key];
      if (loaded[key] === undefined || value === undefined) continue;
      input.value = value;
    }
    if (entry.allow !== undefined && loaded.allowLeaderAutoContinue !== undefined) allow.checked = entry.allow;
    return hasPolicyDraft();
  }

  // The status and the form belong to one request. An older catch/finally must not
  // overwrite a newer scope’s status or enable its controls prematurely.
  function beginRequest(token: string, scope: string) {
    const seq = ++runtimePolicyReqSeq;
    enableForm(false);
    return () => !state.destroyed && seq === runtimePolicyReqSeq && state.token === token && selectedScope() === scope;
  }

  async function loadRuntimePolicy(): Promise<void> {
    // The invalidation below is bookkeeping, not a scope change: never stash from it.
    captureSuspended += 1;
    try { invalidateRuntimePolicy(); } finally { captureSuspended -= 1; }
    const token = state.token;
    if (!token) return;
    const scope = selectedScope();
    const boardKey = draftBoardIdentity(scope, token);
    viewedScope = scope;
    const current = beginRequest(token, scope);
    setText(elements.policyStatus, "读取运行策略…");
    try {
      const result = await callServerTool("team_ui_runtime_policy_get", { view_token: token, scope });
      if (!current()) return;
      const payload = payloadOf(result);
      if (result.isError || !payload) throw new Error("policy_unavailable");
      const defaults = readRecord(payload.defaults) ?? {};
      const globalPatch = readRecord(payload.globalPatch) ?? {};
      const workspacePatch = readRecord(payload.workspacePatch) ?? {};
      const effective = readRecord(payload.effective) ?? {};
      const scoped: Record<string, unknown> = scope === "global"
        ? { ...defaults, ...globalPatch }
        : { ...defaults, ...globalPatch, ...workspacePatch };
      const baseline: Record<string, number | boolean> = Object.create(null);
      const overrides: string[] = [];
      if (typeof scoped.allowLeaderAutoContinue === "boolean") {
        allow.checked = baseline.allowLeaderAutoContinue = scoped.allowLeaderAutoContinue;
        if (typeof effective.allowLeaderAutoContinue === "boolean" && effective.allowLeaderAutoContinue !== allow.checked) {
          overrides.push(`Leader 自动续跑：${effective.allowLeaderAutoContinue ? "允许" : "关闭"}`);
        }
      }
      for (const input of inputs) {
        const key = input.dataset.policyKey!;
        const value = scoped[key];
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        input.value = String(value);
        baseline[key] = value;
        if (typeof effective[key] === "number" && effective[key] !== value) {
          const label = input.labels?.[0]?.querySelector("span")?.textContent ?? key;
          overrides.push(`${label}：${effective[key]}`);
        }
      }
      if (!Object.keys(baseline).length) throw new Error("policy_unavailable");
      loaded = baseline;
      loadedBoardKey = confirmedBoardKey(scope, boardKey);
      enableForm(true);
      const restored = restoreScopeDraft(scope, loadedBoardKey);
      const style = effective.uiThemeStyle;
      if ((style === "solid_minimal" || style === "liquid_glass") && style !== state.surfaceStyle) applySurfaceStyle(style);
      setText(elements.policyAllowAutoContinueLabel, formatAutoContinueGuardrail(
        true,
        effective.maxAutoContinues,
        effective.autoContinueMaxTotalTurns,
      ));
      const scopeLabel = scope === "global" ? "全局" : "当前项目";
      setText(elements.policyStatus, restored
        ? `已恢复${scopeLabel}作用域未保存的改动，保存后生效。`
        : `当前作用域：${scopeLabel}`);
      setText(elements.policyEffective, overrides.length
        ? "当前项目实际生效值（其余同所选作用域）：" + overrides.join("；")
        : "当前项目实际生效值与所选作用域的已保存值一致。");
      refreshRuntimePolicyPreview();
    } catch {
      if (current()) {
        clearRuntimePolicyPreview();
        setText(elements.policyStatus, "无法读取运行策略，请重新选择作用域后重试。");
        // Keep the selector usable so the user can follow the retry instruction.
        elements.policyScope.disabled = false;
      }
    }
  }

  function changes(): Record<string, number | boolean> | null {
    const patch: Record<string, number | boolean> = {};
    if (!loaded) return patch;
    if (loaded.allowLeaderAutoContinue !== undefined && allow.checked !== loaded.allowLeaderAutoContinue) {
      patch.allowLeaderAutoContinue = allow.checked;
    }
    for (const input of inputs) {
      const key = input.dataset.policyKey!;
      if (loaded[key] === undefined) continue;
      const value = Number(input.value);
      if (!input.value.trim() || !Number.isFinite(value)) return null;
      if (value !== loaded[key]) patch[key] = value;
    }
    return patch;
  }

  function hasPolicyDraft(): boolean {
    const patch = changes();
    return saving || patch === null || Object.keys(patch).length > 0;
  }

  async function saveRuntimePolicy(reset = false): Promise<void> {
    const token = state.token;
    if (!token || !loaded || saving) return;
    const scope = selectedScope();
    const boardKey = draftBoardIdentity(scope, token);
    const patch = reset ? {} : changes();
    if (!patch) {
      setText(elements.policyStatus, "请填写有效的策略数值。");
      return;
    }
    if (!reset && !Object.keys(patch).length) {
      setText(elements.policyStatus, "当前作用域无未保存改动。");
      return;
    }
    const current = beginRequest(token, scope);
    saving = true;
    setText(elements.policyStatus, reset ? "正在恢复默认…" : "正在保存…");
    try {
      const result = await callServerTool("team_ui_runtime_policy_save", {
        view_token: token, scope, ...(reset ? { reset: true } : { patch }),
      });
      if (!current()) return;
      if (result.isError) {
        const message = readString(readRecord(payloadOf(result)?.error)?.message) || "保存策略失败。";
        setText(elements.policyStatus, message);
        showToast(message, "error");
        return;
      }
      showToast(reset ? "已恢复默认运行策略。" : "已保存运行策略。", "ok");
      dropScopeDrafts(scope, boardKey);
      captureSuspended += 1;
      try { void loadRuntimePolicy(); } finally { captureSuspended -= 1; }
      void runPoll();
    } catch {
      if (!current()) return;
      setText(elements.policyStatus, "保存策略失败。");
      showToast("保存策略失败。", "error");
    } finally {
      if (current()) {
        saving = false;
        enableForm(true);
      }
    }
  }

  invalidateRuntimePolicy();
  elements.policyScope.addEventListener("change", () => {
    // Capture with the scope that is being left, before the reload resets the form.
    captureScopeDraft();
    void loadRuntimePolicy();
  });
  allow.addEventListener("change", () => {
    if (!loaded) return;
    setText(elements.policyStatus, "运行策略有未保存的改动，点击「保存策略」后生效。");
    refreshRuntimePolicyPreview();
  });
  for (const input of inputs) {
    input.addEventListener("input", () => {
      if (!loaded) return;
      setText(elements.policyStatus, "运行策略有未保存的改动，点击「保存策略」后生效。");
      refreshRuntimePolicyPreview();
    });
  }
  elements.policySaveBtn.addEventListener("click", () => void saveRuntimePolicy());
  elements.policyResetBtn.addEventListener("click", () => void saveRuntimePolicy(true));

  return { hasPolicyDraft, loadRuntimePolicy, invalidateRuntimePolicy, refreshRuntimePolicyPreview, promoteConfirmedWorkspaceDraft };
}

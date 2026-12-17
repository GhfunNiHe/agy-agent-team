import { type ViewContext } from "./view-context.js";
import { canSendHostMessage, deliverHostMessage, HOST_MESSAGE_UNAVAILABLE } from "./host-transport.js";
import { boardDraftKey, registerPendingDraft, settlePendingDraft, writeDraft, type PendingDraftSettlement } from "./draft-stash.js";
import type { UiNode, UiTask } from "../src/ui/contract.js";
import { readAvatarImageSrc, renderAvatar, STATE_LABEL, type ResolvedAvatar } from "./avatar-view.js";
import { extractNodeErrorSummary } from "./attention.js";
import { continuationExplanation } from "./continuation-explanation.js";
import { animateSection, openSharedTransition } from "./shared-transition.js";
import { glideChoice } from "./interaction-motion.js";
import { createManualWorktreeControls } from "./worktree-controls.js";
import { pickWorktreeSelection } from "./worktree-intent.js";
import { createTranscriptView, renderTranscriptPreview, type TranscriptTab, type TranscriptView } from "./transcript.js";
import { readingToggle, updateReadingToggle } from "./reading-mode.js";
import { createMarkdownElement } from "./markdown.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { actionButton, cacheMetrics, chip, compactTokens, effectiveCostUsd, el, formatLogTime, formatUsd, KIND_LABEL, note, section, setText, shortId } from "./view-utils.js";

const MAX_MESSAGE_LENGTH = 500;
const MAX_RELAY_LENGTH = 500;
const KILL_ARM_MS = 4_000;
const CONTINUE_AMOUNT_CHANGED = "续跑额度已变化，请核对新轮数后再确认。";

// DraftStash copies keys verbatim across board switches. Include an incarnation
// only for members that report it; older snapshots continue to use plain IDs.
function draftKey(node: UiNode): string {
  return node.created_at ? node.id + "\u0000" + node.created_at : node.id;
}
// P2-16: rebuilding the member toolbar (poll, preference change) must keep the
// teammate chosen worktree task instead of silently falling back to the first item.
const worktreeSelection = new Map<string, string>();

// Marker for the action controls that survive a focused re-render. A focused
// toolbar is not rebuilt (that would drop the composer draft), so stale abilities
// are disabled in place instead.
const MEMBER_ACTION_ATTR = "data-member-action";

function markAction<T extends HTMLElement>(control: T, action: string): T {
  control.dataset.memberAction = action;
  return control;
}

function tokenRow(label: string, value: number, out: boolean, ratio = 1, pctText = ""): HTMLElement {
  const row = el("div", "token-row" + (out ? " is-out" : ""));
  const labelEl = el("span", "token-label");
  labelEl.textContent = label;
  const track = el("div", "token-track");
  const fill = el("span", "token-fill");
  const clamped = Math.max(0, Math.min(1, ratio));
  fill.style.width = (value > 0 ? clamped * 100 : 0) + "%";
  track.append(fill);
  const valueEl = el("span", "token-value");
  valueEl.textContent = pctText ? compactTokens(value) + " · " + pctText : compactTokens(value);
  row.append(labelEl, track, valueEl);
  return row;
}

export function createMemberView(ctx: ViewContext, actions: {
  setReadingExpanded(expanded: boolean): void;
  setSurface(surface: "main"): void;
  selectTask(task: UiTask): void;
  runPoll(): Promise<void>;
}) {
  const { state, elements, app, callServerTool, showToast, avatarFor, findNode, findTask } = ctx;
  const { setSurface, selectTask, runPoll } = actions;
  const toggle = readingToggle(state.readingExpanded, () => actions.setReadingExpanded(!state.readingExpanded));
  elements.memberBack.parentElement?.insertBefore(toggle, elements.memberBack);
  const overview = el("div", "drawer-overview member-overview");
  const metrics = el("div", "member-metrics");
  const preview = section("最新动态");
  preview.classList.add("member-preview");
  const content = el("div", "member-preview-content");
  const full = actionButton("全屏查看完整对话", () => {
    toggle.focus({ preventScroll: true });
    actions.setReadingExpanded(true);
  }, "btn btn-ghost member-preview-open");
  preview.append(content, full);
  let previewRequest: AbortController | null = null;
  let expanded = false;

  let memberTranscript: { id: string; token: string; view: TranscriptView } | null = null;
  let memberAvatar: DetailAvatarView | null = null;
  let killTimer: number | null = null;
  let renderedActionSignature = "";
  let renderedActionNodeId = "";
  let renderedActionGeneration: string | undefined;
  let renderedSession: number | undefined;
  const continueControls = new WeakMap<HTMLElement, { increment: number; quick: boolean; revision: number }>();

  function memberTarget(node: UiNode) {
    return { member_id: node.id, ...(node.created_at ? { expected_created_at: Date.parse(node.created_at) } : {}) };
  }

  function isCurrentMember(id: string, key: string, session: number): boolean {
    const live = findNode(id);
    return session === state.sessionGeneration && !!live && draftKey(live) === key;
  }

  interface DetailAvatarView {
    nodeId: string;
    token: string | null;
    wrap: HTMLElement;
    host: HTMLElement;
    toggle: HTMLButtonElement;
    packId?: string;
    resolved?: ResolvedAvatar;
    originalSrc?: string;
    showingOriginal: boolean;
    request?: AbortController;
    signature: string;
    miniSignature: string;
  }

  function resetDetailAvatar(): void {
    memberAvatar?.request?.abort();
    memberAvatar = null;
  }

  function detailAvatarFor(node: UiNode): DetailAvatarView {
    if (memberAvatar?.nodeId === node.id && memberAvatar.token === state.token) return memberAvatar;
    resetDetailAvatar();
    const wrap = el("div", "detail-avatar detail-member-avatar");
    const host = el("div", "avatar");
    host.id = "detail-member-art";
    const toggle = el("button", "detail-portrait-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-controls", host.id);
    toggle.setAttribute("aria-label", "切换原画 / 像素");
    const view: DetailAvatarView = { nodeId: node.id, token: state.token, wrap, host, toggle, showingOriginal: false, signature: "", miniSignature: "" };
    toggle.addEventListener("click", () => { void toggleOriginal(view); });
    wrap.append(host, toggle);
    memberAvatar = view;
    return view;
  }

  // The avatar plane can rehydrate the same resource into a fresh object. Only
  // an actual change to the current image or sprite should interrupt playback.
  function sameResource(a: ResolvedAvatar | undefined, b: ResolvedAvatar | undefined, state: UiNode["state"]): boolean {
    if (a?.key !== b?.key) return false;
    const x = a?.asset, y = b?.asset;
    if (x === y) return true;
    const sx = x?.sprites?.[state], sy = y?.sprites?.[state];
    return x?.src === y?.src && x?.portraitSrc === y?.portraitSrc && x?.displayMode === y?.displayMode
      && x?.rendering === y?.rendering && x?.accent === y?.accent
      && sx?.src === sy?.src && sx?.frames === sy?.frames && sx?.fps === sy?.fps;
  }

  function updateDetailAvatar(node: UiNode): void {
    const view = detailAvatarFor(node);
    const resolved = avatarFor(node);
    const packId = state.avatarPlane?.activePackId;
    if (!sameResource(view.resolved, resolved, node.state) || view.packId !== packId) {
      view.request?.abort();
      view.request = undefined;
      view.resolved = resolved;
      view.packId = packId;
      view.originalSrc = undefined;
      view.showingOriginal = false;
      view.signature = "";
      view.miniSignature = "";
    }
    // A renamed teammate or model alias does not invalidate the same sprite.
    const miniSignature = resolved ? node.state : JSON.stringify([node.label, node.state, node.accent, node.avatar_key]);
    if (view.miniSignature !== miniSignature) {
      view.miniSignature = miniSignature;
      renderAvatar(elements.memberMini, { label: node.label, state: node.state, asset: resolved?.asset, accent: node.accent });
    }
    const signature = miniSignature + view.showingOriginal;
    let asset = resolved?.asset;
    if (signature !== view.signature) {
      view.signature = signature;
      if (view.showingOriginal && view.originalSrc && asset) asset = { ...asset, src: view.originalSrc };
      renderAvatar(view.host, { label: node.label, state: node.state, asset, accent: node.accent, portrait: view.showingOriginal });
    } else if (view.showingOriginal) {
      const original = view.host.querySelector("img");
      if (original) original.alt = node.label + "原画";
    }
    view.toggle.hidden = !resolved?.asset.portraitSrc || !packId;
    view.toggle.setAttribute("aria-disabled", String(Boolean(view.request)));
    view.toggle.setAttribute("aria-pressed", String(view.showingOriginal));
    view.toggle.setAttribute("aria-busy", String(Boolean(view.request)));
    setText(view.toggle, view.request ? "加载中…" : view.showingOriginal ? "像素" : "原画");
    // Moving an existing sprite into a new overview also resets CSS animations.
    if (view.wrap.parentElement !== overview) overview.replaceChildren(view.wrap, metrics, preview);
  }

  async function toggleOriginal(view: DetailAvatarView): Promise<void> {
    const { token, packId, resolved, nodeId } = view;
    if (!token || !packId || !resolved?.asset.portraitSrc || view.request) return;
    const currentNode = (): UiNode | null => {
      if (state.destroyed || memberAvatar !== view || state.token !== token || state.selectedNodeId !== nodeId || state.avatarPlane?.activePackId !== packId) return null;
      const node = findNode(nodeId);
      const active = node ? avatarFor(node) : undefined;
      return node && sameResource(active, resolved, node.state) ? node : null;
    };
    const node = currentNode();
    if (!node) return;
    if (view.originalSrc) {
      view.showingOriginal = !view.showingOriginal;
      updateDetailAvatar(node);
      return;
    }
    const request = new AbortController();
    view.request = request;
    updateDetailAvatar(node);
    try {
      const result = await callServerTool("team_ui_avatar_portrait_get", {
        view_token: token, pack_id: packId, avatar_key: resolved.key,
      }, { signal: request.signal, timeout: 10_000 });
      if (!currentNode() || request.signal.aborted) return;
      const src = readAvatarImageSrc(payloadOf(result)?.src);
      if (result.isError || !src) throw new Error("portrait_unavailable");
      const image = new Image();
      image.src = src;
      await image.decode();
      if (!currentNode() || request.signal.aborted) return;
      view.originalSrc = src;
      view.showingOriginal = true;
    } catch {
      if (currentNode() && !request.signal.aborted) showToast("无法加载原画。", "error");
    } finally {
      if (view.request === request) {
        view.request = undefined;
        const selected = currentNode();
        if (selected) updateDetailAvatar(selected);
      }
    }
  }

  async function continueBlockedNode(node: UiNode, increment: number): Promise<void> {
    const token = state.token;
    if (!token || state.statusKind !== "none" || state.sending) return;
    const live = findNode(node.id);
    if (!live || live.created_at !== node.created_at || !live.can_continue) {
      showToast("该成员当前不能仅靠增加轮次继续；请刷新后重试。", "error");
      return;
    }
    // A newer snapshot can replace the member evidence before the toolbar is repainted.
    if (increment !== continueIncrementFor(live)) {
      if (state.surface === "member" && state.selectedNodeId === live.id) syncActionAvailability(live);
      showToast(CONTINUE_AMOUNT_CHANGED, "error");
      return;
    }
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === token && isCurrentMember(live.id, key, session);
    state.sending = true;
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "continue", extra_turns: increment,
      });
      if (!current()) return;
      if (result.isError) {
        const msg = readString(readRecord(payloadOf(result)?.error)?.message);
        showToast(msg || "放宽续跑失败。", "error");
      } else {
        showToast(`已放宽 +${increment} 轮并继续执行。`, "ok");
        void runPoll();
      }
    } catch {
      if (current()) showToast("放宽续跑失败。", "error");
    } finally {
      // The lock belongs to the board session, even if this member was replaced.
      if (state.token === token && state.sessionGeneration === session) {
        state.sending = false;
        const selected = findNode(state.selectedNodeId);
        if (state.surface === "member" && selected) syncActionAvailability(selected);
      }
    }
  }

  async function switchMemberModel(node: UiNode, modelAlias: string): Promise<void> {
    const token = state.token;
    if (!token || !modelAlias || state.statusKind !== "none") return;
    const live = findNode(node.id);
    if (!live || live.created_at !== node.created_at || !live.can_switch_model) {
      showToast("该成员当前不允许切换模型。", "error");
      return;
    }
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === token && isCurrentMember(live.id, key, session);
    try {
      const result = await callServerTool("team_ui_member_switch_model", {
        view_token: token, ...memberTarget(live), model_alias: modelAlias,
      });
      if (!current()) return;
      if (result.isError) {
        const msg = readString(readRecord(payloadOf(result)?.error)?.message);
        showToast(msg || "切换模型失败。", "error");
      } else {
        showToast("已切换模型至 " + modelAlias + "，下轮生效。", "ok");
        void runPoll();
      }
    } catch {
      if (current()) showToast("切换模型失败。", "error");
    }
  }

  /** Prefer the value the runtime reports for this member over the board policy. */
  function continueIncrementFor(node: UiNode): number {
    const own = node.continue_turn_increment;
    if (typeof own === "number" && Number.isFinite(own) && own > 0) return Math.round(own);
    return state.snapshot?.continue_turn_increment ?? 30;
  }

  function continueLabel(increment: number, quick: boolean): string {
    return quick ? `+${increment} 轮续跑` : `继续执行（+${increment} 轮）`;
  }

  function continueButton(node: UiNode, quick = false): HTMLElement {
    const shown = { increment: continueIncrementFor(node), quick, revision: 0 };
    const token = state.token, session = state.sessionGeneration;
    const button = markAction(el("button", quick ? "btn btn-ghost" : "btn btn-gold"), "continue");
    button.type = "button";
    button.textContent = continueLabel(shown.increment, quick);
    let pointerPress: { id: number; revision: number } | undefined;
    let spacePress: number | "cancelled" | undefined;
    let keyActivation: number | "cancelled" | undefined;
    // A retained button can be relabelled between press and native click. Tag
    // the press, not just the click, and leave unpaired accessibility clicks usable.
    button.addEventListener("pointerdown", event => {
      if (event.isPrimary && event.button === 0) pointerPress = { id: event.pointerId, revision: shown.revision };
    });
    button.addEventListener("pointercancel", event => {
      if (pointerPress?.id === event.pointerId) pointerPress = undefined;
    });
    button.addEventListener("keydown", event => {
      if (event.key === "Escape" && spacePress !== undefined) spacePress = "cancelled";
      if (event.key !== " " && event.key !== "Enter") return;
      if (event.repeat) { event.preventDefault(); return; }
      if (event.key === " ") spacePress = shown.revision;
      else keyActivation = shown.revision;
    });
    button.addEventListener("keyup", event => {
      if (event.key !== " ") return;
      keyActivation = spacePress;
      spacePress = undefined;
    });
    button.addEventListener("blur", () => {
      if (spacePress !== undefined) spacePress = "cancelled";
      keyActivation = undefined;
    });
    button.addEventListener("click", event => {
      const fromKey = event?.detail === 0;
      const pressedAt = fromKey ? keyActivation : pointerPress?.revision;
      if (fromKey) keyActivation = undefined;
      else pointerPress = undefined;
      if (pressedAt === "cancelled" || button.disabled || !elements.memberActions.contains(button)
        || state.token !== token || state.sessionGeneration !== session || state.selectedNodeId !== node.id) return;
      if (pressedAt !== undefined && pressedAt !== shown.revision) {
        showToast(CONTINUE_AMOUNT_CHANGED, "error");
        return;
      }
      void continueBlockedNode(node, shown.increment);
    });
    continueControls.set(button, shown);
    return button;
  }

  function isBlocked(node: UiNode): boolean {
    // On both snapshot paths a same-generation live member cannot receive
    // messages only while blocked. Persisted activity can still say "error".
    return node.state === "blocked" || (node.kind === "external" && state.snapshot?.runtime_connected !== false
      && node.runtime_live === true && node.can_message === false);
  }

  function budgetHint(node: UiNode): string | null {
    const exhausted = node.budget_exhausted ?? [];
    if (exhausted.includes("cost")) {
      if (node.budget_cost_reason === "unmeasurable") return "当前窗口的费用无法计价；提额不能解除阻塞，请先核实模型定价或费用来源。";
      if (node.budget_cost_reason === "exhausted") return "费用预算已耗尽：需要 Lead 明确追加美元额度；本页不会自动增加预算。";
      return "费用受阻原因未确认。若费用预算已耗尽，需要 Lead 明确追加美元额度；无法计价时先核实费用来源，提额不能解除阻塞。";
    }
    if (exhausted.includes("tokens")) return "Token 预算已耗尽：需要 Lead 明确追加 Token 额度；本页不会自动增加预算。";
    return null;
  }

  function resizeComposer(input: HTMLTextAreaElement): void {
    input.style.height = "auto";
    // scrollHeight includes padding, but not the two 1px borders.
    if (input.scrollHeight) input.style.height = input.scrollHeight + 2 + "px";
  }

  function buildNodeActions(node: UiNode): HTMLElement {
    const key = draftKey(node);
    const session = state.sessionGeneration;
    const wrap = el("div", "action-section");
    if (state.standaloneMember !== null) {
      wrap.append(note("独立只读实时窗口；交互操作请在主侧栏进行。"));
      return wrap;
    }
    if (state.statusKind !== "none") {
      wrap.append(note("重新同步后才能操作成员。"));
      return wrap;
    }
    const external = node.kind === "external";
    const runtimeConnected = state.snapshot?.runtime_connected !== false;
    if (external && !runtimeConnected) {
      wrap.append(note("当前无活跃 MCP 运行时，请在对话中联系 Lead 重新拉起。"));
      return wrap;
    }
    if (external && node.can_continue) {
      const row = el("div", "member-quick-row");
      row.append(continueButton(node));
      if (node.block_reason) row.append(chip(node.block_reason));
      wrap.append(row);
    } else if (external && isBlocked(node) && node.block_reason) {
      // Only the runtime knows which blockers adding turns cannot clear; never
      // offer the continue button for them, but keep the reason visible.
      const row = el("div", "member-quick-row");
      row.append(chip(node.block_reason), note("该阻塞不能仅靠增加轮次解除。"));
      wrap.append(row);
    }
    if (external) {
      const budgetNote = el("div", "empty-note member-budget-hint");
      budgetNote.hidden = true;
      wrap.append(budgetNote);
    }
    if (external && node.can_switch_model && state.availableModelAliases.length > 0) {
      const switchRow = el("div", "member-quick-row");
      const sel = el("select", "member-model-select") as HTMLSelectElement;
      sel.setAttribute("aria-label", "原地切换模型");
      markAction(sel, "model-select");
      for (const item of state.availableModelAliases) {
        const opt = document.createElement("option");
        opt.value = item.alias;
        opt.textContent = item.alias;
        if (item.alias === node.model_alias) opt.selected = true;
        sel.append(opt);
      }
      const applyBtn = markAction(actionButton("切换模型", () => void switchMemberModel(node, sel.value), "btn btn-ghost"), "switch-model");
      switchRow.append(sel, applyBtn);
      wrap.append(switchRow);
    }
    if (external && node.can_message) {
      const composer = el("div", "composer");
      const modeRow = el("div", "delivery-modes delivery-switch");
      for (const mode of [
        { value: "follow_up" as const, label: "本轮后补充" },
        { value: "steering" as const, label: "立刻纠偏" },
      ]) {
        const btn = el("button", "delivery-btn mode-btn");
        btn.type = "button";
        btn.textContent = mode.label;
        btn.setAttribute("aria-pressed", String(state.deliveryMode === mode.value));
        btn.addEventListener("click", () => {
          if (state.deliveryMode === mode.value) return;
          const previous = modeRow.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
          state.deliveryMode = mode.value;
          for (const sibling of modeRow.querySelectorAll<HTMLButtonElement>(".delivery-btn")) {
            sibling.setAttribute("aria-pressed", String(sibling === btn));
          }
          glideChoice(modeRow, previous);
        });
        modeRow.append(btn);
      }
      const barRow = el("div", "member-bar-row");
      const input = el("textarea", "member-bar-input");
      input.rows = 2;
      input.maxLength = MAX_MESSAGE_LENGTH;
      input.dataset.messageInput = node.id;
      input.placeholder = "向 " + shortId(node.label) + " 发送指令";
      input.setAttribute("aria-label", "向 " + node.label + " 发送纠偏或补充指令（Enter 发送）");
      input.value = state.drafts[key] ?? "";
      input.addEventListener("input", () => {
        if (!isCurrentMember(node.id, key, session)) return;
        writeDraft(state, "direct", key, input.value);
        resizeComposer(input);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void sendMessageToNode(node);
        }
      });
      const send = el("button", "btn btn-gold");
      send.type = "button";
      send.textContent = "发送";
      markAction(send, "send");
      send.addEventListener("click", () => { void sendMessageToNode(node); });
      barRow.append(input, send);
      if (node.can_continue) barRow.append(continueButton(node, true));
      composer.append(modeRow, barRow);
      wrap.append(composer);
    } else if (external) {
      wrap.append(note("该成员当前不允许消息操作。"));
    } else {
      if (node.conversation_id) {
        const linkRow = el("div", "member-quick-row");
        const jumpBtn = actionButton("↗ 跳转原生会话", () => {
          const uri = "conversation://" + node.conversation_id;
          if (state.sidecarBridge) state.sidecarBridge.openDeepLink(uri);
          else window.parent?.postMessage({ type: "open-uri", uri }, "*");
        }, "btn btn-ghost");
        linkRow.append(jumpBtn);
        wrap.append(linkRow);
      }
      const composer = el("div", "composer");
      const barRow = el("div", "member-bar-row");
      const input = el("textarea", "member-bar-input");
      input.rows = 2;
      input.maxLength = MAX_RELAY_LENGTH;
      input.dataset.relayInput = node.id;
      input.placeholder = "请 Lead 转达";
      input.setAttribute("aria-label", "通过宿主请求 Team Lead 转达（不会自动执行）");
      input.value = state.relayDrafts[key] ?? "";
      input.addEventListener("input", () => {
        if (!isCurrentMember(node.id, key, session)) return;
        writeDraft(state, "relay", key, input.value);
        resizeComposer(input);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && canSendHostMessage(app, state.sidecarBridge)) {
          event.preventDefault();
          void relayToLead(node);
        }
      });
      const send = el("button", "btn btn-ghost");
      send.type = "button";
      send.textContent = "请求 Lead 转达";
      markAction(send, "relay");
      send.addEventListener("click", () => { void relayToLead(node); });
      barRow.append(input, send);
      composer.append(barRow);
      const relayHint = note("");
      relayHint.classList.add("member-relay-hint");
      wrap.append(composer, relayHint);
    }
    if (external && node.can_kill) {
      const zone = el("div", "danger-zone");
      const hint = el("span", "danger-hint");
      hint.textContent = "kill 需要人工确认：4 秒内再次点击。";
      const armed = state.killArmedNodeId === node.id;
      const kill = el("button", "btn btn-danger" + (armed ? " is-armed" : ""));
      kill.type = "button";
      kill.textContent = armed ? "确认 kill？" : "kill 成员";
      markAction(kill, "kill");
      kill.addEventListener("click", () => { void requestKill(node); });
      zone.append(kill, hint);
      wrap.append(zone);
    }
    return wrap;
  }

  /**
   * A focused toolbar is not rebuilt (the rebuild would drop the composer draft),
   * but abilities can still expire while the user is focused there. Disable the
   * stale controls in place and refresh the labels that depend on runtime state.
   */
  function syncActionAvailability(node: UiNode): void {
    const controls = elements.memberActions.querySelectorAll<HTMLElement>(`[${MEMBER_ACTION_ATTR}]`);
    const external = node.kind === "external";
    const runtimeConnected = state.snapshot?.runtime_connected !== false;
    const interactive = state.standaloneMember === null && state.statusKind === "none";
    const canOperate = interactive && external && runtimeConnected;
    // Host relay works even with no external runtime attached.
    const hostRelay = canSendHostMessage(app, state.sidecarBridge);
    const canRelay = interactive && (node.kind === "lead" || node.kind === "native") && hostRelay;
    const setDisabled = (action: string, disabled: boolean): void => {
      for (const control of controls) {
        if (control.dataset.memberAction === action) (control as HTMLButtonElement).disabled = disabled;
      }
    };
    const canContinue = canOperate && Boolean(node.can_continue);
    setDisabled("continue", !canContinue);
    const canSwitch = canOperate && Boolean(node.can_switch_model) && state.availableModelAliases.length > 0;
    setDisabled("model-select", !canSwitch);
    setDisabled("switch-model", !canSwitch);
    setDisabled("send", !canOperate || !node.can_message || state.sending);
    setDisabled("relay", !canRelay || state.relaySending);
    setDisabled("kill", !canOperate || !node.can_kill);
    const relayHint = elements.memberActions.querySelector<HTMLElement>(".member-relay-hint");
    if (relayHint) setText(relayHint, hostRelay
      ? "原生成员由宿主 UI 处理消息；此页面不直接调用特权操作。"
      : HOST_MESSAGE_UNAVAILABLE + " 草稿可继续编辑或复制。");
    const budgetNote = elements.memberActions.querySelector<HTMLElement>(".member-budget-hint");
    if (budgetNote) {
      const hint = canOperate && node.runtime_live !== false && (isBlocked(node) || node.can_continue) ? budgetHint(node) : null;
      setText(budgetNote, hint ?? "");
      budgetNote.hidden = hint === null;
    }
    const increment = continueIncrementFor(node);
    const armed = state.killArmedNodeId === node.id;
    for (const control of controls) {
      const action = control.dataset.memberAction;
      const shown = continueControls.get(control);
      if (shown && (!canContinue || shown.increment !== increment)) shown.revision++;
      if (shown && shown.increment !== increment) {
        shown.increment = increment;
        control.textContent = continueLabel(increment, shown.quick);
      }
      if (action === "kill") {
        control.textContent = armed ? "确认 kill？" : "kill 成员";
        control.classList.toggle("is-armed", armed);
      }
    }
  }

  function disposeTranscript(): void {
    previewRequest?.abort();
    previewRequest = null;
    content.replaceChildren();
    memberTranscript?.view.destroy();
    memberTranscript = null;
  }

  async function refreshPreview(node: UiNode, token: string): Promise<void> {
    if (previewRequest || document.hidden || state.statusKind !== "none") return;
    const request = new AbortController();
    previewRequest = request;
    const key = draftKey(node), session = state.sessionGeneration;
    const active = () => previewRequest === request && !state.destroyed && state.surface === "member"
      && state.selectedNodeId === node.id && state.token === token && state.statusKind === "none"
      && isCurrentMember(node.id, key, session);
    try {
      const result = await callServerTool("team_ui_member_transcript", {
        view_token: token, member_id: node.id, tail: true, limit: 6,
      }, { signal: request.signal, timeout: 15_000 });
      if (!active()) return;
      if (result.isError) throw new Error("transcript_unavailable");
      const latest = renderTranscriptPreview(result.structuredContent);
      content.replaceChildren(latest.textContent ? latest : note("暂无回复或工具动作。"));
    } catch {
      if (active()) content.replaceChildren(note("暂时无法读取最新动态。"));
    } finally {
      if (previewRequest === request) previewRequest = null;
    }
  }

  // Only bind explicit task owners, never infer a merge target from a display label.
  // This block is separate from the composer so a preference change preserves unsent input.
  let manualSignature = "";
  function syncMemberWorktree(): void {
    const node = findNode(state.selectedNodeId);
    const tasks = state.showManualWorktreeMerge && state.standaloneMember === null && node?.kind === "external"
      ? node.task_ids.map(findTask).filter((task): task is UiTask => task?.owner === node.id) : [];
    const scopeKey = JSON.stringify([state.workspaceRoot ?? "", state.boardId, state.sessionGeneration ?? 0]);
    const selectionKey = scopeKey + ":" + (node?.id ?? "");
    const preferred = worktreeSelection.get(selectionKey) ?? null;
    const picked = pickWorktreeSelection(tasks, preferred);
    // A task revision bump changes the confirmation target; re-sync immediately so an
    // armed merge button is disarmed by the worktree toolbar's own freshness check.
    const key = JSON.stringify([state.workspaceRoot ?? "", state.boardId, state.sessionGeneration ?? 0, node?.id, tasks.map(task => [task.id, task.revision, task.subject]), picked.taskId]);
    if (key === manualSignature) return;
    const focused = document.activeElement;
    const selectHadFocus = focused instanceof HTMLElement && focused.matches(".member-worktree select")
      && elements.memberActions.contains(focused);
    manualSignature = key;
    const host = elements.memberActions;
    host.querySelector(".member-worktree")?.remove();
    const first = picked.taskId === null ? undefined : tasks.find(task => task.id === picked.taskId);
    if (!first) { worktreeSelection.delete(selectionKey); return; }
    worktreeSelection.set(selectionKey, first.id);
    const controls = createManualWorktreeControls(ctx, first);
    if (!controls) return;
    const group = el("div", "member-worktree");
    if (tasks.length > 1) {
      const select = el("select", "member-model-select");
      select.setAttribute("aria-label", "选择 Worktree 合入任务");
      for (const task of tasks) {
        const option = el("option");
        option.value = task.id;
        option.textContent = shortId(task.id) + " · " + task.subject;
        option.selected = task.id === first.id;
        select.append(option);
      }
      select.addEventListener("change", () => {
        const task = tasks.find(candidate => candidate.id === select.value);
        if (!task || task.owner !== node?.id) return;
        worktreeSelection.set(selectionKey, task.id);
        const next = createManualWorktreeControls(ctx, task);
        group.replaceChildren(select, ...next ? [next] : []);
      });
      group.append(select);
    }
    group.append(controls);
    host.append(group);
    if (selectHadFocus) group.querySelector("select")?.focus({ preventScroll: true });
  }

  function closeMember(): void {
    manualSignature = "";
    worktree = undefined;
    resetKillArm();
    resetDetailAvatar();
    disposeTranscript();
    renderedActionSignature = "";
    renderedActionNodeId = "";
    overview.replaceChildren();
    metrics.replaceChildren();
    elements.memberActions.replaceChildren();
    elements.memberBody.replaceChildren();
  }

  // Reuse the same element through snapshot updates. Stale replies only touch a detached node.
  let worktree: { id: string; token: string; label: HTMLElement } | undefined;
  function appendWorktree(overview: HTMLElement, node: UiNode): void {
    const token = state.token;
    if (node.kind !== "external" || !token || !state.snapshot?.runtime_connected) {
      worktree = undefined;
      return;
    }
    if (worktree?.id !== node.id || worktree.token !== token) {
      const label = el("div", "worktree-path");
      label.hidden = true;
      worktree = { id: node.id, token, label };
      void callServerTool("team_ui_worktree_check", { view_token: token, member_id: node.id, path_only: true })
        .then(result => {
          if (result.isError || worktree?.label !== label) return;
          const path = readString(payloadOf(result)?.worktree_path);
          if (path) { label.textContent = "Worktree · " + path; label.hidden = false; }
        }).catch(() => { /* Older or disconnected hosts may not report a worktree. */ });
    }
    overview.append(worktree.label);
  }

  function updateMetrics(node: UiNode): void {
    metrics.replaceChildren();
    const blocked = isBlocked(node);
    const failed = node.state === "error" && !blocked;
    if (blocked || failed) {
      const recovery = el("div", "member-recovery-banner");
      recovery.dataset.tone = failed ? "error" : "warn";
      const rTitle = el("div", "member-recovery-title");
      rTitle.textContent = failed ? "该成员已异常中止" : "该成员当前受阻，需要介入";
      const rDetail = el("div", "member-recovery-detail");
      const reason = extractNodeErrorSummary(node);
      rDetail.textContent = reason
        || (failed
          ? "未上报具体错误摘要，请查看对话记录或最近日志定位原因。"
          : node.can_message ? "当前处于阻塞状态，请检查关联任务或向成员发送后续指令。"
            : "当前处于阻塞状态，请检查关联任务和可用操作。");
      recovery.append(rTitle, rDetail);
      const rActions = el("div", "member-recovery-actions");
      if (node.can_message) {
        const focusInput = actionButton("聚焦输入框发送指令", () => {
          const input = elements.memberActions.querySelector<HTMLElement>("textarea, input[type='text']");
          input?.focus();
        }, "btn btn-gold");
        focusInput.dataset.metricKey = "compose";
        rActions.append(focusInput);
      } else if (node.kind === "external") {
        const hint = el("div", "member-recovery-hint");
        const live = state.snapshot?.runtime_connected === false ? undefined
          : node.runtime_live ?? (node.can_continue || node.can_switch_model ? true : undefined);
        if (live === true) {
          hint.textContent = node.can_continue
            ? "成员仍在线，但当前不能接收消息；请核对续跑额度后继续。"
            : "成员仍在线，但当前不能接收消息；请先处理阻塞原因。";
        } else if (live === false) {
          hint.textContent = "该外部成员进程已结束，无法直接续写；请点击下方关联任务重新派发，或返回看板由 Lead 重建成员。";
        } else {
          hint.textContent = "当前无法确认成员是否在线，暂不能直接续写；请核对状态后再决定是否重新派发。";
        }
        recovery.append(hint);
        if (state.standaloneMember === null) {
          const back = actionButton("返回看板", () => setSurface("main"), "btn btn-ghost");
          back.dataset.metricKey = "back";
          rActions.append(back);
        }
      }
      for (const taskId of node.task_ids.slice(0, 2)) {
        const task = findTask(taskId);
        if (!task || state.standaloneMember !== null) continue;
        const jump = actionButton("查看任务 " + shortId(taskId), () => selectTask(task), "btn btn-ghost");
        jump.dataset.metricKey = "jump:" + taskId;
        rActions.append(jump);
      }
      if (rActions.childElementCount > 0) recovery.append(rActions);
      metrics.append(recovery);
    }
    const meta = el("div", "detail-meta");
    meta.append(chip(KIND_LABEL[node.kind]));
    const modelName = node.model_name ?? node.model_alias;
    if (expanded && modelName) meta.append(chip(modelName));
    if (node.protocol) meta.append(chip(node.protocol));
    if (node.read_only) meta.append(chip("只读"));
    if (node.block_reason) meta.append(chip(node.block_reason));
    if (expanded && node.updated_at) meta.append(chip("更新于 " + formatLogTime(node.updated_at)));
    metrics.append(meta);
    appendWorktree(metrics, node);
    if (node.kind === "external") {
      const turns = el("div", "member-turns");
      const { turns_used: used, max_turns: limit } = node;
      const runtimeConnected = state.snapshot?.runtime_connected !== false;
      turns.append(chip(`当前窗口 ${used ?? "—"} / ${limit ?? "—"} 轮`));
      if (used !== undefined && limit !== undefined && limit > 0) {
        const progress = el("progress", "member-turn-progress");
        progress.setAttribute("aria-label", "当前提示轮次预算");
        progress.max = limit;
        progress.value = Math.min(limit, used);
        turns.append(progress);
      }
      turns.append(chip(`累计已用 ${runtimeConnected ? node.turn_count ?? "—" : "—"} 轮`));
      metrics.append(turns);
      for (const text of continuationExplanation(node, runtimeConnected)) {
        const explanation = el("div", "settings-note");
        explanation.textContent = text;
        metrics.append(explanation);
      }
    }
    const usageSection = section("Token 与费用");
    if (node.usage) {
      const bars = el("div", "token-bars");
      bars.title = "条长以 IN、OUT 中的较大值为基准；百分比按 IN 与 OUT 的合计计算。";
      const inTok = node.usage.input_tokens;
      const outTok = node.usage.output_tokens;
      const maxTok = Math.max(inTok, outTok, 1);
      const total = inTok + outTok + (node.usage.cache_read_tokens ?? 0) + (node.usage.cache_write_tokens ?? 0);
      // The bars compare IN and OUT only; total usage also includes cache reads and writes.
      const denom = Math.max(inTok + outTok, 1);
      const inPct = Math.round((inTok / denom) * 100) + "%";
      const outPct = Math.round((outTok / denom) * 100) + "%";
      bars.append(
        tokenRow("IN", inTok, false, inTok / maxTok, inPct),
        tokenRow("OUT", outTok, true, outTok / maxTok, outPct),
      );
      usageSection.append(bars);
      const cost = effectiveCostUsd(total, node.cost_usd);
      const summary = el("div", "settings-note");
      const price = cost === null ? "费用未知"
        : (node.cost_partial ? "已知费用（部分） " : "") + formatUsd(cost);
      summary.textContent = "总计 " + compactTokens(total) + " tok" + (price ? " · " + price : "");
      usageSection.append(summary);
      const cache = cacheMetrics(node.usage.cache_read_tokens, inTok);
      if (cache) {
        const bar = el("progress", "cache-rate");
        bar.setAttribute("aria-label", "Prompt 缓存命中率");
        bar.value = cache.rate;
        usageSection.append(note(`Prompt 缓存命中率 ${cache.hitRate} · 缓存读取量 ${cache.read} tok`), bar);
      }
      const cacheWrite = node.usage.cache_write_tokens ?? 0;
      if (cacheWrite > 0) usageSection.append(note(`缓存写入量 ${compactTokens(cacheWrite)} tok`));
    } else {
      usageSection.append(note("暂无 Token 数据。"));
    }
    metrics.append(usageSection);
    const taskSection = section(expanded ? "相关任务" : "当前任务", String(node.task_ids.length) + " 项");
    if (node.task_ids.length > 0) {
      const chips = el("div", "task-chips");
      const current = node.task_ids.find(id => findTask(id)?.status === "in_progress") ?? node.task_ids[0]!;
      for (const taskId of expanded ? node.task_ids : [current]) {
        const task = findTask(taskId);
        const chipEl = el("button", "task-chip");
        chipEl.type = "button";
        chipEl.dataset.metricKey = "task:" + taskId;
        chipEl.dataset.status = task ? task.status : "pending";
        const idSpan = el("span", "chip-id");
        idSpan.textContent = shortId(taskId);
        const subjectSpan = el("span", "chip-subject");
        subjectSpan.textContent = task ? task.subject : "任务 " + shortId(taskId);
        chipEl.append(idSpan, subjectSpan);
        chipEl.disabled = !task || state.standaloneMember !== null;
        chipEl.addEventListener("click", () => { if (task) selectTask(task); });
        chips.append(chipEl);
      }
      taskSection.append(chips);
    } else {
      taskSection.append(note("该成员没有分派任务。"));
    }
    metrics.append(taskSection);
    if (!expanded) return;
    const logSection = section("最近日志", "最新 10 条");
    if (node.logs.length > 0) {
      const list = el("div", "log-list");
      for (const log of node.logs) {
        const row = el("div", "log-row");
        const time = el("span", "log-time");
        time.textContent = formatLogTime(log.at);
        const dot = el("span", "log-state");
        dot.dataset.state = log.state;
        const label = el("span", "log-label");
        label.textContent = log.label;
        const tool = el("span", "log-tool");
        tool.textContent = log.tool ?? "";
        row.append(time, dot, label, tool);
        list.append(row);
      }
      logSection.append(list);
    } else {
      logSection.append(note("暂无日志。"));
    }
    metrics.append(logSection);
  }

  function updateMemberTabsUi(hasTranscript: boolean): void {
    for (const button of elements.memberTabs) {
      const tab = button.dataset.memberTab as TranscriptTab;
      if (!hasTranscript && tab === "conversation") {
        button.hidden = true;
        button.setAttribute("aria-selected", "false");
      } else {
        button.hidden = false;
        button.setAttribute("aria-selected", String(state.memberTab === tab));
      }
    }
    state.liquidGlass?.syncPill(elements.memberTabsGroup);
  }

  function renderMemberView(force = false): void {
    if (state.surface !== "member") return;
    toggle.hidden = state.standaloneMember !== null;
    const node = findNode(state.selectedNodeId);
    if (!node) {
      if (state.standaloneMember !== null) {
        closeMember();
        elements.memberMini.replaceChildren();
        elements.memberMini.hidden = true;
        elements.memberStatus.hidden = true;
        elements.memberTabsGroup.hidden = true;
        elements.memberModel.title = "";
        setText(elements.memberName, state.standaloneMember.memberId);
        setText(elements.memberModel, "等待成员数据…");
        elements.memberOpen.hidden = true;
        elements.memberBack.hidden = true;
        elements.memberActions.hidden = true;
        return;
      }
      setSurface("main");
      return;
    }
    elements.memberBack.hidden = state.standaloneMember !== null;
    elements.memberMini.hidden = false;
    elements.memberStatus.hidden = false;
    if (state.standaloneMember === null && elements.memberShell.hidden) {
      const source = [...elements.graphCanvas.querySelectorAll<HTMLElement>(".node")]
        .find(card => card.dataset.nodeId === node.id) ?? null;
      openSharedTransition(ctx, elements.memberShell, elements.viewMember, source);
    }
    const wasExpanded = expanded;
    expanded = state.readingExpanded || state.standaloneMember !== null;
    updateReadingToggle(toggle, state.readingExpanded);
    setText(elements.memberName, node.label);
    const modelText = node.model_alias ?? node.model_name ?? KIND_LABEL[node.kind];
    setText(elements.memberModel, modelText);
    elements.memberModel.title = modelText;
    elements.memberStatus.dataset.state = node.state;
    setText(elements.memberStatusLabel, STATE_LABEL[node.state]);
    const showPopout = state.sidecarBridge !== null && state.standaloneMember === null && node.kind === "external" && state.boardId !== "";
    elements.memberOpen.hidden = !showPopout;
    if (showPopout) {
      elements.memberOpen.onclick = () => {
        const url = state.sidecarBridge!.memberStandaloneUrl(state.boardId, node.id, state.workspaceRoot || undefined);
        window.open(url, "_blank", "noopener,noreferrer");
      };
    }
    const hasTranscript = node.kind === "external" && Boolean(state.token);
    const sameNode = renderedActionNodeId === node.id && renderedActionGeneration === node.created_at
      && memberAvatar?.token === state.token && renderedSession === state.sessionGeneration;
    if (!sameNode) {
      // Remove only superseded generations of this ID, never unrelated drafts.
      const key = draftKey(node);
      for (const map of [state.drafts, state.draftVersions, state.relayDrafts, state.relayDraftVersions]) {
        for (const stored of Object.keys(map ?? {})) {
          if (stored !== key && (stored === node.id || stored.startsWith(node.id + "\u0000"))) delete map[stored];
        }
      }
      resetKillArm();
      resetDetailAvatar();
      disposeTranscript();
      worktree = undefined;
      overview.scrollTop = 0;
      elements.memberBody.replaceChildren(overview);
    }
    if (!expanded || !hasTranscript) state.memberTab = "overview";
    else if (!sameNode || !wasExpanded) state.memberTab = "conversation";
    elements.viewMember.classList.toggle("member-reading", expanded && hasTranscript);
    elements.memberTabsGroup.hidden = !hasTranscript;
    updateMemberTabsUi(hasTranscript);

    updateDetailAvatar(node);
    const active = document.activeElement;
    const focusKey = sameNode && active instanceof HTMLElement && metrics.contains(active) ? active.dataset.metricKey : null;
    updateMetrics(node);
    if (focusKey) {
      const target = [...metrics.querySelectorAll("button")].find(b => b.dataset.metricKey === focusKey && !b.disabled);
      (target ?? toggle).focus({ preventScroll: true });
    }
    elements.memberActions.hidden = false;
    // Keep the board identity local to this view, never in an element attribute.
    const actionSignature = JSON.stringify([
      state.token, node.id, node.created_at, node.kind, isBlocked(node), node.block_reason, node.can_message, node.can_kill, node.can_continue,
      node.can_switch_model, node.model_alias, state.killArmedNodeId, state.statusKind, state.availableModelAliases,
      state.snapshot?.runtime_connected, state.snapshot?.continue_turn_increment, state.standaloneMember !== null,
      node.continue_turn_increment, node.budget_exhausted, node.budget_cost_reason,
    ]);
    const activeEl = document.activeElement;
    const preserveActions = !force && sameNode && (expanded !== wasExpanded
      || (activeEl instanceof HTMLElement && elements.memberActions.contains(activeEl)));
    const rebuild = !sameNode || (!preserveActions && renderedActionSignature !== actionSignature);
    if (rebuild) {
      renderedActionSignature = actionSignature;
      renderedActionNodeId = node.id;
      renderedActionGeneration = node.created_at;
      renderedSession = state.sessionGeneration;
      elements.memberActions.replaceChildren(buildNodeActions(node));
      manualSignature = "";
    } else if (preserveActions && renderedActionSignature !== actionSignature) {
      // Update existing controls now; rebuild any missing controls once focus leaves.
      renderedActionSignature = "";
    }
    syncActionAvailability(node);
    syncMemberWorktree();
    if (rebuild || expanded !== wasExpanded) {
      const composer = elements.memberActions.querySelector<HTMLTextAreaElement>("textarea");
      if (composer) resizeComposer(composer);
    }

    const token = state.token;
    preview.hidden = expanded;
    full.hidden = !hasTranscript;
    if (!hasTranscript || !token) {
      disposeTranscript();
      const latest = node.logs.at(-1);
      if (!expanded) content.append(latest
        ? createMarkdownElement([latest.tool, latest.label].filter(Boolean).join(" · "), { compact: true, maxChars: 240 })
        : note("暂无动态。"));
      return;
    }
    if (!expanded) {
      if (memberTranscript) disposeTranscript();
      if (!content.childElementCount) content.append(note("正在读取最新动态…"));
      void refreshPreview(node, token);
      return;
    }
    const existing = memberTranscript;
    if (existing?.id === node.id && existing.token === token) {
      if (state.statusKind === "none") void existing.view.refresh();
      return;
    }
    disposeTranscript();
    const key = draftKey(node), session = state.sessionGeneration;
    const view = createTranscriptView({
      label: node.label,
      // The host keeps the member rail mounted alongside both transcript tabs.
      overview: el("div", "member-transcript-summary"),
      hideTabBar: true,
      onTabChange: (tab) => {
        state.memberTab = tab;
        updateMemberTabsUi(true);
      },
      active: () => !state.destroyed && state.surface === "member" && state.selectedNodeId === node.id
        && state.token === token && isCurrentMember(node.id, key, session),
      load: async (request) => {
        const args: Record<string, unknown> = { view_token: token, member_id: node.id, limit: request.limit };
        if (request.mode === "tail") args.tail = true;
        else if (request.mode === "before" && request.beforeIndex !== undefined) args.before_index = request.beforeIndex;
        else if (request.mode === "after" && request.afterIndex !== undefined) args.after_index = request.afterIndex;
        const result = await callServerTool("team_ui_member_transcript", args, {
          ...(request.signal ? { signal: request.signal } : {}),
          timeout: 15_000,
        });
        if (result.isError) throw new Error("transcript_unavailable");
        return result.structuredContent;
      },
    });
    memberTranscript = { id: node.id, token, view };
    view.setTab?.(state.memberTab);
    elements.memberBody.append(view.element);
    if (state.statusKind === "none") void view.refresh();
  }

  function resetKillArm(): void {
    if (killTimer !== null) {
      window.clearTimeout(killTimer);
      killTimer = null;
    }
    state.killArmedNodeId = null;
    state.killArmedUntil = 0;
  }

  function syncComposerDraft(channel?: "direct" | "relay", key?: string): void {
    if (state.surface !== "member") return;
    const selected = findNode(state.selectedNodeId);
    if (!selected) return;
    const selectedKey = draftKey(selected);
    const selectedChannel = selected.kind === "external" ? "direct" : "relay";
    if ((key !== undefined && key !== selectedKey) || (channel !== undefined && channel !== selectedChannel)) return;
    const selector = selectedChannel === "direct" ? "textarea[data-message-input]" : "textarea[data-relay-input]";
    const input = elements.memberActions.querySelector<HTMLTextAreaElement>(selector);
    if (!input) return;
    const next = (selectedChannel === "direct" ? state.drafts[selectedKey] : state.relayDrafts[selectedKey]) ?? "";
    if (next === input.value) return;
    input.value = next;
    if (!next) input.style.height = "auto";
    else resizeComposer(input);
  }

  function syncComposerAfterSettlement(channel: "direct" | "relay", key: string, settlement: PendingDraftSettlement): void {
    if (settlement.clearedLive || settlement.restoredLive) syncComposerDraft(channel, key);
  }

  async function sendMessageToNode(node: UiNode): Promise<void> {
    const token = state.token;
    if (state.destroyed || !token || state.statusKind !== "none" || state.sending || node.kind !== "external" || !node.can_message) return;
    // A stale toolbar may survive a focused re-render; re-check the live node
    // before the optimistic banner moves the draft into a send.
    const live = findNode(node.id);
    if (!live || live.kind !== "external" || live.created_at !== node.created_at || !live.can_message) {
      showToast("该成员当前状态已变化，消息未发送。", "error");
      return;
    }
    const key = draftKey(node);
    const original = state.drafts[key] ?? "";
    const draft = original.trim();
    if (draft === "") {
      showToast("消息不能为空。", "error");
      return;
    }
    if (draft.length > MAX_MESSAGE_LENGTH) {
      showToast("消息超过 " + MAX_MESSAGE_LENGTH + " 字符。", "error");
      return;
    }
    const version = state.selectionVersion;
    const draftVersions = state.draftVersions;
    const session = state.sessionGeneration;
    const sameBoard = () => state.token === token && state.sessionGeneration === session && state.draftVersions === draftVersions;
    const sameMember = () => sameBoard() && isCurrentMember(node.id, key, session);
    const optimisticClear = state.surface === "member" && state.selectedNodeId === node.id;
    if (optimisticClear) state.drafts[key] = "";
    const pendingDraft = registerPendingDraft(state, {
      boardKey: boardDraftKey(state.workspaceRoot, state.boardId, token),
      channel: "direct", memberKey: key, original, expectedVersion: draftVersions[key] ?? 0,
    });
    state.sending = true;
    // Optimistic message banner in #view-member so the user sees immediate confirmation.
    let optimisticEl: HTMLElement | null = null;
    if (optimisticClear) {
      optimisticEl = el("div", "member-optimistic-banner");
      const msgText = el("span");
      msgText.textContent = draft;
      const tag = el("span", "member-optimistic-tag");
      tag.textContent = "发送中…";
      optimisticEl.append(msgText, tag);
      elements.memberBody.append(optimisticEl);
      const activeInput = elements.memberActions.querySelector<HTMLTextAreaElement>("textarea[data-message-input]");
      if (activeInput) { activeInput.value = ""; activeInput.style.height = "auto"; }
    }
    let sentOk = false;
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "message", message: draft, delivery: state.deliveryMode,
      });
      sentOk = !result.isError;
      if (state.destroyed || !sameMember()) return;
      if (result.isError) {
        optimisticEl?.remove();
        showToast("消息发送失败。", "error");
      } else {
        if (optimisticEl) {
          const tag = optimisticEl.querySelector<HTMLElement>(".member-optimistic-tag");
          if (tag) tag.textContent = "已入队";
          window.setTimeout(() => {
            if (!state.destroyed) optimisticEl?.remove();
          }, 2200);
        }
        if (version === state.selectionVersion && state.selectedNodeId === node.id) {
          void memberTranscript?.view.refresh();
        }
        showToast(state.deliveryMode === "steering" ? "已发送立刻纠偏指令。" : "已加入本轮后补充队列。", "ok");
      }
    } catch {
      if (!state.destroyed) {
        optimisticEl?.remove();
        if (sameMember()) showToast("消息发送失败。", "error");
      }
    } finally {
      if (!state.destroyed) {
        // Switching boards can park the send or reinstall its draft in fresh maps.
        // Only teardown skips settlement entirely.
        const restoredSession = state.draftVersions !== draftVersions && (!state.snapshot || isCurrentMember(node.id, key, state.sessionGeneration));
        const settlement = settlePendingDraft(state, pendingDraft, sentOk, sameMember() || restoredSession);
        syncComposerAfterSettlement("direct", key, settlement);
        if (sameBoard()) {
          state.sending = false;
          const selected = findNode(state.selectedNodeId);
          if (state.surface === "member" && selected) syncActionAvailability(selected);
        }
      }
    }
  }

  async function relayToLead(node: UiNode): Promise<void> {
    if (state.destroyed || state.statusKind !== "none" || state.relaySending) return;
    const live = findNode(node.id);
    if (!live || live.kind === "external" || live.created_at !== node.created_at || state.standaloneMember !== null) return;
    if (!canSendHostMessage(app, state.sidecarBridge)) return;
    const token = state.token;
    if (!token) return;
    const key = draftKey(node);
    const original = state.relayDrafts[key] ?? "";
    const draft = original.trim();
    if (draft === "") {
      showToast("转达内容不能为空。", "error");
      return;
    }
    const draftVersions = state.relayDraftVersions;
    const session = state.sessionGeneration;
    const sameBoard = () => state.token === token && state.sessionGeneration === session && state.relayDraftVersions === draftVersions;
    const sameMember = () => sameBoard() && isCurrentMember(node.id, key, session);
    const pendingRelay = registerPendingDraft(state, {
      boardKey: boardDraftKey(state.workspaceRoot, state.boardId, token),
      channel: "relay", memberKey: key, original, expectedVersion: draftVersions[key] ?? 0,
    });
    state.relaySending = true;
    syncActionAvailability(node);
    let sentOk = false;
    try {
      const text = "通过宿主转达给 " + node.label + "：" + draft.slice(0, MAX_RELAY_LENGTH);
      if (!await deliverHostMessage(app, state.sidecarBridge, text)) throw new Error("unavailable");
      sentOk = true;
      if (state.destroyed || !sameMember()) return;
      showToast("转达请求已交给宿主。", "ok");
    } catch {
      if (!state.destroyed && sameMember()) showToast("转达失败：未连接宿主或宿主不可用，草稿已保留。", "error");
    } finally {
      if (!state.destroyed) {
        const restoredSession = state.relayDraftVersions !== draftVersions && (!state.snapshot || isCurrentMember(node.id, key, state.sessionGeneration));
        const settlement = settlePendingDraft(state, pendingRelay, sentOk, sameMember() || restoredSession);
        syncComposerAfterSettlement("relay", key, settlement);
        if (sameBoard()) {
          state.relaySending = false;
          const selected = findNode(state.selectedNodeId);
          if (state.surface === "member" && selected) syncActionAvailability(selected);
        }
      }
    }
  }

  async function requestKill(node: UiNode): Promise<void> {
    const token = state.token;
    if (!token || state.statusKind !== "none" || node.kind !== "external" || !node.can_kill) return;
    const live = findNode(node.id);
    if (!live || live.kind !== "external" || live.created_at !== node.created_at || !live.can_kill) {
      resetKillArm();
      showToast("该成员当前无法中止；请刷新后重试。", "error");
      return;
    }
    const now = Date.now();
    if (state.killArmedNodeId !== node.id || now > state.killArmedUntil) {
      state.killArmedNodeId = node.id;
      state.killArmedUntil = now + KILL_ARM_MS;
      if (killTimer !== null) window.clearTimeout(killTimer);
      killTimer = window.setTimeout(() => {
        killTimer = null;
        resetKillArm();
        if (state.selectedNodeId === node.id) renderMemberView(true);
      }, KILL_ARM_MS + 40);
      renderMemberView(true);
      return;
    }
    resetKillArm();
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === token && isCurrentMember(live.id, key, session);
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "kill",
      });
      if (!current()) return;
      if (result.isError) showToast("中止请求失败。", "error");
      else showToast("中止请求已发送。", "ok");
    } catch {
      if (current()) showToast("中止请求失败。", "error");
    }
    if (current() && state.selectedNodeId === node.id) {
      if (state.surface === "member") renderMemberView(true);
    }
  }

  elements.memberBack.addEventListener("click", () => setSurface("main"));
  for (const button of elements.memberTabs) {
    button.addEventListener("click", () => {
      const tab = button.dataset.memberTab as TranscriptTab;
      if (!expanded) {
        if (tab === "conversation") actions.setReadingExpanded(true);
        else overview.scrollTop = 0;
        return;
      }
      if (tab === state.memberTab) return;
      state.memberTab = tab;
      updateMemberTabsUi(Boolean(memberTranscript));
      memberTranscript?.view.setTab?.(tab);
      animateSection(elements.memberBody, tab === "conversation");
    });
  }

  return { renderMemberView, syncMemberWorktree, syncComposerDraft, resetKillArm, closeMember, continueBlockedNode };
}

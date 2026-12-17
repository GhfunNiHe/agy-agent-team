import { type ViewContext } from "./view-context.js";
import { canSendHostMessage, HOST_MESSAGE_UNAVAILABLE } from "./host-transport.js";
import { togglePopover } from "./interaction-motion.js";
import { animateSection } from "./shared-transition.js";
import { collectAttentionItems, collectDismissSignatures, type AttentionItem } from "./attention.js";
import { payloadOf, type BoardSummary } from "./snapshot-reader.js";
import { actionButton, cacheMetrics, clamp, compactTokens, effectiveCostUsd, el, formatUsd, PLAN_STATUS_LABEL, setText } from "./view-utils.js";

export function createChromeView(ctx: ViewContext, actions: {
  openDrawer(mode: "plan"): void;
  closeDrawer(): void;
  focusMember(id: string): void;
  focusTask(id: string): void;
  connectionLocked(): boolean;
  requestBoardSelection(option: BoardSummary): void;
  requestWorkspaceSelection(workspaceRoot: string): void;
  refreshBoardsForAutoFollow(allowSelection?: boolean): Promise<void>;
  recoverBoard(token?: string): Promise<void>;
  runPoll(): Promise<void>;
}) {
  const { state, elements, app, sendHostMessage, callServerTool, showToast } = ctx;
  const { openDrawer, closeDrawer, focusMember, focusTask, connectionLocked, requestBoardSelection, requestWorkspaceSelection, refreshBoardsForAutoFollow, recoverBoard, runPoll } = actions;

  function formatDurationShort(durationMs: number): string {
    if (durationMs <= 0) return "";
    const secs = Math.max(1, Math.round(durationMs / 1000));
    if (secs >= 3600) return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
    if (secs >= 60) return `${Math.floor(secs / 60)}m`;
    return `${secs}s`;
  }

  function setStatsPopoverOpen(open: boolean): void {
    if (state.statsPopoverOpen === open) return;
    state.statsPopoverOpen = open;
    elements.statsTrigger.setAttribute("aria-expanded", String(open));
    if (open) { setBoardMenu(false); setWorkspaceMenu(false); }
    if (open) renderStatsPopover();
    togglePopover(elements.statsPopover, elements.statsTrigger, open);
  }

  let expandedModelsFor: string | null = null;
  let statsSignature = "";
  function renderStatsPopover(): void {
    const { snapshot, statusKind } = state;
    elements.statsTrigger.setAttribute("aria-expanded", String(state.statsPopoverOpen));
    if (!state.statsPopoverOpen) return;
    const totalTokens = snapshot?.totals?.total_tokens ?? 0;
    const totalCost = effectiveCostUsd(totalTokens, snapshot?.totals?.cost_usd);
    const durationMs = snapshot?.totals?.duration_ms ?? 0;
    const reworkCount = snapshot?.totals?.rework_count ?? 0;
    const byModel = snapshot?.totals?.by_model ?? [];
    const syncText = syncStatus(statusKind);
    const identity = JSON.stringify([state.token, state.boardId]);
    const expanded = expandedModelsFor === identity;
    const input = snapshot?.nodes.reduce((sum, node) => sum + (node.usage?.input_tokens ?? 0), 0) ?? 0;
    const signature = JSON.stringify([identity, expanded, syncText, snapshot?.totals, input]);
    if (signature === statsSignature) return;
    const focused = document.activeElement;
    const restore = focused instanceof HTMLElement && focused.classList.contains("stats-model-toggle");
    const scroll = elements.statsPopover.scrollTop;

    const frag = document.createDocumentFragment();
    const head = el("div", "stats-popover-head");
    const title = el("span", "stats-popover-title");
    title.textContent = "看板统计与状态";
    const syncEl = el("span", "stats-popover-sync");
    syncEl.textContent = syncText;
    head.append(title);
    if (syncText) head.append(syncEl);
    frag.append(head);

    const grid = el("div", "stats-popover-grid");
    const addMetric = (label: string, val: string) => {
      const box = el("div", "stats-popover-metric");
      const l = el("span", "stats-popover-label");
      l.textContent = label;
      const v = el("span", "stats-popover-value");
      v.textContent = val;
      box.append(l, v);
      grid.append(box);
    };
    addMetric("Token 总量", totalTokens > 0 ? compactTokens(totalTokens) : "0");
    addMetric("总耗时", durationMs > 0 ? formatDurationShort(durationMs) : "—");
    addMetric(snapshot?.totals?.cost_partial ? "已知费用（部分）" : "估算费用", totalCost !== null ? formatUsd(totalCost) : "—");
    addMetric("返工次数", `${reworkCount} 次`);
    const cache = cacheMetrics(
      snapshot?.totals?.cache_read_tokens,
      input,
      snapshot?.totals?.cache_hit_rate,
    );
    if (cache) {
      addMetric("缓存命中率", cache.hitRate);
      addMetric("缓存读取量", cache.read + " tok");
    }
    const cacheWrite = snapshot?.totals?.cache_write_tokens ?? 0;
    if (cacheWrite > 0) addMetric("缓存写入量", compactTokens(cacheWrite) + " tok");
    frag.append(grid);

    const costNote = el("div", "empty-note");
    costNote.textContent = "费用来源（USD，非账单）：配置单价估算或供应商回报，不能逐条区分。外部队友用量含已上报的缓存读写和压缩摘要，不含 Lead 和原生成员。未计价不等于免费。"
      + (snapshot?.totals?.cost_partial ? " 费用未完整报告时按 Token 占比。" : "");
    frag.append(costNote);

    let toggle: HTMLButtonElement | undefined;
    if (byModel.length > 0) {
      const basis = snapshot?.totals?.share_basis ?? (totalCost === null ? "tokens" : "cost");
      const basisLabel = basis === "cost" ? "按费用占比" : "按 Token 占比";
      toggle = actionButton(`${basisLabel} · ${byModel.length} 个模型`, () => {
        expandedModelsFor = expanded ? null : identity;
        renderStatsPopover();
      }, "stats-model-toggle");
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute("aria-controls", "stats-model-list");
      const prompt = el("span", "");
      prompt.textContent = expanded ? "收起" : byModel.length > 6 ? "展开全部及全名" : "显示全名";
      toggle.append(prompt);
      const models = el("div", "stats-popover-models");
      models.id = "stats-model-list";
      models.dataset.expanded = String(expanded);
      for (const share of expanded ? byModel : byModel.slice(0, 6)) {
        const row = el("div", "stats-model-row");
        const alias = el("span", "stats-model-alias");
        alias.textContent = share.alias;
        if (expanded && share.cost_partial) alias.textContent += " · 费用未完整报告";
        const costLabel = share.cost_usd === undefined
          ? "费用未知"
          : (share.cost_partial ? "已知费用（部分） " : "") + formatUsd(share.cost_usd);
        alias.title = `${share.alias}: ${compactTokens(share.total_tokens)} tok · ${costLabel}`;
        const bar = el("span", "stats-model-bar");
        const fill = el("span", "stats-model-fill");
        fill.style.width = `${clamp(share.share_pct, 0, 100)}%`;
        bar.append(fill);
        const pct = el("span", "stats-model-pct");
        pct.textContent = share.share_pct > 0 && share.share_pct < 0.01
          ? "<0.01%" : `${Number(share.share_pct.toFixed(2))}%`;
        row.append(alias, bar, pct);
        models.append(row);
      }
      frag.append(toggle, models);
    }
    elements.statsPopover.replaceChildren(frag);
    statsSignature = signature;
    elements.statsPopover.scrollTop = scroll;
    if (restore) (toggle ?? elements.statsTrigger).focus({ preventScroll: true });
  }

  function handleAttentionAction(item: AttentionItem): void {
    state.attentionExpanded = false;
    if (item.target.kind === "plan") {
      openDrawer("plan");
    } else if (item.target.kind === "member") {
      focusMember(item.target.memberId);
    } else {
      focusTask(item.target.taskId);
    }
  }

  function renderAttentionBanner(): void {
    const banner = elements.attentionBanner;
    if (state.surface === "settings" || state.standaloneMember !== null) {
      banner.hidden = true;
      elements.app.dataset.hasAttention = "false";
      return;
    }
    const items = collectAttentionItems(state.snapshot, { workspaceRoot: state.workspaceRoot, boardId: state.boardId })
      .filter((item) => !state.dismissedAttentionKeys.has(item.signature));
    if (items.length === 0) {
      state.attentionExpanded = false;
      banner.hidden = true;
      elements.app.dataset.hasAttention = "false";
      banner.replaceChildren();
      return;
    }
    const top = items[0]!;
    banner.hidden = false;
    banner.dataset.tone = top.tone;
    elements.app.dataset.hasAttention = "true";

    const frag = document.createDocumentFragment();
    const mainRow = el("div", "attention-main");
    const badge = el("span", "attention-badge");
    badge.dataset.tone = top.tone;
    badge.textContent = top.priorityLabel;
    const copy = el("div", "attention-copy");
    const titleEl = el("span", "attention-title");
    titleEl.textContent = top.title;
    titleEl.title = top.title;
    const detailEl = el("span", "attention-detail");
    detailEl.textContent = top.detail;
    detailEl.title = top.detail;
    copy.append(titleEl, detailEl);

    const actions = el("div", "attention-actions");
    if (items.length > 1) {
      const moreBtn = actionButton(
        state.attentionExpanded ? "收起清单" : `+${items.length - 1} 项待处理`,
        () => {
          state.attentionExpanded = !state.attentionExpanded;
          renderAttentionBanner();
          const next = banner.querySelector<HTMLElement>(".attention-list");
          if (next) animateSection(next, false);
          banner.querySelector<HTMLElement>(".attention-more-btn")?.focus({ preventScroll: true });
        },
        "attention-more-btn",
      );
      moreBtn.setAttribute("aria-expanded", String(state.attentionExpanded));
      actions.append(moreBtn);
    }
    actions.append(actionButton(top.actionLabel, () => handleAttentionAction(top), "btn btn-gold"));
    const dismissMainBtn = actionButton(
      items.length > 1 && !state.attentionExpanded ? "忽略全部" : "忽略",
      () => {
        for (const sig of collectDismissSignatures(items, state.attentionExpanded, top.signature)) {
          state.dismissedAttentionKeys.add(sig);
        }
        renderAttentionBanner();
      },
      "attention-dismiss-btn",
    );
    if (!state.attentionExpanded && items.length > 1) {
      dismissMainBtn.title = "忽略全部待处理项";
    }
    actions.append(dismissMainBtn);
    mainRow.append(badge, copy, actions);
    frag.append(mainRow);

    if (items.length > 1 && state.attentionExpanded) {
      const list = el("div", "attention-list");
      for (const item of items.slice(1)) {
        const row = el("div", "attention-item");
        const b = el("span", "attention-badge");
        b.dataset.tone = item.tone;
        b.textContent = item.priorityLabel;
        const c = el("div", "attention-copy");
        const t = el("span", "attention-title");
        t.textContent = item.title;
        const d = el("span", "attention-detail");
        d.textContent = item.detail;
        c.append(t, d);
        const itemActions = el("div", "attention-actions");
        itemActions.append(
          actionButton(item.actionLabel, () => handleAttentionAction(item), "btn btn-ghost"),
          actionButton("忽略", () => {
            state.dismissedAttentionKeys.add(item.signature);
            renderAttentionBanner();
          }, "attention-dismiss-btn"),
        );
        row.append(b, c, itemActions);
        list.append(row);
      }
      frag.append(list);
    }
    banner.replaceChildren(frag);
  }

  function updateHeader(): void {
    const { snapshot, statusKind, boardId } = state;
    const plan = snapshot?.plan;
    elements.planPill.hidden = !plan || plan.status === "draft";
    elements.planPill.disabled = plan?.status !== "draft";
    elements.planPill.setAttribute("aria-expanded", String(state.drawerOpen && state.selectedPlan));
    if (plan) {
      elements.planPill.dataset.status = plan.status;
      setText(elements.planPill, PLAN_STATUS_LABEL[plan.status] + " · v" + plan.revision + " · " + plan.task_count + " 项");
    }
    const label = boardId || "选择看板";
    setText(elements.boardLabel, label);
    elements.boardTrigger.title = label;
    const showWorkspaceSwitcher = state.workspaces.length >= 2;
    elements.workspaceSwitcher.hidden = !showWorkspaceSwitcher;
    if (showWorkspaceSwitcher) {
      const currentWs = state.workspaceRoot;
      const matchedWs = state.workspaces.find((w) => w.workspace_root.toLowerCase() === currentWs.toLowerCase());
      const wsLabel = matchedWs?.label || currentWs.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || "切换项目";
      setText(elements.workspaceLabel, wsLabel);
      elements.workspaceTrigger.title = currentWs ? `当前项目：${currentWs}（点击切换）` : "切换项目";
    } else if (elements.workspaceSwitcher.dataset.open === "true") {
      setWorkspaceMenu(false);
    }
    setText(elements.settingsBoard, boardId);
    const text = syncStatus(statusKind);
    elements.sync.hidden = !text;
    elements.sync.dataset.tone = statusKind === "loading" ? "busy" : statusKind === "error" ? "error" : "warn";
    elements.sync.title = text;
    setText(elements.syncLabel, text);
    const memberCount = snapshot?.nodes.length ?? 0;
    setText(elements.topologyCount, String(memberCount));
    elements.topologyCount.hidden = memberCount <= 1;
    elements.followLatest.hidden = state.autoFollowLatestBoard || state.standaloneMember !== null;
    const totalTokens = snapshot?.totals?.total_tokens ?? 0;
    const durationMs = snapshot?.totals?.duration_ms ?? 0;
    const durShort = formatDurationShort(durationMs);
    const isNarrow = elements.app.dataset.width === "narrow" || elements.app.dataset.width === "tight";
    if (totalTokens > 0 || durShort) {
      elements.costStats.hidden = false;
      const bits: string[] = [];
      if (isNarrow) {
        if (totalTokens > 0) bits.push(compactTokens(totalTokens));
        else if (durShort) bits.push(durShort);
      } else {
        if (totalTokens > 0) bits.push(compactTokens(totalTokens) + " tok");
        if (durShort) bits.push(durShort);
      }
      setText(elements.costStats, bits.join(" · "));
    } else {
      elements.costStats.hidden = Boolean(text);
      setText(elements.costStats, text ? "" : "统计");
    }
    renderStatsPopover();
    elements.boardArchiveBtn.textContent = snapshot?.archived ? "取消归档当前看板" : "归档当前看板";
  }

  function renderStatus(): void {
    const kind = state.statusKind;
    const panel = elements.statusLayer;
    elements.app.dataset.view = state.surface === "settings" ? "settings" : state.surface === "member" ? "member" : kind;
    panel.hidden = kind === "none" || state.surface !== "main";
    if (panel.hidden) return;
    const card = el("div", "status-card");
    card.dataset.tone = kind;
    const heading = el("div", "status-title");
    heading.textContent = kind === "loading" ? "正在加载看板…" : kind === "error" ? "同步失败" : "尚未绑定看板";
    card.append(heading);
    if (state.statusMessage) {
      const info = el("div", "status-message");
      info.textContent = state.statusMessage;
      card.append(info);
    }
    if (kind !== "loading") {
      const actions = el("div", "status-actions");
      const retry = actionButton("重试", () => state.token ? void runPoll() : void recoverBoard());
      actions.append(retry);
      if (kind === "needs_selection") {
        const openWithLead = actionButton("请 Lead 打开", () => void sendHostMessage(
          "请确认项目及看板，并用明确的 workspace_root 和 board_id 调用 team_ui_open。",
        ));
        openWithLead.disabled = !canSendHostMessage(app, state.sidecarBridge);
        if (openWithLead.disabled) {
          const hint = el("div", "status-message");
          hint.textContent = HOST_MESSAGE_UNAVAILABLE;
          card.append(hint);
        }
        actions.append(openWithLead);
      }
      card.append(actions);
    }
    panel.replaceChildren(card);
  }

  function setBoardMenu(open: boolean, focus = false): void {
    if (open && connectionLocked()) return;
    elements.boardSwitcher.dataset.open = String(open);
    elements.boardTrigger.setAttribute("aria-expanded", String(open));
    if (!open) { togglePopover(elements.boardMenu, elements.boardTrigger, false); return; }
    setWorkspaceMenu(false);
    setStatsPopoverOpen(false);
    const list = document.createDocumentFragment();
    const grouped = new Map<string, (typeof state.boards)[number][]>();
    for (const option of state.boards) {
      const bucket = grouped.get(option.workspace_root);
      if (bucket) bucket.push(option);
      else grouped.set(option.workspace_root, [option]);
    }
    const priorityRoots = [
      ...(state.workspaceRoot ? [state.workspaceRoot] : []),
      ...(state.sidecarBridge?.getWorkspaceRoots() ?? []),
    ].map((value) => value.toLowerCase());
    const orderedGroups = [...grouped.entries()].sort(([leftRoot], [rightRoot]) => {
      const leftIdx = priorityRoots.indexOf(leftRoot.toLowerCase());
      const rightIdx = priorityRoots.indexOf(rightRoot.toLowerCase());
      if (leftIdx !== -1 || rightIdx !== -1) {
        if (leftIdx === -1) return 1;
        if (rightIdx === -1) return -1;
        return leftIdx - rightIdx;
      }
      return 0;
    });
    const showGroupHeaders = orderedGroups.length > 1;
    for (const [workspaceRoot, groupBoards] of orderedGroups) {
      if (showGroupHeaders) {
        const header = el("li", "board-menu-group-header");
        header.setAttribute("role", "presentation");
        const tail = workspaceRoot.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || workspaceRoot;
        header.textContent = `${tail} · ${workspaceRoot}`;
        header.title = workspaceRoot;
        list.append(header);
      }
      for (const option of groupBoards) {
        const item = el("li", "board-menu-row");
        const card = el("div", "board-option");
        const button = actionButton("", () => requestBoardSelection(option), "board-option-select");
        const isActive = option.board_id === state.boardId && option.workspace_root === state.workspaceRoot;
        button.setAttribute("aria-current", String(isActive));
        card.dataset.active = String(isActive);
        const name = el("span", "board-option-name");
        name.textContent = option.board_id + (option.archived ? " [已归档]" : "");
        const meta = el("span", "board-option-meta");
        const activeBits: string[] = [option.task_count + " 项"];
        if ((option.running_member_count ?? 0) > 0) activeBits.push(option.running_member_count + " 运行中");
        meta.textContent = activeBits.join(" · ");
        const shortRoot = el("span", "board-option-root");
        shortRoot.textContent = option.workspace_root;
        shortRoot.title = option.workspace_root;
        button.append(name, meta, shortRoot);
        card.append(button);
        item.append(card);
        if (!option.archived) {
          const archiveIconBtn = el("button", "board-option-archive");
          archiveIconBtn.type = "button";
          archiveIconBtn.title = `归档看板 ${option.board_id}`;
          archiveIconBtn.setAttribute("aria-label", `归档看板 ${option.board_id}`);
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 16 16");
          svg.setAttribute("aria-hidden", "true");
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", "M2.5 3.5h11v2.5h-11zm1 2.5h9v6.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1zm3 2.5h3");
          path.setAttribute("fill", "none");
          path.setAttribute("stroke", "currentColor");
          path.setAttribute("stroke-width", "1.3");
          path.setAttribute("stroke-linecap", "round");
          path.setAttribute("stroke-linejoin", "round");
          svg.append(path);
          archiveIconBtn.append(svg);
          archiveIconBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            setBoardMenu(false);
            elements.boardTrigger.focus();
            void archiveBoardWithUndo(option);
          });
          card.append(archiveIconBtn);
        }
        list.append(item);
      }
    }
    if (list.childElementCount === 0) {
      const empty = el("li", "board-menu-empty");
      empty.textContent = "暂无可用看板";
      list.append(empty);
    }
    const footer = el("li", "board-menu-footer");

    const cleanBtn = actionButton("清理已完成", () => { setBoardMenu(false); void cleanupFinishedBoards(); }, "btn btn-ghost");
    const toggleArch = actionButton(state.includeArchived ? "隐藏归档" : "显示归档", () => {
      state.includeArchived = !state.includeArchived;
      elements.includeArchived.checked = state.includeArchived;
      setBoardMenu(false);
      void recoverBoard(state.token ?? undefined);
    }, "btn btn-ghost");
    footer.append(cleanBtn, toggleArch);
    list.append(footer);
    elements.boardMenu.replaceChildren(list);
    togglePopover(elements.boardMenu, elements.boardTrigger, true);
    if (focus) (elements.boardMenu.querySelector<HTMLElement>("[aria-current=true]")
      ?? elements.boardMenu.querySelector<HTMLElement>(".board-option-select"))?.focus();
  }

  async function archiveBoardWithUndo(option: BoardSummary): Promise<void> {
    const viewToken = state.token;
    if (!viewToken) return;
    const target = { view_token: viewToken, board_id: option.board_id, workspace_root: option.workspace_root };
    async function change(archived: boolean): Promise<void> {
      const result = await callServerTool("team_ui_board_archive", { ...target, archived }).catch(() => null);
      if (state.destroyed || viewToken !== state.token) return;
      if (!result || result.isError) {
        showToast(archived ? "归档看板失败。" : "恢复看板失败。", "error");
        return;
      }
      if (archived) {
        showToast(`已归档看板「${option.board_id}」`, "ok", { label: "撤销", onUndo: () => void change(false) });
      } else showToast(`已恢复看板「${option.board_id}」`, "ok");
      void refreshBoardsForAutoFollow(false);
      if (option.board_id === state.boardId && option.workspace_root === state.workspaceRoot) void runPoll();
    }
    await change(true);
  }

  async function cleanupFinishedBoards(): Promise<void> {
    const viewToken = state.token;
    if (!viewToken) return;
    try {
      const result = await callServerTool("team_ui_boards_cleanup", { view_token: viewToken });
      const payload = payloadOf(result);
      if (result.isError || !payload) {
        showToast("批量归档失败。", "error");
        return;
      }
      const archived = Array.isArray(payload.archived) ? payload.archived.length : 0;
      const msg = archived > 0 ? "已安全归档 " + archived + " 个已完成看板。" : "没有可归档的已完成空闲看板。";
      setText(elements.boardMaintenanceNote, msg);
      showToast(msg, "ok");
      void recoverBoard(viewToken);
    } catch {
      showToast("批量归档失败。", "error");
    }
  }

  elements.planPill.setAttribute("aria-controls", elements.drawer.id);
  elements.planPill.addEventListener("click", () => {
    if (state.selectedPlan) closeDrawer();
    else openDrawer("plan");
  });

  function setWorkspaceMenu(open: boolean, focus = false): void {
    if (open && (connectionLocked() || state.workspaces.length < 2)) return;
    elements.workspaceSwitcher.dataset.open = String(open);
    elements.workspaceTrigger.setAttribute("aria-expanded", String(open));
    if (!open) { togglePopover(elements.workspaceMenu, elements.workspaceTrigger, false); return; }
    setBoardMenu(false);
    setStatsPopoverOpen(false);
    const list = document.createDocumentFragment();
    const currentLower = state.workspaceRoot.toLowerCase();
    for (const option of state.workspaces) {
      const item = el("li");
      const active = currentLower.length > 0 && option.workspace_root.toLowerCase() === currentLower;
      const card = el("div", "board-option");
      card.dataset.active = String(active);
      const button = el("button", "board-option-select");
      button.type = "button";
      button.setAttribute("aria-current", String(active));
      const name = el("span", "board-option-name");
      name.textContent = option.label;
      const meta = el("span", "board-option-meta");
      meta.textContent = active ? "当前" : "";
      const root = el("span", "board-option-root");
      root.textContent = option.workspace_root;
      root.title = option.workspace_root;
      button.append(name, meta, root);
      button.addEventListener("click", () => requestWorkspaceSelection(option.workspace_root));
      card.append(button);
      item.append(card);
      list.append(item);
    }
    elements.workspaceMenu.replaceChildren(list);
    togglePopover(elements.workspaceMenu, elements.workspaceTrigger, true);
    if (focus) (elements.workspaceMenu.querySelector<HTMLElement>("[aria-current=true]")
      ?? elements.workspaceMenu.querySelector<HTMLElement>(".board-option-select"))?.focus();
  }

  elements.boardTrigger.addEventListener("click", () => setBoardMenu(elements.boardSwitcher.dataset.open !== "true"));
  elements.boardTrigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setBoardMenu(true, true); }
  });
  elements.boardMenu.addEventListener("keydown", (event) => {
    const options = [...elements.boardMenu.querySelectorAll<HTMLElement>(".board-option-select")];
    if (!options.length) return;
    const index = options.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (delta) { event.preventDefault(); options[(index + delta + options.length) % options.length]?.focus(); }
  });

  elements.workspaceTrigger.addEventListener("click", () => setWorkspaceMenu(elements.workspaceSwitcher.dataset.open !== "true"));
  elements.workspaceTrigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setWorkspaceMenu(true, true); }
  });
  elements.workspaceMenu.addEventListener("keydown", (event) => {
    const options = [...elements.workspaceMenu.querySelectorAll<HTMLElement>(".board-option-select")];
    if (!options.length) return;
    const index = options.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (delta) { event.preventDefault(); options[(index + delta + options.length) % options.length]?.focus(); }
  });

  elements.statsTrigger.addEventListener("click", () => setStatsPopoverOpen(!state.statsPopoverOpen));

  elements.followLatest.addEventListener("click", () => {
    state.autoFollowLatestBoard = true;
    updateHeader();
    showToast("已恢复自动跟随最新活跃看板。", "ok");
    void refreshBoardsForAutoFollow();
  });

  return {
    renderAttentionBanner, renderStatus, updateHeader, setStatsPopoverOpen, setBoardMenu, setWorkspaceMenu, cleanupFinishedBoards,
  };
}

function syncStatus(kind: ViewContext["state"]["statusKind"]): string {
  return kind === "loading" ? "加载中" : kind === "needs_selection" ? "未绑定" : kind === "error" ? "同步失败" : "";
}

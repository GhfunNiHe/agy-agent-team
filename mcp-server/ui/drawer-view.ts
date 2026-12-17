import { type ViewContext } from "./view-context.js";
import { canSendHostMessage, HOST_MESSAGE_UNAVAILABLE } from "./host-transport.js";
import type { UiNode, UiSnapshot, UiTask } from "../src/ui/contract.js";
import { renderAvatar } from "./avatar-view.js";
import { alignSidebar, openSharedTransition, closeSharedTransition, resetSharedTransition, instantMotion } from "./shared-transition.js";
import { createManualWorktreeControls } from "./worktree-controls.js";
import { createDiffCache, detailNeedsRender, detailSignature, diffCacheKey, diffResponseMatches, diffResultApplies, diffSourceMatches } from "./detail-refresh.js";
import { acceptanceLabel, authorOutput, reviewRows, verdictLabel, verdictView, verifyEvidence, verifyStatus, type ReviewEvidenceTask } from "./review-sections.js";
import { renderMarkdown } from "./markdown.js";
import { readingToggle, updateReadingToggle } from "./reading-mode.js";
import { createDiffView, diffCoverageNote, diffPatchMatchesFile } from "./diff-view.js";
import { RETRY_SECTION_TITLE, retryAcceptedMessage, retryButtonLabel, retryRejectedMessage, retryReplyApplies, retryRequestArgs, retrySwitchNotice, retryUnavailableNote } from "./retry-copy.js";
import { appendTaskListPages } from "./task-lists.js";
import { findTaskOwner, isExternalOwnerNode } from "./board-view.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { actionButton, chip, el, note, section, shortId, TASK_STATUS_LABEL, PLAN_STATUS_LABEL } from "./view-utils.js";

type DrawerMode = "node" | "task" | "plan";

function markdownBlock(source: string, cls: string, compact = false): HTMLElement {
  const block = el("div", "markdown " + cls + (compact ? " markdown-compact md-compact" : ""));
  block.append(renderMarkdown(source, compact ? { compact, maxChars: 1400 } : undefined));
  return block;
}

function taskEvidence(task: UiTask, value: unknown): ReviewEvidenceTask {
  const evidence = readRecord(value);
  if (!evidence) return task;
  const result: ReviewEvidenceTask = { ...task };
  for (const field of ["output", "review_output", "verify_summary", "verify_cmd"] as const) {
    if (typeof evidence[field] === "string") result[field] = evidence[field];
  }
  if (Array.isArray(evidence.review_history)) {
    result.review_history = evidence.review_history.flatMap((item, index) => {
      const row = readRecord(item);
      if (!row) return [];
      return [{
        round: typeof row.round === "number" ? row.round : index + 1,
        status: readString(row.status), verdict: readString(row.verdict),
        model: readString(row.model), text: readString(row.text),
      }];
    });
  }
  return result;
}

function renderEvidence(target: HTMLElement, task: UiTask, evidence: ReviewEvidenceTask, expand: () => void): void {
  target.replaceChildren();
  const author = authorOutput(evidence);
  if (author) {
    const output = section(author.title);
    if (author.caveat) output.append(note(author.caveat));
    output.append(markdownBlock(author.text, "task-output task-preview", true),
      actionButton("全屏查看完整内容", expand, "btn btn-ghost task-read-all task-compact"),
      markdownBlock(author.text, "task-output task-full"));
    target.append(output);
  }
  const verdict = verdictView(evidence);
  const rounds = reviewRows(evidence);
  if (verdict || rounds.length > 0 || task.review_status !== undefined) {
    const review = section("自动审阅门禁（Review Gate）");
    if (task.accepted === false && task.status_reason === "review_pending") {
      review.append(note("已提交，尚未验收。若审阅者已断线，请由 Lead 核对独立审阅结果后记录判词，或重新打开任务。"));
    }
    const history = el("div", "task-history task-full");
    if (verdict) {
      review.append(chip(verdict.badge));
      const first = verdict.text.trim().split(/\r?\n[ \t]*\r?\n/u, 1)[0] ?? "";
      review.append(markdownBlock(first, "task-verdict task-preview", true));
      history.append(note(verdict.title));
      if (verdict.meta) history.append(note(verdict.meta));
      history.append(markdownBlock(verdict.text, "task-verdict"));
      if (verdict.legacy) review.append(note("旧版后端把判词写进了任务输出字段，作者交付原文未单独保留。"));
    }
    for (const row of rounds) {
      history.append(note(row.title + (row.detail ? " · " + row.detail : "")));
      if (row.text) history.append(markdownBlock(row.text, "task-round-verdict"));
    }
    review.append(history);
    target.append(review);
  }
  const verify = verifyEvidence(evidence);
  if (verify) {
    const status = note("验证 · " + verifyStatus(evidence));
    status.classList.add("task-verify-status", "task-compact");
    const details = section(verify.title);
    details.classList.add("task-full");
    for (const line of verify.lines) {
      details.append(line === evidence.verify_summary ? markdownBlock(line, "task-verification") : note(line));
    }
    target.append(status, details);
  }
}

export function createDrawerView(ctx: ViewContext, actions: {
  runPoll(): Promise<void>;
  setReadingExpanded(expanded: boolean): void;
  resetKillArm(): void;
  continueBlockedNode(node: UiNode, displayedIncrement: number): Promise<void>;
  setSurface(surface: "member" | "main", immediate?: boolean): void;
  ensureModelAliases(): Promise<void>;
  renderBoard(): void;
  resizeBoard(): void;
  renderTopology(): void;
  revealTask(id: string): void;
  revealNode(id: string): void;
}) {
  const { state, elements, app, sendHostMessage, callServerTool, showToast, avatarFor, findTask, findNode } = ctx;
  const { runPoll, resetKillArm, continueBlockedNode, setSurface, ensureModelAliases, renderBoard, renderTopology, revealTask, revealNode } = actions;

  let drawerKey = "";
  let drawerSignature = "";
  let mountedLists: Pick<UiTask, "revision" | "write_scopes" | "write_scopes_total" | "blocked_by" | "blocked_by_total"> | undefined;
  let showDiff = false;
  let workspaceRevision: number | undefined;
  let syncReading: ((next?: UiTask, force?: boolean) => void) | undefined;
  let disposeReading: (() => void) | undefined;
  let disposed = false;
  const currentDiffScope = () => ({ workspaceRoot: state.workspaceRoot, boardId: state.boardId, generation: state.sessionGeneration ?? 0 });
  const binding = () => [currentDiffScope(), state.token];
  // The page cursor belongs to this normalized preview and session, never to artwork or runtime capabilities.
  const planSignature = (plan: UiSnapshot["plan"]) => detailSignature("plan", plan, binding());

  let lastFocus: HTMLElement | null = null;
  let lastFocusIndex = -1;

  function rememberFocus(element: Element | null): void {
    if (!(element instanceof HTMLElement)) return;
    lastFocus = element;
    const cards = [...elements.board.querySelectorAll<HTMLElement>(".task-card")];
    const row = element.closest<HTMLElement>(".task-card");
    lastFocusIndex = row ? cards.indexOf(row) : -1;
  }

  function focusable(element: HTMLElement | null): element is HTMLElement {
    return element !== null && element.isConnected && element.offsetParent !== null
      && !element.closest("[hidden], [inert]") && !element.matches(":disabled");
  }

  // P2-17: when the return card disappeared, land on a neighbouring card, then the
  // list title, then the active view button instead of dropping focus on body.
  function fallbackFocus(): void {
    const cards = [...elements.board.querySelectorAll<HTMLElement>(".task-card .task-main")];
    if (lastFocusIndex >= 0 && cards.length > 0) {
      const card = cards[Math.min(lastFocusIndex, cards.length - 1)];
      if (card && focusable(card)) { card.focus({ preventScroll: true }); return; }
    }
    const title = elements.board.querySelector<HTMLElement>(".board-title");
    if (title && focusable(title)) { title.focus({ preventScroll: true }); return; }
    elements.viewModeButtons.find((button) => button.dataset.viewMode === state.viewMode)?.focus({ preventScroll: true });
  }

  function restoreFocus(): void {
    const target = lastFocus;
    lastFocus = null;
    if (focusable(target)) target.focus({ preventScroll: true });
    else fallbackFocus();
  }

  // Only the reader can abandon a pending restore. Moving focus to a replacement
  // control during a capability refresh is not a new interaction.
  let interaction = 0, restoringFocus = false;
  const inputEvents = ["pointerdown", "wheel", "touchstart", "keydown", "input", "click", "focusin", "selectstart"];
  const takeOver = () => { if (!restoringFocus) interaction++; };
  for (const type of inputEvents) elements.drawerPanel.addEventListener(type, takeOver, { passive: true });

  interface FocusDescriptor { tag: string; cls: string; text: string; aria: string; }
  interface DetailSnapshot {
    focusKey: string | null; descriptor: FocusDescriptor | null; draftKey: string | null; draftValue: string | null;
    selectionStart: number | null; selectionEnd: number | null; direction?: HTMLInputElement["selectionDirection"];
    drafts: [string, string][];
  }

  function findInPanel(attribute: string, value: string): HTMLElement | null {
    return [...elements.drawerPanel.querySelectorAll<HTMLElement>("[" + attribute + "]")]
      .find((candidate) => candidate.getAttribute(attribute) === value) ?? null;
  }

  function describeFocus(element: HTMLElement): FocusDescriptor {
    return {
      tag: element.tagName, cls: element.className, text: (element.textContent ?? "").slice(0, 80),
      aria: element.getAttribute("aria-label") ?? "",
    };
  }

  // A revision refresh may replace the panel while the reader is typing. Capture the
  // focused control, every draft-valued control and its selection before rebuilding.
  function captureDetailState(panel = elements.drawerPanel): DetailSnapshot {
    const snapshot: DetailSnapshot = {
      focusKey: null, descriptor: null, draftKey: null, draftValue: null, selectionStart: null, selectionEnd: null,
      drafts: [],
    };
    for (const node of panel.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-draft-key]")) {
      snapshot.drafts.push([node.dataset.draftKey ?? "", node.value]);
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && panel.contains(active) && !active.closest?.(".task-diff-body")) {
      snapshot.focusKey = active.dataset.focusKey ?? null;
      snapshot.draftKey = active.dataset.draftKey ?? null;
      snapshot.descriptor = describeFocus(active);
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) {
        snapshot.draftValue = active.value;
      }
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        snapshot.selectionStart = active.selectionStart;
        snapshot.selectionEnd = active.selectionEnd;
        snapshot.direction = active.selectionDirection;
      }
    }
    return snapshot;
  }

  function restoreDetailState(snapshot: DetailSnapshot, focus = true): void {
    const panel = elements.drawerPanel;
    for (const [key, value] of snapshot.drafts) {
      const node = findInPanel("data-draft-key", key);
      if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) {
        if (node.value !== value) node.value = value;
        if (key === "retry:model") {
          const notice = panel.querySelector<HTMLElement>(".retry-model-notice");
          if (notice) notice.textContent = node.value ? retrySwitchNotice(node.value) : "原重试模型已不可用，请重新选择。";
        }
      }
    }
    let target = snapshot.focusKey ? findInPanel("data-focus-key", snapshot.focusKey) : null;
    if (!target && snapshot.draftKey) target = findInPanel("data-draft-key", snapshot.draftKey);
    if (!target && snapshot.descriptor) {
      const wanted = snapshot.descriptor;
      target = [...panel.querySelectorAll<HTMLElement>(wanted.tag)].find((node) =>
        node.className === wanted.cls && (node.textContent ?? "").slice(0, 80) === wanted.text
        && (node.getAttribute("aria-label") ?? "") === wanted.aria) ?? null;
    }
    if (target instanceof HTMLElement && target.isConnected) {
      if (snapshot.draftValue !== null && "value" in target) (target as HTMLInputElement).value = snapshot.draftValue;
      if (focus) {
        restoringFocus = true;
        try { target.focus({ preventScroll: true }); } finally { restoringFocus = false; }
      }
      if (snapshot.selectionStart !== null && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        try { target.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd ?? snapshot.selectionStart, snapshot.direction ?? undefined); } catch { /* non-text input */ }
      }
    }
  }

  // Record the visible Markdown block, not a coordinate that will be clamped by the loading placeholder.
  function readingAnchor() {
    const panel = elements.drawerPanel;
    const y = panel.scrollTop;
    if (!y || (state.readingExpanded && showDiff)) return;
    const position = () => { panel.scrollTop = y; };
    if (!state.readingExpanded) return position;
    const visibleBlocks = () => [...panel.querySelectorAll<HTMLElement>(".task-documents .markdown > *")]
      .filter(node => node.offsetHeight);
    const blocks = visibleBlocks();
    const top = panel.getBoundingClientRect().top;
    const block = blocks.find(node => node.getBoundingClientRect().bottom > top);
    if (!block) return position;
    const offset = block.getBoundingClientRect().top - top;
    if (offset >= panel.clientHeight) return position;
    // Repeated headings and paragraphs must not send the reader to the first occurrence.
    const text = block.textContent, tag = block.tagName;
    const matches = (node: HTMLElement) => node.tagName === tag && node.textContent === text;
    const occurrence = blocks.filter(matches).indexOf(block);
    return () => {
      const target = visibleBlocks().filter(matches)[occurrence];
      if (target) panel.scrollTop += target.getBoundingClientRect().top - panel.getBoundingClientRect().top - offset;
    };
  }

  function waitForBody(restore: () => void) {
    const panel = elements.drawerPanel, start = panel.scrollTop;
    const version = interaction, expanded = state.readingExpanded;
    return () => {
      if (version === interaction && panel.scrollTop === start && state.readingExpanded === expanded && !(expanded && showDiff)) restore();
    };
  }

  function detailClose(): HTMLButtonElement {
    const close = el("button", "icon-btn detail-close");
    close.type = "button";
    close.textContent = "×";
    close.title = state.selectedPlan ? "关闭详情面板" : "返回看板";
    close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => clearFocus());
    return close;
  }

  function focusTaskOwner(task: UiTask): void {
    const owner = findTaskOwner(task, state.snapshot?.nodes ?? []);
    if (owner) focusMember(owner.id);
    else showToast(task.owner === null ? "该任务暂无负责人。" : "找不到该负责人的成员节点。", "info");
  }

  function buildTaskDetail(task: UiTask) {
    const panel = elements.drawerPanel;
    panel.replaceChildren();
    const body = el("div", "drawer-body task-detail");
    const head = el("div", "detail-head");
    const avatarWrap = el("div", "detail-avatar");
    function updateAvatar(ownerNode?: UiNode): void {
      if (ownerNode) {
        const avatar = el("div", "avatar");
        renderAvatar(avatar, { label: ownerNode.label, state: ownerNode.state, asset: avatarFor(ownerNode)?.asset, accent: ownerNode.accent });
        avatarWrap.replaceChildren(avatar);
      } else {
        const fallbackAvatar = el("div", "avatar");
        const fallback = el("div", "avatar-fallback");
        fallback.textContent = task.id.slice(0, 2).toUpperCase();
        fallbackAvatar.append(fallback);
        avatarWrap.replaceChildren(fallbackAvatar);
      }
    }
    const idBlock = el("div", "detail-id");
    const name = el("div", "detail-name");
    const kind = el("div", "detail-kind");
    idBlock.append(name, kind);
    const toggle = readingToggle(Boolean(state.readingExpanded), () => actions.setReadingExpanded(!state.readingExpanded));
    toggle.dataset.focusKey = "task-reading-toggle";
    head.append(avatarWrap, idBlock, toggle, detailClose());
    body.append(head);
    const meta = el("div", "detail-meta");
    function updateHeader(task: UiTask): void {
      name.textContent = task.subject;
      kind.textContent = "任务 " + shortId(task.id) + " · " + TASK_STATUS_LABEL[task.status];
      meta.replaceChildren();
      meta.append(chip("状态 " + TASK_STATUS_LABEL[task.status]), chip("v" + task.revision), chip(task.ready ? "就绪" : "未就绪"));
      if (task.status_reason) meta.append(chip("原因 " + task.status_reason));
      const accepted = acceptanceLabel(task);
      if (accepted || task.accepted === false) meta.append(chip(accepted ?? "未验收"));
      if (task.review_verdict || task.review_status) meta.append(chip("审阅 · " + verdictLabel(task.review_verdict ?? task.review_status)));
      if (task.has_overlap) meta.append(chip("写域重叠"));
      if (task.has_scope_conflict) meta.append(chip("写入越界"));
    }
    body.append(meta);
    const tabs = el("div", "task-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "任务阅读");
    const docs = el("div", "task-documents");
    docs.id = "task-documents";
    body.append(tabs, docs);
    const contentSection = section("任务内容");
    contentSection.classList.add("task-full");
    const description = el("div", "task-description markdown");
    description.textContent = "正在读取任务说明…";
    contentSection.append(description);
    docs.append(contentSection);
    const ownerSection = section("负责人", "点击聚焦 owner");
    if (task.owner === null) {
      ownerSection.append(note("暂无负责人。"));
    } else {
      const ownerChip = el("button", "meta-chip");
      ownerChip.type = "button";
      ownerChip.textContent = task.owner;
      ownerChip.addEventListener("click", () => focusTaskOwner(task));
      ownerSection.append(ownerChip);
    }
    docs.append(ownerSection);
    const scopeTotal = task.write_scopes_total ?? task.write_scopes.length;
    const scopeSection = section("写域", scopeTotal > task.write_scopes.length
      ? "展示 " + task.write_scopes.length + " / 共 " + scopeTotal
      : String(task.write_scopes.length) + " 个");
    if (task.write_scopes.length > 0) {
      const chips = el("div", "task-chips");
      for (const scope of task.write_scopes) {
        const scopeChip = el("span", "meta-chip");
        scopeChip.textContent = scope;
        chips.append(scopeChip);
      }
      scopeSection.append(chips);
    } else {
      scopeSection.append(note("没有声明写域。"));
    }
    docs.append(scopeSection);
    const artifactSlot = el("div", "task-artifacts");
    docs.append(artifactSlot);
    function renderArtifacts(values: unknown[]): void {
      const unique = new Set<string>();
      for (const path of values) {
        if (typeof path !== "string" || !path || path !== path.trim() || /[\p{Cc}\u2028\u2029:]/u.test(path)) continue;
        if (path.split(/[\\/]/u).some(segment => !segment || segment === "." || segment === "..")) continue;
        unique.add(path);
      }
      if (!unique.size) return;
      const artifacts = section("关联产物", "点击复制路径");
      const paths = el("div", "task-chips");
      for (const path of unique) {
        const button = actionButton(path, async () => {
          try {
            await navigator.clipboard.writeText(path);
            showToast("已复制产物路径。", "ok");
          } catch {
            showToast("复制失败，请手动复制路径。", "error");
          }
        }, "meta-chip artifact-path");
        button.setAttribute("aria-label", "复制产物路径：" + path);
        paths.append(button);
      }
      artifacts.append(paths);
      artifactSlot.replaceChildren(artifacts);
    }
    let details: Record<string, unknown> | null = null;
    if (task.artifact_paths?.length) renderArtifacts(task.artifact_paths);
    const blockedTotal = task.blocked_by_total ?? task.blocked_by.length;
    const blockedSection = section("阻塞任务", blockedTotal > task.blocked_by.length
      ? "展示 " + task.blocked_by.length + " / 共 " + blockedTotal
      : undefined);
    if (task.blocked_by.length > 0) {
      const chips = el("div", "task-chips");
      for (const blockedId of task.blocked_by) {
        const blockedTask = findTask(blockedId);
        const chipEl = el("button", "task-chip");
        chipEl.type = "button";
        chipEl.dataset.status = blockedTask ? blockedTask.status : "pending";
        const idSpan = el("span", "chip-id");
        idSpan.textContent = shortId(blockedId);
        const subjectSpan = el("span", "chip-subject");
        subjectSpan.textContent = blockedTask ? blockedTask.subject : "任务 " + shortId(blockedId);
        chipEl.append(idSpan, subjectSpan);
        chipEl.addEventListener("click", () => {
          if (blockedTask) selectTask(blockedTask);
        });
        chips.append(chipEl);
      }
      blockedSection.append(chips);
    } else {
      blockedSection.append(note("没有被阻塞的任务。"));
    }
    docs.append(blockedSection);
    // P2-12 adjunct: byte-budgeted snapshots may omit part of a long list; only the
    // missing suffix is fetched on demand for the exact same task revision.
    appendTaskListPages(ctx, task, scopeSection, blockedSection, (next) => selectTask(next));
    const diffSection = section("变更 Diff", "按写域查看 git diff HEAD");
    diffSection.id = "drawer-diff-section";
    const diffBody = el("div", "task-diff-body");
    diffSection.append(diffBody);
    body.append(diffSection);
    const evidence = el("div", "task-evidence");
    docs.append(evidence);
    const docTab = actionButton("文档与审阅", () => selectTab(false), "btn task-tab");
    const diffTab = actionButton("变更 Diff", () => selectTab(true), "btn task-tab");
    tabs.append(docTab, diffTab);
    for (const [button, content] of [[docTab, docs], [diffTab, diffSection]] as const) {
      button.id = content.id + "-tab";
      button.setAttribute("role", "tab");
      button.setAttribute("aria-controls", content.id);
      button.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        selectTab(event.key === "End" || (event.key !== "Home" && button === docTab));
        (showDiff ? diffTab : docTab).focus();
      });
    }
    function selectTab(diff: boolean): void {
      showDiff = diff;
      if (!state.readingExpanded) actions.setReadingExpanded(true);
      else syncReading?.();
    }
    const expandDocs = () => {
      selectTab(false);
      docTab.focus();
    };
    // A Git result is mutable even without a task revision. Only this mount owns these successes.
    const diffCache = createDiffCache();
    let settleAnchor: (() => void) | undefined;
    const token = state.token;
    const scope = currentDiffScope();
    if (workspaceRevision !== task.revision) workspaceRevision = undefined;
    let usingWorkspace = workspaceRevision !== undefined;
    let overview: ReturnType<typeof createDiffView> | undefined;
    let reader: ReturnType<typeof createDiffView> | undefined;
    let summary: Record<string, unknown> | undefined;
    const current = (key: string, filePath?: string) => {
      const selected = findTask(state.selectedTaskId);
      return !disposed && !state.destroyed && state.drawerOpen && state.token === token && syncReading === sync
        && selected?.owner === task.owner
        && diffResultApplies(key, selected ? diffCacheKey(selected, usingWorkspace, currentDiffScope(), filePath) : null);
    };
    const fetchDiff = (filePath?: string) => {
      const key = diffCacheKey(task, usingWorkspace, scope, filePath);
      return diffCache.load(key, () => current(key, filePath), async () => {
        const result = await callServerTool("team_ui_task_diff", {
          view_token: token, task_id: task.id,
          ...(usingWorkspace ? { include_workspace_fallback: true } : {}),
          ...(filePath !== undefined ? { file_path: filePath } : {}),
        }, { timeout: 10_000 });
        const payload = payloadOf(result);
        if (result.isError || !payload || (filePath !== undefined && (payload.available === false || payload.partial === true))) {
          throw new Error("invalid diff response");
        }
        return payload;
      }, payload => {
        if (!diffResponseMatches(task, payload, filePath)) throw new Error("invalid diff response");
        if (filePath === undefined) return;
        if (!diffPatchMatchesFile(payload, filePath)) throw new Error("invalid diff response");
        if (summary && diffSourceMatches(summary, payload)) return;
        if (!diffBody.querySelector(".task-diff-reload")) {
          const warning = note("Diff 来源已变化，未显示此文件。请重新加载汇总后重试。");
          warning.setAttribute("role", "alert");
          warning.append(actionButton("重新加载汇总", () => {
            if (!current(key, filePath)) return;
            drawerSignature = ""; // explicit new source: discard both modes and the file cache
            renderDrawer(true);
          }, "btn task-diff-reload"));
          diffBody.append(warning);
        }
        throw new Error("diff source changed");
      });
    };
    function openFile(root: string, relPath: string): void {
      if (!root) return;
      const sep = root.includes("\\") ? "\\" : "/";
      const full = root.replace(/[\\/]+$/u, "") + sep + relPath.replace(/[\\/]/gu, sep);
      const slashPath = full.replace(/\\/gu, "/").replace(/^\//u, "");
      const encodedPath = slashPath.split("/").map((segment, index) =>
        index === 0 && /^[A-Za-z]:$/u.test(segment) ? segment : encodeURIComponent(segment)).join("/");
      const uri = "file:///" + encodedPath;
      if (state.sidecarBridge) state.sidecarBridge.openDeepLink(uri);
      else window.parent?.postMessage({ type: "open-uri", uri }, "*");
    }
    function mountDiff(): void {
      if (!summary) return;
      const compact = !state.readingExpanded;
      if (!compact && !showDiff) return;
      const root = readString(summary.worktree_path) || (summary.worktree === true ? "" : state.workspaceRoot);
      const canOpen = root.trim() !== "" && !root.includes("[redacted]");
      const existing = compact ? overview : reader;
      const view = existing ?? createDiffView(summary, {
        compact, requestKey: diffCacheKey(task, usingWorkspace, scope),
        isRequestCurrent: key => current(key),
        openFile: canOpen ? path => openFile(root, path) : undefined,
        loadFile: path => fetchDiff(path),
        onSelectFile: path => {
          selectTab(true);
          reader?.reveal(path);
        },
      });
      if (compact) overview = view;
      else reader = view;
      const inactive = compact ? reader : overview;
      if (inactive?.element.parentElement === diffBody) inactive.element.remove();
      if (view.element.parentElement !== diffBody) diffBody.append(view.element);
    }
    let recovery: HTMLElement | undefined;
    let retryDraft: { saved: DetailSnapshot; version: number } | undefined;
    let avatarStamp = "", recoveryStamp = "", evidenceStamp = "", headerStamp = "";
    function refreshMetadata(next: UiTask, force: boolean): void {
      const owner = findTaskOwner(next, state.snapshot?.nodes ?? []);
      const avatar = JSON.stringify([state.avatarRevision, owner?.id, owner?.label, owner?.state, owner?.avatar_key, owner?.accent]);
      if (avatarStamp !== avatar) {
        avatarStamp = avatar;
        updateAvatar(owner);
      }
      const capabilities = JSON.stringify([next.status, next.subject, owner?.id, owner?.kind, owner?.can_continue,
        owner?.continue_turn_increment ?? state.snapshot?.continue_turn_increment, state.snapshot?.runtime_connected, state.availableModelAliases,
        canSendHostMessage(app, state.sidecarBridge)]);
      if (recoveryStamp !== capabilities) {
        recoveryStamp = capabilities;
        const saved = recovery && captureDetailState(recovery);
        if (saved?.drafts.length) retryDraft = { saved, version: interaction };
        recovery?.remove();
        recovery = buildRecovery(next, owner, () => syncReading === sync);
        if (recovery) {
          body.append(recovery);
          if (retryDraft && recovery.querySelector(".retry-model-box")) {
            const resume = retryDraft.version === interaction && document.activeElement === document.body;
            restoreDetailState(retryDraft.saved, resume);
          } else if (saved) restoreDetailState(saved);
        }
      }
      const { subject, ready, has_overlap, has_scope_conflict, artifact_paths, ...evidenceFields } = next;
      const header = JSON.stringify([subject, ready, has_overlap, has_scope_conflict, next.status, next.status_reason,
        next.accepted, next.review_verdict, next.review_status]);
      if (force || headerStamp !== header) {
        headerStamp = header;
        updateHeader(next);
      }
      const stamp = JSON.stringify(evidenceFields);
      if (evidenceStamp !== stamp) {
        evidenceStamp = stamp;
        renderEvidence(evidence, next, taskEvidence(next, details), expandDocs);
      }
      if (!Array.isArray(details?.artifact_paths) && JSON.stringify(artifact_paths) !== JSON.stringify(task.artifact_paths)) {
        artifactSlot.replaceChildren();
        if (artifact_paths?.length) renderArtifacts(artifact_paths);
      }
      task = next;
    }
    function sync(next?: UiTask, force = false): void {
      if (next) refreshMetadata(next, force);
      const expanded = Boolean(state.readingExpanded);
      updateReadingToggle(toggle, expanded);
      body.classList.toggle("task-expanded", expanded);
      tabs.hidden = !expanded;
      for (const [button, content, selected] of [[docTab, docs, !showDiff], [diffTab, diffSection, showDiff]] as const) {
        button.setAttribute("aria-selected", String(selected));
        button.tabIndex = selected ? 0 : -1;
        content.hidden = expanded && !selected;
        if (expanded) {
          content.setAttribute("role", "tabpanel");
          content.setAttribute("aria-labelledby", button.id);
        } else {
          content.removeAttribute("role");
          content.removeAttribute("aria-labelledby");
        }
      }
      mountDiff();
    }
    syncReading = sync;
    disposeReading = () => {
      syncReading = disposeReading = undefined;
      mountedLists = undefined;
      settleAnchor = undefined;
      diffCache.clear();
      overview?.destroy();
      reader?.destroy();
    };
    const loadDiff = async () => {
      if (!token) return;
      const key = diffCacheKey(task, usingWorkspace, scope);
      let ready = false;
      diffBody.replaceChildren(note("正在读取 Git Diff…"));
      try {
        const payload = await fetchDiff();
        if (!payload || !current(key)) return;
        description.replaceChildren(renderMarkdown(readString(payload.description) || "暂无任务说明。"));
        ready = true;
        details = readRecord(payload.evidence);
        if (details) {
          renderEvidence(evidence, task, taskEvidence(task, details), expandDocs);
          if (Array.isArray(details.artifact_paths)) renderArtifacts(details.artifact_paths);
        }
        diffBody.replaceChildren();
        if (payload.skipped_unscoped === true) {
          diffBody.append(note(readString(payload.message) || "未声明 write_scopes，已跳过自动归因"));
          diffBody.append(actionButton("查看工作区全部未提交变更", () => {
            if (!current(key)) return;
            workspaceRevision = task.revision;
            usingWorkspace = true;
            void loadDiff();
          }));
          return;
        }
        const coverage = diffCoverageNote(payload);
        if (payload.available === false || payload.partial === true) {
          diffBody.append(note((readString(payload.message) || "无法完整读取 Git 差异。") + coverage),
            actionButton("重试", () => void loadDiff()));
          return;
        }
        if (payload.worktree === true) diffBody.append(note("来源：该成员的独立 Worktree"));
        if ((!Array.isArray(payload.files) || !payload.files.length) && !payload.patch && !payload.stat) {
          const message = readString(payload.message) + coverage;
          diffBody.append(note(message || (payload.worktree ? "Worktree 内暂无未提交变更。" : "写域内暂无未提交变更。")));
          return;
        }
        summary = payload;
        mountDiff();
      } catch {
        if (!current(key)) return;
        description.textContent = "暂时无法读取任务说明。";
        diffBody.replaceChildren(note("无法读取 Diff。"), actionButton("重试", () => void loadDiff()));
      } finally {
        if (ready && current(key)) settleAnchor?.();
        settleAnchor = undefined;
      }
    };
    void loadDiff();
    const worktree = el("div", "task-worktree");
    const manual = createManualWorktreeControls(ctx, task);
    if (manual) worktree.append(manual);
    body.append(worktree);
    panel.append(body);
    return (restore: () => void) => { settleAnchor = waitForBody(restore); };
  }

  function appendLeadHandoff(recovery: HTMLElement, label: string, text: string): void {
    const button = actionButton(label, () => void sendHostMessage(text), "btn btn-ghost");
    button.dataset.focusKey = "lead-handoff";
    button.disabled = !canSendHostMessage(app, state.sidecarBridge);
    if (button.disabled) recovery.append(note(HOST_MESSAGE_UNAVAILABLE));
    recovery.append(button);
  }

  function buildRecovery(task: UiTask, ownerNode: UiNode | undefined, mounted: () => boolean): HTMLElement | undefined {
    if (task.status === "blocked" || task.status === "interrupted" || task.status === "in_progress") {
      const recoverySection = section(RETRY_SECTION_TITLE);
      const externalOwned = isExternalOwnerNode(ownerNode ?? undefined, task.owner);
      const runtimeConnected = state.snapshot?.runtime_connected !== false;
      // The member's own grant wins over the snapshot-wide policy, and only
      // can_continue — never a mere blocked state — unlocks the continue button.
      const continueIncrement = ownerNode?.continue_turn_increment ?? state.snapshot?.continue_turn_increment ?? 30;
      if (externalOwned) {
        if (runtimeConnected && ownerNode?.can_continue) {
          const continueBtn = actionButton(`恢复续跑（+${continueIncrement} 轮）`, () => void continueBlockedNode(ownerNode, continueIncrement), "btn btn-gold");
          // Holding a key can repeat on the replacement button after focus is restored.
          continueBtn.addEventListener("keydown", event => {
            if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
          });
          continueBtn.dataset.focusKey = "continue";
          recoverySection.append(continueBtn);
        }
        if (!runtimeConnected) {
          recoverySection.append(note(retryUnavailableNote()));
          appendLeadHandoff(recoverySection, "请 Lead 换模型重试", "请为任务 " + task.id + "（" + task.subject + "）换模型重试。");
        } else if (state.availableModelAliases.length > 0) {
          const retryWrap = el("div", "retry-model-box");
          const switchNotice = note(retrySwitchNotice(state.availableModelAliases[0]!.alias));
          switchNotice.classList.add("retry-model-notice");
          const sel = el("select", "member-model-select") as HTMLSelectElement;
          sel.setAttribute("aria-label", "选择重试模型");
          sel.dataset.draftKey = "retry:model";
          for (const item of state.availableModelAliases) {
            const opt = document.createElement("option");
            opt.value = item.alias;
            opt.textContent = item.alias;
            sel.append(opt);
          }
          sel.addEventListener("change", () => { switchNotice.textContent = retrySwitchNotice(sel.value); });
          const contextSel = el("select", "member-model-select") as HTMLSelectElement;
          contextSel.setAttribute("aria-label", "上下文继承模式");
          contextSel.dataset.draftKey = "retry:context";
          for (const [val, label] of [["fresh", "Fresh（新上下文）"], ["fork", "Fork（继承摘要）"]] as const) {
            const opt = document.createElement("option");
            opt.value = val;
            opt.textContent = label;
            contextSel.append(opt);
          }
          const hintInput = el("input", "settings-input") as HTMLInputElement;
          hintInput.type = "text";
          hintInput.placeholder = "可选：1 句纠偏提示…";
          hintInput.dataset.draftKey = "retry:hint";
          const retryBtn = actionButton(retryButtonLabel(), async () => {
            const token = state.token;
            if (!token || !sel.value) return;
            // A retry is a compare-and-swap: only hand off the task this drawer really
            // shows, and never touch another board when the reply lands late.
            const request = { token, boardId: state.boardId, taskId: task.id };
            const { sessionGeneration, selectionVersion } = state;
            const applies = () => mounted() && !state.destroyed && state.drawerOpen && state.sessionGeneration === sessionGeneration
              && state.selectionVersion === selectionVersion && retryReplyApplies(request, {
                token: state.token, boardId: state.boardId, selectedTaskId: state.selectedTaskId,
              });
            const modelAlias = sel.value;
            retryBtn.disabled = true;
            try {
              const res = await callServerTool("team_ui_task_reassign_retry", {
                view_token: token,
                ...retryRequestArgs(task, {
                  modelAlias,
                  contextMode: contextSel.value === "fork" ? "fork" : "fresh",
                  hint: hintInput.value,
                }),
              });
              if (!applies()) return;
              const payload = payloadOf(res);
              if (res.isError) {
                const msg = readString(readRecord(payload?.error)?.message);
                const text = retryRejectedMessage(msg);
                showToast(text, "error");
                switchNotice.textContent = text;
              } else {
                const newMember = readString(payload?.member_id) || readString(payload?.new_member_id);
                const stopped = typeof payload?.previous_owner_stopped === "boolean" ? payload.previous_owner_stopped : undefined;
                showToast(retryAcceptedMessage(modelAlias, task.id, newMember, stopped), "ok");
                closeDrawer(false);
                void runPoll();
              }
            } catch {
              if (applies()) showToast(retryRejectedMessage(null), "error");
            } finally {
              retryBtn.disabled = false;
            }
          }, "btn btn-gold");
          retryBtn.dataset.focusKey = "retry";
          const selects = el("div", "retry-model-selects");
          selects.append(sel, contextSel);
          retryWrap.append(switchNotice, selects, hintInput, retryBtn);
          recoverySection.append(retryWrap);
        } else {
          recoverySection.append(note(retryUnavailableNote()));
        }
      } else if (task.owner !== null) {
        recoverySection.append(note("原生任务由 Antigravity 宿主调度，不支持换模型重试，请发给 Lead 处理。"));
        appendLeadHandoff(recoverySection, "发给 Lead 处理", "请处理任务 " + task.id + "（" + task.subject + "）。");
      }
      if (recoverySection.childElementCount > 1) return recoverySection;
    }
    return undefined;
  }

  function loadPlanText(plan: NonNullable<UiSnapshot["plan"]>, intro: HTMLElement, rows: HTMLElement[], remaining?: HTMLElement): void {
    const token = state.token;
    if (!token || plan.status !== "draft" || !plan.task_count || !rows.length) return;
    const signature = planSignature(plan);
    const current = () => !disposed && !state.destroyed && state.selectedPlan && state.drawerOpen && state.token === token
      && signature === planSignature(state.snapshot?.plan) && elements.drawerPanel.contains(intro);
    const status = note("");
    const more = (offset: number) => {
      if (offset >= plan.task_count) return status.remove();
      if (offset < rows.length) {
        status.replaceChildren(actionButton("继续读取计划说明", () => void load(offset)));
      } else if (remaining) {
        status.remove();
        status.replaceChildren(actionButton(`读取剩余说明（从第 ${offset + 1} 项开始）`, () => void load(offset)));
        remaining.append(status);
      } else status.remove();
    };
    intro.append(status);
    const load = async (offset: number) => {
      if (!current()) return;
      status.replaceChildren(note("正在读取计划说明…"));
      try {
        const result = await callServerTool("team_ui_get_snapshot", {
          view_token: token, plan_detail: { revision: plan.revision, offset },
        }, { timeout: 10_000 });
        if (!current()) return;
        const payload = payloadOf(result);
        if (result.isError || !payload || payload.revision !== plan.revision || payload.offset !== offset
          || payload.total !== plan.task_count || !Array.isArray(payload.draft_tasks)
          || payload.draft_tasks.length > 32 || offset + payload.draft_tasks.length > plan.task_count || !payload.draft_tasks.length
          || payload.draft_tasks.some(item => typeof readRecord(item)?.description !== "string")) throw new Error("invalid plan page");
        if (offset === 0 && !plan.description && readString(payload.description)) {
          intro.append(markdownBlock(readString(payload.description), "plan-description"));
        }
        for (const [index, entry] of payload.draft_tasks.entries()) {
          const text = readString(readRecord(entry)?.description);
          const position = offset + index;
          if (position < rows.length) {
            if (text.trim()) rows[position]!.replaceChildren(markdownBlock(text, "plan-task-description"));
          } else if (remaining) {
            // Detail pages contain descriptions only, and a byte-limited page can cross the preview boundary.
            const item = section(`第 ${position + 1} 项说明`);
            item.append(text.trim() ? markdownBlock(text, "plan-task-description") : note("暂无说明。"));
            remaining.append(item);
          }
        }
        more(offset + payload.draft_tasks.length);
      } catch {
        if (current()) status.replaceChildren(note("暂时无法读取计划说明。"), actionButton("重试", () => void load(offset)));
      }
    };
    // Older snapshots can supply the descriptions inline. Do not page known blanks.
    const inline = plan.draft_tasks?.every(task => task.description !== undefined);
    if (inline && (plan.description !== undefined || plan.draft_tasks?.every(task => !task.description?.trim()))) {
      more(rows.length);
    } else void load(0);
  }

  function buildPlanDetail(plan: NonNullable<UiSnapshot["plan"]>): void {
    const body = el("div", "drawer-body plan-detail");
    const header = el("div", "detail-head");
    const id = el("div", "detail-id");
    const title = el("h2", "detail-name");
    title.textContent = plan.status === "draft" ? "待审批计划" : PLAN_STATUS_LABEL[plan.status];
    const summary = el("div", "detail-kind");
    summary.textContent = "v" + plan.revision + " · " + plan.task_count + " 项任务";
    id.append(title, summary);
    header.append(id, detailClose());
    const intro = el("div", "plan-intro");
    if (plan.status === "draft" && plan.description) intro.append(markdownBlock(plan.description, "plan-description"));
    const rows: HTMLElement[] = [];
    body.append(header, intro);
    if (plan.draft_tasks?.length) {
      const tasks = el("ul", "plan-draft-tasks");
      for (const task of plan.draft_tasks) {
        const row = el("li", "detail-section");
        const subject = el("div", "detail-name");
        subject.textContent = task.key ? task.key + " · " + task.subject : task.subject;
        row.append(subject);
        const description = el("div", "plan-task-text");
        if (task.description) description.append(markdownBlock(task.description, "plan-task-description"));
        rows.push(description);
        row.append(description);
        if (task.blocked_by?.length) {
          const deps = el("div", "task-chips");
          deps.append(chip("依赖：" + task.blocked_by.join(", ")));
          row.append(deps);
        }
        if (task.write_scopes?.length) {
          const scopes = el("div", "task-chips");
          for (const scope of task.write_scopes) scopes.append(chip(scope));
          row.append(scopes);
        }
        if (task.verify_cmd) {
          row.append(note("验证：" + task.verify_cmd));
        }
        if (task.review_model || task.max_review_rounds !== undefined) {
          const reviewParts: string[] = [];
          if (task.review_model) reviewParts.push("模型 " + task.review_model);
          if (task.max_review_rounds !== undefined) {
            reviewParts.push(task.max_review_rounds === 0 ? "自动审阅 0 轮" : "最多 " + task.max_review_rounds + " 轮");
          }
          row.append(note("审阅：" + reviewParts.join(" · ")));
        }
        tasks.append(row);
      }
      body.append(tasks);
    }
    // Only the server-capped draft has an ordered suffix without preview rows.
    const remaining = plan.status === "draft" && plan.draft_truncated && rows.length === 256 && plan.task_count > rows.length
      ? el("div", "plan-remaining") : undefined;
    if (remaining) body.append(remaining);
    if (plan.status === "draft") {
      const tasks = plan.draft_tasks ?? [];
      if (plan.draft_truncated === true || tasks.length < plan.task_count || tasks.some((task) => task.write_scopes === undefined)) {
        body.append(note("预览已省略部分内容，请在 Lead 对话中查看完整草稿。"));
      }
      body.append(note("请返回 Lead 对话确认审批；批准计划仅创建待领取任务，不会自动开始执行。"));
    }
    elements.drawerPanel.replaceChildren(body);
    loadPlanText(plan, intro, rows, remaining);
  }

  function syncTaskWorktree(): void {
    const section = elements.drawerPanel.querySelector<HTMLElement>(".task-worktree");
    const task = findTask(state.selectedTaskId);
    if (!section || !task) return;
    section.querySelector(".worktree-actions")?.remove();
    const manual = createManualWorktreeControls(ctx, task);
    if (manual) section.append(manual);
  }

  function renderDrawer(force = false): void {
    if (disposed || state.destroyed) return;
    if (state.surface === "member") return;
    let task = findTask(state.selectedTaskId);
    const plan = state.selectedPlan ? state.snapshot?.plan : undefined;
    const open = state.surface === "main" && state.drawerOpen && (task !== null || plan !== undefined);
    if (!open) state.readingExpanded = false;
    const shared = open && Boolean(task);
    const previous = drawerKey;
    drawerKey = !open ? "" : task ? detailSignature("task", task.id, [...binding(), task.owner])
      : detailSignature("plan", plan?.revision, binding());
    if (previous !== drawerKey) {
      showDiff = false;
      workspaceRevision = undefined;
    }
    elements.planPill.setAttribute("aria-expanded", String(open && plan !== undefined));
    elements.drawer.classList.toggle("morph-shell", shared);
    elements.drawerPanel.classList.toggle("morph-inner", shared);
    elements.drawer.hidden = !open;
    elements.drawer.classList.toggle("is-open", open);
    if (previous !== drawerKey) state.liquidGlass?.morphDrawer(elements.drawer, open && !shared && !instantMotion());
    if (!shared || previous === drawerKey) alignSidebar(ctx, elements.drawer, open);
    if (!open) {
      disposeReading?.();
      elements.drawerPanel.replaceChildren();
      drawerSignature = "";
      return;
    }
    // Snapshot pressure can shorten a list without changing its binding or revision.
    // Keep the mounted prefix and its revision-bound pager, including pages already read.
    const lists = mountedLists;
    if (task && lists && previous === drawerKey && task.revision === lists.revision) {
      const next = task;
      const sameList = (field: "write_scopes" | "blocked_by") => {
        const total = `${field}_total` as const;
        const a = lists[field], b = next[field];
        return (lists[total] ?? a.length) === (next[total] ?? b.length)
          && a.every((item, i) => i >= b.length || item === b[i]);
      };
      if (sameList("write_scopes") && sameList("blocked_by")) task = { ...task, ...lists };
    }
    // Forced chrome refreshes (including polling errors) are not new reading sessions.
    const signature = task ? detailSignature(drawerKey, task.revision, [task.write_scopes, task.write_scopes_total,
      task.blocked_by, task.blocked_by_total]) : planSignature(plan);
    if (detailNeedsRender(previous, drawerKey, drawerSignature, signature)) {
      const sameTask = task && previous === drawerKey;
      const snapshot = sameTask ? captureDetailState() : null;
      const anchor = sameTask && readingAnchor();
      disposeReading?.();
      if (drawerSignature) showDiff = false;
      drawerSignature = signature;
      elements.drawerPanel.scrollTop = elements.drawerPanel.scrollLeft = 0;
      if (task) {
        const { revision, write_scopes, write_scopes_total, blocked_by, blocked_by_total } = task;
        mountedLists = { revision, write_scopes, write_scopes_total, blocked_by, blocked_by_total };
        const onReady = buildTaskDetail(task);
        syncReading?.(task);
        if (snapshot) restoreDetailState(snapshot);
        if (anchor && state.token) onReady(anchor);
      } else if (plan) buildPlanDetail(plan);
    } else if (task) syncReading?.(task, force);
    if (previous !== drawerKey) {
      if (task) {
        const source = [...elements.board.querySelectorAll<HTMLElement>(".task-card")]
          .find(row => row.dataset.taskId === task.id) ?? null;
        // P2-17: the return-focus target follows the newest source card.
        rememberFocus(source?.querySelector<HTMLElement>(".task-main") ?? source);
        openSharedTransition(ctx, elements.drawer, elements.drawerPanel, source);
      }
      elements.drawerPanel.querySelector<HTMLElement>(".detail-head .detail-close")?.focus({ preventScroll: true });
    }
  }

  function openDrawer(mode: DrawerMode, id = ""): void {
    if (mode === "node") {
      if (!findNode(id)) return;
      if (state.surface === "member" && state.selectedNodeId === id) return;
      const expanded = state.readingExpanded;
      if (state.surface === "member") setSurface("main", true);
      if (!state.drawerOpen) rememberFocus(document.activeElement);
      if (state.drawerOpen) {
        resetSharedTransition();
        state.drawerOpen = false;
        renderDrawer();
      }
      state.selectedNodeId = id;
      state.focusedMemberId = null;
      state.focusTaskId = null;
      state.selectedTaskId = null;
      state.selectedPlan = false;
      state.drawerOpen = false;
      state.memberTab = "overview";
      state.selectionVersion += 1;
      resetKillArm();
      state.readingExpanded = expanded;
      setSurface("member");
      void ensureModelAliases();
      return;
    }
    if (mode === "task" && !findTask(id)) return;
    if (mode === "plan" && state.snapshot?.plan?.status !== "draft") return;
    const expanded = state.readingExpanded;
    if (mode === "plan") resetSharedTransition();
    if (state.surface === "member") setSurface("main", true);
    if (elements.drawer.classList.contains("is-closing")) drawerKey = "";
    if (!state.drawerOpen) rememberFocus(document.activeElement);
    state.drawerOpen = true;
    state.selectedNodeId = null;
    state.selectedTaskId = mode === "task" ? id : null;
    state.selectedPlan = mode === "plan";
    state.focusedMemberId = null;
    state.focusTaskId = state.selectedTaskId;
    state.selectionVersion += 1;
    resetKillArm();
    void ensureModelAliases();
    state.readingExpanded = mode === "task" && expanded;
    renderDrawer(true);
    renderBoard();
    renderTopology();
  }

  function closeDrawer(returnFocus = true): void {
    if (returnFocus && state.drawerOpen && state.selectedTaskId) {
      closeSharedTransition(() => finishClose(true), undock);
    } else finishClose(returnFocus);
  }

  function undock(): void {
    elements.app.classList.remove("has-drawer");
    actions.resizeBoard();
  }

  function finishClose(returnFocus: boolean): void {
    if (state.selectedTaskId) resetSharedTransition();
    const wasOpen = state.drawerOpen;
    state.readingExpanded = false;
    state.drawerOpen = false;
    state.selectedNodeId = state.selectedTaskId = null;
    state.selectedPlan = false;
    state.selectionVersion += 1;
    drawerSignature = "";
    resetKillArm();
    renderDrawer(true);
    renderBoard();
    renderTopology();
    if (wasOpen && returnFocus) restoreFocus();
    else lastFocus = null;
  }

  function clearFocus(returnFocus = true): void {
    if (!state.drawerOpen && state.focusedMemberId === null && state.focusTaskId === null) return;
    state.focusedMemberId = state.focusTaskId = null;
    closeDrawer(returnFocus);
  }

  function focusMemberInBoard(id: string): void {
    if (!findNode(id)) return;
    if (state.surface === "member") setSurface("main", true);
    state.focusedMemberId = id;
    state.focusTaskId = null;
    closeDrawer();
    revealNode(id);
  }

  function selectNode(id: string): void {
    const isCompact = elements.topologyPanel.dataset.compact === "true";
    if (state.viewMode === "tasks" || isCompact) {
      if (state.focusedMemberId === id) clearFocus(false);
      else focusMemberInBoard(id);
      return;
    }
    if (state.drawerOpen && state.selectedNodeId === id) clearFocus();
    else openDrawer("node", id);
  }

  function openTaskDiff(task: UiTask): void {
    openDrawer("task", task.id);
    if (!syncReading || state.selectedTaskId !== task.id) return;
    showDiff = true;
    syncReading();
    const mount = syncReading;
    window.requestAnimationFrame(() => {
      if (mount === syncReading && showDiff) elements.drawerPanel.querySelector("#drawer-diff-section")?.scrollIntoView({ behavior: "instant", block: "start" });
    });
  }

  function selectTask(task: UiTask): void {
    if (state.drawerOpen && state.selectedTaskId === task.id) clearFocus();
    else openDrawer("task", task.id);
  }

  function focusMember(id: string): void {
    if (!findNode(id)) return;
    revealNode(id);
    openDrawer("node", id);
  }

  function focusTask(id: string): void {
    if (!findTask(id)) return;
    if (!elements.boardPanel.hidden) revealTask(id);
    openDrawer("task", id);
  }

  function onScrim(): void {
    if (state.surface === "member") setSurface("main");
    else clearFocus();
  }
  function onMainClick(event: MouseEvent): void {
    const target = event.target;
    if (target instanceof Element && !target.closest("button, .task-row, #splitter")) {
      if (state.surface === "member") setSurface("main");
      else clearFocus(false);
    }
  }
  elements.scrim.addEventListener("click", onScrim);
  elements.viewMain.addEventListener("click", onMainClick);

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    disposeReading?.();
    for (const type of inputEvents) elements.drawerPanel.removeEventListener?.(type, takeOver);
    elements.scrim.removeEventListener?.("click", onScrim);
    elements.viewMain.removeEventListener?.("click", onMainClick);
    elements.drawerPanel.replaceChildren();
    lastFocus = null;
  }

  return {
    renderDrawer, openDrawer, closeDrawer, clearFocus, focusMemberInBoard, selectNode, openTaskDiff,
    selectTask, focusTask, focusMember, restoreFocus, undock, syncTaskWorktree, dispose,
  };
}

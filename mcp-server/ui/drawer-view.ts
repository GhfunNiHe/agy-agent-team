import { formatNumber, t, tCompact } from "./i18n/index.js";
import { type ArtifactPathCopyMode, type ViewContext } from "./view-context.js";
import { backendMessage, canSendHostMessage, hostMessageUnavailable, resolveBackendText } from "./host-transport.js";
import type { UiNode, UiPlanDetailPage, UiPlanDetailTask, UiSnapshot, UiTask } from "../src/ui/contract.js";
import { renderAvatar } from "./avatar-view.js";
import { alignSidebar, openSharedTransition, closeSharedTransition, resetSharedTransition, instantMotion } from "./shared-transition.js";
import { createManualWorktreeControls } from "./worktree-controls.js";
import { createDiffCache, detailNeedsRender, detailSignature, diffCacheKey, diffResponseMatches, diffResultApplies, diffSourceMatches } from "./detail-refresh.js";
import { acceptanceLabel, authorOutput, planDecisionSourceLabel, reviewEligibilityHint, reviewEligibilityLabel, reviewEligibilityOf, reviewHistorySourceOf, reviewRows, reviewSourceLabel, verdictLabel, verdictView, verifyEvidence, verifyStatus, type ReviewEvidenceTask } from "./review-sections.js";
import { renderMarkdown } from "./markdown.js";
import { readerSection, readingToggle, refreshReaderCopy, setReaderCopy, updateReadingToggle } from "./reading-mode.js";
import { createDiffView, diffCoverageNote, diffPatchMatchesFile } from "./diff-view.js";
import { retrySectionTitle, retryAcceptedMessage, retryButtonLabel, retryRejectedMessage, retryReplyApplies, retryRequestArgs, retrySwitchNotice, retryUnavailableNote } from "./retry-copy.js";
import { appendTaskListPages } from "./task-lists.js";
import { findTaskOwner, isExternalOwnerNode } from "./board-view.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { actionButton, chip, copyText, el, note, section, shortId, TASK_STATUS_LABEL, PLAN_STATUS_LABEL } from "./view-utils.js";


type DrawerMode = "node" | "task" | "plan";
type PlanDecisionLock = { key: string; phase: "pending" | "recheck" | "decided" };

/** Joins a validated project-relative artifact path using the workspace root's separator. */
export function formatArtifactCopyPath(relativePath: string, workspaceRoot: string | undefined, mode: ArtifactPathCopyMode): { text: string; isAbsolute: boolean } {
  if (mode !== "absolute" || !workspaceRoot?.trim()) return { text: relativePath, isAbsolute: false };
  const text = /^[A-Za-z]:[\\/]|^\\\\/.test(workspaceRoot)
    ? workspaceRoot.replaceAll("/", "\\").replace(/\\+$/, "") + "\\" + relativePath.replaceAll("/", "\\")
    : workspaceRoot.replace(/\/+$/, "") + "/" + relativePath.replaceAll("\\", "/");
  return { text, isAbsolute: true };
}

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
    const prior = task.review_history ?? [];
    result.review_history = evidence.review_history.flatMap((item, index) => {
      const row = readRecord(item);
      if (!row) return [];
      const round = typeof row.round === "number" ? row.round : index + 1;
      // Diff evidence is a second wire path: keep its stamped channel and fall
      // back to the normalized snapshot row for an older server that omits it.
      const source = row.source === undefined
        ? reviewHistorySourceOf(prior.find(entry => entry.round === round)?.source)
        : reviewHistorySourceOf(row.source);
      return [{
        round,
        status: readString(row.status), verdict: readString(row.verdict), source,
        model: readString(row.model), text: readString(row.text),
      }];
    });
  }
  return result;
}

interface ManualReviewController {
  state: { output: string; busy: boolean; submitted: boolean; message: string; tone: "" | "ok" | "error" };
  onChange(value: string): void;
  onSubmit(verdict: "approved" | "changes_requested"): void;
}

function renderEvidence(target: HTMLElement, task: UiTask, evidence: ReviewEvidenceTask, expand: () => void,
  manual?: ManualReviewController): void {
  target.replaceChildren();
  const author = authorOutput(evidence);
  if (author) {
    const output = section(author.title);
    if (author.caveat) output.append(note(author.caveat));
    output.append(markdownBlock(author.text, "task-output task-preview", true),
      setReaderCopy(actionButton("", expand, "btn btn-ghost task-read-all task-compact"), null, () => tCompact("drawer.renderEvidence.openFullContent")),
      markdownBlock(author.text, "task-output task-full"));
    target.append(output);
  }
  const verdict = verdictView(evidence);
  const rounds = reviewRows(evidence);
  const eligibility = reviewEligibilityOf(task.review_eligibility);
  const sourceLabel = reviewSourceLabel(task.review_source);
  if (verdict || rounds.length > 0 || task.review_status !== undefined || eligibility !== undefined) {
    const review = readerSection(() => t("drawer.renderEvidence.gateTitle"));
    if (task.accepted === false && task.status_reason === "review_pending" && eligibility === undefined) {
      review.append(setReaderCopy(note(""), null, () => t("drawer.renderEvidence.note")));
    }
    const history = el("div", "task-history task-full");
    if (verdict) {
      review.append(chip(verdict.badge));
      const first = verdict.text.trim().split(/\r?\n[ \t]*\r?\n/u, 1)[0] ?? "";
      review.append(markdownBlock(first, "task-verdict task-preview", true));
      history.append(note(verdict.title));
      if (verdict.meta) history.append(note(verdict.meta));
      history.append(markdownBlock(verdict.text, "task-verdict"));
      if (verdict.legacy) review.append(setReaderCopy(note(""), null, () => t("drawer.renderEvidence.note2")));
    }
    for (const row of rounds) {
      history.append(note(row.title + (row.detail ? " · " + row.detail : "")));
      if (row.text) history.append(markdownBlock(row.text, "task-round-verdict"));
    }
    review.append(history);
    if (sourceLabel) review.append(chip(sourceLabel));
    if (eligibility === "manual_required") review.append(chip(reviewEligibilityLabel(eligibility)));
    if (eligibility === "active" || eligibility === "unknown") {
      const hint = note(reviewEligibilityHint(eligibility));
      hint.classList.add("review-readonly-hint");
      hint.setAttribute("role", "status");
      review.append(hint);
    } else if (eligibility === "manual_required" && manual) {
      const box = el("div", "manual-review task-full");
      box.append(note(reviewEligibilityHint(eligibility)));
      const output = el("textarea", "settings-input manual-review-output") as HTMLTextAreaElement;
      output.rows = 3;
      output.maxLength = 16384;
      setReaderCopy(output, "placeholder", () => t("drawer.renderEvidence.outputPlaceholder"));
      setReaderCopy(output, "aria-label", () => t("drawer.renderEvidence.setAttribute"));
      output.value = manual.state.output;
      output.dataset.draftKey = "manual-review:output";
      output.addEventListener("input", () => manual.onChange(output.value));
      const approve = setReaderCopy(actionButton("", () => { manual.onChange(output.value); manual.onSubmit("approved"); }, "btn btn-gold manual-review-approve"), null, () => t("drawer.renderEvidence.approve"));
      const reject = setReaderCopy(actionButton("", () => { manual.onChange(output.value); manual.onSubmit("changes_requested"); }, "btn manual-review-reject"), null, () => t("drawer.renderEvidence.reject"));
      approve.disabled = reject.disabled = manual.state.busy || manual.state.submitted;
      const buttons = el("div", "manual-review-actions");
      buttons.append(approve, reject);
      box.append(output, buttons);
      if (manual.state.message) {
        const message = note(manual.state.message);
        message.classList.add("manual-review-status");
        message.setAttribute("role", manual.state.tone === "error" ? "alert" : "status");
        box.append(message);
      }
      review.append(box);
    } else if (eligibility === "manual_required") {
      const hint = note(reviewEligibilityHint(eligibility));
      hint.classList.add("review-readonly-hint");
      hint.setAttribute("role", "status");
      review.append(hint);
    }
    target.append(review);
  }
  const verify = verifyEvidence(evidence);
  if (verify) {
    const status = setReaderCopy(note(""), null, () => t("drawer.renderEvidence.verificationStatus", { status: verifyStatus(evidence) }));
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
  // Scope a decision to the bound draft, not its replaceable DOM or preview.
  let planDecisionLock: PlanDecisionLock | undefined;
  let refreshTaskLocale: (() => void) | undefined;
  let refreshPlanControls: ((key: string) => void) | undefined;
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
          if (notice) setReaderCopy(notice, null, () => node.value ? retrySwitchNotice(node.value) : t("drawer.restoreDetailState.noticeTextContent"));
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
    setReaderCopy(close, "title", () => state.selectedPlan ? t("drawer.detailClose.closeTitle") : t("drawer.detailClose.closeTitle2"));
    close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => clearFocus());
    return close;
  }

  function focusTaskOwner(task: UiTask): void {
    const owner = findTaskOwner(task, state.snapshot?.nodes ?? []);
    if (owner) focusMember(owner.id);
    else showToast(task.owner === null ? t("drawer.focusTaskOwner.showToast") : t("drawer.focusTaskOwner.showToast2"), "info");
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
      setReaderCopy(kind, null, () => t("drawer.updateHeader.taskStatusSubtitle", { taskId: shortId(task.id), status: TASK_STATUS_LABEL[task.status] }));
      meta.replaceChildren();
      meta.append(setReaderCopy(chip(""), null, () => t("drawer.updateHeader.chip", { status: TASK_STATUS_LABEL[task.status] })), chip("v" + task.revision), setReaderCopy(chip(""), null, () => task.ready ? t("drawer.updateHeader.chip2") : t("drawer.updateHeader.chip3")));
      if (task.status_reason) meta.append(setReaderCopy(chip(""), null, () => t("drawer.updateHeader.chip4", { statusReason: resolveBackendText((task as UiTask & { status_reason_i18n?: unknown }).status_reason_i18n, task.status_reason ?? "") })));
      const accepted = acceptanceLabel(task);
      if (accepted || task.accepted === false) meta.append(setReaderCopy(chip(""), null, () => accepted ?? t("drawer.updateHeader.chip5")));
      if (task.review_verdict || task.review_status) meta.append(setReaderCopy(chip(""), null, () => t("drawer.updateHeader.chip6", { verdict: verdictLabel(task.review_verdict ?? task.review_status) })));
      if (task.has_overlap) meta.append(setReaderCopy(chip(""), null, () => t("board.scope.overlap")));
      if (task.has_scope_conflict) meta.append(setReaderCopy(chip(""), null, () => t("board.scope.outside")));
    }
    body.append(meta);
    const tabs = el("div", "task-tabs");
    tabs.setAttribute("role", "tablist");
    setReaderCopy(tabs, "aria-label", () => t("drawer.buildTaskDetail.readingTabsLabel"));
    const docs = el("div", "task-documents");
    docs.id = "task-documents";
    body.append(tabs, docs);
    const contentSection = readerSection(() => t("drawer.buildTaskDetail.contentSection"));
    contentSection.classList.add("task-full");
    const description = el("div", "task-description markdown");
    setReaderCopy(description, null, () => t("drawer.buildTaskDetail.descriptionTextContent"));
    contentSection.append(description);
    docs.append(contentSection);
    const ownerSection = readerSection(() => t("drawer.buildTaskDetail.ownerSection"), () => t("drawer.buildTaskDetail.ownerSection2"));
    if (task.owner === null) {
      ownerSection.append(setReaderCopy(note(""), null, () => t("drawer.buildTaskDetail.note")));
    } else {
      const ownerChip = el("button", "meta-chip");
      ownerChip.type = "button";
      ownerChip.textContent = task.owner;
      ownerChip.addEventListener("click", () => focusTaskOwner(task));
      ownerSection.append(ownerChip);
    }
    docs.append(ownerSection);
    const scopeTotal = task.write_scopes_total ?? task.write_scopes.length;
    const scopeSection = readerSection(() => t("drawer.buildTaskDetail.scopeSection"), () => scopeTotal > task.write_scopes.length
      ? t("board.list.showing", { shown: task.write_scopes.length, total: scopeTotal })
      : t("drawer.buildTaskDetail.scopeSection2", { count: String(task.write_scopes.length) }));
    if (task.write_scopes.length > 0) {
      const chips = el("div", "task-chips");
      for (const scope of task.write_scopes) {
        const scopeChip = el("span", "meta-chip");
        scopeChip.textContent = scope;
        chips.append(scopeChip);
      }
      scopeSection.append(chips);
    } else {
      scopeSection.append(setReaderCopy(note(""), null, () => t("drawer.buildTaskDetail.note2")));
    }
    docs.append(scopeSection);
    const artifactSlot = el("div", "task-artifacts");
    docs.append(artifactSlot);
    let artifactStamp = JSON.stringify(task.artifact_paths);
    function renderArtifacts(values: unknown[], clearEmpty = false): void {
      const unique = new Set<string>();
      for (const path of values) {
        if (typeof path !== "string" || !path || path !== path.trim() || /[\p{Cc}\u2028\u2029:]/u.test(path)) continue;
        if (path.split(/[\\/]/u).some(segment => !segment || segment === "." || segment === "..")) continue;
        unique.add(path);
      }
      if (!unique.size) {
        if (clearEmpty && artifactSlot.childElementCount) artifactSlot.replaceChildren();
        return;
      }
      const artifacts = readerSection(() => t("drawer.renderArtifacts.artifacts"), () => t("drawer.renderArtifacts.artifacts2"));
      const paths = el("div", "task-chips");
      for (const path of unique) {
        const button = el("button", "meta-chip artifact-path");
        button.type = "button";
        button.textContent = path;
        button.addEventListener("click", async (event) => {
          const mode = state.artifactPathCopyMode;
          const alternate = mode === "absolute" ? "relative" : "absolute";
          const { text, isAbsolute } = formatArtifactCopyPath(path, state.workspaceRoot, event.shiftKey ? alternate : mode);
          if (await copyText(text)) {
            showToast(t(isAbsolute ? "drawer.renderArtifacts.copiedAbsolute" : "drawer.renderArtifacts.copiedRelative"), "ok");
          } else showToast(t("drawer.renderArtifacts.copyFailed"), "error");
        });
        const copyHint = () => t(!state.workspaceRoot?.trim() ? "drawer.renderArtifacts.relativeOnlyHint"
          : state.artifactPathCopyMode === "absolute" ? "drawer.renderArtifacts.absoluteHint" : "drawer.renderArtifacts.relativeHint", { path });
        setReaderCopy(button, "title", copyHint);
        setReaderCopy(button, "aria-label", copyHint);
        paths.append(button);
      }
      artifacts.append(paths);
      artifactSlot.replaceChildren(artifacts);
    }
    let details: Record<string, unknown> | null = null;
    if (task.artifact_paths?.length) renderArtifacts(task.artifact_paths);
    const blockedTotal = task.blocked_by_total ?? task.blocked_by.length;
    const blockedSection = readerSection(() => t("drawer.buildTaskDetail.blockedSection"), () => blockedTotal > task.blocked_by.length
      ? t("board.list.showing", { shown: task.blocked_by.length, total: blockedTotal })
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
        setReaderCopy(subjectSpan, null, () => blockedTask ? blockedTask.subject : t("drawer.buildTaskDetail.subjectSpanTextContent", { taskId: shortId(blockedId) }));
        chipEl.append(idSpan, subjectSpan);
        chipEl.addEventListener("click", () => {
          if (blockedTask) selectTask(blockedTask);
        });
        chips.append(chipEl);
      }
      blockedSection.append(chips);
    } else {
      blockedSection.append(setReaderCopy(note(""), null, () => t("drawer.buildTaskDetail.note3")));
    }
    docs.append(blockedSection);
    // P2-12 adjunct: byte-budgeted snapshots may omit part of a long list; only the
    // missing suffix is fetched on demand for the exact same task revision.
    appendTaskListPages(ctx, task, scopeSection, blockedSection, (next) => selectTask(next));
    const diffSection = readerSection(() => t("drawer.buildTaskDetail.diffSection"), () => t("drawer.buildTaskDetail.diffSection2"));
    diffSection.id = "drawer-diff-section";
    const diffBody = el("div", "task-diff-body");
    diffSection.append(diffBody);
    body.append(diffSection);
    const evidence = el("div", "task-evidence");
    docs.append(evidence);
    const docTab = setReaderCopy(actionButton("", () => selectTab(false), "btn task-tab"), null, () => t("drawer.buildTaskDetail.docTab"));
    const diffTab = setReaderCopy(actionButton("", () => selectTab(true), "btn task-tab"), null, () => t("drawer.buildTaskDetail.diffSection"));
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
    // Manual review is offered only when the server says this exact revision is
    // eligible. Active/unknown stay read-only and replies from an old revision
    // (or another task mount) are dropped before they can paint.
    let manualReviewKey = "";
    const manualReview = { output: "", busy: false, submitted: false, message: "", tone: "" as "" | "ok" | "error" };
    let manualReviewVersion = 0;
    const manualReviewMountToken = state.token;
    const manualReviewMountGeneration = state.sessionGeneration ?? 0;
    function manualReviewMounted(taskId: string): boolean {
      return !disposed && !state.destroyed && state.drawerOpen && state.token === manualReviewMountToken
        && (state.sessionGeneration ?? 0) === manualReviewMountGeneration && state.selectedTaskId === taskId
        && elements.drawerPanel.contains(evidence) && elements.drawerPanel.contains(body);
    }
    function manualReviewController(nextTask: UiTask): ManualReviewController {
      const key = [nextTask.id, nextTask.revision, nextTask.review_eligibility ?? ""].join("|");
      if (manualReviewKey !== key) {
        manualReviewKey = key;
        manualReviewVersion += 1;
        manualReview.output = "";
        manualReview.busy = false;
        manualReview.submitted = false;
        manualReview.message = "";
        manualReview.tone = "";
      }
      return {
        state: manualReview,
        onChange(value) { manualReview.output = value; },
        onSubmit(verdict) { void submitManualReview(verdict); },
      };
    }
    function rerenderEvidence(): void {
      renderEvidence(evidence, task, taskEvidence(task, details), expandDocs, manualReviewController(task));
    }
    async function submitManualReview(verdict: "approved" | "changes_requested"): Promise<void> {
      if (manualReview.busy || manualReview.submitted) return;
      const live = findTask(task.id);
      if (!live || !manualReviewMounted(live.id)) return;
      if (live.revision !== task.revision || live.review_eligibility !== "manual_required") {
        manualReview.message = t("drawer.submitManualReview.manualReviewMessage");
        manualReview.tone = "error";
        rerenderEvidence();
        return;
      }
      const token = state.token;
      if (!token) return;
      const version = ++manualReviewVersion;
      const taskId = live.id;
      const revision = live.revision;
      const output = manualReview.output;
      const applies = () => version === manualReviewVersion && manualReviewMounted(taskId)
        && findTask(taskId)?.revision === revision && findTask(taskId)?.review_eligibility === "manual_required";
      manualReview.busy = true;
      manualReview.message = verdict === "approved" ? t("drawer.submitManualReview.manualReviewMessage2") : t("drawer.submitManualReview.manualReviewMessage3");
      manualReview.tone = "";
      rerenderEvidence();
      try {
        const result = await callServerTool("team_ui_task_review", {
          view_token: token, task_id: taskId, expected_revision: revision, review_verdict: verdict,
          ...(output.length > 0 ? { review_output: output } : {}),
        }, { timeout: 10_000 });
        if (!applies()) return;
        const payload = payloadOf(result);
        if (result.isError === true || !payload) {
          const error = readRecord(payload?.error);
          const code = readString(error?.code);
          const text = code === "TEAM_TASK_STALE_REVISION" ? t("drawer.submitManualReview.text")
            : code === "TEAM_CONFLICT" ? t("drawer.submitManualReview.text2")
            : readString(error?.message) || t("drawer.submitManualReview.text3");
          manualReview.busy = false;
          manualReview.message = text;
          manualReview.tone = "error";
          rerenderEvidence();
          showToast(text, "error");
          if (runPoll) void runPoll();
          return;
        }
        const taskIdOk = payload.task_id === taskId;
        const revisionOk = typeof payload.revision === "number" && Number.isSafeInteger(payload.revision) && payload.revision > revision;
        if (!taskIdOk || !revisionOk) {
          manualReview.busy = false;
          manualReview.message = t("drawer.submitManualReview.manualReviewMessage4");
          manualReview.tone = "error";
          rerenderEvidence();
          if (runPoll) void runPoll();
          return;
        }
        manualReview.busy = false;
        manualReview.submitted = true;
        manualReview.output = "";
        manualReview.message = verdict === "approved" ? t("drawer.submitManualReview.manualReviewMessage5") : t("drawer.submitManualReview.manualReviewMessage6");
        manualReview.tone = "ok";
        rerenderEvidence();
        showToast(t("drawer.submitManualReview.showToast"), "ok");
        if (runPoll) void runPoll();
      } catch {
        if (!applies()) return;
        manualReview.busy = false;
        manualReview.message = t("drawer.submitManualReview.manualReviewMessage7");
        manualReview.tone = "error";
        rerenderEvidence();
        showToast(t("drawer.submitManualReview.showToast2"), "error");
      }
    }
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
          const warning = setReaderCopy(note(""), null, () => t("drawer.fetchDiff.warning"));
          warning.setAttribute("role", "alert");
          warning.append(setReaderCopy(actionButton("", () => {
            if (!current(key, filePath)) return;
            drawerSignature = ""; // explicit new source: discard both modes and the file cache
            renderDrawer(true);
          }, "btn task-diff-reload"), null, () => t("drawer.fetchDiff.actionButton")));
          diffBody.append(warning);
        }
        throw new Error("diff source changed");
      });
    };
    async function openFile(root: string, relPath: string): Promise<void> {
      if (!root.trim() || root.includes("[redacted]")) return;
      const sep = root.includes("\\") ? "\\" : "/";
      const full = root.replace(/[\\/]+$/u, "") + sep + relPath.replace(/[\\/]/gu, sep);
      const slashPath = full.replace(/\\/gu, "/").replace(/^\//u, "");
      const encodedPath = slashPath.split("/").map((segment, index) =>
        index === 0 && /^[A-Za-z]:$/u.test(segment) ? segment : encodeURIComponent(segment)).join("/");
      const uri = "file:///" + encodedPath;
      try {
        if (state.sidecarBridge) {
          if ((await state.sidecarBridge.openDeepLink(uri)) !== false) return;
        } else if (app?.getHostCapabilities?.()?.openLinks && typeof app.openLink === "function") {
          const result = await app.openLink({ url: uri });
          if (result?.isError !== true) return;
        }
      } catch { /* an unavailable host action should still offer the path */ }
      if (await copyText(full)) showToast(t("drawer.openFile.pathCopied", { path: full }), "ok");
      else showToast(t("drawer.openFile.copyFailed"), "error");
    }
    function mountDiff(): void {
      if (!summary) return;
      const compact = !state.readingExpanded;
      if (!compact && !showDiff) return;
      const root = readString(summary.worktree_path) || (summary.worktree === true ? "" : state.workspaceRoot);
      const canOpen = root.trim() !== "" && !root.includes("[redacted]");
      const existing = compact ? overview : reader;
      const view = existing ?? createDiffView(summary, {
        compact, hideTitle: true, requestKey: diffCacheKey(task, usingWorkspace, scope),
        isRequestCurrent: key => current(key),
        openFile: canOpen ? path => { void openFile(root, path); } : undefined,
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
      const header = JSON.stringify([subject, ready, has_overlap, has_scope_conflict, next.status, next.status_reason, (next as UiTask & { status_reason_i18n?: unknown }).status_reason_i18n,
        next.accepted, next.review_verdict, next.review_status]);
      if (force || headerStamp !== header) {
        headerStamp = header;
        updateHeader(next);
      }
      const stamp = JSON.stringify(evidenceFields);
      if (evidenceStamp !== stamp) {
        evidenceStamp = stamp;
        renderEvidence(evidence, next, taskEvidence(next, details), expandDocs, manualReviewController(next));
      }
      if (!Array.isArray(details?.artifact_paths)) {
        const artifacts = JSON.stringify(artifact_paths);
        if (artifactStamp !== artifacts) {
          artifactStamp = artifacts;
          renderArtifacts(artifact_paths ?? [], true);
        }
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
    refreshTaskLocale = () => {
      refreshDescription();
      overview?.refreshLocale();
      reader?.refreshLocale();
    };
    syncReading = sync;
    disposeReading = () => {
      syncReading = disposeReading = refreshTaskLocale = undefined;
      mountedLists = undefined;
      settleAnchor = undefined;
      diffCache.clear();
      overview?.destroy();
      reader?.destroy();
    };
    let descriptionCopy: () => string = () => t("drawer.loadDiff.renderMarkdown");
    let loadedDescription = false;
    function refreshDescription(): void {
      if (loadedDescription) description.replaceChildren(renderMarkdown(descriptionCopy()));
    }
    const loadDiff = async () => {
      if (!token) return;
      const key = diffCacheKey(task, usingWorkspace, scope);
      let ready = false;
      diffBody.replaceChildren(setReaderCopy(note(""), null, () => t("drawer.loadDiff.note")));
      try {
        const payload = await fetchDiff();
        if (!payload || !current(key)) return;
        setReaderCopy(description, null, null);
        descriptionCopy = () => readString(payload.description) || t("drawer.loadDiff.renderMarkdown");
        loadedDescription = true;
        refreshDescription();
        ready = true;
        details = readRecord(payload.evidence);
        if (details) {
          renderEvidence(evidence, task, taskEvidence(task, details), expandDocs, manualReviewController(task));
          if (Array.isArray(details.artifact_paths)) renderArtifacts(details.artifact_paths);
        }
        diffBody.replaceChildren();
        if (payload.skipped_unscoped === true) {
          diffBody.append(setReaderCopy(note(""), null, () => backendMessage(payload) || t("drawer.loadDiff.note2")));
          diffBody.append(setReaderCopy(actionButton("", () => {
            if (!current(key)) return;
            workspaceRevision = task.revision;
            usingWorkspace = true;
            void loadDiff();
          }), null, () => t("drawer.loadDiff.actionButton")));
          return;
        }
        if (payload.available === false || payload.partial === true) {
          diffBody.append(setReaderCopy(note(""), null, () => (backendMessage(payload) || t("drawer.loadDiff.note3")) + diffCoverageNote(payload)),
            setReaderCopy(actionButton("", () => void loadDiff()), null, () => t("common.retry")));
          return;
        }
        if (payload.worktree === true) diffBody.append(setReaderCopy(note(""), null, () => t("drawer.loadDiff.note4")));
        if ((!Array.isArray(payload.files) || !payload.files.length) && !payload.patch && !payload.stat) {
          const message = backendMessage(payload) + diffCoverageNote(payload);
          diffBody.append(setReaderCopy(note(""), null, () => message || (payload.worktree ? t("drawer.loadDiff.note5") : t("drawer.loadDiff.note6"))));
          return;
        }
        summary = payload;
        mountDiff();
      } catch {
        if (!current(key)) return;
        loadedDescription = false;
        setReaderCopy(description, null, () => t("drawer.loadDiff.descriptionTextContent"));
        diffBody.replaceChildren(setReaderCopy(note(""), null, () => t("drawer.loadDiff.note7")), setReaderCopy(actionButton("", () => void loadDiff()), null, () => t("common.retry")));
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

  function appendLeadHandoff(recovery: HTMLElement, label: () => string, text: string): void {
    const button = setReaderCopy(actionButton("", () => void sendHostMessage(text), "btn btn-ghost"), null, label);
    button.dataset.focusKey = "lead-handoff";
    button.disabled = !canSendHostMessage(app, state.sidecarBridge);
    if (button.disabled) recovery.append(setReaderCopy(note(""), null, () => hostMessageUnavailable()));
    recovery.append(button);
  }

  function buildRecovery(task: UiTask, ownerNode: UiNode | undefined, mounted: () => boolean): HTMLElement | undefined {
    if (task.status === "blocked" || task.status === "interrupted" || task.status === "in_progress") {
      const recoverySection = readerSection(retrySectionTitle);
      recoverySection.dataset.section = "recovery";
      const externalOwned = isExternalOwnerNode(ownerNode ?? undefined, task.owner);
      const runtimeConnected = state.snapshot?.runtime_connected !== false;
      // The member's own grant wins over the snapshot-wide policy, and only
      // can_continue — never a mere blocked state — unlocks the continue button.
      const continueIncrement = ownerNode?.continue_turn_increment ?? state.snapshot?.continue_turn_increment ?? 30;
      if (externalOwned) {
        if (runtimeConnected && ownerNode?.can_continue) {
          const continueBtn = setReaderCopy(actionButton("", () => void continueBlockedNode(ownerNode, continueIncrement), "btn btn-gold"), null, () => t("drawer.buildRecovery.continueBtn", { continueIncrement }));
          // Holding a key can repeat on the replacement button after focus is restored.
          continueBtn.addEventListener("keydown", event => {
            if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
          });
          continueBtn.dataset.focusKey = "continue";
          recoverySection.append(continueBtn);
        }
        if (!runtimeConnected) {
          recoverySection.append(note(retryUnavailableNote()));
          appendLeadHandoff(recoverySection, () => t("drawer.buildRecovery.askLeadToRetry"), t("drawer.buildRecovery.retryPrompt", { id: task.id, subject: task.subject }));
        } else if (state.availableModelAliases.length > 0) {
          const retryWrap = el("div", "retry-model-box");
          const switchNotice = note(retrySwitchNotice(state.availableModelAliases[0]!.alias));
          switchNotice.classList.add("retry-model-notice");
          const sel = el("select", "member-model-select") as HTMLSelectElement;
          setReaderCopy(sel, "aria-label", () => t("drawer.buildRecovery.setAttribute"));
          sel.dataset.draftKey = "retry:model";
          for (const item of state.availableModelAliases) {
            const opt = document.createElement("option");
            opt.value = item.alias;
            opt.textContent = item.alias;
            sel.append(opt);
          }
          sel.addEventListener("change", () => { switchNotice.textContent = retrySwitchNotice(sel.value); });
          const contextSel = el("select", "member-model-select") as HTMLSelectElement;
          setReaderCopy(contextSel, "aria-label", () => t("drawer.buildRecovery.setAttribute2"));
          contextSel.dataset.draftKey = "retry:context";
          for (const [val, label] of [["fresh", t("drawer.buildRecovery.retryContextOption")], ["fork", t("drawer.buildRecovery.retryContextOption2")]] as const) {
            const opt = document.createElement("option");
            opt.value = val;
            opt.textContent = label;
            contextSel.append(opt);
          }
          const hintInput = el("input", "settings-input") as HTMLInputElement;
          hintInput.type = "text";
          setReaderCopy(hintInput, "placeholder", () => t("drawer.buildRecovery.hintInputPlaceholder"));
          hintInput.dataset.draftKey = "retry:hint";
          const retryBtn = setReaderCopy(actionButton("", async () => {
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
          }, "btn btn-gold"), null, retryButtonLabel);
          retryBtn.dataset.focusKey = "retry";
          const selects = el("div", "retry-model-selects");
          selects.append(sel, contextSel);
          retryWrap.append(switchNotice, selects, hintInput, retryBtn);
          recoverySection.append(retryWrap);
        } else {
          recoverySection.append(note(retryUnavailableNote()));
        }
      } else if (task.owner !== null) {
        recoverySection.append(setReaderCopy(note(""), null, () => t("drawer.buildRecovery.note")));
        appendLeadHandoff(recoverySection, () => t("drawer.buildRecovery.handOffToLead"), t("drawer.buildRecovery.handoffPrompt", { id: task.id, subject: task.subject }));
      }
      if (recoverySection.childElementCount > 1) return recoverySection;
    }
    return undefined;
  }

  function readPlanDetailTask(value: unknown): { task: UiPlanDetailTask | null; invalid: string[] } {
    const record = readRecord(value);
    if (!record) return { task: null, invalid: [t("drawer.readPlanDetailTask.invalid")] };
    const invalid: string[] = [];
    const isString = (item: unknown): item is string => typeof item === "string";
    const isNullableString = (item: unknown): item is string | null => item === null || typeof item === "string";
    const isNullablePositiveInt = (item: unknown): item is number | null => item === null
      || (typeof item === "number" && Number.isSafeInteger(item) && item > 0);
    const isNullableRoundLimit = (item: unknown): item is number | null => item === null
      || (typeof item === "number" && Number.isSafeInteger(item) && item >= 0);
    if (!isString(record.key) || record.key.length === 0) invalid.push("key");
    if (!isString(record.subject) || record.subject.length === 0) invalid.push("subject");
    if (!isString(record.description)) invalid.push("description");
    if (!Array.isArray(record.blocked_by) || !record.blocked_by.every(isString)) invalid.push("blocked_by");
    if (!Array.isArray(record.write_scopes) || !record.write_scopes.every(isString)) invalid.push("write_scopes");
    if (!isNullableString(record.verify_cmd)) invalid.push("verify_cmd");
    if (!isNullablePositiveInt(record.verify_timeout_seconds)) invalid.push("verify_timeout_seconds");
    if (!isNullableString(record.review_model)) invalid.push("review_model");
    if (!isNullableRoundLimit(record.max_review_rounds)) invalid.push("max_review_rounds");
    if (!isNullableString(record.task_id)) invalid.push("task_id");
    if (invalid.length > 0) return { task: null, invalid };
    return {
      task: {
        key: record.key as string,
        subject: record.subject as string,
        description: record.description as string,
        blocked_by: record.blocked_by as string[],
        write_scopes: record.write_scopes as string[],
        verify_cmd: record.verify_cmd as string | null,
        verify_timeout_seconds: record.verify_timeout_seconds as number | null,
        review_model: record.review_model as string | null,
        max_review_rounds: record.max_review_rounds as number | null,
        task_id: record.task_id as string | null,
      },
      invalid: [],
    };
  }

  function readPlanDetailPage(value: unknown, expected: { revision: number; offset: number; total: number }): { page: UiPlanDetailPage | null; error: string; stale?: boolean } {
    const record = readRecord(value);
    if (!record) return { page: null, error: t("drawer.readPlanDetailPage.error") };
    if (record.revision !== expected.revision) {
      const { revision } = record;
      return { page: null, error: t("drawer.readPlanDetailPage.error2", { expectedRevision: expected.revision, actualRevision: String(revision) }),
        stale: typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 };
    }
    if (record.offset !== expected.offset) return { page: null, error: t("drawer.readPlanDetailPage.error3", { expectedOffset: expected.offset, actualOffset: String(record.offset) }) };
    if (record.total !== expected.total) return { page: null, error: t("drawer.readPlanDetailPage.error4", { expectedTotal: expected.total, actualTotal: String(record.total) }) };
    const rows = record.draft_tasks;
    if (!Array.isArray(rows) || rows.length === 0) return { page: null, error: t("drawer.readPlanDetailPage.error5") };
    if (rows.length > expected.total - expected.offset) return { page: null, error: t("drawer.readPlanDetailPage.error6") };
    const tasks: UiPlanDetailTask[] = [];
    for (const [index, raw] of rows.entries()) {
      const parsed = readPlanDetailTask(raw);
      if (!parsed.task) {
        return { page: null, error: t("drawer.readPlanDetailPage.error7", { position: (expected.offset + index + 1), invalid: parsed.invalid.join("、") }) };
      }
      tasks.push(parsed.task);
    }
    const next = record.next_offset;
    const end = expected.offset + tasks.length;
    if (next === null) {
      if (end !== expected.total) return { page: null, error: t("drawer.readPlanDetailPage.error8", { end, total: expected.total }) };
    } else if (next === undefined) return { page: null, error: t("drawer.readPlanDetailPage.error9") };
    else if (end === expected.total) return { page: null, error: t("drawer.readPlanDetailPage.error10") };
    else if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= expected.offset || next > expected.total || next !== end) {
      return { page: null, error: t("drawer.readPlanDetailPage.error11", { end, next: String(next) }) };
    }
    return {
      page: {
        revision: expected.revision, offset: expected.offset, total: expected.total, next_offset: next,
        ...(typeof record.description === "string" ? { description: record.description } : {}),
        draft_tasks: tasks,
      },
      error: "",
    };
  }

  function buildPlanDetail(plan: NonNullable<UiSnapshot["plan"]>): void {
    const body = el("div", "drawer-body plan-detail");
    const header = el("div", "detail-head");
    const id = el("div", "detail-id");
    const title = el("h2", "detail-name");
    setReaderCopy(title, null, () => plan.status === "draft" ? t("drawer.buildPlanDetail.titleTextContent") : PLAN_STATUS_LABEL[plan.status]);
    const summary = el("div", "detail-kind");
    setReaderCopy(summary, null, () => t("drawer.buildPlanDetail.revisionAndTaskCount", { revision: plan.revision, taskCount: formatNumber(plan.task_count) }));
    id.append(title, summary);
    header.append(id, detailClose());
    const intro = el("div", "plan-intro");
    if (plan.status === "draft" && plan.description) intro.append(markdownBlock(plan.description, "plan-description"));
    body.append(header, intro);
    if (plan.status !== "draft") {
      body.append(setReaderCopy(note(""), null, () => t("drawer.buildPlanDetail.note")));
      const sourceLabel = setReaderCopy(note(""), null, () => planDecisionSourceLabel(plan.decision_source));
      sourceLabel.classList.add("plan-decision-source");
      sourceLabel.setAttribute("role", "status");
      body.append(sourceLabel);
      elements.drawerPanel.replaceChildren(body);
      return;
    }
    const previewNote = plan.draft_truncated === true
      ? setReaderCopy(note(""), null, () => t("drawer.buildPlanDetail.previewNote")) : undefined;
    if (previewNote) body.append(previewNote);
    const status = note(t("drawer.buildPlanDetail.status"));
    status.classList.add("plan-load-status");
    status.setAttribute("role", "status");
    const list = el("ul", "plan-draft-tasks");
    list.hidden = true;
    const decisions = el("div", "plan-decision");
    const approve = setReaderCopy(actionButton("", () => void decide("approve"), "btn btn-gold plan-approve"), null, () => t("drawer.buildPlanDetail.approve"));
    const reject = setReaderCopy(actionButton("", () => void decide("reject"), "btn plan-reject"), null, () => t("drawer.buildPlanDetail.reject"));
    const reload = setReaderCopy(actionButton("", () => restart(), "btn btn-ghost plan-reload"), null, () => t("drawer.buildPlanDetail.reloadDraft"));
    const decisionNote = note("");
    decisionNote.classList.add("plan-decision-note");
    decisionNote.setAttribute("role", "status");
    decisionNote.hidden = true;
    decisions.append(approve, reject, reload, decisionNote);
    body.append(status, list, decisions);
    elements.drawerPanel.replaceChildren(body);

    const token = state.token;
    const { workspaceRoot, boardId, generation } = currentDiffScope();
    const revision = plan.revision;
    const key = drawerKey; // Revision plus workspace, board, session generation and token.
    const total = plan.task_count;
    let phase: "loading" | "ready" | "error" | "stale" = "loading";
    let loaded = 0;
    let errorText = "";
    let decisionNoteText = "";
    let decisionTone: "" | "ok" | "error" = "";
    let loadVersion = 0;

    const bound = () => !disposed && !state.destroyed && Boolean(token) && state.token === token
      && (state.sessionGeneration ?? 0) === generation && boardId !== "" && state.boardId === boardId && state.workspaceRoot === workspaceRoot;
    const mounted = () => bound() && state.surface === "main" && state.drawerOpen && state.selectedPlan && elements.drawerPanel.contains(body);
    const samePlan = () => state.snapshot?.board_id === boardId && state.snapshot.plan?.status === "draft"
      && Number.isSafeInteger(revision) && revision > 0 && state.snapshot.plan.revision === revision;
    const sameTaskCount = () => state.snapshot?.plan?.task_count === total;
    const lockForPlan = () => planDecisionLock?.key === key ? planDecisionLock : undefined;
    const blocksReload = () => {
      const lock = lockForPlan()?.phase;
      return lock === "pending" || lock === "decided";
    };
    const canSubmitDecision = () => !lockForPlan() && mounted() && samePlan();
    const allTasksRendered = () => total > 0
      && loaded === total && list.children.length === total && !list.hidden && elements.drawerPanel.contains(list);
    const canApprove = () => canSubmitDecision() && phase === "ready" && sameTaskCount() && allTasksRendered();
    const canReject = () => canSubmitDecision() && phase !== "stale";
    const invalidatesPlan = (code: string) => code === "TEAM_PLAN_STALE_REVISION" || code === "TEAM_PLAN_ALREADY_DECIDED"
      || code === "TEAM_PLAN_NOT_FOUND" || code === "TEAM_UI_VIEW_EXPIRED";

    function refreshControls(): void {
      const lock = lockForPlan()?.phase;
      approve.disabled = !canApprove();
      reject.disabled = !canReject();
      reload.disabled = !mounted() || blocksReload();
      if (previewNote) previewNote.hidden = phase !== "loading" || lock === "decided";
      if (lock === "decided") setReaderCopy(status, null, () => t("drawer.refreshControls.statusTextContent"));
      else if (phase === "loading") setReaderCopy(status, null, () => t("drawer.refreshControls.statusTextContent2", { loaded, total }));
      else if (phase === "ready") setReaderCopy(status, null, () => t("drawer.refreshControls.statusTextContent3", { loaded, total, revision }));
      else if (phase === "error") setReaderCopy(status, null, () => t("drawer.refreshControls.statusTextContent4", { errorText }));
      else setReaderCopy(status, null, () => t("drawer.refreshControls.statusTextContent5", { detail1: (errorText ? errorText + "。" : "") }));
      const message = decisionNoteText || (lock === "pending" ? t("drawer.refreshControls.message")
        : lock === "recheck" && phase !== "stale" ? t("drawer.refreshControls.message2") : "");
      decisionNote.textContent = message;
      decisionNote.setAttribute("role", decisionTone === "error" ? "alert" : "status");
      decisionNote.hidden = message === "";
    }

    function appendTask(task: UiPlanDetailTask, index: number, target: DocumentFragment | HTMLElement): void {
      const row = el("li", "detail-section");
      row.dataset.planIndex = String(index);
      const subject = el("div", "detail-name");
      subject.textContent = task.key ? task.key + " · " + task.subject : task.subject;
      row.append(subject);
      const description = el("div", "plan-task-text");
      if (task.description.trim()) description.append(markdownBlock(task.description, "plan-task-description"));
      else description.append(setReaderCopy(note(""), null, () => t("drawer.appendTask.note")));
      row.append(description);
      const deps = el("div", "task-chips");
      deps.append(setReaderCopy(chip(""), null, () => task.blocked_by.length ? t("drawer.appendTask.chip", { blockedBy: task.blocked_by.join(", ") }) : t("drawer.appendTask.chip2")));
      row.append(deps);
      if (task.write_scopes.length) {
        const scopes = el("div", "task-chips");
        for (const scope of task.write_scopes) scopes.append(chip(scope));
        row.append(scopes);
      } else row.append(setReaderCopy(note(""), null, () => t("drawer.appendTask.note2")));
      row.append(setReaderCopy(note(""), null, () => task.verify_cmd ? t("drawer.appendTask.note3", { verifyCmd: task.verify_cmd }) : t("drawer.appendTask.note4")));
      if (task.verify_timeout_seconds !== null) row.append(setReaderCopy(note(""), null, () => t("drawer.appendTask.note5", { verifyTimeoutSeconds: formatNumber(task.verify_timeout_seconds ?? 0) })));
      row.append(setReaderCopy(note(""), null, () => {
      const reviewParts: string[] = [];
      if (task.review_model) reviewParts.push(t("drawer.appendTask.push", { reviewModel: task.review_model }));
      else reviewParts.push(t("drawer.appendTask.push2"));
      if (task.max_review_rounds !== null) {
        reviewParts.push(task.max_review_rounds === 0 ? t("drawer.appendTask.push3") : t("drawer.appendTask.push4", { maxReviewRounds: task.max_review_rounds }));
      } else reviewParts.push(t("drawer.appendTask.push5"));
      return t("drawer.appendTask.note6", { reviewParts: reviewParts.join(" · ") });
      }));
      if (task.task_id !== null) row.append(setReaderCopy(note(""), null, () => t("drawer.appendTask.note7", { taskId: task.task_id ?? "" })));
      target.append(row);
    }

    function fail(version: number, message: string): void {
      if (version !== loadVersion || !mounted()) return;
      phase = "error";
      errorText = message;
      refreshControls();
    }

    function failStale(version: number, message = ""): void {
      if (version !== loadVersion || !mounted()) return;
      if (!lockForPlan()) planDecisionLock = { key, phase: "recheck" };
      phase = "stale";
      errorText = message;
      refreshControls();
    }

    function loadApplies(version: number): boolean {
      if (version !== loadVersion || lockForPlan()?.phase === "decided") return false;
      if (!mounted()) {
        if (elements.drawerPanel.contains(body)) refreshControls();
        return false;
      }
      if (!samePlan()) { failStale(version); return false; }
      if (!sameTaskCount()) { fail(version, t("drawer.loadApplies.fail")); return false; }
      return true;
    }

    async function loadAll(): Promise<void> {
      const lock = lockForPlan();
      if (lock?.phase === "decided") return;
      // A page requested while the decision was pending cannot confirm its outcome.
      const recheck = lock?.phase === "recheck" ? lock : undefined;
      const version = ++loadVersion;
      let offset = 0;
      let descriptionSeen = plan.description !== undefined || Boolean(intro.querySelector(".plan-description"));
      phase = "loading";
      loaded = 0;
      errorText = "";
      decisionNoteText = "";
      decisionTone = "";
      list.replaceChildren();
      list.hidden = true;
      refreshControls();
      if (!loadApplies(version)) return;
      if (total <= 0) { fail(version, t("drawer.loadAll.fail")); return; }
      while (offset < total) {
        try {
          const result = await callServerTool("team_ui_get_snapshot", {
            view_token: token, plan_detail: { revision, offset },
          }, { timeout: 10_000 });
          if (!loadApplies(version)) return;
          const rawPayload = payloadOf(result);
          if (result.isError === true || !rawPayload) {
            const errorRecord = readRecord(rawPayload?.error);
            const code = readString(errorRecord?.code);
            if (invalidatesPlan(code)) { failStale(version); return; }
            const message = readString(errorRecord?.message);
            fail(version, t("drawer.loadAll.fail2", { position: (offset + 1), detail2: (message ? "：" + message : "") }));
            return;
          }
          const parsed = readPlanDetailPage(rawPayload, { revision, offset, total });
          if (!parsed.page) {
            const message = t("drawer.loadAll.message", { offset, error: parsed.error });
            if (parsed.stale) failStale(version, message);
            else fail(version, message);
            return;
          }
          const page = parsed.page;
          if (offset === 0 && typeof page.description === "string" && !descriptionSeen) {
            descriptionSeen = true;
            intro.append(markdownBlock(page.description, "plan-description"));
          }
          const fragment = document.createDocumentFragment?.();
          // Minimal DOM hosts may not implement fragment insertion.
          const target = fragment?.nodeType === 11 ? fragment : list;
          for (const [index, task] of page.draft_tasks.entries()) appendTask(task, offset + index, target);
          if (target !== list) list.append(target);
          loaded += page.draft_tasks.length;
          if (loaded > total) { fail(version, t("drawer.loadAll.fail3")); return; }
          list.hidden = loaded === 0;
          if (page.next_offset === null || loaded >= total) {
            if (loaded !== total) { fail(version, t("drawer.loadAll.fail4")); return; }
            break;
          }
          offset = page.next_offset;
          refreshControls();
        } catch {
          if (!loadApplies(version)) return;
          fail(version, t("drawer.loadAll.fail5", { position: (offset + 1) }));
          return;
        }
      }
      if (!loadApplies(version)) return;
      if (!allTasksRendered()) { fail(version, t("drawer.loadAll.fail6")); return; }
      phase = "ready";
      // A recheck confirms the current draft only after all pages validate and render.
      if (recheck && planDecisionLock === recheck) planDecisionLock = undefined;
      refreshControls();
    }

    function restart(): void {
      if (!mounted() || blocksReload()) return;
      void loadAll();
    }

    async function decide(decision: "approve" | "reject"): Promise<void> {
      if (!(decision === "approve" ? canApprove() : canReject())) { refreshControls(); return; }
      const expected = revision;
      const sameDecisionPlan = () => samePlan() && (decision === "reject" || sameTaskCount());
      const version = ++loadVersion; // Reject can start before a detail request finishes.
      const attempt: PlanDecisionLock = { key, phase: "pending" };
      planDecisionLock = attempt;
      decisionNoteText = decision === "approve" ? t("drawer.decide.decisionNoteText") : t("drawer.decide.decisionNoteText2");
      decisionTone = "";
      refreshControls();
      try {
        const result = await callServerTool("team_ui_plan_decide", {
          view_token: token, expected_revision: expected, decision,
        }, { timeout: 10_000 });
        if (version !== loadVersion || !bound() || planDecisionLock !== attempt) return;
        if (!sameDecisionPlan()) { failStale(version); return; }
        const payload = payloadOf(result);
        if (result.isError === true || !payload) {
          if (!mounted()) return;
          const error = readRecord(payload?.error);
          const code = readString(error?.code);
          if (invalidatesPlan(code)) {
            decisionNoteText = "";
            decisionTone = "";
            failStale(version);
            if (runPoll) void runPoll();
            return;
          }
          phase = "error";
          errorText = t("drawer.decide.errorText");
          decisionNoteText = t("drawer.decide.decisionNoteText3", { reason: (readString(error?.message) || t("drawer.decide.decisionNoteText4")) });
          decisionTone = "error";
          showToast(t("drawer.decide.showToast"), "error");
          return;
        }
        const wantedStatus = decision === "approve" ? "approved" : "rejected";
        if (payload.status !== wantedStatus || payload.decision !== decision || typeof payload.revision !== "number"
          || !Number.isSafeInteger(payload.revision) || payload.revision <= revision) {
          if (!mounted()) return;
          phase = "error";
          errorText = t("drawer.decide.errorText2");
          decisionNoteText = t("drawer.decide.decisionNoteText5");
          decisionTone = "error";
          return;
        }
        // The receipt can lock the same draft after a remount, but cannot apply
        // the old mount’s notifications or reload side effects to the new one.
        attempt.phase = "decided";
        if (!mounted()) return;
        decisionNoteText = decision === "approve" ? t("drawer.decide.decisionNoteText6") : t("drawer.decide.decisionNoteText7");
        decisionTone = "ok";
        showToast(decision === "approve" ? t("chrome.plan.approvedAnnouncement") : t("drawer.decide.showToast2"), "ok");
        if (runPoll) void runPoll();
      } catch {
        if (version !== loadVersion || !mounted()) return;
        if (!sameDecisionPlan()) { failStale(version); return; }
        phase = "error";
        errorText = t("drawer.decide.errorText3");
        decisionNoteText = t("drawer.decide.decisionNoteText8");
        decisionTone = "error";
      } finally {
        if (planDecisionLock === attempt && (!bound() || !samePlan())) planDecisionLock = undefined;
        else if (attempt.phase === "pending") attempt.phase = "recheck";
        if (version === loadVersion) refreshPlanControls?.(key);
      }
    }

    refreshPlanControls = changedKey => { if (key === changedKey && mounted()) refreshControls(); };
    refreshControls();
    void loadAll();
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
      refreshPlanControls = undefined;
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
      refreshPlanControls = undefined;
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
        // CSS.escape substitutes NUL with U+FFFD, so only use an exact selector
        // when it can represent the ID losslessly.
        const source = typeof CSS !== "undefined" && typeof CSS.escape === "function" && !task.id.includes("\0")
          ? elements.board.querySelector<HTMLElement>(`.task-card[data-task-id="${CSS.escape(task.id)}"]`)
          : Array.from(elements.board.querySelectorAll<HTMLElement>(".task-card"))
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
    planDecisionLock = undefined;
    refreshPlanControls = undefined;
    disposeReading?.();
    for (const type of inputEvents) elements.drawerPanel.removeEventListener?.(type, takeOver);
    elements.scrim.removeEventListener?.("click", onScrim);
    elements.viewMain.removeEventListener?.("click", onMainClick);
    elements.drawerPanel.replaceChildren();
    lastFocus = null;
  }

  function refreshDrawerLocale(): void {
    if (!state.drawerOpen) return;
    refreshTaskLocale?.();
    const plan = state.snapshot?.plan;
    if (state.selectedPlan && plan) refreshPlanControls?.(drawerKey);
    refreshReaderCopy(elements.drawerPanel);
    syncReading?.();
  }

  return {
    renderDrawer, refreshDrawerLocale, openDrawer, closeDrawer, clearFocus, focusMemberInBoard, selectNode, openTaskDiff,
    selectTask, focusTask, focusMember, restoreFocus, undock, syncTaskWorktree, dispose,
  };
}

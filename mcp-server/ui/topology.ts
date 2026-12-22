import { getLocale, t } from "./i18n/index.js";
import type { AvatarAsset, UiEdge, UiNode, UiTask } from "../src/ui/contract";
import { KIND_LABEL } from "./view-utils.js";
import { topologyDisplayName, topologySubtitleView, TOPOLOGY_SOURCE_LABEL } from "../src/ui/display-helpers";
import { extractTurnBadge } from "./attention";
import { STATE_COLOR, STATE_LABEL, renderAvatar } from "./avatar-view";
import { resolveBackendText } from "./snapshot-reader.js";

export { topologyDisplayName };

export function topologySubtitle(node: Pick<UiNode, "kind" | "model_alias" | "model_name"> & { subtitle?: string; subtitle_i18n?: unknown }, task?: Pick<UiTask, "subject">): string {
  if (typeof node.subtitle === "string" || node.subtitle_i18n !== undefined) {
    return resolveBackendText(node.subtitle_i18n, node.subtitle ?? topologySubtitleView(node, task).subtitle);
  }
  const { subtitle, subtitle_i18n } = topologySubtitleView(node, task);
  return resolveBackendText(subtitle_i18n, subtitle);
}

interface TopologyOptions {
  shell: HTMLElement;
  canvas: HTMLElement;
  leadTier: HTMLElement;
  teammateTier: HTMLElement;
  empty: HTMLElement;
  edges: SVGSVGElement;
  flow: HTMLElement;
  onSelect: (id: string) => void;
  onDoubleClick?: (id: string) => void;
  avatarFor: (node: UiNode) => AvatarAsset | undefined;
}

interface TopologyState {
  nodes: UiNode[];
  edges: UiEdge[];
  tasks: UiTask[];
  selectedNodeId: string | null;
  ownerNodeId: string | null;
  compact: boolean;
  avatarRevision?: number;
}

interface NodeView {
  card: HTMLButtonElement;
  avatar: HTMLElement;
  name: HTMLElement;
  task: HTMLElement;
  elapsed: HTMLElement;
  elapsedAt: number;
  stripTurn: HTMLElement;
  signature?: string;
  avatarSig: string;
  asset?: AvatarAsset;
  order: number;
}

interface EdgeView {
  path: SVGPathElement;
  geometry: string;
}

interface Relationship {
  edge: UiEdge;
  peer: boolean;
  active: boolean;
  recent: boolean;
  focused: boolean;
  dimmed: boolean;
  color: string;
}

interface NodeBox {
  x: number;
  top: number;
  bottom: number;
  row: number;
}

const SVG = "http://www.w3.org/2000/svg";
const RECENT_MS = 5000;
const PACKET_TIMEOUT_MS = 1800;
const MAX_PACKETS = 8;
const TASK_PRIORITY: Record<UiTask["status"], number> = {
  in_progress: 0,
  blocked: 1,
  interrupted: 2,
  pending: 3,
  completed: 4,
};

function active(node: UiNode): boolean {
  return node.state !== "idle" && node.state !== "completed";
}

function time(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function isRecent(at: string | undefined, now: number): boolean {
  const age = now - time(at);
  return age >= -1000 && age <= RECENT_MS;
}

function elapsed(at: number, now: number): string {
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  return minutes < 60
    ? `${minutes}m ${pad(seconds % 60)}s`
    : `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function makeNode(
  nodeId: string,
  order: number,
  onSelect: TopologyOptions["onSelect"],
  onDoubleClick?: TopologyOptions["onDoubleClick"],
): NodeView {
  const card = document.createElement("button");
  card.className = "node";
  card.type = "button";
  card.dataset.nodeId = nodeId;
  card.addEventListener("click", () => onSelect(nodeId));
  if (onDoubleClick) {
    card.addEventListener("dblclick", (event) => {
      event.preventDefault();
      onDoubleClick(nodeId);
    });
  }

  const crown = document.createElementNS(SVG, "svg");
  crown.setAttribute("class", "crown-node");
  crown.setAttribute("viewBox", "0 0 24 18");
  crown.setAttribute("aria-hidden", "true");
  crown.setAttribute("focusable", "false");
  const crownPath = document.createElementNS(SVG, "path");
  crownPath.setAttribute(
    "d",
    "M3.2 14.5C2.8 14.5 2.5 14.2 2.4 13.8L1.3 6.6C1.2 5.9 2.0 5.5 2.5 5.9L6.8 9.2L11.2 3.2C11.6 2.7 12.4 2.7 12.8 3.2L17.2 9.2L21.5 5.9C22.0 5.5 22.8 5.9 22.7 6.6L21.6 13.8C21.5 14.2 21.2 14.5 20.8 14.5H3.2ZM3.5 16.2C3.5 15.7 3.9 15.4 4.4 15.4H19.6C20.1 15.4 20.5 15.7 20.5 16.2C20.5 16.6 20.1 17.0 19.6 17.0H4.4C3.9 17.0 3.5 16.6 3.5 16.2Z",
  );
  crown.append(crownPath);

  // A native button keeps keyboard activation, focus and the compact strip accessible.
  const span = (className: string) => {
    const element = document.createElement("span");
    element.className = className;
    return element;
  };
  const avatarHost = span("node-avatar");
  const avatar = span("avatar");
  avatarHost.setAttribute("aria-hidden", "true");
  avatarHost.append(avatar);
  const stripDot = span("node-strip-dot");
  stripDot.setAttribute("aria-hidden", "true");
  const main = span("node-main");
  const title = span("node-title");
  const name = span("node-name");
  const task = span("node-task");
  const elapsedLabel = span("node-elapsed");
  const stripTurn = span("node-strip-turn");
  // Line 1 is the name only: dropping the right-side pill gives the name the full width.
  title.append(name);
  main.append(title, task, elapsedLabel);
  card.append(crown, avatarHost, stripDot, main, stripTurn);
  return { card, avatar, name, task, elapsed: elapsedLabel, elapsedAt: Infinity, stripTurn, avatarSig: "", order };
}

function updateNode(
  view: NodeView, node: UiNode, task: UiTask | undefined, asset: AvatarAsset | undefined,
  selected: boolean, ownerId: string | null, compact: boolean, now: number, avatarRevision: number | undefined,
): boolean {
  const { card } = view;
  const focused = ownerId === node.id;
  const dimmed = ownerId !== null && !focused;
  const model = node.model_alias || node.model_name || "";
  const subtitle = topologySubtitle(node, task);
  const turn = compact ? extractTurnBadge(node) : "";
  const avatarSig = JSON.stringify([getLocale(), avatarRevision, node.label, node.state, node.accent]);
  const signature = JSON.stringify([
    avatarSig, node.kind, node.model_alias, node.model_name, subtitle, task?.subject,
    selected, focused, dimmed, compact, turn,
  ]);
  const avatarChanged = view.avatarSig !== avatarSig || view.asset !== asset;
  const dirty = view.signature !== signature || avatarChanged;
  if (dirty) {
    view.signature = signature;
    if (avatarChanged) {
      view.avatarSig = avatarSig;
      view.asset = asset;
      renderAvatar(view.avatar, { label: node.label, state: node.state, accent: node.accent, asset });
    }
    card.dataset.kind = node.kind;
    card.dataset.state = node.state;
    card.dataset.display = view.avatar.dataset.display ?? "portrait";
    card.dataset.density = compact ? "strip" : "regular";
    card.style.setProperty("--state-color", STATE_COLOR[node.state]);
    card.classList.toggle("is-selected", selected);
    card.classList.toggle("is-owner-focus", focused);
    card.classList.toggle("is-dimmed", dimmed);
    card.setAttribute("aria-pressed", String(selected));
    const source = node.kind === "lead" ? TOPOLOGY_SOURCE_LABEL.lead : KIND_LABEL[node.kind];
    const description = [node.label, source, model, STATE_LABEL[node.state], task?.subject, focused && t("topology.taskOwner")].filter(Boolean).join(" · ");
    card.setAttribute("aria-label", description);
    // The full identity stays reachable on hover even when the line is a short name.
    card.title = description;
    setText(view.name, topologyDisplayName(node));
    view.name.title = description;
    setText(view.task, subtitle);
    setText(view.stripTurn, turn);
  }
  view.elapsedAt = !compact && card.dataset.display !== "sprite" && active(node) ? time(node.updated_at) : Infinity;
  setText(view.elapsed, elapsed(view.elapsedAt, now));
  return dirty;
}

function arrange(tier: HTMLElement, group: UiNode[], views: Map<string, NodeView>): boolean {
  let changed = false;
  const wanted = new Set(group.map(node => node.id));
  for (const child of Array.from(tier.children)) {
    if (!(child instanceof HTMLElement) || !wanted.has(child.dataset.nodeId ?? "")) {
      child.remove();
      changed = true;
    }
  }
  let cursor = tier.firstElementChild;
  for (const node of group) {
    const card = views.get(node.id)?.card;
    if (!card) continue;
    if (card === cursor) cursor = cursor.nextElementSibling;
    else {
      tier.insertBefore(card, cursor);
      changed = true;
    }
  }
  const hidden = group.length === 0;
  if (tier.hidden !== hidden) {
    tier.hidden = hidden;
    changed = true;
  }
  return changed;
}

// Both consumers use CSS-pixel coordinates within the same scrolling canvas.
function point(x: number, y: number): string {
  return `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;
}

function trunk(from: NodeBox, to: NodeBox, reversed: boolean): string {
  const y1 = reversed ? from.top : from.bottom;
  const y2 = reversed ? to.bottom : to.top;
  const mid = (y1 + y2) / 2;
  return `M ${point(from.x, y1)} C ${point(from.x, mid)} ${point(to.x, mid)} ${point(to.x, y2)}`;
}

function peerArc(from: NodeBox, to: NodeBox, width: number, rowBottoms: ReadonlyMap<number, number>): string {
  const a = point(from.x, from.bottom);
  const b = point(to.x, to.bottom);
  const fromBottom = rowBottoms.get(from.row) ?? from.bottom;
  const toBottom = rowBottoms.get(to.row) ?? to.bottom;
  const start = `M ${a}` + (from.bottom < fromBottom ? ` L ${point(from.x, fromBottom)}` : "");
  const end = to.bottom < toBottom ? ` L ${b}` : "";
  if (from.row === to.row) {
    // Taller sprites and short portraits share a flex row. Start the arc below both.
    return start + ` C ${point(from.x, fromBottom + 9)} ${point(to.x, toBottom + 9)} ${point(to.x, toBottom)}` + end;
  }

  // Multirow peers travel through the side gutter; no crossings through intervening cards.
  const left = from.x + to.x <= width;
  const side = left ? 4 : width - 4;
  const inward = left ? 4 : -4;
  const aLane = fromBottom + 5;
  const bLane = toBottom + 5;
  const bend = aLane < bLane ? 4 : -4;
  return start + ` Q ${point(from.x, aLane)} ${point(from.x - inward, aLane)}`
    + ` L ${point(side + inward, aLane)} Q ${point(side, aLane)} ${point(side, aLane + bend)}`
    + ` L ${point(side, bLane - bend)} Q ${point(side, bLane)} ${point(side + inward, bLane)}`
    + ` L ${point(to.x - inward, bLane)} Q ${point(to.x, bLane)} ${point(to.x, toBottom)}` + end;
}

export function createTopology(options: TopologyOptions) {
  const { shell, canvas, leadTier, teammateTier, empty, edges, flow, onSelect, onDoubleClick, avatarFor } = options;
  const views = new Map<string, NodeView>();
  const paths = new Map<string, EdgeView>();
  const recentEvents = new Map<string, number>();
  const pendingPackets = new Map<string, number>();
  const packets = new Map<string, { element: HTMLElement; timer: number }>();
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let relationshipSignature = "";
  let relationships: Relationship[] = [];
  let priorOwners: Map<string, string> | null = null;
  let leadId: string | null = null;
  let compact = false;
  let order = 0;
  let frame: number | null = null;
  let disposed = false;
  const elapsedViews = new Set<NodeView>();
  let elapsedTimer: number | null = null;

  function stopElapsed(): void {
    if (elapsedTimer !== null) window.clearTimeout(elapsedTimer);
    elapsedTimer = null;
  }

  // The label clock should still tick once a second when SSE slows snapshots
  // to one every six seconds. Only touch labels, never schedule an edge frame.
  function scheduleElapsed(): void {
    if (disposed || !elapsedViews.size || document.hidden || shell.closest("[hidden]")) {
      stopElapsed();
    } else if (elapsedTimer === null) {
      elapsedTimer = window.setTimeout(tickElapsed, 1_000);
    }
  }

  function tickElapsed(): void {
    stopElapsed();
    scheduleElapsed();
    if (elapsedTimer === null) return;
    const now = Date.now();
    for (const view of elapsedViews) setText(view.elapsed, elapsed(view.elapsedAt, now));
  }

  document.addEventListener("visibilitychange", tickElapsed);

  function dropPacket(id: string): void {
    const packet = packets.get(id);
    if (!packet) return;
    window.clearTimeout(packet.timer);
    packet.element.remove();
    packets.delete(id);
  }

  function clearPackets(): void {
    pendingPackets.clear();
    for (const id of packets.keys()) dropPacket(id);
  }

  function queuePacket(id: string, expires: number): void {
    if (compact || reducedMotion.matches) return;
    pendingPackets.set(id, Math.max(expires, pendingPackets.get(id) ?? 0));
  }

  function startPacket(relation: Relationship, geometry: string): void {
    const { id } = relation.edge;
    if (packets.size >= MAX_PACKETS || packets.has(id)) return;
    const element = document.createElement("span");
    element.className = "edge-packet";
    element.dataset.edgeId = id;
    element.style.setProperty("--edge-color", relation.focused ? "var(--cyan)" : relation.color);
    element.style.setProperty("--packet-path", `path("${geometry}")`);
    element.addEventListener("animationend", () => dropPacket(id), { once: true });
    const timer = window.setTimeout(() => dropPacket(id), PACKET_TIMEOUT_MS);
    packets.set(id, { element, timer });
    flow.append(element);
  }

  function drawEdges(): void {
    frame = null;
    if (disposed || compact || relationships.length === 0) {
      if (paths.size) edges.replaceChildren();
      paths.clear();
      clearPackets();
      return;
    }
    const viewport = edges.getBoundingClientRect();
    if (viewport.width <= 0 || viewport.height <= 0) return;

    // Read every bound before any writes. A scroll only shifts the shared origin and
    // all of its cards together, so no per-scroll repaint or event listener is needed.
    const boxes = new Map<string, NodeBox>();
    const rowBottoms = new Map<number, number>();
    for (const [id, { card }] of views) {
      const rect = card.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const top = rect.top - viewport.top;
      const bottom = rect.bottom - viewport.top;
      const row = Math.round(top);
      boxes.set(id, { x: rect.left - viewport.left + rect.width / 2, top, bottom, row });
      rowBottoms.set(row, Math.max(bottom, rowBottoms.get(row) ?? 0));
    }
    const live = new Set<string>();
    const now = Date.now();
    for (const relation of relationships) {
      const { edge, peer } = relation;
      const from = boxes.get(edge.from);
      const to = boxes.get(edge.to);
      if (!from || !to) continue;
      live.add(edge.id);
      const geometry = peer ? peerArc(from, to, viewport.width, rowBottoms) : trunk(from, to, edge.to === leadId);
      let view = paths.get(edge.id);
      if (!view) {
        const path = document.createElementNS(SVG, "path");
        path.dataset.edgeId = edge.id;
        view = { path, geometry: "" };
        paths.set(edge.id, view);
        edges.append(path);
      }
      const className = ["edge", `edge-${edge.kind}`, peer && "edge-peer",
        edge.kind === "team" && (relation.active ? "is-active" : "is-inactive"),
        relation.recent && "is-recent", relation.focused && "is-owner-focus", relation.dimmed && "is-dimmed",
      ].filter(Boolean).join(" ");
      if (view.path.getAttribute("class") !== className) view.path.setAttribute("class", className);
      if (view.path.dataset.from !== edge.from) view.path.dataset.from = edge.from;
      if (view.path.dataset.to !== edge.to) view.path.dataset.to = edge.to;
      if (view.path.dataset.kind !== edge.kind) view.path.dataset.kind = edge.kind;
      if (view.path.style.getPropertyValue("--edge-color") !== relation.color) view.path.style.setProperty("--edge-color", relation.color);
      if (view.geometry !== geometry) {
        view.geometry = geometry;
        view.path.setAttribute("d", geometry);
        packets.get(edge.id)?.element.style.setProperty("--packet-path", `path("${geometry}")`);
      }
      const expires = pendingPackets.get(edge.id);
      if (expires !== undefined) {
        pendingPackets.delete(edge.id);
        if (expires >= now && !relation.dimmed && !reducedMotion.matches) startPacket(relation, geometry);
      }
      if (relation.dimmed) dropPacket(edge.id);
    }
    for (const [id, view] of paths) {
      if (live.has(id)) continue;
      view.path.remove();
      paths.delete(id);
      dropPacket(id);
    }
    for (const [id, expires] of pendingPackets) {
      if (!live.has(id) || expires < now) pendingPackets.delete(id);
    }
  }

  function redraw(): void {
    if (frame === null && !disposed) frame = window.requestAnimationFrame(drawEdges);
  }

  function motionChange(): void {
    if (reducedMotion.matches) clearPackets();
  }

  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(redraw);
  for (const target of new Set([shell, canvas, leadTier.parentElement, leadTier, teammateTier])) {
    if (target) resize?.observe(target);
  }
  window.addEventListener("resize", redraw);
  reducedMotion.addEventListener("change", motionChange);

  function render(state: TopologyState): void {
    if (disposed) return;
    let dirty = compact !== state.compact;
    compact = state.compact;
    const density = String(compact);
    if (shell.dataset.compact !== density) { shell.dataset.compact = density; dirty = true; }
    if (canvas.dataset.compact !== density) { canvas.dataset.compact = density; dirty = true; }
    if (compact && dirty) clearPackets();
    const now = Date.now();
    const lead = state.nodes.find(node => node.kind === "lead");
    const teammates = state.nodes.filter(node => node.kind !== "lead");
    const nodes = new Map([...(lead ? [lead] : []), ...teammates].map(node => [node.id, node]));
    if (nodes.size === 0) clearPackets();
    leadId = lead?.id ?? null;
    const ownerId = state.ownerNodeId && nodes.has(state.ownerNodeId) ? state.ownerNodeId : null;
    const taskById = new Map(state.tasks.map(task => [task.id, task]));
    const ownerByTask = new Map<string, string>();
    const currentTask = new Map<string, UiTask>();
    for (const node of nodes.values()) {
      for (const id of node.task_ids) ownerByTask.set(id, node.id);
    }
    const assigned = new Set<string>();
    for (const task of taskById.values()) {
      const id = ownerByTask.get(task.id) ?? (task.owner !== null && nodes.has(task.owner) ? task.owner : null);
      if (!id) continue;
      ownerByTask.set(task.id, id);
      const previous = currentTask.get(id);
      if (!previous || TASK_PRIORITY[task.status] < TASK_PRIORITY[previous.status]) currentTask.set(id, task);
      if (priorOwners && priorOwners.get(task.id) !== id && task.status !== "completed") assigned.add(id);
    }
    priorOwners = nodes.size ? ownerByTask : null;
    const focusedElement = document.activeElement;
    for (const [id, view] of views) {
      if (nodes.has(id)) continue;
      resize?.unobserve(view.card);
      view.card.remove();
      views.delete(id);
      dirty = true;
    }
    elapsedViews.clear();
    for (const node of nodes.values()) {
      let view = views.get(node.id);
      if (!view) {
        view = makeNode(node.id, order++, onSelect, onDoubleClick);
        views.set(node.id, view);
        resize?.observe(view.card);
      }
      if (updateNode(view, node, currentTask.get(node.id), avatarFor(node), state.selectedNodeId === node.id,
        ownerId, compact, now, state.avatarRevision)) dirty = true;
      if (Number.isFinite(view.elapsedAt)) elapsedViews.add(view);
    }
    scheduleElapsed();
    const created = new Map(teammates.map(node => [node.id, time(node.created_at)]));
    teammates.sort((a, b) => {
      const activityOrder = Number(active(b)) - Number(active(a));
      if (activityOrder) return activityOrder;
      const aTime = created.get(a.id) ?? Infinity;
      const bTime = created.get(b.id) ?? Infinity;
      if (aTime !== bTime) return aTime < bTime ? -1 : 1;
      return (views.get(a.id)?.order ?? 0) - (views.get(b.id)?.order ?? 0);
    });
    if (arrange(leadTier, lead ? [lead] : [], views)) dirty = true;
    if (arrange(teammateTier, teammates, views)) dirty = true;
    const hideEmpty = teammates.length > 0;
    if (empty.hidden !== hideEmpty) { empty.hidden = hideEmpty; dirty = true; }
    if (focusedElement instanceof HTMLButtonElement && canvas.contains(focusedElement)
      && document.activeElement !== focusedElement) focusedElement.focus({ preventScroll: true });

    const teamByMember = new Map<string, UiEdge>();
    const signals: UiEdge[] = [];
    for (const edge of state.edges) {
      if (!nodes.has(edge.from) || !nodes.has(edge.to) || edge.from === edge.to) continue;
      if (edge.kind !== "team") signals.push(edge);
      else if (lead) {
        const member = edge.from === lead.id ? edge.to : edge.to === lead.id ? edge.from : null;
        if (member !== null && !teamByMember.has(member)) teamByMember.set(member, { ...edge, from: lead.id, to: member });
      }
    }
    if (lead) {
      for (const node of teammates) {
        if (!teamByMember.has(node.id)) teamByMember.set(node.id, {
          id: `team:${lead.id}:${node.id}`, from: lead.id, to: node.id, kind: "team",
        });
      }
    }
    for (const [key, expires] of recentEvents) {
      if (expires < now || !nodes.size) recentEvents.delete(key);
    }
    const nextRelationships: Relationship[] = [];
    for (const edge of new Map([...teamByMember.values(), ...signals].map(edge => [edge.id, edge])).values()) {
      const peer = edge.from !== leadId && edge.to !== leadId;
      const recent = isRecent(edge.at, now);
      const focused = ownerId !== null && edge.kind === "team" && edge.to === ownerId;
      const member = nodes.get(edge.to);
      if (!member) continue;
      const isActive = active(member);
      nextRelationships.push({
        edge, peer, recent, focused, active: isActive, dimmed: ownerId !== null && !focused,
        color: edge.kind === "message" ? "var(--gold)"
          : edge.kind === "conflict" ? "var(--red)"
            : isActive ? STATE_COLOR[member.state] : "var(--muted)",
      });
      if (edge.kind === "team" && assigned.has(edge.to)) queuePacket(edge.id, now + RECENT_MS);
      if ((edge.kind === "message" || edge.kind === "team") && recent) {
        const key = JSON.stringify([edge.id, edge.at]);
        if (!recentEvents.has(key)) {
          const expires = time(edge.at) + RECENT_MS;
          recentEvents.set(key, expires);
          queuePacket(edge.id, expires);
        }
      }
    }
    const hasPeer = String(!compact && nextRelationships.some(relation => relation.peer));
    if (canvas.dataset.hasPeer !== hasPeer) {
      canvas.dataset.hasPeer = hasPeer;
      dirty = true;
    }
    const nextSignature = JSON.stringify(nextRelationships.map(({ edge, peer, active, recent, focused, dimmed, color }) =>
      [edge.id, edge.from, edge.to, edge.kind, edge.at, peer, active, recent, focused, dimmed, color]));
    const edgesChanged = relationshipSignature !== nextSignature;
    relationshipSignature = nextSignature;
    relationships = nextRelationships;
    if (dirty || edgesChanged || pendingPackets.size > 0) redraw();
  }

  function reveal(id: string): void {
    views.get(id)?.card.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }

  function dispose(): void {
    disposed = true;
    stopElapsed();
    elapsedViews.clear();
    document.removeEventListener("visibilitychange", tickElapsed);
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    resize?.disconnect();
    window.removeEventListener("resize", redraw);
    reducedMotion.removeEventListener("change", motionChange);
    clearPackets();
    edges.replaceChildren();
    for (const { card } of views.values()) card.remove();
    paths.clear();
    views.clear();
    recentEvents.clear();
    relationships = [];
    priorOwners = null;
  }

  return { render, redraw, reveal, dispose };
}

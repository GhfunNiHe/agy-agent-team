// In-memory carry-over for unsent drafts while boards switch.
//
// The board UI owns exactly one live board at a time: every board install resets
// the draft maps so a reply from the previous board cannot paint into the new one.
// That reset used to drop what the user had typed but not sent (auto-follow
// switching boards, token refreshes, reconnects). This pure module keeps the
// latest draft set per worktree/board key so the coordinator can stash before the
// reset and restore when the same board is installed again.

export interface DraftFields {
  drafts: Record<string, string>;
  relayDrafts: Record<string, string>;
  draftVersions: Record<string, number>;
  relayDraftVersions: Record<string, number>;
}

export interface DraftSnapshot {
  drafts: Record<string, string>;
  relayDrafts: Record<string, string>;
  draftVersions: Record<string, number>;
  relayDraftVersions: Record<string, number>;
}

export const DRAFT_STASH_LIMIT = 12;

export type DraftChannel = "direct" | "relay";

export interface PendingDraftInput {
  boardKey: string | null;
  channel: DraftChannel;
  memberKey: string;
  original: string;
  expectedVersion: number;
}

export interface PendingDraftEntry {
  readonly boardKey: string | null;
  readonly channel: DraftChannel;
  readonly memberKey: string;
  readonly draftToken: number;
}

export interface PendingDraftSettlement {
  clearedLive: boolean;
  restoredLive: boolean;
}

interface CachedDrafts {
  snapshot: DraftSnapshot;
  registry: PendingDraftRegistry | undefined;
  forget(): void;
}

interface PendingDraft {
  // null means the draft is live; otherwise settle directly against its cache.
  cached: CachedDrafts | null;
  restoreText: string | null;
}

interface PendingDraftRegistry {
  pending: Map<PendingDraftEntry, PendingDraft>;
}

type DraftFieldsWithRegistry = DraftFields & { __draftTransactions?: PendingDraftRegistry };
type DraftBoardFields = DraftFields & { workspaceRoot?: string | null; boardId?: string | null };

const REGISTRY_PROP = "__draftTransactions";
const PENDING_LIMIT = 24;
let draftSequence = 0;

function pendingRegistry(fields: DraftFields): PendingDraftRegistry | undefined {
  return (fields as DraftFieldsWithRegistry)[REGISTRY_PROP];
}

function ensureRegistry(fields: DraftFields): PendingDraftRegistry {
  const host = fields as DraftFieldsWithRegistry;
  let registry = host[REGISTRY_PROP];
  if (!registry) {
    registry = { pending: new Map() };
    Object.defineProperty(host, REGISTRY_PROP, { value: registry, configurable: true, writable: true });
  }
  return registry;
}

function channelDrafts(fields: DraftFields, channel: DraftChannel): [Record<string, string>, Record<string, number>] {
  return channel === "direct" ? [fields.drafts, fields.draftVersions] : [fields.relayDrafts, fields.relayDraftVersions];
}

// Keep the existing version maps, but allocate identities outside them so a
// board install, a cache miss or retyping identical text cannot reuse one.
function advanceDraftToken(versions: Record<string, number>, memberKey: string): number {
  if (draftSequence >= Number.MAX_SAFE_INTEGER) throw new Error("Draft identity space exhausted");
  return versions[memberKey] = ++draftSequence;
}

function invalidateSlot(fields: DraftFields, boardKey: string | null, channel: DraftChannel, memberKey: string): void {
  const pending = pendingRegistry(fields)?.pending;
  if (!pending) return;
  for (const entry of pending.keys()) {
    if (entry.boardKey === boardKey && entry.channel === channel && entry.memberKey === memberKey) pending.delete(entry);
  }
}

/** Every edit, including an explicit clear of an already-empty composer, supersedes its send. */
export function writeDraft(fields: DraftBoardFields, channel: DraftChannel, memberKey: string, text: string): void {
  invalidateSlot(fields, boardDraftKey(fields.workspaceRoot, fields.boardId), channel, memberKey);
  const [map, versions] = channelDrafts(fields, channel);
  advanceDraftToken(versions, memberKey);
  map[memberKey] = text;
}

function settleCachedDraft(cached: CachedDrafts, entry: PendingDraftEntry, sent: boolean, restoreText: string | null): void {
  const [map, versions] = channelDrafts(cached.snapshot, entry.channel);
  const key = entry.memberKey;
  if (versions[key] !== entry.draftToken) return;
  if (sent) {
    delete map[key];
    delete versions[key];
    if (Object.keys(cached.snapshot.draftVersions).length === 0 && Object.keys(cached.snapshot.relayDraftVersions).length === 0) cached.forget();
  } else if (restoreText !== null && !unsent(map[key])) {
    advanceDraftToken(versions, key);
    map[key] = restoreText;
  }
}

/** Each attempt supersedes its predecessor; only an optimistic direct clear can be undone. */
export function registerPendingDraft(fields: DraftFields, input: PendingDraftInput): PendingDraftEntry | null {
  const { boardKey, channel, memberKey, original, expectedVersion } = input;
  const [map, versions] = channelDrafts(fields, channel);
  if (!unsent(original) || (versions[memberKey] ?? 0) !== expectedVersion) return null;
  invalidateSlot(fields, boardKey, channel, memberKey);
  const entry: PendingDraftEntry = { boardKey, channel, memberKey, draftToken: advanceDraftToken(versions, memberKey) };
  const { pending } = ensureRegistry(fields);
  pending.set(entry, {
    cached: null,
    restoreText: channel === "direct" && !unsent(map[memberKey]) ? original : null,
  });
  if (pending.size > PENDING_LIMIT) {
    const oldest = pending.keys().next().value;
    if (oldest !== undefined) {
      const evicted = pending.get(oldest);
      pending.delete(oldest);
      // Drop a hidden rollback marker, not a user's non-optimistic draft.
      if (evicted?.cached && evicted.restoreText !== null) settleCachedDraft(evicted.cached, oldest, true, null);
    }
  }
  return entry;
}

/** Apply settlement once, to the exact live draft or its authoritative cached snapshot. */
export function settlePendingDraft(fields: DraftBoardFields, entry: PendingDraftEntry | null, sent: boolean, allowLive = true): PendingDraftSettlement {
  const outcome: PendingDraftSettlement = { clearedLive: false, restoredLive: false };
  const pending = pendingRegistry(fields)?.pending;
  if (!entry || !pending) return outcome;
  const transaction = pending.get(entry);
  if (!transaction) return outcome;
  pending.delete(entry);
  const { cached, restoreText } = transaction;
  if (cached) {
    // Eager mutation needs no sent tombstones; none can overflow and revive a send.
    settleCachedDraft(cached, entry, sent, restoreText);
    return outcome;
  }
  if (!allowLive || boardDraftKey(fields.workspaceRoot, fields.boardId) !== entry.boardKey) return outcome;
  const [map, versions] = channelDrafts(fields, entry.channel);
  const key = entry.memberKey;
  if (versions[key] !== entry.draftToken) return outcome;
  if (sent) {
    outcome.clearedLive = unsent(map[key]);
    writeDraft(fields, entry.channel, key, "");
  } else if (restoreText !== null && !unsent(map[key])) {
    writeDraft(fields, entry.channel, key, restoreText);
    outcome.restoredLive = true;
  }
  return outcome;
}

/** Full board identity: the same board id can exist under different worktrees. */
export function boardDraftKey(workspaceRoot: string | null | undefined, boardId: string | null | undefined): string | null {
  const root = (workspaceRoot ?? "").trim();
  const board = (boardId ?? "").trim();
  if (!root && !board) return null;
  return `${root}\u0000${board}`;
}

function unsent(entry: unknown): boolean {
  return typeof entry === "string" && entry.trim().length > 0;
}

/** True when either the direct-message or lead-relay draft is worth protecting. */
export function hasUnsentDraft(fields: Pick<DraftFields, "drafts" | "relayDrafts"> | null | undefined): boolean {
  const drafts = fields?.drafts ?? {};
  const relayDrafts = fields?.relayDrafts ?? {};
  for (const value of Object.values(drafts)) if (unsent(value)) return true;
  for (const value of Object.values(relayDrafts)) if (unsent(value)) return true;
  return false;
}

/** Snapshot non-empty drafts and hidden rollback markers for optimistic direct sends. */
export function captureDrafts(fields: DraftFields, boardKey?: string | null): DraftSnapshot | null {
  const snapshot: DraftSnapshot = {
    drafts: Object.create(null) as Record<string, string>,
    relayDrafts: Object.create(null) as Record<string, string>,
    draftVersions: Object.create(null) as Record<string, number>,
    relayDraftVersions: Object.create(null) as Record<string, number>,
  };
  let kept = 0;
  for (const [nodeId, value] of Object.entries(fields.drafts ?? {})) {
    if (!unsent(value)) continue;
    snapshot.drafts[nodeId] = value;
    snapshot.draftVersions[nodeId] = fields.draftVersions?.[nodeId] ?? 0;
    kept += 1;
  }
  for (const [nodeId, value] of Object.entries(fields.relayDrafts ?? {})) {
    if (!unsent(value)) continue;
    snapshot.relayDrafts[nodeId] = value;
    snapshot.relayDraftVersions[nodeId] = fields.relayDraftVersions?.[nodeId] ?? 0;
    kept += 1;
  }
  const pending = pendingRegistry(fields)?.pending;
  if (pending && boardKey) {
    for (const [entry, transaction] of pending) {
      if (entry.boardKey !== boardKey || transaction.restoreText === null) continue;
      if (fields.draftVersions[entry.memberKey] !== entry.draftToken || unsent(fields.drafts[entry.memberKey])) continue;
      // The text stays in the bounded pending registry until failure. A board
      // round-trip must not expose it as an unsent draft while the send is live.
      snapshot.draftVersions[entry.memberKey] = entry.draftToken;
      kept += 1;
    }
  }
  return kept ? snapshot : null;
}

/** Isolate session UI effects with fresh maps while carrying forward eligible draft tokens. */
export function restoreDrafts(fields: DraftFields, snapshot: DraftSnapshot): void {
  fields.drafts = { ...snapshot.drafts };
  fields.draftVersions = { ...snapshot.draftVersions };
  fields.relayDrafts = { ...snapshot.relayDrafts };
  fields.relayDraftVersions = { ...snapshot.relayDraftVersions };
}

/** Bounded, insertion-ordered stash keyed by worktree/board identity. */
export class DraftStash {
  private readonly entries = new Map<string, CachedDrafts>();
  constructor(private readonly limit: number = DRAFT_STASH_LIMIT) {}

  private drop(key: string): void {
    const cached = this.entries.get(key);
    this.entries.delete(key);
    const pending = cached?.registry?.pending;
    if (!pending) return;
    for (const [entry, transaction] of pending) if (transaction.cached === cached) pending.delete(entry);
  }

  stow(key: string | null | undefined, fields: DraftFields): boolean {
    if (!key) return false;
    const registry = pendingRegistry(fields);
    const snapshot = captureDrafts(fields, key);
    const cached: CachedDrafts | null = snapshot ? {
      snapshot, registry,
      forget: () => { if (this.entries.get(key) === cached) this.drop(key); },
    } : null;
    if (registry) {
      for (const [entry, transaction] of registry.pending) {
        if (entry.boardKey !== key) continue;
        if (cached && channelDrafts(cached.snapshot, entry.channel)[1][entry.memberKey] === entry.draftToken) {
          transaction.cached = cached;
        } else {
          registry.pending.delete(entry);
        }
      }
    }
    // Even an empty live snapshot is authoritative for this key. Null keys
    // from repeated resets never get here and cannot drop another board.
    this.drop(key);
    if (!cached) return false;
    this.entries.set(key, cached);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    return true;
  }

  restore(key: string | null | undefined, fields: DraftFields): boolean {
    if (!key) return false;
    const cached = this.entries.get(key);
    if (!cached) return false;
    const registry = pendingRegistry(fields);
    if (registry && registry === cached.registry) {
      for (const transaction of registry.pending.values()) if (transaction.cached === cached) transaction.cached = null;
    }
    restoreDrafts(fields, cached.snapshot);
    return true;
  }

  size(): number {
    return this.entries.size;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  clear(): void {
    for (const key of this.entries.keys()) this.drop(key);
  }
}
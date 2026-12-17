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
  readonly channel: DraftChannel;
  readonly memberKey: string;
  readonly draftToken: number;
}

export interface PendingDraftSettlement {
  clearedLive: boolean;
  restoredLive: boolean;
}

interface CachedDrafts {
  readonly key: string;
  snapshot: DraftSnapshot;
  registry: PendingDraftRegistry | undefined;
  confirmedKey?: string;
  keepClear(channel: DraftChannel, memberKey: string, version: number): boolean;
  forget(): void;
}

interface PendingDraft {
  boardKey: string | null;
  // null means the draft is live; otherwise settle directly against its cache.
  cached: CachedDrafts | null;
  restoreText: string | null;
}

interface PendingDraftRegistry {
  pending: Map<PendingDraftEntry, PendingDraft>;
}

type DraftFieldsWithRegistry = DraftFields & { __draftTransactions?: PendingDraftRegistry };
type DraftBoardFields = DraftFields & { workspaceRoot?: string | null; boardId?: string | null; token?: string | null };

const REGISTRY_PROP = "__draftTransactions";
const PROVISIONAL_PREFIX = "\u0000view\u0000";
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

const CHANNELS = ["direct", "relay"] as const;

// Keep the existing version maps, but allocate identities outside them so a
// board install, a cache miss or retyping identical text cannot reuse one.
function advanceDraftToken(versions: Record<string, number>, memberKey: string): number {
  if (draftSequence >= Number.MAX_SAFE_INTEGER) throw new Error("Draft identity space exhausted");
  return versions[memberKey] = ++draftSequence;
}

function invalidateSlot(fields: DraftFields, boardKey: string | null, channel: DraftChannel, memberKey: string): void {
  const pending = pendingRegistry(fields)?.pending;
  if (!pending) return;
  for (const [entry, transaction] of pending) {
    if (transaction.boardKey === boardKey && entry.channel === channel && entry.memberKey === memberKey) pending.delete(entry);
  }
}

/** Every edit, including an explicit clear of an already-empty composer, supersedes its send. */
export function writeDraft(fields: DraftBoardFields, channel: DraftChannel, memberKey: string, text: string): void {
  invalidateSlot(fields, boardDraftKey(fields.workspaceRoot, fields.boardId, fields.token), channel, memberKey);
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
    if (cached.keepClear(entry.channel, key, entry.draftToken)) return;
    delete versions[key];
    if (!hasVersions(cached.snapshot)) cached.forget();
  } else if (restoreText !== null && !unsent(map[key])) {
    // A rollback is not a newer edit and must not win over one during promotion.
    map[key] = restoreText;
  }
}

/** Each attempt supersedes its predecessor; only an optimistic direct clear can be undone. */
export function registerPendingDraft(fields: DraftFields, input: PendingDraftInput): PendingDraftEntry | null {
  const { boardKey, channel, memberKey, original, expectedVersion } = input;
  const [map, versions] = channelDrafts(fields, channel);
  if (!unsent(original) || (versions[memberKey] ?? 0) !== expectedVersion) return null;
  invalidateSlot(fields, boardKey, channel, memberKey);
  const entry: PendingDraftEntry = { channel, memberKey, draftToken: advanceDraftToken(versions, memberKey) };
  const { pending } = ensureRegistry(fields);
  pending.set(entry, {
    boardKey,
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
    // Mutate the authoritative cache; an unconfirmed view may keep the slot's
    // version until root confirmation but must never surface its sent text.
    settleCachedDraft(cached, entry, sent, restoreText);
    return outcome;
  }
  if (!allowLive || boardDraftKey(fields.workspaceRoot, fields.boardId, fields.token) !== transaction.boardKey) return outcome;
  const [map, versions] = channelDrafts(fields, entry.channel);
  const key = entry.memberKey;
  if (versions[key] !== entry.draftToken) return outcome;
  // Keep the attempt's version: a reply is not an edit made at reply time.
  if (sent) {
    outcome.clearedLive = unsent(map[key]);
    map[key] = "";
  } else if (restoreText !== null && !unsent(map[key])) {
    map[key] = restoreText;
    outcome.restoredLive = true;
  }
  return outcome;
}

/** Keep an unknown root scoped to its live token, not merely the board name. */
export function boardDraftKey(
  workspaceRoot: string | null | undefined, boardId: string | null | undefined, token?: string | null,
): string | null {
  const root = (workspaceRoot ?? "").trim();
  const board = (boardId ?? "").trim();
  if (!root && !board) return null;
  if (!root && token) return `${PROVISIONAL_PREFIX}${token}\u0000${board}`;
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

function emptySnapshot(): DraftSnapshot {
  return {
    drafts: Object.create(null) as Record<string, string>,
    relayDrafts: Object.create(null) as Record<string, string>,
    draftVersions: Object.create(null) as Record<string, number>,
    relayDraftVersions: Object.create(null) as Record<string, number>,
  };
}

function hasVersions(fields: DraftFields): boolean {
  return Object.keys(fields.draftVersions).length > 0 || Object.keys(fields.relayDraftVersions).length > 0;
}

/** Snapshot unsent text, live rollback markers, and clears needed for a pending rebind. */
export function captureDrafts(
  fields: DraftFields, boardKey?: string | null, keepClear?: CachedDrafts["keepClear"],
): DraftSnapshot | null {
  const snapshot = emptySnapshot();
  const provisional = boardKey?.startsWith(PROVISIONAL_PREFIX);
  for (const channel of CHANNELS) {
    const [live, versions] = channelDrafts(fields, channel);
    const [saved, savedVersions] = channelDrafts(snapshot, channel);
    for (const [key, value] of Object.entries(live ?? {})) {
      if (!unsent(value)) continue;
      saved[key] = value;
      savedVersions[key] = versions?.[key] ?? 0;
    }
    for (const [key, version] of Object.entries(versions ?? {})) {
      if (!Object.hasOwn(savedVersions, key) && (provisional || keepClear?.(channel, key, version))) savedVersions[key] = version;
    }
  }
  const pending = pendingRegistry(fields)?.pending;
  if (pending && boardKey) {
    for (const [entry, transaction] of pending) {
      if (transaction.boardKey !== boardKey || transaction.restoreText === null) continue;
      if (fields.draftVersions[entry.memberKey] !== entry.draftToken || unsent(fields.drafts[entry.memberKey])) continue;
      // The text stays in the bounded pending registry until failure. A board
      // round-trip must not expose it as an unsent draft while the send is live.
      snapshot.draftVersions[entry.memberKey] = entry.draftToken;
    }
  }
  return hasVersions(snapshot) ? snapshot : null;
}

/** Isolate session UI effects with fresh maps while carrying forward eligible draft tokens. */
export function restoreDrafts(fields: DraftFields, snapshot: DraftSnapshot): void {
  fields.drafts = { ...snapshot.drafts };
  fields.draftVersions = { ...snapshot.draftVersions };
  fields.relayDrafts = { ...snapshot.relayDrafts };
  fields.relayDraftVersions = { ...snapshot.relayDraftVersions };
}

/** The latest edit or send attempt owns the whole slot, even if it contains no text. */
function mergeDrafts(into: DraftFields, source: DraftSnapshot): boolean {
  let textChanged = false;
  for (const channel of CHANNELS) {
    const [live, versions] = channelDrafts(into, channel);
    const [saved, savedVersions] = channelDrafts(source, channel);
    for (const [key, version] of Object.entries(savedVersions)) {
      const current = Object.hasOwn(versions, key) ? versions[key]! : Object.hasOwn(live, key) ? 0 : -1;
      if (version <= current) continue;
      versions[key] = version;
      const text = saved[key];
      textChanged ||= (live[key] ?? "") !== (text ?? "");
      if (text === undefined) delete live[key];
      else live[key] = text;
    }
  }
  return textChanged;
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

  private keepClear(key: string, channel: DraftChannel, memberKey: string, version: number): boolean {
    if (key.startsWith(PROVISIONAL_PREFIX)) return true;
    // Keep no independent tombstone history: only protect against a matching slot
    // in an older, still-cached provisional draft for this board name.
    const board = key.slice(key.lastIndexOf("\u0000"));
    for (const parked of this.entries.values()) {
      if (!parked.key.startsWith(PROVISIONAL_PREFIX) || !parked.key.endsWith(board)
        || (parked.confirmedKey !== undefined && parked.confirmedKey !== key)) continue;
      const older = channelDrafts(parked.snapshot, channel)[1][memberKey];
      if (older !== undefined && older < version) return true;
    }
    return false;
  }

  private cache(key: string, snapshot: DraftSnapshot, registry: PendingDraftRegistry | undefined): CachedDrafts {
    const cached: CachedDrafts = {
      key, snapshot, registry,
      keepClear: (channel, memberKey, version) => this.keepClear(key, channel, memberKey, version),
      forget: () => { if (this.entries.get(key) === cached) this.drop(key); },
    };
    return cached;
  }

  stow(key: string | null | undefined, fields: DraftFields): boolean {
    if (!key) return false;
    const registry = pendingRegistry(fields);
    const snapshot = captureDrafts(fields, key, (channel, memberKey, version) => this.keepClear(key, channel, memberKey, version));
    const cached = snapshot && this.cache(key, snapshot, registry);
    if (registry) {
      for (const [entry, transaction] of registry.pending) {
        if (transaction.boardKey !== key) continue;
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
    if (cached) this.entries.set(key, cached);
    if (!key.startsWith(PROVISIONAL_PREFIX)) this.mergeParked(key);
    const stored = this.entries.has(key);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    return stored;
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

  /** Promote a proven binding in place, keeping newer provisional edits and sends. */
  confirm(from: string | null, to: string | null, fields: DraftFields): boolean {
    if (!from?.startsWith(PROVISIONAL_PREFIX) || !to || to.startsWith(PROVISIONAL_PREFIX)) return false;
    const cached = this.entries.get(to);
    const textChanged = cached ? mergeDrafts(fields, cached.snapshot) : false;
    const registry = pendingRegistry(fields);
    if (registry) {
      for (const [entry, transaction] of registry.pending) {
        const wins = channelDrafts(fields, entry.channel)[1][entry.memberKey] === entry.draftToken;
        if (transaction.cached === null && transaction.boardKey === from) {
          if (wins) transaction.boardKey = to;
          else registry.pending.delete(entry);
        } else if (cached && transaction.cached === cached && wins) {
          transaction.cached = null;
        }
      }
    }
    this.drop(from);
    this.drop(to); // Superseded cached slots (including sends) cannot return.
    return textChanged;
  }

  /** The caller proved this parked token's binding. Do not modify any live draft maps. */
  confirmParked(from: string, to: string | null, active: string | null): void {
    if (!from.startsWith(PROVISIONAL_PREFIX) || !to || to.startsWith(PROVISIONAL_PREFIX) || from === active) return;
    const parked = this.entries.get(from);
    if (!parked || parked.confirmedKey !== undefined) return;
    parked.confirmedKey = to;
    // If that board is already open, leave its live text alone. Its next stow
    // merges against the authoritative live snapshot instead of an older copy.
    if (to !== active) this.mergeParked(to);
  }

  private mergeParked(key: string): void {
    const parked = [...this.entries.values()].filter(cached => cached.confirmedKey === key);
    if (!parked.length) return;
    const old = this.entries.get(key);
    const snapshot = old?.snapshot ?? emptySnapshot();
    const registry = old?.registry ?? parked.find(cached => cached.registry)?.registry;
    for (const source of parked) mergeDrafts(snapshot, source.snapshot);
    const merged = this.cache(key, snapshot, registry);
    const pendingVersions = new Set<number>();
    if (registry) {
      for (const [entry, transaction] of registry.pending) {
        if (!transaction.cached || (transaction.cached !== old && !parked.includes(transaction.cached))) continue;
        if (channelDrafts(snapshot, entry.channel)[1][entry.memberKey] !== entry.draftToken) continue;
        transaction.cached = merged;
        transaction.boardKey = key;
        pendingVersions.add(entry.draftToken);
      }
    }
    for (const source of parked) this.drop(source.key);
    this.drop(key);
    for (const channel of CHANNELS) {
      const [map, versions] = channelDrafts(snapshot, channel);
      for (const [memberKey, version] of Object.entries(versions)) {
        if (!Object.hasOwn(map, memberKey) && !pendingVersions.has(version) && !merged.keepClear(channel, memberKey, version)) {
          delete versions[memberKey];
        }
      }
    }
    if (hasVersions(snapshot)) this.entries.set(key, merged);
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

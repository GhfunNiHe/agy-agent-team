// P2-12: the open detail must track the latest revision without destroying the
// reader's place. This module keeps that decision and the Diff de-duplication
// pure so it can be regression-tested without a browser.

/** Identity + data stamp for the detail render. Focus is deliberately absent. */
export function detailSignature(key: string, entity: unknown, extras: readonly unknown[]): string {
  return JSON.stringify([key, entity, ...extras]);
}

/**
 * Re-render whenever the selection identity or its snapshot data changes.
 * A focused editor must not freeze the rest of the panel (the old P2-12 bug),
 * so focus never participates in this decision.
 */
export function detailNeedsRender(
  previousKey: string,
  key: string,
  previousSignature: string,
  signature: string,
  force = false,
): boolean {
  if (force) return true;
  return previousKey !== key || previousSignature !== signature;
}

/** Workspace + board scope so same-named IDs in two projects or boards cannot share cached results. */
export interface DiffScope {
  workspaceRoot?: string | null;
  boardId?: string | null;
  /** Session/board generation; absent keeps the legacy workspace+board key shape. */
  generation?: number;
}

/** Scope prefix for Diff cache keys and their per-task pruning. */
export function diffScopePrefix(scope?: DiffScope): string {
  if (!scope) return "";
  const identity: Array<string | number> = [scope.workspaceRoot ?? "", scope.boardId ?? ""];
  if (scope.generation !== undefined) identity.push(scope.generation);
  return JSON.stringify(identity) + "|";
}

type DiffTask = { id: string; revision: number };
type DiffPayload = Record<string, unknown>;

/** Preserve legacy summary keys. A file key also includes its exact, case-sensitive path. */
export function diffCacheKey(task: DiffTask, fallback = false, scope?: DiffScope, filePath?: string): string {
  const summary = diffScopePrefix(scope) + task.id + "@" + String(task.revision) + (fallback ? "+workspace" : "");
  return filePath === undefined ? summary : summary + "@" + JSON.stringify(filePath);
}

/** A late Diff reply may only paint over the body it was requested for. */
export function diffResultApplies(requestedKey: string, currentKey: string | null | undefined): boolean {
  return currentKey !== null && currentKey !== undefined && requestedKey === currentKey;
}

/** Old summary replies predate identity fields. Single-file replies must echo all three. */
export function diffResponseMatches(task: DiffTask, payload: DiffPayload, filePath?: string): boolean {
  if (payload.file_path !== filePath) return false;
  if (filePath !== undefined) return payload.task_id === task.id && payload.revision === task.revision;
  return (payload.task_id === undefined || payload.task_id === task.id)
    && (payload.revision === undefined || payload.revision === task.revision);
}

/** A file may not silently switch from the displayed worktree to the main checkout. */
export function diffSourceMatches(summary: DiffPayload, file: DiffPayload): boolean {
  if (summary.worktree === undefined && summary.worktree_path === undefined) return true; // legacy summary
  return summary.worktree === file.worktree && summary.worktree_path === file.worktree_path;
}

/** Only the mounted detail may commit a reply, including after A → B → A. */
export function createDiffCache() {
  const entries = new Map<string, DiffPayload>();
  return {
    clear() { entries.clear(); },
    get(key: string) { return entries.get(key); },
    async load(key: string, current: () => boolean, request: () => Promise<DiffPayload>,
      validate?: (payload: DiffPayload) => void): Promise<DiffPayload | null> {
      if (!current()) return null;
      const cached = entries.get(key);
      try {
        const payload = cached ?? await request();
        if (!current()) return null;
        validate?.(payload);
        if (cached || payload.partial === true || payload.available === false) return payload;
        // Each file may hold 64 KiB. Bound memory even when visiting many revisions.
        if (entries.size >= 64) entries.delete(entries.keys().next().value!);
        entries.set(key, payload);
        return payload;
      } catch (error) {
        if (!current()) return null;
        if (cached) entries.delete(key);
        throw error;
      }
    },
  };
}

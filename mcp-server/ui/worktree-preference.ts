/**
 * Local-only preference for the optional manual Worktree merge controls.
 * It never leaves the browser: no server tool, workspace file or board setting is touched.
 */
export const MANUAL_WORKTREE_KEY = "agent-team.manual-worktree-merge";
export const MANUAL_WORKTREE_EVENT = "agent-team:manual-worktree-changed";

/** Strict parse: only the literal stored string "true" enables the advanced controls. */
export function parseManualWorktreePreference(raw: string | null | undefined): boolean {
  return raw === "true";
}

function safeStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    /* Storage access can be denied by the host; treat it as unavailable. */
    return null;
  }
}

export function readManualWorktreePreference(storage: Storage | null = safeStorage()): boolean {
  if (storage === null) return false;
  try {
    return parseManualWorktreePreference(storage.getItem(MANUAL_WORKTREE_KEY));
  } catch {
    return false;
  }
}

/** Returns false when the host rejects storage, so callers can degrade to an in-memory value. */
export function writeManualWorktreePreference(enabled: boolean, storage: Storage | null = safeStorage()): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(MANUAL_WORKTREE_KEY, enabled ? "true" : "false");
    return true;
  } catch {
    return false;
  }
}

/** Let the coordinator re-render chrome and open detail drawers from one documented event. */
export function notifyManualWorktreeChanged(target?: Document | null): void {
  const doc = target === undefined ? (typeof document === "undefined" ? null : document) : target;
  if (doc === null) return;
  try {
    doc.dispatchEvent(new Event(MANUAL_WORKTREE_EVENT));
  } catch {
    /* Notification is best-effort; never break the preference toggle. */
  }
}

export type ManualWorktreeListener = (enabled: boolean) => void;

export interface ManualWorktreeWatchOptions {
  window?: Window | null;
  document?: Document | null;
}

/**
 * Mirror the preference across windows/tabs. A removed key (or `storage.clear()`) falls
 * back to the default-off value, and every accepted change re-notifies the coordinator.
 * Returns a disposer to remove the listener when the page is torn down.
 */
export function watchManualWorktreePreference(
  listener: ManualWorktreeListener,
  options: ManualWorktreeWatchOptions = {},
): () => void {
  const win = options.window === undefined ? (typeof window === "undefined" ? null : window) : options.window;
  const doc = options.document === undefined ? (typeof document === "undefined" ? null : document) : options.document;
  if (win === null) return () => undefined;
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MANUAL_WORKTREE_KEY) return;
    listener(parseManualWorktreePreference(event.newValue));
    notifyManualWorktreeChanged(doc);
  };
  win.addEventListener("storage", onStorage as EventListener);
  return () => {
    win.removeEventListener("storage", onStorage as EventListener);
  };
}

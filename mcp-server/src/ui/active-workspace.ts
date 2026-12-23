import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ConfigFiles, isJsonObject } from "../state-files.js";

export interface ActiveWorkspace {
  workspace_root: string;
  conversation_id?: string;
  updated_at: string;
}

const ACTIVE_WORKSPACE_FILE = "active-workspace.json";

export function sameWorkspace(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function canonicalDir(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/** True when `candidate` lives inside the OS temporary directory (e.g., throwaway test dirs). */
export function isTempWorkspacePath(candidate: string): boolean {
  const roots = new Set<string>();
  for (const raw of [tmpdir(), process.env.TEMP, process.env.TMP]) {
    if (typeof raw === "string" && raw.trim().length > 0) roots.add(canonicalDir(raw));
  }
  const target = canonicalDir(candidate);
  for (const tempRoot of roots) {
    const compareRoot = process.platform === "win32" ? tempRoot.toLowerCase() : tempRoot;
    const compareTarget = process.platform === "win32" ? target.toLowerCase() : target;
    if (compareTarget === compareRoot) return true;
    const rel = relative(compareRoot, compareTarget);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
  }
  return false;
}

export function readActiveWorkspace(home?: string, onUncertain?: () => void): ActiveWorkspace | null {
  try {
    const raw = new ConfigFiles("global", undefined, home).read(ACTIVE_WORKSPACE_FILE);
    if (raw === null) return null;
    if (!isJsonObject(raw) || typeof raw.workspace_root !== "string" || typeof raw.updated_at !== "string") { onUncertain?.(); return null; }
    const root = raw.workspace_root.trim();
    if (root.length === 0 || root.length > 4096 || !isAbsolute(root)) { onUncertain?.(); return null; }
    const at = Date.parse(raw.updated_at);
    if (!Number.isFinite(at)) { onUncertain?.(); return null; }
    const conversationId = typeof raw.conversation_id === "string" && raw.conversation_id.trim().length > 0 && raw.conversation_id.trim().length <= 256
      ? raw.conversation_id.trim()
      : undefined;
    return {
      workspace_root: root,
      ...(conversationId === undefined ? {} : { conversation_id: conversationId }),
      updated_at: new Date(at).toISOString(),
    };
  } catch {
    onUncertain?.();
    return null;
  }
}

export async function rememberActiveWorkspace(
  workspaceRoot: string,
  options: { conversationId?: string; home?: string } = {},
): Promise<void> {
  try {
    const trimmed = typeof workspaceRoot === "string" ? workspaceRoot.trim() : "";
    if (trimmed.length === 0 || trimmed.length > 4096 || !isAbsolute(trimmed)) return;
    const conv = typeof options.conversationId === "string" && options.conversationId.trim().length > 0 && options.conversationId.trim().length <= 256
      ? options.conversationId.trim()
      : undefined;
    const incomingTemp = isTempWorkspacePath(trimmed);
    await new ConfigFiles("global", undefined, options.home).update(ACTIVE_WORKSPACE_FILE, (previous) => {
      const prevRoot = typeof previous.workspace_root === "string" ? previous.workspace_root.trim() : "";
      if (incomingTemp && prevRoot.length > 0 && isAbsolute(prevRoot) && !isTempWorkspacePath(prevRoot)) {
        return previous;
      }
      return {
        workspace_root: trimmed,
        ...(conv === undefined ? {} : { conversation_id: conv }),
        updated_at: new Date().toISOString(),
      };
    });
  } catch { /* A preference file failure must not undo a committed hook or board operation. */ }
}

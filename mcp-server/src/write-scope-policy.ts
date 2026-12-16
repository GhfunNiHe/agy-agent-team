/**
 * Shared write-scope policy for the current board's artifact directory (v0.6.1).
 *
 * A board's long findings, logs and handoff files live below
 * `.agent-team/artifacts/<board_id>/`, which SKILL.md recommends as the artifact path.
 * Three independent gates decide whether a task's write_scopes cover a write, and all
 * of them must recognize exactly that one directory for exactly the current board:
 * - external inherit-mode writes (`writeAllowedByClaimedTask` in external/runtime.ts),
 * - the native `check-write-scope` PreToolUse hook,
 * - worktree merge preflight (`out_of_scope_files` in worktree-merge.ts).
 *
 * This predicate is deliberately pure and narrow. It only widens an artifact *file*
 * below `.agent-team/artifacts/<current board>/`. It never authorizes the directory
 * itself, another board, reserved board ids, protected segments such as `.git`,
 * credential-shaped file names, absolute paths or any path traversal. Callers keep
 * their own realpath, symbolic-link, hard-link and read-only checks.
 */
import { normalizeBoardId } from "./types.js";

/** Directory names that hold team state, history or version control data. */
export const PROTECTED_SEGMENTS: readonly string[] = Object.freeze([".agent-team", ".git", ".svn", ".hg", ".ssh"]);

/** File names that conventionally carry credentials or model configuration. */
export const PROTECTED_FILE_PATTERN =
  /^(?:\.env(?:\..*)?|.*\.env|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.keystore|.*\.jks|.*\.ppk|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.npmrc|.*\.netrc|_netrc|.*\.pypirc|.*\.git-credentials|.*\.htpasswd|credentials|credentials\.json|secrets\.json|secrets\.ya?ml)$/iu;

/**
 * Legacy board metadata file names. A directory below `.agent-team/artifacts/` that
 * already contains one of them is a legacy board, not user artifact space.
 */
export const BOARD_METADATA_FILES: readonly string[] = Object.freeze([
  "journal.jsonl",
  "activity.json",
  "archive.json",
]);

/**
 * Directory ids below `.agent-team/artifacts/` that never denote user artifact space:
 * a legacy board may itself be named `artifacts`, and its member data must never become
 * reachable through a new board named `external`, `transcripts`, `spill`, ...
 */
export const RESERVED_ARTIFACT_DIRECTORY_IDS: ReadonlySet<string> = new Set([
  "artifacts",
  "external",
  "transcripts",
  "spill",
  ...BOARD_METADATA_FILES,
  ...BOARD_METADATA_FILES.map((name) => name + ".lock"),
]);

/**
 * Splits a plain workspace-relative path, or null when it is not one. Absolute,
 * drive-qualified, empty, `.` and `..` components are refused before any file access.
 */
function relativeSegments(relativePath: string): string[] | null {
  let normalized = relativePath.replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.length === 0) return null;
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return null;
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
  }
  return segments;
}

/**
 * True only for a file below `.agent-team/artifacts/<boardId>/` of the current board.
 * The directory itself (no file segment) and reserved directory ids are refused.
 */
export function isBoardArtifactRelativePath(boardId: string | undefined, relativePath: string): boolean {
  if (typeof boardId !== "string") return false;
  try {
    if (normalizeBoardId(boardId) !== boardId) return false;
  } catch {
    return false;
  }
  if (RESERVED_ARTIFACT_DIRECTORY_IDS.has(boardId.toLowerCase())) return false;
  const segments = relativeSegments(relativePath);
  if (segments === null) return false;
  // A real artifact file needs at least one segment below the board directory.
  if (segments.length <= 3) return false;
  if (segments[0] !== ".agent-team" || segments[1] !== "artifacts" || segments[2] !== boardId) return false;
  for (const segment of segments.slice(1)) {
    if (PROTECTED_SEGMENTS.includes(segment.toLowerCase())) return false;
    if (PROTECTED_FILE_PATTERN.test(segment)) return false;
  }
  return true;
}


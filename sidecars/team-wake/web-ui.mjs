/**
 * Sidecar Aux Pane Web UI (v0.4.0 M2).
 *
 * One small loopback-only HTTP + SSE server that lets the very same
 * `dist/ui/task-board.html` that the MCP Apps host renders run as a standalone
 * full-page Web UI (the Antigravity Aux Pane) on `http://127.0.0.1:<port>`.
 *
 * Design rules:
 * - loopback only: the listener is always `127.0.0.1` (or `::1`), a cross-origin
 *   `Origin` on the mutating endpoint is refused, and no other host is ever
 *   accepted, so the board surface is never exposed to the network;
 * - no duplicated business logic: every tool call is delegated to the bundled
 *   `dist/sidecar/web-bridge.cjs` (`createSidecarWebBridge`), which reuses the
 *   exact modules the MCP server uses, so the HTTP UI and the MCP App cannot
 *   drift;
 * - no third-party dependencies: only Node built-ins (`node:http`, `node:fs`,
 *   `node:module` `createRequire`, `node:path`, `node:url`);
 * - redacted errors only: a failed tool call becomes a small TeamError-shaped
 *   envelope, never a raw stack, never a credential;
 * - resilient change detection: `fs.watch` is used where the platform supports
 *   it, and a light stat/mtime poll always runs underneath, so incremental SSE
 *   events also work on Windows where directory watching can be delayed.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync, watch } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Default board state directory, relative to a workspace root. */
const DEFAULT_STATE_DIR = ".agent-team";
/** Built UI bundle, resolved relative to `sidecars/team-wake/`. */
const DEFAULT_HTML_PATH = fileURLToPath(new URL("../../dist/ui/task-board.html", import.meta.url));
/** Bundled web bridge, resolved relative to `sidecars/team-wake/`. */
const DEFAULT_BRIDGE_PATH = fileURLToPath(new URL("../../dist/sidecar/web-bridge.cjs", import.meta.url));
const DEFAULT_POLL_MS = 1500;
const DEFAULT_HEARTBEAT_MS = 20_000;
/** Largest accepted `POST /api/tool` JSON body (avatar PNG uploads fit). */
const MAX_TOOL_BODY_BYTES = 512 * 1024;
/** Largest accepted UI bundle. */
const MAX_HTML_BYTES = 32 * 1024 * 1024;
/** Longest accepted request target. */
const MAX_TARGET_CHARS = 8192;
/** Upper bound of directory entries fingerprinted per poll. */
const MAX_DIRECTORY_ENTRIES = 512;
const DIRECTORY_STAT_CONCURRENCY = 64;
/** Upper bound of concurrent live event streams. */
const MAX_SSE_CLIENTS = 64;
/** Upper bound of workspace roots forwarded from one request. */
const MAX_WORKSPACE_ROOTS = 10;
const MAX_TEXT_CHARS = 400;
const MAX_VALUE_DEPTH = 4;
const MAX_CONTAINER_ITEMS = 64;
const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MEMBER_ID = /^(?:ext:|native:)?[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const TEAM_ERROR_CODE = /^TEAM_[A-Z0-9_]{1,64}$/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
// Compatibility only for the read-only, workspace-free Aux Pane event stream.
const AUX_PANE_ORIGIN = "vscode-webview://antigravity-aux-pane";
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const HAS_CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** A bounded, single-line, credential-free rendering of untrusted text. */
function redactText(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  return value
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/giu, "$1[redacted]")
    .replace(/\b(authorization|cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password)(["']?\s*[:=]\s*["']?)(?!Bearer\s)[^\s,;"']{4,}/giu, "$1$2[redacted]")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

const SENSITIVE_KEY = /token|secret|password|authorization|cookie|api[-_]?key/iu;

/** Bounded, redacted JSON clone used only for the error `details` envelope. */
function sanitizeValue(value, depth = 0) {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (depth >= MAX_VALUE_DEPTH) return null;
  if (Array.isArray(value)) return value.slice(0, MAX_CONTAINER_ITEMS).map((item) => sanitizeValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const record = {};
    for (const [key, item] of Object.entries(value).slice(0, MAX_CONTAINER_ITEMS)) {
      record[redactText(key).slice(0, 64) || "value"] = SENSITIVE_KEY.test(key) ? "[redacted]" : sanitizeValue(item, depth + 1);
    }
    return record;
  }
  return undefined;
}

/** TeamError-shaped envelope: code, message and optional redacted details. */
function errorEnvelope(error) {
  const code = typeof error?.code === "string" && TEAM_ERROR_CODE.test(error.code)
    ? error.code : "TEAM_INTERNAL_ERROR";
  const raw = typeof error?.message === "string" && error.message.length > 0
    ? error.message : "The tool call failed.";
  const details = error?.details === undefined ? undefined : sanitizeValue(error.details);
  const envelope = { code, message: redactText(raw) || "The tool call failed." };
  if (details !== undefined && details !== null && typeof details === "object") envelope.details = details;
  return envelope;
}

function invalidArgument(message, statusCode = 400) {
  const error = new Error(message);
  error.code = "TEAM_INVALID_ARGUMENT";
  error.statusCode = statusCode;
  return error;
}

function normalizeInteger(value, fallback, min, max, label) {
  if (value === undefined || value === null) return fallback;
  const numeric = typeof value === "number" ? value
    : typeof value === "string" && value.trim().length > 0 ? Number(value.trim()) : Number.NaN;
  if (!Number.isSafeInteger(numeric) || numeric < min || numeric > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return numeric;
}

/** The listener never leaves the loopback interface, whatever the caller asks. */
function normalizeHost(value) {
  if (value === undefined || value === null) return "127.0.0.1";
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!LOOPBACK_HOSTS.has(text)) {
    throw new Error("The Sidecar web UI can only bind to a loopback address (127.0.0.1 or ::1).");
  }
  return text === "localhost" ? "127.0.0.1" : text;
}

// The HTTP client uses window.location.origin. Never grant RPC access to an
// opaque origin or to a different loopback authority on the same port.
function isAllowedOrigin(origin, hostHeader) {
  return origin === `http://${hostHeader.toLowerCase()}`;
}

function isAllowedHostHeader(value, port) {
  if (!value || !Number.isSafeInteger(port) || port <= 0) return false;
  const lower = value.toLowerCase();
  return lower === `127.0.0.1:${port}`
    || lower === `localhost:${port}`
    || lower === `[::1]:${port}`;
}

/** Absolute path of a workspace query value, or `undefined` when it is unusable. */
function normalizeWorkspaceRoot(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0 || text.length > 4096 || HAS_CONTROL_CHARACTER.test(text)) return undefined;
  if (!isAbsolute(text)) return undefined;
  try { return resolvePath(text); } catch { return undefined; }
}

/** Splits a raw request target without trusting the client's encoding. */
function parseTarget(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_TARGET_CHARS) return null;
  if (!rawUrl.startsWith("/")) return null;
  const hashIndex = rawUrl.indexOf("#");
  const withoutHash = hashIndex < 0 ? rawUrl : rawUrl.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  return {
    rawPath: queryIndex < 0 ? withoutHash : withoutHash.slice(0, queryIndex),
    searchParams: new URLSearchParams(queryIndex < 0 ? "" : withoutHash.slice(queryIndex + 1)),
  };
}

/** `/member/<boardId>/<memberId>`; `null` when the path is not a member route. */
function parseMemberPath(rawPath) {
  if (rawPath === "/member" || rawPath === "/member/") {
    return { error: "A board id and a member id are required." };
  }
  if (!rawPath.startsWith("/member/")) return null;
  const segments = rawPath.slice("/member/".length).split("/");
  if (segments.length !== 2) return { error: "The member route must be /member/<boardId>/<memberId>." };
  const decoded = [];
  for (const segment of segments) {
    if (segment.length === 0 || segment.length > 1024) {
      return { error: "The member route contains an empty or overlong identifier." };
    }
    try { decoded.push(decodeURIComponent(segment)); }
    catch { return { error: "The member route contains malformed percent-encoding." }; }
  }
  const boardId = decoded[0];
  const memberId = decoded[1];
  if (typeof boardId !== "string" || !BOARD_ID.test(boardId)) {
    return { error: "boardId must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}." };
  }
  if (typeof memberId !== "string" || !MEMBER_ID.test(memberId)) {
    return { error: "memberId must match [A-Za-z0-9][A-Za-z0-9._:-]{0,127}." };
  }
  return { boardId, memberId };
}

/** Names inside a directory, used to detect that the board list changed. */
async function directoryNames(directory) {
  if (directory === undefined) return "";
  try {
    const names = (await readdir(directory)).sort();
    if (names.length > MAX_DIRECTORY_ENTRIES) return `${names.slice(0, MAX_DIRECTORY_ENTRIES).join("|")}|+more`;
    return names.join("|");
  } catch { return ""; }
}

/** `size:mtime` fingerprint of a single file (e.g. global recent-boards.json). */
async function fileSignature(filePath) {
  if (filePath === undefined) return "missing";
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return "missing";
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch { return "missing"; }
}

/** `name:size:mtime` fingerprint of a directory, used to detect board writes. */
async function directorySignature(directory) {
  if (directory === undefined) return "missing";
  let names;
  try { names = (await readdir(directory)).sort(); }
  catch { return "missing"; }
  const parts = [];
  const count = Math.min(names.length, MAX_DIRECTORY_ENTRIES);
  for (let start = 0; start < count; start += DIRECTORY_STAT_CONCURRENCY) {
    const batch = names.slice(start, Math.min(start + DIRECTORY_STAT_CONCURRENCY, count));
    parts.push(...await Promise.all(batch.map(async (name) => {
      try {
        const info = await stat(join(directory, name));
        return `${name}:${info.size}:${Math.trunc(info.mtimeMs)}`;
      } catch { return `${name}:?`; }
    })));
  }
  if (names.length > MAX_DIRECTORY_ENTRIES) parts.push("+more");
  return parts.join("|");
}

/** Reads one bounded JSON request body. */
function readJsonBody(req, limit) {
  return new Promise((yes, no) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      no(invalidArgument("Request body is larger than " + limit + " bytes.", 413));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => { if (settled) return; settled = true; chunks.length = 0; no(error); };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(invalidArgument("Request body is larger than " + limit + " bytes.", 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim().length === 0) { yes(null); return; }
      try { yes(JSON.parse(text)); }
      catch { no(invalidArgument("Request body must be valid JSON.")); }
    });
    req.on("error", () => fail(invalidArgument("Could not read the request body.")));
    req.on("close", () => { if (!settled) fail(invalidArgument("The request was closed before it completed.")); });
  });
}

/**
 * Creates the Aux Pane HTTP/SSE server.
 *
 * @param {object} [options]
 * @param {number} [options.port] Port to bind; `0` (default) picks a free port.
 * @param {"127.0.0.1"|"::1"} [options.host] Loopback listener; anything else throws.
 * @param {string} [options.htmlPath] UI bundle, defaults to `dist/ui/task-board.html`.
 * @param {string} [options.bridgePath] Bridge bundle, defaults to `dist/sidecar/web-bridge.cjs`.
 * @param {object} [options.bridge] Already-created bridge (tests); skips `createRequire`.
 * @param {string} [options.stateDir] Board state directory name, defaults to `.agent-team`.
 * @param {string} [options.home] Home directory forwarded to the bridge.
 * @param {object} [options.env] Environment forwarded to the bridge.
 * @param {string} [options.brainDir] Antigravity brain directory forwarded to the bridge.
 * @param {number} [options.pollMs] Poll interval of change detection.
 * @param {number} [options.heartbeatMs] SSE comment heartbeat interval.
 */

const MAX_HOST_THEME_BYTES = 256n * 1024n;
const MAX_HOST_THEME_CACHE_ENTRIES = 64;
// NTFS can coalesce rapid writes even though stat exposes nanosecond fields.
// Don't keep a reusable entry for a file read within this short write window.
const WINDOWS_FILE_SETTLE_MS = process.platform === "win32" ? 32 : 0;
const hostThemeFileCache = new Map();
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const LIGHT_THEME_NAME = /\b(?:light|day|latte|dawn|snow|paper|porcelain|ivory|alabaster|solarized\s*light|quiet\s*light|github\s*light|hc[-_\s]*light)\b/iu;
const DARK_THEME_NAME = /\b(?:dark|night|mocha|dracula|monokai|obsidian|midnight|abyss|nord|tokyo\s*night|one\s*dark|hc[-_\s]*black)\b/iu;

function normalizeHexColor(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!HEX_COLOR.test(trimmed)) return undefined;
  if (trimmed.length === 4) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.slice(0, 7).toLowerCase();
}

function themeFromHex(hex) {
  const normalized = normalizeHexColor(hex);
  if (normalized === undefined) return undefined;
  const r = parseInt(normalized.slice(1, 3), 16);
  const g = parseInt(normalized.slice(3, 5), 16);
  const b = parseInt(normalized.slice(5, 7), 16);
  const linear = (byte) => {
    const c = byte / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return (0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)) < 0.179 ? "dark" : "light";
}

function themeFromName(value) {
  if (typeof value !== "string") return undefined;
  const t = value.trim().toLowerCase();
  if (t.length === 0) return undefined;
  if (t === "light" || t === "vs" || t === "hc-light" || t === "vscode-light" || t === "vscode-high-contrast-light") return "light";
  if (t === "dark" || t === "vs-dark" || t === "hc-black" || t === "vscode-dark" || t === "vscode-high-contrast") return "dark";
  if (LIGHT_THEME_NAME.test(t) && !DARK_THEME_NAME.test(t)) return "light";
  if (DARK_THEME_NAME.test(t) && !LIGHT_THEME_NAME.test(t)) return "dark";
  return undefined;
}

function stripJsonc(text) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) { escape = false; }
      else if (ch === "\\") { escape = true; }
      else if (ch === "\"") { inString = false; }
      continue;
    }
    if (ch === "\"") { inString = true; out += ch; continue; }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function parseHostThemeFile(text, source, mtimeNs) {
  try {
    const parsed = JSON.parse(source === "settings.json" ? stripJsonc(text) : text);
    if (parsed === null || typeof parsed !== "object") return null;
    let theme;
    let background;
    if (source === "storage.json") {
      background = normalizeHexColor(
        parsed.themeBackground ?? parsed.windowsState?.lastActiveWindow?.uiState?.themeBackground,
      );
      theme = themeFromName(parsed.theme) ?? themeFromHex(background);
    } else if (source === "settings.json") {
      if (parsed["window.autoDetectColorScheme"] === true) return null;
      theme = themeFromName(parsed["workbench.colorTheme"]);
    } else {
      background = normalizeHexColor(parsed.hubSurfaceBackgroundColor);
      theme = themeFromName(
        parsed.theme ?? parsed.colorTheme ?? parsed.colorScheme ?? parsed.activeTheme ?? parsed.themeMode,
      ) ?? themeFromHex(background);
    }
    return theme === undefined ? null : { theme, background, source, mtimeNs };
  } catch { return null; /* ignore malformed JSON or JSONC */ }
}

function sameFileInfo(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function recentlyWritten(info) {
  return WINDOWS_FILE_SETTLE_MS > 0 && Date.now() - WINDOWS_FILE_SETTLE_MS
    <= Number((info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs) / 1_000_000n);
}

function themeFileCacheHit(filePath, info) {
  const cached = hostThemeFileCache.get(filePath);
  hostThemeFileCache.delete(filePath);
  if (cached === undefined || !sameFileInfo(cached.info, info)) return undefined;
  hostThemeFileCache.set(filePath, cached);
  return cached;
}

function cacheThemeSummary(filePath, source, info, bytes, recentWrite) {
  const summary = parseHostThemeFile(bytes.toString("utf8"), source, info.mtimeNs);
  if (!recentWrite) {
    hostThemeFileCache.set(filePath, { info, summary });
    if (hostThemeFileCache.size > MAX_HOST_THEME_CACHE_ENTRIES) {
      hostThemeFileCache.delete(hostThemeFileCache.keys().next().value);
    }
  }
  return summary;
}

function readHostThemeFile(filePath, source) {
  try {
    const info = statSync(filePath, { bigint: true });
    if (!info.isFile() || info.size <= 0n || info.size > MAX_HOST_THEME_BYTES) return null;
    const recentWrite = recentlyWritten(info);
    const cached = themeFileCacheHit(filePath, info);
    if (cached !== undefined) return cached.summary;
    const bytes = readFileSync(filePath);
    if (BigInt(bytes.length) !== info.size) return null;
    // Don't cache a read racing an in-place write or atomic replacement.
    const current = statSync(filePath, { bigint: true });
    if (!current.isFile() || !sameFileInfo(info, current)) return null;
    return cacheThemeSummary(filePath, source, info, bytes, recentWrite);
  } catch { return null; }
}

async function readHostThemeFileAsync(filePath, source) {
  try {
    const info = await stat(filePath, { bigint: true });
    if (!info.isFile() || info.size <= 0n || info.size > MAX_HOST_THEME_BYTES) return null;
    const recentWrite = recentlyWritten(info);
    const cached = themeFileCacheHit(filePath, info);
    if (cached !== undefined) return cached.summary;
    const bytes = await readFile(filePath);
    if (BigInt(bytes.length) !== info.size) return null;
    const current = await stat(filePath, { bigint: true });
    if (!current.isFile() || !sameFileInfo(info, current)) return null;
    return cacheThemeSummary(filePath, source, info, bytes, recentWrite);
  } catch { return null; }
}

function defaultAntigravityDataDirs() {
  const dirs = [];
  const add = (p) => {
    if (typeof p === "string" && p.trim().length > 0) {
      const resolved = resolvePath(p.trim());
      if (!dirs.includes(resolved)) dirs.push(resolved);
    }
  };
  add(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  add(process.env.ANTIGRAVITY_USER_DATA_DIR);
  const appData = process.env.APPDATA;
  if (appData) add(join(appData, "Antigravity"));
  const home = (() => { try { return homedir(); } catch { return ""; } })();
  if (home) {
    if (process.platform === "darwin") add(join(home, "Library", "Application Support", "Antigravity"));
    else if (process.platform === "win32") add(join(home, "AppData", "Roaming", "Antigravity"));
    else add(join(home, ".config", "Antigravity"));
  }
  return dirs;
}

function hostThemeFiles(customDirs) {
  const dirs = Array.isArray(customDirs) ? customDirs : defaultAntigravityDataDirs();
  return dirs.flatMap((dir) => [
    [resolvePath(dir, "User", "globalStorage", "storage.json"), "storage.json"],
    [resolvePath(dir, "User", "settings.json"), "settings.json"],
    [resolvePath(dir, "app_storage.json"), "app_storage.json"],
  ]);
}

function selectHostTheme(summaries) {
  const primary = [];
  const fallback = [];
  for (const summary of summaries) {
    if (summary !== null) (summary.source === "app_storage.json" ? fallback : primary).push(summary);
  }
  const pool = primary.length > 0 ? primary : fallback;
  if (pool.length === 0) return null;
  pool.sort((a, b) => a.mtimeNs === b.mtimeNs ? 0 : a.mtimeNs > b.mtimeNs ? -1 : 1);
  const winner = pool[0];
  let background = winner.background;
  if (background === undefined) {
    const matchingBg = pool.find((entry) => entry.theme === winner.theme && entry.background !== undefined);
    if (matchingBg !== undefined) background = matchingBg.background;
  }
  return {
    theme: winner.theme,
    ...(background === undefined ? {} : { background }),
    source: winner.source,
  };
}

/**
 * Detect Antigravity's live light/dark theme. Prefer the most recent editor
 * state (`storage.json` or `settings.json`) to the fallback `app_storage.json`.
 */
export function readHostTheme(customDirs) {
  return selectHostTheme(hostThemeFiles(customDirs).map(([path, source]) => readHostThemeFile(path, source)));
}

async function readStreamHostTheme(customDirs) {
  return selectHostTheme(await Promise.all(hostThemeFiles(customDirs).map(([path, source]) => readHostThemeFileAsync(path, source))));
}

export function createSidecarWebServer(options = {}) {
  const settings = options !== null && typeof options === "object" ? options : {};
  const host = normalizeHost(settings.host);
  const sessionToken = randomBytes(32).toString("hex");
  const tokenBytes = Buffer.from(sessionToken);
  const requestedPort = normalizeInteger(settings.port, 0, 0, 65535, "port");
  const pollMs = normalizeInteger(settings.pollMs, DEFAULT_POLL_MS, 25, 600_000, "pollMs");
  const heartbeatMs = normalizeInteger(settings.heartbeatMs, DEFAULT_HEARTBEAT_MS, 100, 3_600_000, "heartbeatMs");
  const htmlPath = settings.htmlPath === undefined ? DEFAULT_HTML_PATH : resolvePath(String(settings.htmlPath));
  const hostThemeDirs = Array.isArray(settings.hostThemeDirs) ? settings.hostThemeDirs : undefined;
  const bridgePath = settings.bridgePath === undefined
    ? DEFAULT_BRIDGE_PATH : resolvePath(String(settings.bridgePath));
  const stateDirOption = settings.stateDir === undefined ? DEFAULT_STATE_DIR : String(settings.stateDir);
  const bridgeOptions = {};
  for (const key of ["stateDir", "home", "env", "brainDir"]) {
    if (settings[key] !== undefined) bridgeOptions[key] = settings[key];
  }
  const effectiveHome = typeof settings.home === "string" && settings.home.trim().length > 0
    ? resolvePath(settings.home.trim())
    : homedir();
  const globalConfigDir = join(effectiveHome, ".gemini", "config", "agent-team");
  const recentBoardsPath = join(globalConfigDir, "recent-boards.json");
  const activeWorkspacePath = join(globalConfigDir, "active-workspace.json");
  const runtimeControlDir = join(globalConfigDir, "runtime-control");

  const clients = new Set();
  const streamGroups = new Map();
  let server;
  let bridge;
  let ownsBridge = false;
  let startedPort = 0;
  let closing = false;
  let htmlCache;

  function urlFor(port) {
    return host === "::1" ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`;
  }

  function stateDirectory(root) {
    if (root === undefined) return undefined;
    try { return resolvePath(root, stateDirOption); } catch { return undefined; }
  }

  /** Loads the bundled bridge once, through `createRequire` as the Sidecar contract expects. */
  async function resolveBridge() {
    if (settings.bridge !== undefined && settings.bridge !== null) return settings.bridge;
    let loaded;
    try {
      loaded = createRequire(import.meta.url)(bridgePath);
    } catch (error) {
      if (error?.code !== "ERR_REQUIRE_ESM" && error?.code !== "ERR_REQUIRE_ASYNC_MODULE") {
        throw new Error("Could not load the Sidecar web bridge: " + (redactText(String(error?.message ?? error)) || "unknown error") + ".");
      }
      // A stub bridge used by tests may be an ES module; the shipped bundle is CJS.
      loaded = await import(pathToFileURL(bridgePath).href);
    }
    const factory = typeof loaded?.createSidecarWebBridge === "function" ? loaded.createSidecarWebBridge
      : typeof loaded?.default?.createSidecarWebBridge === "function" ? loaded.default.createSidecarWebBridge
        : typeof loaded === "function" ? loaded : undefined;
    if (typeof factory !== "function") {
      throw new Error("The Sidecar web bridge does not export createSidecarWebBridge.");
    }
    const instance = factory(bridgeOptions);
    if (instance === null || typeof instance !== "object" || typeof instance.handleTool !== "function") {
      throw new Error("The Sidecar web bridge does not expose handleTool.");
    }
    ownsBridge = true;
    return instance;
  }

  /** Cached UI bundle; a rebuilt HTML file is picked up on its next request. */
  function taskBoardHtml() {
    const cached = htmlCache;
    htmlCache = undefined;
    try {
      const info = statSync(htmlPath, { bigint: true });
      if (!info.isFile() || info.size <= 0n || info.size > MAX_HTML_BYTES) return null;
      const recentWrite = recentlyWritten(info);
      if (!recentWrite && cached !== undefined && sameFileInfo(cached.info, info)) {
        htmlCache = cached;
        return cached.body;
      }
      // Cache the per-instance page, not a script. The static build remains untouched.
      const bytes = readFileSync(htmlPath);
      if (BigInt(bytes.length) !== info.size) return null;
      const current = statSync(htmlPath, { bigint: true });
      if (!current.isFile() || !sameFileInfo(info, current)) return null;
      const html = bytes.toString("utf8");
      if (!/<head>/iu.test(html)) return null;
      const body = Buffer.from(html.replace(/<head>/iu, `<head><meta name="agent-team-token" content="${sessionToken}">`));
      if (!recentWrite) htmlCache = { info, body };
      return body;
    } catch { return null; }
  }

  function sendText(res, status, text, extraHeaders) {
    const body = Buffer.from(text, "utf8");
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Length", body.length);
    for (const [name, value] of Object.entries(extraHeaders ?? {})) res.setHeader(name, value);
    res.end(body);
  }

  function sendJson(res, status, payload, extraHeaders) {
    let text;
    try { text = JSON.stringify(payload); }
    catch { text = JSON.stringify({ ok: false, error: { code: "TEAM_INTERNAL_ERROR", message: "The response could not be serialized." } }); }
    sendText(res, status, text, extraHeaders);
  }

  function sendFailure(res, status, error, extraHeaders) {
    sendJson(res, status, { ok: false, error: errorEnvelope(error) }, extraHeaders);
  }

  function sendHtml(res, method) {
    const body = taskBoardHtml();
    if (body === null) {
      sendFailure(res, 503, { code: "TEAM_UNAVAILABLE", message: "The Sidecar UI bundle is missing; run npm run build." });
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Length", body.length);
    if (method === "HEAD") { res.end(); return; }
    res.end(body);
  }

  function originHeaders(req) {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (origin.length === 0) return {};
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }

  function handleToolRequest(req, res) {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    const token = req.headers["x-agent-team-token"];
    if (!isAllowedOrigin(origin, req.headers.host) || typeof token !== "string"
      || Buffer.byteLength(token) !== tokenBytes.length || !timingSafeEqual(Buffer.from(token), tokenBytes)) {
      sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "Unauthorized Sidecar request." });
      return;
    }
    const headers = originHeaders(req);
    const contentType = typeof req.headers["content-type"] === "string"
      ? req.headers["content-type"].toLowerCase() : "";
    if (contentType.split(";", 1)[0].trim() !== "application/json") {
      sendFailure(res, 415, invalidArgument("Content-Type must be application/json.", 415), headers);
      return;
    }
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    void (async () => {
      let body;
      try { body = await readJsonBody(req, MAX_TOOL_BODY_BYTES); }
      catch (error) { sendFailure(res, error?.statusCode ?? 400, error, headers); return; }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        sendFailure(res, 400, invalidArgument("Expected a JSON object with a tool name."), headers);
        return;
      }
      const name = body.name;
      if (typeof name !== "string" || name.trim().length === 0 || name.length > 128) {
        sendFailure(res, 400, invalidArgument("name must be a non-empty string."), headers);
        return;
      }
      const args = body.arguments === undefined || body.arguments === null ? {} : body.arguments;
      if (typeof args !== "object" || Array.isArray(args)) {
        sendFailure(res, 400, invalidArgument("arguments must be an object."), headers);
        return;
      }
      const context = body.context === undefined || body.context === null ? {} : body.context;
      if (typeof context !== "object" || Array.isArray(context)) {
        sendFailure(res, 400, invalidArgument("context must be an object."), headers);
        return;
      }
      const workspaceRoots = [];
      const rawRoots = context.workspace_roots;
      if (rawRoots !== undefined) {
        if (!Array.isArray(rawRoots) || rawRoots.some((root) => typeof root !== "string")) {
          sendFailure(res, 400, invalidArgument("context.workspace_roots must be an array of strings."), headers);
          return;
        }
        for (const root of rawRoots.slice(0, MAX_WORKSPACE_ROOTS)) {
          const normalized = normalizeWorkspaceRoot(root);
          if (normalized !== undefined) workspaceRoots.push(normalized);
        }
      }
      const rawConversation = context.conversation_id;
      if (rawConversation !== undefined && rawConversation !== null && typeof rawConversation !== "string") {
        sendFailure(res, 400, invalidArgument("context.conversation_id must be a string."), headers);
        return;
      }
      const conversationId = typeof rawConversation === "string" && CONVERSATION_ID.test(rawConversation.trim())
        ? rawConversation.trim().toLowerCase() : undefined;
      if (bridge === undefined || typeof bridge.handleTool !== "function") {
        sendFailure(res, 503, { code: "TEAM_UNAVAILABLE", message: "The Sidecar web bridge is not ready." }, headers);
        return;
      }
      try {
        const result = await bridge.handleTool(name.trim(), args, {
          workspaceRoots,
          ...(conversationId === undefined ? {} : { conversationId }),
          signal: controller.signal,
        });
        let text;
        try { text = JSON.stringify({ ok: true, result: result === undefined ? null : result }); }
        catch {
          text = JSON.stringify({ ok: false, error: { code: "TEAM_INTERNAL_ERROR", message: "The tool result could not be serialized." } });
        }
        sendText(res, 200, text, headers);
      } catch (error) {
        sendJson(res, 200, { ok: false, error: errorEnvelope(error) }, headers);
      }
    })().catch(() => {
      if (!res.writableEnded) sendFailure(res, 500, { code: "TEAM_INTERNAL_ERROR", message: "The request could not be completed." });
    });
  }

  function stopClient(client) {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    const group = client.group;
    group.clients.delete(client);
    if (group.clients.size === 0) {
      streamGroups.delete(group.key);
      clearTimeout(group.pending);
      clearInterval(group.pollTimer);
      clearInterval(group.heartbeatTimer);
      group.pending = group.pollTimer = group.heartbeatTimer = undefined;
      for (const watcher of group.watchers) {
        try { watcher.close(); } catch { /* the directory may already be gone */ }
      }
      group.watchers.length = 0;
    }
    try { client.res.end(); } catch { /* the socket is already gone */ }
  }

  function writeEventChunk(client, chunk) {
    const { res } = client;
    if (client.closed || res.writableEnded || res.destroyed) return;
    try { res.write(chunk); }
    catch { stopClient(client); }
  }

  function sendEvent(client, event, data) {
    writeEventChunk(client, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function keepAuthorized(client) {
    if (client.closed) return false;
    if (client.authorized()) return true;
    // Refresh the selector without revealing anything about the revoked workspace.
    sendEvent(client, "boards_changed", { boards: [], global: true, at: new Date().toISOString() });
    stopClient(client);
    return false;
  }

  function createStreamGroup(key, workspaceRoot, boardId) {
    const group = {
      key, clients: new Set(), watchers: [], running: false, round: 0,
      pending: undefined, pollTimer: undefined, heartbeatTimer: undefined, check, schedule,
    };
    const state = stateDirectory(workspaceRoot);
    const boardDirectory = state === undefined || boardId === undefined ? undefined : join(state, boardId);

    async function check() {
      // Even when a native read is pending, a watcher or poll can revoke access.
      for (const client of group.clients) keepAuthorized(client);
      if (group.clients.size === 0 || group.running) return;
      clearTimeout(group.pending);
      group.pending = undefined;
      group.running = true;
      const round = ++group.round;
      try {
        const [snapshot, boards, activeWorkspaceSig, recentBoardsSig, runtimeControlSig] = await Promise.all([
          directorySignature(boardDirectory ?? state), directoryNames(state),
          fileSignature(activeWorkspacePath), fileSignature(recentBoardsPath), directorySignature(runtimeControlDir),
        ]);
        if (group.clients.size === 0) return;
        const globalBoards = `${activeWorkspaceSig}|${recentBoardsSig}|${runtimeControlSig}`;
        let at;
        let boardList;
        for (const client of group.clients) {
          if (!keepAuthorized(client) || client.joinedRound === round) continue;
          client.round = round;
          const firstObservation = client.snapshot === undefined;
          if (!firstObservation && snapshot !== client.snapshot && keepAuthorized(client)) {
            at ??= new Date().toISOString();
            sendEvent(client, "snapshot_changed", {
              workspace_root: workspaceRoot ?? null, board_id: boardId ?? null, at,
            });
          }
          const localChanged = client.boards !== undefined && boards !== client.boards;
          const globalChanged = client.globalBoards !== undefined && globalBoards !== client.globalBoards;
          if ((localChanged || globalChanged) && keepAuthorized(client)) {
            boardList ??= boards.split("|").filter((name) => BOARD_ID.test(name)).slice(0, MAX_DIRECTORY_ENTRIES);
            at ??= new Date().toISOString();
            sendEvent(client, "boards_changed", {
              workspace_root: workspaceRoot ?? null,
              boards: boardList,
              ...(globalChanged ? { global: true } : {}),
              at,
            });
          }
          client.snapshot = snapshot;
          client.boards = boards;
          client.globalBoards = globalBoards;
          // Once ready is observable, writes must be compared to this baseline, not absorbed by it.
          if (firstObservation) sendEvent(client, "ready", { ok: true });
        }

        let nativeJson;
        let nativeSignature;
        const readNative = workspaceRoot !== undefined && boardId !== undefined
          && typeof bridge?.readNativeSubagentActivity === "function";
        if (group.clients.size > 0 && readNative) {
          try {
            const activity = await bridge.readNativeSubagentActivity(workspaceRoot, boardId);
            if (group.clients.size === 0) return;
            try { nativeJson = JSON.stringify(Array.isArray(activity) ? activity : []); }
            catch { /* skip non-serializable activity */ }
            nativeSignature = nativeJson ?? "[]";
          } catch { /* keep the last good native snapshot */ }
        }
        if (group.clients.size === 0) return;
        const detectedTheme = await readStreamHostTheme(hostThemeDirs);
        if (group.clients.size === 0) return;
        const themeSignature = detectedTheme === null ? "" : `${detectedTheme.theme}|${detectedTheme.background ?? ""}`;
        let nativeAt;
        for (const client of group.clients) {
          // Reauthorize after the native/theme reads; joiners seed from their
          // next full round, never from an in-flight read.
          if (!keepAuthorized(client) || client.round !== round) continue;
          if (nativeSignature !== undefined) {
            if (client.native !== undefined && client.native !== nativeSignature && nativeJson !== undefined) {
              // Reuse the serialized activity; the conversation field is per client.
              nativeAt ??= JSON.stringify(new Date().toISOString());
              writeEventChunk(client, `event: native_activity\ndata: ${client.nativeScope},"activity":${nativeJson},"at":${nativeAt}}\n\n`);
            }
            client.native = nativeSignature;
          }
          if (detectedTheme !== null && themeSignature !== client.hostTheme && keepAuthorized(client)) {
            sendEvent(client, "host_theme", detectedTheme);
          }
          client.hostTheme = themeSignature;
        }
      } catch { /* a transient read failure keeps the last good snapshot */ }
      finally {
        group.running = false;
        // A joiner’s debounce can expire during this check; it still needs a fresh round.
        for (const client of group.clients) {
          if (client.joinedRound !== round) continue;
          schedule();
          break;
        }
      }
    }

    function schedule() {
      if (group.clients.size === 0 || group.pending !== undefined) return;
      group.pending = setTimeout(() => {
        group.pending = undefined;
        void check();
      }, 60);
      group.pending.unref?.();
    }

    for (const directory of new Set([state, boardDirectory, globalConfigDir, runtimeControlDir])) {
      if (directory === undefined) continue;
      try {
        const watcher = watch(directory, { persistent: false }, schedule);
        watcher.on("error", () => { /* polling covers a vanished directory */ });
        group.watchers.push(watcher);
      } catch { /* fs.watch is unavailable here: polling is authoritative anyway */ }
    }
    group.pollTimer = setInterval(() => { void check(); }, pollMs);
    group.pollTimer.unref?.();
    group.heartbeatTimer = setInterval(() => {
      for (const client of group.clients) {
        if (keepAuthorized(client)) writeEventChunk(client, ": ping\n\n");
      }
    }, heartbeatMs);
    group.heartbeatTimer.unref?.();
    return group;
  }

  function openEventStream(req, res, searchParams) {
    if (closing || clients.size >= MAX_SSE_CLIENTS) {
      sendFailure(res, 429, { code: "TEAM_UNAVAILABLE", message: "Too many live Sidecar UI connections." });
      return;
    }
    const requestedWorkspace = searchParams.get("workspace");
    const workspaceRoot = requestedWorkspace === null ? undefined : normalizeWorkspaceRoot(requestedWorkspace);
    if (requestedWorkspace !== null && workspaceRoot === undefined) {
      sendFailure(res, 400, invalidArgument("workspace must be an absolute path."));
      return;
    }
    const requestedBoard = searchParams.get("board_id");
    if (requestedBoard !== null && !BOARD_ID.test(requestedBoard)) {
      sendFailure(res, 400, invalidArgument("board_id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}."));
      return;
    }
    const boardId = requestedBoard === null ? undefined : requestedBoard;
    const authorized = () => {
      try { return workspaceRoot === undefined || bridge?.isWorkspaceAuthorized?.(workspaceRoot) === true; }
      catch { return false; }
    };
    if (!authorized()) {
      sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "This workspace is unavailable in the current app." });
      return;
    }
    const requestedConversation = searchParams.get("conversation_id");
    const conversationId = requestedConversation !== null && CONVERSATION_ID.test(requestedConversation.trim())
      ? requestedConversation.trim().toLowerCase() : undefined;

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    for (const [name, value] of Object.entries(originHeaders(req))) {
      res.setHeader(name, value);
    }

    // Conversation IDs affect only delivery, not which data is observed.
    const key = JSON.stringify([workspaceRoot, boardId]);
    let group = streamGroups.get(key);
    const first = group === undefined;
    if (first) {
      group = createStreamGroup(key, workspaceRoot, boardId);
      streamGroups.set(key, group);
    }
    const client = {
      res, authorized, group, closed: false, joinedRound: group.round, round: undefined,
      snapshot: undefined, boards: undefined, globalBoards: undefined, native: undefined, hostTheme: undefined,
      nativeScope: JSON.stringify({
        workspace_root: workspaceRoot, board_id: boardId, conversation_id: conversationId,
      }).slice(0, -1),
    };
    clients.add(client);
    group.clients.add(client);
    const close = () => stopClient(client);
    req.once("close", close);
    req.once("aborted", close);
    res.once("close", close);
    res.once("error", close);
    res.flushHeaders?.();
    // Seed each stream from its first shared observation without replaying it.
    if (first) void group.check();
    else group.schedule();
  }

  async function handleRequest(req, res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
    const target = parseTarget(req.url);
    if (target === null) {
      sendFailure(res, 400, invalidArgument("Malformed request target."));
      return;
    }
    const { rawPath, searchParams } = target;
    // Includes the token-bearing page and the preflight, before any disk access.
    if (!isAllowedHostHeader(req.headers.host, startedPort)) {
      sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "Invalid Sidecar host." });
      return;
    }

    if (rawPath === "/health") {
      if (method !== "GET" && method !== "HEAD") { sendFailure(res, 405, invalidArgument("Use GET /health.", 405)); return; }
      sendJson(res, 200, { ok: true, mode: "sidecar-aux-pane" });
      return;
    }

    if (rawPath === "/api/host-theme") {
      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        sendFailure(res, 405, invalidArgument("Use GET /api/host-theme.", 405));
        return;
      }
      const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
      if (origin && !isAllowedOrigin(origin, req.headers.host)) {
        sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "Cross-origin Sidecar requests are not allowed." });
        return;
      }
      const detected = readHostTheme(hostThemeDirs);
      sendJson(res, 200, {
        ok: true,
        theme: detected?.theme ?? null,
        background: detected?.background ?? null,
        source: detected?.source ?? null,
      }, originHeaders(req));
      return;
    }

    if (rawPath === "/" || rawPath === "/index.html" || rawPath.startsWith("/member/") || rawPath === "/member") {
      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        sendFailure(res, 405, invalidArgument("Use GET for the Aux Pane page.", 405));
        return;
      }
      const memberRoute = parseMemberPath(rawPath);
      if (memberRoute !== null) {
        if (memberRoute.error !== undefined) { sendFailure(res, 400, invalidArgument(memberRoute.error)); return; }
        const workspace = searchParams.get("workspace");
        if (workspace !== null && normalizeWorkspaceRoot(workspace) === undefined) {
          sendFailure(res, 400, invalidArgument("workspace must be an absolute path."));
          return;
        }
      }
      sendHtml(res, method);
      return;
    }

    if (rawPath === "/api/tool") {
      if (method === "OPTIONS") {
        const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
        if (!isAllowedOrigin(origin, req.headers.host)) {
          sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "Cross-origin Sidecar requests are not allowed." });
          return;
        }
        res.statusCode = 204;
        if (origin.length > 0) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
        }
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "content-type, x-agent-team-token");
        res.setHeader("Access-Control-Max-Age", "600");
        res.end();
        return;
      }
      if (method !== "POST") {
        res.setHeader("Allow", "POST, OPTIONS");
        sendFailure(res, 405, invalidArgument("Use POST /api/tool.", 405));
        return;
      }
      handleToolRequest(req, res);
      return;
    }

    if (rawPath === "/api/events") {
      if (method !== "GET") {
        res.setHeader("Allow", "GET");
        sendFailure(res, 405, invalidArgument("Use GET /api/events.", 405));
        return;
      }
      const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
      const auxPane = origin === AUX_PANE_ORIGIN && !searchParams.has("workspace");
      if (origin && !auxPane && !isAllowedOrigin(origin, req.headers.host)) {
        sendFailure(res, 403, { code: "TEAM_UNAUTHORIZED", message: "Cross-origin Sidecar requests are not allowed." });
        return;
      }
      openEventStream(req, res, searchParams);
      return;
    }

    sendFailure(res, 404, { code: "TEAM_NOT_FOUND", message: "Unknown Sidecar UI route." });
  }

  async function start() {
    if (server !== undefined) return { port: startedPort, url: urlFor(startedPort) };
    if (closing) throw new Error("The Sidecar web UI server is already closed.");
    if (bridge === undefined || bridge === null) bridge = await resolveBridge();
    // Warm the bundle cache so the first page load never waits for disk.
    taskBoardHtml();
    // Route missing/empty Host through our explicit 403 check on every Node version.
    const instance = createServer({ requireHostHeader: false }, (req, res) => {
      void handleRequest(req, res).catch(() => {
        try {
          if (!res.writableEnded) sendFailure(res, 500, { code: "TEAM_INTERNAL_ERROR", message: "The request could not be completed." });
          else res.destroy();
        } catch { /* the socket may already be gone */ }
      });
    });
    instance.keepAliveTimeout = 65_000;
    instance.headersTimeout = 66_000;
    await new Promise((yes, no) => {
      const onError = (error) => { instance.off("listening", onListening); no(error); };
      const onListening = () => { instance.off("error", onError); yes(); };
      instance.once("error", onError);
      instance.once("listening", onListening);
      instance.listen(requestedPort, host);
    }).catch((error) => {
      try { instance.close(); } catch { /* never listened */ }
      throw new Error("The Sidecar web UI could not listen on " + host + ": " + (redactText(String(error?.message ?? error)) || "unknown error") + ".");
    });
    server = instance;
    const address = instance.address();
    startedPort = address !== null && typeof address === "object" ? address.port : requestedPort;
    return { port: startedPort, url: urlFor(startedPort) };
  }

  async function close() {
    if (closing) return;
    closing = true;
    for (const client of [...clients]) stopClient(client);
    clients.clear();
    const instance = server;
    server = undefined;
    if (instance !== undefined) {
      await new Promise((resolve) => {
        const finish = () => { clearTimeout(deadline); resolve(); };
        const deadline = setTimeout(finish, 2000);
        deadline.unref?.();
        try {
          instance.close(finish);
          instance.closeAllConnections?.();
        } catch { finish(); }
      });
    }
    startedPort = 0;
    if (ownsBridge && bridge !== null && typeof bridge === "object" && typeof bridge.close === "function") {
      try { await bridge.close(); } catch { /* shutdown is best effort */ }
    }
    bridge = undefined;
    ownsBridge = false;
    htmlCache = undefined;
  }

  return {
    get port() { return startedPort; },
    start,
    close,
  };
}

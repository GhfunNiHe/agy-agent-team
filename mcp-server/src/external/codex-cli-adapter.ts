import { execFile, spawn, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { isCodexInheritBaseUrl, readEnvValue, redactCredentialShapes, type ReasoningEffort, type Redactor } from "./config.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const WINDOWS = process.platform === "win32";
const INSTALL_HINT = "Install Codex CLI or set AGENT_TEAM_CODEX_BIN or COMMANDCODEX_CODEX_BIN to its executable.";
const MAX_LINE = 1024 * 1024;

const CHILD_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "OS", "COMPUTERNAME", "USERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "PSMODULEPATH", "LANG", "TERM", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS", "CODEX_HOME", "AGENT_TEAM_CODEX_BIN", "COMMANDCODEX_CODEX_BIN",
]);

export const CODEX_HOME_ENV_OVERRIDE = "AGENT_TEAM_CODEX_HOME";
export const CODEX_STATE_SUBDIR = ".codex";

export interface CodexHomeTarget {
  readonly codexHome: string;
  readonly containmentParent?: string;
}

/**
 * Resolves the isolated `CODEX_HOME` directory for plugin-managed Codex invocations so
 * Agent Team never writes sessions, logs, or SQLite state into the user's main `~/.codex`.
 *
 * Precedence:
 *   1. `AGENT_TEAM_CODEX_HOME` (explicit user override)
 *   2. `<stateDir>/.codex` (typically `<workspace>/.agent-team/.codex`)
 *   3. `<workspaceRoot>/.agent-team/.codex`
 *   4. `<home>/.gemini/config/agent-team/.codex` (global fallback when no workspace exists)
 */
export function resolveWorkspaceCodexHome(options: {
  env: NodeJS.ProcessEnv;
  stateDir?: string;
  workspaceRoot?: string;
  home?: string;
}): CodexHomeTarget {
  const override = readEnvValue(options.env, CODEX_HOME_ENV_OVERRIDE)?.trim();
  if (override) {
    return { codexHome: path.resolve(override) };
  }
  if (options.stateDir && options.stateDir.trim().length > 0) {
    const parent = path.resolve(options.stateDir.trim());
    return { codexHome: path.join(parent, CODEX_STATE_SUBDIR), containmentParent: parent };
  }
  if (options.workspaceRoot && options.workspaceRoot.trim().length > 0) {
    const parent = path.join(path.resolve(options.workspaceRoot.trim()), ".agent-team");
    return { codexHome: path.join(parent, CODEX_STATE_SUBDIR), containmentParent: parent };
  }
  const userHome = options.home?.trim()
    || readEnvValue(options.env, WINDOWS ? "USERPROFILE" : "HOME")?.trim()
    || (() => { try { return homedir(); } catch { return ""; } })();
  if (!userHome) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "Unable to resolve an isolated Codex home directory.");
  }
  return { codexHome: path.join(path.resolve(userHome), ".gemini", "config", "agent-team", CODEX_STATE_SUBDIR) };
}

function sameFsPath(left: string, right: string): boolean {
  return WINDOWS ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Materializes the isolated `CODEX_HOME` directory and refuses symlink redirection out of
 * the workspace `.agent-team` directory (so a repository cannot silently redirect writes
 * back into the user's main `~/.codex`).
 */
export function ensureIsolatedCodexHome(target: CodexHomeTarget): string {
  const codexHome = path.resolve(target.codexHome);
  if (target.containmentParent !== undefined) {
    const parent = path.resolve(target.containmentParent);
    const parentStat = lstatSync(parent, { throwIfNoEntry: false });
    if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
      throw new TeamError(
        "TEAM_INVALID_ARGUMENT",
        "Workspace .agent-team directory must be a real directory, not a symbolic link.",
      );
    }
    mkdirSync(parent, { recursive: true });
    const realParent = realpathSync(parent);
    const leafStat = lstatSync(codexHome, { throwIfNoEntry: false });
    if (leafStat !== undefined && (leafStat.isSymbolicLink() || !leafStat.isDirectory())) {
      throw new TeamError(
        "TEAM_INVALID_ARGUMENT",
        "Workspace Codex home (.agent-team/.codex) must be a real directory, not a symbolic link.",
      );
    }
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const realLeaf = realpathSync(codexHome);
    const expected = path.join(realParent, path.basename(codexHome));
    if (!sameFsPath(realLeaf, expected)) {
      throw new TeamError(
        "TEAM_INVALID_ARGUMENT",
        "Workspace Codex home resolves outside the workspace .agent-team directory.",
      );
    }
    return realLeaf;
  }
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  return codexHome;
}

/**
 * Ensures loopback addresses bypass HTTP/ALL proxies so Codex connects directly
 * to our in-process 127.0.0.1 MCP bridge even when a host proxy is configured.
 */
export function ensureLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const required = ["127.0.0.1", "localhost"];
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === "NO_PROXY");
  const merged: string[] = [];
  const lower = new Set<string>();
  for (const key of keys) {
    for (const part of (env[key] ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const norm = part.toLowerCase();
      if (!lower.has(norm)) {
        lower.add(norm);
        merged.push(part);
      }
    }
  }
  for (const host of required) {
    if (!lower.has(host)) {
      lower.add(host);
      merged.push(host);
    }
  }
  const value = merged.join(",");
  const targets = WINDOWS
    ? (keys.length > 0 ? keys : ["NO_PROXY"])
    : Array.from(new Set([...keys, "NO_PROXY", "no_proxy"]));
  for (const key of targets) {
    env[key] = value;
  }
}

export function buildCodexChildEnv(env: NodeJS.ProcessEnv, codexHome?: string): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (codexHome !== undefined && name === "CODEX_HOME") continue;
    if (CHILD_ENV.has(name) || name.startsWith("LC_")) child[key] = env[key];
  }
  if (codexHome !== undefined) {
    child.CODEX_HOME = codexHome;
  }
  const home = (() => { try { return homedir(); } catch { return ""; } })();
  if (home) {
    if (WINDOWS && !readEnvValue(child, "USERPROFILE")) {
      child.USERPROFILE = home;
      if (!readEnvValue(child, "LOCALAPPDATA")) child.LOCALAPPDATA = path.join(home, "AppData", "Local");
    } else if (!WINDOWS && !readEnvValue(child, "HOME")) {
      child.HOME = home;
    }
  }
  return child;
}

function candidateStat(file: string) {
  try { return statSync(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

function executable(file: string): boolean {
  const stat = candidateStat(file);
  return !!stat?.isFile() && (WINDOWS || (stat.mode & 0o111) !== 0 || /\.[cm]?js$/iu.test(file));
}

function versionDirectories(bin: string): string[] {
  try {
    return readdirSync(bin, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(bin, entry.name))
      .map(dir => ({ dir, time: candidateStat(dir)?.mtimeMs ?? 0 }))
      .sort((a, b) => b.time - a.time)
      .map(entry => entry.dir);
  } catch {
    return [];
  }
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = readEnvValue(env, "AGENT_TEAM_CODEX_BIN")?.trim();
  if (explicit) return executable(explicit) ? path.resolve(explicit) : undefined;
  const commandCodex = readEnvValue(env, "COMMANDCODEX_CODEX_BIN")?.trim();
  if (commandCodex && executable(commandCodex)) return path.resolve(commandCodex);
  const userHome = readEnvValue(env, "USERPROFILE") || (() => { try { return homedir(); } catch { return ""; } })();
  const local = readEnvValue(env, "LOCALAPPDATA") ?? (userHome ? path.join(userHome, "AppData", "Local") : undefined);
  if (WINDOWS && local) {
    const bin = path.join(local, "OpenAI", "Codex", "bin");
    for (const dir of versionDirectories(bin)) {
      const file = path.join(dir, "codex.exe");
      if (executable(file)) return file;
    }
  }
  for (const entry of readEnvValue(env, "PATH")?.split(path.delimiter) ?? []) {
    const dir = entry.replace(/^"|"$/gu, "");
    if (!path.isAbsolute(dir)) continue;
    for (const name of WINDOWS ? ["codex.exe", "codex.cmd", "codex"] : ["codex", "codex.exe", "codex.cmd"]) {
      const file = path.join(dir, name);
      if (executable(file)) return file;
    }
  }
  return undefined;
}

export const CODEX_PROVIDER_KEY_ENV = "AGENT_TEAM_CODEX_API_KEY";
const CODEX_INLINE_PROVIDER = "agy_provider";

export function buildCodexEndpointArgs(customBaseUrl?: string, hasApiKey?: boolean): string[] {
  if (!customBaseUrl || isCodexInheritBaseUrl(customBaseUrl)) return [];
  const quotedUrl = JSON.stringify(customBaseUrl);
  return [
    "-c", `model_provider="${CODEX_INLINE_PROVIDER}"`,
    "-c", `model_providers.${CODEX_INLINE_PROVIDER}.name="${CODEX_INLINE_PROVIDER}"`,
    "-c", `model_providers.${CODEX_INLINE_PROVIDER}.base_url=${quotedUrl}`,
    "-c", `model_providers.${CODEX_INLINE_PROVIDER}.wire_api="responses"`,
    "-c", `model_providers.${CODEX_INLINE_PROVIDER}.requires_openai_auth=false`,
    ...(hasApiKey ? ["-c", `model_providers.${CODEX_INLINE_PROVIDER}.env_key="${CODEX_PROVIDER_KEY_ENV}"`] : []),
  ];
}

export function startCodex(
  env: NodeJS.ProcessEnv,
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  codexHome?: string,
) {
  const file = resolveCodexBinary(env);
  if (!file) throw new Error(INSTALL_HINT);
  const baseEnv = buildCodexChildEnv(env, codexHome);
  const childEnv = extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv;
  const options = { cwd, env: childEnv, windowsHide: true, detached: !WINDOWS };
  if (/\.[cm]?js$/iu.test(file)) return spawn(process.execPath, [file, ...args], options);
  if (WINDOWS && /\.(cmd|bat)$/iu.test(file)) {
    if (/["%\r\n]/u.test(file) || args.some(arg => /[&|<>^%!\r\n]/u.test(arg))) throw new Error("Invalid Codex command argument.");
    const command = ['"' + file + '"', ...args.map(arg => '"' + arg.replaceAll('"', '\\"') + '"')].join(" ");
    return spawn("cmd.exe", ["/d", "/v:off", "/s", "/c", '"' + command + '"'], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(file, args, options);
}

export async function stopTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (WINDOWS) {
    await new Promise<void>(resolve => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 2000 }, error => {
        if (error) child.kill();
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 250));
    process.kill(-pid, "SIGKILL");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export function readLines(source: NodeJS.ReadableStream, onLine: (line: string) => void, onOversize: () => void): void {
  let line = "";
  let skipping = false;
  source.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      if (!skipping && line.length + part.length > MAX_LINE) {
        skipping = true;
        onOversize();
      }
      if (!skipping) line += part;
      if (end < 0) break;
      if (!skipping && line.trim()) onLine(line);
      skipping = false;
      line = "";
      start = end + 1;
    }
  }).on("end", () => {
    if (!skipping && line.trim()) onLine(line);
  });
}

export async function probeCodexBinary(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  scope?: { workspaceRoot?: string; home?: string },
): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const probe = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let version = "";
  try {
    probe.throwIfAborted();
    const codexHome = ensureIsolatedCodexHome(
      resolveWorkspaceCodexHome({ env, workspaceRoot: scope?.workspaceRoot, home: scope?.home }),
    );
    const child = startCodex(env, scope?.workspaceRoot ?? process.cwd(), ["--version"], undefined, codexHome);
    let stopping: Promise<void> | undefined;
    const code = await new Promise<number | null>((resolve, reject) => {
      const fail = (error: unknown): void => {
        if (stopping) return;
        stopping = stopTree(child);
        reject(error);
      };
      const onAbort = (): void => fail(probe.reason);
      probe.addEventListener("abort", onAbort, { once: true });
      child.on("error", fail);
      if (child.stdout) readLines(child.stdout, (line) => { version = line.trim(); }, () => undefined);
      child.once("close", (exitCode) => {
        probe.removeEventListener("abort", onAbort);
        resolve(exitCode);
      });
      child.stdin?.end();
    });
    if (stopping) await stopping;
    if (code === 0 && version) return;
  } catch {
    if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  }
  const reason = timeout.aborted ? "timed out" : "failed";
  throw new TeamError("TEAM_INVALID_ARGUMENT", "Codex CLI --version " + reason + ". " + INSTALL_HINT);
}

export interface CodexPromptMember {
  cwd: string;
  env: NodeJS.ProcessEnv;
  name: string;
  threadId?: string;
  rolePrompt?: string;
  allowedTools?: readonly string[];
  boardTools?: readonly string[];
  readOnly?: boolean;
  reviewer?: boolean;
  reasoningEffort?: ReasoningEffort;
  redact?: Redactor;
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => isJsonObject(block) && typeof block.text === "string" ? [block.text] : []).join("");
}

export function promptFor(member: CodexPromptMember, context: TranscriptContext): string {
  const redact = member.redact ?? redactCredentialShapes;
  const pending: string[] = [];
  let i = context.messages.length - 1;
  for (; i >= 0; i--) {
    const message = context.messages[i]!;
    if (message.role === "assistant") break;
    if (message.role === "user") pending.push(messageText(message.content));
  }
  const last = context.messages.at(-1);
  if (!pending.length && last?.role === "toolResult") {
    pending.push("Continue from the latest tool result:\n" + sliceSurrogateSafe(redact(messageText(last.content)), -4000));
  }
  if (!pending.length) throw new Error("Codex CLI requires a new user message.");
  const text = pending.reverse().join("\n\n");
  if (member.threadId || member.reviewer) return text;
  let history = "";
  for (; i >= 0 && history.length < 12000; i--) {
    const message = context.messages[i]!;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = messageText(message.content);
    if (content) history = sliceSurrogateSafe(message.role + ": " + redact(content) + "\n\n" + history, -12000);
  }
  const tools = member.allowedTools?.filter(tool => !member.readOnly || (tool !== "edit_file" && tool !== "write_file"));
  const header = [
    "Member: " + member.name, sliceSurrogateSafe(redact(member.rolePrompt?.trim() ?? ""), 0, 2048),
    "Workspace: " + member.cwd, "Stay inside this workspace and respect task write scopes.",
    "Allowed tools: " + (tools?.join(", ") || "none"),
    member.boardTools && member.boardTools.length > 0
      ? "Team board MCP tools (server agent_team): " + member.boardTools.join(", ")
      : "",
    member.readOnly ? "Read-only. Do not modify files." : "",
  ].filter(Boolean).join("\n");
  return redact(header) + "\n\n" + (history ? "Prior conversation:\n" + history : "") + text;
}

export function changedFile(cwd: string, change: unknown): string | undefined {
  const file = isJsonObject(change) ? change.path ?? change.file_path : change;
  if (typeof file !== "string" || !file || file.includes("\0")) return;
  const relative = path.relative(cwd, path.resolve(cwd, file.replaceAll("\\", "/")));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  return relative.split(path.sep).join("/");
}

export function redactPayload(value: unknown, redact: Redactor): unknown {
  let remaining = 512;
  function visit(input: unknown, depth: number): unknown {
    remaining--;
    if (typeof input === "string") return redact(input);
    if (input === null || typeof input !== "object") return input;
    if (depth >= 16) return "[truncated]";
    if (Array.isArray(input)) {
      const result: unknown[] = [];
      for (const item of input) {
        if (!remaining) break;
        result.push(visit(item, depth + 1));
      }
      return result;
    }
    const result: JsonObject = Object.create(null);
    for (const key in input) {
      if (!remaining) break;
      result[redact(key)] = visit((input as JsonObject)[key], depth + 1);
    }
    return result;
  }
  return visit(value, 0);
}

export function outputText(value: unknown, redact: Redactor): string {
  if (value == null) return "";
  if (typeof value === "string") return redact(value);
  return redact(JSON.stringify(redactPayload(value, redact)));
}

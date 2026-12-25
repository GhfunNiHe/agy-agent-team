import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openSync, closeSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ActivityState } from "../activity.js";
import { isJsonObject, type JsonObject } from "../state-files.js";
import { isCodexInheritBaseUrl, readEnvValue, redactCredentialShapes, type ReasoningEffort, type Redactor } from "./config.js";
import {
  buildCodexChildEnv,
  buildCodexEndpointArgs,
  changedFile,
  CODEX_PROVIDER_KEY_ENV,
  ensureIsolatedCodexHome,
  messageText,
  outputText,
  promptFor,
  readLines,
  redactPayload,
  resolveCodexBinary,
  resolveWorkspaceCodexHome,
  stopTree,
} from "./codex-cli-adapter.js";
import { EMPTY_USAGE, nonNegativeFiniteNumber } from "./runtime-usage.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const WINDOWS = process.platform === "win32";
const INSTALL_HINT = "Install Codex CLI or set AGENT_TEAM_CODEX_BIN or COMMANDCODEX_CODEX_BIN to its executable.";
const PYTHON_PTY_HINT = "Interactive Codex TUI mode requires python3 (with stdlib pty) on Linux/macOS.";
const ROLLOUT_POLL_MS = 100;
const ROLLOUT_DISCOVERY_TIMEOUT_MS = 30_000;
const INTERRUPT_GRACE_MS = 1_500;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const CONTROL_STRIP = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

/** Process-wide registry so concurrent teammates in the same workspace never claim the same rollout file. */
const claimedRolloutFiles = new Set<string>();

/**
 * Tiny stdlib-only Python PTY supervisor.
 * Allocates a real kernel PTY (`pty.openpty()`), sets 40x120 window size, runs `codex`
 * interactively, answers CPR (`ESC[6n`) & first-run folder trust prompts, and speaks NDJSON
 * control frames on stdin/stdout separate from Codex's PTY stream.
 */
const PYTHON_PTY_BRIDGE = String.raw`
import errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, threading, time

cfg = json.loads(sys.stdin.readline())
cmd = cfg["cmd"]
cwd = cfg["cwd"]
env = cfg["env"]

master, slave = pty.openpty()
try:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
except Exception:
    pass

def child_setup():
    try:
        os.setsid()
    except Exception:
        pass
    try:
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    except Exception:
        pass

proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=cwd,
    env=env,
    close_fds=True,
    preexec_fn=child_setup,
)
os.close(slave)

write_lock = threading.Lock()
stdout_lock = threading.Lock()
stopped = threading.Event()

def emit(obj):
    with stdout_lock:
        try:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

def write_pty(data: bytes):
    with write_lock:
        offset = 0
        while offset < len(data) and not stopped.is_set():
            chunk = data[offset : offset + 1024]
            try:
                written = os.write(master, chunk)
                offset += written
                if offset < len(data):
                    time.sleep(0.005)
            except BlockingIOError:
                time.sleep(0.01)
            except OSError:
                break

def terminate_child():
    stopped.set()
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    deadline = time.time() + 0.35
    while time.time() < deadline and proc.poll() is None:
        time.sleep(0.02)
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

def stdin_loop():
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            kind = msg.get("type")
            if kind == "paste":
                text = str(msg.get("text", ""))
                payload = ("\x1b[200~" + text + "\x1b[201~").encode("utf-8", "replace")
                write_pty(payload)
                time.sleep(0.12)
                write_pty(b"\r")
            elif kind == "key":
                write_pty(str(msg.get("data", "")).encode("utf-8", "replace"))
            elif kind == "terminate":
                terminate_child()
                break
    except Exception:
        pass
    finally:
        if proc.poll() is None:
            terminate_child()

threading.Thread(target=stdin_loop, daemon=True).start()
emit({"type": "ready", "pid": proc.pid})

tail_buf = b""
trust_dismissed = False
try:
    while True:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 8192)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                break
            if not chunk:
                break
            if b"\x1b[6n" in chunk:
                write_pty(b"\x1b[1;1R")
            tail_buf = (tail_buf + chunk)[-8192:]
            if not trust_dismissed and (
                b"Trust this folder?" in tail_buf
                or b"allow Codex to work in this folder" in tail_buf
                or b"Do you trust the contents of this directory?" in tail_buf
            ):
                trust_dismissed = True
                time.sleep(0.08)
                write_pty(b"\r")
            emit({"type": "pty_out", "text": chunk.decode("utf-8", "replace")})
        elif proc.poll() is not None:
            break
finally:
    stopped.set()
    try:
        os.close(master)
    except Exception:
        pass
    code = proc.wait()
    emit({"type": "exit", "code": code})
`;

interface TokenTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}

const ZERO_TOKENS: TokenTotals = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
};

function parseTokenTotals(raw: unknown): TokenTotals | undefined {
  if (!isJsonObject(raw)) return undefined;
  return {
    inputTokens: nonNegativeFiniteNumber(raw.input_tokens ?? raw.inputTokens) ?? 0,
    cachedInputTokens: nonNegativeFiniteNumber(raw.cached_input_tokens ?? raw.cachedInputTokens) ?? 0,
    cacheWriteInputTokens: nonNegativeFiniteNumber(raw.cache_write_input_tokens ?? raw.cacheWriteInputTokens) ?? 0,
    outputTokens: nonNegativeFiniteNumber(raw.output_tokens ?? raw.outputTokens) ?? 0,
  };
}

function usageFromTokenDelta(
  current: TokenTotals,
  baseline: TokenTotals,
  costRates?: Model<Api>["cost"],
): Usage {
  const rawInput = Math.max(0, current.inputTokens - baseline.inputTokens);
  const cacheRead = Math.min(rawInput, Math.max(0, current.cachedInputTokens - baseline.cachedInputTokens));
  const cacheWrite = Math.max(0, current.cacheWriteInputTokens - baseline.cacheWriteInputTokens);
  const input = rawInput - cacheRead;
  const output = Math.max(0, current.outputTokens - baseline.outputTokens);
  const costInput = costRates ? (input * costRates.input) / 1_000_000 : 0;
  const costOutput = costRates ? (output * costRates.output) / 1_000_000 : 0;
  const costRead = costRates ? (cacheRead * costRates.cacheRead) / 1_000_000 : 0;
  const costWrite = costRates ? (cacheWrite * costRates.cacheWrite) / 1_000_000 : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: rawInput + output,
    cost: {
      input: costInput,
      output: costOutput,
      cacheRead: costRead,
      cacheWrite: costWrite,
      total: costInput + costOutput + costRead + costWrite,
    },
  };
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "").replace(CONTROL_STRIP, "");
}

function sanitizeForBracketedPaste(text: string): string {
  return text
    .replaceAll("\x1b[200~", "")
    .replaceAll("\x1b[201~", "")
    .replaceAll("\x1b", "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function listRecentRolloutFiles(codexHome: string): string[] {
  const sessionsDir = path.join(codexHome, "sessions");
  if (!existsSync(sessionsDir)) return [];
  const results: string[] = [];
  const now = new Date();
  // Check today and yesterday in both UTC and local time to survive midnight boundary crossings.
  const dates = new Set<string>();
  for (const offsetDays of [0, -1, 1]) {
    const d = new Date(now.getTime() + offsetDays * 86_400_000);
    dates.add(path.join(String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), String(d.getUTCDate()).padStart(2, "0")));
    dates.add(path.join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")));
  }
  for (const rel of dates) {
    const dayDir = path.join(sessionsDir, rel);
    try {
      for (const entry of readdirSync(dayDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
          results.push(path.join(dayDir, entry.name));
        }
      }
    } catch {
      // Day directory may not exist yet.
    }
  }
  return results;
}

function inspectRolloutHeader(filePath: string): { threadId?: string; cwd?: string; firstUserText?: string } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    // Real Codex 0.180+ session_meta embeds base_instructions (~20KB+), followed by
    // world_state / turn_context and the first UserMessage item; read up to 256KB.
    const stat = statSync(filePath);
    const readLen = Math.min(stat.size, 262_144);
    if (readLen <= 0) return undefined;
    const buf = Buffer.allocUnsafe(readLen);
    const bytes = readSync(fd, buf, 0, readLen, 0);
    if (bytes <= 0) return undefined;
    const text = buf.subarray(0, bytes).toString("utf8");
    const lines = text.split("\n");
    let threadId: string | undefined;
    let cwd: string | undefined;
    let firstUserText: string | undefined;
    for (const raw of lines) {
      if (!raw.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isJsonObject(parsed)) continue;
      if (parsed.type === "session_meta" && isJsonObject(parsed.payload)) {
        if (typeof parsed.payload.id === "string") threadId = parsed.payload.id;
        if (typeof parsed.payload.cwd === "string") cwd = parsed.payload.cwd;
      } else if (parsed.type === "event_msg" && isJsonObject(parsed.payload)
        && parsed.payload.type === "item_completed" && isJsonObject(parsed.payload.item)
        && parsed.payload.item.type === "UserMessage") {
        firstUserText = messageText(parsed.payload.item.content);
        break;
      } else if (parsed.type === "response_item" && isJsonObject(parsed.payload)
        && parsed.payload.type === "message" && parsed.payload.role === "user") {
        firstUserText = messageText(parsed.payload.content);
      }
    }
    return threadId ? { threadId, cwd, firstUserText } : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export interface CodexTuiArgs {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  readOnly?: boolean;
  profile?: string;
  customBaseUrl?: string;
  hasApiKey?: boolean;
  initialPrompt?: string;
}

/**
 * Builds argv for official interactive `codex` TUI (matching the PTY approach of
 * `awslabs/cli-agent-orchestrator`). Produces genuine `originator: codex-tui` and
 * `turn_trigger: user` without altering any HTTP headers or `~/.codex/config.toml`.
 */
export function buildCodexTuiArgs({
  modelId,
  reasoningEffort,
  readOnly,
  profile,
  customBaseUrl,
  hasApiKey,
  initialPrompt,
}: CodexTuiArgs): string[] {
  const args = [
    ...(profile ? ["-p", profile] : []),
    ...buildCodexEndpointArgs(customBaseUrl, hasApiKey),
    "--no-alt-screen",
    "--disable", "shell_snapshot",
    "-c", "check_for_update_on_startup=false",
    "-s", readOnly ? "read-only" : "workspace-write",
    "-a", "never",
  ];
  if (modelId && modelId !== "default" && modelId !== "inherit") {
    args.push("-m", modelId);
  }
  if (reasoningEffort && reasoningEffort !== "off") {
    args.push("-c", 'model_reasoning_effort="' + reasoningEffort + '"');
  }
  if (initialPrompt !== undefined && initialPrompt.length > 0) {
    args.push(initialPrompt);
  }
  return args;
}

export interface CodexTuiBinding {
  cwd: string;
  /** Workspace `.agent-team` directory; isolated Codex home lives at `<codexStateDir>/.codex`. */
  codexStateDir?: string;
  env: NodeJS.ProcessEnv;
  name: string;
  profile?: string;
  customBaseUrl?: string;
  apiKey?: string;
  rolePrompt?: string;
  readOnly: boolean;
  allowedTools: readonly string[];
  reviewer?: boolean;
  reasoningEffort?: ReasoningEffort;
  redact: Redactor;
  onThreadId?: (id: string) => void;
  onActivity?: (state: ActivityState, tool?: string) => void;
  onModifiedFile?: (file: string) => void;
  onStepMetered?: (usage: Usage, sawTool: boolean) => boolean;
  onToolBudgetCheck?: () => boolean;
  onTranscriptMessage?: (message: unknown, progress?: boolean) => void;
  onPublishedReply?: (reply: AssistantMessage) => void | Promise<void>;
}

interface ActiveTurn {
  readonly model: Model<Api>;
  readonly baselineTokens: TokenTotals;
  meteredTokens: TokenTotals;
  latestTokens: TokenTotals;
  readonly signal: AbortSignal | undefined;
  readonly seenToolCalls: Set<string>;
  readonly responseToolNames: Map<string, string>;
  sawToolInStep: boolean;
  budgetCutOff: boolean;
  sequence: number;
  turnId: string | null;
  reply: string;
  pendingReply: string;
  terminalReply: boolean;
  failedTool: boolean;
  malformedEvent: boolean;
  settled: boolean;
  resolve: (outcome: { status: "completed" | "interrupted" | "budget_reached" | "failed"; errorMessage?: string }) => void;
  promise: Promise<{ status: "completed" | "interrupted" | "budget_reached" | "failed"; errorMessage?: string }>;
}

/**
 * Persistent per-member interactive `codex` TUI session running inside a real kernel PTY.
 * - Sends Turn 1 as the initial interactive prompt and Turn 2+ via bracketed paste into the live composer.
 * - Supports live mid-turn steering (`steer`) and `ESC` interruption (`AbortSignal` / `dispose`).
 * - Tails Codex's own structured `$CODEX_HOME/sessions/.../rollout-*.jsonl` for clean replies,
 *   live tool/thinking transcript events, modified file tracking, and exact token deltas.
 */
export class CodexTuiSession {
  private binding: CodexTuiBinding;
  private bridge: ChildProcess | null = null;
  private launchedModelId: string | null = null;
  private launchedEffort: ReasoningEffort | undefined;
  private threadId: string | null = null;
  private rolloutPath: string | null = null;
  private rolloutOffset = 0;
  private rolloutPartial = "";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private threadTokenTotals: TokenTotals = { ...ZERO_TOKENS };
  private ptyTail = "";
  private activeTurn: ActiveTurn | null = null;
  private disposed = false;

  constructor(binding: CodexTuiBinding) {
    this.binding = binding;
  }

  updateBinding(next: CodexTuiBinding): void {
    const restartRequired = this.binding.readOnly !== next.readOnly
      || this.binding.reviewer !== next.reviewer
      || this.binding.profile !== next.profile
      || this.binding.customBaseUrl !== next.customBaseUrl
      || this.binding.apiKey !== next.apiKey
      || this.binding.codexStateDir !== next.codexStateDir;
    this.binding = next;
    if (restartRequired && this.bridge !== null) {
      void this.resetProcess();
    }
  }

  canSteer(): boolean {
    return !this.disposed
      && this.bridge !== null
      && this.bridge.exitCode === null
      && this.bridge.signalCode === null
      && this.activeTurn !== null
      && !this.activeTurn.settled;
  }

  async steer(text: string): Promise<boolean> {
    if (!this.canSteer()) return false;
    try {
      this.sendBridge({ type: "paste", text: sanitizeForBracketedPaste(this.binding.redact(text)) });
      return true;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      turn.settled = true;
      turn.resolve({ status: "interrupted", errorMessage: "Request was aborted" });
    }
    await this.resetProcess();
  }

  createStreamFn(model: Model<Api>): StreamFn {
    return (_requestedModel, context, options) => {
      const stream = createAssistantMessageEventStream();
      const signal = options?.signal;
      const partial: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: EMPTY_USAGE,
        timestamp: Date.now(),
        stopReason: "stop",
      };
      void this.executeTurn(model, context, options, partial, stream, signal);
      return stream;
    };
  }

  private sendBridge(payload: Record<string, unknown>): void {
    if (!this.bridge || !this.bridge.stdin || this.bridge.stdin.destroyed) {
      throw new Error("Codex CLI TUI session is not running.");
    }
    this.bridge.stdin.write(JSON.stringify(payload) + "\n");
  }

  private async resetProcess(): Promise<void> {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.rolloutPath !== null) {
      claimedRolloutFiles.delete(this.rolloutPath);
      this.rolloutPath = null;
    }
    this.rolloutOffset = 0;
    this.rolloutPartial = "";
    this.threadId = null;
    this.launchedModelId = null;
    this.launchedEffort = undefined;
    const proc = this.bridge;
    this.bridge = null;
    if (proc !== null) {
      try { proc.stdin?.write(JSON.stringify({ type: "terminate" }) + "\n"); } catch { /* ignore */ }
      try { proc.stdin?.end(); } catch { /* ignore */ }
      await stopTree(proc);
    }
  }

  private launchInteractivePty(
    modelId: string,
    reasoningEffort: ReasoningEffort | undefined,
    initialPrompt: string,
  ): { codexHome: string; existingRollouts: Set<string> } {
    if (WINDOWS) {
      throw new Error("Interactive Codex TUI PTY mode currently requires Linux or macOS (python3 pty).");
    }
    const codexBin = resolveCodexBinary(this.binding.env);
    if (!codexBin) throw new Error(INSTALL_HINT);

    const customBaseUrl = this.binding.customBaseUrl && !isCodexInheritBaseUrl(this.binding.customBaseUrl)
      ? this.binding.customBaseUrl
      : undefined;
    const codexArgs = buildCodexTuiArgs({
      modelId,
      reasoningEffort,
      readOnly: this.binding.readOnly || this.binding.reviewer,
      profile: this.binding.profile,
      customBaseUrl,
      hasApiKey: Boolean(this.binding.apiKey),
      initialPrompt,
    });
    const cmd = /\.[cm]?js$/iu.test(codexBin) ? [process.execPath, codexBin, ...codexArgs] : [codexBin, ...codexArgs];

    const codexHome = ensureIsolatedCodexHome(
      resolveWorkspaceCodexHome({
        env: this.binding.env,
        stateDir: this.binding.codexStateDir,
        workspaceRoot: this.binding.cwd,
      }),
    );
    const childEnv = buildCodexChildEnv(this.binding.env, codexHome);
    // Ensure a realistic interactive TERM inside our real PTY so codex-tui renders cleanly.
    const existingTerm = readEnvValue(childEnv, "TERM")?.trim();
    if (!existingTerm || existingTerm.toLowerCase() === "dumb") {
      childEnv.TERM = "xterm-256color";
    }
    if (this.binding.apiKey) {
      childEnv[CODEX_PROVIDER_KEY_ENV] = this.binding.apiKey;
    }
    const existingRollouts = new Set(listRecentRolloutFiles(codexHome));

    const pythonBin = readEnvValue(this.binding.env, "AGENT_TEAM_PYTHON_BIN")?.trim() || "python3";
    const bridge = spawn(pythonBin, ["-u", "-c", PYTHON_PTY_BRIDGE], {
      cwd: this.binding.cwd,
      env: childEnv,
      detached: true,
      windowsHide: true,
    });
    this.bridge = bridge;
    this.launchedModelId = modelId;
    this.launchedEffort = reasoningEffort;
    this.ptyTail = "";

    let bridgeStderr = "";
    bridge.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      bridgeStderr = (bridgeStderr + chunk).slice(-2048);
    });
    if (bridge.stdout) {
      readLines(
        bridge.stdout,
        (line) => this.handleBridgeLine(line),
        () => { /* ignore oversize pty chunk */ },
      );
    }
    bridge.on("error", (error) => {
      const turn = this.activeTurn;
      const hint = (error as NodeJS.ErrnoException).code === "ENOENT" ? ` ${PYTHON_PTY_HINT}` : "";
      if (turn && !turn.settled) {
        turn.settled = true;
        turn.resolve({ status: "failed", errorMessage: `Codex TUI PTY error: ${this.binding.redact(error.message)}${hint}` });
      }
    });
    bridge.on("close", (code, signal) => {
      if (this.bridge === bridge) this.bridge = null;
      this.drainRolloutFile();
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        const tail = this.binding.redact(stripAnsi(this.ptyTail).trim().slice(-1500));
        const errDetail = [tail, this.binding.redact(bridgeStderr.trim())].filter(Boolean).join("\n");
        const suffix = errDetail ? `\n${errDetail}` : "";
        turn.resolve({
          status: "failed",
          errorMessage: `Codex CLI TUI exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
        });
      }
    });

    bridge.stdin?.on("error", () => { /* handled by close */ });
    bridge.stdin?.write(JSON.stringify({ cmd, cwd: this.binding.cwd, env: childEnv }) + "\n");
    return { codexHome, existingRollouts };
  }

  private handleBridgeLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isJsonObject(parsed)) return;
    if (parsed.type === "pty_out" && typeof parsed.text === "string") {
      this.ptyTail = (this.ptyTail + parsed.text).slice(-8192);
    }
  }

  private startRolloutPoller(codexHome: string, existingRollouts: Set<string>, expectedPrompt: string): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    const targetCwd = canonicalDir(this.binding.cwd);
    const startedAt = Date.now();
    const promptPrefix = expectedPrompt.slice(0, 120);

    const tick = (): void => {
      if (this.disposed) return;
      if (this.rolloutPath === null) {
        const candidates = listRecentRolloutFiles(codexHome)
          .filter((file) => !existingRollouts.has(file) && !claimedRolloutFiles.has(file));
        const matchingCwd: Array<{ file: string; threadId: string; firstUserText?: string }> = [];
        for (const file of candidates) {
          const info = inspectRolloutHeader(file);
          if (!info?.threadId) continue;
          if (info.cwd && canonicalDir(info.cwd) !== targetCwd) continue;
          matchingCwd.push({ file, threadId: info.threadId, firstUserText: info.firstUserText });
        }
        let chosen: { file: string; threadId: string } | undefined;
        const promptNorm = expectedPrompt.trim();
        const prefixNorm = promptPrefix.trim();
        for (const candidate of matchingCwd) {
          if (!candidate.firstUserText) continue;
          const got = candidate.firstUserText.trim();
          if (got === promptNorm || (prefixNorm.length > 0 && got.startsWith(prefixNorm))) {
            chosen = candidate;
            break;
          }
        }
        // Fallback only after waiting >3s if a stub/older Codex emits session_meta without UserMessage.
        if (!chosen && Date.now() - startedAt > 3000 && matchingCwd.length === 1 && !matchingCwd[0]!.firstUserText) {
          chosen = matchingCwd[0];
        }
        if (chosen) {
          claimedRolloutFiles.add(chosen.file);
          this.rolloutPath = chosen.file;
          this.rolloutOffset = 0;
          this.rolloutPartial = "";
          if (/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(chosen.threadId)) {
            this.threadId = chosen.threadId;
            this.binding.onThreadId?.(chosen.threadId);
          }
        } else if (Date.now() - startedAt > ROLLOUT_DISCOVERY_TIMEOUT_MS) {
          const turn = this.activeTurn;
          if (turn && !turn.settled) {
            turn.settled = true;
            const tail = this.binding.redact(stripAnsi(this.ptyTail).trim().slice(-1500));
            turn.resolve({
              status: "failed",
              errorMessage: `Timed out waiting for Codex CLI TUI session rollout.${tail ? `\n${tail}` : ""}`,
            });
          }
          return;
        }
      }
      if (this.rolloutPath !== null) {
        this.drainRolloutFile();
      }
    };

    this.pollTimer = setInterval(tick, ROLLOUT_POLL_MS);
    this.pollTimer.unref();
    tick();
  }

  private drainRolloutFile(): void {
    const file = this.rolloutPath;
    if (!file) return;
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size <= this.rolloutOffset) return;

    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      const toRead = size - this.rolloutOffset;
      const chunk = Buffer.allocUnsafe(toRead);
      const bytes = readSync(fd, chunk, 0, toRead, this.rolloutOffset);
      if (bytes <= 0) return;
      this.rolloutOffset += bytes;
      const text = this.rolloutPartial + chunk.subarray(0, bytes).toString("utf8");
      const lines = text.split("\n");
      this.rolloutPartial = lines.pop() ?? "";
      if (this.rolloutPartial.length > MAX_LINE_BYTES) {
        this.rolloutPartial = "";
        if (this.activeTurn) this.activeTurn.malformedEvent = true;
      }
      for (const raw of lines) {
        if (!raw.trim()) continue;
        this.handleRolloutLine(raw);
      }
    } catch {
      // Transient read race while Codex appends; retry on next poll tick.
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private emitAssistantBlock(block: JsonObject): void {
    this.binding.onTranscriptMessage?.(
      { role: "assistant", content: [block], timestamp: Date.now() },
      block.type === "text",
    );
  }

  private flushProgress(turn: ActiveTurn): void {
    if (!turn.pendingReply) return;
    this.emitAssistantBlock({ type: "text", text: this.binding.redact(turn.pendingReply) });
    turn.pendingReply = "";
  }

  private triggerBudgetCutoff(turn: ActiveTurn): void {
    if (turn.budgetCutOff || turn.settled) return;
    turn.budgetCutOff = true;
    this.flushProgress(turn);
    try {
      this.sendBridge({ type: "key", data: "\x1b" });
    } catch { /* ignore */ }
    const timer = setTimeout(() => {
      if (!turn.settled) {
        turn.settled = true;
        turn.resolve({ status: "budget_reached" });
      }
    }, INTERRUPT_GRACE_MS);
    timer.unref();
  }

  private recordTokenTotals(turn: ActiveTurn | null, totals: TokenTotals): void {
    this.threadTokenTotals = totals;
    if (!turn) return;
    turn.latestTokens = totals;
    const stepDelta = usageFromTokenDelta(totals, turn.meteredTokens, turn.model.cost);
    if (stepDelta.totalTokens === 0 && (stepDelta.cacheWrite ?? 0) === 0) return;
    turn.meteredTokens = { ...totals };
    const sawTool = turn.sawToolInStep;
    turn.sawToolInStep = false;
    if (this.binding.onStepMetered?.(stepDelta, sawTool) === true) {
      this.triggerBudgetCutoff(turn);
    }
  }

  private handleRolloutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (this.activeTurn) this.activeTurn.malformedEvent = true;
      return;
    }
    if (!isJsonObject(parsed)) return;

    const topType = parsed.type;
    const payload = isJsonObject(parsed.payload) ? parsed.payload : undefined;
    if (!payload) return;

    if (topType === "token_usage_record") {
      const totals = parseTokenTotals(payload.thread_token_usage);
      if (totals) this.recordTokenTotals(this.activeTurn, totals);
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;
    const redact = this.binding.redact;

    if (topType === "event_msg") {
      const evType = payload.type;
      if (evType === "task_started") {
        if (typeof payload.turn_id === "string") turn.turnId = payload.turn_id;
        this.binding.onActivity?.("thinking");
        return;
      }

      if (evType === "token_count") {
        const info = isJsonObject(payload.info) ? payload.info : undefined;
        const totals = parseTokenTotals(info?.total_token_usage);
        if (totals) this.recordTokenTotals(turn, totals);
        return;
      }

      if (evType === "item_completed" && isJsonObject(payload.item)) {
        this.handleCompletedItem(turn, payload.item);
        return;
      }

      if (evType === "task_complete") {
        if (turn.settled) return;
        if (turn.budgetCutOff) {
          turn.settled = true;
          turn.resolve({ status: "budget_reached" });
          return;
        }
        if (isJsonObject(payload.error)) {
          turn.settled = true;
          const errMsg = typeof payload.error.message === "string"
            ? redact(payload.error.message)
            : "Codex CLI TUI turn failed.";
          turn.resolve({ status: "failed", errorMessage: errMsg });
          return;
        }
        if (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim().length > 0) {
          turn.reply = payload.last_agent_message;
          turn.terminalReply = true;
        }
        turn.settled = true;
        turn.resolve({ status: "completed" });
        return;
      }

      if (evType === "turn_aborted") {
        if (turn.settled) return;
        turn.settled = true;
        if (turn.budgetCutOff) {
          turn.resolve({ status: "budget_reached" });
          return;
        }
        const reason = typeof payload.reason === "string" ? payload.reason : "interrupted";
        turn.resolve({
          status: reason === "interrupted" ? "interrupted" : "failed",
          errorMessage: reason === "interrupted" ? "Request was aborted" : `Codex CLI TUI turn aborted: ${redact(reason)}`,
        });
        return;
      }

      if (evType === "error") {
        if (turn.settled) return;
        const errMsg = typeof payload.message === "string" ? redact(payload.message) : "Codex CLI TUI error.";
        turn.settled = true;
        turn.resolve({ status: "failed", errorMessage: errMsg });
        return;
      }
    }

    if (topType === "response_item") {
      const itemType = payload.type;
      if (itemType === "function_call" || itemType === "custom_tool_call") {
        const callName = typeof payload.name === "string" ? payload.name : "tool";
        const callId = typeof payload.call_id === "string" ? sliceSurrogateSafe(redact(payload.call_id), 0, 128) : "tui-" + (++turn.sequence);
        if (!turn.seenToolCalls.has(callId)) {
          turn.seenToolCalls.add(callId);
          turn.responseToolNames.set(callId, callName);
          turn.sawToolInStep = true;
          turn.terminalReply = false;
          this.flushProgress(turn);
          const isCmd = callName === "exec" || callName === "shell" || callName === "exec_command";
          const isEdit = callName === "apply_patch" || callName === "write_file" || callName === "edit_file";
          this.binding.onActivity?.(isCmd ? "running_cmd" : isEdit ? "coding" : "reading", callName);
          const rawInput = itemType === "custom_tool_call" ? payload.input : payload.arguments;
          let argsObj: JsonObject = {};
          if (typeof rawInput === "string") {
            const trimmed = rawInput.trim();
            if (trimmed.startsWith("{")) {
              try {
                const parsedArgs = JSON.parse(trimmed);
                argsObj = isJsonObject(parsedArgs) ? (redactPayload(parsedArgs, redact) as JsonObject) : { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
              } catch {
                argsObj = { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
              }
            } else if (trimmed.length > 0) {
              argsObj = { input: redact(sliceSurrogateSafe(trimmed, 0, 4096)) };
            }
          } else if (rawInput !== undefined) {
            argsObj = redactPayload({ input: rawInput }, redact) as JsonObject;
          }
          this.emitAssistantBlock({
            type: "toolCall",
            name: callName,
            id: callId,
            arguments: argsObj,
          });
          if (this.binding.onToolBudgetCheck?.() === true) {
            this.triggerBudgetCutoff(turn);
          }
        }
        return;
      }

      if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const callId = typeof payload.call_id === "string" ? sliceSurrogateSafe(redact(payload.call_id), 0, 128) : undefined;
        if (callId && turn.responseToolNames.has(callId)) {
          const toolName = turn.responseToolNames.get(callId) ?? "tool";
          const outRaw = payload.output;
          const outText = typeof outRaw === "string"
            ? redact(outRaw)
            : Array.isArray(outRaw)
              ? redact(messageText(outRaw) || outputText(outRaw, redact))
              : outputText(outRaw, redact);
          this.binding.onTranscriptMessage?.({
            role: "toolResult",
            toolCallId: callId,
            toolName,
            isError: false,
            timestamp: Date.now(),
            content: [{ type: "text", text: sliceSurrogateSafe(outText, 0, 8192) }],
          });
          this.binding.onActivity?.("thinking");
        }
      }
    }
  }

  private handleCompletedItem(turn: ActiveTurn, item: JsonObject): void {
    const redact = this.binding.redact;
    const rawType = typeof item.type === "string" ? item.type : "";
    const normType = rawType.toLowerCase();

    if (normType === "reasoning") {
      turn.terminalReply = false;
      this.flushProgress(turn);
      const summary = Array.isArray(item.summary_text)
        ? item.summary_text.filter((s): s is string => typeof s === "string").join("\n")
        : "";
      const raw = Array.isArray(item.raw_content)
        ? item.raw_content.filter((s): s is string => typeof s === "string").join("\n")
        : "";
      const text = [summary, raw].filter(Boolean).join("\n").trim() || messageText(item.text ?? item.content);
      if (text) this.emitAssistantBlock({ type: "thinking", thinking: redact(text) });
      this.binding.onActivity?.("thinking");
      return;
    }

    if (normType === "agentmessage" || normType === "agent_message") {
      const text = typeof item.text === "string" ? item.text : messageText(item.content);
      if (text.length > 0) {
        this.flushProgress(turn);
        turn.reply = text;
        if (item.phase === "commentary") {
          this.emitAssistantBlock({ type: "text", text: redact(text) });
          turn.pendingReply = "";
          turn.terminalReply = false;
        } else {
          turn.pendingReply = text;
          turn.terminalReply = true;
        }
      }
      return;
    }

    if (normType === "commandexecution" || normType === "command_execution") {
      turn.sawToolInStep = true;
      turn.terminalReply = false;
      this.flushProgress(turn);
      const id = typeof item.id === "string" && item.id ? sliceSurrogateSafe(redact(item.id), 0, 128) : "codex-" + (++turn.sequence);
      const exitCode = typeof item.exit_code === "number" ? item.exit_code
        : typeof item.exitCode === "number" ? item.exitCode : undefined;
      const isError = exitCode !== undefined && exitCode !== 0;
      if (isError) turn.failedTool = true;
      const command = typeof item.command === "string"
        ? item.command
        : Array.isArray(item.command)
          ? item.command.filter((part): part is string => typeof part === "string").join(" ")
          : "";
      this.binding.onActivity?.("running_cmd", "run_command");
      this.emitAssistantBlock({
        type: "toolCall",
        name: "run_command",
        id,
        arguments: redactPayload({ command }, redact) as JsonObject,
      });
      const out = item.aggregated_output ?? item.aggregatedOutput ?? "";
      this.binding.onTranscriptMessage?.({
        role: "toolResult",
        toolCallId: id,
        toolName: "run_command",
        isError,
        timestamp: Date.now(),
        content: [{ type: "text", text: sliceSurrogateSafe(`Exit code: ${exitCode ?? "unknown"}\n${outputText(out, redact)}`, 0, 8192) }],
      });
      this.binding.onActivity?.("thinking");
      return;
    }

    if (normType === "filechange" || normType === "file_change") {
      turn.sawToolInStep = true;
      turn.terminalReply = false;
      this.flushProgress(turn);
      const id = typeof item.id === "string" && item.id ? sliceSurrogateSafe(redact(item.id), 0, 128) : "codex-" + (++turn.sequence);
      const files = new Set<string>();
      const changes = Array.isArray(item.changes) ? item.changes : [];
      for (const change of changes) {
        const file = changedFile(this.binding.cwd, change);
        if (file) files.add(file);
      }
      const isError = item.status === "failed" || item.status === "declined";
      if (isError) turn.failedTool = true;
      else {
        for (const file of files) this.binding.onModifiedFile?.(file);
      }
      this.binding.onActivity?.("coding", "edit_file");
      this.emitAssistantBlock({
        type: "toolCall",
        name: "edit_file",
        id,
        arguments: redactPayload({ files: [...files] }, redact) as JsonObject,
      });
      this.binding.onTranscriptMessage?.({
        role: "toolResult",
        toolCallId: id,
        toolName: "edit_file",
        isError,
        timestamp: Date.now(),
        content: [{ type: "text", text: sliceSurrogateSafe([String(item.status ?? "completed"), ...files].join("\n"), 0, 8192) }],
      });
      this.binding.onActivity?.("thinking");
    }
  }

  private async executeTurn(
    model: Model<Api>,
    context: TranscriptContext,
    options: Parameters<StreamFn>[2],
    partial: AssistantMessage,
    stream: ReturnType<typeof createAssistantMessageEventStream>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const redact = this.binding.redact;
    let turn: ActiveTurn | null = null;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const reasoningEffort = options && Object.hasOwn(options, "reasoning")
        ? options.reasoning
        : this.binding.reasoningEffort;

      // Restart the interactive TUI PTY if the model or reasoning effort changed on switchModel.
      if (this.bridge !== null && (this.launchedModelId !== model.id || this.launchedEffort !== reasoningEffort)) {
        await this.resetProcess();
      }

      const alive = this.bridge !== null && this.bridge.exitCode === null && this.bridge.signalCode === null;
      const promptText = redact(promptFor(
        {
          cwd: this.binding.cwd,
          env: this.binding.env,
          name: this.binding.name,
          rolePrompt: this.binding.rolePrompt,
          allowedTools: this.binding.allowedTools,
          readOnly: this.binding.readOnly,
          reviewer: this.binding.reviewer,
          threadId: alive && this.threadId ? this.threadId : undefined,
          redact,
        },
        context,
      ));

      let resolveTurn!: (outcome: { status: "completed" | "interrupted" | "budget_reached" | "failed"; errorMessage?: string }) => void;
      const promise = new Promise<{ status: "completed" | "interrupted" | "budget_reached" | "failed"; errorMessage?: string }>((resolve) => {
        resolveTurn = resolve;
      });
      turn = {
        model,
        baselineTokens: { ...this.threadTokenTotals },
        meteredTokens: { ...this.threadTokenTotals },
        latestTokens: { ...this.threadTokenTotals },
        signal,
        seenToolCalls: new Set(),
        responseToolNames: new Map(),
        sawToolInStep: false,
        budgetCutOff: false,
        sequence: 0,
        turnId: null,
        reply: "",
        pendingReply: "",
        terminalReply: false,
        failedTool: false,
        malformedEvent: false,
        settled: false,
        resolve: resolveTurn,
        promise,
      };
      this.activeTurn = turn;

      onAbort = (): void => {
        const active = turn;
        if (!active || active.settled) return;
        try {
          this.sendBridge({ type: "key", data: "\x1b" });
        } catch { /* ignore */ }
        const forceTimer = setTimeout(() => {
          if (!active.settled) {
            active.settled = true;
            active.resolve({ status: "interrupted", errorMessage: "Request was aborted" });
            void this.resetProcess();
          }
        }, INTERRUPT_GRACE_MS);
        forceTimer.unref();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      if (!alive) {
        this.threadTokenTotals = { ...ZERO_TOKENS };
        turn.meteredTokens = { ...ZERO_TOKENS };
        turn.latestTokens = { ...ZERO_TOKENS };
        const { codexHome, existingRollouts } = this.launchInteractivePty(model.id, reasoningEffort, promptText);
        this.startRolloutPoller(codexHome, existingRollouts, promptText);
      } else {
        this.sendBridge({ type: "paste", text: sanitizeForBracketedPaste(promptText) });
      }

      if (signal?.aborted) onAbort();
      const outcome = await turn.promise;
      this.drainRolloutFile();
      signal?.throwIfAborted();

      if (outcome.status === "budget_reached") {
        partial.usage = usageFromTokenDelta(turn.latestTokens, turn.meteredTokens, model.cost);
        partial.timestamp = Date.now();
        const reply = redact(turn.reply);
        stream.push({ type: "start", partial });
        partial.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: 0, partial });
        partial.content[0] = { type: "text", text: reply };
        stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
        stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
        if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
        stream.push({ type: "done", reason: "stop", message: partial });
        stream.end(partial);
        return;
      }

      if (outcome.status !== "completed") {
        throw new Error(outcome.errorMessage ?? "Codex CLI TUI turn failed.");
      }
      if (this.binding.reviewer && (turn.malformedEvent || turn.failedTool || !turn.terminalReply || !turn.reply.trim())) {
        throw new Error("Codex CLI review failed: invalid rollout stream, failed tool or missing final reply.");
      }

      // Report only any unmetered remainder (normally zero when onStepMetered ran live).
      partial.usage = this.binding.onStepMetered
        ? usageFromTokenDelta(turn.latestTokens, turn.meteredTokens, model.cost)
        : usageFromTokenDelta(turn.latestTokens, turn.baselineTokens, model.cost);
      partial.timestamp = Date.now();
      const reply = redact(turn.reply);
      stream.push({ type: "start", partial });
      partial.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      partial.content[0] = { type: "text", text: reply };
      stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
      stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
      if (reply && !turn.pendingReply) await this.binding.onPublishedReply?.(partial);
      stream.push({ type: "done", reason: "stop", message: partial });
      stream.end(partial);
    } catch (error) {
      const reason = signal?.aborted ? "aborted" : "error";
      partial.timestamp = Date.now();
      partial.stopReason = reason;
      partial.errorMessage = reason === "aborted"
        ? "Request was aborted"
        : redact(error instanceof Error ? error.message : "Codex CLI TUI failed.");
      stream.push({ type: "error", reason, error: partial });
      stream.end(partial);
    } finally {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }
}

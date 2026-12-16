import { spawn } from "node:child_process";

import {
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  MAX_VERIFY_TIMEOUT_SECONDS,
} from "../types.js";
import type { Redactor } from "./config.js";
import { spillTextIfNeeded, VERIFY_FAILURE_PREVIEW_BYTES } from "./spill-store.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const MAX_CAPTURE_BYTES = 1024 * 1024; // 1 MiB safety cap per command
const FORCE_CLOSE_GRACE_MS = 1500;
const SECRET_ENV_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/iu;
const UNSAFE_LOADER_ENV_PATTERN = /^(?:NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|BASH_ENV|ENV|ZDOTDIR|CDPATH|PROMPT_COMMAND|IFS|GIT_SSH_COMMAND|GIT_EXTERNAL_DIFF|GIT_EDITOR|GIT_PAGER)$/iu;
const PROXY_ENV_PATTERN = /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/iu;

export interface VerifyCommandOptions {
  readonly command: string;
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly boardId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly timeoutSeconds?: number;
  readonly redact: Redactor;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface VerifyCommandOutcome {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly output: string;
  readonly summary: string;
  readonly spillPath?: string;
}

function sanitizedVerifyEnv(baseEnv: NodeJS.ProcessEnv | undefined, redact: Redactor): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SECRET_ENV_PATTERN.test(key)) continue;
    if (UNSAFE_LOADER_ENV_PATTERN.test(key)) continue;
    if (PROXY_ENV_PATTERN.test(key) && value.includes("@")) continue;
    if (redact(value) !== value) continue;
    result[key] = value;
  }
  return result;
}

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  const fallbackKill = () => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  };
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", fallbackKill);
      killer.unref();
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    fallbackKill();
  }
}

/**
 * Executes a task's deterministic `verify_cmd` inside `workspaceRoot` with zero LLM tokens.
 * - Exit code 0 -> passed with compact summary.
 * - Non-zero / timeout -> failed with redacted output bounded to 4 KiB (spilling full output if larger).
 */
export async function runVerifyCommand(options: VerifyCommandOptions): Promise<VerifyCommandOutcome> {
  const timeoutSeconds = Math.min(
    Math.max(1, options.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS),
    MAX_VERIFY_TIMEOUT_SECONDS,
  );
  const timeoutMs = timeoutSeconds * 1000;
  const startedAt = Date.now();
  const env = sanitizedVerifyEnv(options.env, options.redact);

  if (options.signal?.aborted) {
    return {
      passed: false,
      exitCode: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      output: "verify_cmd was aborted before execution.",
      summary: "verify_cmd aborted",
    };
  }

  const run = await new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    aborted: boolean;
    spawnError?: string;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    const child = spawn(options.command, {
      cwd: options.workspaceRoot,
      env,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const append = (chunks: Buffer[], chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) return;
      const room = MAX_CAPTURE_BYTES - capturedBytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(slice);
      capturedBytes += slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => append(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => append(stderrChunks, chunk));

    let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceCloseTimer !== undefined) clearTimeout(forceCloseTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        timedOut,
        aborted,
        ...(spawnError === undefined ? {} : { spawnError }),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };

    const scheduleForceClose = () => {
      if (forceCloseTimer !== undefined) return;
      forceCloseTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, FORCE_CLOSE_GRACE_MS);
      forceCloseTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child.pid);
      scheduleForceClose();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      scheduleForceClose();
    }, timeoutMs);
    timer.unref();

    child.once("error", (error) => {
      finish(null, error.message);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });

  const durationMs = Date.now() - startedAt;
  if (run.aborted) {
    return {
      passed: false,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      aborted: true,
      durationMs,
      output: "verify_cmd was aborted.",
      summary: "verify_cmd aborted",
    };
  }
  const parts: string[] = [];
  if (run.stderr.trim().length > 0) parts.push(`stderr:\n${run.stderr.trimEnd()}`);
  if (run.stdout.trim().length > 0) parts.push(`stdout:\n${run.stdout.trimEnd()}`);
  if (run.spawnError !== undefined) parts.push(`spawn_error: ${run.spawnError}`);
  if (run.timedOut) parts.push(`verify_cmd timed out after ${timeoutSeconds}s.`);
  const combined = parts.join("\n\n");

  const passed = !run.timedOut && run.spawnError === undefined && run.exitCode === 0;
  if (passed) {
    const redactedOut = options.redact(combined).trim();
    const summary = `verify_cmd passed (exit 0, ${durationMs}ms)`;
    return {
      passed: true,
      exitCode: 0,
      timedOut: false,
      aborted: false,
      durationMs,
      output: redactedOut.length > 512 ? `${sliceSurrogateSafe(redactedOut, 0, 511)}…` : redactedOut,
      summary,
    };
  }

  const spill = await spillTextIfNeeded({
    workspaceRoot: options.workspaceRoot,
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    boardId: options.boardId,
    id: `verify-${options.taskId}-${options.attempt}`,
    text: combined.length > 0 ? combined : `(no output; exit code ${run.exitCode ?? "null"})`,
    redact: options.redact,
    thresholdBytes: VERIFY_FAILURE_PREVIEW_BYTES,
    previewBytes: Math.floor(VERIFY_FAILURE_PREVIEW_BYTES * 0.75),
  });

  const summary = run.timedOut
    ? `verify_cmd timed out after ${timeoutSeconds}s`
    : `verify_cmd failed (exit ${run.exitCode ?? "error"}, ${durationMs}ms)`;

  return {
    passed: false,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    aborted: false,
    durationMs,
    output: spill.text,
    summary,
    ...(spill.relativeSpillPath !== undefined
      ? { spillPath: spill.relativeSpillPath }
      : spill.spillPath !== undefined
        ? { spillPath: spill.spillPath }
        : {}),
  };
}

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCodexChildEnv,
  ensureIsolatedCodexHome,
  ensureLoopbackNoProxy,
  resolveCodexBinary,
  resolveWorkspaceCodexHome,
} from "../src/external/codex-cli-adapter.js";
import {
  buildCodexExecFallbackArgs,
  buildCodexTuiArgs,
  buildWindowsCommandLine,
  quoteWindowsArg,
  WINDOWS_CONPTY_BRIDGE,
} from "../src/external/codex-tui-session.js";
import { loadModelRegistry } from "../src/external/config.js";
import { codexCliModels } from "../src/external/provider-presets.js";
import {
  discoverModelProvider,
  listModelProviders,
  saveModelProvider,
  testModelProvider,
  type ProviderDraft,
} from "../src/external/provider-settings.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";
import { buildUiSnapshot } from "../src/ui/snapshot.js";

/**
 * Fake interactive `codex` CLI stub that runs inside our real Python3 PTY bridge,
 * optionally prints a trust prompt, writes structured `rollout-*.jsonl` events under
 * `$CODEX_HOME/sessions/YYYY/MM/DD/`, reads subsequent turns via bracketed paste on
 * stdin, handles mid-turn steering, and handles ESC (`\x1b`) interrupts cleanly.
 */
const tuiStub = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const argv = process.argv.slice(2);
const logFile = path.join(__dirname, "tui-calls.jsonl");
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");

if (argv[0] === "--version") {
  if (fs.existsSync(path.join(__dirname, "fail-version"))) process.exit(1);
  log({ cmd: "--version", codexHome: process.env.CODEX_HOME || null, envKeys: Object.keys(process.env) });
  console.log("codex-cli 0.180.0");
  process.exit(0);
}

// Compatibility fallback path (codex exec --json - / codex exec resume --json <threadId> -)
const execIdx = argv.indexOf("exec");
if (execIdx >= 0) {
  let profile = null;
  let model = "default";
  let sandbox = null;
  let resumeId = null;
  const configOverrides = [];
  const isResume = argv[execIdx + 1] === "resume";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-p" && i + 1 < argv.length) { profile = argv[++i]; continue; }
    if (a === "-m" && i + 1 < argv.length) { model = argv[++i]; continue; }
    if (a === "-s" && i + 1 < argv.length) { sandbox = argv[++i]; continue; }
    if (a === "-c" && i + 1 < argv.length) { configOverrides.push(argv[++i]); continue; }
  }
  if (isResume) {
    // exec resume ... <threadId> -
    resumeId = argv[argv.length - 2];
  }
  let stdinText = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { stdinText += chunk; });
  process.stdin.on("end", () => {
    const threadId = resumeId || ("01a2-exec-" + crypto.randomUUID().slice(0, 8));
    log({
      cmd: isResume ? "exec_resume" : "exec",
      threadId,
      codexHome: process.env.CODEX_HOME || null,
      profile,
      model,
      sandbox,
      configOverrides,
      codexApiKey: process.env.AGENT_TEAM_CODEX_API_KEY || null,
    });
    if (!isResume) {
      console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
    }
    console.log(JSON.stringify({ type: "turn.started" }));
    const reply = "EXEC " + (isResume ? "resumed" : "started") + " model=" + model + " thread=" + threadId + " prompt=" + stdinText.trim().split("\n").at(-1);
    console.log(JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", id: "em-1", text: reply },
    }));
    console.log(JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 100 },
    }));
    process.exit(0);
  });
  return;
}

// Parse options before positional initial prompt.
let profile = null;
let model = "default";
let sandbox = null;
const configOverrides = [];
let initialPrompt = "";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-p" && i + 1 < argv.length) { profile = argv[++i]; continue; }
  if (a === "-m" && i + 1 < argv.length) { model = argv[++i]; continue; }
  if (a === "-s" && i + 1 < argv.length) { sandbox = argv[++i]; continue; }
  if (a === "-a" && i + 1 < argv.length) { i++; continue; }
  if (a === "-c" && i + 1 < argv.length) { configOverrides.push(argv[++i]); continue; }
  if (a === "--disable" && i + 1 < argv.length) { i++; continue; }
  if (a.startsWith("-")) continue;
  initialPrompt = a;
}

const codexHome = process.env.CODEX_HOME || path.join(process.env.HOME || __dirname, ".codex");
const now = new Date();
const dayDir = path.join(
  codexHome,
  "sessions",
  String(now.getUTCFullYear()),
  String(now.getUTCMonth() + 1).padStart(2, "0"),
  String(now.getUTCDate()).padStart(2, "0"),
);
fs.mkdirSync(dayDir, { recursive: true });
const threadId = "01a2-" + crypto.randomUUID().slice(0, 12);
const rolloutPath = path.join(dayDir, "rollout-" + Date.now() + "-" + threadId + ".jsonl");
const appendRollout = (obj) => fs.appendFileSync(rolloutPath, JSON.stringify(obj) + "\n");

log({
  cmd: "tui",
  pid: process.pid,
  isTTY: Boolean(process.stdout.isTTY),
  term: process.env.TERM || "",
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME || null,
  noProxy: process.env.NO_PROXY || process.env.no_proxy || null,
  hasMcpToken: Boolean(process.env.AGENT_TEAM_CODEX_MCP_TOKEN),
  profile,
  model,
  sandbox,
  configOverrides,
  argv,
  codexApiKey: process.env.AGENT_TEAM_CODEX_API_KEY || null,
  envKeys: Object.keys(process.env),
});

function extractMcpUrl() {
  for (const ov of configOverrides) {
    const m = /^mcp_servers\.agent_team\.url="([^"]+)"$/u.exec(ov);
    if (m) return m[1];
  }
  return null;
}

async function callMcpJson(url, token, body) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let totalIn = 0;
let totalCached = 0;
let totalOut = 0;
let turnCount = 0;
let holdingTurnId = null;
let holdTimer = null;

function emitTurn(promptText) {
  turnCount += 1;
  const turnId = "turn-" + threadId + "-" + turnCount;
  appendRollout({ type: "event_msg", payload: { type: "task_started", turn_id: turnId, turn_attribution: { turn_id: turnId, turn_trigger: "user" } } });
  appendRollout({
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: { type: "UserMessage", id: "u-" + turnCount, content: [{ type: "text", text: promptText }] },
    },
  });

  if (promptText.includes("TRIGGER_403")) {
    appendRollout({
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: turnId,
        last_agent_message: null,
        error: { message: "unexpected status 403 Forbidden: simulated relay rejection" },
      },
    });
    return;
  }

  if (promptText.includes("HOLD_FOR_EVENT")) {
    holdingTurnId = turnId;
    holdTimer = setTimeout(() => {
      if (holdingTurnId === turnId) {
        holdingTurnId = null;
        appendRollout({
          type: "event_msg",
          payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Hold timed out" },
        });
      }
    }, 6000);
    return;
  }

  if (promptText.includes("FAIL_REVIEW_TOOL")) {
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "CommandExecution", id: "cmd-fail", command: "false", exit_code: 1, aggregated_output: "failed" },
      },
    });
    appendRollout({
      type: "event_msg",
      payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Review summary despite failure" },
    });
    return;
  }

  if (promptText.includes("MCP_BOARD_CLAIM_AND_COMPLETE")) {
    const mcpUrl = extractMcpUrl();
    const mcpToken = process.env.AGENT_TEAM_CODEX_MCP_TOKEN || "";
    const matchTask = /TASK_ID=(task-\d+)/u.exec(promptText);
    const targetTaskId = matchTask ? matchTask[1] : "task-1";
    void (async () => {
      try {
        const unauth = await callMcpJson(mcpUrl, "", { jsonrpc: "2.0", id: 1, method: "tools/list" });
        const init = await callMcpJson(mcpUrl, mcpToken, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } });
        const listed = await callMcpJson(mcpUrl, mcpToken, { jsonrpc: "2.0", id: 3, method: "tools/list" });
        const fetched = await callMcpJson(mcpUrl, mcpToken, {
          jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "team_task_get", arguments: { task_id: targetTaskId } },
        });
        const taskBefore = JSON.parse(fetched.body.result.content[0].text);
        const claimed = await callMcpJson(mcpUrl, mcpToken, {
          jsonrpc: "2.0", id: 5, method: "tools/call",
          params: { name: "team_task_update", arguments: { task_id: targetTaskId, expected_revision: taskBefore.revision, action: "claim" } },
        });
        const taskClaimed = JSON.parse(claimed.body.result.content[0].text);
        const leadDenied = await callMcpJson(mcpUrl, mcpToken, {
          jsonrpc: "2.0", id: 6, method: "tools/call",
          params: { name: "team_task_update", arguments: { task_id: targetTaskId, expected_revision: taskClaimed.revision, action: "delete" } },
        });
        log({
          event: "mcp_board_checked",
          unauthStatus: unauth.status,
          initServer: init.body?.result?.serverInfo?.name,
          toolNames: (listed.body?.result?.tools || []).map((t) => t.name),
          claimedOwner: taskClaimed.owner,
          claimedStatus: taskClaimed.status,
          leadDeniedError: Boolean(leadDenied.body?.result?.isError),
        });
        totalIn += 200;
        totalCached += 50;
        totalOut += 40;
        appendRollout({
          type: "token_usage_record",
          payload: { thread_token_usage: { input_tokens: totalIn, cached_input_tokens: totalCached, cache_write_input_tokens: 0, output_tokens: totalOut } },
        });
        const reply = "Claimed " + targetTaskId + " as " + taskClaimed.owner + " token=" + mcpToken;
        appendRollout({
          type: "event_msg",
          payload: { type: "item_completed", thread_id: threadId, turn_id: turnId, item: { type: "AgentMessage", id: "m-mcp", content: [{ type: "Text", text: reply }] } },
        });
        appendRollout({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: reply } });
      } catch (err) {
        appendRollout({
          type: "event_msg",
          payload: { type: "task_complete", turn_id: turnId, last_agent_message: null, error: { message: String(err) } },
        });
      }
    })();
    return;
  }

  if (promptText.includes("DEDUP_AND_RETRY")) {
    // 1. Direct function_call (exec_command) followed by paired item_completed (CommandExecution):
    // must NOT duplicate a second run_command toolCall!
    appendRollout({
      type: "response_item",
      payload: { type: "function_call", call_id: "call_sh_1", name: "exec_command", arguments: JSON.stringify({ cmd: "git status" }) },
    });
    appendRollout({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_sh_1", output: "clean" },
    });
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "CommandExecution", id: "cmd_item_1", command: "git status", exit_code: 0, aggregated_output: "clean" },
      },
    });
    // 2. Direct custom_tool_call (apply_patch) followed by paired item_completed (FileChange):
    // must record modified_files without duplicating a second edit_file toolCall!
    appendRollout({
      type: "response_item",
      payload: { type: "custom_tool_call", call_id: "call_patch_1", name: "apply_patch", input: "*** Update File: src/dedup.ts" },
    });
    appendRollout({
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "call_patch_1", output: "patched" },
    });
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "FileChange", id: "fc_item_1", status: "completed", changes: [{ path: "src/dedup.ts" }] },
      },
    });
    // 3. Transient stream reconnect errors must NOT prematurely fail the turn!
    appendRollout({
      type: "event_msg",
      payload: { type: "error", message: "Stream disconnected before completion: Reconnecting... 1/5", will_retry: true },
    });
    appendRollout({
      type: "event_msg",
      payload: { type: "error", message: "Reconnecting to upstream (2/5)" },
    });
    totalIn += 400;
    totalCached += 100;
    totalOut += 50;
    appendRollout({
      type: "token_usage_record",
      payload: { thread_token_usage: { input_tokens: totalIn, cached_input_tokens: totalCached, cache_write_input_tokens: 0, output_tokens: totalOut } },
    });
    const reply = "Recovered cleanly after transient retry.";
    appendRollout({
      type: "event_msg",
      payload: { type: "item_completed", thread_id: threadId, turn_id: turnId, item: { type: "AgentMessage", id: "m-retry", content: [{ type: "Text", text: reply }] } },
    });
    appendRollout({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: reply } });
    return;
  }

  if (promptText.includes("UNEXPECTED_ABORT") && !promptText.includes("fresh turn after abort")) {
    appendRollout({ type: "event_msg", payload: { type: "turn_aborted", turn_id: turnId, reason: "interrupted" } });
    return;
  }

  if (promptText.includes("MULTI_STEP_AUDIT")) {
    // Step 1: commentary + custom_tool_call (code_mode exec) + array CommandExecution + usage + duplicate token_count
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "AgentMessage", id: "m-c1", phase: "commentary", content: [{ type: "Text", text: "Checking diff and tools first." }] },
      },
    });
    appendRollout({
      type: "response_item",
      payload: { type: "custom_tool_call", call_id: "call_exec_1", name: "exec", input: "text(ALL_TOOLS.map(t=>t.name))" },
    });
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "CommandExecution", id: "cmd-arr-1", command: ["/usr/bin/zsh", "-c", "git diff --stat"], exit_code: 0, aggregated_output: "2 files changed" },
      },
    });
    totalIn += 1000;
    totalCached += 200;
    totalOut += 100;
    const step1Totals = { input_tokens: totalIn, cached_input_tokens: totalCached, cache_write_input_tokens: 0, output_tokens: totalOut };
    appendRollout({ type: "token_usage_record", payload: { thread_token_usage: step1Totals } });
    appendRollout({
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "call_exec_1", output: [{ type: "input_text", text: "[\"exec_command\",\"apply_patch\"]" }] },
    });
    // Duplicate token_count carrying exact same thread totals (real Codex emits both)
    appendRollout({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: step1Totals } } });

    // Hold briefly before Step 2 so mid-turn ESC budget cutoff can intercept before Step 2 runs!
    holdingTurnId = turnId;
    holdTimer = setTimeout(() => {
      if (holdingTurnId !== turnId) return;
      holdingTurnId = null;
      totalIn += 2000;
      totalCached += 1000;
      totalOut += 200;
      const step2Totals = { input_tokens: totalIn, cached_input_tokens: totalCached, cache_write_input_tokens: 0, output_tokens: totalOut };
      const finalReply = "Audit complete across 2 Codex model steps.";
      appendRollout({
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: threadId,
          turn_id: turnId,
          item: { type: "AgentMessage", id: "m-final-2", phase: "final_answer", content: [{ type: "Text", text: finalReply }] },
        },
      });
      appendRollout({ type: "token_usage_record", payload: { thread_token_usage: step2Totals } });
      appendRollout({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: step2Totals } } });
      appendRollout({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: finalReply } });
    }, promptText.includes("IGNORE_ESC") ? 6000 : 350);
    return;
  }

  if (promptText.includes("DO_TOOLS")) {
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "Reasoning", id: "r-1", summary_text: ["Inspecting workspace files"] },
      },
    });
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "CommandExecution", id: "cmd-1", command: "ls -la", exit_code: 0, aggregated_output: "src/app.ts" },
      },
    });
    appendRollout({
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { type: "FileChange", id: "fc-1", status: "completed", changes: [{ path: "src/app.ts" }] },
      },
    });
  }

  totalIn += 120;
  totalCached += 40;
  totalOut += 25;
  appendRollout({
    type: "token_usage_record",
    payload: {
      thread_token_usage: {
        input_tokens: totalIn,
        cached_input_tokens: totalCached,
        cache_write_input_tokens: 0,
        output_tokens: totalOut,
      },
    },
  });
  const keyEcho = process.env.AGENT_TEAM_CODEX_API_KEY ? " key=" + process.env.AGENT_TEAM_CODEX_API_KEY : "";
  const reply = "TUI turn " + turnCount + " model=" + model + " sandbox=" + sandbox + " profile=" + (profile || "default") + " prompt=" + promptText.trim().split("\n").at(-1) + keyEcho;
  appendRollout({
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: { type: "AgentMessage", id: "m-" + turnCount, content: [{ type: "Text", text: reply }] },
    },
  });
  appendRollout({
    type: "event_msg",
    payload: { type: "task_complete", turn_id: turnId, last_agent_message: reply },
  });
}

let started = false;
function startSession() {
  if (started) return;
  started = true;
  appendRollout({ type: "session_meta", payload: { id: threadId, cwd: process.cwd(), cli_version: "0.180.0", base_instructions: "x".repeat(24000) } });
  emitTurn(initialPrompt);
}

if (process.stdin.isTTY) {
  try { process.stdin.setRawMode(true); } catch {}
}
process.stdin.resume();

let pasteBuf = "";
let inPaste = false;
let awaitingTrust = initialPrompt.includes("SHOW_TRUST_PROMPT");

if (awaitingTrust) {
  process.stdout.write("Trust this folder?\nPress enter to continue\n");
} else {
  setTimeout(startSession, 40);
}

process.stdin.on("data", (chunk) => {
  const s = chunk.toString("utf8");
  if (awaitingTrust && (s.includes("\r") || s.includes("\n"))) {
    awaitingTrust = false;
    log({ event: "trust_confirmed", threadId });
    startSession();
    return;
  }
  // ESC interrupt while holding a turn (unless IGNORE_ESC is set to test 1.5s grace reset)
  if (holdingTurnId && s === "\x1b") {
    if (initialPrompt.includes("IGNORE_ESC")) {
      log({ event: "esc_ignored", turnId: holdingTurnId });
      return;
    }
    const id = holdingTurnId;
    holdingTurnId = null;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    log({ event: "esc_interrupt", turnId: id });
    appendRollout({ type: "event_msg", payload: { type: "turn_aborted", turn_id: id, reason: "interrupted" } });
    return;
  }
  if (s.includes("\x1b[200~")) {
    inPaste = true;
    pasteBuf += s.split("\x1b[200~").slice(1).join("");
  } else if (inPaste) {
    pasteBuf += s;
  }
  if (inPaste && pasteBuf.includes("\x1b[201~")) {
    const text = pasteBuf.split("\x1b[201~")[0];
    pasteBuf = "";
    inPaste = false;
    if (holdingTurnId) {
      const id = holdingTurnId;
      holdingTurnId = null;
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      log({ event: "mid_turn_steer", turnId: id, text });
      const reply = "Steered mid-turn: " + text.trim();
      appendRollout({
        type: "event_msg",
        payload: { type: "item_completed", thread_id: threadId, turn_id: id, item: { type: "AgentMessage", id: "m-steer", content: [{ type: "Text", text: reply }] } },
      });
      appendRollout({ type: "event_msg", payload: { type: "task_complete", turn_id: id, last_agent_message: reply } });
    } else {
      emitTurn(text);
    }
  }
});

process.on("SIGTERM", () => process.exit(0));
`;

let root: string;
let env: NodeJS.ProcessEnv;
let board: TaskBoard;
let runtime: ExternalRuntime;
let globalConfigPath: string;

const allowedTools = ["read_file", "edit_file", "write_file", "run_command", "team_send_message"] as const;
const baseDraft: ProviderDraft = {
  id: "codex-custom",
  displayName: "Codex Local",
  protocol: "codex-cli",
  baseUrl: "http://127.0.0.1/codex-cli",
  models: [
    { id: "default", alias: "codex-default", allowedTools: [...allowedTools], reasoningEffort: "medium" },
    { id: "gpt-6.3-astra", alias: "codex-astra", allowedTools: ["read_file", "list_dir", "grep_search", "find_files", "git_status", "git_diff"], reasoningEffort: "high" },
  ],
};

function ctx() {
  return { workspaceRoot: root, home: root, env };
}

function readCalls(): Record<string, unknown>[] {
  const file = join(root, "tui-calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-tui-test-"));
  const codexHome = join(root, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const script = join(root, "codex.cjs");
  writeFileSync(script, tuiStub);
  env = {
    PATH: process.env.PATH,
    HOME: root,
    CODEX_HOME: codexHome,
    AGENT_TEAM_CODEX_BIN: script,
    OPENAI_API_KEY: "host-openai-secret-must-not-leak",
    ANTHROPIC_API_KEY: "host-anthropic-secret-must-not-leak",
  };
  globalConfigPath = join(root, "global.json");
  board = new TaskBoard({ workspaceRoot: root, boardId: "default" });
  runtime = new ExternalRuntime({ policyText: "Follow Agent Team protocol.", home: root, env, globalConfigPath });
  await saveModelProvider(ctx(), "workspace", baseDraft);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await runtime.close();
  await board.close();
  rmSync(root, { recursive: true, force: true });
});

describe("codex-cli interactive TUI (PTY) transport", () => {
  it("filters host secrets in buildCodexChildEnv, resolves binaries, and builds clean TUI args", () => {
    const filtered = buildCodexChildEnv({
      PATH: "/usr/bin",
      HOME: root,
      CODEX_HOME: join(root, ".codex"),
      LANG: "C.UTF-8",
      TERM: "xterm-256color",
      https_proxy: "http://127.0.0.1:7890",
      OPENAI_API_KEY: "must-strip",
      ANTHROPIC_API_KEY: "must-strip",
      AGENT_TEAM_CODEX_API_KEY: "must-strip-unless-explicit",
    });
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
    expect(filtered.AGENT_TEAM_CODEX_API_KEY).toBeUndefined();
    expect(filtered.https_proxy).toBe("http://127.0.0.1:7890");
    expect(filtered.CODEX_HOME).toBe(join(root, ".codex"));

    const overridden = buildCodexChildEnv(
      { PATH: "/usr/bin", HOME: root, CODEX_HOME: join(root, ".codex") },
      join(root, ".agent-team", ".codex"),
    );
    expect(overridden.CODEX_HOME).toBe(join(root, ".agent-team", ".codex"));

    // Workspace isolation takes precedence over ambient CODEX_HOME, while AGENT_TEAM_CODEX_HOME overrides.
    const wsTarget = resolveWorkspaceCodexHome({
      env: { HOME: root, CODEX_HOME: join(root, ".codex") },
      stateDir: join(root, ".agent-team"),
    });
    expect(wsTarget.codexHome).toBe(join(root, ".agent-team", ".codex"));
    const explicitTarget = resolveWorkspaceCodexHome({
      env: { HOME: root, AGENT_TEAM_CODEX_HOME: join(root, "custom-codex") },
      stateDir: join(root, ".agent-team"),
    });
    expect(explicitTarget.codexHome).toBe(join(root, "custom-codex"));

    // Rejects symlinked .agent-team/.codex pointing back at the user's main ~/.codex.
    const symlinkWs = mkdtempSync(join(tmpdir(), "codex-symlink-guard-"));
    try {
      mkdirSync(join(symlinkWs, ".agent-team"), { recursive: true });
      symlinkSync(join(root, ".codex"), join(symlinkWs, ".agent-team", ".codex"));
      expect(() =>
        ensureIsolatedCodexHome(resolveWorkspaceCodexHome({ env: { HOME: root }, stateDir: join(symlinkWs, ".agent-team") })),
      ).toThrow(/symbolic link/u);
    } finally {
      rmSync(symlinkWs, { recursive: true, force: true });
    }

    const bin = env.AGENT_TEAM_CODEX_BIN!;
    expect(resolveCodexBinary({ COMMANDCODEX_CODEX_BIN: bin })).toBe(bin);
    expect(resolveCodexBinary({ COMMANDCODEX_CODEX_BIN: join(root, "missing"), PATH: dirname(bin) })).toBe(
      resolveCodexBinary({ PATH: dirname(bin) }),
    );

    const args = buildCodexTuiArgs({
      modelId: "gpt-6.3-astra",
      reasoningEffort: "high",
      readOnly: true,
      profile: "work",
      customBaseUrl: "https://provider.example.invalid/v1",
      hasApiKey: true,
      initialPrompt: "Inspect repo",
    });
    expect(args).toContain("--no-alt-screen");
    expect(args).toContain("-p");
    expect(args).toContain("work");
    expect(args).toContain("-s");
    expect(args).toContain("read-only");
    expect(args).toContain("-a");
    expect(args).toContain("never");
    expect(args).toContain("-m");
    expect(args).toContain("gpt-6.3-astra");
    expect(args).toContain('model_provider="agy_provider"');
    expect(args).toContain('model_providers.agy_provider.base_url="https://provider.example.invalid/v1"');
    expect(args).toContain('model_providers.agy_provider.env_key="AGENT_TEAM_CODEX_API_KEY"');
    expect(args.at(-1)).toBe("Inspect repo");
  });

  it("keeps codex-cli out of presets, probes only --version, enforces credential guards, and tolerates legacy codexTransport on read", async () => {
    const request = vi.fn();
    expect(listModelProviders(ctx(), "workspace").presets.find((p) => p.id === "codex-cli")).toBeUndefined();

    const discovered = await discoverModelProvider(ctx(), "workspace", baseDraft, undefined, request);
    expect(discovered.models).toEqual(codexCliModels());
    expect(await testModelProvider(ctx(), "workspace", baseDraft, undefined, request)).toEqual({
      ok: true,
      modelCount: 5,
      models: discovered.models,
    });
    expect(request).not.toHaveBeenCalled();
    const versionCalls = readCalls().filter((c) => c.cmd === "--version");
    expect(versionCalls.length).toBeGreaterThanOrEqual(2);
    expect(versionCalls.every((c) => c.codexHome === realpathSync(join(root, ".agent-team", ".codex")))).toBe(true);
    expect(readdirSync(join(root, ".codex"))).toEqual([]);

    // Rejects remote HTTPS without credentials and rejects placeholder loopback with credentials.
    for (const bad of [{ baseUrl: "https://remote.invalid" }, { apiKey: "forbidden" }, { apiKeyEnv: "OPENAI_API_KEY" }]) {
      await expect(saveModelProvider(ctx(), "workspace", { ...baseDraft, ...bad })).rejects.toThrow(/codex-cli/u);
    }

    // Backwards compatibility: existing models.json entries with legacy codexTransport load cleanly.
    writeFileSync(
      join(root, ".agent-team", "models.json"),
      JSON.stringify({
        providers: {
          legacy: {
            displayName: "Legacy Codex",
            protocol: "codex-cli",
            baseUrl: "https://api.legacy.invalid/v1",
            apiKey: "sk-legacy-12345678",
            codexTransport: "exec",
            aliases: ["legacy/gpt-6.3-astra"],
          },
        },
        models: {
          "legacy/gpt-6.3-astra": {
            protocol: "codex-cli",
            baseUrl: "https://api.legacy.invalid/v1",
            modelId: "gpt-6.3-astra",
            apiKey: "sk-legacy-12345678",
            codexTransport: "exec",
          },
        },
      }),
    );
    const registry = loadModelRegistry(root, { globalConfigPath, env });
    expect(registry.getModel("legacy/gpt-6.3-astra").protocol).toBe("codex-cli");
    const listed = listModelProviders(ctx(), "workspace");
    expect(listed.providers.find((p) => p.id === "legacy")).toBeDefined();
    expect(listed.providers.find((p) => p.id === "legacy")).not.toHaveProperty("codexTransport");

    // Probe failure when binary exits non-zero.
    writeFileSync(join(root, "fail-version"), "");
    await expect(testModelProvider(ctx(), "workspace", baseDraft, undefined, request)).rejects.toThrow(/--version failed/u);
  });

  it("runs multi-turn interactive TUI in one real PTY, dismisses trust prompt, streams tools/thinking/usage, and switches models cleanly", async () => {
    await runtime.spawn(board, {
      name: "coder",
      modelAlias: "codex-default",
      rolePrompt: "Work cleanly.",
      initialMessage: "SHOW_TRUST_PROMPT DO_TOOLS initial task",
      allowedTools,
    });
    const turn1 = await runtime.wait(board, { memberIds: ["ext:coder"], mode: "all", timeoutSeconds: 10 });
    const snap1 = turn1.members.find((m) => m.member_id === "ext:coder");
    expect(snap1?.status).toBe("idle");
    expect(snap1?.last_summary).toContain("TUI turn 1");
    expect(snap1?.usage.total_tokens).toBe(145);

    const callsAfter1 = readCalls();
    const tui1 = callsAfter1.find((c) => c.cmd === "tui");
    expect(tui1?.isTTY).toBe(true);
    expect(tui1?.term).toBe("xterm-256color");
    expect(tui1?.sandbox).toBe("workspace-write");
    expect(tui1?.codexHome).toBe(realpathSync(join(root, ".agent-team", ".codex")));
    expect(existsSync(join(root, ".agent-team", ".codex", "sessions"))).toBe(true);
    expect(readdirSync(join(root, ".codex"))).toEqual([]);
    expect(callsAfter1.some((c) => c.event === "trust_confirmed")).toBe(true);
    expect(tui1?.envKeys).not.toContain("OPENAI_API_KEY");

    // Turn 2 reuses the SAME live PTY process via bracketed paste.
    await runtime.message(board, { memberId: "ext:coder", message: "Follow-up question line 1\nline 2" });
    const turn2 = await runtime.wait(board, { memberIds: ["ext:coder"], mode: "all", timeoutSeconds: 10 });
    const snap2 = turn2.members.find((m) => m.member_id === "ext:coder");
    expect(snap2?.status).toBe("idle");
    expect(snap2?.last_summary).toContain("TUI turn 2");
    expect(readCalls().filter((c) => c.cmd === "tui")).toHaveLength(1);

    // Verify member transcript recorded thinking, tool call, tool result, and replies.
    const transcript = await runtime.memberTranscript(board, "ext:coder", 0, 50);
    const rawTranscript = JSON.stringify(transcript.entries);
    expect(rawTranscript).toContain("Inspecting workspace files");
    expect(rawTranscript).toContain("run_command");
    expect(rawTranscript).toContain("src/app.ts");

    // switchModel to read-only codex-astra restarts PTY with new model and read-only sandbox.
    await runtime.switchModel(board, "ext:coder", "codex-astra");
    await runtime.message(board, { memberId: "ext:coder", message: "Inspect after switch" });
    const turn3 = await runtime.wait(board, { memberIds: ["ext:coder"], mode: "all", timeoutSeconds: 10 });
    const snap3 = turn3.members.find((m) => m.member_id === "ext:coder");
    expect(snap3?.status).toBe("idle");
    expect(snap3?.last_summary).toContain("model=gpt-6.3-astra");
    expect(snap3?.last_summary).toContain("sandbox=read-only");
    expect(readCalls().filter((c) => c.cmd === "tui")).toHaveLength(2);
  });

  it("supports remote HTTPS baseUrl + API key with env isolation, redaction, and concurrent multi-teammate rollout matching", async () => {
    const keyA = "sk-test-a-secret-11111111";
    const keyB = "sk-test-b-secret-22222222";
    await saveModelProvider(ctx(), "workspace", {
      id: "provider-a",
      displayName: "Provider A Codex",
      protocol: "codex-cli",
      baseUrl: "https://provider-a.example.invalid/v1",
      apiKey: keyA,
      codexProfile: "profile_a",
      models: [{ id: "gpt-6.3-astra", alias: "provider-a/astra", allowedTools: [...allowedTools] }],
    });
    await saveModelProvider(ctx(), "workspace", {
      id: "provider-b",
      displayName: "Provider B Codex",
      protocol: "codex-cli",
      baseUrl: "https://provider-b.example.invalid/v1",
      apiKey: keyB,
      models: [{ id: "gpt-6.3-astra", alias: "provider-b/astra", allowedTools: [...allowedTools] }],
    });

    // Re-fetching without re-typing apiKey retains stored credential.
    const refetched = await discoverModelProvider(ctx(), "workspace", {
      id: "provider-a",
      displayName: "Provider A Codex",
      protocol: "codex-cli",
      baseUrl: "https://provider-a.example.invalid/v1",
      codexProfile: "profile_a",
    });
    expect(refetched.models).toEqual(codexCliModels());

    // Spawn BOTH concurrently in the exact same workspace.
    await Promise.all([
      runtime.spawn(board, { name: "worker-a", modelAlias: "provider-a/astra", rolePrompt: "A", initialMessage: "ping-alpha", allowedTools }),
      runtime.spawn(board, { name: "worker-b", modelAlias: "provider-b/astra", rolePrompt: "B", initialMessage: "ping-beta", allowedTools }),
    ]);
    const waited = await runtime.wait(board, { memberIds: ["ext:worker-a", "ext:worker-b"], mode: "all", timeoutSeconds: 10 });
    const summaryA = waited.members.find((m) => m.member_id === "ext:worker-a")?.last_summary ?? "";
    const summaryB = waited.members.find((m) => m.member_id === "ext:worker-b")?.last_summary ?? "";

    expect(summaryA).toContain("ping-alpha");
    expect(summaryA).toContain("profile=profile_a");
    expect(summaryA).not.toContain(keyA);

    expect(summaryB).toContain("ping-beta");
    expect(summaryB).toContain("profile=default");
    expect(summaryB).not.toContain(keyB);

    const tuiCalls = readCalls().filter((c) => c.cmd === "tui");
    const callA = tuiCalls.find((c) => c.codexApiKey === keyA);
    const callB = tuiCalls.find((c) => c.codexApiKey === keyB);
    expect(callA?.configOverrides).toContain('model_providers.agy_provider.base_url="https://provider-a.example.invalid/v1"');
    expect(callB?.configOverrides).toContain('model_providers.agy_provider.base_url="https://provider-b.example.invalid/v1"');
    expect(JSON.stringify(callA?.argv)).not.toContain(keyA);
    expect(JSON.stringify(callB?.argv)).not.toContain(keyB);
  });

  it("delivers live mid-turn steering, handles ESC abort on kill, and surfaces 403 rollout errors cleanly", async () => {
    // 1. Live mid-turn steering via PTY bracketed paste.
    await runtime.spawn(board, {
      name: "steerer",
      modelAlias: "codex-default",
      rolePrompt: "Work carefully.",
      initialMessage: "HOLD_FOR_EVENT",
      allowedTools,
    });
    await expect.poll(() => readCalls().some((c) => c.cmd === "tui"), { timeout: 5000 }).toBe(true);
    await new Promise((r) => setTimeout(r, 250));

    const steered = await runtime.message(board, {
      memberId: "ext:steerer",
      message: "Pivot to auth.ts",
      deliveryMode: "steering",
    });
    expect(steered.delivery).toBe("queued_steering");
    const steerDone = await runtime.wait(board, { memberIds: ["ext:steerer"], mode: "all", timeoutSeconds: 8 });
    expect(steerDone.members.find((m) => m.member_id === "ext:steerer")?.last_summary).toBe("Steered mid-turn: Pivot to auth.ts");

    // 2. ESC interrupt on kill.
    await runtime.spawn(board, {
      name: "abortable",
      modelAlias: "codex-default",
      rolePrompt: "Work carefully.",
      initialMessage: "HOLD_FOR_EVENT",
      allowedTools,
    });
    await expect.poll(() => readCalls().filter((c) => c.cmd === "tui").length >= 2, { timeout: 5000 }).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    const killed = await runtime.kill(board, "ext:abortable");
    expect(killed.status).toBe("killed");

    // 3. Structured 403 error from task_complete.error.
    await runtime.spawn(board, {
      name: "err403",
      modelAlias: "codex-default",
      rolePrompt: "Work carefully.",
      initialMessage: "TRIGGER_403",
      allowedTools,
    });
    const errDone = await runtime.wait(board, { memberIds: ["ext:err403"], mode: "all", timeoutSeconds: 8 });
    const errSnap = errDone.members.find((m) => m.member_id === "ext:err403");
    expect(errSnap?.status).toBe("failed");
    expect(errSnap?.last_error).toContain("403 Forbidden");
  });

  it("meters per-step Codex turns, USD pricing, unpriced remote honesty, commentary/custom_tool_call transcripts, and mid-turn budget cutoffs", async () => {
    await saveModelProvider(ctx(), "workspace", {
      id: "priced-provider",
      displayName: "Priced Provider",
      protocol: "codex-cli",
      baseUrl: "https://priced.example.invalid/v1",
      apiKey: "sk-priced-secret-12345678",
      models: [
        {
          id: "gpt-6.3-astra",
          alias: "priced-provider/astra",
          allowedTools: [...allowedTools],
          pricing: { input: 2.5, output: 10, cacheRead: 0.5, cacheWrite: 0 },
        },
        {
          id: "gpt-5.4",
          alias: "priced-provider/unpriced",
          allowedTools: [...allowedTools],
        },
      ],
    });

    // 1. Multi-step Codex turn: 2 model steps (no double-count from duplicate token_count),
    // exact USD pricing calculation, and live commentary + custom_tool_call transcript capture.
    await runtime.spawn(board, {
      name: "auditor",
      modelAlias: "priced-provider/astra",
      rolePrompt: "Audit thoroughly.",
      initialMessage: "MULTI_STEP_AUDIT",
      allowedTools,
    });
    const auditDone = await runtime.wait(board, { memberIds: ["ext:auditor"], mode: "all", timeoutSeconds: 10 });
    const auditSnap = auditDone.members.find((m) => m.member_id === "ext:auditor");
    expect(auditSnap?.status).toBe("idle");
    expect(auditSnap?.turn_count).toBe(2);
    expect(auditSnap?.usage_by_model?.[0]?.requests).toBe(2);
    expect(auditSnap?.usage.input).toBe(1800); // (1000-200) + (2000-1000)
    expect(auditSnap?.usage.cache_read).toBe(1200); // 200 + 1000
    expect(auditSnap?.usage.output).toBe(300); // 100 + 200
    expect(auditSnap?.usage.total_tokens).toBe(3300);
    expect(auditSnap?.cost_estimable).toBe(true);
    // Expected USD: (1800 * 2.5 + 1200 * 0.5 + 300 * 10) / 1e6 = (4500 + 600 + 3000) / 1e6 = 0.0081
    expect(auditSnap?.usage.cost.total).toBeCloseTo(0.0081, 6);

    const transcript = await runtime.memberTranscript(board, "ext:auditor", 0, 50);
    const rawTranscript = JSON.stringify(transcript.entries);
    expect(rawTranscript).toContain("Checking diff and tools first.");
    expect(rawTranscript).toContain("ALL_TOOLS.map");
    expect(rawTranscript).toContain("git diff --stat");
    expect(rawTranscript).toContain("Audit complete across 2 Codex model steps.");

    // 2. Unpriced remote Codex endpoint honestly reports cost_estimable: false.
    await runtime.spawn(board, {
      name: "unpriced-w",
      modelAlias: "priced-provider/unpriced",
      rolePrompt: "Check.",
      initialMessage: "simple check",
      allowedTools,
    });
    const unpricedDone = await runtime.wait(board, { memberIds: ["ext:unpriced-w"], mode: "all", timeoutSeconds: 10 });
    const unpricedSnap = unpricedDone.members.find((m) => m.member_id === "ext:unpriced-w");
    expect(unpricedSnap?.status).toBe("idle");
    expect(unpricedSnap?.cost_estimable).toBe(false);
    expect(unpricedSnap?.usage_by_model?.[0]?.priced).toBe(false);

    // 3. Mid-turn maxTurns cutoff: stops via ESC after Step 1 before Step 2 runs, pausing as blocked.
    await runtime.spawn(board, {
      name: "turn-capped",
      modelAlias: "priced-provider/astra",
      rolePrompt: "Audit.",
      initialMessage: "MULTI_STEP_AUDIT",
      allowedTools,
      maxTurns: 1,
    });
    const cappedDone = await runtime.wait(board, { memberIds: ["ext:turn-capped"], mode: "all", timeoutSeconds: 10 });
    const cappedSnap = cappedDone.members.find((m) => m.member_id === "ext:turn-capped");
    expect(cappedSnap?.status).toBe("blocked");
    expect(cappedSnap?.turn_count).toBe(1);
    expect(cappedSnap?.budget.exhausted).toContain("turns");
    expect(cappedSnap?.usage.total_tokens).toBe(1100); // Stopped after Step 1 (1000+100), Step 2 never ran!

    // 4. Mid-turn maxCostUsd cutoff: Step 1 costs $0.0031 > $0.002 ceiling -> stops immediately via ESC.
    await runtime.spawn(board, {
      name: "cost-capped",
      modelAlias: "priced-provider/astra",
      rolePrompt: "Audit.",
      initialMessage: "MULTI_STEP_AUDIT",
      allowedTools,
      maxCostUsd: 0.002,
    });
    const costDone = await runtime.wait(board, { memberIds: ["ext:cost-capped"], mode: "all", timeoutSeconds: 10 });
    const costSnap = costDone.members.find((m) => m.member_id === "ext:cost-capped");
    expect(costSnap?.status).toBe("blocked");
    expect(costSnap?.turn_count).toBe(1);
    expect(costSnap?.budget.exhausted).toContain("cost");
    expect(costSnap?.usage.cost.total).toBeCloseTo(0.0031, 6);
  });

  it("supports Windows ConPTY helpers, exec compatibility fallback, loopback proxy auth, and budget timeout process reset", async () => {
    // 1. Win32 command-line quoting & ConPTY bridge C# 5 compatibility checks.
    expect(quoteWindowsArg("")).toBe('""');
    expect(quoteWindowsArg("simple")).toBe("simple");
    expect(quoteWindowsArg('say "hi" \\')).toBe('"say \\"hi\\" \\\\"');
    expect(buildWindowsCommandLine("C:\\Program Files\\Codex\\codex.exe", ["--no-alt-screen", "hello world"])).toBe(
      '"C:\\Program Files\\Codex\\codex.exe" --no-alt-screen "hello world"',
    );
    expect(buildWindowsCommandLine("C:\\bin\\codex.cmd", ["--no-alt-screen", "line1\nline2"])).toBeNull();
    expect(WINDOWS_CONPTY_BRIDGE).toContain("CreatePseudoConsole");
    expect(WINDOWS_CONPTY_BRIDGE).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE");
    expect(WINDOWS_CONPTY_BRIDGE).not.toContain("Marshal.SizeOf<");

    const fallbackArgs1 = buildCodexExecFallbackArgs({
      modelId: "gpt-6.3-astra",
      reasoningEffort: "high",
      readOnly: true,
      profile: "work",
      customBaseUrl: "https://provider.example.invalid/v1",
      hasApiKey: true,
    });
    expect(fallbackArgs1).toContain("exec");
    expect(fallbackArgs1).toContain("--json");
    expect(fallbackArgs1.at(-1)).toBe("-");
    const fallbackArgs2 = buildCodexExecFallbackArgs({
      modelId: "gpt-6.3-astra",
      threadId: "01a2-thread-1",
    });
    expect(fallbackArgs2).toContain("resume");
    expect(fallbackArgs2).toContain("01a2-thread-1");

    // 2. Loopback proxy with explicit credentials retains apiKey / apiKeyEnv, while keyless loopback still works.
    const proxyKey = "sk-local-proxy-secret-9999";
    const savedProxy = await saveModelProvider(ctx(), "workspace", {
      id: "local-proxy",
      displayName: "Local Proxy Codex",
      protocol: "codex-cli",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: proxyKey,
      models: [{
        id: "gpt-6.3-astra",
        alias: "local-proxy/astra",
        allowedTools: [...allowedTools],
        pricing: { input: 2.5, output: 10, cacheRead: 0.5, cacheWrite: 0 },
      }],
    });
    const proxyRow = savedProxy.providers.find((p) => p.id === "local-proxy");
    expect(proxyRow?.credential.configured).toBe(true);
    expect(proxyRow?.credential.keyPreview).toBe("••••••••");
    // Re-saving same-origin without re-typing apiKey preserves stored credential.
    const resavedProxy = await saveModelProvider(ctx(), "workspace", {
      id: "local-proxy",
      displayName: "Local Proxy Codex v2",
      protocol: "codex-cli",
      baseUrl: "http://127.0.0.1:8080/v1",
    });
    expect(resavedProxy.providers.find((p) => p.id === "local-proxy")?.credential.keyPreview).toBe("••••••••");
    const proxyRegistry = loadModelRegistry(root, { globalConfigPath, env });
    expect(proxyRegistry.getApiKey("local-proxy/astra")).toBe(proxyKey);

    // Keyless non-placeholder loopback proxy also saves cleanly.
    const keylessProxy = await saveModelProvider(ctx(), "workspace", {
      id: "local-open",
      displayName: "Local Open Proxy",
      protocol: "codex-cli",
      baseUrl: "http://127.0.0.1:8081/v1",
      models: [{ id: "gpt-6.3-astra", alias: "local-open/astra", allowedTools: [...allowedTools] }],
    });
    expect(keylessProxy.providers.find((p) => p.id === "local-open")?.credential.configured).toBe(true);
    expect(keylessProxy.providers.find((p) => p.id === "local-open")?.credential.keyPreview).toBeUndefined();

    // 3. Exec compatibility fallback (used when Windows ConPTY is unavailable): multi-turn resume,
    // isolated .agent-team/.codex, loopback proxy API key, and USD pricing.
    const fallbackEnv = { ...env, AGENT_TEAM_CODEX_PTY_FALLBACK: "1" };
    const fallbackRuntime = new ExternalRuntime({
      policyText: "Follow Agent Team protocol.",
      home: root,
      env: fallbackEnv,
      globalConfigPath,
    });
    try {
      await fallbackRuntime.spawn(board, {
        name: "win-fallback",
        modelAlias: "local-proxy/astra",
        rolePrompt: "Work cleanly.",
        initialMessage: "First fallback turn",
        allowedTools,
      });
      const fb1 = await fallbackRuntime.wait(board, { memberIds: ["ext:win-fallback"], mode: "all", timeoutSeconds: 10 });
      const fbSnap1 = fb1.members.find((m) => m.member_id === "ext:win-fallback");
      expect(fbSnap1?.status).toBe("idle");
      expect(fbSnap1?.last_summary).toContain("EXEC started");
      expect(fbSnap1?.turn_count).toBe(1);
      expect(fbSnap1?.usage.cost.total).toBeCloseTo(0.0031, 6);

      await fallbackRuntime.message(board, { memberId: "ext:win-fallback", message: "Second fallback turn" });
      const fb2 = await fallbackRuntime.wait(board, { memberIds: ["ext:win-fallback"], mode: "all", timeoutSeconds: 10 });
      const fbSnap2 = fb2.members.find((m) => m.member_id === "ext:win-fallback");
      expect(fbSnap2?.status).toBe("idle");
      expect(fbSnap2?.last_summary).toContain("EXEC resumed");
      expect(fbSnap2?.turn_count).toBe(2);

      const execCalls = readCalls().filter((c) => c.cmd === "exec" || c.cmd === "exec_resume");
      expect(execCalls).toHaveLength(2);
      expect(execCalls[0]?.codexApiKey).toBe(proxyKey);
      expect(execCalls[0]?.codexHome).toBe(realpathSync(join(root, ".agent-team", ".codex")));
      expect(execCalls[1]?.threadId).toBe(execCalls[0]?.threadId);
    } finally {
      await fallbackRuntime.close();
    }

    // 4. Budget cutoff grace timeout resets hung PTY so the next turn launches a fresh PTY process.
    const callsBeforeReset = readCalls().filter((c) => c.cmd === "tui").length;
    await runtime.spawn(board, {
      name: "hung-budget",
      modelAlias: "local-proxy/astra",
      rolePrompt: "Audit.",
      initialMessage: "IGNORE_ESC MULTI_STEP_AUDIT",
      allowedTools,
      maxTurns: 1,
    });
    const hungDone = await runtime.wait(board, { memberIds: ["ext:hung-budget"], mode: "all", timeoutSeconds: 10 });
    expect(hungDone.members.find((m) => m.member_id === "ext:hung-budget")?.status).toBe("blocked");
    expect(readCalls().some((c) => c.event === "esc_ignored")).toBe(true);

    // Wait briefly for resetProcess() to finish killing the hung bridge, then resume via continueMember.
    await new Promise((r) => setTimeout(r, 400));
    await runtime.continueMember(board, "ext:hung-budget", { extraTurns: 2 });
    const recovered = await runtime.wait(board, { memberIds: ["ext:hung-budget"], mode: "all", timeoutSeconds: 10 });
    expect(recovered.members.find((m) => m.member_id === "ext:hung-budget")?.status).toBe("idle");
    // A brand-new PTY process must have been spawned rather than pasting into the hung one.
    expect(readCalls().filter((c) => c.cmd === "tui").length).toBe(callsBeforeReset + 2);
  });

  it("mounts in-process authenticated MCP board tools so Codex teammates can claim tasks and display them on the panel", async () => {
    const created = await board.createTask({
      subject: "Audit workspace changes",
      description: "Verify read-only Codex teammate can claim this task via MCP.",
      caller: "lead",
    });

    await runtime.spawn(board, {
      name: "mcp-auditor",
      modelAlias: "codex-astra",
      rolePrompt: "Claim and audit the assigned task.",
      initialMessage: `MCP_BOARD_CLAIM_AND_COMPLETE TASK_ID=${created.id}`,
      allowedTools: ["read_file", "list_dir"],
      readOnly: true,
    });
    const done = await runtime.wait(board, { memberIds: ["ext:mcp-auditor"], mode: "all", timeoutSeconds: 10 });
    const snap = done.members.find((m) => m.member_id === "ext:mcp-auditor");
    expect(snap?.status).toBe("idle");
    expect(snap?.last_summary).toContain(`Claimed ${created.id} as ext:mcp-auditor`);
    // Per-session MCP bearer token must never leak in summary or argv.
    expect(snap?.last_summary).toContain("token=[redacted]");

    const mcpCheck = readCalls().find((c) => c.event === "mcp_board_checked");
    expect(mcpCheck?.unauthStatus).toBe(401);
    expect(mcpCheck?.initServer).toBe("agent-team-member");
    expect(mcpCheck?.toolNames).toEqual(expect.arrayContaining([
      "team_task_list", "team_task_get", "team_task_create", "team_task_update", "team_member_message",
    ]));
    expect(mcpCheck?.claimedOwner).toBe("ext:mcp-auditor");
    expect(mcpCheck?.claimedStatus).toBe("in_progress");
    expect(mcpCheck?.leadDeniedError).toBe(true);

    const tuiCall = readCalls().find((c) => c.cmd === "tui");
    expect(tuiCall?.hasMcpToken).toBe(true);
    expect(String(tuiCall?.noProxy ?? "")).toContain("127.0.0.1");
    expect(String(tuiCall?.noProxy ?? "")).toContain("localhost");

    // Verify task ownership persisted on the TaskBoard AND surfaces on the UI panel snapshot!
    const boardTask = await board.getTask({ taskId: created.id });
    expect(boardTask.owner).toBe("ext:mcp-auditor");
    expect(boardTask.status).toBe("in_progress");

    const uiSnapshot = await buildUiSnapshot(board, env);
    const memberNode = uiSnapshot.nodes.find((n) => n.id === "ext:mcp-auditor");
    expect(memberNode?.task_ids).toContain(created.id);
  });

  it("deduplicates direct shell/patch tool calls, survives transient rollout retry errors, resets TUI on unexpected turn_aborted, and sets both NO_PROXY/no_proxy", async () => {
    // 1. ensureLoopbackNoProxy populates both NO_PROXY and no_proxy on POSIX without duplicates.
    const proxyEnv: NodeJS.ProcessEnv = { http_proxy: "http://127.0.0.1:7890", no_proxy: "internal.corp,localhost" };
    ensureLoopbackNoProxy(proxyEnv);
    expect(proxyEnv.NO_PROXY).toContain("127.0.0.1");
    expect(proxyEnv.NO_PROXY).toContain("localhost");
    expect(proxyEnv.NO_PROXY).toContain("internal.corp");
    if (process.platform !== "win32") {
      expect(proxyEnv.no_proxy).toBe(proxyEnv.NO_PROXY);
    }

    // 2. Direct function_call(exec_command) + CommandExecution and apply_patch + FileChange
    // do not emit duplicate run_command / edit_file tool calls, keep modified_files, and survive transient errors.
    await runtime.spawn(board, {
      name: "dedup-retry",
      modelAlias: "codex-default",
      rolePrompt: "Work cleanly.",
      initialMessage: "DEDUP_AND_RETRY",
      allowedTools,
    });
    const done = await runtime.wait(board, { memberIds: ["ext:dedup-retry"], mode: "all", timeoutSeconds: 10 });
    const snap = done.members.find((m) => m.member_id === "ext:dedup-retry");
    expect(snap?.status).toBe("idle");
    expect(snap?.last_summary).toBe("Recovered cleanly after transient retry.");

    const transcript = await runtime.memberTranscript(board, "ext:dedup-retry", 0, 50);
    const toolNames = transcript.entries.flatMap((entry) =>
      entry.blocks.filter((b) => b.kind === "tool_call" && typeof b.tool === "string").map((b) => b.tool!),
    );
    expect(toolNames).toEqual(["exec_command", "apply_patch"]);

    // 3. Unexpected turn_aborted resets the TUI bridge so the next prompt launches a fresh PTY process.
    const tuiBefore = readCalls().filter((c) => c.cmd === "tui").length;
    await runtime.spawn(board, {
      name: "abort-reset",
      modelAlias: "codex-default",
      rolePrompt: "Work cleanly.",
      initialMessage: "UNEXPECTED_ABORT",
      allowedTools,
    });
    const aborted = await runtime.wait(board, { memberIds: ["ext:abort-reset"], mode: "all", timeoutSeconds: 10 });
    expect(aborted.members.find((m) => m.member_id === "ext:abort-reset")?.status).toBe("failed");

    await new Promise((r) => setTimeout(r, 300));
    await runtime.message(board, { memberId: "ext:abort-reset", message: "fresh turn after abort" });
    const afterRecovery = await runtime.wait(board, { memberIds: ["ext:abort-reset"], mode: "all", timeoutSeconds: 10 });
    expect(afterRecovery.members.find((m) => m.member_id === "ext:abort-reset")?.status).toBe("idle");
    expect(afterRecovery.members.find((m) => m.member_id === "ext:abort-reset")?.last_summary).toContain("fresh turn after abort");
    expect(readCalls().filter((c) => c.cmd === "tui").length).toBe(tuiBefore + 2);
  });
});

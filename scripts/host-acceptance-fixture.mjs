// Manual Antigravity v0.3.5 acceptance fixture. Node built-ins only; no outbound requests or filesystem writes.
// Run `node scripts/host-acceptance-fixture.mjs --help` for setup and reset instructions.
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const HOST = "127.0.0.1";
const PROVIDER = "agy-v035-local";
const MODEL = "agy-v035-fixture";
const ALIAS = `${PROVIDER}/${MODEL}`;
const MEMBER = `ext:${MODEL}`;
const START = "AGY_V035_LOCAL_RUN";
const SEARCH_PROVIDER = "agy-v035-search";
const SEARCH_TEST_QUERY = "Example Domain";
const SEARCH_QUERY = "Synthetic search for AGY v0.3.5 fixture";
const SEARCH_TITLE = "AGY v0.3.5 loopback evidence";
const SEARCH_SNIPPET = "Synthetic search snippet.";
const CANARY = "sk-AGY-V035-LOCAL-FIXTURE-NOT-A-KEY"; // Public, deliberately fake; never send a real credential.
const FILES = "agy-v035-fixture";
const EVIDENCE_PATH = `${FILES}/evidence.txt`;
const DENIED_PATH = `${FILES}/denied.txt`;
const EVIDENCE_TEXT = "AGY V0.3.5 LOCAL FIXTURE EVIDENCE\n";
const TASK_OUTPUT = "AGY V0.3.5 local evidence written.";
const THINKING = "Synthetic reasoning: loopback search and scoped write passed.";
const FINAL = "AGY V0.3.5 LOCAL FIXTURE COMPLETE.";
const TOOLS = ["team_task_create", "team_task_get", "team_task_list", "team_task_update", "web_search", "write_file"];
const MAX_BODY_BYTES = 1024 * 1024;
const RUN = randomUUID().slice(0, 8);
const callId = (turn) => `call_agy035_${RUN}_${turn}`;

const usage = [
  'Usage: node scripts/host-acceptance-fixture.mjs --workspace "ABSOLUTE_DISPOSABLE_DIRECTORY" [--port 0] [--delay-ms 0]',
  "The workspace must already exist; never use a real project. Port 0 chooses an ephemeral port.",
  "Accepts one scripted run per process. Ctrl+C stops it. Retry with a fresh board and no fixture artifacts",
  "(use a fresh scratch workspace after any write); restart on the same port or update both URLs.",
  `Model: ${PROVIDER} / OpenAI Completions / ${MODEL}; alias ${ALIAS}; default effort low; max turns 8.`,
  "Model and spawn tool allowlists: web_search,write_file. Leave model key and key environment variable blank.",
  "A public fake token in the synthetic responses tests masking; it is not a provider credential.",
  `Search: ${SEARCH_PROVIDER}, GET, auth none, template {"q":"{{query}}"}; items / name / link / description; fallback off.`,
  "Use the workspace/project scope for both providers. The search result points to a reserved .invalid hostname; do not open it.",
  `Plan: one ready task scoped only to ${EVIDENCE_PATH} on a fresh strict board. Approve explicitly as user.`,
  `Spawn ${MODEL} in inherit mode with reasoning_effort=high and initial_message exactly ${START}.`,
  `Expected: ${EVIDENCE_PATH} created, ${DENIED_PATH} absent, [redacted] in task output/thinking/final.`,
  "Close the pane before spawning; --delay-ms (0–30000) optionally holds the final SSE response after task completion.",
].join("\n");

class Rejection extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, message, status = 409) {
  if (!condition) throw new Rejection(status, message);
}

function boundedInteger(value, max) {
  if (!/^\d{1,5}$/u.test(value) || Number(value) > max) throw new Error("invalid number");
  return Number(value);
}

function log(event) {
  // Only constants, validated fixture state and synthetic IDs belong in this sink.
  process.stdout.write(`[agy-v035-fixture] ${event}\n`);
}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

function sse(response, id, delta, finish = null) {
  response.write(`data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created: 1, model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
}

function startSse(response) {
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
}

function finishSse(response, id, finish) {
  sse(response, id, {}, finish);
  response.end("data: [DONE]\n\n");
}

function messageText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text).join("") : "";
}

function parseJson(text, error, status) {
  try { return JSON.parse(text); } catch { throw new Rejection(status, error); }
}

async function readChat(request) {
  requireThat(!(Number(request.headers["content-length"]) > MAX_BODY_BYTES), "Chat body is too large.", 413);
  const parts = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    requireThat(size <= MAX_BODY_BYTES, "Chat body is too large.", 413);
    parts.push(part);
  }
  const raw = Buffer.concat(parts, size).toString("utf8");
  requireThat(!raw.includes(CANARY), "The synthetic credential reached the chat payload unmasked.");
  const body = parseJson(raw, "Invalid chat JSON.", 400);
  requireThat(body?.model === MODEL && Array.isArray(body.messages), "Use the fixture model and a messages array.", 400);
  return body;
}

async function statIfPresent(path) {
  try { return await lstat(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function run({ workspace, port, delayMs }) {
  const root = await realpath(workspace);
  const comparablePath = (value) => process.platform === "win32" ? normalize(value).toLowerCase() : normalize(value);
  const evidenceDir = join(root, FILES);
  const evidencePath = join(root, EVIDENCE_PATH);
  const deniedPath = join(root, DENIED_PATH);
  requireThat((await lstat(root)).isDirectory(), "Choose an existing disposable workspace directory.");
  requireThat(!(await statIfPresent(evidenceDir)), "Use a fresh scratch workspace without the fixture output directory.");

  let turn = 0;
  let busy = false;
  let searched = false;
  let task;

  async function nextCall(result) {
    switch (turn) {
      case 0:
        requireThat(!(await statIfPresent(evidenceDir)), "Fixture output directory already exists; use a fresh workspace.");
        return ["team_task_list", { status: "pending", unowned: true, ready: true, limit: 2 }, "list ready tasks"];
      case 1: {
        const listed = parseJson(result, "Expected task list JSON.", 409);
        const candidate = listed?.tasks?.[0];
        requireThat(listed?.total === 1 && Array.isArray(listed.tasks) && listed.tasks.length === 1 &&
          candidate?.ready === true && candidate.status === "pending" && candidate.owner === null &&
          typeof candidate.id === "string" && /^task-[1-9]\d*$/u.test(candidate.id) && Number.isSafeInteger(candidate.revision) &&
          candidate.revision > 0 && Array.isArray(candidate.write_scopes) &&
          candidate.write_scopes.length === 1 && candidate.write_scopes[0] === EVIDENCE_PATH,
          "Expected exactly one ready, unowned task with the fixture evidence write scope.");
        task = candidate;
        return ["team_task_update", { task_id: task.id, expected_revision: task.revision, action: "claim" },
          `claim ready ${task.id} at revision ${task.revision}; exact write scope ${EVIDENCE_PATH}`];
      }
      case 2: {
        const claimed = parseJson(result, "Expected task claim JSON.", 409);
        requireThat(claimed?.id === task.id && claimed.status === "in_progress" && claimed.owner === MEMBER &&
          claimed.revision === task.revision + 1, "The fixture worker did not acquire the task at the next revision.");
        task = claimed;
        return ["web_search", { query: SEARCH_QUERY, count: 1 }, `search after ${task.id} claim confirmed at revision ${task.revision}`];
      }
      case 3: {
        const results = parseJson(result, "Expected search result JSON.", 409);
        requireThat(searched && Array.isArray(results) && results.length === 1 && results[0]?.title === SEARCH_TITLE &&
          results[0].snippet === `${SEARCH_SNIPPET} [redacted]`, "Expected one loopback hit with a masked synthetic snippet.");
        return ["write_file", { path: DENIED_PATH, content: "Incorrectly authorized synthetic fixture write.\n" },
          "probe out-of-task-scope write after masked loopback search"];
      }
      case 4:
        requireThat(result.includes("TEAM_UNAUTHORIZED") && result.includes("outside the write_scopes") &&
          result.replaceAll("\\", "/").includes(DENIED_PATH), "Expected an explicit out-of-scope denial for the scratch probe.");
        requireThat(!(await statIfPresent(evidenceDir)), "Denial had unexpected filesystem side effects; do not proceed.");
        return ["write_file", { path: EVIDENCE_PATH, content: EVIDENCE_TEXT }, `create ${EVIDENCE_PATH} after denial; ${DENIED_PATH} absent`];
      case 5: {
        requireThat(result.replaceAll("\\", "/") === `Created ${EVIDENCE_PATH} (${Buffer.byteLength(EVIDENCE_TEXT)} bytes)`,
          "Expected the scoped write to create the new fixture evidence.");
        requireThat((await statIfPresent(evidenceDir))?.isDirectory(), "Expected a regular fixture output directory.");
        const file = await statIfPresent(evidencePath);
        requireThat(file?.isFile() && file.nlink === 1 && file.size === Buffer.byteLength(EVIDENCE_TEXT) &&
          (await readFile(evidencePath, "utf8")) === EVIDENCE_TEXT && !(await statIfPresent(deniedPath)),
          "Disk evidence mismatch: expected the synthetic file only, no out-of-scope file.");
        return ["team_task_update", { task_id: task.id, expected_revision: task.revision, action: "complete", output: `${TASK_OUTPUT} ${CANARY}` },
          `complete ${task.id} after verifying ${Buffer.byteLength(EVIDENCE_TEXT)}-byte file on disk`];
      }
      case 6: {
        const completed = parseJson(result, "Expected task completion JSON.", 409);
        requireThat(completed?.id === task.id && completed.status === "completed" && completed.owner === MEMBER &&
          completed.revision === task.revision + 1 && completed.output === `${TASK_OUTPUT} [redacted]`,
          "Expected completed task owned by the worker with masked output.");
        return null;
      }
      default:
        throw new Rejection(409, "Unexpected scripted turn.");
    }
  }

  async function chat(request, response) {
    const body = await readChat(request);
    const users = body.messages.filter((message) => message?.role === "user");
    const armed = users.some((message) => messageText(message.content) === START);
    if (!armed) {
      requireThat((body.tools === undefined || (Array.isArray(body.tools) && body.tools.length === 0)) &&
        !body.messages.some((message) => message?.role === "tool" || message?.tool_calls?.length),
        "Refusing tool traffic without the explicit fixture run marker.");
      const content = "AGY v0.3.5 loopback connection OK (no tools run).";
      const id = `chatcmpl-agy035-${RUN}-probe`;
      if (body.stream === true) {
        startSse(response);
        sse(response, id, { role: "assistant", content });
        finishSse(response, id, "stop");
      } else {
        json(response, 200, { id, object: "chat.completion", created: 1, model: MODEL,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
      }
      log("model connection probe; no tool calls");
      return;
    }

    requireThat(users.length === 1 && body.stream === true && body.reasoning_effort === "high",
      "Scripted run requires one marked user message, streaming and reasoning_effort=high.");
    const declared = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.type === "function" ? tool.function?.name : undefined) : [];
    requireThat(declared.length === TOOLS.length && TOOLS.every((name) => declared.includes(name)),
      "Unexpected mounted tools: keep only web_search and write_file in addition to the four built-in task tools.");
    const systemLines = body.messages.filter((message) => message?.role === "system" || message?.role === "developer")
      .flatMap((message) => messageText(message.content).split(/\r?\n/u));
    requireThat(systemLines.includes(`- Member id: ${MEMBER}`) && systemLines.includes(`- Model alias: ${ALIAS}`),
      "Expected the fixture worker identity and model alias.");
    const identityWorkspace = systemLines.find((line) => line.startsWith("- Workspace: "))?.match(/^- Workspace: (.+) \(inherit mode\)$/u)?.[1];
    requireThat(identityWorkspace && comparablePath(identityWorkspace) === comparablePath(root),
      "Fixture worker must be in inherit mode in the selected disposable workspace.");
    requireThat(turn <= 6, "Run already finished; restart with a fresh test board and scratch workspace.");
    requireThat(!busy, "Concurrent scripted request; restart if the run was interrupted.");
    busy = true;
    try {
      const results = body.messages.filter((message) => message?.role === "tool");
      requireThat(results.length === turn && results.every((result, index) => result.tool_call_id === callId(index)),
        "Missing or mismatched fixture tool result; no action issued.");
      const action = await nextCall(messageText(results.at(-1)?.content));
      const id = `chatcmpl-agy035-${RUN}-${turn}`;
      const issuedCallId = callId(turn);
      turn += 1;
      startSse(response);
      if (action) {
        const [name, args, event] = action;
        sse(response, id, { role: "assistant", tool_calls: [{
          index: 0, type: "function", id: issuedCallId, function: { name, arguments: JSON.stringify(args) },
        }] });
        finishSse(response, id, "tool_calls");
        log(`turn ${turn}: effort=high tools=exact; ${event} (${name})`);
      } else {
        log(`turn ${turn}: effort=high tools=exact; completed ${task.id} at revision ${task.revision + 1}; output: ${TASK_OUTPUT} [redacted]`);
        response.flushHeaders();
        if (delayMs) await delay(delayMs);
        if (response.destroyed) { log("client closed before final SSE; inspect the host and restart for a new run"); return; }
        sse(response, id, { role: "assistant", reasoning_content: `${THINKING} ${CANARY}` });
        sse(response, id, { content: `${FINAL} ${CANARY}` });
        finishSse(response, id, "stop");
        log(`sent synthetic final and thinking; check Antigravity for: ${FINAL} [redacted] / ${THINKING} [redacted]`);
      }
    } finally {
      busy = false;
    }
  }

  async function handle(request, response) {
    const port = server.address().port;
    const directHost = request.headers.host === `${HOST}:${port}` || (port === 80 && request.headers.host === HOST);
    requireThat(request.socket.remoteAddress === HOST && directHost && request.headers.origin === undefined,
      "Only direct IPv4 loopback clients are accepted.", 403);
    const url = new URL(request.url, `http://${HOST}`);
    requireThat(url.origin === `http://${HOST}` && !url.hash && request.url.split("?", 1)[0] === url.pathname,
      "Unexpected request target.", 404);
    requireThat(["authorization", "cookie", "x-api-key", "x-goog-api-key", "api-key", "proxy-authorization"]
      .every((key) => request.headers[key] === undefined), "This fixture requires anonymous requests. Leave both credentials blank.", 401);
    if (request.method === "GET" && url.pathname === "/v1/models" && !url.search) {
      json(response, 200, { object: "list", data: [{ id: MODEL, object: "model", created: 1, owned_by: PROVIDER }] });
      log("anonymous model discovery/test returned one fixture model");
    } else if (request.method === "GET" && url.pathname === "/search") {
      const query = url.searchParams.get("q");
      requireThat(url.searchParams.size === 1 && (query === SEARCH_TEST_QUERY || (query === SEARCH_QUERY && turn === 3 && !searched)),
        "Only the built-in Web Test query or the expected scripted search is accepted.", 400);
      if (query === SEARCH_QUERY) searched = true;
      json(response, 200, { items: [{ name: SEARCH_TITLE, link: "https://agy-v035-fixture.invalid/evidence", description: `${SEARCH_SNIPPET} ${CANARY}` }] });
      log(query === SEARCH_TEST_QUERY ? "search settings probe returned one synthetic result" : "worker search reached loopback; one synthetic result returned");
    } else if (request.method === "POST" && url.pathname === "/v1/chat/completions" && !url.search) {
      await chat(request, response);
    } else {
      throw new Rejection(404, "Unknown fixture route.");
    }
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 15000 }, (request, response) => {
    handle(request, response).catch((error) => {
      const { status, message } = error instanceof Rejection ? error : { status: 500, message: "Fixture internal error." };
      log(`rejected (${status}): ${message}`); // Never echo URLs, request bodies, auth headers, or exception causes.
      if (response.headersSent) response.destroy();
      else json(response, status, { error: { message, type: "fixture_error" } });
    });
  });
  server.maxHeadersCount = 64;
  server.on("error", (error) => {
    process.stderr.write(error.code === "EADDRINUSE" ? "Fixture port is busy. Choose --port 0 or a different port.\n" : "Could not start the loopback fixture.\n");
    process.exitCode = 1;
  });
  server.listen(port, HOST, () => {
    const endpoint = `http://${HOST}:${server.address().port}`;
    log(`model base: ${endpoint}/v1 | GET ${endpoint}/v1/models`);
    log(`search: ${endpoint}/search | health: ${endpoint}/search?q=Example%20Domain`);
    log(`model=${MODEL} alias=${ALIAS} search_provider=${SEARCH_PROVIDER}; waiting for ${START}; final delay=${delayMs}ms`);
  });
}

try {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, workspace: { type: "string" },
    port: { type: "string", default: "0" }, "delay-ms": { type: "string", default: "0" },
  } });
  if (values.help) process.stdout.write(`${usage}\n`);
  else {
    if (!values.workspace || !isAbsolute(values.workspace)) throw new Rejection(400, "Specify an absolute scratch workspace path.");
    const port = boundedInteger(values.port, 65535);
    const delayMs = boundedInteger(values["delay-ms"], 30000);
    await run({ workspace: values.workspace, port, delayMs });
  }
} catch (error) {
  process.stderr.write(`${error instanceof Rejection ? error.message : "Invalid arguments or the scratch workspace is not accessible."}\n${usage}\n`);
  process.exitCode = 1;
}

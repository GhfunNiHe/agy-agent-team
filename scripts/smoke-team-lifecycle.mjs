// Run against the workspace build with node scripts/smoke-team-lifecycle.mjs.
// App calls run directly over MCP; this does not test real host UI isolation.
// Both HTTP routes are loopback fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { once, EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createWakeConsumer } from "../sidecars/team-wake/index.mjs";
import { finishFixture, removeScratchDir } from "./smoke-cleanup.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const scratch = await realpath(await mkdtemp(join(tmpdir(), "agy-team-lifecycle-")));
const home = join(scratch, "home");
const workspace = join(scratch, "workspace");
const config = join(home, ".gemini", "config");
const board = { workspace_root: workspace, board_id: "lifecycle-smoke" };
const conversationId = randomUUID();
const modelId = "fixture-model";
const alias = "local-model/fixture-model";
const avatarPack = "chibi-doll";
const avatarKey = "deepseek";
const avatarBinding = `model:${alias}`;
const fakeSecret = "sk-localfixture-only-" + randomUUID();
const allowedTools = ["web_search", "write_file"];
const query = "Synthetic search for release marker";
const searchTitle = "Local search result: release marker";
const report = "generated/release.mjs";
const deniedPath = "outside-task-scope.txt";
const reportContent = 'export const releaseMarker = "verified";\n';
const thought = "Synthetic reasoning about the release marker.";
const finalText = "Lifecycle fixture completed.";
const calls = [];
const searchQueries = [];
const fixtureErrors = [];
const delivery = new EventEmitter();
let steps;
let consumer;

function assertScrubbed(value, label) {
  assert(!JSON.stringify(value).includes(fakeSecret), `${label} exposed the synthetic key`);
}

async function fixtureRequest(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/v1/models") {
    assert.equal(request.headers.authorization, undefined, "The loopback catalog should be keyless");
    calls.push("models");
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: modelId }] }));
    return;
  }
  if (request.method === "GET" && url.pathname === "/search") {
    assert.equal(request.headers.authorization, undefined, "The search route received a model credential");
    searchQueries.push(url.searchParams.get("q"));
    const items = [{ name: searchTitle, link: "https://example.com/", description: `Mock search snippet. ${fakeSecret}` }];
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ items }));
    return;
  }
  assert.equal(`${request.method} ${url.pathname}`, "POST /v1/chat/completions");
  assert.equal(request.headers.authorization, undefined, "The loopback model should be keyless");
  request.setEncoding("utf8");
  let payload = "";
  for await (const part of request) payload += part;
  assertScrubbed(payload, "Model request body");
  const body = JSON.parse(payload);
  assert.equal(body.stream, true);
  assert.equal(body.model, modelId);
  assert.equal(body.reasoning_effort, "high", "The per-turn override must reach the wire");
  const tools = body.tools.map(({ function: declared }) => declared.name);
  for (const name of allowedTools) assert(tools.includes(name), `Missing ${name} on the wire`);
  for (const name of ["edit_file", "run_command", "web_fetch"]) assert(!tools.includes(name), `Unexpected ${name} on the wire`);

  const index = calls.filter((kind) => kind === "chat").length;
  assert(steps && index <= steps.length, "Unexpected extra chat request");
  calls.push("chat");
  const result = body.messages.filter(({ role }) => role === "tool").at(-1);
  const previous = steps[index - 1];
  if (previous) {
    assert.equal(result?.tool_call_id, `call_${index - 1}`, "Missing previous tool result");
    assert.match(result.content, previous.expect);
  }
  const step = steps[index];
  if (index === 1) await checkIndependentReader(previous.args.task_id);
  const delta = step ? { role: "assistant", tool_calls: [{
    index: 0, type: "function", id: `call_${index}`, function: { name: step.name, arguments: JSON.stringify(step.args) },
  }] } : { role: "assistant", reasoning_content: `${thought} ${fakeSecret}`, content: `${finalText} ${fakeSecret}` };
  const chunk = (data, finish_reason) => `data: ${JSON.stringify({
    id: `chatcmpl-fixture-${index}`, object: "chat.completion.chunk", created: 1, model: modelId,
    choices: [{ index: 0, delta: data, finish_reason }],
  })}\n\n`;
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(chunk(delta, null));
  response.end(chunk({}, step ? "tool_calls" : "stop") + "data: [DONE]\n\n");
}

const server = createServer((request, response) => {
  fixtureRequest(request, response).catch((error) => {
    fixtureErrors.push(error);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
const client = new Client({ name: "local-team-lifecycle", version: "1" }, {
  capabilities: { roots: {}, extensions: { "io.modelcontextprotocol/ui": {} } },
});
client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(workspace).href }] }));
const drive = parse(home).root.slice(0, 2);
const observer = new Client({ name: "independent-reader", version: "1" });
const launch = {
  command: process.execPath, args: [join(project, "dist", "mcp-server", "index.js")], cwd: workspace,
  env: {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    ...(process.platform === "win32" ? { HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) } : {}),
    TMP: scratch, TEMP: scratch, TMPDIR: scratch, AGENT_TEAM_STATE_DIR: ".agent-team",
  },
};
const transport = new StdioClientTransport(launch);
const observerTransport = new StdioClientTransport(launch);

async function tool(name, args, expectedError) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 8_000 });
  assertScrubbed(result, name);
  const body = result.structuredContent ?? JSON.parse(result.content[0].text);
  if (expectedError) {
    assert.equal(result.isError, true, `${name} should have been rejected`);
    assert.equal(body.error?.code, expectedError, name);
  } else {
    assert(!result.isError, `${name}: ${JSON.stringify(body)}`);
  }
  return { body, token: result._meta?.view_token, content: result.content };
}

// Hold the upstream response between claim and write. A separate stdio MCP
// must be free to read the same board, not infer a disconnect from its own empty runtime.
async function checkIndependentReader(taskId) {
  const journal = join(workspace, ".agent-team", board.board_id, "journal.jsonl");
  const before = await readFile(journal);
  const read = async (name, args) => {
    const reply = await observer.callTool({ name, arguments: args }, undefined, { timeout: 8000 });
    assertScrubbed(reply, name);
    assert(!reply.isError, `observer ${name}: ${JSON.stringify(reply.content)}`);
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  };
  const active = await read("team_task_get", { ...board, task_id: taskId });
  assert.equal(active.status, "in_progress");
  assert.equal(active.owner, "ext:fixture");
  assert.equal(active.revision, 2);
  const listed = await read("team_task_list", board);
  assert.equal(listed.tasks[0].revision, active.revision);
  assert.deepEqual(await readFile(journal), before, "observer rewrote the running author's journal");
  console.log("Independent stdio read passed: active owner and exact journal bytes preserved.");
}

async function checkConcurrentVerification() {
  const root = { ...board, board_id: "concurrent-verify" };
  await writeFile(join(workspace, "verify.cjs"), "require('node:fs').appendFileSync('count.txt', '1'); setTimeout(() => {}, 250);");
  const { body: work } = await tool("team_task_create", { ...root, subject: "one attempt", description: "counter",
    verify_cmd: `"${process.execPath}" verify.cjs` });
  const base = { ...root, task_id: work.id, caller: "native-author", caller_role: "member" };
  const { body: claim } = await tool("team_task_update", { ...base, expected_revision: work.revision, action: "claim" });
  const complete = { ...base, expected_revision: claim.revision, action: "complete", output: "evidence" };
  const results = await Promise.all([client, observer].map(peer => peer.callTool({
    name: "team_task_update", arguments: complete,
  }, undefined, { timeout: 8000 })));
  assert.equal(results.filter(r => !r.isError).length, 1, JSON.stringify(results));
  const rejected = results.find(r => r.isError);
  const failure = rejected.structuredContent ?? JSON.parse(rejected.content[0].text);
  assert.equal(failure.error.code, "TEAM_TASK_STALE_REVISION");
  assert.equal(await readFile(join(workspace, "count.txt"), "utf8"), "1", "one command per revision across processes");
  const accepted = (await tool("team_task_get", { ...root, task_id: work.id })).body;
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.revision, claim.revision + 1);
  console.log("Concurrent stdio completion passed: one verify command and one accepted revision.");
}

async function checkCliReview() {
  const root = { ...board, board_id: "cli-review" };
  const { body: work } = await tool("team_task_create", { ...root, subject: "review me", description: "review gate",
    review_model: "independent", max_review_rounds: 1 });
  const { body: child } = await tool("team_task_create", { ...root, subject: "downstream", description: "dependent", blocked_by: [work.id] });
  const { body: claim } = await tool("team_task_update", { ...root, task_id: work.id, expected_revision: work.revision,
    caller: "author", caller_role: "member", action: "claim" });
  const cli = (action) => promisify(execFile)(process.execPath, [...launch.args, "--board", action, workspace,
    root.board_id, work.id, String(claim.revision), "author", "author proof", "--artifact", report],
  { env: launch.env, cwd: workspace, timeout: 8000 });
  await assert.rejects(cli("complete"), (error) => {
    assert.equal(error.code, 1);
    const refusal = JSON.parse(error.stdout).error;
    assert.equal(refusal.code, "TEAM_REVIEW_EXECUTOR_UNAVAILABLE");
    assert.equal(refusal.details.retryable, false);
    assert.match(refusal.message, /--board progress.*不要重复.*complete.*Lead/u);
    return true;
  });
  const get = async (args) => (await tool("team_task_get", { ...args, task_id: work.id })).body;
  assert.deepEqual(await get(root), claim);
  const saved = JSON.parse((await cli("progress")).stdout);
  assert.equal(saved.revision, claim.revision + 1);
  assert.equal(saved.status, "in_progress");
  assert.deepEqual(await get(root), saved);
  assert.deepEqual(saved.artifact_paths, [report]);
  const check = async () => (await tool("team_task_get", { ...root, task_id: child.id })).body.ready;
  assert.equal(await check(), false);
  await tool("team_task_update", { ...root, task_id: child.id, expected_revision: child.revision,
    caller: "worker", action: "claim" }, "TEAM_TASK_BLOCKED");
  await tool("team_task_update", { ...root, task_id: work.id, action: "review", expected_revision: saved.revision,
    caller: "lead", caller_role: "lead", review_verdict: "approved" }, "TEAM_UNAUTHORIZED");
  assert.equal(await check(), false);
  // A pre-upgrade fixture has no reliable evidence that its reviewer finished.
  const legacy = { ...board, board_id: "legacy-review" };
  const dir = join(workspace, ".agent-team", legacy.board_id);
  await mkdir(dir);
  const history = await readFile(join(workspace, ".agent-team", root.board_id, "journal.jsonl"), "utf8");
  const last = JSON.parse(history.trimEnd().split("\n").at(-1));
  Object.assign(last.task, { revision: saved.revision + 1, status: "completed", reviewStatus: "in_review" });
  const legacyJournal = join(dir, "journal.jsonl");
  const legacyHistory = history + JSON.stringify(last) + "\n";
  await writeFile(legacyJournal, legacyHistory, { flag: "wx" });
  const submitted = await get(legacy);
  assert.equal(submitted.review_required, true);
  assert.equal(submitted.accepted, false);
  assert.equal(submitted.review_eligibility, "unknown");
  const ready = async () => (await tool("team_task_get", { ...legacy, task_id: child.id })).body.ready;
  assert.equal(await ready(), false);
  const verdict = { task_id: work.id, expected_revision: submitted.revision,
    review_verdict: "approved", review_output: "reviewed proof" };
  await tool("team_task_update", { ...legacy, ...verdict, action: "review", caller: "lead", caller_role: "lead" }, "TEAM_UNAUTHORIZED");
  const { token: legacyToken } = await tool("team_ui_open", legacy);
  assert.equal(typeof legacyToken, "string");
  await tool("team_ui_task_review", { view_token: legacyToken, ...verdict }, "TEAM_CONFLICT");
  assert.deepEqual(await get(legacy), submitted);
  assert.equal(submitted.output, "author proof");
  assert.equal(await readFile(legacyJournal, "utf8"), legacyHistory, "a denied review must not alter the submission journal");
  assert.equal(await ready(), false);
  console.log("CLI handoff and strict legacy review passed: author evidence retained, unknown reviewer and downstream remain blocked.");
}

async function readDraftTasks(viewToken, revision, taskCount) {
  const tasks = [];
  let offset = 0;
  for (;;) {
    const { body: page } = await tool("team_ui_get_snapshot", { view_token: viewToken, plan_detail: { revision, offset } });
    assert.equal(page.revision, revision);
    assert.equal(page.offset, offset);
    assert.equal(page.total, taskCount);
    assert(Array.isArray(page.draft_tasks) && page.draft_tasks.length > 0, "The draft page must contain complete rows");
    tasks.push(...page.draft_tasks);
    const next = offset + page.draft_tasks.length;
    assert(next <= page.total, "Draft page exceeds the declared total");
    assert.equal(page.next_offset, next === page.total ? null : next);
    if (page.next_offset === null) return tasks;
    offset = page.next_offset;
  }
}

async function exerciseLifecycle() {
  const userSettings = join(config, "agent-team");
  const projectSettings = join(workspace, ".agent-team");
  await Promise.all([mkdir(userSettings, { recursive: true }), mkdir(projectSettings, { recursive: true })]);
  await Promise.all([
    writeFile(join(config, "config.json"), JSON.stringify({ sidecars: { "agent-team/team-wake": { enabled: true } } })),
    writeFile(join(userSettings, "config.json"), JSON.stringify({ approvalMode: "strict" })),
    writeFile(join(projectSettings, "config.json"), JSON.stringify({ approvalMode: "auto" })),
  ]);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await client.connect(transport, { timeout: 8_000 });
  await observer.connect(observerTransport, { timeout: 8_000 });

  const { token: setupToken } = await tool("team_ui_open", board);
  assert.equal(typeof setupToken, "string");
  const scope = { view_token: setupToken, scope: "workspace" };
  const draft = { id: "local-model", displayName: "Local model fixture", protocol: "openai-completions", baseUrl: `${endpoint}/v1`, apiKey: fakeSecret };
  const discovery = await tool("team_ui_models_fetch", { ...scope, draft });
  assert.deepEqual(discovery.body.models.map(({ id }) => id), [modelId]);
  const saved = await tool("team_ui_models_save", { ...scope, draft: {
    ...draft, models: [{ id: modelId, reasoningEffort: "low", allowedTools, maxTurns: 8 }],
  } });
  assert.equal(saved.body.providers[0].models[0].alias, alias);
  assert.equal(saved.body.providers[0].credential.configured, true);
  assert.equal(saved.body.providers[0].credential.keyPreview, undefined);
  assert.equal(saved.body.providers[0].models[0].reasoningEffort, "low");
  const search = {
    kind: "search", id: "local-search", displayName: "Local search fixture", endpoint: `${endpoint}/search`,
    method: "GET", authType: "none", enabled: true, requestTemplate: '{"q":"{{query}}"}',
    resultsPath: "items", titleField: "name", urlField: "link", snippetField: "description",
  };
  const web = await tool("team_ui_web_config_save", { ...scope, change: { provider: search, routes: { search: search.id, fallback: false } } });
  assert.equal(web.body.routes.search, search.id);
  assert.deepEqual((await tool("team_ui_web_config_test", { ...scope, draft: search })).body, { ok: true, count: 1 });
  const { body: approval } = await tool("team_ui_approval_get", { view_token: setupToken });
  assert.equal(approval.sidecar_enabled, true);
  assert.equal(approval.mode, "strict");
  assert.equal(approval.source, "global");
  assert.equal(approval.global_mode, "strict");
  assert.equal(approval.workspace_mode, "auto");
  assert.equal(approval.constraint, "global_strict_floor");
  const avatarSettings = (await tool("team_ui_avatar_settings_get", { view_token: setupToken })).body;
  assert(avatarSettings.models.some((model) => model.alias === alias), "The managed model is unavailable for avatar binding");
  assert(avatarSettings.packs.some(({ id, scope }) => id === avatarPack && scope === "builtin"), "The shipped avatar pack is missing");
  const selected = (await tool("team_ui_avatar_bindings_save", { ...scope, active_pack_id: avatarPack, bindings: { [avatarBinding]: avatarKey } })).body;
  assert.equal(selected.effectivePackId, avatarPack);
  assert.equal(selected.workspace.bindings[avatarBinding], avatarKey);

  const draftTask = {
    key: "release", subject: "Search and write release evidence", description: "Look up the fixture marker and record it.",
    blocked_by: [], write_scopes: [report], verify_cmd: `"${process.execPath}" --check ${report}`, verify_timeout_seconds: 10,
  };
  const plan = await tool("team_plan_propose", { ...board, tasks: [draftTask] });
  assert.equal(plan.body.status, "draft");
  const spawn = {
    ...board, name: "fixture", model_alias: alias, allowed_tools: allowedTools, reasoning_effort: "high",
    role_prompt: "Synthetic fixture worker.", initial_message: `Claim the task, search, write the report and complete it. ${fakeSecret}`,
  };
  assert.equal((await tool("team_task_list", board)).body.total, 0);
  await tool("team_external_spawn", spawn, "TEAM_PLAN_NOT_APPROVED");
  const decide = { ...board, expected_revision: plan.body.revision, decision: "approve", caller: "lead", caller_role: "lead" };
  await tool("team_plan_decide", decide, "TEAM_UNAUTHORIZED");
  await tool("team_plan_decide", { ...decide, confirmed_by_user: true }, "TEAM_UNAUTHORIZED");
  assert.deepEqual((await tool("team_plan_get", board)).body.plan, plan.body, "Denied model decisions must not change the draft");
  assert.deepEqual(calls, ["models"], "The draft must not launch a teammate");
  const rows = await readDraftTasks(setupToken, plan.body.revision, 1);
  assert.deepEqual(rows, [{ ...draftTask, review_model: null, max_review_rounds: null, task_id: null }]);
  const { body: approved } = await tool("team_ui_plan_decide", {
    view_token: setupToken, expected_revision: plan.body.revision, decision: "approve",
  });
  assert.equal(approved.status, "approved");
  assert.equal(approved.revision, plan.body.revision + 1);
  assert.equal(approved.decision_source, "ui");
  assert.deepEqual(calls, ["models"], "Approval must not launch a teammate");
  // Closing the MCP Apps pane sends no teardown. No view calls occur between this point and the wake.
  const binding = await tool("team_native_bind", { ...board, conversation_id: conversationId, member_id: "lead", role: "lead", caller_role: "lead" });
  assert.equal(binding.body.bound, true);
  const { tasks: [task] } = (await tool("team_task_list", board)).body;
  assert.equal(task.ready, true);
  assert.deepEqual(task.write_scopes, [report]);
  steps = [
    { name: "team_task_update", args: { task_id: task.id, expected_revision: task.revision, action: "claim" }, expect: /"status"\s*:\s*"in_progress"/u },
    { name: "web_search", args: { query, count: 1 }, expect: /Local search result: release marker/u },
    { name: "write_file", args: { path: deniedPath, content: "Should be denied." }, expect: /TEAM_UNAUTHORIZED: .*outside .*write_scopes.*outside-task-scope[.]txt/u },
    { name: "write_file", args: { path: report, content: reportContent }, expect: /Created generated[\\/]release\.mjs/u },
    { name: "team_task_update", args: { task_id: task.id, expected_revision: task.revision + 1, action: "complete", output: `Release recorded. ${fakeSecret}` }, expect: /"status"\s*:\s*"completed"/u },
  ];

  consumer = createWakeConsumer({
    directory: join(config, "agent-team"),
    send: async (recipient, prompt) => {
      // Task completion and turn completion can arrive separately or be coalesced.
      assert.equal(recipient, conversationId);
      assertScrubbed(prompt, "Lead wake");
      if (prompt.includes(finalText)) delivery.emit("wake", recipient, prompt);
    },
  });
  const running = consumer.run();
  running.catch((error) => fixtureErrors.push(error));
  await consumer.ready;
  const received = once(delivery, "wake", { signal: AbortSignal.timeout(15_000) });
  received.catch(() => undefined);
  const { body: member } = await tool("team_external_spawn", spawn);
  assert.equal(member.status, "running");
  // Wait for Sidecar delivery itself, with no wait, status or app call in this window.
  const [recipient, prompt] = await received;
  assert.equal(recipient, conversationId);
  assertScrubbed(prompt, "Lead wake");
  assert(prompt.includes(`${member.member_id} finished (board ${board.board_id})`), prompt);
  assert(prompt.includes(`${finalText} [redacted]`), "The wake should include a redacted teammate summary");
  await consumer.stop();
  const queueDir = join(config, "agent-team");
  const queue = (await readFile(join(queueDir, "wake-queue.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(queue.length, 2);
  assert(queue.every(event => event.kind === "completed" && event.memberId === member.member_id));
  assert(queue[0].summary.startsWith(`Completed ${task.id}:`));
  assert(queue[1].summary.includes(finalText));
  assertScrubbed(queue, "Wake queue");
  const cursor = JSON.parse(await readFile(join(queueDir, "wake-sidecar-state.json"), "utf8"));
  assert.deepEqual(cursor.delivered, queue.map(event => event.eventId));
  assert.deepEqual(searchQueries, ["Example Domain", query]);
  assert.equal(calls.filter((kind) => kind === "chat").length, steps.length + 1);
  assert.equal(await readFile(join(workspace, report), "utf8"), reportContent);
  await assert.rejects(readFile(join(workspace, deniedPath)), { code: "ENOENT" });

  const { body: boot, token } = await tool("team_ui_bootstrap", {});
  assert.equal(boot.board_id, board.board_id);
  assert.equal(typeof token, "string");
  assert.notEqual(token, setupToken);
  const snapshot = await tool("team_ui_get_snapshot", { view_token: token });
  const workerNode = snapshot.body.nodes.find(({ id }) => id === member.member_id);
  assert.equal(workerNode?.model_alias, alias);
  const generation = Date.parse(workerNode.created_at);
  assert(Number.isSafeInteger(generation) && generation > 0);
  assert.equal(workerNode.can_kill, true);
  await tool("team_ui_member_action", { view_token: token, member_id: workerNode.id, action: "kill",
    expected_created_at: generation - 1 }, "TEAM_CONFLICT");
  assert.equal((await tool("team_ui_get_snapshot", { view_token: token })).body.nodes
    .find(node => node.id === workerNode.id)?.can_kill, true, "a stale action must not kill the new member");
  const avatar = await tool("team_ui_get_avatars", { view_token: token });
  assert.equal(avatar.body.activePackId, avatarPack);
  const linked = avatar.body.bindings[`model:${workerNode.model_alias}`];
  assert.equal(linked, avatarKey);
  assert.match(avatar.body.avatars[linked]?.src, /^data:image\/png;base64,/u);
  const textAvatar = JSON.parse(avatar.content[0].text);
  assert.equal(textAvatar.avatars[linked].src, avatar.body.avatars[linked].src);
  assert.match(textAvatar.avatars[linked].src, /^data:image\/png;base64,/u);
  const completed = (await tool("team_task_get", { ...board, task_id: task.id })).body;
  assert.equal(completed.status, "completed");
  assert.equal(completed.accepted, true);
  assert.equal(completed.owner, member.member_id);
  const outputLines = completed.output.split("\n");
  assert.equal(outputLines.length, 2);
  assert.equal(outputLines[0], "Release recorded. [redacted]");
  assert.match(outputLines[1], /^verify_cmd passed \(exit 0, \d+ms\)$/u);
  const transcript = await tool("team_ui_member_transcript", { view_token: token, member_id: member.member_id });
  assert.equal(transcript.body.has_more, false);
  const blocks = transcript.body.entries.flatMap(({ blocks }) => blocks);
  assert(blocks.some(({ kind, text }) => kind === "thinking" && text.includes(`${thought} [redacted]`)));
  assert(blocks.some(({ kind, text }) => kind === "text" && text.includes(`${finalText} [redacted]`)));
  for (const name of allowedTools) {
    assert(blocks.some(({ kind, tool }) => kind === "tool_call" && tool === name), `Transcript is missing ${name} call`);
    assert(blocks.some(({ kind, tool }) => kind === "tool_result" && tool === name), `Transcript is missing ${name} result`);
  }
  const textTranscript = JSON.parse(transcript.content[0].text);
  assert.deepEqual(textTranscript.entries, transcript.body.entries);
  // Keep the independent stdio observer connected while the Sidecar reads the same board.
  // Its empty runtime must not hide the active owner or receive any control action.
  const { createSidecarWebBridge } = createRequire(import.meta.url)(join(project, "dist/sidecar/web-bridge.cjs"));
  const bridge = createSidecarWebBridge({ home, env: launch.env, stateDir: launch.env.AGENT_TEAM_STATE_DIR });
  try {
    const context = { workspaceRoots: [workspace], conversationId };
    const side = await bridge.handleTool("team_ui_bootstrap", {}, context);
    assert.equal(side.sidecar_mode, true);
    assert.equal(side.board_id, board.board_id);
    assert.equal(side.runtime_connected, true);
    const via = await bridge.handleTool("team_ui_get_snapshot", board, context);
    assert.equal(via.tasks.find(t => t.id === task.id)?.status, "completed");
    const owner = via.nodes.find(n => n.id === member.member_id);
    assert.equal(owner?.can_kill, true);
    assert.equal(Date.parse(owner.created_at), generation);
    await assert.rejects(bridge.handleTool("team_ui_member_action", { ...board, member_id: member.member_id,
      action: "kill", expected_created_at: generation - 1 }, context), { code: "TEAM_CONFLICT" });
    assert.equal((await tool("team_ui_get_snapshot", { view_token: token })).body.nodes
      .find(n => n.id === member.member_id)?.can_kill, true);
    console.log("Sidecar replay passed: live owner retained alongside an independent observer, stale action rejected.");
  } finally {
    await bridge.close();
  }
  await checkConcurrentVerification();
  await checkCliReview();
}

let lifecycleError;
try {
  await exerciseLifecycle();
  if (fixtureErrors.length) throw new AggregateError(fixtureErrors, "Local fixtures reported errors");
  process.stdout.write(`Lifecycle smoke passed (MCP ${client.getServerVersion()?.version}): strict approval, model discovery and search, high reasoning effort, scoped writes, Sidecar wake, redacted transcript, and bound avatar.\n`);
} catch (error) {
  lifecycleError = fixtureErrors.length ? new AggregateError([error, ...fixtureErrors], "Local lifecycle smoke failed") : error;
} finally {
  const closeServer = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  await finishFixture(lifecycleError, [
    ["consumer", () => consumer?.stop()], ["observer", () => observer.close()],
    ["stdio", () => client.close()], ["loopback", closeServer],
    ["scratch", () => removeScratchDir(scratch, { strict: true })],
  ]);
}
console.log("Lifecycle cleanup passed.");

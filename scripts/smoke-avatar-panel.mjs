// Run after npm run build: node scripts/smoke-avatar-panel.mjs
// Uses an isolated workspace, home, Edge profile, and a loopback-only mock provider.
// It does not launch Antigravity, exercise Sidecar delivery, or use real credentials.
// Set AVATAR_SMOKE_PREVIEW_DIR to save cropped PNGs of the main view.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { setSmokeLocale, smokeCopy, smokeLocale } from "./smoke-zip-import-fixture.mjs";
import { closeFixtureBrowser, finishFixture, removeScratchDir } from "./smoke-cleanup.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const edgePath = process.env.EDGE_PATH || (process.platform === "win32"
  ? join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe")
  : "microsoft-edge");
const states = ["idle", "thinking", "reading", "coding", "running_cmd", "messaging", "blocked", "completed", "error"];
const fixturePack = "fixture-original";
const capacityPack = "fixture-eight";
const dollPack = "chibi-doll";
let dollName, copy;
// Pinned to the shipped, quantized chibi-doll PNGs.
const dollDigests = {
  claude: "26bb4324a0757a8b3ea42be01f78b36134f53a25ad47fe5770337df0a14f0e75",
  gemini: "a86ac3e0ed69f28cd6797865b933875cb97c1e2184db4e3022269b7faba65d88",
  openai: "ee177d10f723ae3cd912eff6025d394509b0645b27ff667ba1016413cfbcee0c",
  grok: "8364a25ede31b5ed494f5e61f007957032e013590f141e58b49b27b2a75a83c4",
  llama: "0739c70e47fb43ee2a26de74776a0dfbf427fea774b1ade13de6c950cc8b0cca",
  zai: "4d8fde29d84d23c5953790726708d57d2c3f667ec845db362c2b7a0624f7ac01",
  qwen: "8396218021ee2be919bbc2dc253e17f0ec6b262c079aa879a0d74442363d471a",
  minimax: "ca276ff7819ecf65e89574915b39062ebba16ff249e99ba76be32420b0581937",
  deepseek: "33470ef4375b2ea3921c4fafc857d8930b9de947f17dfe0311621a69cd6d0b79",
  kimi: "1185c5ce5ca47399d85b4dcc7c7e7abf4e8d5da316dc60301321f897a4ffbe80",
  hunyuan: "b814e898d5fdfe0d2f952ff2a2f6f0d36ab401df2400a3082d623491ab48839e",
};
const dollManifestDigest = "cdda6c5b16e342f2f9e791256353c261c2312e36cf53a980dc8972221a54e824";
const capacitySize = 320;
const avatarPageLimit = 512 * 1024;
const leadId = "lead";
const workerId = "native:team-worker";
const reviewerId = "native:team-reviewer";
const namedWorkerId = "worker-a";
const alias = "fixture-model";
const apiKey = "local-avatar-fixture-token";
const longSubject = "核对窄侧栏任务标题的两行排版，确保负责人旁的完整标题清晰可读";
const draftSubject = "本地草案：核对预览，不触发任何外部调用";
const readySubject = "整理交接摘要";
const completedSubject = "确认回环模型夹具";
const calls = [];
const avatarPages = [];
const browserErrors = [];
const transportErrors = [];
const originalExposures = [];
let browser;
let socket;
let server;
let providerTurns = 0;
let html;
let address;

const scratch = await mkdtemp(join(tmpdir(), "agy-team-avatar-smoke-"));
const home = join(scratch, "home");
const workspace = join(scratch, "workspace");
const profile = join(scratch, "edge");
const globalDir = join(home, ".gemini", "config", "agent-team");
const workspaceDir = join(workspace, ".agent-team");
const location = { workspace_root: workspace, board_id: "avatar-smoke" };
const draftLocation = { ...location, board_id: "approval-draft" };
const tempEnv = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: scratch, TEMP: scratch, TMPDIR: scratch };
const client = new Client({ name: "local-avatar-smoke", version: "1" }, {
  capabilities: { roots: {}, extensions: { "io.modelcontextprotocol/ui": {} } },
});
client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: pathToFileURL(workspace).href }] }));
const transport = new StdioClientTransport({
  command: process.execPath, args: [join(project, "dist/mcp-server/index.js")], cwd: project,
  env: { ...tempEnv, AGENT_TEAM_STATE_DIR: ".agent-team", AGENT_TEAM_APPROVAL_MODE: "follow-host", AGENT_TEAM_WORKSPACE_ROOT: workspace }, stderr: "pipe",
});

const hostHtml = [
  '<!doctype html><meta charset="utf-8"><style>body{margin:0} iframe{display:block;border:0;width:360px;height:720px}</style><iframe title="Agent Team" id="pane" sandbox="allow-scripts allow-same-origin"></iframe>',
  "<script>",
  'const frame = document.getElementById("pane");',
  'function send(message) { frame.contentWindow.postMessage({ jsonrpc:"2.0", ...message }, location.origin); }',
  'window.hostTheme = (theme, color) => send({ method:"ui/notifications/host-context-changed", params:{ theme, styles:{ variables:{ "--color-background-primary":color } } } });',
  'addEventListener("message", async ({ source, origin, data }) => {',
  '  if (source !== frame.contentWindow || origin !== location.origin || data?.jsonrpc !== "2.0") return;',
  '  if (data.method === "ui/initialize") {',
  '    send({ id:data.id, result:{ protocolVersion:data.params.protocolVersion, hostInfo:{name:"Local MCP Apps fixture",version:"1"}, hostCapabilities:{serverTools:{}}, hostContext:{theme:"Dark",styles:{variables:{"--color-background-primary":"#182433"}}} } });',
  '  } else if (data.method === "tools/call") {',
  '    try { const result = await fetch("/rpc", {method:"POST", body:JSON.stringify(data.params)}).then(r => { if (!r.ok) throw Error("Bridge failed"); return r.json(); }); send({ id:data.id, result }); }',
  '    catch { send({ id:data.id, error:{ code:-32603, message:"Fixture MCP error" } }); }',
  "  }",
  "});",
  'fetch("/app").then((response) => response.text()).then((page) => { frame.srcdoc = page; });',
  "</script>",
].join("\n");

function encodePng(width, height, rows) {
  const u32 = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
  const chunk = (type, data = Buffer.alloc(0)) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([u32(data.length), content, u32(crc32(content))]);
  };
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([u32(width), u32(height), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("IDAT", deflateSync(rows)), chunk("IEND")]);
}
function png(width, height, rgba, secondFrame) {
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) row.set((secondFrame && x >= width / 2) ? secondFrame : rgba, 1 + x * 4);
  return encodePng(width, height, Buffer.concat(Array(height).fill(row)));
}
function capacityPng(key) {
  // Leave the upper rows transparent and fill the bottom with distinct, reproducible pixels.
  const noisyRows = 96;
  const stride = 1 + capacitySize * 4;
  const rows = Buffer.alloc(stride * capacitySize);
  const rgb = createHash("shake256", { outputLength: capacitySize * noisyRows * 3 }).update(key).digest();
  for (let y = 0; y < noisyRows; y++) {
    for (let x = 0; x < capacitySize; x++) {
      const color = 3 * (y * capacitySize + x);
      const offset = (capacitySize - noisyRows + y) * stride + 1 + x * 4;
      rgb.copy(rows, offset, color, color + 3);
      rows[offset + 3] = 255;
    }
  }
  const image = encodePng(capacitySize, capacitySize, rows);
  assert(image.length >= 96 * 1024 && image.length <= 128 * 1024, `Paging fixture ${key} has ${image.length} PNG bytes`);
  return image;
}
const legacy = png(64, 64, [154, 81, 113, 255]);
const baseSprite = png(64, 64, [50, 124, 219, 255]);
const sheet = png(128, 64, [50, 124, 219, 255], [219, 124, 50, 255]);
const original = png(104, 144, [13, 194, 87, 255]);
const capacityAvatars = [...Array.from({ length: 7 }, (_, index) => `art-${index + 1}`), alias]
  .map((key, index) => ({ key, label: `Synthetic avatar ${index + 1}`, image: capacityPng(key) }));
const imageUri = (image) => `data:image/png;base64,${image.toString("base64")}`;
const legacyManifest = { defaultSize: 64, mapping: { default: { label: "Legacy fixture", accent: "#9A5171", src: "legacy.png" } } };

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const wait = async (check, label, timeout = 12000) => {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw Error(`Timed out: ${label}. Recent MCP calls: ${calls.slice(-12).join(", ")}. Browser: ${browserErrors.slice(-3).join(" | ")}. Bridge: ${transportErrors.slice(-3).join(" | ")}`);
};
async function tool(name, arguments_) {
  const reply = await client.callTool({ name, arguments: arguments_ }, undefined, { timeout: 8000 });
  assert(!reply.isError, `${name}: ${reply.content?.[0]?.text ?? "unknown error"}`);
  return reply;
}
const data = (result) => result.structuredContent ?? JSON.parse(result.content[0].text);
const imageContentType = "text/html; charset=utf-8";
const appCsp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

async function localHttp(request, response) {
  try {
    if (request.url === "/" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": imageContentType, "Cache-Control": "no-store" }).end(hostHtml);
    } else if (request.url === "/app" && request.method === "GET") {
      const policy = `<meta http-equiv="Content-Security-Policy" content="${appCsp}">`;
      response.writeHead(200, { "Content-Type": imageContentType, "Content-Security-Policy": appCsp, "Cache-Control": "no-store" })
        .end(html.replace("<head>", "<head>" + policy));
    } else if (request.url === "/rpc" && request.method === "POST" && request.headers.origin === address) {
      const params = await request.json?.() ?? JSON.parse(await requestBody(request));
      assert(params.name.startsWith("team_ui_"), "Only app tools may use the fixture bridge");
      calls.push(params.name);
      const reply = await client.callTool(params, undefined, { timeout: 8000 });
      if (params.name === "team_ui_get_snapshot") overlayGeometryData(reply.structuredContent);
      const content = JSON.stringify(reply);
      const payload = reply.structuredContent;
      const pack = params.name === "team_ui_avatar_pack_get" ? params.arguments?.pack_id
        : params.name === "team_ui_get_avatars" ? payload?.activePackId : undefined;
      if (pack === capacityPack || pack === dollPack) {
        avatarPages.push({ pack, name: params.name, cursor: params.arguments?.cursor ?? 0, nextCursor: payload?.nextCursor,
          keys: Object.keys(payload?.avatars ?? {}), bytes: Buffer.byteLength(JSON.stringify(payload ?? {})) });
      }
      if (content.includes(imageUri(original))) originalExposures.push(params.name);
      assert(!content.includes(apiKey), "An app result exposed the synthetic credential");
      if (reply.isError) transportErrors.push(`${params.name}: ${reply.content?.[0]?.text ?? "failed"}`);
      response.writeHead(200, { "Content-Type": "application/json" }).end(content);
    } else if (request.url === "/v1/chat/completions" && request.method === "POST") {
      assert.equal(request.headers.authorization, undefined, "The loopback fixture should be called without credentials");
      assert.equal(JSON.parse(await requestBody(request)).model, alias);
      providerTurns++;
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: alias, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { "Content-Type": "text/event-stream" }).end(
        chunk({ role: "assistant", content: "Fixture teammate settled." }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
    } else {
      response.writeHead(404).end();
    }
  } catch (error) {
    transportErrors.push(error.message);
    response.writeHead(500).end();
  }
}
async function requestBody(request) {
  const body = [];
  for await (const chunk of request) body.push(chunk);
  return Buffer.concat(body).toString("utf8");
}

const pending = new Map();
let messageId = 0;
function cdp(method, params = {}) {
  return new Promise((ok, fail) => {
    const id = ++messageId;
    const timer = setTimeout(() => { pending.delete(id); fail(Error(`CDP timed out: ${method}`)); }, 6000);
    pending.set(id, (reply) => { clearTimeout(timer); reply.error ? fail(Error(reply.error.message)) : ok(reply.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const reply = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result.value;
}
const frame = (body, ...args) => evaluate(`(() => {
  const d = document.querySelector("#pane")?.contentDocument;
  if (!d) return null;
  const $ = (selector) => d.querySelector(selector);
  return (${body})(...${JSON.stringify(args)});
})()`);
const click = async (selector) => assert(await frame((selector) => {
  const button = $(selector);
  if (!button || button.disabled || !button.getClientRects().length) return false;
  button.click();
  return true;
}, selector), `Missing, hidden or disabled: ${selector}`);
const set = (selector, value) => wait(() => frame((selector, value) => {
  const element = $(selector);
  if (!element?.getClientRects().length || element.matches(":disabled")) return false;
  if (element.tagName === "SELECT" && !Array.from(element.options).some((option) => option.value === value && !option.disabled)) return false;
  element.value = value;
  if (element.value !== value) return false;
  element.dispatchEvent(new d.defaultView.Event("input", { bubbles: true }));
  element.dispatchEvent(new d.defaultView.Event("change", { bubbles: true }));
  return true;
}, selector, value), `set ${selector} to ${value}`);
const readyOption = (selector, value) => wait(() => frame((selector, value) => {
  const select = $(selector);
  return select?.getClientRects().length && !select.matches(":disabled") && Array.from(select.options).some((option) => option.value === value && !option.disabled);
}, selector, value), `${selector} option ${value}`);

async function startBrowser() {
  browser = spawn(edgePath, ["--headless=new", "--no-first-run", "--disable-background-networking", "--disable-sync", "--disable-extensions",
    ...(process.platform === "win32" ? ["--edge-skip-compat-layer-relaunch"] : []),
    "--disable-component-update", "--proxy-server=direct://", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--window-size=1200,960", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `${address}/`],
    { env: { ...process.env, TMP: scratch, TEMP: scratch, TMPDIR: scratch }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  browser.on("error", (error) => browserErrors.push(error.message));
  let edgeLog = "";
  browser.stderr.on("data", (bytes) => { edgeLog = (edgeLog + bytes).slice(-6000); });
  let debugIssue;
  const target = await wait(async () => {
    try {
      const port = Number.parseInt(await readFile(join(profile, "DevToolsActivePort"), "utf8"), 10);
      const reply = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
      assert(reply.ok, `Edge returned HTTP ${reply.status} for the target list`);
      const pages = await reply.json();
      debugIssue = `Edge targets: ${pages.map(({ type, url }) => `${type} ${url}`).join(", ")}`;
      return pages.find((page) => page.type === "page" && page.url === `${address}/` && page.webSocketDebuggerUrl);
    } catch (error) { debugIssue = error.cause?.message ?? error.message; return false; }
  }, "isolated Edge fixture page").catch((error) => { throw Error(`${error.message} ${debugIssue} ${edgeLog}`, { cause: error }); });
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.addEventListener("message", ({ data }) => {
    const reply = JSON.parse(data);
    if (reply.method === "Runtime.exceptionThrown") browserErrors.push(reply.params.exceptionDetails.exception?.description ?? reply.params.exceptionDetails.text);
    if (reply.id === undefined) return;
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  await once(socket, "open", { signal: AbortSignal.timeout(6000) });
  await cdp("Runtime.enable");
}

async function createTask(subject, blockedBy = []) {
  return data(await tool("team_task_create", { ...location, subject, blocked_by: blockedBy, description: "Synthetic local layout smoke task." }));
}

async function changeTask(task, action, caller) {
  return data(await tool("team_task_update", { ...location, task_id: task.id, expected_revision: task.revision, action, caller, caller_role: "member" }));
}

async function prepare() {
  const legacyDir = join(workspaceDir, "avatars");
  const packDir = join(workspaceDir, "avatar-packs", fixturePack);
  const capacityDir = join(workspaceDir, "avatar-packs", capacityPack);
  await Promise.all([globalDir, legacyDir, packDir, capacityDir].map((dir) => mkdir(dir, { recursive: true })));
  const capacityEntries = Object.fromEntries(capacityAvatars.map(({ key, label }) => [key, { label, src: `${key}.png` }]));
  await Promise.all([writeJson(join(legacyDir, "avatars.json"), legacyManifest), writeFile(join(legacyDir, "legacy.png"), legacy),
    writeFile(join(packDir, "base.png"), baseSprite), writeFile(join(packDir, "original.png"), original), writeFile(join(packDir, "coding.png"), sheet),
    writeJson(join(packDir, "pack.json"), { schemaVersion: 2, id: fixturePack, name: "Original fixture", defaultSize: 64, displayMode: "sprite", rendering: "smooth",
      avatars: { fixture: { label: "Fixture sprite", src: "base.png", portraitSrc: "original.png", mode: "spritesheet",
        sprites: { coding: { src: "coding.png", frames: 2, fps: 6 } } } },
      modelBindings: { roles: { lead: "fixture", default: "fixture" } },
    }),
    writeJson(join(capacityDir, "pack.json"), { schemaVersion: 2, id: capacityPack, name: "Eight synthetic avatars",
      defaultSize: 64, displayMode: "sprite", rendering: "smooth", avatars: capacityEntries }),
    ...capacityAvatars.map(({ key, image }) => writeFile(join(capacityDir, `${key}.png`), image)),
  ]);

  await client.connect(transport);
  transport.stderr?.on("data", (chunk) => transportErrors.push(chunk.toString().trim()));
  const resource = await client.readResource({ uri: "ui://task-board" });
  html = resource.contents.find((part) => part.uri === "ui://task-board")?.text;
  assert(html?.includes("settings-tab-appearance"), "The built MCP app resource is missing; run npm run build first");
  const worker = await changeTask(await createTask(longSubject), "claim", workerId);
  const review = await changeTask(await createTask("检查拓扑连线"), "claim", reviewerId);
  const workerExtra = await changeTask(await createTask("更新任务板说明"), "claim", workerId);
  const blocked = await createTask("等待拓扑复核", [review.id]);
  const ready = await createTask(readySubject);
  const completed = await changeTask(await changeTask(await createTask(completedSubject), "claim", reviewerId), "complete", reviewerId);
  const namedWorker = data(await tool("team_native_bind", { ...location, member_id: namedWorkerId,
    conversation_id: "1d26fdad-8c05-4f46-bdfc-a79c3107bb5e", role: "worker", caller_role: "lead",
  }));
  assert.equal(namedWorker.bound, true);
  server = createServer(localHttp);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = `http://127.0.0.1:${server.address().port}`;

  const boot = await tool("team_ui_bootstrap", {});
  const viewToken = boot._meta?.view_token;
  assert(viewToken, "The fixture did not recover its board");
  await tool("team_ui_models_save", { view_token: viewToken, scope: "workspace", draft: {
    id: "avatar-fixture-provider", displayName: "Synthetic avatar model", protocol: "openai-completions", baseUrl: `${address}/v1`, apiKey,
    models: [{ id: alias, alias, allowedTools: ["read_file"] }],
  } });
  const member = data(await tool("team_external_spawn", { ...location, name: "fixture", model_alias: alias,
    role_prompt: "Respond with one plain text sentence, never call tools.", initial_message: "Local fixture only." }));
  const settled = data(await tool("team_external_wait", { ...location, member_ids: [member.member_id], timeout_seconds: 5 }));
  assert.equal(settled.members?.[0]?.status, "idle", JSON.stringify({ settled, providerTurns, errors: transportErrors }));
  assert.equal(providerTurns, 1, "The synthetic teammate did not use the local SSE endpoint exactly once");
  return { viewToken, externalId: member.member_id, tasks: { worker, workerExtra, review, ready, blocked, completed } };
}

async function closeLoopback() {
  if (server?.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

const activeControl = "#avatar-active-pack";
const preview = "#avatar-pack-preview .as-preview-avatar";
const selectorFor = (id) => `[data-node-id=${JSON.stringify(id)}]`;
const visible = (selector) => frame((selector) => Boolean($(selector)?.getClientRects().length), selector);

const avatarInfo = (selector) => frame((selector) => {
  const a = $(selector);
  if (!a?.getClientRects().length) return null;
  const image = a.querySelector("img");
  if (!image?.complete || image.naturalWidth === 0) return null;
  const style = d.defaultView.getComputedStyle(image);
  const container = d.defaultView.getComputedStyle(a);
  const art = d.defaultView.getComputedStyle(a.querySelector(".avatar-art"));
  const bubble = a.querySelector(".state-bubble");
  return { ...a.dataset, src: image.getAttribute("src"), width: Number.parseFloat(container.width), height: Number.parseFloat(container.height),
    background: container.backgroundColor, border: [container.borderTopWidth, container.borderRightWidth,
      container.borderBottomWidth, container.borderLeftWidth].join(" "), filter: art.filter,
    imageWidth: image.naturalWidth, imageHeight: image.naturalHeight, label: bubble?.getAttribute("aria-label") ?? null,
    bubbleState: bubble?.dataset.state ?? null, fit: style.objectFit, position: style.objectPosition,
    rendering: style.imageRendering, animation: style.animationName,
    runningAnimations: a.getAnimations({ subtree: true }).filter((animation) => animation.playState === "running").length,
  };
}, selector);
const expectAvatar = (selector, src, extra = () => true) => wait(async () => {
  const art = await avatarInfo(selector);
  return art?.src === src && extra(art) ? art : false;
}, `avatar at ${selector}`);
const expectNode = (id, src, extra) => expectAvatar(`${selectorFor(id)} .avatar`, src, extra);

async function openAvatarSettings() {
  await click("#settings-btn");
  await click("#settings-tab-appearance");
  await readyOption(activeControl, `builtin:${dollPack}`);
}

async function selectPack(key, name) {
  await readyOption(activeControl, key);
  await set(activeControl, key);
  await wait(async () => {
    const confirmed = await frame((box, apply) => {
      const prompt = $(box);
      if (!prompt || prompt.hidden) return false;
      $(apply).click();
      return true;
    }, "#avatar-override-confirm-box", "#avatar-override-confirm");
    if (confirmed) return false;
    return frame((label, name) => $(label)?.textContent.includes(name), "#avatar-effective-label", name);
  }, `effective pack ${name}`);
}

async function previewAvatar(key, src, extra) {
  const thumbnail = `.as-thumbnail[data-avatar-key=${JSON.stringify(key)}]`;
  await wait(() => visible(thumbnail), `thumbnail ${key}`);
  await click(thumbnail);
  return expectAvatar(preview, src, extra);
}

async function checkLayout(width, theme, color) {
  await evaluate(`document.querySelector("#pane").style.width = "${width}px"; window.hostTheme("${theme}", "${color}");`);
  const layout = await wait(() => frame((width, theme) => {
    const { documentElement: root } = d;
    if (root.clientWidth !== width || root.dataset.theme !== theme || $("#app")?.dataset.width !== "tight") return false;
    return { documentWidth: root.scrollWidth, settingsWidth: $(".settings-body")?.clientWidth, scrollWidth: $(".settings-body")?.scrollWidth,
      hostColor: root.style.getPropertyValue("--color-background-primary") };
  }, width, theme), `${width}px ${theme} avatar settings`);
  assert.equal(layout.hostColor, color);
  assert(layout.documentWidth <= width, `Avatar settings overflow at ${width}px`);
  assert(layout.scrollWidth <= layout.settingsWidth, `Avatar controls overflow at ${width}px`);
}

async function checkBuiltins(externalId) {
  const bundled = async (folder, symbol) => {
    const path = join(folder, `${symbol}.png`);
    const [source, dist] = await Promise.all([
      readFile(join(project, "mcp-server/src/assets/avatar-packs", path)),
      readFile(join(project, "dist/assets/avatar-packs", path)),
    ]);
    assert.deepEqual(dist, source, `Packaged PNG differs from source: ${path}`);
    return imageUri(dist);
  };
  const [chibi, kimi, gemini] = await Promise.all([bundled(dollPack, "deepseek"), bundled(dollPack, "kimi"), bundled(dollPack, "gemini")]);
  await expectNode(leadId, gemini, (art) => art.display === "sprite");
  await expectNode(externalId, chibi);
  await wait(() => visible(selectorFor(externalId)), "local external teammate");
  await evaluate(`window.fixtureDocument = document.querySelector("#pane").contentDocument;`);
  const initialBootstrapCount = calls.filter((name) => name === "team_ui_bootstrap").length;

  await openAvatarSettings();
  await checkLayout(360, "dark", "#182433");
  await checkLayout(400, "light", "#e8edf4");
  const chibiPreview = await previewAvatar("deepseek", chibi);
  assert.equal(chibiPreview.display, "sprite");
  assert.equal(chibiPreview.rendering, "auto");
  assert.equal(chibiPreview.fit, "contain");
  assert.equal(chibiPreview.position, "50% 100%");
  await previewAvatar("kimi", kimi);
  if (process.env.AVATAR_SMOKE_SCREENSHOT) {
    await checkLayout(360, "dark", "#182433");
    const clip = await evaluate(`(() => {
      const { x, y, width, height } = document.querySelector("#pane").getBoundingClientRect();
      return { x, y, width, height, scale: 1 };
    })()`);
    const { data: capture } = await cdp("Page.captureScreenshot", { format: "png", clip });
    await writeFile(process.env.AVATAR_SMOKE_SCREENSHOT, Buffer.from(capture, "base64"));
    await checkLayout(400, "light", "#e8edf4");
  }
  await checkRemovedSections();

  await selectPack(`workspace:${fixturePack}`, "Original fixture");
  await click("#settings-back");
  await Promise.all([expectNode(leadId, imageUri(baseSprite)), expectNode(externalId, imageUri(baseSprite)),
    expectNode(namedWorkerId, imageUri(baseSprite))]);
  assert(await evaluate('document.querySelector("#pane").contentDocument === window.fixtureDocument'));
  assert.equal(calls.filter((name) => name === "team_ui_bootstrap").length, initialBootstrapCount,
    "Selecting a pack should apply to the mounted board");

  await openAvatarSettings();
  await selectPack(`builtin:${dollPack}`, dollName);
  await click("#settings-back");
  await expectNode(leadId, gemini, (art) => art.display === "sprite");
  assert(await evaluate('document.querySelector("#pane").contentDocument === window.fixtureDocument'));
  assert.equal(calls.filter((name) => name === "team_ui_bootstrap").length, initialBootstrapCount,
    "Switching back to the built-in pack should apply to the mounted board");
  assert.deepEqual(await readJson(join(workspaceDir, "avatars", "avatars.json")), legacyManifest);
  assert.deepEqual(await readFile(join(workspaceDir, "avatars", "legacy.png")), legacy);
  console.log("Built-in previews, single-selection pack switching, mounted refresh, removed sections, and legacy fallback passed at 360/400 px.");
}

async function checkRemovedSections() {
  const removed = ["#avatar-scope", "#avatar-zip-activate", "#avatar-browse-pack", "#avatar-bindings-save",
    "#avatar-upload", "#avatar-png", "#avatar-binding-preview"];
  for (const selector of removed) {
    assert.equal(await frame((selector) => d.querySelectorAll(selector).length, selector), 0,
      `Removed avatar control is still present: ${selector}`);
  }
  assert.equal(await frame(() => d.querySelectorAll(".as-binding").length), 0, "Legacy per-member binding controls are still present");
  assert.equal(await frame(() => d.querySelectorAll("#avatar-active-pack").length), 1, "The avatar pack selection should be a single control");
  assert.equal(await frame(() => Boolean($("#avatar-zip-details")) && !$("#avatar-zip-details").open), true,
    "ZIP import section should be collapsed by default");
  assert((await frame(() => $("#avatar-zip-destination")?.textContent ?? ""))=== copy("avatarSettings.updateBusy.zipDestinationTextContent"),
    "ZIP imports should always target the global scope");
  assert.equal(await frame(() => d.querySelectorAll("#avatar-zip-overwrite").length), 1, "The overwrite option is missing");
  assert.equal(await frame(() => d.querySelectorAll("#avatar-pack-preview .as-preview-avatar").length), 1,
    "The pack preview area changed");
}

async function checkActivityAndPortrait() {
  await openAvatarSettings();
  await selectPack(`workspace:${fixturePack}`, "Original fixture");
  await previewAvatar("fixture", imageUri(baseSprite));
  for (const state of states) {
    await set("#avatar-preview-state", state);
    const art = await expectAvatar(preview, imageUri(state === "coding" ? sheet : baseSprite));
    assert.equal(art.state, state);
    assert.equal(art.bubbleState, state === "idle" ? null : state);
    if (state !== "idle") assert(art.label, `Missing accessible state label for ${state}`);
  }
  await click("#settings-back");
  await evaluate('document.querySelector("#pane").style.width = "620px";');
  await wait(() => frame(() => $("#panel-top").dataset.compact === "true"), "auto-compact at 620px");
  await click("#topology-compact-btn");
  const idle = await expectNode(leadId, imageUri(baseSprite), (art) => art.state === "idle" && art.width === 64);
  assert.equal(idle.background, "rgba(0, 0, 0, 0)");
  assert.equal(idle.border, "0px 0px 0px 0px");
  assert.equal(idle.fit, "contain");
  assert.equal(idle.position, "50% 100%");
  assert(!idle.filter.includes("drop-shadow"), "Idle sprite has a state halo");
  const halos = new Map();

  const activityPath = join(workspaceDir, location.board_id, "activity.json");
  const activity = await readJson(activityPath);
  for (const state of states.slice(1)) {
    const at = new Date().toISOString();
    const nextActivity = { ...activity, updated_at: at, members: [
      ...activity.members.filter((member) => member.role !== "lead"),
      { member_id: leadId, label: "Team Lead", kind: "lead", role: "lead", state, state_at: at, updated_at: at, logs: [] },
    ] };
    const staging = `${activityPath}.fixture`;
    await writeJson(staging, nextActivity);
    await rename(staging, activityPath);
    const expected = state === "coding" ? sheet : baseSprite;
    const art = await expectNode(leadId, imageUri(expected), (art) => art.state === state);
    assert.equal(art.bubbleState, state);
    if (state === "thinking" || state === "error") {
      const halo = art.filter.slice(art.filter.indexOf("drop-shadow("));
      assert(halo.startsWith("drop-shadow("), `Missing halo for ${state}: ${art.filter}`);
      halos.set(state, halo);
    }
    if (state === "coding") {
      assert.equal(art.mode, "spritesheet");
      assert(art.runningAnimations > 0, "The coding sprite sheet should animate by default");
      await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      const reduced = await expectNode(leadId, imageUri(sheet), (art) => art.runningAnimations === 0);
      assert.equal(reduced.bubbleState, "coding");
      await cdp("Emulation.setEmulatedMedia", { features: [] });
    }
  }

  assert.notEqual(halos.get("thinking"), halos.get("error"), "Thinking and error should have distinct state halos");
  await click("#topology-compact-btn");
  const indicators = await frame(() => {
    const card = $('#stage-lead .node[data-state="error"]');
    const bounds = card.getBoundingClientRect();
    return [...card.querySelectorAll(".state-bubble, .state-badge, .node-strip-dot")]
      .filter(dot => dot.getClientRects().length).map(dot => {
        const r = dot.getBoundingClientRect();
        return [dot.className, r.top >= bounds.top && r.bottom <= bounds.bottom];
      });
  });
  assert.deepEqual(indicators, [["node-strip-dot", true]], "Compact error state must have exactly one visible dot");
  await click("#topology-compact-btn");
  await click(selectorFor(leadId));
  const detail = "#member-shell #member-mini";
  const toggle = "#member-shell .detail-portrait-toggle";
  const assertMiniSize = ({ width, height }) => assert.deepEqual([width, height], [36, 36]);
  const pressed = () => frame((toggle) => $(toggle)?.getAttribute("aria-pressed"), toggle);
  assertMiniSize(await expectAvatar(detail, imageUri(baseSprite), (art) => art.original === undefined));
  assert.equal(await frame((toggle) => $(toggle)?.getAttribute("aria-controls"), toggle), "member-mini");
  assert.equal(await pressed(), "false");
  assert.deepEqual(originalExposures, [], "Original PNG should not arrive with topology, previews, or opening the drawer");
  await click(toggle);
  const originalDetail = await expectAvatar(detail, imageUri(original), (art) => art.original === "true");
  assert.equal(originalDetail.rendering, "auto");
  assert.equal(originalDetail.fit, "contain");
  assertMiniSize(originalDetail);
  assert.equal(await pressed(), "true");
  assert.deepEqual(originalExposures, ["team_ui_avatar_portrait_get"]);
  await expectNode(leadId, imageUri(baseSprite));
  await click(toggle);
  assertMiniSize(await expectAvatar(detail, imageUri(baseSprite), (art) => art.original === undefined));
  assert.equal(await pressed(), "false");
  assert.deepEqual(originalExposures, ["team_ui_avatar_portrait_get"], "Switching back should not fetch the original again");
  await click("#member-back");
  await wait(() => frame(() => $("#member-shell").hidden && !$("#app").inert), "member closed");
  const staging = `${activityPath}.fixture`;
  await writeJson(staging, activity);
  await rename(staging, activityPath);
  await expectNode(leadId, imageUri(baseSprite), (art) => art.state === "idle");
  console.log("All nine activity states, 64px sprites and state halos at 620px, reduced motion, and lazy originals in the 36px member header passed.");
}

function assertAvatarPages(pack, name, since, expectedKeys, { singlePage }) {
  const pages = avatarPages.slice(since).filter((page) => page.pack === pack && page.name === name);
  const byCursor = new Map(pages.map((page) => [page.cursor, page]));
  const label = `${pack} ${name}`;
  const first = byCursor.get(0);
  assert(first, `${label} did not fetch its first page`);
  if (singlePage) {
    const pageCount = byCursor.size;
    assert.equal(pageCount, 1, `${label} should fit on one page`);
    // Reloading may issue a new first-page request; each response must be complete.
    for (const page of pages) {
      assert.equal(page.nextCursor, undefined, `${label} offered an unexpected continuation`);
      assert(page.bytes <= avatarPageLimit, `${label} returned ${page.bytes} bytes`);
      for (const key of expectedKeys) assert(page.keys.includes(key), `${label} first page did not deliver ${key}`);
      // The topology response may also include fallback avatars outside the pack.
      if (name === "team_ui_avatar_pack_get") assert.equal(page.keys.length, expectedKeys.length, `${label} delivered unexpected preview entries`);
    }
    return pageCount;
  }

  assert(first.nextCursor > 0, `${label} did not offer a continuation`);
  assert(expectedKeys.some((key) => !first.keys.includes(key)), `${label} loaded every avatar on its first page`);
  if (pack === capacityPack) {
    // Topology prioritizes explicit bindings; the preview follows manifest order.
    assert.equal(first.keys.includes(expectedKeys.at(-1)), name === "team_ui_get_avatars", `${label} binding priority`);
  }
  const keys = new Set();
  let cursor = 0;
  let pageCount = 0;
  while (cursor !== undefined) {
    const page = byCursor.get(cursor);
    assert(page, `${label} did not fetch cursor ${cursor}`);
    assert(page.bytes <= avatarPageLimit, `${label} cursor ${cursor} returned ${page.bytes} bytes`);
    // Active topology may repeat fallback bases to attach sprites from a later page.
    for (const key of page.keys) keys.add(key);
    assert(page.nextCursor === undefined || Number.isInteger(page.nextCursor) && page.nextCursor > cursor,
      `${label} cursor ${cursor} returned invalid continuation ${page.nextCursor}`);
    cursor = page.nextCursor;
    pageCount++;
  }
  assert(pageCount > 1, `${label} should use multiple pages`);
  for (const key of expectedKeys) assert(keys.has(key), `${label} did not deliver ${key}`);
  if (name === "team_ui_avatar_pack_get") assert.equal(keys.size, expectedKeys.length, `${label} delivered unexpected preview entries`);
  return pageCount;
}

const taskSelector = (id) => `.task-row[data-task-id=${JSON.stringify(id)}]`;
const viewControl = (mode) => `#view-mode [data-view-mode=${JSON.stringify(mode)}]`;
const filterControl = (filter) => `#board-filters [data-filter=${JSON.stringify(filter)}]`;
const setWidth = (width) => evaluate(`document.querySelector("#pane").style.width = ${JSON.stringify(`${width}px`)};`);
const modeIs = (mode) => frame((mode, control) => $("#view-main")?.dataset.mode === mode && $(control)?.getAttribute("aria-pressed") === "true", mode, viewControl(mode));
const switchMode = async (mode) => { await click(viewControl(mode)); await wait(() => modeIs(mode), `view mode ${mode}`); };
const press = (selector, key) => frame((selector, key) => {
  const target = $(selector);
  target.focus();
  target.dispatchEvent(new d.defaultView.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}, selector, key);
async function clickGraphBackground() {
  const { x, y } = await frame(() => {
    const rect = $("#graph-shell").getBoundingClientRect();
    return { x: Math.round(rect.left + 3), y: Math.round(rect.top + 3) };
  });
  await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}
const splitterValue = () => frame(() => Number($("#splitter").getAttribute("aria-valuenow")));
const paneHeights = () => frame(() => Object.fromEntries(["#view-main", "#panel-top", "#panel-bottom", "#activity"]
  .map((selector) => [selector, $(selector).getBoundingClientRect().height])));

async function reloadApp() {
  await evaluate(`(() => {
    const pane = document.querySelector("#pane");
    window.previousFixtureDocument = pane.contentDocument;
    return fetch("/app").then((response) => response.text()).then((page) => { pane.srcdoc = page; });
  })()`);
  await wait(async () => await evaluate('document.querySelector("#pane").contentDocument !== window.previousFixtureDocument') &&
    await visible(selectorFor(leadId)) && !await visible("#status-layer"), "ready board after iframe reload");
  await evaluate('window.fixtureDocument = document.querySelector("#pane").contentDocument;');
}

async function checkTopology(width, externalId, expectedRows) {
  await setWidth(width);
  let layout;
  await wait(async () => {
    layout = await frame((width) => {
      if (d.documentElement.clientWidth !== width) return null;
      const lead = $('#stage-lead [data-node-id="lead"]');
      if (!lead?.getClientRects().length) return null;
      const rect = lead.getBoundingClientRect();
      const canvas = $("#graph-canvas").getBoundingClientRect();
      const teammates = [...d.querySelectorAll("#stage-teammates [data-node-id]")];
      const svg = $("#graph-edges");
      const paths = [...svg.querySelectorAll("path.edge-team")];
      const point = (path, at) => {
        const p = path.getPointAtLength(at).matrixTransform(path.getScreenCTM());
        return [p.x, p.y];
      };
      const near = (a, b) => Math.abs(a[0] - b[0]) <= 1 && Math.abs(a[1] - b[1]) <= 1;
      const start = [rect.left + rect.width / 2, rect.bottom];
      const anchors = teammates.map((card) => {
        const r = card.getBoundingClientRect();
        const target = [r.left + r.width / 2, r.top];
        const match = paths.find((path) => near(point(path, 0), start) && near(point(path, path.getTotalLength()), target));
        return { id: card.dataset.nodeId, kind: card.dataset.kind, text: card.textContent, y: r.top, curve: match?.getAttribute("d") ?? null };
      });
      return { anchors, pathCount: paths.length, centerOffset: Math.abs(start[0] - (canvas.left + canvas.width / 2)),
        tierCount: [...d.querySelectorAll(".stage-tier")].filter((tier) => tier.getClientRects().length).length,
        leadCount: $("#stage-lead").querySelectorAll("[data-node-id]").length, hasCrown: !!lead.querySelector(".crown-node")?.getClientRects().length,
        scrollWidth: d.documentElement.scrollWidth, leadBottom: rect.bottom };
    }, width);
    return layout?.anchors.length === 4 && layout.anchors.every(({ curve }) => curve);
  }, `${width}px: all paths meet Lead bottom and teammate top`).catch((error) => {
    throw Error(`${error.message} ${JSON.stringify(layout)}`, { cause: error });
  });
  assert(layout.centerOffset <= 1, `${width}px: Lead is off center (${layout.centerOffset}px)`);
  assert.equal(layout.leadCount, 1);
  assert.equal(layout.tierCount, 2);
  assert.equal(layout.hasCrown, true);
  assert.equal(layout.pathCount, layout.anchors.length);
  assert(layout.scrollWidth <= width, `Document overflows at ${width}px`);
  assert.deepEqual(new Set(layout.anchors.map(({ id }) => id)), new Set([workerId, reviewerId, namedWorkerId, externalId]));
  const rowCount = new Set(layout.anchors.map(({ y }) => Math.round(y))).size;
  assert.equal(rowCount, expectedRows, `${width}px: did not exercise expected teammate wrapping`);
  assert(layout.anchors[0]?.id === workerId || layout.anchors[0]?.id === reviewerId, "An idle teammate precedes the active teammates");
  for (const anchor of layout.anchors) {
    assert(anchor.y > layout.leadBottom && /^M[\s\d.,-]+C[\s\d.,-]+$/i.test(anchor.curve), `Bad Lead cubic path: ${anchor.curve}`);
    assert(anchor.text.includes(anchor.kind === "native" ? copy("topology.kind.native") : "fixture-model"));
  }
}

async function dragSplitter(expected) {
  await cdp("Page.bringToFront");
  // The pointer uses top-page coordinates; the splitter and its resize handler use iframe coordinates.
  let geometry;
  const point = await wait(async () => {
    geometry = await frame(async (expected) => {
      await new Promise((resolve) => d.defaultView.requestAnimationFrame(() => d.defaultView.requestAnimationFrame(resolve)));
      const pane = document.querySelector("#pane");
      const host = pane.getBoundingClientRect();
      const left = host.left + pane.clientLeft;
      const top = host.top + pane.clientTop;
      const splitter = $("#splitter");
      const r = splitter.getBoundingClientRect();
      const stage = $("#view-main").getBoundingClientRect();
      const x = Math.round(left + r.left + r.width / 2);
      const y = Math.round(top + r.top + r.height / 3);
      const nudge = y + 2;
      const viewport = $("#stage"), style = d.defaultView.getComputedStyle(viewport);
      const room = viewport.clientHeight - parseFloat(style.paddingBlockStart) - parseFloat(style.paddingBlockEnd);
      const end = Math.round(top + stage.top + room * expected / 100 + (y - top - r.top));
      const targetAt = (y) => document.elementFromPoint(x, y) === pane ? d.elementFromPoint(x - left, y - top) : null;
      const hit = targetAt(y);
      const nudgeHit = targetAt(nudge);
      return { x, y, nudge, end, local: { y: y - top, nudge: nudge - top, end: end - top }, focused: d.hasFocus(),
        hit: hit?.id || hit?.tagName, nudgeHit: nudgeHit?.id || nudgeHit?.tagName,
        hitSplitter: splitter.contains(hit) && splitter.contains(nudgeHit), endInFrame: !!targetAt(end) };
    }, expected);
    return geometry?.focused && geometry.hitSplitter && geometry.endInFrame ? geometry : false;
  }, "splitter has a focused, hit-testable drag path", 3000).catch((error) => {
    throw Error(`${error.message} Hit test: ${JSON.stringify(geometry)}`, { cause: error });
  });
  await frame(() => {
    const view = d.defaultView;
    const splitter = $("#splitter");
    const app = $("#app");
    const controller = new view.AbortController();
    const trace = [];
    const probe = view.splitterDragProbe = { controller, trace, pointer: null };
    for (const type of ["pointerdown", "pointermove", "gotpointercapture", "lostpointercapture", "pointerup", "pointercancel", "blur"]) {
      view.addEventListener(type, (event) => {
        if (type === "blur" && event.target !== view) return;
        const target = event.target;
        const onSplitter = target instanceof view.Node && splitter.contains(target);
        if (type === "pointerdown" && onSplitter && event.isTrusted && event.pointerType === "mouse" && event.buttons === 1) {
          probe.pointer = event.pointerId;
        }
        trace.push({ type, target: target.id || target.tagName, onSplitter, trustedMouse: event.isTrusted && event.pointerType === "mouse",
          pointer: event.pointerId, buttons: event.buttons, y: event.clientY, dragging: app.classList.contains("is-dragging") });
      }, { capture: true, signal: controller.signal });
    }
  });
  const readDrag = () => frame(() => {
    const probe = d.defaultView.splitterDragProbe;
    const splitter = $("#splitter");
    return { trace: probe.trace, pointer: probe.pointer, focused: d.hasFocus(), value: Number(splitter.getAttribute("aria-valuenow")),
      captured: probe.pointer !== null && splitter.hasPointerCapture(probe.pointer), dragging: $("#app").classList.contains("is-dragging") };
  });
  const step = (type, y, buttons) => cdp("Input.dispatchMouseEvent", { type, x: point.x, y, buttons, pointerType: "mouse",
    button: buttons || type === "mouseReleased" ? "left" : "none", ...(type === "mouseMoved" ? {} : { clickCount: 1 }) });
  const expectPhase = (label, check) => wait(async () => {
    const state = await readDrag();
    return check(state) && state;
  }, label, 3000);
  const eventAt = (event, y) => event.trustedMouse && Math.abs(event.y - y) <= 1;
  const isMove = (state, y) => state.trace.some((event) => event.type === "pointermove" && event.dragging
    && event.buttons === 1 && event.pointer === state.pointer && eventAt(event, y));
  let down = false;
  try {
    await step("mouseMoved", point.y, 0);
    await expectPhase("trusted mouse hover hits splitter", ({ trace }) => trace.some((event) =>
      event.type === "pointermove" && event.buttons === 0 && event.onSplitter && eventAt(event, point.local.y)));
    down = true;
    await step("mousePressed", point.y, 1);
    await expectPhase("splitter takes capture after trusted press", ({ dragging, captured }) => dragging && captured);
    // Let Edge process pending capture while still inside the grip before crossing into the graph.
    await step("mouseMoved", point.nudge, 1);
    await expectPhase("first held move stays in active drag", (state) => state.dragging && isMove(state, point.local.nudge));
    await step("mouseMoved", point.end, 1);
    await expectPhase(`held drag reaches ${expected}%`, (state) => state.dragging && isMove(state, point.local.end) && Math.abs(state.value - expected) <= 1);
    await step("mouseReleased", point.end, 0);
    down = false;
    const released = await expectPhase("trusted release ends drag and clears capture", (state) => !state.dragging && !state.captured
      && state.trace.some((event) => event.type === "pointerup" && event.dragging && event.buttons === 0
        && event.pointer === state.pointer && eventAt(event, point.local.end)));
    assert(Math.abs(released.value - expected) <= 1, `Dragging set the splitter to ${released.value}%`);
    return released.value;
  } catch (error) {
    const state = await readDrag().catch(() => null);
    throw Error(`${error.message} Drag point: ${JSON.stringify(point)}. State and pointer trace: ${JSON.stringify(state)}`, { cause: error });
  } finally {
    if (down) await step("mouseReleased", point.end, 0).catch(() => undefined);
    await frame(() => { d.defaultView.splitterDragProbe.controller.abort(); delete d.defaultView.splitterDragProbe; }).catch(() => undefined);
  }
}

async function checkViewModes(tasks) {
  const base = await paneHeights();
  assert(await modeIs("split"));
  assert.equal(await splitterValue(), 38);
  const room = await frame(() => {
    const viewport = $("#stage"), style = d.defaultView.getComputedStyle(viewport);
    return viewport.clientHeight - parseFloat(style.paddingBlockStart) - parseFloat(style.paddingBlockEnd);
  });
  assert(Math.abs(base["#panel-top"] / room * 100 - 38) < 0.3, "Splitter default is not 38% of the stage");
  await press("#splitter", "Home");
  assert.equal(await splitterValue(), 24);
  await press("#splitter", "ArrowUp");
  assert.equal(await splitterValue(), 24);
  await press("#splitter", "End");
  assert.equal(await splitterValue(), 68);
  await press("#splitter", "ArrowDown");
  assert.equal(await splitterValue(), 68);
  const rememberedSize = await dragSplitter(52);
  await switchMode("topology");
  assert.equal(await visible("#board"), false);
  assert.equal(await visible("#splitter"), false);
  const topo = await paneHeights();
  assert.equal(topo["#panel-top"] + 24, topo["#view-main"]);
  await switchMode("tasks");
  assert.equal(await visible("#splitter"), false);
  assert.equal(await visible("#graph-edges"), false);
  const compact = await paneHeights();
  assert.equal(compact["#panel-top"], 52);
  assert.equal(compact["#panel-top"] + compact["#panel-bottom"] + 10 + 24, compact["#view-main"]);
  const stripRows = await frame(() => new Set([...d.querySelectorAll("#graph-layers [data-node-id]")].map((node) => Math.round(node.getBoundingClientRect().top))).size);
  assert.equal(stripRows, 1, "The task-only view wraps member avatars");
  await click(selectorFor(workerId));
  await wait(() => visible(`${taskSelector(tasks.worker.id)}.is-member-focus`), "task-only avatar focuses its tasks");
  assert.equal(await visible("#drawer"), false, "Task-only avatar focus should leave the task flow visible");
  await click("#board-focus-clear");
  await reloadApp();
  assert(await modeIs("tasks"), "View mode did not survive a fresh iframe document");
  await switchMode("split");
  assert.equal(await splitterValue(), rememberedSize, "Split size was not remembered");
}

async function boardLayout() {
  return frame(() => {
    const board = $("#board");
    return { layout: board.dataset.layout, width: board.getBoundingClientRect().width, iframeWidth: d.documentElement.clientWidth,
      columns: [...board.querySelectorAll(".board-column")].map((column) => ({ status: column.dataset.status, x: column.getBoundingClientRect().left })),
      toggleVisible: !!$("#board-layout-toggle").getClientRects().length };
  });
}

async function checkNarrowTasks(tasks) {
  const measure = await frame((selector) => {
    const board = $("#board");
    const subject = $(`${selector} .task-subject`);
    const range = d.createRange();
    range.selectNodeContents(subject);
    return { width: board.getBoundingClientRect().width, layout: board.dataset.layout,
      rowWidth: $(selector).getBoundingClientRect().width, subject: subject.textContent, aria: subject.parentElement.getAttribute("aria-label"),
      lines: new Set([...range.getClientRects()].map((r) => Math.round(r.y))).size,
      clipped: subject.scrollHeight > subject.clientHeight + 1,
      states: [...d.querySelectorAll("#board .task-row")].map((row) => row.dataset.status),
      filters: [...d.querySelectorAll("#board-filters .board-filter")].map((button) => ({
        filter: button.dataset.filter, label: button.querySelector(".board-filter-label").textContent,
        count: button.querySelector(".board-filter-count").textContent, y: Math.round(button.getBoundingClientRect().top),
        width: button.getBoundingClientRect().width,
      })),
      filterWidth: $("#board-filters").clientWidth,
    };
  }, taskSelector(tasks.worker.id));
  assert.equal(measure.layout, "list");
  assert(measure.rowWidth >= measure.width * 0.88, `Row is not full width: ${JSON.stringify(measure)}`);
  assert.equal(measure.subject, longSubject);
  assert(measure.aria.includes(longSubject));
  assert.equal(measure.lines, 2, "The representative long title did not occupy two lines");
  assert(!measure.clipped, "The representative two-line title is clipped");
  assert.deepEqual(measure.states, ["in_progress", "in_progress", "in_progress", "pending", "pending", "completed"]);
  assert.deepEqual(measure.filters.map(({ filter, label, count }) => [filter, label, count]), [
    ["all", copy("board.filter.all"), "(6)"], ["in_progress", copy("board.status.inProgress"), "(3)"],
    ["pending", copy("board.status.pending"), "(2)"], ["completed", copy("board.status.completed"), "(1)"],
  ]);
  assert.equal(new Set(measure.filters.map(({ y }) => y)).size, 1, `Narrow task status chips wrap unexpectedly: ${measure.filterWidth}px ${JSON.stringify(measure.filters)}`);
  for (const [filter, ids] of [["pending", [tasks.ready.id, tasks.blocked.id]], ["in_progress", [tasks.worker.id, tasks.review.id, tasks.workerExtra.id]],
    ["completed", [tasks.completed.id]]]) {
    await click(filterControl(filter));
    assert.equal(await frame((selector) => $(selector).getAttribute("aria-pressed"), filterControl(filter)), "true");
    const actual = await frame(() => [...d.querySelectorAll("#board .task-row")].map((row) => row.dataset.taskId));
    assert.deepEqual(filter === "pending" ? actual : new Set(actual), filter === "pending" ? ids : new Set(ids));
    if (filter === "pending") assert(await visible(`${taskSelector(tasks.blocked.id)} .task-blocked`));
  }
  await click(filterControl("all"));
}

async function ensureBoardAt(width, expected) {
  await setWidth(width);
  let layout;
  await wait(async () => {
    layout = await boardLayout();
    // A manual list override uses the same layout on both sides of 720px.
    // Wait for its toggle, too, so the ResizeObserver update has happened.
    return layout.iframeWidth === width && layout.layout === expected && layout.toggleVisible === (layout.width >= 720);
  }, `${width}px iframe: ${expected} board`).catch((error) => { throw Error(`${error.message} ${JSON.stringify(layout)}`, { cause: error }); });
  if (expected === "kanban") {
    assert(layout.width >= 720);
    assert.deepEqual(layout.columns.map(({ status }) => status), ["pending", "in_progress", "completed"]);
    assert(new Set(layout.columns.map(({ x }) => x)).size === 3, "Three board columns are not arranged side by side");
  }
  return layout;
}

async function checkBoardBreakpoint() {
  const sample = await ensureBoardAt(1040, "kanban");
  const breakpoint = 1040 - sample.width + 720;
  await ensureBoardAt(breakpoint - 1, "list");
  await ensureBoardAt(breakpoint, "kanban");
  await click("#board-layout-toggle");
  await ensureBoardAt(breakpoint, "list");
  await ensureBoardAt(breakpoint - 1, "list");
  await ensureBoardAt(breakpoint, "list");
  await click("#board-layout-toggle");
  await ensureBoardAt(breakpoint, "kanban");
}

const closeDetail = "#drawer .detail-head .detail-close";
const memberFocus = (id) => `${taskSelector(id)}.is-member-focus`;
const noFocus = () => frame(() => !$("#drawer")?.getClientRects().length &&
  !$("#board-focus")?.getClientRects().length && !$("#view-main .is-owner-focus, #view-main .is-member-focus, #view-main .is-dimmed"));

async function checkBoardFocus(tasks) {
  await ensureBoardAt(1040, "kanban");
  await click(selectorFor(workerId));
  await wait(() => visible("#member-shell #member-name"), "node-to-member detail");
  await wait(() => frame(() => $("#board").dataset.layout === "list" && $("#app").classList.contains("has-drawer")
    && !$("#app").inert && $("#scrim").hidden && $("#stage").getBoundingClientRect().right <= $("#member-shell").offsetLeft),
    "member dock reserves its own column");
  await click("#member-back");
  await wait(() => frame(() => $("#member-shell").hidden && !$("#app").inert), "back to board");
  await ensureBoardAt(1040, "kanban");
  await click(`${taskSelector(tasks.worker.id)} button.task-owner`);
  await wait(() => visible(memberFocus(tasks.worker.id)), "member tasks highlighted");
  const spotlight = await frame((reviewer) => ({
    first: [...d.querySelectorAll('#board [data-col-key="in_progress"] .task-row')].slice(0, 2).map((row) => row.dataset.taskId),
    label: $("#board-focus-label")?.textContent, dimmed: $(reviewer)?.classList.contains("is-dimmed"),
  }), taskSelector(tasks.review.id));
  assert(spotlight.label.startsWith(copy("board.focus.active").split("{member}")[0]));
  assert.equal(spotlight.dimmed, true);
  assert.deepEqual(new Set(spotlight.first), new Set([tasks.worker.id, tasks.workerExtra.id]));
  await click("#board-focus-clear");
  await wait(noFocus, "clear member and drawer with focus pill");

  await click(`${taskSelector(tasks.worker.id)} .task-main`);
  await wait(() => frame((worker, reviewer, row, id) => $(worker)?.classList.contains("is-owner-focus") &&
    $(reviewer)?.classList.contains("is-dimmed") && $(row)?.classList.contains("is-focus") &&
    $("#graph-edges path.edge-team.is-owner-focus")?.dataset.to === id,
  selectorFor(workerId), selectorFor(reviewerId), taskSelector(tasks.worker.id), workerId), "task-to-owner node and Bézier edge highlight");
  assert((await frame(() => $("#drawer .detail-name")?.textContent)).includes(longSubject));
  await press(closeDetail, "Escape");
  await wait(noFocus, "Escape clears task and owner focus");

  await click(`${taskSelector(tasks.worker.id)} button.task-owner`);
  await wait(() => visible(memberFocus(tasks.worker.id)), "task owner chip focuses sibling rows");
  assert(await visible(memberFocus(tasks.workerExtra.id)));
  await clickGraphBackground();
  await wait(noFocus, "blank graph click clears member focus");
  await ensureBoardAt(360, "list");
}

async function checkLiveActivity(viewToken, tasks) {
  const snapshot = async () => data(await tool("team_ui_get_snapshot", { view_token: viewToken }));
  const expectedLatest = ({ events, tasks }) => {
    const event = events.at(-1);
    const task = tasks.find(({ id }) => id === event?.task_id);
    if (task && (event.kind === "claim" || event.kind === "complete")) {
      const id = task.id.replace(/^task-(?=[0-9]+$)/, "");
      return `${copy(event.kind === "claim" ? "activity.activityDescription.taskAction" : "activity.activityDescription.taskAction2")} #${id} ${task.subject}`;
    }
    return event?.label;
  };
  const summaryIncludes = (label) => frame((label) => $("#activity-summary")?.textContent.includes(label), label);
  const before = await paneHeights();
  const label = expectedLatest(await snapshot());
  assert(label, "The real fixture snapshot lacks activity");
  assert.equal(before["#activity"], 40);
  assert.equal(await frame(() => $("#activity").dataset.open), "false");
  assert.equal(await visible("#activity-list"), false);
  await wait(() => summaryIncludes(label), "collapsed activity shows the latest snapshot event");
  await click("#activity-toggle");
  assert.equal(await visible("#activity-list"), true);
  assert((await frame(() => $("#activity-list .activity-label")?.textContent)).includes(label));
  assert.equal(await frame(() => d.defaultView.getComputedStyle($("#activity-list")).position), "absolute");
  assert.deepEqual(await paneHeights(), before, "Expanded history changed panel dimensions");
  await clickGraphBackground();
  await wait(() => frame(() => $("#activity").dataset.open === "false"), "click outside activity overlay");
  const completed = await changeTask(tasks.workerExtra, "complete", workerId);
  assert.equal(completed.status, "completed");
  const latest = (await snapshot()).events.at(-1);
  assert.equal(latest?.task_id, completed.id, "Completion must be the latest event for the touched task");
  assert.equal(latest?.kind, "complete", "A fallback member log obscured the completion event");
  const id = completed.id.replace(/^task-(?=[0-9]+$)/, "");
  const next = `${copy("activity.activityDescription.taskAction2")} #${id} ${completed.subject}`;
  assert.notEqual(next, label);
  await wait(() => summaryIncludes(next), "collapsed activity refreshes with the localized completion and task title");
  await click("#activity-toggle");
  assert((await frame(() => $("#activity-list .activity-label")?.textContent)).includes(next),
    "The newest expanded activity row does not show the localized completion and task title");
  await click("#activity-toggle");
  await wait(() => frame(() => $("#activity-list").hidden && !$("#activity-list").inert), "activity has folded back");
}

// Exercise the built reader, views and actual glass geometry; no styles or DOM are patched.
let geometrySample;
const shares = [76, 21.8, 1, 0.9, 0.2, 0.09, 0.01, 0];
function overlayGeometryData(snapshot) {
  if (!geometrySample || !snapshot?.nodes) return;
  const member = snapshot.nodes.find(node => node.id === geometrySample.id);
  assert(member, "fixture member must exist before injecting display values");
  member.usage = { input_tokens: geometrySample.input, output_tokens: geometrySample.output };
  snapshot.totals = { total_tokens: 10000, cost_usd: 0, share_basis: "tokens",
    by_model: shares.map((share_pct, index) => ({ share_pct, total_tokens: Math.round(share_pct * 100), cost_usd: 0,
      alias: index === 1 ? "short" : `a6api/${"long-model-".repeat(11)}${index}`,
    })),
  };
  snapshot.events = Array.from({ length: 48 }, (_, i) => ({
    id: `sample-${i}`, member_id: member.id, label: `Geometry ${i}`, at: "2026-01-01T00:00:00.000Z", kind: "message",
  }));
}

async function checkGlassGeometry(id) {
  const readBars = (row, track, fill) => frame((row, track, fill) => [...d.querySelectorAll(row)].map(node => {
    const rail = node.querySelector(track).getBoundingClientRect();
    return { left: rail.left, right: rail.right, width: rail.width, fill: node.querySelector(fill).getBoundingClientRect().width };
  }), row, track, fill);
  const checkBars = (bars, ratios, description) => {
    assert.equal(bars.length, ratios.length, description);
    for (const [i, bar] of bars.entries()) {
      assert(bar.width > 0 && Math.abs(bar.left - bars[0].left) < 0.1 && Math.abs(bar.right - bars[0].right) < 0.1,
        `${description} track mismatch: ${JSON.stringify(bars)}`);
      assert(Math.abs(bar.fill - bar.width * ratios[i]) < 0.1, `${description} wrong ratio #${i}: ${JSON.stringify(bar)}`);
    }
  };
  const settle = () => frame(async () => {
    await new Promise(resolve => d.defaultView.requestAnimationFrame(resolve));
    const animations = d.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime));
    await Promise.allSettled(animations.map(a => a.finished));
  });
  // 82.9k / 6.7k are rounded labels. Use exact counts on both sides of the 92.5% boundary.
  geometrySample = { id, input: 82875, output: 6725 };
  try {
    await setWidth(1040);
    await reloadApp();
    await wait(() => frame(() => $("#activity-summary").textContent.includes("Geometry 47")), "geometry sample");
    await click(selectorFor(id));
    await wait(() => visible("#member-shell #member-name"), "open dock");
    await click("#member-tab-overview");
    await wait(() => visible("#member-body .token-row"), "member token tracks");
    await settle();
    const box = await frame(() => {
      $("#stage").scrollTop = 0;
      const rect = selector => $(selector).getBoundingClientRect();
      return { top: rect("#panel-top").top, dock: rect("#member-shell").top,
        attention: $("#app").dataset.hasAttention, glass: d.defaultView.getComputedStyle($("#member-shell")).backdropFilter,
        heights: [".header-board-pill", "#view-mode", ".header-tools"].map(selector => rect(selector).height) };
    });
    assert.equal(box.attention, "false");
    assert.notEqual(box.glass, "none", "glass must stay active");
    assert.equal(box.top, box.dock, `panel top mismatch: ${JSON.stringify(box)}`);
    assert(box.heights.every(v => v > 0 && v === box.heights[0]), `header lens mismatch: ${JSON.stringify(box)}`);
    const tokenBars = () => readBars("#member-body .token-row", ".token-track", ".token-fill");
    checkBars(await tokenBars(), [1, 6725 / 82875], "92% / 8%");
    assert.deepEqual(await frame(() => [...d.querySelectorAll("#member-body .token-value")].map(node => node.textContent.split(" · ").at(-1))), ["92%", "8%"]);
    geometrySample = { id, input: 82900, output: 6700 };
    await wait(() => frame(() => $("#member-body .token-value")?.textContent === "82.9k · 93%"), "raw input counts across rounding boundary");
    checkBars(await tokenBars(), [1, 6700 / 82900], "93% / 7%");
    assert.deepEqual(await frame(() => [...d.querySelectorAll("#member-body .token-value")].map(node => node.textContent)), ["82.9k · 93%", "6.7k · 7%"]);
    for (const [input, output, label, ratios] of [[0, 0, "0 · 0%", [0, 0]], [1, 999999, "1 · 0%", [1 / 999999, 1]]]) {
      geometrySample = { id, input, output };
      await wait(() => frame(label => $("#member-body .token-value")?.textContent === label, label), `usage ${label}`);
      checkBars(await tokenBars(), ratios, label);
    }
    await click("#member-back");
    await wait(() => frame(() => $("#member-shell").hidden && !$("#app").inert), "dock close");
    for (const width of [1040, 360]) {
      await setWidth(width);
      await wait(() => frame(w => d.defaultView.innerWidth === w, width), "geometry resize");
      await click("#stats-trigger");
      await wait(() => visible(".stats-model-toggle"), "model comparison");
      await settle();
      const models = () => readBars(".stats-model-row", ".stats-model-bar", ".stats-model-fill");
      checkBars(await models(), shares.slice(0, 6).map(n => n / 100), "model preview");
      await frame(() => $(".stats-model-toggle").focus());
      for (const type of ["keyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
        ...(type === "keyDown" ? { text: "\r", unmodifiedText: "\r" } : {}) });
      await wait(() => frame(() => $(".stats-model-toggle").getAttribute("aria-expanded") === "true"), "keyboard expansion");
      checkBars(await models(), shares.map(n => n / 100), "all model shares incl. 0%, 0.01% and 1%");
      assert(await frame(() => {
        const popover = $("#stats-popover");
        const last = $(".stats-model-row:last-child .stats-model-alias");
        popover.scrollTop = popover.scrollHeight;
        return d.activeElement === $(".stats-model-toggle") && last.textContent.endsWith("-7") && last.scrollWidth <= last.clientWidth
          && popover.scrollWidth <= popover.clientWidth && last.getBoundingClientRect().bottom <= popover.getBoundingClientRect().bottom;
      }), "complete names must wrap, scroll and retain keyboard focus");
      await click(".stats-model-toggle");
      await press(".stats-model-toggle", "Escape");
      await wait(() => frame(() => $("#stats-popover").hidden), "close statistics");
      await click("#activity-toggle");
      await settle();
      const activity = await frame(() => {
        const shell = $("#activity-list"), inner = shell.querySelector(".activity-scroll"), filters = shell.querySelector(".activity-member-filters");
        const outer = shell.getBoundingClientRect(), rect = inner.getBoundingClientRect(), header = filters.getBoundingClientRect();
        inner.scrollTop = inner.scrollHeight;
        return { scroll: inner.scrollTop, still: shell.scrollTop, overflow: d.defaultView.getComputedStyle(shell).overflow,
          radius: parseFloat(d.defaultView.getComputedStyle(shell).borderTopRightRadius), right: outer.right - rect.right,
          top: rect.top - outer.top, bottom: outer.bottom - rect.bottom, headerMoved: filters.getBoundingClientRect().top - header.top,
          last: inner.lastElementChild.getBoundingClientRect().bottom - rect.bottom, rows: inner.children.length };
      });
      assert.equal(activity.rows, 48);
      assert(activity.scroll > 0 && activity.still === 0 && activity.headerMoved === 0 && activity.last <= 1, JSON.stringify(activity));
      assert(activity.overflow === "hidden" && activity.radius >= 20 && activity.top >= activity.radius
        && activity.right >= 6 && activity.bottom >= 12, `scrollbar not inset: ${JSON.stringify(activity)}`);
      await click("#activity-toggle");
      await wait(() => frame(() => $("#activity-list").hidden), "activity close");
    }
    console.log("Glass geometry passed: aligned rails, exact fills, equal header and dock edges, inset scroll with fixed filters.", box);
  } finally { geometrySample = undefined; }
  await reloadApp();
}

async function savePreviews(externalId) {
  const directory = process.env.AVATAR_SMOKE_PREVIEW_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    await evaluate('window.hostTheme("dark", "#0b1220");');
    await wait(() => frame(() => d.documentElement.dataset.theme === "dark"), "dark preview palette");
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 730 });
    for (const [width, rows] of [[360, 2], [720, 1], [1040, 1]]) {
      await ensureBoardAt(width, width === 1040 ? "kanban" : "list");
      // The full wrapped graph needs a little more room for the narrow still.
      // The normal 38% default and persisted drag were tested before capture.
      if (width === 360) for (let i = 0; i < 2; i++) await press("#splitter", "ArrowDown");
      if (width === 720) for (let i = 0; i < 2; i++) await press("#splitter", "ArrowUp");
      await frame(() => {
        d.activeElement?.blur();
        $("#graph-shell").scrollTop = 0;
      });
      await checkTopology(width, externalId, rows);
      assert(await frame(() => {
        const shell = $("#graph-shell").getBoundingClientRect();
        return [...d.querySelectorAll("#graph-layers [data-node-id]")].every((node) => {
          const card = node.getBoundingClientRect();
          return card.top >= shell.top && card.bottom <= shell.bottom + 1;
        });
      }), `${width}px preview clips a topology card`);
      if (width === 360) assert(await frame(() => {
        const subject = $("#board .task-subject");
        return subject.scrollHeight <= subject.clientHeight + 1;
      }), "The narrow preview clips the representative task title");
      const clip = await evaluate(`(() => {
        const { x, y, width, height } = document.querySelector("#pane").getBoundingClientRect();
        return { x, y, width, height, scale: 1 };
      })()`);
      const { data: capture } = await cdp("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true });
      const file = join(directory, `agent-team-${width}.png`);
      const png = Buffer.from(capture, "base64");
      assert.equal(png.readUInt32BE(16), width);
      assert.equal(png.readUInt32BE(20), clip.height);
      await writeFile(file, png);
      console.log(`Main-view PNG: ${file} (${width}×${clip.height})`);
    }
  } finally {
    await cdp("Emulation.setEmulatedMedia", { features: [] });
  }
}

async function checkPlanBanner() {
  const plan = data(await tool("team_plan_propose", { ...draftLocation, tasks: [{ key: "review-preview", subject: draftSubject, description: "Synthetic task; leave this draft undecided." }] }));
  assert.equal(plan.status, "draft");
  await setWidth(360);
  await reloadApp();
  await click("#board-trigger");
  const draftBoard = `.board-option[data-board-id=${JSON.stringify(draftLocation.board_id)}] .board-option-select`;
  await wait(() => visible(draftBoard), "draft board is selectable");
  await click(draftBoard);
  await wait(() => visible("#attention-banner .attention-actions .btn-gold"), "draft approval banner on its own board");
  assert.equal(await visible("#plan-pill"), false, "the draft should not duplicate the banner");
  assert.equal(await visible("#stage-teammates"), false, "An empty teammate tier took space");
  assert(await visible("#graph-empty"));
  await click("#attention-banner .attention-actions .btn-gold");
  await wait(() => visible("#drawer .plan-detail"), "draft approval detail drawer");
  await wait(() => frame(subject => $("#drawer .plan-detail")?.textContent.includes(subject), draftSubject), "draft task details loaded");
  assert.equal(await frame(() => $("#plan-pill").getAttribute("aria-expanded")), "true");
  await press(closeDetail, "Escape");
  assert.equal(await visible("#drawer"), false);
  assert.equal(await frame(() => $("#plan-pill").getAttribute("aria-expanded")), "false");
  const after = data(await tool("team_plan_get", draftLocation));
  assert.equal(after.plan.status, "draft");
  console.log("Draft banner opens and closes its approval drawer without deciding the plan; empty teammate tier stays hidden.");
}

async function checkOriginalDolls(externalId, tasks) {
  const folder = (root) => join(project, root, "assets/avatar-packs", dollPack);
  const srcRoot = folder("mcp-server/src");
  const distRoot = folder("dist");
  const [manifest, packaged] = await Promise.all([readJson(join(srcRoot, "pack.json")), readJson(join(distRoot, "pack.json"))]);
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  assert.equal(digest(JSON.stringify(manifest)), dollManifestDigest, "The original pack manifest content changed");
  assert.deepEqual(packaged, manifest, "The packaged avatar manifest changed");
  const keys = Object.keys(dollDigests);
  assert.deepEqual(Object.keys(manifest.avatars), keys);
  assert.equal(manifest.avatars.openai.label, "GPT 娘");
  assert.equal(manifest.avatars.zai.label, "GLM 娘");
  const art = Object.fromEntries(await Promise.all(keys.map(async (key) => {
    const { src, label } = manifest.avatars[key];
    const [source, dist] = await Promise.all([readFile(join(srcRoot, src)), readFile(join(distRoot, src))]);
    assert.equal(digest(source), dollDigests[key], `${src} changed from the pinned quantized asset`);
    assert.deepEqual(dist, source, `${src} changed when packaged`);
    return [key, { src: imageUri(source), label }];
  })));
  const bootstrapCount = calls.filter((name) => name === "team_ui_bootstrap").length;
  const beforePreview = avatarPages.length;
  await openAvatarSettings();
  await readyOption(activeControl, `builtin:${dollPack}`);
  assert.equal(await frame((selector, value) => Array.from($(selector).options).find((option) => option.value === value)?.textContent,
    activeControl, `builtin:${dollPack}`), dollName);
  for (const key of keys) {
    const previewArt = await previewAvatar(key, art[key].src);
    assert.equal(previewArt.display, "sprite");
    assert.equal(previewArt.rendering, "auto");
    assert.equal(await frame(async (target) => {
      const img = $(target)?.querySelector("img");
      await img?.decode();
      return !!img?.naturalWidth && !!img?.naturalHeight;
    }, preview), true, `Edge could not decode ${key}`);
    assert.equal(await frame(() => $("#avatar-pack-preview .as-preview-title")?.textContent), copy(`backend.avatarSlot.${dollPack}.${key}`));
  }
  const thumbnailKeys = await frame(() => Array.from(d.querySelectorAll(".as-thumbnail"), (button) => button.dataset.avatarKey));
  assert.deepEqual(thumbnailKeys.sort(), [...keys].sort());
  const previewPages = assertAvatarPages(dollPack, "team_ui_avatar_pack_get", beforePreview, keys, { singlePage: true });
  await click("#settings-back");
  await Promise.all([expectNode(leadId, art.gemini.src), expectNode(reviewerId, art.gemini.src),
    expectNode(namedWorkerId, art.gemini.src), expectNode(workerId, art.gemini.src), expectNode(externalId, art.deepseek.src),
    expectAvatar(`${taskSelector(tasks.worker.id)} .task-owner-avatar`, art.gemini.src)]);
  const topologyPages = assertAvatarPages(dollPack, "team_ui_get_avatars", 0, keys, { singlePage: true });
  assert(await evaluate('document.querySelector("#pane").contentDocument === window.fixtureDocument'));
  assert.equal(calls.filter((name) => name === "team_ui_bootstrap").length, bootstrapCount);
  console.log(`All ${keys.length} quantized ${dollName} PNGs match their pinned digests and packaged bytes, decode in Edge, use GPT/GLM labels, and map by role on the mounted board (${previewPages} preview / ${topologyPages} topology pages).`);
}

async function checkCapacity(externalId) {
  const eighth = capacityAvatars.at(-1);
  const src = imageUri(eighth.image);
  const beforePreview = avatarPages.length;
  // Legacy settings and bindings stay supported: seed them directly, then reload the board.
  await writeJson(join(workspaceDir, "avatar-bindings.json"), { activePackId: capacityPack, bindings: { [leadId]: eighth.key } });
  await reloadApp();
  const bootstrapCount = calls.filter((name) => name === "team_ui_bootstrap").length;
  await expectNode(leadId, src, (art) => art.imageWidth === capacitySize && art.width === 64);
  await expectNode(externalId, src, (art) => art.imageWidth === capacitySize);
  const topologyPages = assertAvatarPages(capacityPack, "team_ui_get_avatars", beforePreview, capacityAvatars.map(({ key }) => key), { singlePage: false });
  await openAvatarSettings();
  await wait(() => frame((label) => $(label)?.textContent.includes("Eight synthetic avatars"), "#avatar-effective-label"),
    "capacity pack effective label");
  const latePreview = await previewAvatar(eighth.key, src);
  assert.equal(latePreview.imageWidth, capacitySize);
  assert.equal(latePreview.imageHeight, capacitySize);
  const thumbnailKeys = await frame(() => Array.from(d.querySelectorAll(".as-thumbnail"), (button) => button.dataset.avatarKey));
  assert.deepEqual(thumbnailKeys, capacityAvatars.map(({ key }) => key));
  assert.equal(await frame(() => $("#avatar-pack-preview .as-preview-title")?.textContent), eighth.label);
  const previewPages = assertAvatarPages(capacityPack, "team_ui_avatar_pack_get", beforePreview, capacityAvatars.map(({ key }) => key), { singlePage: false });

  assert.equal(await visible("#avatar-override-notice"), true, "A workspace override should be announced");
  assert.equal(await visible("#avatar-clear-override"), true, "The clear-override action should be offered");
  await click("#avatar-clear-override");
  await wait(() => frame((label, name) => $(label)?.textContent.includes(name), "#avatar-effective-label", dollName), "inherited pack after clearing the override");
  assert.equal(await visible("#avatar-override-notice"), false);
  assert.equal(await visible("#avatar-clear-override"), false);
  const saved = await readJson(join(workspaceDir, "avatar-bindings.json"));
  assert.equal(saved.activePackId, undefined, "Clearing the override should drop only the workspace pack selection");
  assert.equal(saved.bindings[leadId], eighth.key, "Clearing the override should keep legacy bindings");
  await click("#settings-back");
  assert(await evaluate('document.querySelector("#pane").contentDocument === window.fixtureDocument'));
  assert.equal(calls.filter((name) => name === "team_ui_bootstrap").length, bootstrapCount);
  console.log(`Eight synthetic ${capacitySize}px avatars passed across ${previewPages} preview / ${topologyPages} topology pages, and clearing a workspace override kept legacy bindings.`);
}

let exerciseError;
try {
  const { viewToken, externalId, tasks } = await prepare();
  await startBrowser();
  await wait(() => visible("#settings-btn"), "settings available after bootstrap");
  if (smokeLocale) {
    await openAvatarSettings();
    await setSmokeLocale({ frame, set, wait });
    await click("#settings-back");
  }
  copy = await smokeCopy(frame);
  dollName = copy("backend.avatarPack.chibi-doll.name");
  await checkBuiltins(externalId);
  await checkActivityAndPortrait();
  await checkCapacity(externalId);
  await checkOriginalDolls(externalId, tasks);
  await checkTopology(360, externalId, 2);
  await checkNarrowTasks(tasks);
  await checkTopology(400, externalId, 2);
  await checkViewModes(tasks);
  await checkBoardBreakpoint();
  await checkBoardFocus(tasks);
  await checkLiveActivity(viewToken, tasks);
  await checkGlassGeometry(externalId);
  await savePreviews(externalId);
  await checkPlanBanner();
  console.log("Main layout passed: cubic anchors across wrap and resize, all view modes, splitter persistence, task filters/columns/focus, and live activity overlay.");
  assert.deepEqual(browserErrors, [], "Unhandled errors in the browser");
  assert.deepEqual(transportErrors, [], "MCP fixture reported errors");
  assert.equal(providerTurns, 1);
} catch (error) { exerciseError = error; }
await finishFixture(exerciseError, [
  ["browser", () => closeFixtureBrowser(browser, socket, cdp)],
  ["loopback", closeLoopback],
  ["stdio", () => client.close()],
  ["scratch", () => removeScratchDir(scratch, { strict: true })],
]);
console.log("Local Agent Team Avatar Settings and main layout smoke passed, including cleanup.");

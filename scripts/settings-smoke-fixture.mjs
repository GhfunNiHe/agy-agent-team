// Shared by UI smokes; launch only the built workspace MCP server and an isolated Edge profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { closeFixtureBrowser, finishFixture, removeScratchDir } from "./smoke-cleanup.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const edge = process.env.EDGE_PATH ?? (process.platform === "win32"
  ? join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe") : "microsoft-edge");
const json = "application/json; charset=utf-8";
const text = "text/html; charset=utf-8";
const appCsp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const hostHtml = (syntheticChat) => [
  '<!doctype html><meta charset="utf-8"><style>body{margin:0} iframe{display:block;border:0;width:360px;height:820px}</style><iframe title="Agent Team" id="pane" sandbox="allow-scripts allow-same-origin"></iframe>',
  "<script>",
  'const frame = document.getElementById("pane");',
  `const syntheticChat = ${syntheticChat};`,
  'function send(message) { frame.contentWindow.postMessage({ jsonrpc:"2.0", ...message }, location.origin); }',
  'window.fixtureTheme = (theme) => send({ method:"ui/notifications/host-context-changed", params:{ theme } });',
  'addEventListener("message", async ({ source, origin, data }) => {',
  '  if (source !== frame.contentWindow || origin !== location.origin || data?.jsonrpc !== "2.0") return;',
  '  if (data.method === "ui/initialize") {',
  '    send({ id:data.id, result:{ protocolVersion:data.params.protocolVersion, hostInfo:{name:"Isolated settings fixture",version:"1"}, hostCapabilities:{serverTools:{}, ...(syntheticChat ? { message:{ text:{} } } : {})}, hostContext:{theme:"Dark"} } });',
  '  } else if (data.method === "ui/message") {',
  // Only acknowledge the reading smoke's synthetic relays. No network or host calls.
  '    if (!syntheticChat) { send({ id:data.id, error:{ code:-32601, message:"Fixture has no conversation" } }); return; }',
  '    const content = data.params?.content;',
  '    const ok = data.params?.role === "user" && Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&',
  '      ["通过宿主转达给 Bob：请转达 native", "通过宿主转达给 Team Lead：请转达 lead"].includes(content[0].text);',
  '    send({ id:data.id, result:ok ? {} : { isError:true } });',
  '  } else if (data.method === "tools/call") {',
  '    try { const result = await fetch("/rpc", {method:"POST", body:JSON.stringify(data.params)}).then(r => { if (!r.ok) throw Error("Bridge failed"); return r.json(); }); send({ id:data.id, result }); }',
  '    catch { send({ id:data.id, error:{ code:-32603, message:"Fixture MCP error" } }); }',
  "  }",
  "});",
  // Loopback HTTP selects Sidecar transport. A hosted MCP app needs an embedded document.
  'fetch("/app").then(r => r.text()).then(html => { frame.srcdoc = html; });',
  "</script>",
].join("\n");

export async function withSettingsFixture(exercise, { secrets = [], syntheticModelKey, syntheticChat = false } = {}) {
  const host = hostHtml(syntheticChat === true);
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "agy-team-settings-smoke-")));
  const home = join(scratch, "home");
  const profile = join(scratch, "edge");
  const first = { workspace_root: join(scratch, "project-a"), board_id: "settings-a" };
  const second = { workspace_root: join(scratch, "project-b"), board_id: "settings-b" };
  const globalDir = join(home, ".gemini", "config", "agent-team");
  const dir = (location = first) => join(location.workspace_root, ".agent-team");
  const calls = [];
  const httpCalls = [];
  const errors = [];
  const delayed = new Set();
  const catalog = [{ id: "remote-alpha" }, { id: "remote-beta" }, { id: "remote-gamma" }];
  const drive = parse(home).root.slice(0, 2);
  const localAppData = join(home, "AppData", "Local");
  const roamingAppData = join(home, "AppData", "Roaming");
  const isolatedEnv = { HOME: home, USERPROFILE: home, APPDATA: roamingAppData, LOCALAPPDATA: localAppData, XDG_CONFIG_HOME: home,
    ...(process.platform === "win32" ? { HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) } : {}),
    TMP: scratch, TEMP: scratch, TMPDIR: scratch };
  const client = new Client({ name: "local-settings-smoke", version: "1" }, {
    capabilities: { roots: {}, extensions: { "io.modelcontextprotocol/ui": {} } },
  });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [first, second].map(({ workspace_root }) => ({ uri: pathToFileURL(workspace_root).href })) }));
  const preload = join(scratch, "loopback-only.cjs");
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--require", preload, join(project, "dist", "mcp-server", "index.js")],
    cwd: first.workspace_root, env: { ...isolatedEnv, AGENT_TEAM_STATE_DIR: ".agent-team", AGENT_TEAM_APPROVAL_MODE: "follow-host",
      ...(syntheticModelKey === undefined ? {} : { ANTHROPIC_API_KEY: syntheticModelKey }) }, stderr: "pipe" });
  let address, html, browser, socket;
  let seq = 0, chooserOpened = 0;
  const pending = new Map();
  function scrubbed(serialized, label) {
    for (const secret of secrets) assert(!serialized.includes(secret), `${label} exposed a synthetic credential`);
  }
  const context = () => `Recent MCP: ${calls.slice(-10).map(c => `${c.name}(${c.scope ?? "-"}):${c.done ? c.ok : "pending"}`).join(", ")}. Errors: ${errors.slice(-3).join(" | ")}`;
  async function wait(check, label, timeout = 10000) {
    const deadline = Date.now() + timeout;
    do {
      const value = await check();
      if (value) return value;
      await delay(35);
    } while (Date.now() < deadline);
    throw Error(`Timed out: ${label}. ${context()}`);
  }
  function guardNetwork(params) {
    if (!["team_ui_models_fetch", "team_ui_models_test", "team_ui_web_config_test"].includes(params.name)) return;
    const draft = params.arguments?.draft;
    const url = new URL(draft?.baseUrl ?? draft?.endpoint);
    assert.equal(url.origin, address, "Smoke may probe only its own loopback origin");
    assert(!url.username && !url.password, "Do not embed credentials in fixture URLs");
  }
  function delayReply(name, phase = "after") {
    assert(["before", "after"].includes(phase));
    assert(![...delayed].some(gate => gate.name === name && !gate.used));
    let signalStarted, signalReleased;
    const gate = { name, phase, used: false, started: new Promise(resolve => { signalStarted = resolve; }),
      released: new Promise(resolve => { signalReleased = resolve; }), start: () => signalStarted(),
      release: () => { delayed.delete(gate); signalReleased(); } };
    delayed.add(gate);
    return gate;
  }
  async function readBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      assert(size <= 4 * 1024 * 1024, "Unexpectedly large fixture HTTP request");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  async function invoke(params) {
    guardNetwork(params);
    const reply = await client.callTool(params, undefined, { timeout: 8000 });
    scrubbed(JSON.stringify(reply), params.name);
    return reply;
  }
  async function tool(name, arguments_, expectedError) {
    const reply = await invoke({ name, arguments: arguments_ });
    const body = reply.structuredContent ?? JSON.parse(reply.content[0].text);
    if (expectedError) {
      assert.equal(reply.isError, true, `${name} must reject`);
      assert.equal(body.error?.code, expectedError, name);
    } else assert(!reply.isError, `${name}: ${JSON.stringify(body)}`);
    return { body, token: reply._meta?.view_token };
  }
  async function serve(request, response) {
    const url = new URL(request.url, address);
    const { pathname } = url;
    const { method } = request;
    const sendJson = (value, code = 200) => response.writeHead(code, { "Content-Type": json, "Cache-Control": "no-store" }).end(JSON.stringify(value));
    if (method === "GET" && pathname === "/") return response.writeHead(200, { "Content-Type": text, "Cache-Control": "no-store" }).end(host);
    if (method === "GET" && pathname === "/app") {
      const policy = `<meta http-equiv="Content-Security-Policy" content="${appCsp}">`;
      return response.writeHead(200, { "Content-Type": text, "Content-Security-Policy": appCsp, "Cache-Control": "no-store" })
        .end(html.replace("<head>", "<head>" + policy));
    }
    if (method === "POST" && pathname === "/rpc" && request.headers.origin === address) {
      const params = JSON.parse(await readBody(request));
      assert(params.name.startsWith("team_ui_"), "Only app tools may use the fixture bridge");
      const trace = { name: params.name, scope: params.arguments?.scope, id: params.arguments?.draft?.id ?? params.arguments?.id, done: false, ok: false };
      if (params.name === "team_ui_avatar_pack_import_files") {
        const files = params.arguments.files;
        // Keep only counts and byte sizes; the trace never records tokens or image contents.
        trace.fileCount = files.length;
        trace.pngChars = files.reduce((total, { png }) => total + png.length, 0);
        trace.payloadBytes = Buffer.byteLength(JSON.stringify(params.arguments));
      }
      calls.push(trace);
      const gate = [...delayed].find(entry => !entry.used && entry.name === params.name);
      if (gate) gate.used = true;
      if (gate?.phase === "before") { gate.start(); await gate.released; }
      const reply = await invoke(params);
      if (gate?.phase === "after") { gate.start(); await gate.released; }
      trace.ok = !reply.isError;
      if (reply.isError && params.name.startsWith("team_ui_avatar_pack_import_")) {
        trace.errorCode = (reply.structuredContent ?? JSON.parse(reply.content[0].text)).error?.code;
      }
      trace.done = true;
      return sendJson(reply);
    }
    if (pathname === "/favicon.ico") return response.writeHead(404).end();
    assert.equal(request.headers.authorization, undefined, "Loopback must never receive a credential");
    assert.equal(request.headers["x-api-key"], undefined, "Loopback must never receive an API Key header");
    scrubbed(url.href, "loopback URL");
    const raw = await readBody(request);
    scrubbed(raw, "loopback body");
    const body = raw ? JSON.parse(raw) : undefined;
    httpCalls.push({ method, pathname, query: Object.fromEntries(url.searchParams), body });
    if (method === "GET" && pathname.endsWith("/models")) {
      return pathname.startsWith("/broken/") ? sendJson({ error: { message: secrets[0] ?? "synthetic upstream failure" } }, 500) : sendJson({ data: catalog });
    }
    if (method === "GET" && ["/search", "/search-project"].includes(pathname)) {
      return sendJson({ data: { items: [{ headline: "Synthetic search result", href: "https://example.com/fixture", excerpt: "Loopback only" }] } });
    }
    if (method === "POST" && pathname === "/fetch") return sendJson({ payload: { markdown: "# Synthetic fetch result" } });
    if (pathname === "/broken-search") return sendJson({ error: { message: secrets[0] ?? "synthetic upstream failure" } }, 500);
    throw Error(`Unexpected loopback route: ${method} ${pathname}`);
  }
  const server = createServer((request, response) => {
    serve(request, response).catch(error => {
      errors.push(error.message);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const connections = new Set();
  server.on("connection", connection => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
  });
  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timed out: ${method}`)); }, 5000);
      pending.set(id, reply => { clearTimeout(timer); reply.error ? reject(Error(reply.error.message)) : resolve(reply.result); });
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
    const shown = (element) => {
      if (!element?.getClientRects().length || d.defaultView.getComputedStyle(element).visibility !== "visible") return false;
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.matches("details:not([open])") && !parent.querySelector(":scope > summary")?.contains(element)) return false;
      }
      return true;
    };
    return (${body})(...${JSON.stringify(args)});
  })()`);
  const visible = selector => frame(selector => shown($(selector)), selector);
  const focus = selector => frame(selector => { const el = $(selector); el?.focus(); return d.activeElement === el; }, selector);
  const click = async selector => assert(await frame(selector => {
    const el = $(selector);
    if (!shown(el) || el.matches(":disabled")) return false;
    el.focus(); el.click(); return true;
  }, selector), `Missing, hidden or disabled: ${selector}`);
  const clickText = async (selector, label) => assert(await frame((selector, label) => {
    const el = Array.from(d.querySelectorAll(selector)).find(candidate => shown(candidate) && candidate.textContent.trim() === label);
    if (!el || el.matches(":disabled")) return false;
    el.focus(); el.click(); return true;
  }, selector, label), `Missing, hidden or disabled: ${selector} labeled ${label}`);
  const set = (selector, value) => wait(() => frame((selector, value) => {
    const el = $(selector);
    if (!shown(el) || el.matches(":disabled")) return false;
    if (el.tagName === "SELECT" && !Array.from(el.options).some(option => option.value === value && !option.disabled)) return false;
    if (el.type === "checkbox") { if (el.checked !== value) el.click(); return true; }
    el.focus(); el.value = value;
    if (el.value !== value) return false;
    el.dispatchEvent(new d.defaultView.Event("input", { bubbles: true }));
    el.dispatchEvent(new d.defaultView.Event("change", { bubbles: true }));
    return true;
  }, selector, value), `set ${selector}`);
  const keyCodes = { ArrowLeft: 37, ArrowRight: 39, Escape: 27, Enter: 13, Tab: 9, Home: 36, End: 35, " ": 32 };
  async function key(name, modifiers = 0) {
    const params = { key: name, code: name === " " ? "Space" : name, windowsVirtualKeyCode: keyCodes[name], modifiers };
    const text = name === "Enter" ? "\r" : name === " " ? " " : undefined;
    await cdp("Input.dispatchKeyEvent", text === undefined ? { type: "rawKeyDown", ...params }
      : { type: "keyDown", ...params, text, unmodifiedText: text });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...params });
  }
  // Chromium suppresses the platform file dialog here; the ZIP smoke supplies synthetic File objects afterward.
  const interceptFileChooser = enabled => cdp("Page.setInterceptFileChooserDialog", { enabled });
  const width = pixels => evaluate(`(document.querySelector("#pane").style.width = "${pixels}px")`);
  const theme = mode => evaluate(`window.fixtureTheme(${JSON.stringify(mode)})`);
  async function screenshot(path) {
    const size = await evaluate('(() => { const f = document.querySelector("#pane"); return { width: f.clientWidth, height: f.clientHeight }; })()');
    const { data } = await cdp("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, ...size, scale: 1 } });
    await writeFile(path, Buffer.from(data, "base64"));
  }
  async function startBrowser() {
    const system = Object.fromEntries((process.platform === "win32" ? ["SystemRoot", "SystemDrive", "windir", "Path", "PATHEXT", "ComSpec", "OS", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "ALLUSERSPROFILE", "PUBLIC", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"] : ["PATH", "LANG"])
      .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    browser = spawn(edge, ["--headless=new", "--no-first-run", "--disable-background-networking", "--disable-sync", "--disable-extensions",
      ...(process.platform === "win32" ? ["--edge-skip-compat-layer-relaunch"] : []),
      "--disable-component-update", "--proxy-server=direct://", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--window-size=1200,960", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `${address}/`],
      { env: { ...system, ...isolatedEnv }, cwd: scratch, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    browser.on("error", error => errors.push(error.message));
    let edgeLog = "";
    browser.stderr.on("data", bytes => { edgeLog = (edgeLog + bytes).slice(-3000); });
    let debugIssue;
    const target = await wait(async () => {
      try {
        const port = Number.parseInt(await readFile(join(profile, "DevToolsActivePort"), "utf8"), 10);
        const reply = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
        return (await reply.json()).find(target => target.type === "page" && target.url === `${address}/` && target.webSocketDebuggerUrl);
      } catch (error) { debugIssue = error.cause?.message ?? error.message; return false; }
    }, "isolated Edge debug target").catch(error => { throw Error(`${error.message}: ${debugIssue ?? "no matching page"} ${edgeLog}`, { cause: error }); });
    const debugUrl = new URL(target.webSocketDebuggerUrl);
    assert(debugUrl.protocol === "ws:" && debugUrl.hostname === "127.0.0.1", "CDP must use loopback");
    socket = new WebSocket(target.webSocketDebuggerUrl);
    socket.addEventListener("message", ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.method === "Page.fileChooserOpened") chooserOpened++;
      if (reply.method === "Runtime.exceptionThrown") errors.push(reply.params.exceptionDetails.exception?.description ?? reply.params.exceptionDetails.text);
      if (reply.method === "Network.requestWillBeSent" && !reply.params.request.url.startsWith(address + "/") && !reply.params.request.url.startsWith("data:")) {
        errors.push("Unexpected non-loopback request by the browser page");
      }
      if (reply.id !== undefined) { pending.get(reply.id)?.(reply); pending.delete(reply.id); }
    });
    socket.addEventListener("close", () => {
      for (const settle of pending.values()) settle({ error: { message: "CDP socket closed" } });
      pending.clear();
    });
    await once(socket, "open", { signal: AbortSignal.timeout(4000) });
    await cdp("Runtime.enable");
    await cdp("Network.enable");
    await cdp("Page.enable");
    await cdp("Page.bringToFront");
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
  }
  const debug = phase => { if (process.env.SETTINGS_SMOKE_TRACE === "1") console.error(`[settings fixture] ${phase}`); };
  let exerciseError;
  try {
    await Promise.all([localAppData, roamingAppData, profile, first.workspace_root, second.workspace_root].map(path => mkdir(path, { recursive: true })));
    const listening = once(server, "listening", { signal: AbortSignal.timeout(5000) });
    server.listen(0, "127.0.0.1");
    await listening;
    debug("loopback listening");
    address = `http://127.0.0.1:${server.address().port}`;
    // Only public-fetch checks may look up the fixture example name. Never use
    // system DNS or send a request outside this loopback fixture.
    await writeFile(preload, [
      'const http = require("node:http"), https = require("node:https"), dns = require("node:dns/promises");',
      'const wire = http.request;',
      `http.request = function (options, ...rest) { if (options?.hostname !== "127.0.0.1" || Number(options.port) !== ${server.address().port}) throw Error("Non-fixture HTTP request blocked"); return wire.call(this, options, ...rest); };`,
      'https.request = () => { throw Error("Non-fixture HTTPS request blocked"); };',
      'dns.lookup = async (host) => { if (host !== "example.com.") throw Error("Non-fixture DNS lookup blocked"); return [{ address: "93.184.216.34", family: 4 }]; };',
    ].join("\n"));
    await client.connect(transport, { timeout: 8000 });
    transport.stderr?.on("data", bytes => { const log = bytes.toString().trim(); if (log) errors.push(log); });
    const resource = await client.readResource({ uri: "ui://task-board" });
    html = resource.contents.find(part => part.uri === "ui://task-board")?.text;
    assert(html?.includes("connection-tab-web"), "Run npm run build to generate the settings MCP app");
    const { token: secondToken } = await tool("team_ui_open", second);
    const { token: firstToken } = await tool("team_ui_open", first);
    assert(firstToken && secondToken && firstToken !== secondToken);
    debug("stdio and temporary boards ready");
    await startBrowser();
    debug("Edge CDP ready");
    await exercise({ address, first, second, firstToken, secondToken, globalDir, dir, tool, calls, httpCalls, catalog, delayReply,
      wait, evaluate, frame, visible, focus, click, clickText, set, key, width, theme, screenshot, interceptFileChooser, cdp,
      chooserCount: () => chooserOpened,
      listTools: async () => (await client.listTools()).tools,
      assertNoSecrets: async () => scrubbed(await frame(() => JSON.stringify({ text: d.body.textContent,
        html: d.body.innerHTML, local: { ...d.defaultView.localStorage }, session: { ...d.defaultView.sessionStorage } })), "DOM and browser storage"),
    });
    assert.deepEqual(errors, [], "Unexpected fixture or browser errors");
  } catch (error) {
    debug(`exercise failed: ${error.stack ?? error.message}`);
    exerciseError = error;
  }
  for (const gate of delayed) gate.release();
  await finishFixture(exerciseError, [
    ["browser", () => closeFixtureBrowser(browser, socket, cdp)],
    ["loopback", async () => {
      if (!server.listening) return;
      const closed = once(server, "close", { signal: AbortSignal.timeout(3000) });
      server.close();
      for (const connection of connections) connection.destroy();
      await closed;
    }],
    ["stdio", () => client.close()],
    ["scratch", () => removeScratchDir(scratch)],
  ]);
  debug("fixture closed; see any scratch cleanup warnings above");
}

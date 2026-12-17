import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "agent-team-task-board";
const SERVER_CONFIG = "task-board";
// Keep these projections in sync with AGENT_TEAM_PLUGIN_NAMES; the verifier is standalone.
const PLUGIN_NAMES = ["agent-team", "rein1t--agent-team"];
const MAX_TOOL_NAME_LENGTH = 64;
const ENTRY = "dist/mcp-server/index.js";
const HTML = "dist/ui/task-board.html";
const UI_URI = "ui://task-board";
const UI_MIME = "text/html;profile=mcp-app";
const UI_EXTENSION = "com.google.antigravity/ui";
const UI_TOOL = "team_ui_open";
const ENTRYPOINTS = ["aux_pane", "global"];
const PROTOCOL_VERSION = "2025-11-25";
const HANDSHAKE_MS = 15_000;
const SHUTDOWN_MS = 2_000;
const MAX_HTML_BYTES = 10 * 1024 * 1024; // Same limit as the MCP resource loader.
const MAX_FRAME_BYTES = 6 * MAX_HTML_BYTES + 64 * 1024; // Allow JSON-escaped HTML.
const MAX_STDERR_BYTES = 16 * 1024;
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// Reject links before using the file or giving the child permission to read it.
async function packagedFile(root, name, maxBytes = Infinity) {
  const parts = name.split("/");
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    check((await lstat(path)).isDirectory(), `${name}: expected a regular parent directory`);
  }
  path = join(path, parts.at(-1));
  const info = await lstat(path);
  check(info.isFile() && info.nlink === 1 && info.size <= maxBytes, `${name}: expected a regular packaged file`);
  return path;
}

async function packagedJSON(root, name) {
  const json = await readFile(await packagedFile(root, name, 1024 * 1024), "utf8");
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(`${name}: invalid JSON`);
  }
}

async function loadArtifact(rootArg) {
  check(rootArg && isAbsolute(rootArg) && (process.platform !== "win32" || parse(rootArg).root.length > 1),
    "Usage: node scripts/verify-mcp.mjs <absolute plugin root>");
  const root = await realpath(rootArg);
  check((await lstat(root)).isDirectory() && root !== parse(root).root && !root.includes("*"),
    "Expected an absolute plugin directory without permission wildcards");
  const [plugin, pkg, config, entry, htmlPath] = await Promise.all([
    packagedJSON(root, "plugin.json"), packagedJSON(root, "package.json"),
    packagedJSON(root, "mcp_config.json"), packagedFile(root, ENTRY), packagedFile(root, HTML, MAX_HTML_BYTES),
  ]);
  const servers = config?.mcpServers;
  const keys = isObject(servers) ? Object.keys(servers) : [];
  const [serverKey] = keys;
  check(keys.length === 1 && serverKey === SERVER_CONFIG,
    `mcp_config.json: expected only the ${SERVER_CONFIG} server`);
  const server = servers[serverKey];
  check(isObject(server) && (server.transport === undefined || server.transport === "stdio") &&
    (server.type === undefined || server.type === "stdio") && !Object.hasOwn(server, "url") &&
    server.command === "node" && Array.isArray(server.args) && server.args.length === 1 &&
    server.args[0] === "${PLUGIN_ROOT}/" + ENTRY && !Object.hasOwn(server, "cwd"),
    "mcp_config.json: expected Node stdio entry ${PLUGIN_ROOT}/" + ENTRY + " without extra arguments or cwd override");
  const version = plugin?.version;
  check(typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) &&
    pkg?.version === version && server.env?.AGENT_TEAM_PLUGIN_VERSION === version,
    "Packaged plugin.json, package.json and mcp_config.json versions must agree");
  // Only these known scalar settings may be passed on; never inherit or spread config env.
  const env = server.env;
  check(isObject(env) && Object.keys(env).length === 3 && env.AGENT_TEAM_STATE_DIR === ".agent-team" &&
    typeof env.AGENT_TEAM_MAX_TASKS === "string" && /^[1-9]\d*$/u.test(env.AGENT_TEAM_MAX_TASKS) &&
    Number.isSafeInteger(Number(env.AGENT_TEAM_MAX_TASKS)), "mcp_config.json: unexpected stdio environment");
  const tools = server.tools;
  check(isObject(tools) && Object.hasOwn(tools, UI_TOOL), `mcp_config.json: expected a tool map including ${UI_TOOL}`);
  for (const [name, options] of Object.entries(tools)) {
    check(/^[a-z][a-z0-9_]*$/u.test(name) && isObject(options) && typeof options.eager === "boolean",
      `mcp_config.json: invalid tool config for ${JSON.stringify(name)}`);
  }
  const uiName = plugin?.displayName;
  check(typeof uiName === "string" && uiName.trim() !== "", "plugin.json: missing displayName");
  // A valid manifest identity does not narrow the two release projections.
  check(Object.hasOwn(plugin, "name"), "plugin.json: missing name");
  check(PLUGIN_NAMES.includes(plugin.name), `plugin.json: unexpected name ${JSON.stringify(plugin.name).slice(0, 128)}`);
  return { root, entry, version, tools, serverKey, uiName, htmlPath, env };
}

async function isolatedDirectories(root) {
  const scratch = fileURLToPath(new URL("../.tmp", import.meta.url));
  await mkdir(scratch, { recursive: true });
  check((await lstat(scratch)).isDirectory(), "Expected .tmp to be a regular directory");
  const scratchRoot = await realpath(scratch);
  const fromPlugin = relative(root, scratchRoot);
  check(!scratchRoot.includes("*"), "Verifier .tmp path must not contain a permission wildcard");
  check(fromPlugin === ".." || fromPlugin.startsWith(`..${sep}`) || isAbsolute(fromPlugin),
    "Use an extracted plugin root separate from the verifier checkout");
  const session = await mkdtemp(join(scratchRoot, "mcp-"));
  const home = join(session, "home");
  const cwd = join(session, "cwd");
  await Promise.all([mkdir(home), mkdir(cwd)]);
  return { home, cwd };
}

async function verifyArtifactTree(root) {
  // Node permissions are path-based. Reject links before descending into the
  // package tree, and reject node_modules so a bad bundle cannot borrow from it.
  const directories = [root];
  while (directories.length) {
    const dir = directories.pop();
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await lstat(path);
      check(name.toLowerCase() !== "node_modules" && (info.isDirectory() || (info.isFile() && info.nlink === 1)),
        `Unexpected link, dependency directory or special file in package: ${relative(root, path)}`);
      if (info.isDirectory()) directories.push(path);
    }
  }
}

function startServer({ root, entry, env }, { home, cwd }) {
  // Use this exact Node executable, not a PATH lookup or the config command as shell text.
  // Node permissions stop package resolution from reading ancestor node_modules; the
  // global search switch also removes legacy NODE_PATH/home/executable-prefix searches.
  // No write permission: the advisory loopback listener cannot create its home descriptor directory.
  const childEnv = {
    HOME: home, USERPROFILE: home, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
    AGENT_TEAM_PLUGIN_VERSION: env.AGENT_TEAM_PLUGIN_VERSION,
    AGENT_TEAM_STATE_DIR: env.AGENT_TEAM_STATE_DIR,
    AGENT_TEAM_MAX_TASKS: env.AGENT_TEAM_MAX_TASKS,
  };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "WINDIR"]) {
      if (process.env[key]) childEnv[key] = process.env[key];
    }
  }
  return spawn(process.execPath, [
    "--permission", "--no-global-search-paths",
    `--allow-fs-read=${root}`, `--allow-fs-read=${home}`, `--allow-fs-read=${cwd}`,
    entry,
  ], { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

// MCP stdio frames are newline-delimited UTF-8 JSON-RPC, not Content-Length messages.
// Only one request is in flight; no server-initiated methods were advertised.
function connect(child) {
  let nextId = 0;
  let pending;
  let failure;
  let finishing = false;
  let closed = false;
  let chunks = [];
  let bytes = 0;
  let stderr = Buffer.alloc(0);
  const fail = (error) => {
    if (failure) return;
    failure = error;
    pending?.reject(error);
    pending = undefined;
  };
  const timer = setTimeout(() => fail(new Error(`MCP handshake timed out during ${pending?.method ?? "response validation"}`)), HANDSHAKE_MS);
  const interrupt = () => fail(new Error("MCP verification interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const release = () => {
    clearTimeout(timer);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  const exitError = (code, signal) => new Error(`MCP server exited with ${signal ?? `code ${code}`}`);
  // Detect an early exit, but wait for close (and thus drained pipes) on success.
  child.on("exit", (code, signal) => {
    if (!finishing) fail(new Error(`Before ${pending?.method ?? "shutdown"}: ${exitError(code, signal).message}`));
  });
  const exited = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      closed = true;
      resolve({ code, signal });
    });
  });
  child.stderr.on("data", (chunk) => {
    if (stderr.length < MAX_STDERR_BYTES) {
      stderr = Buffer.concat([stderr, chunk.subarray(0, MAX_STDERR_BYTES - stderr.length)]);
    }
  });

  function response(line) {
    let msg;
    try {
      msg = JSON.parse(DECODER.decode(line));
    } catch {
      throw new Error("Malformed MCP stdout: expected one UTF-8 JSON-RPC message per line");
    }
    check(isObject(msg) && msg.jsonrpc === "2.0" && !Object.hasOwn(msg, "method"), "Unexpected MCP stdout message");
    check(pending && msg.id === pending.id, "Unexpected MCP response id");
    const { method, resolve } = pending;
    const hasResult = Object.hasOwn(msg, "result");
    const hasError = Object.hasOwn(msg, "error");
    check(hasResult !== hasError, `${method}: expected one of result or error`);
    if (hasError) {
      check(isObject(msg.error) && Number.isInteger(msg.error.code) && typeof msg.error.message === "string",
        `${method}: invalid JSON-RPC error`);
      throw new Error(`${method}: MCP error ${msg.error.code}: ${msg.error.message.slice(0, 512)}`);
    }
    check(isObject(msg.result), `${method}: expected a result object`);
    pending = undefined;
    resolve(msg.result);
  }

  child.stdout.on("data", (chunk) => {
    if (failure) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(offset, end);
        bytes += part.length;
        check(bytes <= MAX_FRAME_BYTES, "MCP stdout frame exceeds the size limit");
        if (part.length) chunks.push(part);
        if (newline === -1) break;
        const line = Buffer.concat(chunks, bytes);
        chunks = [];
        bytes = 0;
        response(line);
        offset = end + 1;
      }
    } catch (error) {
      fail(error);
    }
  });
  child.stdout.on("end", () => {
    if (bytes) fail(new Error("Incomplete MCP stdout frame"));
  });

  function send(msg) {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  }

  async function waitForClose() {
    let timeout;
    try {
      return await Promise.race([exited, new Promise((resolve) => {
        timeout = setTimeout(() => resolve(null), SHUTDOWN_MS);
      })]);
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (failure) throw failure;
        check(!pending, "Only one MCP request can be in flight");
        const id = ++nextId;
        pending = { id, method, resolve, reject };
        try { send({ id, method, ...(params === undefined ? {} : { params }) }); } catch (error) { fail(error); }
      });
    },
    initialized() {
      send({ method: "notifications/initialized" });
    },
    async finish() {
      if (failure) throw failure;
      clearTimeout(timer);
      finishing = true;
      child.stdin.end();
      const status = await waitForClose();
      if (failure) throw failure;
      check(status, "MCP server did not exit after stdin was closed");
      if (status.code !== 0 || status.signal) throw exitError(status.code, status.signal);
      release();
    },
    async stop() {
      release();
      if (closed) return;
      finishing = true;
      child.kill("SIGKILL");
      child.stdin.destroy();
      if (!(await waitForClose())) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        throw new Error("Could not confirm MCP server termination");
      }
    },
    diagnostic: () => stderr.toString("utf8").trim(),
  };
}

async function list(client, method, field) {
  const all = [];
  const cursors = new Set();
  let cursor;
  do {
    const page = await client.request(method, cursor === undefined ? undefined : { cursor });
    check(Array.isArray(page[field]), `${method}: missing ${field} array`);
    all.push(...page[field]);
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      check(typeof cursor === "string" && cursor.length > 0 && !cursors.has(cursor), `${method}: invalid pagination cursor`);
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return all;
}

function verifyTools(tools, { tools: config, serverKey, uiName }) {
  const seen = new Set();
  let appOnly = 0;
  for (const tool of tools) {
    const name = tool?.name;
    check(typeof name === "string" && Object.hasOwn(config, name), `tools/list: unexpected tool ${JSON.stringify(name)}`);
    check(!seen.has(name), `tools/list: duplicate tool ${name}`);
    seen.add(name);
    for (const plugin of PLUGIN_NAMES) {
      const fullName = `mcp_${plugin}_${serverKey}_${name}`;
      check(fullName.length <= MAX_TOOL_NAME_LENGTH,
        `tools/list: full MCP tool name ${JSON.stringify(fullName)} is ${fullName.length} characters (limit ${MAX_TOOL_NAME_LENGTH})`);
    }
    check(isObject(tool.inputSchema) && tool.inputSchema.type === "object", `${name}: missing input schema`);
    const ui = tool._meta?.ui;
    const isAppOnly = name.startsWith("team_ui_") && name !== UI_TOOL;
    const visibility = isAppOnly ? "app" : "model";
    check(Array.isArray(ui?.visibility) && ui.visibility.length === 1 && ui.visibility[0] === visibility &&
      ui.resourceUri === (isAppOnly || name === UI_TOOL ? UI_URI : undefined),
      `${name}: expected ${visibility}-only visibility and the matching UI resource binding`);
    if (isAppOnly) {
      check(config[name].eager === false, `${name}: app-only tools cannot be eager`);
      appOnly++;
    }
    const extension = tool._meta?.[UI_EXTENSION];
    if (name === UI_TOOL) {
      const entrypoints = extension?.entrypoints;
      check(Array.isArray(entrypoints) && entrypoints.length === ENTRYPOINTS.length &&
        ENTRYPOINTS.every((type) => entrypoints.some((entry) => entry?.type === type && entry?.title === uiName)),
        `${name}: expected the aux_pane and global entrypoints`);
    } else {
      check(extension === undefined, `${name}: unexpected Antigravity UI extension`);
    }
  }
  const missing = Object.keys(config).filter((name) => !seen.has(name));
  check(!missing.length, `tools/list: missing configured tools: ${missing.join(", ")}`);
  check(appOnly > 0, "tools/list: expected app-only tools");
  return appOnly;
}

async function verifyResources(client, artifact) {
  const resources = await list(client, "resources/list", "resources");
  const expectedMetadata = (value) => value?.uri === UI_URI && value.name === artifact.uiName && value.mimeType === UI_MIME;
  const uris = new Set();
  for (const resource of resources) {
    check(typeof resource?.uri === "string" && /^[a-z][a-z0-9+.-]*:[^\u0000-\u0020\u007f]+$/iu.test(resource.uri) &&
      typeof resource.name === "string" && resource.name.trim() && !uris.has(resource.uri),
      "resources/list: invalid metadata or duplicate resource URI");
    check(resource.mimeType === undefined || (typeof resource.mimeType === "string" && resource.mimeType.trim()),
      "resources/list: invalid optional MIME type");
    uris.add(resource.uri);
  }
  check(resources.some(expectedMetadata), `resources/list: expected the ${UI_URI} MCP App resource`);
  const { contents } = await client.request("resources/read", { uri: UI_URI });
  const resource = contents?.[0];
  check(Array.isArray(contents) && contents.length === 1 && expectedMetadata(resource) &&
    typeof resource.text === "string" && !Object.hasOwn(resource, "blob") &&
    isObject(resource._meta?.ui?.csp) && Object.keys(resource._meta.ui.csp).length === 0,
    `resources/read: invalid text, metadata or CSP for ${UI_URI}`);
  const html = DECODER.decode(await readFile(artifact.htmlPath));
  check(/^\s*<!doctype\s+html>\s*<html[\s>]/iu.test(html) && /<\/html>\s*$/iu.test(html) &&
    !/<!-- INLINE_(?:STYLES|SCRIPT) -->/u.test(html), `${HTML}: expected built HTML`);
  check(resource.text === html, `resources/read: HTML does not match ${HTML}`);
  return { count: resources.length, bytes: Buffer.byteLength(html) };
}

async function main() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  check(major > 22 || (major === 22 && minor >= 19), "MCP verification requires Node.js >= 22.19.0");
  check(process.argv.length === 3, "Usage: node scripts/verify-mcp.mjs <absolute plugin root>");
  const artifact = await loadArtifact(process.argv[2]);
  const isolation = await isolatedDirectories(artifact.root);
  await verifyArtifactTree(artifact.root);
  const client = connect(startServer(artifact, isolation));
  try {
    const hello = await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { extensions: { [UI_EXTENSION]: { entrypoints: ENTRYPOINTS } } },
      clientInfo: { name: "agent-team-release-verifier", version: "1.0.0" },
    });
    check(hello.protocolVersion === PROTOCOL_VERSION, "initialize: unexpected MCP protocol version");
    check(hello.serverInfo?.name === SERVER_NAME && hello.serverInfo.version === artifact.version,
      `initialize: expected ${SERVER_NAME} version ${artifact.version}`);
    check(isObject(hello.capabilities?.tools) && isObject(hello.capabilities?.resources),
      "initialize: expected tools and resources capabilities");
    client.initialized();
    const tools = await list(client, "tools/list", "tools");
    const appOnly = verifyTools(tools, artifact);
    const resources = await verifyResources(client, artifact);
    await client.finish();
    console.log(`MCP verified: ${SERVER_NAME} ${artifact.version}; ${tools.length} tools (${appOnly} app-only); ` +
      `${ENTRYPOINTS.join(" and ")} entrypoints; ${resources.count} resources; ${resources.bytes} HTML bytes`);
  } catch (error) {
    try {
      await client.stop();
    } catch (stopError) {
      console.error(`MCP cleanup failed: ${stopError.message}`);
    }
    const diagnostic = client.diagnostic();
    if (diagnostic) console.error(`MCP server stderr (first ${MAX_STDERR_BYTES} bytes):\n${diagnostic}`);
    throw error;
  }
}

main().catch((error) => {
  console.error(`MCP verification failed: ${error.message}`);
  process.exitCode = 1;
});

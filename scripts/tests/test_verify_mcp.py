import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
VERIFIER = ROOT / "scripts" / "verify-mcp.mjs"
NODE = shutil.which("node")
VERSION = "8.12.3"
HTML = "<!doctype html><html><body>Fixture 中文</body></html>"
ENTRY = "${PLUGIN_ROOT}/dist/mcp-server/index.js"

# The fixture accepts only the release handshake; never add a tools/call handler.
SERVER = r"""
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const options = require("./case.json");
assert.equal(process.argv.length, 2);
assert.equal(process.env.AGENT_TEAM_WORKSPACE_ROOT, undefined);
assert.equal(process.env.AGENT_TEAM_STATE_DIR, ".agent-team");
assert.equal(process.env.AGENT_TEAM_MAX_TASKS, "12");
assert.equal(process.env.FIXTURE_CREDENTIAL, undefined);
assert.equal(process.env.NODE_OPTIONS, undefined);
assert.equal(process.env.NODE_PATH, undefined);
assert.equal(process.env.HOME, process.env.USERPROFILE);
assert.equal(os.homedir(), process.env.HOME);
assert.notEqual(os.homedir(), process.cwd());
assert.deepEqual(fs.readdirSync(os.homedir()), []);
assert.deepEqual(fs.readdirSync(process.cwd()), []);
assert.equal(os.tmpdir(), process.cwd());
assert.throws(() => fs.writeFileSync(path.join(os.homedir(), "output"), "unexpected"), { code: "ERR_ACCESS_DENIED" });
assert.throws(() => fs.writeFileSync(path.join(process.cwd(), "output"), "unexpected"), { code: "ERR_ACCESS_DENIED" });
assert.throws(() => fs.writeFileSync(path.join(__dirname, "output"), "unexpected"), { code: "ERR_ACCESS_DENIED" });
assert.throws(() => fs.readFileSync(options.outside), { code: "ERR_ACCESS_DENIED" });
assert.ok(process.execArgv.includes("--no-global-search-paths"));

const ui = { uri: "ui://task-board", name: "Agent Team", mimeType: "text/html;profile=mcp-app" };
const tool = (name, visibility, extra = {}) => ({
  name, inputSchema: {type: "object"}, _meta: {
    ui: {visibility, ...(name.startsWith("team_ui_") ? {resourceUri: ui.uri} : {})}, ...extra,
  },
});
const tools = [
  tool("team_task_sample", ["model"]),
  tool("team_ui_open", ["model"], { "com.google.antigravity/ui": { entrypoints:
    [{type: "global", title: ui.name}, {type: "aux_pane", title: ui.name}],
  } }),
  tool("team_ui_sample", options.exposeAppTool ? ["app", "model"] : ["app"]),
];
if (options.missingEntrypoint) tools[1]._meta["com.google.antigravity/ui"].entrypoints.pop();
if (options.extraTool) tools.push(tool("team_task_extra", ["model"]));
if (options.additionalTool) tools.push(tool(options.additionalTool.name, [options.additionalTool.visibility]));
if (options.duplicateTool) tools.push(tools[0]);
const stream = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
if (options.hangOnClose) setInterval(() => {}, 1000);
const expected = ["initialize", "notifications/initialized", "tools/list",
  ...(options.paginated ? ["tools/list"] : []), "resources/list", "resources/read"];
stream.on("line", (line) => {
  const request = JSON.parse(line);
  assert.equal(request.jsonrpc, "2.0");
  assert.equal(request.method, expected.shift());
  const {id, method, params} = request;
  const reply = (result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0", id, result}) + "\n");
  switch (method) {
    case "initialize":
      if (options.invalidFrame) return process.stdout.write("not JSON\n");
      if (options.wrongId) return process.stdout.write(JSON.stringify({jsonrpc:"2.0", id: id+1, result: {}}) + "\n");
      if (options.noReply) return;
      assert.equal(params.protocolVersion, "2025-11-25");
      assert.ok(params.capabilities.extensions["com.google.antigravity/ui"]);
      return reply({protocolVersion: params.protocolVersion, capabilities: {tools:{}, resources:{}},
        serverInfo: {name: "agent-team-task-board", version: options.serverVersion ?? process.env.AGENT_TEAM_PLUGIN_VERSION}});
    case "notifications/initialized":
      assert.equal(id, undefined);
      return;
    case "tools/list":
      if (options.paginated && !params) return reply({tools: tools.slice(0, 1), nextCursor: "next"});
      if (options.paginated) {
        assert.equal(params.cursor, "next");
        return reply({tools: tools.slice(1), ...(options.repeatedCursor ? {nextCursor:"next"} : {})});
      }
      return reply({tools});
    case "resources/list":
      return reply({resources: options.resources ?? [{...ui, mimeType: options.mimeType ?? ui.mimeType}]});
    case "resources/read":
      assert.equal(params.uri, ui.uri);
      if (options.readError) return process.stdout.write(JSON.stringify({jsonrpc:"2.0", id, error:{code:-32603,message:"Fixture read error"}}) + "\n");
      return reply({contents: [{...ui, text: options.otherHtml ?? fs.readFileSync(path.join(__dirname, "../ui/task-board.html"), "utf8"),
        _meta: {ui: {csp: {}}}}]});
  }
});
stream.on("close", () => {
  assert.deepEqual(expected, []);
  if (options.badExit) process.exitCode = 7;
});
"""


class VerifyMcpTest(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(NODE, "node is required for MCP packaging tests")
        scratch = ROOT / ".tmp"
        scratch.mkdir(exist_ok=True)
        self.case = Path(tempfile.mkdtemp(prefix="mcp-test-", dir=scratch))
        self.plugin = self.case / "packaged plugïn"
        self.entry = self.plugin / "dist" / "mcp-server" / "index.js"
        self.html = self.plugin / "dist" / "ui" / "task-board.html"
        self.entry.parent.mkdir(parents=True)
        self.html.parent.mkdir(parents=True)
        self.entry.write_text(SERVER, encoding="utf-8")
        self.html.write_text(HTML, encoding="utf-8")
        outside = self.case / "outside.txt"
        outside.write_text("synthetic external file", encoding="utf-8")
        self.options = {"outside": str(outside)}
        self.preload = self.case / "preload fixture.cjs"
        self.preload.write_text(
            f"if (process.argv[1] !== {json.dumps(str(VERIFIER))}) throw Error('Inherited synthetic preload');",
            encoding="utf-8",
        )
        self.config = {
            "command": "node", "args": [ENTRY],
            "env": {"AGENT_TEAM_PLUGIN_VERSION": VERSION, "AGENT_TEAM_STATE_DIR": ".agent-team", "AGENT_TEAM_MAX_TASKS": "12"},
            "tools": {
                "team_task_sample": {"eager": True},
                "team_ui_open": {"eager": False},
                "team_ui_sample": {"eager": False},
            },
        }
        self.manifest = {"name": "agent-team", "version": VERSION, "displayName": "Agent Team"}
        self.write_json(self.plugin / "package.json", {"version": VERSION, "type": "commonjs"})

    @staticmethod
    def write_json(path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    def fixture_env(self):
        env = {
            key: os.environ[key] for key in ("SystemRoot", "WINDIR") if key in os.environ
        }
        env.update({
            "HOME": str(self.case), "USERPROFILE": str(self.case),
            "TEMP": str(self.case), "TMP": str(self.case), "TMPDIR": str(self.case),
        })
        return env

    def verify(self, *, relative_arg=False):
        self.write_json(self.plugin / "plugin.json", self.manifest)
        self.write_json(self.plugin / "mcp_config.json", {"mcpServers": {"task-board": self.config}})
        self.write_json(self.entry.with_name("case.json"), self.options)
        env = self.fixture_env()
        env.update({
            "NODE_PATH": str(self.case / "node_modules"),
            "NODE_OPTIONS": f'--require "{self.preload.as_posix()}"',
            "AGENT_TEAM_WORKSPACE_ROOT": str(self.case),
            "FIXTURE_CREDENTIAL": "fake-key-only",
        })
        arg = self.plugin.name if relative_arg else str(self.plugin)
        return subprocess.run([NODE, str(VERIFIER), arg], cwd=self.case, env=env,
                              capture_output=True, encoding="utf-8", errors="replace", timeout=30)

    def assert_failure(self, expected):
        result = self.verify()
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(expected, result.stderr)
        self.assertNotIn("MCP verified", result.stdout)

    def test_handshake_uses_artifact_and_scrubs_ambient_environment(self):
        self.options["paginated"] = True
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(f"agent-team-task-board {VERSION}; 3 tools (1 app-only)", result.stdout)
        self.assertIn(f"aux_pane and global entrypoints; 1 resources; {len(HTML.encode())} HTML bytes", result.stdout)

    def test_rejects_relative_root(self):
        result = self.verify(relative_arg=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("absolute plugin root", result.stderr)

    def test_rejects_non_stdio_entry_and_extra_arguments(self):
        for args in ([ENTRY, "--board"], ["outside.js"]):
            with self.subTest(args=args):
                self.config["args"] = args
                self.assert_failure("expected Node stdio entry")
        self.config["args"] = [ENTRY]
        self.config.update(type="streamable-http", url="https://example.invalid/")
        self.assert_failure("expected Node stdio entry")

    def test_rejects_unapproved_config_environment(self):
        self.config["env"]["NODE_OPTIONS"] = "--require=fixture-preload"
        self.assert_failure("unexpected stdio environment")

    def test_rejects_mismatched_packaged_and_running_versions(self):
        self.config["env"]["AGENT_TEAM_PLUGIN_VERSION"] = "8.12.4"
        self.assert_failure("versions must agree")
        self.config["env"]["AGENT_TEAM_PLUGIN_VERSION"] = VERSION
        self.options["serverVersion"] = "8.12.4"
        self.assert_failure("initialize: expected agent-team-task-board version")

    def test_rejects_unsafe_tool_metadata_and_inexact_tool_set(self):
        for option, message in (
            ("exposeAppTool", "expected app-only visibility"),
            ("missingEntrypoint", "expected the aux_pane and global entrypoints"),
            ("extraTool", "unexpected tool"),
            ("duplicateTool", "duplicate tool"),
        ):
            with self.subTest(option=option):
                self.options[option] = True
                self.assert_failure(message)
                self.options[option] = False
        self.config["tools"]["team_ui_sample"]["eager"] = True
        self.assert_failure("app-only tools cannot be eager")
        self.config["tools"]["team_ui_sample"]["eager"] = False
        self.config["tools"]["team_task_absent"] = {"eager": False}
        self.assert_failure("missing configured tools: team_task_absent")

    def test_checks_scoped_full_name_boundary_for_model_and_app_tools(self):
        self.options["paginated"] = True
        prefix = "mcp_rein1t--agent-team_task-board_"
        for stem, visibility, app_only in (("team_task_", "model", 1), ("team_ui_", "app", 2)):
            for length in (64, 65):
                with self.subTest(visibility=visibility, length=length):
                    name = stem.ljust(length - len(prefix), "x")
                    self.config["tools"][name] = {"eager": False}
                    self.options["additionalTool"] = {"name": name, "visibility": visibility}
                    try:
                        if length == 64:
                            result = self.verify()
                            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                            self.assertIn(f"4 tools ({app_only} app-only)", result.stdout)
                        else:
                            self.assert_failure(f'tools/list: full MCP tool name "{prefix}{name}" is 65 characters (limit 64)')
                    finally:
                        del self.config["tools"][name]

    def test_checks_short_projection_even_for_a_scoped_manifest(self):
        self.manifest["name"] = "rein1t--agent-team"
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        prefix = "mcp_agent-team_task-board_"
        name = "team_task_".ljust(65 - len(prefix), "x")
        self.config["tools"][name] = {"eager": False}
        self.assert_failure(f"tools/list: missing configured tools: {name}")
        self.options["additionalTool"] = {"name": name, "visibility": "model"}
        self.assert_failure(f'tools/list: full MCP tool name "{prefix}{name}" is 65 characters (limit 64)')

    def test_rejects_missing_manifest_name(self):
        del self.manifest["name"]
        self.assert_failure("plugin.json: missing name")

    def test_rejects_unrecognized_manifest_names(self):
        for name in ("domush--agent-team", "rein1t--rein1t--agent-team", "Rein1t--agent-team", "agent-team ", "", None):
            with self.subTest(name=name):
                self.manifest["name"] = name
                self.assert_failure(f"plugin.json: unexpected name {json.dumps(name)}")

    def test_rejects_bad_resource_and_unreadable_html(self):
        for option, value, message in (
            ("mimeType", "text/plain", "resources/list: expected the ui://task-board MCP App resource"),
            ("readError", True, "resources/read: MCP error -32603"),
            ("otherHtml", "<!doctype html><html>Different</html>", "HTML does not match"),
        ):
            with self.subTest(option=option):
                self.options[option] = value
                self.assert_failure(message)
                del self.options[option]

    def test_resource_count_is_dynamic_but_requires_unique_uris_and_the_ui(self):
        ui = {"uri": "ui://task-board", "name": "Agent Team", "mimeType": "text/html;profile=mcp-app"}
        extra = {"uri": "fixture+2://release/notes", "name": "Synthetic notes", "mimeType": "text/plain"}
        self.options["resources"] = [extra, ui]
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("2 resources", result.stdout)
        self.options["resources"] = [ui, extra, extra]
        self.assert_failure("duplicate resource URI")
        self.options["resources"] = [extra]
        self.assert_failure("expected the ui://task-board MCP App resource")
        self.options["resources"] = [ui, {**extra, "mimeType": []}]
        self.assert_failure("invalid optional MIME type")

    def test_rejects_wrong_framing_and_pagination(self):
        for option, message in (("invalidFrame", "Malformed MCP stdout"), ("wrongId", "Unexpected MCP response id")):
            with self.subTest(option=option):
                self.options[option] = True
                self.assert_failure(message)
                self.options[option] = False
        self.options.update(paginated=True, repeatedCursor=True)
        self.assert_failure("invalid pagination cursor")

    def test_ancestral_node_modules_cannot_fix_a_missing_dependency(self):
        package_name = "mcp-verifier-isolation-fixture"
        package = self.case / "node_modules" / package_name
        package.mkdir(parents=True)
        (package / "index.js").write_text("module.exports = 1;", encoding="utf-8")
        # Prove the dependency is reachable from this plugin directory without the verifier.
        baseline = subprocess.run([NODE, "-p", f"require({json.dumps(package_name)})"], cwd=self.entry.parent,
                                  env=self.fixture_env(), capture_output=True, timeout=5)
        self.assertEqual(baseline.returncode, 0, baseline.stderr)
        self.assertEqual(baseline.stdout.strip(), b"1")
        for expression in (f"require({json.dumps(package_name)})", f"import({json.dumps(package_name)})"):
            with self.subTest(expression=expression):
                self.entry.write_text(expression + ";\n" + SERVER, encoding="utf-8")
                self.assert_failure(package_name)

    def test_rejects_an_in_package_hardlink_and_dependencies(self):
        os.link(self.options["outside"], self.plugin / "linked-file.txt")
        self.assert_failure("Unexpected link, dependency directory or special file in package")
        self.plugin = self.plugin.with_name("separate bundle")
        # Use a new directory rather than removing the previous case.
        shutil.copytree(self.entry.parents[2], self.plugin)
        self.entry = self.plugin / "dist" / "mcp-server" / "index.js"
        (self.plugin / "node_modules").mkdir()
        self.assert_failure("dependency directory or special file in package: node_modules")

    def test_clean_exit_is_required_and_stalls_are_bounded(self):
        self.options["badExit"] = True
        self.assert_failure("MCP server exited with code 7")
        self.options.update(badExit=False, hangOnClose=True)
        self.assert_failure("did not exit after stdin was closed")
        self.options.update(hangOnClose=False, noReply=True)
        self.assert_failure("handshake timed out during initialize")

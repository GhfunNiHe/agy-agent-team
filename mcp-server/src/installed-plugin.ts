import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AGENT_TEAM_PLUGIN_NAMES, type AgentTeamPluginName } from "./ui/contract.js";

const MAX_MANIFEST_BYTES = 256 * 1024;
const READ_FLAGS = constants.O_RDONLY
  | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

/** Reads exactly one manifest adjacent to the trusted bundle/source layout. */
function readInstalledPluginName(): AgentTeamPluginName | null {
  try {
    if (typeof __dirname !== "string" || !isAbsolute(__dirname)) return null;
    // The source module lives in mcp-server/src; the three CJS entrypoint
    // directories are dist/{mcp-server,sidecar,hooks}. Never search ancestors.
    const moduleDir = realpathSync.native(__dirname);
    if (relative(moduleDir, dirname(realpathSync.native(__filename))) !== "") return null;
    const parent = basename(dirname(moduleDir));
    const leaf = basename(moduleDir);
    if (!(parent === "mcp-server" && leaf === "src") &&
        !(parent === "dist" && (leaf === "mcp-server" || leaf === "sidecar" || leaf === "hooks"))) return null;

    const manifest = join(resolve(moduleDir, "../.."), "plugin.json");
    const before = lstatSync(manifest);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_MANIFEST_BYTES) return null;
    const fd = openSync(manifest, READ_FLAGS);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev
          || opened.ino !== before.ino || opened.size !== before.size) return null;
      const bytes = Buffer.alloc(opened.size);
      for (let offset = 0; offset < bytes.length;) {
        const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (length === 0) return null;
        offset += length;
      }
      const after = fstatSync(fd);
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.nlink !== 1) return null;
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, "name")) return null;
      return AGENT_TEAM_PLUGIN_NAMES.find((name) => name === (parsed as { name: unknown }).name) ?? null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** One identity per running bundle; nothing in cwd, env or the payload selects it. */
export const installedPluginName = readInstalledPluginName();

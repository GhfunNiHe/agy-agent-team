import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { TeamError } from "./types.js";

export type ConfigScope = "global" | "workspace";
export type JsonObject = Record<string, unknown>;
const MAX_BYTES = 1024 * 1024;
const FILE_FLAGS = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export class ConfigFiles {
  private readonly root: string;
  private readonly segments: readonly string[];

  constructor(scope: ConfigScope, workspaceRoot?: string, home = homedir()) {
    if (scope === "workspace" && workspaceRoot === undefined) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "A workspace is required for project settings.");
    }
    this.root = realpathSync.native(scope === "global" ? home : workspaceRoot!);
    this.segments = scope === "global" ? [".gemini", "config", "agent-team"] : [".agent-team"];
  }

  private location(name: string): string {
    if (!/^[a-z][a-z0-9.-]*\.json$/u.test(name)) throw new Error("Invalid configuration filename.");
    let current = this.root;
    for (const [index, segment] of this.segments.entries()) {
      current = join(current, segment);
      try {
        if (!lstatSync(current).isDirectory()) throw new Error("Invalid configuration directory.");
      } catch (error) {
        if (!missing(error)) throw error;
        return join(current, ...this.segments.slice(index + 1), name);
      }
    }
    return join(current, name);
  }

  read(name: string): JsonObject | null {
    try {
      const target = this.location(name);
      // Only absence at the initial lookup is a missing config. An ENOENT
      // while opening/reading a file already observed here is a read failure.
      const before = lstatSync(target, { throwIfNoEntry: false });
      if (before === undefined) return null;
      if (!before.isFile() || before.nlink !== 1 || before.size > MAX_BYTES) throw new Error("Invalid configuration file.");
      const fd = openSync(target, FILE_FLAGS);
      let text: string;
      try {
        const current = fstatSync(fd);
        if (!current.isFile() || current.nlink !== 1 || current.size !== before.size
          || current.dev !== before.dev || current.ino !== before.ino) throw new Error("Configuration changed while opening.");
        const buffer = Buffer.alloc(current.size);
        let offset = 0;
        while (offset < buffer.length) {
          const bytes = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (bytes === 0) throw new Error("Configuration changed while reading.");
          offset += bytes;
        }
        const after = fstatSync(fd);
        if (after.size !== current.size || after.mtimeMs !== current.mtimeMs) throw new Error("Configuration changed while reading.");
        text = buffer.toString("utf8");
      } finally {
        closeSync(fd);
      }
      const value: unknown = JSON.parse(text.trimStart());
      if (!isJsonObject(value)) throw new Error("Configuration must be a JSON object.");
      return value;
    } catch {
      throw new TeamError("TEAM_INVALID_ARGUMENT", `Unable to read ${name} safely.`);
    }
  }

  async update(
    name: string,
    change: (value: JsonObject) => JsonObject,
    options: { replace?: boolean } = {},
  ): Promise<void> {
    let release: (() => Promise<void>) | undefined;
    let temporary: string | undefined;
    try {
      const target = this.location(name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      this.location(name);
      const lock = await lstat(`${target}.lock`).catch((error: unknown) => {
        if (!missing(error)) throw error;
        return null;
      });
      if (lock !== null && !lock.isDirectory()) throw new Error("Invalid configuration lock.");
      release = await lockfile.lock(target, {
        realpath: false, stale: 10_000, retries: { retries: 10, minTimeout: 20, maxTimeout: 200 },
      });
      if (options.replace === true) {
        // Reset skips parsing corrupt bytes but still requires a private regular file.
        const existing = lstatSync(this.location(name), { throwIfNoEntry: false });
        if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("Invalid configuration file.");
      }
      const value = change(options.replace === true ? {} : (this.read(name) ?? {}));
      const body = `${JSON.stringify(value, null, 2)}\n`;
      if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("Configuration is too large.");
      const candidate = `${target}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
      const file = await open(candidate, "wx", 0o600);
      temporary = candidate;
      try {
        await file.writeFile(body);
        await file.sync();
      } finally {
        await file.close();
      }
      this.location(name);
      await rename(candidate, target);
      temporary = undefined;
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw new TeamError("TEAM_INVALID_ARGUMENT", `Unable to save ${name} safely.`);
    } finally {
      if (temporary !== undefined) await unlink(temporary).catch(() => undefined);
      if (release !== undefined) await release().catch(() => undefined);
    }
  }
}

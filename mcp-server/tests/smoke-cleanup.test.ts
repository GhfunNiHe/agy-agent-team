import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The standalone smoke helper has no TypeScript declarations.
import { finishFixture, removeScratchDir } from "../../scripts/smoke-cleanup.mjs";

type EntryType = { isDirectory: () => boolean; isSymbolicLink: () => boolean };

const io = vi.hoisted(() => ({
  rm: vi.fn<(path: string, options: { recursive: boolean; force: boolean; maxRetries?: number; retryDelay?: number }) => Promise<void>>(),
  lstat: vi.fn<(path: string) => Promise<EntryType>>(),
  readdir: vi.fn<(path: string) => Promise<({ name: string } & EntryType)[]>>(),
  delay: vi.fn<(ms: number) => Promise<void>>(),
}));
// No partial mocks or real FS fallback: only in-memory entries below the mock scratch root.
vi.mock("node:fs/promises", () => ({ rm: io.rm, lstat: io.lstat, readdir: io.readdir }));
vi.mock("node:timers/promises", () => ({ setTimeout: io.delay }));

const scratch = join(tmpdir(), `agy-team-settings-smoke-obs13-${randomUUID()}`);
const localLow = join("home", "AppData", "LocalLow", "ime", "synthetic.log");
const profile = join("edge", "Default", "fixture.lock");
const workspace = join("project-a", "board.json");

function mockScratch(entries: string[], held: string, code: string, releaseAt = Infinity) {
  const remaining = new Set(entries);
  const links = new Set<string>();
  const unreadable = new Map<string, Error>();
  const busy = Object.assign(new Error("synthetic sharing violation"), { code });
  let exists = true;
  let elapsed = 0;

  function inScratch(path: string) {
    const rel = relative(scratch, path);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Mock refused an operation outside its scratch root: ${path}`);
    }
    return rel;
  }

  io.rm.mockImplementation(async (path) => {
    const rel = inScratch(path);
    const matches = [...remaining].filter(file => !rel || file === rel || file.startsWith(`${rel}${sep}`));
    if (elapsed < releaseAt && matches.includes(held)) throw busy;
    for (const file of matches) remaining.delete(file);
    if (!rel) exists = false;
  });
  io.lstat.mockImplementation(async (path) => {
    const rel = inScratch(path);
    if (!exists || (rel && ![...remaining].some(file => file.startsWith(`${rel}${sep}`)))) {
      throw Object.assign(new Error("mock path missing"), { code: "ENOENT" });
    }
    const link = links.has(rel);
    return { isDirectory: () => !link, isSymbolicLink: () => link };
  });
  io.readdir.mockImplementation(async (path) => {
    const rel = inScratch(path);
    const denied = unreadable.get(rel);
    if (denied) throw denied;
    const prefix = rel ? `${rel}${sep}` : "";
    const children = new Map<string, boolean>();
    for (const file of remaining) {
      if (!file.startsWith(prefix)) continue;
      const child = file.slice(prefix.length);
      const slash = child.indexOf(sep);
      children.set(slash === -1 ? child : child.slice(0, slash), slash !== -1);
    }
    if (!exists || (rel && !children.size)) throw Object.assign(new Error("mock directory missing"), { code: "ENOENT" });
    return [...children].map(([name, isDirectory]) => ({ name, isDirectory: () => isDirectory,
      isFile: () => !isDirectory, isSymbolicLink: () => false }));
  });
  io.delay.mockImplementation(async ms => { elapsed += ms; });
  return { remaining, busy, links, unreadable };
}

function expectResidualReport(warnings: unknown[][], path: string, owner: RegExp, reason: string) {
  const lines = warnings.flatMap(args => args.join(" ").split(/\r?\n/));
  expect(lines.some(line => line.includes(scratch) && !line.includes(path)), "reports the private scratch root separately").toBe(true);
  const entry = lines.find(line => line.includes(path));
  expect(entry, "reports the exact absolute residual path").toBeDefined();
  const details = entry?.replace(path, "");
  expect(details).toMatch(owner);
  expect(details).toContain(reason);
}

describe("Windows smoke cleanup residual reporting", () => {
  beforeEach(() => {
    io.rm.mockReset();
    io.lstat.mockReset();
    io.readdir.mockReset();
    io.delay.mockReset();
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("recovers a short Windows lock with the existing backoff, leaving no residual warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { remaining } = mockScratch([workspace], workspace, "EBUSY", 300);
    const project = join(scratch, "project-a");

    await removeScratchDir(scratch);

    expect(io.delay.mock.calls.flat()).toEqual([100, 200]);
    expect(io.rm.mock.calls.map(([path]) => path)).toEqual([scratch, project, project, project, scratch]);
    expect(remaining.size).toBe(0);
    expect(io.lstat).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports persistent LocalLow residue without converting the existing exception into a failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { remaining } = mockScratch([workspace, localLow], localLow, "EPERM");

    await removeScratchDir(scratch);

    expect(io.delay.mock.calls.flat()).toEqual([120, 240]);
    expect(io.rm.mock.calls.map(([path]) => path)).toEqual([scratch, join(scratch, "project-a"), scratch, scratch, scratch]);
    expect([...remaining]).toEqual([localLow]);
    expectResidualReport(warn.mock.calls, join(scratch, localLow), /\bsystem\b|系统/i, "EPERM");
  });

  it("reports unexpected fixture residue without swallowing a cleanup or exercise failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { busy, remaining } = mockScratch([profile], profile, "EBUSY");
    const primary = new Error("synthetic exercise failure");
    const last = vi.fn();
    const edge = join(scratch, "edge");

    const failure: unknown = await finishFixture(primary, [
      ["scratch", () => removeScratchDir(scratch)],
      ["later step", last],
    ]).catch((error: unknown) => error);

    expect(last).toHaveBeenCalledOnce();
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error("expected exercise and cleanup failures");
    expect(failure.cause).toBe(primary);
    expect(failure.errors).toEqual([primary, expect.objectContaining({ cause: busy })]);
    expect(io.delay.mock.calls.flat()).toEqual([100, 200, 300]);
    expect(io.rm.mock.calls.map(([path]) => path)).toEqual([scratch, edge, edge, edge, edge]);
    expect([...remaining]).toEqual([profile]);
    expectResidualReport(warn.mock.calls, join(scratch, profile), /\bfixture\b|夹具/i, "EBUSY");
  });

  it("reports a linked scratch root without reading through it or relaxing strict removal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { busy, links } = mockScratch([profile], profile, "EBUSY");
    links.add("");

    await expect(removeScratchDir(scratch, { strict: true })).rejects.toBe(busy);

    expect(io.rm.mock.calls).toEqual([[scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }]]);
    expect(io.lstat.mock.calls).toEqual([[scratch]]);
    expect(io.readdir).not.toHaveBeenCalled();
    expect(io.delay).not.toHaveBeenCalled();
    const report = String(warn.mock.calls[0]?.[0]);
    expect(report).toContain(scratch);
    expect(report).toContain("EBUSY");
    expect(report).toContain("link not followed");
  });

  it("does not descend into a child that lstat finds to be a link, even after a directory entry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { busy, links } = mockScratch([profile, localLow], localLow, "EPERM");
    links.add("edge"); // The parent listing still presents edge as a directory.
    const edge = join(scratch, "edge");

    await expect(removeScratchDir(scratch, { strict: true })).rejects.toBe(busy);

    expect(io.lstat).toHaveBeenCalledWith(edge);
    expect(io.readdir).not.toHaveBeenCalledWith(edge, { withFileTypes: true });
    const report = String(warn.mock.calls[0]?.[0]);
    expect(report).toContain(`${edge} — fixture-owned scratch; rm: EPERM; link not followed`);
    expect(report).not.toContain(join(scratch, profile));
    expectResidualReport(warn.mock.calls, join(scratch, localLow), /system/i, "EPERM");
  });

  it("reports unreadable residue while preserving the original removal failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { busy, unreadable } = mockScratch([localLow], localLow, "EPERM");
    const ime = join("home", "AppData", "LocalLow", "ime");
    unreadable.set(ime, Object.assign(new Error("synthetic access denied"), { code: "EACCES" }));

    await expect(removeScratchDir(scratch)).rejects.toBe(busy);

    const report = String(warn.mock.calls[0]?.[0]);
    expect(report).toContain(`root: ${scratch}; rm: EPERM`);
    expect(report).toContain(`${join(scratch, ime)} — system-associated LocalLow area; unreadable (readdir: EACCES)`);
    expect(report).not.toContain("tolerated");
  });
});

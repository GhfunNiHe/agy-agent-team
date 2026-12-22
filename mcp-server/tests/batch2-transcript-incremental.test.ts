import { appendFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, open, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_TRANSCRIPT_HISTORY, TranscriptStore } from "../src/external/transcripts";

const identity = (text: string): string => text;
const stamp = "2025-02-01T00:00:00.000Z";
const roots: string[] = [];
const line = (index: number | undefined, text: string): string =>
  JSON.stringify({ index, role: "user", at: stamp, blocks: [{ kind: "text", text }] }) + "\n";
const user = (content: string): unknown => ({ role: "user", content, timestamp: stamp });

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(body: string | Buffer, redact = identity) {
  const root = await mkdtemp(path.join(tmpdir(), "transcript-batch2-"));
  roots.push(root);
  const fresh = (redactor = redact): TranscriptStore => new TranscriptStore(root, "batch2", "ext:fixture", redactor);
  const warm = fresh();
  await mkdir(warm.directory, { recursive: true });
  await writeFile(warm.filePath, body, { mode: 0o600 });
  return { warm, fresh, file: warm.filePath };
}

async function pages(store: TranscriptStore) {
  return [await store.read(-1, 100), await store.read(27, 14), await store.readTail(20), await store.readBefore(49, 13)];
}

async function overwrite(file: string, offset: number, text: string): Promise<void> {
  const bytes = Buffer.from(text);
  const handle = await open(file, "r+");
  try {
    expect((await handle.write(bytes, 0, bytes.length, offset)).bytesWritten).toBe(bytes.length);
  } finally {
    await handle.close();
  }
}

function dynamicRedaction() {
  const terms = new Set<string>();
  return {
    addSecret: (text: string): void => { terms.add(text); },
    redact: (text: string): string => {
      for (const term of terms) text = text.replaceAll(term, "[redacted]");
      return text;
    },
  };
}

function median(sample: number[]): string {
  const ordered = [...sample].sort((a, b) => a - b);
  return (ordered[Math.floor(ordered.length / 2)] ?? 0).toFixed(2);
}

// Multiple blocks make the previous per-block object reconstruction visible in
// the real append path, while keeping the history below both retention limits.
function benchBody(): string {
  return Array.from({ length: 1550 }, (_, index) => JSON.stringify({
    index, role: "assistant", at: stamp,
    blocks: Array.from({ length: 16 }, (_, block) => ({
      kind: "tool_result", text: `sample ${index}/${block} ${"x".repeat(50)}`, tool: "fixture", id: `call-${block}`,
    })),
  }) + "\n").join("");
}

describe("TranscriptStore incremental prefix and lightweight append", () => {
  it("matches all cold page fields across sustained appends and only redacts the requested entries", async () => {
    const seed = Array.from({ length: 50 }, (_, i) => line(i, `历史 ${i}`)).join("");
    const seen: string[] = [];
    const { warm, fresh, file } = await fixture(seed, (text) => { seen.push(text); return text; });
    const writer = fresh(identity);
    expect(await warm.nextIndex()).toBe(50);
    expect(seen).toEqual([]);
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const latest = 49 + cycle * 3;
      await appendFile(file, line(latest, "duplicate") + line(2, "out of order")
        + line(Number.MAX_SAFE_INTEGER - 1, "unusable index") + "not JSON\n"
        + line(latest + 1, "超".repeat(44_000))
        + line(undefined, `fallback ${cycle}`) + line(latest + 2, `external ${cycle}`));
      writer.append([user(`store append ${cycle}`)]);
      await writer.flush();
      seen.length = 0;
      const coldStore = fresh(identity);
      const actual = await pages(warm);
      expect(actual).toStrictEqual(await pages(coldStore));
      expect(seen).toEqual(actual.flatMap((page) => page.entries.flatMap((entry) => [entry.blocks[0]?.text, entry.role])));
      seen.length = 0;
      expect(await fresh().readTail(1)).toStrictEqual(await coldStore.readTail(1));
      expect(seen).toEqual([`store append ${cycle}`, "user"]);
      expect(actual[2]?.latest_index).toBe(latest + 3);
    }
  });

  it("ignores an incomplete UTF-8 tail, then reads completion or truncation repair correctly", async () => {
    const { warm, fresh, file } = await fixture(line(0, "first"));
    await warm.read();
    const next = Buffer.from(line(1, "中"));
    const split = next.indexOf(Buffer.from("中")) + 1;
    await appendFile(file, next.subarray(0, split));
    expect((await warm.read()).entries.map((item) => item.index)).toEqual([0]);
    await appendFile(file, next.subarray(split));
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
    expect((await warm.readTail(1)).entries[0]?.blocks[0]?.text).toBe("中");

    await appendFile(file, Buffer.concat([Buffer.from('{"role":"user","blocks":["'), Buffer.alloc(512, 0xe4)]));
    const before = await stat(file, { bigint: true });
    expect((await warm.readTail()).latest_index).toBe(1);
    warm.append([user("repaired")]);
    await warm.flush();
    const after = await stat(file, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBeLessThan(before.size);
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
    expect((await warm.read()).entries.map((item) => item.blocks[0]?.text)).toEqual(["first", "中", "repaired"]);
  });

  it("retries cold if a writer advances the file while the reader builds its snapshot", async () => {
    const seed = line(0, "base");
    const { warm, fresh, file } = await fixture(seed);
    await warm.read();
    await appendFile(file, line(1, "first growth"));

    // Advance the file immediately after the tail bytes are read, before the
    // second fstat. Redaction now runs only after the snapshot is validated.
    type PositionalRead = (buffer: Buffer, offset: number, length: number, position: number) =>
      Promise<{ bytesRead: number; buffer: Buffer }>;
    const probe = await open(file, "r");
    const prototype: { read: PositionalRead } = Object.getPrototypeOf(probe);
    await probe.close();
    const read = prototype.read;
    let advanced = false;
    const spy = vi.spyOn(prototype, "read").mockImplementation(async function (this: typeof probe, ...args) {
      const result = await read.call(this, ...args);
      if (!advanced && args[3] === Buffer.byteLength(seed)) {
        appendFileSync(file, line(2, "second growth"));
        advanced = true;
      }
      return result;
    });
    try {
      const actual = await warm.readTail(3);
      expect(advanced).toBe(true);
      expect(actual.latest_index).toBe(2);
      expect(actual).toStrictEqual(await fresh().readTail(3));
    } finally {
      spy.mockRestore();
    }
  });

  it("does not miss same-inode, same-size and same-mtime rewrites of any region", async () => {
    const rows = Array.from({ length: 130 }, (_, i) => line(i, `row-${i} ${"a".repeat(100)}`));
    const body = rows.join("");
    const { warm, fresh, file } = await fixture(body);
    const time = 1_750_000_000;
    await utimes(file, time, time);
    const original = await stat(file, { bigint: true });
    await pages(warm);
    for (const [row, slot] of [[0, "HEAD"], [62, "MIDL"], [129, "TAIL"]] as const) {
      const position = body.indexOf(`row-${row} `);
      await overwrite(file, position, slot);
      await utimes(file, time, time);
      const current = await stat(file, { bigint: true });
      expect([current.dev, current.ino, current.size, current.mtimeNs]).toEqual([
        original.dev, original.ino, original.size, original.mtimeNs,
      ]);
      const cursor = row - 1;
      expect((await warm.read(cursor, 1)).entries[0]?.blocks[0]?.text).toMatch(new RegExp(`^${slot}`));
      expect(await pages(warm)).toStrictEqual(await pages(fresh()));
    }
    await overwrite(file, body.indexOf("row-31 "), "TIME");
    await utimes(file, time + 10, time + 10);
    expect((await stat(file, { bigint: true })).mtimeNs).not.toBe(original.mtimeNs);
    expect((await warm.read(30, 1)).entries[0]?.blocks[0]?.text).toMatch(/^TIME/);

    // When size grows, a middle edit must still invalidate preceding entries.
    await overwrite(file, body.indexOf("row-63 "), "GROW");
    await appendFile(file, line(130, "added"));
    expect((await warm.read(62, 1)).entries[0]?.blocks[0]?.text).toMatch(/^GROW/);
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
    expect((await warm.readTail(1)).latest_index).toBe(130);

    await truncate(file, Buffer.byteLength(rows.slice(0, 11).join("")));
    expect((await warm.readTail()).latest_index).toBe(10);
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
  });

  it("rebases the cache after count retention atomically replaces the file", async () => {
    const body = Array.from({ length: MAX_TRANSCRIPT_HISTORY }, (_, i) => line(i, `row ${i}`)).join("");
    const { warm, fresh, file } = await fixture(body);
    const before = await stat(file, { bigint: true });
    expect((await warm.readTail(3)).first_index).toBe(0);
    warm.append([user("past count limit"), user("second addition")]);
    await warm.flush();
    const after = await stat(file, { bigint: true });
    expect([after.dev, after.ino]).not.toEqual([before.dev, before.ino]);
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
    expect(await warm.readTail(1)).toMatchObject({ first_index: 2, latest_index: MAX_TRANSCRIPT_HISTORY + 1 });
  });

  it("honors the byte cap both during append retention and when reading an oversized file", async () => {
    const cap = 16 * 1024 * 1024;
    const large = (i: number): string => line(i, "x".repeat(125_000));
    const body = Array.from({ length: 134 }, (_, i) => large(i)).join("");
    expect(Buffer.byteLength(body)).toBeLessThan(cap);
    const { warm, fresh, file } = await fixture(body);
    expect((await warm.readTail(1)).latest_index).toBe(133);
    warm.append(Array.from({ length: 12 }, () => user("x".repeat(16_000))));
    await warm.flush();
    expect((await stat(file)).size).toBeLessThanOrEqual(cap);
    const retained = await warm.readTail(1);
    expect(retained).toStrictEqual(await fresh().readTail(1));
    expect(retained.first_index).toBeGreaterThan(0);
    expect(retained.latest_index).toBe(145);

    const retainedBytes = await readFile(file);
    await appendFile(file, Buffer.concat([Buffer.alloc(cap - retainedBytes.length, 0x78), Buffer.from("\n" + line(146, "past byte cap"))]));
    expect(await warm.readTail(1)).toStrictEqual(retained);
    warm.append([user("cannot append to oversized file")]);
    await expect(warm.flush()).rejects.toMatchObject({ code: "TEAM_STATE_CORRUPT" });
  });

  it("redacts externally appended entries and keeps nested cache objects private", async () => {
    const redact = (text: string): string => {
      if (text === "fixture:throw") throw new Error("fixture");
      return text.replaceAll("fixture:raw", "[masked]");
    };
    const { warm, fresh, file } = await fixture(line(0, "initial fixture:raw"), redact);
    const first = await warm.readTail();
    expect(first.entries[0]?.blocks[0]?.text).toBe("initial [masked]");
    await appendFile(file, JSON.stringify({
      index: 1, role: "fixture:raw", at: stamp,
      blocks: [{ kind: "tool_result", text: "fixture:throw", tool: "fixture:raw", id: "fixture:raw" }],
    }) + "\n");
    const page = await warm.readTail();
    expect(page.entries[1]).toStrictEqual({
      index: 1, role: "[masked]", at: stamp, blocks: [{ kind: "tool_result", text: "[redacted]", tool: "[masked]", id: "[masked]" }],
    });
    Object.assign(page.entries[0]!, { index: 900, role: "mutated" });
    Object.assign(page.entries[1]!.blocks[0]!, { text: "mutated" });
    Object.assign(page.entries[1]!.blocks, { 0: { kind: "text", text: "replaced" } });
    page.entries.splice(0);
    expect(await pages(warm)).toStrictEqual(await pages(fresh()));
  });

  it("applies a newly added redaction rule to every page API without a file change", async () => {
    const rules = dynamicRedaction();
    const term = "fixture-dynamic-marker";
    const { warm, file } = await fixture(line(0, `before ${term} after`), rules.redact);
    const before = await stat(file, { bigint: true });
    expect((await warm.read()).entries[0]?.blocks[0]?.text).toBe(`before ${term} after`);

    rules.addSecret(term);
    const checked = [await warm.read(), await warm.readTail(), await warm.readBefore(1)];
    for (const page of checked) {
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]?.blocks[0]?.text).toBe("before [redacted] after");
    }
    const after = await stat(file, { bigint: true });
    expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([before.dev, before.ino, before.size, before.mtimeNs]);
  });

  it("applies a newly added redaction rule to both cached history and incremental lines", async () => {
    const rules = dynamicRedaction();
    const term = "fixture-append-marker";
    const { warm, fresh, file } = await fixture(line(0, `old ${term}`), rules.redact);
    expect((await warm.readTail()).entries[0]?.blocks[0]?.text).toBe(`old ${term}`);

    rules.addSecret(term);
    await appendFile(file, line(1, `new ${term}`));
    const page = await warm.readTail(2);
    expect(page.entries.map((entry) => entry.blocks[0]?.text)).toEqual(["old [redacted]", "new [redacted]"]);
    expect(page).toStrictEqual(await fresh().readTail(2));
  });

  it("applies a new rule to the complete stored text before truncating a cached block", async () => {
    const rules = dynamicRedaction();
    const marker = "[redacted]";
    const term = "fixture-cross-boundary-marker";
    const prefix = "z".repeat(16 * 1024 - marker.length);
    const { warm, fresh } = await fixture(line(0, prefix + term + " trailing"), rules.redact);
    expect((await warm.read()).entries[0]?.blocks[0]).toStrictEqual({
      kind: "text", text: prefix + term.slice(0, marker.length), truncated: true,
    });

    rules.addSecret(term);
    const page = await warm.readTail(1);
    expect(page.entries[0]?.blocks[0]).toStrictEqual({ kind: "text", text: prefix + marker, truncated: true });
    expect(page).toStrictEqual(await fresh().readTail(1));
  });

  it("measures real incremental/cold reads and high-frequency synced appends on 1550+ records", async () => {
    const body = benchBody();
    const { warm, fresh } = await fixture(body);
    const writer = fresh();
    const incremental: number[] = [];
    const cold: number[] = [];
    const append: number[] = [];
    await warm.readTail(5);
    for (let i = 0; i < 16; i += 1) {
      let start = performance.now();
      writer.append([user(`bench ${i}`)]);
      await writer.flush();
      const appendMs = performance.now() - start;
      const coldStore = fresh();
      const order = i % 2 === 0 ? [warm, coldStore] : [coldStore, warm];
      const results = [];
      for (const store of order) {
        start = performance.now();
        results.push(await store.readTail(5));
        if (i >= 2) (store === warm ? incremental : cold).push(performance.now() - start);
      }
      if (i >= 2) append.push(appendMs);
      expect(results[0]).toStrictEqual(results[1]);
      expect(results[0]?.latest_index).toBe(1550 + i);
    }
    // These are observations, not thresholds: shared CI disk/fsync timing varies.
    console.info(`[transcript benchmark] 1550+ rows; ${Buffer.byteLength(body)} initial bytes; n=${append.length}; median ms: `
      + `incremental tail=${median(incremental)}, cold tail=${median(cold)}, append+flush=${median(append)}`);
  }, 20_000);
});

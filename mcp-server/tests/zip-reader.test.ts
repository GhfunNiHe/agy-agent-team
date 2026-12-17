import { constants, crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { AvatarZipError, readAvatarZip } from "../ui/zip-reader.js";

const KIB = 1024;
const PACK = { schemaVersion: 2, id: "my-pack", avatars: { sample: { src: "Avatar.PNG" } } };
const manifest = (prefix = ""): Member => ({ name: prefix + "pack.json", data: Buffer.from(JSON.stringify(PACK)) });
const picture = (prefix = ""): Member => ({ name: prefix + "Avatar.PNG", data: Buffer.from([137, 80, 78, 71]) });

interface Member {
  name: string | Buffer;
  data?: Buffer;
  method?: number;
  flags?: number;
  descriptor?: "signed" | "unsigned";
  packed?: Buffer;
  size?: number;
  attrs?: number;
  localExtra?: Buffer;
  centralExtra?: Buffer;
}

// Build matching local / directory records, then mutate only the field under test.
function zip(members: Member[], { reverseDirectory = false, comment = "" } = {}) {
  const locals: Buffer[] = [], directory: Buffer[] = [];
  const offsets: { local: number; central: number; data: number; descriptor: number }[] = [];
  let pos = 0;
  for (const member of members) {
    const { method = 0, descriptor, data = Buffer.alloc(0), flags = 0x0800, size = data.length } = member;
    const name = Buffer.from(member.name);
    const packed = member.packed ?? (method === 8 ? deflateRawSync(data) : data);
    const crc = crc32(data);
    const localExtra = member.localExtra ?? Buffer.alloc(0);
    const centralExtra = member.centralExtra ?? Buffer.alloc(0);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix creator; version 2.0.
    for (const [header, offset] of [[local, 4], [central, 6]] as const) {
      header.writeUInt16LE(20, offset);
      header.writeUInt16LE(flags | (descriptor ? 8 : 0), offset + 2);
      header.writeUInt16LE(method, offset + 4);
      if (header === central || !descriptor) {
        header.writeUInt32LE(crc, offset + 10);
        header.writeUInt32LE(packed.length, offset + 14);
        header.writeUInt32LE(size, offset + 18);
      }
      header.writeUInt16LE(name.length, offset + 22);
    }
    local.writeUInt16LE(localExtra.length, 28);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(member.attrs ?? (name.at(-1) === 47 ? 0x41ed0010 : 0x81a40000), 38);
    central.writeUInt32LE(pos, 42);
    const dataOffset = pos + local.length + name.length + localExtra.length;
    offsets.push({ local: pos, central: 0, data: dataOffset, descriptor: dataOffset + packed.length });
    locals.push(local, name, localExtra, packed);
    directory.push(Buffer.concat([central, name, centralExtra]));
    pos = dataOffset + packed.length;
    if (descriptor) {
      const start = descriptor === "signed" ? 4 : 0, trailer = Buffer.alloc(start + 12);
      if (start) trailer.writeUInt32LE(0x08074b50, 0);
      trailer.writeUInt32LE(crc, start);
      trailer.writeUInt32LE(packed.length, start + 4);
      trailer.writeUInt32LE(size, start + 8);
      locals.push(trailer);
      pos += trailer.length;
    }
  }
  const startDirectory = pos;
  const order = [...directory.keys()];
  if (reverseDirectory) order.reverse();
  for (const i of order) {
    offsets[i]!.central = pos;
    pos += directory[i]!.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(pos - startDirectory, 12);
  end.writeUInt32LE(startDirectory, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return { bytes: Buffer.concat([...locals, ...order.map(i => directory[i]!), end, Buffer.from(comment)]), offsets, end: pos };
}

function blobOf(bytes: Buffer): Blob {
  return new Blob([Uint8Array.from(bytes)], { type: "application/zip" });
}

function parse(members: Member[]) {
  return readAvatarZip(blobOf(zip(members).bytes));
}

function replacePrefixDecoder(replacement: Pick<DecompressionStream, "readable" | "writable">) {
  const Native = DecompressionStream;
  let calls = 0;
  vi.stubGlobal("DecompressionStream", class {
    constructor(format: ConstructorParameters<typeof Native>[0]) {
      return ++calls === 2 ? replacement : new Native(format);
    }
  });
}

function extra(id: number, data: Buffer): Buffer {
  const bytes = Buffer.alloc(data.length + 4);
  bytes.writeUInt16LE(id, 0);
  bytes.writeUInt16LE(data.length, 2);
  bytes.set(data, 4);
  return bytes;
}

function unicodeExtra(name: Buffer, unicode: string): Buffer {
  const prefix = Buffer.alloc(5);
  prefix[0] = 1;
  prefix.writeUInt32LE(crc32(name), 1);
  return extra(0x7075, Buffer.concat([prefix, Buffer.from(unicode)]));
}

describe("browser avatar ZIP reader", () => {
  it("reads a flat Store archive, preserves names, and returns only PNG candidates", async () => {
    const result = await parse([manifest(), picture(), { name: "other.png" }, { name: "data.txt" }, { name: "README.png" }]);
    expect(result.manifest).toEqual(PACK);
    expect(result.files).toEqual(new Map([["Avatar.PNG", new Uint8Array([137, 80, 78, 71])], ["other.png", new Uint8Array()]]));
  });

  it("reads a standard directory, ZIP comments, Deflate, extras, and both descriptor spellings", async () => {
    const prefix = "my-pack/";
    const { bytes } = zip([
      { name: prefix }, { ...manifest(prefix), method: 8, descriptor: "signed", flags: 0x0802 },
      { ...picture(prefix), method: 8, descriptor: "unsigned", localExtra: extra(0x5455, Buffer.from([0])) },
      { name: prefix + "NOTICE.txt", data: Buffer.from("source note"), descriptor: "unsigned" },
      { name: "__MACOSX/other-level/深层/._Image.png", method: 8 },
      { name: "__MACOSX/" }, { name: prefix + "__MACOSX/ignored/pack.json" },
      { name: prefix + "LICENSE" }, { name: ".DS_Store" }, { name: prefix + "Thumbs.db" },
    ], { reverseDirectory: true, comment: "local ZIP comment" });
    const result = await readAvatarZip(blobOf(bytes));
    expect(result).toEqual({ manifest: PACK, files: new Map([["Avatar.PNG", new Uint8Array([137, 80, 78, 71])]]) });
  });

  it("handles strict UTF-8, unmarked UTF-8, and legacy ZIP names with a Unicode path extra", async () => {
    const legacyName = Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x70, 0x6e, 0x67]);
    const result = await parse([manifest(), { name: "表情.png" }, { name: "图像.png", flags: 0 }, {
      name: legacyName, flags: 0, centralExtra: unicodeExtra(legacyName, "cafés.png"),
    }]);
    expect([...result.files.keys()]).toEqual(["表情.png", "图像.png", "cafés.png"]);
    await expect(parse([manifest(), { name: legacyName }])).rejects.toMatchObject({ code: "path" });
    await expect(parse([manifest(), { name: legacyName, flags: 0, centralExtra: unicodeExtra(legacyName, "../leak.png") }]))
      .rejects.toMatchObject({ code: "path" });
  });

  it("allows exactly 128 entries, 128 KiB per entry, and 4 MiB uncompressed total", async () => {
    const pack = manifest();
    const png = Buffer.alloc(128 * KIB);
    const members = Array.from({ length: 31 }, (_, i): Member => ({ name: `img-${i}.png`, data: png }));
    members.push({ name: "final.png", data: png.subarray(pack.data!.length), method: 8 });
    const padding = Array.from({ length: 95 }, (_, i) => ({ name: `README-${i}` }));
    const result = await parse([pack, ...members, ...padding]);
    expect(result.files.size).toBe(32);
    expect(result.files.get("img-0.png")?.byteLength).toBe(128 * KIB);
    await expect(parse([pack, ...members, ...padding, { name: "LICENSE" }])).rejects.toMatchObject({ code: "entryCount" });
  });

  it("rejects over-budget compressed input before opening the Blob", async () => {
    const payload = new Blob([new Uint8Array(8 * 1024 * KIB + 1)]);
    const open = vi.spyOn(payload, "stream").mockImplementation(() => { throw new Error("unexpected archive opening"); });
    await expect(readAvatarZip(payload)).rejects.toMatchObject({ code: "archiveLimit" });
    expect(open).not.toHaveBeenCalled();
  });

  it("enforces actual stream expansion and separates invalid declared lengths from ZIP bombs", async () => {
    const big = Buffer.alloc(128 * KIB + 1, 65);
    await expect(parse([manifest(), { name: "large.png", data: big }])).rejects.toMatchObject({ code: "entryLimit" });
    await expect(parse([manifest(), { name: "__MACOSX/README", method: 8, size: 1, data: big }]))
      .rejects.toMatchObject({ code: "entryLimit" });
    await expect(parse([manifest(), { ...picture(), method: 8, size: 1 }])).rejects.toMatchObject({ code: "corrupt" });
    const members = Array.from({ length: 31 }, (_, i) => ({ name: `img-${i}.png`, data: big.subarray(0, -1) }));
    await expect(parse([manifest(), ...members, { name: "last.png", data: big.subarray(0, -1) }]))
      .rejects.toMatchObject({ code: "totalLimit" });
    await expect(parse([manifest(), ...members, { name: "last.png", data: big.subarray(0, -1), method: 8, size: 1 }]))
      .rejects.toMatchObject({ code: "totalLimit" });
  });

  it.each([
    "../name-secret.png", "/name-secret.png", "C:/name-secret.png", "__MACOSX/../secret.png",
    "__MACOSX//secret.png", "__MACOSX/Ｃ：/secret.png", "CON.png", "x/．/NOTICE.txt", "x/.. /README",
    "__MACOSX/x./NOTICE.txt", "__MACOSX\\x.png", "__MACOSX/abc.png:stream", "__MACOSX/x\u0000name.png",
    "__MACOSX/CON .txt", "__MACOSX/CONOUT$.log",
  ])("rejects unsafe paths without echoing names: %j", async (name) => {
    await expect(parse([manifest(), { name }])).rejects.toMatchObject({ code: "path" });
  });

  it("bounds byte length and depth of even skipped metadata paths", async () => {
    const root = "__MACOSX/";
    const name = root + "a".repeat(1024 - root.length), deep = root + "a/".repeat(30) + "a";
    await expect(parse([manifest(), { name }, { name: deep }])).resolves.toMatchObject({ manifest: PACK });
    await expect(parse([manifest(), { name: name + "a" }])).rejects.toMatchObject({ code: "path" });
    await expect(parse([manifest(), { name: deep + "/a" }])).rejects.toMatchObject({ code: "path" });
    const legacyName = Buffer.concat([Buffer.from(root), Buffer.from([0x82])]);
    await expect(parse([manifest(), { name: legacyName, flags: 0, centralExtra: unicodeExtra(legacyName, root + "图".repeat(400)) }]))
      .rejects.toMatchObject({ code: "path" });
  });

  it("rejects repeated entries, case aliases, normalized Unicode aliases, and file-directory collisions", async () => {
    for (const names of [["Avatar.PNG", "Avatar.PNG"], ["Avatar.PNG", "avatar.png"],
      ["é.png", "é.png"], ["__MACOSX/", "__macosx/._logo.png"], ["__MACOSX", "__MACOSX/._logo.png"]]) {
      await expect(parse([manifest(), ...names.map(name => ({ name }))])).rejects.toMatchObject({ code: "path" });
    }
  });

  it("rejects duplicate raw names and cross-aliases hidden behind Unicode path extras", async () => {
    const legacy = (raw: string, unicode: string) => {
      const name = Buffer.from(raw);
      return { name, flags: 0, centralExtra: unicodeExtra(name, unicode) };
    };
    await expect(parse([manifest(), legacy("é.png", "è.png"), legacy("é.png", "á.png")])).rejects.toMatchObject({ code: "path" });
    await expect(parse([manifest(), legacy("é.png", "è.png"), legacy("è.png", "á.png")])).rejects.toMatchObject({ code: "path" });
  });

  it("rejects unknown directories and requires exactly one canonical, valid manifest", async () => {
    for (const members of [[manifest("other/"), picture("other/")], [manifest("my-pack/"), picture()],
      [manifest(), picture("my-pack/")], [manifest(), { name: "other/" }], [manifest("my-pack/photos/")],
      [manifest(), { name: "other/secret/README.txt" }]]) {
      await expect(parse(members)).rejects.toMatchObject({ code: "layout" });
    }
    for (const members of [[{ name: "PACK.JSON" }], [manifest(), manifest("my-pack/")],
      [{ ...manifest(), data: Buffer.from("[1]") }], [{ ...manifest(), data: Buffer.from("{\"node-secret\":\"private\"") }],
      [{ ...manifest(), data: Buffer.from([0xff]) }]]) {
      const result = parse(members);
      await expect(result).rejects.toBeInstanceOf(AvatarZipError);
      await expect(result).rejects.toMatchObject({ code: "manifest", message: "ZIP 内须有一份有效的 pack.json 皮肤包清单。" });
    }
  });

  it("refuses encryption, unknown methods, special files, multi-disk and ZIP64 records", async () => {
    for (const member of [{ ...picture(), flags: 1 }, { ...picture(), flags: 0x40 }, { ...picture(), method: 99 },
      { ...picture(), attrs: 0xa1ff0000 }, { ...picture(), attrs: 0x61ff0000 }, { ...picture(), attrs: 0x0400 },
      { ...picture(), localExtra: extra(1, Buffer.alloc(0)) }, { ...picture(), centralExtra: extra(1, Buffer.alloc(0)) }]) {
      await expect(parse([manifest(), member])).rejects.toMatchObject({ code: "unsupported" });
    }
    for (const field of [4, 6, 8, 10, 12, 16]) {
      const { bytes, end } = zip([manifest()]);
      if (field < 12) bytes.writeUInt16LE(0xffff, end + field);
      else bytes.writeUInt32LE(0xffffffff, end + field);
      await expect(readAvatarZip(blobOf(bytes))).rejects.toMatchObject({ code: "unsupported" });
    }
  });

  it("verifies CRC and central, local, and descriptor fields, with no hidden data or overlap", async () => {
    for (const mutate of [
      (x: ReturnType<typeof zip>) => { x.bytes[x.offsets[1]!.data] = 99; },
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt32LE(1, x.offsets[1]!.local + 14),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt16LE(0, x.offsets[1]!.local + 6),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt8(49, x.offsets[1]!.local + 30),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt32LE(999, x.offsets[1]!.central + 20),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt32LE(0, x.offsets[1]!.central + 42),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt32LE(0, x.offsets[1]!.descriptor + 4),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt32LE(0, x.end + 12),
      (x: ReturnType<typeof zip>) => x.bytes.writeUInt16LE(1, x.end + 20),
    ]) {
      const archive = zip([manifest(), { ...picture(), descriptor: "signed" }]);
      mutate(archive);
      await expect(readAvatarZip(blobOf(archive.bytes))).rejects.toMatchObject({ code: "corrupt" });
    }
    const malformed = [Buffer.alloc(21), Buffer.concat([zip([manifest()]).bytes, Buffer.from([0])])];
    for (const bytes of malformed) await expect(readAvatarZip(blobOf(bytes))).rejects.toMatchObject({ code: "corrupt" });
  });

  it("rejects invalid, truncated and trailing bytes in raw Deflate, and verifies filtered metadata CRC", async () => {
    const data = Buffer.from("unique marker");
    const compressed = deflateRawSync(data);
    for (const packed of [Buffer.from([0xff]), compressed.subarray(0, -1), Buffer.concat([compressed, Buffer.from([99])])]) {
      await expect(parse([manifest(), { name: "Avatar.PNG", data, method: 8, packed }])).rejects.toMatchObject({ code: "corrupt" });
    }
    const archive = zip([manifest(), { name: "__MACOSX/.DS_Store", data }]);
    archive.bytes[archive.offsets[1]!.data] = 99;
    await expect(readAvatarZip(blobOf(archive.bytes))).rejects.toMatchObject({ code: "corrupt" });
  });

  const varied = Buffer.from("various characters at different frequencies: aaaa bb ccc d ".repeat(200));
  const fixed = Buffer.from("a fixed Huffman block");
  const packedFixed = deflateRawSync(fixed, { strategy: constants.Z_FIXED });
  const empty = Buffer.from([0x03, 0x00]);
  // One non-final stored block containing 0x41, followed by a final fixed block.
  const firstBlock = Buffer.from([0x00, 0x01, 0x00, 0xfe, 0xff, 0x41]);
  it.each([
    { kind: "empty fixed block with nonzero padding bits", data: Buffer.alloc(0), packed: Buffer.from([0x03, 0xfc]), header: 3 },
    { kind: "single stored block", data: varied, packed: deflateRawSync(varied, { level: 0 }), header: 1 },
    { kind: "single fixed block", data: fixed, packed: packedFixed, header: 3 },
    { kind: "single dynamic block", data: varied, packed: deflateRawSync(varied), header: 5 },
    { kind: "multiple blocks", data: Buffer.concat([Buffer.from("A"), fixed]), packed: Buffer.concat([firstBlock, packedFixed]), header: 0 },
  ])("accepts a complete $kind, but not truncation or trailing whole bytes", async ({ data, packed, header }) => {
    expect(packed[0]! & 7).toBe(header);
    const decode = (bytes: Buffer) => parse([manifest(), { name: "Avatar.PNG", data, method: 8, packed: bytes }]);
    await expect(decode(packed)).resolves.toEqual({ manifest: PACK, files: new Map([["Avatar.PNG", Uint8Array.from(data)]]) });
    for (const suffix of [Buffer.from([0]), Buffer.from([0xff, 0, 0xff]), Buffer.alloc(513, 0xff), empty, packedFixed]) {
      await expect(decode(Buffer.concat([packed, suffix]))).rejects.toMatchObject({ code: "corrupt" });
    }
    await expect(decode(packed.subarray(0, -1))).rejects.toMatchObject({ code: "corrupt" });
  });

  it("does not accept a different decoder error as evidence of a truncated prefix", async () => {
    const unrelated = Object.assign(new TypeError(""), { code: "E_UNRELATED" });
    const prefix = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({ flush() { throw unrelated; } });
    replacePrefixDecoder(prefix);
    try {
      await expect(parse([manifest(), { ...picture(), method: 8 }])).rejects.toMatchObject({ code: "corrupt" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["entryLimit", "totalLimit"] as const)("applies %s even while discarding prefix output", async (code) => {
    const members = code === "entryLimit" ? [] : Array.from({ length: 31 }, (_, i) => ({
      name: `img-${i}.png`, data: Buffer.alloc(128 * KIB),
    }));
    const prefix = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(_chunk, controller) { controller.enqueue(new Uint8Array(128 * KIB + Number(code === "entryLimit"))); },
    });
    replacePrefixDecoder(prefix);
    try {
      await expect(parse([manifest(), ...members, { ...picture(), method: 8 }])).rejects.toMatchObject({ code });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cancels both a pending archive read and a running decompression pipeline", async () => {
    const abort = new AbortController(), cancel = vi.fn();
    const file = new Blob([new Uint8Array([0])]);
    const readable = new ReadableStream<Uint8Array<ArrayBuffer>>({ cancel });
    const open = vi.spyOn(file, "stream").mockReturnValue(readable);
    const pending = readAvatarZip(file, abort.signal);
    abort.abort(new Error("unsafe custom abort reason"));
    await expect(pending).rejects.toMatchObject({ code: "aborted", message: "已取消读取 ZIP。" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(readable.locked).toBe(false);
    open.mockClear();
    await expect(readAvatarZip(file, abort.signal)).rejects.toMatchObject({ code: "aborted" });
    expect(open).not.toHaveBeenCalled();

    const inflateAbort = new AbortController();
    const inflateCancel = vi.fn();
    const inflated = new ReadableStream<Uint8Array<ArrayBuffer>>({ cancel: inflateCancel });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.stubGlobal("DecompressionStream", class {
      readonly readable = inflated;
      readonly writable = new WritableStream<Uint8Array>({ write() { entered(); } });
    });
    try {
      const run = readAvatarZip(blobOf(zip([manifest(), { ...picture(), method: 8 }]).bytes), inflateAbort.signal);
      await started;
      inflateAbort.abort();
      await expect(run).rejects.toMatchObject({ code: "aborted" });
      expect(inflateCancel).toHaveBeenCalledOnce();
      expect(inflated.locked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cancels and unlocks a pending prefix check instead of treating it as successful validation", async () => {
    const abort = new AbortController(), cancel = vi.fn();
    const readable = new ReadableStream<Uint8Array<ArrayBuffer>>({ cancel });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    replacePrefixDecoder({ readable, writable: new WritableStream<Uint8Array>({ write() { entered(); } }) });
    try {
      const run = readAvatarZip(blobOf(zip([manifest(), { ...picture(), method: 8 }]).bytes), abort.signal);
      await started;
      abort.abort(new Error("unsafe custom abort reason"));
      await expect(run).rejects.toMatchObject({ code: "aborted", message: "已取消读取 ZIP。" });
      expect(cancel).toHaveBeenCalledOnce();
      expect(readable.locked).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

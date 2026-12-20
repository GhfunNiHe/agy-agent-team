import { t } from "./i18n/index.js";
import { AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS } from "../src/ui/contract.js";

const MAX_ARCHIVE = 8 * 1024 * 1024; // Includes compression and ZIP records; checked before opening the Blob.
const MAX_ENTRY = AVATAR_PACK_LIMITS.pngBytes;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_NAME_BYTES = 1024;
const MAX_PATH_PARTS = 32;
const ZIP_UTF8 = 0x0800;
const ZIP_DESCRIPTOR = 0x0008;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

const MESSAGE = {
  aborted: "avatarZip.aborted",
  archiveLimit: "avatarZip.archiveLimit",
  entryCount: "avatarZip.entryCount",
  entryLimit: "avatarZip.entryLimit",
  totalLimit: "avatarZip.totalLimit",
  corrupt: "avatarZip.corrupt",
  unsupported: "avatarZip.unsupported",
  browser: "avatarZip.browser",
  path: "avatarZip.path",
  layout: "avatarZip.layout",
  manifest: "avatarZip.manifest",
} as const;

export class AvatarZipError extends Error {
  constructor(message: string, readonly code?: keyof typeof MESSAGE) {
    super(message);
    this.name = "AvatarZipError";
  }
}

export function avatarZipErrorText(error: AvatarZipError): string {
  return error.code ? t(MESSAGE[error.code]) : error.message;
}

function fail(code: keyof typeof MESSAGE): never {
  throw new AvatarZipError(t(MESSAGE[code]), code);
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) fail("aborted");
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function utf8(bytes: Uint8Array, code: "path" | "manifest"): string {
  try { return UTF8.decode(bytes); } catch { return fail(code); }
}

function zipName(bytes: Uint8Array, flags: number): string {
  if (flags & ZIP_UTF8) return utf8(bytes, "path");
  // Some tools omit the UTF-8 flag; fall back to ZIP’s legacy code page for metadata.
  try { return UTF8.decode(bytes); } catch {
    return Array.from(bytes, (byte) => byte < 0x80 ? String.fromCharCode(byte) : CP437[byte - 0x80]!).join("");
  }
}

function safePath(path: string): { parts: string[]; keys: string[] } {
  const parts = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
  if (parts.length > MAX_PATH_PARTS) fail("path");
  const keys = parts.map(part => {
    // Check compatibility forms as well, without rewriting any names returned to callers.
    const normalized = part.normalize("NFKC");
    if (!normalized || normalized === "." || normalized === ".." || normalized !== normalized.trim()
      || normalized.endsWith(".") || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff<>:"/\\|?*]/u.test(normalized)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?: *\.|$)/iu.test(normalized)) fail("path");
    return normalized.toLowerCase();
  });
  return { parts, keys };
}

interface PathNode {
  name: string;
  directory: boolean;
  explicit: boolean;
  children?: PathTree;
}

// Walk one component at a time so long metadata paths do not duplicate every prefix.
type PathTree = Map<string, PathNode>;
function reservePath(tree: PathTree, { parts, keys }: ReturnType<typeof safePath>, directory: boolean): void {
  for (const [i, name] of parts.entries()) {
    const key = keys[i]!, explicit = i === parts.length - 1, isDirectory = directory || !explicit;
    const prior = tree.get(key);
    if (prior && (prior.name !== name || prior.directory !== isDirectory || (prior.explicit && explicit))) fail("path");
    const node = prior ?? { name, directory: isDirectory, explicit };
    if (!prior) tree.set(key, node);
    if (explicit) node.explicit = true;
    else tree = (node.children ??= new Map());
  }
}

function metadata(parts: readonly string[], directory: boolean, level: number): boolean {
  const component = parts[level]?.toLowerCase();
  if (component === "__macosx") return directory || parts.length > level + 1;
  return !directory && component !== undefined && parts.length === level + 1
    && (component === ".ds_store" || component === "thumbs.db" || component.startsWith("._")
      || /^(?:notice|license|readme)/u.test(component));
}

interface Entry {
  nameBytes: Uint8Array;
  unicodeName?: string;
  flags: number;
  method: number;
  version: number;
  crc: number;
  packed: number;
  size: number;
  local: number;
  external: number;
  data: number;
  parts: string[];
  directory: boolean;
}

function indexZip(bytes: Uint8Array): Entry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p: number) => view.getUint16(p, true);
  const u32 = (p: number) => view.getUint32(p, true);
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 0xffff);
  while (end >= earliest && (u32(end) !== END || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < earliest) fail("corrupt");

  const count = u16(end + 10), centralLength = u32(end + 12), central = u32(end + 16);
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count || count === 0xffff
    || centralLength === 0xffffffff || central === 0xffffffff) fail("unsupported");
  if (count > MAX_ENTRIES) fail("entryCount");
  if (central + centralLength !== end) fail("corrupt");

  function readExtras(start: number, limit: number, rawName: Uint8Array): string | undefined {
    let unicodeName: string | undefined;
    for (let pos = start; pos < limit;) {
      if (pos + 4 > limit) fail("corrupt");
      const extraId = u16(pos), length = u16(pos + 2);
      pos += 4;
      if (pos + length > limit) fail("corrupt");
      // ZIP64, strong encryption and legacy Unix extras that could denote links or devices.
      if (extraId === 0x0001 || extraId === 0x0017 || extraId === 0x756e
        || (extraId === 0x000d && length > 12)) fail("unsupported");
      if (extraId === 0x7075) { // Info-ZIP Unicode Path extra, tied to the original name by CRC.
        if (length - 5 > MAX_NAME_BYTES) fail("path");
        if (unicodeName !== undefined || length < 5 || bytes[pos] !== 1 || u32(pos + 1) !== crc32(rawName)) fail("corrupt");
        unicodeName = utf8(bytes.subarray(pos + 5, pos + length), "path");
      }
      pos += length;
    }
    return unicodeName;
  }

  const entries: Entry[] = [];
  let declaredTotal = 0;
  for (let pos = central; entries.length < count;) {
    if (pos + 46 > end || u32(pos) !== CENTRAL) fail("corrupt");
    const version = u16(pos + 6), flags = u16(pos + 8), method = u16(pos + 10);
    const crc = u32(pos + 16), packed = u32(pos + 20), size = u32(pos + 24), local = u32(pos + 42);
    const nameLength = u16(pos + 28), extraLength = u16(pos + 30), commentLength = u16(pos + 32);
    const nameStart = pos + 46, extraStart = nameStart + nameLength, next = extraStart + extraLength + commentLength;
    // Apart from UTF-8 and data descriptors, only Deflate’s compression-level hints are allowed.
    if (version > 20 || (method !== 0 && method !== 8) || (flags & ~(ZIP_UTF8 | ZIP_DESCRIPTOR | (method === 8 ? 6 : 0)))
      || u16(pos + 34) !== 0 || packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) fail("unsupported");
    if (!nameLength || next > end || local >= central) fail("corrupt");
    if (nameLength > MAX_NAME_BYTES) fail("path");
    if (size > MAX_ENTRY || (method === 0 && packed > MAX_ENTRY)) fail("entryLimit");
    declaredTotal += size;
    if (declaredTotal > MAX_TOTAL) fail("totalLimit");
    if ((method === 0 && packed !== size) || (method === 8 && packed === 0)) fail("corrupt");
    const nameBytes = bytes.subarray(nameStart, extraStart);
    const unicodeName = readExtras(extraStart, extraStart + extraLength, nameBytes);
    entries.push({ version, flags, method, crc, packed, size, local, nameBytes, unicodeName, external: u32(pos + 38),
      data: 0, parts: [], directory: false });
    pos = next;
    if (entries.length === count && pos !== end) fail("corrupt");
  }

  // Every byte before the central directory belongs to exactly one local member. Use the
  // next record boundary to distinguish optional descriptor signatures from matching CRCs.
  const localOrder = [...entries].sort((a, b) => a.local - b.local);
  if ((localOrder[0]?.local ?? central) !== 0 || (!count && centralLength !== 0)) fail("corrupt");
  const rawPaths: PathTree = new Map(), paths: PathTree = new Map();
  const aliases = new Set<string>();
  for (const [index, entry] of localOrder.entries()) {
    const { local, version, flags, method, crc, packed, size, nameBytes, unicodeName, external } = entry;
    const next = localOrder[index + 1]?.local ?? central;
    if (local + 30 > next || u32(local) !== LOCAL || u16(local + 4) !== version
      || u16(local + 6) !== flags || u16(local + 8) !== method || u16(local + 26) !== nameBytes.length) fail("corrupt");
    const extraStart = local + 30 + nameBytes.length;
    const data = extraStart + u16(local + 28), dataEnd = data + packed;
    if (dataEnd > next || nameBytes.some((byte, i) => byte !== bytes[local + 30 + i])) fail("corrupt");
    const descriptor = Boolean(flags & ZIP_DESCRIPTOR);
    if ([[u32(local + 14), crc], [u32(local + 18), packed], [u32(local + 22), size]]
      .some(([actual, expected]) => actual !== expected && (!descriptor || actual !== 0))) fail("corrupt");
    if (descriptor) {
      const signature = next - dataEnd === 16 && u32(dataEnd) === DESCRIPTOR;
      const body = dataEnd + (signature ? 4 : 0);
      if (body + 12 !== next || u32(body) !== crc || u32(body + 4) !== packed || u32(body + 8) !== size) fail("corrupt");
    } else if (dataEnd !== next) fail("corrupt");

    const localUnicode = readExtras(extraStart, data, nameBytes);
    if (localUnicode !== undefined && unicodeName !== undefined && localUnicode !== unicodeName) fail("corrupt");
    const raw = zipName(nameBytes, flags), name = unicodeName ?? localUnicode ?? raw;
    const rawPath = safePath(raw), resolved = name === raw ? rawPath : safePath(name);
    const { parts } = resolved;
    if (name !== raw && ((flags & ZIP_UTF8) || parts.length !== rawPath.parts.length || name.endsWith("/") !== raw.endsWith("/")
      || rawPath.parts.some((part, i) => /^[\x00-\x7f]*$/u.test(part) && part !== parts[i]))) fail("path");
    const directory = name.endsWith("/"), unixType = external >>> 28;
    if ((external & 0x408) || (unixType && unixType !== (directory ? 4 : 8))
      || (!directory && (external & 0x10)) || (directory && size !== 0)) fail("unsupported");
    // Reject duplicates and directory aliases regardless of whether a reader honors Unicode extras.
    reservePath(rawPaths, rawPath, directory);
    reservePath(paths, resolved, directory);
    for (const alias of new Set([rawPath.keys.join("/"), resolved.keys.join("/")])) {
      if (aliases.has(alias)) fail("path");
      aliases.add(alias);
    }
    Object.assign(entry, { data, parts, directory });
  }
  return entries;
}

async function readBounded(
  stream: ReturnType<Blob["stream"]>, limit: number,
  overflow: "corrupt" | "entryLimit" | "totalLimit", signal?: AbortSignal, output?: Uint8Array<ArrayBuffer>,
): Promise<number> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let length = 0, done = false;
  try {
    checkAbort(signal);
    for (;;) {
      const result = await reader.read();
      checkAbort(signal);
      if (result.done) {
        done = true;
        return length;
      }
      if (length + result.value.byteLength > limit) fail(overflow);
      output?.set(result.value, length);
      length += result.value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

function inflateRaw(compressed: Uint8Array<ArrayBuffer>): ReturnType<Blob["stream"]> {
  let decoder: DecompressionStream;
  try { decoder = new DecompressionStream("deflate-raw"); } catch { return fail("browser"); }
  let pos = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      // Limit how much output the native inflater can produce in one input write.
      const next = Math.min(pos + 512, compressed.length);
      if (next > pos) controller.enqueue(compressed.subarray(pos, next));
      pos = next;
      if (pos === compressed.length) controller.close();
    },
  });
  return input.pipeThrough(decoder);
}

async function truncatedDeflateError(signal?: AbortSignal): Promise<TypeError> {
  // 03 00 is a final empty fixed-Huffman block; 03 alone lacks the full end marker.
  const truncated = inflateRaw(Uint8Array.of(0x03));
  try { await readBounded(truncated, 0, "corrupt", signal); } catch (error) {
    checkAbort(signal);
    if (error instanceof TypeError) return error;
    throw error;
  }
  return fail("corrupt");
}

function decoderCode(error: TypeError): unknown {
  return "code" in error ? error.code : undefined;
}

async function unpack(
  bytes: Uint8Array<ArrayBuffer>, entry: Entry, remaining: number, eof: { error?: TypeError }, signal?: AbortSignal,
): Promise<Uint8Array> {
  const compressed = bytes.subarray(entry.data, entry.data + entry.packed);
  if (entry.method === 0) {
    if (compressed.length > remaining) fail("totalLimit");
    return compressed;
  }
  const limit = Math.min(remaining, MAX_ENTRY);
  const overflow = limit < MAX_ENTRY ? "totalLimit" : "entryLimit";
  const output = new Uint8Array(limit);
  const length = await readBounded(inflateRaw(compressed), limit, overflow, signal, output);
  checkAbort(signal);
  // Some native inflaters ignore whole bytes after BFINAL's end of block. If
  // there are any, dropping just the last byte still leaves a complete stream.
  // Count the prefix's output under the same limits, without retaining it.
  const prefix = inflateRaw(compressed.subarray(0, -1));
  try { await readBounded(prefix, limit, overflow, signal); } catch (error) {
    checkAbort(signal);
    if (!(error instanceof TypeError)) throw error;
    // Identify this engine's incomplete-input error once per ZIP, without
    // interpreting unrelated errors as proof that the last byte was necessary.
    const truncated = (eof.error ??= await truncatedDeflateError(signal));
    if (error.message !== truncated.message || decoderCode(error) !== decoderCode(truncated)) throw error;
    return output.subarray(0, length);
  }
  return fail("corrupt");
}

export async function readAvatarZip(file: Blob, signal?: AbortSignal): Promise<{ manifest: Record<string, unknown>; files: Map<string, Uint8Array> }> {
  try {
    checkAbort(signal);
    if (file.size > MAX_ARCHIVE) fail("archiveLimit");
    const stream = file.stream(), bytes = new Uint8Array(file.size);
    if (await readBounded(stream, bytes.length, "corrupt", signal, bytes) !== file.size) fail("corrupt");
    const entries = indexZip(bytes);
    const rootEntries = entries.filter(({ parts, directory }) => !metadata(parts, directory, 0));
    const manifests = rootEntries.filter(({ parts, directory }) => !directory && parts.at(-1) === "pack.json"
      && parts[1]?.toLowerCase() !== "__macosx");
    if (manifests.length !== 1) fail("manifest");
    const manifestEntry = manifests[0]!;
    const folder = manifestEntry.parts.slice(0, -1).join("/");
    if (folder && !AVATAR_PACK_ID_PATTERN.test(folder)) fail("layout");
    const included = folder ? rootEntries.filter(({ parts, directory }) => parts[0] !== folder || !metadata(parts, directory, 1)) : rootEntries;
    const parent = ({ parts, directory }: Entry) => (directory ? parts : parts.slice(0, -1)).join("/");
    if (included.some((entry) => parent(entry) !== folder || (!folder && entry.directory))) fail("layout");
    const images = new Set(included.filter(({ parts, directory }) => !directory && parts.at(-1)!.toLowerCase().endsWith(".png")));
    const files = new Map<string, Uint8Array>();
    const eof: { error?: TypeError } = {};
    let manifest: Record<string, unknown> | undefined;
    let total = 0;
    for (const entry of entries) {
      checkAbort(signal);
      const data = await unpack(bytes, entry, MAX_TOTAL - total, eof, signal);
      checkAbort(signal);
      if (data.length !== entry.size || crc32(data) !== entry.crc) fail("corrupt");
      total += data.length;
      if (entry === manifestEntry) {
        let value: unknown;
        try {
          const text = utf8(data, "manifest");
          value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
        } catch { fail("manifest"); }
        if (value === null || typeof value !== "object" || Array.isArray(value)) fail("manifest");
        manifest = value as Record<string, unknown>;
        if (folder && manifest.id !== folder) fail("layout");
      } else if (images.has(entry)) files.set(entry.parts.at(-1)!, data.slice());
    }
    if (!manifest) fail("manifest");
    return { manifest, files };
  } catch (error) {
    checkAbort(signal);
    if (error instanceof AvatarZipError) throw error;
    return fail("corrupt");
  }
}

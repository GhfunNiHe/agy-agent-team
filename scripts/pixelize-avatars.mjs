#!/usr/bin/env node
import { constants, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ACTIVITY_STATES = [
  'idle',
  'thinking',
  'reading',
  'coding',
  'running_cmd',
  'messaging',
  'blocked',
  'completed',
  'error',
];

const KNOWN_AVATARS = {
  gemini: { label: 'Gemini 娘', accent: '#4285F4' },
  claude: { label: 'Claude 娘', accent: '#D97757' },
  openai: { label: 'GPT 娘', accent: '#10A37F' },
  deepseek: { label: 'DeepSeek 娘', accent: '#4D6BFE' },
  glm: { label: 'GLM 娘', accent: '#7C3AED' },
  qwen: { label: 'Qwen 娘', accent: '#6366F1' },
  default: { label: 'Agent 娘', accent: '#94A3B8' },
};

const AUTO_ACCENTS = [
  '#4285F4',
  '#D97757',
  '#10A37F',
  '#4D6BFE',
  '#7C3AED',
  '#6366F1',
  '#94A3B8',
];

const DEFAULT_SIZE = 64;
const DEFAULT_PALETTE = 48;
const MIN_SIZE = 8;
const MAX_SIZE = 128;
const MIN_PALETTE = 2;
const MAX_PALETTE = 64;
const MAX_OUTPUT_BYTES = 96 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 64;
const BASE_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63})\.(png|jpe?g|webp)$/;
const SPRITE_PATTERN = /^([a-z0-9][a-z0-9_-]{0,63})-([a-z][a-z_]*)\.(png|jpe?g|webp)$/;

const HELP = [
  'Usage: node scripts/pixelize-avatars.mjs --input <dir> [--output <dir> | --global] [--size <px>] [--palette <n>]',
  '',
  'Converts raw avatar images into deterministic pixel-art PNGs and updates avatars.json.',
  '',
  'Options:',
  '  --input <dir>    Directory containing <key>.png and optional <key>-<state>.png sources (required).',
  '  --output <dir>   Output directory. Defaults to <cwd>/.agent-team/avatars.',
  '  --global         Write to ~/.gemini/config/agent-team/avatars (cannot be combined with --output).',
  '  --size <px>      Output square size, 8..128. Default 64.',
  '  --palette <n>    Palette color count, 2..64. Default 48.',
  '  --help, -h       Show this help.',
  '',
  'Sources:',
  '  <key>.png|jpg|jpeg|webp            Square portrait source.',
  '  <key>-<state>.png|jpg|jpeg|webp     Horizontal spritesheet; width must be frames × height, 2..16 frames.',
  '  States: idle, thinking, reading, coding, running_cmd, messaging, blocked, completed, error.',
  '  A spritesheet-only key derives its base portrait from the first frame of the first state.',
  '',
  'Outputs:',
  '  <key>.png, <key>-<state>.png and avatars.json only. Existing avatars.json keys that',
  '  are not regenerated are preserved. Invalid existing manifests abort without writing.',
].join('\n');

class CliError extends Error {}

function usageError(message) {
  return new CliError(message + '\nRun node scripts/pixelize-avatars.mjs --help for usage.');
}

function warn(message) {
  console.warn('pixelize-avatars: warning: ' + message);
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseInteger(value, flag, minimum, maximum) {
  if (!/^[0-9]+$/.test(value)) throw usageError('invalid value for ' + flag + ': ' + value);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw usageError('invalid value for ' + flag + ': ' + value + ' (expected ' + minimum + '..' + maximum + ')');
  }
  return parsed;
}

function parseArguments(argv) {
  const options = {
    input: null,
    output: null,
    global: false,
    size: DEFAULT_SIZE,
    palette: DEFAULT_PALETTE,
    help: false,
  };
  let index = 0;
  while (index < argv.length) {
    const raw = argv[index];
    index += 1;
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    let flag = raw;
    let inline = null;
    const equals = raw.indexOf('=');
    if (raw.startsWith('--') && equals !== -1) {
      flag = raw.slice(0, equals);
      inline = raw.slice(equals + 1);
    }
    if (flag === '--global') {
      if (inline !== null) throw usageError('--global does not take a value');
      options.global = true;
      continue;
    }
    if (flag === '--input' || flag === '--output' || flag === '--size' || flag === '--palette') {
      let value = inline;
      if (value === null) {
        if (index >= argv.length) throw usageError('missing value for ' + flag);
        value = argv[index];
        index += 1;
      }
      if (value.length === 0 || value.startsWith('--')) throw usageError('missing value for ' + flag);
      if (flag === '--input') options.input = value;
      else if (flag === '--output') options.output = value;
      else if (flag === '--size') options.size = parseInteger(value, '--size', MIN_SIZE, MAX_SIZE);
      else options.palette = parseInteger(value, '--palette', MIN_PALETTE, MAX_PALETTE);
      continue;
    }
    throw usageError('unknown argument: ' + raw);
  }
  return options;
}

function resolveOptions(options) {
  if (options.input === null) throw usageError('--input is required');
  if (options.global && options.output !== null) {
    throw usageError('--global and --output cannot be combined');
  }
  const input = path.resolve(options.input);
  let output;
  if (options.global) {
    const home = homedir();
    if (home.length === 0) throw new CliError('cannot resolve the home directory');
    output = path.join(home, '.gemini', 'config', 'agent-team', 'avatars');
  } else if (options.output !== null) {
    output = path.resolve(options.output);
  } else {
    output = path.join(process.cwd(), '.agent-team', 'avatars');
  }
  return {
    input,
    output,
    size: options.size,
    palette: options.palette,
  };
}

async function lstatOptional(filePath) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Base root every refused path is expressed against, as long as possible. */
function baseRoot() {
  return path.parse(homedir()).root === path.parse(process.cwd()).root
    ? homedir()
    : fileURLToPath(new URL('.', import.meta.url));
}

/** Realpath of the deepest existing ancestor that can still be checked. */
async function realRootOf(root) {
  let current = path.resolve(root);
  while (true) {
    try {
      return await fs.realpath(current);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * Refuses symlinks on the relative part of a path only.
 *
 * macOS links /tmp, /var, /Users and the checkout directory itself, so
 * walking from the filesystem root raised false alarms on perfectly normal
 * paths. Only the base root is realpathed; everything below it is still
 * lstat-ed, so a planted link between the base and the avatar is refused.
 */
async function assertNoSymlinkPath(target) {
  const resolved = path.resolve(target);
  const base = baseRoot();
  const relative = path.relative(await realRootOf(base), resolved);
  if (relative === '') return;
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CliError('refusing a path outside ' + base + ': ' + resolved);
  }
  let current = base;
  for (const segment of relative.split(path.sep).filter((segment) => segment.length > 0)) {
    current = path.join(current, segment);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new CliError('cannot inspect ' + current + ': ' + message(error));
    }
    if (info.isSymbolicLink()) throw new CliError('refusing to follow symbolic link: ' + current);
    if (!info.isDirectory()) throw new CliError('not a directory: ' + current);
  }
}

let sharpModule = null;
const SHARP_HINT =
  'pixelize-avatars: 未安装 sharp，无法生成像素头像。请运行 npm install sharp（或重新执行 npm ci）后再试；' +
  '如果不打算生成像素头像，可以忽略这条提示。';

/** Loads sharp lazily so a missing optional dependency is a hint, not a crash. */
async function loadSharp() {
  if (sharpModule !== null) return sharpModule;
  try {
    const loaded = await import('sharp');
    sharpModule = loaded.default ?? loaded;
    return sharpModule;
  } catch (error) {
    throw new CliError(SHARP_HINT + ' (' + message(error) + ')');
  }
}

async function ensureOutputDirectory(outputDirectory) {
  await assertNoSymlinkPath(outputDirectory);
  try {
    await fs.mkdir(outputDirectory, { recursive: true });
  } catch (error) {
    throw new CliError('cannot create output directory ' + outputDirectory + ': ' + message(error));
  }
  const info = await lstatOptional(outputDirectory);
  if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
    throw new CliError('output path is not a real directory: ' + outputDirectory);
  }
}

async function readSafeFile(filePath, maxBytes, label) {
  let before;
  try {
    before = await fs.lstat(filePath);
  } catch (error) {
    throw new CliError('cannot read ' + label + ': ' + message(error));
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new CliError(label + ' is not a regular file');
  }
  if (before.nlink > 1) throw new CliError(label + ' is hard-linked; refusing to read it');
  if (before.size > maxBytes) throw new CliError(label + ' is too large');
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let handle = null;
  try {
    handle = await fs.open(filePath, constants.O_RDONLY | noFollow);
    const after = await handle.stat();
    if (!after.isFile() || after.nlink > 1) throw new CliError(label + ' is not a regular file');
    if (after.size > maxBytes) throw new CliError(label + ' is too large');
    if (after.dev !== before.dev) throw new CliError(label + ' changed while reading');
    if (before.ino !== 0 && after.ino !== before.ino) throw new CliError(label + ' changed while reading');
    const data = await handle.readFile();
    if (data.length > maxBytes) throw new CliError(label + ' is too large');
    return data;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeManifestKey(key) {
  return /^[a-z0-9][a-z0-9:_-]{0,63}$/.test(key);
}

function isSafeSourceName(name) {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > 128) return false;
  if (name !== path.basename(name) || name.startsWith('.')) return false;
  if (name.includes('..') || name.includes(':')) return false;
  if (!name.endsWith('.png')) return false;
  return /^[A-Za-z0-9._-]+$/.test(name);
}

function isAccent(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

function validateManifestEntry(entry) {
  if (!isPlainObject(entry)) throw new CliError('existing manifest contains a non-object avatar entry');
  if (typeof entry.label !== 'string' || entry.label.trim().length === 0) {
    throw new CliError('existing manifest contains an avatar without a label');
  }
  if (!isAccent(entry.accent)) throw new CliError('existing manifest contains an invalid avatar accent');
  if (entry.mode !== 'single' && entry.mode !== 'spritesheet') {
    throw new CliError('existing manifest contains an invalid avatar mode');
  }
  if (!isSafeSourceName(entry.src)) throw new CliError('existing manifest contains an unsafe avatar source');
  if (entry.sprites !== undefined) {
    if (!isPlainObject(entry.sprites) || Object.keys(entry.sprites).length === 0) {
      throw new CliError('existing manifest contains invalid sprites');
    }
    for (const state of Object.keys(entry.sprites)) {
      if (!ACTIVITY_STATES.includes(state)) {
        throw new CliError('existing manifest contains an unknown sprite state');
      }
      const sprite = entry.sprites[state];
      if (!isPlainObject(sprite)) throw new CliError('existing manifest contains an invalid sprite');
      if (!isSafeSourceName(sprite.src)) throw new CliError('existing manifest contains an unsafe sprite source');
      if (!Number.isInteger(sprite.frames) || sprite.frames < 2 || sprite.frames > 16) {
        throw new CliError('existing manifest contains an invalid sprite frame count');
      }
      if (typeof sprite.fps !== 'number' || !Number.isFinite(sprite.fps) || sprite.fps < 1 || sprite.fps > 30) {
        throw new CliError('existing manifest contains an invalid sprite fps');
      }
    }
  }
  if (entry.mode === 'spritesheet' && entry.sprites === undefined) {
    throw new CliError('existing manifest contains a spritesheet avatar without sprites');
  }
  if (entry.mode === 'single' && entry.sprites !== undefined) {
    throw new CliError('existing manifest contains sprites on a single-image avatar');
  }
  return entry;
}

function validateManifest(raw) {
  if (!isPlainObject(raw)) throw new CliError('existing manifest is invalid');
  let defaultSize = DEFAULT_SIZE;
  if (raw.defaultSize !== undefined) {
    if (!Number.isInteger(raw.defaultSize) || raw.defaultSize < MIN_SIZE || raw.defaultSize > MAX_SIZE) {
      throw new CliError('existing manifest contains an invalid defaultSize');
    }
    defaultSize = raw.defaultSize;
  }
  if (!isPlainObject(raw.mapping)) throw new CliError('existing manifest is missing its mapping');
  if (Object.keys(raw.mapping).length > MAX_MANIFEST_ENTRIES) {
    throw new CliError('existing manifest contains more than 64 avatars');
  }
  const mapping = {};
  for (const [key, entry] of Object.entries(raw.mapping)) {
    if (!isSafeManifestKey(key)) throw new CliError('existing manifest contains an invalid avatar key');
    mapping[key] = validateManifestEntry(entry);
  }
  return { defaultSize, mapping };
}

async function readExistingManifest(outputDirectory) {
  const manifestPath = path.join(outputDirectory, 'avatars.json');
  const stat = await lstatOptional(manifestPath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CliError('refusing to read existing manifest: not a regular file');
  }
  if (stat.size > MAX_MANIFEST_BYTES) throw new CliError('existing manifest is too large');
  let data;
  try {
    data = await readSafeFile(manifestPath, MAX_MANIFEST_BYTES, 'existing manifest');
  } catch (error) {
    throw new CliError('cannot read existing manifest: ' + message(error));
  }
  let parsed;
  try {
    parsed = JSON.parse(data.toString('utf8'));
  } catch {
    throw new CliError('existing manifest is not valid JSON');
  }
  return validateManifest(parsed);
}

async function scanSources(inputDirectory) {
  let names;
  try {
    names = await fs.readdir(inputDirectory);
  } catch (error) {
    throw new CliError('cannot read input directory: ' + message(error));
  }
  names.sort();
  const bases = new Map();
  const sprites = new Map();
  const claimed = new Map();
  for (const name of names) {
    const filePath = path.join(inputDirectory, name);
    let stat;
    try {
      stat = await fs.lstat(filePath);
    } catch (error) {
      throw new CliError('cannot inspect ' + name + ': ' + message(error));
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      warn('ignoring non-regular entry: ' + name);
      continue;
    }
    const spriteMatch = name.match(SPRITE_PATTERN);
    if (spriteMatch !== null && ACTIVITY_STATES.includes(spriteMatch[2])) {
      const key = spriteMatch[1];
      const state = spriteMatch[2];
      const outputName = key + '-' + state + '.png';
      claimOutput(claimed, outputName, name);
      let states = sprites.get(key);
      if (states === undefined) {
        states = new Map();
        sprites.set(key, states);
      }
      if (states.has(state)) throw new CliError('duplicate spritesheet source for ' + key + ' ' + state);
      states.set(state, { name, filePath });
      continue;
    }
    const baseMatch = name.match(BASE_PATTERN);
    if (baseMatch !== null) {
      const key = baseMatch[1];
      const outputName = key + '.png';
      claimOutput(claimed, outputName, name);
      if (bases.has(key)) throw new CliError('duplicate base image for avatar key ' + key);
      bases.set(key, { name, filePath });
      continue;
    }
    warn('ignoring unsupported file: ' + name);
  }
  return { bases, sprites };
}

function claimOutput(claimed, outputName, sourceName) {
  const existing = claimed.get(outputName);
  if (existing !== undefined) {
    throw new CliError('duplicate output ' + outputName + ' from ' + existing + ' and ' + sourceName);
  }
  claimed.set(outputName, sourceName);
}

function pngOptions(palette) {
  return {
    compressionLevel: 9,
    palette: true,
    colours: palette,
    dither: 0,
  };
}

async function renderSquare(buffer, options) {
  return (await loadSharp())(buffer)
    .rotate()
    .resize(options.size, options.size, { fit: 'cover', position: 'centre', kernel: 'nearest' })
    .png(pngOptions(options.palette))
    .toBuffer();
}

function orientedDimensions(metadata) {
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const orientation = metadata.orientation ?? 1;
  return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
}

async function renderSheet(buffer, options) {
  const metadata = await (await loadSharp())(buffer).metadata();
  const dimensions = orientedDimensions(metadata);
  if (dimensions.width < 1 || dimensions.height < 1) throw new CliError('image has no pixels');
  if (dimensions.width % dimensions.height !== 0) {
    throw new CliError('spritesheet width must be an exact multiple of its height');
  }
  const frames = dimensions.width / dimensions.height;
  if (!Number.isInteger(frames) || frames < 2 || frames > 16) {
    throw new CliError('spritesheet must contain between 2 and 16 frames');
  }
  const width = options.size * frames;
  const output = await (await loadSharp())(buffer)
    .rotate()
    .resize({ width, height: options.size, fit: 'fill', kernel: 'nearest' })
    .png(pngOptions(options.palette))
    .toBuffer();
  return { buffer: output, frames };
}

function assertOutputSize(buffer, name) {
  if (buffer.length > MAX_OUTPUT_BYTES) {
    throw new CliError('output ' + name + ' exceeds the 96 KiB PNG cap');
  }
}

function knownAvatar(key) {
  return Object.prototype.hasOwnProperty.call(KNOWN_AVATARS, key) ? KNOWN_AVATARS[key] : undefined;
}

function autoAccent(key) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AUTO_ACCENTS[hash % AUTO_ACCENTS.length];
}

async function processAvatars(bases, sprites, options) {
  const files = new Map();
  const mapping = {};
  const baseKeys = [...bases.keys()];
  const spriteKeys = [...sprites.keys()];
  const keys = [...new Set([...baseKeys, ...spriteKeys])].sort();
  for (const key of keys) {
    const baseSource = bases.get(key);
    const stateSources = sprites.get(key);
    let baseBuffer = null;
    if (baseSource !== undefined) {
      let sourceBuffer = null;
      try {
        sourceBuffer = await readSafeFile(baseSource.filePath, MAX_SOURCE_BYTES, baseSource.name);
      } catch (error) {
        warn('skipping base image ' + baseSource.name + ': ' + message(error));
      }
      if (sourceBuffer !== null) {
        try {
          baseBuffer = await renderSquare(sourceBuffer, options);
          assertOutputSize(baseBuffer, key + '.png');
        } catch (error) {
          warn('skipping base image ' + baseSource.name + ': ' + message(error));
          baseBuffer = null;
        }
      }
    }
    const spriteEntries = {};
    const spriteFiles = new Map();
    const sheetBuffers = new Map();
    if (stateSources !== undefined) {
      for (const state of ACTIVITY_STATES) {
        const source = stateSources.get(state);
        if (source === undefined) continue;
        let sourceBuffer = null;
        try {
          sourceBuffer = await readSafeFile(source.filePath, MAX_SOURCE_BYTES, source.name);
        } catch (error) {
          warn('skipping spritesheet ' + source.name + ': ' + message(error));
          continue;
        }
        try {
          const rendered = await renderSheet(sourceBuffer, options);
          const outputName = key + '-' + state + '.png';
          assertOutputSize(rendered.buffer, outputName);
          spriteFiles.set(outputName, rendered.buffer);
          sheetBuffers.set(state, rendered.buffer);
          spriteEntries[state] = {
            src: outputName,
            frames: rendered.frames,
            fps: 6,
          };
        } catch (error) {
          warn('skipping spritesheet ' + source.name + ': ' + message(error));
        }
      }
    }
    if (baseBuffer === null && sheetBuffers.size > 0) {
      let firstState = null;
      for (const state of ACTIVITY_STATES) {
        if (sheetBuffers.has(state)) {
          firstState = state;
          break;
        }
      }
      if (firstState !== null) {
        try {
          baseBuffer = await (await loadSharp())(sheetBuffers.get(firstState))
            .extract({ left: 0, top: 0, width: options.size, height: options.size })
            .png(pngOptions(options.palette))
            .toBuffer();
          assertOutputSize(baseBuffer, key + '.png');
        } catch (error) {
          warn('cannot derive base image for ' + key + ': ' + message(error));
          baseBuffer = null;
        }
      }
    }
    if (baseBuffer === null) {
      if (stateSources !== undefined) warn('skipping avatar key ' + key + ': no usable images');
      continue;
    }
    files.set(key + '.png', baseBuffer);
    for (const [name, buffer] of spriteFiles) files.set(name, buffer);
    const known = knownAvatar(key);
    const label = known !== undefined ? known.label : key;
    const accent = known !== undefined ? known.accent : autoAccent(key);
    const entry = {
      label,
      accent,
      mode: spriteFiles.size > 0 ? 'spritesheet' : 'single',
      src: key + '.png',
    };
    if (spriteFiles.size > 0) entry.sprites = spriteEntries;
    mapping[key] = entry;
  }
  return { files, mapping };
}

async function writeAtomic(filePath, buffer) {
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const tempPath = path.join(
    directory,
    '.' + baseName + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp',
  );
  let handle = null;
  try {
    handle = await fs.open(tempPath, 'wx', 0o644);
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    const existing = await lstatOptional(filePath);
    if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new CliError('refusing to overwrite non-regular file: ' + filePath);
    }
    if (existing !== null && existing.nlink > 1) {
      throw new CliError('refusing to overwrite hard-linked file: ' + filePath);
    }
    try {
      await fs.rename(tempPath, filePath);
    } catch (error) {
      throw new CliError('cannot atomically replace ' + filePath + ': ' + message(error));
    }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  const options = resolveOptions(parseArguments(argv));
  await loadSharp();
  await assertNoSymlinkPath(options.input);
  const inputStat = await lstatOptional(options.input);
  if (inputStat === null) throw new CliError('input directory does not exist: ' + options.input);
  if (inputStat.isSymbolicLink() || !inputStat.isDirectory()) {
    throw new CliError('input path is not a directory: ' + options.input);
  }
  await assertNoSymlinkPath(options.output);
  const existing = await readExistingManifest(options.output);
  const sources = await scanSources(options.input);
  if (sources.bases.size === 0 && sources.sprites.size === 0) {
    throw new CliError('no avatar sources were found in ' + options.input);
  }
  const generated = await processAvatars(sources.bases, sources.sprites, options);
  if (Object.keys(generated.mapping).length === 0) {
    throw new CliError('no usable avatar images were produced');
  }
  const preservedKeys = existing === null
    ? []
    : Object.keys(existing.mapping).filter((key) => generated.mapping[key] === undefined);
  if (existing !== null && preservedKeys.length > 0 && existing.defaultSize !== options.size) {
    throw new CliError(
      'existing manifest uses defaultSize ' +
        existing.defaultSize +
        '; rerun with --size ' +
        existing.defaultSize +
        ' or regenerate all keys',
    );
  }
  const merged = {};
  const allKeys = [
    ...new Set([
      ...(existing === null ? [] : Object.keys(existing.mapping)),
      ...Object.keys(generated.mapping),
    ]),
  ].sort();
  if (allKeys.length > MAX_MANIFEST_ENTRIES) {
    throw new CliError('merged manifest contains more than 64 avatars');
  }
  for (const key of allKeys) {
    const generatedEntry = generated.mapping[key];
    merged[key] = generatedEntry !== undefined
      ? generatedEntry
      : existing.mapping[key];
  }
  const manifest = { defaultSize: options.size, mapping: merged };
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(manifestJson, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new CliError('merged manifest exceeds the 128 KiB cap');
  }
  await ensureOutputDirectory(options.output);
  const names = [...generated.files.keys()].sort();
  for (const name of names) {
    await writeAtomic(path.join(options.output, name), generated.files.get(name));
  }
  await writeAtomic(path.join(options.output, 'avatars.json'), Buffer.from(manifestJson, 'utf8'));
  console.log(
    'pixelize-avatars: wrote ' + names.length + ' PNGs and avatars.json to ' + options.output,
  );
}

main().catch((error) => {
  console.error('pixelize-avatars: ' + message(error));
  process.exitCode = 1;
});

#!/usr/bin/env node
// Dictionary values must be plain string literals, not computed expressions.
// Batch protocol: copy the trusted { entries: [...] } source manifest, adding
// only translation (required) and compactTranslation (optional) to each row.
// Read-only anchors include all original fields, including optional limits and
// allowCompactOverride. --anchors always points to the unmodified source.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const i18n = new URL('../mcp-server/ui/i18n/', import.meta.url);
const keyPattern = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;
const paramPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const issues = [];
const fail = (where, message) => issues.push(`${where}: ${message}`);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// A small lexer for the exported string tables. Don't import or evaluate the
// locale TS: an object evaluated at runtime has already lost duplicate keys.
function* tokens(source) {
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\r\n]|\\(?:\r\n|[\s\S]))*'|[A-Za-z_$][\w$]*|[\s\S]/gyu;
  for (let match; (match = token.exec(source)) !== null;) {
    const text = match[0];
    if (/^\s|^\/\//u.test(text) || text.startsWith('/*')) continue;
    yield text;
  }
}

function stringLiteral(token) {
  if (!token || token.length < 2 || !['"', "'"].includes(token[0])) throw new Error('expected a quoted string literal');
  const escape = /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[^]))/gu;
  const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', "'": "'", '"': '"', '/': '/', '\\': '\\' };
  return token.slice(1, -1).replace(escape, (_, point, unit, byte, single) => {
    if (point ?? unit ?? byte) return String.fromCodePoint(Number.parseInt(point ?? unit ?? byte, 16));
    if (/^[\r\n]/u.test(single)) return '';
    if (Object.hasOwn(escapes, single)) return escapes[single];
    throw new Error(`unsupported string-literal escape \\${single}`);
  });
}

function tables(source, names, file) {
  const iterator = tokens(source);
  const next = () => iterator.next().value;
  const result = new Map();
  let previous;
  for (let part = next(); part !== undefined; part = next()) {
    if (previous !== 'export' || part !== 'const') {
      previous = part;
      continue;
    }
    previous = undefined;
    const name = next();
    if (!names.includes(name)) continue;
    try {
      if (result.has(name)) throw new Error('duplicate table declaration');
      let after = next();
      if (after === ':') {
        do { after = next(); } while (after !== undefined && !['=', '{', ';', 'export'].includes(after));
      }
      if (after !== '=' || next() !== '{') throw new Error('expected an object literal');
      const entries = new Map();
      for (let prop = next(); prop !== '}'; prop = next()) {
        const key = /^[A-Za-z_$][\w$]*$/u.test(prop ?? '') ? prop : stringLiteral(prop);
        if (!keyPattern.test(key)) throw new Error(`invalid key ${JSON.stringify(key)}`);
        if (next() !== ':') throw new Error(`${key}: expected ':'`);
        const value = stringLiteral(next());
        if (entries.has(key)) fail(`${file} ${name}`, `duplicate key ${key}`);
        entries.set(key, value);
        const separator = next();
        if (separator === '}') break;
        if (separator !== ',') throw new Error(`${key}: expected ',' or '}' after string literal`);
      }
      result.set(name, entries);
    } catch (error) {
      fail(`${file} ${name}`, error.message);
    }
  }
  return result;
}

function sameKeys(expected, actual, label) {
  for (const key of expected.keys()) if (!actual.has(key)) fail(label, `missing key ${key}`);
  for (const key of actual.keys()) if (!expected.has(key)) fail(label, `unexpected key ${key}`);
}

function placeholders(text, label) {
  if (/%(?:\d+\$)?[-+.#0-9]*[sdifjoOcuxX]/u.test(text)) fail(label, 'illegal printf placeholder; use {param}');
  const params = new Set();
  for (const match of text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}|[{}]/gu)) {
    if (match[1] === undefined) fail(label, 'illegal placeholder syntax; use {param}');
    else params.add(match[1]);
  }
  return [...params].sort();
}

function inspectText(text, label) {
  if (/<(?:\/?[a-z][\w:.-]*(?=[\s/>]|$)|[!?])/iu.test(text)) fail(label, 'HTML tags or markup are not allowed');
  if (!text.trim()) fail(label, 'translation text cannot be empty');
  return placeholders(text, label);
}

function containsTerm(text, term) {
  const literal = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_])${literal}(?![A-Za-z0-9_])`, 'u').test(text);
}

function verifyTranslation(source, target, params, label, glossary, compactOverride = false) {
  const targetParams = inspectText(target, label);
  if (!isDeepStrictEqual(params, targetParams)) {
    fail(label, `placeholder mismatch: expected ${JSON.stringify(params)}, received ${JSON.stringify(targetParams)}`);
  }
  for (const term of glossary.doNotTranslate) {
    if (containsTerm(source, term) && !containsTerm(target, term)) fail(label, `A-class term must retain ${JSON.stringify(term)}`);
  }
  if (!compactOverride) {
    for (const [zh, en] of Object.entries(glossary.exactMap)) {
      if (source.includes(zh) && (source.trim() === zh ? target.trim() !== en : !containsTerm(target, en))) {
        fail(label, `B-class term ${zh} must use ${JSON.stringify(en)}`);
      }
    }
  }
}

async function verifyLocales(glossary) {
  const [zhFile, enFile] = await Promise.all(['zh-CN.ts', 'en.ts'].map((file) => readFile(new URL(`locales/${file}`, i18n), 'utf8')));
  const zh = tables(zhFile, ['ZH_CN'], 'zh-CN.ts').get('ZH_CN');
  const enTables = tables(enFile, ['EN', 'COMPACT_EN', 'COMPACT_TERM_OVERRIDES'], 'en.ts');
  const en = enTables.get('EN');
  if (!zh?.size || !en?.size) {
    fail('locales', 'ZH_CN and EN must both be non-empty string tables');
    return 0;
  }
  const compact = enTables.get('COMPACT_EN') ?? new Map();
  const overrides = enTables.get('COMPACT_TERM_OVERRIDES') ?? new Map();
  sameKeys(zh, en, 'EN');
  for (const key of compact.keys()) if (!zh.has(key)) fail('COMPACT_EN', `unexpected key ${key}`);
  for (const [key, reason] of overrides) {
    if (!compact.has(key) || !reason.trim()) fail('COMPACT_TERM_OVERRIDES', `${key}: needs a compact entry and a non-empty reason`);
  }
  for (const [key, source] of zh) {
    const params = inspectText(source, `zh-CN ${key}`);
    if (en.has(key)) verifyTranslation(source, en.get(key), params, `en ${key}`, glossary);
    if (compact.has(key)) verifyTranslation(source, compact.get(key), params, `compact en ${key}`, glossary, overrides.has(key));
  }
  return zh.size;
}

function rows(doc, label) {
  const result = new Map();
  if (!object(doc) || !Array.isArray(doc.entries) || doc.entries.length === 0) {
    fail(label, 'expected an object with a non-empty entries array');
    return result;
  }
  for (const [index, row] of doc.entries.entries()) {
    if (!object(row) || typeof row.key !== 'string' || !keyPattern.test(row.key)) {
      fail(label, `entries[${index}]: missing or invalid key`);
    } else if (result.has(row.key)) {
      fail(label, `duplicate key ${row.key}`);
    } else {
      result.set(row.key, row);
    }
  }
  return result;
}

function inspectAnchors(row, label) {
  const { source, placeholders: declared, uiSlot, context, sec002a, maxChars, compactMaxChars, allowCompactOverride } = row;
  for (const [field, value] of Object.entries({ source, uiSlot, context })) {
    if (typeof value !== 'string' || !value.trim()) fail(label, `${field}: expected a non-empty string`);
  }
  if (typeof sec002a !== 'boolean') fail(label, 'sec002a: expected a boolean');
  if (allowCompactOverride !== undefined && typeof allowCompactOverride !== 'boolean') fail(label, 'allowCompactOverride: expected a boolean');
  for (const [field, value] of Object.entries({ maxChars, compactMaxChars })) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) fail(label, `${field}: expected a positive integer`);
  }
  const actual = typeof source === 'string' ? inspectText(source, label) : [];
  if (!Array.isArray(declared) || declared.some((param) => typeof param !== 'string' || !paramPattern.test(param))
      || !isDeepStrictEqual([...declared].sort(), actual)) {
    fail(label, `placeholders anchor must equal ${JSON.stringify(actual)}`);
  }
  return actual;
}

function checkBudget(key, text, limit, field) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return;
  const len = [...text].length;
  if (len > limit) fail(`batch ${key}`, `${field} overflow (len=${len}, max=${limit}, overBy=${len - limit})`);
}

async function verifyBatch(batchPath, anchorPath, glossary) {
  const [doc, anchors] = await Promise.all([batchPath, anchorPath].map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
  const expected = rows(anchors, 'anchors');
  const actual = rows(doc, 'batch');
  sameKeys(expected, actual, 'batch');
  if (object(doc) && object(anchors)) {
    const { entries: _actual, ...actualHeader } = doc;
    const { entries: _expected, ...expectedHeader } = anchors;
    if (!isDeepStrictEqual(actualHeader, expectedHeader)) fail('batch', 'read-only manifest fields changed');
  }
  for (const [key, original] of expected) {
    const label = `batch ${key}`;
    const params = inspectAnchors(original, `anchors ${key}`);
    if (Object.hasOwn(original, 'translation') || Object.hasOwn(original, 'compactTranslation')) {
      fail(`anchors ${key}`, 'trusted source rows cannot contain translation fields');
    }
    if (!actual.has(key)) continue;
    const { translation, compactTranslation, ...returned } = actual.get(key);
    for (const field of new Set([...Object.keys(original), ...Object.keys(returned)])) {
      if (!Object.hasOwn(original, field) || !Object.hasOwn(returned, field) || !isDeepStrictEqual(original[field], returned[field])) {
        fail(label, `read-only anchor ${field} changed`);
      }
    }
    if (typeof original.source !== 'string') continue;
    if (typeof translation !== 'string') fail(label, 'translation must be a string');
    else {
      verifyTranslation(original.source, translation, params, label, glossary);
      checkBudget(key, translation, original.maxChars, 'maxChars');
    }
    if (compactTranslation !== undefined) {
      if (typeof compactTranslation !== 'string') fail(label, 'compactTranslation must be a string');
      else {
        verifyTranslation(original.source, compactTranslation, params, `${label} (compact)`, glossary, original.allowCompactOverride === true);
        checkBudget(key, compactTranslation, original.compactMaxChars, 'compactMaxChars');
      }
    } else {
      // An omitted compact variant displays standard text at runtime.
      if (typeof translation === 'string') checkBudget(key, translation, original.compactMaxChars, 'compactMaxChars (standard fallback)');
    }
  }
  return expected.size;
}

async function main() {
  const { values } = parseArgs({ options: { batch: { type: 'string' }, anchors: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: node scripts/verify-i18n.mjs [--batch <returned.json> [--anchors <original.json>]]\n'
      + 'Without --batch, check repository locale tables. For a batch, keep the original manifest unchanged.\n'
      + 'Default anchor: <name>.translated.json → <name>.json, or <name>.json → <name>.source.json.');
    return;
  }
  if (values.anchors !== undefined && values.batch === undefined) throw new Error('--anchors requires --batch');
  const glossary = JSON.parse(await readFile(new URL('glossary.json', i18n), 'utf8'));
  let count;
  if (values.batch === undefined) {
    count = await verifyLocales(glossary);
  } else {
    const batch = values.batch;
    const anchor = values.anchors ?? (batch.endsWith('.translated.json')
      ? batch.replace(/\.translated\.json$/u, '.json') : batch.replace(/(?:\.json)?$/u, '.source.json'));
    if (resolve(batch) === resolve(anchor)) throw new Error('the returned batch and trusted original must be different files');
    count = await verifyBatch(batch, anchor, glossary);
  }
  if (issues.length > 0) {
    console.error(`i18n verification failed (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`i18n verified: ${count} ${values.batch === undefined ? 'locale keys' : 'batch entries'}.`);
  }
}

main().catch((error) => {
  // Display the filename for I/O errors, but not malformed JSON contents.
  const label = error instanceof SyntaxError ? 'a JSON input is not valid JSON' : error.message;
  console.error(`i18n verification failed: ${label}`);
  process.exitCode = 1;
});

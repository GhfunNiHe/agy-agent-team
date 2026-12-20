// Synthetic ZIP/PNG bytes only: never open an archive or an image from outside this fixture.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { transform } from "esbuild";

const dictionaries = new Map();

// Optional override for the browser smoke runs. Leave the display preference alone by default.
export const smokeLocale = process.env.SMOKE_LOCALE;
export async function setSmokeLocale({ frame, set, wait }) {
  if (!smokeLocale) return;
  assert(["en", "zh-CN"].includes(smokeLocale), "SMOKE_LOCALE must be en or zh-CN");
  await set("#display-language", smokeLocale);
  await wait(() => frame(lang => d.documentElement.lang === lang, smokeLocale), `display language ${smokeLocale}`);
}

// Copy assertions use the current browser locale. Actions still use DOM IDs and attributes.
export async function smokeCopy(frame) {
  const locale = await frame(() => d.documentElement.lang) === "en" ? "en" : "zh-CN";
  if (!dictionaries.has(locale)) {
    dictionaries.set(locale, (async () => {
      const input = await readFile(new URL(`../mcp-server/ui/i18n/locales/${locale}.ts`, import.meta.url), "utf8");
      const { code } = await transform(input, { loader: "ts", format: "esm" });
      const exports = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
      return locale === "en" ? exports.EN : exports.ZH_CN;
    })());
  }
  const dictionary = await dictionaries.get(locale);
  return (key, params = {}) => {
    assert(Object.hasOwn(dictionary, key), `Unknown smoke copy key: ${key}`);
    return dictionary[key].replace(/\{(\w+)\}/g, (whole, name) => Object.hasOwn(params, name) ? String(params[name]) : whole);
  };
}

const KiB = 1024;
const rpc = step => `team_ui_avatar_import_${step}`;
const missing = null;
const id = "synthetic-zip-skin";
const alias = "synthetic-zip-model";
const pick = "#avatar-zip-pick";
const zipStatus = "#avatar-zip-status";
const cancel = "#avatar-zip-cancel";
const overwrite = "#avatar-zip-overwrite";
const activePack = "#avatar-active-pack";
const effective = "#avatar-effective-label";
const overrideNotice = "#avatar-override-notice";
const clearOverride = "#avatar-clear-override";
const overrideConfirmBox = "#avatar-override-confirm-box";
const overrideConfirm = "#avatar-override-confirm";
const overrideCancel = "#avatar-override-cancel";
const deletePack = "#avatar-pack-delete";
const deleteDialog = "#avatar-pack-delete-confirm";
const deleteStatus = "#avatar-pack-delete-status";
const preview = "#avatar-pack-preview .as-preview-avatar";

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length, 0);
  bytes.write(type, 4, "ascii");
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, bytes.length - 4)), bytes.length - 4);
  return bytes;
}

function png({ width = 2, height = 2, color = [240, 90, 10], pad = 0 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB, 8 bits per channel.
  const rowBytes = 1 + width * 3;
  const image = Buffer.alloc(height * rowBytes); // Filter 0 for every row.
  for (let row = 0; row < height; row++) {
    for (let x = 0; x < width; x++) image.set(color, row * rowBytes + 1 + x * 3);
  }
  const chunks = [chunk("IHDR", ihdr), chunk("IDAT", deflateSync(image))];
  // Standards-compliant ancillary tEXt padding controls byte length independently of dimensions.
  if (pad) chunks.push(chunk("tEXt", Buffer.concat([Buffer.from("Comment" + String.fromCharCode(0)), Buffer.alloc(pad, 0x78)])));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), ...chunks, chunk("IEND")]);
}

function zip(entries) {
  const local = [], central = [];
  let offset = 0;
  for (const { name, data, method = 0 } of entries) {
    const filename = Buffer.from(name, "utf8");
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const payload = method === 8 ? deflateRawSync(bytes) : bytes;
    const fields = Buffer.alloc(26); // Shared version, UTF-8 flag, method, time/date, CRC, sizes, lengths.
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x0800, 2);
    fields.writeUInt16LE(method, 4);
    fields.writeUInt16LE(0x5821, 8); // 2024-01-01 DOS date.
    fields.writeUInt32LE(crc32(bytes), 10);
    fields.writeUInt32LE(payload.length, 14);
    fields.writeUInt32LE(bytes.length, 18);
    fields.writeUInt16LE(filename.length, 22);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    fields.copy(header, 4);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4);
    fields.copy(index, 6);
    index.writeUInt32LE(offset, 42);
    local.push(header, filename, payload);
    central.push(index, filename);
    offset += header.length + filename.length + payload.length;
  }
  const directory = Buffer.concat(central);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(entries.length, 8);
  footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(directory.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, footer]);
}

const avatar = (src, label) => ({ src, label, mode: "single", accent: "#2369A8" });
const pack = (packId, name, avatars, modelBindings) => ({
  schemaVersion: 2, id: packId, name, defaultSize: 64, displayMode: "portrait", rendering: "smooth", avatars, modelBindings,
});
const onlyPack = packId => pack(packId, "Synthetic skin", { imported: avatar("skin.png", "Synthetic imported") });
function archive(manifest, images, { wrapped = false, extras = [] } = {}) {
  const prefix = wrapped ? `${manifest.id}/` : "";
  return zip([
    { name: `${prefix}pack.json`, data: JSON.stringify(manifest), method: 8 },
    ...Object.entries(images).map(([name, data], index) => ({ name: prefix + name, data, method: index % 2 ? 8 : 0 })),
    { name: "__MACOSX/._pack.json", data: "ignored Mac metadata" },
    { name: `${prefix}NOTICE.txt`, data: "ignored synthetic notice", method: 8 },
    ...extras,
  ]);
}

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
async function optional(read) {
  try { return await read(); } catch (error) { if (error.code === "ENOENT") return missing; throw error; }
}
const readJson = path => optional(async () => JSON.parse(await readFile(path, "utf8")));
const imageHash = path => optional(async () => hash(await readFile(path)));

// Runs after the existing connection smoke; board B and its settings panel are already open.
export async function runZipFixtures(f, screenshotPath) {
  const { address, frame, click, clickText, visible, focus, key, set, wait, tool, calls, second, secondToken,
    dir, globalDir, delayReply, width, theme, screenshot, chooserCount } = f;
  const copy = await smokeCopy(frame);
  const dollName = copy("backend.avatarPack.chibi-doll.name");
  const workspace = dir(second);
  const roots = [workspace, globalDir, dir()];
  const packPath = (root, packId) => join(root, "avatar-packs", packId);
  const manifestAt = (root, packId) => readJson(join(packPath(root, packId), "pack.json"));
  const bindingsAt = root => readJson(join(root, "avatar-bindings.json"));
  const list = async path => (await optional(() => readdir(path)))?.sort() ?? [];
  const staging = async root => (await list(join(root, "avatar-packs"))).filter(name => name.startsWith(".staging-"));
  async function noStaging() {
    assert.deepEqual(await Promise.all(roots.map(staging)), [[], [], []], "temporary import staging survived");
  }
  const value = sel => frame(sel => $(sel)?.value, sel);
  const enabled = sel => frame(sel => shown($(sel)) && !$(sel).matches(":disabled"), sel);
  const done = (from, name) => wait(() => calls.slice(from).find(call => call.name === name && call.done), name);
  const steps = from => calls.slice(from).filter(call => call.name.startsWith(rpc("")));
  const status = (selector, text) => wait(() => frame((sel, text) => $(sel)?.textContent.includes(text), selector, text), text);
  const zipDetails = "#avatar-zip-details";
  const zipSummary = "#avatar-zip-details > summary";
  const idle = () => wait(() => enabled(pick), "ZIP picker ready");
  const openZipDetails = async () => {
    await wait(() => enabled(activePack), "avatar pack select ready");
    assert.equal(await frame((sel) => Boolean($(sel)) && !$(sel).open, zipDetails), true, "ZIP import section must be collapsed by default");
    assert.equal(await visible(pick), false, "ZIP picker must be hidden while collapsed");
    await click(zipSummary);
    await wait(() => frame((sel) => Boolean($(sel)?.open), zipDetails), "ZIP import section expanded");
    await idle();
  };
  const zipState = () => frame(() => ({
    text: $("#avatar-zip-status")?.textContent, error: $("#avatar-zip-status")?.matches(".as-error"),
    board: $("#board-trigger-label")?.textContent.trim(), pack: $("#avatar-active-pack")?.value,
    effective: $("#avatar-effective-label")?.textContent,
  }));
  const waitZip = async (from, name, check, label) => {
    try { await wait(check, label); } catch (cause) {
      throw Error(`${name}: ${cause.message}— ZIP ${JSON.stringify(await zipState())}, chooser events=${chooserCount()}, steps=${JSON.stringify(steps(from))}`, { cause });
    }
  };
  const openPicker = async () => {
    await idle();
    assert(await focus(pick), "ZIP picker must be keyboard-focusable");
    const chooserBefore = chooserCount();
    await key("Enter"); // Real activation; the CDP fixture intercepts the native file chooser.
    await wait(() => chooserCount() === chooserBefore + 1, `Page.fileChooserOpened (total ${chooserBefore})`);
  };
  const deliverZip = async (bytes, name) => {
    const selected = await frame((encoded, name) => {
      const input = $("#avatar-zip-file"), view = d.defaultView;
      if (!input || input.disabled) return false;
      const data = Uint8Array.from(view.atob(encoded), character => character.charCodeAt(0));
      const transfer = new view.DataTransfer();
      transfer.items.add(new view.File([data], name, { type: "application/zip" }));
      input.files = transfer.files;
      input.dispatchEvent(new view.Event("change", { bubbles: true }));
      return true;
    }, bytes.toString("base64"), `${name}.zip`);
    assert.equal(selected, true, `could not select synthetic ZIP ${name}`);
    assert.equal(await frame(() => $("#avatar-zip-file")?.files.length), 0, "picker must clear selection for retry");
  };
  const selectZip = async (bytes, name) => {
    const from = calls.length;
    await openPicker();
    await deliverZip(bytes, name);
    return from;
  };
  const importZip = async (bytes, name, batchCounts) => {
    const from = await selectZip(bytes, name);
    await waitZip(from, name, async () => {
      const state = await zipState();
      if (state.error) throw Error("Successful ZIP unexpectedly rejected");
      return state.text === copy("avatarSettings.importZip.setStatus4", { packId: id });
    }, "globally activated ZIP status");
    await idle();
    const trace = steps(from);
    assert.deepEqual(trace.map(c => [c.name, c.scope, c.done, c.ok]),
      [rpc("begin"), ...batchCounts.map(() => rpc("files")), rpc("commit")].map(name => [name, "global", true, true]));
    const batches = trace.filter(c => c.name === rpc("files"));
    assert.deepEqual(batches.map(c => c.fileCount), batchCounts);
    assert(batches.every(c => c.pngChars <= 300 * KiB && c.payloadBytes <= 352 * KiB), "ZIP upload exceeded IPC budget");
    await noStaging();
  };
  const rejectZip = async (bytes, name, expected = []) => {
    const from = await selectZip(bytes, name);
    await waitZip(from, name, async () => {
      const { error, text } = await zipState();
      return error && Boolean(text.trim());
    }, "ZIP rejection");
    await idle();
    assert.deepEqual(steps(from).map(c => [c.name, c.scope, c.done, c.ok, c.errorCode]),
      expected.map(([step, ok]) => [rpc(step), "global", true, ok, ok ? undefined : "TEAM_INVALID_ARGUMENT"]), name);
    await noStaging();
  };
  const readyOption = (selector, optionValue) => wait(() => frame((sel, value) => {
    const element = $(sel);
    return Boolean(element && !element.disabled && Array.from(element.options).some(option => option.value === value && !option.disabled));
  }, selector, optionValue), `option ${optionValue}`);
  const effectiveContains = text => wait(() => frame((sel, text) => $(sel)?.textContent.includes(text), effective, text), `effective ${text}`);
  const selectPack = async (key, name) => {
    await readyOption(activePack, key);
    await set(activePack, key);
    await effectiveContains(name);
  };
  const requestPack = async key => {
    await readyOption(activePack, key);
    await set(activePack, key);
    await wait(() => visible(overrideConfirmBox), "workspace override confirmation");
  };
  const previewHash = async (key, label, expected) => {
    const thumbnail = `.as-thumbnail[data-avatar-key=${JSON.stringify(key)}]`;
    await wait(() => visible(thumbnail), `thumbnail ${key}`);
    await click(thumbnail);
    const art = await wait(() => frame((sel, label) => {
      const image = $(sel + " img");
      if (!image?.complete || image.naturalWidth === 0 || !$("#avatar-pack-preview .as-preview-title")?.textContent.endsWith(label)) return false;
      return image.getAttribute("src");
    }, preview, label), `real decoded image for ${label}`);
    assert(art.startsWith("data:image/png;base64,"));
    assert.equal(hash(Buffer.from(art.slice("data:image/png;base64,".length), "base64")), hash(expected), "preview rendered the wrong PNG");
  };

  // The panel no longer exposes a scope selector, a second ZIP activation switch or explicit bindings.
  assert.equal(await frame(() => $("#board-trigger-label")?.textContent.trim()), "settings-b");
  await click("#settings-tab-appearance");
  await openZipDetails();
  assert.equal(await frame(() => ["#avatar-scope", "#avatar-zip-activate", "#avatar-browse-pack", "#avatar-bindings-save",
    "#avatar-upload", "#avatar-png", "#avatar-binding-preview"].filter(sel => $(sel)).length), 0, "removed avatar controls are still rendered");
  assert.deepEqual(await frame(() => {
    const input = $("#avatar-zip-file");
    return { nativeFile: input?.type === "file", acceptsZip: input?.accept.split(",").some(value => value.trim() === ".zip"),
      hidden: !shown(input), overwrite: $("#avatar-zip-overwrite")?.checked,
      destination: $("#avatar-zip-destination")?.textContent, offersSelect: Boolean($("#avatar-active-pack")) };
  }), { nativeFile: true, acceptsZip: true, hidden: true, overwrite: false,
    destination: copy("avatarSettings.updateBusy.zipDestinationTextContent"), offersSelect: true });
  assert((await value(activePack)).startsWith("builtin:"), "a fresh project must inherit the bundled pack");

  // An intercepted native picker cannot submit after its original board/token is gone.
  await openPicker();
  await click("#board-trigger");
  await clickText("#board-menu .board-option-name", "settings-a");
  await wait(() => frame(() => $("#board-trigger-label")?.textContent.trim() === "settings-a"), "switch boards while ZIP picker is open");
  const staleFrom = calls.length;
  const staleId = "zip-late-selection";
  const staleDelivered = await frame((encoded, name) => {
    const input = $("#avatar-zip-file"), view = d.defaultView; // May be hidden/disabled after the board switch.
    if (!input) return false;
    const data = Uint8Array.from(view.atob(encoded), character => character.charCodeAt(0));
    const transfer = new view.DataTransfer();
    transfer.items.add(new view.File([data], name, { type: "application/zip" }));
    input.files = transfer.files;
    input.dispatchEvent(new view.Event("change", { bubbles: true }));
    return true;
  }, archive(onlyPack(staleId), { "skin.png": png() }).toString("base64"), `${staleId}.zip`);
  assert.equal(staleDelivered, true, "stale picker input was removed instead of being exercised");
  assert.equal(steps(staleFrom).length, 0, "late file selection started an import in the new project");
  for (const root of roots) assert.equal(await manifestAt(root, staleId), missing);
  await noStaging();
  await click("#board-trigger");
  await clickText("#board-menu .board-option-name", "settings-b");
  await wait(() => frame(() => $("#board-trigger-label")?.textContent.trim() === "settings-b"), "restore ZIP fixture board");
  await click("#settings-tab-appearance");
  await openZipDetails();

  const firstArt = png({ pad: 116 * KiB });
  const modelArt = png({ pad: 116 * KiB, color: [10, 190, 80] });
  assert([firstArt, modelArt].every(bytes => bytes.length <= 128 * KiB));
  assert(firstArt.toString("base64").length + modelArt.toString("base64").length > 300 * KiB);
  const original = pack(id, "Synthetic ZIP skin", {
    imported: avatar("old.png", "Synthetic Lead"), "model-art": avatar("model.png", "Synthetic Model"),
  }, { aliases: { [alias]: "model-art" }, roles: { lead: "imported" } });
  await importZip(archive(original, { "old.png": firstArt, "model.png": modelArt }, { wrapped: true }), "global-wrapped", [1, 1]);
  assert.deepEqual(await list(packPath(globalDir, id)), ["model.png", "old.png", "pack.json"], "archive metadata must not be installed");
  const stored = await manifestAt(globalDir, id);
  assert.deepEqual([stored.id, stored.schemaVersion], [id, 2], "original v2 identity must be preserved");
  assert.deepEqual(stored.modelBindings, original.modelBindings);
  assert.equal((await bindingsAt(globalDir))?.activePackId, id, "ZIP must activate globally");
  assert.equal(await manifestAt(workspace, id), missing, "global ZIP leaked into the workspace");
  assert.equal(await manifestAt(dir(), id), missing, "global ZIP leaked to board A");
  await wait(async () => (await value(activePack)) === `global:${id}`, "new global pack selected in UI");
  await effectiveContains("Synthetic ZIP skin");
  await previewHash("imported", "Synthetic Lead", firstArt);
  await previewHash("model-art", "Synthetic Model", modelArt);
  await width(360); await theme("light");
  await wait(() => frame(() => d.documentElement.clientWidth === 360 && d.documentElement.dataset.theme === "light"), "ZIP success at 360 light");
  await frame(sel => $(sel)?.scrollIntoView({ block: "center" }), pick);
  assert.equal(await frame(() => $(".settings-body").scrollWidth <= $(".settings-body").clientWidth), true, "ZIP controls overflow at 360px");
  await screenshot(screenshotPath);
  await width(400); await theme("dark");

  const replacementArt = png({ color: [30, 40, 210] });
  const replacement = pack(id, "Synthetic replacement ZIP", { replaced: avatar("replacement.png", "Synthetic Replacement") }, { roles: { lead: "replaced" } });
  const replacementZip = archive(replacement, { "replacement.png": replacementArt });
  const conflict = await selectZip(replacementZip, "same-id");
  await status(zipStatus, copy("avatarSettings.importZip.setStatus6"));
  await idle();
  assert.deepEqual(steps(conflict).map(c => [c.name, c.done, c.ok, c.errorCode]), [[rpc("begin"), true, false, "TEAM_CONFLICT"]]);
  assert.equal((await manifestAt(globalDir, id)).name, original.name);
  assert.equal(await imageHash(join(packPath(globalDir, id), "old.png")), hash(firstArt));
  await noStaging();
  await set(overwrite, true);
  await importZip(replacementZip, "same-id", [1]); // Same virtual filename must work on retry.
  assert.equal((await manifestAt(globalDir, id)).name, replacement.name);
  assert.deepEqual((await list(packPath(globalDir, id))).filter(name => !name.startsWith(".")), ["pack.json", "replacement.png"], "old skin directory must be replaced, not merged");
  assert.equal(await frame(() => $("#avatar-zip-overwrite")?.checked), false, "successful overwrite must reset the checkbox");
  await previewHash("replaced", "Synthetic Replacement", replacementArt);

  const small = png();
  const corrupt = Buffer.from(small);
  corrupt[corrupt.length - 1] ^= 1; // Invalid PNG CRC, while ZIP CRC still correctly describes these bytes.
  const tooManyBytes = png({ pad: 128 * KiB });
  assert(tooManyBytes.length > 128 * KiB);
  const invalidImageTrace = [["begin", true], ["files", false], ["abort", true]];
  for (const [packId, data, expected] of [
    ["zip-missing-png", undefined, [["begin", true], ["abort", true]]],
    ["zip-invalid-png", corrupt, invalidImageTrace],
    ["zip-wide-png", png({ width: 513 }), invalidImageTrace],
    // indexZip() rejects any entry whose declared size exceeds MAX_ENTRY before the UI import starts.
    ["zip-oversize-png", tooManyBytes, []],
  ]) {
    await rejectZip(archive(onlyPack(packId), data ? { "skin.png": data } : {}), packId, expected);
    for (const root of roots) assert.equal(await manifestAt(root, packId), missing);
  }
  const pathPack = onlyPack("zip-path");
  for (const [name, path] of [["parent", "../zip-slip-canary.txt"], ["absolute", "/zip-absolute-canary.txt"],
    ["nested", "odd/nested/canary.txt"], ["metadata-parent", "__MACOSX/../zip-skip-canary.txt"]]) {
    await rejectZip(archive(pathPack, { "skin.png": small }, { extras: [{ name: path, data: "synthetic rejected path" }] }), `zip-path-${name}`);
  }
  for (const packId of ["builtin", "chibi-doll", "con"]) {
    await rejectZip(archive(onlyPack(packId), { "skin.png": small }), `reserved-${packId}`);
  }
  assert.equal((await bindingsAt(globalDir)).activePackId, id, "rejected ZIPs changed the active pack");
  assert.equal(await manifestAt(workspace, id), missing);

  const cancelled = "zip-cancelled";
  const gate = delayReply(rpc("begin"), "after");
  const cancelledFrom = await selectZip(archive(onlyPack(cancelled), { "skin.png": small }), cancelled);
  try {
    await wait(() => gate.used, "ZIP begin requested");
    await wait(async () => (await staging(globalDir)).length === 1, "ZIP begin staged before replying");
    await click(cancel);
  } finally { gate.release(); }
  await status(zipStatus, copy("avatarSettings.importZip.setStatus5"));
  await idle();
  assert.equal((await done(cancelledFrom, rpc("abort"))).ok, true);
  assert.deepEqual(steps(cancelledFrom).map(c => [c.name, c.scope, c.done, c.ok]),
    [rpc("begin"), rpc("abort")].map(name => [name, "global", true, true]), "late begin must abort without uploading or committing");
  assert.equal(await manifestAt(globalDir, cancelled), missing);
  await noStaging();

  // Legacy workspace selections and explicit bindings must still drive the UI; switching clears the override only after confirmation.
  await tool("team_ui_avatar_bindings_save", { view_token: secondToken, scope: "workspace", active_pack_id: id,
    bindings: { lead: "replaced" } });
  await click("#settings-tab-models");
  await click("#settings-tab-appearance");
  await idle();
  await effectiveContains(replacement.name);
  assert.equal(await visible(overrideNotice), true, "stale project selection must be announced");
  assert.equal(await visible(clearOverride), true, "project override must offer an explicit reset");
  assert.equal(await value(activePack), `global:${id}`, "project selection must inherit the global pack");
  await requestPack("builtin:chibi-doll");
  assert((await frame((sel) => $(sel)?.textContent, "#avatar-override-confirm-text")).includes(dollName));
  await click(overrideCancel);
  assert.equal(await visible(overrideConfirmBox), false);
  await effectiveContains(replacement.name);
  assert.equal((await bindingsAt(workspace))?.activePackId, id, "cancelled switch must preserve the project selection");
  await requestPack("builtin:chibi-doll");
  await click(overrideConfirm);
  await effectiveContains(dollName);
  await wait(() => frame((sel) => $(sel)?.hidden, overrideNotice), "override notice hidden");
  await wait(() => frame((sel) => $(sel)?.hidden, clearOverride), "override button hidden");
  const cleared = await bindingsAt(workspace);
  assert.equal(cleared?.activePackId, undefined, "confirmed switch must clear the project selection");
  assert.deepEqual(cleared?.bindings, { lead: "replaced" }, "explicit bindings must survive clearing the project selection");
  assert.equal((await bindingsAt(globalDir))?.activePackId, undefined, "bundled fallback must not keep a global selection");

  // Deleting the global pack falls back to the bundled skin and keeps explicit bindings, while the delete dialog stays cancellable.
  await selectPack(`global:${id}`, replacement.name);
  await wait(() => enabled(deletePack), "global skin delete available");
  const deleting = calls.length;
  await click(deletePack);
  assert.equal(await visible(`${deleteDialog}[open]`), true);
  await click("#avatar-pack-delete-cancel");
  assert.equal(await visible(`${deleteDialog}[open]`), false);
  assert.equal(await frame(sel => d.activeElement?.matches(sel), deletePack), true, "cancelled delete restores focus");
  assert(!calls.slice(deleting).some(c => c.name === "team_ui_avatar_pack_delete"), "cancelled delete called MCP");
  assert.equal((await manifestAt(globalDir, id)).name, replacement.name);
  await click(deletePack);
  await click("#avatar-pack-delete-apply");
  await status(deleteStatus, copy("avatarSettings.deletePack.setStatus", { name: replacement.name }));
  const deletion = await done(deleting, "team_ui_avatar_pack_delete");
  assert.deepEqual([deletion.scope, deletion.ok], ["global", true]);
  assert.equal(await optional(() => readdir(packPath(globalDir, id))), missing);
  const saved = await bindingsAt(workspace);
  assert.deepEqual(saved?.bindings, { lead: "replaced" }, "deleting a skin must preserve explicit bindings");
  assert.equal((await bindingsAt(globalDir))?.activePackId, undefined);
  assert.equal(await optional(() => readdir(packPath(workspace, id))), missing, "global skin must never be installed in the workspace");
  await wait(async () => (await value(activePack)) === "builtin:chibi-doll", "UI falls back to the bundled skin after delete");
  await effectiveContains(dollName);
  await noStaging();
}

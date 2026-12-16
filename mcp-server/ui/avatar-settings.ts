import {
  ACTIVITY_STATES, AVATAR_PACK_ID_PATTERN as PACK_ID, AVATAR_RESERVED_PACK_IDS, DEFAULT_AVATAR_PACK_ID,
  type ActivityState, type AvatarAsset, type AvatarBindingSettings, type AvatarConfigScope as Scope,
  type AvatarPackSummary, type AvatarSettings,
} from '../src/ui/contract.js';
import { loadAvatarPages, renderAvatar, STATE_LABEL } from './avatar-view.js';
import { AvatarZipError, readAvatarZip } from './zip-reader.js';
import { previewFrom } from './interaction-motion.js';

type Call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
export type AvatarPackAction = 'import_begin' | 'import_files' | 'import_commit' | 'import_abort' | 'delete';
type CallPack = (action: AvatarPackAction, viewToken: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
const ZIP_BATCH_CHARS = 300 * 1024;

interface ReadyPack {
  status: 'ready';
  avatars: Map<string, AvatarAsset>;
}

type LoadedPack = { status: 'loading'; request: AbortController } | { status: 'error' } | ReadyPack;

const DEFAULT_BUILTIN_PACK_KEY = `builtin:${DEFAULT_AVATAR_PACK_ID}`;
const SCOPE_LABEL = { builtin: '内置', workspace: '当前项目', global: '全局' } as const;
const PACK_SCOPES = ['builtin', 'global', 'workspace'] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f]/u.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function readScope(value: unknown): AvatarBindingSettings {
  const row = record(value);
  if (!row) return { bindings: {} };
  const bindings = record(row.bindings);
  return {
    activePackId: typeof row.activePackId === 'string' && PACK_ID.test(row.activePackId) ? row.activePackId : undefined,
    bindings: Object.fromEntries(Object.entries(bindings ?? {}).filter((entry): entry is [string, string] =>
      typeof entry[0] === 'string' && typeof entry[1] === 'string')),
  };
}

function readSettings(value: Record<string, unknown>): AvatarSettings {
  const effectivePackId = value.effectivePackId;
  if (!Array.isArray(value.packs) || !Array.isArray(value.models) || typeof effectivePackId !== 'string' || !PACK_ID.test(effectivePackId)) {
    throw new Error('invalid avatar settings');
  }
  const packs = new Map<string, AvatarPackSummary>();
  for (const entry of value.packs) {
    const row = record(entry);
    const id = text(row?.id, 64);
    const scope = PACK_SCOPES.find((candidate) => candidate === row?.scope);
    const name = text(row?.name, 128);
    if (!id || !PACK_ID.test(id) || !scope || !name) continue;
    const pack = { id, name, scope, author: text(row?.author, 128) };
    packs.set(packKey(pack), pack);
  }
  if (!packs.has(DEFAULT_BUILTIN_PACK_KEY)) throw new Error('missing built-in avatar pack');
  const models = new Map<string, { alias: string; label: string }>();
  for (const entry of value.models) {
    const row = record(entry);
    const alias = text(row?.alias, 256);
    if (alias) models.set(alias.toLowerCase(), { alias, label: text(row?.label, 300) ?? alias });
  }
  return {
    packs: [...packs.values()], workspace: readScope(value.workspace), global: readScope(value.global),
    effectivePackId, models: [...models.values()], pixelationAvailable: value.pixelationAvailable === true,
    modelsUnavailable: value.modelsUnavailable === true,
  };
}

function packKey(pack: AvatarPackSummary): string {
  return `${pack.scope}:${pack.id}`;
}

function resolvePack(settings: AvatarSettings, id: string | undefined, source: Scope): AvatarPackSummary | undefined {
  if (!id) return undefined;
  for (const scope of ['workspace', 'global', 'builtin'] as const) {
    // Match findPackForScope: an inherited global ID must not preview a same-name workspace pack.
    if (source === 'global' && scope === 'workspace') continue;
    const pack = settings.packs.find((item) => item.id === id && item.scope === scope);
    if (pack) return pack;
  }
  return undefined;
}

function defaultBuiltinPack(settings: AvatarSettings): AvatarPackSummary | undefined {
  return settings.packs.find((pack) => pack.id === DEFAULT_AVATAR_PACK_ID && pack.scope === 'builtin');
}

function inheritedPack(settings: AvatarSettings): AvatarPackSummary | undefined {
  return resolvePack(settings, settings.global.activePackId, 'global') ?? defaultBuiltinPack(settings);
}

function effectivePack(settings: AvatarSettings): AvatarPackSummary | undefined {
  const local = resolvePack(settings, settings.workspace.activePackId, 'workspace');
  return local?.id === settings.effectivePackId ? local : inheritedPack(settings);
}

export function createAvatarSettingsPanel({ container, call, callPack, onChanged }: {
  container: HTMLElement; call: Call; callPack: CallPack; onChanged: () => void;
}): { isBusy(): boolean; isDirty(): boolean; setContext(context: { active: boolean; switching?: boolean; token?: string | null; members?: readonly unknown[] }): void; dispose(): void } {
  const doc = container.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', value = ''): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  };
  function select(id = ''): HTMLSelectElement {
    const node = el('select', 'as-input');
    if (id) node.id = id;
    return node;
  }
  function option(value: string, label: string): HTMLOptionElement {
    const node = el('option', '', label);
    node.value = value;
    return node;
  }
  function field(label: string, control: HTMLElement): HTMLLabelElement {
    const node = el('label', 'as-field');
    node.append(el('span', 'as-label', label), control);
    return node;
  }
  function check(label: string, control: HTMLInputElement): HTMLLabelElement {
    const node = el('label', 'as-check');
    node.append(control, doc.createTextNode(label));
    return node;
  }
  function button(id: string, label: string, primary = false): HTMLButtonElement {
    const node = el('button', primary ? 'as-button as-primary' : 'as-button', label);
    if (id) node.id = id;
    node.type = 'button';
    return node;
  }
  function status(id: string): HTMLParagraphElement {
    const node = el('p', 'as-status');
    node.id = id;
    node.setAttribute('role', 'status');
    return node;
  }
  function setStatus(node: HTMLElement, message: string, error = false): void {
    node.textContent = message;
    node.classList.toggle('as-error', error);
  }
  function stateControl(id: string): HTMLSelectElement {
    const node = select(id);
    node.append(...ACTIVITY_STATES.map((state) => option(state, STATE_LABEL[state])));
    return node;
  }
  function selectedState(node: HTMLSelectElement): ActivityState {
    return ACTIVITY_STATES.find((state) => state === node.value) ?? 'idle';
  }
  function card(heading: string): HTMLElement {
    const node = el('section', 'as-card');
    node.append(el('h3', '', heading));
    return node;
  }
  function row(...children: HTMLElement[]): HTMLElement {
    const node = el('div', 'as-row');
    node.append(...children);
    return node;
  }
  function preview(id: string, caption: HTMLElement, state: HTMLSelectElement): { root: HTMLElement; avatar: HTMLElement } {
    const root = el('div', 'as-preview');
    root.id = id;
    const avatar = el('div', 'as-preview-avatar');
    const controls = el('div', 'as-preview-copy');
    controls.append(caption, field('预览状态', state));
    root.append(avatar, controls);
    return { root, avatar };
  }

  const panel = el('div', 'as-panel');
  panel.hidden = true;
  const loadStatus = status('avatar-settings-status');
  const loadRetry = button('avatar-settings-retry', '重新读取');
  loadRetry.hidden = true;
  const body = el('div', 'as-body');
  body.hidden = true;
  panel.append(loadStatus, loadRetry, body);
  container.replaceChildren(panel);

  const zipCard = el('details', 'as-card as-zip-details');
  zipCard.id = 'avatar-zip-details';
  const zipSummary = el('summary', 'as-zip-summary', '导入 ZIP 皮肤包');
  const zipBody = el('div', 'as-zip-body');
  const zipPick = button('avatar-zip-pick', '导入 ZIP 皮肤包', true);
  const zipFile = el('input', 'as-input');
  zipFile.id = 'avatar-zip-file';
  zipFile.type = 'file';
  zipFile.accept = '.zip,application/zip';
  zipFile.hidden = true;
  const zipOverwrite = el('input', '');
  zipOverwrite.type = 'checkbox';
  zipOverwrite.id = 'avatar-zip-overwrite';
  const zipCancel = button('avatar-zip-cancel', '取消导入');
  zipCancel.hidden = true;
  const zipStatus = status('avatar-zip-status');
  const zipDestination = el('p', 'as-caption');
  zipDestination.id = 'avatar-zip-destination';
  zipPick.setAttribute('aria-describedby', zipDestination.id);
  zipBody.append(zipDestination, row(check('覆盖同名皮肤包', zipOverwrite)), row(zipPick, zipCancel), zipFile, zipStatus);
  zipCard.append(zipSummary, zipBody);

  const packsCard = card('头像包');
  const activeSelect = select('avatar-active-pack');
  activeSelect.setAttribute('aria-label', '当前头像包');
  const effective = el('p', 'as-caption');
  effective.id = 'avatar-effective-label';
  const overrideNotice = el('p', 'as-caption');
  overrideNotice.id = 'avatar-override-notice';
  overrideNotice.textContent = '当前项目已单独选择头像包。选择「内置」或「全局」中的头像包会清除此单独设置（模型与角色绑定保留）。';
  overrideNotice.hidden = true;
  const clearOverride = button('avatar-clear-override', '清除项目单独设置');
  clearOverride.hidden = true;
  const packStatus = status('avatar-pack-status');
  const packRetry = button('avatar-pack-retry', '重试读取头像');
  packRetry.hidden = true;
  const packCaption = el('p', 'as-preview-title');
  const packState = stateControl('avatar-preview-state');
  const packPreview = preview('avatar-pack-preview', packCaption, packState);
  const thumbnails = el('div', 'as-thumbnails');
  thumbnails.setAttribute('role', 'group');
  thumbnails.setAttribute('aria-label', '头像缩略图');
  const packDelete = button('avatar-pack-delete', '删除头像包');
  packDelete.classList.add('as-danger');
  packDelete.hidden = true;
  const packDeleteStatus = status('avatar-pack-delete-status');
  const confirmText = el('p', 'as-caption');
  confirmText.id = 'avatar-override-confirm-text';
  const confirmApply = button('avatar-override-confirm', '切换并清除项目设置', true);
  const confirmCancel = button('avatar-override-cancel', '取消');
  const confirmBox = el('div', 'as-confirm-inline');
  confirmBox.id = 'avatar-override-confirm-box';
  confirmBox.hidden = true;
  confirmBox.append(confirmText, row(confirmApply, confirmCancel));
  const deleteDialog = el('dialog', 'as-confirm');
  deleteDialog.id = 'avatar-pack-delete-confirm';
  const deleteHeading = el('h3', '', '删除这个头像包？');
  deleteHeading.id = 'avatar-pack-delete-heading';
  const deleteNote = el('p', 'as-caption');
  deleteNote.id = 'avatar-pack-delete-note';
  deleteDialog.setAttribute('aria-labelledby', deleteHeading.id);
  deleteDialog.setAttribute('aria-describedby', deleteNote.id);
  const deleteCancel = button('avatar-pack-delete-cancel', '取消');
  const deleteApply = button('avatar-pack-delete-apply', '确认删除');
  deleteApply.classList.add('as-danger');
  deleteDialog.append(deleteHeading, deleteNote, row(deleteCancel, deleteApply));
  packsCard.append(row(field('头像包', activeSelect), packDelete), effective, overrideNotice, clearOverride, packDeleteStatus,
    packStatus, packRetry, packPreview.root, thumbnails, confirmBox, deleteDialog);
  body.append(packsCard, zipCard);

  let settings: AvatarSettings | undefined;
  let active = false;
  let switching = false;
  let disposed = false;
  let token: string | undefined;
  let generation = 0;
  let loading = false;
  let mutating = false;
  let zipOperation: { controller: AbortController; canCancel: boolean } | undefined;
  let zipPickContext: { version: number; viewToken: string } | undefined;
 let pendingPackDelete: AvatarPackSummary | undefined;
 let pendingSwitch: AvatarPackSummary | undefined;
 let selectedAvatar = '';
  // A switch is stored in two server calls; when the second one fails the first is
  // already committed, so keep a sticky notice instead of reporting a plain failure.
  let packNotice: { text: string; error: boolean } | null = null;
  const cache = new Map<string, LoadedPack>();

  function evictPack(key: string): void {
    const entry = cache.get(key);
    cache.delete(key);
    if (entry?.status === 'loading') entry.request.abort();
  }

  function clearPackCache(): void {
    for (const key of cache.keys()) evictPack(key);
  }

  function hasProjectOverride(): boolean {
    return settings?.workspace.activePackId !== undefined;
  }

  function selectedPack(): AvatarPackSummary | undefined {
    return settings ? effectivePack(settings) : undefined;
  }

  function packEntry(pack: AvatarPackSummary | undefined): LoadedPack | undefined {
    return pack ? cache.get(packKey(pack)) : undefined;
  }

  function isDeletablePack(pack: AvatarPackSummary | undefined): pack is AvatarPackSummary {
    return !!pack && pack.scope !== 'builtin' && pack.id !== DEFAULT_AVATAR_PACK_ID && !AVATAR_RESERVED_PACK_IDS.includes(pack.id);
  }

  function closePendingSwitch(): void {
    pendingSwitch = undefined;
    confirmBox.hidden = true;
  }

  function restoreSelection(): void {
    if (!settings) return;
    const current = selectedPack();
    activeSelect.value = current ? packKey(current) : '';
  }

  function updatePackOptions(): void {
    if (!settings) return;
    const current = selectedPack();
    effective.textContent = current ? `当前生效：${current.name}（${SCOPE_LABEL[current.scope]}）` : '';
    activeSelect.replaceChildren(...PACK_SCOPES.map((groupScope) => {
      const group = el('optgroup');
      group.label = SCOPE_LABEL[groupScope];
      for (const pack of settings!.packs.filter((item) => item.scope === groupScope)) {
        group.append(option(packKey(pack), pack.name));
      }
      return group;
    }).filter((group) => group.children.length));
    activeSelect.value = current ? packKey(current) : '';
    overrideNotice.hidden = !hasProjectOverride();
    clearOverride.hidden = !hasProjectOverride();
  }

  function paintPackPreview(): void {
    const entry = packEntry(selectedPack());
    const avatar = entry?.status === 'ready' ? entry.avatars.get(selectedAvatar) : undefined;
    packPreview.root.hidden = !avatar;
    if (!avatar) { packPreview.avatar.replaceChildren(); return; }
    packCaption.textContent = avatar.label;
    renderAvatar(packPreview.avatar, { label: avatar.label, asset: avatar, state: selectedState(packState) });
  }

  function updateThumbnailSelection(): void {
    for (const thumbnail of thumbnails.querySelectorAll('button')) {
      thumbnail.setAttribute('aria-pressed', String(thumbnail.dataset.avatarKey === selectedAvatar));
    }
  }

  function paintPack(): void {
    const pack = selectedPack();
    packDelete.hidden = !isDeletablePack(pack);
    packDelete.disabled = !isDeletablePack(pack);
    if (pack) packDelete.title = `删除「${pack.name}」`;
    const entry = packEntry(pack);
    packRetry.hidden = entry?.status !== 'error';
    thumbnails.replaceChildren();
    const avatars = entry?.status === 'ready' ? entry.avatars : undefined;
    const caption = entry?.status === 'error' ? '无法读取此头像包。'
      : !pack ? '' : !avatars ? '正在读取头像…' : !avatars.size ? '此头像包暂无可预览的头像。'
      : pack.author ? `作者 · ${pack.author}` : `共 ${avatars.size} 个头像`;
    if (packNotice) setStatus(packStatus, packNotice.text, packNotice.error);
    else setStatus(packStatus, caption, entry?.status === 'error');
    if (!avatars?.has(selectedAvatar)) selectedAvatar = avatars?.keys().next().value ?? '';
    for (const [key, asset] of avatars ?? []) {
      const thumb = button('', '');
      thumb.classList.add('as-thumbnail');
      thumb.dataset.avatarKey = key;
      thumb.title = key;
      const art = el('div', 'as-thumbnail-art');
      renderAvatar(art, { label: asset.label, state: 'idle', asset });
      thumb.append(art, el('span', '', asset.label));
      thumb.addEventListener('click', () => {
        if (selectedAvatar === key) return;
        selectedAvatar = key;
        updateThumbnailSelection();
        paintPackPreview();
        previewFrom(art, packPreview.avatar);
      });
      thumbnails.append(thumb);
    }
    updateThumbnailSelection();
    paintPackPreview();
  }

  async function loadPack(pack: AvatarPackSummary | undefined): Promise<void> {
    const currentToken = token;
    if (!active || !currentToken || !pack) return;
    const key = packKey(pack);
    for (const oldKey of cache.keys()) if (oldKey !== key) evictPack(oldKey);
    if (cache.has(key)) return;
    const version = generation;
    const request = new AbortController();
    const loadingEntry: LoadedPack = { status: 'loading', request };
    cache.set(key, loadingEntry);
    let result: LoadedPack;
    try {
      const { avatars } = await loadAvatarPages((cursor) => call('team_ui_avatar_pack_get', {
        view_token: currentToken, pack_id: pack.id, pack_scope: pack.scope, ...(cursor ? { cursor } : {}),
      }, request.signal), request.signal);
      result = { status: 'ready', avatars };
    } catch { result = { status: 'error' }; }
    if (request.signal.aborted || version !== generation || currentToken !== token || cache.get(key) !== loadingEntry) return;
    cache.set(key, result);
    if (selectedPack() && key === packKey(selectedPack()!)) paintPack();
  }

  function updateBusy(): void {
    const busy = loading || mutating || switching;
    activeSelect.disabled = busy || !settings;
    packDelete.disabled = busy || !isDeletablePack(selectedPack());
    packRetry.disabled = busy;
    zipPick.disabled = busy || !settings;
    zipFile.disabled = busy || !settings;
    zipOverwrite.disabled = busy || !settings;
    clearOverride.disabled = busy || !settings;
    zipCancel.hidden = !zipOperation?.canCancel;
    zipCancel.disabled = !zipOperation?.canCancel || zipOperation.controller.signal.aborted;
    confirmApply.disabled = busy;
    confirmCancel.disabled = busy;
    zipDestination.textContent = '导入目标：全局。ZIP 内应包含 v2 的 pack.json 和引用的 PNG；导入后立即在全局启用。';
  }

  function renderSettings(): void {
    body.hidden = !settings;
    if (!settings) return;
    updatePackOptions();
    void loadPack(selectedPack());
    paintPack();
    updateBusy();
  }

  async function readPanel(): Promise<void> {
    if (!token || loading || mutating || switching || !active) return;
    const version = generation;
    const viewToken = token;
    loading = true;
    loadRetry.hidden = true;
    packNotice = null;
    setStatus(loadStatus, '正在读取头像设置…');
    updateBusy();
    try {
      const result = readSettings(await call('team_ui_avatar_settings_get', { view_token: viewToken }));
      if (!currentView(version, viewToken)) return;
      settings = result;
      clearPackCache();
      setStatus(loadStatus, '');
      renderSettings();
    } catch {
      if (!currentView(version, viewToken)) return;
      setStatus(loadStatus, '无法读取头像设置。', true);
      loadRetry.hidden = false;
    } finally {
      if (version === generation) { loading = false; updateBusy(); }
    }
  }

  async function mutate(statusNode: HTMLElement, pending: string, operation: () => Promise<void>): Promise<void> {
    if (!token || !settings || loading || mutating || switching) return;
    const version = generation;
    mutating = true;
    setStatus(statusNode, pending);
    updateBusy();
    try { await operation(); } catch (error) {
      if (version === generation) setStatus(statusNode, error instanceof Error ? error.message : '操作未完成，请重试。', true);
    } finally {
      if (version === generation) {
        mutating = false;
        updateBusy();
        if (!settings && loadRetry.hidden) void readPanel();
      }
    }
  }

  const sameView = (version: number, viewToken: string): boolean => !disposed && version === generation && viewToken === token;
  const currentView = (version: number, viewToken: string): boolean => sameView(version, viewToken) && active && !switching;

  async function refreshSettings(version: number, viewToken: string, afterRefresh: () => void): Promise<void> {
    if (!sameView(version, viewToken)) return;
    clearPackCache();
    onChanged();
    if (!currentView(version, viewToken)) { settings = undefined; body.hidden = true; return; }
    try {
      const result = readSettings(await call('team_ui_avatar_settings_get', { view_token: viewToken }));
      if (!sameView(version, viewToken)) return;
      if (!currentView(version, viewToken)) { settings = undefined; body.hidden = true; return; }
      settings = result;
      setStatus(loadStatus, ''); loadRetry.hidden = true;
      afterRefresh();
      renderSettings();
    } catch {
      if (!currentView(version, viewToken)) return;
      settings = undefined; body.hidden = true;
      setStatus(loadStatus, '改动已保存，但无法刷新头像设置。请重新读取。', true);
      loadRetry.hidden = false;
    }
  }

  function requestSwitch(pack: AvatarPackSummary): void {
    pendingSwitch = pack;
    restoreSelection();
    confirmText.textContent = `当前项目已单独选择头像包。切换到「${pack.name}」（${SCOPE_LABEL[pack.scope]}）后将清除当前项目的单独设置，改用所选头像包；模型与角色绑定会保留。`;
    confirmBox.hidden = false;
    updateBusy();
    confirmApply.focus({ preventScroll: true });
  }

  async function savePackSelection(pack: AvatarPackSummary): Promise<void> {
    const viewToken = token;
    if (!settings || !viewToken) return;
    const version = generation;
    const toGlobal = pack.scope !== 'workspace';
    const clearProject = toGlobal && hasProjectOverride();
    const globalValue = pack.scope === 'builtin' && pack.id === DEFAULT_AVATAR_PACK_ID ? null : pack.id;
    packNotice = null;
    await mutate(packStatus, '正在保存头像包…', async () => {
      try {
        let result = readSettings(await call('team_ui_avatar_bindings_save', {
          view_token: viewToken, scope: toGlobal ? 'global' : 'workspace', active_pack_id: globalValue, bindings: {},
        }));
        if (version !== generation) return;
        if (clearProject) {
          try {
            result = readSettings(await call('team_ui_avatar_bindings_save', {
              view_token: viewToken, scope: 'workspace', active_pack_id: null, bindings: {},
            }));
            if (version !== generation) return;
          } catch {
            if (version !== generation) return;
            // The global switch is already saved. Show that truth, keep the project
            // override actionable, and let the existing clear button retry just it.
            settings = result;
            closePendingSwitch();
            selectedAvatar = '';
            clearPackCache();
            const held = resolvePack(result, result.workspace.activePackId, 'workspace');
            packNotice = {
              text: `已切换全局为「${pack.name}」，但清除当前项目的单独设置失败${held ? `，当前项目仍使用「${held.name}」` : ''}。可点击「清除项目单独设置」重试。`,
              error: true,
            };
            renderSettings();
            onChanged();
            void refreshSettings(version, viewToken, () => {
              if (hasProjectOverride()) return;
              packNotice = { text: `已切换到「${pack.name}」（全局）。`, error: false };
            });
            return;
          }
        }
        settings = result;
        closePendingSwitch();
        selectedAvatar = '';
        clearPackCache();
        setStatus(packStatus, clearProject ? `已切换到「${pack.name}」，并清除了当前项目的单独设置（绑定保留）。`
          : `已切换到「${pack.name}」（${SCOPE_LABEL[pack.scope]}）。`);
        renderSettings();
        onChanged();
      } catch {
        if (version !== generation) return;
        restoreSelection();
        setStatus(packStatus, '未能保存头像包。请重新读取头像设置后重试。', true);
      }
    });
  }

  async function clearProjectOverride(): Promise<void> {
    const viewToken = token;
    if (!settings || !viewToken) return;
    const version = generation;
    packNotice = null;
    await mutate(packStatus, '正在清除当前项目的单独选择…', async () => {
      try {
        const result = readSettings(await call('team_ui_avatar_bindings_save', {
          view_token: viewToken, scope: 'workspace', active_pack_id: null, bindings: {},
        }));
        if (version !== generation) return;
        settings = result;
        selectedAvatar = '';
        clearPackCache();
        const inherited = inheritedPack(settings);
        setStatus(packStatus, inherited ? `已清除当前项目的单独设置，继续使用「${inherited.name}」（${SCOPE_LABEL[inherited.scope]}），绑定保留。`
          : '已清除当前项目的单独设置（绑定保留）。');
        renderSettings();
        onChanged();
      } catch {
        if (version !== generation) return;
        restoreSelection();
        setStatus(packStatus, '未能清除当前项目的单独设置。请重新读取头像设置后重试。', true);
      }
    });
  }

  function choosePack(): void {
    if (!settings || activeSelect.disabled) return;
    const pack = settings.packs.find((item) => packKey(item) === activeSelect.value);
    const current = selectedPack();
    closePendingSwitch();
    if (!pack || (current && packKey(pack) === packKey(current))) { restoreSelection(); return; }
    packNotice = null;
    setStatus(packStatus, '');
    if (pack.scope !== 'workspace' && hasProjectOverride()) { requestSwitch(pack); return; }
    void savePackSelection(pack);
  }

  function base64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  function isPackConflict(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'TEAM_CONFLICT';
  }

  async function importZip(file: File): Promise<void> {
    if (!active || switching || !token || zipPick.disabled) return;
    const viewToken = token;
    const version = generation;
    const overwrite = zipOverwrite.checked;
    const operation = { controller: new AbortController(), canCancel: true };
    const { signal } = operation.controller;
    const ensureCurrent = () => {
      signal.throwIfAborted();
      if (!currentView(version, viewToken)) throw new Error('Avatar ZIP context changed.');
    };
    zipOperation = operation;
    let importId: string | undefined;
    let publishing = false;
    let committed = false;
    await mutate(zipStatus, '正在检查 ZIP…', async () => {
      try {
        const { manifest, files } = await readAvatarZip(file, signal);
        ensureCurrent();
        const packId = manifest.id;
        if (typeof packId !== 'string' || !PACK_ID.test(packId) || packId === DEFAULT_AVATAR_PACK_ID
            || AVATAR_RESERVED_PACK_IDS.includes(packId) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(packId)) {
          throw new AvatarZipError('包 ID 无效或属于内置皮肤包。');
        }
        // Do not cancel the begin reply: it may already have reserved a stage. An
        // invalidated view must still learn the id and abort using its own token.
        const started = await callPack('import_begin', viewToken, { scope: 'global', manifest, overwrite });
        if (typeof started.import_id === 'string' && /^[a-f0-9]{32}$/u.test(started.import_id)) importId = started.import_id;
        ensureCurrent();
        const expected = started.expected_files;
        if (!importId || started.pack_id !== packId || !Array.isArray(expected) || expected.length < 1 || expected.length > 128
            || !expected.every((name): name is string => typeof name === 'string') || new Set(expected).size !== expected.length) {
          throw new AvatarZipError('服务器没有返回有效的导入清单。');
        }
        const images = expected.map(name => {
          const bytes = files.get(name);
          if (!bytes) throw new AvatarZipError('ZIP 缺少 pack.json 引用的 PNG。');
          return { name, bytes };
        });
        let batch: { name: string; png: string }[] = [];
        let batchLength = 0;
        let uploaded = 0;
        const sendBatch = async () => {
          if (!batch.length) return;
          ensureCurrent();
          const reply = await callPack('import_files', viewToken, { scope: 'global', import_id: importId, files: batch });
          ensureCurrent();
          if (reply.ok !== true) throw new Error('Invalid avatar batch response.');
          uploaded += batch.length;
          batch = []; batchLength = 0;
          setStatus(zipStatus, `正在导入（${uploaded}/${images.length}）…`);
        };
        setStatus(zipStatus, `正在导入（0/${images.length}）…`);
        for (const { name, bytes } of images) {
          const png = base64(bytes);
          if (batchLength + png.length > ZIP_BATCH_CHARS) await sendBatch();
          batch.push({ name, png }); batchLength += png.length;
        }
        await sendBatch();
        ensureCurrent();
        publishing = true; operation.canCancel = false; updateBusy();
        setStatus(zipStatus, '正在提交头像包…');
        const reply = await callPack('import_commit', viewToken, { scope: 'global', import_id: importId, activate: true });
        if (reply.ok !== true || reply.pack_id !== packId) throw new Error('Invalid avatar commit response.');
        committed = true;
        if (sameView(version, viewToken) && overwrite) zipOverwrite.checked = false;
        await refreshSettings(version, viewToken, () => {
          selectedAvatar = '';
          setStatus(zipStatus, hasProjectOverride()
            ? `已导入「${packId}」并在全局启用；当前项目仍使用单独选择的头像包。`
            : `已导入「${packId}」并在全局启用。`);
        });
      } catch (error) {
        if (!currentView(version, viewToken)) return;
        if (signal.aborted && !publishing) setStatus(zipStatus, '已取消导入。');
        else if (isPackConflict(error)) setStatus(zipStatus, '全局已有同名头像包。若要替换，请勾选「覆盖同名皮肤包」后重新选择 ZIP。', true);
        else if (error instanceof AvatarZipError) setStatus(zipStatus, error.message, true);
        else if (publishing) {
          setStatus(zipStatus, '未能确认提交。请重新读取头像设置，核对后再试。', true);
          loadRetry.hidden = false;
        } else setStatus(zipStatus, '无法导入。请检查包清单和 PNG 格式、尺寸及大小。', true);
      } finally {
        if (importId && !committed) await callPack('import_abort', viewToken, { scope: 'global', import_id: importId }).catch(() => undefined);
        if (zipOperation === operation) zipOperation = undefined;
      }
    });
    if (currentView(version, viewToken) && !zipPick.disabled && (doc.activeElement === doc.body || doc.activeElement === zipCancel)) {
      zipPick.focus({ preventScroll: true });
    }
  }

  async function deletePack(pack: AvatarPackSummary): Promise<void> {
    if (!active || switching || !token || !isDeletablePack(pack)) return;
    const viewToken = token;
    const version = generation;
    await mutate(packDeleteStatus, '正在删除头像包…', async () => {
      try {
        const reply = await callPack('delete', viewToken, { scope: pack.scope, pack_id: pack.id });
        if (reply.ok !== true || reply.pack_id !== pack.id) throw new Error('Invalid avatar delete response.');
        await refreshSettings(version, viewToken, () => {
          selectedAvatar = '';
          setStatus(packDeleteStatus, `已删除「${pack.name}」。`);
        });
      } catch {
        if (currentView(version, viewToken)) {
          setStatus(packDeleteStatus, '未能确认删除。请重新读取头像设置，核对后再试。', true);
          loadRetry.hidden = false;
        }
      }
    });
    if (currentView(version, viewToken) && !activeSelect.disabled && (doc.activeElement === doc.body || doc.activeElement === packDelete)) {
      (packDelete.hidden ? activeSelect : packDelete).focus({ preventScroll: true });
    }
  }

  function closePackDelete(restoreFocus = false): AvatarPackSummary | undefined {
    const selection = pendingPackDelete;
    pendingPackDelete = undefined;
    if (deleteDialog.open) deleteDialog.close();
    if (restoreFocus && active && !switching && !packDelete.hidden) packDelete.focus({ preventScroll: true });
    return selection;
  }

  function reset(): void {
    generation += 1;
    zipOperation?.controller.abort();
    zipOperation = undefined;
    zipFile.value = '';
    zipOverwrite.checked = false;
    zipCard.open = false;
    closePackDelete();
    closePendingSwitch();
    settings = undefined;
    selectedAvatar = '';
    packState.value = 'idle';
    loading = false; mutating = false;
    clearPackCache();
    thumbnails.replaceChildren();
    packPreview.avatar.replaceChildren();
    packNotice = null;
    setStatus(packStatus, ''); setStatus(zipStatus, ''); setStatus(packDeleteStatus, '');
    setStatus(loadStatus, ''); loadRetry.hidden = true;
    body.hidden = true;
    updateBusy();
  }

  activeSelect.addEventListener('change', choosePack);
  confirmApply.addEventListener('click', () => {
    const pack = pendingSwitch;
    if (!pack) return;
    closePendingSwitch();
    void savePackSelection(pack);
  });
  confirmCancel.addEventListener('click', () => {
    closePendingSwitch();
    restoreSelection();
    if (!activeSelect.disabled) activeSelect.focus({ preventScroll: true });
  });
  clearOverride.addEventListener('click', () => void clearProjectOverride());
  loadRetry.addEventListener('click', () => void readPanel());
  packRetry.addEventListener('click', () => { const pack = selectedPack(); if (!pack) return; evictPack(packKey(pack)); void loadPack(pack); paintPack(); });
  packState.addEventListener('change', paintPackPreview);
  zipPick.addEventListener('click', () => {
    if (zipPick.disabled || !active || !token || switching) return;
    zipPickContext = { version: generation, viewToken: token };
    zipFile.click();
  });
  zipFile.addEventListener('cancel', () => { zipPickContext = undefined; });
  zipFile.addEventListener('change', () => {
    const intent = zipPickContext;
    zipPickContext = undefined;
    const file = zipFile.files?.[0];
    zipFile.value = '';
    if (intent && file && currentView(intent.version, intent.viewToken)) void importZip(file);
  });
  zipCancel.addEventListener('click', () => {
    if (!zipOperation?.canCancel || zipOperation.controller.signal.aborted) return;
    zipOperation.controller.abort();
    setStatus(zipStatus, '正在取消导入…');
    updateBusy();
  });
  packDelete.addEventListener('click', () => {
    const pack = selectedPack();
    if (!active || !token || packDelete.disabled || deleteDialog.open || !isDeletablePack(pack)) return;
    setStatus(packDeleteStatus, '');
    pendingPackDelete = pack;
    deleteNote.textContent = `永久删除${SCOPE_LABEL[pack.scope]}中的「${pack.name}」。若此包正在启用，将改用继承或默认头像；模型与角色绑定保留。`;
    deleteDialog.showModal();
    deleteCancel.focus();
  });
  deleteDialog.addEventListener('cancel', (event) => { event.preventDefault(); closePackDelete(true); });
  deleteCancel.addEventListener('click', () => closePackDelete(true));
  deleteApply.addEventListener('click', () => {
    const pack = closePackDelete();
    if (pack) void deletePack(pack);
  });

  return {
    isBusy: () => mutating || Boolean(zipOperation || zipPickContext || deleteDialog.open || pendingSwitch),
    isDirty: () => false,
    setContext(context) {
      if (disposed) return;
      const nextToken = context.token || undefined;
      const tokenChanged = nextToken !== token;
      const opened = context.active && !active;
      const closed = !context.active && active;
      const nextSwitching = context.switching === true;
      const beganSwitch = nextSwitching && !switching;
      const finishedSwitch = !nextSwitching && switching;
      token = nextToken;
      active = context.active;
      switching = nextSwitching;
      panel.hidden = !active;
      if (tokenChanged) reset();
      else if (closed || beganSwitch) {
        if (zipOperation?.canCancel) zipOperation.controller.abort();
        zipFile.value = '';
        zipOverwrite.checked = false;
        closePackDelete();
        closePendingSwitch();
        setStatus(zipStatus, ''); setStatus(packDeleteStatus, '');
        if (closed) for (const [key, entry] of cache) if (entry.status === 'loading') evictPack(key);
      }
      if (beganSwitch || finishedSwitch) updateBusy();
      if (!active) return;
      if (!token) { setStatus(loadStatus, '打开或恢复看板后可编辑头像设置。'); return; }
      if (tokenChanged || opened || finishedSwitch) void readPanel();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      panel.remove();
    },
  };
}

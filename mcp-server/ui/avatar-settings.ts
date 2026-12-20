import { onLocaleChange, t } from './i18n/index.js';
import { bindSettingsCopy, refreshSettingsCopy, settingsDescriptorText, type SettingsCopy } from './model-settings.js';
import {
  ACTIVITY_STATES, AVATAR_PACK_ID_PATTERN as PACK_ID, AVATAR_RESERVED_PACK_IDS, DEFAULT_AVATAR_PACK_ID,
  type ActivityState, type AvatarAsset, type AvatarBindingSettings, type AvatarConfigScope as Scope,
  type AvatarPackSummary, type AvatarSettings,
} from '../src/ui/contract.js';
import { loadAvatarPages, renderAvatar, STATE_LABEL } from './avatar-view.js';
import { AvatarZipError, avatarZipErrorText, readAvatarZip } from './zip-reader.js';
import { previewFrom } from './interaction-motion.js';

type Call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
export type AvatarPackAction = 'import_begin' | 'import_files' | 'import_commit' | 'import_abort' | 'delete';
type CallPack = (action: AvatarPackAction, viewToken: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
const ZIP_BATCH_CHARS = 300 * 1024;

interface ReadyPack {
  status: 'ready';
  avatars: Map<string, AvatarAsset>;
  labels: Map<string, unknown>;
}

type SettingsPack = AvatarPackSummary & { name_i18n?: unknown };
type PanelSettings = Omit<AvatarSettings, "packs"> & { packs: SettingsPack[] };

function packName(pack: SettingsPack): string {
  return settingsDescriptorText(pack.name_i18n, pack.name);
}

type LoadedPack = { status: 'loading'; request: AbortController } | { status: 'error' } | ReadyPack;

const DEFAULT_BUILTIN_PACK_KEY = `builtin:${DEFAULT_AVATAR_PACK_ID}`;
const SCOPE_LABEL = { builtin: 'webSettings.providerList.webSettingsBadgeWebSettingsOrigin', workspace: 'settings.scope.currentProject', global: 'settings.scope.global' } as const;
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

function readSettings(value: Record<string, unknown>): PanelSettings {
  const effectivePackId = value.effectivePackId;
  if (!Array.isArray(value.packs) || !Array.isArray(value.models) || typeof effectivePackId !== 'string' || !PACK_ID.test(effectivePackId)) {
    throw new Error('invalid avatar settings');
  }
  const packs = new Map<string, SettingsPack>();
  for (const entry of value.packs) {
    const row = record(entry);
    const id = text(row?.id, 64);
    const scope = PACK_SCOPES.find((candidate) => candidate === row?.scope);
    const name = text(row?.name, 128);
    if (!id || !PACK_ID.test(id) || !scope || !name) continue;
    const pack = { id, name, scope, author: text(row?.author, 128), name_i18n: row?.name_i18n };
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

function resolvePack(settings: PanelSettings, id: string | undefined, source: Scope): AvatarPackSummary | undefined {
  if (!id) return undefined;
  for (const scope of ['workspace', 'global', 'builtin'] as const) {
    // Match findPackForScope: an inherited global ID must not preview a same-name workspace pack.
    if (source === 'global' && scope === 'workspace') continue;
    const pack = settings.packs.find((item) => item.id === id && item.scope === scope);
    if (pack) return pack;
  }
  return undefined;
}

function defaultBuiltinPack(settings: PanelSettings): AvatarPackSummary | undefined {
  return settings.packs.find((pack) => pack.id === DEFAULT_AVATAR_PACK_ID && pack.scope === 'builtin');
}

function inheritedPack(settings: PanelSettings): AvatarPackSummary | undefined {
  return resolvePack(settings, settings.global.activePackId, 'global') ?? defaultBuiltinPack(settings);
}

function effectivePack(settings: PanelSettings): AvatarPackSummary | undefined {
  const local = resolvePack(settings, settings.workspace.activePackId, 'workspace');
  return local?.id === settings.effectivePackId ? local : inheritedPack(settings);
}

export function createAvatarSettingsPanel({ container, call, callPack, onChanged }: {
  container: HTMLElement; call: Call; callPack: CallPack; onChanged: () => void;
}): { isBusy(): boolean; isDirty(): boolean; setContext(context: { active: boolean; switching?: boolean; token?: string | null; members?: readonly unknown[] }): void; dispose(): void } {
  const doc = container.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', value: SettingsCopy = ''): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.className = className;
    bindSettingsCopy(node, 'textContent', value);
    return node;
  };
  function select(id = ''): HTMLSelectElement {
    const node = el('select', 'as-input');
    if (id) node.id = id;
    return node;
  }
  function option(value: string, label: SettingsCopy): HTMLOptionElement {
    const node = el('option', '', label);
    node.value = value;
    return node;
  }
  function field(label: SettingsCopy, control: HTMLElement): HTMLLabelElement {
    const node = el('label', 'as-field');
    node.append(el('span', 'as-label', label), control);
    return node;
  }
  function check(label: SettingsCopy, control: HTMLInputElement): HTMLLabelElement {
    const node = el('label', 'as-check');
    node.append(control, el('span', '', label));
    return node;
  }
  function button(id: string, label: SettingsCopy, primary = false): HTMLButtonElement {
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
  function setStatus(node: HTMLElement, message: SettingsCopy, error = false): void {
    bindSettingsCopy(node, 'textContent', message);
    node.classList.toggle('as-error', error);
  }
  function stateControl(id: string): HTMLSelectElement {
    const node = select(id);
    node.append(...ACTIVITY_STATES.map((state) => option(state, () => STATE_LABEL[state])));
    return node;
  }
  function selectedState(node: HTMLSelectElement): ActivityState {
    return ACTIVITY_STATES.find((state) => state === node.value) ?? 'idle';
  }
  function card(heading: SettingsCopy): HTMLElement {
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
    controls.append(caption, field(() => t('avatarSettings.preview.field'), state));
    root.append(avatar, controls);
    return { root, avatar };
  }

  const panel = el('div', 'as-panel');
  panel.hidden = true;
  const loadStatus = status('avatar-settings-status');
  const loadRetry = button('avatar-settings-retry', () => t('avatarSettings.createAvatarSettingsPanel.reload'));
  loadRetry.hidden = true;
  const body = el('div', 'as-body');
  body.hidden = true;
  panel.append(loadStatus, loadRetry, body);
  container.replaceChildren(panel);

  const zipCard = el('details', 'as-card as-zip-details');
  zipCard.id = 'avatar-zip-details';
  const zipSummary = el('summary', 'as-zip-summary', () => t('avatarSettings.createAvatarSettingsPanel.asZipSummary'));
  const zipBody = el('div', 'as-zip-body');
  const zipPick = button('avatar-zip-pick', () => t('avatarSettings.createAvatarSettingsPanel.asZipSummary'), true);
  const zipFile = el('input', 'as-input');
  zipFile.id = 'avatar-zip-file';
  zipFile.type = 'file';
  zipFile.accept = '.zip,application/zip';
  zipFile.hidden = true;
  const zipOverwrite = el('input', '');
  zipOverwrite.type = 'checkbox';
  zipOverwrite.id = 'avatar-zip-overwrite';
  const zipCancel = button('avatar-zip-cancel', () => t('avatarSettings.createAvatarSettingsPanel.cancelImport'));
  zipCancel.hidden = true;
  const zipStatus = status('avatar-zip-status');
  const zipDestination = el('p', 'as-caption');
  zipDestination.id = 'avatar-zip-destination';
  zipPick.setAttribute('aria-describedby', zipDestination.id);
  zipBody.append(zipDestination, row(check(() => t('avatarSettings.createAvatarSettingsPanel.check'), zipOverwrite)), row(zipPick, zipCancel), zipFile, zipStatus);
  zipCard.append(zipSummary, zipBody);

  const packsCard = card(() => t('avatarSettings.createAvatarSettingsPanel.packsCard'));
  const activeSelect = select('avatar-active-pack');
  bindSettingsCopy(activeSelect, "aria-label", () => t('avatarSettings.createAvatarSettingsPanel.setAttribute'));
  const effective = el('p', 'as-caption');
  effective.id = 'avatar-effective-label';
  const overrideNotice = el('p', 'as-caption');
  overrideNotice.id = 'avatar-override-notice';
  bindSettingsCopy(overrideNotice, "textContent", () => t('avatarSettings.createAvatarSettingsPanel.overrideNoticeTextContent'));
  overrideNotice.hidden = true;
  const clearOverride = button('avatar-clear-override', () => t('avatarSettings.createAvatarSettingsPanel.clearProjectOverride'));
  clearOverride.hidden = true;
  const packStatus = status('avatar-pack-status');
  const packRetry = button('avatar-pack-retry', () => t('avatarSettings.createAvatarSettingsPanel.retryPreview'));
  packRetry.hidden = true;
  const packCaption = el('p', 'as-preview-title');
  const packState = stateControl('avatar-preview-state');
  const packPreview = preview('avatar-pack-preview', packCaption, packState);
  const thumbnails = el('div', 'as-thumbnails');
  thumbnails.setAttribute('role', 'group');
  bindSettingsCopy(thumbnails, "aria-label", () => t('avatarSettings.createAvatarSettingsPanel.setAttribute2'));
  const packDelete = button('avatar-pack-delete', () => t('avatarSettings.createAvatarSettingsPanel.deletePack'));
  packDelete.classList.add('as-danger');
  packDelete.hidden = true;
  const packDeleteStatus = status('avatar-pack-delete-status');
  const confirmText = el('p', 'as-caption');
  confirmText.id = 'avatar-override-confirm-text';
  const confirmApply = button('avatar-override-confirm', () => t('avatarSettings.createAvatarSettingsPanel.confirmSwitchAndClear'), true);
  const confirmCancel = button('avatar-override-cancel', () => t('common.cancel'));
  const confirmBox = el('div', 'as-confirm-inline');
  confirmBox.id = 'avatar-override-confirm-box';
  confirmBox.hidden = true;
  confirmBox.append(confirmText, row(confirmApply, confirmCancel));
  const deleteDialog = el('dialog', 'as-confirm');
  deleteDialog.id = 'avatar-pack-delete-confirm';
  const deleteHeading = el('h3', '', () => t('avatarSettings.createAvatarSettingsPanel.deleteHeading'));
  deleteHeading.id = 'avatar-pack-delete-heading';
  const deleteNote = el('p', 'as-caption');
  deleteNote.id = 'avatar-pack-delete-note';
  deleteDialog.setAttribute('aria-labelledby', deleteHeading.id);
  deleteDialog.setAttribute('aria-describedby', deleteNote.id);
  const deleteCancel = button('avatar-pack-delete-cancel', () => t('common.cancel'));
  const deleteApply = button('avatar-pack-delete-apply', () => t('modelSettings.renderList.confirm'));
  deleteApply.classList.add('as-danger');
  deleteDialog.append(deleteHeading, deleteNote, row(deleteCancel, deleteApply));
  packsCard.append(row(field(() => t('avatarSettings.createAvatarSettingsPanel.packsCard'), activeSelect), packDelete), effective, overrideNotice, clearOverride, packDeleteStatus,
    packStatus, packRetry, packPreview.root, thumbnails, confirmBox, deleteDialog);
  body.append(packsCard, zipCard);

  let settings: PanelSettings | undefined;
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
  let packNotice: { text: SettingsCopy; error: boolean } | null = null;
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
    bindSettingsCopy(effective, "textContent", () => current ? t('settings.approval.current', { mode: packName(current), source: t(SCOPE_LABEL[current.scope]) }) : '');
    activeSelect.replaceChildren(...PACK_SCOPES.map((groupScope) => {
      const group = el('optgroup');
      bindSettingsCopy(group, "label", () => t(SCOPE_LABEL[groupScope]));
      for (const pack of settings!.packs.filter((item) => item.scope === groupScope)) {
        group.append(option(packKey(pack), () => packName(pack)));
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
    if (!avatar || entry?.status !== 'ready') {
      bindSettingsCopy(packCaption, "textContent", '');
      packPreview.avatar.replaceChildren();
      return;
    }
    const key = selectedAvatar;
    const label = () => settingsDescriptorText(entry.labels.get(key), avatar.label);
    const state = selectedState(packState);
    bindSettingsCopy(packCaption, "textContent", label);
    renderAvatar(packPreview.avatar, { label: label(), asset: avatar, state });
    bindAvatarArtCopy(packPreview.avatar, label, state);
  }

  function bindAvatarArtCopy(host: HTMLElement, label: () => string, state: ActivityState): void {
    const indicator = host.querySelector<HTMLElement>(".state-bubble, .state-badge");
    if (indicator) bindSettingsCopy(indicator, "aria-label", () => STATE_LABEL[state]);
    const initial = host.querySelector<HTMLElement>(".avatar-fallback");
    if (initial) bindSettingsCopy(initial, "textContent", () => Array.from(label().trim())[0]?.toUpperCase() ?? "?");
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
    if (pack) bindSettingsCopy(packDelete, "title", () => t('avatarSettings.paintPack.packDeleteTitle', { name: packName(pack) }));
    const entry = packEntry(pack);
    packRetry.hidden = entry?.status !== 'error';
    thumbnails.replaceChildren();
    const avatars = entry?.status === 'ready' ? entry.avatars : undefined;
    const caption = () => entry?.status === 'error' ? t('avatarSettings.paintPack.caption')
      : !pack ? '' : !avatars ? t('avatarSettings.paintPack.caption2') : !avatars.size ? t('avatarSettings.paintPack.caption3')
      : pack.author ? t('avatarSettings.paintPack.caption4', { author: pack.author }) : t('avatarSettings.paintPack.caption5', { size: avatars.size });
    if (packNotice) setStatus(packStatus, packNotice.text, packNotice.error);
    else setStatus(packStatus, caption, entry?.status === 'error');
    if (!avatars?.has(selectedAvatar)) selectedAvatar = avatars?.keys().next().value ?? '';
    for (const [key, asset] of avatars ?? []) {
      const thumb = button('', '');
      thumb.classList.add('as-thumbnail');
      thumb.dataset.avatarKey = key;
      thumb.title = key;
      const art = el('div', 'as-thumbnail-art');
      const label = () => settingsDescriptorText(entry?.status === 'ready' ? entry.labels.get(key) : undefined, asset.label);
      renderAvatar(art, { label: label(), state: 'idle', asset });
      bindAvatarArtCopy(art, label, 'idle');
      thumb.append(art, el('span', '', label));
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
      const labels = new Map<string, unknown>();
      const { avatars } = await loadAvatarPages(async (cursor) => {
        const page = await call('team_ui_avatar_pack_get', {
          view_token: currentToken, pack_id: pack.id, pack_scope: pack.scope, ...(cursor ? { cursor } : {}),
        }, request.signal);
        const descriptors = record(page.avatar_label_i18n);
        for (const [slot, descriptor] of Object.entries(descriptors ?? {})) {
          if (labels.size >= 200) break;
          if (!labels.has(slot)) labels.set(slot, descriptor);
        }
        return page;
      }, request.signal);
      result = { status: 'ready', avatars, labels };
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
    bindSettingsCopy(zipDestination, "textContent", () => t('avatarSettings.updateBusy.zipDestinationTextContent'));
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
    setStatus(loadStatus, () => t('avatarSettings.readPanel.setStatus'));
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
      setStatus(loadStatus, () => t('avatarSettings.readPanel.setStatus2'), true);
      loadRetry.hidden = false;
    } finally {
      if (version === generation) { loading = false; updateBusy(); }
    }
  }

  async function mutate(statusNode: HTMLElement, pending: SettingsCopy, operation: () => Promise<void>): Promise<void> {
    if (!token || !settings || loading || mutating || switching) return;
    const version = generation;
    mutating = true;
    setStatus(statusNode, pending);
    updateBusy();
    try { await operation(); } catch (error) {
      if (version === generation) setStatus(statusNode, () => error instanceof Error ? error.message : t('avatarSettings.mutate.setStatus'), true);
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
      setStatus(loadStatus, () => t('avatarSettings.refreshSettings.setStatus'), true);
      loadRetry.hidden = false;
    }
  }

  function requestSwitch(pack: AvatarPackSummary): void {
    pendingSwitch = pack;
    restoreSelection();
    bindSettingsCopy(confirmText, "textContent", () => t('avatarSettings.requestSwitch.confirmTextTextContent', { name: packName(pack), scopeLabel: t(SCOPE_LABEL[pack.scope]) }));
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
    await mutate(packStatus, () => t('avatarSettings.savePackSelection.mutate'), async () => {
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
              text: () => t('avatarSettings.savePackSelection.text', { name: packName(pack), currentProjectDetail: held ? t('avatarSettings.savePackSelection.text2', { name: packName(held) }) : '' }),
              error: true,
            };
            renderSettings();
            onChanged();
            void refreshSettings(version, viewToken, () => {
              if (hasProjectOverride()) return;
              packNotice = { text: () => t('avatarSettings.savePackSelection.text3', { name: packName(pack) }), error: false };
            });
            return;
          }
        }
        settings = result;
        closePendingSwitch();
        selectedAvatar = '';
        clearPackCache();
        setStatus(packStatus, () => clearProject ? t('avatarSettings.savePackSelection.setStatus', { name: packName(pack) })
          : t('avatarSettings.savePackSelection.setStatus2', { name: packName(pack), scopeLabel: t(SCOPE_LABEL[pack.scope]) }));
        renderSettings();
        onChanged();
      } catch {
        if (version !== generation) return;
        restoreSelection();
        setStatus(packStatus, () => t('avatarSettings.savePackSelection.setStatus3'), true);
      }
    });
  }

  async function clearProjectOverride(): Promise<void> {
    const viewToken = token;
    if (!settings || !viewToken) return;
    const version = generation;
    packNotice = null;
    await mutate(packStatus, () => t('avatarSettings.clearProjectOverride.mutate'), async () => {
      try {
        const result = readSettings(await call('team_ui_avatar_bindings_save', {
          view_token: viewToken, scope: 'workspace', active_pack_id: null, bindings: {},
        }));
        if (version !== generation) return;
        settings = result;
        selectedAvatar = '';
        clearPackCache();
        const inherited = inheritedPack(settings);
        setStatus(packStatus, () => inherited ? t('avatarSettings.clearProjectOverride.setStatus', { name: packName(inherited), scopeLabel: t(SCOPE_LABEL[inherited.scope]) })
          : t('avatarSettings.clearProjectOverride.setStatus2'));
        renderSettings();
        onChanged();
      } catch {
        if (version !== generation) return;
        restoreSelection();
        setStatus(packStatus, () => t('avatarSettings.clearProjectOverride.setStatus3'), true);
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
    await mutate(zipStatus, () => t('avatarSettings.importZip.mutate'), async () => {
      try {
        const { manifest, files } = await readAvatarZip(file, signal);
        ensureCurrent();
        const packId = manifest.id;
        if (typeof packId !== 'string' || !PACK_ID.test(packId) || packId === DEFAULT_AVATAR_PACK_ID
            || AVATAR_RESERVED_PACK_IDS.includes(packId) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(packId)) {
          throw new AvatarZipError(t('avatarSettings.importZip.mutate2'));
        }
        // Do not cancel the begin reply: it may already have reserved a stage. An
        // invalidated view must still learn the id and abort using its own token.
        const started = await callPack('import_begin', viewToken, { scope: 'global', manifest, overwrite });
        if (typeof started.import_id === 'string' && /^[a-f0-9]{32}$/u.test(started.import_id)) importId = started.import_id;
        ensureCurrent();
        const expected = started.expected_files;
        if (!importId || started.pack_id !== packId || !Array.isArray(expected) || expected.length < 1 || expected.length > 128
            || !expected.every((name): name is string => typeof name === 'string') || new Set(expected).size !== expected.length) {
          throw new AvatarZipError(t('avatarSettings.importZip.mutate3'));
        }
        const images = expected.map(name => {
          const bytes = files.get(name);
          if (!bytes) throw new AvatarZipError(t('avatarSettings.importZip.images'));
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
          setStatus(zipStatus, () => t('avatarSettings.sendBatch.setStatus', { uploaded, imagesCount: images.length }));
        };
        setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus', { imagesCount: images.length }));
        for (const { name, bytes } of images) {
          const png = base64(bytes);
          if (batchLength + png.length > ZIP_BATCH_CHARS) await sendBatch();
          batch.push({ name, png }); batchLength += png.length;
        }
        await sendBatch();
        ensureCurrent();
        publishing = true; operation.canCancel = false; updateBusy();
        setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus2'));
        const reply = await callPack('import_commit', viewToken, { scope: 'global', import_id: importId, activate: true });
        if (reply.ok !== true || reply.pack_id !== packId) throw new Error('Invalid avatar commit response.');
        committed = true;
        if (sameView(version, viewToken) && overwrite) zipOverwrite.checked = false;
        await refreshSettings(version, viewToken, () => {
          selectedAvatar = '';
          setStatus(zipStatus, () => hasProjectOverride()
            ? t('avatarSettings.importZip.setStatus3', { packId })
            : t('avatarSettings.importZip.setStatus4', { packId }));
        });
      } catch (error) {
        if (!currentView(version, viewToken)) return;
        if (signal.aborted && !publishing) setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus5'));
        else if (isPackConflict(error)) setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus6'), true);
        else if (error instanceof AvatarZipError) setStatus(zipStatus, () => avatarZipErrorText(error), true);
        else if (publishing) {
          setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus7'), true);
          loadRetry.hidden = false;
        } else setStatus(zipStatus, () => t('avatarSettings.importZip.setStatus8'), true);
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
    await mutate(packDeleteStatus, () => t('avatarSettings.deletePack.mutate'), async () => {
      try {
        const reply = await callPack('delete', viewToken, { scope: pack.scope, pack_id: pack.id });
        if (reply.ok !== true || reply.pack_id !== pack.id) throw new Error('Invalid avatar delete response.');
        await refreshSettings(version, viewToken, () => {
          selectedAvatar = '';
          setStatus(packDeleteStatus, () => t('avatarSettings.deletePack.setStatus', { name: packName(pack) }));
        });
      } catch {
        if (currentView(version, viewToken)) {
          setStatus(packDeleteStatus, () => t('avatarSettings.deletePack.setStatus2'), true);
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
    setStatus(zipStatus, () => t('avatarSettings.createAvatarSettingsPanel.setStatus'));
    updateBusy();
  });
  packDelete.addEventListener('click', () => {
    const pack = selectedPack();
    if (!active || !token || packDelete.disabled || deleteDialog.open || !isDeletablePack(pack)) return;
    setStatus(packDeleteStatus, '');
    pendingPackDelete = pack;
    bindSettingsCopy(deleteNote, "textContent", () => t('avatarSettings.createAvatarSettingsPanel.deleteNoteTextContent', { scopeLabel: t(SCOPE_LABEL[pack.scope]), name: packName(pack) }));
    deleteDialog.showModal();
    deleteCancel.focus();
  });
  deleteDialog.addEventListener('cancel', (event) => { event.preventDefault(); closePackDelete(true); });
  deleteCancel.addEventListener('click', () => closePackDelete(true));
  deleteApply.addEventListener('click', () => {
    const pack = closePackDelete();
    if (pack) void deletePack(pack);
  });

  const unsubscribeLocale = onLocaleChange(() => {
    refreshSettingsCopy(panel);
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
      if (!token) { setStatus(loadStatus, () => t('avatarSettings.setContext.setStatus')); return; }
      if (tokenChanged || opened || finishedSwitch) void readPanel();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeLocale();
      reset();
      panel.remove();
    },
  };
}

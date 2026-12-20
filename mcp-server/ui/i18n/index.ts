import { COMPACT_EN, EN } from './locales/en.js';
import { ZH_CN, type I18nKey } from './locales/zh-CN.js';

export type { I18nKey } from './locales/zh-CN.js';
export type UiLocale = 'zh-CN' | 'en';
export type LocalePreference = 'auto' | UiLocale;
export const DEFAULT_LOCALE: UiLocale = 'zh-CN';
export const LOCALE_CACHE_KEY = 'agent-team.locale';

export interface LocaleHints {
  urlLang?: unknown;
  hostLocale?: unknown;
  /** Ordered list, with navigator.language appended as a fallback if available. */
  browserLanguages?: readonly unknown[];
}

export interface LocaleResolution extends LocaleHints {
  preference?: unknown;
}

export function normalizeLocale(raw: unknown): UiLocale | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value.startsWith('zh')) return 'zh-CN';
  if (value.startsWith('en')) return 'en';
  return null;
}

function isUiLocale(value: unknown): value is UiLocale {
  return value === 'zh-CN' || value === 'en';
}

export function resolveLocale({ preference, urlLang, hostLocale, browserLanguages }: LocaleResolution = {}): UiLocale {
  if (isUiLocale(preference)) return preference;
  const hinted = normalizeLocale(urlLang) ?? normalizeLocale(hostLocale);
  if (hinted !== null) return hinted;
  for (const language of browserLanguages ?? []) {
    const locale = normalizeLocale(language);
    if (locale !== null) return locale;
  }
  return DEFAULT_LOCALE;
}

// Keep this runtime usable by pure view helpers exercised under the server tsconfig.
interface I18nRoot {
  nodeType: number;
  ownerDocument?: I18nDocument | null;
  querySelectorAll(selector: string): { forEach(callback: (node: I18nElement) => void): void };
}
interface I18nDocument extends I18nRoot { documentElement: { lang: string } | null }
interface I18nElement extends I18nRoot {
  childElementCount: number;
  textContent: string | null;
  matches(selector: string): boolean;
  closest(selector: string): I18nElement | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

const browserGlobals = globalThis as typeof globalThis & {
  location?: { search: string };
  navigator?: { languages?: readonly string[]; language?: string };
  localStorage?: LocaleStorage;
  document?: I18nDocument;
};

/** Capture once on mount; the URL hint belongs to this view, not the saved preference. */
export function readStartupLocaleHints(): LocaleHints {
  const search = browserGlobals.location?.search;
  const browser = browserGlobals.navigator;
  return {
    urlLang: search === undefined ? null : new URLSearchParams(search).get('lang'),
    browserLanguages: [...(browser?.languages ?? []), browser?.language],
  };
}

type LocaleStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/** Cache contents are an effective locale, never a user preference or authority. */
export function readLocaleCache(storage?: LocaleStorage): UiLocale | null {
  try {
    const cached = (storage ?? browserGlobals.localStorage)?.getItem(LOCALE_CACHE_KEY);
    return isUiLocale(cached) ? cached : null;
  } catch {
    return null;
  }
}

export function writeLocaleCache(locale: UiLocale, storage?: LocaleStorage): void {
  try {
    (storage ?? browserGlobals.localStorage)?.setItem(LOCALE_CACHE_KEY, locale);
  } catch { /* Sandboxed panes may deny storage access. */ }
}

/** Resolve the first frame only, before the authoritative backend preference arrives. */
export function resolveInitialLocale(sources: LocaleResolution = readStartupLocaleHints()): UiLocale {
  if (isUiLocale(sources.preference) || sources.preference === 'auto' || normalizeLocale(sources.urlLang) !== null) {
    return resolveLocale(sources);
  }
  return readLocaleCache() ?? resolveLocale(sources);
}

export interface LocaleCalibrationRequest { readonly generation: number }

/** A last-started calibration read cannot overwrite a newer read or local choice. */
export class LocaleCalibration {
  private locale: UiLocale;
  private selected: LocalePreference | undefined;
  private active: LocaleCalibrationRequest | undefined;
  private generation = 0;
  private chosenByUser = false;
  private hints: LocaleHints;

  constructor(current: UiLocale, private readonly applyLocale = setLocale, hints: LocaleHints = readStartupLocaleHints()) {
    this.locale = current;
    this.hints = { ...hints };
  }

  get current(): UiLocale { return this.locale; }
  get preference(): LocalePreference | undefined { return this.selected; }

  begin(): LocaleCalibrationRequest | null {
    if (this.chosenByUser) return null;
    return this.active = { generation: ++this.generation };
  }

  /** Only a validated backend preference reconciles the first-frame locale. */
  accept(request: LocaleCalibrationRequest, preference: unknown): boolean {
    if (this.active !== request) return false;
    this.active = undefined;
    if (preference !== 'auto' && !isUiLocale(preference)) return false;
    this.selected = preference;
    this.reconcile();
    return true;
  }

  abort(request: LocaleCalibrationRequest): void {
    if (this.active === request) this.active = undefined;
  }

  /** Call for a committed local choice; `auto` also supersedes outstanding reads. */
  noteUserChoice(preference: LocalePreference): void {
    this.active = undefined;
    this.chosenByUser = true;
    this.selected = preference;
    this.reconcile();
  }

  /** Late host-context changes can resolve `auto` without replacing the startup URL hint. */
  updateHints(hints: Omit<LocaleHints, 'urlLang'>): void {
    this.hints = { ...this.hints, ...hints, urlLang: this.hints.urlLang };
    this.reconcile();
  }

  private reconcile(): void {
    if (this.selected === undefined) return;
    const next = resolveLocale({ ...this.hints, preference: this.selected });
    if (next === this.locale) return;
    this.locale = next;
    this.applyLocale(next);
  }
}

export type I18nParams = Readonly<Record<string, string | number | bigint | boolean>>;
export type LocaleListener = (locale: UiLocale) => void;
const listeners = new Set<LocaleListener>();
let locale: UiLocale = DEFAULT_LOCALE;

export function getLocale(): UiLocale { return locale; }

export function setLocale(next: UiLocale): void {
  writeLocaleCache(next);
  if (next === locale) return;
  locale = next;
  for (const listener of [...listeners]) listener(next);
}

export function onLocaleChange(listener: LocaleListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function interpolate(text: string, params?: I18nParams): string {
  return params === undefined ? text : text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (whole, name: string) => {
    return Object.hasOwn(params, name) && params[name] !== undefined ? String(params[name]) : whole;
  });
}

/** Returns text, not HTML. Use a text sink (such as textContent) for rendering. */
export function t(key: I18nKey, params?: I18nParams): string {
  return interpolate((locale === 'en' ? EN : ZH_CN)[key], params);
}

/** Compact variants are optional; format and interpolate the same way as full text. */
export function tCompact(key: I18nKey, params?: I18nParams): string {
  const compact = locale === 'en' ? COMPACT_EN[key] : undefined;
  return compact === undefined ? t(key, params) : interpolate(compact, params);
}

export function formatNumber(value: number | bigint, opts?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, opts).format(value);
}

export function formatDateTime(value: Date | number, opts?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale, opts).format(value);
}

const STATIC_ATTRIBUTES = ['data-i18n', 'data-i18n-aria', 'data-i18n-title', 'data-i18n-placeholder', 'data-i18n-alt'] as const;
const STATIC_SELECTOR = STATIC_ATTRIBUTES.map((name) => `[${name}]`).join(',');
const compactTitles = new WeakMap<I18nElement, string | null>();
const fallbackText = new WeakMap<I18nElement, string>();
const textParams = new WeakMap<I18nElement, I18nParams>();

/** Bind a text-only dynamic label so a locale change doesn't rebuild its control. */
export function localizeText(node: I18nElement, key: I18nKey, params?: I18nParams): void {
  node.setAttribute('data-i18n', key);
  node.removeAttribute('data-i18n-fallback');
  if (params === undefined) textParams.delete(node);
  else textParams.set(node, params);
  applyStaticNode(node);
}

export function localizeAlt(node: I18nElement, key: I18nKey, params: I18nParams): void {
  node.setAttribute('data-i18n-alt', key);
  textParams.set(node, params);
  applyStaticNode(node);
}

function staticKey(node: I18nElement, attr: typeof STATIC_ATTRIBUTES[number]): I18nKey | undefined {
  const value = node.getAttribute(attr);
  return value !== null && Object.hasOwn(ZH_CN, value) ? value as I18nKey : undefined;
}

function applyStaticNode(node: I18nElement): void {
  const text = staticKey(node, 'data-i18n');
  const aria = staticKey(node, 'data-i18n-aria');
  const title = staticKey(node, 'data-i18n-title');
  const placeholder = staticKey(node, 'data-i18n-placeholder');
  const compact = node.hasAttribute('data-i18n-compact') && node.closest('[data-compact]')?.getAttribute('data-compact') === 'true';
  const compactKey = text ?? placeholder;
  // data-i18n is for a text-only node; use a nested label span if it owns icons or controls.
  if (text !== undefined) {
    const params = textParams.get(node);
    const translated = compact ? tCompact(text, params) : t(text, params);
    // A view can take over a first-frame placeholder after it mounts.
    const fallback = node.hasAttribute('data-i18n-fallback');
    if (!fallback || (node.childElementCount === 0 && node.textContent === (fallbackText.get(node) ?? ZH_CN[text]))) {
      if (node.textContent !== translated) node.textContent = translated;
      if (fallback) fallbackText.set(node, translated);
    }
  }
  if (aria !== undefined) node.setAttribute('aria-label', t(aria));
  const alt = staticKey(node, 'data-i18n-alt');
  if (alt !== undefined) node.setAttribute('alt', t(alt, textParams.get(node)));
  if (placeholder !== undefined) node.setAttribute('placeholder', compact ? tCompact(placeholder) : t(placeholder));
  if (compact && compactKey !== undefined) {
    if (title === undefined && !compactTitles.has(node)) compactTitles.set(node, node.getAttribute('title'));
    node.setAttribute('title', t(compactKey));
  } else {
    const previous = compactTitles.get(node);
    compactTitles.delete(node);
    if (title !== undefined) node.setAttribute('title', t(title));
    else if (previous === null) node.removeAttribute('title');
    else if (previous !== undefined) node.setAttribute('title', previous);
  }
}

export function applyStaticI18n(root: I18nRoot | undefined = browserGlobals.document): void {
  if (root === undefined) return;
  const doc = root.nodeType === 9 ? root as I18nDocument : root.ownerDocument;
  if (doc?.documentElement !== undefined && doc.documentElement !== null) doc.documentElement.lang = locale;
  // nodeType works with elements from a different realm (e.g. an iframe).
  if (root.nodeType === 1 && (root as I18nElement).matches(STATIC_SELECTOR)) applyStaticNode(root as I18nElement);
  root.querySelectorAll(STATIC_SELECTOR).forEach(applyStaticNode);
}

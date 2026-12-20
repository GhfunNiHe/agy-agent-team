import { getLocale, onLocaleChange, t } from "./i18n/index.js";
import { bindSettingsCopy, refreshSettingsCopy, settingsDescriptorText, type SettingsCopy } from "./model-settings.js";
import { connectionDiagnosticFeedback } from "./connection-diagnostic.js";
import { glideChoice } from "./interaction-motion.js";
import { animateSection } from "./shared-transition.js";

type Scope = "workspace" | "global";
type ConfigOrigin = Scope | "builtin";
type Kind = "search" | "fetch";
type Method = "GET" | "POST";
type AuthType = "bearer" | "header" | "query" | "none";
type ToolCall = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
type Tone = "info" | "ok" | "error";

interface WebDraft {
  kind: Kind;
  id: string;
  displayName: string;
  endpoint: string;
  method: Method;
  authType: AuthType;
  authName?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  clearKey?: boolean;
  enabled?: boolean;
  reuseDeepSeekKey?: boolean;
  requestTemplate?: string;
  resultsPath?: string;
  titleField?: string;
  urlField?: string;
  snippetField?: string;
  publishedField?: string;
  contentPath?: string;
}

interface Provider {
  displayName_i18n?: unknown;
  draft: Omit<WebDraft, "apiKey" | "clearKey">;
  preset: boolean;
  configOrigin: ConfigOrigin | undefined;
  configured: boolean;
  literalSaved: boolean;
  envDetected: boolean;
  envVar: string;
  authorizationRequired: boolean;
  protectedBinding: boolean;
}

interface Routes { search: string; fetch: string; fallback: boolean; allowProxyFakeIpWebFetch: boolean }
interface Configuration { search: Provider[]; fetch: Provider[]; routes: Routes }

const KINDS = ["search", "fetch"] as const;
const LABELS = { search: "webSettings.search", fetch: "webSettings.fetch" } as const;
const LIMIT = { id: 64, name: 120, endpoint: 4096, authName: 64, key: 4096, env: 128, template: 4096, path: 180 };
const ID = /^[a-z0-9][a-z0-9._-]*$/u;
const RESERVED_ID = new Set(["auto", "http", "__proto__", "prototype", "constructor"]);
const BAD_PATH = new Set(["__proto__", "prototype", "constructor"]);
const SECRET_PARAM = /^(?:api[-_.]?key|access[-_.]?token|client[-_.]?secret|token|authorization|auth|password|secret|signature|key)$/iu;
const ENV = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;
const DEEPSEEK_ENDPOINTS = { search: "https://api.deepseek.com/v1/tools/search", fetch: "https://api.deepseek.com/v1/tools/fetch" };
const confirmBinding = () => t("webSettings.confirmBinding");
const PATHS = ["resultsPath", "titleField", "urlField", "snippetField", "publishedField", "contentPath"] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function authMode(value: unknown): AuthType {
  return value === "bearer" || value === "header" || value === "query" ? value : "none";
}

function readRows(raw: unknown[], kind: Kind): Provider[] {
  const rows: Provider[] = [];
  const ids = new Set<string>();
  for (const item of raw.slice(0, 256)) {
    const row = record(item);
    if (!row || row.kind !== kind || typeof row.id !== "string" || row.id.length > LIMIT.id || !ID.test(row.id) || ids.has(row.id)) continue;
    ids.add(row.id);
    // Explicit allowlist: ignore credentials other than the status fields below.
    const draft: Provider["draft"] = {
      kind, id: row.id, displayName: text(row.displayName, LIMIT.name) || row.id,
      endpoint: text(row.endpoint, LIMIT.endpoint), method: row.method === "POST" ? "POST" : "GET",
      authType: authMode(row.authType), authName: text(row.authName, LIMIT.authName),
      apiKeyEnv: text(row.apiKeyEnv, LIMIT.env), enabled: row.enabled === true,
      reuseDeepSeekKey: row.reuseDeepSeekKey === true, requestTemplate: text(row.requestTemplate, LIMIT.template),
    };
    for (const key of PATHS) draft[key] = text(row[key], LIMIT.path);
    const credential = record(row.credential);
    const envVar = text(credential?.envVar, LIMIT.env);
    const origin = row.configOrigin;
    const configOrigin = origin === "builtin" || origin === "global" || origin === "workspace" ? origin : undefined;
    rows.push({ draft, displayName_i18n: row.displayName_i18n, preset: row.preset === true, configOrigin, configured: credential?.configured === true,
      literalSaved: credential?.literalSaved === true, envDetected: credential?.envDetected === true, envVar: ENV.test(envVar) ? envVar : "",
      authorizationRequired: credential?.authorizationRequired === true, protectedBinding: credential?.protectedBinding === true });
  }
  return rows;
}

function readConfig(raw: Record<string, unknown>): Configuration {
  const routes = record(raw.routes);
  if (!Array.isArray(raw.search) || !Array.isArray(raw.fetch) || !routes) throw new Error("invalid_config");
  const route = (value: unknown, fallback: string): string => {
    const id = text(value, LIMIT.id);
    return ID.test(id) ? id : fallback;
  };
  return { search: readRows(raw.search, "search"), fetch: readRows(raw.fetch, "fetch"),
    routes: {
      search: route(routes.search, "auto"),
      fetch: route(routes.fetch, "http"),
      fallback: routes.fallback === true,
      allowProxyFakeIpWebFetch: routes.allowProxyFakeIpWebFetch !== false,
    } };
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, content?: SettingsCopy): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (content !== undefined) bindSettingsCopy(el, "textContent", content);
  return el;
}

function button(label: SettingsCopy, extra = ""): HTMLButtonElement {
  const el = node("button", `web-settings-button ${extra}`.trim(), label);
  el.type = "button";
  return el;
}

function field(label: SettingsCopy, control: HTMLElement, wide = false): HTMLLabelElement {
  const wrapper = node("label", wide ? "web-settings-field web-settings-wide" : "web-settings-field");
  wrapper.append(node("span", "web-settings-label", label), control);
  return wrapper;
}

function checkbox(label: SettingsCopy, value: boolean): { row: HTMLLabelElement; input: HTMLInputElement } {
  const row = node("label", "web-settings-check");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = value;
  row.append(input, node("span", "", label));
  return { row, input };
}

function select(options: ReadonlyArray<readonly [string, SettingsCopy]>, value: string): HTMLSelectElement {
  const control = node("select", "web-settings-control");
  for (const [id, label] of options) {
    const option = node("option", "", label);
    option.value = id;
    control.append(option);
  }
  control.value = value;
  return control;
}

function input(value: string | undefined, limit: number, placeholder = ""): HTMLInputElement {
  const control = node("input", "web-settings-control");
  control.type = "text";
  control.value = value ?? "";
  control.placeholder = placeholder;
  control.maxLength = limit;
  control.autocomplete = "off";
  control.spellcheck = false;
  return control;
}

function httpEndpoint(value: string): URL | undefined {
  if (!/^https?:\/\/[^/?#]+/iu.test(value) || /[\\\u0000- \u007f]/u.test(value) || /^https?:\/\/[^/?#]*@/iu.test(value) || value.includes("#")) return undefined;
  try {
    const url = new URL(value);
    if (url.href.length <= LIMIT.endpoint && (url.protocol === "https:" || loopback(url))) return url;
  } catch { /* A partially typed endpoint is expected while editing. */ }
  return undefined;
}

function loopback(url: URL | undefined): boolean {
  const host = url?.hostname;
  return host === "localhost" || host === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(host ?? "") || /^127(?:\.\d{1,3}){3}$/u.test(host ?? "");
}

function direct(draft: Provider["draft"]): boolean { return draft.kind === "fetch" && draft.id === "http"; }

function ready(provider: Provider): boolean {
  return !provider.authorizationRequired && (direct(provider.draft) || (provider.draft.enabled === true && (provider.draft.authType === "none" || provider.configured)));
}

function routedProvider(data: Configuration, kind: Kind, id: string): Provider | undefined {
  if (id !== "auto") return data[kind].find((provider) => provider.draft.id === id);
  return data[kind].find((provider) => !direct(provider.draft) && ready(provider))
    ?? data[kind].find((provider) => provider.draft.enabled && provider.authorizationRequired) ?? data[kind].find(ready);
}

function providerName(provider: Provider): string {
  return settingsDescriptorText(provider.displayName_i18n, provider.draft.displayName);
}

function credentialLabel(provider: Provider): string {
  const { draft } = provider;
  if (provider.authorizationRequired) return confirmBinding();
  if (provider.protectedBinding) return t("webSettings.credentialLabel.copy");
  if (direct(draft) || draft.authType === "none") return t("webSettings.credentialLabel.copy2");
  if (draft.reuseDeepSeekKey) return provider.configured ? t("webSettings.credentialLabel.copy3") : t("webSettings.credentialLabel.copy4");
  if (provider.envDetected && provider.envVar) return t("webSettings.credentialLabel.copy5", { envVar: provider.envVar });
  return provider.configured ? t("webSettings.credentialLabel.copy6") : t("webSettings.credentialLabel.copy7");
}

function providerKey(draft: Pick<WebDraft, "kind" | "id">): string { return `${draft.kind}:${draft.id}`; }

interface Anchor { trigger: HTMLButtonElement; slot: HTMLElement }
interface Editor {
  form: HTMLFormElement;
  key: HTMLInputElement;
  anchor: string;
  identity(): string;
  isDirty(): boolean;
}
interface Probe { controller: AbortController; trigger: HTMLButtonElement; status: HTMLParagraphElement }

export function createWebSettingsPanel(root: HTMLElement, call: ToolCall, onStateChange?: () => void): {
  update(scope: Scope, active: boolean, contextKey: string): void; isDirty(): boolean; isBusy(): boolean; dispose(): void;
} {
  const panel = node("section", "web-settings");
  panel.hidden = true;
  bindSettingsCopy(panel, "aria-label", () => t("webSettings.createWebSettingsPanel.setAttribute"));
  const body = node("div", "web-settings-body");
  const notice = node("p", "web-settings-notice");
  const live = node("p", "web-settings-sr-only");
  live.setAttribute("role", "status");
  panel.append(live, notice, body);
  root.replaceChildren(panel);

  let active = false;
  let disposed = false;
  let scope: Scope = "global";
  let contextKey = "";
  let generation = 0;
  let writing = false;
  let config: Configuration | undefined;
  let routeDraft: Routes | undefined;
  let editor: Editor | undefined;
  let confirmation: HTMLDialogElement | undefined;
  let reading: AbortController | undefined;
  let probe: Probe | undefined;
  const disabled = new Map<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement, boolean>();
  const addAnchor = "add";
  const anchors = new Map<string, Anchor>();
  const rowStatuses = new Map<string, HTMLParagraphElement>();
  const listStatuses = new Map<Kind, HTMLParagraphElement>();
  let routeStatus: HTMLParagraphElement | undefined;

  function current(started: number): boolean { return active && !disposed && generation === started; }

  function announce(message: SettingsCopy, tone: Tone = "info", show = true): void {
    bindSettingsCopy(live, "textContent", message);
    bindSettingsCopy(notice, "textContent", show ? message : "");
    notice.dataset.tone = tone;
  }

  function inlineStatus(): HTMLParagraphElement { return node("p", "web-settings-feedback"); }

  function feedback(local: HTMLParagraphElement, message: SettingsCopy, tone: Tone): void {
    bindSettingsCopy(local, "textContent", message);
    local.dataset.tone = tone;
    announce(message, tone, false);
  }

  function setWriting(value: boolean): void {
    if (writing === value) return;
    writing = value;
    if (writing) {
      const controls = body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLSelectElement>("button, input, select, textarea");
      for (const control of controls) { disabled.set(control, control.disabled); control.disabled = true; }
    } else {
      for (const [control, wasDisabled] of disabled) control.disabled = wasDisabled;
      disabled.clear();
    }
    onStateChange?.();
  }

  function stopProbe(): void {
    const pending = probe;
    if (!pending) return;
    probe = undefined;
    pending.trigger.removeAttribute("aria-disabled");
    if (pending.status.dataset.tone === "info") bindSettingsCopy(pending.status, "textContent", "");
    pending.controller.abort();
  }

  function clearConfirmation(): void {
    const dialog = confirmation;
    confirmation = undefined;
    dialog?.close();
    dialog?.remove();
  }

  function confirmAction(title: SettingsCopy, message: SettingsCopy, label: SettingsCopy, back: HTMLElement, accept: () => void, stayLabel: SettingsCopy = () => t("common.cancel")): void {
    if (!active || disposed || writing || confirmation) return;
    const dialog = node("dialog", "web-settings-confirm");
    bindSettingsCopy(dialog, "aria-label", title);
    dialog.setAttribute("aria-describedby", "web-settings-confirm-message");
    const description = node("p", "web-settings-note", message);
    description.id = "web-settings-confirm-message";
    const actions = node("div", "web-settings-actions");
    const stay = button(stayLabel);
    const proceed = button(label, "web-settings-danger");
    proceed.dataset.action = "confirm";
    dialog.append(node("h4", "web-settings-title", title), description, actions);
    actions.append(stay, proceed);
    panel.append(dialog);
    confirmation = dialog;
    const started = generation;
    function finish(accepted: boolean): void {
      if (!current(started) || confirmation !== dialog) return;
      clearConfirmation();
      if (back.isConnected) back.focus({ preventScroll: true });
      if (accepted) accept();
    }
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(false); });
    proceed.addEventListener("click", () => finish(true));
    stay.addEventListener("click", () => finish(false));
    dialog.showModal();
    stay.focus();
  }

  function guardEditor(back: HTMLElement, accept: () => void): void {
    if (editor?.isDirty()) confirmAction(() => t("webSettings.guardEditor.discardDraft"), () => t("webSettings.guardEditor.discardDraft2"),
      () => t("chrome.discard.confirm"), back, accept, () => t("chrome.discard.stay"));
    else accept();
  }

  function editorAnchor(currentEditor: Editor): Anchor | undefined {
    return anchors.get(currentEditor.anchor) ?? anchors.get(addAnchor);
  }

  function closeEditor(restoreFocus = false): void {
    if (!editor) return;
    const previous = editor;
    editor = undefined;
    if (probe && previous.form.contains(probe.trigger)) stopProbe();
    previous.key.value = "";
    previous.form.remove();
    const trigger = editorAnchor(previous)?.trigger;
    trigger?.setAttribute("aria-expanded", "false");
    trigger?.removeAttribute("aria-controls");
    if (restoreFocus && active && !disposed) trigger?.focus({ preventScroll: true });
  }

  function mountEditor(currentEditor: Editor): void {
    const anchor = editorAnchor(currentEditor);
    if (!anchor) return;
    anchor.slot.append(currentEditor.form);
    anchor.trigger.setAttribute("aria-expanded", "true");
    anchor.trigger.setAttribute("aria-controls", currentEditor.form.id);
  }

  function reset(): void {
    generation++;
    reading?.abort();
    reading = undefined;
    stopProbe();
    setWriting(false);
    clearConfirmation();
    closeEditor();
    config = undefined;
    routeDraft = undefined;
    anchors.clear();
    rowStatuses.clear();
    listStatuses.clear();
    routeStatus = undefined;
    body.replaceChildren();
    announce("");
  }

  async function load(): Promise<void> {
    if (!active || disposed || reading) return;
    const started = generation;
    const controller = new AbortController();
    reading = controller;
    body.replaceChildren();
    announce(() => t("webSettings.load.announce"));
    let data: Configuration;
    try { data = readConfig(await call("team_ui_web_config_get", { scope }, controller.signal)); }
    catch {
      if (!current(started) || reading !== controller) return;
      reading = undefined;
      announce(() => t("webSettings.load.announce2"), "error");
      const retry = button(() => t("common.retry"));
      retry.addEventListener("click", () => { if (retry.isConnected) void load(); });
      body.append(retry);
      return;
    }
    if (!current(started) || reading !== controller) return;
    reading = undefined;
    config = data;
    announce("");
    render({ ...data.routes });
  }

  function routeChanges(): Partial<Routes> {
    const changes: Partial<Routes> = {};
    if (!config || !routeDraft) return changes;
    for (const kind of KINDS) if (routeDraft[kind] !== config.routes[kind]) changes[kind] = routeDraft[kind];
    if (routeDraft.fallback !== config.routes.fallback) changes.fallback = routeDraft.fallback;
    if (routeDraft.allowProxyFakeIpWebFetch !== config.routes.allowProxyFakeIpWebFetch) {
      changes.allowProxyFakeIpWebFetch = routeDraft.allowProxyFakeIpWebFetch;
    }
    return changes;
  }

  async function write(
    request: (currentScope: Scope) => Promise<Record<string, unknown>>,
    onDone: (restoreFocus: boolean) => void, onFail: () => void,
    options: { keepRoutes?: boolean; keepEditor?: boolean; removed?: { kind: Kind; id: string } },
  ): Promise<void> {
    if (!active || disposed || writing || confirmation) return;
    const started = generation;
    const focused = document.activeElement;
    stopProbe();
    setWriting(true);
    let data: Configuration;
    try { data = readConfig(await request(scope)); }
    catch {
      if (!current(started)) return;
      setWriting(false);
      onFail();
      if (focused instanceof HTMLElement && focused.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true });
      return;
    }
    if (!current(started)) return;
    const restoreFocus = document.activeElement === focused || document.activeElement === document.body;
    setWriting(false);
    const retained = options.keepRoutes ? routeChanges() : {};
    const { removed } = options;
    if (removed && retained[removed.kind] === removed.id) delete retained[removed.kind];
    config = data;
    render({ ...data.routes, ...retained }, options.keepEditor);
    onDone(restoreFocus);
  }

  function renderRoutes(data: Configuration, draft: Routes): HTMLElement {
    const section = node("section", "web-settings-section web-settings-routes");
    const fields = node("div", "web-settings-grid");
    const fallback = checkbox(() => t("webSettings.renderRoutes.fallback"), draft.fallback);
    const allowProxyFakeIp = checkbox(() => t("webSettings.renderRoutes.allowProxyFakeIp"), draft.allowProxyFakeIpWebFetch);
    const footer = node("div", "web-settings-actions web-settings-route-actions");
    const save = button(() => t("webSettings.renderRoutes.save"), "web-settings-primary");
    save.dataset.action = "save-routes";
    const status = inlineStatus();
    const availability = node("p", "web-settings-note");
    routeStatus = status;
    const sync = () => {
      const dirty = Object.keys(routeChanges()).length > 0;
      save.disabled = !dirty;
      status.dataset.tone = "info";
      bindSettingsCopy(status, "textContent", () => dirty ? t("webSettings.sync.statusTextContent") : "");
      bindSettingsCopy(availability, "textContent", () => KINDS.flatMap((kind) => {
        const selected = routedProvider(data, kind, draft[kind]);
        if (selected?.authorizationRequired) return [t("webSettings.sync.availabilityTextContent", { kindLabel: t(LABELS[kind]), bindingNotice: confirmBinding() })];
        if (selected && ready(selected)) return [];
        return [kind === "fetch" && draft.fallback
          ? t("webSettings.sync.availabilityTextContent2") : t("webSettings.sync.availabilityTextContent3", { kindLabel: t(LABELS[kind]) })];
      }).join(" "));
    };
    for (const kind of KINDS) {
      const options: [string, SettingsCopy][] = [["auto", () => t("webSettings.renderRoutes.options")]];
      for (const provider of data[kind]) {
        const p = provider.draft;
        if (p.id === "auto") continue;
        const label = () => {
          const name = providerName(provider);
          if (ready(provider)) return name;
          const status = t(provider.authorizationRequired ? "webSettings.renderRoutes.label"
            : p.enabled ? "webSettings.renderRoutes.label2" : "webSettings.renderRoutes.label3");
          return getLocale() === "zh-CN" ? `${name}（${status}）` : `${name} (${status})`;
        };
        options.push([p.id, label]);
      }
      if (!options.some(([id]) => id === draft[kind])) options.push([draft[kind], () => t("webSettings.renderRoutes.push", { draft: draft[kind] })]);
      const control = select(options, draft[kind]);
      control.dataset.route = kind;
      control.addEventListener("change", () => { draft[kind] = control.value; sync(); });
      fields.append(field(() => kind === "search" ? t("webSettings.renderRoutes.field") : t("webSettings.renderRoutes.field2"), control));
    }
    fallback.input.dataset.route = "fallback";
    fallback.input.addEventListener("change", () => { draft.fallback = fallback.input.checked; sync(); });
    allowProxyFakeIp.input.dataset.route = "allowProxyFakeIpWebFetch";
    allowProxyFakeIp.input.addEventListener("change", () => { draft.allowProxyFakeIpWebFetch = allowProxyFakeIp.input.checked; sync(); });
    save.addEventListener("click", () => {
      if (writing || !save.isConnected) return;
      const routes = routeChanges();
      if (Object.keys(routes).length === 0) return;
      feedback(status, () => t("webSettings.renderRoutes.feedback"), "info");
      void write((scope) => call("team_ui_web_config_save", { scope, change: { routes } }), (restoreFocus) => {
        if (!routeStatus) return;
        feedback(routeStatus, () => t("webSettings.renderRoutes.feedback2"), "ok");
        if (restoreFocus) routeStatus.closest("section")?.querySelector("select")?.focus({ preventScroll: true });
      }, () => feedback(status, () => t("webSettings.renderRoutes.feedback3"), "error"), { keepEditor: true });
    });
    footer.append(status, save);
    section.append(node("h3", "web-settings-title", () => t("webSettings.renderRoutes.webSettingsTitle")), fields, fallback.row, allowProxyFakeIp.row, availability, footer);
    sync();
    return section;
  }

  async function test(draft: WebDraft, status: HTMLParagraphElement, trigger: HTMLButtonElement, isDraft = false,
    authorizationHint = false): Promise<void> {
    if (!active || disposed || writing || confirmation || !trigger.isConnected || probe?.trigger === trigger) return;
    stopProbe();
    const started = generation;
    const pending = { controller: new AbortController(), trigger, status };
    probe = pending;
    const title = () => isDraft ? t("webSettings.test.title") : t("webSettings.test.title2");
    trigger.setAttribute("aria-disabled", "true");
    feedback(status, () => t("webSettings.test.feedback", { title: title() }), "info");
    try {
      const result = await call("team_ui_web_config_test", { scope, draft }, pending.controller.signal);
      const { count } = result;
      if (result.ok !== true || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new Error("invalid_test");
      if (current(started) && probe === pending && status.isConnected) {
        feedback(status, () => t("webSettings.test.feedback2", { title: title(), resultSummary: draft.kind === "search" ? t("webSettings.test.feedback3", { count }) : t("webSettings.test.feedback4", { count }) }), "ok");
      }
    } catch (error) {
      if (current(started) && probe === pending && status.isConnected) {
        feedback(status, () => direct(draft) ? t("webSettings.test.feedback5")
          : (connectionDiagnosticFeedback(error) ?? (authorizationHint ? t("webSettings.test.feedback6", { title: title(), bindingNotice: confirmBinding() })
            : t("webSettings.test.feedback7", { title: title() }))), "error");
      }
    } finally {
      if (current(started) && probe === pending) {
        probe = undefined;
        trigger.removeAttribute("aria-disabled");
      }
    }
  }

  function visibleProvider(data: Configuration, provider: Provider): boolean {
    const { draft, preset, configOrigin } = provider;
    return configOrigin === "workspace" || configOrigin === "global" || !preset || direct(draft)
      || draft.enabled === true || provider.configured || Boolean(draft.requestTemplate || draft.reuseDeepSeekKey)
      || data.routes[draft.kind] === draft.id;
  }

  function deleteProvider(provider: Provider, trigger: HTMLButtonElement, status: HTMLParagraphElement): void {
    if (writing || !trigger.isConnected || !config || provider.configOrigin !== scope) return;
    const { kind, id } = provider.draft;
    const identity = providerKey(provider.draft);
    const removingEditor = editor?.identity() === identity;
    const losingEditor = removingEditor && Boolean(editor?.isDirty());
    const losingRoute = routeChanges()[kind] === id;
    const affectsSavedRoute = config.routes[kind] === id;
    const detail = () => [
      t(scope === "workspace" ? "webSettings.deleteProvider.detail" : "webSettings.deleteProvider.detail2", { displayName: providerName(provider) }),
      provider.preset ? t("webSettings.deleteProvider.detail3") : "",
      scope === "workspace" ? t("webSettings.deleteProvider.detail4") : "",
      affectsSavedRoute ? t("webSettings.deleteProvider.detail5") : "",
      losingRoute ? t("webSettings.deleteProvider.detail6") : "",
      losingEditor ? t("webSettings.deleteProvider.detail7") : "",
    ].filter(Boolean).join(" ");
    confirmAction(() => t("webSettings.deleteProvider.deleteProvider"), detail, () => t("webSettings.deleteProvider.deleteProvider2"), trigger, () => {
      feedback(status, () => t("webSettings.deleteProvider.feedback"), "info");
      void write((scope) => call("team_ui_web_config_delete", { scope, kind, id }), (restoreFocus) => {
        const local = rowStatuses.get(identity) ?? listStatuses.get(kind);
        if (local) feedback(local, () => anchors.has(identity) ? t("webSettings.deleteProvider.feedback2") : t("webSettings.deleteProvider.feedback3"), "ok");
        if (restoreFocus) (anchors.get(identity) ?? anchors.get(addAnchor))?.trigger.focus({ preventScroll: true });
      }, () => feedback(status, () => t("webSettings.deleteProvider.feedback4"), "error"), { keepRoutes: true, keepEditor: !removingEditor, removed: { kind, id } });
    });
  }

  function providerList(data: Configuration, kind: Kind): HTMLElement {
    const section = node("section", "web-settings-section web-settings-group");
    section.dataset.kind = kind;
    const list = node("ul", "web-settings-list");
    const defaultProvider = routedProvider(data, kind, data.routes[kind]);
    for (const provider of data[kind].filter((item) => visibleProvider(data, item) && item.draft.id !== "auto")) {
      const draft = provider.draft;
      const identity = providerKey(draft);
      const row = node("li", "web-settings-item");
      row.dataset.providerId = draft.id;
      if (provider.configOrigin) row.dataset.configOrigin = provider.configOrigin;
      const line = node("div", "web-settings-row");
      const info = node("div", "web-settings-info");
      const title = node("div", "web-settings-row-head");
      title.append(node("strong", "web-settings-name", () => providerName(provider)), node("span", "web-settings-badge", () => kind === "search" ? t("webSettings.search") : t("webSettings.providerList.webSettingsBadge")));
      const origin = provider.configOrigin;
      if (origin) title.append(node("span", "web-settings-badge web-settings-origin", () => origin === "builtin" ? t("webSettings.providerList.webSettingsBadgeWebSettingsOrigin")
        : origin === "workspace" ? t("settings.scope.currentProject") : scope === "workspace" ? t("webSettings.providerList.webSettingsBadgeWebSettingsOrigin2") : t("settings.scope.global")));
      if (provider === defaultProvider) title.append(node("span", "web-settings-badge web-settings-default", () => t("settings.approval.sourceDefault")));
      const state = node("span", "web-settings-state", () => provider.authorizationRequired ? t("webSettings.providerList.providerState")
        : direct(draft) || draft.enabled ? ready(provider) ? t("webSettings.providerList.webSettingsState") : t("webSettings.credentialLabel.copy7") : t("webSettings.renderRoutes.label3"));
      state.dataset.ready = String(ready(provider));
      title.append(state);
      info.append(title, node("p", "web-settings-note", () => credentialLabel(provider)));
      const actions = node("div", "web-settings-actions");
      const status = inlineStatus();
      rowStatuses.set(identity, status);
      const slot = node("div", "web-settings-editor-slot");
      if (direct(draft)) {
        const check = button(() => t("modelSettings.openEditor.testButton"), "web-settings-row-action");
        check.addEventListener("click", () => { void test(draft, status, check); });
        actions.append(check);
      } else {
        const edit = button(() => t("modelSettings.renderList.edit"), "web-settings-row-action");
        edit.dataset.action = "edit-provider";
        edit.setAttribute("aria-expanded", "false");
        bindSettingsCopy(edit, "aria-label", () => t("webSettings.providerList.setAttribute", { displayName: providerName(provider) }));
        anchors.set(identity, { trigger: edit, slot });
        edit.addEventListener("click", () => toggleEditor(identity, edit, provider));
        actions.append(edit);
        if (origin === scope && !provider.protectedBinding) {
          const remove = button(() => t("diff.createDiffView.minusStat"), "web-settings-danger web-settings-row-action");
          remove.dataset.action = "delete-provider";
          bindSettingsCopy(remove, "aria-label", () => t("modelSettings.renderList.setAttribute", { displayName: providerName(provider) }));
          remove.addEventListener("click", () => deleteProvider(provider, remove, status));
          actions.append(remove);
        }
      }
      line.append(info, actions);
      row.append(line, status, slot);
      list.append(row);
    }
    const listStatus = inlineStatus();
    listStatuses.set(kind, listStatus);
    section.append(node("h3", "web-settings-title", () => t(LABELS[kind])));
    if (!list.childElementCount) section.append(node("p", "web-settings-note", () => t("webSettings.providerList.webSettingsNote", { kindLabel: t(LABELS[kind]) })));
    section.append(list, listStatus);
    return section;
  }

  function render(nextRoutes: Routes, keepEditor = false): void {
    if (!config) return;
    const data = config;
    if (!keepEditor) closeEditor();
    routeDraft = nextRoutes;
    anchors.clear();
    rowStatuses.clear();
    listStatuses.clear();
    const add = node("section", "web-settings-section web-settings-add");
    const head = node("div", "web-settings-section-head");
    const trigger = button(() => t("webSettings.render.trigger"));
    trigger.dataset.action = "add-provider";
    trigger.setAttribute("aria-expanded", "false");
    const slot = node("div", "web-settings-editor-slot");
    anchors.set(addAnchor, { trigger, slot });
    trigger.addEventListener("click", () => toggleEditor(addAnchor, trigger));
    head.append(node("h3", "web-settings-title", () => t("webSettings.render.webSettingsTitle")), trigger);
    add.append(head, slot);
    body.replaceChildren(renderRoutes(data, nextRoutes), ...KINDS.map((kind) => providerList(data, kind)), add);
    if (editor) mountEditor(editor);
  }

  function toggleEditor(anchor: string, trigger: HTMLButtonElement, provider?: Provider): void {
    if (!config || !active || disposed || writing || confirmation || !trigger.isConnected) return;
    guardEditor(trigger, () => {
      const closing = editor?.anchor === anchor;
      closeEditor(closing);
      if (!closing) openEditor(anchor, provider);
    });
  }

  function openEditor(anchor: string, existing?: Provider, preferredMode?: "preset" | "custom", preferredPreset?: Provider): void {
    if (!config) return;
    const presets = KINDS.flatMap((kind) => config?.[kind].filter((provider) => provider.preset && !direct(provider.draft)) ?? []);
    const mode = preferredMode ?? (existing?.preset || (!existing && presets.length) ? "preset" : "custom");
    const provider = existing ?? (mode === "preset" ? preferredPreset ?? presets.find((p) => !p.draft.enabled) ?? presets[0] : undefined);
    const draft = provider?.draft;
    const form = node("form", `web-settings-editor web-settings-editor-${mode}`);
    form.id = "web-settings-provider-editor";
    form.noValidate = true;
    form.autocomplete = "off";
    bindSettingsCopy(form, "aria-label", () => existing ? t("webSettings.providerList.setAttribute", { displayName: providerName(existing) }) : t("webSettings.render.webSettingsTitle"));
    form.addEventListener("submit", (event) => event.preventDefault());

    const visible = node("div", "web-settings-grid web-settings-editor-fields");
    let firstControl: HTMLElement | undefined;
    function switchEditor(next: "preset" | "custom", nextProvider: Provider | undefined, back: HTMLElement): void {
      if (writing || confirmation || editor?.form !== form) return;
      guardEditor(back, () => {
        const previous = form.querySelector('.web-settings-mode [aria-pressed="true"]')?.getBoundingClientRect();
        closeEditor();
        openEditor(anchor, existing, next, nextProvider);
        const modes = editor?.form.querySelector<HTMLElement>(".web-settings-mode");
        if (modes) glideChoice(modes, previous);
      });
    }
    if (!existing) {
      const modes = node("div", "web-settings-mode");
      modes.setAttribute("role", "group");
      bindSettingsCopy(modes, "aria-label", () => t("webSettings.openEditor.setAttribute"));
      for (const [value, label] of [["preset", () => t("webSettings.openEditor.copy")], ["custom", () => t("webSettings.openEditor.copy2")]] as const) {
        const choice = button(label);
        choice.dataset.mode = value;
        choice.setAttribute("aria-pressed", String(mode === value));
        choice.disabled = value === "preset" && presets.length === 0;
        choice.addEventListener("click", () => { if (mode !== value) switchEditor(value, undefined, choice); });
        modes.append(choice);
      }
      form.append(modes);
    }
    if (mode === "preset" && provider) {
      const providerChoice = select(presets.map((p) => [providerKey(p.draft), () => `${providerName(p)} · ${t(LABELS[p.draft.kind])}`]), providerKey(provider.draft));
      providerChoice.classList.add("web-settings-preset");
      providerChoice.disabled = Boolean(existing);
      providerChoice.addEventListener("change", () => {
        const next = presets.find((p) => providerKey(p.draft) === providerChoice.value);
        providerChoice.value = providerKey(provider.draft);
        if (next && next !== provider) switchEditor("preset", next, providerChoice);
      });
      visible.append(field(() => t("modelSettings.openEditor.presetField"), providerChoice, true));
      if (!existing) firstControl = providerChoice;
    }

    const id = input(draft?.id, LIMIT.id, "my-provider");
    id.readOnly = Boolean(draft);
    id.name = "id";
    const name = input(draft?.displayName, LIMIT.name);
    name.name = "displayName";
    const kindControl = select(KINDS.map((kind) => [kind, () => t(LABELS[kind])]), draft?.kind ?? "search");
    kindControl.classList.add("web-settings-kind");
    kindControl.disabled = Boolean(draft);
    const selectedKind = (): Kind => kindControl.value === "fetch" ? "fetch" : "search";
    const endpoint = input(draft?.endpoint, LIMIT.endpoint, "https://api.example.com/path");
    endpoint.inputMode = "url";
    endpoint.name = "endpoint";
    const method = select([["GET", "GET"], ["POST", "POST"]], draft?.method ?? "POST");
    method.name = "method";
    const auth = select([["none", () => t("webSettings.openEditor.auth")], ["bearer", "Authorization: Bearer"], ["header", () => t("webSettings.openEditor.auth2")], ["query", () => t("webSettings.openEditor.auth3")]], draft?.authType ?? "none");
    const authField = field(() => t("webSettings.openEditor.authField"), auth);
    auth.name = "authType";
    const authName = input(draft?.authName, LIMIT.authName, "X-API-Key / api_key");
    const authNameField = field(() => t("webSettings.openEditor.authNameField"), authName);
    const key = input(undefined, LIMIT.key);
    key.type = "password";
    key.autocomplete = "new-password";
    const keyField = field(() => t("modelSettings.openEditor.passwordField"), key, true);
    const env = input(draft?.apiKeyEnv, LIMIT.env, "MY_API_KEY");
    const envField = field(() => t("webSettings.openEditor.envField"), env);
    const clear = checkbox(() => t("webSettings.openEditor.clear"), false);
    const enabled = checkbox(() => t("webSettings.openEditor.enabled"), draft?.enabled ?? true);
    enabled.input.name = "enabled";
    const reuse = checkbox(() => t("webSettings.openEditor.reuse"), draft?.reuseDeepSeekKey === true);
    const credentialHint = node("p", "web-settings-note web-settings-credential");
    credentialHint.id = "web-settings-key-help";
    key.setAttribute("aria-describedby", credentialHint.id);
    const template = node("textarea", "web-settings-control web-settings-code");
    template.value = draft?.requestTemplate ?? "";
    template.maxLength = LIMIT.template;
    template.rows = 3;
    template.spellcheck = false;
    template.name = "requestTemplate";
    const pathSpecs = [["resultsPath", () => t("webSettings.openEditor.responseField"), "data.results"], ["titleField", () => t("webSettings.openEditor.responseField2"), "title"], ["urlField", () => t("webSettings.openEditor.responseField3"), "url"],
      ["snippetField", () => t("webSettings.openEditor.responseField4"), "snippet"], ["publishedField", () => t("webSettings.openEditor.responseField5"), "publishedAt"], ["contentPath", () => t("webSettings.openEditor.responseField6"), "data.content"]] as const;
    const responses = pathSpecs.map(([path, label, example]) => {
      const control = input(draft?.[path], LIMIT.path, example);
      control.name = path;
      return { path, label, control, wrapper: field(() => `${label()} (${path})`, control) };
    });
    const details = node("details", "web-settings-advanced");
    const summary = node("summary", "web-settings-summary", () => t("webSettings.openEditor.webSettingsSummary"));
    const advanced = node("div", "web-settings-grid web-settings-details-fields");
    const endpointField = field(() => t("webSettings.openEditor.endpointField"), endpoint, true);
    const templateHint = node("p", "web-settings-note web-settings-wide");
    if (mode === "custom") {
      visible.append(field("Provider ID", id), field(() => t("modelSettings.openEditor.nameField"), name), field(() => t("webSettings.openEditor.field"), kindControl), endpointField, authField);
      firstControl = existing ? name : id;
    } else advanced.append(field(() => t("modelSettings.openEditor.nameField"), name, true), endpointField);
    visible.append(keyField, credentialHint, reuse.row, enabled.row);
    advanced.append(field(() => t("webSettings.openEditor.field2"), method));
    if (mode === "preset") advanced.append(authField);
    advanced.append(authNameField, envField, clear.row, field(() => t("webSettings.openEditor.field3"), template, true), templateHint,
      node("p", "web-settings-title web-settings-wide", () => t("webSettings.openEditor.webSettingsTitleWebSettingsWide")), ...responses.map((response) => response.wrapper));
    details.append(summary, advanced);
    const actions = node("div", "web-settings-actions web-settings-editor-actions");
    const right = node("div", "web-settings-actions");
    const tryButton = button(() => t("webSettings.openEditor.tryButton"));
    tryButton.dataset.action = "test-draft";
    const cancel = button(() => t("common.cancel"));
    cancel.dataset.action = "cancel";
    const save = button(() => t("common.save"), "web-settings-primary");
    save.dataset.action = "save";
    const status = inlineStatus();
    status.id = "web-settings-editor-feedback";
    save.setAttribute("aria-describedby", status.id);
    tryButton.setAttribute("aria-describedby", status.id);
    right.append(cancel, save);
    actions.append(tryButton, right);
    form.append(visible, details, actions, status);

    const initialOrigin = httpEndpoint(draft?.endpoint ?? "")?.origin;
    const inherited = scope === "workspace" && provider?.configOrigin === "global";
    const localLiteral = provider?.configOrigin === scope && provider.literalSaved;
    const protectedGlobal = scope === "global" && provider?.protectedBinding === true;
    let lastOrigin = initialOrigin;
    let sourceChanged = false;
    function updateAuth(): void {
      const address = httpEndpoint(endpoint.value.trim());
      const origin = address?.origin;
      const local = loopback(address);
      const usesAuth = !local && auth.value !== "none";
      if (origin !== lastOrigin) {
        key.value = "";
        if (lastOrigin || initialOrigin) env.value = "";
        reuse.input.checked = false;
        clear.input.checked = false;
        sourceChanged = sourceChanged || lastOrigin !== undefined || initialOrigin !== undefined;
        lastOrigin = origin;
      }
      const sameOrigin = origin !== undefined && origin === initialOrigin;
      authNameField.hidden = !usesAuth || (auth.value !== "header" && auth.value !== "query");
      reuse.row.hidden = !usesAuth || auth.value !== "bearer" || draft?.id !== "deepseek" || !provider?.preset
        || method.value !== "POST" || address?.href !== DEEPSEEK_ENDPOINTS[selectedKind()];
      if (reuse.row.hidden) reuse.input.checked = false;
      const showKey = usesAuth && !reuse.input.checked;
      envField.hidden = !showKey;
      clear.row.hidden = !showKey || !sameOrigin || !localLiteral || protectedGlobal;
      if (clear.row.hidden) clear.input.checked = false;
      key.disabled = !showKey || clear.input.checked;
      // Toggling clear only suppresses the typed Key in the explicit request.
      if (!showKey) key.value = "";
      const envMatch = sameOrigin && env.value.trim() !== "" && env.value.trim() === provider?.envVar;
      bindSettingsCopy(credentialHint, "textContent", () => {
      const envHint = envMatch && provider?.envDetected ? t("webSettings.updateAuth.envHint", { envVar: provider.envVar })
        : provider?.authorizationRequired || (!envMatch && env.value.trim() && showKey) ? confirmBinding()
        : envMatch ? t("webSettings.updateAuth.envHint2", { envVar: provider?.envVar }) : "";
      const keyHint = local ? t("webSettings.updateAuth.keyHint") : !usesAuth ? t("webSettings.updateAuth.keyHint2")
        : reuse.input.checked ? t("webSettings.updateAuth.keyHint3")
        : clear.input.checked ? t("webSettings.updateAuth.keyHint4")
        : sourceChanged && !sameOrigin ? t("webSettings.updateAuth.keyHint5")
        : sameOrigin && localLiteral ? t("webSettings.updateAuth.keyHint6")
        : t("webSettings.updateAuth.keyHint7");
      const inheritedHint = !inherited ? "" : usesAuth && provider?.literalSaved
        ? t("webSettings.updateAuth.inheritedHint")
        : t("webSettings.updateAuth.inheritedHint2");
      const scopeHint = scope === "global" && usesAuth ? t("webSettings.updateAuth.scopeHint") : "";
      return [keyHint, showKey ? envHint : "", inheritedHint, scopeHint].filter(Boolean).join(" ");
      });
    }

    function updatePaths(): void {
      const kind = selectedKind();
      template.placeholder = kind === "search" ? '{"query":"{{query}}","count":"{{count}}"}' : '{"url":"{{url}}"}';
      const variables = () => kind === "search" ? (getLocale() === "zh-CN" ? "{{query}}、{{count}}" : "{{query}}, {{count}}") : "{{url}}";
      bindSettingsCopy(templateHint, "textContent", () => t("webSettings.updatePaths.templateHintTextContent", { variables: variables() }));
      for (const { wrapper, path } of responses) wrapper.hidden = mode === "custom" && ((path === "contentPath") !== (kind === "fetch"));
    }

    function snapshot(): string {
      return JSON.stringify([id.value, name.value, kindControl.value, endpoint.value, method.value, auth.value, authName.value,
        env.value, clear.input.checked, enabled.input.checked, reuse.input.checked, template.value, ...responses.map((response) => response.control.value)]);
    }

    let invalidControl: { control: HTMLElement; description: string | null } | undefined;
    function clearInvalidControl(): void {
      if (!invalidControl) return;
      const { control, description } = invalidControl;
      control.removeAttribute("aria-invalid");
      if (description === null) control.removeAttribute("aria-describedby");
      else control.setAttribute("aria-describedby", description);
      invalidControl = undefined;
    }
    function invalid(control: HTMLElement, message: SettingsCopy): undefined {
      clearInvalidControl();
      const description = control.getAttribute("aria-describedby");
      invalidControl = { control, description };
      control.setAttribute("aria-invalid", "true");
      control.setAttribute("aria-describedby", [description, status.id].filter(Boolean).join(" "));
      if (details.contains(control)) details.open = true;
      feedback(status, message, "error");
      control.focus();
      return undefined;
    }

    function collect(): WebDraft | undefined {
      clearInvalidControl();
      const kind = selectedKind();
      const providerId = id.value.trim().toLowerCase();
      if (!ID.test(providerId) || RESERVED_ID.has(providerId)) {
        return invalid(id, () => t("webSettings.collect.invalid"));
      }
      if (!draft && config?.[kind].some((row) => row.draft.id === providerId)) return invalid(id, () => t("webSettings.collect.invalid2"));
      if (!name.value.trim()) return invalid(name, () => t("webSettings.collect.invalid3"));
      const address = httpEndpoint(endpoint.value.trim());
      if (!address) return invalid(endpoint, () => t("webSettings.collect.invalid4"));
      if ([...address.searchParams].some(([param, value]) => SECRET_PARAM.test(param) && value !== "")) {
        return invalid(endpoint, () => t("webSettings.collect.invalid5"));
      }
      if (!authNameField.hidden && !authName.value.trim()) return invalid(authName, () => t("webSettings.collect.invalid6"));
      const envValue = env.value.trim();
      if (!envField.hidden && envValue && !ENV.test(envValue)) return invalid(env, () => t("webSettings.collect.invalid7"));
      if (!envField.hidden && address.origin !== initialOrigin && envValue && envValue.toLowerCase() === draft?.apiKeyEnv?.toLowerCase()) {
        return invalid(env, () => t("webSettings.collect.invalid8"));
      }
      const templateValue = template.value.trim();
      if (templateValue) {
        if (new TextEncoder().encode(templateValue).byteLength > LIMIT.template) return invalid(template, () => t("webSettings.collect.invalid9"));
        try {
          const parsed: unknown = JSON.parse(templateValue);
          const object = record(parsed);
          if (method.value === "GET" ? !object || Object.entries(object).some(([param, value]) => SECRET_PARAM.test(param) || !["string", "number", "boolean"].includes(typeof value))
            : !object && !Array.isArray(parsed)) throw new Error("template_format");
        } catch { return invalid(template, () => method.value === "GET" ? t("webSettings.collect.invalid10") : t("webSettings.collect.invalid11")); }
      }
      const result: WebDraft = {
        kind, id: providerId, displayName: name.value.trim(), endpoint: endpoint.value.trim(),
        method: method.value === "GET" ? "GET" : "POST", authType: loopback(address) ? "none" : authMode(auth.value),
        enabled: enabled.input.checked, reuseDeepSeekKey: !reuse.row.hidden && reuse.input.checked, requestTemplate: templateValue,
      };
      if (!authNameField.hidden) result.authName = authName.value.trim();
      if (!envField.hidden || reuse.input.checked) result.apiKeyEnv = envValue;
      if (clear.input.checked) result.clearKey = true;
      for (const { path, control, label, wrapper } of responses) {
        if (wrapper.hidden) continue;
        const value = control.value.trim();
        if (!value && !provider?.preset && (path === "resultsPath" || path === "contentPath")) return invalid(control, () => t("webSettings.collect.invalid12", { label: label() }));
        const segments = value.split(".");
        if (value && (segments.length > 8 || segments.some((part) => !/^[a-z0-9_$-]{1,64}$/iu.test(part) || BAD_PATH.has(part)))) {
          return invalid(control, () => t("webSettings.collect.invalid13", { label: label() }));
        }
        result[path] = value;
      }
      return result;
    }

    function withKey(change: WebDraft): WebDraft {
      // A typed secret stays in the password input and only accompanies an explicit request.
      const apiKey = change.authType !== "none" && !change.reuseDeepSeekKey && !change.clearKey ? key.value.trim() : "";
      return apiKey ? { ...change, apiKey } : change;
    }

    endpoint.addEventListener("input", updateAuth);
    method.addEventListener("change", updateAuth);
    auth.addEventListener("change", updateAuth);
    env.addEventListener("input", updateAuth);
    reuse.input.addEventListener("change", updateAuth);
    clear.input.addEventListener("change", updateAuth);
    kindControl.addEventListener("change", () => {
      key.value = "";
      env.value = "";
      updatePaths();
      updateAuth();
    });
    function onEdit(event: Event): void {
      if (event.target instanceof HTMLSelectElement && event.target.classList.contains("web-settings-preset")) return;
      if (probe?.trigger === tryButton) stopProbe();
      clearInvalidControl();
      bindSettingsCopy(status, "textContent", "");
    }
    form.addEventListener("input", onEdit);
    form.addEventListener("change", onEdit);
    function saveProvider(change: WebDraft): void {
      if (writing || confirmation || editor?.form !== form) return;
      const identity = providerKey(change);
      stopProbe();
      feedback(status, () => t("modelSettings.createModelSettingsPanel.save"), "info");
      void write((scope) => call("team_ui_web_config_save", { scope, change: { provider: withKey(change) } }), (restoreFocus) => {
        const destination = rowStatuses.get(identity) ?? listStatuses.get(change.kind);
        if (destination) feedback(destination, () => t("webSettings.saveProvider.feedback"), "ok");
        if (restoreFocus) (anchors.get(identity) ?? anchors.get(addAnchor))?.trigger.focus({ preventScroll: true });
      }, () => feedback(status, () => protectedGlobal || provider?.authorizationRequired || change.apiKeyEnv || change.reuseDeepSeekKey || (scope === "global" && key.value.trim())
        ? t("webSettings.saveProvider.feedback2", { bindingNotice: confirmBinding() })
        : t("webSettings.saveProvider.feedback3"), "error"),
      { keepRoutes: true });
    }
    save.addEventListener("click", () => {
      if (writing || confirmation || editor?.form !== form) return;
      const change = collect();
      if (!change) return;
      // A newly specified ENV or opted-in model reuse may work; only interrupt when there is no such alternative.
      const envValue = change.apiKeyEnv;
      const noEnvAlternative = !envValue || (envValue === provider?.envVar && !provider.envDetected);
      if (inherited && provider?.literalSaved && change.enabled && change.authType !== "none" && !change.reuseDeepSeekKey
          && !key.value.trim() && noEnvAlternative) {
        stopProbe();
        confirmAction(() => t("webSettings.openEditor.confirmAction"), () => t("webSettings.openEditor.confirmAction2"),
          () => t("webSettings.openEditor.confirmAction3"), save, () => saveProvider(change), () => t("webSettings.openEditor.confirmAction4"));
        return;
      }
      saveProvider(change);
    });
    tryButton.addEventListener("click", () => {
      if (writing || editor?.form !== form || probe?.trigger === tryButton) return;
      const change = collect();
      if (change) void test(withKey(change), status, tryButton, true, Boolean(protectedGlobal || provider?.authorizationRequired || change.apiKeyEnv || change.reuseDeepSeekKey));
    });
    cancel.addEventListener("click", () => {
      if (!writing && editor?.form === form) guardEditor(cancel, () => closeEditor(true));
    });
    updatePaths();
    updateAuth();
    const baseline = snapshot();
    editor = {
      form, key, anchor,
      identity: () => providerKey({ kind: selectedKind(), id: id.value.trim().toLowerCase() }),
      isDirty: () => key.value.length > 0 || snapshot() !== baseline,
    };
    mountEditor(editor);
    (firstControl ?? (!key.disabled ? key : enabled.input)).focus();
    animateSection(preferredMode ? visible : form, preferredMode === "preset");
  }

  const unsubscribeLocale = onLocaleChange(() => refreshSettingsCopy(panel));
  return {
    update(nextScope, nextActive, nextContextKey): void {
      if (disposed || (scope === nextScope && active === nextActive && contextKey === nextContextKey)) return;
      reset();
      scope = nextScope;
      active = nextActive;
      contextKey = nextContextKey;
      panel.hidden = !active;
      if (active) void load();
    },
    isDirty: () => Object.keys(routeChanges()).length > 0 || Boolean(editor?.isDirty()),
    isBusy: () => writing,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeLocale();
      active = false;
      contextKey = "";
      reset();
      panel.remove();
    },
  };
}

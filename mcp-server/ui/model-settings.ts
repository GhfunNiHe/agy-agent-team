import { connectionDiagnosticFeedback } from "./connection-diagnostic.js";
import { glideChoice } from "./interaction-motion.js";
import { animateSection } from "./shared-transition.js";

/** App-only provider configuration. Keep credentials in the password input, never in editor state. */
export interface ModelSettingsPanel {
  update(scope: "workspace" | "global", active: boolean, contextKey: string): void;
  isDirty(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

const PROTOCOLS = ["openai-completions", "openai-responses", "anthropic", "google"] as const;
const PROTOCOL_LABELS: Record<Protocol, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  anthropic: "Anthropic Messages",
  google: "Gemini API",
};
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const TOOLS = [
  "read_file", "write_file", "edit_file", "run_command", "list_dir", "grep_search",
  "find_files", "git_status", "git_diff", "web_fetch", "web_search", "team_send_message",
] as const;
export type ToolPreset = "read_only" | "coding" | "custom";
/** Canonical 7 read-only tools (excludes file writes, shell commands and web tools). */
export const READ_ONLY_TOOLS: readonly Tool[] = [
  "read_file", "list_dir", "grep_search", "find_files", "git_status", "git_diff", "team_send_message",
] as const;
export const CODING_TOOLS: readonly Tool[] = TOOLS;
const READ_ONLY_TOOL_SET = new Set<string>(READ_ONLY_TOOLS);
const CODING_TOOL_SET = new Set<string>(CODING_TOOLS);
const TOOL_PRESET_LABELS: ReadonlyArray<readonly [ToolPreset, string]> = [
  ["read_only", "只读"],
  ["coding", "编码"],
  ["custom", "自定义"],
];
const LIMITS = { contextWindow: 10_000_000, maxTokens: 1_000_000, maxTurns: 1_000 } as const;
const RATE_LABELS = { input: "输入单价", output: "输出单价", cacheRead: "缓存读取单价", cacheWrite: "缓存写入单价" } as const;
type RateKey = keyof typeof RATE_LABELS;
const RATE_KEYS = Object.keys(RATE_LABELS) as RateKey[];
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/u;
const PICKER_PAGE = 60;
const MAX_ENABLED = 64;
const MAX_CATALOG = 256;
const DEFAULT_CONTEXT = 128_000;
let nextPanel = 0;

type Scope = "workspace" | "global";
type Protocol = (typeof PROTOCOLS)[number];
type Effort = (typeof EFFORTS)[number];
type Tool = (typeof TOOLS)[number];
type Mode = "preset" | "custom";
type EditorAction = "fetch" | "test" | "save";
type Call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;

interface CatalogModel {
  id: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoningEffort?: Effort;
}

interface Model extends Omit<CatalogModel, "label"> {
  alias?: string;
  maxTurns?: number;
  allowedTools?: Tool[];
  toolsInherited?: boolean;
  pricing?: Partial<Record<RateKey, number>>;
}

interface Provider {
  id: string;
  displayName: string;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  presetId?: string;
  models: Model[];
  credential: { configured: boolean; keyPreview?: string; envVar?: string; envDetected: boolean };
}

interface Preset extends Pick<Provider, "id" | "displayName" | "protocol" | "baseUrl" | "apiKeyEnv"> {
  models: CatalogModel[];
  envDetected?: boolean;
}

interface Listing { providers: Provider[]; presets: Preset[]; legacyCount: number }

interface ModelDraft {
  id: string;
  label: string;
  alias: string;
  contextWindow: string;
  maxTokens: string;
  reasoningEffort: Effort | "";
  maxTurns: string;
  allowedTools: Set<Tool>;
  inheritedTools?: Tool[];
  pricing: Partial<Record<RateKey, string>>;
}

interface Picker {
  candidates: Map<string, CatalogModel>;
  checked: Set<string>;
  search: HTMLInputElement;
  count: HTMLElement;
  options: HTMLElement;
  more: HTMLButtonElement;
  limit: number;
}

interface ConnectionValues {
  id: string;
  name: string;
  protocol: string;
  address: string;
  env: string;
}

interface Editor {
  existing?: Provider;
  mode: Mode;
  baseline: string;
  probe?: AbortController;
  envClearedForOrigin?: boolean;
  form: HTMLFormElement;
  fields: HTMLFieldSetElement;
  disclosure: HTMLDetailsElement;
  id: HTMLInputElement;
  displayName: HTMLInputElement;
  protocol: HTMLSelectElement;
  baseUrl: HTMLInputElement;
  apiKeyEnv: HTMLInputElement;
  password: HTMLInputElement;
  clearKey: HTMLInputElement;
  clearLabel: HTMLElement;
  credential: HTMLElement;
  preset: HTMLSelectElement;
  pickerSection: HTMLElement;
  picker?: Picker;
  modelList: HTMLElement;
  modelCount: HTMLElement;
  models: Map<string, ModelDraft>;
  modelNodes: Map<string, { row: HTMLElement; details: HTMLDetailsElement; summary: HTMLElement; alias: HTMLInputElement; caption: HTMLElement; numeric: Record<keyof typeof LIMITS, HTMLInputElement>; rates: Map<RateKey, HTMLInputElement>; tools: HTMLElement }>;
  manual: HTMLInputElement;
  manualToggle: HTMLButtonElement;
  discard: HTMLElement;
  issue?: { control: HTMLElement; note: HTMLElement; describedBy: string | null };
  feedback: HTMLElement;
  fetchButton: HTMLButtonElement;
  testButton: HTMLButtonElement;
  saveButton: HTMLButtonElement;
  cancelButton: HTMLButtonElement;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !CONTROL.test(value) ? value : undefined;
}

function choice<T extends string>(choices: readonly T[], value: unknown): T | undefined {
  return choices.find((option) => option === value);
}

function integer(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function parseCatalogModel(value: unknown): CatalogModel | undefined {
  const item = record(value);
  const id = text(item?.id ?? value, 200)?.trim();
  if (!id?.trim()) return undefined;
  return {
    id,
    label: text(item?.label, 300),
    contextWindow: integer(item?.contextWindow, 1, LIMITS.contextWindow),
    maxTokens: integer(item?.maxTokens, 1, LIMITS.maxTokens),
    reasoningEffort: choice(EFFORTS, item?.reasoningEffort),
  };
}

function parseCatalog(value: unknown): CatalogModel[] {
  if (!Array.isArray(value) || value.length > MAX_CATALOG) throw new Error("invalid model catalog");
  const models = new Map<string, CatalogModel>();
  for (const entry of value) {
    const model = parseCatalogModel(entry);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  if (value.length && !models.size) throw new Error("invalid model catalog");
  return [...models.values()];
}

function parseProviderBase(value: unknown): Omit<Preset, "models"> {
  const row = record(value);
  const id = text(row?.id, 64);
  const displayName = text(row?.displayName, 120);
  const protocol = choice(PROTOCOLS, row?.protocol);
  const baseUrl = text(row?.baseUrl, 2048);
  if (!id || !PROVIDER_ID.test(id) || !displayName || !protocol || !baseUrl) throw new Error("invalid provider");
  try { new URL(baseUrl); } catch { throw new Error("invalid provider base URL"); }
  const env = text(row?.apiKeyEnv, 128);
  return { id, displayName, protocol, baseUrl, apiKeyEnv: env && ENV_NAME.test(env) ? env : undefined };
}

function parseSavedModel(value: unknown): Model {
  const row = record(value);
  const parsed = parseCatalogModel(row);
  if (!row || !parsed) throw new Error("invalid saved model");
  const { id, contextWindow, maxTokens, reasoningEffort } = parsed;
  const allowed = row.allowedTools;
  const allowedTools = Array.isArray(allowed) ? TOOLS.filter((tool) => allowed.includes(tool)) : undefined;
  const rawPricing = record(row.pricing);
  const pricing: Model["pricing"] = {};
  for (const key of RATE_KEYS) {
    const rate = rawPricing?.[key];
    if (rate === undefined) continue;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 100_000) throw new Error("invalid model rate");
    pricing[key] = rate;
  }
  return {
    id, contextWindow, maxTokens, reasoningEffort,
    alias: text(row.alias, 256),
    maxTurns: integer(row.maxTurns, 1, LIMITS.maxTurns),
    allowedTools, toolsInherited: row.toolsInherited === true, pricing,
  };
}

function parseListing(value: unknown): Listing {
  const listing = record(value);
  const legacyCount = integer(listing?.legacyCount, 0, Number.MAX_SAFE_INTEGER);
  if (!Array.isArray(listing?.providers) || !Array.isArray(listing?.presets) || legacyCount === undefined) throw new Error("invalid listing");
  return {
    legacyCount,
    providers: listing.providers.map((value: unknown): Provider => {
      const row = record(value);
      const credential = record(row?.credential);
      if (!Array.isArray(row?.models) || !credential) throw new Error("invalid provider row");
      const preview = text(credential.keyPreview, 40);
      const envVar = text(credential.envVar, 128);
      const presetId = text(row.presetId, 64);
      return {
        ...parseProviderBase(row),
        presetId: presetId && PROVIDER_ID.test(presetId) ? presetId : undefined,
        models: row.models.map(parseSavedModel),
        credential: {
          configured: credential.configured === true,
          // Render only an explicitly masked preview, never a full value even if malformed.
          keyPreview: preview === "••••••••" ? preview : undefined,
          envVar: envVar && ENV_NAME.test(envVar) ? envVar : undefined,
          envDetected: credential.envDetected === true,
        },
      };
    }),
    presets: listing.presets.map((value: unknown): Preset => {
      const row = record(value);
      const base = parseProviderBase(row);
      const envDetected = base.apiKeyEnv && typeof row?.envDetected === "boolean" ? row.envDetected : undefined;
      return { ...base, models: parseCatalog(row?.models), envDetected };
    }),
  };
}

function editable(model: CatalogModel & Partial<Model>): ModelDraft {
  return {
    id: model.id, label: model.label ?? "", alias: model.alias ?? "",
    contextWindow: model.contextWindow?.toString() ?? "", maxTokens: model.maxTokens?.toString() ?? "",
    reasoningEffort: model.reasoningEffort ?? "", maxTurns: model.maxTurns?.toString() ?? "",
    allowedTools: allowedToolsFor(model),
    inheritedTools: model.toolsInherited ? model.allowedTools : undefined,
    pricing: Object.fromEntries(RATE_KEYS.map(key => [key, model.pricing?.[key]?.toString() ?? ""])),
  };
}

/** A new draft starts with every tool enabled; an explicitly saved list keeps its own selection. */
export function allowedToolsFor(model: { allowedTools?: readonly Tool[] }): Set<Tool> {
  return new Set<Tool>(model.allowedTools ?? TOOLS);
}

/** Match an exact built-in preset (read_only or coding), or report custom for any other selection. */
export function detectToolPreset(tools: Iterable<string>): ToolPreset {
  const selected = new Set(tools);
  if (selected.size === CODING_TOOL_SET.size && [...selected].every((tool) => CODING_TOOL_SET.has(tool))) {
    return "coding";
  }
  if (selected.size === READ_ONLY_TOOL_SET.size && [...selected].every((tool) => READ_ONLY_TOOL_SET.has(tool))) {
    return "read_only";
  }
  return "custom";
}

/** Return a fresh draft tool list for a built-in quick preset. */
export function toolsForPreset(preset: Exclude<ToolPreset, "custom">): Tool[] {
  return preset === "read_only" ? [...READ_ONLY_TOOLS] : [...CODING_TOOLS];
}

/** Reflect the active tool selection across quick preset toggle buttons. */
export function syncToolPresetButtons(
  buttons: Iterable<{ dataset: { toolPreset?: string }; setAttribute(name: string, value: string): void }>,
  tools: Iterable<string>,
): ToolPreset {
  const active = detectToolPreset(tools);
  for (const btn of buttons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.toolPreset === active));
  }
  return active;
}

export type ModeSwitchDecision = "noop" | "switch" | "confirm";

/** Mode switches only touch a pristine new-provider draft; dirty drafts need explicit confirmation. */
export function modeSwitchDecision(options: {
  current: "preset" | "custom";
  next: "preset" | "custom";
  existing: boolean;
  busy: boolean;
  dirty: boolean;
}): ModeSwitchDecision {
  if (options.busy || options.existing || options.current === options.next) return "noop";
  return options.dirty ? "confirm" : "switch";
}

function loopback(host: string): boolean {
  return /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/iu.test(host);
}

export function createModelSettingsPanel(root: HTMLElement, call: Call, onStateChange?: () => void): ModelSettingsPanel {
  const doc = root.ownerDocument;
  const panelId = ++nextPanel;
  let nextHint = 0;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, name?: string, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (name) node.className = name;
    if (text) node.textContent = text;
    return node;
  };
  const button = (label: string, name = ""): HTMLButtonElement => {
    const node = el("button", `ms-button${name ? ` ${name}` : ""}`, label);
    node.type = "button";
    return node;
  };
  const input = (type: string, placeholder = "", maxLength?: number): HTMLInputElement => {
    const node = el("input", "ms-input");
    node.type = type;
    node.placeholder = placeholder;
    node.spellcheck = false;
    node.setAttribute("autocapitalize", "off");
    if (maxLength !== undefined) node.maxLength = maxLength;
    return node;
  };
  const field = (label: string, control: HTMLInputElement | HTMLSelectElement, hint?: string): HTMLElement => {
    const node = el("label", "ms-field");
    node.append(el("span", "ms-label", label), control);
    if (!hint) return node;
    const wrapper = el("div", "ms-field");
    const description = el("span", "ms-caption", hint);
    description.id = `ms-hint-${panelId}-${++nextHint}`;
    control.setAttribute("aria-describedby", description.id);
    wrapper.append(node, description);
    return wrapper;
  };
  const option = (value: string, label: string): HTMLOptionElement => {
    const item = el("option", "", label);
    item.value = value;
    return item;
  };
  const actions = (...children: Node[]): HTMLDivElement => {
    const row = el("div", "ms-actions");
    row.append(...children);
    return row;
  };
  const status = (): HTMLParagraphElement => {
    const node = el("p", "ms-status");
    node.setAttribute("role", "status");
    node.setAttribute("aria-atomic", "true");
    return node;
  };
  function setStatus(node: HTMLElement, message: string, tone: "error" | "success" | "neutral" = "neutral"): void {
    node.textContent = message;
    node.classList.toggle("ms-error", tone === "error");
    node.classList.toggle("ms-success", tone === "success");
  }

  const panel = el("section", "ms-panel");
  panel.setAttribute("aria-label", "模型供应商");
  panel.hidden = true;
  const header = el("header", "ms-header");
  const intro = el("div", "ms-copy");
  intro.append(el("h3", "ms-heading", "模型供应商"), el("p", "ms-caption", "管理外部队友可用的模型、凭据与工具权限。"));
  const add = button("添加模型供应商", "ms-primary");
  header.append(intro, add);
  const feedback = status();
  const retry = button("重新读取模型供应商");
  retry.hidden = true;
  const legacy = el("p", "ms-caption");
  legacy.hidden = true;
  const newMount = el("div", "ms-new-mount");
  const list = el("div", "ms-list");
  panel.append(header, feedback, retry, legacy, list, newMount);
  root.replaceChildren(panel);

  let scope: Scope = "global";
  let contextKey = "";
  let active = false;
  let disposed = false;
  let generation = 0;
  let writing = false;
  let loading = false;
  let listing: Listing | undefined;
  let editor: Editor | undefined;
  let confirmId: string | undefined;
  let listButtons: HTMLButtonElement[] = [];
  const editButtons = new Map<string, HTMLButtonElement>();
  const deleteButtons = new Map<string, HTMLButtonElement>();
  let confirmButton: HTMLButtonElement | undefined;

  function closeEditor(): void {
    const previous = editor;
    if (!previous) return;
    editor = undefined;
    previous.password.value = "";
    previous.form.remove();
    previous.probe?.abort();
  }

  function draftValues(target: Editor): string {
    // Only committed draft values matter. Picker filters, pending checkboxes and disclosure are view state.
    return JSON.stringify([
      target.mode === "preset" ? target.preset.value : "", target.id.value.trim(), target.displayName.value.trim(),
      target.protocol.value, target.baseUrl.value.trim(), target.apiKeyEnv.value.trim(), target.clearKey.checked,
      [...target.models.values()].map((model) => {
        const controls = target.modelNodes.get(model.id);
        return [model.id, model.alias.trim(), model.contextWindow, model.maxTokens, model.reasoningEffort, model.maxTurns,
          TOOLS.filter((tool) => model.allowedTools.has(tool)), model.pricing,
          [...Object.values(controls?.numeric ?? {}), ...controls?.rates.values() ?? []].some((node) => node.validity.badInput)];
      }),
    ]);
  }

  function isDirty(): boolean {
    // Never include the password in a snapshot or a serialized draft.
    return !!editor && (editor.password.value.length > 0 || draftValues(editor) !== editor.baseline);
  }

  function syncDisabled(): void {
    add.disabled = writing || loading || !listing;
    retry.disabled = loading || writing;
    for (const item of listButtons) item.disabled = writing;
    if (editor) {
      const pending = writing || !!editor.probe;
      editor.fields.disabled = writing;
      editor.fields.setAttribute("aria-busy", String(writing));
      editor.fetchButton.disabled = pending;
      editor.testButton.disabled = pending;
      editor.saveButton.disabled = pending;
      editor.cancelButton.disabled = writing;
    }
  }

  function setWriting(value: boolean): void {
    if (writing === value) return;
    writing = value;
    syncDisabled();
    onStateChange?.();
  }

  function credentialBadge(provider: Provider): HTMLElement {
    const { credential } = provider;
    const local = loopback(new URL(provider.baseUrl).hostname);
    const ready = credential.configured || local;
    const label = local ? "本地 · 无需密钥" : ready ? "凭据已就绪" : "缺少可用凭据";
    const state = el("span", `ms-credential${ready ? " ms-detected" : ""}`, label);
    const auth = local ? "回环地址，无需密钥" : credential.envDetected ? `已检测到环境变量 ${credential.envVar ?? ""}`.trim()
      : credential.keyPreview ? `已保存密钥：${credential.keyPreview}` : credential.envVar ? `未检测到环境变量 ${credential.envVar}` : "未配置密钥";
    state.title = `${auth} · ${PROTOCOL_LABELS[provider.protocol]} · ${provider.baseUrl}`;
    return state;
  }

  function renderList(): void {
    newMount.replaceChildren();
    list.replaceChildren();
    listButtons = [];
    editButtons.clear();
    deleteButtons.clear();
    confirmButton = undefined;
    const names = listing?.providers ?? [];
    legacy.hidden = !listing?.legacyCount;
    legacy.textContent = listing?.legacyCount ? `另有 ${listing.legacyCount} 个旧版模型，仍可使用；此处只管理供应商。` : "";
    if (editor && !editor.existing) newMount.append(editor.form);
    if (listing && !names.length && !editor) list.append(el("p", "ms-empty", "此作用域尚未配置模型供应商。可点击「添加模型供应商」开始。"));
    for (const provider of names) {
      const item = el("div", "ms-card");
      const row = el("div", "ms-provider");
      const info = el("div", "ms-copy");
      const title = el("div", "ms-provider-title");
      title.append(el("h4", "ms-subheading", provider.displayName));
      if (!provider.presetId) title.append(el("span", "ms-caption", "自定义"));
      const credential = credentialBadge(provider);
      credential.id = `ms-hint-${panelId}-${++nextHint}`;
      info.append(title, actions(credential, el("span", "ms-caption", `${provider.models.length} 个模型`)));
      const expanded = editor?.existing?.id === provider.id;
      const edit = button(expanded ? "收起" : "编辑", "ms-quiet");
      edit.setAttribute("aria-label", `${expanded ? "收起" : "编辑"} ${provider.displayName}`);
      edit.setAttribute("aria-describedby", credential.id);
      edit.setAttribute("aria-expanded", String(expanded));
      edit.addEventListener("click", () => guardEditorChange(edit, () => expanded ? dismissEditor() : openEditor(provider)));
      editButtons.set(provider.id, edit);
      const remove = button("删除", "ms-quiet ms-danger");
      deleteButtons.set(provider.id, remove);
      remove.setAttribute("aria-label", `删除 ${provider.displayName}`);
      remove.setAttribute("aria-expanded", String(confirmId === provider.id));
      remove.addEventListener("click", () => guardEditorChange(remove, () => {
        closeEditor();
        confirmId = confirmId === provider.id ? undefined : provider.id;
        renderList();
        (confirmButton ?? deleteButtons.get(provider.id))?.focus();
      }));
      listButtons.push(edit, remove);
      const rowActions = actions(edit, remove);
      rowActions.classList.add("ms-provider-actions");
      row.append(info, rowActions);
      item.append(row);
      if (expanded && editor) item.append(editor.form);
      if (confirmId === provider.id) {
        const confirmation = el("div", "ms-confirm");
        const confirm = button("确认删除", "ms-danger");
        const cancel = button("取消删除");
        confirm.addEventListener("click", () => void deleteProvider(provider.id));
        cancel.addEventListener("click", () => {
          confirmId = undefined;
          renderList();
          deleteButtons.get(provider.id)?.focus();
        });
        confirmButton = confirm;
        listButtons.push(cancel, confirm);
        confirmation.append(el("p", "ms-caption", `删除 ${provider.displayName} 及其模型？`), actions(cancel, confirm));
        item.append(confirmation);
      }
      list.append(item);
    }
    add.setAttribute("aria-expanded", String(!!editor && !editor.existing));
    syncDisabled();
  }

  function guardEditorChange(trigger: HTMLButtonElement, change: () => void): void {
    if (!active || writing) return;
    const target = editor;
    if (!target || !isDirty()) { change(); return; }
    const stay = button("留在此处");
    const discard = button("放弃未保存更改", "ms-danger");
    target.discard.replaceChildren(el("p", "ms-caption", "当前供应商有未保存更改。"), actions(stay, discard));
    target.discard.hidden = false;
    stay.addEventListener("click", () => {
      target.discard.hidden = true;
      if (target === editor && active) trigger.focus();
    });
    discard.addEventListener("click", () => {
      if (target !== editor || !active || writing) return;
      target.password.value = "";
      change();
    });
    stay.focus();
  }

  function dismissEditor(): void {
    if (!active || writing || !editor) return;
    const id = editor.existing?.id;
    closeEditor();
    renderList();
    (id ? editButtons.get(id) : add)?.focus();
  }

  function currentUrl(value: string): URL | undefined {
    try {
      const url = new URL(value.trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
    } catch { return undefined; }
  }

  function updateCredential(target: Editor): void {
    const url = currentUrl(target.baseUrl.value);
    const local = !!url && loopback(url.hostname);
    const env = target.apiKeyEnv.value.trim();
    const stored = target.existing?.credential;
    const sameOrigin = !!url && !!target.existing && url.origin === currentUrl(target.existing.baseUrl)?.origin;
    const canClear = !local && sameOrigin && !!stored?.keyPreview;
    if (local) target.password.value = "";
    if (!canClear) target.clearKey.checked = false;
    target.clearLabel.hidden = !canClear;
    target.clearKey.disabled = !canClear;
    target.password.disabled = local || target.clearKey.checked;
    target.apiKeyEnv.disabled = local;
    const validEnv = ENV_NAME.test(env);
    target.password.placeholder = local ? "本地服务无需密钥"
      : validEnv && (target.mode === "preset" || !canClear) ? `留空使用环境认证 (${env})`
      : canClear && !target.clearKey.checked ? "留空保留已保存的密钥" : "输入 API 密钥（只写）";
    const hints: string[] = [];
    const envRows = listing?.providers.filter((provider) => provider.credential.envVar === env) ?? [];
    // The default ENV reading is for the selected preset and its own source, not an arbitrary override.
    const preset = target.mode === "preset" ? listing?.presets.find((entry) => entry.id === target.preset.value) : undefined;
    const presetStatus = preset && url && preset.apiKeyEnv === env && currentUrl(preset.baseUrl)?.origin === url.origin
      ? preset.envDetected : undefined;
    const envDetected = presetStatus === true || envRows.some((provider) => provider.credential.envDetected);
    if (local) hints.push("本地回环地址无需密钥，保存时不会保留凭据。");
    else {
      if (env && !validEnv) hints.push("环境变量须使用英文标识符，不能填写密钥值。");
      if (validEnv) hints.push(envDetected ? `已检测到环境变量 ${env}。`
        : presetStatus !== undefined || envRows.length ? `未检测到环境变量 ${env}，可填写密钥。`
        : `尚未检测环境变量 ${env}，保存后可确认；也可填写密钥。`);
      if (canClear) hints.push(target.clearKey.checked ? "保存后将清除已存密钥。" : `已存密钥：${stored?.keyPreview}；留空保留。`);
      if (target.envClearedForOrigin) hints.push("地址来源已更改，原环境变量已清空；请为新地址填写密钥或指定环境变量。");
      else if (target.existing && url && !sameOrigin) hints.push("服务器来源已更改，请重新填写密钥或改用其他环境变量。");
      if (!hints.length) hints.push("可填写密钥，或展开自定义设置指定环境变量。密钥不会回显。");
    }
    target.credential.textContent = hints.join(" ");
    target.credential.classList.toggle("ms-auth-ready", local || envDetected || (canClear && !target.clearKey.checked && !env));
    target.credential.classList.toggle("ms-auth-warn", !local && (env ? !envDetected : !canClear || target.clearKey.checked));
  }

  function defaultId(preset: Preset): string {
    const used = new Set(listing?.providers.map((row) => row.id) ?? []);
    for (let i = 2, id = preset.id; ; i++) {
      if (!used.has(id)) return id;
      const suffix = `-${i}`;
      id = preset.id.slice(0, 64 - suffix.length) + suffix;
    }
  }

  function applyPreset(target: Editor, preset: Preset): void {
    if (!target.existing) target.id.value = defaultId(preset);
    target.displayName.value = preset.displayName;
    target.protocol.value = preset.protocol;
    target.baseUrl.value = preset.baseUrl;
    target.apiKeyEnv.value = preset.apiKeyEnv ?? "";
  }

  function openEditor(existing?: Provider): void {
    if (!active || writing || !listing) return;
    confirmId = undefined;
    setStatus(feedback, "");
    closeEditor();
    const form = el("form", "ms-editor");
    form.autocomplete = "off";
    form.noValidate = true;
    const fields = el("fieldset", "ms-fields");
    const legend = el("legend", "ms-subheading", existing ? "编辑模型供应商" : "添加模型供应商");
    fields.append(legend);

    const modeControls = el("div", "ms-mode");
    modeControls.setAttribute("role", "group");
    modeControls.setAttribute("aria-label", "配置方式");
    const presetMode = button("第三方模型提供商");
    presetMode.dataset.mode = "preset";
    const customMode = button("自定义模型 API");
    customMode.dataset.mode = "custom";
    modeControls.append(presetMode, customMode);
    const modeFixed = el("p", "ms-caption ms-mode-fixed");
    modeFixed.hidden = true;
    const modeConfirm = el("div", "ms-confirm ms-mode-confirm");
    let modeConfirmTarget: Mode | undefined;
    modeConfirm.hidden = true;
    const modeConfirmCopy = el("p", "ms-caption");
    const modeConfirmSwitch = button("切换并清空", "ms-danger");
    const modeConfirmStay = button("留在此处");
    modeConfirm.append(modeConfirmCopy, actions(modeConfirmStay, modeConfirmSwitch));
    const modeHint = el("p", "ms-caption");
    const primary = el("div", "ms-source-primary");
    const disclosure = el("details", "ms-provider-advanced");
    const advanced = el("div", "ms-provider-advanced-fields");
    disclosure.append(el("summary", "", "自定义设置"), advanced);
    fields.append(modeControls, modeFixed, modeConfirm, modeHint, primary, disclosure);

    const presets = new Map(listing.presets.map((entry) => [entry.id, entry]));
    const preset = el("select", "ms-input");
    preset.dataset.providerPreset = "";
    const presetIds = [...new Set([...presets.keys(), ...(existing?.presetId ? [existing.presetId] : [])])].sort();
    for (const name of presetIds) preset.append(option(name, name));
    preset.value = existing?.presetId ?? presetIds[0] ?? "";
    presetMode.disabled = !presetIds.length;
    const id = input("text", "my-provider", 64);
    id.value = existing?.id ?? "";
    id.readOnly = !!existing;
    const displayName = input("text", "例如：我的模型服务", 120);
    displayName.value = existing?.displayName ?? "";
    const protocol = el("select", "ms-input");
    for (const name of PROTOCOLS) protocol.append(option(name, PROTOCOL_LABELS[name]));
    protocol.value = existing?.protocol ?? "openai-completions";
    const baseUrl = input("url", "https://api.example.com/v1", 2048);
    baseUrl.value = existing?.baseUrl ?? "";
    const apiKeyEnv = input("text", "例如：OPENAI_API_KEY", 128);
    apiKeyEnv.value = existing?.apiKeyEnv ?? "";
    const password = input("password", "", 4096);
    password.autocomplete = "new-password";
    const clearKey = el("input");
    clearKey.type = "checkbox";
    const clearLabel = el("label", "ms-check");
    clearLabel.append(clearKey, el("span", "", "清除已存密钥"));
    const credential = status();
    credential.classList.add("ms-auth-hint");
    credential.id = `ms-hint-${panelId}-${++nextHint}`;
    password.setAttribute("aria-describedby", credential.id);
    const presetField = field("提供商", preset);
    const idField = field("Provider ID", id, existing ? "保存后不可修改。" : "小写字母、数字或连字符；保存后不可变更。");
    const nameField = field("显示名称", displayName);
    const protocolField = field("API 协议", protocol);
    const addressField = field("API 地址 (Base URL)", baseUrl);
    const environmentField = field("API Key 环境变量", apiKeyEnv);
    const envLabel = environmentField.querySelector(".ms-label")!;
    const passwordField = field("API 密钥", password);
    const restore = button("恢复预设默认", "ms-quiet");
    const defaults = actions(restore, el("p", "ms-caption", "恢复连接字段，不会移除已添加的模型。"));

    const fetchButton = button("获取可用模型", "ms-quiet");
    const testButton = button("测试连接", "ms-quiet");
    const pickerSection = el("section", "ms-picker");
    pickerSection.hidden = true;
    const modelList = el("div", "ms-models");
    const modelSection = el("section", "ms-model-section");
    const modelHeader = el("header", "ms-header");
    const modelCount = el("p", "ms-caption ms-model-count");
    const heading = el("div", "ms-copy");
    heading.append(el("h5", "ms-subheading", "模型目录"), modelCount);
    modelHeader.append(heading, actions(fetchButton, testButton));
    const manual = input("text", "例如：deepseek-chat", 200);
    const manualToggle = button("+ 添加模型", "ms-manual-toggle");
    const manualAdd = button("添加模型");
    const manualRow = actions(field("手动添加模型 ID", manual), manualAdd);
    manualRow.classList.add("ms-manual-row");
    manualRow.hidden = true;
    manualRow.id = `ms-hint-${panelId}-${++nextHint}`;
    manualToggle.setAttribute("aria-controls", manualRow.id);
    manualToggle.setAttribute("aria-expanded", "false");
    const note = status();
    modelSection.append(modelHeader, note, pickerSection, modelList, actions(manualToggle), manualRow);
    fields.append(modelSection);
    const saveButton = button("保存", "ms-primary");
    const cancel = button("取消");
    const footer = actions(cancel, saveButton);
    footer.classList.add("ms-footer");
    const discard = el("div", "ms-confirm ms-draft-discard");
    discard.hidden = true;
    form.append(fields, discard, footer);

    const selected = presets.get(preset.value);
    const pristineConnection = (entry: Preset | undefined): ConnectionValues => entry
      ? { id: defaultId(entry), name: entry.displayName, protocol: entry.protocol, address: entry.baseUrl, env: entry.apiKeyEnv ?? "" }
      : { id: "", name: "", protocol: "openai-completions", address: "", env: "" };
    const modePristine: Record<Mode, ConnectionValues> = {
      preset: pristineConnection(selected), custom: pristineConnection(undefined),
    };
    const mode = existing ? (existing.presetId ? "preset" : "custom") : selected ? "preset" : "custom";
    const models = new Map(existing?.models.map((model) => [model.id, editable({ ...model, label: selected?.models.find((entry) => entry.id === model.id)?.label })]));
    const target: Editor = {
      existing, mode, baseline: "", form, fields, disclosure, id, displayName, protocol, baseUrl, apiKeyEnv, password, clearKey, clearLabel, credential, preset,
      models, modelNodes: new Map(), pickerSection, modelList, modelCount, manual, manualToggle, discard,
      feedback: note, fetchButton, testButton, saveButton, cancelButton: cancel,
    };
    const captureConnection = () => ({ id: id.value, name: displayName.value, protocol: protocol.value, address: baseUrl.value, env: apiKeyEnv.value });
    function setConnection(values: ConnectionValues): void {
      id.value = values.id;
      displayName.value = values.name;
      protocol.value = values.protocol;
      baseUrl.value = values.address;
      apiKeyEnv.value = values.env;
    }
    if (!existing && mode === "preset" && selected) applyPreset(target, selected);
    let typedOrigin = currentUrl(baseUrl.value)?.origin;
    // ENV entered without an address binds to the first valid origin. An ENV
    // belonging to an already-selected source must not follow manual URL edits.
    let envOrigin = typedOrigin;
    const onConnectionChange = (manualAddressEdit = false): void => {
      const origin = currentUrl(baseUrl.value)?.origin;
      if (origin !== typedOrigin) {
        password.value = "";
        clearKey.checked = false;
      }
      if (!manualAddressEdit) {
        envOrigin = origin;
        target.envClearedForOrigin = false;
      } else if (origin !== undefined) {
        if (envOrigin !== undefined && envOrigin !== origin && apiKeyEnv.value) {
          apiKeyEnv.value = "";
          target.envClearedForOrigin = true;
        }
        envOrigin = origin;
      }
      typedOrigin = origin;
      defaults.hidden = !presets.has(preset.value);
      closePicker(target);
      for (const model of models.values()) updateModelCaption(target, model);
      updateCredential(target);
    };
    function renderMode(): void {
      const builtIn = target.mode === "preset";
      presetMode.setAttribute("aria-pressed", String(builtIn));
      customMode.setAttribute("aria-pressed", String(!builtIn));
      modeControls.hidden = !!existing;
      modeFixed.hidden = !existing;
      if (existing) modeFixed.textContent = `配置方式：${builtIn ? "第三方模型提供商" : "自定义模型 API"}`;
      modeHint.textContent = builtIn ? "使用提供商预设的连接参数，可按需调整。" : "为兼容的模型服务指定 API 地址和协议。";
      envLabel.textContent = builtIn ? "API Key 环境变量覆盖" : "API Key 环境变量";
      primary.replaceChildren(...(builtIn ? [presetField, passwordField, credential]
        : [idField, nameField, addressField, protocolField, passwordField, credential]));
      advanced.replaceChildren(...(builtIn ? [addressField, environmentField, clearLabel, defaults] : [environmentField, clearLabel]));
      disclosure.open = false;
    }
    function modeDirty(): boolean {
      return target.models.size > 0 || !!target.picker?.checked.size || !!manual.value.trim() || password.value.length > 0
        || JSON.stringify(captureConnection()) !== JSON.stringify(modePristine[target.mode]);
    }
    function applyMode(next: Mode): void {
      if (writing || editor !== target || target.existing) return;
      const previous = modeControls.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
      modeConfirm.hidden = true;
      modeConfirmTarget = undefined;
      manual.value = "";
      manualRow.hidden = true;
      manualToggle.setAttribute("aria-expanded", "false");
      password.value = "";
      clearKey.checked = false;
      target.mode = next;
      setConnection(modePristine[next]);
      const cleared = target.models.size > 0;
      target.models.clear();
      clearFieldIssue(target);
      renderMode();
      renderModels(target);
      onConnectionChange();
      invalidateProbe(target);
      (next === "preset" ? preset : id).focus();
      glideChoice(modeControls, previous);
      animateSection(primary, next === "preset");
      if (cleared) setStatus(note, "已切换配置方式；之前添加的模型已清空。", "neutral");
    }
    function switchMode(next: Mode): void {
      const decision = modeSwitchDecision({
        current: target.mode, next, existing: !!target.existing, busy: writing || target !== editor, dirty: modeDirty(),
      });
      if (decision === "switch") { applyMode(next); return; }
      if (decision !== "confirm") return;
      modeConfirmTarget = next;
      modeConfirmCopy.textContent = "切换配置方式会套用目标方式的默认连接参数，并清空已添加的模型列表。已输入的密钥不会带入预设。";
      modeConfirm.hidden = false;
      modeConfirmStay.focus();
    }
    editor = target;
    renderMode();
    renderModels(target);
    onConnectionChange();
    target.baseline = draftValues(target);
    renderList();
    (mode === "preset" ? preset : existing ? displayName : id).focus();
    animateSection(form, false);
    presetMode.addEventListener("click", () => switchMode("preset"));
    customMode.addEventListener("click", () => switchMode("custom"));
    modeConfirmSwitch.addEventListener("click", () => {
      const next = modeConfirmTarget;
      if (next) applyMode(next);
    });
    modeConfirmStay.addEventListener("click", () => {
      modeConfirmTarget = undefined;
      modeConfirm.hidden = true;
      (target.mode === "preset" ? presetMode : customMode).focus();
    });
    preset.addEventListener("change", () => {
      password.value = "";
      clearKey.checked = false;
      const next = presets.get(preset.value);
      if (next) {
        applyPreset(target, next);
        modePristine.preset = pristineConnection(next);
      }
      else if (existing?.presetId === preset.value) {
        setConnection({ id: existing.id, name: existing.displayName, protocol: existing.protocol, address: existing.baseUrl, env: existing.apiKeyEnv ?? "" });
      }
      clearFieldIssue(target);
      onConnectionChange();
      invalidateProbe(target);
    });
    restore.addEventListener("click", () => {
      const selected = presets.get(preset.value);
      if (selected) {
        applyPreset(target, selected);
        modePristine.preset = pristineConnection(selected);
        clearFieldIssue(target);
        onConnectionChange();
        invalidateProbe(target);
      }
    });
    const onAddressEdit = () => onConnectionChange(true);
    baseUrl.addEventListener("input", onAddressEdit);
    baseUrl.addEventListener("change", onAddressEdit);
    protocol.addEventListener("change", () => closePicker(target));
    const onEnvEdit = (): void => {
      envOrigin = currentUrl(baseUrl.value)?.origin;
      target.envClearedForOrigin = false;
      updateCredential(target);
    };
    apiKeyEnv.addEventListener("input", onEnvEdit);
    apiKeyEnv.addEventListener("change", onEnvEdit);
    clearKey.addEventListener("change", () => updateCredential(target));
    id.addEventListener("input", () => { for (const model of models.values()) updateModelCaption(target, model); });
    manualToggle.addEventListener("click", () => {
      manualRow.hidden = !manualRow.hidden;
      manualToggle.setAttribute("aria-expanded", String(!manualRow.hidden));
      if (!manualRow.hidden) manual.focus();
    });
    manualAdd.addEventListener("click", () => addManual(target));
    manual.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      addManual(target);
    });
    fetchButton.addEventListener("click", () => void runEditor(target, "fetch"));
    testButton.addEventListener("click", () => void runEditor(target, "test"));
    const onDraftEdit = (event: Event): void => {
      const control = event.target;
      if (target.issue?.control === control) clearFieldIssue(target);
      if (!(control instanceof Element) || !control.matches("input, select") || control === manual || control === preset
        || pickerSection.contains(control)) return;
      if (control === id || control === password || control === apiKeyEnv || control === clearKey) closePicker(target);
      invalidateProbe(target);
    };
    form.addEventListener("input", onDraftEdit);
    form.addEventListener("change", onDraftEdit);
    // MCP Apps may deny native form submission via iframe sandbox flags.
    form.addEventListener("submit", (event) => event.preventDefault());
    saveButton.addEventListener("click", () => void runEditor(target, "save"));
    cancel.addEventListener("click", dismissEditor);
  }

  function invalidateProbe(target: Editor): void {
    const probe = target.probe;
    if (probe) {
      target.probe = undefined;
      probe.abort();
      syncDisabled();
    }
    setStatus(target.feedback, "");
  }

  function closePicker(target: Editor): void {
    target.picker = undefined;
    target.pickerSection.hidden = true;
    target.pickerSection.replaceChildren();
  }

  function updatePickerCount(target: Editor, picker: Picker): void {
    let kept = 0;
    for (const id of target.models.keys()) if (!picker.candidates.has(id)) kept++;
    picker.count.textContent = `已勾选 ${picker.checked.size} / ${picker.candidates.size} 个` +
      (kept ? ` · 保留未列出的 ${kept} 个模型` : "");
  }

  function renderPicker(target: Editor, picker: Picker): void {
    if (target.picker !== picker) return;
    updatePickerCount(target, picker);
    const search = picker.search.value.trim().toLowerCase();
    const found = [...picker.candidates.values()].filter((model) =>
      model.id.toLowerCase().includes(search) || model.label?.toLowerCase().includes(search));
    const visible = found.slice(0, picker.limit);
    picker.options.replaceChildren();
    for (const model of visible) {
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = picker.checked.has(model.id);
      const label = el("label", "ms-check ms-option");
      const copy = el("span", "ms-option-copy");
      copy.append(el("span", "ms-mono", model.id));
      if (model.label && model.label !== model.id) copy.append(el("span", "ms-caption", model.label));
      label.append(checkbox, copy);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) picker.checked.add(model.id);
        else picker.checked.delete(model.id);
        updatePickerCount(target, picker);
      });
      picker.options.append(label);
    }
    if (!visible.length) picker.options.append(el("p", "ms-caption", search ? "没有匹配的模型。" : "没有可选模型，可以手动添加模型 ID。"));
    picker.more.hidden = visible.length === found.length;
    picker.more.textContent = `显示更多（剩余 ${found.length - visible.length} 个）`;
  }

  function showPicker(target: Editor, catalog: CatalogModel[], trigger: HTMLButtonElement, focus: boolean): void {
    const search = input("search", "按模型 ID 或名称筛选", 200);
    const count = status();
    const options = el("div", "ms-options");
    options.setAttribute("role", "group");
    options.setAttribute("aria-label", "可用模型勾选列表");
    const more = button("显示更多");
    const apply = button("更新列表", "ms-primary");
    const cancel = button("关闭列表");
    const candidates = new Map(catalog.map((model) => [model.id, model]));
    const checked = new Set([...target.models.keys()].filter((id) => candidates.has(id)));
    const picker: Picker = { candidates, checked, search, count, options, more, limit: PICKER_PAGE };
    target.picker = picker;
    target.pickerSection.setAttribute("aria-label", "可用模型");
    target.pickerSection.replaceChildren(
      el("h5", "ms-subheading", "可用模型"), field("搜索模型", search), count, options, more,
      el("p", "ms-caption", "更新列表只改变草稿；保存后才会生效。"), actions(apply, cancel),
    );
    target.pickerSection.hidden = false;
    search.addEventListener("input", () => { picker.limit = PICKER_PAGE; renderPicker(target, picker); });
    search.addEventListener("keydown", (event) => { if (event.key === "Enter") event.preventDefault(); });
    more.addEventListener("click", () => {
      const previous = picker.limit;
      picker.limit += PICKER_PAGE;
      renderPicker(target, picker);
      picker.options.querySelectorAll("input")[previous]?.focus();
    });
    apply.addEventListener("click", () => {
      if (!active || writing || target !== editor || target.picker !== picker) return;
      const retained = [...target.models.keys()].filter((id) => !picker.candidates.has(id)).length;
      if (retained + picker.checked.size > availableSlots(target)) {
        setStatus(target.feedback, "每个作用域最多启用 64 个模型。请减少勾选。", "error");
        target.feedback.scrollIntoView({ block: "nearest" });
        return;
      }
      for (const [id, model] of picker.candidates) {
        if (!picker.checked.has(id)) target.models.delete(id);
        else if (!target.models.has(id)) target.models.set(id, editable(model));
      }
      invalidateProbe(target);
      closePicker(target);
      renderModels(target);
      setStatus(target.feedback, `草稿已更新，共 ${target.models.size} 个模型；请保存。`, "success");
      (target.modelNodes.values().next().value?.summary ?? target.manualToggle).focus();
    });
    cancel.addEventListener("click", () => { closePicker(target); trigger.focus(); });
    renderPicker(target, picker);
    if (focus) search.focus();
  }

  function updateModelCaption(target: Editor, model: ModelDraft): void {
    const node = target.modelNodes.get(model.id);
    if (!node) return;
    const fallback = `${target.id.value.trim() || "provider-id"}/${model.id}`;
    node.alias.placeholder = fallback;
    node.caption.textContent = model.alias.trim();
    node.caption.hidden = !node.caption.textContent;
  }

  function availableSlots(target: Editor): number {
    const others = listing?.providers.reduce((count, provider) => count + (provider.id === target.existing?.id ? 0 : provider.models.length), 0) ?? 0;
    return Math.max(0, MAX_ENABLED - others - (listing?.legacyCount ?? 0));
  }

  function addManual(target: Editor): void {
    if (!active || writing || target !== editor) return;
    const id = target.manual.value.trim();
    if (!id || id.length > 200 || CONTROL.test(id)) {
      setStatus(target.feedback, "请输入 1–200 个字符的模型 ID。", "error");
      target.manual.focus();
      return;
    }
    if (target.models.has(id)) {
      setStatus(target.feedback, "该模型 ID 已添加。", "error");
      target.manual.focus();
      return;
    }
    if (target.models.size >= availableSlots(target)) {
      setStatus(target.feedback, "每个作用域最多启用 64 个模型。请先移除不需要的模型。", "error");
      target.feedback.scrollIntoView({ block: "nearest" });
      return;
    }
    const match = target.picker?.candidates.get(id);
    invalidateProbe(target);
    target.models.set(id, editable(match ?? { id }));
    target.manual.value = "";
    if (target.picker) {
      if (target.picker.candidates.has(id)) target.picker.checked.add(id);
      renderPicker(target, target.picker);
    }
    renderModels(target);
    setStatus(target.feedback, "模型已添加到草稿。", "success");
    target.manual.focus();
  }

  function renderModels(target: Editor): void {
    for (const id of target.modelNodes.keys()) if (!target.models.has(id)) target.modelNodes.delete(id);
    const nodes: Node[] = [];
    for (const model of target.models.values()) {
      const current = target.modelNodes.get(model.id);
      if (current) { nodes.push(current.row); continue; }
      const row = el("div", "ms-model-row");
      const details = el("details", "ms-model");
      const summary = el("summary");
      const title = el("span", "ms-model-title");
      const caption = el("span", "ms-caption ms-mono");
      title.append(el("span", "ms-mono", model.id), caption);
      summary.append(title);
      details.append(summary);
      const params = el("div", "ms-model-detail");
      if (model.label && model.label !== model.id) params.append(el("p", "ms-caption", model.label));
      const grid = el("div", "ms-field-grid");
      const alias = input("text", "", 256);
      alias.value = model.alias;
      alias.addEventListener("input", () => { model.alias = alias.value; updateModelCaption(target, model); });
      grid.append(field("模型别名 (alias)", alias));
      const numberField = (key: keyof typeof LIMITS, label: string): HTMLInputElement => {
        const control = input("number", "默认");
        control.min = "1";
        control.max = String(LIMITS[key]);
        control.step = "1";
        control.value = model[key];
        control.addEventListener("input", () => { model[key] = control.value; });
        grid.append(field(label, control));
        return control;
      };
      const contextWindow = numberField("contextWindow", "上下文窗口 (contextWindow)");
      const maxTokens = numberField("maxTokens", "最大输出 Tokens (maxTokens)");
      const effort = el("select", "ms-input");
      effort.append(option("", "默认"));
      for (const value of EFFORTS) effort.append(option(value, value));
      effort.value = model.reasoningEffort;
      effort.addEventListener("change", () => { model.reasoningEffort = choice(EFFORTS, effort.value) ?? ""; });
      grid.append(field("推理强度 (reasoningEffort)", effort));
      const maxTurns = numberField("maxTurns", "最大轮数 (maxTurns)");
      const rates = new Map<RateKey, HTMLInputElement>();
      for (const key of RATE_KEYS) {
        const control = input("number", "未配置");
        control.min = "0";
        control.max = "100000";
        control.step = "any";
        control.value = model.pricing[key] ?? "";
        control.addEventListener("input", () => { model.pricing[key] = control.value; });
        rates.set(key, control);
        grid.append(field(RATE_LABELS[key] + "（美元 / 百万 Token）", control));
      }
      const tools = el("fieldset", "ms-toolset");
      tools.append(el("legend", "ms-label", "允许使用的工具"));
      const presetRow = el("div", "ms-tool-presets");
      presetRow.setAttribute("role", "group");
      presetRow.setAttribute("aria-label", "快捷工具组合");
      const presetButtons: HTMLButtonElement[] = [];
      const toolCheckboxes = new Map<Tool, HTMLInputElement>();
      for (const [presetKey, presetLabel] of TOOL_PRESET_LABELS) {
        const presetBtn = button(presetLabel);
        presetBtn.dataset.toolPreset = presetKey;
        presetBtn.addEventListener("click", () => {
          if (!active || writing || target !== editor) return;
          if (presetKey === "custom") {
            syncToolPresetButtons(presetButtons, model.allowedTools);
            toolList.querySelector("input")?.focus();
            return;
          }
          model.allowedTools = new Set<Tool>(toolsForPreset(presetKey));
          for (const [toolName, box] of toolCheckboxes) {
            box.checked = model.allowedTools.has(toolName);
          }
          syncToolPresetButtons(presetButtons, model.allowedTools);
          if (target.issue && tools.contains(target.issue.control)) clearFieldIssue(target);
          invalidateProbe(target);
        });
        presetButtons.push(presetBtn);
        presetRow.append(presetBtn);
      }
      const toolList = el("div", "ms-tools");
      for (const name of TOOLS) {
        const toggle = el("input");
        toggle.type = "checkbox";
        toggle.checked = model.allowedTools.has(name);
        toolCheckboxes.set(name, toggle);
        toggle.addEventListener("change", () => {
          if (toggle.checked) model.allowedTools.add(name);
          else model.allowedTools.delete(name);
          syncToolPresetButtons(presetButtons, model.allowedTools);
        });
        const label = el("label", "ms-check ms-mono");
        label.append(toggle, el("span", "", name));
        toolList.append(label);
      }
      syncToolPresetButtons(presetButtons, model.allowedTools);
      tools.append(presetRow, toolList);
      const remove = button("移除", "ms-quiet");
      remove.setAttribute("aria-label", `移除模型 ${model.id}`);
      remove.addEventListener("click", () => {
        if (!active || writing || target !== editor) return;
        invalidateProbe(target);
        const ids = [...target.models.keys()];
        const index = ids.indexOf(model.id);
        const adjacent = ids[index + 1] ?? ids[index - 1];
        target.models.delete(model.id);
        if (target.picker) { target.picker.checked.delete(model.id); renderPicker(target, target.picker); }
        renderModels(target);
        ((adjacent === undefined ? undefined : target.modelNodes.get(adjacent)?.summary) ?? target.manualToggle).focus();
      });
      params.append(grid, tools);
      details.append(params);
      row.append(details, remove);
      target.modelNodes.set(model.id, { row, details, summary, alias, caption, tools, rates, numeric: { contextWindow, maxTokens, maxTurns } });
      updateModelCaption(target, model);
      nodes.push(row);
    }
    target.modelCount.textContent = nodes.length ? `已选 ${nodes.length} 个模型` : "从可用结果勾选，或手动添加模型 ID。";
    target.modelList.replaceChildren(...(nodes.length ? nodes : [el("p", "ms-empty", "尚未选择模型。")]));
  }

  class FormIssue extends Error {
    constructor(message: string, readonly control: HTMLElement, readonly details?: HTMLDetailsElement) { super(message); }
  }

  function clearFieldIssue(target: Editor): void {
    if (!target.issue) return;
    const { control, note, describedBy } = target.issue;
    control.removeAttribute("aria-invalid");
    if (describedBy === null) control.removeAttribute("aria-describedby");
    else control.setAttribute("aria-describedby", describedBy);
    note.remove();
    target.issue = undefined;
  }

  function showFieldIssue(target: Editor, error: FormIssue): void {
    clearFieldIssue(target);
    setStatus(target.feedback, "");
    const { control } = error;
    const details = error.details ?? control.closest("details");
    if (details) details.open = true;
    const note = el("p", "ms-status ms-error ms-field-error", error.message);
    note.id = `ms-hint-${panelId}-${++nextHint}`;
    const describedBy = control.getAttribute("aria-describedby");
    control.setAttribute("aria-describedby", describedBy ? `${describedBy} ${note.id}` : note.id);
    control.setAttribute("aria-invalid", "true");
    (control.closest(".ms-field, .ms-toolset, .ms-actions") ?? control).after(note);
    target.issue = { control, note, describedBy };
  }

  function modelPayload(target: Editor, providerId: string): Model[] {
    if (target.models.size > availableSlots(target)) throw new FormIssue("每个作用域最多启用 64 个模型。", target.manualToggle);
    const used = new Set<string>();
    for (const provider of listing?.providers ?? []) {
      if (provider.id === target.existing?.id) continue;
      for (const model of provider.models) used.add((model.alias ?? `${provider.id}/${model.id}`).toLowerCase());
    }
    return [...target.models.values()].map((model): Model => {
      const node = target.modelNodes.get(model.id)!;
      const alias = node.alias.value.trim();
      const effectiveAlias = alias || `${providerId}/${model.id}`;
      const validAlias = ALIAS.test(effectiveAlias) && !effectiveAlias.split("/").some((segment) => !segment || segment.endsWith("."))
        && !["constructor", "prototype"].includes(effectiveAlias.toLowerCase());
      if (alias && !validAlias) {
        throw new FormIssue("请填写有效的模型别名：最多 256 个英文字母、数字或 . _ : / -，且以字母或数字开头。", node.alias, node.details);
      }
      // The server creates a safe fallback when a remote ID is not alias-shaped.
      if (validAlias) {
        const key = effectiveAlias.toLowerCase();
        if (used.has(key)) throw new FormIssue("该模型别名已被此作用域内的模型使用。请修改别名。", node.alias, node.details);
        used.add(key);
      }
      const readNumber = (key: keyof typeof LIMITS, label: string): number | undefined => {
        const control = node.numeric[key];
        if (!control.value && !control.validity.badInput) return undefined;
        const value = integer(control.valueAsNumber, 1, LIMITS[key]);
        if (value === undefined) throw new FormIssue(`${label}须为 1–${LIMITS[key]} 之间的整数。`, control, node.details);
        return value;
      };
      const contextWindow = readNumber("contextWindow", "上下文窗口");
      const maxTokens = readNumber("maxTokens", "最大输出 Tokens");
      const maxTurns = readNumber("maxTurns", "最大轮数");
      if (maxTokens !== undefined && maxTokens > (contextWindow ?? DEFAULT_CONTEXT)) {
        throw new FormIssue("最大输出 Tokens 不能超过上下文窗口。", node.numeric.maxTokens, node.details);
      }
      if (!model.allowedTools.size) throw new FormIssue("请至少勾选一个允许使用的工具。", node.tools.querySelector("input") ?? node.tools, node.details);
      const pricing: NonNullable<Model["pricing"]> = {};
      for (const [key, control] of node.rates) {
        if (!control.value && !control.validity.badInput) continue;
        const rate = control.valueAsNumber;
        if (!Number.isFinite(rate) || rate < 0 || rate > 100_000) {
          throw new FormIssue(`${RATE_LABELS[key]}须为 0–100000 之间的数值。`, control, node.details);
        }
        pricing[key] = rate;
      }
      if (Object.keys(pricing).length) {
        for (const key of ["input", "output"] as const) {
          if (pricing[key] === undefined) {
            throw new FormIssue(`请补填${RATE_LABELS[key]}，免费时填 0。不计价时请留空所有单价。`, node.rates.get(key)!, node.details);
          }
        }
      }
      const inherited = model.inheritedTools?.length === model.allowedTools.size
        && model.inheritedTools.every(tool => model.allowedTools.has(tool));
      return {
        id: model.id,
        ...(alias ? { alias } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        ...(maxTurns === undefined ? {} : { maxTurns }),
        ...(Object.keys(pricing).length ? { pricing } : {}),
        ...(inherited ? {} : { allowedTools: TOOLS.filter((tool) => model.allowedTools.has(tool)) }),
      };
    });
  }

  const actionLabels = {
    fetch: ["正在获取模型目录…", "获取模型失败。请检查地址、协议和凭据；也可以手动添加模型 ID。"],
    test: ["正在测试连接…", "连接测试失败。请检查地址、协议、凭据和网络。"],
    save: ["正在保存供应商…", "保存失败。请检查供应商配置、凭据和模型别名后重试。"],
  } as const;

  // Synchronous: the raw password is only read immediately before an explicit app call.
  // Neither the editor nor the async response handler retains a copy of the draft.
  function requestEditor(target: Editor, action: EditorAction, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const id = target.existing?.id ?? target.id.value.trim();
    if (!PROVIDER_ID.test(id)) throw new FormIssue("Provider ID 必须由 1–64 个小写字母、数字或连字符组成，并以字母或数字开头。", target.id);
    if (!target.existing && listing?.providers.some((row) => row.id === id)) throw new FormIssue("此作用域中已存在该 Provider ID。", target.id);
    const displayName = target.displayName.value.trim();
    if (!displayName || displayName.length > 120 || CONTROL.test(displayName)) throw new FormIssue("请输入 1–120 个字符的显示名称。", target.displayName);
    const protocol = choice(PROTOCOLS, target.protocol.value);
    if (!protocol) throw new FormIssue("请选择协议。", target.protocol);
    const baseUrl = target.baseUrl.value.trim();
    const url = currentUrl(baseUrl);
    if (!url || !url.hostname || url.href.length > 2048 || baseUrl.length > 2048 || !/^https?:\/\/[^/?#]+/iu.test(baseUrl) || /[\\\u0000- \u007f]/u.test(baseUrl)) {
      throw new FormIssue("请输入完整的 HTTP(S) Base URL。", target.baseUrl);
    }
    const local = loopback(url.hostname);
    if (url.username || url.password || baseUrl.includes("?") || baseUrl.includes("#") || /^https?:\/\/[^/?#]*@/iu.test(baseUrl) || (!local && url.protocol !== "https:")) {
      throw new FormIssue("远程地址必须使用 HTTPS；地址不能包含凭据、查询参数或片段。", target.baseUrl);
    }
    const apiKeyEnv = local ? "" : target.apiKeyEnv.value.trim();
    if (apiKeyEnv && !ENV_NAME.test(apiKeyEnv)) throw new FormIssue("请输入环境变量名称，而不是 Key 的值。", target.apiKeyEnv);
    const clearKey = !local && target.clearKey.checked;
    const models = action === "save" ? modelPayload(target, id) : undefined;
    const apiKey = local || clearKey ? "" : target.password.value.trim();
    if (apiKey.length > 4096 || !/^[\x20-\x7e\x80-\xff]*$/u.test(apiKey)) throw new FormIssue("API Key 必须为单行且不能超过 4096 个字符。", target.password);
    const stored = target.existing?.credential;
    const sameOrigin = target.existing && url.origin === currentUrl(target.existing.baseUrl)?.origin;
    const retainsKey = sameOrigin && !clearKey && !!stored?.keyPreview;
    if (!local && target.existing && !sameOrigin && apiKeyEnv && apiKeyEnv.toLowerCase() === target.existing.apiKeyEnv?.toLowerCase()) {
      throw new FormIssue("地址来源已变更。请使用不同的环境变量，或清空变量并填写新 Key。", target.apiKeyEnv);
    }
    if (!local && !apiKey && !retainsKey && !apiKeyEnv) {
      throw new FormIssue("远程服务器需要 API Key 或环境变量。", clearKey ? target.apiKeyEnv : target.password);
    }
    const draft = {
      id, displayName, protocol, baseUrl,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(clearKey ? { clearKey } : {}),
      ...(target.mode === "preset" && target.preset.value ? { presetId: target.preset.value } : {}),
      ...(models === undefined ? {} : { models }),
    };
    setStatus(target.feedback, actionLabels[action][0]);
    if (action === "save") setWriting(true);
    else syncDisabled();
    return call(`team_ui_models_${action}`, { scope, draft }, signal);
  }

  function focusStayedNear(start: Element | null): boolean {
    const focused = doc.activeElement;
    return focused === start || focused === doc.body || focused === doc.documentElement;
  }

  async function runEditor(target: Editor, action: EditorAction): Promise<void> {
    if (!active || writing || target.probe || target !== editor) return;
    const version = generation;
    const originFocus = doc.activeElement;
    const probe = action === "save" ? undefined : new AbortController();
    target.probe = probe;
    const current = (): boolean => active && version === generation && target === editor && target.probe === probe;
    clearFieldIssue(target);
    target.discard.hidden = true;
    let focus: HTMLElement | null | undefined;
    let invalid = false;
    try {
      const payload = await requestEditor(target, action, probe?.signal);
      if (!current()) return;
      if (action === "fetch") {
        const models = parseCatalog(record(payload)?.models);
        showPicker(target, models, target.fetchButton, false);
        setStatus(target.feedback, models.length ? `已获取 ${models.length} 个模型。` : "未返回模型；可以手动添加模型 ID。", "success");
        focus = target.picker?.search;
      } else if (action === "test") {
        const result = record(payload);
        const modelCount = integer(result?.modelCount, 0, Number.MAX_SAFE_INTEGER);
        if (result?.ok !== true || modelCount === undefined) throw new Error("invalid test result");
        setStatus(target.feedback, `连接成功（返回 ${modelCount} 个模型）。`, "success");
        focus = target.testButton;
      } else {
        const id = target.existing?.id ?? target.id.value.trim();
        listing = parseListing(payload);
        closeEditor();
        renderList();
        setStatus(feedback, "模型供应商已保存。", "success");
        focus = editButtons.get(id) ?? add;
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof FormIssue) {
        invalid = true;
        showFieldIssue(target, error);
        focus = error.control;
      } else {
        // Only localized diagnostics are shown; MCP error messages might echo credentials.
        const diagnostic = action === "save" ? undefined : connectionDiagnosticFeedback(error);
        setStatus(target.feedback, diagnostic === undefined ? actionLabels[action][1]
          : action === "fetch" ? `${diagnostic}也可以点击「+ 添加模型」手动输入模型 ID。` : diagnostic, "error");
        focus = action === "fetch" ? target.fetchButton : action === "test" ? target.testButton : target.saveButton;
      }
    } finally {
      if (active && version === generation && (action === "save" || current())) {
        if (action === "save") setWriting(false);
        else { target.probe = undefined; syncDisabled(); }
        if ((invalid || focusStayedNear(originFocus)) && focus?.isConnected) focus.focus();
      }
    }
  }

  async function deleteProvider(id: string): Promise<void> {
    if (!active || writing || confirmId !== id) return;
    const version = generation;
    const originFocus = doc.activeElement;
    setStatus(feedback, "正在删除供应商…");
    setWriting(true);
    try {
      const payload = await call("team_ui_models_delete", { scope, id });
      if (!active || version !== generation) return;
      listing = parseListing(payload);
      confirmId = undefined;
      setStatus(feedback, "模型供应商已删除。", "success");
      renderList();
    } catch {
      if (active && version === generation) setStatus(feedback, "删除供应商失败。请重试。", "error");
    } finally {
      if (active && version === generation) {
        setWriting(false);
        if (focusStayedNear(originFocus)) (confirmButton ?? add).focus();
      }
    }
  }

  async function load(): Promise<void> {
    if (!active || loading || writing) return;
    const version = generation;
    const retryFocused = doc.activeElement === retry;
    setStatus(feedback, "正在读取模型供应商…");
    retry.hidden = true;
    loading = true;
    syncDisabled();
    try {
      const payload = await call("team_ui_models_list", { scope });
      if (!active || version !== generation) return;
      listing = parseListing(payload);
      setStatus(feedback, "");
      renderList();
    } catch {
      if (active && version === generation) {
        setStatus(feedback, "无法读取此作用域的模型供应商，请重新读取。", "error");
        retry.hidden = false;
      }
    } finally {
      if (active && version === generation) {
        loading = false;
        syncDisabled();
        if (retryFocused && focusStayedNear(retry)) (retry.hidden ? add : retry).focus();
      }
    }
  }

  function reset(): void {
    ++generation;
    listing = undefined;
    confirmId = undefined;
    closeEditor();
    setStatus(feedback, "");
    retry.hidden = true;
    loading = false;
    setWriting(false);
    renderList();
  }

  add.addEventListener("click", () => guardEditorChange(add, () => editor && !editor.existing ? dismissEditor() : openEditor()));
  retry.addEventListener("click", () => void load());
  return {
    update(nextScope, nextActive, nextContextKey) {
      if (disposed || (scope === nextScope && active === nextActive && contextKey === nextContextKey)) return;
      reset();
      scope = nextScope;
      active = nextActive;
      contextKey = nextContextKey;
      panel.hidden = !active;
      if (active) void load();
    },
    isDirty,
    isBusy: () => writing,
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      reset();
      panel.remove();
    },
  };
}

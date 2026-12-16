import { createHash } from "node:crypto";
import { z } from "zod";
import { ConfigFiles, isJsonObject, type ConfigScope, type JsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { isLoopbackHost, parseConfiguredEndpoint, requestConfiguredJson, type ConfiguredJsonRequest } from "./configured-json.js";
import { ConfiguredJsonError } from "./provider-diagnostic.js";
import { DEFAULT_ALLOWED_TOOLS, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, isModelAlias, workspaceModelGuard, MAX_CONFIG_BYTES, WORKSPACE_TOOL_NAMES, type ExternalProtocol, type Redactor } from "./config.js";
import { boundedInteger, CONTROL_CHARACTER, getProviderPresets, MAX_CATALOG_MODELS, MAX_CONTEXT_WINDOW, MAX_ENABLED_MODELS, MAX_MODEL_ID_LENGTH, MAX_OUTPUT_TOKENS, PROVIDER_PROTOCOLS, type ProviderCatalogModel, type ProviderPreset, type ProviderProtocol } from "./provider-presets.js";

export interface ProviderContext {
  workspaceRoot: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

const FILE = "models.json";
const MAX_KEY_LENGTH = 4096;
const MAX_BASE_URL_LENGTH = 2048;
/** Sanity bound for a per-million-token USD rate, matching the config loader. */
const MAX_PRICE_RATE = 100000;
const MAX_PROVIDERS = 256;
const DEEPSEEK_ORIGIN = "https://api.deepseek.com";
const LEGACY_PROTOCOLS = {
  "openai-completions": "openai-completions",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  google: "google-generative-ai",
} as const satisfies Record<ProviderProtocol, ExternalProtocol>;

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const HEADER_KEY = /^[\x20-\x7E\x80-\xFF]+$/u;
const REASONING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const KEY_SHAPE = /\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[a-z0-9._~+/=-]{8,}|(?:x-api-key|api[-_]?key|access[-_]?token|client[-_]?secret)\s*[:=]\s*[a-z0-9._~+/=@-]{8,})\b/iu;

function fail(message: string): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message);
}

function malformed(): never {
  return fail("Model provider settings are malformed; no updates were made.");
}

function nonControlText(max: number) {
  return z.string().max(max).refine((s) => !CONTROL_CHARACTER.test(s)).transform((s) => s.trim()).pipe(z.string().min(1));
}

function managedAlias(value: string): boolean {
  return isModelAlias(value) && !["constructor", "prototype"].includes(value.toLowerCase());
}

const tuning = {
  contextWindow: z.number().int().min(1).max(MAX_CONTEXT_WINDOW).optional(),
  maxTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS).optional(),
  reasoningEffort: z.enum(REASONING).optional(),
  maxTurns: z.number().int().min(1).max(1000).optional(),
  allowedTools: z.array(z.enum(WORKSPACE_TOOL_NAMES)).min(1).max(WORKSPACE_TOOL_NAMES.length).optional(),
  pricing: z
    .strictObject({
      input: z.number().min(0).max(MAX_PRICE_RATE).optional(),
      output: z.number().min(0).max(MAX_PRICE_RATE).optional(),
      cacheRead: z.number().min(0).max(MAX_PRICE_RATE).optional(),
      cacheWrite: z.number().min(0).max(MAX_PRICE_RATE).optional(),
    })
    .refine((rates) => Object.values(rates).some((rate) => rate !== undefined), {
      message: "pricing must define at least one per-million-token USD rate",
    })
    .refine((rates) => rates.input !== undefined && rates.output !== undefined, {
      message: "pricing must define both input and output per-million-token USD rates",
    })
    .optional(),
};
const modelId = nonControlText(MAX_MODEL_ID_LENGTH);
const modelDraft = z.strictObject({
  id: modelId,
  alias: z.string().trim().refine(managedAlias).optional(),
  ...tuning,
});
const metadataFields = {
  displayName: nonControlText(120),
  protocol: z.enum(PROVIDER_PROTOCOLS),
  baseUrl: nonControlText(MAX_BASE_URL_LENGTH),
  presetId: z.string().regex(PROVIDER_ID).optional(),
};
const storedCredentials = {
  apiKey: nonControlText(MAX_KEY_LENGTH).optional(),
  apiKeyEnv: nonControlText(128).pipe(z.string().regex(ENV_NAME)).optional(),
};
const draftSchema = z.strictObject({
  id: z.string().regex(PROVIDER_ID),
  ...metadataFields,
  apiKey: z.string().max(MAX_KEY_LENGTH).refine((s) => !CONTROL_CHARACTER.test(s)).transform((s) => s.trim())
    .refine((s) => s === "" || HEADER_KEY.test(s)).optional(),
  apiKeyEnv: z.string().trim().max(128).refine((s) => s === "" || ENV_NAME.test(s)).optional(),
  clearKey: z.boolean().optional(),
  models: z.array(modelDraft).max(MAX_ENABLED_MODELS).optional(),
});
const providerMetadata = z.strictObject({
  ...metadataFields,
  ...storedCredentials,
  aliases: z.array(z.string().refine(managedAlias)).max(MAX_ENABLED_MODELS),
});
const flatModel = z.strictObject({
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]),
  baseUrl: metadataFields.baseUrl,
  modelId,
  ...storedCredentials,
  ...tuning,
});

export type ProviderDraft = z.input<typeof draftSchema>;
export type ProviderModel = z.output<typeof modelDraft>;
interface Credentials { apiKey?: string; apiKeyEnv?: string }
interface StoredProvider extends z.output<typeof providerMetadata> {}
interface StoredModel extends z.output<typeof flatModel> {}

export interface ProviderRow extends Omit<ProviderDraft, "apiKey" | "clearKey" | "models"> {
  models: (ProviderModel & { toolsInherited?: true })[];
  credential: { configured: boolean; keyPreview?: string; envVar?: string; envDetected: boolean };
}
export interface ProviderList { providers: ProviderRow[]; presets: ListedPreset[]; legacyCount: number }
type ListedPreset = ProviderPreset & { envDetected?: boolean };

interface State {
  providers: Map<string, StoredProvider>;
  models: Map<string, StoredModel>;
  // Keep original flat entries byte-for-value equivalent when changing other providers.
  rawModels: Map<string, unknown>;
  owners: Map<string, string>;
}

function configFiles(context: ProviderContext, scope: ConfigScope): ConfigFiles {
  if (scope !== "global" && scope !== "workspace") fail("Invalid model settings scope.");
  try {
    return new ConfigFiles(scope, context.workspaceRoot, context.home);
  } catch {
    return fail("Unable to open model provider settings safely.");
  }
}

function canonicalBase(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

function parseBase(value: string): URL {
  try {
    const url = parseConfiguredEndpoint(value);
    if (canonicalBase(url).length <= MAX_BASE_URL_LENGTH) return url;
  } catch {
    // The shared parser does not expose the endpoint in its error.
  }
  return fail("Invalid model provider base URL; use HTTPS or an explicit loopback address without embedded credentials, query or fragment.");
}

function documentMap(value: unknown, limit: number): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isJsonObject(value) || Object.keys(value).length > limit) return malformed();
  return value;
}

function parseState(value: JsonObject): State {
  if (Object.keys(value).some((key) => key !== "models" && key !== "providers")) return malformed();
  const rawModels = new Map(Object.entries(documentMap(value.models, MAX_ENABLED_MODELS)));
  const models = new Map<string, StoredModel>();
  const folded = new Set<string>();
  for (const [alias, entry] of rawModels) {
    const parsed = flatModel.safeParse(entry);
    if (!isModelAlias(alias) || folded.has(alias.toLowerCase()) || !parsed.success) return malformed();
    const model = parsed.data;
    // Support the existing registry shape and its optional defaults.
    const url = parseBase(model.baseUrl);
    if ((!isLoopbackHost(url.hostname) && model.apiKey === undefined && model.apiKeyEnv === undefined)
      || (model.maxTokens ?? DEFAULT_MAX_TOKENS) > (model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)) return malformed();
    models.set(alias, { ...model, baseUrl: canonicalBase(url) });
    folded.add(alias.toLowerCase());
  }
  const providers = new Map<string, StoredProvider>();
  const owners = new Map<string, string>();
  for (const [id, entry] of Object.entries(documentMap(value.providers, MAX_PROVIDERS))) {
    const parsed = providerMetadata.safeParse(entry);
    if (!PROVIDER_ID.test(id) || !parsed.success) return malformed();
    const provider = parsed.data;
    const url = parseBase(provider.baseUrl);
    const baseUrl = canonicalBase(url);
    if (!isLoopbackHost(url.hostname) && provider.apiKey === undefined && provider.apiKeyEnv === undefined) return malformed();
    for (const alias of provider.aliases) {
      const model = models.get(alias);
      if (owners.has(alias) || model === undefined || model.protocol !== LEGACY_PROTOCOLS[provider.protocol]
        || model.baseUrl !== baseUrl || model.apiKey !== provider.apiKey || model.apiKeyEnv !== provider.apiKeyEnv) return malformed();
      owners.set(alias, id);
    }
    providers.set(id, { ...provider, baseUrl });
  }
  return { providers, models, rawModels, owners };
}

function readState(context: ProviderContext, scope: ConfigScope): State {
  return parseState(configFiles(context, scope).read(FILE) ?? {});
}

function otherScope(scope: ConfigScope): ConfigScope {
  return scope === "global" ? "workspace" : "global";
}

function envNameMatches(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function envValue(context: ProviderContext, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const env = context.env ?? process.env;
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform !== "win32") return undefined;
  const match = Object.keys(env).find((key) => envNameMatches(key, name));
  return match === undefined ? undefined : env[match];
}

function usableKey(raw: string | undefined): string | undefined {
  const key = raw?.trim();
  return key !== undefined && key.length <= MAX_KEY_LENGTH && HEADER_KEY.test(key) ? key : undefined;
}

function credentialValue(context: ProviderContext, value: Credentials): string | undefined {
  return usableKey(envValue(context, value.apiKeyEnv)) ?? usableKey(value.apiKey);
}

/** Keep invalid project entries visible for repair without resolving their ENV names. */
function settingsCredentials(context: ProviderContext, scope: ConfigScope, state: State, other: State, draft?: Credentials) {
  const [global, workspace] = scope === "global" ? [state, other] : [other, state];
  const guard = workspaceModelGuard(global.models, global.providers.values());
  const blocked = new Set<Credentials>();
  for (const [alias, model] of workspace.models) {
    try { guard(model, alias); } catch (error) {
      if (!(error instanceof TeamError)) throw error;
      blocked.add(model);
    }
  }
  for (const provider of workspace.providers.values()) {
    try { guard(provider); } catch (error) {
      if (!(error instanceof TeamError)) throw error;
      blocked.add(provider);
    }
    if (provider.aliases.some((alias) => blocked.has(workspace.models.get(alias)!))) blocked.add(provider);
  }
  const keys = new Set<string>();
  const collect = (credential: Credentials): void => {
    const env = blocked.has(credential) ? undefined : envValue(context, credential.apiKeyEnv);
    for (const raw of [credential.apiKey, env]) {
      if (raw === undefined || raw.trim().length === 0) continue;
      keys.add(raw.trim());
    }
  };
  for (const layer of [global, workspace]) {
    for (const provider of layer.providers.values()) collect(provider);
    for (const model of layer.models.values()) collect(model);
  }
  if (draft !== undefined) collect(draft);
  const hasSecret = (value: string): boolean => {
    // Decode individually escaped bytes as well, including otherwise-invalid escape sequences.
    let decoded: string;
    try { decoded = decodeURIComponent(value); } catch {
      decoded = value.replace(/%([\da-f]{2})/giu, (_, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
    }
    if (KEY_SHAPE.test(value) || KEY_SHAPE.test(decoded)) return true;
    for (const key of keys) if (value.includes(key) || (decoded !== value && decoded.includes(key))) return true;
    return false;
  };
  return { hasSecret, blocked };
}

/** Compose with web settings redaction without publishing the raw model credential set. */
export function createModelSettingsRedactor(context: ProviderContext, previous: Redactor): Redactor {
  const { hasSecret } = settingsCredentials(context, "global", readState(context, "global"), readState(context, "workspace"));
  return (value) => {
    // Preserve the surrounding text when the registry already removed a known key.
    // The second pass covers metadata-only keys and encoded copies it cannot match.
    const redacted = previous(value);
    return hasSecret(redacted) ? "[redacted]" : redacted;
  };
}

function parseDraft(raw: unknown): z.output<typeof draftSchema> {
  const result = draftSchema.safeParse(raw);
  if (!result.success || (result.data.clearKey && result.data.apiKey)) fail("Invalid model provider settings.");
  return result.data;
}

function assertPublicDraft(draft: ProviderDraft, baseUrl: string, hasSecret: (value: string) => boolean): void {
  const publicText = [draft.id, draft.displayName, draft.baseUrl, baseUrl, draft.apiKeyEnv, draft.presetId,
    ...(draft.models ?? []).flatMap((model) => [model.id, model.alias])];
  if (publicText.some((value) => value !== undefined && hasSecret(value))) {
    fail("Do not include credentials in provider URLs, names, model IDs, aliases, or other public fields.");
  }
}

function providerCredentials(draft: z.output<typeof draftSchema>, url: URL, previous?: StoredProvider): Credentials {
  if (isLoopbackHost(url.hostname)) return {};
  const sameOrigin = previous === undefined || new URL(previous.baseUrl).origin === url.origin;
  const apiKeyEnv = draft.apiKeyEnv || undefined;
  if (!sameOrigin && apiKeyEnv !== undefined && previous?.apiKeyEnv !== undefined
    && envNameMatches(previous.apiKeyEnv, apiKeyEnv)) {
    fail("Choose a different environment variable or enter a new key when changing the provider origin.");
  }
  const apiKey = draft.clearKey ? undefined : draft.apiKey || (sameOrigin ? previous?.apiKey : undefined);
  if (apiKey === undefined && apiKeyEnv === undefined) fail("A remote model provider requires an API key or environment variable.");
  return { ...(apiKey === undefined ? {} : { apiKey }), ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }) };
}

function defaultAlias(provider: string, model: string): string {
  const direct = `${provider}/${model}`;
  if (managedAlias(direct)) return direct;
  const slug = model.replace(/[^A-Za-z0-9._:-]+/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").slice(0, 160) || "model";
  const hash = createHash("sha256").update(model).digest("hex").slice(0, 12);
  return `${provider}/${slug}-${hash}`;
}

function checkWorkspaceDraft(global: State, draft: ProviderDraft, baseUrl: string, credentials: Credentials, previous?: StoredProvider): void {
  const guard = workspaceModelGuard(global.models, global.providers.values());
  const target = { baseUrl, ...credentials };
  const aliases = draft.models?.map((model) => model.alias ?? defaultAlias(draft.id, model.id)) ?? previous?.aliases ?? [];
  // An alias collision is the narrower, actionable conflict; check it before the
  // generic origin/ENV binding so the editor reports the right repair.
  for (const alias of aliases) guard(target, alias);
  // Catalog discovery and saving a provider with no selected aliases also use its target.
  guard(target);
}

function rowModel(alias: string, model: StoredModel): ProviderModel {
  // Report only what is actually stored: filling defaults here would make the editor
  // send them back on the next save and silently turn "inherit" into "explicit".
  return {
    alias,
    id: model.modelId,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    ...(model.maxTurns === undefined ? {} : { maxTurns: model.maxTurns }),
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    ...(model.allowedTools === undefined ? {} : { allowedTools: [...model.allowedTools] }),
    ...(model.pricing === undefined ? {} : { pricing: storedPricing(model.pricing) }),
  };
}

/** Keeps only the rates the user actually entered, so omitted rates stay omitted. */
function storedPricing(pricing: NonNullable<ProviderModel["pricing"]>): NonNullable<ProviderModel["pricing"]> {
  return {
    ...(pricing.input === undefined ? {} : { input: pricing.input }),
    ...(pricing.output === undefined ? {} : { output: pricing.output }),
    ...(pricing.cacheRead === undefined ? {} : { cacheRead: pricing.cacheRead }),
    ...(pricing.cacheWrite === undefined ? {} : { cacheWrite: pricing.cacheWrite }),
  };
}

function providerRows(context: ProviderContext, state: State, { hasSecret, blocked }: ReturnType<typeof settingsCredentials>): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const [id, provider] of state.providers) {
    if ([id, provider.displayName, provider.baseUrl].some(hasSecret)) continue;
    const loopback = isLoopbackHost(new URL(provider.baseUrl).hostname);
    const apiKeyEnv = !loopback && provider.apiKeyEnv !== undefined && !hasSecret(provider.apiKeyEnv) ? provider.apiKeyEnv : undefined;
    rows.push({
      id, displayName: provider.displayName, protocol: provider.protocol, baseUrl: provider.baseUrl, apiKeyEnv,
      presetId: provider.presetId !== undefined && !hasSecret(provider.presetId) ? provider.presetId : undefined,
      models: provider.aliases.flatMap((alias) => {
        const model = state.models.get(alias);
        if (!model || hasSecret(alias) || hasSecret(model.modelId)) return [];
        // A stored model with no explicit tools inherits read-only access. It is not
        // a brand-new UI draft (which intentionally starts with all tools checked).
        const row = rowModel(alias, model);
        return row.allowedTools ? [row] : [{ ...row, allowedTools: [...DEFAULT_ALLOWED_TOOLS], toolsInherited: true as const }];
      }),
      credential: {
        configured: !blocked.has(provider) && (loopback || credentialValue(context, provider) !== undefined),
        keyPreview: !loopback && provider.apiKey !== undefined ? "••••••••" : undefined,
        envVar: apiKeyEnv,
        envDetected: !blocked.has(provider) && !loopback && usableKey(envValue(context, provider.apiKeyEnv)) !== undefined,
      },
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export function listModelProviders(context: ProviderContext, scope: ConfigScope): ProviderList {
  const state = readState(context, scope);
  const checks = settingsCredentials(context, scope, state, readState(context, otherScope(scope)));
  const { hasSecret } = checks;
  const presets = getProviderPresets().flatMap((preset): ListedPreset[] => {
    if ([preset.id, preset.displayName, preset.baseUrl].some(hasSecret)) return [];
    const apiKeyEnv = preset.apiKeyEnv !== undefined && !hasSecret(preset.apiKeyEnv) ? preset.apiKeyEnv : undefined;
    return [{
      ...preset, apiKeyEnv,
      // Expose only presence of a usable credential for the public preset variable.
      ...(apiKeyEnv === undefined ? {} : { envDetected: usableKey(envValue(context, apiKeyEnv)) !== undefined }),
      models: preset.models.filter((model) => !hasSecret(model.id)).map((model) => ({
        ...model, label: model.label !== undefined && !hasSecret(model.label) ? model.label : undefined,
      })),
    }];
  });
  return { providers: providerRows(context, state, checks), presets, legacyCount: state.models.size - state.owners.size };
}

function documentFrom(state: State): JsonObject {
  const document = { providers: Object.fromEntries(state.providers), models: Object.fromEntries(state.rawModels) };
  // The runtime registry applies a smaller file cap than the shared state store.
  if (Buffer.byteLength(`${JSON.stringify(document, null, 2)}\n`) > MAX_CONFIG_BYTES) fail("Model provider settings are too large.");
  return document;
}

export async function saveModelProvider(context: ProviderContext, scope: ConfigScope, input: unknown): Promise<ProviderList> {
  const draft = parseDraft(input);
  const url = parseBase(draft.baseUrl);
  const baseUrl = canonicalBase(url);
  const file = configFiles(context, scope);
  const other = readState(context, otherScope(scope));
  await file.update(FILE, (current) => {
    const state = parseState(current);
    const previous = state.providers.get(draft.id);
    const credentials = providerCredentials(draft, url, previous);
    if (scope === "workspace") checkWorkspaceDraft(other, draft, baseUrl, credentials, previous);
    const { hasSecret } = settingsCredentials(context, scope, state, other, { ...credentials, apiKey: draft.apiKey });
    assertPublicDraft(draft, baseUrl, hasSecret);
    const selected = draft.models ?? previous?.aliases.map((alias) => rowModel(alias, state.models.get(alias)!)) ?? [];
    for (const alias of previous?.aliases ?? []) state.rawModels.delete(alias);
    const occupied = new Set([...state.rawModels.keys()].map((alias) => alias.toLowerCase()));
    const aliases: string[] = [];
    const modelIds = new Set<string>();
    for (const model of selected) {
      const alias = model.alias ?? defaultAlias(draft.id, model.id);
      if (hasSecret(alias) || hasSecret(model.id)) fail("Credentials are not allowed in model identifiers.");
      if (occupied.has(alias.toLowerCase()) || modelIds.has(model.id)) fail("Model ID or alias collides with another configured model.");
      const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const maxTokens = model.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, contextWindow);
      if (maxTokens > contextWindow) fail("Model maxTokens cannot exceed contextWindow.");
      occupied.add(alias.toLowerCase());
      modelIds.add(model.id);
      aliases.push(alias);
      state.rawModels.set(alias, {
        protocol: LEGACY_PROTOCOLS[draft.protocol], baseUrl, modelId: model.id, ...credentials,
        // Persist only explicitly provided tuning. Omitted maxTurns must stay omitted
        // (config.ts marks it maxTurnsExplicit otherwise and the model stops inheriting
        // runtimePolicy.defaultMaxTurns). maxTokens is only materialized when the
        // context window is smaller than the runtime default, because config.ts
        // rejects a default maxTokens larger than the window.
        ...(model.contextWindow === undefined ? {} : { contextWindow }),
        ...(model.maxTokens !== undefined ? { maxTokens } : contextWindow < DEFAULT_MAX_TOKENS ? { maxTokens } : {}),
        ...(model.maxTurns === undefined ? {} : { maxTurns: model.maxTurns }),
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
        ...(model.allowedTools === undefined ? {} : { allowedTools: [...new Set(model.allowedTools)] }),
        ...(model.pricing === undefined ? {} : { pricing: storedPricing(model.pricing) }),
      });
    }
    if (state.rawModels.size > MAX_ENABLED_MODELS) fail("Only 64 enabled models are allowed in each settings scope.");
    if (previous === undefined && state.providers.size >= MAX_PROVIDERS) fail("Too many providers are configured in this settings scope.");
    state.providers.set(draft.id, {
      displayName: draft.displayName, protocol: draft.protocol, baseUrl, presetId: draft.presetId, ...credentials, aliases,
    });
    return documentFrom(state);
  });
  return listModelProviders(context, scope);
}

export async function deleteModelProvider(context: ProviderContext, scope: ConfigScope, id: unknown): Promise<ProviderList> {
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) fail("Invalid model provider ID.");
  const file = configFiles(context, scope);
  readState(context, otherScope(scope));
  await file.update(FILE, (current) => {
    const state = parseState(current);
    for (const alias of state.providers.get(id)?.aliases ?? []) state.rawModels.delete(alias);
    state.providers.delete(id);
    return documentFrom(state);
  });
  return listModelProviders(context, scope);
}

function catalogUrl(baseUrl: URL, protocol: ProviderProtocol): URL {
  const endpoint = new URL(baseUrl);
  const path = baseUrl.pathname.replace(/\/+$/u, "");
  const version = protocol === "anthropic" ? "v1" : protocol === "google" ? "v1beta" : undefined;
  const prefix = version !== undefined && !path.endsWith(`/${version}`) ? `${path}/${version}` : path;
  endpoint.pathname = `${prefix}/models`;
  return endpoint;
}

function requestHeaders(protocol: ProviderProtocol, key: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (key !== undefined) headers["x-api-key"] = key;
  } else if (protocol === "google") {
    if (key !== undefined) headers["x-goog-api-key"] = key;
  } else if (key !== undefined) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

function catalogRows(payload: unknown, style: "openai" | "google" | "ollama", hasSecret: (value: string) => boolean): ProviderCatalogModel[] {
  if (!isJsonObject(payload)) fail("Model provider returned an invalid catalog.");
  const items = style === "openai" ? payload.data : payload.models;
  if (!Array.isArray(items)) fail("Model provider returned an invalid catalog.");
  const rows: ProviderCatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (rows.length >= MAX_CATALOG_MODELS) break;
    if (!isJsonObject(raw)) continue;
    const rawId = style === "google" ? raw.name : style === "ollama" ? raw.model ?? raw.name : raw.id;
    const id = modelId.safeParse(typeof rawId === "string" && style === "google" ? rawId.replace(/^models\//u, "") : rawId);
    if (!id.success || seen.has(id.data) || hasSecret(id.data)) continue;
    if (style === "google" && Array.isArray(raw.supportedGenerationMethods) && !raw.supportedGenerationMethods.includes("generateContent")) continue;
    const rawLabel = raw.display_name ?? raw.displayName ?? raw.label ?? (style === "openai" ? raw.name : undefined);
    const parsedLabel = nonControlText(200).safeParse(rawLabel);
    const contextWindow = boundedInteger(raw.contextWindow ?? raw.context_window ?? raw.context_length ?? raw.inputTokenLimit, MAX_CONTEXT_WINDOW);
    const maxTokens = boundedInteger(raw.maxTokens ?? raw.max_tokens ?? raw.outputTokenLimit, Math.min(MAX_OUTPUT_TOKENS, contextWindow ?? MAX_OUTPUT_TOKENS));
    const reasoning = z.enum(REASONING).safeParse(raw.reasoningEffort);
    rows.push({
      id: id.data,
      ...(parsedLabel.success && !hasSecret(parsedLabel.data) ? { label: parsedLabel.data } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(reasoning.success && !hasSecret(reasoning.data) ? { reasoningEffort: reasoning.data } : {}),
    });
    seen.add(id.data);
  }
  return rows;
}

export async function discoverModelProvider(
  context: ProviderContext, scope: ConfigScope, input: unknown, signal?: AbortSignal, request: ConfiguredJsonRequest = requestConfiguredJson,
): Promise<{ models: ProviderCatalogModel[] }> {
  const draft = parseDraft(input);
  const url = parseBase(draft.baseUrl);
  const state = readState(context, scope);
  const other = readState(context, otherScope(scope));
  const previous = state.providers.get(draft.id);
  const credentials = providerCredentials(draft, url, previous);
  if (scope === "workspace") checkWorkspaceDraft(other, draft, canonicalBase(url), credentials, previous);
  const { hasSecret } = settingsCredentials(context, scope, state, other, { ...credentials, apiKey: draft.apiKey });
  assertPublicDraft(draft, canonicalBase(url), hasSecret);
  const key = credentialValue(context, credentials);
  if (key === undefined && !isLoopbackHost(url.hostname)) fail("No usable credential was found for the model provider.");
  const options = { method: "GET" as const, headers: requestHeaders(draft.protocol, key), signal };
  const isOllama = draft.protocol === "openai-completions" && (draft.presetId === "ollama" || draft.id === "ollama"
    || (isLoopbackHost(url.hostname) && url.port === "11434"));
  const cancelled = (): void => {
    if (signal?.aborted) fail("Model provider request was cancelled.");
  };
  cancelled();
  try {
    const payload = await request(catalogUrl(url, draft.protocol), options);
    cancelled();
    return { models: catalogRows(payload, draft.protocol === "google" ? "google" : "openai", hasSecret) };
  } catch (error) {
    // Only our transport's fixed categories may cross the settings boundary.
    if (error instanceof ConfiguredJsonError) {
      // Older Ollama servers may not provide the compatibility catalog. Do
      // not try another request after address, certificate, auth or transport failure.
      const mayUseLegacyCatalog = error.category === "json" || error.category === "http";
      if (!isOllama || !mayUseLegacyCatalog) throw error;
    } else if (!isOllama) {
      cancelled();
      return fail("Unable to query the model provider catalog.");
    }
    cancelled();
  }
  try {
    const payload = await request(new URL("/api/tags", url.origin), options);
    cancelled();
    return { models: catalogRows(payload, "ollama", hasSecret) };
  } catch (error) {
    if (error instanceof ConfiguredJsonError) throw error;
    cancelled();
    return fail("Unable to query the model provider catalog.");
  }
}

export async function testModelProvider(
  context: ProviderContext, scope: ConfigScope, input: unknown, signal?: AbortSignal, request?: ConfiguredJsonRequest,
): Promise<{ ok: true; modelCount: number }> {
  const { models } = await discoverModelProvider(context, scope, input, signal, request);
  return { ok: true, modelCount: models.length };
}

/** Only the trusted, official DeepSeek origin can supply credentials for search/fetch. */
export function resolveModelProviderCredential(context: ProviderContext, id: string): string | undefined {
  if (!PROVIDER_ID.test(id)) return undefined;
  try {
    const global = readState(context, "global");
    const workspace = readState(context, "workspace");
    const effective = new Map([...global.providers, ...workspace.providers]);
    let selected = effective.get(id);
    if (id === "deepseek" && selected === undefined) {
      const matching = [...effective.values()].filter((provider) => provider.presetId === "deepseek");
      if (matching.length !== 1) return undefined;
      [selected] = matching;
    }
    if (selected === undefined || (id !== "deepseek" && selected.presetId !== "deepseek")
      || (selected.protocol !== "openai-completions" && selected.protocol !== "openai-responses")
      || new URL(selected.baseUrl).origin !== DEEPSEEK_ORIGIN) return undefined;
    if ([...workspace.providers.values()].includes(selected)) {
      const guard = workspaceModelGuard(global.models, global.providers.values());
      guard(selected);
      for (const alias of selected.aliases) guard(selected, alias);
    }
    return credentialValue(context, selected);
  } catch {
    return undefined;
  }
}

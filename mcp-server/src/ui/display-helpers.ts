import type { AvatarAsset, AvatarPackBindings, UiNode, UiTask } from "./contract.js";

/** Optional metadata accompanying a legacy display string, never a replacement for it. */
export interface UiI18nDescriptor {
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

export function uiI18n(key: string, params?: UiI18nDescriptor["params"]): UiI18nDescriptor {
  return params === undefined ? { key } : { key, params };
}

export const STANDARD_AVATAR_KEYS = [
  "gemini", "claude", "openai", "deepseek", "kimi", "qwen", "zai", "grok", "minimax", "llama", "hunyuan", "default",
] as const;

/** Ordered model-family matchers; the first hit wins so `openai` beats a stray `gpt`. */
const STANDARD_AVATAR_MATCHERS: readonly (readonly [string, RegExp])[] = [
  ["claude", /claude|anthropic/i],
  ["gemini", /gemini|google|antigravity/i],
  ["openai", /openai|gpt|chatgpt|codex|(?:^|[^a-z0-9])(?:o1|o3|o4)(?=$|[^a-z0-9])/i],
  ["deepseek", /deepseek|(?:^|[^a-z0-9])ds(?=$|[^a-z0-9])/i],
  ["kimi", /kimi|moonshot/i],
  ["qwen", /qwen|qwq|tongyi|dashscope|alibaba/i],
  ["zai", /zai|z-ai|zhipu|glm|chatglm/i],
  ["grok", /grok|xai/i],
  ["minimax", /minimax|abab|hailuo/i],
  ["llama", /llama|meta/i],
  ["hunyuan", /hunyuan|tencent|(?:^|[^a-z0-9])hy(?:[-_.]?\d+(?:\.\d+)*[a-z0-9]*)?(?=$|[^a-z0-9])/i],
];

/**
 * Maps a model name, alias or member id to one of the 10 standard avatar family
 * keys, so a community pack that only ships `claude.png` / `deepseek.png` style
 * artwork works with zero configuration.
 */
export function matchStandardAvatarKey(value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase();
  if (!text) return undefined;
  for (const [key, pattern] of STANDARD_AVATAR_MATCHERS) {
    if (pattern.test(text)) return key;
  }
  return undefined;
}

export interface ResolvedAvatar {
  key: string;
  asset: AvatarAsset;
}

/** Ordered literal matches for a model wildcard, with both ends anchored. */
function matchesAvatarPattern(model: string, pattern: string): boolean {
  if (!pattern.includes("*")) return model === pattern;
  const parts = pattern.split("*");
  const prefix = parts.shift() ?? "";
  const suffix = parts.pop() ?? "";
  const end = model.length - suffix.length;
  if (!model.startsWith(prefix) || !model.endsWith(suffix)) return false;
  let cursor = prefix.length;
  for (const part of parts) {
    const index = model.indexOf(part, cursor);
    if (index < 0) return false;
    cursor = index + part.length;
  }
  return cursor <= end;
}

export function resolveAvatar(
  member: Pick<UiNode, "id" | "kind" | "model_name" | "model_alias" | "native_role" | "avatar_key">,
  avatars: ReadonlyMap<string, AvatarAsset>,
  bindings: Readonly<Record<string, string>>,
  packBindings: AvatarPackBindings = {},
): ResolvedAvatar | undefined {
  const id = member.id.toLowerCase();
  const strippedId = id.replace(/^(ext|native):/u, "");
  const model = member.model_name?.toLowerCase();
  const alias = member.model_alias?.toLowerCase();
  const options = [
    bindings[id],
    member.kind === "native" ? bindings["native:" + strippedId] : undefined,
    member.kind === "native" && member.native_role ? bindings["native:team-" + member.native_role] : undefined,
    model ? bindings["model:" + model] : undefined,
    alias ? bindings["model:" + alias] : undefined,
    model ? bindings[model] : undefined,
    alias ? bindings[alias] : undefined,
    alias ? packBindings.aliases?.[alias] : undefined,
    model ? packBindings.aliases?.[model] : undefined,
  ];
  for (const [pattern, key] of Object.entries(packBindings.patterns ?? {})) {
    if ((model && matchesAvatarPattern(model, pattern)) || (alias && matchesAvatarPattern(alias, pattern))) options.push(key);
  }
  // Global 10+1 standard families fill the gap for packs that ship standard PNG names
  // without declaring modelBindings. Explicit user and pack bindings above still win.
  options.push(
    matchStandardAvatarKey(model),
    matchStandardAvatarKey(alias),
    matchStandardAvatarKey(strippedId),
    packBindings.roles?.[member.kind],
    packBindings.roles?.default,
    strippedId,
    alias,
    member.avatar_key.toLowerCase(),
    id,
    "default",
  );
  for (const key of options) {
    if (!key) continue;
    const asset = avatars.get(key);
    if (asset) return { key, asset };
  }
  return undefined;
}

export const TOPOLOGY_SOURCE_LABEL: Record<UiNode["kind"], string> = {
  lead: "Lead",
  native: "原生",
  external: "外部",
};

const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function stripMemberPrefix(value: string): string {
  return value.replace(/^(?:ext|native):/iu, "").trim();
}

function providerTail(value: string): string {
  const at = value.lastIndexOf("/");
  return at < 0 ? value : value.slice(at + 1) || value;
}

function shortModel(model: string): string {
  const family = model.match(/(?:^|[^a-z0-9])(deepseek|claude|kimi|qwen|gemini|gpt|codex|grok|mistral|llama|minimax|glm|zai|hunyuan|hy-?\d+(?:\.\d+)*)(?=$|[^a-z0-9])/i)?.[1];
  return family?.toLowerCase() ?? (model.split("/").at(-1) || model);
}

/**
 * Line 1 name of a topology card. The Lead keeps its own label; teammates prefer
 * their own short member name and only fall back to a model tail when the label
 * (or the id) merely repeats the provider model alias.
 */
export function topologyDisplayName(
  node: Pick<UiNode, "id" | "kind" | "label" | "model_alias" | "model_name">,
): string {
  if (node.kind === "lead") return node.label;
  const strippedLabel = stripMemberPrefix(node.label ?? "");
  const strippedId = stripMemberPrefix(node.id ?? "");
  const alias = (node.model_alias ?? "").trim();
  const model = (node.model_name ?? "").trim();
  const modelNames = new Set([alias.toLowerCase(), model.toLowerCase()].filter(Boolean));
  if (strippedLabel && !UUID_PREFIX.test(strippedLabel) && !strippedLabel.includes("/")
    && !modelNames.has(strippedLabel.toLowerCase())) {
    return strippedLabel;
  }
  if (strippedId && !UUID_PREFIX.test(strippedId) && !strippedId.includes("/")
    && !modelNames.has(strippedId.toLowerCase())) {
    return strippedId;
  }
  const fallback = (strippedLabel && !UUID_PREFIX.test(strippedLabel) ? strippedLabel : "")
    || alias || model || strippedId;
  return providerTail(fallback) || node.label;
}

/**
 * Line 2 subtitle of a topology card: the current task, else the model shorthand,
 * else a placeholder. Teammates are prefixed with their 原生 / 外部 origin.
 */
export function topologySubtitleView(
  node: Pick<UiNode, "kind" | "model_alias" | "model_name">,
  task?: Pick<UiTask, "subject">,
): { subtitle: string; subtitle_i18n?: UiI18nDescriptor } {
  const shorthand = shortModel(node.model_alias || node.model_name || "");
  const subject = task?.subject || shorthand;
  if (node.kind === "lead") return subject
    ? { subtitle: subject }
    : { subtitle: "无任务", subtitle_i18n: uiI18n("backend.topology.noTask") };
  const subtitle = `${TOPOLOGY_SOURCE_LABEL[node.kind]} · ${subject || "无任务"}`;
  const subtitle_i18n = node.kind === "native"
    ? subject ? uiI18n("backend.topology.native", { subject }) : uiI18n("backend.topology.nativeNoTask")
    : subject ? uiI18n("backend.topology.external", { subject }) : uiI18n("backend.topology.externalNoTask");
  return { subtitle, subtitle_i18n };
}

export function topologySubtitle(
  node: Pick<UiNode, "kind" | "model_alias" | "model_name">,
  task?: Pick<UiTask, "subject">,
): string {
  return topologySubtitleView(node, task).subtitle;
}

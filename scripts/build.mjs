import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transform } from "esbuild";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const resolveRoot = (...parts) => resolve(root, ...parts);
const uiDir = resolveRoot("mcp-server/ui");
const avatarPacks = {
  "chibi-doll": [
    "pack.json", "claude.png", "gemini.png", "openai.png", "grok.png", "llama.png",
    "zai.png", "qwen.png", "minimax.png", "deepseek.png", "kimi.png",
  ],
  "community-vendor-logos": [
    "pack.json", "NOTICE.txt", "claude.png", "gemini.png", "openai.png", "grok.png", "llama.png",
    "zai.png", "qwen.png", "minimax.png", "deepseek.png", "kimi.png",
  ],
};
const entrypoints = [
  ["mcp-server/src/index.ts", "dist/mcp-server/index.js"],
  ["mcp-server/src/hooks/check-write-scope.ts", "dist/hooks/check-write-scope.js"],
  ["mcp-server/src/hooks/track-activity.ts", "dist/hooks/track-activity.js"],
  // The Sidecar Web UI (sidecars/team-wake/web-ui.mjs) requires this bundle at runtime.
  ["mcp-server/src/sidecar-web-bridge.ts", "dist/sidecar/web-bridge.cjs"],
];
const styles = [
  "styles.css", "transcript.css", "model-settings.css", "web-settings.css", "avatar-settings.css",
  "liquid-glass.css", "diff-view.css", "task-reading.css", "member-reading.css",
];

const zodEnglishOnly = {
  name: "zod-english-only",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]node_modules[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/, namespace: "file" }, ({ path }) => ({
      contents: 'export { default as en } from "./en.js";',
      loader: "js",
      resolveDir: dirname(path),
    }));
  },
};

function readLocaleTable(name, source) {
  const file = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.filter(ts.isVariableStatement)
    .flatMap((node) => node.declarationList.declarations)
    .find((node) => ts.isIdentifier(node.name) && node.name.text === name);
  let table = declaration?.initializer;
  if (table && ts.isAsExpression(table)) table = table.expression;
  if (!table || !ts.isObjectLiteralExpression(table)) throw new Error(`Expected a literal ${name} table`);
  const entries = new Map();
  for (const property of table.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) ||
        !ts.isStringLiteral(property.initializer) || property.name.text === "__proto__" || entries.has(property.name.text)) {
      throw new Error(`Expected unique string-literal entries in ${name}: ${property.getText(file)}`);
    }
    entries.set(property.name.text, property.initializer.text);
  }
  return { initializer: declaration.initializer, keys: Object.keys(Object.fromEntries(entries)), entries, file };
}

export function compactEnglishSource(zhSource, enSource) {
  const zh = readLocaleTable("ZH_CN", zhSource);
  const en = readLocaleTable("EN", enSource);
  const missing = zh.keys.filter((key) => !en.entries.has(key));
  const extra = en.keys.filter((key) => !zh.entries.has(key));
  if (missing.length || extra.length) {
    throw new Error(`EN and ZH_CN key sets differ (missing EN: ${missing.join(", ")}; extra EN: ${extra.join(", ")})`);
  }
  const values = JSON.stringify(zh.keys.map((key) => en.entries.get(key)));
  // Replace only the EN initializer; preserve the types and compact exports verbatim.
  return `import { ZH_CN as packedZhCn } from "./zh-CN.js";\nconst packedEnglish = ${values};\n` +
    enSource.slice(0, en.initializer.getStart(en.file)) +
    "Object.fromEntries(Object.keys(packedZhCn).map((key, index) => [key, packedEnglish[index]]))" +
    enSource.slice(en.initializer.end);
}

const englishLocalePath = resolve(uiDir, "i18n/locales/en.ts");
const compactEnglish = {
  name: "compact-ui-english",
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]i18n[\\/]locales[\\/]en\.ts$/, namespace: "file" }, async ({ path }) => {
      if (resolve(path) !== englishLocalePath) return;
      const zhPath = resolve(dirname(path), "zh-CN.ts");
      const [zh, en] = await Promise.all([readFile(zhPath, "utf8"), readFile(path, "utf8")]);
      return { contents: compactEnglishSource(zh, en), loader: "ts", resolveDir: dirname(path), watchFiles: [zhPath, path] };
    });
  },
};

export function browserBuildOptions({ optimize = true, metafile = false } = {}) {
  return {
    absWorkingDir: root, bundle: true, platform: "browser", target: "es2022", format: "iife",
    write: false, minify: true, metafile, charset: optimize ? "utf8" : "ascii",
    plugins: optimize ? [zodEnglishOnly, compactEnglish] : [],
  };
}

export function compactPiAiCatalogJson(rawJsonText) {
  const groups = JSON.parse(rawJsonText);
  // Match pi-ai's flattenChatModelCatalog before filtering/truncating: last value
  // wins for duplicates, with Object.values ordering (including integer keys).
  const chat = Object.fromEntries(Object.values(groups)
    .flatMap((models) => Object.values(models))
    .filter((model) => model && typeof model === "object" && model.type === "chat" && typeof model.id === "string")
    .map((model) => [model.id, model]));
  // Keep in sync with piModels() in mcp-server/src/external/provider-presets.ts.
  const models = Object.values(chat)
    .filter(({ id }) => id.length > 0 && id.length <= 200 && !/[\u0000-\u001F\u007F]/u.test(id))
    .slice(0, 64)
    .map(({ id, name, contextWindow, maxTokens, reasoning }) => [id, {
      type: "chat", id, name, contextWindow, maxTokens, reasoning,
    }]);
  return JSON.stringify({ chat: Object.fromEntries(models) });
}

const slimPiAiCatalogs = {
  name: "slim-pi-ai-catalogs",
  setup({ onLoad }) {
    onLoad({
      filter: /[\\/]node_modules[\\/]@earendil-works[\\/]pi-ai[\\/]dist[\\/]providers[\\/]data[\\/][^\\/]+\.json$/,
      namespace: "file",
    }, async ({ path }) => ({
      contents: compactPiAiCatalogJson(await readFile(path, "utf8")),
      loader: "json",
    }));
  },
};

const nativeWebStreams = {
  name: "native-web-streams",
  setup({ onResolve }) {
    // For Node 22, the ponyfill require (including fetch-blob's CJS fallback)
    // can directly load the built-in module without bundling a shim.
    onResolve({ filter: /^web-streams-polyfill(?:\/.*)?$/ }, () => ({ path: "node:stream/web", external: true }));
  },
};

export function nodeBuildOptions({ optimize = true, metafile = false } = {}) {
  return {
    absWorkingDir: root, bundle: true, platform: "node", target: "node22", format: "cjs",
    write: false, metafile, plugins: optimize === true ? [zodEnglishOnly, slimPiAiCatalogs, nativeWebStreams] : [],
  };
}

export async function buildNodeBundles(options) {
  return Promise.all(entrypoints.map(([input, outfile]) => build({
    ...nodeBuildOptions(options), entryPoints: [input], outfile,
  })));
}

export function transformUiCss(source, { optimize = true } = {}) {
  return transform(source, { loader: "css", target: "es2022", minify: true, charset: optimize ? "utf8" : "ascii" });
}

function inlineSlot(html, marker, text) {
  if (html.split(marker).length !== 2) throw new Error(`Expected exactly one HTML slot: ${marker}`);
  return html.replace(marker, () => text);
}

export function escapeRawText(text, tag) {
  // esbuild's inline-script/inline-style printers already escape strings, templates and CSS URLs.
  // Do not replace substrings globally: that can change regex .source or break `< /regex/`.
  const endTag = tag === "script" ? /<\/script(?=[\t\n\f\r />]|$)/i : /<\/style(?=[\t\n\f\r />]|$)/i;
  if (tag === "script" && endTag.test(text)) {
    const file = ts.createSourceFile("inline.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const edits = [];
    function visit(node) {
      if (ts.isRegularExpressionLiteral(node) && endTag.test(node.text)) {
        const slash = node.text.lastIndexOf("/");
        const pattern = JSON.stringify(node.text.slice(1, slash)).replaceAll("<", "\\x3c");
        const flags = JSON.stringify(node.text.slice(slash + 1));
        // Use the realm's RegExp without depending on an unshadowed global `RegExp` identifier.
        edits.push([node.getStart(file), node.end, `(/(?:)/.constructor(${pattern},${flags}))`]);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    for (const [start, end, replacement] of edits.reverse()) text = text.slice(0, start) + replacement + text.slice(end);
  }
  // Fail closed on raw tokens the printers did not escape, rather than changing their meaning.
  if (endTag.test(text)) throw new Error(`Unsafe raw </${tag} sequence remains in the inline bundle`);
  // `<!--` followed by `<script` can put the HTML tokenizer in its double-escaped state.
  // Ending with `-->` in a JS line comment takes it back to normal before our real closing tag.
  return tag === "script" && text.includes("<!--") && /<script(?=[\t\n\f\r />])/i.test(text)
    ? `${text}\n// -->\n`
    : text;
}

export async function buildUi(options) {
  const [template, browser, ...cssSources] = await Promise.all([
    readFile(resolve(uiDir, "task-board.html"), "utf8"),
    build({ ...browserBuildOptions(options), entryPoints: ["mcp-server/ui/main.ts"] }),
    ...styles.map((name) => readFile(resolve(uiDir, name), "utf8")),
  ]);
  if (browser.outputFiles.length !== 1 || !browser.outputFiles[0]) {
    throw new Error("The MCP App script must compile to a single browser script; use the CSS slot for styles.");
  }
  const css = await transformUiCss(cssSources.join("\n"), options);
  const html = inlineSlot(
    inlineSlot(template, "<!-- INLINE_STYLES -->", `<style>${escapeRawText(css.code, "style")}</style>`),
    "<!-- INLINE_SCRIPT -->", `<script>${escapeRawText(browser.outputFiles[0].text, "script")}</script>`,
  );
  if (Buffer.byteLength(html) > 10 * 1024 * 1024) throw new Error("MCP App HTML exceeds the host 10 MiB limit");
  if (/fonts[.]googleapis[.]com|@font-face|data:font/iu.test(html)) throw new Error("The offline UI must use local system fonts only");
  return { browser, css, html };
}

async function main() {
  const [{ html }, nodeBundles, avatarFiles] = await Promise.all([
    buildUi(),
    buildNodeBundles(),
    Promise.all(Object.entries(avatarPacks).flatMap(([id, names]) => names.map(async (name) => [
      resolveRoot("dist/assets/avatar-packs", id, name),
      await readFile(resolveRoot("mcp-server/src/assets/avatar-packs", id, name)),
    ]))),
  ]);
  // Only publish outputs once all entrypoints, avatar assets and UI slots are ready.
  const outputs = [
    ...nodeBundles.flatMap((result) => result.outputFiles.map(({ path, contents }) => [path, contents])),
    [resolveRoot("dist/ui/task-board.html"), html],
    ...avatarFiles,
  ];
  for (const [path, body] of outputs) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    process.stdout.write(`Built ${path}\n`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}

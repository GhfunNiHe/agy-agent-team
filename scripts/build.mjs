import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";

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

const [template, sourceCss, transcriptCss, modelSettingsCss, webSettingsCss, avatarSettingsCss, liquidGlassCss, readingCss, avatarFiles, browser, ...nodeBundles] = await Promise.all([
  readFile(resolve(uiDir, "task-board.html"), "utf8"),
  readFile(resolve(uiDir, "styles.css"), "utf8"),
  readFile(resolve(uiDir, "transcript.css"), "utf8"),
  readFile(resolve(uiDir, "model-settings.css"), "utf8"),
  readFile(resolve(uiDir, "web-settings.css"), "utf8"),
  readFile(resolve(uiDir, "avatar-settings.css"), "utf8"),
  readFile(resolve(uiDir, "liquid-glass.css"), "utf8"),
  Promise.all(["diff-view.css", "task-reading.css", "member-reading.css"].map(name => readFile(resolve(uiDir, name), "utf8"))),
  Promise.all(Object.entries(avatarPacks).flatMap(([id, names]) => names.map(async (name) => [
    resolveRoot("dist/assets/avatar-packs", id, name),
    await readFile(resolveRoot("mcp-server/src/assets/avatar-packs", id, name)),
  ]))),
  build({ absWorkingDir: root, entryPoints: ["mcp-server/ui/main.ts"],
    bundle: true, platform: "browser", target: "es2022", format: "iife", write: false, minify: true }),
  ...entrypoints.map(([input, outfile]) => build({ absWorkingDir: root,
    entryPoints: [input], outfile, bundle: true, platform: "node", target: "node22", format: "cjs", write: false })),
]);

if (browser.outputFiles.length !== 1 || !browser.outputFiles[0]) {
  throw new Error("The MCP App script must compile to a single browser script; use the CSS slot for styles.");
}
const css = await transform(`${sourceCss}
${transcriptCss}
${modelSettingsCss}
${webSettingsCss}
${avatarSettingsCss}
${liquidGlassCss}
${readingCss.join("\n")}`, { loader: "css", target: "es2022", minify: true });

function inlineSlot(html, marker, text) {
  if (html.split(marker).length !== 2) throw new Error(`Expected exactly one HTML slot: ${marker}`);
  return html.replace(marker, () => text);
}

function escapeRawText(text, tag) {
  return text.replace(new RegExp(`</${tag}`, "gi"), (match) => `<\\/${match.slice(2)}`);
}

const html = inlineSlot(
  inlineSlot(template, "<!-- INLINE_STYLES -->", `<style>${escapeRawText(css.code, "style")}</style>`),
  "<!-- INLINE_SCRIPT -->", `<script>${escapeRawText(browser.outputFiles[0].text, "script")}</script>`,
);
if (Buffer.byteLength(html) > 10 * 1024 * 1024) throw new Error("MCP App HTML exceeds the host 10 MiB limit");
if (/fonts[.]googleapis[.]com|@font-face|data:font/iu.test(html)) throw new Error("The offline UI must use local system fonts only");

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

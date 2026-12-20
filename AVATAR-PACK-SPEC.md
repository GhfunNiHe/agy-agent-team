# Antigravity Agent Team Community Avatar Pack Specification (Avatar Pack Spec v2)

<p><strong>English</strong> &nbsp;·&nbsp; <a href="i18n/zh-CN/AVATAR-PACK-SPEC.md">简体中文</a> &nbsp;·&nbsp; <a href="README.md">Back to home</a></p>

This document defines the packaging format, canvas alignment guidelines, standard model-family keys, hard security limits, and a trademark disclaimer template for Antigravity Agent Team (v0.4.0+) avatar packs. Import a compliant ZIP locally from the task board under **Settings → Appearance & Avatars**. The pack automatically matches common models without any configuration.

---

## 1. ZIP Naming & Pack ID Rules

- **Recommended release filename**: `<author>-<slug>-v<version>.zip`
  - Examples: `alice-pixel-cats-v1.0.0.zip`, `studio-cyber-chibi-v2.1.0.zip`
- **Pack ID (`id` in `pack.json`)**:
  - Must match `^[a-z0-9][a-z0-9_-]{0,63}$` (lowercase letters, digits, `-`, and `_` only; maximum 64 characters).
  - Must not use Windows reserved device names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`).
  - **Built-in reserved IDs (community packs must not use or override them)**: `chibi-doll` (default), `community-vendor-logos` (1.0.0, bundled with the original pack's `NOTICE`), `builtin`, `style1-bust`, `style2-chibi-doll`.

---

## 2. Flat Directory Structure

A ZIP archive must use one of these two flat layouts. Nested subdirectories, symlinks, absolute paths, and `..` path traversal are not allowed.

```text
# Layout A: Files directly at the ZIP root (recommended)
alice-pixel-cats-v1.0.0.zip
├── pack.json
├── gemini.png
├── claude.png
├── openai.png
├── deepseek.png
├── kimi.png
├── qwen.png
├── zai.png
├── grok.png
├── minimax.png
├── llama.png
└── default.png

# Layout B: All files inside a single top-level directory
alice-pixel-cats-v1.0.0.zip
└── alice-pixel-cats/
    ├── pack.json
    └── *.png
```

- Every referenced image filename must be a plain basename matching `^[a-z0-9_-][a-z0-9._-]{0,123}\.png$` (PNG only).
- `pack.json` must be valid UTF-8 JSON, and `schemaVersion` must be `2`.

---

## 3. Canvas Dimensions, Foot-Baseline Alignment & Size Limits

### 3.1 Canvas & Alignment Guidelines (`256×256` Recommended)

- **Recommended single-frame PNG**: `256×256 px`, with a transparent background (RGBA). Consider optimizing the PNG with `pngquant` or `oxipng`.
- **Foot-baseline alignment**:
  - Sprite mode on the topology graph and task board (`displayMode: "sprite"`) uses `object-fit: contain; object-position: bottom center`.
  - **Keep the character's feet or base near the bottom of the canvas (`<= 4%` padding) and centered horizontally.** Leave room at the top as needed for headwear or stray locks of hair. This keeps characters in the same row on a common baseline without floating or having their heads covered by Bézier connector lines.
- **Recommended rendering modes**:
  - Hand-drawn or chibi sprites: `displayMode: "sprite"` + `rendering: "smooth"`
  - Pixel-art characters or square avatars: `displayMode: "portrait"` (or `"sprite"`) + `rendering: "pixelated"`

### 3.2 Hard Validation Limits (Enforced by the Importer)

| Validation Item | Hard Limit | Notes |
| --- | --- | --- |
| ZIP archive size / uncompressed total | Archive `<= 8 MiB`, uncompressed total `<= 4 MiB` | At most `128` entries (including directories); standard Store / Deflate ZIP only |
| Single base PNG size | `128 KiB` | `AVATAR_PACK_LIMITS.pngBytes` applies to every PNG in the ZIP |
| Single base PNG dimensions | `<= 512×512 px` | `256×256 px` recommended |
| Spritesheet frame height | `<= 256 px` | Horizontal strip of equal-width frames, `width === height * frames` |
| Spritesheet frame count / frame rate | `2–16` frames / `1–30` fps | Each of the 9 activity states can have its own animation |
| Optional preview image (`portraitSrc`) | ZIP import uses the same `128 KiB` / `512×512 px` limits | With local pixelation enabled on the legacy single-image upload endpoint, the retained original is limited to `320 KiB` / `2048×2048 px` |
| Avatar entries per pack | `<= 64` | Each `avatars` key must match `^[a-z0-9][a-z0-9:_-]{0,63}$` |

---

## 4. 10+1 Standard Avatar Keys (Zero-Config Global Fallback)

Antigravity Agent Team v0.4.0 includes built-in global matching rules for 10+1 standard model families (`STANDARD_AVATAR_KEYS`). When your pack's `avatars` entries use the standard keys below, **they match the corresponding models automatically, even without `modelBindings`**:

| Standard Key | Default Model Family / Alias Keywords | Recommended Role |
| --- | --- | --- |
| `gemini` | `gemini`, `google`, `antigravity` | Google Gemini / native Antigravity teammate |
| `claude` | `claude`, `anthropic` | Anthropic Claude |
| `openai` | `openai`, `gpt`, `chatgpt`, `codex`, `o1`, `o3`, `o4` | OpenAI GPT / Codex / o-series |
| `deepseek` | `deepseek`, `ds` | DeepSeek |
| `kimi` | `kimi`, `moonshot` | Moonshot Kimi |
| `qwen` | `qwen`, `qwq`, `tongyi`, `dashscope`, `alibaba` | Alibaba Qwen (Tongyi Qianwen) |
| `zai` | `zai`, `z-ai`, `zhipu`, `glm`, `chatglm` | Zhipu GLM / Z.ai |
| `grok` | `grok`, `xai` | xAI Grok |
| `minimax` | `minimax`, `abab`, `hailuo` | MiniMax |
| `llama` | `llama`, `meta` | Meta Llama |
| `default` | Global fallback when none of the families above match | Generic fallback avatar |

> Matching priority: **manual user bindings** (project before global) → **pack `modelBindings.aliases` / `patterns`** → **10+1 global standard keys** → **pack `modelBindings.roles`** → **`default`**.

---

## 5. Minimal `pack.json` (Schema v2) Example

```json
{
  "schemaVersion": 2,
  "id": "alice-pixel-cats",
  "name": "Pixel Cat Squad",
  "author": "alice",
  "defaultSize": 64,
  "displayMode": "sprite",
  "rendering": "smooth",
  "avatars": {
    "gemini": { "label": "Gemini Cat", "accent": "#6E8BFF", "mode": "single", "src": "gemini.png" },
    "claude": { "label": "Claude Cat", "accent": "#D97757", "mode": "single", "src": "claude.png" },
    "openai": { "label": "OpenAI Cat", "accent": "#10A37F", "mode": "single", "src": "openai.png" },
    "deepseek": { "label": "DeepSeek Cat", "accent": "#4D6BFE", "mode": "single", "src": "deepseek.png" },
    "default": { "label": "Default Cat", "accent": "#64748B", "mode": "single", "src": "default.png" }
  },
  "modelBindings": {
    "roles": {
      "lead": "gemini",
      "native": "gemini",
      "default": "default"
    }
  }
}
```

To animate any of the 9 activity states (`idle` / `thinking` / `reading` / `coding` / `running_cmd` / `messaging` / `blocked` / `completed` / `error`), set the entry to `"mode": "spritesheet"` and add a `sprites` map (for example, `"coding": { "src": "deepseek-coding.png", "frames": 4, "fps": 8 }`). States without an animation fall back to the static `src`.

---

## 6. Trademark & Intellectual Property Disclaimer Template

When releasing a community avatar pack publicly, include a disclaimer like this in your repository README or in the pack's documentation:

```markdown
### Copyright & Trademark Disclaimer

- This avatar pack (`<pack-id>`) consists of original artwork by community author `<author>`. It is distributed under `<license, e.g., CC BY-NC 4.0 / MIT>` and intended solely for local visual customization in Antigravity Agent Team.
- Names mentioned in this pack—including Gemini, Claude, OpenAI / GPT, DeepSeek, Kimi, Qwen, GLM / Z.ai, Grok, MiniMax, and Llama—belong to their respective trademark owners. They are used solely to identify models for matching purposes and do not imply official endorsement, partnership, or authorization.
- This pack contains no third-party copyrighted official logo vectors or commercial character assets. If a rights holder believes the pack contains infringing material, please contact the author for prompt removal.
```

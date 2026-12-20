# Antigravity Agent Team 社区皮肤包规范（Avatar Pack Spec v2）

<p><a href="../../AVATAR-PACK-SPEC.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="README.md">返回首页</a></p>

本文档定义 Antigravity Agent Team（v0.4.0+）头像与皮肤包（Avatar Pack）的打包格式、画布对齐准则、标准模型家族 Key 约定、硬性安全上限及商标免责声明模板。符合本规范的 ZIP 包可在任务看板 **「设置 → 外观与头像」** 中本地导入，无需编写任何配置即可零配置自动匹配主流模型。

---

## 1. ZIP 命名与包 ID 规范

- **推荐发布文件名**：`<author>-<slug>-v<version>.zip`
  - 示例：`alice-pixel-cats-v1.0.0.zip`、`studio-cyber-chibi-v2.1.0.zip`
- **包 ID（`pack.json` 中的 `id`）**：
  - 必须匹配正则 `^[a-z0-9][a-z0-9_-]{0,63}$`（仅小写字母、数字、`-`、`_`，最长 64 字符）。
  - 不得使用 Windows 保留设备名（`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`）。
  - **内置保留 ID（禁止社区包占用或覆盖）**：`chibi-doll`（默认）、`community-vendor-logos`（1.0.0，附带原包 NOTICE 声明）、`builtin`、`style1-bust`、`style2-chibi-doll`。

---

## 2. 扁平目录结构

ZIP 压缩包只允许以下两种扁平布局之一（严禁嵌套多层子目录、符号链接、绝对路径或 `..` 路径穿越）：

```text
# 布局 A：文件直接在 ZIP 根目录（推荐）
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

# 布局 B：全部文件位于单个顶层目录下
alice-pixel-cats-v1.0.0.zip
└── alice-pixel-cats/
    ├── pack.json
    └── *.png
```

- 每个被引用的图片文件名必须是纯文件名（basename），匹配 `^[a-z0-9_-][a-z0-9._-]{0,123}\.png$`（仅支持 PNG）。
- `pack.json` 必须是合法 UTF-8 JSON，且 `schemaVersion` 必须为 `2`。

---

## 3. 画布尺寸、脚底对齐与体积红线

### 3.1 画布与对齐准则（推荐 `256×256`）

- **单帧透明 PNG 推荐规格**：`256×256 px`，透明背景（RGBA），PNG 压缩（建议经 `pngquant` / `oxipng` 优化）。
- **脚底基线对齐（Foot-Baseline Alignment）**：
  - 拓扑图与任务板立绘模式（`displayMode: "sprite"`）使用 `object-fit: contain; object-position: bottom center` 渲染。
  - 绘制角色时，请将角色**双脚/底部贴近画布最下沿（留白 `<= 4%`）并水平居中**，顶部可按角色头饰/呆毛自由留白，确保同一排不同模型角色站立在同一地平线上，不会上下飘浮或头顶被贝塞尔连线遮挡。
- **渲染模式建议**：
  - 手绘 / Q 版立绘：`displayMode: "sprite"` + `rendering: "smooth"`
  - 像素风角色 / 方形头像：`displayMode: "portrait"`（或 `"sprite"`）+ `rendering: "pixelated"`

### 3.2 硬性校验红线（导入器强制拒绝超限文件）

| 校验项 | 硬性上限 | 说明 |
| :--- | :--- | :--- |
| ZIP 文件体积 / 解压总量 | 文件 `<= 8 MiB`，解压总计 `<= 4 MiB` | 最多 `128` 个条目（含目录），仅支持 Store / Deflate 普通 ZIP |
| 单张基础 PNG 体积 | `128 KiB` | 对应 `AVATAR_PACK_LIMITS.pngBytes`（ZIP 中所有 PNG 均受此上限约束） |
| 单张基础 PNG 尺寸 | `<= 512×512 px` | 推荐 `256×256 px` |
| 精灵动画条（Spritesheet）单帧高度 | `<= 256 px` | 横向等宽拼接，`width === height * frames` |
| 精灵动画帧数 / 帧率 | `2–16` 帧 / `1–30` fps | 支持按 9 种状态分别提供动图 |
| 可选预览图（`portraitSrc`） | ZIP 导入复用 `128 KiB` / `512×512 px` | 旧版单张上传接口启用本地像素化时，系统自动保留的原图上限为 `320 KiB` / `2048×2048 px` |
| 单包头像条目数 | `<= 64` | 每个 `avatars` key 匹配 `^[a-z0-9][a-z0-9:_-]{0,63}$` |

---

## 4. 10+1 标准头像 Key（零配置全局兜底）

Antigravity Agent Team v0.4.0 内置了 10+1 标准模型家族的全局匹配规则（`STANDARD_AVATAR_KEYS`）。只要皮肤包中的 `avatars` 使用以下标准 Key 命名，**即使不写 `modelBindings` 也能自动匹配对应模型**：

| 标准 Key | 默认自动匹配的模型家族 / 别名关键词 | 推荐角色定位 |
| :--- | :--- | :--- |
| `gemini` | `gemini`, `google`, `antigravity` | Google Gemini / Antigravity 原生队友 |
| `claude` | `claude`, `anthropic` | Anthropic Claude |
| `openai` | `openai`, `gpt`, `chatgpt`, `codex`, `o1`, `o3`, `o4` | OpenAI GPT / Codex / o 系列 |
| `deepseek` | `deepseek`, `ds` | DeepSeek |
| `kimi` | `kimi`, `moonshot` | Moonshot Kimi |
| `qwen` | `qwen`, `qwq`, `tongyi`, `dashscope`, `alibaba` | 通义千问 Qwen |
| `zai` | `zai`, `z-ai`, `zhipu`, `glm`, `chatglm` | 智谱 GLM / Z.ai |
| `grok` | `grok`, `xai` | xAI Grok |
| `minimax` | `minimax`, `abab`, `hailuo` | MiniMax |
| `llama` | `llama`, `meta` | Meta Llama |
| `default` | 其余未命中以上家族时的全局兜底角色 | 通用兜底头像 |

> 匹配优先级：**用户手动绑定**（项目 > 全局） > **皮肤包 `modelBindings.aliases` / `patterns`** > **10+1 全局标准 Key 匹配** > **皮肤包 `modelBindings.roles`** > **`default`**。

---

## 5. `pack.json`（Schema v2）最小示例

```json
{
  "schemaVersion": 2,
  "id": "alice-pixel-cats",
  "name": "像素猫咪小队",
  "author": "alice",
  "defaultSize": 64,
  "displayMode": "sprite",
  "rendering": "smooth",
  "avatars": {
    "gemini": { "label": "Gemini 猫", "accent": "#6E8BFF", "mode": "single", "src": "gemini.png" },
    "claude": { "label": "Claude 猫", "accent": "#D97757", "mode": "single", "src": "claude.png" },
    "openai": { "label": "OpenAI 猫", "accent": "#10A37F", "mode": "single", "src": "openai.png" },
    "deepseek": { "label": "DeepSeek 猫", "accent": "#4D6BFE", "mode": "single", "src": "deepseek.png" },
    "default": { "label": "通用猫", "accent": "#64748B", "mode": "single", "src": "default.png" }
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

如需为 9 种活动态（`idle` / `thinking` / `reading` / `coding` / `running_cmd` / `messaging` / `blocked` / `completed` / `error`）提供帧动画，可将对应条目设为 `"mode": "spritesheet"` 并附加 `sprites` 映射（例如 `"coding": { "src": "deepseek-coding.png", "frames": 4, "fps": 8 }`）；未提供的状态会自动回退到静态 `src`。

---

## 6. 商标与知识产权免责声明模板

公开发布社区皮肤包时，建议在仓库 README 或随包说明中附上以下声明：

```markdown
### 版权与商标免责声明（Disclaimer）

- 本皮肤包（`<pack-id>`）由社区作者 `<author>` 原创绘制，遵循 `<license，如 CC BY-NC 4.0 / MIT>` 协议分发，仅用于 Antigravity Agent Team 本地个性化显示。
- 皮肤包中提及的 Gemini、Claude、OpenAI / GPT、DeepSeek、Kimi、Qwen、GLM / Z.ai、Grok、MiniMax、Llama 等名称均归各自商标权利人所有，仅用于指示模型名称匹配用途，不代表任何官方背书、合作或授权关系。
- 本皮肤包不包含任何第三方受版权保护的官方 Logo 矢量或商业角色素材；如权利人认为本包存在侵权内容，请联系作者及时移除。
```

# Agent Team v1.0.0 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

1.0.0 的发布日期、正式状态与最终附件以 [GitHub Releases 的 v1.0.0 条目](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.0) 为准。本说明保存在源码仓库中，不随发行包分发。

## 本版本范围

1.0.0 以发行、兼容修正与文档更新为主，不新增协作业务功能。

### 四件发行资产

1.0.0 的发行附件固定为四件：

| 附件 | 用途 |
| --- | --- |
| `agent-team-v1.0.0.zip` | 预构建插件 ZIP，手动安装首选 |
| `agent-team-v1.0.0.zip.sha256` | ZIP 的 SHA-256 校验文件 |
| `agent-team.tar.gz` | 与 ZIP 同一载荷的通用归档，供要求 `.tar.gz` 附件的市场渠道使用 |
| `agent-team.tar.gz.sha256` | tar.gz 的 SHA-256 校验文件 |

- 两个归档解包后的文件集合与逐文件字节一致；`agent-team.tar.gz` 不是 GitHub 自动生成的 `Source code (tar.gz)`。
- 两个归档分别独立解包、校验内容并各自执行一次独立 MCP 握手；全部通过后才写入四件，任一校验或握手失败均不产出，也不覆盖已有同名输出。
- 每个 `.sha256` 只对应同名归档：一行 SHA-256 十六进制值、两个空格与归档文件名；值以 Release 附件的 `.sha256` 文件为准，不要混用两个归档的校验文件。

### 安装与校验

手动安装首选 ZIP。从 [GitHub Releases 的 v1.0.0 条目](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.0) 的 **Assets** 下载 `agent-team-v1.0.0.zip`（不要选自动生成的 `Source code (zip)` / `Source code (tar.gz)`），用 `Get-FileHash agent-team-v1.0.0.zip -Algorithm SHA256` 或 `sha256sum -c agent-team-v1.0.0.zip.sha256` 核对 `agent-team-v1.0.0.zip.sha256`。解压后确认目录直接包含 `plugin.json`、`mcp_config.json` 与 `dist/`（多一层目录就进入里层），再运行：

```powershell
agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

安装后重启 MCP 并新开对话。`agent-team.tar.gz` 用 `tar -xzf agent-team.tar.gz` 解压后按相同步骤安装，校验文件为 `agent-team.tar.gz.sha256`。完整前置条件、源码安装与排障见[中文首页](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.md#安装)和[英文首页](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.en.md#installation)；贡献与发布流程见[贡献指南](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CONTRIBUTING.md)。

### 预构建包内容与边界

- 预构建 ZIP 与 tar.gz 包含完整 `dist/`、插件清单、MCP 配置、技能、Hooks、Sidecar、内置头像与头像包、三张离线示例截图、外部模型示例配置、双语首页与更新日志、许可声明等；不含 `mcp-server/src`、测试、`node_modules`、构建或测试依赖、`CONTRIBUTING.md` 与本说明。
- 包内 `package.json` 是投影后的最小运行时元数据，只保留 `name`、`version`、`type`、`license`、`engines`、`private`、`description`；不含 `scripts`、`dependencies`、`devDependencies`、`optionalDependencies` 等声明。打包不改写源码清单，其余文件字节一致。
- **可选 `sharp` 不在预构建包中。** 插件运行、任务板、内置头像与静态头像包不依赖它；缺少 `sharp` 时，仅头像上传的可选 PNG 像素化（`pixelate`）与源码的 `scripts/pixelize-avatars.mjs` 不可用，普通 PNG 上传和既有头像不受影响。`typescript`、`esbuild`、`vitest` 等构建与测试依赖只在源码 checkout 中通过 `npm ci` 安装，可选 `sharp` 也在源码安装时按需提供。预构建归档不是源码 checkout，不要在其中执行 `npm ci`、`npm run build` 或 `npm test`。

### 相对 v0.7.5 的变更

- 重写[中文首页](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.md)与[英文首页](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.en.md)，加入三张 Skyglass 离线示例截图（深色合屏、两轮复核、浅色窄屏，均为模拟数据），并新增双语更新日志。原有[协作示例](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.md#一次协作示例)与隐私说明保留。
- 新增版本一致性检查、四件资产打包与校验、[贡献指南](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CONTRIBUTING.md)、面向 Windows 与 Ubuntu 的只读 CI，以及 Release 草稿工作流：只有通过验证的新标签才能创建绑定四件资产的草稿，手动演练只读，正式发布需单独授权。
- 修正 Aux Pane 声明：入口移至 Sidecar 的 `ui_config.views`，官方 CLI 1.5.32 会忽略旧顶层 `entrypoint`。
- 修复 390px 窄视口下活动栏底部实时动态按钮右端被裁切的问题。
- 唤醒 Sidecar 的配置读取、写入与手动复制示例均只使用当前插件清单身份对应的 `sidecars` 键（正式安装 `agent-team/team-wake`，实验安装 `rein1t--agent-team/team-wake`），不向另一个名字回退，也不要混用两套键。
- 修正头像 ZIP 导入对 raw Deflate 流后完整尾随字节的拒绝，使不同解压实现保持一致；仅在当前测试范围内验证，不代表所有环境均已验证。
- 兼容实验安装名 `rein1t--agent-team`：Hook 按自身 `plugin.json` 精确绑定作用域名 `rein1t--agent-team_task-board`（`agent-team` 安装仍用短名 `agent-team_task-board`），兼容 eager 与 lazy 调用，覆盖计划批准/拒绝、任务完成与成员外部消息识别。这只是安装名兼容，不代表任何市场上架或收录。已知限制：
  - 命名与校验：AGY Market 是社区目录，并非 Google 官方市场，其命名规则用双连字符连接命名空间与插件名；Google 官方严格 kebab-case 要求不允许双连字符。官方 CLI 1.5.32 对短名 `agent-team` 校验零警告；实验名默认安装成功，但 `--strict` 就双连字符和工具名前缀长度给出两条告警并非零退出。
  - 工具名与前缀：本版将四个仅供应用调用的头像包导入工具由 `team_ui_avatar_pack_import_*` 改为 `team_ui_avatar_import_*`，实验名下最长完整名 62/64，已不超单名上限；但由安装名与服务键组成的 34 字符前缀 `mcp_rein1t--agent-team_task-board_` 仍触发通用长度预算告警，真实桌面能否加载该作用域也未验证。
  - 使用与升级：优先使用规范短名 `agent-team`，不要自行修改插件名来规避这些限制；从旧版升级请整包同步更新并重载界面，勿混用新旧文件。

完整变更见[中文更新日志](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CHANGELOG.md)。

### 验证范围

发布前验证覆盖版本一致性、包白名单、两个归档各自的解包内容与两次独立 MCP 握手，发布工作流另有离线测试。自动化握手不能替代真实 Antigravity 宿主安装、真实模型调用或市场审核。CI、Release 在 GitHub 上的实际状态以及任何市场收录，以 GitHub 和相应目录的正式记录为准。

---

<a id="english"></a>

# Agent Team v1.0.0 release notes

<p><a href="#agent-team-v100-发行说明">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

For the release date, status, and final assets of 1.0.0, see the [v1.0.0 entry on GitHub Releases](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.0). These notes live in the source repository and are not distributed in the release archives.

## Scope of this release

1.0.0 focuses on distribution, compatibility fixes, and documentation. It adds no new collaboration features.

### The four release assets

The 1.0.0 release has four fixed assets:

| Asset | Purpose |
| --- | --- |
| `agent-team-v1.0.0.zip` | Prebuilt plugin ZIP, preferred for manual installation |
| `agent-team-v1.0.0.zip.sha256` | SHA-256 checksum file for the ZIP |
| `agent-team.tar.gz` | Generic archive with the same payload as the ZIP, for marketplaces that require a `.tar.gz` asset |
| `agent-team.tar.gz.sha256` | SHA-256 checksum file for the tar.gz |

- Both archives contain the same file set and identical per-file bytes after extraction. `agent-team.tar.gz` is not GitHub's auto-generated `Source code (tar.gz)` snapshot.
- Each archive is extracted and content-checked independently and gets its own standalone MCP handshake. All four files are written only after both pass; any validation or handshake failure produces no files, and existing output files are never overwritten.
- Each `.sha256` file matches only its own archive: one line with the SHA-256 hex digest, two spaces, and the archive filename. Use the `.sha256` file attached to the release for the value, and do not mix the two archives' checksum files.

### Installation and verification

ZIP is the preferred manual install. From the **Assets** of the [v1.0.0 entry on GitHub Releases](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.0), download `agent-team-v1.0.0.zip` (do not choose the auto-generated `Source code (zip)` or `Source code (tar.gz)`), and check it against `agent-team-v1.0.0.zip.sha256` using `Get-FileHash agent-team-v1.0.0.zip -Algorithm SHA256` or `sha256sum -c agent-team-v1.0.0.zip.sha256`. After extraction, confirm the directory directly contains `plugin.json`, `mcp_config.json`, and `dist/` (move into the inner directory if there is an extra wrapper folder), then run:

```powershell
agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

After installing, restart MCP and start a new conversation. For `agent-team.tar.gz`, extract it with `tar -xzf agent-team.tar.gz` and follow the same steps; use `agent-team.tar.gz.sha256` for verification. For full prerequisites, source installation, and troubleshooting, see the [Chinese homepage](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.md#安装) and [English homepage](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.en.md#installation); for contribution and release workflows, see [CONTRIBUTING.md](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CONTRIBUTING.md).

### What the prebuilt packages include and exclude

- The prebuilt ZIP and tar.gz include the complete `dist/`, plugin manifest, MCP config, skills, Hooks, Sidecar, built-in avatars and avatar packs, three offline example screenshots, the external-model example config, Chinese and English homepages and changelogs, license notices, and more. They exclude `mcp-server/src`, tests, `node_modules`, build and test dependencies, `CONTRIBUTING.md`, and these notes.
- The packaged `package.json` is projected minimal runtime metadata that keeps only `name`, `version`, `type`, `license`, `engines`, `private`, and `description`. It has no `scripts` or declarations such as `dependencies`, `devDependencies`, and `optionalDependencies`. Packaging does not rewrite the source manifest, and all other files keep their source bytes.
- **The optional native dependency `sharp` is not included in the prebuilt archives.** The plugin runtime, board, built-in avatars, and static avatar packs do not depend on it. Without `sharp`, only the optional PNG pixelation on avatar upload (`pixelate`) and the source-repository `scripts/pixelize-avatars.mjs` helper are unavailable; regular PNG uploads and existing avatars keep working. Build and test dependencies such as `typescript`, `esbuild`, and `vitest` are installed by `npm ci` only in a source checkout, and the optional `sharp` dependency is also obtained from source installation when needed. The prebuilt archives are not source checkouts: do not run `npm ci`, `npm run build`, or `npm test` in them.

### Changes since v0.7.5

- Rewrote the [Chinese homepage](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.md) and [English homepage](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.en.md), added three offline Skyglass example screenshots (dark full board, two review rounds, and a narrow light board; simulated data) and the bilingual changelogs. The existing [collaboration example](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/README.en.md#collaboration-example) and privacy notes remain available.
- Added local version checks, four-asset packaging and verification, the [contribution guide](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CONTRIBUTING.md), read-only CI for Windows and Ubuntu, and the Release draft workflow: only a validated new tag can create a draft bound to the four assets; manual rehearsals are read-only, and formal publication requires separate authorization.
- Fixed the Aux Pane declaration by moving the entry to the Sidecar's `ui_config.views`; official CLI 1.5.32 ignores the old top-level `entrypoint`.
- Fixed right-edge clipping of the bottom activity bar's live activity button in a 390px-wide viewport.
- Wake Sidecar configuration reads, writes, and the manual copy example all use only the `sidecars` key for the current plugin manifest identity (`agent-team/team-wake` for the regular install and `rein1t--agent-team/team-wake` for the experimental install). They do not fall back to the other name; do not mix the two key sets.
- Fixed avatar ZIP import to reject trailing complete bytes after a raw Deflate stream consistently across decompression implementations; this was verified within the current test scope and is not a claim that all environments have been verified.
- Experimental install-name compatibility: hooks derive the exact scoped server name `rein1t--agent-team_task-board` from their own `plugin.json` when installed as `rein1t--agent-team` (`agent-team` installs keep the short `agent-team_task-board`). Eager and lazy calls are both supported for plan approval/rejection, task completion, and member external-message detection. This is install-name compatibility, not a claim of any marketplace listing. Known limitations:
  - Naming and validation: AGY Market is a community directory, not the official Google marketplace; its naming convention joins the namespace and plugin name with a double hyphen. Google's official strict kebab-case requirement does not allow double hyphens. Official CLI 1.5.32 reports zero warnings for the short name `agent-team`; the experimental name installs by default, but `--strict` reports two warnings (the double hyphen and the tool-name prefix length) and exits non-zero.
  - Tool names and prefix: this release renames the four app-only avatar-pack import tools from `team_ui_avatar_pack_import_*` to `team_ui_avatar_import_*`. Under the experimental name, the longest full name is 62/64, no longer over the per-name limit; however, the 34-character prefix `mcp_rein1t--agent-team_task-board_`, formed from the install name and server key, still triggers a general length-budget warning. Loading this scope in the real desktop app has not been verified.
  - Use and upgrade: prefer the canonical short name `agent-team`, and do not rename the plugin yourself to work around these limits. When upgrading from an older version, update the whole package and reload the UI; do not mix old and new files.

See the [English changelog](https://github.com/rein1t/agy-agent-team/blob/v1.0.0/CHANGELOG.en.md) for the full list.

### Verification scope

Pre-release verification covers version consistency, the allowlist, each archive's extracted contents, and two independent MCP handshakes; the release workflow has additional offline tests. An automated handshake does not replace installation in a real Antigravity host, real model calls, or marketplace review. For the actual status of CI and Release on GitHub, and for any marketplace listing, rely on the official records from GitHub and the relevant directory.

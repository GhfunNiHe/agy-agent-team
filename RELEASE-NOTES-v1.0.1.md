<a id="chinese"></a>

# Agent Team v1.0.1 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

> 正式状态、附件和 SHA-256 摘要以正式 Release 为准；Pull Request 的构建不是正式发行包。

正式发布后，可在 [GitHub 的 v1.0.1 发行页面](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) 查看发布日期、状态与最终附件。本说明保存在源码仓库中，不随发行包分发。

## 本次修复

- **搜索与抓取**：项目和草案不能再为受保护绑定自行授权读取宿主环境变量；受保护的自定义绑定只能在用户控制且工作区不可改写的全局 `~/.gemini/config/agent-team/web-tools.json` 中管理，固定官方组合仍可按原规则使用。设置界面不能新增、改绑、清除或删除这类全局绑定，也不能改动全局复用授权；保存项目不会复制全局手填凭证。每次请求前都会重新核对授权，抓取还会在目标解析后、回退前再核对；自动选择时会跳过被拒的提供方，受拒路由不会发送请求或改用直连。
- **“待全局确认”**：这说明该绑定未获全局授权，并非缺少 Key。启用或保留受保护凭证前，先核实已有全局配置的来源与授权；旧文件存在不等于曾获人工批准。未获准的旧项目项不会自动迁移或复制凭据，可在原条目上修正为受支持的绑定或删除。确需保留受保护的自定义绑定，只能由你在上述全局文件中确认和管理；若无法保证该文件由用户控制且工作区不可改写，请不要启用其中的受保护凭据。
- **一键体检**：将运行版本与插件自身的 `plugin.json`、`package.json` 中可读取的版本逐一比较，不使用业务项目的同名清单补位。任一读到的清单版本不匹配，或已连接的 MCP 运行时报告不同版本时，会给出警告。若无此类不匹配且至少读到一份自身清单的版本，摘要会报告清单一致；这不代表两份清单都已验证。
- **权限边界**：审批与复核是流程辅助，不替代权限隔离；本次未修复身份或审批授权问题。

## ZIP 升级与校验

前置环境：可用的 `agy` 命令和 Node.js ≥ 22.19.0。正式发布后，请只从正式 Release 的 **Assets** 下载新版；四件预期附件为 `agent-team-v1.0.1.zip`、`agent-team-v1.0.1.zip.sha256`、`agent-team.tar.gz`、`agent-team.tar.gz.sha256`。手动升级首选 ZIP；每个 `.sha256` 只对应同名归档，摘要以正式 Release 为准。`agent-team.tar.gz` 是同载荷归档，不是自动生成的 `Source code`。

```powershell
# 将 Get-FileHash 的结果与 agent-team-v1.0.1.zip.sha256 中的摘要核对
Get-FileHash .\agent-team-v1.0.1.zip -Algorithm SHA256
# Linux/macOS 也可运行：sha256sum -c agent-team-v1.0.1.zip.sha256

Expand-Archive -LiteralPath .\agent-team-v1.0.1.zip -DestinationPath .\agent-team-v1.0.1
cd .\agent-team-v1.0.1
# 若多出一层目录，请进入直接包含 plugin.json、mcp_config.json 与 dist/ 的那层

agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

升级后，在 Antigravity 的 **Customizations → Installed → Agent Team → MCP** 重启 MCP，并新开对话。解压目录不是源码 checkout，不要在其中运行 `npm ci`、`npm run build` 或 `npm test`。

---

<a id="english"></a>

# Agent Team v1.0.1 release notes

<p><a href="#chinese">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

> The official Release governs status, assets, and SHA-256 checksums; builds from pull requests are not official release packages.

Once the release is published, see the [v1.0.1 release page on GitHub](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) for the release date, status, and final assets. These notes live in the source repository and are not distributed in the release archives.

## Fixes in this release

- **Web search and fetch**: Projects and drafts can no longer authorize host-environment access for protected bindings. Protected custom bindings can be managed only in the global `~/.gemini/config/agent-team/web-tools.json` that you control and workspaces cannot modify; fixed official combinations remain available under the existing rules. The settings UI cannot add, rebind, clear, or delete these global bindings or change global credential-reuse authorizations, and saving a project does not copy keys entered directly in the global file. Authorization is rechecked before every request; fetch also rechecks after resolving the target and before fallback. Auto-selection skips denied providers; a denied route sends no request and does not fall back to direct fetch.
- **“待全局确认” (Awaiting global confirmation)**: This means the binding lacks global authorization; it does not mean a key is missing. Before enabling or keeping protected credentials, verify the source and authorization of any existing global file: an old file does not prove prior human approval. Unapproved legacy project entries are not migrated and their credentials are not copied; change the original entry to a supported binding or delete it. If you still need a protected custom binding, you must confirm and manage it yourself only in that global file. If you cannot ensure the file is user-controlled and not writable by workspaces, do not enable its protected credentials.
- **One-click diagnostics**: Compares the running version with each readable version from the plugin's own `plugin.json` and `package.json`, without falling back to manifests in the project workspace. The check warns if any manifest version differs or if a connected MCP runtime reports a different version. With no such mismatch and at least one readable manifest version, the summary reports agreement; this does not mean both manifests were verified.
- **Permission boundary**: Approval and review are process aids, not a substitute for permission isolation. This patch does not fix identity or approval-authorization issues.

## ZIP upgrade and verification

Prerequisites: a working `agy` CLI and Node.js ≥ 22.19.0. Once officially published, download only from the **Assets** of the official Release. The four expected assets are `agent-team-v1.0.1.zip`, `agent-team-v1.0.1.zip.sha256`, `agent-team.tar.gz`, and `agent-team.tar.gz.sha256`. Prefer the ZIP for manual upgrades. Each `.sha256` matches only its namesake archive; use the digests from the official Release. `agent-team.tar.gz` is the archive with the same payload, not the auto-generated `Source code` archive.

```powershell
# Compare the Get-FileHash output with the digest in agent-team-v1.0.1.zip.sha256
Get-FileHash .\agent-team-v1.0.1.zip -Algorithm SHA256
# On Linux/macOS, alternatively: sha256sum -c agent-team-v1.0.1.zip.sha256

Expand-Archive -LiteralPath .\agent-team-v1.0.1.zip -DestinationPath .\agent-team-v1.0.1
cd .\agent-team-v1.0.1
# If extraction adds an extra folder, enter the folder directly containing plugin.json, mcp_config.json, and dist/

agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

After upgrading, restart MCP in Antigravity under **Customizations → Installed → Agent Team → MCP**, then start a new conversation. The extracted directory is not a source checkout: do not run `npm ci`, `npm run build`, or `npm test` in it.

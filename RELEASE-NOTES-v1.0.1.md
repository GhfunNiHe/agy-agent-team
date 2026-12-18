<a id="chinese"></a>

# Agent Team v1.0.1 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

> 正式状态、附件和 SHA-256 摘要以正式 Release 为准；Pull Request 的构建不是正式发行包。

正式发布后，可在 [GitHub 的 v1.0.1 发行页面](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) 查看发布日期、状态与最终附件。本说明保存在源码仓库中，不随发行包分发。

## 本次修复

- **搜索与抓取**：项目和草案不能再为受保护绑定自行授权读取宿主环境变量；受保护的自定义绑定只能在用户控制且工作区不可改写的全局 `~/.gemini/config/agent-team/web-tools.json` 中管理，固定官方组合仍可按原规则使用。设置界面不能新增、改绑、清除或删除这类全局绑定，也不能改动全局复用授权；保存项目不会复制全局手填凭证。每次请求前都会重新核对授权，抓取还会在目标解析后、回退前再核对；自动选择时会跳过被拒的提供方，受拒路由不会发送请求或改用直连。
- **“待全局确认”**：这说明该绑定未获全局授权，并非缺少 Key。启用或保留受保护凭证前，先核实已有全局配置的来源与授权；旧文件存在不等于曾获人工批准。未获准的旧项目项不会自动迁移或复制凭据，可在原条目上修正为受支持的绑定或删除。确需保留受保护的自定义绑定，只能由你在上述全局文件中确认和管理；若无法保证该文件由用户控制且工作区不可改写，请不要启用其中的受保护凭据。
- **一键体检**：将运行版本与插件自身的 `plugin.json`、`package.json` 中可读取的版本逐一比较，不使用业务项目的同名清单补位。任一读到的清单版本不匹配，或已连接的 MCP 运行时报告不同版本时，会给出警告。若无此类不匹配且至少读到一份自身清单的版本，摘要会报告清单一致；这不代表两份清单都已验证。

## 审批与复核：升级注意事项

- **计划审批**：`strict` 下只能在看板批准或驳回当前计划修订，聊天确认不代替看板操作。批准前须完整展示同一修订的任务描述、依赖、写入范围、验证命令与超时、审阅配置。若上次决定结果不明，先核对看板状态；如仍是草案，须完整重载后才能再次决定。`follow-host` 仍由 Lead 按宿主授权调用 `team_plan_decide`；`auto` 仍在提案时自动批准。
- **人工复核**：服务端将当前任务修订标记为 `manual_required` 后，才可记录人工判词；审阅者仍在运行或状态不明时不可代录，轮次上限仍适用。`strict` 下只能在看板记录判词，不能用模型工具 `team_task_update(action=review)` 代替；非严格模式通过该模型入口记录的判词不是人工确认。
- **审批设置与旧入口**：移除 `team_approval_set_mode`，请在看板设置中更改审批模式。旧的 `confirmed_by_user` 参数不再授予审批权限。没有可信来源显式设置的 MCP 进程环境变量 `AGENT_TEAM_APPROVAL_MODE` 覆盖时，全局 `strict` 是下限，项目不能降低。审批配置无法读取、解析失败或值无效时，即使有有效的环境覆盖，也按 `strict` 处理并报告错误。
- **SEC-002A（风险接受关闭）**：`team_ui_approval_save`、`team_ui_plan_decide` 和 `team_ui_task_review` 预期只供看板 MCP App 或 Sidecar 使用，不供普通模型工具调用。本版接受剩余风险并跳过真实 Antigravity 宿主隔离实测，不能确认宿主实际隔离了这些写入口；本地自动化不等于实机验证。
- **SEC-002B（不在保障范围内）**：不防御同一账户下拥有任意 Shell 或磁盘写权限的进程篡改插件。UI 审计标记只说明请求来自看板通道，不保证自然人的身份、意图、在场或实际点击。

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

## Approval and review: upgrade notes

- **Plan approval**: In `strict`, approve or reject the current plan revision in the board UI only; chat confirmation is no substitute. Approval requires the board to display every task's full description, dependencies, write scopes, verification command and timeout, and review settings at that revision. If a previous decision is unconfirmed, check the board state and reload the entire draft, if still pending, before deciding again. Under `follow-host`, the Lead still uses `team_plan_decide` subject to host authorization; `auto` still approves on proposal.
- **Manual review**: A manual verdict requires the server to mark the current task revision `manual_required`. No manual verdict is allowed while the reviewer is active or their status is unknown, and the review round limit still applies. In `strict`, record the verdict in the board UI, not through the model tool `team_task_update(action=review)`. In non-strict modes, verdicts recorded through that model tool are not human confirmation.
- **Approval settings and old entry points**: `team_approval_set_mode` is removed; change modes in board settings. The legacy `confirmed_by_user` argument no longer grants approval authority. Without an explicit, trusted `AGENT_TEAM_APPROVAL_MODE` override in the MCP process environment, global `strict` is the minimum and projects cannot lower it. Unreadable, malformed, or invalid approval configuration is reported as an error and keeps `strict` in effect even if the environment override is valid.
- **SEC-002A (closed with risk accepted)**: `team_ui_approval_save`, `team_ui_plan_decide`, and `team_ui_task_review` are intended for the board's MCP App or Sidecar, not for ordinary model tools. This version accepts the residual risk and skips isolation testing in the real Antigravity host. Actual host isolation of these writes remains unverified; local automation is not a substitute for real-host testing.
- **SEC-002B (outside the guarantees)**: This change does not protect the plugin from tampering by same-account processes with arbitrary shell or disk-write access. A UI audit marker identifies the board channel; it does not prove a natural person's identity, intent, presence, or click.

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

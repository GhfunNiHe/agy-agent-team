<a id="chinese"></a>

# Agent Team v1.1.0 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

## 新增

- **简体中文与英文界面**：新增零依赖的 `mcp-server/ui/i18n/` 模块，包含 1,546 个双语文案键；`scripts/verify-i18n.mjs` 提供六项校验门禁；后端新增结构化 `*_i18n` 字段，保留现有响应。全局 `~/.gemini/config/agent-team/ui-preferences.json` 持久化语言偏好，在 MCP App 与 Sidecar 间同步。自动模式按 URL `?lang=` → `hostContext.locale` → 浏览器语言偏好 → `zh-CN` 解析。
- **第三方声明与致谢**：源码仓库及 ZIP、TAR.GZ 两种预构建包均包含 `THIRD_PARTY_NOTICES.md`。通过五个入口的 esbuild metafile 实扫，确认 45 个非开发运行时依赖打包进 `dist/`，其中 `retry` 有两个版本；声明还涵盖浏览器包内的 `@modelcontextprotocol/ext-apps` 和内置 LobeHub Icons 素材。两份 README 末尾均新增致谢，并注明这是独立社区插件，与 Google 或 Google Antigravity 无隶属关系，也未获其赞助或背书。
- **六张本地化截图**：基于 `panel-wake-fixes` 演示的脱敏离线重构，替换两份 README 的截图，每种语言三张，分别存放在 `assets/screenshots/en/` 与 `assets/screenshots/zh-CN/`。

## 改进

- **双语文档结构**：默认英文版 `README.md`、`CHANGELOG.md`、`AVATAR-PACK-SPEC.md` 和 `CONTRIBUTING.md` 统一放在根目录，简体中文版统一放在 `i18n/zh-CN/`。`plugin.json` 的 `suggestedPrompts` 与英文入口统一。两份 README 均精简导航与导语，将打包细节及底层审批与凭证策略移入折叠区，并更新交互指引与自检命令。
- **项目许可证**：原创代码与文档从 MIT 改用源码可用的 MIT + NO CLAUDE License（`MITNC-1.0`、`LicenseRef-MITNC-1.0`）。根目录 `package.json` 声明 `"license": "SEE LICENSE IN LICENSE"`。打包的第三方依赖与内置 LobeHub Icons 素材保留各自原有的开源许可证（见 `THIRD_PARTY_NOTICES.md` 与素材的 `NOTICE.txt`）。
- **发行元数据与打包**：版本声明统一为 `1.1.0`。打包白名单与两套 Python 测试均覆盖六张本地化截图和 `THIRD_PARTY_NOTICES.md`，并用排除哨兵检查确保旧截图不会进入归档。

## 修复

- **多项目并行防抢占**：仅当目标工作区存在 `.agent-team` 时，Hook 才更新 `active-workspace.json`。前端保护有运行中成员、显式打开或手动切换的看板，防止另一项目在途的 `selectBoard` 或 `recoverBoard` 响应覆写当前看板列表。
- **Lead 重绑与 `team-wake` 诊断**：同一 Lead 会话可在锁内重绑至另一看板并原子更新绑定索引，旧绑定也在锁内清理。禁止跨角色互转，Hook 在活动锁内复验绑定。持久看板启用 `team-wake` 但未绑定 Lead 时，`spawn`、`message`、`wait` 统一返回 `sidecar_wake_active: false` 与 `wake_inactive_reason: "lead_not_bound"`。
- **告警关闭状态稳定且可持久化**：节点签名去除动态时间戳。`dismissedAttentionKeys` 持久化至 `localStorage`，按 FIFO 保留最多 200 条，并清理同一看板上已解除的告警。已不可操作且无未完成任务的历史 `blocked` 外部节点，仅在满足同等严格的证据要求时才静音。
- **成员详情顶栏**：移除正文中重复的 96px 头像，将成员元信息与轮次统计移入 `#member-head`。`#member-mini` 保留原画与像素画切换，并在三种状态及语言切换时保持同步。
- **重复的 Sidecar Web UI 入口**：`sidecars/team-wake/sidecar.json` 改为无头模式（`has_web_ui: false`），保留无头唤醒功能及 `web-ui.mjs`。
- **看板下拉菜单与英文窄屏布局**：归档、清理或切换显示时，`renderBoardMenu()` 原地刷新菜单，保留打开状态、滚动位置和焦点。英文窄屏下，底部按钮可正确换行。
- **Diff 导航**：`.diff-file-nav` 按父目录将文件归入可折叠的 `<details>` 清单，达到八个文件时提供路径筛选。未跟踪（`??`）文件缺少数据时不显示伪造的 `+0 −0`；Diff 按需加载时更新计数。展开的抽屉不再重复显示标题。
- **Diff 文件打开与剪贴板回退**：界面检查宿主是否支持 `app.openLink`；不支持时复制绝对路径并显示本地化 Toast，保留 `[redacted]` 守卫。全站统一使用 `copyText` 剪贴板回退实现。

**验证边界：** 已在当前 Antigravity 桌面宿主实测确认 3 个 `app-only` 写工具（`team_ui_approval_save`、`team_ui_plan_decide`、`team_ui_task_review`）均被宿主层拦截（`is not enabled`）。

---

<a id="english"></a>

# Agent Team v1.1.0 release notes

<p><a href="#chinese">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

## Added

- **English and Simplified Chinese UI**: Added the zero-dependency `mcp-server/ui/i18n/` module with 1,546 bilingual message keys, six validation gates in `scripts/verify-i18n.mjs`, and additive structured backend `*_i18n` fields that preserve existing responses. The global `~/.gemini/config/agent-team/ui-preferences.json` persists the language preference across the MCP App and Sidecar. Auto resolves URL `?lang=` → `hostContext.locale` → browser language preferences → `zh-CN`.
- **Third-party notices and acknowledgements**: Added `THIRD_PARTY_NOTICES.md` to the source repository and both prebuilt archives (ZIP and TAR.GZ). An esbuild metafile audit of five entry points identified 45 non-dev runtime packages contributing to `dist/`, including two bundled versions of `retry`; the notices also cover the browser-bundled `@modelcontextprotocol/ext-apps` and built-in LobeHub Icons artwork. Both READMEs now end with acknowledgements and a statement that this independent community plugin is not affiliated with, sponsored by, or endorsed by Google or Google Antigravity.
- **Six localized screenshots**: Replaced the README screenshots with three per language in `assets/screenshots/en/` and `assets/screenshots/zh-CN/`, based on a sanitized offline reconstruction of the `panel-wake-fixes` demo.

## Changed

- **Bilingual documentation layout**: The default English `README.md`, `CHANGELOG.md`, `AVATAR-PACK-SPEC.md`, and `CONTRIBUTING.md` are at the repository root; their Simplified Chinese counterparts are in `i18n/zh-CN/`. The `plugin.json` `suggestedPrompts` now match the English entry point. Both READMEs have shorter navigation and introductions, fold away packaging details and low-level approval and credential policies, and update interaction guidance and self-check commands.
- **Project license**: Original code and documentation moved from MIT to the source-available MIT + NO CLAUDE License (`MITNC-1.0`, `LicenseRef-MITNC-1.0`). The root `package.json` declares `"license": "SEE LICENSE IN LICENSE"`. Bundled third-party dependencies and built-in LobeHub Icons retain their original open-source licenses (see `THIRD_PARTY_NOTICES.md` and the artwork’s `NOTICE.txt`).
- **Release metadata and packaging**: Synchronized version declarations to `1.1.0`. The package allowlist and both Python test suites cover the six localized screenshots and `THIRD_PARTY_NOTICES.md`, with sentinel checks that keep old screenshots out of the archives.

## Fixed

- **Parallel projects**: The hook updates `active-workspace.json` only if the target workspace contains `.agent-team`. The UI protects boards with running members and boards explicitly opened or manually selected, so in-flight `selectBoard` or `recoverBoard` responses from another project no longer overwrite the current board list.
- **Lead rebinding and `team-wake` diagnostics**: The same Lead session can rebind to a different board under lock with atomic binding-index updates; the old binding is also cleaned up under lock. Role changes remain forbidden, and the hook rechecks the binding under the activity lock. With `team-wake` enabled on a persistent board but no Lead bound, `spawn`, `message`, and `wait` now consistently report `sidecar_wake_active: false` and `wake_inactive_reason: "lead_not_bound"`.
- **Stable and persistent alert dismissals**: Node signatures no longer include changing timestamps. `dismissedAttentionKeys` persists in `localStorage` with a 200-entry FIFO cap and prunes resolved alerts on the same board. Historical `blocked` external nodes that are no longer actionable and have no unfinished tasks can be silenced only under the same strict evidence rules.
- **Member detail header**: Removed the duplicate 96px avatar and moved member metadata and round counts into `#member-head`. `#member-mini` keeps the original-art/pixel-art toggle and stays in sync across all three states and language changes.
- **Duplicate Sidecar Web UI entry**: `sidecars/team-wake/sidecar.json` now uses headless mode (`has_web_ui: false`), retaining headless wake functionality and `web-ui.mjs`.
- **Board menu and narrow English layout**: `renderBoardMenu()` refreshes the open menu in place, retaining its scroll position and focus when archiving, cleaning up, or switching visibility. Footer buttons wrap correctly at narrow widths in English.
- **Diff navigation**: `.diff-file-nav` groups files by parent directory in collapsible `<details>` lists and offers a path filter at eight or more files. Untracked (`??`) files do not get fabricated `+0 −0` counts when data is unavailable; counts update as diffs load on demand. The expanded drawer no longer repeats its title.
- **Diff file opening and clipboard fallback**: The UI checks host support for `app.openLink`; otherwise it copies the absolute path and shows a localized toast, retaining the `[redacted]` guard. The UI now shares one `copyText` clipboard fallback.

**Verification boundary:** Verified in the current Antigravity desktop host that all three `app-only` write tools (`team_ui_approval_save`, `team_ui_plan_decide`, and `team_ui_task_review`) are blocked by the host layer (`is not enabled`).

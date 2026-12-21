<a id="chinese"></a>

# Agent Team v1.1.1 发行说明

<p><strong>简体中文</strong> &nbsp;·&nbsp; <a href="#english">English</a></p>

## 新增

- **GitHub 风格 Markdown**：共享 UI 渲染器支持列对齐表格、删除线、任务列表复选框和嵌套行内格式。`marked` 18.4.2 仅用于词法分析；渲染器直接构建 DOM，不使用 `innerHTML`，不生成链接、图片、`<input>` 或可执行标签。原始 HTML 和实体按字面显示。`THIRD_PARTY_NOTICES.md` 已收录 `marked`（MIT）。
- **复制产物路径**：在「设置 → 外观」中选择项目相对路径（默认）或完整绝对路径。偏好保存在 `localStorage`；绝对路径按 Windows 或 POSIX 工作区格式复制。按住 `Shift` 点击路径可临时使用另一种格式，不改变设置。

## 改进

- **Liquid Glass 2.0**：补齐提示浮层、状态卡片、元信息与任务标签、看板聚焦条以及内联确认及预览容器的玻璃样式，保留无障碍回退，且不影响 `solid-minimal`。
- **精简双语文案**：删去简体中文和英文界面及后端的重复免责声明，保留安全与数据丢失提示。国际化校验覆盖 1,543 个语言键。
- **插件图标**：透明背景的 Liquid Glass 圆角方形徽标配有更大的立体金色皇冠与青蓝色队友节点。
- **发行元数据**：版本声明统一为 `1.1.1`。

## 修复

- **自动复核轮次用尽后的返工**：返工重新提交后，若已超过自动复核轮次上限，运行时与恢复流程都会将任务置为 `blocked`，而不是一直留在待复核状态。挂起操作保留作者输出、复核历史和尝试次数，不会重复唤醒 Lead。未到人工复核硬上限时，任务标记为 `manual_required`，因此第 9 轮挂起后仍可在第 10 轮录入人工批准；第 10 轮用尽后，Lead 须用 `reopen` 开启新一轮复核周期。

**验证边界：** 候选版本通过自动化构建、国际化校验、Vitest、Python 打包与安全测试，以及 ZIP 和 TAR.GZ 两个归档各自的独立 MCP 握手进行验证。正式发布前在真实 Antigravity 桌面宿主中的界面与图标实测另行跟踪，不属于上述自动化验证范围。

---

<a id="english"></a>

# Agent Team v1.1.1 release notes

<p><a href="#chinese">简体中文</a> &nbsp;·&nbsp; <strong>English</strong></p>

## Added

- **GitHub Flavored Markdown**: The shared UI renderer supports tables with column alignment, strikethrough, task-list checkboxes, and nested inline formatting. It uses `marked` 18.4.2 only as a lexer and builds the DOM directly, without `innerHTML`, links, images, `<input>` elements, or executable tags. Raw HTML and entities display literally. `THIRD_PARTY_NOTICES.md` now includes `marked` (MIT).
- **Artifact path copying**: Choose project-relative paths (the default) or full absolute paths in Settings → Appearance. The preference is stored in `localStorage`, and absolute paths use the workspace’s Windows or POSIX separators. Hold `Shift` while clicking a path to use the other format for that click without changing the preference.

## Changed

- **Liquid Glass 2.0**: Extended glass styling to toasts, status cards, metadata and task chips, the board focus bar, and inline confirmation and preview containers. Accessibility fallbacks remain in place, and glass styling stays out of `solid-minimal`.
- **Shorter bilingual copy**: Removed repetitive disclaimers from English and Simplified Chinese UI and backend messages while preserving safety and data-loss guidance. The i18n check covers 1,543 locale keys.
- **Plugin icon**: A Liquid Glass squircle on a transparent background, with a larger sculpted gold crown and cyan-blue teammate nodes.
- **Release metadata**: Synchronized version declarations to `1.1.1`.

## Fixed

- **Rework after the automated review limit**: When rework is resubmitted after the automated review budget is exhausted, both the live runtime and recovery put the task in `blocked` instead of leaving it stuck in review. The hold preserves author output, review history, and attempt counts without sending duplicate Lead wake notifications. Before the hard cap, the hold is `manual_required`, so a hold at round 9 still allows manual approval in round 10. Once round 10 is exhausted, the Lead must use `reopen` to start a new review cycle.

**Verification boundary:** The release candidate is checked by the automated build, i18n verification, Vitest, Python packaging and security tests, and standalone MCP handshakes for both the ZIP and TAR.GZ archives. UI and icon verification in the real Antigravity desktop host is tracked separately before final release and is not covered by those automated checks.

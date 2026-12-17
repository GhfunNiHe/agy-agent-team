# Agent Team for Google Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

版本 `0.7.5`。原生子代理和外部模型成员共享持久化任务板。Lead 提交计划、分配任务并核对结果；成员按依赖和写入范围并行工作。只用原生成员时不需要配第三方模型。

0.7.5 更新：新增 Antigravity 左侧栏 **Plugins → Agent Team** 独立全页入口，右侧 Aux Pane 入口保留；支持发现并切换工作区看板、保留未发送草稿；优化模型继承与自动唤醒指引。同步更新插件 Logo 与 MIT 开源许可说明。

## 构建与安装

需要 Node.js ≥ 22.19.0、npm 和 Antigravity CLI（`agy`）。使用独立工作树和运行完整测试还需要 Git。在插件根目录执行：

```powershell
npm ci
npm test
npm run build
agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

`npm run build` 先检查服务端和浏览器端 TypeScript，再打包 MCP 服务、Hooks、Sidecar 桥、头像资源和 `dist/ui/task-board.html`。不要只替换侧栏 HTML。更新后在 **Customizations → Installed → Agent Team → MCP** 重启服务，再新开对话。

## 第一次协作

在目标项目中试用：

> /agent-team 用原生成员整理使用说明和测试。先列出任务、依赖、写入范围与验收命令，等我确认后启动。最后请独立复核并给出产物路径。

1. **确认计划。** Lead 使用项目绝对路径 `workspace_root` 和固定的 `board_id`。新计划用没有任务历史的看板；继续工作时沿用原板。计划获批才会创建任务，不会自动启动成员。
2. **领取和执行。** 按 `list → get → claim → complete` 操作，每次更新携带刚读取的 `expected_revision`。`blocked_by` 决定顺序；`write_scopes` 冲突会告警，不是文件锁。上游复开后，下游恢复或完成前必须重新满足依赖。
3. **交接文件。** 把长报告放在项目相对路径，例如 `.agent-team/artifacts/docs-pass/checks.md`。在 `team_task_update` 的 `output` 简述结论，并用 `artifact_paths` 登记路径；任务详情可复制。已领任务的可写成员可在当前看板的这一目录交接文件，不必扩大代码写域。CLI 的 `progress` / `complete` 可在末尾重复追加 `--artifact <相对路径>`。任务累计最多 8 条、去重，每条最多 240 个字符，禁止绝对路径、`..` 和控制字符。外部成员开启直连时也可用 `team_member_message` 发送路径；消息不会替你更新任务、复制文件或合并工作树。
4. **验收和审查。** `verify_cmd` 用于验证交付。配置 `review_model` 且有效轮数非零时，须独立审阅。只有本次修订 `accepted: true` 才放行下游。审阅员须在最终回答首行用 `APPROVED:` 加核验说明或 `CHANGES_REQUESTED (P1):` 加修改意见；拒答、截断、异常或冲突均不通过。复开后须重新验收。
   - 原生 MCP / CLI 返回 `TEAM_REVIEW_EXECUTOR_UNAVAILABLE` 时，任务仍在进行中。重读最新版本，用 `edit` 或 `--board progress` 只补存一次未登记的进展和产物路径。保存失败也要停止，向 Lead 报告任务 ID、最新版本、路径和错误。不要重复 `complete`、换入口重试或关闭审阅。Lead 核对证据后使用已获授权、能执行审阅的路径接手；否则报告阻塞。
   - 对已提交的历史待审任务，确认无人审阅后先独立核实文件和验证结果。Lead 可用 `team_task_update` 的 `action: "review"`、最新修订、`review_verdict`（`approved` 或 `changes_requested`）及 `review_output` 记录结论。

## 看板入口与设置

- **打开 Agent Team**：从 Antigravity 左侧栏 **Plugins → Agent Team** 打开独立全页；在右侧 Aux Pane 菜单打开同名面板，或让 Lead 在对话中用 `team_ui_open` 指定 `workspace_root` 和 `board_id`。原有 `team-wake` Sidecar 仍可在 Aux Pane 打开。
- **恢复看板**：手动打开只恢复已发现的看板，不会自动创建或记住默认看板。可在顶部切换项目和看板，通过「显示归档」查看历史，或点「重试」。没有可用看板时，在对话中明确指定项目和看板后打开。全页不绑定对话，不能从页内向 Lead 发快捷消息或请求转达；可以保留并复制草稿，再到对话中手动发送。外部成员的实时操作仍以运行时权限为准。
- **阅读详情**：任务和成员默认显示速览。点「最大化」阅读完整交付、逐轮审阅、验证记录或队友对话；按一次 Esc 还原，第二次关闭。任务的文件列表可直接跳到对应 Diff，支持折叠、换行和在编辑器打开。汇总补丁仍限 16 KiB；截断后可按需读取单文件（最多 64 KiB）。旧记录若未保存逐轮正文，只显示已有证据。
- **看板**：顶栏可检查异常和统计；底部动态支持全部、Team Lead、其他三种筛选。点成员查看概览、对话和恢复操作；点任务读取说明、产物与 Diff。两种详情都在右侧打开。可用宽度达到 760px 时仍能操作左侧看板；更窄时详情覆盖看板，按 Esc、点返回或遮罩收起。宽屏按状态筛选时只显示对应列。缓存有读取时，显示读取量与命中率 `读取 / max(未缓存输入 + 读取, 1)`；看板按总量计算，不平均成员百分比。
- **手动合入（可选）**：在「设置 → 外观与头像」开启「显示手动 Worktree 合入控件」。默认关闭，由 Team Lead 负责收尾。开启后可在外部成员及其任务详情中预检、选择 Squash 或 Merge 并确认合入。选择立即生效并保存在本地；开关本身不执行合入，也不修改后端策略。
- **审批**：默认 `follow-host` 遵循宿主；`strict` 要求人工明确确认当前计划修订；`auto` 提案时自动通过。仅应用户明确要求改模式。优先级为 `AGENT_TEAM_APPROVAL_MODE` > 项目 > 全局 > 默认。
- **运行策略**：默认编码 60 轮、只读 30 轮。全局表单不包含项目覆盖值；项目表单在全局之上显示本项目配置。自动续跑勾选也只修改草稿，点击「保存策略」才提交改动项，实际生效值可能与全局值不同。编辑中的设置会暂缓自动跟随看板。
- **外观**：可使用液态玻璃或简约实色模式。默认使用 `chibi-doll`，在「外观与头像」可直接切换内置「原厂商 Logo（社区测试包）」1.0.0 或导入全局 ZIP。切换不删除原有模型与角色绑定。格式见 [头像包规范](AVATAR-PACK-SPEC.md)。

## 可选：使用外部模型

在设置页添加全局服务商，或参考 [示例配置](examples/models.example.json) 编辑 `~/.gemini/config/agent-team/models.json`。示例不会自动加载。优先用 `apiKeyEnv` 指向用户已设置的环境变量；修改环境变量后重启 MCP。不要在聊天、产物或仓库中放密钥。

项目级 `.agent-team/models.json` 可增加别名或调整模型参数，但不能更改已有全局别名的 `baseUrl`、`apiKeyEnv`、`apiKey`。新别名只能引用已在全局配置中与目标 origin（协议、主机、端口）配对的环境变量。配置错误会被拒绝，不会悄悄回退。新增模型默认选中全部可用工具，保存前请按需收紧；已有模型保留原选择。

派发前用 `team_external_list_models` 核对别名和目标 origin，并征得用户对该项目、模型和端点的许可。外部提供商会收到提示词、任务、消息和工具结果。工作区工具不是操作系统沙箱；只在可信项目中显式授权命令，审查角色使用 `read_only`。原生 Hooks 提供辅助审计，不能替代宿主权限。

### 隔离、合并与清理

`workspace_mode: "worktree"` 在独立 Git 工作树执行，不自动合并。先检查实际工作树的差异、提交所需改动并完成验收，再预检和确认合入。任务级确认仅对本次预检有效；改派、改稿、切换策略或任一侧 HEAD 变化后重新预检。Squash 后按本次净变更判断范围，不把已合入的历史当成新任务的变更。预检查询失败、工作区不干净或存在冲突时先解决问题。任务 Diff 对已有 HEAD 同时展示暂存和未暂存修改。

自动清理只考虑有插件创建证据、已释放、无活跃或暂停成员引用、状态干净且 HEAD 已是主工作区 HEAD 祖先的工作树。证据不足就保留。`squash` 即使内容相同也可能不满足祖先条件；请用 `git worktree list` 确认，不要为消除提示而强制删除。

## 维护与排障

| 现象 | 先做什么 |
| --- | --- |
| 更新后缺少工具 | 重启 MCP 并新开对话。只有创建、获取、列出、更新四个任务工具预加载，管理与 UI 工具按需加载。 |
| 成员暂停或中断 | 查看 `team_external_status` 的 `prompt_usage`（本次提示）、`usage`（累计）及 `budget.exhausted`。单纯追加轮数不能解除 Token、费用、验证或审查阻塞；经授权后才可在 `continue_turns` 之外追加 `continue_tokens` / `continue_cost_usd`。未报告费用不等于免费。 |
| 自动摘要失败 | `compaction_failed` 不是轮数耗尽。检查上下文和上游状态后，Lead 可显式传 `retry_compaction: true` 与 `continue_turns` 重试；不会恢复同名旧成员、验证或审阅阻塞的任务。 |
| 自动唤醒不可用 | 仅在服务端报告已绑定 Lead 且消费者健康时等待自动唤醒，否则使用 `team_external_wait`；不要循环轮询。 |
| 版本过期或持久化未确认 | 重新读取任务或计划；核实实际状态后再操作，不要盲目重试。 |
| `TEAM_STATE_CORRUPT` | 停止写入，保留 `.agent-team/<board_id>/journal.jsonl` 和诊断信息，不要删板或手改日志。 |
| 假凭据测试通过但实际模型不可用 | 在设置页检查模型和端点，核实 MCP 进程的环境变量。离线测试不会验证真实供应商、权限弹窗或宿主唤醒。 |

## 本地验证（不安装）

开发时运行 `npm test` 和 `npm run build`。单独验证离线派工、审查、快照和 Git 合并，可运行 `npm test -- e2e-golden-lifecycle`。在构建后按需运行以下脚本，均使用临时工作区。后四项需 Microsoft Edge，可设置 `EDGE_PATH`。

```powershell
node scripts/smoke-team-lifecycle.mjs      # 本地模型、写域、唤醒队列与脱敏
node scripts/smoke-settings-panel.mjs      # 模型与联网、头像 ZIP 和草稿保护
node scripts/smoke-shared-transition.mjs   # 临界宽度、菜单、侧栏、设置转场、合入偏好、无障碍降级
node scripts/smoke-avatar-panel.mjs        # 头像、活动状态、拓扑、分隔条与看板
node scripts/smoke-reading.mjs             # 速览、全屏、Diff、排版和窄屏几何边界
```

这些脚本不能替代宿主加载、真实模型和长时间唤醒实测。更多说明：[协作协议](skills/agent-team/SKILL.md) · [Hooks 与 CLI](skills/agent-team/references/hooks-and-cli.md) · [侧栏与头像](skills/agent-team/references/ui-and-avatars.md)。

## 许可证

本项目原创代码按 [MIT 许可证](LICENSE) 许可。第三方素材保留各自许可；相关商标和品牌标识归各自权利人所有，不因本项目的 MIT 许可而授予。内置「原厂商 Logo（社区测试包）」中 LobeHub 图标的来源、许可与商标声明见 [NOTICE.txt](mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt)。

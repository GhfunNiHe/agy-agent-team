# Antigravity Agent Team · v0.7.0 验收交接

## 下个会话从这里开始 · v0.7.0 阅读体验与排版（2026-12-15 北京时间）

**v0.7.0 已部署至本机 Antigravity，未公开发布。** 功能及测试提交 `589b1ef` 已推送至 `origin/main`，基线为 `e4046c0`。本次交接单独提交。接手时用户确认 v0.6.3 已部署。

### 本轮改动

- 任务与成员默认打开速览。最大化后第一次 Esc 还原，再按关闭。切换详情保持阅读态，重开回到速览。切换保留焦点和草稿，轮询复用头像，修复原生成员及 Lead 的转达状态。全屏使用 CSS Regular Glass，保留侧栏折射与减动、减透明度、高对比度和强制颜色降级。
- 任务、计划和转录共用纯 DOM Markdown，引用和列表分别限制到 16 层。逐轮审阅正文只在详情中读取，旧记录缺失的原文不补造。计划正文按修订分页，保留普通快照预算。
- 变更按文件呈现红绿 Diff、双侧行号、目录、折叠与换行。汇总及审阅提示保持 16 KiB，UI 按需单文件上限 64 KiB，Git 超时保持 3,000 ms。请求按任务、版本、文件、回退和会话隔离，校验工作树来源，读取不完整时允许重试。
- 重试表单采用自适应网格，成员输入框随内容增高，气泡收进头像安全区。提醒横幅与舞台卡片共享布局列。字体只使用本机字体栈，保留宿主变量，代码禁用连字，数字等宽。无新增运行时依赖。

### 验收及接手

- 在隔离环境运行 `npm run typecheck`、服务端和 UI 的 `tsc --noUnusedLocals --noUnusedParameters`、`npm run build`、`npm test`，均退出 `0`。共 28 个产物，单文件 UI 为 1,102,765 字节。**87 个测试文件、1,660 项通过，0 失败、0 跳过**。较基线增加 9 个文件、128 项。含 `.agent-team/artifacts/stage-c/` 的两份本地探针各 1 项，排除后为 85 个文件、1,658 项。
- 本机 `.agent-team/v070/logs/` 下 `mxnqvg29-post-merge-check` 记录完整验收。`mxnqziiq-post-merge-smokes` 中 lifecycle、settings、shared-transition、avatar 脚本均退出 `0`。`mxnr2im0-edge-fonts` 保留 Windows Edge 深浅色和无障碍截图，实测全屏无 SVG 折射，Diff 字号 12.5px，行高 19.375px。
- `mxnrqwjl-reading-access` 记录 `node scripts/smoke-reading.mjs` 最终回归，脚本退出 `0`。Windows Edge 在 1100px 单栏和 1100px、760px 分栏下测得横幅与两张卡片左右边缘偏差均为 0px。360px 窄屏、多行输入、双 Esc、两次轮询后的头像节点复用、转达、单文件错配与失败重试、减动、减透明度、高对比度、强制颜色及实色模式均通过。夹具使用本地 Git 和隔离看板，成员权限、转录、逐轮判词及长验证日志为合成数据。
- 环境清理单独记录。输入法 `SGTool` 占用临时日志，导致浏览器验收脚本结束后的外层清理退出 `1`。05:15 核对本轮预验收和终验的 14 个 `%TEMP%/agy-v070-*` 隔离目录仍有残留，未发现对应的活动日志进程。未强停进程或另行删除目录。

### 部署与后续核验

- 部署前已校验旧版 43 个清单文件并备份到 `F:/Projects/agy-agent-team-backups/agent-team-before-v0.7.0-mxnqa8b6`。仅替换本机 `~/.gemini/config/plugins/agent-team` 下有变化的 9 个文件，校验 43 个文件的 SHA-256 均与交付副本一致。备份仅包含插件清单文件。
- `mxnru6cc-deployed-check` 记录安装副本的 6 项 `node --check` 及隔离 MCP 启动检查，均退出 `0`。服务报告 `0.7.0`，56 个工具中 4 个预加载。已核对 UI 资源与构建一致、隔离任务及单文件请求。
- 接手先运行 `git status --short --branch` 和 `git log -3 --oneline --decorate`。下方所列两份原有本地文档保持未跟踪，不暂存、不改动。隔离测试按下方环境说明进行，不使用真实看板和付费模型。
- 尚未在 macOS 实机和真实 Antigravity Aux Pane 内核验。Edge 媒体特性模拟不能替代系统偏好切换和宿主验收。

---

## 下个会话从这里开始 · Post-D E1～E4 已验收（2026-12-15 北京时间）

**Post-D 执行单已完成。E4 代码和测试提交为 `049b008`，基于 E3 交接提交 `b3d4b0e`。本交接记录单独提交。版本保持 `0.6.3`，未发布、未部署。**

### 接手步骤

1. 在 `F:/Projects/agy-agent-team` 运行 `git status --short --branch` 和 `git log -3 --oneline --decorate`，核对 `main`、`origin/main` 及上述两次提交。E4 无待办，按用户最新授权决定后续工作。升版、打包发布、部署或回滚均须另获授权。
2. 原工作区的 [Post-D 执行单](./agent-team-v0.6.3-post-D-fix-execution.md) 和 [独立审阅报告](./Antigravity-Agent-Team-v0.6.2-独立代码审阅报告-20261213.md) 保持未跟踪，不暂存、不改动、不删除。新克隆不含这两份文件及本地验收日志。
3. 复测时按执行单第 8.1 节隔离环境。保留 R03、R12/R13、R19 五分钟单次确认、历史日志兼容、液态玻璃及无障碍降级。不得放宽断言、延长超时或新增运行时依赖。仅用隔离夹具，不接触安装副本、真实看板、配置和备份，不调用真实付费模型。

### E4 变更与验收基线

- P3-1～P3-4 修复损坏策略重置、工作树真实路径比对、原子返工分类、Sidecar 审批作用域、头像文件名与文件链接编码。文档对齐 ZIP 导入后立即全局启用、项目选择优先的行为。
- P3-5 为 JSONL `turn` 增加明确的 `prompt_*` 和 `cumulative_*` 计量字段。旧 `total_tokens` 仍为成员累计，旧 `cost_usd` 仍为当前提示费用。续批沿用当前窗口，新提示重置窗口，不改预算发放和旧日志。P3-6、P3-7 修复重置后的键盘焦点和截断提示条的玻璃样式及降级。
- P3-8 三项必做均已完成。执行快照在成员锁内比较代际、所有者及心跳，时钟回拨时保留终止记录。每板受管溢出日志最多 128 份、合计 32 MiB，按修改时间淘汰最旧日志，单份超过 8 MiB 仅返回脱敏预览。早期消息仅接收 `window.parent`，保留独立页和 32 条上限。
- 四项可选工作均已完成，无暂缓。补齐搜索硬链接过滤和非阻塞读取、命令参数检查、恰好 16 个模型时保留原名，以及成员操作区和下拉菜单的减少透明度降级。
- 隔离 `npm run typecheck`、服务端及 UI 两套 `tsc --noUnusedLocals --noUnusedParameters`、`npm run build` 均退出 `0`，构建 28 个产物。最终 `npm test` 退出 `0`，**78 个文件、1,532 项通过，0 失败、0 跳过**。较 E3 增加 6 个文件、71 项用例。含 `.agent-team/artifacts/stage-c/` 下 `probe-vitest.test.ts`、`tests/probe.test.ts` 各 1 项，排除两份本地探针后为 **76 个文件、1,530 项**。
- 同一构建串行跑完四组冒烟，脚本均退出 `0`。lifecycle 5.09s、settings 12.21s、shared-transition 24.44s、avatar 22.59s。Edge 实测 `backdrop-filter` 为 `url("#lg-refraction-8") blur(14px) saturate(1.85) brightness(1.14)`。专项复核后仅补测试和头像说明，已重跑两套严格检查、类型检查及全量单测，构建输入未变。

### 隔离复测与观察项

- 隔离 `USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP`、`HOMEDRIVE`、`HOMEPATH`、`TMPDIR` 和 `XDG_CONFIG_HOME`，在 `finally` 恢复并清理。Windows Edge 的本地及漫游目录分别使用临时用户目录内的 `AppData/Local`、`AppData/Roaming`。
- 本地 `.agent-team/e4/logs/` 下的 `2026-12-14T19-19-22-378Z-e4-accept` 记录构建，`2026-12-14T19-22-28-421Z-e4-smokes` 记录四组冒烟，`2026-12-14T19-33-59-415Z-post-review-final` 记录最终复验。冒烟外层因 `SGTool` 占用日志退出 `1`，原汇总保留 `clean: false`。进程自然退出后已核实归属、补清并确认隔离目录不存在。
- 真实宿主 Aux Pane、系统无障碍偏好逐项切换、原生 POSIX 软链与 FIFO 以及多进程长期竞争未实机复验。Windows 已验证目录联接和硬链接，POSIX 打开标志由注入测试覆盖。溢出配额不含异常退出遗留的临时文件，淘汰后若最终重命名失败，已淘汰日志不会恢复。

---

## 历史 · E3 验收与 E4 启动前交接（2026-12-15 北京时间）

**E1～E3 已验收。E3 代码及测试提交为 `77be015`，基于 E2 交接提交 `b5e9437`。版本保持 `0.6.3`，未部署，E4 尚未开始。**

### 接手步骤

1. 在 `F:/Projects/agy-agent-team` 运行 `git status --short --branch` 和 `git log -3 --oneline`。核对 `main` 与 `origin/main`，区分 E3 代码提交和随后单独提交的本交接记录。
2. 用户授权开始 E4 后，先读本地 [Post-D 执行单](./agent-team-v0.6.3-post-D-fix-execution.md) 第 1、2、7、8 节。执行单和 [独立审阅报告](./Antigravity-Agent-Team-v0.6.2-独立代码审阅报告-20261213.md) 仅保存在原工作区，保持未跟踪，不暂存、不修改、不删除。新克隆缺少执行单时先向用户索取。
3. 按 `~/.dsh/AGENTS.md` 最新路由划分互斥写域并独立验核。E4 覆盖 P3-1～P3-7（含 P3-5）及 P3-8 的三个必做项（执行快照代际保护、溢出文件限额和淘汰、早期消息来源校验）。可选项逐项评估，暂缓须注明原因。以 E3 为基线，按第 8.2 节交付后停止。
4. 保留 R03、R12/R13、R19、历史事件兼容、液态玻璃及无障碍降级。不得放宽断言、延长超时或新增运行时依赖。仅用隔离夹具，不触碰安装副本、真实看板、配置及备份，不调用付费模型。后续升版、发布、部署、回滚或推送须另获授权。

### E3 验收基线

- P2-1～P2-17 全部完成。修复完成门禁、并发恢复分页、复审轮次、付费摘要退避、返工队列终态补偿、日志短读及转录索引与截断。保留旧偏移游标和历史所有者兼容。
- 修复策略继承、唤醒去重、临时板清理、多实例路由、只读标记和成员代际、Hook 归属及 SSE 刷新。统一双向定价，补齐递归删除守卫、搜索 Worker 复用及跨 64 KiB 输出脱敏。修正转录封口、缩进、深引用和设置确认，清理根目录临时脚本。
- 隔离 `npm run typecheck`、两套 `tsc --noUnusedLocals --noUnusedParameters`、`npm run build` 均退出 `0`，构建 28 个产物。全量 `npm test` 退出 `0`，**72 个文件、1,461 项用例通过**（较 E2 增加 14 个文件、114 项用例，0 失败、0 跳过）。其中含原工作区 `.agent-team/artifacts/stage-c/` 下两份未跟踪的本地探针，各 1 项。新克隆比较增量时先核对收集范围。
- 使用同一构建串行复测四组冒烟，脚本均退出 `0`。lifecycle 5.17s、settings 11.95s、shared-transition 24.38s、avatar 23.08s。Edge 实测 `backdrop-filter` 为 `url("#lg-refraction-8") blur(14px) saturate(1.85) brightness(1.14)`。真实宿主 Aux Pane 未复验。

### 复测与隔离注意事项

- 按第 8.1 节隔离 `USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP` 并在 `finally` 恢复和清理。Windows Edge 使用临时用户目录内的 `AppData/Local` 与 `AppData/Roaming`，同步隔离 `HOMEDRIVE`、`HOMEPATH`、`TMPDIR`、`XDG_CONFIG_HOME`。
- 设置冒烟先检查缺价时不发送保存请求，再验证双向定价保存及回显。共享过渡两次采到空列，补充抽屉关闭后三列布局及顺序检查，保留点击后同步采样、动画时长断言和原超时。
- 本地 `.agent-team/e3/logs/` 下 `2026-12-14T18-09-10-496Z-full` 记录类型检查、构建和单测，`2026-12-14T18-25-44-905Z-smokes` 记录最终四组冒烟。外层运行器因 `SGTool` 占用日志退出 `1`，锁释放后已逐一核实归属、补清并确认目录不存在。脚本结果和清理结果应分开记录。
- 摘要退避水位仅在进程内有效。Windows 下用注入方式覆盖短读，未在原生 POSIX 文件系统复验。

---

## 历史 · E2 验收与 E3 启动前交接（2026-12-15 北京时间）

**E1、E2 已验收，代码和测试合并提交为 `fae35b6`，本交接另行提交。版本仍为 `0.6.3`，未部署。E3 尚未开始。**

### 接手步骤

1. 在 `F:/Projects/agy-agent-team` 执行 `git status --short --branch` 和 `git log -2 --oneline`，核对 `main`、`origin/main` 和本地改动。`224fd06` 是 E1 之前的仓库基线。下文 D 批的部署和实机验收记录仅适用于当时的安装副本。
2. 经用户授权开始 E3 时，先读本地 [Post-D 执行单](./agent-team-v0.6.3-post-D-fix-execution.md) 第 1、2、6、8 节。执行单和 [独立审阅报告](./Antigravity-Agent-Team-v0.6.2-独立代码审阅报告-20261213.md) 仅保存在原工作区，保持未跟踪，不暂存、不修改、不删除。新克隆缺少执行单时先向用户索取。
3. E3 只处理第 6 节的 17 项 P2。按 `~/.dsh/AGENTS.md` 最新路由划分互斥写域并独立验核。先读源码、调用方和测试，复现后再修复。以 E2 用例数计算增量，按第 8.2 节交付后停止，不进入 E4。
4. 保留 R03、R12/R13、R19、历史事件兼容、液态玻璃和无障碍降级。不得放宽断言、延长超时或引入运行时依赖。仅用隔离夹具，不接触安装副本、真实状态、配置或备份，不调用付费模型。后续升版、打包发布、部署、回滚或推送须另获授权。

### E2 验收基线

- E2-1～E2-9 全部完成。计价区分明确零价和未知费用，小计不完整时按 Token 计算占比。Sidecar 只在投递成功后更新 ACK，读错保留死信，多进程互斥消费。合入超时附只读核实结果，清理跳过存活成员或活动记录损坏的看板。
- 修复 UTF-8 截断与脱敏顺序、Diff 路径边界、Glob 分组、Git 只读参数、代理目标检查与配置软链处理。覆盖多根选板、头像上传、跨会话缓存与迟到响应、原生及 Lead 转达、运行策略草稿与保存竞态。
- 隔离 `npm run typecheck`、两套 `tsc --noUnusedLocals --noUnusedParameters`、`npm run build` 均退出 `0`，产物 28 个。全量 `npm test` 退出 `0`，**58 个文件、1,347 项用例通过**（较 E1 增加 4 个文件、90 项用例，0 失败、0 跳过）。
- 同一构建的四组冒烟按顺序通过，脚本均退出 `0`。lifecycle 5.00s、settings 11.18s、shared-transition 24.03s、avatar 复测 22.09s。Edge 实测 `backdrop-filter` 为 `url("#lg-refraction-8") blur(14px) saturate(1.85) brightness(1.14)`。真实宿主 Aux Pane 未复验。

### 隔离验收注意事项

- 按第 8.1 节隔离 `USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP`，在 `finally` 恢复并核对清理。首轮 Hooks 有一项触发 5 秒超时，单文件复测 39 项全过，再按原参数重跑整套验收，全量单测通过。
- 头像冒烟首次未取得 Edge 调试端口。复测在临时用户目录内建立 `AppData/Local`、`AppData/Roaming` 并分别设置 `LOCALAPPDATA`、`APPDATA`，同步隔离 `HOMEDRIVE`、`HOMEPATH`、`TMPDIR`、`XDG_CONFIG_HOME`。未改冒烟脚本或时限。
- 两次外层清理因 `SGTool` 占用日志退出 `1`，环境变量均已恢复。锁释放后已核实归属并补清，两处隔离目录均确认不存在。遇到同类情况需分别记录脚本结果和清理结果。
- Windows 软链夹具因权限限制模拟链接状态和打开标志，原生 POSIX 软链未实测。唤醒投递成功到游标持久化之间若进程崩溃，仍可能重复投递。

---

## 历史 · E1 验收与 E2 启动前交接（2026-12-14 北京时间）

**E1 已验收，E2 尚未开始。下个会话只执行 E2，按第 8 节交付后停止，不进入 E3。**

1. 在 `F:/Projects/agy-agent-team` 先运行 `git status --short --branch`，核对 `git diff` 和未跟踪文件。交接时 `main...origin/main` 的 HEAD 为 `224fd06`，版本 `0.6.3`。E1 的 28 个已跟踪文件修改和 2 个新增测试尚未提交、推送或部署。请在当前工作区增量修改，保留这些改动和本交接。
2. 先读 [Post-D 执行单](./agent-team-v0.6.3-post-D-fix-execution.md) 第 1、2、5、8 节。第 5 节 E2-1 至 E2-9 覆盖 P1-7、P1-8、P1-9、P1-11、P1-12a/b/c/d、P1-14、P1-15。P1-11 的四个子项均须覆盖，P1-12d(2) 按第 1 节决策 3 执行。逐项先读源码、调用方和测试，复现或补失败用例后再修复。
3. 保留未跟踪的执行单及 [独立审阅报告](./Antigravity-Agent-Team-v0.6.2-独立代码审阅报告-20261213.md)，不要暂存、修改或删除。新增的 [验证取消回归](../mcp-server/tests/e1-verify-cancellation.test.ts) 和 [写保护回归](../mcp-server/tests/e1-workspace-credentials.test.ts) 也未跟踪，均属 E1 验收基线。
4. DSH 分派以 `~/.dsh/AGENTS.md` 第 4 节为准。`provider` 和 `model` 分开传，`model` 不含供应商前缀。当前 `a6api` 下只读轻活和主力施工使用 `deepseek-v4.1-flash-1214`，分别为 `low`、`max`。独立验核与严审使用 `gpt-6.3-astra`，分别为 `medium`、`high`。并行时划分互斥写域。

### E1 验收基线

- 14 项已完成（P0-1～5、P1-1～6、P1-10、P1-13、P1-16）。保留审阅修订号、恢复权限和预算、取消验证、Sidecar 鉴权与工作树归属检查。P1-13 已包含追加要求，日志脱敏与写入判别分离，编辑后对完整内容检查私钥及已加载凭据，启发式匹配只拦截新增值或新增副本。
- 隔离类型检查、两套 `noUnused` 和构建均退出 `0`，产物 28 个。全量 `npm test` 通过 **54 个文件、1,257 项用例**（较 D 增加 58 项，0 失败、0 跳过）。lifecycle 和 settings 冒烟分别用时 5.05s、11.05s，均退出 `0`。补充的隔离 Edge 启动检查返回 HTTP 200，真实宿主 Aux Pane 未复验。
- E1 最终验收的外层脚本因 `SGTool` 占用临时日志退出 `1`。锁释放后已补清并确认目录不存在。若再遇占用，分别记录测试与清理结果，只清理已核实属于本轮的临时目录。

### E2 验收与停止条件

按执行单第 8 节隔离 `USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP`，在 `finally` 恢复并确认清理。依次执行类型检查、两套严格检查、构建、全量单测，再用新产物串行运行 `scripts/smoke-team-lifecycle.mjs`、`scripts/smoke-settings-panel.mjs`、`scripts/smoke-shared-transition.mjs` 和 `scripts/smoke-avatar-panel.mjs`。按第 8.2 节列出逐项回归、退出码、相对 E1 的用例增量和液态玻璃实测值。

保持 R03、R12/R13、R19 契约、液态玻璃及无障碍降级。禁止放宽断言、延长超时或新增运行时依赖。测试使用隔离夹具，不接触安装副本、真实看板、配置或备份，不调用真实付费模型。未经另行授权不升版本、不打包发布、不部署、不回滚、不推送。

---

## 历史 · D 批验收与部署（2026-12-14 12:30 北京时间）

**A1（P0-1～P0-2，R01–R06）、A2（P0-3～P0-5，R07–R13）、「按项目强隔离 + 顶部液态玻璃胶囊中间项目切换器」、B 批（P1-1～P1-5，R14–R18）、C 批（P1-6～P1-8，R19–R21）以及 D 批（P2-1～P2-4 按需减法；P2-5 按执行单暂缓不产代码）已全部完成，通过全量隔离验收、全部四组隔离冒烟与跨模型独立独核，已推送 Gitee、同步部署至本机安装副本，并已通过用户实机验收（全量审阅包已上传 Google Drive）。**

### 当前仓库与部署状态
- **Git 与远端**：`F:/Projects/agy-agent-team` 已接入 Git，分支 `main` 跟踪 Gitee 远端 `git@gitee.com:in1t1a1/agy-agent-team.git`。
  - `afb47b2`：A2（P0-3～P0-5，R07–R13）完成，经 `ext:astra-audit` 跨模型独立复核并关闭全部 9 项意见，隔离验收 6 项全过。
  - `7a4c8b4`：修复 MCP App / Sidecar 跨项目发现、旧归档复用自动解档、`activity.json` 时间戳刷新与全局 SSE 推送。
  - `4d3ebf6`：实现按项目强隔离（不混显其他项目）+ `SessionStart`/`PreInvocation` Hook 实时记录 `active-workspace.json` + 顶部液态玻璃胶囊中间项目切换器。
  - `5e7a812` / `cabc25e`：B 批（P1-1～P1-5，R14–R18）完成、三轮跨模型只读独核 `APPROVED` 并部署验证。
  - `5b7a8f4` / `bd877c7`：C 批（P1-6～P1-8，R19–R21）完成、两轮跨模型只读独核 `APPROVED` 并部署验证。
  - `75e9ff8`：**D 批（P2-1～P2-4 按需减法；P2-5 暂缓零代码）完成**（38 个受控文件：13 服务端源码 + 12 UI 文件 + 10 测试文件 + 2 冒烟夹具 + 1 代理提示 `agents/team-worker.md`；液态玻璃/版本/运行时依赖零改动，UI 零 `innerHTML`/`outerHTML`/`eval`/`new Function`，R03/R12/R13/R19 既有约定零变更）：
    - **P2-1**：`board-tools.ts` 移除 `listTaskArgs.status` 永远为空的 `'deleted'`，分离 `team_task_create` 公开 schema（隐藏冗余 `caller`）与服务端兼容校验 schema（继续接受并校验旧客户端可选 `caller`，同步更新 `agents/team-worker.md`），完整保留 `review_status` 恢复筛选、`withReviewHint`、服务端 `TEAM_UNAUTHORIZED` 权限校验与 A1 防重试说明（`TEAM_REVIEW_EXECUTOR_UNAVAILABLE`）；`team-tools-bridge.ts` 移除 `'deleted'` 并将外部成员 `updateTaskArgs` 按固定 `member` 角色收敛为 `claim`/`release`/`edit`/`complete`/`reopen`、移除 `owner`/`blocked_by`/`write_scopes` 与重复提示。
    - **P2-2**：保留 `completion-gate.ts` 共享完成门禁与 `runtime.ts` 独立返工通知 `deliverReviewRework`；`runtime.ts` 收口 `team_send_message` 专向 Lead 汇报（`label: "Report update to Lead"`，拒绝非 `lead` 目标并引导改用 `team_member_message`，杜绝绕过 P2P 单任务配额与审计）；`member-tools.ts` 在 `ephemeral: true` 创建临时目录前显式拒绝不支持的 `auto_claim: true` / `context_mode: "fork"` / `fork_from_member_id`（抛 `TEAM_INVALID_ARGUMENT`）。
    - **P2-3**：以当前 `tsc --noUnusedLocals --noUnusedParameters` 真实诊断为准清理全部 27 处确认无引用符号（两套 tsconfig 均归零）；保留 `TaskBoard` 256 容量上限与 `{ tasks, total, next_cursor }` 列表分页契约，并在 `ui/board-view.ts`、`ui/main.ts`、`ui/styles.css` 补齐纯 DOM 只读列表截断提示（`#board-truncated`：「当前仅展示 N / 共 M 项任务（已达看板单次展示上限）」，未截断隐藏，补真 DOM 切换单测）。
    - **P2-4**：`ui/avatar-settings.ts` / `.css` 将 ZIP 皮肤包改为默认折叠的原生 `<details class="as-card as-zip-details" id="avatar-zip-details">` 并置于当前头像包下方，保留当前头像、绑定、全部导入校验及液态玻璃样式；`ui/task-board.html` / `view-context.ts` / `appearance-view.ts` / `settings-view.ts` 精简成员条显示文案、保留 `<select id="crew-compact-mode">` 原生 `base-select` / Escape 契约并新增手动覆盖态的一键「恢复自动」按钮（`#crew-compact-reset`）；`scripts/smoke-zip-import-fixture.mjs` 与 `scripts/smoke-avatar-panel.mjs` 增补折叠态断言与展开流程（未放宽既有断言或延长超时）。
    - **P2-5**：按执行单暂缓（多级管理 Agent、投票、向量记忆、重型状态机、新特效、无人确认合入回滚），零代码改动。
    - 经 `ext:astra-d-audit`（`a6api/gpt-6.3-astra / high / read_only`）两轮跨模型只读独核（首轮捕获 1 项 P1 `team_task_create.caller` 旧客户端兼容问题与 3 项 P2 建议，全部修复闭环后二轮获 `APPROVED`）。
  - 工作区未跟踪文件：`docs/Antigravity-Agent-Team-v0.6.2-独立代码审阅报告-20261213.md`（保留不动，勿 `git add`）。
- **本机安装副本**：`%USERPROFILE%\.gemini\config\plugins\agent-team` 已于 `2026-12-14 04:49:48` 同步部署至 `75e9ff8`（版本号仍标为 `0.6.3`，仅原位替换 5 个变更发布文件：`agents/team-worker.md`、`dist/hooks/check-write-scope.js`、`dist/mcp-server/index.js`、`dist/sidecar/web-bridge.cjs`、`dist/ui/task-board.html`；43/43 发布文件 SHA-256 与开发仓一致，41/41 状态文件零改动，6/6 JS 入口语法检查通过；安装副本隔离 MCP 探针通过：版本 `0.6.3`、56 工具、`ui://task-board` 1,045,464 字节与发布文件一致，含液态玻璃与 `avatar-zip-details` / `crew-compact-reset` / `board-truncated` 关键标记，且公开 schema 隐藏 `caller`/`deleted` 同时兼容旧 `caller` 调用）。
  - 回滚基线保留在 `%LOCALAPPDATA%\AgentTeam\backups\pre-stage-d-20261214-044948\v0.6.3`（84 个文件 + `deployment-manifest.json`），以及历史 `pre-stage-c-20261214-040539`、`pre-stage-b-20261214-014512`、`pre-sidecar-fix-20261213-222929`、`pre-0.6.3-20261213-122335`，未经授权严禁覆盖或回滚。
  - **实机验收状态**：用户已于 `2026-12-14 12:30` 完成本机安装副本的宿主实机验收并通过。
  - **全量审阅包（Post-D 基线 `75e9ff8`）**：本地 `artifacts/agy-agent-team-v0.6.3-post-D-full-review.zip`（254 项、5,791,139 字节，SHA-256 `698cdc4680176077193abe0cb13f622ddfee0cbf2f5d05064006bf7ae9556f45`），已上传 Google Drive（ZIP：`https://drive.google.com/file/d/1magL_bsD7p-8dk64i6bC5AJ2i11acx19/view`；SHA-256：`https://drive.google.com/file/d/1Hw1qTmLhGTMHAVqY7CPMHea43lOb_XXm/view`）。
- **当前验证基线（均在隔离 `USERPROFILE`/`HOME`/`LOCALAPPDATA`/`APPDATA`/`TEMP`/`TMP` 临时目录中实测通过）**：
  - `npm run typecheck`：`exit 0`；两套 `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`：`exit 0`（0 警告/0 错误）
  - `npm run build`：`exit 0`（28/28 产物）
  - 全量 `npm test`：`exit 0`（**52/52 文件、1,199/1,199 用例通过**，较基线 `1,193` 新增 6 用例，0 失败 / 0 跳过，124.04s）
  - 全部四组隔离冒烟：
    - `node scripts/smoke-team-lifecycle.mjs`：`exit 0`（5.33s）
    - `node scripts/smoke-settings-panel.mjs`：`exit 0`（11.35s）
    - `node scripts/smoke-shared-transition.mjs`：`exit 0`（24.93s）
    - `node scripts/smoke-avatar-panel.mjs`：`exit 0`（22.13s，实测液态玻璃 `url("#lg-refraction-8") blur(14px) saturate(1.85) brightness(1.14)` 完好）
- **协作与全局路由约定**：遵循全局路由表 `~/.gemini/config/rules/model-routing.md`（主力施工 `agent-team` `a6api/deepseek-v4.1-flash-1017 / max`，跨模型只读独核 `a6api/gpt-6.3-astra / medium~high`，纯脑力可配合 `azure-lens / Neon`；不启用原生 `swarm`；不读取 `models.json` 进上下文）。

### 后续状态
- `docs/agent-team-v0.6.3-v0.6.5-execution.md` 所列全部批次（A1、A2、B、C、D）均已验收落地并部署。后续如开启新需求或发布升级（如版本号升级、打包发布或处理 P2-5 暂缓项），须先经用户明确授权。
- **硬红线（持续生效）**：
  1. 严格保留液态玻璃（折射、模糊、高光及无障碍降级），不降低视觉质量、不放宽测试断言、不延长超时、不新增 npm 运行时依赖；UI 不用 `innerHTML` / `outerHTML` / `eval` / `new Function`；
  2. 所有测试与冒烟必须隔离 `USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP` 到临时目录并在 `finally` 清理，严禁污染安装副本、真实看板、`recent-boards.json`、`active-workspace.json`、`models.json` 或备份；
  3. 不擅改预算发放口径（R12/R13 已定案），不改变 R03 新提交与历史待审的区别，不新增第二种工作树确认令牌；
  4. 未经用户明确授权，不升级版本号、不部署安装副本、不回滚。

---

## 历史 · C 批验收与部署摘要（2026-12-14 04:05）

- `5b7a8f4` / `bd877c7`：**C 批（P1-6～P1-8，R19–R21）**（26 个受控文件：16 源码 + 8 测试 + 2 冒烟清理脚本；液态玻璃/版本/依赖零改动）：R19 `WorktreeMergeOutcome` 四态结果表达与超时只读核实；R20 提醒文案纠偏、草稿计划有界脱敏预览与手动合入开关说明；R21 运行策略按钮移出折叠区与模型工具快捷预设按钮组；Windows 冒烟清理脚本抗搜狗注入占用修复。经 `ext:astra-c-audit` 两轮独核 `APPROVED`，52/52 文件、1,193/1,193 用例与全部四组隔离冒烟通过，回滚点 `%LOCALAPPDATA%\AgentTeam\backups\pre-stage-c-20261214-040539\v0.6.3`。

---

## 历史 · B 批验收与部署摘要（2026-12-14 01:45）

- `5e7a812`：**B 批（P1-1～P1-5，R14–R18）**（19 个受控文件：11 源码 + 8 测试，UI/版本/依赖零改动）：R14 模型侧 `team_task_list` 与审批成功回执纯函数节流投影（≥80% 字节降幅）；R15 `compaction.ts` `dropStaleUsage` 与 `RunFile.append` 4,096 字节 UTF-8 上限保护；R16 `tryAutoClaimNextTask` 明确竞争分类与判别式中断补偿；R17 预算感知交接摘要与 `replace_artifact_paths` / `artifact_history` / `artifact_sources`；R18 `doctor.ts` 复用 `readWakeConsumerHealth` 区分 7 种状态。经 `ext:astra-b-audit` 三轮独核 `APPROVED`，50/50 文件、1,159/1,159 用例通过，回滚点 `%LOCALAPPDATA%\AgentTeam\backups\pre-stage-b-20261214-014512\v0.6.3`。

---

## 历史 · A1 验收交接（2026-12-13）

**A1（P0-1、P0-2，R01–R06）已完成开发和隔离验收，报告已交付。A2 未开始。** 接手时先确认以下状态，等待用户明确指示。

- **安装副本**仍是用户于 13:02 实机验收通过的 v0.6.3。下方 43 项哈希一致的记录仅对应当时发布的版本。
- **开发工程** `F:/Projects/agy-agent-team` 仍标为 v0.6.3，包含尚未部署的 A1 改动。无 Git，A1 按初始哈希核对了 18 个变更文件（8 个源码、5 个测试及脚本、5 个协议文档），本次交接另更新本文。新一轮修改前以当前工作区为基线，保留已有改动。
- 未经另行授权，不升级、打包、发布、部署、回滚或启动下一阶段。不动安装副本、真实看板、最近记录、配置或备份。A1 未使用子智能体或付费服务。后续协作以用户当轮授权为准，如获准组队，队友使用 `a6api/deepseek-v4.1-flash-1017`，思考强度 `max`。
- 严格保留液态玻璃的折射、模糊、高光及无障碍降级，不降低画质、削弱功能、放宽断言或延长超时。A1 未修改 UI。

### A1 的关键决定和共享函数

- **R01–R02**　`isTaskAccepted` 与 `taskReady` 继续按当前修订判断。`completed + in_review` 和退回返工都不放行下游，不庆祝、归档或合入。`queueRunCompletedWake` 区分成员空闲和任务验收。受控测试中第二个成员无法领取、恢复或完成下游，新版明确通过后仅一次完成事件和通知。
- **R03，用户已确认**　原生 MCP / CLI 无法启动必需的自动审阅时，`completeTaskWithGate` 在验证前返回 `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`（`retryable: false`）。任务保持进行中，负责人、版本、已有证据及日志不变。重读后只补存一次未登记的进展和产物路径（MCP `edit` / CLI `--board progress`）。保存失败也停止，向 Lead 报告任务 ID、最新版本、路径和错误。不得换入口重试、冒充 Lead 或关闭审阅。Lead 核实后使用已授权且支持审阅的路径，否则报告阻塞。无模型或有效轮数为 0 仍可正常完成。已提交的历史待审任务保留独立核实后由 Lead 裁决的路径。
- **R04–R05**　`parseReviewVerdict` 只接受正常结束的最终回答，首个非空行须为 `APPROVED:` 加说明才通过。兼容 `CHANGES_REQUESTED:` 及带 `(P0)`、`(P1)`、`(P0/P1)` 的打回格式。冲突、异常或截断均不通过。`buildReviewPrompt` 先给本轮任务和验证事实，再给有界作者说明。审阅保持 fresh、只读、借用原工作树。`TaskBoard.updateTask` 要求先 `reopen` 再改已完成交付，清除旧验证摘要，保留累计次数。`listTasks` 省略重复作者原文，详情与快照分别保留作者、验证和审阅证据。
- **R06**　`finalizeAutomatedReview` 按提交版本结算，旧回调不得影响新版。`recoverReviewTasks` 的 `observe` 路径不启动模型。双进程测试中，仅本轮已终止或进程确认死亡的两项转人工并各提醒一次，活跃、心跳过期、旧版本及无快照四项保持待审。CLI 读取不触发恢复。

### A1 验收记录与后续入口

使用临时主目录、隔离工作区、本地模拟模型和投递器。最终三条命令分别运行，退出码均为 0。聚焦与全量各通过 50 个文件、1,095 项，0 失败、0 跳过（开发基线 1,075 项）。`mcp` 过滤词匹配了全部测试路径。服务端和 UI 两套类型检查均通过。

```powershell
npm test -- task-board v060-board journal v050-m2 mcp external-runtime ui-snapshot e2e-golden-lifecycle
npm run typecheck
npm test
```

八类旧日志按原义回放，读取前后内容一致，无格式迁移。`node --check scripts/smoke-team-lifecycle.mjs` 仅做语法检查。A1 未构建、未执行实际冒烟，未做真实宿主、外部模型或长期唤醒实测。

**仅在用户明确授权 A2（R07–R13）后**，先读[分阶段执行单](agent-team-v0.6.3-v0.6.5-execution.md)第 2 节、第 3 节 A2 和第 6、7 节。先核查工作区，隔离主目录与临时项目，确认测试入口不指向安装副本，再复跑上方 A1 聚焦命令。核对实现、测试和成熟方案后给出复用结论，已有保护复跑举证，缺口先补失败用例再最小修复。执行单里的示例不构成授权。

## v0.6.3 · 发布与回退依据

**以下为 A1 开发前的发布记录。** 12:46:45 从 v0.6.2 升级，12:47:07 核验安装副本，13:02 用户确认「验收成功」。未制作 v0.6.3 审阅包，旧版压缩包不代表当前工程。

- 工程 `F:/Projects/agy-agent-team`（无 Git）；安装 `%USERPROFILE%/.gemini/config/plugins/agent-team`。只替换 11 个变更文件，另外 32 项未动，安装的 43 项 SHA-256 与工程一致。保留液态玻璃和默认关闭的手动合入偏好。
- [修复与验收记录](v0.6.3-verification.md#部署前复验2026-12-13北京时间)：35 项审阅问题与 3 组实机反馈。部署前另修同板观察进程遮蔽成员能力，补真实双进程回归。最终默认全量 3 次、双线程对照各 1,075 / 1,075，四组隔离冒烟及清理通过。
- 暂存与已安装入口：MCP 0.6.3，56 个工具（4 预加载），UI 1,029,569 字节，两个内置头像包；6 项入口语法及隔离任务、审阅、唤醒、状态重放、旧代次拒绝均通过。用户已确认验收，不需再次提示重启。代理未主动重启宿主、调用真实外部模型或进行 `agy` 严格检查。
- 完整回退点：`%LOCALAPPDATA%/AgentTeam/backups/pre-0.6.3-20261213-122335/v0.6.2`，共 84 个文件，逐项校验通过。同级 `deployment-manifest.json` 记录旧版和新版哈希；最终暂存目录是 `staging-final`，勿使用首次预检失败的 `staging`。回退需另行授权，只恢复发布文件，不覆盖用户状态，不外发本地备份。
- 安装内 41 个状态文件与工程内 44 个状态文件从预检到安装核验摘要一致，实际替换前后配置和唤醒数据一致。**预检例外**：全量测试曾向全局最近看板索引写入 6 条临时路径（上限 10），可能挤出旧的快捷记录。已隔离测试并增加写入位置断言，未擅自清理或恢复索引。后续回归使用独立主目录与临时项目，不使用真实配置。

## 历史 · v0.6.2 部署交接（2026-12-13 03:34）

当时 v0.6.2 已部署、已验收、已打包。后续收到的 GPT-6.3 Astra 独立审阅报告及实机反馈已纳入 v0.6.3。

- 工程根目录 `F:/Projects/agy-agent-team`，没有 Git 历史。后续开发会话先核对用户本轮输入；如收到 Astra 报告或实机反馈，先用源码、用例和可复现现象逐条核实，区分已证实、待实机验证、不适用和改进建议，给出优先级与最小修复方案。没有新的授权，不改安装副本、真实看板、配置或备份。
- 审阅者是 **GPT-6.3 Astra**，不是 Gemini。上个会话建议：能访问本机时以**项目目录为主、发布快照为辅**。这是给独立审阅者的建议，并非要求接手开发的会话马上执行审查。若由 Astra 做无先入结论的审查，请另开干净会话，第一轮不要把本交接文档或历史结论发给它。
- 本地审阅顺序：① 直接读当前工程实现、测试和调用链，先跳过 `docs/`、`artifacts/`、依赖目录和真实状态；② 如获准，在隔离副本中运行 `npm test`、`npm run build` 和 [四组冒烟](../README.md#本地验证不安装)，不改原工程或连接外部服务；③ 再对照审查包中的两组差异、需求、截图和历史报告，输出按 P0–P3 分级的中文报告，附文件行号、复现依据、覆盖范围与未验证项。若文件夹已有新改动，区分当前工程和已发布版本。
- 发布快照：[v0.6.2 全量审查包](../artifacts/agy-agent-team-v0.6.2-full-review.zip)（8,009,621 字节，259 项，含 221 个工程文件和 14 组文本分卷）。[校验文件](../artifacts/agy-agent-team-v0.6.2-full-review.zip.sha256) 的 SHA-256 为 `f0519af44e61c32e43f04cbd8d3a3887e8752c482b887def3ea9bd9639dba821`，交接时已复核。仅能上传附件时用[压缩包版提示词](../artifacts/agy-agent-team-v0.6.2-GPT-6.3-Astra.md)，它不适用于“先读本地源码”的第一轮。此交接节写于打包后，不改变发布快照。
- 保留既定约束：不降低液态玻璃的折射、模糊和高光；手动 Worktree 合入默认关闭、只控制前端显隐，不改变 Lead 收尾与服务端校验。开发协作此前使用 `a6api/deepseek-v4.1-flash-1017`、`max`，与独立审阅角色分开。

## v0.6.2 · 面板反馈与发布验证

**2026-12-13 02:44:08（北京时间）已按用户授权部署 v0.6.2，02:44:48 完成安装副本核验。不要重复部署。**

- 状态面板不再用短标题的右边缘硬对齐。379px 视口中原先横向范围为 −156～164px，修正后为 6～326px；实测两条模型占比均完整，低高度面板可滚动，菜单可点击。
- 任务与成员共用右侧详情栏：视口宽度 ≥760px 时看板让位、可继续操作；低于 760px 使用四周留 6px 的覆盖侧栏，焦点限制在栏内。与看板 720px 的容器断点分开。关闭回到来源；独立成员窗口仍只读。
- `mcp-server/ui/shared-transition.ts` 处理详情、分区和筛选；`interaction-motion.ts` 处理菜单、设置、模式与头像预览。原生下拉优先处理 Escape。保留键盘、减少动态效果、实色和 4× 的即时路径，不在快照轮询时重播。液态玻璃的 104 条 `--lg-*` 声明、折射核与无障碍降级逻辑对照修改前均未改变。
- 设置 → 外观与头像 → 显示手动 Worktree 合入控件：本地 `agent-team.manual-worktree-merge` 只有字符串 `true` 开启；默认关闭，存储不可用时仅本页有效。同源窗口实时联动，保留输入草稿和 Diff。只控制符合条件的外部成员及任务详情的工具栏，不代替 Lead 验收、预检、确认与合入，也不改变后端。
- 发布验证：`npm run build`（两套类型检查、28 个产物）、`npm test`（40 个文件，849 项全部通过，49.58 秒）及四组隔离冒烟通过。开发期间一次 `m1-runtime-gates` 等待返回 `ready` 而非 `timeout`；单独、全量与发布回归均通过，未放宽断言。
- 仅更换 9 个发生变化的发布文件，43/43 项 SHA-256 与工程一致。后端源码只更新 `src/ui/contract.ts` 中的版本常量；没有修改 Worktree 工具、依赖或安全校验。安装中的 41 个状态文件、工程状态、全局配置和唤醒数据摘要未变。
- 暂存副本与安装副本：6 个 JS 入口语法通过；在临时主目录和项目中启动 MCP，版本 0.6.2，工具 56 项（4 预加载），UI 989,986 字节，两个内置头像包、隔离任务/产物、Sidecar 日志重放及唤醒均通过。未使用真实外部模型；未用真实项目执行合入。
- 回退点：`%LOCALAPPDATA%/AgentTeam/backups/pre-0.6.2-20261213-024033/v0.6.1`，84 个文件，已完整校验。同级 `deployment-manifest.json` 记录 0.6.1 → 0.6.2 哈希。仅本人本地保留，未经授权不要回退、覆盖用户状态或对外发送。
- 交付：`artifacts/agy-agent-team-v0.6.2-full-review.zip`，由 GPT-6.3 Astra 独立审阅；`00-GPT-6.3-ASTRA-START.md` 为审阅入口。以本轮验收约束为准。差异同时覆盖 0.6.1 → 0.6.2 及 0.6.0 → 0.6.2。
- 未重启宿主。本机无 `agy` CLI，未跑严格校验。若宿主仍显示旧界面，在 Customizations → Installed → Agent Team → MCP 重启服务、重开 team-wake 侧栏并新建会话。真实宿主焦点、缩放和长时唤醒仍需实机核对。

## v0.6.1 部署记录（历史）

**2026-12-13 00:37:48（北京时间）：已按用户授权从 v0.6.0 更新到 v0.6.1。** 00:38:50 完成安装副本核验；未重启宿主，未迁移或改动已有看板及模型配置。不要重复部署。

### 部署基线与复测入口

1. 先读用户新反馈和 [问题核对、实现及验收记录](v0.6.1-plan.md)。输入是 0.6.0 独立审阅报告、Shared Element Transition 规格与 HTML 演示、`community-vendor-logos-v1.0.0.zip`，以及用户补充的宽窄视图闪烁。已逐项对照 0.6.0 快照，不必重新实施。
2. 工程目录并非 Git 仓库。用下方 0.6.0 审阅包的 `project/` 做差异基线，按 [本地验证](../README.md#本地验证不安装) 复跑。没有用户明确授权时，不操作安装目录、历史备份、真实配置或外部供应商。
3. 如宿主仍缓存旧版，在 **Customizations → Installed → Agent Team → MCP** 重启服务，重新打开 `team-wake` 侧栏并新建对话；若应用原本未启动，正常打开即可。本机没有可用 `agy`，未执行 `agy plugin validate . --strict`。真实宿主权限、休眠重连、模型缓存、不同缩放下的动效帧率仍需实机确认。

## v0.6.1 安装与回滚位置

- 安装目录：`%USERPROFILE%\.gemini\config\plugins\agent-team`。按既有发布清单原位替换 13 项、新增 12 项，其余 18 项保持原样。部署时 43 个发布文件 SHA-256 与当时的工程对应文件全部一致。
- 完整旧版备份：`%LOCALAPPDATA%\AgentTeam\backups\pre-0.6.1-20261213-003508\v0.6.0`，共 72 个文件。上一级 `deployment-manifest.json` 记录新旧发布哈希与验收结果。备份含真实数据，不外发。回滚需另行授权，先保护更新后的状态，仅恢复发布文件，不能整目录覆盖。
- 安装内 41 个状态文件、工作区本地状态、全局插件配置及唤醒数据部署前后摘要相同。6 个脚本入口语法检查通过。使用临时主目录和测试项目直接启动已安装 MCP，返回 0.6.1，工具 56 项，UI 与发布文件一致，双内置头像、临时任务及产物、Sidecar 日志重放与唤醒均通过。未调用真实外部模型。

## v0.6.1 关键改动

- 产物：`mcp-server/src/write-scope-policy.ts` 统一当前板产物路径例外，外部成员、原生 Hook 审计和合并预检复用；CLI 支持重复 `--artifact`。保留只读、路径和工作树清理限制。
- 模型和任务：项目环境变量需与全局 origin 配对；释放受阻任务时重置审查进度；供应商编辑和草稿切换不混写，新增模型默认全选工具，策略勾选不再直接保存。
- 面板：`mcp-server/ui/shared-transition.ts` 实现成员与任务详情、筛选胶囊、列重排。滚动容器预留滚动条空间，CSS 与脚本共用 720px **看板容器**断点。归档可撤销，跨工作区不切板。
- 精简：移除未参与路由的模型文档探测、工具及预览，MCP 现为 56 项（4 预加载、52 按需）；旧头像绑定和上传 API 保留兼容。默认包仍为 `chibi-doll`，可在「外观与头像」直接选「原厂商 Logo（社区测试包）」1.0.0。
- 验证：`npm run build` 和四个隔离冒烟脚本通过；最终 `npm test` 常规与 `GIT_CONFIG_NOSYSTEM=1` 两种环境均为 38 个文件 / 823 项通过。另修复 Windows 并发释放唤醒锁误报，实测 100 条并发事件无遗漏或重复。

## v0.6.0 交付基线（历史记录）

- 工程根目录：`F:\Projects\agy-agent-team`（不是 Git 仓库）。从根目录运行 `npm test` 和 `npm run build`。源码在 `mcp-server/`；不要直接改 `dist/` 或宿主安装副本。
- 原始规格：`%USERPROFILE%\Downloads\agent-team-v0-6-0-spec(1).md`。若下载文件已移走，审阅包里的 `01-v0.6.0-spec.md` 是原文。工程根目录 `SPEC.md` 是早期设计，`docs/archive/` 是历史交接。
- 审阅包：`artifacts/agy-agent-team-v0.6.0-full-review.zip`（6,076,979 字节，209 项）。SHA-256：`4ad0fbdb0abf3643f49a6dd503ef1dd909039a3a6137c94aea202b6b11a39a97`。
- 包内 `project/` 是交付时的源码和产物快照，`02-REVIEW-MAP.md` 是分模块索引，`comparison/source.patch` 是 **0.5.2 → 0.6.0** 对照，不是待应用补丁。`evidence/RESULTS.md` 记录验证边界与失败尝试。网页无法读 ZIP 时，解压后使用 `browser/00-START.txt` 和 10 组文本。
- 安装目录：`%USERPROFILE%\.gemini\config\plugins\agent-team`。备份根：`%LOCALAPPDATA%\AgentTeam\backups\pre-0.6.0-20261212-213904`，含 `v0.5.2/` 和 `deployment-manifest.json`。21:41 备份后替换，保留原配置、唤醒及 41 个状态文件；23:02 再核对，31 个发布文件哈希均匹配。
- **隐私和回滚**：安装目录、备份可能含真实数据，不发给 Gemini。若用户要求回滚，先保护升级后新增的状态，不能直接用旧副本覆盖。

### v0.6.0 改动与回归入口

| 关注点 | 关键入口（相对 `mcp-server/`） |
| --- | --- |
| 日志批量预检、审查修订、复开、依赖、产物路径 | `src/journal.ts`、`src/task-view.ts`、`src/task-board.ts`、`tests/v060-board.test.ts` |
| 工作树归属、成员占用、合并预检、清理与 Diff | `src/worktree-merge.ts`、`src/ui/task-diff.ts`、`tests/v060-worktree.test.ts` |
| 项目模型隔离、Sidecar 正常完成和断连 | `src/external/config.ts`、`src/external/provider-settings.ts`、`src/runtime-control.ts`、`src/sidecar-web-bridge.ts` |
| 移除 Playbook、拆分 MCP 与运行时、缓存与产物投影 | `src/tools/`、`src/external/runtime*.ts`、`src/ui/snapshot.ts`、`tests/e2e-golden-lifecycle.test.ts` |
| 设置作用域、草稿保护、缓存展示与产物复制 | `ui/main.ts`、`ui/*-view.ts`、`tests/v060-ui.test.ts` |

约束：不新增 npm 运行时依赖；UI 不用 `innerHTML`、`outerHTML`、`eval`、`new Function`；`skills/agent-team/SKILL.md` 小于 10 KB。保留液态玻璃真折射、20px 外壳、简约实色及无障碍降级。

### v0.6.0 验证边界（历史数据，不是当前工作区结果）

- 工作区 `npm test` 36 个文件、805 项全部通过；`npm run build` 通过。隔离复测 `npm test -- --maxWorkers=5` 也全部通过，16 个构建产物逐字节一致。Node 26.13.0、npm 12.2.3、Git 2.56.0.windows.3。
- 首次隔离测试禁用了系统 Git 配置且采用默认并发，出现 squash 后状态差异和一项 5 秒超时。恢复 Git for Windows 默认配置并限制并发后通过；未单独确认根因。离线 `npm ci` 缺缓存，复测使用核对过版本和锁文件元数据的本机依赖副本。
- 安装副本已验证真正的 stdio MCP 握手、57 个工具（4 个预加载）、UI 资源、临时任务和 Sidecar 重放。Edge 沙盒验证了部分交互。未通过 `agy` CLI 严格校验；这些检查不等同于真实 Antigravity 会话或外部模型实测。

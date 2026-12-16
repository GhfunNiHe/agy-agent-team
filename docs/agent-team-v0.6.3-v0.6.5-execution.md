# Antigravity Agent Team｜v0.6.3 + A1 后续执行单

更新于 2026-12-13（北京时间）。**A1 已完成开发和隔离验收，尚未部署。A2 未开始。** 下一步由用户明确授权后执行 A2，只补现有实现缺少的部分。

| 核对对象 | 当前事实 | 使用方式 |
|---|---|---|
| 本机安装副本 | v0.6.3，13:02 用户验收通过，当时还没有 A1 改动 | 保留现状。旧安装的行为不能用于判定 A1 回归 |
| 当前开发工程 | 包版本仍为 v0.6.3，已包含 A1。交接记录载明 50 个测试文件、1,095 项通过，两套类型检查通过 | 从这个工作区接手。保留 A1 改动，不从旧压缩包或安装副本覆盖 |
| 验证边界 | A1 未构建、未运行实际冒烟、未做真实宿主或付费模型验收 | 发布前的 1,075 项及四组冒烟属于旧构建。不要用旧结果给新代码签收 |

以 [A1 交接与决定](<F:/Projects/agy-agent-team/docs/HANDOFF.md#L5-L31>)、[当前使用协议](<F:/Projects/agy-agent-team/README.md#L26-L31>)、现行源码及测试为准。[v0.6.3 发布验证记录](<F:/Projects/agy-agent-team/docs/v0.6.3-verification.md#L21-L61>)用于查找已做工作，其中原生提交的旧行为已由 A1 更新。编号沿用本执行单，不能与发布报告中的 P1-01 等编号直接对应。

## 1. 下一步与可复制的 A2 指令

| 步骤 | 范围 | 本次基线下的处理 |
|---|---|---|
| A1 · 已交付 | P0-1、P0-2 / R01–R06 | 保留行为并做回归，撤下旧开工指令。R03 已由用户定案 |
| A2 · 待授权 | P0-3～P0-5 / R07–R13 | 重点核对换人时的工作现场、工具权限及预算。多进程恢复和按原因续跑已有实现 |
| B · 后续 | P1-1～P1-5 / R14–R18 | 优先缩小列表和审批回包，保护当前任务指令。压缩、派工、唤醒只补剩余问题 |
| C · 后续 | P1-6～P1-8 / R19–R21 | 补合入结果、提醒文案和设置操作。沿用一次性预检确认 |
| D · 按需 | P2-1～P2-5 | 只处理点名的减法项目，已合并的代码不重做 |

**给编码 Agent 的 A2 指令**（用户明确授权后才执行）

```text
请阅读 @docs/agent-team-v0.6.3-v0.6.5-execution.md 第 2、3、6、7 节及 @docs/HANDOFF.md 开头的 A1 交接。
本轮只执行 A2（P0-3～P0-5，R07–R13）。使用当前 v0.6.3 + A1 开发工程，不覆盖已有改动。
先隔离测试环境并复跑 A1 保护用例。R03 已定案，不再询问，不改变新提交和历史待审的区别。
先查现成实现、依赖与成熟方案，列出已有保护、缺测试、确有缺口和需产品决策的事项。
已满足的只附证据，缺用例的只补测试，已复现的缺陷才做最小修复。不要擅改预算发放口径。
不使用子智能体，不新增运行时依赖，不动安装副本、用户配置、真实看板或备份。
不调用真实付费服务，不改版本、不发布、不部署。执行 A2 验收并按第 7 节交付，完成后停止，不自动进入 B。
```

## 2. 开工规则与复用要求

1. 先核对工程路径、版本及已有改动。交接时本目录没有 Git 元数据，按开工前文件内容或哈希核对本批差异。若已有 Git，先看工作区状态。不要初始化仓库或回退他人的修改。
2. **先调研成熟方案，避免重复造轮子。** 先查仓库共享函数、调用方、测试与最新交接，再查 Node.js、浏览器、Git、宿主和已安装 SDK 对应版本的公开能力。仍有缺口时查官方文档与维护中的开源实现，核对版本、许可证、体积和维护成本。不能联网时写明核查范围。
3. 开工前按同一机制合并报告一行 `任务编号｜查过的实现或来源及版本｜直接复用 / 局部扩展 / 最小自研｜缺口与验证用例`。选择自研须指出最接近方案缺少哪项能力。纯文案或删除项核对既有交互约定和测试即可。
4. 保留原生 TypeScript + DOM、UI 零 `innerHTML` / `outerHTML`、零新增运行时依赖、四个预加载任务工具。保留 Liquid Glass 的折射、模糊、高光、无障碍降级及既有宽窄屏行为。
5. 保留追加日志、跨进程锁、版本条件更新、只读限制、写域、模型授权与脱敏。读旧日志不改写，不能降低验证或清理条件。计划批准只生成任务，手动合入开关只控制显隐并默认关闭。
6. 限定本批改动范围。已有用例直接复跑，只有缺陷才需先复现失败再修复。不要删断言、放宽超时、重搭整套测试或为完成清单重复改代码。

## 3. A 批｜A1 已验收，A2 只补缺口

### A1 · P0-1、P0-2 已完成，保留为回归要求

**R03 已由用户确认，保持“进行中”，明确交给队长。** 队员写完工作，但当前入口叫不来必需的审阅员时，看板保持“进行中”。队员把尚未登记的成果补记一次，告诉队长后停止。工作文件保留，依赖这项工作的队友继续等待。这个提示要求队员交接，不能假定系统已自动通知队长。

| 场景 | 必须保持的结果 |
|---|---|
| 新的原生 MCP / CLI 完成请求，需要自动审阅但当前入口没有执行器 | `completeTaskWithGate` 在验证前返回 `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`、`retryable: false`。本次拒绝不改 `in_progress`、负责人、修订、已有证据和日志，不执行验证命令 |
| 队员收到上述提示 | 重读最新版本，只把未登记的进展和路径用 MCP `edit` 或 CLI `--board progress` 补存一次。保存成功才产生该次更新。保存失败也停止，向 Lead 报告任务 ID、最新版本、路径及错误。不重发 `complete`、不换入口碰运气、不自行关闭审阅 |
| Lead 接到未提交任务 | 核对实际文件和证据，使用已授权且能发起审阅的路径接手。没有可用路径就报告阻塞，不能直接给进行中的任务写通过判决 |
| 已经提交的历史待审任务 | 保持 `accepted: false`。确认无活跃审阅员、独立核实交付后，Lead 可按最新修订调用 `action: review`。不得倒改历史日志 |
| 有执行器的外部成员，或未配置审阅模型、有效轮数为 0 | 前者正常送审。后两者按原规则验证完成，不虚构审阅结论 |

- **P0-1 / R01–R03** 复用 `isTaskAccepted`、`taskReady` 和共享完成入口。待审、返工或过期结论不能放行下游领取、恢复、完成、归档或任务合入。成员空闲不代表验收。当前修订明确通过后只发一次最终完成通知。
- **P0-2 / R04–R06** 只接受正常结束且首个非空行有明确通过判词及说明的最终答复。拒答、冲突、截断、异常不得通过。保留只读独立审阅、作者/验证/审阅证据分列、实质编辑先复开、迟到判决无效。确认审阅员失联才转人工并提醒一次，读板不自动启动模型。

核对 [完成前检查](<F:/Projects/agy-agent-team/mcp-server/src/external/completion-gate.ts#L118-L139>)、[验收与判词](<F:/Projects/agy-agent-team/mcp-server/src/task-completion.ts#L52-L164>)、[双入口交接测试](<F:/Projects/agy-agent-team/mcp-server/tests/mcp.test.ts#L1078-L1126>)、[历史待审兼容](<F:/Projects/agy-agent-team/mcp-server/tests/v063-review.test.ts#L297-L385>)。

### A2 · 仅核对重派、恢复和预算的剩余差距

先区分两个动作。**继续原任务**是在同一提示窗口里加额度。**换人重试**会创建新成员和新提示，原成员设置过的上限与剩余额度可能不同。把两种动作混在一起测试会得到错误结论。

#### P0-3 · 换模型和工作树交接（部分已实现）

**保留**　原地换模、按任务移交、旧负责人存活检查、可接管的原树租约、保留同成员其他任务、启动失败转中断、按成员工作树读取未提交差异。不要重写这些流程。

- **R07 工作现场**　在临时 Git 仓库分别验证脏树、已提交但未合入、旧进程仍活跃或不确定、同成员另有任务、替补启动失败。可安全接手时看得到原成果。无法确认现场时不能静默换到主区或新空树。确认失败不得改动主区文件、索引或 HEAD。已提交的改动要用提交差异或预检核对，不能凭“没有未提交变更”断定没有成果。
- **R08 权限与上限**　分别检查原成员记录可用、仅剩跨进程执行证据、失败后重试。核对只读、允许工具、工作区类型、显式轮数、Token 与美元上限是否可还原。用可写新模型接替只读旧成员，验证有效权限不会无意扩大。信息不足时给出可执行的接管说明，不能把未知写成“已继承”。
- **只补已证实的缺口**　现有重派优先取原成员配置的上限，并未在这里扣掉上次消耗。先验证实际发给新成员的预算，再按 P0-5 单列结论。不要把旧版“必定丢工作树和预算”的复现当成本版结论。

定位见 [重派前检查](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L2052-L2222>)、[重派参数及失败处理](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L2241-L2345>)、[差异来源](<F:/Projects/agy-agent-team/mcp-server/src/ui/task-diff.ts#L364-L395>) 和 [面板重试入口](<F:/Projects/agy-agent-team/mcp-server/src/tools/ui-controls.ts#L258-L284>)。

#### P0-4 · 暂停、恢复和多进程归属（已有保护，回归优先）

- **R09 按原因恢复**　同一成员同时有轮次、验证失败和审阅耗尽的任务。加轮次仅恢复对应的暂停任务，验证失败计数不清零。Token、费用、摘要重试和断线恢复分别验证。
- **R10 版本与分页**　已有稳定任务引用和按负责人、版本、原因复核的逻辑。复跑 101 项跨页、旧暂停记录、换人、依赖复开以及恢复时任务版本变化的用例。不得对正在缩小的列表沿用旧偏移。
- **R11 实例归属**　核对同板双进程、同名成员不同代次、过期心跳、损坏记录、进程确已终止、原生成员。观察者不得接管活跃或归属不明的任务。沿用历史记录兼容路径，不能根据一张旧头像开放续跑。

复用 [暂停与恢复](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3198-L3292>)、[恢复事务](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L4370-L4459>) 和 [生命周期测试](<F:/Projects/agy-agent-team/mcp-server/tests/v063-lifecycle.test.ts#L351-L953>)。通过的场景只交付结果，不再开发第二套恢复逻辑。

#### P0-5 · 费用和预算（现行规则已实现，两项差异需单列）

| 操作 | 现行规则 | A2 如何处理 |
|---|---|---|
| 继续当前提示 | `prompt_usage` 记录当前提示，`usage` 记录累计用量。加轮次不重置 Token 或美元。额外额度须显式授予 | R12 回归。保留按提示分账、按请求模型归集、缓存与摘要计量 |
| 新提示或换人重试 | 新提示开新窗口。换人可继承原来显式配置的上限，和只转剩余额度有区别 | R08、R12 联测。报告实际行为与旧目标的差额，不擅改为跨任务共享总预算 |
| 未知价格且设置美元上限 | 有配置单价时可估算。无价且响应也未提供可用费用时，首个可判断响应后阻塞，首个请求仍可能收费 | R13 核对阻塞时点和提示。保留原“调用前拒绝”的更严目标作为待定策略，不把它当作已实现 |

- **R12 算清重试成本**　例如上限 4,000 Token，已用 3,000。分别记录原地切模、同提示继续、换人重试的剩余额度。只转剩余时为 1,000，新提示按原限额时为 4,000。新旧策略的用户影响要写清。普通两次各 4,910 加一次摘要 1,210 的模拟总量应为 11,030。覆盖摘要失败但供应商已报用量、溢出重试和模型切换，不能漏记或重复记。
- **R13 计价依据**　分别使用配置费率、供应商直接报价、明确零价和价格未知的离线夹具。检查实际请求次数、是否阻止下一次请求、UI 是否把未知当免费。若需改成无价一律禁止首个请求，先说明会影响仅在响应中报价的供应商。

**建议的默认处理**　先保留已验收的按提示计量和未知价处理。若确有额外开销，优先让用户在重派前看见新窗口的额度，或在无价时改用 Token 限额。涉及额度重分配或改变首个请求能否发送的产品决策单列，不阻塞其他已授权的缺陷修复。

依据见 [预算规则](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime-usage.ts#L137-L231>)、[重派发放上限](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L2291-L2311>)、[提示窗口重置](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3515-L3518>)、[现行预算用例](<F:/Projects/agy-agent-team/mcp-server/tests/v063-budget-usage.test.ts#L371-L599>)。

## 4. B 批｜先做有实际收益的节流和交接

建议先做 P1-1 和 P1-4。P1-2、P1-3、P1-5 已有主要实现，按下面的边界复验后再决定是否改动。

### P1-1 · 列表与审批回包（仍有明确优化空间）

**R14**　A1 已省略重复的作者说明，但列表仍可能带上完整 `output`、`handoff.from_output`、审阅说明和验证信息。批准计划仍会返回整份计划。只收窄面向模型的列表和审批成功回执，保留 ID、修订、归属、`accepted`、是否就绪、阻塞原因、产物引用和有界摘要。完整详情仍能通过 get 获取，审批前允许读完整草稿。内部视图、CLI 兼容、UI 和日志不能一起裁掉。

用同一份数据测修改前后 JSON 字节数。测试 50 项各 4,096 个 ASCII 字符输出，以及 20 项各 1,000 字符描述的审批成功回包。以当前 A1 工作区实测数为基准，原目标为两项各减少至少 80%。另测中文、emoji、分页、长交接和空输出。数据量减少不能直接换算为账单降幅。

定位见 [列表去重](<F:/Projects/agy-agent-team/mcp-server/src/task-board.ts#L572-L614>)、[任务视图](<F:/Projects/agy-agent-team/mcp-server/src/task-view.ts#L290-L307>)、[计划视图](<F:/Projects/agy-agent-team/mcp-server/src/task-view.ts#L620-L644>) 和 [审批结果](<F:/Projects/agy-agent-team/mcp-server/src/task-board.ts#L1238-L1244>)。

### P1-2 · 上下文压缩（主问题已处理，复核统计与长摘要）

**R15**　当前已把摘要写回运行中的历史与后续提示使用的历史，另有小窗口上限、配对和摘要计费保护。连续捕获三次请求，确保原文不回流、摘要不重复、新指令仍在。复跑 16K 短提示、连续压缩、溢出重试和工具配对。不要再加一套摘要切点系统。

剩余检查两处。压后长度估算是否仍引用压前 Usage。较长中文摘要是否使整条事件变成 `truncated`。先用固定夹具重现，若成立只修统计或保留必要的摘要事件元数据，不扩大日志正文。

定位见 [历史更新](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3027-L3078>)、[事件长度保护](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L670-L679>)、[长度估算](<F:/Projects/agy-agent-team/mcp-server/src/external/compaction.ts#L167-L190>) 和 [压缩结果](<F:/Projects/agy-agent-team/mcp-server/src/external/compaction.ts#L379-L411>)。

### P1-3 · 自动领单与返工（补异常分类）

**R16**　已跨页找候选，通知失败会按负责人和版本尝试中断、提醒 Lead 并停止继续领单。返工已有独立交接路径。复跑候选第 21、101 项、私信额度已满、投递失败和换人竞争。重点检查领取阶段的宽泛捕获，只有明确输掉领取竞争才能继续。持久化未确认时先重读。中断补偿失败或返回空时，不得向 Lead 宣称已中断。

定位见 [自动领单](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3743-L3804>) 和 [返工补偿](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3927-L3982>)。

### P1-4 · 交接目标与产物来源（仍需处理）

**R17**　前任摘要与全部文件名仍排在新任务前面，拼接后才截断。优先给本次任务、验收条件和纠偏提示留空间，余量放近期进度、少量路径和省略数量。用 180 个长路径验证当前指令完整。来源缺失要明确说明。

同轮仍限制 8 条路径并去重。复开时应能查旧引用。先重现旧 8 条占满后新一轮无法登记的情况，再做显式替换，不能静默清空。区分来源成员、修订、独立树与主区。路径登记不等于文件传输或已合入。

定位见 [拼接和截断](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L2494-L2513>)、[前任摘要](<F:/Projects/agy-agent-team/mcp-server/src/external/runtime.ts#L3680-L3692>) 和 [产物合并](<F:/Projects/agy-agent-team/mcp-server/src/task-board.ts#L766>)。

### P1-5 · 唤醒（复用现有健康检查，补体检说明）

**R18**　已有消费者心跳、最近确认与失败、积压和未确认事件，降级时回到有界等待。优先让体检页复用现有结果，区分已启用、运行通道在线、最近投递成功或失败。不要另造健康文件或无限重试。复验消费者失活、连续三次失败、重启、合批、跨板隔离、主动求助及一次最终提醒。确认事件送达不能写成用户已读。

定位见 [消费健康](<F:/Projects/agy-agent-team/mcp-server/src/wake-queue.ts#L324-L426>)、[等待与回退](<F:/Projects/agy-agent-team/mcp-server/src/tools/member-tools.ts#L298-L355>) 和 [现有体检](<F:/Projects/agy-agent-team/mcp-server/src/doctor.ts#L165-L196>)。

## 5. C 批与 D 批｜只补未解决的问题

### P1-6 · 工作树合入（确认机制已实现，补结果表达）

**R19**　沿用五分钟、单次使用的任务确认。已有看板、任务修订、成员代次、工作树、两端 HEAD、策略与写域绑定，仓库互斥后重读。任务级入口继续要求已验收，保留独立的仓库级人工入口。不要再加第二种确认令牌。

当前 Squash 未提交时已有文字提示，但也返回 `merged: true`。保留既有字段，补充可区分“仅暂存、已提交、明确失败、结果待核实”的结果信息。超时后先核实主区、索引和提交，禁止自动重试或强制回滚。用临时 Git 仓库覆盖预检后版本变化、过期、重复确认、脏树、冲突、越界、正常 Merge 和仅暂存的 Squash。

复用 [一次性确认](<F:/Projects/agy-agent-team/mcp-server/src/worktree-confirmation.ts#L13-L94>)、[合入执行](<F:/Projects/agy-agent-team/mcp-server/src/worktree-merge.ts#L684-L715>)、[面板反馈](<F:/Projects/agy-agent-team/mcp-server/ui/worktree-controls.ts#L258-L287>) 和 [工作树回归](<F:/Projects/agy-agent-team/mcp-server/tests/v063-worktree.test.ts#L304-L641>)。

### P1-7 · 提醒和统计（保留既有交互，只纠正误导）

| 当前 | 本批要改 | 验收 R20 |
|---|---|---|
| 告警按钮写“去放行”，点击进入详情 | 普通提示写“查看原因”，确需授权时说明去哪里确认 | 不能把写域告警一概说成已拦截 |
| “查看并批准”“批准后开始执行” | 改为“查看计划”，说明回 Lead 对话确认，批准只创建任务 | 能核对修订、依赖、验证和审阅要求。预览有省略时提示查看完整草稿 |
| 忽略范围只靠悬停提示 | 折叠态按钮直接写“忽略全部”，展开态保留“忽略” | 折叠态忽略当时全部，展开态只忽略指定单条，新修订能重新提示。原有行为断言必须保留 |
| 合入开关说“自动验收并合入” | 改为“默认隐藏，合入需要明确确认” | 开关只控制显隐，不执行 Git 操作 |

动态续跑额度、按阻塞原因显示操作、首次审阅通过不计返工、费用不完整时按 Token 展示份额已有保护。复跑现有测试，发现偏差才修。

定位见 [提醒](<F:/Projects/agy-agent-team/mcp-server/ui/attention.ts#L90-L137>)、[忽略按钮](<F:/Projects/agy-agent-team/mcp-server/ui/chrome-view.ts#L196-L226>)、[计划抽屉](<F:/Projects/agy-agent-team/mcp-server/ui/drawer-view.ts#L528-L557>) 和 [手动合入偏好](<F:/Projects/agy-agent-team/mcp-server/ui/task-board.html#L136-L142>)。

### P1-8 · 设置（只优化操作，保留草稿隔离）

**R21**　将“保存策略”放到高级折叠区外，保持“勾选只改草稿，点击保存才提交”。根据生效策略显示次数与轮数。新增模型可选只读、编码、自定义快捷组合，保留已保存的选择和授权边界。改变现有默认工具组合前单列影响。复跑全局与项目草稿、切板、晚到响应、仅提交改动字段及既有工具回显的测试。

复用 [作用域草稿](<F:/Projects/agy-agent-team/mcp-server/ui/runtime-policy-view.ts#L57-L100>)、[策略布局](<F:/Projects/agy-agent-team/mcp-server/ui/task-board.html#L173-L211>) 和 [工具选择](<F:/Projects/agy-agent-team/mcp-server/ui/model-settings.ts#L270-L273>)。

### D 批 · 只做用户点名的减法

| 编号 | 已有能力与剩余事项 |
|---|---|
| P2-1 | 检查 [任务参数](<F:/Projects/agy-agent-team/mcp-server/src/tools/board-tools.ts#L12-L60>) 和 [成员参数](<F:/Projects/agy-agent-team/mcp-server/src/external/team-tools-bridge.ts#L86-L115>)。按角色精简无效筛选、创建参数和重复提示，不能删除实际用于恢复的筛选、服务端权限校验或 A1 防重试说明 |
| P2-2 | [共享完成入口](<F:/Projects/agy-agent-team/mcp-server/src/external/completion-gate.ts#L91-L184>) 已合并验证并按真实阈值提示。仅核对队友私信与 Lead 汇报职责、[临时板参数](<F:/Projects/agy-agent-team/mcp-server/src/tools/member-tools.ts#L218-L254>) 的静默忽略问题。保持返工通知独立 |
| P2-3 | 自定义状态根已贯穿相关模块。旧未用声明清单作废，以当前编译器诊断和调用方为准。仅清理确认无引用的符号，另核对任务容量与列表截断提示 |
| P2-4 | 可折叠 [ZIP 头像导入](<F:/Projects/agy-agent-team/mcp-server/ui/avatar-settings.ts#L188-L211>)，简化紧凑显示偏好。保留当前头像、绑定、导入校验及恢复自动模式 |
| P2-5 | 暂缓多级管理 Agent、投票、向量记忆、重型状态机、新特效和无人确认的合入回滚。本项不产生代码 |

## 6. 验收入口与命令

从工程根目录执行。先隔离外层测试进程的临时用户目录、临时项目及浏览器配置，确保不读写真实最近看板、配置和安装副本，测试入口未指向已安装插件。沿用本地模拟模型与投递器。仅在获准的开发副本构建。

```powershell
# A2 开工前先复跑 A1 交接命令。mcp 会匹配 mcp-server 下全部路径，按实际全量结果记录
npm test -- task-board v060-board journal v050-m2 mcp external-runtime ui-snapshot e2e-golden-lifecycle

# 下列为按需聚焦命令。使用具体文件名，避免 mcp 单词造成误匹配
# A1 保护 R01–R06
npm test -- v063-review.test.ts mcp.test.ts external-runtime.test.ts v060-board.test.ts v063-ui.test.ts e2e-golden-lifecycle.test.ts
# A2 R07–R13
npm test -- v063-worktree.test.ts v063-lifecycle.test.ts v063-runtime-control.test.ts v063-budget-usage.test.ts m2-features.test.ts m1-runtime-gates.test.ts external-runtime.test.ts v050-m1.test.ts
# B R14–R18
npm test -- task-view.test.ts mcp.test.ts v060-board.test.ts v061-artifacts.test.ts v050-m1.test.ts v050-m2.test.ts v063-budget-usage.test.ts v063-lifecycle.test.ts v063-review.test.ts transcripts.test.ts wake-queue.test.ts team-wake-sidecar.test.ts m1-runtime-gates.test.ts
# C R19–R21
npm test -- v063-worktree.test.ts worktree-preference.test.ts v063-panels.test.ts v063-settings.test.ts v063-ui.test.ts v052-polish.test.ts v061-forms.test.ts v051-ux.test.ts sidecar-web-ui.test.ts

# 各开发批次收尾。A2 还要回归 R01–R13
npm run typecheck
npm test
npm run build

# 本次构建成功后按相关模块做隔离冒烟。C 批执行全部四组
node scripts/smoke-team-lifecycle.mjs
node scripts/smoke-settings-panel.mjs
node scripts/smoke-shared-transition.mjs
node scripts/smoke-avatar-panel.mjs
```

每条命令单独核对退出状态。后三项需要 Edge，可用 `EDGE_PATH` 指定，浏览器冒烟建议串行。不能使用旧构建代替新构建，也不能用语法检查代替冒烟。若 A1 保护用例失败，先报告可重复的差异并定位原因，不要在失败基线上扩大施工范围。

## 7. 停止与交付

只执行获授权的批次，结束后停止。不擅自改安装副本、真实数据、全局配置或外部服务。出现覆盖他人修改、破坏旧日志兼容、扩大权限或改变已确认产品规则的风险时，仅暂停相关事项。保留本批可独立撤销的差异，不清空日志或整目录回滚。

```text
当前工程基线 / 本批范围 / 未启动阶段
编号 | 已有保护 / 仅补测试 / 已修复 / 待决策 / 未验证 | 复用来源 | 实际缺口 | 文件与用例
证据：复现条件、修复前后行为、命令及退出码、通过/失败/跳过数、未跑原因
预算：分别列出本次提示、累计、原地切换、重派、续跑及未知价格的实际行为
兼容：旧日志、工具契约、工作树、现有配置、草稿和回退范围
用户能感受到的变化、尚存风险及建议。区分工程测试通过、构建、部署和真实宿主验收
```

## 附录｜设计取舍依据（不要求移植依赖）

- [DeepSeek Harness 官方团队](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/agent-team/README.zh.md)：共享任务板与消息分工，版本化归属；保留本项目独立工作树能力。
- [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai) 与 [pi-agent-core](https://github.com/earendil-works/pi/tree/main/packages/agent)：以本项目锁定的 1.8.0 行为为准，区分请求上下文、原始记录和供应商用量。
- [DSH 社区团队](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/usage.md)：借鉴明确的交付结论、重派交接和审批前不执行，不移植整套任务分类。
- [Claude Agent Teams](https://code.claude.com/docs/en/agent-teams.md)：借鉴完成前拦截、独立上下文和消息交付反馈，不照搬宿主专属接口。

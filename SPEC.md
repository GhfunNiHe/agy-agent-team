# DeepSeek Harness 智能体团队（Agent Team）移植到 Google Antigravity 开发设计文档

> **文档用途与执行边界（必读）**：
> - **开发执行者**：本文档面向 **DeepSeek Harness（`dsh`）** 编写，可直接交给 DeepSeek Harness（单 Agent 或开启 DSH 内置智能体团队并行开发）阅读并执行编码、测试与本机 `agy` CLI 实时校验安装。
> - **目标运行宿主**：本项目产出的是运行在 **Google Antigravity（App / CLI / IDE）** 上的标准插件（Plugin），且开发机已安装 `agy`，每完成一个阶段即可当场用 `agy plugin validate . --strict` 与 `agy plugin install .` 加载到 Antigravity 实测。
> - **严格隔离约束**：请 DeepSeek Harness **切勿**按自身的 Cordis 插件体系开发（不要创建 `cordis.patch.yml`，不要依赖 `@deepseek-ai/dsh-*` 运行时，不要套用 `cordis-plugin-development` 规范）；所有清单、配置、Skill、Subagent、Hook 与 MCP Server 均必须严格遵循本文档定义的 **Google Antigravity Plugin 规范**。

## 1. 调研背景与移植目标

### 1.1 DeepSeek Harness 智能体团队的三种生态形态

经对 [DeepSeek Harness 官方仓库](https://github.com/deepseek-ai/deepseek-harness) 及其插件生态调研，DeepSeek Harness 中的“智能体团队”包含一个**官方内置核心**与两个代表性**社区插件**：

| 方案来源 | 核心定位 | 架构特点 | 移植优先级 |
| :--- | :--- | :--- | :--- |
| **官方内置**：[`@deepseek-ai/dsh-agent-team`](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/agent-team/README.zh.md) + [`@deepseek-ai/dsh-tool-agent-team`](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/tool-agent-team/README.zh.md) | 基于现有 Subagent 树的持久化共享任务板 | 一棵树一套身份、Append-only 持久日志、CAS 乐观锁、DAG 依赖、`write_scopes` 写入重叠提示、仅 4 个任务工具 + 1 段统一 `team:policy` 提示词 | **Phase 1（核心基线）** |
| **高星社区插件**：[`NanmiCoder/dsh-agent-teams`](https://github.com/NanmiCoder/dsh-agent-teams) | 面向复杂交付的全功能团队编排插件 | 14 个协作工具、先规划后审批（Plan-before-execution）、Worker Handoff 进度交接、Quality Gates 质量门禁、实时任务板 UI | **Phase 2（增强扩展）** |
| **异构多模型插件**：[`limuyang2/agent-team`](https://github.com/limuyang2/agent-team) | 独立 Root Agent 异构模型团队工作台 | 每个成员独立模型/Provider/Skills/MCP/权限，共享工作区但隔离会话上下文 | **Phase 1.5（通过 `pi-ai` + `pi-agent-core` 融入）** |

### 1.2 为什么要在 Antigravity 上移植（与原生能力的关系）

Google Antigravity 已原生具备丰富的多智能体能力（详见 [Custom subagents](https://antigravity.google/docs/subagents/) 与 [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows/)）：

- **原生自定义子智能体（Custom Subagents）**：通过 `invoke_subagent`、`define_subagent`、`send_message`、`manage_subagents` 实现异步并发子代理、上下文隔离、自动唤醒 Idle 子代理（保留上下文），以及 `inherit` / `branch`（Git worktree） / `share` 三种工作区模式。
- **原生多智能体编排器**：`/swarm`（共享消息板 + `@mention`）、`/teamwork`（长周期里程碑 + 审计门禁）、`/boost`（深度推理迭代验证）、`/run-workflow`（Python 脚本编排 `parallel()` / `pipeline()`）。

**两大核心缺口**：
1. Antigravity 原生缺少 DeepSeek Harness 官方 `dsh-agent-team` 提供的**轻量级、结构化、带 CAS 版本控制、显式 DAG 依赖与 `write_scopes` 冲突预警的持久化共享任务板**。
2. Antigravity 原生模型选择器仅支持 Google Gemini 与 Anthropic Claude 系列，**无法直接将用户自定义的 OpenAI / OpenAI Responses / Anthropic / Gemini / DeepSeek / Ollama 等第三方模型纳入团队成员**。

### 1.3 第三方模型接入方案调研与选型结论

| 候选项目 / 技术路线 | 实现原理 | 优缺点评估 | 集成建议 |
| :--- | :--- | :--- | :--- |
| **[`earendil-works/pi`](https://github.com/earendil-works/pi)**（[`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) v1.8.0 + [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core)，MIT） | 纯 TypeScript 多协议 LLM 适配层 + 轻量有状态 Agent Loop（仅 2 个依赖） | **与 DeepSeek Harness 本身同源**（DSH 的 `llm-pi-ai` 直接基于 `pi-ai 1.8.0`）；原生支持 OpenAI、Anthropic、Google Gemini 及任意 OpenAI-compatible 端点；支持工具并发执行、Steering 消息注入与成本统计；直接 `npm install` 嵌入 MCP Server | **强烈推荐直接融入（核心引擎）** |
| **[`WhiteBr1ck/agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools)**（MIT） | Antigravity 2.0 本地界面增强插件；其 `Subagents (Powertools)` 功能通过 **MCP 外部子代理** + **四协议自定义 Provider**（OpenAI、OpenAI Responses、Anthropic、Gemini）委派本地仓库任务 | 验证了“MCP 外部子代理”路线在 Antigravity 上零补丁、免升级失效的可行性；但项目本身强耦合于 Antigravity 桌面端调试接口与 UI 增强，体积重 | **借鉴架构与配置范式，不整包引入** |
| **本地代理 / 二进制补丁类**（如 [`vahapogut/antigravity-add-model`](https://github.com/vahapogut/antigravity-add-model/blob/main/README.md)、[`vahapogut/free-antigravity-cli`](https://github.com/vahapogut/free-antigravity-cli)、[`Jev-AnityG-Mode`](https://github.com/trytotest13/jev-anityg-mode-antigravity-custom-model)） | 拦截 Cloud Code API 或修改 `app.asar` / `agy.exe` 注入自定义模型列表 | 可让原生主对话直接选第三方模型，但每次 Antigravity 更新易失效，且无法作为标准 Antigravity Plugin 分发 | **不推荐融入本插件** |

### 1.4 目标交付形态

采用 **Google Antigravity 标准插件（Plugin）** 形态交付（遵循 [Build plugins](https://antigravity.google/docs/build-plugins/) 规范），由以下模块组成，可在 Antigravity App、Antigravity CLI 与 IDE 扩展中跨端复用：

1. **Local Stdio MCP Server（TypeScript / Node.js）**：
   - **任务板引擎**：移植 `@deepseek-ai/dsh-agent-team` 领域引擎与 4 个核心任务工具（`"eager": true`）。
   - **第三方模型外部成员引擎**：直接嵌入 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`，允许用户配置 OpenAI / OpenAI Responses / Anthropic / Gemini / OpenAI-compatible（DeepSeek、GLM、Kimi、Ollama 等）模型作为**外部团队成员（External Teammates）**，在进程内直连同一个 `TaskBoard` 实例与工作区工具，与 Antigravity 原生子代理混编协作。
2. **Agent Skill（`skills/agent-team/SKILL.md`）**：移植 `@deepseek-ai/dsh-tool-agent-team` 的统一 `team:policy` 协作协议，支持 `/agent-team` 斜杠命令触发与语义自动加载。
3. **Custom Subagents（`agents/*.md`）**：提供标准化的原生子代理角色模板（`team-worker`、`team-reviewer`），支持按角色配置 `model` 层级（`inherit` / `flash` / `pro`）、工具白名单与沙箱策略。
4. **Lifecycle Hooks（`hooks.json`，Phase 2 / 2.5）**：利用 `PreToolUse` / `PostToolUse` / `Stop` 实现原生子代理的写入范围审计与实时活动状态追踪。
5. **MCP Apps（`ui://task-board`，Phase 2 / 2.5）**：基于 [Antigravity MCP Apps](https://antigravity.google/docs/mcp-apps/) 提供 Swarm 风格像素 AI 娘化拓扑图、实时动效与任务板侧边栏视图，CLI 端自动降级为紧凑 JSON。

## 2. DeepSeek Harness 到 Antigravity 架构映射

| 维度 | DeepSeek Harness (`dsh-agent-team`) | Google Antigravity 移植方案 | 差异与适配要点 |
| :--- | :--- | :--- | :--- |
| **原生团队成员创建** | `subagent` / `subagent_fork` | `invoke_subagent` / `define_subagent` | Antigravity 原生子代理使用 Gemini / Claude，支持最高 10 层嵌套与 `inherit`/`branch`/`share` 工作区 |
| **第三方模型成员创建** | `llm-pi-ai` 多 Provider 路由（如 `limuyang2/agent-team`） | MCP 工具 `team_external_spawn`（内嵌 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`） | 支持 OpenAI、OpenAI Responses、Anthropic、Gemini 及兼容端点；外部成员与原生子代理共享同一任务板与工作区 |
| **成员发现与控制** | `list_agents` / `interrupt_agent` | 原生：`manage_subagents`；外部：`team_external_status` / `team_external_kill` | 外部成员支持通过 `AbortController` 优雅中断与状态回收 |
| **成员间通信与唤醒** | `send_message` + `wait_agent` | 原生：`send_message`；外部：`team_external_message`（基于 `pi-agent-core` Steering 队列） | Antigravity 无 `wait_agent`，通过异步回调 + 显式消息驱动；外部成员空闲时可随时被唤醒且保留历史上下文 |
| **工作区模式** | 共享同一本地目录 | 原生默认 `inherit`（可选 `branch` Git worktree）；外部成员支持共享工作区或可选独立 `git worktree` | 混合团队默认共享同一工作区并依靠 `write_scopes` 划分写入边界 |
| **领域服务与存储** | Cordis Service (`ctx.agentTeams`) + Lead Session Journal | Local Stdio **MCP Server** + `.agent-team/<board-id>/journal.jsonl` | 文件锁 + 内存串行队列保证多原生子代理与多外部成员并发操作 CAS 绝对原子 |
| **任务板工具** | `team_task_create/get/list/update` | MCP Server 暴露同名 4 工具（`"eager": true`） | 外部成员在进程内直接挂载同一套 4 个工具定义，零序列化额外开销 |
| **协作策略提示词** | 动态注入 `team:policy`（Lead 与成员一致） | `skills/agent-team/SKILL.md`（原生与外部成员共享同一份协议文本） | 最大化原生与第三方模型的 KV Cache 前缀复用 |

## 3. 目标 Antigravity 插件目录结构

请 DeepSeek Harness 在目标仓库根目录按如下结构初始化插件（严格遵循 [Antigravity Build plugins](https://antigravity.google/docs/build-plugins/) 与 [Custom subagents](https://antigravity.google/docs/subagents/) 发现规范）：

```text
antigravity-agent-team/
├── plugin.json                         # Antigravity 插件清单
├── mcp_config.json                     # 本地 Stdio MCP Server 声明（使用 ${PLUGIN_ROOT} 与 eager 配置）
├── hooks.json                          # 生命周期钩子（写入审计 + 原生子代理活动追踪）
├── package.json                        # 依赖 @modelcontextprotocol/sdk, @earendil-works/pi-ai, @earendil-works/pi-agent-core
├── tsconfig.json
├── skills/
│   └── agent-team/
│       └── SKILL.md                    # 核心协作协议（对应 DSH team:policy + 外部成员调度说明）
├── agents/
│   ├── team-worker.md                  # 通用执行成员（原生 Antigravity 子智能体）
│   └── team-reviewer.md                # 只读审查/验证成员（原生 Antigravity 子智能体）
├── examples/
│   └── models.example.json             # 第三方模型配置文件示例（OpenAI/Anthropic/Gemini/DeepSeek/Ollama）
├── scripts/
│   └── pixelize-avatars.mjs            # 原图一键转 64x64 透明像素 PNG + 生成 avatars.json
├── mcp-server/
│   ├── src/
│   │   ├── index.ts                    # MCP Server 入口：注册任务板 4 工具 + 外部成员 5 工具 + UI 快照工具
│   │   ├── types.ts                    # 任务、事件、错误码与外部成员类型定义
│   │   ├── task-board.ts               # CAS 变更逻辑、DAG 校验、权限校验与就绪推导
│   │   ├── task-view.ts                # 纯函数：任务就绪性计算与 write_scopes 重叠检测
│   │   ├── journal.ts                  # Append-only JSONL 持久化、文件锁与串行事务队列
│   │   ├── projection.ts               # 从日志重放派生状态与损坏检测
│   │   ├── external/
│   │   │   ├── config.ts               # 加载并校验 models.json（支持环境变量解析 API Key）
│   │   │   ├── model-factory.ts        # 基于 @earendil-works/pi-ai 构造四协议自定义 Model 实例
│   │   │   ├── workspace-tools.ts      # 给外部成员提供的安全工作区工具（read/write/edit/bash + 路径越界拦截）
│   │   │   ├── team-tools-bridge.ts    # 将 TaskBoard 的 4 个方法直接桥接为 pi-agent-core Tool
│   │   │   └── runtime.ts              # 基于 @earendil-works/pi-agent-core 管理外部成员生命周期、Steering 与活动状态
│   │   ├── hooks/
│   │   │   ├── check-write-scope.ts    # PreToolUse 写入范围越界审计钩子
│   │   │   └── track-activity.ts       # PreToolUse/PostToolUse/Stop 原生子代理活动状态采集钩子
│   │   └── ui/
│   │       ├── snapshot.ts             # 聚合任务板 + 拓扑节点 + 边 + 活动状态 + Base64 像素素材
│   │       └── task-board.html         # MCP App (ui://task-board) Swarm 像素娘化拓扑图与任务板单页应用
│   └── tests/
│       ├── task-board.test.ts          # CAS、DAG、权限、上限、墓碑单元测试
│       ├── task-view.test.ts           # write_scopes 规范化与重叠计算测试
│       ├── journal.test.ts             # 持久化、重启恢复、并发锁与损坏恢复测试
│       └── external-runtime.test.ts    # 多协议配置解析、Mock LLM 工具调用与并发任务认领测试
└── README.md
```

### 3.1 `plugin.json` 规范

```json
{
  "$schema": "https://antigravity.google/schemas/v1/plugin.json",
  "name": "agent-team",
  "displayName": "Agent Team (DSH Task Board + Multi-Provider)",
  "version": "0.1.0",
  "description": "Persistent shared task board with CAS revisions, DAG dependencies, write-scope overlap detection, multi-protocol external teammates (pi-ai), and Swarm pixel-avatar topology UI.",
  "suggestedPrompts": [
    "/agent-team 拆分当前需求为并行任务，使用原生子代理和自定义第三方模型成员协同开发并审查"
  ]
}
```

### 3.2 `mcp_config.json` 规范

遵循 [Antigravity MCP 文档](https://antigravity.google/docs/mcp/) 与 [MCP Apps 文档](https://antigravity.google/docs/mcp-apps/)：使用 `"command": "node"` 以支持 Antigravity 内置 Node.js 运行时兜底，并使用 `${PLUGIN_ROOT}` 定位插件编译产物，确保 `agy plugin install .` 安装后在任意工作区均可正常启动。仅将高频的 4 个任务板工具设为 `"eager": true`，其余工具保持默认懒加载以节约 Token。

```json
{
  "mcpServers": {
    "task-board": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/dist/mcp-server/index.js"],
      "env": {
        "AGENT_TEAM_STATE_DIR": ".agent-team",
        "AGENT_TEAM_MAX_TASKS": "256"
      },
      "timeoutSeconds": 180,
      "tools": {
        "team_task_create": { "eager": true },
        "team_task_get": { "eager": true },
        "team_task_list": { "eager": true },
        "team_task_update": { "eager": true }
      }
    }
  }
}
```

## 4. 核心领域引擎规范（共享任务板）

本节 1:1 移植 `@deepseek-ai/dsh-agent-team` 的四项核心承诺与模块职责（对应 DSH 源码中的 `task-board.ts`、`task-view.ts`、`journal.ts`、`projection.ts`）。

### 4.1 四项核心设计不变式

1. **一棵树、一套身份**：不维护第二套成员权限体系。任务 `owner` 接受 Antigravity 原生角色名（如 `lead`、`team-worker:parser`）、对话 ID，或外部成员 ID（如 `ext:deepseek-coder-1`），分配时同时保存 `ownerId` 与 `ownerName`。
2. **持久日志、派生状态**：所有任务变更以 Append-only JSONL 写入 `<workspace>/.agent-team/<boardId>/journal.jsonl`。内存任务板状态严格由日志重放派生；日志解析失败时标记投影损坏，所有读写均返回 `TEAM_STATE_CORRUPT`，不再追加脏事件。
3. **显式权限与 CAS 乐观锁**：
   - 所有状态修改必须携带 `expected_revision`（整型）；若与当前任务 `revision` 不一致，拒绝修改并在错误中返回最新 `current_revision`（`TEAM_TASK_STALE_REVISION`）。
   - `claim` 仅允许对 `status === "pending"` 且所有 `blockedBy` 任务均为 `"completed"` 的任务执行；否则返回 `TEAM_TASK_BLOCKED` 并列出未完成依赖。
   - `reassign` 仅允许 `caller_role === "lead"` 执行；`release`、`complete`、`edit`、`reopen`、`delete` 允许当前任务 `owner` 或 `lead` 执行；非授权操作返回 `TEAM_UNAUTHORIZED`。
4. **上限明确失败与路径安全**：
   - 活跃（未删除）任务数上限为 `maxTasks`（默认 `256`）。已删除任务保留为日志墓碑（不复用 `task-<n>` ID），不计入 `maxTasks` 额度，也不出现在 `team_task_list` 中；超限时返回 `TEAM_TASK_LIMIT_EXCEEDED`。
   - `write_scopes` 必须是相对于工作区根目录的路径或目录前缀，**严格拒绝**绝对路径（如 `/etc`、`C:\`）与包含 `..` 的路径段（`TEAM_INVALID_WRITE_SCOPE`）。
   - `write_scopes` 重叠检测仅作为**提示警告（advisory）**，不阻断 `claim` 或文件写入：对 `pending` 和 `in_progress` 任务，返回与其他 `in_progress` 任务存在前缀包含或相等关系的 `write_scope_overlaps` 列表；`completed` 和 `deleted` 任务不返回重叠警告。

### 4.2 数据模型（TypeScript）

```typescript
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';

export type TaskAction =
  | 'claim'
  | 'release'
  | 'edit'
  | 'set_dependencies'
  | 'complete'
  | 'reopen'
  | 'reassign'
  | 'delete';

export type TeamErrorCode =
  | 'TEAM_TASK_NOT_FOUND'
  | 'TEAM_TASK_STALE_REVISION'
  | 'TEAM_TASK_BLOCKED'
  | 'TEAM_TASK_LIMIT_EXCEEDED'
  | 'TEAM_TASK_CYCLE_DETECTED'
  | 'TEAM_INVALID_WRITE_SCOPE'
  | 'TEAM_UNAUTHORIZED'
  | 'TEAM_TASK_PERSISTENCE_UNCONFIRMED'
  | 'TEAM_STATE_CORRUPT'
  | 'TEAM_INVALID_ARGUMENT'
  | 'TEAM_EXTERNAL_MODEL_NOT_FOUND'
  | 'TEAM_EXTERNAL_MEMBER_NOT_FOUND';

export interface TeamTask {
  id: string;                  // 单调递增，格式 "task-1", "task-2" ...
  revision: number;            // 从 1 开始，每次变更 +1
  subject: string;
  description: string;
  status: TaskStatus;
  ownerId: string | null;
  ownerName: string | null;
  blockedBy: string[];         // 依赖的 task ID 列表（必须无环）
  writeScopes: string[];       // 规范化后的工作区相对路径前缀
  output?: string;             // 完成证据或交接进度
  createdAt: string;           // ISO-8601
  updatedAt: string;           // ISO-8601
}

export interface TaskOverlapWarning {
  taskId: string;
  owner: string | null;
  overlappingScopes: string[];
}

export interface CompactTaskView {
  id: string;
  revision: number;
  subject: string;
  description?: string;
  status: Exclude<TaskStatus, 'deleted'>;
  owner: string | null;        // ownerName ?? ownerId
  blocked_by: string[];
  ready: boolean;
  write_scopes: string[];
  write_scope_overlaps?: TaskOverlapWarning[];
  output?: string;
}
```

### 4.3 任务板 4 大 MCP 工具契约（紧凑 JSON 输出）

所有工具返回值均采用**单行紧凑 JSON（`JSON.stringify(result)`，无缩进）**：

1. **`team_task_create`**：入参 `board_id?`, `subject`, `description`, `blocked_by?`, `write_scopes?`, `caller?` → 返回新建 `CompactTaskView`。
2. **`team_task_get`**：入参 `board_id?`, `task_id` → 返回完整 `CompactTaskView`。
3. **`team_task_list`**：入参 `board_id?`, `status?`, `owner?`, `unowned?`（与 `owner` 互斥）, `ready?`, `cursor?`, `limit?`（上限 `100`） → 返回 `{ tasks, total, next_cursor }`。
4. **`team_task_update`**：入参 `board_id?`, `task_id`, `expected_revision`, `action`, `caller`, `caller_role?`（`"lead" | "member"`）, `owner?`, `subject?`, `description?`, `blocked_by?`, `write_scopes?`, `output?` → 执行 CAS 校验、权限校验、环检测与写盘，返回更新后的 `CompactTaskView`。

### 4.4 并发控制与持久化实现要求

- **进程内串行化**：`journal.ts` 内部使用 Promise 串行队列，保证原生子代理 MCP 调用与外部成员进程内直连调用按严格顺序执行。
- **跨进程文件锁**：对 `<workspace>/.agent-team/<boardId>/journal.jsonl.lock` 使用 `proper-lockfile` 加锁；每次写前若文件 `mtime`/长度变化先增量回放，再做 CAS 校验与追加写盘。
- **刷盘确认**：追加 JSONL 后调用 `fs.fsyncSync(fd)`；异常时返回 `TEAM_TASK_PERSISTENCE_UNCONFIRMED` 并附 `task_id` 与 `revision`。

## 5. 多协议第三方模型接入与外部团队成员引擎（基于 `pi-ai` + `pi-agent-core`）

本模块直接融入 [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) 与 [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core)（MIT 协议，与 DeepSeek Harness 同源），实现与 `agy-powertools` 类似的 **MCP 外部子代理 + 四协议自定义 Provider** 能力，且原生接入本插件的共享任务板。

### 5.1 第三方模型配置文件规范（`models.json`）

按优先级加载配置文件（项目级覆盖全局级）：
1. 全局配置：`~/.gemini/config/agent-team/models.json`
2. 工作区配置：`<workspace>/.agent-team/models.json`

**安全原则**：严禁在配置中硬编码明文 API Key 提交到 Git；优先通过 `apiKeyEnv` 读取环境变量，且绝不将任何 API Key 输出到工具结果或模型上下文中。

```json
{
  "models": {
    "gpt-5-codex": {
      "protocol": "openai-responses",
      "baseUrl": "https://api.openai.com/v1",
      "modelId": "gpt-5.2-codex",
      "apiKeyEnv": "OPENAI_API_KEY",
      "reasoningEffort": "high",
      "contextWindow": 200000,
      "maxTurns": 30,
      "allowedTools": ["read_file", "edit_file", "write_file", "run_command"]
    },
    "deepseek-v4": {
      "protocol": "openai-completions",
      "baseUrl": "https://api.deepseek.com/v1",
      "modelId": "deepseek-chat",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "maxTurns": 30,
      "allowedTools": ["read_file", "edit_file", "write_file", "run_command"]
    },
    "claude-sonnet-custom": {
      "protocol": "anthropic-messages",
      "baseUrl": "https://api.anthropic.com",
      "modelId": "claude-sonnet-4-6",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "maxTurns": 30,
      "allowedTools": ["read_file", "edit_file", "write_file", "run_command"]
    },
    "gemini-ai-studio": {
      "protocol": "google-generative-ai",
      "baseUrl": "https://generativelanguage.googleapis.com",
      "modelId": "gemini-2.5-pro",
      "apiKeyEnv": "GEMINI_API_KEY",
      "maxTurns": 25,
      "allowedTools": ["read_file", "run_command"]
    },
    "ollama-local": {
      "protocol": "openai-completions",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "modelId": "qwen2.5-coder:32b",
      "apiKey": "ollama",
      "maxTurns": 20,
      "allowedTools": ["read_file", "edit_file", "write_file"]
    }
  }
}
```

### 5.2 四协议映射规则（`external/model-factory.ts`）

| 配置 `protocol` 值 | 对应 `@earendil-works/pi-ai` API | 典型适用模型 / 供应商 |
| :--- | :--- | :--- |
| `openai-completions` | `openai-completions` | OpenAI Chat、DeepSeek、GLM、Kimi、OpenRouter、Groq、Ollama、vLLM 及任意兼容端点 |
| `openai-responses` | `openai-responses` | OpenAI Responses API（GPT-5 / Codex / o 系列推理模型） |
| `anthropic-messages` | `anthropic-messages` | Anthropic 官方 API、第三方 Claude 中转或兼容端点 |
| `google-generative-ai` | `google-generative-ai` | Google AI Studio / Gemini API（绕过 Antigravity 订阅配额限制使用自带 Key） |

### 5.3 外部成员运行时架构（`external/runtime.ts`）

每个通过 `team_external_spawn` 启动的第三方模型成员，在 MCP Server 内由一个独立的 `@earendil-works/pi-agent-core` `Agent` 实例驱动：

1. **工具装配**：
   - **工作区工具（`external/workspace-tools.ts`）**：按成员配置 `allowedTools` 挂载 `read_file`、`edit_file`、`write_file`、`run_command`。文件操作强制校验 `fs.realpathSync` 位于 `<workspace>` 内；命令执行强制设定工作区 `cwd` 与 60s 超时。
   - **直连任务板工具（`external/team-tools-bridge.ts`）**：自动注入 4 个 `team_task_*` 工具，并在闭包中硬编码锁定 `caller = memberId` 与 `caller_role = "member"`。
2. **异步非阻塞执行**：
   - `team_external_spawn` 启动后台 `agent.prompt(...)` 后**立即返回** `{ member_id, status: "running", model_alias, protocol }`，绝不长时间阻塞单次 MCP 工具调用。
   - 事件流持久化写入 `.agent-team/<boardId>/external/<memberId>.jsonl`，实时状态同步写入 `.agent-team/<boardId>/activity.json`。
3. **空闲保持与 Steering 唤醒**：
   - 成员完成当前任务后进入 `idle` 状态并保留上下文；Lead 调用 `team_external_message` 时，运行中走 `agent.steer(...)`，空闲时直接触发新一轮 `agent.prompt(...)`。

### 5.4 外部成员管理 MCP 工具契约（5 个工具）

1. **`team_external_list_models`**：列出 `models.json` 中已配置的可用第三方模型别名、协议与模型 ID（**严格脱敏，绝不返回 API Key**）。
2. **`team_external_spawn`**：入参 `board_id?`, `name`, `model_alias`, `role_prompt`, `initial_message`, `allowed_tools?`, `workspace_mode?: "inherit" | "worktree"` → 异步启动并返回 `{ member_id: "ext:<name>", status: "running", model_alias, protocol, workspace_path }`。
3. **`team_external_message`**：入参 `board_id?`, `member_id`, `message` → 发送 Steering 或唤醒空闲成员，立即返回投递状态（`queued_steering` / `woken`）。
4. **`team_external_status`**：入参 `board_id?`, `member_id?` → 返回 `status`（`running | idle | failed | killed`）、`turn_count`、`usage`、`last_summary`、`last_error?`。
5. **`team_external_kill`**：入参 `board_id?`, `member_id` → 调用 `agent.abort()` + `waitForIdle()` 并清理临时 worktree。

## 6. 协作协议（Skill）与自定义子智能体规范

### 6.1 `skills/agent-team/SKILL.md`（统一团队协议）

```markdown
---
name: agent-team
description: >-
  Coordinates multi-agent teams using a persistent shared task board with CAS
  revisions, DAG dependencies, write-scope overlap detection, and optional
  third-party model external teammates (OpenAI, Anthropic, Gemini, etc.).
  Use when the user invokes /agent-team or asks to split complex work across
  parallel teammates sharing a workspace.
---

# Agent Team Protocol

Agent Teams is active in this session. The Team Lead, native Antigravity
subagents, and external third-party model teammates share the same task board
and workspace.

## Core Rules
1. **Disjoint Write Scopes**: Split write work into disjoint `write_scopes`
   (workspace-relative paths/prefixes) and record them on every shared task.
   Use `blocked_by` dependencies whenever work must be ordered.
   `write_scope_overlaps` is advisory, not a filesystem lock.
2. **Task Board Workflow**: Always follow `team_task_list` → `team_task_get` →
   `team_task_update(action="claim", expected_revision=...)` → perform work →
   `team_task_update(action="complete", expected_revision=..., output=...)`.
3. **Authority & CAS**: Pass your exact role/name in `caller`. Only the Team
   Lead (`caller_role="lead"`) may `reassign` tasks to other members; teammates
   claim ready tasks themselves. On `TEAM_TASK_STALE_REVISION`, re-read with
   `team_task_get` before retrying.
4. **Heterogeneous Team Spawning**:
   - For native Antigravity teammates (Gemini/Claude), use `invoke_subagent`
     with `team-worker` or `team-reviewer` and coordinate via `send_message`.
   - For custom third-party models (OpenAI, DeepSeek, Anthropic, Gemini API,
     Ollama), first inspect available aliases via `team_external_list_models`,
     then launch them with `team_external_spawn`, monitor via
     `team_external_status`, and steer/wake via `team_external_message`.
5. **Lead Verification Gate**: Task updates never automatically wake an idle
   teammate. The Team Lead must explicitly notify teammates when downstream
   tasks become ready, verify all external and native teammates have finished,
   and confirm all board tasks are `completed` (or `deleted`) before giving
   the final answer.
```

### 6.2 Custom Subagents 模板（`agents/`）

> **重要工程提醒**：根据 [Google Antigravity Custom subagents 官方文档](https://antigravity.google/docs/subagents/)，YAML frontmatter 的 `tools` 字段必须使用 Antigravity 精确工具名（如 `read_file`、`edit_file`、`write_file`、`run_command`、`send_message`），拼写错误或填入 DeepSeek Harness 工具名会导致 Antigravity 子代理挂起。

#### `agents/team-worker.md`

```markdown
---
name: team-worker
description: >-
  Focused implementation teammate that claims ready tasks from the shared
  Agent Team task board, edits files within declared write_scopes, runs tests,
  and reports evidence back to the Team Lead.
tools:
  - read_file
  - edit_file
  - write_file
  - run_command
  - send_message
subagent: true
mainAgent: false
model: inherit
commandExecutionPolicy: sandbox
skills:
  - skills/agent-team
---

# System Prompt
You are a Teammate in an Agent Team. Follow the `agent-team` skill protocol strictly:
1. Check assigned or ready tasks via `team_task_list` / `team_task_get`.
2. Claim your target task with `team_task_update` (`action: "claim"`, `caller_role: "member"`).
3. Restrict edits strictly to your task's `write_scopes`. If you detect overlap or missing interfaces, contact the owning teammate or Team Lead via `send_message`.
4. Verify your changes with tests, then mark the task `complete` with concrete verification evidence in `output`, and notify the Team Lead via `send_message`.
```

#### `agents/team-reviewer.md`

```markdown
---
name: team-reviewer
description: >-
  Read-only verification and review teammate for Agent Teams. Audits diffs,
  runs test suites, checks write_scope compliance, and reports findings without
  modifying source files.
tools:
  - read_file
  - run_command
  - send_message
subagent: true
mainAgent: false
model: flash
commandExecutionPolicy: sandbox
skills:
  - skills/agent-team
---

# System Prompt
You are the Verification & Review Teammate in an Agent Team.
1. Inspect completed tasks on the shared task board and verify their `output` claims against actual files and test runs.
2. Do not modify source code. Report pass/fail verdicts, exact failing tests, or scope violations to the Team Lead via `send_message`.
```

## 7. 给 DeepSeek Harness 的分阶段开发与本机 `agy` 实时联调计划

### 7.1 本机 `agy` 实时开发调试闭环（Live Dev Loop）

由于开发机已安装 `agy`，每完成一个阶段或一次代码修改，DeepSeek Harness 可直接执行以下命令，你即可当场在 Antigravity App 或 CLI 中查看效果：

```bash
# 1. 编译 TypeScript 与运行单测
npm run build && npm test

# 2. 使用本机 Antigravity CLI 做严格插件校验与本地安装/覆盖
agy plugin validate . --strict
agy plugin install .
agy plugin list --json
```

- **更新 MCP Server 代码后**：在 Antigravity App 中打开 `Customizations > Installed > agent-team > MCP > More actions (⋮) > Restart`（或在 CLI 中运行 `/mcp` 选择重启）。
- **更新 `ui://task-board` 前端 HTML/CSS/动效后**：Antigravity 每次挂载 `ui://` 资源都会重新读取，**直接关闭再重新打开侧边栏视图即可热生效**，无需重启客户端。
- **更新 Skill 后**：在 Antigravity CLI 中运行 `/skills reload` 或新开对话即可立即用 `/agent-team` 实测。

### 7.2 分阶段实施清单（支持 DSH 智能体团队并行拆分）

#### Phase 1：MVP 核心移植（共享任务板 + Antigravity 插件骨架）

- **建议并行拆分（`write_scopes`）**：
  - Track A（插件清单与规范）：`plugin.json`, `mcp_config.json`, `package.json`, `tsconfig.json`, `skills/`, `agents/`
  - Track B（领域引擎与 MCP）：`mcp-server/src/types.ts`, `task-view.ts`, `task-board.ts`, `journal.ts`, `projection.ts`, `index.ts`
  - Track C（测试与回归）：`mcp-server/tests/task-board.test.ts`, `task-view.test.ts`, `journal.test.ts`（`blocked_by: [Track B]`）
- **当场验收标准**：
  1. `npm run build && npm test` 全绿（覆盖并发双 `claim` 冲突 `TEAM_TASK_STALE_REVISION`、依赖阻塞 `TEAM_TASK_BLOCKED`、DAG 环检测 `TEAM_TASK_CYCLE_DETECTED`、`write_scopes` 路径穿越拦截与重叠警告、非 Lead `reassign` 拒绝 `TEAM_UNAUTHORIZED`、删除墓碑与重启重放恢复）。
  2. `agy plugin validate . --strict` 与 `agy plugin install .` 零报错，在 Antigravity 中输入 `/agent-team` 可成功创建任务并拉起 `team-worker` / `team-reviewer`。

#### Phase 1.5：多协议第三方模型成员引擎（融入 `pi-ai` + `pi-agent-core`）

- **依赖安装**：`npm install @earendil-works/pi-ai @earendil-works/pi-agent-core`。
- **交付模块**：`examples/models.example.json` 及 `mcp-server/src/external/`（`config.ts`, `model-factory.ts`, `workspace-tools.ts`, `team-tools-bridge.ts`, `runtime.ts`），并在 `index.ts` 注册 5 个外部成员 MCP 工具。
- **当场验收标准**：
  1. `external-runtime.test.ts`（Mock LLM）全绿，脱敏测试确认 API Key 绝不外泄。
  2. 重新执行 `npm run build && agy plugin validate . --strict && agy plugin install .`，重启 MCP Server 后，当场在 Antigravity 中用自定义第三方模型与原生子代理组队跑通一次任务闭环。

#### Phase 2：工程增强（审批流、交接、Hooks 审计与 MCP Apps 基础面板）

1. **Plan-before-execution 审批流**：先生成未启动任何成员的任务 DAG 草案，用户确认后再并发派发。
2. **Worker Handoff 进度交接**：`reassign` 时自动将前任成员保存的 `output` 进度透传给新负责人。
3. **Hooks 写入范围审计**：实现 `hooks.json` 与 `mcp-server/src/hooks/check-write-scope.ts`（编译至 `dist/hooks/check-write-scope.js`），通过 `stdin` 中的 `conversationId` 对原生子代理 `edit_file`/`write_file` 做 `write_scopes` 越界提醒。
4. **MCP Apps 基础任务板（`ui://task-board`）**：实现 `aux_pane` 侧边栏视图并保持 CLI 端紧凑 JSON 兼容。

#### Phase 2.5：Swarm 风格像素 AI 娘化拓扑图与实时动效引擎

详细设计见 **附录 B**，包含 `scripts/pixelize-avatars.mjs`、`mcp-server/src/hooks/track-activity.ts`、`team_ui_get_snapshot` 以及 `ui://task-board` 像素娘化拓扑图 + 9 种状态动效；开发完成后直接打开 Antigravity App 的侧边栏视图即可当场看效果。

## 8. 开发避坑清单（DeepSeek Harness 特别注意）

1. **严禁混用 DSH 与 Antigravity 插件体系**：不要把 `ctx.agentTeams`、`cordis`、`@deepseek-ai/dsh-*` 写进任何源码或 `package.json`；本项目是一个**独立的纯 Node.js/TypeScript + 标准 Antigravity Plugin 仓库**。
2. **工具名不要照抄 DSH**：`agents/*.md` 里的工具名必须是 Antigravity 原生工具名（`read_file`、`edit_file`、`write_file`、`run_command`、`send_message`），不可写成 DSH 的 `read`/`edit`/`bash`。
3. **插件内路径必须用 `${PLUGIN_ROOT}`**：`mcp_config.json` 与 `hooks.json` 中指向 `dist/` 的脚本路径统一使用 `${PLUGIN_ROOT}/dist/...`，避免安装到 `~/.gemini/config/plugins/` 后因工作目录不同找不到脚本。
4. **外部成员安全与超时控制**：`run_command` 强制工作区 `cwd` 与 60s 超时；`team_external_spawn` 必须异步非阻塞立即返回；API Key 仅从环境变量或本机 `models.json` 读取，严禁进入对话上下文。

## 9. 参考资料

- [DeepSeek Harness 官方仓库 (`deepseek-ai/deepseek-harness`)](https://github.com/deepseek-ai/deepseek-harness)
- [DeepSeek Harness 官方 `@deepseek-ai/dsh-agent-team` 文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/agent-team/README.zh.md)
- [DeepSeek Harness 官方 `@deepseek-ai/dsh-tool-agent-team` 文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/tool-agent-team/README.zh.md)
- [DeepSeek Harness 社区插件 `NanmiCoder/dsh-agent-teams`](https://github.com/NanmiCoder/dsh-agent-teams)
- [DeepSeek Harness 社区插件 `limuyang2/agent-team`](https://github.com/limuyang2/agent-team)
- [Pi Agent Toolkit (`earendil-works/pi`) — `@earendil-works/pi-ai` & `@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi)
- [npm — `@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai)
- [npm — `@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core)
- [Agy Powertools (`WhiteBr1ck/agy-powertools`)](https://github.com/WhiteBr1ck/agy-powertools)
- [Google Antigravity Docs — Custom subagents](https://antigravity.google/docs/subagents/)
- [Google Antigravity Docs — Build plugins](https://antigravity.google/docs/build-plugins/)
- [Google Antigravity Docs — Plugins](https://antigravity.google/docs/plugins/)
- [Google Antigravity Docs — Model Context Protocol (MCP)](https://antigravity.google/docs/mcp/)
- [Google Antigravity Docs — MCP Apps](https://antigravity.google/docs/mcp-apps/)
- [Google Antigravity Docs — Lifecycle Hooks](https://antigravity.google/docs/hooks/)
- [Google Antigravity Docs — Dynamic Workflows (`/run-workflow`)](https://antigravity.google/docs/dynamic-workflows/)

## 附录 A：已验证 SDK 调用范式与 Hook / MCP Apps 契约

### A.1 `@earendil-works/pi-ai`（v1.8.0）自定义多协议注册

- **注意**：`Model` 实例上的运行时选项可能保存在 `Symbol` 键下，切勿对 `Model` 对象执行 `JSON.stringify` 或 `structuredClone` 后持久化；只持久化配置别名 `model_alias`，运行时按别名从 `models` 注册表重新解析。
- **注意**：自定义模型元数据必须显式声明 `contextWindow`（不可为 `0`）与 `reasoning`（若为 `false`，推理等级参数会被静默忽略）。

```typescript
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';

const models = createModels();
models.setProvider(openaiProvider());
models.setProvider(anthropicProvider());

models.setProvider(
  createProvider({
    id: 'custom-anthropic-gateway',
    auth: {
      apiKey: {
        name: 'Custom Anthropic Key',
        resolve: async () => ({ auth: { apiKey: process.env.ANTHROPIC_API_KEY } }),
      },
    },
    models: anthropicProvider()
      .getModels()
      .map((m) => ({ ...m, baseUrl: 'https://gateway.example.com/anthropic' })),
    api: anthropicMessagesApi(),
  }),
);
```

### A.2 `@earendil-works/pi-agent-core` 外部成员生命周期与 Steering

```typescript
import { Agent } from '@earendil-works/pi-agent-core';

const agent = new Agent({
  initialState: {
    systemPrompt: mergedTeamPolicyAndRolePrompt,
    model: resolvedPiAiModel,
    tools: [...workspaceTools, ...boundTaskBoardTools],
  },
});

const unsubscribe = agent.subscribe(async (event) => {
  // 写入 .agent-team/<boardId>/external/<memberId>.jsonl 并更新 activity.json
});

void agent.prompt(initialMessage).catch((err) => recordFailure(memberId, err));

agent.steer({
  role: 'user',
  content: '请先不要修改 src/api/，该目录已由 task-2 负责。',
  timestamp: Date.now(),
});

agent.followUp({
  role: 'user',
  content: '请认领下一个 ready 的测试任务。',
  timestamp: Date.now(),
});

agent.abort();
await agent.waitForIdle();
unsubscribe();
```

### A.3 Antigravity `hooks.json` 写入范围审计与活动采集契约

`PreToolUse` / `PostToolUse` / `Stop` 钩子通过 `stdin` 接收 JSON（包含 `conversationId`、`workspacePaths`、`cwd`、`hookEventName` 与工具参数），并通过 `stdout` 返回 JSON 决策（`"allow" | "auto_approve" | "deny" | "ask"`）。

```json
{
  "PreToolUse": [
    {
      "matcher": "edit_file|write_file",
      "hooks": [
        { "type": "command", "command": "node ${PLUGIN_ROOT}/dist/hooks/check-write-scope.js", "timeout": 10 }
      ]
    },
    {
      "matcher": ".*",
      "hooks": [
        { "type": "command", "command": "node ${PLUGIN_ROOT}/dist/hooks/track-activity.js", "timeout": 5 }
      ]
    }
  ],
  "PostToolUse": [
    {
      "matcher": ".*",
      "hooks": [
        { "type": "command", "command": "node ${PLUGIN_ROOT}/dist/hooks/track-activity.js", "timeout": 5 }
      ]
    }
  ],
  "Stop": [
    {
      "matcher": ".*",
      "hooks": [
        { "type": "command", "command": "node ${PLUGIN_ROOT}/dist/hooks/track-activity.js", "timeout": 5 }
      ]
    }
  ]
}
```

### A.4 Antigravity MCP Apps（`ui://task-board`）注册要点

- 工具定义中声明 `_meta.ui.resourceUri: "ui://task-board"` 可在对话流内联渲染（上限 `800px`，100ms 未上报尺寸回退 `150px`），或声明 `aux_pane` 入口在右侧边栏常驻打开。
- 关闭视图时不发送 `ui/resource-teardown`，所有状态变更必须通过 MCP `tools/call` 实时落盘；CLI 端自动回退为紧凑 JSON 文本结果。

## 附录 B：Swarm 风格像素 AI 娘化拓扑图与实时动效规范（Phase 2.5）

### B.1 整体架构与数据流

1. **统一实时活动状态源（`.agent-team/<boardId>/activity.json`）**：
   - 外部第三方模型成员通过 `pi-agent-core` 的 `agent.subscribe(event)` 实时写入；
   - 原生 Antigravity 子智能体通过 `hooks.json` 的 `track-activity.js` 捕获 `conversationId` 与工具名写入（未启用 Hook 时回退到任务板 `in_progress` / `completed` 状态）。
2. **轻量前端快照工具（`team_ui_get_snapshot`）**：`ui://task-board` 视图可见时以 `800ms` 间隔调用 `team_ui_get_snapshot(board_id)` 拉取 `{ nodes, edges, tasks, updatedAt }`（`document.hidden` 时暂停轮询），满足默认拒绝 CSP。
3. **像素素材内联分发**：MCP Server 从 `~/.gemini/config/agent-team/avatars/`（优先）或 `<workspace>/.agent-team/avatars/` 读取 PNG 转为 `data:image/png;base64,...` 内联注入前端，所有图像强制应用 `image-rendering: pixelated; image-rendering: crisp-edges;`。

### B.2 原图像素化脚本与双模式动效素材规范

提供 `scripts/pixelize-avatars.mjs`（基于 `sharp`）：支持 `node scripts/pixelize-avatars.mjs --input ./raw-avatars --output ./.agent-team/avatars --size 64`，自动居中裁切、`kernel: 'nearest'` 缩放、48 色调色板量化、保留透明背景并生成 `avatars.json`：

```json
{
  "defaultSize": 64,
  "mapping": {
    "gemini": { "mode": "single", "src": "gemini.png", "accent": "#4285F4", "label": "Gemini 娘" },
    "claude": { "mode": "single", "src": "claude.png", "accent": "#D97757", "label": "Claude 娘" },
    "openai": { "mode": "single", "src": "openai.png", "accent": "#10A37F", "label": "GPT 娘" },
    "deepseek": { "mode": "single", "src": "deepseek.png", "accent": "#4D6BFE", "label": "DeepSeek 娘" },
    "glm": { "mode": "single", "src": "glm.png", "accent": "#7C3AED", "label": "GLM 娘" },
    "qwen": { "mode": "single", "src": "qwen.png", "accent": "#6366F1", "label": "Qwen 娘" },
    "default": { "mode": "single", "src": "default.png", "accent": "#94A3B8", "label": "Agent 娘" }
  }
}
```

- **`mode: "single"`**：单张 `64×64` 透明像素图 + CSS `steps()` 像素阶梯帧动画与像素粒子气泡（零额外美术成本）。
- **`mode: "spritesheet"`**：支持按状态配置横排多帧精灵图（如 `sprites: { coding: { src: "deepseek-coding.png", frames: 4, fps: 6 } }`），未配置的状态自动回退 `single`。

### B.3 行为状态机与像素动效映射表

| 实时状态 (`activityState`) | 触发来源（Hook / `pi-agent-core` 事件） | 娘化角色主体动效（`steps()` 像素感） | 像素气泡 / 粒子特效 |
| :--- | :--- | :--- | :--- |
| `idle` | 无进行中工具且处于空闲 | 柔和 2px 呼吸上下浮动（`2s steps(2)`） | 半透明休眠气泡 `zZ` 或 `...` |
| `thinking` | `turn_start` / 模型推理流输出中 | 轻微左右思考摇摆（`±3deg`, `steps(4)`） | 头顶像素思考云 + 闪烁光点 |
| `reading` | `read_file` / 代码检索类工具 | 微微前倾审视（`translateX/Y` 微动） | 浮动像素放大镜 / 书页粒子 |
| `coding` | `edit_file` / `write_file` | 高频敲击打字节奏抖动（`0.35s steps(4)`） | 角色周围飞溅像素代码符 `</>` 与火花 |
| `running_cmd` | `run_command` / 终端测试命令 | 底座亮起霓虹终端光圈 + 节拍微震 | 头顶像素齿轮旋转 / 终端进度条 |
| `messaging` | `send_message` / `team_external_message` | 转向连线方向并轻跳一下 | 沿拓扑边向目标节点发射像素信封粒子流 |
| `blocked` | 等待审批 / 依赖阻塞 | 静态微颤 | 头顶闪烁像素感叹号 `!` 或沙漏 |
| `completed` | 任务标记 `complete` 后持续 4 秒 | 欢呼双跳动画（`bounce steps(4)`） | 绽放像素星星粒子 `★` + 绿勾徽章 |
| `error` | 工具/模型报错或 `killed` | 左右摇头抖动 + 降低饱和度 | 像素汗滴 / 晕眩星圈 + 红色告警角标 |

### B.4 Swarm 风格拓扑图交互

- 顶部居中为 **Team Lead**（金色皇冠像素角标），下方分层排布原生子代理（`NATIVE`）与第三方模型成员（标注协议与模型别名），下方显示当前 `taskId`、实时动作气泡与迷你 Token 条。
- 通信边在近 5 秒发生消息时高亮并播放像素信封流动动画；存在 `write_scope_overlaps` 的成员间渲染闪烁琥珀色虚线警告边。
- 点击节点高亮其认领任务，底部抽屉展示最近 10 条动作日志及快捷发消息/中止按钮；顶部支持「拓扑图 / 任务板 / 分屏」切换。
- 每次修改 `task-board.html` 后，直接在 Antigravity App 中关闭并重新打开 `ui://task-board` 侧边栏即可即时看到最新动效。

## 附录 C：可直接发给 DeepSeek Harness 的分阶段开发提示词

将本文档保存为新仓库根目录的 `SPEC.md`，在 DeepSeek Harness 中打开该目录（推荐开启「使用智能体团队」以并行提速），依次发送以下提示词即可。开发机已安装 `agy`，每阶段结束后 DSH 会直接跑严格校验并安装到本机 Antigravity 供你当场实测：

### 提示词 1（发给 DeepSeek Harness：启动 Phase 1 MVP）

```text
请先阅读项目根目录的 SPEC.md。注意：你是用 DeepSeek Harness 来开发一个运行在 Google Antigravity 上的标准插件，严禁创建 cordis.patch.yml 或引用任何 @deepseek-ai/dsh-* 运行时包；开发机已安装 `agy` CLI。

请按 SPEC.md 第 3、4、6 节与第 7 节 Phase 1 计划完成开发（如已开启智能体团队，请按第 7.2 节建议的 write_scopes 并行拆分任务）：
1. 初始化 plugin.json、mcp_config.json（args 使用 ${PLUGIN_ROOT}/dist/mcp-server/index.js）、package.json、tsconfig.json、skills/agent-team/SKILL.md、agents/team-worker.md 和 agents/team-reviewer.md（注意 agents/*.md 必须使用 Antigravity 工具名）。
2. 在 mcp-server/src/ 实现 types.ts、task-view.ts、task-board.ts、journal.ts、projection.ts 与 index.ts（4 个任务板工具输出单行紧凑 JSON，完整实现 CAS、DAG 环检测、write_scopes 路径校验与重叠警告、proper-lockfile 并发锁与 fsyncSync 刷盘确认）。
3. 编写并运行 Vitest 单元测试。
4. 依次执行 `npm run build`、`npm test`、`agy plugin validate . --strict`、`agy plugin install .` 与 `agy plugin list --json`，确认全部通过后告诉我，我在 Antigravity 里当场测试。
```

### 提示词 2（发给 DeepSeek Harness：启动 Phase 1.5 多协议第三方模型成员）

```text
请依据 SPEC.md 第 5 节、第 7.2 节 Phase 1.5 以及附录 A.1 / A.2，为当前 Antigravity 插件集成基于 @earendil-works/pi-ai 与 @earendil-works/pi-agent-core 的多协议第三方模型外部成员引擎：
1. 安装 `@earendil-works/pi-ai` 和 `@earendil-works/pi-agent-core`，并在 examples/models.example.json 提供 OpenAI Completions、OpenAI Responses、Anthropic、Gemini 与 Ollama 示例配置。
2. 实现 mcp-server/src/external/ 下的 config.ts、model-factory.ts、workspace-tools.ts、team-tools-bridge.ts 与 runtime.ts，确保：
   - 仅从环境变量或本地 models.json 解析 API Key，所有返回与日志严格脱敏；
   - 文件工具强制校验工作区 realpath 边界，run_command 强制 cwd 与 60s 超时；
   - 4 个任务板工具进程内直连 TaskBoard 并硬编码锁定 caller 与 caller_role="member"；
   - 在 index.ts 注册 team_external_list_models / spawn / message / status / kill，spawn 必须异步非阻塞立即返回。
3. 编写基于 Mock LLM 的 external-runtime.test.ts 验证任务认领、CAS 并发竞争、Steering 纠偏与 abort 终止。
4. 依次执行 `npm run build`、`npm test`、`agy plugin validate . --strict` 与 `agy plugin install .`，完成后提醒我在 Antigravity 重启 MCP Server 当场联调。
```

### 提示词 3（发给 DeepSeek Harness：启动 Phase 2 + Phase 2.5 完整增强与像素娘化拓扑图）

```text
请依据 SPEC.md 第 7.2 节 Phase 2、附录 A.3 / A.4 与附录 B，为当前 Antigravity 插件实现工程增强与 Swarm 风格像素 AI 娘化拓扑图：
1. 实现 Plan-before-execution 草案审批与 reassign 时的 Worker Handoff 进度透传。
2. 实现 hooks.json（脚本路径统一用 ${PLUGIN_ROOT}/dist/hooks/...）、mcp-server/src/hooks/check-write-scope.ts 与 track-activity.ts，并在 external/runtime.ts 同步写入 .agent-team/<boardId>/activity.json。
3. 实现 scripts/pixelize-avatars.mjs（使用 sharp），支持将 raw-avatars/ 下的高清娘化原图一键裁切、最近邻缩放到 64x64 透明像素 PNG 并生成 avatars.json。
4. 在 MCP Server 新增 team_ui_get_snapshot 工具与 `ui://task-board`（aux_pane）MCP App：
   - 本地像素 PNG 转 Base64 Data URI 内联加载（满足默认 CSP，强制 image-rendering: pixelated）；
   - 同时支持 single（单帧像素图 + CSS steps() 与粒子气泡）和 spritesheet（多帧精灵图）双模式；
   - 完整实现附录 B.3 全部 9 种状态动效、消息粒子流动边、write_scope_overlaps 琥珀色冲突边、点击节点看日志与快捷操作，以及 CLI 端紧凑 JSON 降级。
5. 依次执行 `npm run build`、`npm test`、`agy plugin validate . --strict` 与 `agy plugin install .`，完成后我在 Antigravity 侧边栏直接看实时拓扑图效果。
```

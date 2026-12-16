# Agent Team 0.3.5 · 模型与联网设置对齐交接

本轮在工作区交付模型与联网。有效细则见 [Gemini 合并规范](<C:/Users/in1t/Downloads/agent-team-v0-3-5-settings-and-zip-import-spec.md>)；原 `settings-ui-alignment` 附件与主视图规格相同，不作为设置验收依据。用户明确追加的头像 ZIP 导入和面板删除单列在 S5 后。

不重新设计主视图、Sidecar 或内置十角色头像。先在隔离环境完成验证，之后按用户授权停机部署；未修改真实用户配置、未启动 Antigravity 窗口或真实 DeepSeek。

## S0–S5

| 阶段 | 实现 |
| --- | --- |
| S0 确认方案 | 采用合并规范的设置章节；保留现有 Phase 4 工具、作用域和写入契约。 |
| S1 共用外层 | [设置标记](<F:/Projects/agy-agent-team/mcp-server/ui/task-board.html#L62-L89>)、[导航与代际](<F:/Projects/agy-agent-team/mcp-server/ui/main.ts#L1431-L1494>)。共享范围、单垂直滚动和可键盘操作的二段导航；仅活跃面板加载。换板／令牌更新立即失效旧表与旧请求；脏稿可留在原处或放弃，写入时锁住导航。 |
| S2 模型 | [模型设置](<F:/Projects/agy-agent-team/mcp-server/ui/model-settings.ts>)。扁平 ID 排序预设、自定义协议和本地地址、未保存测试／发现、可检索勾选且保留手工项；模型高级参数可展开，校验打开对应折叠区。 |
| S3 搜索与抓取 | [联网设置](<F:/Projects/agy-agent-team/mcp-server/ui/web-settings.ts>)。默认路由独立保存，仅抓取设回退；已配置项分组并区分继承与本地。首次项目覆盖不复制全局手填 Key，可能导致缺 Key 时明确确认。 |
| S4 专项 | [设置烟测](<F:/Projects/agy-agent-team/scripts/smoke-settings-panel.mjs>) 使用真实 stdio MCP、隔离 Edge 和两套临时工作区，所有探测只走回环夹具，不给 iframe `allow-forms`。 |
| S5 集成 | 源码差异对照 [Gemini 基线包](<F:/Projects/agy-agent-team/artifacts/agent-team-v0.3.5-settings-gemini-review.zip>)；验证与部署边界汇总在 [开发交接](<F:/Projects/agy-agent-team/HANDOFF.md#L3>)。 |

## 验证要点

- 360／400／760 px、深浅主题、超长名称、键盘焦点及原生确认框 Escape。检查切分区、切范围及切看板不会残留旧列表、密钥和焦点；迟到的读取／探测不能覆盖新视图。
- 密钥只写；同源留空保留本范围已有值，换源断开旧凭据，保存失败留输入，成功／取消／放弃时清空。只读摘要增加状态布尔值和配置来源，不回传密钥，不改变保存格式、权限或路由。
- 浏览器读取故障、认证失败只显示通用反馈；试探不写盘，路由和模型草稿均无隐式保存。
- 设置阶段 `npm run build`、隔离 `npm test`（20 文件、463 项）及隔离设置浏览器／生命周期烟测已通过。预览使用合成配置：[360 px 模型深色](<F:/Projects/agy-agent-team/artifacts/settings-smoke/model-preset-360-dark.png>)、[400 px 联网浅色](<F:/Projects/agy-agent-team/artifacts/settings-smoke/web-preset-400-light.png>)、[760 px 路由深色](<F:/Projects/agy-agent-team/artifacts/settings-smoke/web-routes-760-dark.png>)。

## S5 后追加：头像包管理

- [面板](<F:/Projects/agy-agent-team/mcp-server/ui/avatar-settings.ts>)：先选项目／全局作用域。ZIP 导入默认立即启用、不覆盖；允许在提交前取消。删除需二次确认，只作用于同范围的自定义包。删除时仅清除该范围对被删包的启用选择，保留绑定与其他范围。
- [ZIP 解析器](<F:/Projects/agy-agent-team/mcp-server/ui/zip-reader.ts>)只在浏览器解析本地 Store／Deflate ZIP，不联网，不增加依赖。[导入事务](<F:/Projects/agy-agent-team/mcp-server/src/ui/avatar-pack-import.ts>)从 app 视图令牌解析工作区，校验并绑定写入范围；先写隔离暂存，批量验证并在完整提交时才发布。覆盖、删除与旧 PNG 上传共用同一包锁。

## 本地最终验收

- `npm run build` 通过；使用独立 HOME、APPDATA 和临时项目执行 `npm test`，22 个测试文件、509 项通过。整轮首次有一次既有的外部队友完成唤醒断言超时，未改该模块，专项复验和同一构建的全量重跑均通过。
- 三项烟测均通过：[设置与 ZIP 导入／删除](<F:/Projects/agy-agent-team/scripts/smoke-settings-panel.mjs>)、[头像与主视图](<F:/Projects/agy-agent-team/scripts/smoke-avatar-panel.mjs>)、[回环生命周期](<F:/Projects/agy-agent-team/scripts/smoke-team-lifecycle.mjs>)。设置烟测使用独立 Edge、真实 stdio MCP、无 `allow-forms` 的 iframe 和合成回环端点。
- ZIP 验证含分批上传、包内角色／模型绑定、覆盖、取消和坏包拒绝；删除验证含内置／继承保护、确认取消、原绑定保留及同 ID 的另一范围不受影响。预览：[360 px 头像 ZIP 浅色](<F:/Projects/agy-agent-team/artifacts/settings-smoke/avatar-zip-360-light.png>)。Windows 退出后曾暂时占用合成临时目录中的文件，ZIP 暂存目录已单独断言清空。

## 已部署，等待手动验收

- 2026-12-10 22:51（北京时间），用户明确授权并完全退出 Antigravity。只在已安装 Agent Team 0.3.5 中替换 [MCP 注册](<C:/Users/in1t/.gemini/config/plugins/agent-team/mcp_config.json#L57-L61>)、[MCP 构建入口](<C:/Users/in1t/.gemini/config/plugins/agent-team/dist/mcp-server/index.js>)、[侧栏构建资源](<C:/Users/in1t/.gemini/config/plugins/agent-team/dist/ui/task-board.html>)；已装目录 30 个文件按 SHA-256 检查，另外 27 个文件保持原样（含 Sidecar、内置包和 Hooks）。未改真实配置，未启动宿主。
- [部署哈希清单](<F:/Projects/agy-agent-team-backups/agent-team-0.3.5-settings-zip-20261210-224940-012b33a6/deployment-manifest.json>)与同目录 [部署前回退副本](<F:/Projects/agy-agent-team-backups/agent-team-0.3.5-settings-zip-20261210-224940-012b33a6/before/plugin.json>)已核验。若需回退，完全退出宿主后，只恢复清单中前后哈希有差异的三项，再核对部署前哈希。
- 从安装入口用独立 HOME、临时项目和不联网的 stdio MCP 验证：版本 0.3.5、侧栏资源哈希、五个 app-only 头像工具、设置读取和无效令牌拒绝均通过。**这不是 Antigravity 窗口验收。**
- 第 1 步由用户从常用快捷方式打开 Antigravity，打开空白目录 `F:\Projects\agy-agent-team-host-v035-settings-zip-20261210`，在新对话仅用 `team_ui_open` 打开 `settings-zip-manual-01`。进入「设置 → 模型与联网」，确认一个范围下拉与「模型供应商／搜索与抓取」两个分区。先不保存、不选供应商、不输入 Key，不开外部队友。
- 第 1 步已通过：用户确认实机显示一个配置范围下拉及「模型供应商」「搜索与抓取」两个分区。下一步用用户自备的测试供应商验证模型草稿的「测试连接」，只查询模型目录，不保存，不恢复真实 DeepSeek 混编。用户自备的皮肤包留待头像导入验收。
- 第 2 步待复验：用户的自定义 OpenAI 草稿和 DeepSeek 预设草稿均未通过目录探测。「测试连接」和「获取可用模型」均查询 `GET <Base URL>/models`，不调用生成。在同一机器用 Node `lookup` 只读复查，两家域名及对照域名均落在 `198.18.0.0/15`；复用项目的 `resolvePublicAddress` 对三者均得到 `web_fetch_blocked_destination`，在此复现中没有发起 HTTPS 或读取密钥。该网段是保留地址，表现符合代理 Fake-IP。此诊断未确认上游目录或凭据状态。之前的 DNS 覆写方案已停止，不需要改 Clash Party。

## 0.3.6 热修、部署与续验

- [供应商传输](<F:/Projects/agy-agent-team/mcp-server/src/external/configured-json.ts>)使用系统 DNS，对合法域名的 `198.18.0.0/15` 保持 TUN 路由身份；仅有 Fake-IPv4 陪同的 `fc00::/18` 答复可以忽略，不会连接 IPv6 ULA。保留字面 Fake-IP 和真实内网、回环 DNS 答复及云元数据拦截；显式本地端点照旧直连。代理只读取进程环境，用原域名做 `CONNECT`，仍严格校验目标 TLS。不查询第三方 DNS。
- [模型自选地址](<F:/Projects/agy-agent-team/mcp-server/src/external/public-fetch.ts>)仍拒绝 Fake-IP，使用已校验的 IP：仅查询 DoH 后交给 TUN 或代理重新解析，不能约束实际连接地址，所以未采用。远程抓取供应商的设置探针只提交固定示例 URL，不单独连接示例域名；模型调用的 URL 检查未放宽。
- [代理回归](<F:/Projects/agy-agent-team/mcp-server/tests/configured-json.test.ts>)用合成系统 DNS、回环 HTTP/HTTPS `CONNECT` 和本地测试证书，核对 TLS、原目标域名、`NO_PROXY` 和凭据隔离。[设置烟测](<F:/Projects/agy-agent-team/scripts/smoke-settings-panel.mjs>)经真实 stdio MCP 和 Edge 验证有限 HTTP 状态提示；构建、22 个文件／553 项和三项隔离烟测全部通过。真实 TUN 或上游供应商连通性没有测试。
- **0.3.6 已部署。** 2026-12-11 00:42（北京时间），用户明确授权且 Antigravity 已退出。只替换两个版本清单、MCP 服务和侧栏资源，校验全部 30 个安装文件，另外 26 个保持原样（含 Hooks、Sidecar、内置头像及 MCP 注册）。未修改宿主、Clash Party、真实配置或真实 DeepSeek。
- [部署清单](<F:/Projects/agy-agent-team-backups/agent-team-0.3.6-fake-ip-20261211-004043-49e9ac70/deployment-manifest.json#L107-L136>)与 [0.3.5 回退副本](<F:/Projects/agy-agent-team-backups/agent-team-0.3.6-fake-ip-20261211-004043-49e9ac70/before/plugin.json>)已核验。若需回退，完全退出宿主后只恢复清单中前后哈希不同的四项，再核对 0.3.5 的哈希。
- 用已安装的 MCP 入口在临时 HOME / 项目与纯回环 TLS 夹具上复核：版本、侧栏哈希、app-only 工具和无效令牌拒绝正确；合成 Fake-IP 经本地 CONNECT 返回模型目录，401 提示不包含凭据。未打开 Antigravity 窗口，未验证真实上游。
- **实机续验：DeepSeek 预设的目录探测已通过。** 用户截图显示在 `settings-zip-manual-01` 的「当前项目」草稿中「连接成功（返回 2 个模型）」，可用项为 `deepseek-flash`、`deepseek-v4-pro`。这只验证连接和目录读取，不代表已保存、生成或启动外部成员。
- **实机续验：自定义 OpenAI 兼容供应商的目录探测已通过。** 用户截图显示「连接成功（返回 3 个模型）」，均未勾选；仍是草稿。两种供应商均只验了连接与目录，不代表推理请求通过。
- **实机续验：更新模型草稿通过。** 在验收看板的「当前项目」范围，自定义供应商 `a6api` 选中 `deepseek-v4.1-flash-1017`；截图显示「已选 1 个模型」和「草稿已更新，共 1 个模型；请保存」，尚未验证保存。
- **实机续验：项目保存通过。** 用户确认显示「模型供应商已保存」；截图已见 `a6api`「凭据已就绪／1 个模型」，重新打开的编辑卡密码框为空、已存密钥仅以掩码显示。未读取本地配置或密钥，也未启动外部成员。
- **实机续验：全局隔离检查通过。** 用户在同一看板切到「全局」后，截图显示该作用域尚未配置模型供应商，`a6api` 没有出现在全局列表。
- **实机续验：项目回读通过。** 同一看板切回「当前项目」后，`a6api` 重新出现，仍显示「凭据已就绪／1 个模型」；编辑卡的密码框为空，仅显示已存密钥的掩码。
- **实机续验：已存密钥用于目录探测通过。** 用户保持原地址与空白密钥框时，截图显示「连接成功（返回 3 个模型）」，保存的目录仍为「已选 1 个模型」。未测推理。
- **实机续验：联网路由界面通过。** 「当前项目」默认搜索为「自动选择」，默认抓取为「HTTP（直连抓取）」，仅有未勾选的抓取回退。未配置搜索供应商时显示「搜索路由未就绪」，符合预期。没有发探测请求。
- **实机续验：联网预设添加卡通过。** 默认选中「内置搜索 / 抓取预设」，「高级设置」折叠。首屏可见提供商、密钥提示和启用开关。未填写凭据、测试或保存。
- **实机续验：联网自定义卡通过。** 截图可见 Provider ID、显示名称、能力类型、API 地址和鉴权方式，「高级设置」收起。实机只验了界面，未配置或测试真实联网供应商。
- **实机续验：ZIP 入口通过。** 导入目标为「当前项目」，「导入后立即启用」默认勾选，「覆盖同名皮肤包」默认未勾选；当前生效为内置包。
- **实机续验：ZIP 导入与自动启用通过。** 用户导入的「原厂商 Logo（社区测试包）」提示成功，当前生效为当前项目的该包；预览显示十个头像，Lead 显示 Gemini。覆盖仍关闭。
- **实机续验：删除二次确认通过。** 用户截图的确认框明确写出「当前项目」与「原厂商 Logo（社区测试包）」，说明启用包会回退到继承或默认头像、显式绑定保留。尚未执行删除。
- **实机续验：项目头像包删除及回退通过。** 用户确认删除后，浏览列表不再显示「原厂商 Logo（社区测试包）」；顶部「当前生效」回到内置「Q 版模型娘（默认）」，项目启用项显示继承全局。该截图验证了包移除和启用回退；绑定保留由隔离回归验证。
- **设置与头像实机验收收尾。** 模型目录、项目作用域及已存凭据回读，联网设置界面，以及 ZIP 导入、自动启用和删除均通过手动检查。联网供应商请求与模型自选 `web_fetch` 未做实机验收；同名覆盖已做隔离回归，未在实机重复。用户保存的 `a6api` 测试供应商和密钥仍留在验收项目，未代为清理。
- **实机补验：外部成员真实生成通过。** 2026-12-11 01:16（北京时间），用户在 `settings-zip-manual-01` 用项目配置 `a6api/deepseek-v4.1-flash-1017`（`https://a6api666.top`）启动 `ext:reasoning-smoke-01`，以 `allowed_tools: []` 发送一轮算术题。Antigravity 侧栏回放显示该成员答出 `37 × 24 = 888` 并给出验算；一轮后为 `idle`，无报错。未创建任务、未改配置，未测试其他模型或各推理档位。

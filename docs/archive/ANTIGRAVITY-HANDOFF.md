# Agent Team 0.3.6 · 给 Antigravity 的开发交接

交接日期：2026-12-11（北京时间）。接手目录：`F:\Projects\agy-agent-team`。这是 Agent Team 插件源码库，不是 Antigravity 主程序、已安装插件目录或实机验收项目。当前工作区无 Git 元数据；不要用 `git status` 判断交接差异或假定存在可回退提交。

## 接手后先做什么

1. 打开上述源码目录并新开 Antigravity 对话。先读本页、[历史开发交接](<F:/Projects/agy-agent-team/HANDOFF.md#L5-L21>)和[设置／部署／实机详细记录](<F:/Projects/agy-agent-team/SETTINGS-HANDOFF.md#L45-L68>)，旧版本的段落仅作历史参考。
2. 以已封存的 [0.3.6 Gemini 审阅 ZIP](<F:/Projects/agy-agent-team/artifacts/agent-team-v0.3.6-gemini-review.zip>)作为当前源码基线。交接时已核对包内 118 个源码文件 SHA-256 与当前工作区完全一致。包内 `review/SOURCE-SHA256.txt` 可供逐文件对比；`review/CHANGE-INDEX.md` 与差异文本对比的是更早的 **0.3.5 设置审阅快照**，不是安装目录。压缩包 SHA-256：`0ec7bc15e55bbbaab22935e98393b53fde5f958f8b2ef187a7e62c687606a460`。
3. **没有预留必须继续写的功能。** 0.3.6 审阅包已准备好，尚未收到针对这份快照的 Gemini 审阅意见。新会话先回报版本、已完成范围和剩余验收；有新需求就按用户指定范围继续。若收到 Gemini 意见，按 P0 / P1 / P2 对照现有源码，先列出可确认的问题、影响、预计改动和回归，再决定修复顺序；无意见时不要自行重做页面或扩大联网权限。

## 已完成与已验证

| 范围 | 最新状态 |
| --- | --- |
| 设置「模型与联网」 | S0–S5 完成：共享范围、分段、脏草稿确认、保存锁、换板／令牌失效、凭据只写；模型预设与自定义、目录发现、高级参数、网络路由及仅抓取回退。实机模型目录（DeepSeek 预设和一个自定义供应商）、项目保存／全局隔离／项目回读、留空调用已存密钥均通过。联网设置只手验界面。 |
| 「头像与绑定」 | 0.3.5 设置之后追加零依赖 ZIP 导入、自动启用和按当前范围的二次确认删除。实机自备 ZIP 导入／启用、测试副本删除和内置回退通过。同名覆盖、绑定保留、恶劣输入和跨范围边界已在隔离回归验证。 |
| 0.3.6 网络热修 | 用户显式配置的供应商兼容 TUN Fake-IPv4 和环境变量代理，并保留 TLS 检查与固定脱敏错误。已部署 0.3.6，原真实主视图、Sidecar、Hooks、内置头像和用户配置未因部署修改。 |
| 实机真实生成 | 用户验证自定义供应商外部成员的单轮生成：只发算术题、`allowed_tools: []`、有实际答复及回放，完成后 `idle`，无报错。不是各推理档位或所有供应商的验证，也不是对热修传输与推理 SDK 共用实现的证明。 |

**尚未实机验收：** 真实联网搜索／抓取供应商请求、模型自主 `web_fetch`、各推理档位。它们不是待修缺陷；没有用户授权时不启动真实访问。验收项目中自定义测试配置仍保留，不打开其凭据文件、不清理；已导入的测试头像副本由用户手动删除。

## 实现入口与不能回退的约束

- **设置页：** [外层导航和令牌](<F:/Projects/agy-agent-team/mcp-server/ui/main.ts>)、[模型设置](<F:/Projects/agy-agent-team/mcp-server/ui/model-settings.ts>)、[联网设置](<F:/Projects/agy-agent-team/mcp-server/ui/web-settings.ts>)。保留 app-only 与 `view_token` 授权、范围、锁和状态失效；模型目录更新只改草稿。同源空 Key 保留，换源分离旧凭据，失败可重试，不让响应或浏览器存储暴露凭据。
- **头像包：** [界面](<F:/Projects/agy-agent-team/mcp-server/ui/avatar-settings.ts>)、[ZIP 读取](<F:/Projects/agy-agent-team/mcp-server/ui/zip-reader.ts>)、[导入事务](<F:/Projects/agy-agent-team/mcp-server/src/ui/avatar-pack-import.ts>)、[作用域写入／删除](<F:/Projects/agy-agent-team/mcp-server/src/ui/avatar-settings.ts>)。默认启用、不覆盖；暂存绑定实际发起的视图令牌与范围，验证后提交。覆盖、单图上传与删除共用包锁；删除只影响当前范围自定义副本，保留绑定、内置及其他范围。
- **传输：** [显式供应商请求](<F:/Projects/agy-agent-team/mcp-server/src/external/configured-json.ts>)、[代理](<F:/Projects/agy-agent-team/mcp-server/src/external/proxy-transport.ts>)、[模型抓取](<F:/Projects/agy-agent-team/mcp-server/src/external/public-fetch.ts>)、[安全诊断](<F:/Projects/agy-agent-team/mcp-server/src/external/provider-diagnostic.ts>)。前者仅对合法 DNS 名称接纳 Fake-IPv4，保留回环直连，使用原域名做环境代理 CONNECT 和 TLS 验证，不发第三方 DNS。后者拒绝 Fake-IP，并只连接验证过的公网地址；不要用只做 DoH 预检、实际重解析的方式放宽 SSRF 防护。实际外部成员生成走不同调用链。

## 隔离回归与发布边界

- 当前 0.3.6 已通过 `npm run build`、隔离 `npm test`（**22 文件／553 项**）和三项烟测。[审阅包](<F:/Projects/agy-agent-team/artifacts/agent-team-v0.3.6-gemini-review.zip>)曾在独立目录解压重建，重建四个入口产物匹配源码库构建，553 项再次通过。不要把历史 0.3.5 的 509 项写成当前基线。
- 环境 Node.js ≥22.19.0，本机曾用 26.13.0。需重跑时把 HOME、USERPROFILE、APPDATA、LOCALAPPDATA 和 TMP 指向临时目录，清除真实凭据／代理环境，仅用临时项目和回环夹具。浏览器烟测需要 Edge（可用 `EDGE_PATH` 指定），脚本均以工作区构建为输入。

```powershell
npm ci # 仅在需要安装锁定依赖的隔离副本中运行
npm run build
npm test
node scripts/smoke-settings-panel.mjs
node scripts/smoke-avatar-panel.mjs
node scripts/smoke-team-lifecycle.mjs
```

- **开发授权不包含发布。** 不要更改已安装的 Agent Team、Antigravity 主程序、Clash Party、真实用户／项目配置或 Sidecar；不要恢复真实 DeepSeek 混编。需要部署时另向用户确认，等用户完全退出 Antigravity，留回退副本并进行逐文件校验。当前 [0.3.6 部署／0.3.5 回退清单](<F:/Projects/agy-agent-team-backups/agent-team-0.3.6-fake-ip-20261211-004043-49e9ac70/deployment-manifest.json#L107-L136>)是历史记录，不是自动操作指令。后续实机仍由用户操作，一次只给一项。

## 可直接发给 Antigravity 的开场提示

> 请在 `F:\Projects\agy-agent-team` 接手 Agent Team 0.3.6。先读 `ANTIGRAVITY-HANDOFF.md`，按其索引查看历史交接、设置实机记录与 0.3.6 审阅基线。先用几句话确认已完成范围、未实测项和开发边界，再按我接下来给的需求或 Gemini 审阅意见推进。没有新需求时先完成只读接手，不重做已验收功能，不改已装插件、真实配置或代理；验证只用隔离目录和回环端点。部署和实机另等我授权。

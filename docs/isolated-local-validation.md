# 本地隔离验收：MCP App、Sidecar 与候选字节

## 1. 先固定候选和隔离边界

- 只在专用隔离副本运行构建、测试和浏览器夹具。副本的工作区、依赖、构建输出 `dist`、临时区和证据目录不得通过链接指回正式目录。正式仓、安装目录和真实宿主状态保持只读；不启动真实宿主，不加载真实配置、凭据、模型或看板，也不运行安装、部署或正式仓 Git 写操作。使用已经准备好的隔离依赖；缺依赖单独报告。
- **从干净环境启动验收进程。** 只在新启动的验收子进程中显式传入环境，不改父会话或系统设置，也不复制整个父环境。白名单只保留启动工具必需的系统变量（如 `SystemRoot`、`ComSpec`、`PATHEXT` 及经核对的 `Path`）。不传入真实提供商、宿主、网络代理或凭据变量；夹具需要的合成值由夹具自行注入。
  - Windows 下将 `TEMP`、`TMP`、`TMPDIR` 指向已准备的专用临时根，`HOME`、`USERPROFILE` 指向独立用户根，`HOMEDRIVE` + `HOMEPATH` 指向同一用户根；`XDG_CONFIG_HOME`、`LOCALAPPDATA`、`APPDATA` 指向隔离根下各自的配置目录。原夹具仍在其 `os.tmpdir()` 下自建子目录。
  - 将 `NPM_CONFIG_CACHE` 指向隔离缓存，`NPM_CONFIG_USERCONFIG`、`NPM_CONFIG_GLOBALCONFIG` 指向专用无凭据的配置文件，设置 `NPM_CONFIG_OFFLINE=true`；缺依赖不切回在线获取。将 `GIT_CONFIG_GLOBAL` 指向专用配置文件、`GIT_ALLOW_PROTOCOL=file` 仅允许本地文件传输；不改变系统或真实全局行尾设置。外层不额外设置 `GIT_CONFIG_NOSYSTEM`，避免与有独立环境的夹具子进程默认行为不一致；这不代表 Git 不读取系统配置。
  - 用同一启动方式先运行 `node -p "JSON.stringify({tmp:require('node:os').tmpdir(),home:require('node:os').homedir()})"`，确认返回的绝对路径分别对应专用临时根和用户根。不符就停止；这只核对验收启动环境，不证明所有下游进程均继承相同设置。
- **运行前确认授权。** [阅读夹具](../scripts/reading-smoke-fixture.mjs#L103-L115)会在临时工作区初始化 Git、设置该夹具仓的本地配置并提交合成样本；[转达测试](../mcp-server/tests/v063-transcript.test.ts#L85-L87)和 [Sidecar 测试](../mcp-server/tests/sidecar-web-ui.test.ts#L241-L250)都会自动删除自建临时目录，[浏览器夹具](../scripts/settings-smoke-fixture.mjs#L342-L353)还会关闭自身进程并收尾。执行相关命令（包括全量测试和首红）前，先确认本次夹具所需的 Git 写入及自动收尾已获明确授权；否则停在相关命令前，不计通过。授权不涵盖删除隔离根、既有目录或证据。有残留时记录归属和路径，不自动补删。
- 验收前后用只读证据核对正式仓状态及已获准检查的正式目录范围，确认本轮没有写入。若有并行改动、目录不可检查或证据不足，注明范围和原因，不记为“已证明无变化”。

## 2. 以原始字节复制并核对

1. 冻结获准的候选输入清单，覆盖要复制的基线文件、已批准的工作树差异和**获准的未跟踪测试**（例如包含快捷消息回归时，把 [host-message.test.ts](../mcp-server/tests/host-message.test.ts) 明确列入）。仅导出旧提交会漏掉后两类。不要把无关未跟踪文件、真实数据、Git 元数据、旧构建或旧证据混进清单。
2. 在源端按清单记录原始 SHA-256。证据清单用 UTF-8 无 BOM，每行 `64 位小写 SHA-256 + 两个空格 + 候选根相对路径 + LF`，路径用 `/`。拒绝绝对路径、空段、`.` / `..`、链接（含 Windows junction）、同一路径重复（Windows 上也要检查仅大小写不同的路径），以及清单之外或缺失的候选输入。
3. 只把获准输入按字节复制到隔离副本，不经文本读写、编辑器保存、Git checkout 或全仓行尾归一化。构建前先核对清单路径和条目数，再逐项比较源、目标原始 SHA-256；任何差异都先停下排查。构建产物、隔离依赖和验收证据不计入候选输入。不要修改全局 Git 行尾设置。
4. 同时记录清单内 CSS 的文件字节数、独立 `LF` 数和 `CRLF` 对数。下面用 PowerShell 7 检查主样式；`$sourceRoot` 与 `$candidateRoot` 是经核准的绝对路径。先确认根和路径各段均无链接。逐一替换 `$relative` 可计算其他清单项的哈希；CSS 才额外输出行尾统计。

```powershell
$relative = "mcp-server/ui/styles.css"
foreach ($root in @($sourceRoot, $candidateRoot)) {
    $path = Join-Path $root $relative
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
    "$root :: $hash  $relative"
    if ($relative -like "*.css") {
        $bytes = [IO.File]::ReadAllBytes($path)
        $raw = [Text.Encoding]::Latin1.GetString($bytes)
        $lf = [regex]::Matches($raw, '(?<!\r)\n').Count
        $crlf = [regex]::Matches($raw, '\r\n').Count
        "CSS bytes=$($bytes.Length) LF=$lf CRLF=$crlf"
    }
}
```

`LF` 不重复统计 `CRLF` 中的 `LF`。如另有授权测试归档路径，把归档解出的字节与同一源清单对照，单独记录 CSS 体积和行尾；不要用归档结果替换验收副本。

## 3. 在隔离副本执行并分别记录

| 验收边界 | 现有命令与实际覆盖 |
| --- | --- |
| MCP App 模拟 | `npm test -- mcp-server/tests/host-message.test.ts`：真实 UI 模块 + 内存 DOM、模拟 SDK 宿主，覆盖快捷消息的正常返回和拒收；不启动浏览器或真实宿主。 |
| Sidecar 实际回环 | `npm test -- mcp-server/tests/sidecar-web-ui.test.ts`：启动真实 Web 服务和桥接，在 `127.0.0.1` 使用系统分配端口（`port: 0`）；读取自建状态、合成板和合成日志，验证页面入口、工具桥及 SSE。不启动正式 Sidecar，也不读取真实宿主状态。 |
| Edge 隔离浏览器冒烟 | 按改动选 `node scripts/smoke-settings-panel.mjs` 或 `node scripts/smoke-reading.mjs`（先构建）。[共享夹具](../scripts/settings-smoke-fixture.mjs)从副本启动 MCP stdio 服务，以本地页面模拟 MCP App 宿主；使用合成模型/响应、独立 home、板和 Edge `--user-data-dir`。页面 HTTP 和 CDP 分别使用动态回环端口，不接管用户的浏览器配置。没有可用 Edge 时注明未验。 |
| 安装入口和真实 GUI | `npm test -- mcp-server/tests/plugin-config.test.ts` 对仓内注册声明等做静态检查，不启动宿主。真实宿主的安装、启动、发现入口、辅助面板和 GUI 交互均不在本地验收范围，单列“未测”。[MCP 注册](../mcp_config.json)存在 `env` 不代表宿主已经按预期传递环境；[Sidecar 清单](../sidecars/team-wake/sidecar.json)未声明 `env`，不假设支持注入。不直接运行安装用的唤醒入口。 |

字节核对无误且适用夹具已获授权后，先跑对应聚焦测试，再在同一候选执行：

```powershell
npm run typecheck
npm run build
npm test
```

按需补上表中的浏览器冒烟。分别记录候选清单及其 SHA-256、条目数、CSS 核对、正式目录只读核对范围、运行环境、逐条命令退出码、通过/失败/跳过或未验原因、收尾与残留情况。回环或模拟通过不能替代真实宿主验收；超时、夹具报错及跳过不得记作通过。

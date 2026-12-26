# 架构

[English](EN-Architecture.md)

`copilot-relay` 是一个本地服务，让 Claude Code 和 Codex 使用 GitHub Copilot 订阅。
客户端用自己的协议与中继通信；中继选择上游路由，协议不同时进行翻译，再用客户端的协议作答。
本页是给维护者的地图：有哪些部件，请求如何穿过它们，边界在哪里。
各部件内部的规则及其理由见[内部实现](ZH-Internals.md)。

## 整体形状

```mermaid
flowchart TD
    Claude["Claude Code"] -->|"Messages"| Server["接入检查与 HTTP 服务"]
    Codex["Codex"] -->|"Responses"| Server
    Server --> Routes["路由与请求策略快照"]
    Routes --> Translate["Chat / Responses 翻译"]
    Routes --> Native["原生 Claude Messages"]
    Routes --> Pass["Responses 直通"]
    Translate --> Upstream["GitHub Copilot"]
    Native --> Upstream
    Pass --> Upstream
    Config["配置与模型目录"] -.-> Routes
    Auth["实时 token 刷新"] -.-> Upstream
    Routes -.-> Capture["私有请求捕获"]
```

## 请求流程

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as 本地路由
    participant U as GitHub Copilot
    C->>R: POST /v1/messages
    R->>R: 接入检查，固定策略，再读取正文
    alt 选择了原生 Claude
        R->>U: POST /v1/messages，保留历史与控制字段
    else 翻译路径
        R->>U: POST /responses 或 /chat/completions
    end
    U-->>R: JSON 或 SSE
    R-->>C: Claude JSON 或 SSE
```

- `src/routes/claude.ts`（`claudeRoutes`、`handleClaudeMessageRequest`）先尝试原生 Claude；否则由
  `src/copilot/chat.ts` 中的 `createChatCompletions` 选择 chat 或 Responses。
- `src/routes/responses.ts` 服务 Codex：转发到 Copilot `/responses`，或为 Claude 模型翻译成原生
  Messages。见 [Codex](ZH-Codex.md)。
- `snapshotProxyConfig` 和 `snapshotRuntimeState` 在整个请求期间固定策略和目录，包括重试和搜索轮次。
  只有 bearer token 保持实时，所以下一次尝试会使用刷新后的 token。
- WebSearch 回合可能增加搜索和一次最终的模型调用。

## 公开 API

| 路由 | 由谁应答 |
| --- | --- |
| `POST /v1/messages` | Copilot，经三条上游路由之一 |
| `POST /v1/messages/count_tokens` | 中继，用本地 tokenizer |
| `GET /v1/models` | 中继，依据 `models` 和缓存的目录 |
| `POST /v1/responses` | Copilot；供 Codex 使用 |
| `GET /healthz` | 中继：`{"ok": true, "version": "..."}` |
| `GET\|HEAD /api/hello` | 中继：空的 `200`，供 Claude Code 探测连通性 |

没有产品决策，不要增加公开路由。`POST /v1/responses` 是唯一的 OpenAI 兼容路由。

### 接入检查

`src/server.ts` 在读取正文之前，按以下顺序检查每个请求：

| 检查 | 不通过时返回 |
| --- | --- |
| `Host` 是 loopback 或配置的主机名，且端口是实际监听端口 | `403` |
| 如果带有 `Origin`，它必须是同一个 origin | `403` |
| 设置了 `apiKey` 时，`x-api-key` 或 `Authorization: Bearer` 带有该密钥；`/healthz` 和 `/api/hello` 不需要 | `401` |
| 发往消息、计数或 Responses 路由的非空 POST 正文是 `application/json` | `415` |

此后，`model` 不是已选 ID 时返回 `400`。未知路由返回 `500`，其 payload 会记入日志，供兼容性排查。

没有 `apiKey` 时，这些检查**不是网络认证**：任何能连到该端口的程序都能使用你的 Copilot 账号。请让
`host` 保持在 loopback，或先设置 `apiKey`。见[配置说明](ZH-Configuration.md)。

### 廉价接口能证明什么

`/healthz`、`/api/hello` 和 `/v1/models` 从不联系 Copilot。Copilot token 过期后它们照样返回 `200`，
所以 `200` 只说明中继在监听。`POST /v1/messages` 和 `POST /v1/responses` 会使用 token 并调用
Copilot，这正是 `copilot-relay status --deep` 存在的原因。

`/healthz` 里的 `version` 属于正在应答的进程，不是 CLI。`status` 比较两者，提示升级后需要重启。

## 模型路由

`models` 是客户端允许列表。`src/lib/models.ts` 先去掉请求 ID 的首尾空白、忽略大小写并移除 `[1m]`，
再做匹配。没有别名，也不会回退到默认模型。见[选择模型](ZH-Models.md)。

模型走哪条上游路由是另一个问题，由 `src/copilot/endpoint.ts` 根据目录列出的端点决定。
新增模型不需要改代码。`claudeUpstreamApi` 可以为 Claude 模型强制指定路由，
见[配置说明](ZH-Configuration.md)。原生请求失败或被拒答时，绝不会暗中改走其他路由；
原生签名历史也不能与翻译后的历史混用。

## 主要模块

| 模块 | 作用 |
| --- | --- |
| **命令** | |
| `src/main.ts`、`src/completion.ts` | 注册各个命令；Shell 补全 |
| `src/start.ts`、`src/stop.ts`、`src/restart.ts` | 运行和结束中继 |
| `src/launch.ts`、`src/lib/windows-command.ts` | `launch`：一次 Claude Code 会话，需要时自带中继 |
| `src/background.ts`、`src/lib/background-job.ts` | `start --background`：各系统上的登录任务 |
| `src/status.ts`、`src/lib/relay-probe.ts`、`src/lib/recent-requests.ts` | 中继状态、健康检查和最近一小时的请求 |
| `src/setup.ts`、`src/lib/client-setup.ts` | 规划并应用客户端设置，每个客户端一个适配器 |
| `src/models.ts`、`src/models-select.ts` | 列出、探测和选择模型 |
| `src/logs.ts`、`src/replay.ts` | 读取日志；离线重放捕获的请求 |
| `src/cache.ts`、`src/usage.ts` | 从日志读出 prompt 缓存命中率；GitHub 报告的 Copilot 套餐与配额，或 token 与估算费用 |
| `src/lib/usage-totals.ts`、`src/lib/usage-report.ts` | 每日 token 与费用合计；`usage --by` 报告 |
| **服务与路由** | |
| `src/server.ts` | 接入检查、路由表、请求日志、探测接口、未知路由 |
| `src/lib/http-server.ts`、`src/lib/event-stream.ts` | 在 Node 自带的 HTTP 服务器上收请求、发应答；读写 server-sent events |
| `src/routes/claude.ts` | Messages、token 计数、模型列表 |
| `src/routes/responses.ts` | 供 Codex 使用的 Responses 路由 |
| **Claude 协议** | |
| `src/claude/translate.ts`、`src/claude/stream.ts` | Claude 与 chat 互译；`stream.ts` 维护 SSE block 状态 |
| `src/claude/web-search.ts`、`src/claude/web-search-stream.ts` | 由中继自己执行的搜索，同时保持流式输出 |
| `src/claude/billing-line.ts` | 从 system prompt 移除 Claude Code 的计费行 |
| `src/claude/initiator.ts` | 判断请求由人还是 Claude Code 发起（`x-initiator`） |
| `src/claude/tool-names.ts`、`src/claude/tool-changes.ts` | Copilot 接受的工具名；对话中途加入的工具 |
| **Codex 协议** | |
| `src/codex/request.ts`、`src/codex/item-ids.ts` | 对 GPT 请求及其流所做的少量改动 |
| `src/codex/messages.ts`、`src/codex/thinking.ts` | 为 Claude 模型把 Responses 转成原生 Messages |
| `src/codex/setup.ts`、`src/codex/catalog.ts`、`src/codex/installed-models.ts` | Codex 的设置与模型目录 |
| **Copilot 一侧** | |
| `src/copilot/client.ts` | Header、token、重试、计时 |
| `src/copilot/chat.ts`、`src/copilot/responses.ts`、`src/copilot/native.ts` | 每条上游路由一个适配器 |
| `src/copilot/models.ts`、`src/copilot/endpoint.ts` | 目录、限制、effort 和路由选择 |
| `src/copilot/tool-schema.ts` | Copilot 接受的工具 schema |
| `src/copilot/sse.ts`、`src/copilot/stream.ts` | 读取事件流；流完整性检查 |
| **共用** | |
| `src/lib/app-config.ts`、`src/lib/config.ts`、`src/lib/state.ts` | 配置文件、热重载、请求快照 |
| `src/lib/auth.ts` | GitHub 登录与 Copilot token 刷新 |
| `src/lib/http-client.ts` | 基于 `node:http` 的 HTTP 客户端：长连接、时间限制、重定向和代理隧道 |
| `src/lib/upstream-dispatcher.ts` | Copilot 与 GitHub 共用的唯一客户端，支持 `upstreamProxy` |
| `src/lib/preflight.ts` | 启动检查 |
| `src/lib/tokenizer.ts`、`src/lib/bpe.ts` | token 计数：聊天格式的开销；各种编码 |
| `src/lib/lifecycle.ts` | 查找和停止中继进程；pid 文件 |
| `src/lib/log.ts`、`src/lib/console-log.ts`、`src/lib/redact.ts`、`src/lib/request-trace.ts` | 日志、脱敏、捕获与请求结果 |
| `src/lib/atomic-file.ts`、`src/lib/stable-read.ts`、`src/lib/file-identity.ts` | 安全读取和替换用户文件 |
| `src/lib/terminal.ts` | 所有视图的表格、标记和颜色 |

## 启动流程

`src/start.ts` 中的 `startRelay` 依次执行：

1. `readAppConfig` 校验配置，只补充缺失的键。如果该地址上已有中继应答，`start` 到此为止。
2. `configureUpstreamDispatcher` 按 `upstreamProxy` 建立连接。
3. `setupProxyAuth` 读取或刷新 GitHub 与 Copilot token。
4. `validateUpstream` 对照目录检查每个已选 ID 及其路由，只向默认模型发送一次短请求。
5. `startServer` 绑定 socket，`writeRelayPidFile` 记录进程。
6. `watchAppConfig` 监听配置，用于热重载。

检查失败时，启动会在绑定 socket 之前停止。其他已选模型不会被试用。GitHub 用户查询与这些步骤并行，
没有步骤等待它。`start` 从不写客户端设置。

## 生命周期边界

收到 `SIGINT` 或 `SIGTERM` 时，`startRelay` 停止接受连接，并立即调用 `closeIdleConnections()`。
活动请求有 2 秒时间，之后由 `closeAllConnections()` 结束。这段宽限必须短于 `stop` 发送 `SIGKILL`
之前等待的 5 秒。最后，中继删除自己的 pid 记录，并写完捕获和日志。崩溃或 `SIGKILL`
无法保证文件完整。

`status` 和 `stop` 有意用不同的方式查找中继。`findRelayOnPort` 只回答配置端口的情况；
`findRelayProcessIds` 扫描整台机器，让 `stop` 能结束任何端口上的遗留进程。
见[内部实现](ZH-Internals.md)。

## 运行期文件

中继为自己写入的内容都在 `~/.copilot-relay/` 下：

| 路径 | 内容 |
| --- | --- |
| `config.yaml` | 设置 |
| `github_token` | 长期登录 token |
| `copilot_token.json` | 短期 Copilot token 及其刷新时间 |
| `copilot-relay.pid` | 运行中中继的主机、端口、pid、启动时间和版本 |
| `logs/copilot-relay.<local-date>.log` | 每个本地日期一个日志文件 |
| `failures/<local-date>/<request-id>/` | 失败或结果不明的请求捕获 |
| `captures/<local-date>/<request-id>/` | `logLevel: debug` 时的全部捕获 |
| `codex-models.json` | 供 Codex 使用的模型目录 |
| `client-picks.json`、`client-verifications/`、`setup-receipts/` | 你选了哪些客户端，以及 setup 写了什么 |
| `backups/`、`imports/` | 被修改设置的首份原件；Claude Desktop 导入文件 |
| `usage.json` | 按模型与路由的每日 token 与费用合计 |
| `update-check.json` | npm 最近一次的答复 |
| `background/` | 后台任务指向 Node 的链接，名为 `Copilot Relay` |

每个捕获目录包含 `meta.json`、`client-request.bin`、`client-response.bin`，以及每次上游调用的
`upstream-<order>-request.bin` 和 `-response.bin`。

## 配置模型

可能因人而异的行为是 `config.yaml` 中的一个键，而不是常量。`readAppConfig()` 保留你的文本，
只补充缺失的键，所以改变默认值只影响新安装。无效值会报错，文件保持原样。监听器只读；
错误的修改会保留上一次有效的设置。每个键、默认值以及是否需要重启，
见[配置说明](ZH-Configuration.md)。

## 日志

`src/lib/log.ts` 把每条日志写成一行，同时输出到控制台和对应本地日期的文件。在任何级别，
它都会先去掉敏感的 URL 尾部（`scrubSensitiveUrls`）和已登记的密钥。日志中的 HTTP `200`
不能证明答案已完成；请求结果条目会报告停止原因、拒答和 token 用量。

`src/lib/request-trace.ts` 可以在日志之外保存完整的请求和响应正文。这些正文**不脱敏**：
提示词和工具结果可能含有密钥，所以绝不要分享捕获目录。录制从不改变请求、路由或重试。保留什么、
保留多久以及如何重放，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

## 测试策略

单元测试覆盖不需要服务器的逻辑：路由、配置和协议边界情况。集成测试让中继对接本地模拟的
Copilot，大多在进程内经由 `createServer(config).fetch`。任何测试都不调用真实的 Copilot 或 GitHub。命令和 CI 矩阵见[开发指南](ZH-Development.md)。

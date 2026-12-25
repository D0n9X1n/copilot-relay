# 运行原理

[English](EN-How-It-Works.md)

`copilot-relay` 是一个本地 Claude Messages API relay，后端使用 GitHub
Copilot。它也向 Codex 提供 OpenAI Responses API，见 [Codex](ZH-Codex.md)。

Claude Code 访问：

```text
http://127.0.0.1:4142/v1/messages
```

`copilot-relay` 将请求路由到 GitHub Copilot，选择翻译或保留原生 Claude Messages。
请保持 loopback 监听：Host/Origin/JSON 检查只是本地接入控制，不是网络认证。要为其他
机器提供服务，先设置 `apiKey`，再把 `host` 绑定到 loopback 以外；见[配置](ZH-Configuration.md)。

本页是简版。设计地图见[架构](ZH-Architecture.md)；其背后的机制与不变量见
[内部实现](ZH-Internals.md)。

## 请求流程

```mermaid
flowchart TD
    C["Claude Code"] -->|"POST /v1/messages"| R["接入检查与固定请求策略"]
    R --> T["Chat / Responses 翻译"]
    R --> N["原生 Claude Messages"]
    T --> U["GitHub Copilot"]
    N --> U
    U --> B["Claude JSON 或 SSE 响应"]
    B --> C
    R -.->|"失败或 debug 捕获"| D["私有已观察正文捕获"]
    B -.-> D
    D -.-> P["用当前 handler 离线重放"]
```

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as 本地中继
    participant U as GitHub Copilot
    C->>R: Claude 消息与工具
    R->>R: 快照路由、控制字段与目录
    R->>U: 使用实时凭据发送翻译或原生请求
    U-->>R: JSON 响应或流式 chunk
    R-->>C: Claude 响应或流式事件
```

源码入口是 `src/server.ts`（`createServer`）和 `src/routes/claude.ts`
（`claudeRoutes`、`handleClaudeMessageRequest`）。`src/copilot/native.ts` 在翻译之前
选择原生 Claude，否则由 `src/copilot/chat.ts`（`createChatCompletions`）选择
chat/Responses。WebSearch 可能增加检索和最终模型调用。重载影响下一请求，不改变活动
回合的策略；token 刷新仍实时生效。

## 启动流程

```mermaid
flowchart TD
    A[copilot-relay start] --> B[校验配置，只补充缺失默认值]
    B --> C[读取或刷新认证]
    C --> D[校验所选 ID 和路由，只探测默认模型]
    D --> E[监听 host 和 port]
    E --> F[写入 PID 记录]
    F --> H[监听配置热重载]
```

`src/start.ts`（`startRelay`）在绑定端口前运行 `validateUpstream`。每项选择均需通过目录和路由校验，但只有第一项收到推理探测。监听器就绪后才写入 PID。`start` 不配置客户端；请另行运行 `copilot-relay setup`。

## 停止

收到 `SIGINT` 或 `SIGTERM` 时，`startRelay` 停止接受新连接，并立即调用
`closeIdleConnections()`。活动请求有 2 秒宽限期，之后关闭剩余连接；服务关闭后清理 PID
记录，再等待捕获及日志写入；崩溃/SIGKILL 不能保证文件完整。连接宽限期比 stop 升级为
强制结束前的 5 秒等待更短。修改 host 或 port 不会移动现有监听器，需重启重新绑定。
源码与检测边界见[架构](ZH-Architecture.md)。

## 公开 API

公开 Claude Code 需要的接口，以及 Codex 使用的接口：

- `POST /v1/messages`
- `POST /v1/messages/count_tokens`
- `GET /v1/models`
- `GET /healthz`
- `GET|HEAD /api/hello`
- `POST /v1/responses` —— 供 Codex CLI 和 Codex app 使用的 OpenAI Responses API

`/api/hello` 是 Claude Code 在启动以及正常请求前后发送的连通性探测接口。它与
`/healthz` 一样由本地直接返回，不会访问 Copilot，因此返回 `200` 只说明中继正在
监听，并不代表它能够正常处理请求。若需确认后者，请使用
`copilot-relay status --deep`。

`/healthz` 返回 `{"ok": true, "version": "..."}`，其中 `version` 是**正在应答的那个
进程**的版本 —— 也就是运行中的中继本身，而不是发起询问的那个 CLI。正因如此，
`copilot-relay status` 才能告诉你：新版本已经装上了，但进程还没有重启。

其他 OpenAI 兼容接口（例如 Chat Completions）不会对外公开。

## 模型路由

`models` 是非空有序的客户端允许列表，第一项为 setup/启动探测的默认 ID。Messages、token 计数和 Responses 在规范首尾空白、大小写及 `[1m]` 后要求精确匹配已选 ID。缺失、格式错误或未选中的 ID 会在请求触发的目录发现或流式响应前返回 HTTP 400，没有系列别名或模型回退。仅存在于目录中不赋予权限。旧桌面配置中的虚构路由也会被拒绝。后台标题/Explore/Haiku/子代理请求遵守相同规则。`GET /v1/models` 公布所选列表。显式内部搜索后端与临时深度探测选择保持独立。见[选择模型](ZH-Models.md)。

## Copilot 上游接口

上游路径包括 `/chat/completions`、`/responses` 和原生 `/v1/messages`。
`gpt-6-astra`、`gpt-5.6-sol`、`gpt-5.4` 及 `gpt-5.5`/`gpt-5.6` 系列使用 `/responses`，Claude
模型默认使用原生 `/v1/messages`。

默认的 `claudeUpstreamApi: auto` 在目录公布支持时启用原生 Claude，否则走目录公布的
翻译路由；`messages` 强制原生，`chat-completions` 保留 `/chat/completions`。
非 Claude 路由不变。原生传输保留签名 thinking 和控制字段，不会为了错误或拒答隐蔽
回退。不能假定旧 chat bridge 会话与原生历史能够互换。2026-12-07 用真实 Claude Code
会话做的匹配基准测试显示，原生缓存率不低于 chat，提示 token 更少，两条路由都没有拒答。
结果（包括更早那次中断的试验）见[内部实现](ZH-Internals.md)，协议选择见
[配置说明](ZH-Configuration.md)。

## 认证和 token

`github_token` 是通过 device login 得到的长期来源 token。

`copilot_token.json` 缓存短期 Copilot bearer token：

```json
{
  "refreshedAt": 0,
  "refreshIn": 0,
  "token": "..."
}
```

启动时，如果缓存的 Copilot token 还有超过 60 秒有效期，就直接复用；
否则使用 `github_token` 刷新。

认证逻辑不会记录 bearer 值；但这不保证你写进提示词或工具结果的密钥也会被隐藏，
包括失败/debug 捕获中的密钥。

## 流式响应

翻译路径将 Copilot chat chunk 转为 Claude SSE，明确维护 block start/delta/stop 顺序。
原生路径保留 Claude block 与签名 thinking，并检查真实终止事件，不把 EOF 当作成功。
完成诊断把拒答、输出预算耗尽与已报告缓存用量同 HTTP 200 分开。

声明 WebSearch 不会禁用流式。搜索决策在客户端执行工具前被拦截；原生 bridge 搜索只允许
自动选择，每回合最多五次搜索，并行执行。续接及历史细节见[内部实现](ZH-Internals.md)。

## Debug 捕获与离线重放

默认的 `captureFailures: true` 把每个已接入 `/v1/*` POST 实际观察到的客户端/上游/
下游原始正文流式写入私有磁盘上的 `~/.copilot-relay/failures/<local-date>/<request-id>/`。
结束后删除无异常且完整的请求，保留失败/无法确定的结果。删除不是安全擦除。`false`
禁用仅保留失败的录制，但 `logLevel: debug` 仍在
`~/.copilot-relay/captures/<local-date>/<request-id>/` 下保留全部已接入捕获。两种目录
共用 `logRetentionDays`，没有总磁盘配额。捕获不改变上游响应、路由或重试。
认证 header 不会收录，但提示词
及工具结果本身可能包含密钥：**绝不要整份分享这些捕获**。普通日志仍是有界单行条目，
捕获失败或过载会明确标为不完整。

`copilot-relay replay <request-id|directory>` 仅使用记录的传输和刷新结果运行当前
handler，不建 socket、不认证，也不写 token/config。UUID 会搜索两个根目录，拒绝重复
ID。它重放 Messages、token 计数和 Responses 的捕获；其他路径只供查看（重放报告
`UNSUPPORTED`）。匹配表示本地转换仍与记录一致，
不代表 Copilot 现在会给出相同答案。限制及退出码见
[日志与问题排查](ZH-Logging-Troubleshooting.md)。

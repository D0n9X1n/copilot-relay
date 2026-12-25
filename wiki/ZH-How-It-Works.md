# 运行原理

[English](EN-How-It-Works.md)

Claude Code 使用 Claude Messages API，Codex 使用 OpenAI Responses API。`copilot-relay`
在你的机器上运行，两者都接受，并用你的 GitHub Copilot 订阅作答。客户端通过 `http://127.0.0.1:4142`
与它通信。

本页是简版。代码地图见[架构](ZH-Architecture.md)，精确规则见[内部实现](ZH-Internals.md)。

## 一个请求

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as copilot-relay
    participant U as GitHub Copilot
    C->>R: 消息与工具
    R->>R: 检查请求，固定它的设置
    R->>U: 同一个请求，必要时翻译
    U-->>R: 一次性或流式的回答
    R-->>C: 一次性或流式的 Claude 回答
```

- **检查。** 请求必须发给中继的地址，在你设置了 `apiKey` 时带上它，并且指明列表中的一个模型，
  否则中继会拒绝。没有 `apiKey` 就无法证明调用者是谁，所以请让 `host` 只监听本机，或先设置密钥。
  见[配置说明](ZH-Configuration.md)。
- **固定设置。** 请求始终使用它开始时的设置。修改 `config.yaml` 从下一个请求起生效。
- **发送。** Copilot 有三种接口，中继选用 Copilot 为该模型列出的那一种。Claude 模型通常走
  `/v1/messages`，这是 Claude 自己的格式，所以带签名的思考和工具历史可以直接通过。其他模型走
  `/responses` 或 `/chat/completions`，由中继双向翻译。
- **流式。** 回答随到随发。中继会等待真正的结束标记，所以连接中断会报告为错误，不会当作完整的回答。
- **搜索。** 中继通过 Copilot 模型自己执行 Claude Code 的 WebSearch，每回合最多五次搜索，
  然后让模型作答。

Codex 使用 `POST /v1/responses`，见 [Codex](ZH-Codex.md)。

## 模型

`config.yaml` 中的 `models` 是一个有序的 Copilot 模型 ID 列表。请求必须指明其中之一。
中继从不换用别的模型，对 Claude Code 的后台请求也一样。第一个 ID 是默认模型，由 setup 写入，
也在启动时测试。见[选择模型](ZH-Models.md)。

## 登录

`copilot-relay auth` 或首次 `start` 会用设备代码登录 GitHub，并保存一个长期 token。
中继用它换取短期的 Copilot token，并自动续期。两个 token 都不会写入日志。

## 启动与停止

```mermaid
flowchart TD
    A["copilot-relay start"] --> B["读取配置，补充缺失的键"]
    B --> C["登录或刷新 token"]
    C --> D["检查每个模型，测试第一个"]
    D --> E["监听 host 和 port"]
    E --> F["处理请求并监听配置"]
    F -->|"stop、SIGINT 或 SIGTERM"| G["关闭空闲连接"]
    G --> H["给活动请求 2 秒"]
    H --> I["写完剩余日志并退出"]
```

检查失败时，启动会在监听之前结束。`start` 不修改任何客户端的设置，需要时请运行
`copilot-relay setup`。修改 `host` 或 `port` 需要重启。`copilot-relay start --background`
让中继在每次登录时运行，见[在后台运行](ZH-Background.md)。

## 它在正常工作吗？

`copilot-relay status` 询问中继是否在运行。这不会调用 Copilot，所以看不出 token 是否过期。
`copilot-relay status --deep` 会经 Copilot 发送一个真实的小请求。见[命令](ZH-Commands.md)。

## 出错的时候

中继保存每日日志，以及失败请求的私有副本。`copilot-relay replay` 在本机重新运行这样的副本，不调用
Copilot。它说明中继现在是否仍以同样方式处理该请求，而不是 Copilot 今天会怎样回答。

这些副本原样包含你的提示词和工具结果，其中的密钥也在内。**绝不要分享整份副本。** 保存什么、
保存多久、如何关闭，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

## 从哪里读代码

| 步骤 | 源码 |
| --- | --- |
| 请求检查与路由 | `src/server.ts`、`src/routes/claude.ts`（`claudeRoutes`） |
| 选择 Copilot 接口 | `src/copilot/endpoint.ts` |
| 启动，以及停止时的 `closeIdleConnections` | `src/start.ts`（`startRelay`） |

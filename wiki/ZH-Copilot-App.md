# GitHub Copilot app 与 Copilot CLI

[English](EN-Copilot-App.md)

GitHub Copilot app 和 Copilot CLI 可以使用自定义模型提供方，GitHub 称之为 bring your own
key（BYOK），目前是预览功能。中继通过 `GET /v1/models` 公布有序选择。转发的用量会记在中继日志与 `copilot-relay cache` 中。

app 本身已经直接连接 GitHub Copilot，模型也相同。如果你想在一个地方查看所有客户端的日志和
prompt 缓存命中率，就让它经过中继；否则内置提供方也能完成同样的工作，还少一跳。经过中继的
用量仍然占用你自己的 Copilot 席位：见[配置说明](ZH-Configuration.md)中的“仅限个人使用”。

这已用 Copilot CLI 1.0.103 对一个真实运行的中继验证，它与 app 运行同一套提供方引擎：在
GPT-6 Astra 和 Claude Opus 5.5 上，一次普通回复和一次五步工具调用会话都正常完成。

## 选择提供方设置

中继支持这些客户端所用的其中两种接口格式。选择一行：

| 提供方类型 | Base URL | 中继路由 | 结果 |
| --- | --- | --- | --- |
| OpenAI-compatible，wire API 选 **Responses** | `http://127.0.0.1:4142/v1` | `POST /v1/responses` | 适用于 Copilot 在中继所需端点上提供的暴露模型：Claude 模型需要 `/v1/messages`，其他模型需要 `/responses`。其他模型会得到 HTTP 400 `relay_unsupported_endpoint`。推荐。 |
| **Anthropic** | `http://127.0.0.1:4142` | `POST /v1/messages` | 适用于 Copilot 在中继可用端点上提供的暴露模型：大多数模型为 `/chat/completions` 或 `/responses`，Claude 模型为 `claudeUpstreamApi` 所选的端点。Copilot CLI 会提示它不知道 Anthropic 类型下 `gpt-6-astra` 的 token 倍率，所以该模型的 token 估算只是近似值。 |
| OpenAI-compatible，wire API 选 **Chat completions**（默认） | `http://127.0.0.1:4142/v1` | `POST /v1/chat/completions` | 不可用。中继不提供这个路由，会返回 `500 Unsupported Claude API route`。 |

如果 `config.yaml` 中的端口不是 `4142`，请改用你的端口。Responses 的 base URL 以 `/v1`
结尾，因为客户端会追加 `/responses`；Anthropic 的不带 `/v1`，因为客户端会追加
`/v1/messages`。

使用 Responses wire API 时，中继把 GPT 请求透传给 Copilot `/responses`，把 Claude 请求
转换为原生 Messages，与 Codex 相同；见 [Codex](ZH-Codex.md)。

## Copilot app

运行 `copilot-relay setup copilot-app --details` 查看每个所选 ID 应使用哪个 wire API。在应用内打开 **Settings → Model providers**，添加一个提供方并填写：

| 字段 | 值 |
| --- | --- |
| Name | `Copilot Relay (local)` |
| Type | OpenAI-compatible |
| Base URL | `http://127.0.0.1:4142/v1` |
| Wire API | Responses |
| API key | 你的中继 `apiKey` |

保存提供方并刷新模型发现。中继按[模型列表](ZH-Models.md)公布 ID 与显示名称。如果客户端版本需要手动添加，请使用该提供方的真实模型 ID，而不要借用其他厂商的别名。例如，`gpt-6.2-astra` 可标为 `GPT-6.2 Astra · Relay`，`claude-opus-5.5` 标为 `Claude Opus 5.5 · Relay`。

如果表单没有 Responses 选项，改用 Anthropic 类型，base URL 填 `http://127.0.0.1:4142`，
密钥和模型不变。

API key 是 `~/.copilot-relay/config.yaml` 中 `apiKey` 的值，app 会把它存进操作系统的安全
存储。`apiKey` 为空时中继接受任何密钥，所以表单必须填写时随便填一个占位值即可。

如果表单要求填写 token 上限，请使用 Copilot 为每个模型公布的值。中继启动时会在
`Model token limits` 行记录它们；[配置说明](ZH-Configuration.md)中的“使用模型的完整 context
和输出预算”解释了这些值，以及为什么输出需要在总 context 中留出空间。

`copilot-relay setup copilot-app` 报告 `manual` ，因为需要在应用内保存提供方；不会写入 app 的私有存储或操作系统凭据。`start` 不配置这两个 Copilot 客户端。

## 配置 Copilot CLI

运行 `copilot-relay setup copilot-cli` 将中继配置为提供方，列出兼容模型及其显示名称，并保留其他提供方。环境变量可能覆盖文件，请核对 setup 结果。默认文件是 `$COPILOT_HOME/providers.json`（通常为 `~/.copilot/providers.json`），可用 `COPILOT_PROVIDERS_CONFIG` 指定其他文件。setup 仅添加或更新自己管理的提供方和模型。兼容 Responses 的模型使用 Responses 提供方；仅兼容 Messages 的模型使用 Anthropic 提供方；有目录名称时显示该名称。如果结果为 `overridden`，可用 `copilot-relay setup copilot-cli --details` 查看具体覆盖项。未明确指定提供方文件时，`COPILOT_PROVIDER_BASE_URL` 优先：重试前请取消设置，或将 `COPILOT_PROVIDERS_CONFIG` 指向想使用的文件。`COPILOT_MODEL` 决定会话模型，可取消设置或用 `/model` 切换。

重新启动 Copilot CLI，输入 `/model`，选择中继提供方下的模型，而非同名内置模型。

也可在 shell 中手动设置；zsh 或 bash 示例：

```sh
export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:4142/v1
export COPILOT_PROVIDER_TYPE=openai
export COPILOT_PROVIDER_WIRE_API=responses
export COPILOT_PROVIDER_API_KEY="<你的中继 apiKey>"
export COPILOT_MODEL=gpt-6.2-astra
```

在 PowerShell 中：

```powershell
$env:COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:4142/v1"
$env:COPILOT_PROVIDER_TYPE = "openai"
$env:COPILOT_PROVIDER_WIRE_API = "responses"
$env:COPILOT_PROVIDER_API_KEY = "<你的中继 apiKey>"
$env:COPILOT_MODEL = "gpt-6.2-astra"
```

要用 Opus，把 `COPILOT_MODEL` 设为 `claude-opus-5.5`，或在会话中用 `/model` 切换。使用
Anthropic 类型时，设置 `COPILOT_PROVIDER_TYPE=anthropic`，base URL 用
`http://127.0.0.1:4142`，并且不要设置 `COPILOT_PROVIDER_WIRE_API`。

## 验证

1. 选择 `GPT-6.2 Astra · Relay` 发送一条消息，再用 `Claude Opus 5.5 · Relay` 发送一条。
2. 同时查看中继日志：

   ```sh
   tail -f ~/.copilot-relay/logs/copilot-relay.$(date +%F).log | grep -E 'POST /v1/(responses|messages)'
   ```

   每条消息都会记录 `POST /v1/responses -> 200`；使用 Anthropic 类型时记录
   `POST /v1/messages -> 200`。中继把 Responses 流量标为 `client=codex`，因为它与 Codex
   使用同一个路由。
3. 几轮对话后运行 `copilot-relay cache`，查看每个模型和上游路由的命中率。prompt 前缀尚未
   缓存的请求（例如会话的第一个请求）会写入缓存而不是读取缓存，这可能拉低短会话测得的
   命中率；见 [Prompt 缓存](ZH-Prompt-Caching.md)。

## 限制

- 自定义模型提供方在 Copilot app 和 Copilot CLI 中都是预览功能，其设置可能在版本之间变化。
- 中继不提供 `/v1/chat/completions` 路由，所以 OpenAI-compatible 默认的 wire API 不可用。
- app 仍然要求登录 GitHub。使用自定义提供方时它不要求 Copilot 订阅，正因如此，中继只能由
  运行 `copilot-relay auth` 的那个账号使用。

## 问题排查

| 现象 | 原因与解决 |
| --- | --- |
| `500 Unsupported Claude API route`，日志显示 `POST /v1/chat/completions` | wire API 是 chat completions。改选 Responses，或改用 Anthropic 类型。 |
| 其他路径上的 `500 Unsupported Claude API route`，例如 `/v1/v1/messages` 或 `/responses` | base URL 结尾不对：Responses 要以 `/v1` 结尾，Anthropic 不带。 |
| `401` 和 `authentication_error` | 密钥与 `apiKey` 不一致。从 `config.yaml` 重新复制。 |
| 连接被拒绝 | 中继没有运行，或监听在其他端口。运行 `copilot-relay status`。 |
| 模型选择器里缺少某个模型 | 刷新提供方的模型发现，核对 `models` 和上述 wire API；必要时手动添加兼容模型的真实 ID。 |

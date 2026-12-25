# GitHub Copilot app 与 Copilot CLI

[English](EN-Copilot-App.md)

GitHub Copilot app 和 Copilot CLI 可以使用自定义模型提供方。GitHub 称之为 bring your own
key（BYOK）。它是预览功能，设置可能在版本之间变化。

两者本来就直接连接 Copilot，模型也相同。如果你想让所有客户端共用一份日志和一份 prompt 缓存报告，
就使用中继。用量仍然占用你自己的 Copilot 席位，所以只有运行 `copilot-relay auth` 的账号可以使用它：
见[配置说明](ZH-Configuration.md)中的“仅限个人使用”。

## 选择提供方设置

| 提供方类型 | Base URL | 中继路由 | 结果 |
| --- | --- | --- | --- |
| OpenAI-compatible，wire API 选 **Responses** | `http://127.0.0.1:4142/v1` | `POST /v1/responses` | 推荐。模型须由 Copilot 在 `/responses` 上提供，Claude 模型则为 `/v1/messages`。其他模型得到 HTTP 400 `relay_unsupported_endpoint`。 |
| **Anthropic** | `http://127.0.0.1:4142` | `POST /v1/messages` | 适用于中继能够路由的所有模型。 |
| OpenAI-compatible，wire API 选 **Chat completions**（默认） | `http://127.0.0.1:4142/v1` | `POST /v1/chat/completions` | 失败，返回 `500 Unsupported Claude API route`。中继不提供这个路由。 |

如果端口不是 `4142`，请改用你的端口。注意结尾：Responses 以 `/v1` 结尾，Anthropic 不带，
因为其余部分由客户端追加。

两种可用的类型都用 Copilot CLI 1.0.103 检查过，它与 app 使用同一套提供方引擎：在 GPT-6 Astra 和
Claude Opus 5.5 上各完成了一次普通回复和一次五步工具会话。

## Copilot app

`copilot-relay setup copilot-app` 会说明所选模型需要哪些提供方类型。它报告 `manual`，因为只有 app
能保存提供方。app 仍然要求登录 GitHub。

打开 **Settings → Model providers**，添加一个提供方并填写：

| 字段 | 值 |
| --- | --- |
| Name | `Copilot Relay (local)` |
| Type | OpenAI-compatible |
| Base URL | `http://127.0.0.1:4142/v1` |
| Wire API | Responses |
| API key | `~/.copilot-relay/config.yaml` 中的 `apiKey`；为空时填任意文字 |

保存并刷新模型列表。如果你的版本要求手动输入模型，请使用真实 ID，例如把 `gpt-6.2-astra` 标为
`GPT-6.2 Astra · Relay`，把 `claude-opus-5.5` 标为 `Claude Opus 5.5 · Relay`。如果没有 Responses
选项，使用 Anthropic 类型。如果要求填写 token 上限，请取自中继启动时记录的 `Model token limits` 行。

## 配置 Copilot CLI

1. 运行 `copilot-relay setup copilot-cli`。它把中继和所选模型加入
   `$COPILOT_HOME/providers.json`（通常是 `~/.copilot/providers.json`），或
   `COPILOT_PROVIDERS_CONFIG` 指定的文件。其他提供方保持不变。
2. 重新启动 Copilot CLI，输入 `/model`。选择中继提供方下的模型，而不是同名的内置模型。

如果结果是 `overridden`，运行 `copilot-relay setup copilot-cli --details`：

- `COPILOT_PROVIDER_BASE_URL` 优先于文件。取消设置它，或设置 `COPILOT_PROVIDERS_CONFIG`。
- `COPILOT_MODEL` 决定起始模型。取消设置它，或用 `/model` 切换。

也可以只为一个 shell 手动设置。在 zsh 或 bash 中：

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

使用 Anthropic 类型时，设置 `COPILOT_PROVIDER_TYPE=anthropic`，地址用 `http://127.0.0.1:4142`，
并且不要设置 `COPILOT_PROVIDER_WIRE_API`。

## 验证

1. 运行 `copilot-relay logs`，用每个模型发送一条消息。每条都会记录 `POST /v1/responses -> 200`；使用
   Anthropic 类型时为 `POST /v1/messages -> 200`。Responses 流量标为 `client=codex`，因为 Codex
   使用同一个路由。
2. 几轮对话后，运行 `copilot-relay cache` 查看每个模型的命中率。会话的第一个请求通常读不到缓存，见
   [Prompt 缓存](ZH-Prompt-Caching.md)。

## 问题排查

| 现象 | 原因与解决 |
| --- | --- |
| `POST /v1/chat/completions` 返回 `500 Unsupported Claude API route` | wire API 是 chat completions。改选 Responses，或使用 Anthropic 类型。 |
| 其他路径上的同样错误，例如 `/v1/v1/messages` 或 `/responses` | base URL 结尾不对：Responses 以 `/v1` 结尾，Anthropic 不带。 |
| `401` 和 `authentication_error` | 密钥不是中继的 `apiKey`。从 `config.yaml` 重新复制。 |
| 连接被拒绝 | 中继没有运行，或使用其他端口。运行 `copilot-relay status`。 |
| 选择器里缺少某个模型 | 刷新模型列表，再检查 `models` 和提供方类型。 |
| Copilot CLI 提示不知道 `gpt-6-astra` 的 token 倍率 | 在 Anthropic 类型下它没有该模型的倍率。它的 token 估算只是近似值。 |

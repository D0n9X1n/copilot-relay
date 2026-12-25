# Codex CLI 与 Codex app

[English](EN-Codex.md)

Codex CLI、Codex app 和 IDE 扩展可以经中继使用你[选择的模型](ZH-Models.md)，不需要登录 ChatGPT。
三者读取同一个 `~/.codex/config.toml`，所以配置一次即可。

## 配置 Codex

1. 运行 `copilot-relay setup codex-cli` 或 `copilot-relay setup codex-app`，两者写入相同的文件。
   Codex 从未在本机运行过时，先打开一次，或加 `--force`。
2. 在中继运行时，重启 Codex 或 app。
3. 新开会话并选择模型：CLI 中输入 `/model`，app 中使用模型选择器。

结果为 `overridden` 时，说明当前的 Codex profile 设置了别的模型或提供方；`--details` 会列出这些键。
修改 `models` 或更新 Codex 之后，请重新运行 setup：重启中继不会改变 Codex。

setup 写入 `~/.copilot-relay/codex-models.json`（Codex 显示的列表），以及 `~/.codex/config.toml`（或
`$CODEX_HOME` 中）的这些键：

```toml
model_provider = "copilot-relay"
model_catalog_json = "/Users/you/.copilot-relay/codex-models.json"
model = "gpt-6.2-astra"

[model_providers.copilot-relay]
# Written by copilot-relay setup; edits in this table are replaced on the next setup.
name = "copilot-relay"
base_url = "http://127.0.0.1:4142/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

| 键 | 原因 |
| --- | --- |
| `model` | 你的模型中第一个 Codex 能用的。 |
| `base_url` | 中继地址加 `/v1`，Codex 会再加上 `/responses`。 |
| `wire_api`、`supports_websockets` | 中继通过 HTTP 提供 Responses API，不支持 WebSocket。 |
| `requires_openai_auth` | 为 `false` 时，Codex 跳过 ChatGPT 登录，也不把 OpenAI 凭据发给中继。 |
| `name` | 除 `OpenAI` 之外的任意名称。那个名称会打开中继不提供的功能，例如远程压缩。 |
| `http_headers` | 中继设置了 `apiKey` 时，setup 会加上 `{ "x-api-key" = "…" }`。不要用 `env_key`：app 启动时常常拿不到 shell 中的变量。 |

文件的其余部分和注释保持不变，写入后只有你能读取它。无法安全修改时，setup 什么也不改并说明原因：
文件不是合法的 TOML，`copilot-relay` 用点分键或内联表定义、或由别人定义，或它的表中有多余的键。

你也可以手动写入这些键。没有 `model_catalog_json` 时，Codex 显示自带的模型列表。请写在你自己的
`config.toml` 中：Codex 会忽略项目内 `.codex/config.toml` 中的提供方。

## 模型

Codex 可以使用 Copilot 在 `/responses` 上提供的已选 GPT 或其他模型，以及在 `/v1/messages`
上提供的已选 Claude 模型。setup 会略去其他模型并列出它们。没有可用的模型时，不写入任何内容。

setup 用 `codex debug models --bundled` 向已安装的 Codex 询问它自带的列表：

- **列表中的模型**，例如 `gpt-6-astra`，保留 Codex 自己的指令、工具和推理等级。
- **其他模型**，例如 `claude-opus-5.5`，使用中继生成的条目：Codex 的 `apply_patch` 和 shell 工具、
  Copilot 列出的推理等级，以及中继自己的简短指令。

`PATH` 中没有 `codex`、版本太旧、超过 10 秒没有完成，或输出的列表无法读取时，
每个模型都使用第二种条目。setup 仍然可用，并在输出中说明原因。只安装了 Codex app
时可能出现这种情况。

context 窗口取自 Copilot，所以 1M 的模型按 1M 使用，而不是 Codex 常用的 272k。Codex 在
`context_window` 的 90% 处压缩对话。这个值是仍能留出一次完整回复空间的最大输入：GPT-6 Astra 为
922k，Claude Opus 5.5 为 872k。你在 `config.toml` 中设置的 `model_context_window` 最高可以提高到
Copilot 的输入上限。

## 中继改动了什么

### GPT 模型

请求按 Codex 发出的样子转给 Copilot，只改动 Copilot 会拒绝的部分：

| Codex 发送 | 中继的处理 |
| --- | --- |
| `service_tier` | 删除 |
| `image_generation` 工具 | 删除该工具 |
| 模型没有的 `reasoning.effort`，例如 `ultra` | 改为模型具有的下一个较低等级，例如 `max` |
| 从 Claude 模型切换过来后，Claude 的推理和搜索 | 删除；对话的其余部分保留 |

回答原样返回，只是同一个输出项的所有事件使用同一个 ID；否则 app 会把回复显示两次。错误保留状态码、
正文和 `retry-after`。

### Claude 模型

Copilot 不在 `/responses` 上提供 Claude，所以中继把每个请求翻译成 Claude Messages，
再把回答翻译回来：

- 文本、推理和工具调用都可用，包括 `apply_patch`。Claude 带签名的推理会在下一轮发回给它。
- effort 限制在 Claude 具有的等级内。
- prompt 缓存的工作方式与 Claude Code 相同。
- `web_search` 以外的托管工具会被略去。
- `--output-schema` 作为指令发给 Claude，不会强制执行。脚本依赖它时，请检查回复。

### Claude 模型的网页搜索

Claude 请求搜索，中继通过 Copilot 用一个 GPT 模型执行，Claude 再根据结果回答。Codex 显示每次搜索，
后续轮次仍能看到来源。

- 搜索模型是 `webSearchBackend`，或第一个支持 `/responses` 的已选模型；
  见[配置说明](ZH-Configuration.md)。两者都没有时，每次搜索都会失败。
- 一次回复最多执行 5 次搜索，每次都是单独的 Copilot 请求。失败、没有查询词或超出上限的搜索会作为失败
  结果交回 Claude，Claude 仍会回答。
- Claude 拿到结果后再次搜索时，Codex 显示 `unsupported call: web_search`，Claude 从那里继续。
- `web_search = "cached"` 或 `"live"` 会传给 Copilot，GPT 模型也一样。Copilot 不说明是否遵守，
  所以仅缓存的搜索仍可能读取实时网页。indexed 模式按 live 发送。Codex 的位置和 context
  大小设置不会使用。
- 有 `web_search = "disabled"`、`allowed_domains` 或 `tool_choice: "required"` 时没有搜索。
  后两者是中继的搜索无法遵守的。

## 验证

在一个终端中运行 `copilot-relay logs`，在另一个终端中运行：

```sh
codex exec --skip-git-repo-check "Reply with the single word: ok"
codex exec --skip-git-repo-check -m claude-opus-5.5 "Reply with the single word: ok"
```

每次都会记录一行，其中有 `client=codex`、请求的模型和上游模型，GPT 为 `upstream_api=responses`，
Claude 为 `upstream_api=messages`。

已完成的 GPT 请求常常同时显示 `body=cancelled` 和 `response_status=completed`。回答已完整送达：Codex
比 Copilot 早一点关闭流。出于同样的原因，`copilot-relay replay` 可能对它报告 `INCOMPLETE`。

## 限制

- 没有 WebSocket，也没有 `/responses/compact`。Codex 用普通请求压缩长对话。
- prompt 超过模型的输入上限，或请求超过约 5 MiB 时，Codex 会压缩对话。非流式请求则直接收到错误。
- `upstreamTimeoutSeconds` 限制每个请求的时长，包括较长的流式回答。
- 失败的请求会连同全文录制到磁盘，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。
- 已用 Codex CLI 0.164.0 及其 app server 验证。之后的版本可能发送其他字段。

## 问题排查

| 现象 | 怎么做 |
| --- | --- |
| Codex 显示自带的模型，或要求登录 | 查看 `copilot-relay setup codex-cli` 的结果和 `$CODEX_HOME`，然后重启 Codex。 |
| setup 拒绝修改 | 修正消息指出的问题，或手动写入这些键。 |
| HTTP 401 | 中继有 `apiKey`，而 Codex 没有发送。重新运行 setup 并重启 Codex。 |
| HTTP 400 `relay_model_not_allowed` | 该模型不在 `models` 中。系列名称和 Codex 自己的后台模型（例如 `codex-auto-review`）也是如此；中继从不改用其他模型。请选择它，或修改请求。 |
| HTTP 400 `missing_model` | 请发送模型名称。 |
| HTTP 400 `relay_unsupported_model` | Copilot 没有列出这个 Claude 模型，或这是旧的桌面版名称。请查看 `copilot-relay models`。 |
| HTTP 400 `relay_unsupported_endpoint` | Copilot 没有在 Codex 需要的路由上提供该模型。请换一个。 |
| HTTP 400 `unsupported_value` | Codex 发送了一个 Copilot 拒绝、而中继尚未改动的字段。它前面的日志行标出了该请求。 |
| HTTP 415 | 请以 `application/json` 发送请求。 |
| HTTP 500 `Unsupported Claude API route` | `base_url` 缺少 `/v1`。 |

其他故障见[日志与问题排查](ZH-Logging-Troubleshooting.md)。该路由的内部实现见
[内部实现](ZH-Internals.md)。

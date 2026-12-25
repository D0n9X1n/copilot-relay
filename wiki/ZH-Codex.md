# Codex CLI 与 Codex app

[English](EN-Codex.md)

中继在 `POST /v1/responses` 提供 OpenAI Responses API，这是 Codex 唯一使用的接口。
Codex CLI、Codex app 和 IDE 扩展读取同一个 `~/.codex/config.toml`，运行同一个
`codex app-server`。显式配置写入[所选模型](ZH-Models.md)中兼容的条目，不需要登录 ChatGPT。

先前的传输验证使用 Codex CLI 0.164.0 和真实运行的中继，并非对当前配置写入流程的验证：在 GPT-6 Astra 和 Claude Opus 5.5 上的
`codex exec` 对话，各自用 `apply_patch` 创建了文件、执行了 shell 命令并正常结束；app server
列出的模型正是这两个。

## 配置 Codex

运行 `copilot-relay setup codex-cli` 或 `copilot-relay setup codex-app`。它们共用一份配置。应用后重启 Codex 或 app 以重新读取文件；重启中继不会配置 Codex。确认中继正在运行，再新开会话，选择已保存的模型（CLI 输入 `/model`，app 使用模型选择器）。若未检测到配置目录，可先打开一次客户端，或用 `--force` 创建配置；这不会安装 Codex。若报告 `overridden`，请先检查当前 Codex profile 中覆盖模型或提供方的设置，再重试。

- `~/.copilot-relay/codex-models.json`：按选择顺序列出兼容的 Copilot 原始 ID，附目录显示名称。第一项兼容 ID 是 Codex 的默认模型。
- `~/.codex/config.toml` 中的：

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

设置 `apiKey` 时，表中还会加上 `http_headers = { "x-api-key" = "…" }`，文件以仅所有者可读的方式发布。保留其他键、表和注释；与 setup 冲突且非其所有的提供方表不会被改写。

| 键 | 原因 |
| --- | --- |
| `model_catalog_json` | 让 Codex 读取生成的兼容模型列表。请重开 Codex；设置文件正确不等于验证了每个客户端版本的显示结果。 |
| `base_url` | 中继地址加 `/v1`，Codex 会再拼上 `/responses`。 |
| `wire_api = "responses"` | Codex 只接受这个值。 |
| `requires_openai_auth = false` | Codex 跳过 ChatGPT 登录，也不会把 OpenAI 凭据发给中继。 |
| `supports_websockets = false` | 中继只支持 HTTP 和 SSE。 |
| `name` | 任意名称，但不要用 `OpenAI`。这个名称会让 Codex 打开仅限 OpenAI 的行为，例如中继不提供的远程压缩。 |
| `http_headers` | 发送 `apiKey`。Codex app 启动时常常拿不到 shell 中的变量，所以用 `env_key` 会让那里的每一轮对话都失败。 |

如果 `config.toml` 在自己的表之外，用点分键或内联表定义了 `model_providers.copilot-relay`，
或修改后的文件读出来不只是这些值发生变化，setup 会拒绝修改并报告原因。项目内的 `.codex/config.toml` 不能设置 provider，Codex 会忽略。

### 手动配置

也可以自行写入上述键。没有 `model_catalog_json` 时，Codex 显示自带的模型列表。

## 模型

非 Claude ID 需要目录公布 `/responses`，Claude ID 则需要原生 `/v1/messages`。setup 会说明被排除的模型；若没有兼容项，不创建空目录。修改 `models` 后请重新应用 setup；重启中继不会更新选择器。

setup 用 `codex debug models --bundled` 向已安装的 [OpenAI Codex](https://github.com/openai/codex) 询问它自带的模型列表，所以条目与你的 Codex 版本一致。

- 该列表中的模型（例如 `gpt-6-astra`）保留 Codex 自己的条目：它调校过的指令、`apply_patch`
  工具和推理等级。
- 其他模型（例如 `claude-opus-5.5`）使用中继生成的条目：Codex 的 `apply_patch` 工具和 shell、
  Copilot 列出的推理等级，以及中继自己的简短指令。

如果 `PATH` 中没有 `codex`、版本太旧不支持该命令、超过 10 秒没有完成，或输出的列表无法读取，所有模型都使用
中继生成的条目。setup 仍然可用，`copilot-relay setup codex-cli --details` 会显示原因。只安装
Codex app 时，`PATH` 中可能没有 `codex`。安装或更新 Codex 后，请重新运行 setup 以刷新条目。

每个模型的上下文窗口都取自 Copilot 的模型目录，所以 1M 上下文的模型按 1M 使用，而不是 Codex
常用的 272k。`context_window` 是 Codex 工作所用、并在其 90% 处压缩对话的窗口，取 Copilot 接受的、
仍能留出一次完整回复空间的最大输入：`min(输入上限, 总窗口 - 输出上限)`，例如 GPT-6 Astra 为
922k，Claude Opus 5.5 为 872k；一次完整回复就能占满总窗口时，取整个输入上限。`max_context_window` 是 Copilot 的输入上限，只限制你在
`config.toml` 中设置的 `model_context_window`。目录不可用时 setup 无法验证兼容项，不修改配置。兼容模型仅缺少容量数据时保留 Codex 自己条目中的窗口；中继生成的条目则不设窗口。

中继处理每种模型的方式（只接受准确的已选 ID；大小写、首尾空白和 `[1m]` 只规范拼写，不改变身份）。这会有意移除隐式别名与默认重映射。请修改客户端请求或所选列表；setup 不会悄悄修正后台模型请求。Responses 错误格式为 `{error:{message,type:"invalid_request_error",code}}`，在 SSE 开始前也一样。

| 请求的模型 | 发往 Copilot |
| --- | --- |
| 已选且 Copilot 列出带 `/responses` 的 GPT ID | `/responses`，直接转发 |
| 已选且 Copilot 列出带 `/v1/messages` 的 `claude-*` ID | `/v1/messages`，经过翻译；见“Claude 模型” |
| 未选中的 ID，包括仅在目录中的 ID、系列别名及 `codex-auto-review` | 在目录发现前返回 HTTP 400 `relay_model_not_allowed`，不回退 |
| 模型缺失、为 null、非字符串或空字符串 | 返回 HTTP 400 `missing_model` |
| 已选但发现目录中没有的 Claude ID，或旧桌面路由 | 返回 HTTP 400 `relay_unsupported_model` |
| 已选但没有可用端点的 ID | 返回 HTTP 400 `relay_unsupported_endpoint` |

## GPT 模型：中继做了哪些改动

请求体按 Codex 发出的样子转发，包括它的 `prompt_cache_key`、加密推理内容、`apply_patch`
语法工具和 `client_metadata`。只改动 Copilot 会返回 HTTP 400 的部分：

| Codex 发送 | 中继的处理 |
| --- | --- |
| `service_tier` | 删除 |
| 类型为 `image_generation` 的工具 | 删除该工具 |
| 模型不支持的 `reasoning.effort`，例如 `ultra` | 改为模型列出的、低于它的最高等级，例如 `max` |

Copilot 的 SSE 按原样返回，只是同一个输出项的所有事件使用同一个 id：Copilot 给每个事件一个新
id，Codex app 会因此把回答显示两次。上游错误保留状态码、正文和 `retry-after`。

## Claude 模型

Copilot 只在 Messages 和 Chat Completions 上提供 Claude，所以对 `claude-*` 模型，中继把每个
Responses 请求翻译成原生 Claude Messages 请求，再把 Claude 的流翻译回 Responses 事件：

- `instructions` 和开头的 developer 消息成为系统提示。函数工具保留其 schema；`apply_patch`
  成为只有一个字符串输入的工具，其语法写在描述中。`web_search` 以外的托管工具会被丢弃。
- 文本、思考和工具调用分别以 message、reasoning 以及 `function_call` 或 `custom_tool_call`
  项返回。Claude 带签名的思考放在 reasoning 项的 `encrypted_content` 中，所以下一轮会把它发回。
- Codex 发送的 effort 会限制到 Claude 的等级内，并以 adaptive thinking 发送。
- prompt 缓存断点放在 Claude Code 放置的位置，所以后续轮次会从缓存读取前面的内容。

### 网页搜索

Codex 的 `web_search` 对 Claude 模型的工作方式与 Claude Code 中相同：Claude 请求搜索，中继通过
Copilot 用一个 GPT 模型执行，Claude 再根据结果回答。Codex 把每次搜索显示为一个网页搜索步骤，后续
轮次仍能看到来源。

- 搜索模型是 `webSearchBackend`，未设置时是第一个支持 `/responses` 的已选模型；见
  [配置说明](ZH-Configuration.md)。两者都没有时，每次搜索都会失败。
- 一次回复最多执行 5 次搜索，每次都是单独的 Copilot 请求。失败、超出上限或没有查询词的搜索会作为
  失败结果交回 Claude，Claude 仍会回答。
- Claude 拿到结果后再次搜索时，Codex 会用 `unsupported call: web_search` 回答该调用，Claude 从那里
  继续。
- Codex 的 `web_search = "cached"` 或 `"live"` 以 `external_web_access` 传给 Copilot，与 GPT 模型相同。
  Copilot 接受这个设置，但不说明是否遵守，所以仅缓存的搜索仍可能读取实时网页。indexed 模式按 live 发送。
  Codex 的位置和上下文大小设置不会使用。
- `web_search = "disabled"` 时没有该工具；请求带有 `allowed_domains` 或 `tool_choice: "required"`
  时，中继的搜索无法遵守，所以也会去掉该工具。

## 共同行为

prompt 超过模型输入上限时，Copilot 返回 HTTP 400；对流式的 Codex 请求，中继改为发送 code 为
`context_length_exceeded` 的 `response.failed`，Codex 收到这个事件后会压缩对话。请求 body
超过约 5 MiB 时，Copilot 以纯文本 HTTP 413 拒绝，流式请求同样收到这个事件。非流式时，
`/responses` 上的模型会原样收到 Copilot 的这两种回答，Claude 模型则收到 HTTP 400
`invalid_request_error` `prompt is too long`。

最后一个输入项是用户消息时，`x-initiator` 为 `user`，否则为 `agent`，例如工具调用之后。
Codex 的 subagent（review、压缩、记忆整理、派生的 agent）始终为 `agent`。

## 验证

```sh
codex exec --skip-git-repo-check "Reply with the single word: ok"
codex exec --skip-git-repo-check -m claude-opus-5.5 "Reply with the single word: ok"
```

然后在中继日志中查找这些请求：

```sh
grep 'client=codex' ~/.copilot-relay/logs/copilot-relay.$(date +%F).log | tail -3
```

```text
info request_id=… Model request client=codex requested_model=gpt-6-astra upstream_model=gpt-6-astra upstream_api=responses requested_think_effort=medium effective_think_effort=medium initiator=user
info request_id=… Model request client=codex requested_model=claude-opus-5.5 upstream_model=claude-opus-5.5 upstream_api=messages effective_think_effort=medium initiator=user
```

`copilot-relay cache` 会把 Codex 请求和其他 `/responses`、`/v1/messages` 流量一起统计。
Codex 一读到 `response.completed` 就关闭 GPT 的流，比 Copilot 结束响应体略早，所以一个已完成的
GPT 请求常被记录为 `body=cancelled`，同时带有 `response_status=completed terminal=true`。
这两者同时出现表示回答已完整送达。

## 限制

- Claude 模型的 `--output-schema` 作为指令发给 Claude，不会强制执行；脚本依赖它时请检查回复。
- 只支持 HTTP 和 SSE：没有 WebSocket，也没有 `/responses/compact`。Codex 会用普通请求
  自行压缩长对话。
- `upstreamTimeoutSeconds` 限制每个请求的时长，包括较长的流式回答。
- 默认的 `captureFailures: true` 保留失败/无法确定结果的 Codex 请求；`logLevel: debug`
  保留全部已接入捕获。包括临时记录在内，正文均不脱敏，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。
  `copilot-relay replay` 可以离线重放它们，GPT 和 Claude 模型都支持。如果 Codex 在 Copilot
  结束正文前就关闭了 GPT 流，重放报告 `INCOMPLETE`。
- 中继已用 Codex CLI 0.164.0 及其 app server 验证。之后的 Codex 版本可能改变发送的内容。

## 问题排查

| 现象 | 原因 |
| --- | --- |
| Codex 显示自带模型或要求登录 | 检查 `copilot-relay setup codex-cli` 的结果、`$CODEX_HOME` 及 Codex 是否已重新打开。 |
| setup 拒绝修改 | `config.toml` 用点分键或内联表定义了 `copilot-relay` 或 `model_providers`、不是合法 TOML，或含有会被这次修改改变的内容；日志行会说明是哪一种。请修正，或手动配置 Codex。 |
| HTTP 401 | 中继设置了 `apiKey` 而请求没有携带；重新应用 Codex 配置并重开客户端。 |
| HTTP 400 `relay_model_not_allowed` | 请求的准确 ID 不在 `models` 中；内部/后台名称没有例外。 |
| HTTP 400 `missing_model` | 请提供非空字符串模型。 |
| HTTP 400 `relay_unsupported_model` | 已选但发现目录中没有的 Claude ID，或旧的虚构桌面路由。 |
| HTTP 400 `relay_unsupported_endpoint` | 该模型在 Copilot 上没有可用端点；请查看 `copilot-relay models`。 |
| Copilot 返回 HTTP 400 `unsupported_value` | Codex 发送了一个 Copilot 拒绝、而中继尚未改写的字段。它前面的日志行标出了该请求。 |
| HTTP 415 | 请求没有以 `application/json` 发送。 |
| `/responses` 返回 HTTP 500 `Unsupported Claude API route` | `base_url` 缺少 `/v1`。 |

日志格式和其他故障见 [日志与问题排查](ZH-Logging-Troubleshooting.md)。
该路由在中继内部的工作方式见 [内部实现](ZH-Internals.md)。

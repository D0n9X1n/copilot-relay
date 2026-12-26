# 日志与问题排查

[English](EN-Logging-Troubleshooting.md)

在下面找到你的症状，或从最初的检查开始。全部选项见[命令](ZH-Commands.md)。

## 最初的检查

| 问题 | 运行 |
| --- | --- |
| 中继在运行吗？最近一小时有请求失败吗？ | `copilot-relay status` |
| Copilot 能通过它回答吗？ | `copilot-relay status --deep` |
| 现在有什么在失败？ | `copilot-relay logs --errors` |
| 某个请求发生了什么？ | `copilot-relay logs --request <id>` |
| 某个模型能用吗？ | `copilot-relay models --deep --model <id>` |
| 能不调用 Copilot 再运行一次失败的请求吗？ | `copilot-relay replay <id>` |

`status` 在中继运行并应答时以 `0` 退出，没有运行时为 `1`，不应答或状态不明时为 `2`。

**只有 `--deep` 能证明 Copilot 会回答。** 普通的 `status`、`/healthz` 和 `/v1/models` 从不访问
Copilot，所以登录过期时它们照样通过。`--deep` 发送一个真实的短请求，会用掉少量 token。
`output budget exhausted before visible text` 仍然表示成功：模型把很小的预算用在了思考上。

## 查找一个失败的请求

1. **找到它的 ID。** 中继给出的错误以 `(request_id=<id>)` 结尾。每个回复的
   `x-copilot-relay-request-id` header 也带有它。否则请看 `copilot-relay logs --errors`。
2. **读它的日志**：`copilot-relay logs --request <id>`，前 8 个字符就够了。它搜索所有保留的日期。
3. **看结果，不要只看 HTTP 状态。** 流在 Copilot 回答之前就以 HTTP 200 打开。`request outcome`
   条目说明它如何结束，见[读懂一条日志](#读懂一条日志)。
4. **重放它**：如果中继保留了捕获，用 `copilot-relay replay <id>`。见
   [Debug 捕获与离线重放](#debug-捕获与离线重放)。

条目中的 `unknown` 表示没有收到报告，不能证明网络或提供方出了故障。

## 测试一个模型

```sh
copilot-relay models --deep --model claude-opus-5.5 --details
```

它通过命令内部的中继发送一个真实的短请求，而不是通过正在运行的那个中继。这会消耗你的配额。不加
`--model` 时测试所有模型。测试通过不能解释长对话为什么失败。

| 状态 | 含义 |
| --- | --- |
| `PASS` | 模型回答了文本。没有测试工具和其他 effort 等级。 |
| `INCOMPLETE` | 回答没有完成，通常是输出预算用完了。 |
| `FAIL` | 出错、超时、拒答、空回答，或由其他模型回答。 |
| `SKIPPED` | 没有发送任何请求。目录没有列出中继能用的路由、effort 或聊天类型。 |
| `NOT_TESTED` | 总时间已到，或你先停止了命令。 |

结果后面的 `*` 表示目录没有列出该模型的 effort 或端点。对大多数失败，命令会打印下一步建议。
`--details` 会加上证据：

- `planned_route` 和 `route_source` 说明选了哪个端点以及原因：`catalog`、
  `policy`（`claudeUpstreamApi`）、`legacy`（目录没有说明）或 `unavailable`。`advertised_endpoints`
  是目录在 `supported_endpoints` 中列出的内容。
- `client_http`、`upstream_http` 和 `outcome` 要分开看。HTTP 200 加 `refusal` 是拒答。
- 目录中没有 `reasoning_effort` 的模型出现 `effort=omitted` 是正常的。
- `capture=complete` 会附上要运行的 `replay` 命令。`capture=off` 表示没有保留捕获，
  `capture=incomplete` 表示无法重放。

## 启动失败

**现象：** 出现 `Startup preflight failed` 或 `copilot-relay could not start`，命令以 `1` 退出。

| 消息内容 | 处理 |
| --- | --- |
| `A relay already runs on …` | 直接使用它，或先运行 `copilot-relay stop`。 |
| `Required Copilot model(s) unavailable upstream` | 用 `copilot-relay models select` 选择你的账号拥有的模型。 |
| `Preflight failed for model=…` | 后面的状态和文本来自 Copilot。测试该模型，或换一个默认模型。 |
| `EADDRINUSE` | 其他程序占用了端口。修改 `port`，见[配置说明](ZH-Configuration.md)。 |
| `Invalid <键>` 或某一行配置 | 修正 `config.yaml`，见[配置说明](ZH-Configuration.md)。 |
| 401、403 或 token 失败 | 运行 `copilot-relay auth`，然后重新启动。 |
| `Upstream request failed without a response` | 你的网络需要代理。设置 `upstreamProxy`，见[配置说明](ZH-Configuration.md)。 |

中继在后台运行时，`status` 会显示上一次运行如何结束，见[在后台运行](ZH-Background.md)。

## 配置损坏，或 `stop` 没有完成

**现象：** `status` 以 `2` 退出，或日志中出现 `Could not reload config`。

**原因：** 文件有错误或缺少某个键。运行中的中继继续使用上一次有效的设置。

**处理：** 修正文件，中继会在一秒内重新读取。文件损坏时 `copilot-relay stop` 也能用。
如果它说无法确认中继已经停止，请再运行一次。自己结束一个进程之前，先确认它是什么。

## 新版本似乎没有生效

**现象：** `status` 中出现 `version … MISMATCH`。

**原因：** `npm install -g` 会替换文件，但运行中的中继仍是旧版本。`status` 的第一行是你运行的命令，
`version` 是正在应答的中继。`unknown` 表示中继版本很旧。

**处理：** 运行 `copilot-relay restart`。如果中继由你自己写的任务运行，请重启那个任务。

## 请求返回 400 或 500

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 400 `The requested model is not allowed` | 模型不在 `models` 中 | 见[模型不对](#模型不对或不被允许) |
| 400 `relay_unsupported_effort` | 模型没有 effort 设置 | 从请求中去掉 effort |
| 400，提到 `system controls` | 在翻译路由上，system 消息只能改变 `effort`，取值 `low` 到 `max` | 使用 `claudeUpstreamApi: auto`，或去掉该控制 |
| 400，出现在强制 WebSearch 或旧的搜索历史上 | 原生 Messages 需要自动工具选择和它自己的搜索历史 | 开始新对话 |
| 400，带有 Copilot 自己的文本 | Copilot 拒绝了某个字段或工具 | 用 `logs --request` 阅读。如果客户端发送了新内容，请更新客户端 |
| 401 `Missing or invalid API key` | 客户端没有发送中继的 `apiKey` | 见[Claude Code 设置不对](#claude-code-设置不对) |
| 403 `Request authority` 或 `origin is not allowed` | 请求写的是其他主机，或来自网页 | 使用 `host` 中的准确地址 |
| 415 | 正文没有以 `application/json` 发送 | 设置 content type |
| 429 | Copilot 限制了你的请求 | 等待。重试和测试也计算在内 |
| 500 `Unsupported Claude API route` | 路径不对 | 检查客户端的 base URL，见 [Codex](ZH-Codex.md) |
| 500 `Internal server error` | 程序错误，或中继读不懂的回答 | 用 `logs --request` 阅读，并重放它 |

如果错误与登录或模型权限有关：

```sh
copilot-relay auth
copilot-relay restart
copilot-relay status --deep
```

不要用 `/v1/models` 检查这件事，它只列出你的配置。403 也可能表示你的套餐或公司不允许该模型，
重新登录不会改变这一点。

## 无法连接 Copilot

**现象：** HTTP 502 或流错误 `Could not reach Copilot: network failure after N attempts.`，或
`status` 中出现 `failed (network)`。

**原因：** 连接断开了。中继会自己重试，但 Copilot 对收到的请求都会计费：

| 失败 | 最多发送 |
| --- | --- |
| 没有建立连接，或 `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` | 5 次 |
| 其他连接中断，例如 `ECONNRESET`，或 5xx 回答 | 2 次，两类失败混合时也是如此 |

连接中断后依次等待 2、4、8、8 秒。已经开始的流从不重新发送。

**处理：** `copilot-relay logs --errors` 会显示原因。

- `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` 表示数据在途中损坏。如果大请求最常失败，请换一个网络或 Wi-Fi
  频段。
- 路由器、VPN 或代理如果在不到 50 秒内丢弃空闲连接，可能使下一个请求中断。中继会再发送一次，
  或者请求以超时结束。
- 在公司代理之后，请设置 `upstreamProxy`，见[配置说明](ZH-Configuration.md)。

## Prompt 过长

**现象：** 出现 `prompt is too long: 131008 tokens > 128000 maximum`，或 Claude Code 开始压缩。

**原因：** prompt 超过模型的上限，被 Copilot 拒绝。如果没有数字，则是请求正文超过了约 5 MiB（HTTP
413）。中继从不截短 prompt。它使用 Anthropic 的措辞，让 Claude Code 知道需要压缩。
上限可能因路由而异：对于 `claude-haiku-4.5`，Copilot 在 `/v1/messages` 上给出 200,000，在
`/chat/completions` 上给出 136,000。

**处理：** 运行 `/compact`，开始新对话，或使用上限更高的模型。
长会话请设置[配置说明](ZH-Configuration.md)中的 800K 自动压缩窗口。

## "Safeguards flagged this message"

**现象：** Claude Code 显示这段文字，日志中有一条 `request refused`。

**原因：** 模型或 Copilot 停止了回答：`refusal`，或 `/chat/completions` 上的 `content_filter`。
中继不会改走其他路由。这条日志和捕获 `meta.json` 中的 `diagnostics` 只有计数和标签，没有你的文本：

| 字段 | 含义 |
| --- | --- |
| `upstream_path`、`upstream_request_id` | 拒答的那次调用 |
| `refusal_category` | 提供方给出的原因，例如 `cyber`。`unreported` 表示没有给出；Copilot 的 chat 路由从不给出 |
| `reasoning_chars`、`text_chars` | 停止前返回了多少思考和可见文本 |
| `reasoning_signature` | 思考的签名是已转发（`forwarded`）、已丢弃（`dropped`）还是没有（`absent`） |
| `thinking_history`、`thinking_unsigned` | 请求中较早的思考块数量，以及其中没有签名的数量 |
| `thinking_replay` | 它们的发送方式：`text`、`omitted`、`blocks` 或 `none` |
| `thinking_replay_chars`、`assistant_text_chars` | 作为普通文本发送的思考，以及可见的 assistant 文本 |
| `prior_refusals` | Claude Code 在这次对话中较早记下的拒答次数 |

**处理：** 在新会话中重试，因为被停止的回答仍留在旧会话里。使用 `claudeUpstreamApi: auto`，让 Claude
模型走原生 Messages 并保留带签名的思考。如果是 `unreported`、`thinking_replay=text`，而且
`thinking_replay_chars` 很大，原因可能是
[较早的思考显示成了文本](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback)。
仅凭这条日志不能证明。

## 模型不对，或不被允许

**现象：** 回答的不是你预期的模型，或 HTTP 400 `The requested model is not allowed`（Codex 为
`relay_model_not_allowed`，没有模型名时为 `missing_model`）。

**原因：** 客户端只能使用 `models` 中的 ID。中继从不改选其他模型。

**处理：** 在 `copilot-relay logs --request <id>` 中，比较客户端发来的 `requested_model` 和 Copilot
收到的 `upstream_model`。然后把 ID 加入 `models`，或在客户端修改。Claude Code 的标题、Explore、Haiku
和子代理也会指定模型，见[模型](ZH-Models.md)。

## think effort 不对

**现象：** `Model request` 条目中的 `effective_think_effort` 与你想要的不同。

**原因：** 请求自己的 effort 优先于 `thinkEffort`，而且中继只发送模型拥有的等级。
`requested_think_effort=unset` 表示请求没有指定。`omitted` 表示模型没有 effort。

**处理：** 在客户端设置，或修改 `thinkEffort`。规则见[配置说明](ZH-Configuration.md)。

## WebSearch 失败或没有结果

**现象：** 回答中出现搜索错误。回复本身仍是 HTTP 200。

**原因：** 中继把每次搜索作为单独的 Copilot `/responses` 请求执行。文本说明发生了什么：

| 文本 | 处理 |
| --- | --- |
| `requires a compatible chat model with a Responses endpoint` | 选择一个支持 `/responses` 的模型，或设置 `webSearchBackend` |
| `upstream … (HTTP 503; model …)` | 429：等待。401：登录。403：账号没有权限。5xx：稍后再试 |
| `The connection to Copilot failed` | 见[无法连接 Copilot](#无法连接-copilot) |
| `response incomplete (max_output_tokens)` | 搜索用完了它的输出预算，最多 1,200 token。请问得更具体 |
| `response incomplete (content_filter)`、`failed`、`cancelled`、`not complete` | Copilot 没有完成。中继不使用部分链接，也不重试 |
| `without usable source URLs`、`without extractable text or sources` | 搜索没有给出链接。换一种问法，或设置其他 `webSearchBackend` |
| `Not searched: this turn allows at most 5 web searches` | 在下一轮再问。工具可以设置更低的上限 |

日志中的 `Copilot web search completion` 包含搜索模型、状态和 token 数，从不包含查询内容。
文本中有链接不能证明搜索执行过。

## 响应慢

**现象：** 等待很久，或 HTTP 499、HTTP 504。

| 状态 | 原因 | 处理 |
| --- | --- | --- |
| 504 `upstream_timeout` | 超过了 `upstreamTimeoutSeconds` | 调大它，或设为 `0` 取消限制 |
| 499 | **客户端**先关闭了请求 | 调大客户端自己的超时。中继的设置不起作用 |

回答慢时运行 `copilot-relay logs --request <id>`。把 `return from upstream` 中的 `ms=` 与
`POST … -> 200` 中的时间比较；流则与 `stream completed` 中的时间比较。如果接近，时间花在 Copilot
或模型上。更低的 effort 或更短的对话往往更快。

## Prompt 缓存命中率下降

**现象：** `copilot-relay cache` 中的命中率变低。

**处理：** 运行 `copilot-relay cache --hourly`，找出它在哪个小时变化。然后看当时改变了什么：模型、
`claudeUpstreamApi`、客户端版本，或消息之间更长的停顿。停顿超过 5 分钟常常会失去缓存。
[Prompt 缓存](ZH-Prompt-Caching.md)解释这些数字和各模型的表现。

## 登录一直等待或看起来卡住

**现象：** 显示了代码和 URL，命令在等待。

**原因：** 它会等到你在浏览器中输入代码。代码在约 15 分钟后过期时它会停止；你拒绝时立刻停止。
网络错误会重试。

**处理：** 打开 URL 并输入代码。如果已过期，请重新运行 `copilot-relay auth`。在代理之后请先设置
`upstreamProxy`。在 Windows 上，点击窗口可能暂停所有输出；按 **Esc** 或 **Enter** 恢复。

`Logged in; GitHub user unavailable` 没有问题：登录已保存，只是没有取到你的名字。

## Token 缓存问题

**现象：** 出现 `Failed to refresh Copilot token`，或反复出现 HTTP 401。

**原因：** `~/.copilot-relay/github_token` 是你的登录。中继用它换取短期的 Copilot token，保存在
`copilot_token.json` 中，并在到期前更新。如果 Copilot 提前拒绝该 token，
中继会更新一次并重新发送请求。

**处理：** 如果只有一次刷新失败，请等待，中继会在一分钟后重试。如果一直失败，运行
`copilot-relay auth`，再运行 `copilot-relay restart`。不需要删除文件。绝不要打印或分享这两个文件。

## Claude Code 设置不对

**现象：** Claude Code 使用了其他服务、旧的模型列表，或得到 HTTP 401。

**原因：** `start` 从不写客户端设置，运行中的客户端也会保留它已加载的设置。

**处理：** 运行 `copilot-relay setup claude-code-cli --details`。它会写入设置，
并指出优先于这些设置的 shell 变量或其他设置。然后重启 Claude Code。在 `~/.claude/settings.json` 中，
`ANTHROPIC_BASE_URL` 应为 `http://127.0.0.1:4142` 或你自己的 `host` 和 `port`，
`ANTHROPIC_AUTH_TOKEN` 应为你的 `apiKey`，没有时为 `dummy`。设置了 `apiKey` 时，这个文件含有密钥：
不要打印或分享它。

## Claude Code 提示会话不符合 auto mode 的条件

**现象：** 出现 `this session isn't eligible because your requests go through 127.0.0.1:4142`。

**原因：** auto mode 会请服务器检查 shell 命令等操作。这些检查无法通过中继，所以 Claude Code
自己发送检查请求，计费方式与以前相同。没有任何功能损坏。

**处理：** 设置 `CLAUDE_CODE_AUTO_MODE_SERVER=0`；你没有设置它时，
`copilot-relay setup claude-code-cli` 会写入。它停止的是提示，不是这些请求。这个变量是临时的，见
[Claude Code 的说明](https://code.claude.com/docs/en/auto-mode-classifier-billing)。

## Copilot 套餐与配额

`copilot-relay usage` 向 GitHub 查询你的套餐和配额。不需要中继在运行。数字都是 GitHub 自己的；`?` 或
`not reported` 表示 GitHub 没有发送该值。

`--json` 打印 `copilot_plan`、`access_type_sku`、`quota_reset_date` 和 `quota_snapshots`。
最后一项总是包含 `chat`、`completions` 和 `premium_interactions`，每个都有 `unlimited`、
`entitlement`、`remaining`、`percent_remaining`、`overage_permitted`、`overage_count`、
`token_based_billing` 和 `credits_used`。GitHub 没有发送的值为 `null`。

失败时打印一行并以 `1` 退出：

| 消息 | 处理 |
| --- | --- |
| `No GitHub token at …` 或 `GitHub rejected the stored token` | 运行 `copilot-relay auth` |
| `Could not read the config at …` 或 `Invalid HTTPS_PROXY or HTTP_PROXY` | 修正它，见[配置说明](ZH-Configuration.md) |
| `Could not reach GitHub` 或 `did not answer within 30 seconds` | 检查网络和 `upstreamProxy` |
| 其他 HTTP 状态，或 `not a JSON object` | GitHub 的回答无法使用。稍后再试 |
| `contains the stored token, so none of it is printed` | 你和 GitHub 之间有东西返回了你的 token。检查代理 |

## 日志格式与保留

日志是 `~/.copilot-relay/logs/copilot-relay.<local-date>.log`。每天本地零点开始一个新文件。
每条日志占一行，格式为 `<UTC 时间> <级别> <消息>`：

```text
2026-06-06T04:00:00.000Z info request_id=3b241101-… POST /v1/messages -> 200 1234ms
```

| `logLevel` | 记录的内容 |
| --- | --- |
| `error` | 失败和被拒答的请求。`status` 和 `cache` 无法据此统计请求 |
| `info` | 另外记录每个请求，以及它的模型、effort、上游调用、结果和 token 用量 |
| `debug` | 另外记录健康检查和更多耗时。**它会把每个请求的正文保存为捕获** |

- `logRetentionDays` 按本地日历日计算，包含今天：`3` 保留今天和之前两天。以文件名中的日期为准。
  文件名没有日期的日志从不删除。
- 没有大小限制。过长的值会被截断并标上 `[truncated]`，一条日志最多 64 KiB。
- 如果移动或删除当天的文件，下一条日志会新建一个。在 Windows 上移动文件夹之前，
  请在最后一条日志后等一秒，或先停止中继。

### 读懂一条日志

| 条目 | 说明 |
| --- | --- |
| `request received`、`POST /v1/messages -> 200 1234ms` | 请求，以及客户端得到的 HTTP 状态。失败时后面有 `error="…"` |
| `Model request` | `client`（`claude`、`codex`，或启动检查用的 `generic`）、模型、effort 和 `initiator`：人输入的 prompt 为 `user`，其余为 `agent` |
| `send upstream`、`return from upstream` | 一次 Copilot 调用，带有 `path`、`status`、`ms` 和 `attempt` |
| `request failed; retrying (1/5)` | 连接中断并再次发送，附有原因 |
| `Failed to create responses`、`Failed to create chat completions` | Copilot 的错误，后面是请求的一部分 |
| `completion path=…` | 一次 Copilot 回答如何结束，以及它的 token；客户端给出会话时有 `session`（简短的单向哈希）；模型有价格时有 `estimated_cost_usd` |
| `stream completed` | 流已关闭。这**不**表示回答是好的 |
| `request outcome` | 整个请求如何结束：`stop_reason` 或 `finish_reason`、`terminal`、`error` 和 token |
| `capture=… capture_state=complete` | 失败的请求保存在哪里 |
| `Preflight OK: probed default …` | 启动检查通过，仅针对默认模型 |

缺少的 token 数是未知，不是零。

## Debug 捕获与离线重放

捕获是一个文件夹，按收发的原样保存一个请求的完整正文。**正文不脱敏。** 其中可能有 prompt、代码、
工具结果，以及里面的任何密钥。

| 设置 | 留在磁盘上的内容 | `~/.copilot-relay/` 中的文件夹 |
| --- | --- | --- |
| `captureFailures: true`（默认） | 失败、被拒答或结束不明的请求 | `failures/<local-date>/<request-id>/` |
| `logLevel: debug` | 通过地址、密钥和类型检查的每个 `POST /v1/*` | `captures/<local-date>/<request-id>/` |
| `captureFailures: false` 加 `info` 或 `error` | 无 | |

- **默认情况下，正常请求的正文通常不会写入磁盘。** 中继把正文留在内存中，只有请求需要保留时才写入。
  两种情况会在请求运行期间写入，正常结束后再删除：回答超过 256 KiB，以及所有请求合计占用超过
  16 MiB。这不是安全擦除。如果不想保存任何正文，请使用最后一行的设置。
- **中继崩溃时，可能丢失仍在运行的请求的捕获。** 正常停止会写入它。
- 只短时间使用 `debug`。它保存所有请求，不只是你要找的那个，也无法找回更早的请求。
- 在 macOS 和 Linux 上，文件夹只有你能读取。登录 header、token 和携带 `apiKey` 的 header 不会保存。
- 会保留：HTTP 错误、中途停止的请求、拒答、失败的搜索、中断的流和失败的尝试。不保留：正常的回答、
  只是达到 token 上限的回答，以及重试后成功的连接中断。
- 捕获也遵守 `logRetentionDays`。可能仍在使用的捕获，或含有未知文件的捕获，
  会留下。**没有大小限制**，长时间使用 debug 之后请检查文件夹。
- 请求正文超过 8 MiB、磁盘过慢或中继停止，都会留下不完整的捕获。请求本身不受影响。`meta.json`
  说明缺少什么。

### 重放

```sh
copilot-relay replay <request-id>
copilot-relay replay /absolute/path/to/capture-directory
```

重放用已安装的中继和录下的回答，再次运行录下的请求。它从不访问 Copilot，不使用登录，
也不写入任何内容。它支持 `/v1/messages`、它的 `count_tokens` 和 `/v1/responses`。

| 结果 | 退出码 | 含义 |
| --- | ---: | --- |
| `MATCH` | `0` | 中继的行为与录制时相同，包括同样的错误。这不表示回答是好的。 |
| `DIFF` | `2` | 中继现在的行为不同。列表只有路径和原因，从不包含你的文本。 |
| `INCOMPLETE` | `2` | 录制没有完成。 |
| `UNSUPPORTED` | `1` | 重放不支持该路径。 |
| `MISSING`、`MALFORMED` | `1` | 没有这个捕获、有两个相同的 ID、捕获已损坏，或元数据超过 16 MiB、正文超过 256 MiB。 |

较旧的捕获可能只因为错误文本或模型规则有变化而显示 `DIFF`。`capture.format` 处的 `MALFORMED`
表示它由旧版中继录制，请用那个版本重放。

## 安全分享日志

**绝不要分享整个捕获。** 日志会隐藏已知的 token、`apiKey` 和私有网关的路径，
但错误中可能有请求的一部分。分享之前请全部读一遍。

一份好的错误报告包含：

- 时间、请求 ID，以及你检查过的 `copilot-relay logs --request <id>` 输出
- `copilot-relay status` 的输出和 `replay` 的结果；`NO_COLOR=1` 可以去掉颜色
- 有关的配置键，去掉 `apiKey`、代理登录信息和私有地址

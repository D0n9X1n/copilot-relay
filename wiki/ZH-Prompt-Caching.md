# Prompt 缓存

Claude Code 的每个请求都会重发整段对话：system prompt、工具定义和之前的每个回合。其中大部分与
上一个请求相同。Copilot 从 prompt 缓存提供这段重复的前缀时，这些输入 token 从缓存读取，不再
重新处理。在长会话中，这是输入 token 成本和延迟的主要杠杆。

本页说明谁在缓存、Claude Code 标记了什么、中继在每条上游路由上发送什么、什么让对话前缀保持稳定，
以及如何测量命中率。精确的机制与实测数据见[内部实现](ZH-Internals.md)中的“Prompt 缓存”。

## 谁在缓存

Copilot。中继自己不保存 prompt 缓存，也无法让 Copilot 缓存某个请求或保留某个条目。它只决定转发
什么：在部分路由上传递 Claude Code 的缓存标记，在 `/responses` 上发送缓存 key，在其余路由上不发送
任何缓存提示。它只能从 Copilot 为每次调用报告的用量得知有多少输入从缓存读取。这些都不保证缓存
命中。

## Claude Code 标记了什么

Claude Code 用内容块上的 `cache_control` 标记它希望缓存的每段前缀的结尾。在
`tests/unit/chat-route-cache.test.ts` 记录的 Claude Code 2.1.288 请求形态中，有三个块带有它：
system prompt 中的两个，以及 Claude Code 作为每个请求最后一条消息发送的 token 提醒，即一条对话
中途的 `role: "system"` 消息。更早的提醒以不带标记的纯字符串重放，工具定义不带标记。其他版本的
Claude Code 可能标记别的块。

## 中继在每条路由上发送什么

请求走哪条路由取决于模型、它的目录条目和 `claudeUpstreamApi`；见[配置说明](ZH-Configuration.md)
中的 `claudeUpstreamApi`。

| 路由 | 中继发送的缓存提示 | 对话中途的 system 消息 |
| --- | --- | --- |
| `/v1/messages` | Claude Code 的 `cache_control`，原样转发 | 保持 `role: "system"` |
| `/chat/completions`，请求无法回退到 `/responses` 的 Claude 模型 | 在每条容纳带标记块的消息上设置 `copilot_cache_control` | 作为包含 `<system-reminder>` 的 `role: "user"` 回合，留在原位置 |
| `/chat/completions`，可以回退的请求，或不是 Claude 的模型 | 在客户端标记的消息中，取最后至多四条不同的消息，设置 `copilot_cache_control` | 保持 `role: "system"` |
| `/responses` | 有来源时发送 `prompt_cache_key` | 保持 `role: "system"` |

在每条路由上，中继都会先从顶层 system prompt 中删除 Claude Code 的计费归属行。只含这一行的块会被
丢弃；其他块保留各自的 `cache_control`。见[内部实现](ZH-Internals.md)中的“Claude Code 的计费行”。

### `/chat/completions`

对所有发往 Copilot Chat 的模型，中继把客户端的断点映射到翻译后的消息，标为
`copilot_cache_control: { "type": "ephemeral" }`。合并到同一条消息的块共用一个标记。除原有的
Claude 专用 Chat 路径外，只保留最后至多四条不同消息上的标记。中继不会给未标记的提示或工具
定义添加标记。发送提示不保证缓存命中。

仅当 Claude 的 Chat 请求不能回退到 Responses 时，对话中途的 system 消息才作为包含 `<system-reminder>…</system-reminder>` 的
`role: "user"` 回合发送，留在原位置。用 claude-opus-5.5 测量时，每个请求都带一条新的
`role: "system"` 消息，会把缓存读取限制在工具加最初的 system prompt；user 回合不会。见
[内部实现](ZH-Internals.md)中的“Chat 路由：system 回合与缓存断点”。代价是权威：之后的运维指令
以 user 回合的权威到达。这些测量覆盖的是缓存，不是模型如何看待这条指令。
`claudeUpstreamApi: messages` 保留 system 角色。

Claude 请求只有在 `auto` 模式下才能回退：模型在目录中没有端点元数据，或其目录条目列出了
`/chat/completions` 和 `/responses` 但没有 `/v1/messages`。Copilot 对 `/chat/completions` 回答
`unsupported_api_for_model` 时，重试仍保留 `role: "system"`，但会将历史记录序列化为 Responses
格式，不发送 Chat 专用标记。非 Claude 模型的 Chat 请求回退到 Responses 时也遵循这条规则。在
`claudeUpstreamApi: chat-completions` 下，Claude 模型从不回退。

### `/responses`

中继不向 `/responses` 发送缓存标记。它发送 `prompt_cache_key`，一个用 SHA-256 派生的缓存路由提示：

- 有 `metadata.user_id` 时，对**完整**标识符做哈希，取 `cr-` 加 32 位十六进制字符；单独发送的
  `user` 字段有 64 个字符的上限，但计算哈希前不截断；
- 没有 `user` 标识符时，来自 system prompt 文本，为 `cr-sys-` 加 32 位十六进制字符；
- 两者都没有时，不发送 key。

这个 key 不保证缓存命中。此前对 GPT-5.5/5.6 系列的 Copilot 测试发现，省略它时缓存读取会降到 0；
而 GPT-6 Astra 在没有它时也命中了缓存。

对 key 做哈希并不能隐藏标识符：中继还会在请求的 `user` 字段中发送标识符本身，截断到 64 个字符，
`/responses` 和 `/chat/completions` 都是如此。请把 `metadata.user_id` 当作 Copilot 能看到的值。

## 缓存输入如何报告

Claude Code 以 Messages API 的形式接收用量：`input_tokens` 表示未缓存的输入，另有
`cache_read_input_tokens` 和 `cache_creation_input_tokens`。Copilot 在不同路由上报告用量的方式
不同，由中继映射：

| 路由 | Copilot 报告 | Claude Code 收到 |
| --- | --- | --- |
| `/v1/messages` | Messages API 用量 | 相同的字段 |
| `/chat/completions` | `prompt_tokens`（已包含缓存输入）和 `prompt_tokens_details.cached_tokens` | `input_tokens` = `prompt_tokens` 减去 `cached_tokens`；`cache_read_input_tokens` = `cached_tokens` |
| `/responses` | `input_tokens`（已包含缓存输入）和 `input_tokens_details.cached_tokens` | `input_tokens` = `input_tokens` 减去 `cached_tokens`；`cache_read_input_tokens` = `cached_tokens` |

只有 `/v1/messages` 报告缓存写入。Copilot 没有报告缓存数量时，中继省略
`cache_read_input_tokens`，而不是发送 `0`。例外是由中继自己执行 WebSearch 的 `/v1/messages`
请求：中继把该请求各轮的用量相加，并总是发送两个缓存字段，缺少的值按 `0` 计算。中继自己的日志按 Copilot 报告的原样保留各路由的计数，
所以日志中的 `input_tokens` 在 `/chat/completions` 和 `/responses` 上包含缓存输入，在
`/v1/messages` 上不包含；`copilot-relay cache` 会处理这一点，见下文“统计口径”。

## 什么让前缀保持稳定

缓存命中要求请求的开头与之前某个请求发送的内容逐字节一致。在中继这一侧，以下几点让它保持稳定：

- `claude-opus-5.5` 走 `/chat/completions` 时会省略回放的思考块，不把它们当作 assistant 发言。
  这可能降低缓存命中率。其他路由的行为和实测差异见[内部实现](ZH-Internals.md)中的“回放历史中的 assistant 思考块”。
- 在 `/chat/completions` 上，对无法回退的 Claude 模型，提醒作为 user 回合留在原位置，而不是在每个
  请求中变成一条新的 system 消息。
- `tests/unit/chat-route-cache.test.ts` 重放 Claude Code 的请求形态。翻译后的请求在 prompt 开始之后
  带有 system 回合，或者去掉缓存标记后，某个请求的消息不再是下一个请求消息的前缀时，测试失败。
- 在 `/responses` 上，只要 `user` 标识符（没有标识符时为 system prompt）不变，key 就不变。

任何改变请求较早部分的东西，都会从那一点开始一个新的前缀：不同的 system prompt、变化的工具列表，
或被编辑、被压缩的历史。缓存什么、条目何时过期由 Copilot 决定，所以稳定的前缀让命中成为可能，
而不是必然。

## 各模型的缓存命中率实测（2026-12-07 UTC）

**只统计两次后续请求，37 个聊天模型中有 26 个从缓存读取了超过 90% 的输入 token。计入首次请求后，没有模型超过 90%。** 这是一次受控测试的结果，不代表日常流量的预期命中率。

本次测试在独立的中继实例上运行提交 `d779387`，该版本默认让 Claude 模型走原生 Messages（`claudeUpstreamApi: auto`），覆盖 Copilot 目录 45 个条目中的全部 37 个聊天模型。每个模型从新会话开始，请求带有一个按上游计数约 5,300–9,700 个 token、用 `cache_control` 标记的合成 system 前缀，此后保留前缀，连续追加两个短回合。客户端均请求 `/v1/messages`；表中列出实际返回用量的上游路由。全部 111 次调用都返回 HTTP 200，并报告了输入 token 数和缓存读取数。

每个百分比都是对应请求的**缓存读取 token 总数除以输入 token 总数**，四舍五入到小数点后两位。在 `/v1/messages` 上，输入总数是未缓存、缓存写入和缓存读取三项之和。「两次后续请求」列保留全部热请求，包括读取数为零的请求。表中的零是实际测得的零，不是缺少计数。

| Copilot 模型 ID | 上游路由 | 热请求：两次后续请求 | 全部 3 次请求 |
| --- | --- | ---: | ---: |
| `claude-haiku-4.5` | `/v1/messages` | 99.47% | 66.39% |
| `claude-haiku-5.5` | `/v1/messages` | 99.64% | 66.48% |
| `claude-opus-5.5` | `/v1/messages` | 99.64% | 66.48% |
| `claude-sonnet-5` | `/v1/messages` | 99.66% | 66.49% |
| `claude-sonnet-5.5` | `/v1/messages` | 99.62% | 66.47% |
| `gemini-4-neon` | `/chat/completions` | 67.80% | 45.26% |
| `gpt-3.5-turbo` | `/chat/completions` | 97.76% | 65.27% |
| `gpt-3.5-turbo-0613` | `/chat/completions` | 97.74% | 65.25% |
| `gpt-4` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4-0125-preview` | `/chat/completions` | 95.35% | 63.66% |
| `gpt-4-0613` | `/chat/completions` | 95.38% | 63.67% |
| `gpt-4-o-preview` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4.1` | `/chat/completions` | 95.38% | 63.67% |
| `gpt-4.1-2025-04-14` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o-2024-05-13` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o-2024-08-06` | `/chat/completions` | 96.33% | 64.36% |
| `gpt-4o-2024-11-20` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4o-mini` | `/chat/completions` | 97.74% | 65.25% |
| `gpt-4o-mini-2024-07-18` | `/chat/completions` | 48.87% | 32.63% |
| `gpt-5.3-codex` | `/responses` | 97.73% | 65.25% |
| `gpt-5.4-nano` | `/responses` | 90.58% | 60.48% |
| `gpt-5.6-luna` | `/responses` | 99.63% | 66.52% |
| `gpt-5.6-sol` | `/responses` | 99.63% | 66.52% |
| `gpt-5.6-sol-fast` | `/responses` | 99.63% | 66.52% |
| `gpt-6-astra` | `/responses` | 99.63% | 66.52% |
| `gpt-6-luna` | `/responses` | 99.63% | 66.52% |
| `gpt-6-sol` | `/responses` | 99.61% | 66.52% |
| `gpt-6.1-sol` | `/responses` | 99.63% | 66.52% |
| `gpt-6.1-terra` | `/responses` | 99.61% | 66.52% |
| `gpt-6.2-astra` | `/responses` | 99.63% | 66.52% |
| `gpt-6.2-sol` | `/responses` | 99.63% | 66.52% |
| `grok-4.6` | `/responses` | 98.85% | 65.97% |
| `grok-4.7` | `/responses` | 49.42% | 39.83% |
| `mai-code-1.1-flash` | `/responses` | 97.73% | 65.25% |
| `mai-code-2` | `/responses` | 45.29% | 30.24% |
| `mai-code-2-flash` | `/responses` | 45.29% | 30.24% |

### 各模型受什么限制

以下规律来自上表、2026-12-06 与 Copilot CLI 的双会话对比，以及线上中继 2026-12-04 至 2026-12-06 的日志。

- **Copilot 自己的客户端缓存并不更好。** 在相同任务下，Copilot CLI 与中继在首次之后的每次请求中未缓存的 token 数通常基本相同：`gemini-4-neon` 直连 2,138–2,363，经中继 2,133–2,260；Opus、GPT 和 Grok 两边大多为 65–265。经中继的一次 GPT 热请求有 2,292 个未缓存。命中率差距主要来自提示大小：Copilot CLI 约发送 18,000 个 token，Claude Code 约 11,000 个。
- **Gemini 会留一段尾部不缓存。** 在热请求中，`gemini-4-neon` 末尾约 2,100 个 token 不缓存，测试过的两个客户端都如此，且跨会话不复用。提示越长，它的热请求命中率越高。
- **部分模型的缓存时有时无。** `grok-4.7`、`mai-code-2`、`mai-code-2-flash` 和几个较旧的 GPT 聊天模型，可能这次读取了部分或全部前缀，下次却一个也没读到。单次测试可能落在任一边。
- **空闲间隔会让缓存过期。** 在线上流量中（输入超过 5,000 token 的请求），Opus 距上次请求 1 分钟内读取 96%，1–5 分钟 90%，5–60 分钟 11%；GPT 为 96%、91% 和 73%；Grok 为 62%、22% 和 5%。像小型快速模型这样突发使用的模型会因此显得更差。
- **会话的首次请求通常是冷的。** 37 次首次请求中有 36 次没有读取缓存；`grok-4.7` 读取了 1,408 个 token。短会话或频繁新开的会话报告的命中率会低于热请求列。

## 测量命中率

`copilot-relay cache` 按上游路由报告每个模型的输入中有多少由 prompt 缓存提供。它读取保留的日志，汇总时也读取本地配置。
它不联系中继或 Copilot，不刷新凭据，也不写入任何文件。它的选项与退出码见
[命令](ZH-Commands.md)中的 `cache`。要找到命中率变化的那个小时，或在大量请求中反复出现的同一个
缓存读取大小，见[日志与问题排查](ZH-Logging-Troubleshooting.md)中的“定位退化”。

```sh
copilot-relay cache                      # 最近 24 小时，每个模型与路由一行
copilot-relay cache --hourly             # 最近 24 小时的按小时趋势
copilot-relay cache --daily              # 所有保留日志的按天趋势
copilot-relay cache --timeline           # 最近 24 小时的每小时总命中率及各模型命中率
copilot-relay cache --timeline --daily   # 所有保留日志的每日总命中率及各模型命中率
copilot-relay cache --since 6h           # 一段时长，或 ISO 日期或时间
copilot-relay cache --model opus         # 名称包含 "opus" 的模型，不区分大小写
copilot-relay cache --goal 97.5          # 低于 97.5% 的命中率标记为 ✗（默认 95）
copilot-relay cache --json               # 行数组，供脚本使用
```

汇总先按配置顺序列出 `models` 中选定的模型，再列出窗口内实际出现的其他 ID，包括已不再选用的模型。
`--model` 对两组都生效。没有配置文件时使用出厂选择，不创建文件。旧双模型配置有效时可以读取，不会触发升级。文件无效时，警告写到 stderr，汇总只显示观测行。按小时和按天的趋势只列出实际观测，不补空白时间段。

下例的计数仅用于说明读法，不代表实测性能：

```text
Prompt-cache hit rate · last 24 h · goal 95%

  MODEL               ROUTE              KNOWN/ALL  TOKENS  HIT RATE    WARM
  gpt-unused          –                        0/0       –         –       –
  claude-opus-5.5     /chat/completions        1/2   31.4K  ✓ 98.38%       –
  claude-opus-5-5     /v1/messages             1/1   31.7K  ✓ 98.36%       –
  gpt-5.5-2026-04-23  /responses               3/3   19.3K  ✗ 92.86%  98.75%

1 of 3 rows with a known rate is below the goal.
WARM: hit rate of calls within 5 min of the last call on that model and route.
0/0: no eligible completion observed in retained logs for this window.
HIT RATE leaves out 1 call that logged no cache_read_input_tokens.
```

| 列 | 含义 |
| --- | --- |
| `MODEL`、`ROUTE` | 上游模型 ID 和路径。若 Copilot 回报的 ID 不同或缺失，日志保留已有的 `model`，另以 `wire_model` 记录实际发出的 ID。报表优先用 `wire_model`，没有时用 `model`（两者都没有则为 `unknown`）。对于已选 ID，汇总视图会合并仅大小写或末尾 `[1m]` 后缀不同的日志记录；按小时或按天查看趋势时，各种拼写仍按日志原样分列。不会猜测带点、带连字符的 ID 或显示名称是否指同一模型。 |
| `KNOWN/ALL` | 该行报告缓存读取计数的调用数 / 符合条件的上游调用数，即 JSON 中的 `(requests - unknownCacheRequests) / requests`。`1/2` 表示两次调用中只有一次计入 token；`0/0` 表示窗口内没有符合条件的调用。 |
| `TOKENS` | 缓存情况已知的调用的总输入，缩写为 K、M 或 B。它说明命中率依据的流量有多大：12K token 的 0% 小时，远不如 300M 的那么重要。 |
| `HIT RATE` | 由 prompt 缓存提供的输入 token 除以总输入，截断到两位小数，前面带一个标记：达到 `--goal` 时为 `✓`，低于时为 `✗`。在彩色终端中，标记与命中率同时显示为绿色或红色。输入总量为正、实测读取为零时显示 `0.00%`；实测输入总量为零时显示 `n/a`；`–` 表示没有测量值。终端无法显示这些标记时（Windows Terminal 之外的 Windows 控制台主机，或非 UTF-8 的 locale），它们显示为 `ok`、`x` 和 `-`。 |
| `WARM` | 只算热调用的命中率：同一模型、同一路由上，距上一次缓存情况已知的调用不超过 5 分钟的调用。它没有标记，也没有颜色；只有 `HIT RATE` 与目标比较。`–` 表示该行没有热调用；`n/a` 表示热调用的输入为零。 |

`WARM` 把冷调用和稳定状态分开。会话的第一次调用，以及停顿超过 5 分钟后的调用，通常很少或完全读不到缓存，
所以这类调用多的行，即使每次热调用都命中，`HIT RATE` 也会偏低。窗口开始前 5 分钟内的调用，
决定窗口里最先几次调用是不是热调用。缓存情况未知的调用不算热调用，也不重新开始计算这 5 分钟。
`WARM` 是最后一列；加上它会让表格超过 80 列时，这一列和它的说明都不显示。`--timeline` 不显示它。

条目中没有 `cache_read_input_tokens` 的调用，缓存情况是未知，不是零。它计入 `ALL`，但其 token 均不计入命中率，写入量也不例外；表格下方一行说明这样的调用有多少，没有时不显示这一行。
命中率所依据的 token 计数（总输入、缓存读取、未缓存与缓存写入），
以及缓存情况未知和缓存读取为 0 的调用数，都在 `--json` 中。

标记说明一行是否达到目标，有没有颜色都一样，所以在 `NO_COLOR` 下或输出到管道时，表格读起来相同；
`--json` 中对应 `belowGoal`。表格下方一行统计缓存情况已知、且低于目标的行数。`HIT RATE`
截断而不是四舍五入，所以低于目标的命中率永远不会显示成目标值本身。`--goal` 最多两位小数；
打印出的 `HIT RATE` 低于目标时，它才标记为 `✗`，且一定标记为 `✗`。

`--hourly` 和 `--daily` 以一列本地时间的 `HOUR` 或 `DAY` 开头，与日志文件名中的日期一致；
共用同一小时或同一天的行只显示一次。`HOUR` 在每天的第一个小时显示月和日，例如 `10-03 12:00`，
之后只显示时间；`--json` 仍保留完整日期。它们不显示汇总中的 `ROUTE`；在时间窗口内用过不止一条路由的模型，
会在名称后加上简短的路由名 `chat`、`messages` 或 `responses`，例如 `claude-opus-5.5 (messages)`。

```text
Prompt-cache hit rate by hour · last 24 h · goal 95%

  HOUR         MODEL               KNOWN/ALL  TOKENS  HIT RATE    WARM
  10-03 12:00  claude-opus-5-5           1/1   31.7K  ✓ 98.36%       –
               claude-opus-5.5           1/2   31.4K  ✓ 98.38%       –
               gpt-5.5-2026-04-23        3/3   19.3K  ✗ 92.86%  98.75%
```

时钟回拨时，重复出现的本地小时按每个真实小时各占一行，表格里带简短的 UTC 偏移量，例如
`01:00-04` 和 `01:00-05`；`--json` 保留完整的时间桶 `2026-11-01 01:00 UTC-04:00` 和
`2026-11-01 01:00 UTC-05:00`。不加 `--since` 时，汇总和
按小时趋势覆盖最近 24 小时，按天趋势覆盖每个保留的日期。时长从现在往回计算；日期，或没有
`Z` 和偏移量的时间，按本地时间解释。

`--timeline` 使用相同的时间桶和筛选条件。先看时间戳所在行的 token 加权总命中率，再看下方缩进行中各个模型跨路由的命中率。模型名旁的数字是缓存用量已知的调用的输入 token 总数；没有调用报告缓存用量时留空。所有行使用相同的 0–100% 刻度。在窄终端上，完整时间戳（包括时钟回拨时重复小时的 UTC 偏移量）和完整模型 ID 会换行，不会截断，因此前缀相同的两个 ID 不会显示成同一个标签。模型行必须换行时，不显示其 token 数。

启用颜色时，同一份报告中各时段的同一模型使用相同的标签颜色。达到目标的命中率为绿色，低于目标且相差不超过五个百分点为琥珀色，再低则为红色。使用 `NO_COLOR` 或把输出传给管道时，仍可依据数字及 `ok` / `below` / `-` 判断。`0.00%` 是实测零命中；`n/a` 表示已知输入量为零；`unknown` 表示没有报告缓存用量。`--timeline --json` 与 `--hourly --json` 或 `--daily --json` 返回完全相同的行。

例如，模型 A 的 100 个输入 token 全部命中，而模型 B 的 900 个全部未命中，该小时的总命中率是 **10.00%**，不是两个百分比的算术平均值（50.00%）。下方两个模型行分别显示 **100.00%** 和 **0.00%**。

`--json` 为每一行打印一个对象，包含 `bucket`、`model`、`route`、`requests`、
`unknownCacheRequests`、`zeroCacheReadRequests`、`totalInputTokens`、
`cacheReadTokens`、`uncachedInputTokens`、`cacheWriteTokens`、`hitRate`、
`belowGoal`、`warmRequests`、`warmInputTokens`、`warmCacheReadTokens` 和
`warmHitRate`。`hitRate` 和 `warmHitRate` 是 0 到 1 之间的小数，或 `null`；汇总中 `bucket` 为 `null`，
该行的已测量调用均没有报告缓存写入时 `cacheWriteTokens` 为 `null`。选定模型没有符合条件的调用时，
其行包含 `route: null`、`requests: 0`、`hitRate: null` 和 `belowGoal: false`：不推测路由，也不算作未命中。
既没有匹配的观测也没有匹配的选定模型时数组为空。

### 统计口径

命令读取中继为每次上游调用在 `info` 级别记录的 `completion` 条目，来源是
`~/.copilot-relay/logs/` 下按日期命名的文件。只有 `http_status=200`、`input_tokens` 为
数字，且路由是 `/chat/completions`、`/responses` 或 `/v1/messages` 的条目才会计入。条目的
`body` 和 `terminal` 取值不影响计入，所以用量到达后才被中断的调用，仍会显示它从缓存读取了
多少。`request outcome` 条目会为客户端请求再次报告用量（两种条目见[日志与问题排查](ZH-Logging-Troubleshooting.md)中的“HTTP 请求”），
因此从不读取它：计入它会把调用算两次。格式错误的行，以及中继仍在写入的最后一行，都会被
跳过。JSON 和 SSE 使用同一种逐次上游调用记录，涵盖翻译和直通的 Responses 流量、WebSearch 各轮及重试；失败的尝试不计入。

`input_tokens` 在不同路由上含义不同，因此 `HIT RATE` 所除的总输入（`--json` 中的
`totalInputTokens`）需要归一化：

| 路由 | 总输入 |
| --- | --- |
| `/chat/completions`、`/responses` | `input_tokens`，已包含缓存输入 |
| `/v1/messages` | `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens` |

在 `/v1/messages` 上，缺少 `cache_creation_input_tokens` 时按 0 计算。小时和日期都是
本地时间。

命令能回看多远取决于 `logRetentionDays`（默认 `3`）。`completion` 条目在 `info` 级别
写入。如果整个窗口内中继都以 `logLevel: error` 运行，就没有可供测量的数据。没有观测不等于缓存未命中。

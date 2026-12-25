# Prompt 缓存

[English](EN-Prompt-Caching.md)

Claude Code 的每个请求都会重发整段对话。Copilot 在 prompt 缓存中找到重复的开头时，会直接读取这些
token，不再重新处理。在长会话中，这决定了大部分输入成本和等待时间。缓存由 Copilot 完成。中继不保存
prompt 缓存，也无法让 Copilot 存入或保留某个条目。它只决定转发哪些提示，以及对话的开头是否保持不变。
提示从不保证命中。

## Claude Code 标记了什么

Claude Code 在它希望缓存的前缀的最后一个块上放置 `cache_control`。在
`tests/unit/chat-route-cache.test.ts` 记录的请求形态（Claude Code 2.1.288）中，三个块带有它：system
prompt 中的两个，以及结束每个请求的 token 提醒。该提醒是对话中途的一条 `role: "system"` 消息。
更早的提醒和工具定义不带标记。其他版本可能不同。

## 中继在每条路由上发送什么

路由由模型、它的目录条目和 `claudeUpstreamApi` 决定，见[配置说明](ZH-Configuration.md)。

| 路由 | 缓存提示 | 对话中途的 system 消息 |
| --- | --- | --- |
| `/v1/messages` | Claude Code 的 `cache_control`，原样转发 | 保持 `role: "system"` |
| `/chat/completions`，无法回退到 `/responses` 的 Claude 模型 | 在每条含有带标记块的消息上设置 `copilot_cache_control` | 变为含 `<system-reminder>` 的 `role: "user"` 回合，位置不变 |
| `/chat/completions`，其他请求 | 在最后至多四条带标记的消息上设置 `copilot_cache_control` | 保持 `role: "system"` |
| `/responses` | 有来源时发送 `prompt_cache_key` | 保持 `role: "system"` |

在每条路由上，中继都会先从 system prompt 删除 Claude Code 的计费行，其他块保留各自的标记。
中继从不标记客户端没有标记的块。

### `/chat/completions`

把 system 消息变成 user 回合，可以让缓存持续增长。用 `claude-opus-5.5` 测量时，每个请求都带一条新的
system 消息，会把缓存读取限制在工具加最初的 system prompt；user 回合则不会。
数据见[内部实现](ZH-Internals.md)。代价是权威：之后的运维指令只有 user 回合的分量。
`claudeUpstreamApi: messages` 保留 system 角色。

只有在 `claudeUpstreamApi: auto` 下，Claude 请求才可能回退：目录没有给出该模型的端点，或列出了
`/chat/completions` 和 `/responses` 但没有 `/v1/messages`。此时如果 Copilot 以
`unsupported_api_for_model` 或 `no_available_model_endpoints` 拒绝 chat，中继会在 `/responses`
上重试一次，不带 chat 标记。

### `/responses`

`prompt_cache_key` 是用 SHA-256 生成的路由提示：

- `cr-` 加 32 位十六进制字符，来自完整的 `metadata.user_id`；
- 没有用户 ID 时，为 `cr-sys-` 加 32 位十六进制字符，来自 system prompt；
- 两者都没有时，不发送 key。

此前的测试中，GPT-5.5 和 5.6 系列没有这个 key 就读不到缓存，而 GPT-6 Astra 没有它也能命中。
哈希并不能隐藏 ID。中继还会在 `/responses` 和 `/chat/completions` 上把 ID 本身截到 64 个字符，放在
`user` 中发送。**请把 `metadata.user_id` 当作 Copilot 能看到的值。**

## 缓存输入如何报告

Claude Code 收到的 `input_tokens` 是未缓存的输入，`cache_read_input_tokens` 与它分开。Copilot
在各路由上报告这两项的方式不同：

| 路由 | Copilot 的输入计数 | Copilot 的缓存计数 |
| --- | --- | --- |
| `/v1/messages` | `input_tokens`，不含缓存输入 | `cache_read_input_tokens`，另有表示写入的 `cache_creation_input_tokens` |
| `/chat/completions` | `prompt_tokens`，含缓存输入 | `prompt_tokens_details.cached_tokens` |
| `/responses` | `input_tokens`，含缓存输入 | `input_tokens_details.cached_tokens` |

第一种由中继原样转发，后两种由中继减去缓存计数。只有 `/v1/messages` 报告写入。没有缓存计数时，
中继省略该字段，因为未知不等于零。有一个例外：在 `/v1/messages` 上由中继自己执行 WebSearch 时，
它把各轮相加，并总是发送两个缓存字段。日志保留 Copilot 自己的数字。

## 什么让前缀保持稳定

命中要求请求的开头与之前的某个请求逐字节一致。改变 system prompt、改变工具列表，或编辑、压缩历史，
都会从那一点开始新的前缀。在中继这一侧：

- 上文的 user 回合让提醒留在它发送时的位置，所以历史只会增长。
- 只要用户 ID（没有 ID 时为 system prompt）不变，`/responses` 的 key 就不变。
- `claude-opus-5.5` 走 `/chat/completions` 时会丢弃回放的思考，以免被当作 assistant 发言。
  这可能降低命中率，实测代价见[内部实现](ZH-Internals.md)。
- `tests/unit/chat-route-cache.test.ts` 会在两种情况下失败：某个请求的消息不再是下一个请求的前缀，或
  prompt 之后出现 system 回合。

## 各模型的缓存命中率实测（2026-12-07 UTC）

**两次后续请求中，37 个聊天模型有 26 个复用了超过 90% 的输入；计入首次请求后则没有。**
这是一次受控测试，不是对日常使用的预测。

一个独立的中继以 `claudeUpstreamApi: auto` 测试了 45 个目录条目中的全部 37 个聊天模型。
每个模型使用新会话，带有约 5,300–9,700 个 token、用 `cache_control` 标记的虚构 system 前缀，
然后是保留该前缀的两个短回合。全部 111 次调用都从 `/v1/messages` 进入，返回 HTTP 200，
并报告了两项计数。

命中率是该列所含请求的**全部缓存输入 token 除以全部输入 token**，四舍五入到两位小数。在
`/v1/messages` 上，输入是未缓存、写入和读取三项之和。这里的零是实测值，不是缺少计数。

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

以下几点还用到了 2026-12-06 与 Copilot CLI 的对比，以及一个日常使用的中继在 2026-12-04 至 2026-12-06
的日志。

- **Copilot 自己的客户端并不更好。** 相同任务下，两者在首次之后每次调用未缓存的 token 数大致相同：
  `gemini-4-neon` 直连为 2,138–2,363，经中继为 2,133–2,260；Opus、GPT 和 Grok 两边大多为 65–265。
  经中继的一次 GPT 热请求有 2,292 个。命中率的差别主要来自 Copilot CLI 约发送 18,000 个 token，而
  Claude Code 约 11,000 个。
- **Gemini 会留下一段尾部不缓存**：每次热请求约 2,100 个 token，两个客户端都如此，且跨会话不复用。
  提示越长，命中率越高。
- **部分模型的缓存时有时无。** `grok-4.7`、`mai-code-2`、`mai-code-2-flash` 和几个较旧的 GPT 模型，
  这次读到前缀，下次却什么也没读到。
- **首次请求通常是冷的。** 37 次首次请求中有 36 次没有读到缓存；`grok-4.7` 读取了 1,408 个 token。
  所以短会话的命中率较低。
- **停顿会让缓存过期。** 在每次调用超过 5,000 token 的日常流量中，Opus 在距上次调用 1 分钟内读取
  96%，1–5 分钟为 90%，5–60 分钟为 11%；GPT 为 96%、91% 和 73%；Grok 为 62%、22% 和 5%。

## 测量命中率

`copilot-relay cache` 显示最近 24 小时，每个模型与路由一行。`--hourly`、`--daily` 和 `--timeline`
显示趋势，`--json` 输出供脚本使用的行。该命令只读取日志和配置，不联系任何服务，也不写入任何内容。
全部选项见[命令](ZH-Commands.md)。下例的数字是虚构的：

```text
Prompt-cache hit rate · last 24 h · goal 95%

  MODEL               ROUTE              KNOWN/ALL  TOKENS  HIT RATE    WARM
  gpt-unused          –                        0/0       –         –       –
  claude-opus-5.5     /chat/completions        1/2   31.4K  ✓ 98.38%       –
  gpt-5.5-2026-04-23  /responses               3/3   19.3K  ✗ 92.86%  98.75%
```

| 列 | 含义 |
| --- | --- |
| `MODEL`、`ROUTE` | 发给 Copilot 的 ID 和上游路径。你选定的模型排在前面，没有调用也会列出。相似的名称不会靠猜测合并。 |
| `KNOWN/ALL` | 报告了缓存计数的调用数 / 全部计入的调用数。`0/0` 表示没有调用，不是未命中。 |
| `TOKENS` | 已知调用的输入。12K token 的 0% 小时，远不如 300M 的重要。 |
| `HIT RATE` | 缓存输入除以输入，截断到两位小数，所以低于目标的命中率不会显示成目标值。`✓` 达到 `--goal`（默认 95），`✗` 未达到。`0.00%` 是实测未命中，`n/a` 是输入为零，`–` 是没有测量。 |
| `WARM` | 同一模型、同一路由上，距上一次调用不超过 5 分钟的调用的命中率。它显示不含冷启动的稳定状态。表格会超过 80 列时，不显示这一列。 |

`--hourly` 和 `--daily` 使用本地时间，只列出有调用的小时或日期。用过多条路由的模型，
名称后面会加上路由。时钟回拨时重复的小时各占一行，并带 UTC 偏移量。

`--timeline` 为每小时或每天显示一个按 token 加权的总命中率，下面是每个模型的条形。在彩色终端上，
绿色表示达到目标，琥珀色表示低于目标不超过五个百分点，红色表示更低。没有颜色时，`ok`、`below` 和 `-`
表达同样的意思；`unknown` 表示没有调用报告缓存计数。

`--json` 的每一行包含 `bucket`、`model`、`route`、`requests`、`unknownCacheRequests`、
`zeroCacheReadRequests`、`totalInputTokens`、`cacheReadTokens`、`uncachedInputTokens`、
`cacheWriteTokens`、`hitRate`、`belowGoal`、`warmRequests`、`warmInputTokens`、`warmCacheReadTokens`
和 `warmHitRate`。命中率是 0 到 1 之间的小数。没有测量的值为 `null`；汇总中的 `bucket`，
以及没有调用的已选模型的 `route`，也是 `null`。

### 统计口径

报告读取中继为每次上游调用记录的 `completion` 条目。它计入 HTTP 200、有输入计数且路由已知的条目，
即使回答后来被中断。失败的尝试不计入；WebSearch 各轮和之后的重试会计入。没有缓存计数的调用留在 `ALL`
中，但不增加 token。输入在 `/chat/completions` 和 `/responses` 上是 `input_tokens`，在
`/v1/messages` 上是三项输入计数之和。报告能回看多远取决于 `logRetentionDays`（默认 `3`）；`logLevel`
为 `error` 的时段没有数据。要找出命中率何时下降，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

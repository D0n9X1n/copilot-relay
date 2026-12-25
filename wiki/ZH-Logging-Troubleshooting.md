# 日志与问题排查

[English](EN-Logging-Troubleshooting.md)

当 `copilot-relay` 已经启动，但 Claude Code 请求失败、路由到错误的模型、或者感觉很慢
时，用这一页 —— 它同时也是"每一行日志是什么意思"的参考。

每个配置键的作用见[配置说明](ZH-Configuration.md)。日志格式为什么是这样，见
[内部实现](ZH-Internals.md)。

## 先做的检查

1. 确认中继在监听：

   ```sh
   curl -sS http://127.0.0.1:4142/healthz
   curl -sS http://127.0.0.1:4142/v1/models
   ```

   设置了 `apiKey` 时，`/v1/models` 请求必须携带密钥，否则返回 `401`，例如加上
   `-H "x-api-key: <key>"`。`/healthz` 不需要密钥。

2. 跟踪当天日志：

   ```sh
   copilot-relay logs
   ```

   它会先打印当天本地日志文件的最后十行，并持续跟随新写入的行，跨过本地零点也会继续，按 Ctrl+C 退出。加上 `--errors` 只看失败。

3. 检查配置：

   ```sh
   cat ~/.copilot-relay/config.yaml
   ```

`/healthz` 或 `/v1/models` 返回 `200` 只能证明中继**在监听**，不能证明它能处理请求。
两者都不访问 Copilot，所以一个 token 一小时前就过期的中继照样能通过。真正能证明它可用
的检查是：

```sh
copilot-relay status --deep
```

`--deep` 会经由 Copilot 发一个真实请求。它是可选的，因为要花掉一点 token。退出码：
`0` 运行且可达，`1` 未运行，`2` 不可用，或因配置无效/不可读而无法建立状态。

诊断保留 16-token 输出预算，推理与可见文字共享这个预算。成功的 assistant message 若
带有 `stop_reason: max_tokens` 和正数 `usage.output_tokens`，即使 `content` 为空也能
证明上游往返成功。这时文字输出和 JSON 的 `deep.detail` 都会显示
`output budget exhausted before visible text`；退出码 `0` 表示可达，不代表答案已经完成。
空的已完成响应、缺少预算耗尽证据的响应和 HTTP 错误仍然会失败。如果需要可见答案，请
用更大的输出预算手动发请求，不要仅因为推理用完探针预算就重新认证。

## 排查 Opus API 错误

先看**失败回合本身的证据**，不要把每个 API 错误都当成认证问题。拒绝、无效请求、
传输中断和 relay 翻译失败，需要不同的下一步。

1. 保存简短报错、本地时间、模型和 effort。Relay 生成的流式/内部错误带有
   `(request_id=<uuid>)`，HTTP 响应也带 `x-copilot-relay-request-id`。ID 由 relay
   生成，不采用客户端提供的值。用它关联该请求日志，避免混入另一会话的失败。
2. 要重新检查准确模型的可用性，可运行：

   ```sh
   copilot-relay models --deep --model claude-opus-5.5 --details
   ```

   这会消耗真实 Copilot 用量，只测试隔离的短请求，不是运行中的 daemon，也不是历史
   长会话。PASS 不能复现长上下文、流式、工具或特定提示引发的失败。`status --deep`
   则测试 daemon 的默认模型；廉价 health/models 检查完全不访问上游。
3. 分别阅读 `client_http`、`upstream_http`、实际 `route`、响应状态和语义 `outcome`。
   HTTP 200 加 `content_filter`/`refusal` 是拒绝，不是成功。完整正文/捕获仍可能包含
   错误。`terminal=observed` 只说明观察到结束标记，不代表成功回答。未报告的证据保持
   `unknown`，不能据此断言网络或提供方有问题。
4. 用本地/上游请求 ID 和已知 provider/message ID 关联各次尝试。已丢弃的失败尝试后
   成功，与最终失败不同。刷新结果会显示，但不会输出 token 值。
5. 默认的 `captureFailures: true` 即使在 `info` 下也可保留失败。完整的私有探测捕获
   存在时，详情显示 `capture=complete` 和**离线**命令
   `copilot-relay replay <request-id>`。`capture=off` 表示未启用捕获或请求未被保留；
   `capture=incomplete`、`pending` 或 `failed` 表示没有完整记录。Replay 不会重新
   发送到 Copilot。`MATCH` 说明当前 handler 可复现记录行为，包括拒绝/错误，不代表
   模型健康或已知提供方拒绝原因。新 handler 给错误消息加上请求 ID 后，旧捕获可能
   返回 DIFF。

遇到接口跳过时，比较 `--details` 中的 `planned_route`、`route_source`、
`advertised_endpoints` 和 `sent`。它们反映提供方的 `supported_endpoints`；未知
接口字符串只计数，不打印。仅公布 `/responses` 的模型不会再因为名称较新就被送到
`/chat/completions`。`SKIPPED` 表示没有发送推理请求，不等于账号或模型不可用。
请求已发送后出现 HTTP 400 是另一类失败，需要独立证据。目录 `reasoning_effort`
为 false 或空档位列表时，`effort=omitted` 是刻意省略；显式控制则返回
`relay_unsupported_effort`。完整规则见[配置说明](ZH-Configuration.md)。

| 观察结果 | 下一步 |
| --- | --- |
| No advertised route / Unsupported route | 检查已知接口元数据与未知接口数量；当前没有可测试的兼容已公布适配器。 |
| Protocol policy conflict | 检查 `claudeUpstreamApi`；不要盲目切换已有签名/原生会话的接口。 |
| 401 或 token 刷新失败 | 检查认证，再次探测前使用 `copilot-relay auth`。 |
| 403 | 检查账号/模型权限和网关策略，不要直接认定 token 过期。 |
| 429 | 等待后再请求；重试/探测会消耗用量。 |
| 超时或正文中断 | 检查连接与有效期限，不要把部分文本当作完成。 |
| 无效工具输入 / 本地校验 | 检查准确接口和请求 ID，保留私有捕获供离线诊断。 |
| 拒绝或未完成生成 | 检查 stop/finish 原因与输出预算，不绕过安全控制或静默切换接口。 |
| 未知 API 错误 | 在关联日志或完整记录提供新证据前，保持未知。 |

长会话可先参考[配置说明](ZH-Configuration.md)中的 **800K** 自动压缩建议及余量约束；
上下文超限只是一种可能，不能据此诊断笼统 API 错误。复制终端输出时可用 `NO_COLOR=1`。
彩色 `status` 仍保留文字状态与原退出码，`status --json` 始终无颜色。

先用失败回合的请求 ID 在 `~/.copilot-relay/failures/` 中查找。若重复失败且证据不足，
再按下文使用短暂、明确的 debug 窗口，或另开端口与隔离目录的诊断实例。
不要为了复现而重启活跃 relay，不要忽视并发请求直接全局开启 debug，也不要上传整个
捕获。原始提示/工具结果可能含敏感数据，只分享人工核对后的状态/ID 和结构性 replay
结果。

### "Safeguards flagged this message"

当回复以 `stop_reason: refusal` 结束时，Claude Code 会显示 "Opus 5.5's safeguards flagged
this message"。经过中继时，这个拒答可能来自 Copilot：在 `/chat/completions` 上，Copilot 以
`finish_reason=content_filter` 结束回复，中继将其报告为拒答。中继不会改走其他路由重试。

每个被拒的请求还会写一条 `error` 日志，所以即使设置 `logLevel: error` 也能看到：

```text
2026-12-16T02:27:25.466Z error request_id=… request refused path=/v1/messages upstream_path=/chat/completions upstream_request_id=… model=claude-opus-5.5 finish_reason=content_filter refusal_category=unreported output_tokens=4571 reasoning_chars=19820 text_chars=0 reasoning_signature=dropped thinking_history=25 thinking_unsigned=25 thinking_replay=omitted thinking_replay_chars=0 assistant_text_chars=1588 prior_refusals=0
```

捕获的 `meta.json` 在 `diagnostics` 下保存同样的值。这些都是计数和标签：日志从不包含提示、
回复或签名文本。未知的字段会省略。

| 字段 | 含义 |
| --- | --- |
| `upstream_path`、`upstream_request_id` | 拒答的那次上游调用。 |
| `refusal_category` | 提供方给出的类别，例如 `reasoning_extraction` 或 `cyber`。`unreported` 表示没有给出。Copilot Chat 从不给出类别。 |
| `reasoning_chars`、`text_chars` | 那次调用在停止前返回了多少推理和可见文本。只统计 Chat 和原生 Messages 调用。`text_chars=0` 且 `reasoning_chars` 大于零，表示停止前没有可见文本。 |
| `reasoning_signature` | `dropped`：Copilot 发来了推理签名，但客户端没有收到。`forwarded`：客户端收到了。`absent`：没有签名。仅适用于 `/v1/messages` 客户端。 |
| `thinking_history`、`thinking_unsigned` | 请求历史中的思考块数量，以及其中没有签名的数量。中继的翻译路由返回的思考不带签名。 |
| `thinking_replay` | 路由如何发送这些思考：`text`（并入 assistant 文本）、`omitted`（省略）、`blocks`（作为思考块，在原生 `/v1/messages` 上）或 `none`（没有思考）。 |
| `thinking_replay_chars`、`assistant_text_chars` | 并入 assistant 文本的思考字符数（在截掉末尾预填的空白之前），以及可见的 assistant 文本字符数。 |
| `prior_refusals` | Claude Code 在此会话中记下的此前拒答次数。 |

这些是事实，不是结论。请结合起来看。`refusal_category=unreported` 加上
`thinking_replay=text` 和较大的 `thinking_replay_chars`，符合
[Anthropic 描述](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback)的
`reasoning_extraction` 模式：之前的 assistant 回合展示了推理。Chat 上的 Opus 5.5 现在显示
`omitted`；其他 Claude 模型在翻译路由上仍会显示 `text`。具名类别来自提供方，说明是哪个策略
领域停止了回复。捕获和日志保留 `logRetentionDays` 天（见下文“保留策略”），因此请把它设得
足够长，以便日后查看拒答。

按之前思考的发送方式统计拒答：

```sh
grep ' request refused ' ~/.copilot-relay/logs/copilot-relay.$(date +%F).log \
  | grep -oE 'thinking_replay=[a-z]+' | sort | uniq -c
```

按路由统计今天日志中的这类中止：

```sh
grep 'completion path=' ~/.copilot-relay/logs/copilot-relay.$(date +%F).log \
  | grep -oE 'path=[^ ]+ .*finish_reason=content_filter' | grep -oE 'path=[^ ]+' | sort | uniq -c
```

2026-12-04 至 2026-12-06 线上中继的 39 次这类中止全部是 `/chat/completions` 上的 Opus；
Gemini、GPT 和 Grok 都没有，而且被拦截的回复通常已经流式输出了数千个 token。
使用 `claudeUpstreamApi: auto` 时，Claude 模型会在目录公布时走原生 `/v1/messages`，
那里的拒答带有提供方自己的 stop reason。进一步解读一次中止之前，先检查这个设置。
中止之后，请在新会话中重试：被扣下的回复仍留在旧上下文里。

## 日志文件

当前文件带**本地**日历日期，每天本地零点轮转：

```text
~/.copilot-relay/logs/copilot-relay.2026-07-31.log
```

每条日志在记录时解析路径，所以一个跨过零点仍在运行的中继会自己开始写第二天的文件 —— 没有
会漂移的轮转定时器。用本地日期而不是 UTC 是刻意的：`logRetentionDays` 是一个"我要保留
几天"的、面向人的设置，而 UTC 戳会让格林尼治以西的人在本地下午的正中间发生文件切换。

中继写入时保持当前文件打开，并在最后一条日志一秒后关闭它。中继运行时移动或删除该文件，
下一条日志会在带日期的路径新建文件；被移走的文件不会再收到写入。在 Windows 上，文件打开
期间重命名或移动日志文件夹会因拒绝访问而失败：等最后一条日志过去一秒，或先停止中继。

### 保留策略

普通 relay 日志、失败捕获与 debug 捕获共用 `~/.copilot-relay/config.yaml` 的 `logRetentionDays`
（默认 `3`）。这是日历保留窗口，不是字节配额。

保留按**包含今天在内的本地日历日**计数，所以 `3` 保留今天、昨天和前天。是否够到删除
条件由文件名里的日期决定，对没有日期戳的文件退化为按 mtime 判断。之所以优先用文件名，
是因为 mtime 会被备份、`cp` 以及编辑器碰一下文件而改写，这些都会悄悄拉长或缩短保留
窗口。普通日志只清理 relay 自己的日期/旧式文件名；服务管理器 stderr 文件和其他诊断
不属于这个清理器。

`captures/` 和 `failures/` 中的捕获均按外层本地日期目录计龄。启动、配置重载时清理；
接入 `/v1/*` POST 请求时也检查，节流为每小时最多一次。`models --deep` 在探测前按
配置的天数初始化清理，退出前等待捕获写入完成；离线重放不触发清理。活动捕获受到保护，
包括 owner 仍存活或无法确定的 pending 捕获。只有已确认记录的 owner 退出，遗留 pending 捕获才可清理。符号链接、
意外文件和未知/变化中的记录保留，不递归删除。因此不安全/未知残留可能超过保留窗口，
应先检查，不能把 retention 当作所有目录必定消失的保证。优雅关停在 server 关闭后等待
捕获/日志写入；崩溃、SIGKILL 或磁盘失败仍可能留下不完整捕获。

如果你是从 v0.2.3 之前升级上来的，目录里可能还留着一个不带日期的
`copilot-relay.log`。那是旧的单一日志文件；它没有文件名日期，所以在中继不再往里追加
之后会按 mtime 过期。现在已经没有任何东西往里写了，也不需要手动清理。

轮转是保留策略能生效的前提。在它存在之前，每一次追加都会刷新那唯一一个日志文件的
mtime，于是它永远不会老过截止线，什么都不会被删除；曾观察到一个安装在
`logRetentionDays: 3` 一直配置着的情况下涨到了 9.3 GB。

### 一条日志，一行

每条普通日志 —— 包括携带请求/响应上下文的错误条目 —— 都写成一行物理行，对象 payload
按有界深度渲染，不做美化换行。内嵌换行分隔符在 URL 脱敏后转义。

这对搜索的意义和对体积一样重要。多行对象 dump 曾经让下面这些 `grep` 配方返回某个
payload 的第一个片段，而不是匹配的那条日志；按字节算，它还占了大约三分之二的日志量。

对象检查的边界是深度 6、100 个数组元素、对象内每个字符串 4000 字符。最终每个渲染
参数限制 16 KiB，每条文件日志限制 64 KiB，并以 `[truncated]` 标明最终大小截断。
两端均在最终限制前进行 URL 和已知凭据脱敏。这些日志不是逐字节捕获，下文独立的
原始失败/debug 正文文件不受这些限制。

### 行格式

```text
<iso 时间戳> <级别> <消息...>
```

```text
2026-06-06T04:00:00.000Z info request_id=3b241101-e2bb-4255-8caf-4136c566a962 POST /v1/messages -> 200 1234ms
```

## 日志级别

只有三个合法级别：

| 级别 | 记录内容 |
| --- | --- |
| `error` | 启动、preflight、请求、token 刷新和上游失败，以及每个被拒请求的一条记录。 |
| `info` | error 的内容，加上启动/preflight 状态、request ID、模型与 effort 摘要、上游生命周期、HTTP 状态码和完成/拒答/缓存元数据。 |
| `debug` | info 的内容，加上成功的 `/healthz` 和 `/api/hello` 探测、详细耗时/捕获路径日志，并为全部通过接入检查的 `/v1/*` POST 捕获原始已观察正文，包括成功请求；不做常规完整 payload 日志转储。 |

`warn`、`trace`、`silent` 之类的非法值会让启动失败。文件日志与控制台日志遵循同一个
`logLevel` 过滤。

先用 `info`。`captureFailures: true`（默认）独立于日志级别记录失败/无法确定结果的
请求，在 `error` 下也生效。设为 `false` 可禁用仅保留失败的捕获，但**不会**关闭 debug
捕获。要禁用正文录制，还须使用 `info` 或 `error`。

只在明确、短暂的窗口内开启 `logLevel: debug`，之后恢复 `info`。它保留**窗口内全部
通过接入检查的 `/v1/*` POST**，不只是正在调查的请求。两种模式都不能补回之前的流量。
在接入前被 Host、Origin、认证或 content-type 检查拒绝的请求、非 POST 请求（包括静态
探针）、`/v1/*` 以外的路径及 replay 传输均不捕获。

## Debug 捕获与离线重放

默认启用仅保留失败的捕获；debug 是保留全部已接入请求的另一种模式。录制策略不改变
上游响应、路由或重试。两种模式使用相同的格式与隐私边界。

捕获格式 2 将有序的模型选择列表与上游模型目录分开保存。`replay` 不会自动转换格式 1 的捕获；它会报告 `MALFORMED`，并指出 `capture.format`。要离线重放旧捕获，请使用录制它的 relay 版本。

### 存储内容

非 debug 且 `captureFailures: true` 时，**每个通过接入检查的 `/v1/*` POST** 都会把
实际观察到的原始客户端请求、上游请求/响应及下游响应字节临时流式写入私有磁盘：

```text
~/.copilot-relay/failures/<local-date>/<request-id>/
```

只有 handler、正文消费、取消操作及排队写入全部结束后，才删除无异常且完整的请求。
这**不是安全擦除**：成功请求的 payload 也曾写入磁盘。debug 改为在以下目录保留全部
已接入捕获，即使 `captureFailures: false` 也是如此。两种目录的文件结构相同：

```text
~/.copilot-relay/captures/<local-date>/<request-id>/
  meta.json
  client-request.bin
  client-response.bin
  upstream-<order>-request.bin
  upstream-<order>-response.bin
```

用日志里的本地 `request_id` 查找捕获；响应也通过 `x-copilot-relay-request-id` 返回它。
`meta.json` 包含 HTTP 状态、正文/chunk 状态、有序传输尝试/刷新结果、策略/目录快照和
有界完成元数据。其中的 `diagnostics` 对象保存有助于解释拒答的计数和标签，字段见上文
"Safeguards flagged this message"。`<order>` 包含刷新步骤，因此上游文件序号不一定连续。空正文可以没有
对应 `.bin` 文件。文件以 0600、目录以 0700 创建；POSIX 上强制这些权限，Windows
访问权限仍依赖账号 ACL。

Header 允许列表仅包含 `content-type`、`accept`、`anthropic-version`、`anthropic-beta`、
`claude-beta`、`x-request-id`、`x-github-request-id`、`x-copilot-service-request-id`
和 `retry-after`，不含认证 header 和 bearer 状态。**这不是 payload 脱敏。**正文文件
包含实际观察到的精确提示词/工具/响应数据，包括其中的密钥或私有 URL。不要把捕获整份
归档分享、粘贴或上传；分享前应在本地审查挑选的元数据/摘录。

### 完整性与限制

失败保留规则是保守的：HTTP 错误、客户端中止（`499`）、传输/handler/token 刷新错误，
以及后来重试成功之前的失败尝试都会保留。例外：传输失败（没有 HTTP 状态，例如连接重置或 TLS
错误）若由同一路径的后续调用以非错误状态应答，并且没有其他失败，则不保留。其原因记录在
`request failed; retrying` 日志行中；保留它涉及的所有大正文可能占满磁盘。协议明确报告的拒答（`content_filter`、
`refusal`、Responses 的 `response.refusal.delta` / `response.refusal.done` 事件或
refusal 内容）、失败/取消的 Responses、非 token 上限导致的未完成及 WebSearch 错误
也会保留。分类只检查协议字段，
不按提示词或生成文字中的词语判断。普通 token 上限停止（`length`、`max_tokens`、
`max_output_tokens`）本身不算失败。

缺少生成终止标记、已观察元数据格式错误，或超过观察器的 2 × 1024 × 1024 个解码字符
上限（整个 JSON 正文或单条 SSE 行，ASCII 时约 2 MiB），均视为无法确定结果并保留。
捕获队列/写入问题在存储可用时也保留。这些只决定录制的去留，不改变回答或上游重试策略。

写入器最多允许**每请求 8 MiB 排队字节**，以及**每正文 100,000 个已记录 chunk**。
单个出站请求正文超过 8 MiB 会超出队列上限，留下不完整捕获。
磁盘异步写入，不会为了保持捕获完整而阻塞转发。过载、写入/初始化/最终落盘失败、取消
或正文仍待完成时，明确保留不完整/待定状态，不声称成功。重放对未完成捕获报告
`INCOMPLETE`。查看 `meta.json` 的 `captureState`、`captureError` 及正文状态；初始化
失败时可能只有普通错误日志，没有可用捕获目录。

这些是队列/元数据边界，**不是总磁盘配额**。仅保留失败的模式也会临时写入成功流量，
保留的失败或长时间开启 debug 都可能占用大量磁盘。
原始流只包含 handler/客户端路径实际消费的字节，不会为了诊断而暗中读完取消/丢弃的传输。
完整字节记录仍可能包含语义拒答、生成截断或错误；捕获完整**不代表答案成功**。

### 本地重放

```sh
copilot-relay replay <request-id>
copilot-relay replay /absolute/path/to/capture-directory
```

两种形式统称 `copilot-relay replay <request-id|directory>`。UUID 会搜索 `captures/`
和 `failures/` 下的本地日期目录；跨根目录或日期重复的 ID 存在歧义，会被拒绝。
显式目录可位于默认 home 之外。重放接受 `/v1/messages`、`/v1/messages/count_tokens` 和
`/v1/responses` 捕获；其他路径只供查看，重放报告 `UNSUPPORTED`。重放使用记录的有序上游/刷新传输，运行**当前真正的进程内
handler**，不创建 socket、不做真实认证、不写 token/config 或新捕获。它比较实际出站
请求与最终 JSON/SSE，不是仅比较两个已保存文件。输出是一个标题、结论，以及一张表格，列出每次交换的
状态、已知完成原因和 token/缓存数字，以及客户端 block 类型和工具调用数（见 [命令](ZH-Commands.md)中的
`replay`）；不会打印工具参数或响应正文。不要只为重放就运行 `auth`、重启守护进程或重新调用 Copilot。

依赖旧别名/默认路由的捕获，在严格允许列表下可能报告 `DIFF`。历史离线重放请使用录制时的 relay 版本；绝不要为复现旧路由而绕过线上允许列表。

| 结果 | 退出码 | 含义 |
| --- | ---: | --- |
| `MATCH` | `0` | 当前转换和有序操作与记录一致，不证明实时上游健康、答案正确或缓存效率。 |
| `DIFF` | `2` | 出站/下游结构或传输顺序不同。Diff 只输出路径和固定原因，**不含 payload 文本**。 |
| `INCOMPLETE` | `2` | 捕获未完整结束，不声称匹配。 |
| `UNSUPPORTED` | `1` | 请求发往重放无法运行的路由。仍可查看录制的文件。 |
| `MISSING` / `MALFORMED` | `1` | 捕获不存在、存在歧义、不安全、无效或超过重放限制。 |

重放最多接受 **16 MiB 元数据**和 **256 MiB 合计正文字节**。它会校验固定文件名、
目录/文件安全、schema 及 chunk 大小，拒绝不安全链接。即使磁盘捕获成功，超出重放
范围的有效记录也不能直接重放。不能把中断后的片段当作完整响应，从而把它提升为 `MATCH`。

## 常用搜索

通配符覆盖所有保留的日期：

```sh
grep -n "Startup preflight failed" ~/.copilot-relay/logs/copilot-relay.*.log
grep -n "Failed to create" ~/.copilot-relay/logs/copilot-relay.*.log
grep -n "request_id=" ~/.copilot-relay/logs/copilot-relay.*.log
grep -n "Model request" ~/.copilot-relay/logs/copilot-relay.*.log
grep -n "Copilot POST" ~/.copilot-relay/logs/copilot-relay.*.log
grep -n "Failed to refresh Copilot token" ~/.copilot-relay/logs/copilot-relay.*.log
```

只看失败，或在所有保留的日期中查看同一个请求的完整过程：

```sh
copilot-relay logs --errors
copilot-relay logs --request <id>
```

第一条命令跟踪当天日志。第二条接受完整 ID 或至少前 8 个字符；见[命令](ZH-Commands.md)。

## 各类日志长什么样

### 启动

在 `info` 级别，启动日志会确认生效的配置和 preflight。日志文件包含下面每一行；控制台省略逐个模型的记录
（`Model token limits`、preflight 的 `Model request` 行和 `Preflight OK: model=…`），改为打印一行
`Preflight OK: probed default <id>` 摘要，使启动输出适合终端宽度：

```text
info Log level: info
info Default think effort: xhigh
info Running upstream preflight
info Upstream models available: gpt-6.2-astra, claude-opus-5.5
info Model token limits: model=gpt-6.2-astra context=1050000 input=922000 output=128000 non_streaming_output=128000
info Preflight OK: model=gpt-6.2-astra think_effort=xhigh
info Preflight OK: probed default gpt-6.2-astra
info Models: gpt-6.2-astra[1m], claude-opus-5.5[1m]
info copilot-relay listening on http://127.0.0.1:4142
```

对比 `Upstream models available:` 与 `Preflight OK: probed default`：前者列出目录中存在的全部选择，只有后者表示完成了推理探测。

### HTTP 请求

每个本地 HTTP 请求都会拿到一个 GUID `request_id`，在收到时记录。成功的 `GET /healthz` 和
`GET`/`HEAD /api/hello` 只在 `debug` 级别记录，因此健康检查不会掩盖真实流量；失败的仍在
`info` 级别记录状态摘要。

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 request received method=POST path=/v1/messages
```

同一个 `request_id` 会出现在最终的状态摘要上：

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 POST /v1/messages -> 200 1234ms
```

字段：method、path、响应状态、耗时毫秒、request ID。

流式请求的本地 HTTP 响应会立刻打开，所以中继还会记录端到端的流耗时：

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 stream completed 1234ms
```

`stream completed` 只表示 handler 结束，不表示模型成功回答。独立的 `request outcome`
与上游 `completion` 条目记录 `http_status`、正文状态、`stop_reason`/`finish_reason`、
响应状态、终止证据、拒答类别、未完成原因及已报告缓存/输入/输出用量。终止字段缺失时
为 `unknown`；不能把缺少的缓存字段当成零用量。HTTP 200 仍可能携带拒答、`max_tokens`、
工具结果错误或损坏的 SSE 流，应查看完成结果而不只看传输状态。

对非 2xx 响应，同一行会在有错误信息时附上一段简短描述：

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 POST /v1/messages -> 400 123ms error="Invalid request"
```

### 模型路由

在 `info` 级别（`debug` 也包含这些内容）：

```text
info Model request client=claude requested_model=opus upstream_model=claude-opus-5 requested_think_effort=high requested_thinking=type:enabled,budget:2048 effective_think_effort=high initiator=user
```

| 字段 | 含义 |
| --- | --- |
| `client` | Claude Code 流量为 `claude`，`POST /v1/responses` 为 `codex`，内部启动 preflight 为 `generic` |
| `requested_model` | Claude Code 发来的模型名 |
| `upstream_model` | 实际使用的 Copilot 模型 |
| `requested_think_effort` | Claude Code 的 `output_config.effort`、旧字段 `reasoning_effort`，缺失时为 `unset` |
| `requested_thinking` | Claude Code 的 `thinking` 配置，有 budget 时一并包含 |
| `effective_think_effort` | 有请求 effort 时使用该值；否则使用配置的默认值；模型明确声明不支持 effort 且请求未指定时为 `omitted` |
| `initiator` | 发给 Copilot 的 `x-initiator`：本人输入的 prompt 为 `user`；tool 后续、subagent、压缩和 relay 自己的请求为 `agent` |

调试"我的请求为什么用了这个模型/effort？"时，先看这一行。
`requested_think_effort=unset` 表示请求未指定 effort：此时有效值为配置默认值；
模型明确声明不支持 effort 时为 `omitted`。显式请求的 `none` 会记录成 `none`，不会与缺失字段混淆。
该摘要只包含元数据，不包含普通 prompt/工具 payload 转储，并会移除终端控制字符以保持单行。
原生路由的摘要更简短，包含 `upstream_api=messages`、路由后模型及生效 effort。完整的
原始模型/控制字段在 debug 捕获中保留，不保证两种摘要格式完全相同。
Codex 路由记录 `client=codex … upstream_api=responses`，包含请求与生效的 effort 和 initiator，
Codex subagent 还会带 `subagent=`，因 Copilot 拒绝而删除的字段记在 `removed=`，见 [Codex](ZH-Codex.md)。

### 上游 Copilot 调用

在 `info` 级别，每次上游调用都会记录发出和返回两条生命周期日志：

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 send upstream method=POST path=/responses attempt=1 upstream_request_id=5a0f91b1-e0d3-4fd3-81a3-116238688754
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 return from upstream method=POST path=/responses status=200 ms=9200 attempt=1 upstream_request_id=5a0f91b1-e0d3-4fd3-81a3-116238688754
```

字段：上游 method、上游 path、上游响应状态、耗时毫秒、重试次数、本地 `request_id`，
以及每次调用独立的 `upstream_request_id`。

在 `debug` 级别，还会额外输出一条紧凑的耗时摘要：

```text
debug request_id=3b241101-e2bb-4255-8caf-4136c566a962 Copilot POST /responses -> 200 9200ms (attempt 1) upstream_request_id=5a0f91b1-e0d3-4fd3-81a3-116238688754
```

瞬时 5xx 的重试会在 `error` 级别连同重试上下文记录。连接失败也是如此：先记录
`request failed; retrying (1/2)`，等待后再次尝试；最后一次也失败时记录
`request failed after N attempts`。此时客户端收到 HTTP 502，或一条流错误：
`Could not reach Copilot: network failure after N attempts.`

一个请求最多发送几次，取决于 Copilot 是否可能已完整收到它：

| 失败 | 发送次数 |
| --- | --- |
| 连接没有建立，或 `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` | 最多 5 次，显示为 `(n/5)` |
| 其他连接失败（例如 `ECONNRESET`）以及 5xx 响应 | 最多 2 次，显示为 `(n/2)` |

第二行可能重复 Copilot 已计费的请求，因此两类失败混合出现时仍为 2 次。等待时间依次为 2、4、8、8 秒。

`cause` 为 `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` 表示 Copilot 收到的字节通过了 TCP 校验，却未通过
TLS 完整性校验，所以它从未得到完整的请求。该错误不说明字节在哪里损坏。如果大请求最常失败、`curl` 同样失败，而经回环地址的
TLS 不失败，网络路径很可能是原因：换一个网络，或换一个 Wi-Fi 频段。翻译路径的非 2xx 错误会用单行
`error` 条目保留有界上游上下文。上游 `response` 位于 `request` 之前，因此过长的请求不会
把上游正文挤出这条有界条目：

```text
error Failed to create responses: route=/responses model=gpt-6-astra status=400 { response: { status: 400, headers: { ... }, body: { ... } }, request: { ... } }
```

### 请求捕获

失败模式的 trace 结束后，会在 `info` 级别报告保留的目录及最终捕获状态（`error` 日志
级别会隐藏此行，但不会关闭捕获）：

```text
info request_id=<request-id> capture=/home/<user>/.copilot-relay/failures/<local-date>/<request-id> capture_state=complete privacy=full-bodies
```

保留的不完整 trace 显示 `capture_state=incomplete`；初始化失败可能没有可用目录。
无异常请求在结束后删除，不产生保留路径日志。

在 `debug` 级别，捕获初始化会报告本地 request ID 和目录（示例路径）：

```text
debug request_id=<request-id> capture=/home/<user>/.copilot-relay/captures/<local-date>/<request-id> privacy=full-bodies
```

原始已观察 payload 存在 `client-request.bin`、`client-response.bin` 及
`upstream-<order>-request.bin` / `upstream-<order>-response.bin`，完整性由 `meta.json`
记录。常规 debug 日志不输出完整 payload 对象，普通日志中剩余的请求/响应上下文是有界
错误诊断。检查精确的已观察字节时，应遵守上面的捕获完整性与隐私规则，而不是依赖日志摘录。

### Token

认证生命周期日志不打印 bearer 值，只包含路径和调度信息。原始正文捕获仍可能包含
提示词里的密钥或上游回显，这属于另一条隐私边界：

```text
info Using cached GitHub token at ~/.copilot-relay/github_token
info Using cached Copilot token at ~/.copilot-relay/copilot_token.json
info Next Copilot token refresh in 1430s
info Refreshed Copilot token
error Failed to refresh Copilot token: ...
```

### 配置重载

```text
info Config reloaded: logLevel=debug thinkEffort=xhigh upstreamTimeoutSeconds=180
```

热重载会更新 `logLevel`、`captureFailures`、`logRetentionDays`、`thinkEffort`、
`upstreamTimeoutSeconds`、`copilotBaseUrl`、`webSearchBackend`、`claudeUpstreamApi`、
`models` 和 `apiKey`。改 `host`、`port`、`upstreamProxy` 或 `youngGenerationMiB` 需要重启。
Watcher 从不重写文件：无效、空白或不完整保存会保留上一次有效设置，直到全部落盘键再次齐备。
捕获设置的变更对接下来接入的请求生效；活动请求保持接入时策略，但会使用刷新后的凭据。

## 启动失败

```sh
grep -n "Startup preflight failed\|Preflight failed\|Required Copilot model\|Invalid logLevel" ~/.copilot-relay/logs/copilot-relay.*.log
```

常见原因：

- `github_token` 缺失或过期
- Copilot 无法用缓存的 GitHub token 换出 bearer token
- 所选模型不在上游 `/models` 目录、没有兼容路由，或默认模型的推理探测失败
- `logLevel` 非法
- `thinkEffort` 被配置的模型拒绝
- 网络只能经代理访问互联网，而 `upstreamProxy` 为空

对于最后一种原因，如果设置了 `HTTPS_PROXY` 或 `HTTP_PROXY`，relay 会记录一行写明修复
方法的日志：

```sh
grep -n "upstreamProxy is empty" ~/.copilot-relay/logs/copilot-relay.*.log
```

按[配置说明](ZH-Configuration.md)设置 `upstreamProxy`。

重新登录后再试：

```sh
copilot-relay auth
copilot-relay start
```

## 配置损坏与安全停止

错误编辑不一定停止正在用上一次有效策略服务的 daemon。`status` 会以 `2` 退出并输出
安全的配置诊断，不猜测健康状态，也不改写无效值。修复文件并恢复全部键后才能热重载；
见[配置说明](ZH-Configuration.md)。

若需要先停止，`copilot-relay stop` 可不依赖配置端口提示继续尽力恢复，并识别 `start`
及长期运行的 `restart` 进程。只向身份已验证的 relay 发送信号，升级终止前再次检查，
保留未知/存活 PID 记录。进程查询失败不能证明进程已退出：发现状态未知会在有限时间内
重试，之后报告无法确认停止。`status` 对未知检查状态以 `2` 退出，不用“No existing
instance found”掩盖未知候选。不要盲目终止未验证 PID；先检查身份，或使用拥有该 relay
的服务管理器。

## 新版本似乎没有生效

某个修复在你已经安装的版本里发布了，但行为没有变化。先看看真正在服务的是哪个构建：

```sh
copilot-relay status
```

```text
copilot-relay 0.3.0
  process    running (pid 30516, up 1h 58m)
  version    0.2.6 — MISMATCH, 0.3.0 is installed
```

第一行是你刚刚运行的那个 CLI；`version` 是正在运行的守护进程自己报告的版本。
`npm i -g` 只会替换磁盘上的可执行文件，不会动已经在跑的进程，所以在重启之前两者会
不一致：

```sh
copilot-relay restart
```

它也会重启用 `start --background` 启动的中继。你自己编写的任务需要通过对应的服务管理器重启；要替换它，见
[在后台运行](ZH-Background.md)。

`version unknown` 表示守护进程比 v0.3.1 更旧，根本不报告自己的版本；重启之后这一行才
有意义。版本不一致永远不会改变退出码 —— 中继是能用的，只是它不是你装的那个构建。

## 请求返回 400 或 500

在 `info` 级别，本地失败长这样：

```text
info POST /v1/messages -> 400 123ms error="Invalid request"
```

翻译路径的上游错误可在对应 `error` 条目中包含 route/model 和有界请求/响应上下文。
不要把渲染摘录当作完整捕获。原生错误保留上游失败，不会静默切换 API；先按 request ID
关联完成元数据。

```sh
grep -n "Failed to create" ~/.copilot-relay/logs/copilot-relay.*.log
```

如果响应 body 提到请求形状，查看审查过的有界摘录或完整的本地捕获。翻译路径仅在内联
system `output_config` 的唯一键为 `effort`、取值属于五种配置档位且与当前解析后的请求
effort 完全相同时接受它，system 文本和顺序不变。不同的历史 effort、额外/未知键、
`clear_at`、未知角色或格式错误的 system 文本，都在上游操作/SSE 前返回 HTTP 400 JSON。
原生强制 bridge 搜索选择及无法识别的旧 bridge 历史也一样。不要通过静默改写控制字段
或剥离签名历史掩盖这些错误；见[内部实现](ZH-Internals.md)。

Host/Origin 拒绝为 `403`，非空推理/token 计数 POST 缺少 `application/json` 时为 `415`。
这些是本地接入错误，不是 Copilot 认证失败，也不会使非 loopback 监听器获得认证保护。
设置了 `apiKey` 时，请求不带该密钥或密钥不符为 `401` `authentication_error`，同样由
中继在调用 Copilot 之前返回；见 [Claude Code 设置不对](#claude-code-设置不对)。

上游 HTTP 400 也可能是客户端/provider 能力不匹配。2026-09-30 的隔离 Claude Code
2.1.285 原生检查中，最初两次请求因不支持 `safeguards` 被拒绝，随后客户端自行降低
请求能力，完成了两个回合的 `Read`/工具结果交换。Relay 没有剥离该字段或绕过安全控制。
这条观察不建议移除 safeguard，也不是对端口 4142 上生产监听器的验证。有限证据及边界
见[内部实现](ZH-Internals.md)。

如果它提到认证或模型访问权限，先刷新登录，然后用一个**真的会访问 Copilot** 的检查
来验证：

```sh
copilot-relay auth
copilot-relay restart      # 如果中继本来就在运行
copilot-relay status --deep
```

**不要用 `/v1/models` 来确认这件事。** 它列出的是你配置里写的模型 ID，永远不会访问
Copilot，所以一个过期的 token、或者一个你的订阅无权访问的模型，都能原样通过它。只有
`POST /v1/messages` 会真正触发 token 刷新和上游模型访问 —— 那正是 `status --deep`
发出的请求，也是一次真实 Claude Code 请求所做的事。

## Prompt 过长

Prompt 超出模型的 `max_prompt_tokens` 时，Copilot 返回 HTTP 400 和
`model_max_prompt_tokens_exceeded`。Relay 按 Anthropic API 所用的形状和措辞报告它，
Claude Code 正是据此识别 prompt 过长。JSON 请求以 HTTP 400 收到这个 body，请求摘要保留
上游措辞：

```json
{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 131008 tokens > 128000 maximum"}}
```

```text
info request_id=3b241101-e2bb-4255-8caf-4136c566a962 POST /v1/messages -> 400 123ms error="prompt token count of 131008 exceeds the limit of 128000"
```

流式请求已经拿到 HTTP 200，因此摘要显示 `-> 200`；错误作为 SSE `error` 事件到达，消息
末尾追加 ` (request_id=<id>)`。[内部实现](ZH-Internals.md)解释了为什么流在 Copilot 应答
之前就已打开。

```sh
grep -n "prompt is too long\|prompt token count of" ~/.copilot-relay/logs/copilot-relay.*.log
```

在 `/chat/completions` 和 `/responses` 上，`Failed to create ...` 条目保留 Copilot 的响应
body。流式请求还会记录带有映射后错误的 `Error during Claude stream request:`。

请求 body 超过约 5 MiB 时，Copilot 也会在任何模型读取之前拒绝它，返回 HTTP 413 和纯文本
`Request Entity Too Large`。Relay 把这种拒绝报告为同样但不带计数的错误
`prompt is too long`，因此 Claude Code 会压缩对话，而不是显示原始文本。日志 detail 保留
Copilot 的措辞：

```sh
grep -n "status=413" ~/.copilot-relay/logs/copilot-relay.*.log
```

Relay 从不缩短 prompt。压缩对话（Claude Code 中的 `/compact`）、开始新对话，或选择上限
更高的模型。缓存的 Copilot 模型目录报告上限时，`GET /v1/models` 会列出每个配置模型的
`max_input_tokens`。

## 模型不对

使用 `logLevel: info` 或 `debug` 时：

```sh
grep -n "Model request" ~/.copilot-relay/logs/copilot-relay.*.log
```

对比 `requested_model`（Claude Code 发来的）和 `upstream_model`（copilot-relay 发给
Copilot 的）。准确 ID 必须在 `models` 中；只规范大小写、首尾空白和 `[1m]`。未选中或格式错误的模型现在返回 HTTP 400，不会换用其他模型。Responses 使用 `relay_model_not_allowed`（格式错误时为 `missing_model`），Messages/count_tokens 使用 `invalid_request_error`。也要检查后台标题/Explore/Haiku/子代理请求：setup 不设置 `ANTHROPIC_SMALL_FAST_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL` 或 `CLAUDE_CODE_SUBAGENT_MODEL`。请对齐客户端 ID 或允许列表。被拒请求的 `error` 条目以 `requested_model="<名称>"` 结尾；count_tokens 的条目把它放在错误详情之前。名称带引号，去掉控制字符并截到 100 个字符；回复中不会重复它。可用 `copilot-relay logs --errors` 查找。拒绝不会调用上游，启用失败捕获时仍按普通规则保留。见[选择模型](ZH-Models.md)。

## think effort 不对

```sh
grep -n "effective_think_effort" ~/.copilot-relay/logs/copilot-relay.*.log
```

把 `effective_think_effort` 与 `requested_think_effort`，以及配置里的 `thinkEffort`
做对比。请求 effort 优先；只有请求未指定且模型未明确排除 effort 时才使用配置值。
启动 preflight 验证默认值；明确不支持 effort 的模型日志显示 `omitted`，不会测试每一种
请求覆盖值。优先级及 effort 与 thinking-token 预算的
区别见[配置说明](ZH-Configuration.md)。
`thinkEffort: none` 和格式错误的默认值现在会阻止启动，并提示有效选项；
无效的热重载会记录错误，之前的运行时设置继续生效。

## WebSearch 失败或没有结果

Claude WebSearch 由中继通过 Copilot `/responses` 加 `web_search_preview` 执行，即使
会话使用原生 Claude Messages 也一样。原生 bridge 搜索要求自动选择；强制 `any` 或显式
强制搜索在检索前拒绝。每回合最多五次搜索，更多的调用返回错误结果，拿到结果后再次请求搜索会失败。旧 chat bridge 搜索历史不会被原生
路径透明接受，应保留原路由或新建会话。签名历史重建见[内部实现](ZH-Internals.md)。

如果搜索返回错误结果：

```sh
grep -n "web_search_preview\|Failed to create responses\|Copilot web search" ~/.copilot-relay/logs/copilot-relay.*.log
```

上游 HTTP 请求失败时，工具结果仍使用 `unavailable` 错误码，但附带文本会报告实际的
上游状态码和后端模型：

```text
Copilot web search upstream service unavailable (HTTP 503; model gpt-6-astra).
```

503 表示服务暂不可用，其他 5xx 表示服务器故障，429 表示限流，401 表示认证被拒绝，
403 表示访问被拒绝。这些状态不能证明模型或工具不受支持，也不能证明令牌已经过期。
其他状态报告通用请求失败。外层 Claude 响应仍可能为 HTTP 200，包括已经打开的 SSE
流；应检查工具结果和上游 `return from upstream ... status=...` 日志，而不只看外层
状态码。HTTP 成功响应会单独分类，确认状态后才决定是否接受部分结果：

| Responses 正文 | 提示 / 行为 |
| --- | --- |
| `incomplete` | `response incomplete (max_output_tokens)` 或 `content_filter`；未知原因记为 `unknown`，未提供原因记为 `unreported`。不接受部分链接。 |
| `failed` / `cancelled` | `response failed` / `response cancelled`，即使部分文本中存在 URL 也不会作为成功结果。 |
| `queued` / `in_progress` / 未知状态 | `response not complete (...)`；不会自动重试。 |
| 搜索调用明确失败或尚未完成 | `search call did not complete`；不接受部分结果。 |
| `completed`，但没有文本或可用结构化来源 | `completed without extractable text or sources`。 |
| 有文本，但没有可用 URL 或结构化来源 | `returned text without usable source URLs`。 |
| 缺少状态且没有可用结果 | `returned no usable results (response status unreported; no extractable text or sources)`。缺少元数据不代表搜索成功执行。 |
| JSON 或正文格式错误 | `returned a malformed response`；不会附带原始正文。 |

这些情况仍返回 `web_search_tool_result_error`，`error_code` 为 `unavailable`。
2xx 失败会保留上游提供的输入/输出用量和有效响应 ID，不再全部替换成零用量及无关的
随机 ID。缺少或不合法的 token 数只在 Claude 协议要求数字的字段中使用零；诊断摘要
会显示 `unknown`，与上游明确报告的零区分开。

`info` 级别的 `Copilot web search completion` 记录有界的单行元数据：`request_id`、
`upstream_response_id`、配置的后端模型、请求/实际 effort、输出上限、响应状态、已知的
未完成原因、输出条目数量、搜索调用状态计数、输入/输出/推理 token 数、来源格式、
执行证据和结果分类。另一条 `Copilot web search tool result` 把这些 ID 与返回的
`tool_use_id` 关联。不符合格式约束的 ID 会被省略，未知状态或类型使用固定标记；
这两类日志都不会记录查询、提示词、响应文本、推理文本、请求头或任意错误对象。

有结构化引用或来源 URL 时优先使用；否则保留现有的文本 URL 回退。缺少引用或搜索
调用元数据不代表模型不支持搜索。只有明确报告完成的 `web_search_call` 才作为执行
证据；其他结果会在最终回答上下文中明确标记为未验证，来源内容始终视为不可信数据。

继承的 effort 和现有搜索输出上限（最多 1200 token）保持不变。
`incomplete_reason=max_output_tokens` 加上报告的推理/输出用量可以证明该次请求耗尽
输出预算，但不能证明历史空结果的原因。不要在原因未知时调大全局超时、改变主会话
模型或 effort，或反复重试空响应。

如果可用，会在清理后附上上游错误消息或错误码，最多 240 个字符。识别出的凭据或请求
回显以及无法识别的结构化正文会被省略；不会新增原始响应头或请求 payload 日志。
重试策略和模型选择保持不变。这是诊断处理，不是搜索执行的证明：生成文本中的链接
本身不能证明搜索已经执行。

未显式指定 `webSearchBackend` 时，WebSearch 使用所选列表中第一个兼容 Responses 的模型。要改用另一个 Copilot Responses 模型：

```yaml
webSearchBackend: gpt-5.5
```

## 响应慢

每个 Claude 请求都有一个可配置的上游超时：

```yaml
upstreamTimeoutSeconds: 180
```

### 499 与 504

这两者含义不同，很容易混淆：

| 状态码 | 含义 |
| --- | --- |
| `499` | **客户端**在 Copilot 完成之前断开了。 |
| `504` | 中继自己的上游超时触发了，报告为 `upstream_timeout`。 |

```text
info request_id=... POST /v1/messages -> 499 60004ms error="Client request cancelled before Copilot upstream completed."
```

一个大约在 60 秒出现的 `499`，说明调用方在 180 秒的上游超时能够触发之前很久就关闭了
本地 HTTP 请求 —— 所以调大 `upstreamTimeoutSeconds` 不会有任何改变。

### 对比本地与上游耗时

在 `info` 级别，本地请求耗时：

```text
info request_id=... POST /v1/messages -> 200 8291ms
```

流式请求的本地 SSE 响应会在等待上游 header 时就立刻打开，所以要用 `stream completed`
那一行看端到端耗时：

```text
info request_id=... stream completed 8291ms
```

在 `info` 级别与上游耗时对比：

```text
info request_id=... return from upstream method=POST path=/chat/completions status=200 ms=8287 attempt=1 upstream_request_id=...
```

或者看 `debug` 的紧凑摘要：

```text
debug Copilot POST /chat/completions -> 200 8287ms (attempt 1)
```

如果本地和上游耗时接近，瓶颈就是上游/模型延迟。如果本地明显更大，就去检查流式翻译或
客户端行为。

## Prompt 缓存命中率

`copilot-relay cache` 根据本地日志文件，按模型与上游路由报告 prompt 缓存命中率。报告本身、它的
`--json` 字段与统计口径见[Prompt 缓存](ZH-Prompt-Caching.md)中的“测量命中率”；选项与退出码见
[命令](ZH-Commands.md)中的 `cache`。

### 定位退化

`--hourly` 会显示命中率在哪个小时发生变化。固定前缀上限，例如 #143 中的那种，表现为
同一个缓存读取大小在大量请求中反复出现。列出某个模型最常见的读取大小：

```sh
grep -h " completion path=" ~/.copilot-relay/logs/copilot-relay.*.log \
  | grep -F "model=claude-opus-5.5 " \
  | grep -o "cache_read_input_tokens=[0-9]*" \
  | sort | uniq -c | sort -rn | head
```

## Copilot 套餐与配额

`copilot-relay usage` 显示已保存 GitHub token 所属账号的 Copilot 套餐，以及每项配额还剩
多少。它用 `~/.copilot-relay/github_token` 中的 token 请求 GitHub 的
`copilot_internal/user` 接口，因此不需要中继在运行。请求经过 `upstreamProxy`：它从
`config.yaml` 读取该值，但不写这个文件；没有 `config.yaml` 时直连。它不换取 Copilot
token，也不写入任何东西，包括日志文件。

```sh
copilot-relay usage                      # 套餐、SKU、重置日期，然后每项配额一行
copilot-relay usage --json               # 同样的字段组成一个对象，供脚本使用
```

```text
Plan         <copilot_plan>
SKU          <access_type_sku>
Quota reset  <quota_reset_date>

chat                  unlimited; overage not permitted, overage count <overage_count>
completions           unlimited; overage not permitted, overage count <overage_count>
premium_interactions  <remaining> of <entitlement> remaining (<percent_remaining>%); overage permitted, overage count <overage_count>
```

每项配额的那一行来自它在 `quota_snapshots` 中的条目：

| 文本 | 字段 |
| --- | --- |
| `unlimited` | `unlimited` 为 `true` |
| `<remaining> of <entitlement> remaining (<percent_remaining>%)` | `remaining`、`entitlement` 和 `percent_remaining` |
| `overage permitted`、`overage not permitted` | `overage_permitted` |
| `overage count <n>` | `overage_count` |
| `credits used <n>`，仅当条目中有它时 | `credits_used` |

每个数字都按 GitHub 发送的原样打印。命令不做四舍五入，也不推算任何数；百分比就是 GitHub
的 `percent_remaining`。缺少的字段，或类型不是 GitHub 所发类型的字段，打印为 `?`；此时
`credits_used` 则不显示。缺少的套餐、SKU、重置日期或配额打印为 `not reported`。`chat`、
`completions` 和 `premium_interactions` 总是排在最前；回答中的其他配额跟在它们之后。

`--json` 打印一个对象，包含 `copilot_plan`、`access_type_sku`、`quota_reset_date` 和
`quota_snapshots`。前三个键始终存在；GitHub 没有报告的值，或以其他类型发送的值，为
`null`。`quota_snapshots` 把每个配额 id 映射到它的快照。`chat`、`completions` 和
`premium_interactions` 始终存在；缺少的快照，或不是 JSON 对象的快照，为 `null`。快照对象
总是包含全部八个键：`unlimited`、`entitlement`、`remaining`、`percent_remaining`、
`overage_permitted`、`overage_count`、`token_based_billing` 和 `credits_used`。缺少的字段，
或以其他类型发送的字段，为 `null`。GitHub 回答中的其余部分，例如登录名和组织列表，从不打印。

每种失败都在 stderr 打印一行并以 `1` 退出；输出报告时以 `0` 退出。请求 header 从不打印。
GitHub 的回答和网络错误的原因，在打印任何内容之前都会检查是否含有已保存的 token。检查能找到
原样写出的 token、字母和数字之间插入了其他字符的 token，以及（仅限回答）按 `--json` 的打印
顺序分散在套餐、SKU、重置日期和配额 id 中的 token。后两种形式只在 token 至少有 16 个字母和
数字时才查找；GitHub token 远多于此。网络错误原因中原样出现的 token 打印为 `[redacted]`；
其他匹配则改为打印下表中的固定一行。以其他方式写出的 token，例如大小写不同或经过编码的，
不会被找到。

| 情况 | 消息 |
| --- | --- |
| 没有保存的 token | `No GitHub token at <path>. Run copilot-relay auth.` |
| token 文件无法读取 | `Could not read the GitHub token at <path>: <code>.` |
| `config.yaml` 无法读取或无效 | `Could not read the config at <path>; fix it, then run copilot-relay usage again.` |
| `upstreamProxy: env` 且 `HTTPS_PROXY` 或 `HTTP_PROXY` 格式错误 | `Invalid HTTPS_PROXY or HTTP_PROXY: with upstreamProxy: env, each one that is set must be an absolute http(s) proxy URL` |
| HTTP 401 或 403 | `GitHub rejected the stored token (HTTP <status>). Sign in again with copilot-relay auth.` |
| 其他 HTTP 状态 | `GitHub answered the usage request with HTTP <status>.` |
| 回答不是 JSON 对象 | `GitHub's answer to the usage request was not a JSON object.` |
| 套餐、SKU、重置日期或配额 id 显示出已保存的 token | `GitHub's answer to the usage request contains the stored token, so none of it is printed.` |
| 网络错误 | `Could not reach GitHub: <reason>` |
| 网络错误，且原因显示出中间插入了其他字符的已保存 token | `Could not reach GitHub.` |
| 30 秒内没有回答 | `GitHub did not answer within 30 seconds.` |

`config.yaml` 那一行不给出原因，因为这个文件可能含有凭据，例如 `upstreamProxy` 的密码。
规则见[配置说明](ZH-Configuration.md)。

## 登录一直等待或看起来卡住

`copilot-relay auth`，以及没有已保存 GitHub token 时的 `start`、`setup`、`models`，
会打印一个设备码，然后等你在给出的网址里输入。每次调用 GitHub（包括读取响应体）最多
30 秒。整个等待在设备码过期时结束：以 GitHub 返回的 `expires_in` 为准，没有返回时为
15 分钟，从收到设备码时开始计算，显示设备码所花的时间也算在内。在浏览器里拒绝登录或
设备码过期时，无论 GitHub 返回什么 HTTP 状态，都会立刻停止并给出说明；网络错误或 GitHub
返回 5xx 时，按轮询间隔重试。所以登录不会无限等待。

**Windows：输出停住，按 Enter 才继续。** 可能的原因（尚未在 Windows 控制台上确认）是
控制台的“快速编辑模式”（QuickEdit），而不是中转本身。在窗口里点一下（比如为了选中
设备码），会开始一次选择，并暂停所有向这个控制台写输出的程序，直到选择结束。如果是
这种情况，按 **Esc** 或 **Enter** 结束选择即可恢复输出。在 Windows 终端里，中转会在设备码上方打印这条提示：

```text
Tip: a click in this window pauses output; press Esc or Enter to resume.
```

要彻底避免，可以在控制台“属性”里关闭快速编辑模式，或改用 Windows Terminal——它的
选择不会暂停输出。

**登录结果。** `copilot-relay auth` 最后打印 `Logged in as <login>`。如果 token 已保存
但查询 GitHub 用户失败，则打印 `Logged in; GitHub user unavailable`；token 依然可用。

## Token 缓存问题

```text
~/.copilot-relay/github_token
~/.copilot-relay/copilot_token.json
```

`github_token` 是长期登录来源。`copilot_token.json` 是在到期前刷新的短期 bearer token
缓存。

```sh
grep -n "Failed to refresh Copilot token\|Using cached Copilot token\|Next Copilot token refresh" ~/.copilot-relay/logs/copilot-relay.*.log
```

缓存 bearer 可能在声明的期限之前被拒绝。无论 preflight 还是正常请求，遇到 HTTP 401
或纯文本 `forbidden` 的 HTTP 403 时，中继都会尝试一次非交互刷新。并发失败共享刷新；
明确的策略、模型或配额拒绝不会触发刷新。仅凭 403 不能断定 token 到期或账户失去权限。

```sh
grep -n "authentication rejected\|token refresh completed\|token recovery failed" ~/.copilot-relay/logs/copilot-relay.*.log
```

`token refresh completed; retrying` 只表示交换完成或复用了更新的 token，不表示推理已经
成功。应检查重试后的上游状态；持续拒绝仍会报告。交换失败不会启动设备授权。已取消
的请求和已经开始的流永远不会重放。

如果认证错误持续存在：

1. 检查 `github_token` 和 `copilot_token.json` 是否存在，不要打印内容。
2. 检查刷新、恢复失败日志及最终上游状态。
3. 明确的权限或配额错误应与凭据被拒绝分开排查。
4. 只有需要更新 GitHub 登录时才运行 `copilot-relay auth`；删除缓存或重新授权不是正常恢复路径。

恢复后用 `copilot-relay status --deep` 验证推理；本地健康检查和模型列表接口本身不能
证明上游可用。

## Claude Code 设置不对

`start` 不写客户端设置。先检查 `status` 中每个目标的选择提示；要配置 `~/.claude/settings.json`，请运行 `copilot-relay setup claude-code-cli`。
设置了 `apiKey` 时，该文件以 `ANTHROPIC_AUTH_TOKEN` 保存密钥，所以不要打印这个文件，
也不要整份分享。下面的检查只打印 `ANTHROPIC_BASE_URL` 的 origin、只显示为 `0`、`1`、
未设置或其他值的 `CLAUDE_CODE_AUTO_MODE_SERVER`、是否设置了 token，以及该地址上的中继
如何应答这个 token；打印内容中出现 token 的地方都会被替换：

```sh
node - <<'EOF'
const file = require("node:path").join(require("node:os").homedir(), ".claude", "settings.json")
let env
try {
  env = JSON.parse(require("node:fs").readFileSync(file, "utf8")).env || {}
} catch {
  console.log(`${file}: missing or not valid JSON`)
}
if (env) {
  const token = typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN : ""
  // Every printed line passes through hide, which replaces the token wherever it appears.
  const secret = token && new RegExp(token.replace(/\W/g, "\\$&"), "gi")
  const hide = (text) => secret ? text.replace(secret, "[redacted]") : text
  let url
  try {
    url = new URL(env.ANTHROPIC_BASE_URL)
  } catch {
    url = undefined
  }
  if (url && !/^https?:$/.test(url.protocol)) {
    url = undefined
  }
  // The origin only: a path, query or user name can hold anything.
  let base = env.ANTHROPIC_BASE_URL === undefined ? "(unset)" : "(not an http or https URL)"
  if (url) {
    const extra = url.username || url.password || url.search || url.hash || url.pathname !== "/"
    base = url.origin + (extra ? " (path, query or credentials hidden)" : "")
  }
  const mode = env.CLAUDE_CODE_AUTO_MODE_SERVER
  let autoMode = "(set to another value)"
  if (mode === undefined) {
    autoMode = "(unset)"
  } else if (mode === "0" || mode === "1") {
    autoMode = mode
  }
  console.log(hide(`ANTHROPIC_BASE_URL: ${base}`))
  console.log(hide(`CLAUDE_CODE_AUTO_MODE_SERVER: ${autoMode}`))
  console.log(hide(`ANTHROPIC_AUTH_TOKEN: ${token ? "set" : "missing"}`))
  if (url) {
    fetch(`${env.ANTHROPIC_BASE_URL}/v1/models`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
      .then(async (response) => {
        await response.arrayBuffer()
        console.log(hide(`The relay answers with HTTP ${response.status}.`))
      })
      .catch(() => console.log(hide(`No relay answered at ${base}.`)))
  }
}
EOF
```

在 PowerShell 中，用 here-string 传入同一段脚本：把第一行换成 `@'`，最后一行换成
`'@ | node -`。

`200` 表示中继接受这个 token：它与中继的 `apiKey` 一致，或者没有设置 `apiKey`。
`401` 表示 token 缺失，或与中继正在使用的密钥不一致；见下文。

期望的值：

- `ANTHROPIC_BASE_URL` 指向 `http://127.0.0.1:4142`
- `ANTHROPIC_AUTH_TOKEN` 是配置的 `apiKey`；若中继不要求密钥，则为本地占位值 `dummy`
- `CLAUDE_CODE_AUTO_MODE_SERVER` 为 `0`，除非你设置了其他值
- 设置了 `apiKey` 时，在 Linux 和 macOS 上只有你能读取该文件：
  `ls -lL ~/.claude/settings.json` 显示 `-rw-------`

改 `host` 或 `port` 需要重启中继，因为监听 socket 无法在热重载期间迁移。

设置了 `apiKey` 时，token 与它不一致的客户端会收到 `401`，中继会记录
`error="Missing or invalid API key: ..."`：

```sh
grep -n "Missing or invalid API key" ~/.copilot-relay/logs/copilot-relay.*.log
```

修改 `apiKey` 后，重新应用 setup 或自行更新 token，然后重启 Claude Code。客户端保留已加载的 token；重启中继不会更新它。见[配置](ZH-Configuration.md)。

## Claude Code 提示会话不符合 auto mode 的条件

Claude Code 可能在终端中，或用 `claude -p` 时在 stderr 上，打印类似这样的提示：

```text
We're changing auto mode to no longer charge for classifier requests in Claude Code. However, this session isn't eligible because your requests go through 127.0.0.1:4142, which isn't compatible with this update. Nothing breaks: auto mode keeps working, and its classifier requests are billed as before.
```

经过中继时这是预期行为：auto mode 的服务器检查到达不了 Claude Code，所以它自己发起
classifier 请求。在 Claude Code 的环境中设置 `CLAUDE_CODE_AUTO_MODE_SERVER=0`，可停止
服务器检查和这条提示。`copilot-relay setup claude-code-cli` 只在缺少该值时写入它；见[配置](ZH-Configuration.md)。

## 安全分享日志

**绝不要整份分享原始捕获。** 即使排除了认证 header，提示词、工具参数/结果、签名
thinking、响应及回显 URL 仍可能含私有数据或密钥。不要把整份捕获上传到 issue、聊天或
诊断服务，先在本地审查最小必要摘录。

普通日志会脱敏 URL 尾部（例如 `https://gateway.example[redacted]`），但不会因此净化
任意 payload 密钥。连 `error` 摘录都需审查；有界不等于可以安全公开。

提 bug 时仅提供经过审查的必要信息：

- 精确时间点及本地 request ID
- 对应的 `info` 请求/结果摘要，区分 HTTP 状态与完成状态
- 必要时附上清理过的相关 `error` 摘录
- 重放结果及结构 diff 路径，不附正文文件
- 捕获策略（`captureFailures` 和 `logLevel`）以及捕获是否完整
- 去掉私有 endpoint 及敏感值后的相关配置

捕获拒答只能证明观察到了拒答，不能证明 provider 的原因；仍未证明历史拒答由推理内容
扁平化导致。2026-09-30 的有限 native/chat 缓存试验及独立真实客户端检查记录在
[内部实现](ZH-Internals.md)，也包含为平衡顺序而进行的第二次试验被 native 冷请求拒答
中断这一结果。它们不能证明广泛缓存无退化、计费等价或当前生产可用性。把 `auto` 提升为
默认值的 2026-12-07 匹配基准测试也在同一节。记录的成功和拒答案例都重放为 `MATCH`，这验证本地复现，不是认可
答案或新的上游成功调用。这些隔离检查没有触碰端口 4142。

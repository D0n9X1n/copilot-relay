# 配置说明

[English](EN-Configuration.md)

设置保存在 `~/.copilot-relay/config.yaml`。第一次启动会创建这个文件。以后每次启动都会保留你的文字、
注释和值，只补上缺少的键。升级不会改变你已有的值。

`copilot-relay status` 显示文件中当前的每个键。

## 示例

这是全新安装的默认值：

```yaml
host: 127.0.0.1
port: 4142
apiKey:
copilotBaseUrl: https://api.githubcopilot.com
upstreamProxy:
updateCheck: true
dailyBudgetUsd:
logLevel: info
captureFailures: true
logRetentionDays: 3
thinkEffort: max
upstreamTimeoutSeconds: 180
youngGenerationMiB: 4
webSearchBackend:
claudeUpstreamApi: auto
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## 全部键

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 中继监听的地址。改成其他地址之前先设置 `apiKey`。见[要求客户端密钥](#要求客户端密钥)。 |
| `port` | `4142` | 端口，1 到 65535。 |
| `apiKey` | 空 | 每个客户端必须发送的密钥。留空则接受所有客户端。见[要求客户端密钥](#要求客户端密钥)。 |
| `copilotBaseUrl` | `https://api.githubcopilot.com` | Copilot API 地址。只有公司使用自己的地址时才需要改。见 [copilotBaseUrl 规则](#copilotbaseurl-规则)。 |
| `upstreamProxy` | 空 | 访问 Copilot、GitHub 和 npm 时使用的代理：留空、`env` 或一个 URL。见[代理](#代理)。 |
| `updateCheck` | `true` | 允许 `status` 向 npm 查询新版本，每天最多一次。`false` 关闭查询。见[命令](ZH-Commands.md)。 |
| `dailyBudgetUsd` | 空 | 一个本地日期的估算费用上限（美元），例如 `25` 或 `7.50`。超过时中继记录一条 `error` 日志，`status` 和 `usage --by day` 显示警告。它从不阻止请求。见[命令](ZH-Commands.md)。 |
| `logLevel` | `info` | `error`、`info` 或 `debug`。`debug` 还会保存每个请求和响应的正文。见[日志与问题排查](ZH-Logging-Troubleshooting.md)。 |
| `captureFailures` | `true` | 把失败或结果不明的请求的正文保存在磁盘上，**不脱敏**。`false` 关闭它，但 `debug` 仍会保存全部正文。见[日志与问题排查](ZH-Logging-Troubleshooting.md)。 |
| `logRetentionDays` | `3` | 日志和捕获保留多少个本地日历日，包含今天。最少为 1。 |
| `thinkEffort` | `max` | 请求没有指定时使用的 effort：`low`、`medium`、`high`、`xhigh` 或 `max`。见[思考强度](#思考强度)。 |
| `upstreamTimeoutSeconds` | `180` | 一个请求等待 Copilot 的最长秒数，所有调用合计。`0` 取消限制；客户端和 Copilot 自己的限制仍然有效。 |
| `youngGenerationMiB` | `4` | 给新对象用的内存，0 到 64。见[内存](#内存新生代大小)。 |
| `webSearchBackend` | 空 | 执行网页搜索的模型，必须支持 Copilot 的 `/responses`。留空则使用所选模型中第一个支持它的。 |
| `claudeUpstreamApi` | `auto` | Claude 模型在 Copilot 上的路由：`auto`、`messages` 或 `chat-completions`。见[选择 Claude 的上游协议](#选择-claude-的上游协议)。 |
| `models` | 见示例 | 客户端可以使用的模型，默认模型排第一。见[模型](ZH-Models.md)。 |

## 编辑文件

修改 `models` 请用 `copilot-relay models select`：它会对照目录检查，并在保存前显示结果。
修改其他键请打开文件：

```sh
${EDITOR:-vi} ~/.copilot-relay/config.yaml                             # macOS 或 Linux
yq -i '.models[0] = "gpt-6-astra"' ~/.copilot-relay/config.yaml        # 只改一处，使用 yq v4
```

```powershell
notepad "$env:USERPROFILE\.copilot-relay\config.yaml"
```

- 每行写一个 `key: value`。只有 `models` 是列表，每行一个 `- id`。
- 未知的键会被忽略并保留。重复的键、错误的值或其他 YAML 语法都会报错。错误信息从不显示值，
  文件保持原样。
- 要恢复默认值，请把默认值写出来。运行中的中继不接受缺少键的文件。

### 热重载与重启

中继每秒读取一次文件。有效的修改对新请求生效，进行中的请求保留原来的设置。只有这些键需要
`copilot-relay restart`：`host`、`port`、`upstreamProxy` 和 `youngGenerationMiB`。

无效的修改不会改变任何东西。中继记录一条错误，并继续使用上一次有效的设置：

```text
Could not reload config (<config.yaml 路径>): Invalid upstreamTimeoutSeconds: expected a non-negative integer (0 disables the deadline). Keeping the previous runtime settings.
```

重载从不写客户端文件。修改 `models` 或 `apiKey` 之后，请对你使用的客户端运行 `copilot-relay setup`。

## 选择模型和 thinking effort

客户端只能使用 `models` 中的 ID。[模型](ZH-Models.md)说明顺序、匹配规则和各客户端的选择器。
`copilot-relay models` 列出 Copilot 提供的模型；在 Claude Code 会话中用 `/model` 切换模型。
要用真实请求测试一个模型，运行 `copilot-relay models --deep --model <id>`，结果的含义见
[日志与问题排查](ZH-Logging-Troubleshooting.md)。

模型可能拒绝某个客户端功能。2026-09-23，`claude-opus-5.5` 在 chat 路由上对 `tool` 或 `any` 类型的
`tool_choice` 返回 HTTP 400，自动选择则正常。中继会原样传回这类错误，不会把请求改成 `auto`。

### 思考强度

以下各项中第一个有值的决定 effort：

1. 请求中的 `output_config.effort`，Claude Code 就是这样发送的。
2. 请求中的 `reasoning_effort`，这是较旧的字段。
3. 配置中的 `thinkEffort`。

`thinking.budget_tokens` 不是 effort，也不会换算成 effort。之后由目录决定中继发送什么：

| 目录的信息 | 中继发送 |
| --- | --- |
| 模型有这个等级 | 这个等级 |
| 模型只有其他等级 | 比它低的最高等级；没有更低的就用最低等级。`grok-4.7` 没有 `max`，所以得到 `xhigh`。 |
| 模型没有 effort（`reasoning_effort` 为 `false`、为空或没有列出） | 不发送。如果请求自己指定了 effort，则返回 HTTP 400 `relay_unsupported_effort`。 |
| 完全没有模型能力的信息 | 原来的等级 |

`none` 只能写在请求里，而且模型要支持它。写在配置里是错误：

```text
Invalid thinkEffort. Valid values: low, medium, high, xhigh, max. "none" is not allowed as a configured default.
```

可以在 Claude Code 会话中途改变 effort。新等级从你的下一条消息或下一个工具结果开始生效。在 chat 和
Responses 路由上，这可能损失一次缓存命中；原生 Messages 则不一定。见
[官方 effort 指南](https://platform.claude.com/docs/en/build-with-claude/effort)。更高的 effort
通常需要更多时间和 token。

### Context 与输出预算

中继从不截短 prompt。它保留较小的输出预算，但在 `/responses` 上至少发送它要求的 16 token。prompt
是否放得下由 Copilot 决定。每次启动都会在 `Model token limits` 行记录所选模型的上限，
`GET /v1/models` 也会返回它们。2026-09-23 的目录给出：

| 模型 | 总 context | 最大 prompt | 最大输出 |
| --- | ---: | ---: | ---: |
| `claude-opus-5.5` | 1,000,000 | 1,000,000 | 128,000 |

prompt 和回复共用总量，所以写满的 prompt 不会给完整回复留下空间。ID 末尾的 `[1m]` 告诉 Claude Code
按 1M 窗口计算，不会让模型变大。窗口较小的模型请用不带后缀的 ID。

`copilot-relay setup claude-code-cli` 会替你写入预算。要只为一次会话手动设置，
请使用你自己目录中的数字：

```sh
CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000 claude --model 'claude-opus-5.5[1m]'
CLAUDE_CODE_MAX_CONTEXT_TOKENS=500000 claude --model grok-4.7
```

在 PowerShell 中先设置 `$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = "128000"`，再运行 `claude`。规则见
[Claude 的 context 说明](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id)。

`/v1/messages/count_tokens` 是本地估算，不是账单。每张图片固定算 4,096 token。

### 推荐的自动压缩窗口

使用 1M 模型时，让 Claude Code 在 **800K** token 时压缩。1,000,000 中完整回复需要 128,000，剩下
872,000 给 prompt。另外 72,000 留给工具输出和计数误差。这是留有余量的建议，不是实测的最佳值。Claude
Code 自己的默认值可能太接近 1M。

| 设置方式 | 使用 |
| --- | --- |
| 立即生效并保存 | 在会话中输入 `/autocompact 800k` |
| 只对一次启动生效 | `claude --autocompact 800k` |
| 写在 `~/.claude/settings.json` 中 | `{ "autoCompactWindow": 800000 }` |
| 通过环境变量，优先于其他方式 | `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000 claude` |
| 恢复默认 | 先删除该变量，再输入 `/autocompact auto` |

这个变量只接受纯数字，不能写 `800k`。对于较小的模型，从总窗口中减去你计划的回复长度；如果 prompt
上限更低就用它；再留一些余量。在多个模型之间切换时，取其中最小的结果。请保持自动压缩开启。见
[官方说明](https://code.claude.com/docs/en/model-config)。

## 选择 Claude 的上游协议

`claudeUpstreamApi` 只影响 ID 以 `claude-` 开头的模型：

| 值 | 路由 |
| --- | --- |
| `auto` | 目录列出 `/v1/messages` 时使用这个原生路由，否则用 `/chat/completions` 或 `/responses`。 |
| `messages` | 总是 `/v1/messages`，即使目录没有列出。 |
| `chat-completions` | 总是 `/chat/completions`。目录排除它时请求失败。 |

其他模型由目录中的 `supported_endpoints` 决定使用 `/chat/completions` 还是 `/responses`。
两者都列出，或目录没有说明时，GPT-5.4（不含 mini）、GPT-5.5、GPT-5.6 和 GPT-6 Astra 使用
`/responses`，其余使用 chat。`copilot-relay models --deep --model <id> --details` 用 `route_source`
显示原因。

对 Claude 来说，不同选择的区别是：

- **原生路由原样保留带签名的思考、缓存标记和 system 消息。** chat 路由会把它们改成其他形式。
  [Prompt 缓存](ZH-Prompt-Caching.md)比较了两者。
- **结构化输出。** 原生路由直接传递 `output_config.format`。其他路由把 JSON schema
  作为字段和结尾的一条指令发送，没有人检查回复。`gemini-4-neon` 使用 schema 时需要更大的预算：
  2026-12-07，300 token 没有得到文本，2,000 可以。
- **原生路由上的 WebSearch 需要自动工具选择。** 强制搜索会以 HTTP 400 拒绝。
- **含有搜索的对话要留在原来的路由上。** 切换之后请开始新对话。

中继从不把失败或被拒的原生请求改走其他路由。保存了其他值的安装会保留该值；要切换请设为 `auto`。

## 要求客户端密钥

默认情况下，中继不要求任何人提供密钥。使用 `host: 127.0.0.1` 时，只有你电脑上的程序能连接。
使用任何其他地址时，**每个能访问该端口的客户端都能使用你的 Copilot 账号**。请先设置 `apiKey`：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

```yaml
apiKey: <上面打印的值>
```

客户端用 `x-api-key: <key>` 或 `Authorization: Bearer <key>` 发送它。其他请求在读取正文之前就会得到
HTTP 401。只有 `GET /healthz` 和 `GET` 或 `HEAD /api/hello` 保持开放。

- 密钥至少 16 个可见 ASCII 字符，不含空格。以 `#` 开头的密钥要加引号。不加引号时 YAML
  会把它当成注释，密钥变成空值，**检查随之关闭**。
- 日志、`status` 和 `models` 把密钥显示为 `[redacted]`。捕获不包含携带密钥的 header，但写在 prompt
  里的密钥会被保存。
- 请保持 `config.yaml` 私有。新文件只有你能读取，但中继从不修改已有文件的权限。在 macOS 和 Linux
  上，如果其他人能读取密钥，中继会记录一条错误；请运行其中给出的 `chmod 600`。

### 从你的其他设备访问中继

把 `host` 设为你的设备要使用的准确地址，例如 `192.168.1.20`，然后重启。请求写的是其他主机时，中继以
HTTP 403 拒绝。`0.0.0.0` 会在所有地址上监听，但只接受本机名称，所以其他设备用不了它。没有 `apiKey`
时中继仍会在这些地址上启动，并记录一条警告。

中继使用明文 HTTP。在你不信任的网络上，其他人能读到密钥和你的 prompt。

### 仅限个人使用

中继只供运行 `copilot-relay auth` 的那个 GitHub 账号的所有者本人使用。每个请求都使用你的 Copilot
席位，计入你账号的配额与费用，无论是谁发送的。中继无法知道是谁：它只检查 `apiKey`。

这是本项目的规则，不只是安全设置。Copilot
[按用户授权](https://docs.github.com/en/billing/concepts/product-billing/github-copilot-licenses)，
GitHub 不允许共享登录，见
[它的条款](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)。
共享你的中继可能违反这些条款，并导致你的账号被停用。

- `apiKey` 只留给自己。它用来挡住其他人，不是用来共享的。
- 不要让其他人通过 `0.0.0.0`、局域网地址、端口转发或 ngrok、Tailscale Funnel 之类的隧道访问中继。
  使用其他地址只是为了你自己的设备。
- 不要把别人的客户端指向你的中继，即使它不需要订阅。GitHub Copilot app 使用自定义提供方时只要求登录
  GitHub，所以它的用户会占用你的席位。
- 每个人都应自己安装中继，并用自己的 Copilot 账号登录。

### 更换密钥

1. 修改 `config.yaml` 中的 `apiKey`。下一个请求就必须携带新密钥。
2. 对每个客户端运行 `copilot-relay setup`，或自己修改它的密钥。重启中继不会做这件事。
3. 重启正在运行的客户端。在此之前，它们会发送旧密钥并得到 HTTP 401。

## 代理

`upstreamProxy` 让访问 Copilot、GitHub 和 npm 的每次调用都经过一个 HTTP 代理，包括登录和
`copilot-relay usage`。对中继自身的调用从不使用它。修改后需要重启。

| 值 | 路由 |
| --- | --- |
| 空 | 直连。忽略 `HTTPS_PROXY` 和 `HTTP_PROXY`。 |
| `env` | 使用 `HTTPS_PROXY`，没有时用 `HTTP_PROXY`，启动时读取。`NO_PROXY` 中的主机直连。小写变量名同样有效。 |
| URL | 使用这个代理，例如 `http://proxy.example:3128`。 |

- `env` 必须小写。中继不读取系统的代理设置和 PAC 文件。
- HTTPS 经过代理时仍然加密。
- **中继在后台运行时请写 URL。** 它看不到你 shell 中的变量。
- URL 以 `http://` 或 `https://` 开头，不带路径、查询参数或 fragment。不支持 `socks5://`。
- 需要登录时两部分都要写：`http://user:password@proxy.example:3128`。特殊字符要用百分号编码，例如
  `@` 写成 `%40`，`#` 写成 `%23`。
- 使用 `env` 时同样只支持 `http://` 和 `https://` 代理。其他值，例如 `HTTPS_PROXY=socks5://…`，会让启动
  失败，错误信息只写变量名，不写值。
- 使用 `env` 时允许只有用户名而没有密码，此时不发送登录信息。
- `status` 和启动日志只显示代理的 origin。日志把 `user:password` 替换为 `[redacted]`，
  但不会替换单独的用户名或密码，也不会替换短于 8 个字符的组合。

如果调用失败、`upstreamProxy` 为空，而且设置了代理变量，中继会记录一条提示，建议使用
`upstreamProxy: env`。

## copilotBaseUrl 规则

值必须是完整的 `http://` 或 `https://` URL，不带用户名或密码。引号、反引号、
尖括号和空格要用百分号编码，例如空格写成 `%20`。否则中继不会启动。

路径可能含有密钥，所以日志和 `status` 只显示 origin：

```text
copilot base url: https://gateway.example (path/query/fragment hidden)
```

## 内存：新生代大小

`youngGenerationMiB` 限制 V8 为新对象保留的内存，单位是 MiB，对它的两个半区分别生效。Node
自己最多会用到 64。设为 `4` 时，十二个 4 MB 请求的峰值约为 275 MB，而不是 317 MB；稳定后为 230 MB，
而不是 317 MB。代价是每个请求多几毫秒。空闲的中继都约为 70 MB。

`start` 和 `restart` 应用它的方式是把进程重新启动一次，pid 不变，并在 `NODE_OPTIONS` 中加上
`--max-semi-space-size`。日志会写明正在使用的设置：

| 日志行 | 何时出现 |
| --- | --- |
| `Young generation: 4 MiB semi-space limit` | 上限已生效。 |
| `… no semi-space limit (youngGenerationMiB: 0)` | 你设置了 `0`，大小由 Node 决定。 |
| `… limit set by NODE_OPTIONS or the command line` | 你已经给 Node 设置了上限，以你的为准。 |
| `… Node default (relaunch …)` | Windows，或 Node 低于 26.1。请自己设置 `NODE_OPTIONS=--max-semi-space-size=4`。 |
| `… Node default; next start applies the limit` | 这次启动转换了旧配置文件。 |

如果速度对你比内存更重要，请用更大的值或 `0`。

## 客户端设置文件

`start` 从不写客户端的文件。`copilot-relay setup` 和 `models select` 中的 **Save and apply**
会在你确认后写入。[命令](ZH-Commands.md)列出每个客户端的文件；[Codex](ZH-Codex.md)和
[Copilot app 与 CLI](ZH-Copilot-App.md) 有各自的页面。

### Claude Code 设置

`copilot-relay setup claude-code-cli` 把模型选择器（见[模型](ZH-Models.md)）和这些变量写入
`~/.claude/settings.json`：

| 变量 | 值 |
| --- | --- |
| `ANTHROPIC_BASE_URL` | 中继的地址 |
| `ANTHROPIC_AUTH_TOKEN` | 你的 `apiKey`，没有时为 `dummy`。从不写入 GitHub 或 Copilot token。 |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS` | 所选模型中**最小的**上限，因为 Claude Code 对所有模型只有一个预算 |
| `CLAUDE_CODE_AUTO_MODE_SERVER` | `0`，仅在你没有设置它时写入 |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | 标题等后台工作使用的模型：所选模型中输出价格最低的，相同时比较输入价格；都没有价格时用第一个 |

- 你自己设置的后台模型会保留。setup 之后只修改它自己写入的值，该值记录在
  `COPILOT_RELAY_MANAGED_BACKGROUND_MODEL` 中。
- 你自己设置的预算会保留，setup 会提示。目录缺少某个上限时，setup 不写预算。
  中继仍会应用每个模型自己的上限。
- `CLAUDE_CODE_AUTO_MODE_SERVER=0` 会停止一条经过中继时无法满足的 auto mode 提示，见
  [日志与问题排查](ZH-Logging-Troubleshooting.md)。如果 Claude Code 以后不再经过中继连接，请删除它。
- 在 macOS 和 Linux 上，这个文件会变成只有你能读取。不是有效 JSON 的文件，
  或使用其他提供方或密钥的文件，会保持原样。

## 备份与恢复

中继在修改已有的客户端文件或转换旧的 `config.yaml` 之前，会把最初的原件保存在
`~/.copilot-relay/backups/` 下，并告诉你位置。每个文件只保留一份，内容是第一次修改之前的。
备份可能含有密钥，请保持私有。

要恢复一个文件：

1. 关闭客户端。恢复 `config.yaml` 时先停止中继。
2. 如果想保留后来的修改，把当前文件另存一份。恢复会删除这些修改。
3. 把备份复制回原来的位置，再打开客户端或启动中继。

如果 setup 说无法备份某个文件，则没有写入任何客户端文件。等其他 setup 结束后再试。如果提示仍然存在，
而且没有 setup 在运行，可以删除 `backups/` 中**完全为空**的文件夹。绝不要删除 `backups/` 本身、
其中的文件或非空的文件夹。备份需要支持硬链接的本地磁盘。

### 从双模型配置升级

旧文件用 `gptModel` 和 `opusModel`，而不是 `models`。运行 `start` 或 `restart`，或在 `setup` 或
`models select` 中保存。中继会备份文件，写出一个 `models` 列表，GPT 模型排第一，并删除 `claudeSetup`
和 `codexSetup`。文件的其余部分保留，也不改动任何客户端。

- `status` 等只读命令能理解旧文件，并保持它不变。
- 混用新旧模型键的文件是错误的。请只保留一种格式。
- 要退回，请恢复备份并安装旧版中继。

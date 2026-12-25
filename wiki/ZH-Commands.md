# 命令

[English](EN-Commands.md)

`copilot-relay` 是一个带多个命令的可执行文件。本页列出每个命令做什么、有哪些选项、读写和联系
什么，以及如何退出。设置保存在 `~/.copilot-relay/config.yaml`，见[配置说明](ZH-Configuration.md)。

`--help` 或 `-h` 打印 CLI 或某个命令的用法，并以 `0` 退出：

```sh
copilot-relay --help
copilot-relay models --help
```

没有 `--version` 选项：`copilot-relay --version` 打印 `No version specified` 并以 `1` 退出。
`copilot-relay status` 会打印运行它的 CLI 的版本；有中继在运行时，还会打印该中继报告的版本，
中继不报告版本时显示 `unknown`。

### 颜色和样式

在终端上，每个命令都用同一种方式给输出加样式。标题、分节标签和列名用粗体，让人先看到它们。
状态、结论或结果用绿色、黄色或红色，同时总带有标记和文字，所以没有任何信息只靠颜色表达。辅助某个值的
细节，例如括号里的 pid 或未设置项的说明，显示为灰色。`models` 中的 COST 从最便宜的绿色渐变到最贵的
红色，见 [`models`](#models)。

默认情况下，管道输出和 `TERM=dumb` 会关闭样式，包括粗体。设置 `FORCE_COLOR=1`、`2` 或 `3`
可分别请求 16 色、256 色或 1600 万色，即使输出到管道也生效；`NO_COLOR`（任意值）优先。
无论是否启用颜色，数据行的文字都相同。启用颜色且宽度足够时，`cache --timeline` 还会输出一行颜色图例。
`--json` 从不加样式。

## 一览

| 命令 | 作用 | 联系 |
| --- | --- | --- |
| `start` | 在前台运行中继 | GitHub、Copilot |
| `stop` | 停止找到的每个中继，不限端口 | 无 |
| `restart` | 先执行 `stop`，再执行 `start` | GitHub、Copilot |
| `status` | 显示配置端口上的中继是否在运行、是否可用 | 中继；npm，每天最多一次；加 `--deep` 时经中继联系 Copilot |
| `auth` | 用设备码登录 GitHub | GitHub |
| `setup` | 应用核对后的客户端设置或给出手动步骤 | GitHub、Copilot |
| `models` | 列出、搜索、测试或选择 Copilot 模型 | GitHub、Copilot |
| `usage` | 显示 Copilot 套餐与配额；加 `--by` 时显示 token 与估算费用 | GitHub；加 `--by` 时无 |
| `cache` | 从本地日志报告 prompt 缓存命中率 | 无 |
| `logs` | 从最后十行起跟踪当天的本地日志文件 | 无 |
| `replay` | 离线重放保留的失败捕获或 debug 捕获 | 无 |
| `completion` | 打印 shell 补全脚本 | 无 |

`auth`、`stop`、`status`、普通 `models`、`cache`、`usage` 和 `completion --models` 可以读取 `config.yaml`，但不改写它。遇到支持的旧格式时，它们只在内存中按新格式解读。`logs`、`replay` 和 `completion <SHELL>` 不读此文件。

`start` 和 `restart` 可以创建文件或补齐缺失的默认值。转换有效的旧配置前会先备份；在 `models select` 或 `setup` 中确认保存时也是如此。仅打开或取消核对界面不会备份或转换，格式无效的文档也不会被改写。备份和恢复方法见[配置说明](ZH-Configuration.md)。

## `start`

```sh
copilot-relay start
copilot-relay start --background
```

| 选项 | 说明 |
| --- | --- |
| `--background` | 每次登录时运行、崩溃后重新启动，而不是在当前终端运行。copilot-relay stop 可撤销。 |

使用 `--background` 时，它把中继交给系统，等到中继响应后返回。中继已响应或已在后台运行时以 `0`
退出；无法启动时以 `1` 退出，且不会留下任务。见[在后台运行](ZH-Background.md)。

不使用该选项时，它在前台运行中继的 HTTP 服务，直到收到 `SIGINT` 或 `SIGTERM`。它依次：

1. 加载 `config.yaml`。文件无法加载时，在登录之前就停在这一步。
2. 读取保存在 `~/.copilot-relay/github_token` 的 GitHub token。没有保存的 token 时，发起设备码
   登录：在日志中给出一个 URL 和一个代码，等到代码输入完成，再保存新 token。
3. 获取 Copilot token。保存在 `~/.copilot-relay/copilot_token.json` 的 token 剩余时间超过
   60 秒时复用它，否则用 GitHub token 换取一个新的。GitHub 拒绝签发 Copilot token 时，再执行
   一次设备码登录，并重试换取一次。
4. 根据目录校验每个所选 ID，只向第一项（默认模型）发送探测。失败会在绑定端口前停止启动。
5. 在 `host` 和 `port` 上监听，把 pid 写入 `~/.copilot-relay/copilot-relay.pid`，并记录
   `copilot-relay listening on <url>`。

`start` 不创建也不更新客户端设置。如需配置，请另行运行 `copilot-relay setup`。

运行期间，它会应用 `config.yaml` 的变更，但[配置说明](ZH-Configuration.md)中“热重载与重启”
一节列为需要重启的键除外。设置了 `upstreamProxy` 时，它对 GitHub 和 Copilot 的请求都经过该
代理。它把日志写到 `~/.copilot-relay/logs/`，并对日志及两个捕获目录应用 `logRetentionDays`。
默认的 `captureFailures: true` 将已接入的 `/v1/*` POST 临时记录在
`~/.copilot-relay/failures/<local-date>/<request-id>/`，结束后删除无异常且完整的请求，
保留失败/无法确定的结果。`false` 禁用此模式，但不会禁用 debug 在 `captures/` 下记录
全部请求的模式。捕获策略变更对新请求生效。正文不脱敏，删除不是安全擦除，且没有总磁盘配额；
见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

收到 `SIGINT` 或 `SIGTERM` 时，它停止接受连接，立即关闭空闲连接，两秒后关闭其余连接，然后删除
pid 文件，并在退出前等待捕获/日志写入完成。

启动失败时以 `1` 退出，例如端口已被占用。收到信号后以 `0` 退出；关闭服务失败时以 `1` 退出。

## `stop`

```sh
copilot-relay stop
```

停止本机上的每个 copilot-relay 服务，不限端口。它没有选项。

它从 pid 文件、在配置端口上监听的进程以及进程列表中收集候选进程，只向已确认是 copilot-relay 服务
的进程发送信号：先发 `SIGTERM`，五秒后进程仍在运行就发 `SIGKILL`。之后记录一行结果，例如
`Stopped copilot-relay (pid 65686)`，停止了多个时为 `Stopped copilot-relay (pids 101, 202)`。
一个都没有找到时，记录 `No existing copilot-relay instance found`。除非 pid 文件指向的进程仍在运行，否则它会删除该文件。

它不需要有效的 `config.yaml`。文件无法加载时，它记录这一点，仍然停止能确认的中继，只是没有配置
端口作为线索。文件能加载时，它还会对日志应用 `logRetentionDays`。

停止了找到的每个中继，或一个都没有找到时，以 `0` 退出；无法检查进程，或无法停止找到的中继时，
以 `1` 退出。

它先删除 `start --background` 创建的任务，使系统不再启动中继，并说明如何重新启用。你自己编写的任务
不会被删除，可能会再次启动中继。
为什么 `stop` 搜索所有端口，而 `status` 只检查配置端口，见[内部实现](ZH-Internals.md)中的
“生命周期：status 和 stop 问的是不同的问题”。

## `restart`

```sh
copilot-relay restart
```

像 `stop` 一样停止找到的每个中继，再像 `start` 一样在同一个进程里启动一个：新中继在运行
`restart` 的终端前台运行。它没有选项。

与 `stop` 不同，它需要有效的 `config.yaml`：文件无法加载时，它在停止任何东西之前就以 `1` 退出。
无法停止正在运行的中继时，也以 `1` 退出。此后它的退出方式与 `start` 相同。

中继在后台运行时，`restart` 会让它重新在后台启动，而不是在终端里启动，并在它响应后以 `0` 退出。

升级后运行它，让中继提供你安装的版本。

## `status`

```sh
copilot-relay status
copilot-relay status --deep --json
```

| 选项 | 说明 |
| --- | --- |
| `--deep` | 另外通过 Copilot 发送一个真实请求。证明中继端到端可用；会消耗少量 token。 |
| `--json` | 输出机器可读的 JSON。 |

显示配置端口上的中继是否在运行、是否可用。pid 文件的端口与配置端口一致时，它从 pid 文件找到这个
中继，否则从在该端口上监听的进程找到它；它从不报告其他端口上的中继。对正在运行的中继，它请求
`/healthz`，通过后再请求 `/v1/models`；加 `--deep` 时还会发送一个简短的 `POST /v1/messages`，
经中继到达 Copilot。`/healthz` 和 `/v1/models` 从不联系 Copilot。

标题显示运行 `status` 的 CLI 的版本，中继在运行时还显示它的地址。其下每一行回答一个问题，并以不依赖
颜色的标记开头：`✓` 是，`✗` 失败，`!` 需要注意，`–` 未检查或未运行（终端无法显示时为 `ok`、`x`、
`!` 和 `-`）。正在运行的中继报告的版本与已安装版本一致时，不显示 `version` 一行，因为标题已经显示了
这个版本；中继不报告版本时，这一行显示 `unknown`；版本不一致时，显示不一致，并给出重启它的命令。日志
和配置路径列在 `Files` 下，位于主目录下时从 `~` 开始显示；解析后的每个配置键列在 `Config` 下，最后
说明哪些键要重启后才生效。

```text
copilot-relay 0.8.0 · http://127.0.0.1:4142

  ✓ process   running (pid 65686, up 2d 21h)
  ✓ health    ok (3ms)
  – upstream  not checked (use --deep)
  ! recent    58 requests, 7 failed (network)
  ✓ models    gpt-6.2-astra[1m], claude-opus-5.5[1m]

Files
    log       ~/.copilot-relay/logs/copilot-relay.2026-11-20.log
    config    ~/.copilot-relay/config.yaml

Config
    host                    127.0.0.1
    port                    4142
    …
    host, port, upstreamProxy and youngGenerationMiB take effect
    on restart; the rest hot-reload.
```

`recent` 一行统计最近一小时发往 `/v1/messages` 和 `/v1/responses` 的请求。数据来自本地日志，因此不需要另外发送请求。返回 HTTP 200 之后中断的流计为失败；客户端自己结束的请求不计为失败。没有报错就停止的 Codex 流也不计入，因为日志不把它记录为失败。这一行写明最常见的原因：

| 原因 | `--json` 键 | 含义 |
| --- | --- | --- |
| `network` | `network` | 无法连接 Copilot，或连接中断。 |
| `upstream 5xx` | `upstream5xx` | Copilot 返回服务器错误。 |
| `rate limit` | `rateLimit` | Copilot 返回 `429`。 |
| `refused locally` | `refused` | 中继拒绝了请求，例如请求的模型未选中。 |
| `other` | `other` | 其他情况，例如请求被 Copilot 拒绝，或超时。 |

没有失败时标记为 `✓`，有失败时为 `!`，没有请求时为 `–`。日志不存在或无法读取时也是 `–`；`logLevel: error` 不记录成功的请求，因此同样是 `–`。`status --json` 在 `recent` 下给出这些数字：`requests`、`failed`，以及 `causes` 下的每种原因。无法得知这一小时的情况时 `recent` 为 `null`；没有中继在运行时没有这个键。失败的请求从不改变退出码。

npm 上有更新的版本时，会显示 `update` 一行，写明版本和安装命令：

```text
  ! update    1.1.0 is available: npm install -g copilot-relay@latest
```

`status` 经 `upstreamProxy` 向 `registry.npmjs.org` 查询最新的 `copilot-relay`，每天最多一次。这是一个普通的 `GET`，不含版本、账号或机器数据。整个检查最多用两秒；失败时不显示任何内容，同样要等一天才再查询。结果保存在 `~/.copilot-relay/update-check.json`；该目录还不存在时不查询。只有已安装的版本是预发布版本时，才会提示预发布版本。只有这一行会显示时，`status --json` 才有 `update` 及其中的 `version`。这项检查从不改变退出码，也不会自动更新任何东西。中继进程从不联系 npm。在 `config.yaml` 中设置 `updateCheck: false` 可关闭这项检查。

每次运行 `status` 都会检查你在 setup 中选过的客户端的设置文件，其他客户端单独列出。“自 setup 后已更改”表示文件与**该客户端**上次经核验的设置有所不同，哪怕只改了一个空格。例如，只为 Codex app 运行 setup，也可能刷新它与 Codex CLI 共用的模型目录，因此 CLI 会显示文件已更改。这不代表有人手动编辑了文件，也不代表客户端已损坏。对于需要导入或手动操作的桌面应用，已准备好文件或操作说明不代表应用已经采用设置；请重新打开应用，检查模型列表。

`status --json` 保留原有 `setup` 提示：`current`（相同）、`stale`（不同）、`unknown`（无可用记录）比较的是记录中的模型列表与当前选择。新增的 `clientSetup` 字段报告选过哪些客户端以及本次检查的依据。旧版 setup 记录不能证明你选过某个客户端。这两项提示均不改变下列退出码。

| 退出码 | 含义 |
| --- | --- |
| `0` | 有中继在运行，并通过了 `/healthz`，以及给出时的 `--deep`。版本不一致仍以 `0` 退出。 |
| `1` | 配置端口上没有中继在运行。 |
| `2` | `/healthz` 或 `--deep` 失败、`config.yaml` 无法加载，或无法确认进程状态。 |

脚本可以依赖这些退出码；见[内部实现](ZH-Internals.md)中的“退出码是一份契约”，以及
[架构](ZH-Architecture.md)中的“廉价接口能证明什么，不能证明什么”。

## `auth`

```sh
copilot-relay auth
```

用设备码登录 GitHub，即使已经保存了 GitHub token 也是如此。它没有选项。它在日志中给出一个 URL 和
一个代码，等到代码输入完成，再把新 token 写入 `~/.copilot-relay/github_token`。随后获取 Copilot
token：保存在 `~/.copilot-relay/copilot_token.json` 的 token 剩余时间超过 60 秒时复用它，否则用
新的 GitHub token 换取一个新的。GitHub 返回账号时，它记录登录的 GitHub 账号。它不启动中继。

它的请求经过 `upstreamProxy`，所以只能通过代理访问 GitHub 时，先在 `config.yaml` 中设置
`upstreamProxy`。加载 `config.yaml`、登录或获取 Copilot token 失败时以 `1` 退出，否则以 `0` 退出。
查询账号名称只是尽力而为：失败时命令记录这一点，仍以 `0` 退出。

没有保存 GitHub token 时，`start` 和 `models` 会执行同样的设备码登录，所以 `auth` 用于提前登录，
或替换已保存的 token。`usage` 从不登录。两个 token 文件见
[日志与问题排查](ZH-Logging-Troubleshooting.md)中的“Token 缓存问题”。

## `setup`

```sh
copilot-relay setup                     # 交互选择目标并核对
copilot-relay setup claude-code-cli codex-app
copilot-relay setup codex-cli --force   # Codex 尚未运行过也配置
```

`[TARGETS]` 可取 `claude-code-cli`、`claude-code-app`、`codex-cli`、`codex-app`、`copilot-cli`、`copilot-app`。显式指定目标仅授权配置这些客户端。既未指定目标也未给出 `--yes` 时，需在终端核对并确认；无人值守调用会拒绝应用。`--yes` 不提示、不发起设备登录，直接应用已保存的选择。列出目标可限制范围；`setup --yes` 授权应用到所有目标。`--force` 允许为尚未运行过的兼容客户端配置，不会安装客户端，也不授权其他目标。setup 不启动监听。

| 目标 | 涉及的设置 |
| --- | --- |
| Claude Code CLI | `$CLAUDE_CONFIG_DIR/settings.json`（默认 `~/.claude/settings.json`）：中继连接与 `modelPicker`，可用 ID 使用目录标签。 |
| Claude Desktop | `manual: Ready to import` 表示私有网关导入文件已准备好，不代表桌面版已加载。请按[桌面版操作步骤](ZH-Models.md)导入；setup 不修改应用的私有配置。 |
| Codex CLI/app | 共用 `$CODEX_HOME/config.toml`（默认 `~/.codex`）及 `~/.copilot-relay/codex-models.json`，为两个目标只写一次。还会运行 `codex debug models --bundled` 读取 Codex 自带的模型列表。见 [Codex](ZH-Codex.md)。 |
| Copilot CLI/app | CLI 提供方设置不等于 app 设置。已配置的 BYOK app 提供方通过 `GET /v1/models` 发现所选列表；如未配置，在应用内添加。见 [Copilot app 与 CLI](ZH-Copilot-App.md)。 |

逐个核对结果：`applied` 表示已写入设置；`unchanged` 表示原本就匹配；`manual` 表示需要按指引到客户端操作；`overridden` 表示有更高优先级的设置；`skipped` 表示未应用（检查是否检测到客户端配置目录，以及是否有兼容端点）；`failed` 表示无法安全完成。选择 **Save and apply** 后，请按结果中的下一步操作，查看该客户端对应的 Wiki 链接。用 `--details` 查看文件路径、具体覆盖项、未纳入的模型 ID 或部分写入信息，检查文件后再重试。两个 Codex 目标的路径和结果一致时合并显示。见[客户端操作说明](ZH-Models.md)。不会替换无关提供方。核对设置文件不等于测试正在运行的选择器。

setup 在输入、配置、认证或目录错误时退出 `1`，有目标或记录写入失败时退出 `2`，否则退出 `0`。零退出码不代表 `manual` 或 `skipped` 的目标已生效。

## `models`

```sh
copilot-relay models                                   # 列出聊天模型
copilot-relay models --all                             # 列出全部模型
copilot-relay models opus                              # 按 ID 或显示名称搜索
copilot-relay models select [ids...]                   # 核对有序模型列表
copilot-relay models --deep --model claude-opus-5.5    # 测试一个模型
```

| 参数或选项 | 说明 |
| --- | --- |
| `[SEARCH]` | 按 ID 或显示名称查找模型，不会改变选择。 |
| `--deep` | 通过隔离的中继管线发送真实推理探测；消耗 Copilot 用量。 |
| `--details` | 显示每次探测的安全请求、路由与重放证据（需要 --deep）。 |
| `--model` | 只测试这个确切的上游 ID（需要 --deep）。 |
| `--effort` | 探测 effort 覆盖值；否则使用公布的最低 effort，或未经验证的 low。 |
| `--max-tokens` | 每次探测的输出预算（默认 4096；受目录限制约束）。 |
| `--timeout` | 每次探测的超时秒数，须为正数（默认 30；受配置的超时约束）。 |
| `--total-timeout` | 所有探测的总超时秒数，须为正数（默认 300）。 |
| `--all` | 列出每个公布的模型，包括不是聊天模型的那些。 |

以表格列出 Copilot 模型目录公布的聊天模型：确切 ID、显示名称、费用和上下文窗口。COST 是目录报告的费用，
单位为每百万输入/输出 token 的美元（`$8/$40`）；目录只报告倍率时显示每次调用的高级请求数（`1×`），否则为
`–`。价格按输出价格在所显示的有价行上以对数刻度着色：最便宜的付费价格为绿色，最贵的为红色，中间的为
琥珀色和橙色，免费的（`$0/$0`）为绿色；倍率，或没有可比价格的列表，不着色。橙色需要 256 色终端；
16 色终端上分为绿、黄、红三段。选中的 ID 用绿色，纯文本也用 SELECTED 列标明顺序。窗口不小于 1M 时标 `[1m]`。SELECTED 标出顺序与默认项。`--all` 也列出非聊天条目，用 NOTE 中的 `!` 标注原因。较长的说明放在该行下方，ID 和原因均不截断。
终端不支持 Unicode 时标记为 ASCII：`<` 代替 `◀`，`x` 代替 `×`，`-` 代替 `–`。
列表不验证模型能否工作。
令牌缓存提示输出到 stderr，因此 stdout 只有结果。

```text
Copilot chat models · 4 of 6

  MODEL              NAME                 COST    CONTEXT  SELECTED
  claude-opus-5.5    Claude Opus 5.5    $4/$20    1M [1m]  ◀ 2 selected
  claude-sonnet-5.5  Claude Sonnet 5.5  $2/$10    1M [1m]
  gpt-6.2-astra      GPT-6.2 Astra      $8/$40  1.1M [1m]  ◀ 1 default
  grok-4.7           Grok 4.7            $2/$6       500K

2 models that are not chat models are hidden: copilot-relay models --all
```

只有每个显示名称都能在 80 列内完整显示时才有 NAME 列；否则表格省略这一列，因为截断后的名称（如 `Claude Op…`）
会丢掉区分两个模型的部分，而 MODEL 已经标明每个模型。ID 从不截断，便于复制。不加引号的
多个词组成一个搜索；搜索显示匹配的模型或最接近的 ID，不会写入选择。用 `models select [ids...]` 核对顺序，然后选择只保存或应用到选定客户端，见[选择模型](ZH-Models.md)。`--deep` 检查
`--model` 给出的 ID，或目录中的每个条目。它只向能够探测、且在总超时之前轮到的条目发送真实请求；
其他条目只得到一个状态，不发送请求。这些请求经过在命令自身进程内构建的中继管线，而不是正在运行的
中继，并会消耗 Copilot 用量。`--details`、`--model`、`--effort`、`--max-tokens`、`--timeout` 和
`--total-timeout` 需要 `--deep`；`--all` 不需要。搜索不能与 `--deep` 同时使用：先找到 ID，再用
`--deep --model <id>` 测试。它像 `start` 一样加载 `config.yaml` 并登录；加 `--deep` 时，设备码提示
输出到 stderr。

`models --deep` 使用相同的捕获策略：默认的 `captureFailures: true` 即使在 `info` 下
也可保留失败/无法确定结果的探测，无须启用 debug。`--details` 仅为完整且保留的捕获
提供离线重放命令；`capture=off` 也可能表示无异常请求已删除，而不只是捕获关闭。
命令在探测前按配置的 `logRetentionDays` 初始化捕获清理，退出前等待捕获写入完成。
这些捕获不会增加上游调用或重试。

| 退出码 | 含义 |
| --- | --- |
| `0` | 打印了列表、搜索有匹配，或 `--deep` 检查的每个条目都通过。 |
| `1` | 搜索没有匹配（有接近的 ID 时会打印它们）、某个选项无法使用、`--model` 的 ID 不在目录中，或加载配置、登录、加载目录、执行检查失败。 |
| `2` | `--deep` 检查的某个条目没有通过（包括无法探测的条目），或没有任何条目可检查。 |
| `130` | `SIGINT` 或 `SIGTERM` 中断了 `--deep`。 |

如何选择模型，以及如何阅读 `--deep` 的输出，见[配置说明](ZH-Configuration.md)中的
“选择模型和 thinking effort”。

### `models select [ids...]`

`[IDS]` 是准确的目录 ID，默认项在首位。没有终端时至少提供一个：`copilot-relay models select gpt-6.2-astra claude-opus-5.5` 替换中继的选择，**不写客户端**。加 `--apply` 会同时应用到支持的客户端，配合 `--details` 可查看应用后的诊断。若只要部分目标，先只保存，再用 `setup` 明确指定目标。选择需要可用的目录；无人值守时还需缓存凭据。ID 不可用或重复时，在写设置前报错。

在终端用上下键移动、空格切换选中状态、`/` 筛选；筛选不会丢弃已选项。`>` 表示键盘焦点，并不等于选中。`[x]` 表示已选（开启样式时为绿色），`[ ]` 表示未选。已勾选行用 `#1`、`#2`、`#3` 等显示选择顺序；筛选时保留这些全局编号。`[default]` 标记已确认的首项。移除默认项后，其余行继续编号，但在选定新默认项前不显示该标记。未勾选行没有编号。将光标移到另一个已勾选的模型并按 `d`，即可将其设为默认，两项均保持勾选。按 Enter 核对顺序、增减项及各客户端的计划；详情超出一屏时，用 `PgUp` 和 `PgDn` 翻页查看。如果移除了原默认项且还有多项可选，先选新默认模型。随后选择 **Save only**（只保存）、**Save and apply**（保存并应用）、**Back**（返回）或 **Choose clients**（选择客户端）。保存前按 Ctrl+C 可取消。setup 使用相同的核对流程。输入、认证、目录或保存冲突错误退出 `1`；保存后有客户端应用或记录写入失败，退出 `2`。重试前请逐个检查结果。

## `usage`

```sh
copilot-relay usage
copilot-relay usage --json
copilot-relay usage --by model
copilot-relay usage --by day --since 2026-12-01
```

| 选项 | 说明 |
| --- | --- |
| `--by` | 根据本地记录，按模型（`model`）、按天（`day`）或按会话（`session`）显示 token 与估算费用。不联系任何服务。 |
| `--since` | 与 `--by` 一起使用，指定窗口起点：时长（如 6h 或 2d），或 ISO 日期或时间。不给出时为最近 30 天；按会话时为全部保留的日志。 |
| `--json` | 把套餐与配额打印成一个 JSON 对象，或把 `--by` 的各行打印成 JSON 数组。 |

不加 `--by` 时，显示已保存 GitHub token 所属账号的 Copilot 套餐，以及每项配额还剩多少。它把
`~/.copilot-relay/github_token` 中的 token 发给 GitHub；`config.yaml` 设置了 `upstreamProxy` 时
经过该代理，因此不需要中继在运行。它从不登录，不换取 Copilot token，也不写入任何东西，包括日志。
成功时打印报告并以 `0` 退出；否则在 stderr 打印一行原因（例如没有保存的 token）并以 `1` 退出。
字段与消息见[日志与问题排查](ZH-Logging-Troubleshooting.md)中的“Copilot 套餐与配额”。

```text
Copilot plan · enterprise · resets 2026-12-01
SKU copilot_enterprise_seat

  QUOTA                 LEFT                  OVERAGE
  chat                  unlimited             not permitted
  completions           unlimited             not permitted
  premium_interactions  919,253 of 1,000,000  permitted
                        91.92531% left
```

有上限的配额显示其额度中剩余的部分。详细信息各占一行，列在它下面：GitHub 给出的剩余百分比，以及 GitHub 报告时的超额用量和已用额度点数。剩余不足 20% 的配额标记为 `!`，不足 5% 标记为 `✗`（终端无法显示 `✗` 时为 `x`）；颜色只是额外强调。
数字带千位分隔符，并保留 GitHub 发来的每一位小数；`--json` 按 GitHub 发来的原样打印。

### Token 与估算费用

```text
Usage by model · estimated cost · last 30 days

  MODEL            REQUESTS  INPUT  CACHED  WRITES  OUTPUT     COST
  claude-opus-5.5     1,204   2.1M  148.3M    6.4M    1.9M  $137.72
  gpt-6.2-astra         310   4.8M   21.5M       0  402.1K   $63.08
```

`--by model` 和 `--by day` 读取 `~/.copilot-relay/usage.json` 中的每日合计，它比日志保留得更久。
`--by session` 读取保留的日志。三者都不需要中继在运行，不联系任何服务，也不写文件。

- `COST` 是按每次调用结束时的目录价格得出的估算，不是账单。没有缓存价格时，缓存 token 按输入价格计算。
  `–` 表示没有已知价格；免费模型显示 `$0`。
- `REQUESTS` 统计以 HTTP 200 答复并报告 token 数量的 Copilot 调用。一个 WebSearch 请求可能产生多次调用。
  启动检查和 `models --deep` 不计入。
- 无论路由怎样报告，`INPUT`、`CACHED` 和 `WRITES` 都不重叠。
- `--by model` 和 `--by day` 按完整的本地日期统计。`--by session` 从确切时间开始，所以要与某天对比时请给出日期。
- 会话是客户端自己的会话 ID 的简短单向哈希；`unknown` 表示客户端没有发送。表格显示费用最高的十个，
  `--json` 列出全部。
- `--by day` 用 `!` 标记超过 `dailyBudgetUsd` 的日期。
- 中继每 5 秒以及停止时保存新的调用；崩溃可能丢失最后几秒。合计从更新后的中继重启时开始。

`--json` 每行打印一个对象，未知费用的 `estimatedCostUsd` 为 `null`，`unpricedRequests` 是没有计入费用的
调用数。空报告以 `0` 退出；选项无效或合计文件无法读取时以 `1` 退出。


## `cache`

```sh
copilot-relay cache
copilot-relay cache --hourly --since 2d
copilot-relay cache --timeline
```

| 选项 | 说明 |
| --- | --- |
| `--hourly` | 按本地小时显示趋势。不加 --since 时覆盖最近 24 小时。 |
| `--daily` | 按本地日期显示趋势。不加 --since 时覆盖每个保留的日期。 |
| `--timeline` | 按本地时间分小时显示各模型的彩色命中率时间线；搭配 --daily 时按天显示。 |
| `--since` | 时间窗口的起点：一段时长（如 6h 或 2d），或 ISO 日期或时间。不加它时，汇总覆盖最近 24 小时。 |
| `--model` | 只统计名称包含这段文本的模型，不区分大小写。 |
| `--json` | 把各行打印成 JSON 数组。 |
| `--goal` | 命中率目标，单位为百分比，最多两位小数。低于它的命中率标记为 ✗（无 unicode 时为 x）并显示为红色。 |

根据 `~/.copilot-relay/logs/` 下中继日志文件的 `completion` 条目，按上游路由报告每个模型的输入中
有多少由 prompt 缓存提供。

默认汇总不仅保留当前窗口中实际出现、现已不在配置里的模型，也会列出没有合格 completion 记录的所选模型。`--json` 中，未观测到的所选模型为 `"route": null`、`"hitRate": null`，**不是缓存未命中**。有调用但全部缺少测量数据时，命中率也未知，但路由已知。只有部分调用上报用量时，仅用已测量的 token 计算比率；文本报告会说明数据覆盖情况。实测为零与没有测量是两回事。最后一列 `WARM` 显示同一模型、同一路由上，距上一次调用不超过 5 分钟的调用的命中率，这样冷启动的第一次调用不会掩盖稳定状态的命中率；加上它会让表格超过 80 列时，这一列不显示。

`--hourly` 和 `--daily` 只列有记录的时段，不补空桶或虚构路由；二者不可同时使用。`--timeline` 先显示每个有记录的小时（搭配 `--daily` 时为日期）的 token 加权总命中率，再用相同的 0–100% 刻度逐行显示各模型。每个模型合并其所有路由。关闭颜色后仍显示模型名、百分比及 `ok` / `below` / `-` 状态；`--timeline --json` 输出与 `--hourly --json` 或 `--daily --json` 完全一致的 JSON 数组。`--goal` 默认为 `95`，只有已知比率才可能低于目标。没有配置文件时，汇总使用全新安装的默认列表，不创建文件；配置不可读则提示并仅报告已观测数据。命令仅读取已有配置和日志，不创建配置、不连接中继或 Copilot、不修改设置。报告（包括空报告）退出 `0`，选项无效或日志不可读则退出 `1`。计算方法见 [Prompt 缓存](ZH-Prompt-Caching.md)。

## `logs`

```sh
copilot-relay logs
copilot-relay logs --errors
copilot-relay logs --request 3b241101
```

| 选项 | 说明 |
| --- | --- |
| `--errors` | 只显示 error 条目。 |
| `--request` | 按 ID 或至少前 8 个字符，打印一个请求的全部保留条目，然后退出。 |

先输出当天本地日志文件（`~/.copilot-relay/logs/copilot-relay.<local-date>.log`）的最后十行，再持续输出新追加的行。中继写入下一个本地日期的第一条日志后，它会转到那一天的文件。文件被截短或替换时，从头重新读取。各行原样输出，不打印横幅或额外格式。

使用 `--errors` 时，先输出当天文件中最后十条 `error` 条目，之后只跟踪 `error` 条目。

使用 `--request` 时，它搜索所有保留的日期，按时间顺序打印该请求的条目，并以 `0` 退出。没有匹配，或 ID 的开头匹配多个请求时，它输出一行说明并以 `1` 退出。同时使用 `--errors` 时，只打印该请求的 error 条目。ID 可以在中继的错误消息、`x-copilot-relay-request-id` 响应头或任意日志条目中找到。

它只读取日志文件，在 macOS、Linux 和 Windows 上的做法相同。它不读取 `config.yaml` 或 token，不联系中继或 Copilot，也不创建或修改任何文件。当天日志文件为空时，它会等待新日志写入。当天日志文件尚不存在，或日志文件及其目录是符号链接或非常规文件时，它向 stderr 输出提示并以 `1` 退出，不创建任何文件。

按 Ctrl+C 停止跟踪（以 `0` 退出）。在 POSIX 上收到 `SIGTERM`，或读取其输出的程序关闭管道时，它也以 `0` 退出。日志文件不安全、不可读，或输出无法写入时，以 `1` 退出。日志格式与检索命令见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

## `replay`

```sh
copilot-relay replay <request-id>
copilot-relay replay /absolute/path/to/capture-directory
```

| 参数 | 说明 |
| --- | --- |
| `<TARGET>` | 请求 ID 或捕获目录 |

离线地把保留的失败捕获或 debug 捕获送入中继当前的请求处理，并把结果与录制内容比较。
默认的 `captureFailures: true` 在 `~/.copilot-relay/failures/<local-date>/<request-id>/`
下保留失败/无法确定结果的记录；`logLevel: debug` 在
`~/.copilot-relay/captures/<local-date>/<request-id>/` 下保留全部已接入捕获。UUID 会在
两个根目录的日期目录中查找；跨根目录或日期重复的 ID 存在歧义，会被拒绝。明确给出的目录
可以不在 `~/.copilot-relay` 之内。重放不打开 socket，不使用真实凭据，不写入 token、配置
或新捕获，不读取 `config.yaml`，也不运行保留期清理。

重放支持 `/v1/messages`、`/v1/messages/count_tokens` 和 `/v1/responses` 的捕获。
其他路径的捕获只供查看：重放报告 `UNSUPPORTED`，不会重新调用上游。
部分记录不能产生 `MATCH`；对支持路径的未完成捕获，重放报告 `INCOMPLETE`。

结果用一个标记给出结论及其含义，然后是记录的请求，以及每个上游交换一行：状态、结果和 token 数。`DIFF`
在表格下按路径和固定原因列出不同的字段，从不引用请求或响应的文本。路径从不截断：太长、无法在 80 列内
与原因并排的路径单独占一行，原因缩进打印在它下方。列出每一个不同之处；比较在 100 个之后停止。

```text
Replay · POST /v1/messages

  ✓ MATCH       the relay reproduces the recording
    request     status 200 · outcome end_turn · 0 tool calls
    blocks      text

  #  UPSTREAM           STATUS  OUTCOME  IN  OUT  CACHED  WRITTEN
  1  /chat/completions     200  stop      7    3       5        –
```

`MATCH` 以 `0` 退出，`DIFF` 或 `INCOMPLETE` 以 `2` 退出，`MISSING`、`UNSUPPORTED` 或 `MALFORMED` 以 `1` 退出。
每种结论的含义，以及为什么不能整份分享捕获，见
[日志与问题排查](ZH-Logging-Troubleshooting.md)中的“Debug 捕获与离线重放”。

## `completion`

```sh
copilot-relay completion zsh
copilot-relay completion bash
copilot-relay completion fish
copilot-relay completion powershell
```

| 参数或选项 | 说明 |
| --- | --- |
| `[SHELL]` | 要补全的 shell：`zsh`、`bash`、`fish`、`powershell`。 |
| `--models` | 从 config.yaml 按顺序打印已选模型 ID，每行一个，供补全脚本使用。 |

为该 shell 打印补全脚本，按 Tab 即可补全命令、每个命令的选项，以及中继已知的值：`setup`
目标、`completion` 的 shell、`cache --since` 示例（`6h`、`24h`、`2d`、`7d`）、`replay` 的
目录，以及 `models --model` 和 `cache --model` 的已选模型 ID。脚本由与
`--help` 相同的命令定义生成，所以总是与已安装的版本一致。它只打印，不写入任何文件：请在
shell 的启动文件中加载它。

| Shell | 加载方式 |
| --- | --- |
| zsh | 在 `~/.zshrc` 中 `compinit` 之后加入 `eval "$(copilot-relay completion zsh)"`（oh-my-zsh 会在你自己的配置行之前运行 `compinit`）。 |
| bash | 在 `~/.bashrc` 中加入 `eval "$(copilot-relay completion bash)"`。支持 macOS 默认的 bash 3.2。 |
| fish | 运行一次 `copilot-relay completion fish > ~/.config/fish/completions/copilot-relay.fish`，升级后再运行一次。 |
| PowerShell | 在 `$PROFILE` 中加入 `copilot-relay completion powershell \| Out-String \| Invoke-Expression`。 |

补全模型选项时，脚本会在你按 Tab 时运行 `copilot-relay completion --models`，所以修改
`config.yaml` 中的模型后立即生效。它读取 `config.yaml` 但不创建也不修改它，不联系任何服务，
文件不存在或无法读取时什么也不打印。自由填写的值，例如 `models` 的搜索词或 `--timeout`，
不提供补全。

输出脚本时以 `0` 退出，`--models` 输出模型时也以 `0` 退出；未指定 shell 或 shell 不是这四种
之一时以 `1` 退出。

# 命令

[English](EN-Commands.md)

每个命令的说明都按同样的顺序：做什么、有哪些选项、读取、写入和联系什么，以及退出码。
没有写目录的路径都在 `~/.copilot-relay/` 中。访问 GitHub、Copilot 和 npm 都会经过
`upstreamProxy`（如已设置）。

在 `copilot-relay` 或某个命令之后加 `--help` 或 `-h`，会打印用法。没有 `--version`：
`copilot-relay status` 会显示已安装的版本和正在运行的版本。

## 一览

| 命令 | 作用 |
| --- | --- |
| `start` | 运行中继，可在当前终端或在后台 |
| `stop` | 停止本机上的每个中继 |
| `restart` | 停止每个中继，再启动一个 |
| `status` | 显示中继是否在运行、是否可用 |
| `launch` | 通过中继运行一次 Claude Code 会话 |
| `auth` | 登录 GitHub |
| `setup` | 写入 Claude Code、Codex 和 Copilot 客户端的设置 |
| `models` | 列出、搜索、测试或选择 Copilot 模型 |
| `usage` | 显示 Copilot 套餐和配额；加 `--by` 时显示 token 与估算费用 |
| `cache` | 报告 prompt 缓存命中率 |
| `logs` | 跟踪日志，或显示一个请求 |
| `replay` | 离线重放一个录制的请求 |
| `completion` | 打印 shell 补全脚本 |

`auth`、`launch`、`stop`、`status`、`models`、`cache`、`usage` 和 `completion --models` 读取 `config.yaml`，
但从不修改它。遇到支持的旧格式时，只在内存中转换。`logs`、`replay` 和补全脚本不读取它。

`start` 和 `restart` 会创建 `config.yaml`，或补上缺少的默认值。转换旧格式的文件之前，它们会先备份；
在 `models select` 或 `setup` 中确认保存时也是如此。打开或取消核对界面不会改变任何东西，
无效的文件也从不改写。各个键的含义和恢复备份的方法见[配置说明](ZH-Configuration.md)。

### 颜色

每种状态都有标记，因此不依赖颜色：`✓` 是，`✗` 失败，`!` 需要注意，`–` 未知（不支持 Unicode 时为
`ok`、`x`、`!` 和 `-`）。管道、`TERM=dumb` 和 `--json` 没有颜色。`NO_COLOR` 设为任意值都会关闭颜色。
否则，`FORCE_COLOR=1`、`2` 或 `3` 要求使用 16 色、256 色或 1600 万色，在管道中也生效。

## `start`

在当前终端运行中继，直到按下 Ctrl+C。加 `--background` 时，中继改为每次登录时运行，崩溃后重新启动；
命令在中继响应后返回。`copilot-relay stop` 可撤销。见[在后台运行](ZH-Background.md)。

`start` 依次：

1. 加载 `config.yaml`。文件无法加载时到此结束，不会开始登录。
2. 读取保存的 GitHub token。没有时，打印一个 URL 和一个代码，等你在 GitHub 输入代码，再保存 token。
3. 获取 Copilot token。保存的 token 剩余超过 60 秒时直接使用。GitHub 拒绝签发时，再登录一次。
4. 对照 Copilot 的目录检查 `models` 中的每个 ID，并向第一个（默认模型）发送一个测试请求。
5. 在 `host` 和 `port` 上监听，并记录 `copilot-relay listening on <url>`。

运行期间，它会应用 `config.yaml` 的变更，需要重启的键除外；见[配置说明](ZH-Configuration.md)。
它从不写客户端设置，见 [`setup`](#setup)。Ctrl+C 或 `SIGTERM` 立即关闭空闲连接，两秒后关闭其余。

- **读取：** `config.yaml`、`github_token`、`copilot_token.json`。
- **写入：** 上述三个文件、`copilot-relay.pid`、`logs/`，以及 `failures/` 或 `captures/`
  中的请求录制。**录制包含完整的 prompt 和回答。** 正常结束的请求通常不留下录制；较大的请求可能在运行期间写入磁盘。
  这由 `captureFailures` 和 `logLevel` 控制，见[日志与问题排查](ZH-Logging-Troubleshooting.md)。
  `logRetentionDays` 限制它们保留多久。
- **联系：** GitHub、Copilot。
- **退出码：** Ctrl+C 或 `SIGTERM` 之后为 `0`。无法启动或正常关闭时为 `1`，例如端口已被占用，
  或已有中继在运行。加 `--background` 时，中继响应或已在后台运行为 `0`；无法启动为 `1`，不留任务。

## `stop`

停止本机上的每个 copilot-relay 服务，不限端口，并说明停止了哪些。它没有选项。

它先删除 `start --background` 创建的任务，使系统不再启动中继。你自己编写的任务会保留，
可能会再次启动中继。`stop` 只向已确认是中继的进程发信号：先 `SIGTERM`，五秒后仍在运行则 `SIGKILL`。

- **读取：** `copilot-relay.pid`、进程列表，以及 `config.yaml` 中的端口。该文件无效时也能工作。
- **写入：** `logs/`。删除 `copilot-relay.pid`、后台任务，以及超过 `logRetentionDays` 的日志。
- **联系：** 无。
- **退出码：** 停止了找到的每个中继，或没有找到时为 `0`。无法检查进程、停止中继或删除任务时为 `1`。

## `restart`

先做 `stop` 做的事，再在当前终端做 `start` 做的事。它没有选项。中继在后台运行时，会重新在后台启动，
命令在它响应后返回。升级后运行它，让新版本提供服务。

- **读取、写入、联系：** 与 `stop` 和 `start` 相同。后台任务会保留。
- **退出码：** `config.yaml` 无效时，在停止任何中继之前以 `1` 退出；中继无法停止时也为 `1`。此后与
  `start` 相同。后台的中继没有启动时为 `1`，任务会每分钟重试一次。

## `status`

显示配置端口上的中继是否在运行、是否可用。它从不报告其他端口上的中继。`--deep` 还会经中继向 Copilot
发送一个简短的真实请求，消耗少量 token。`--json` 以 JSON 打印全部内容。

```text
copilot-relay 0.8.0 · http://127.0.0.1:4142

  ✓ process   running (pid 65686, up 2d 21h)
  ✓ health    ok (3ms)
  – upstream  not checked (use --deep)
  ! recent    58 requests, 7 failed (network)
  ✓ models    gpt-6.2-astra[1m], claude-opus-5.5[1m]
```

其后是日志和配置文件的路径、每个配置值和客户端检查。`health` 和 `models` 只询问中继：**只有 `--deep`
能证明 Copilot 会响应。** 正在运行的中继与已安装的版本不同，或没有报告版本时，会出现 `version` 行，
请运行 `copilot-relay restart`。中继在[后台](ZH-Background.md)运行时，会出现 `login job` 行。

- **读取：** `config.yaml`、`copilot-relay.pid`、`logs/`、后台任务、客户端的设置文件和 setup 记录。
- **写入：** `update-check.json`。
- **联系：** 中继；npm，每天最多一次；加 `--deep` 时经中继联系 Copilot。
- **退出码：** 有中继在运行，并通过了健康检查和给出的 `--deep` 时为 `0`。端口上没有中继在运行时为
  `1`。健康检查或 `--deep` 失败、`config.yaml` 无法加载，或无法确认进程时为 `2`；后两种情况下，
  `--json` 打印 `error` 和 `configPath`。脚本可以依赖这些退出码：版本不一致、最近的失败、
  更新和客户端检查都不会改变它们。

### 最近的请求

`recent` 统计日志中最近一小时的 `/v1/messages` 和 `/v1/responses` 请求，并写明最常见的失败原因：
`network`（无法连接或连接中断）、`upstream 5xx`（Copilot 出错）、`rate limit`（HTTP `429`）、
`refused locally`（被中继拒绝，例如模型未选中）或 `other`（例如超时，或被 Copilot 拒绝）。

HTTP 200 之后中断的流算失败，客户端自己结束的请求不算。没有报错就停止的 Codex 流也不计为失败，
因为日志看不出来。日志无法读取时状态为未知；`logLevel: error` 不记录成功的请求，因此也是未知。
`--json` 在 `recent` 下给出 `requests`、`failed` 和 `causes`（`network`、`upstream5xx`、
`rateLimit`、`refused`、`other`）；未知时 `recent` 为 `null`，没有中继在运行时没有这个键。

### 预算

设置 `dailyBudgetUsd` 后，`budget` 把它与今天的估算费用对比，超过时标记为 `!`。`--json` 以
`costTodayUsd` 给出估算值，无法读取时为 `null`。

### 更新检查

npm 上有更新的版本时会出现 `update` 行，并给出安装命令：`npm install -g copilot-relay@latest`。
只有你在运行预发布版本时，才会提示预发布版本。`status` 经 `upstreamProxy` 询问
`registry.npmjs.org`，每天最多一次，每次最多两秒，不发送版本、账号或机器数据。
检查失败时不显示任何内容，同样要等一天。中继自身从不联系 npm，也不会自动更新任何东西。显示这一行时，
`--json` 中有 `update.version`。`config.yaml` 中的 `updateCheck: false` 关闭检查。

### 客户端检查

对你在 `setup` 中选过的客户端，`status` 把它们的文件与该客户端上次 setup 写入的内容比较，
并列出其他客户端。**Changed since setup** 表示文件有任何不同，哪怕只是一个空格。
这不代表客户端已损坏：只为 Codex app 运行 setup，也会刷新它与 Codex CLI 共用的模型列表，Codex CLI
随后就会显示有变化。文件已准备好导入，也不能证明应用已经加载它；请打开应用，查看模型选择器。

`--json` 在 `clientSetup` 下给出这些检查。其中的 `setup` 只比较上次 setup 的模型列表与当前列表：
`current`（相同）、`stale`（不同），没有记录时为 `unknown`。

## `launch`

```sh
copilot-relay launch claude                # 一次会话，不需要 setup
copilot-relay launch claude -- --resume    # -- 之后的选项交给 Claude Code
```

通过中继运行一次 Claude Code 会话。`<CLIENT>` 是 `claude`，它必须在 `PATH` 中。尚未登录时，终端会先显示设备码登录。

- **中继：** 确认配置端口上的进程确实是 copilot-relay 后，使用它。否则在空闲端口上只为这次会话启动一个。
  它随会话结束，关闭终端时也一样。`status` 和 `stop` 看不到它，它也忽略之后的配置修改。
- **设置：** 地址、密钥和模型写入一个私有临时文件，通过 `--settings` 交给 Claude Code，所以你不能再传自己的
  `--settings`。该文件在退出时删除。你自己的设置文件从不被读取或修改。
- **读取：** `config.yaml` 和 token 文件。
- **写入：** 上述临时文件、token 文件和 `logs/`。
- **联系：** GitHub、Copilot。
- **退出码：** 与 Claude Code 相同，被信号结束时为 128 加信号编号。找不到 Claude Code、登录失败或中继没有启动时
  也是 `1`，并用一行说明原因。

## `auth`

用设备码登录 GitHub，已经保存 token 时也一样，并记录登录的账号。它没有选项，也不启动中继。没有保存
token 时，`start`、`models` 和交互式的 `setup` 会自行登录，所以 `auth` 用于提前登录或更换账号。

- **读取：** `config.yaml`、`copilot_token.json`。访问 GitHub 需要代理时，请先设置 `upstreamProxy`。
- **写入：** `github_token`、`copilot_token.json`、`logs/`。剩余超过 60 秒的 Copilot token 会保留。
- **联系：** GitHub。
- **退出码：** 登录成功时为 `0`，读不到账号名称时也一样。`config.yaml` 无法加载、登录失败或拿不到
  Copilot token 时为 `1`。

## `setup`

```sh
copilot-relay setup
copilot-relay setup claude-code-cli codex-app
copilot-relay setup codex-cli --force
```

让客户端连接到中继，并给它们你的模型列表。在终端中，它先显示核对界面，你确认后才写入。没有终端时，
请写明目标或加 `--yes`。客户端设置中的其他提供方保持不变。

| 参数或选项 | 说明 |
| --- | --- |
| `[TARGETS]` | 要配置的客户端：`claude-code-cli`、`claude-code-app`、`codex-cli`、`codex-app`、`copilot-cli`、`copilot-app`。只写入列出的客户端。默认：全部。 |
| `--yes` | 不提示、不登录，直接应用已配置的模型。没有写明目标时应用到所有客户端。 |
| `--details` | 应用后还显示文件路径、覆盖项、未纳入的模型 ID 和技术原因。 |
| `--force` | 也配置尚未在本机运行过的客户端。它不会安装客户端。 |

| 目标 | setup 写入什么 |
| --- | --- |
| Claude Code CLI | `$CLAUDE_CONFIG_DIR/settings.json`，通常是 `~/.claude/settings.json`。见[选择模型](ZH-Models.md)。 |
| Claude Desktop | 一个供你在应用中导入的文件，不改动应用自己的设置。见[选择模型](ZH-Models.md)。 |
| Codex CLI 和 app | `$CODEX_HOME`（通常是 `~/.codex`）中的 `config.toml`，以及 `codex-models.json`，两者共用，只写一次。见 [Codex](ZH-Codex.md)。 |
| Copilot CLI | `providers.json`，通常在 `~/.copilot` 中。对 Copilot app 不写入任何文件，只说明要在应用中填写什么。见 [Copilot app 与 CLI](ZH-Copilot-App.md)。 |

| 结果 | 含义 |
| --- | --- |
| `applied`、`unchanged` | 设置已写入，或原本就一致。 |
| `manual` | 你需要在客户端中操作一步；输出会说明是哪一步。 |
| `overridden` | 客户端或 shell 中的另一项设置优先。`--details` 会指出是哪一项，以及是否没有写入文件。 |
| `skipped` | 没有写入：没有找到该客户端，或它不能使用你选的任何模型。 |
| `failed` | setup 无法安全地完成。重试前请用 `--details` 检查文件。 |

写好的文件不能证明正在运行的客户端已经使用它：请重启客户端，查看模型选择器。

- **读取：** `config.yaml`、两个 token 文件和客户端的设置。对 Codex 还会运行
  `codex debug models --bundled`。
- **写入：** 上述文件、`config.yaml`、`backups/` 中的最初原件，以及供 `status` 使用的记录。
- **联系：** GitHub、Copilot。它不启动中继。
- **退出码：** 输入无效，或配置、登录、目录出错时为 `1`。有目标失败或无法记录其结果时为 `2`。
  其他情况为 `0`，**`manual` 和 `skipped` 也是 `0`**。

## `models`

```sh
copilot-relay models                                   # 列出聊天模型
copilot-relay models opus                              # 按 ID 或显示名称搜索
copilot-relay models select                            # 选择模型及其顺序
copilot-relay models --deep --model claude-opus-5.5    # 测试一个模型
```

列出 Copilot 向你的账号提供的模型。列出不代表测试过：测试请用 `--deep`。

| 参数或选项 | 说明 |
| --- | --- |
| `[SEARCH]` | 按 ID 或显示名称查找模型。多个词算一次搜索，不区分大小写、空格和标点。没有匹配时显示最接近的 ID。 |
| `--all` | 列出目录中的每个模型，包括不是聊天模型的。 |
| `--deep` | 向每个模型，或 `--model` 指定的模型，发送一个真实请求。**会消耗 Copilot 用量。** 它不使用正在运行的中继。 |
| `--model` | 只测试这个准确的 ID。 |
| `--details` | 显示每次测试的请求、路由和重放依据。 |
| `--effort` | 用这个 effort 测试。默认使用目录公布的最低等级；没有公布时用 `low`。 |
| `--max-tokens` | 每次测试的输出上限。默认 4096，模型允许的更少时取更少的值。 |
| `--timeout` | 每次测试的秒数。默认 30，且不超过 `upstreamTimeoutSeconds`。 |
| `--total-timeout` | 所有测试的总秒数。默认 300。 |

表中 `--deep` 之后的选项都需要 `--deep`；搜索不能与它同时使用。`--deep` 的结果如何解读，
见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

`COST` 是每百万输入和输出 token 的美元价格，或每次调用的高级请求数（`1×`）。
颜色从所显示的最便宜输出价格的绿色，过渡到最贵的红色。`[1m]` 表示 context 窗口至少为 1M。`!`
表示不能选择的模型，并附上原因。名称在 80 列内放不下时省略 `NAME` 列；ID 从不截断。

- **读取：** `config.yaml`、两个 token 文件。它像 `start` 一样登录。
- **写入：** token 文件和 `logs/`；加 `--deep` 时还像 `start` 一样写录制，并删除超过
  `logRetentionDays` 的录制。列表输出到 stdout，提示输出到 stderr。
- **联系：** GitHub、Copilot。
- **退出码：** 打印了列表、搜索有匹配，或测试的每个模型都通过时为 `0`。搜索没有匹配、选项或
  `--model` 的 ID 有误，或配置、登录、目录出错时为 `1`。有模型没有通过或无法测试，
  或没有可测试的模型时为 `2`。Ctrl+C 或 `SIGTERM` 中断 `--deep` 时为 `130`。

### `models select [ids...]`

选择客户端可以使用的模型及其顺序，第一个是默认模型。在终端中，它先打开选择界面，再打开核对界面。
保存后，正在运行的中继对新请求使用新列表。

| 参数或选项 | 说明 |
| --- | --- |
| `[IDS]` | 准确的 ID，默认模型在前，例如 `gpt-6.2-astra claude-opus-5.5`。没有终端时必须给出，并会立即替换列表。 |
| `--apply` | 同时写入客户端设置。没有终端时应用到所有客户端；要指定客户端，请只保存，再用 `setup` 写明目标。 |
| `--details` | 与 `setup` 相同。 |

| 选择界面中的按键 | 作用 |
| --- | --- |
| 上、下 | 移动。`>` 标记光标所在的行，不表示已选中。 |
| 空格 | 勾选或取消勾选该行：`[x]` 或 `[ ]`。已勾选的行显示它的顺序，例如 `#2`。 |
| `d` | 把已勾选的行设为默认模型 `[default]`。 |
| `/` | 筛选列表。已勾选的项保留。 |
| Enter | 进入核对界面。取消勾选了默认模型时，先选一个新的。 |
| `PgUp`、`PgDn` | 在核对界面中翻阅客户端详情。 |
| Ctrl+C | 取消，不保存任何内容。 |

核对界面显示有哪些变化，并提供 **Save only**（只保存到中继）、**Save and
apply**（同时应用到客户端）、**Back**（返回）和 **Choose clients**（选择客户端）。

- **读取、写入、联系：** 与 `setup` 相同；不应用时，只写 `config.yaml`、它的备份和 token 文件。
- **退出码：** 已保存或已取消时为 `0`。ID 未知或重复、登录或目录出错，或文件在此期间被改动时为 `1`。
  列表已保存但有客户端失败时为 `2`。

## `usage`

```sh
copilot-relay usage                                  # 套餐和剩余配额
copilot-relay usage --by model                       # 最近 30 天的费用
copilot-relay usage --by day --since 2026-12-01
```

| 选项 | 作用 |
| --- | --- |
| `--by` | 按模型（`model`）、按天（`day`）或按会话（`session`）显示 token 与估算费用。 |
| `--since` | 与 `--by` 一起使用，指定起点：时长（如 `6h` 或 `2d`），或 ISO 日期或时间。不给出时为最近 30 天；按会话时为全部保留的日志。 |
| `--json` | 把套餐与配额打印成一个 JSON 对象，或把 `--by` 的各行打印成数组。 |

不加 `--by` 时，显示已登录账号的 Copilot 套餐，以及每项配额还剩多少。剩余不足 20% 的配额标记为
`!`，不足 5% 标记为 `✗`。数字是 GitHub 给出的原值，不取整。在 `--json` 中，GitHub 未报告的字段为
`null`。不需要中继在运行。

- **读取：** `github_token`、`config.yaml`；加 `--by` 时只读取 `usage.json` 或 `logs/`，以及
  `config.yaml` 中的预算。
- **写入：** 无，日志也不写。
- **联系：** GitHub；加 `--by` 时不联系任何服务。它从不登录：请先运行 `copilot-relay auth`。
- **退出码：** 打印了报告（包括空报告）时为 `0`。否则为 `1`，并在 stderr 打印一行原因。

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

按模型和 Copilot 路由，报告每个模型的输入中有多少来自 prompt 缓存。各列的含义和统计范围见
[Prompt 缓存](ZH-Prompt-Caching.md)。

| 选项 | 说明 |
| --- | --- |
| `--hourly` | 每个本地小时一行。 |
| `--daily` | 每个本地日期一行，覆盖日志中的每一天。不能与 `--hourly` 同时使用。 |
| `--timeline` | 为每个小时画出每个模型的条形；加 `--daily` 时按天。 |
| `--since` | 时间窗口的起点：一段时长，如 `6h` 或 `2d`，或一个 ISO 日期或时间。默认 24 小时；加 `--daily` 时为所有日期。 |
| `--model` | 只统计名称包含这段文字的模型，不区分大小写。 |
| `--goal` | 目标百分比，最多两位小数。默认 95。低于它的命中率标记为 `✗`。 |
| `--json` | 把各行打印成 JSON 数组。`--timeline` 给出的行与 `--hourly` 或 `--daily` 相同。 |

汇总也列出没有调用的已选模型，它们在 `--json` 中有 `"route": null` 和 `"hitRate": null`：未测量，
不是未命中。

- **读取：** `logs/`、`config.yaml`。配置无法读取时，它给出警告，只显示日志中的模型。
- **写入、联系：** 无。
- **退出码：** 打印了报告时为 `0`，空报告也一样。选项有误或日志无法读取时为 `1`。

## `logs`

```sh
copilot-relay logs
copilot-relay logs --errors
copilot-relay logs --request 3b241101
```

打印当天日志 `logs/copilot-relay.<local-date>.log` 的最后十行和之后的每个新行，直到按下 Ctrl+C。
过了午夜，它转到新一天的文件。

| 选项 | 说明 |
| --- | --- |
| `--errors` | 只显示 error 条目。 |
| `--request` | 按 ID 或至少前 8 个字符，打印一个请求保留的全部条目，然后退出。加 `--errors` 时只打印它的错误。 |

请求 ID 在中继的错误消息、`x-copilot-relay-request-id` 响应头和日志条目中。
条目的含义见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

- **读取：** `logs/`。日志文件或目录是链接时，它拒绝读取。
- **写入、联系：** 无。
- **退出码：** 你停止它、管道的读取方已关闭，或找到了该请求时为 `0`。当天还没有日志、文件无法读取、
  没有条目匹配该 ID，或 ID 的开头匹配多个请求时为 `1`。

## `replay`

用已安装的版本离线重新运行一个录制的请求，并把结果与录制比较。支持 `/v1/messages`、
`/v1/messages/count_tokens` 和 `/v1/responses`。`<TARGET>` 是请求 ID 或录制所在的目录。一个 ID
有两份录制时会拒绝，请给出目录。

`DIFF` 按路径和原因列出每处不同，最多 100 处，从不引用请求或回答的内容。
旧版本的录制可能只因错误文字后来改过而不同。录制了什么，以及为什么不能分享整份录制，
见[日志与问题排查](ZH-Logging-Troubleshooting.md)。

- **读取：** `failures/` 或 `captures/` 中的录制。
- **写入、联系：** 无。
- **退出码：** `MATCH` 为 `0`。`DIFF`，或录制不完整的 `INCOMPLETE`，为 `2`。`MISSING`、`MALFORMED`，
  或录制属于其他路径的 `UNSUPPORTED`，为 `1`。

## `completion`

打印一个脚本，按 Tab 时补全命令、选项和已知的值，例如你选择的模型 ID。

| 参数或选项 | 说明 |
| --- | --- |
| `[SHELL]` | `zsh`、`bash`、`fish` 或 `powershell`。 |
| `--models` | 打印 `config.yaml` 中已选的模型 ID，每行一个。按 Tab 时脚本会调用它。 |

| Shell | 加载方式 |
| --- | --- |
| zsh | 在 `~/.zshrc` 中 `compinit` 之后加入 `eval "$(copilot-relay completion zsh)"`。使用 oh-my-zsh 时，加在它之后的任意一行即可。 |
| bash | 在 `~/.bashrc` 中加入 `eval "$(copilot-relay completion bash)"`。支持 macOS 自带的 bash 3.2。 |
| fish | 运行一次 `copilot-relay completion fish > ~/.config/fish/completions/copilot-relay.fish`，升级后再运行一次。 |
| PowerShell | 在 `$PROFILE` 中加入 `copilot-relay completion powershell \| Out-String \| Invoke-Expression`。 |

- **读取：** `config.yaml`，仅在使用 `--models` 时。
- **写入、联系：** 无。
- **退出码：** 打印了脚本时为 `0`；`--models` 也为 `0`，配置无法读取时不打印内容。shell
  缺失或未知时为 `1`。

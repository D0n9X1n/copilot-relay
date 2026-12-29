# 内部实现

[English](EN-Internals.md)

本页写给准备修改中继的维护者或编码智能体。它列出必须成立的规则、理由，以及守住每条规则的源文件和符
号。请按符号名搜索。

模块与流程的总图见[架构](ZH-Architecture.md)，设置见[配置说明](ZH-Configuration.md)，日志格式见
[日志与问题排查](ZH-Logging-Troubleshooting.md)。

## 启动

顺序由 `src/start.ts` 的 `startRelay` 决定。

- **预检在打开端口之前运行。** `src/lib/preflight.ts` 的 `validateUpstream` 按目录检查每个已选模型，
  只探测第一个。这样客户端不会连上一个无法服务的中继，而一次启动只花一个简短请求。
- **`start` 从不写客户端设置。** 只有 `setup` 和确认后的应用步骤会写。
- **`start` 先询问该端口上是否已有中继应答。** 有就立即拒绝，不必先联系 GitHub 或 Copilot。
- **每次启动失败都写入日志。** 后台任务没有终端可以显示原因。
- **每个命令只加载自己的模块**（`src/main.ts`）。模块在中继运行期间一直占用内存，所以 `start` 不加载安装设置和
  状态代码。由 `tests/unit/cli-startup.test.ts` 检查。

### 新生代重新启动

V8 只在进程启动时读取 semi-space 大小，所以 `src/lib/heap.ts` 的 `applyYoungGeneration` 用
`process.execve` 替换进程一次。

- **它在打开、打印或停止任何东西之前运行。** `execve` 保留 stdio 和 pid，但不运行退出处理函数。因此
  `restart` 先重新启动，再停止旧中继。
- **参数放在 `NODE_OPTIONS` 中，argv 保持不变**，包括 `argv[0]`。`stop` 靠命令行识别中继，而
  `nodeDaemonEntry` 在入口之前只接受 `--import tsx`。
- **在 Windows、Node 26.1 以下或带 IPC 通道时不重新启动。** Windows 没有 `execve`；在旧版 Node 上它
  失败会中止进程；它还会关闭该通道。

`src/lib/release-memory.ts` 让 V8 在一阵请求结束几秒后归还内存，而不是最多等半分钟。`src/main.ts` 最先
导入它，因为 V8 很早就开始第一次等待。

## 生命周期：status 和 stop 问的是不同的问题

`src/lib/lifecycle.ts` 用两种方式查找中继，它们必须保持不同。

- **`status` 使用 `findRelayOnPort`**：端口匹配时用 pid 文件，否则用监听该端口的进程。扫描整台机器会
  报告一个端口上根本没人监听的中继。
- **`stop` 使用 `findRelayProcessIds`**，它还会扫描所有进程。清理任意端口上的残留进程正是它的目的。
- **`status` 打印的 pid 和地址来自同一条记录。** 混用两个来源，会把活着的进程和无人监听的端口配在一起。
- **身份未知绝不等于“已退出”，也绝不允许发送信号。** `observeProcess` 要求其他读取前后的启动时间相
  同。`stopProcess` 在 SIGTERM 和 SIGKILL 之前都会再检查，因为 pid 可能被复用。
- **中继靠准确的命令形状识别**（`isRelayStartProcess`），或靠入口旁的包清单识别
  （`packageEntryProof`）。按文本匹配会让 `stop` 杀掉编辑器。
- **命令行有两种读法时，由文件决定**（`verifyCommand`）。没有证据就不发送信号。
- **没有有效配置时 `stop` 也能工作。** 端口只是提示，一次错误的编辑不能让旧中继留下来。
- **`launch` 的私有中继以 `launch private-relay` 运行，而不是 `start`，也不写 pid 文件。** 因此 `status`
  和 `stop` 不会把它当成主中继。IPC 通道关闭时它就退出，启动它的进程被强制结束时也一样
  （`src/launch.ts` 的 `servePrivately`）。

### 退出码是一份契约

退出码列在[命令](ZH-Commands.md)中，由 `src/status.ts` 的 `resolveExitCode` 给出。

- **`0` 要求进程活着并且健康探测通过。** 否则脚本会把坏掉的中继当成正常。无法读取的状态是 `2`，不是
  `1`。
- **只有 `--deep` 能证明 Copilot 有应答。** `/healthz` 和 `/v1/models` 从不联系它。
- **探测直接连接**，经由 `relayListener`。设置 `NODE_USE_ENV_PROXY=1` 时，Node 自己的 `fetch` 连发往
  localhost 的请求也会送到代理。

### 关停

- **只调用 `server.close()` 不能结束进程。** 空闲的 keep-alive 连接不会自己关闭。`startRelay` 中的处
  理函数立即调用 `closeIdleConnections()`，并在 `shutdownGraceMs` 之后调用 `closeAllConnections()`。
- **`shutdownGraceMs` 必须小于 `src/lib/lifecycle.ts` 中的 `stopTimeoutMs`。** 否则 `stop` 会升级为
  SIGKILL，跳过清理。
- **关闭之后依次是 pid 文件、`flushCaptures` 和 `flushLogs`。** `clearRelayPidFile` 只删除本进程自己
  的记录，因为新的中继可能已经写入记录。

## 后台任务

`src/lib/background-job.ts` 为每个系统提供一个适配器，由 `src/background.ts` 调用。用户页面是
[在后台运行](ZH-Background.md)。

- **任务运行普通的 `start`，并把 Node 链接为 `copilot-relay`**（`linkProgram`）。Windows 和 macOS 的登录项
  显示这个文件名。`stop` 像识别其他中继一样识别该进程。
- **`stop` 先删除任务，再向进程发送信号。** 否则系统会再次启动中继。
- **卸载会等到系统不再列出该任务。** launchd 会提前返回，过早加载会失败，并且不留下任务。
- **macOS：`SuccessfulExit` 是唯一的 `KeepAlive` 条件**，因为任一条件成立时 launchd 就会重启。
  `ProcessType` 为 `Interactive`，否则 macOS 在繁忙的机器上会让中继得不到 CPU。输出被丢弃，因为
  launchd 从不轮转它。
- **Windows：只用一个每分钟触发的触发器，并忽略新实例。** 面向任意用户的登录触发器需要管理员权限。
  `conhost --headless` 隐藏窗口，也隐藏了中继的退出码。
- **不会因为响应缓慢而重启中继。** 那会切断正在进行的回答。真正的卡死需要在工作线程中检查，而工作线
  程只能用 SIGKILL 结束被阻塞的主线程。

## 配置与客户端设置文件

### config.yaml

`src/lib/app-config.ts` 负责解析、补全和监视该文件。

- **只追加缺失的键**（`materializeMissingKeys`）。用户写下的每个字节都保留。
- **已保存的值优先于新的默认值。** 第一次启动会写出所有键，所以改动默认值只影响新安装。没有默认值迁
  移代码。
- **无效、重复或不受支持的文本在写入之前就报错。** 必填键的值为空是无效，不是缺失。
- **错误信息从不重复值。** 写在错误键下的值可能是凭据。
- **只有启动、重启或确认后的保存会转换旧的双模型格式**，并且先由 `saveFirstOriginal` 验证私有备份。
  其他命令用 `readSelectionDocument` 或 `readExistingAppConfig` 读取它，不写任何内容。
- **`watchAppConfig` 从不写入，并且要求所有键都在。** 编辑器可能只保存了半个文件，那里缺少一个键并不
  是要恢复默认值。
- **重载失败时保留上一次有效的设置，每秒重试**，但每个文件版本与原因的组合只记录一次
  （`isSameFailure`）。
- **`host`、`port`、`upstreamProxy` 和 `youngGenerationMiB` 需要重启。** socket、dispatcher 和 V8 的
  堆在每个进程中只有一个。`updateCheck` 只由 `status` 读取。其他键都经 `src/start.ts` 的
  `applyRuntimeConfig` 热重载。

### 用户拥有的文件

- **文件在读取之后有变化时，拒绝写入。** `src/lib/atomic-file.ts` 的 `writeFileSnapshot` 比较路径、
  字节、权限和身份，从不重试过期的写入。
- **发布是原子的，并保留链接。** 私有临时文件替换链接的目标。新文件用硬链接发布，若期间已出现同名文
  件就会失败。
- **这不是锁。** 其他程序仍可能在最后一次检查与重命名之间写入。
- **只有 `ctime` 单独变化时才重新读取**，最多三次，并且字节必须相同。Windows 打开新文件时可能改变
  `ctime`。`readFileSnapshot` 和 `src/lib/stable-read.ts` 的 `readStableFile` 共用这条规则。
- **保存 apiKey 的文件写成仅所有者可读写**（`ownerOnly`），无论原来的权限是什么。

### 客户端配置

`src/lib/client-setup.ts` 的 `planClientSetup` 生成计划，`applyClientSetup` 执行计划。

- **写入使用预览时的快照。** 用户阅读预览时发生的编辑会成为冲突，不会丢失。
- **第一次写入之前，先备份并验证首个原件**，由 `src/lib/setup-files.ts` 的 `prepareFiles` 完成。
  setup 随后从磁盘读回结果，再报告成功。
- **不是中继写下的 provider、密钥或表会被拒绝，而不是被替换**，见 `planClaudeConfig` 以及
  `src/codex/setup.ts` 的 `editCodexConfig`。
- **setup 以后可能修改的值，在 `env` 中旁边有一个标记**（`COPILOT_RELAY_MANAGED_*`）。两者不同说明用户
  改过它，就保留用户的值。
- **`editCodexConfig` 逐行编辑，从而保留注释，然后解析结果。** 除中继管理的值以外，结果必须与原文件
  一致，类型也要一致。
- **setup 向已安装的 Codex 询问它自带的模型条目**（`src/codex/installed-models.ts` 的
  `readInstalledCodexModels`），使用一个空的临时 `CODEX_HOME`。Codex 每次启动都会写入该目录，而此时
  用户还没有确认。

## 接入检查与请求策略

- **`src/server.ts` 的 `createServer` 在读取正文之前，依次检查 Host、Origin、`apiKey` 和 content
  type。** 被拒绝请求的正文既不记录也不捕获。
- **Host 和 Origin 检查不是认证。** 它们挡住其他网页。没有 `apiKey` 时，能访问该端口的人都能使用中继。
- **`presentsApiKey` 用 `timingSafeEqual` 比较 SHA-256 摘要**，所以耗时不会泄露密钥的任何信息。响应
  从不重复发来的值。
- **没有密钥时只有 `GET /healthz` 和 `GET` 或 `HEAD /api/hello` 可用。** 未知路由也需要密钥，因为它
  的处理器会记录 payload。
- **在任何内容可能记录密钥之前，先用 `registerLogSecret` 登记它**，见 `applyRuntimeConfig`、`status`
  和 `models`。
- **一个请求只用一套策略。** `src/lib/config.ts` 的 `snapshotProxyConfig` 和 `src/lib/state.ts` 的
  `snapshotRuntimeState` 固定路由、base URL、effort 和协议。只有 token 保持实时，所以重试会发送刷新
  后的 token。
- **`pinCopilotModelCatalog` 在接入时固定目录。** SSE 开始之后，新目录可能改变后续阶段的协议。

## 模型路由与目录

`src/lib/models.ts` 负责名称映射，`src/copilot/models.ts` 保存目录。

- **只服务已选中的 ID。** `matchModelId` 只忽略大小写、首尾空格和 `[1m]`。没有别名，也没有默认回退，
  所以客户端不会在用户没有选择的模型上花费用量。Claude Code 的后台模型遵循同一规则。
- **未选中的 ID 在目录发现、流式响应或计数之前就被拒绝**，见 `routeModelId` 和 `resolveCodexModel`。
  编造的名称不应引发一次目录请求。
- **元数据缺失表示未知，空列表表示不支持。** `parseReasoningEfforts` 把 `reasoning_effort: false` 或
  缺少该键读作空列表。格式错误的列表保持未知，因为过滤它会看起来像“不支持”。
- **取回不到 60 秒的目录若没有某个模型，就相信它**，按请求的 `admittedAt` 判断，见
  `ensureCopilotModelCatalog`。更旧的目录会重新获取。
- **目录属于它的 base URL**（`publishCopilotModelCatalog`）。旧上游迟到的应答不能替换新上游的目录。

### 接口选择

`src/copilot/endpoint.ts` 的 `selectCopilotEndpoint` 同时用于真实请求、预检和探测，所以通过检查的模
型之后走同一条路由。深度探测打印的 `route_source` 说明选择的理由。

- **由目录的 `supported_endpoints` 决定。** `legacyResponsesPattern` 只用于多个接口之间的取舍和补上
  缺失的元数据，不是允许的模型名单。其中包含 `gpt-5.4`，因为 Copilot 的 `/chat/completions` 对它带工
  具的请求返回 HTTP 400。
- **无法使用的模型在接入时失败**（`requireCopilotEndpoint`），早于 SSE 打开，所以客户端得到 HTTP 400。
- **请求可以从 Chat 改到 `/responses` 重试一次**，仅限 `src/copilot/chat.ts` 的
  `responsesRetryCodes` 中的错误码。Copilot 可能为模型列出 Chat，却在那里拒绝它。重试从未适配的
  payload 开始。
- **原生错误或拒答从不改用其他 API 重试。** 那等于绕过它。

### effort 与输出预算

- **effort 会被限制，而不是被拒绝。** `clampReasoningEffort` 发送不高于请求值的最高公布等级，没有时
  发送最低等级。Copilot 对其他等级返回 HTTP 400。
- **对不支持 effort 的模型明确指定 effort 时返回 HTTP 400**，见 `resolveModelReasoningEffort`。配置
  的默认值会被静默省略，因为没有人要求它。
- **`boundModelOutputTokens` 只封顶预算，从不提高。** 唯一的例外是 `buildResponsesRequestPayload`：
  低于 16 时 `/responses` 返回 HTTP 400，而 Claude app 用 `max_tokens: 1` 检查模型。提示词从不为了适
  应上限而截断。
- **超过 `max_non_streaming_output_tokens` 的预算以 SSE 发往上游**，再为 JSON 客户端聚合。缩短它会丢
  失输出。

### 深度探测

`src/lib/model-probe.ts` 的 `probeModels` 通过进程内的中继发送真实请求。

- **只有完全一致的模型才能通过**，外加 `reportsSelectedModel` 中列出的上游差异。每一项都在真实回复中
  见过。通用规则会放过由其他模型应答的别名。

## Claude 请求

### Claude Code 的计费行

- **`src/claude/billing-line.ts` 的 `removeBillingLine` 在任何路由或计数读取 system prompt 之前运
  行。** 在 Copilot 的 chat 路由上，Claude 模型的表现就像以这一行开头的 system 消息不存在，Claude
  Code 的指令也随之丢失。
- **它只移除 system 块开头的那一行。** 之后再出现的是普通文本。

### 谁发起了请求：`x-initiator`

`src/claude/initiator.ts` 的 `getClaudeRequestInitiator` 对每个请求判定一次 `user` 或 `agent`。

- **它在移除计费行之前读取正文**，因为那一行标记了 subagent 和 cron 作业；也早于中继添加自己的回合。
- **由最后一个能说明谁发起该回合的块决定。** 工具结果是 `agent`；图片、文档或任何未知文本是 `user`。
  提醒和 hook 上下文不参与判定。
- **中继自己的请求是 `agent`**：搜索、搜索的最终轮、预检和探测。重试沿用被替换那次尝试的值。
- **已知文本来自 Claude Code 2.1.288。** 之后的版本若改了措辞，就会读作本人的文本。设置
  `CLAUDE_CODE_ATTRIBUTION_HEADER=0` 时，subagent 的第一个请求读作 `user`。

### 翻译后的历史

`src/claude/translate.ts` 服务于 `/chat/completions` 和 `/responses`。

- **对话中途的 system 文本保持原位。** 它不会变成 assistant 发言，也不会并入开头的 system prompt。
- **`validateClaudeMessages` 在 SSE 打开之前拒绝这些路由无法表达的内容。** 丢掉一个控制字段不会有任
  何提示。
- **effort 切换等到下一个 user 回合才生效**（`src/claude/utils.ts` 的 `getClaudeTurnEffort`）。它不
  在工具调用与结果之间插入内容，也不改动之前的前缀。
- **`gemini-4-neon` 按调用顺序收到并行结果**（`src/copilot/chat-payload.ts` 的
  `orderNeonToolResults`）。即使每个结果都带有调用 ID，它也要求这个顺序。
- **空白的工具输入是 `{}`**（`parseUpstreamToolInput`）。对没有参数的工具，Copilot 发送空字符串。其
  他错误输入会报错并写明工具名，但从不写出文本，因为其中可能有用户数据。

### 对话中途的工具变更

- **格式错误的变更返回 400，并写明块类型。** Claude Code 靠这种措辞去掉变更后重试；换成别的消息，会
  话会一直重复该错误。
- **原生路由转发变更，其他路由把它们折叠进 `tools[]`**（`src/claude/tool-changes.ts` 的
  `foldClaudeToolChanges`），早于任何代码读取工具列表。
- **在翻译路由上，被移除的工具仍然提供。** `tools[]` 位于缓存提示词的最前面，移除一个工具会使缓存失
  效。模型调用它时由 Claude Code 应答。

### 结构化输出

- **翻译路由把 JSON schema 发送两次**：放在字段中，并作为结尾的 user 回合
  （`withOutputSchemaInstruction`）。2026-12-07 时，Copilot 对 GPT 和 Grok 遵守该字段，但对
  `gemini-4-neon` 和 Chat 上的 Claude 忽略它。该回合在最后，所以前缀不变。
- **只有 schema 已经符合 strict 模式时才设置 `strict`**（`isStrictCompatibleSchema`）。把可选属性改
  成必填，会改变客户端要求的回复。

### 工具 schema

`src/copilot/tool-schema.ts` 只改动发往上游的副本，客户端仍按原始 schema 检查。不需要改动的 schema
作为同一个对象发送，所以较长的列表不会每次重建。

- **`/responses`：省略不受支持的 `pattern` 值**（`normalizeResponsesToolSchema`）。Copilot 拒绝
  `\p{…}` 和环视断言，而 Claude Code 的 `Artifact` 工具两者都有，不论是否被调用。
- **`/responses`：每个函数工具都写明 `strict: false`。** 否则上游可能把可选属性变成必填。
- **`gemini-4-neon` 和 `gemini-4-carbon`：改写三种形状**（`normalizeGeminiChatTools`）：数组上的
  `enum`、带 `anyOf` 的对象，以及没有 `type` 的 `items`。Copilot 可能拒绝最后一种，也不会解析 `$ref`
  来找类型。模型仍须能发送原声明允许的值。
- **改写只进入正向关键字**，例如 `properties`、`items` 和 `allOf`。在 `not`、`oneOf` 或 `if` 之下，
  更窄的 schema 可能意味着更宽。
- **`$ref` 仍指向原来的位置。** 指针路径上的节点在原处补类型；若声明中有遍历无法跟随的引用，就原样发
  送。

### 工具结果中的图片

- **`/responses` 把图片放在工具输出中**（`src/copilot/responses.ts` 的 `translateToolOutput`），不带
  `detail`，也不带空文本。没有图片的输出仍是纯字符串，所以旧历史保留缓存前缀。
- **Chat，非 Claude：图片移到下一条 user 消息**（`moveToolImagesToUserMessages`）。gpt-5-mini 和
  gemini-3.8-flash 接受工具消息中的图片，但看不到它。
- **Chat，Claude：形状不变。** claude-opus-5.5 能在那里读取图片，缓存标记也依赖这个形状。

## 原生 Claude Messages

`src/copilot/native.ts` 发送 `/v1/messages`。

- **块、签名、缓存标记和 system 角色原样发往上游**，所以签名历史保持准确。中继只改动模型、输出预算、
  effort 和 WebSearch。
- **客户端的请求头中，只有 `anthropic-version` 和 `anthropic-beta` 发往上游。** 它的凭据从不发出。
- **流必须有停止原因和 `message_stop` 才算完整**（`nativeEvents`）。提前结束不能看起来像成功。
- **工具块保留到停止原因已知为止**，原因不是 `tool_use` 时丢弃。被 `max_tokens` 截断的调用不能执行。

## Codex 路由

`src/routes/responses.ts` 提供 `POST /v1/responses`。中继改动的内容列在 [Codex](ZH-Codex.md) 中。

- **GPT 请求是转发，不是重建。** `src/codex/request.ts` 的 `prepareCodexPayload` 只改动 Copilot 以
  HTTP 400 拒绝的部分。从 chat 消息构造正文会丢失 `apply_patch` 的语法、加密推理内容和 `include`。
- **流式请求的提示词过长时，变成带 `context_length_exceeded` 的 `response.failed`**
  （`contextOverflowStream`）。Codex 只在这个事件上压缩对话。
- **处理器在最后一个字节之后才结束**（`settleWhenDone`）。处理器结束时，trace 会取消所有仍打开的上游
  正文。
- **每个输出项保持同一个 ID**（`src/codex/item-ids.ts` 的 `StableItemIds`）。Copilot 在每个事件中给
  它一个新 ID，Codex app 会把回复显示两次。其他帧原样传递。

对 Claude 模型，`src/codex/messages.ts` 双向翻译：

- **Claude 的签名思考放在 reasoning 项的 `encrypted_content` 中**（`encodeThinking`）。Codex 会清除
  其他各项的这个字段，所以一个回合的搜索也放在那里（`encodeSearches`）。`prepareCodexPayload` 从 GPT
  请求中移除这两者。
  `pushSearches` 把每次搜索放回原位置，所以下一个请求保留已缓存的前缀。
- **之后的 developer 消息在原位置变成 user 文本**，所以前缀不变。
- **工具调用保留到 Claude 以 `tool_use` 停止为止。** 调用项一完成，Codex 就会执行它。
- **工具参数按 Copilot 流式发来的原文传递**（`streamedInputs`）。解析会改变很大的整数。不是 JSON 的参
  数也会到达 Codex，所以模型可以更正。
- **安静的流每 30 秒发送一个 `ping`**（`streamNativeMessages`）。流静默 300 秒后 Codex 会结束它。
- **usage 是最后一轮的用量，包含缓存输入。** Codex 按这个数字决定压缩。

## 流式

- **SSE 响应在推理调用之前打开**，见 `src/routes/claude.ts`。缓慢的上游不能拖住响应头。因此每个返回
  HTTP 400 的检查都在它之前。
- **`src/claude/stream.ts` 的 `translateChunkToClaudeEvents` 同一时间只打开一个块**，这是 Claude 协
  议的要求。工具调用在最后发送，那时输入已经完整且有效。
- **`src/copilot/stream.ts` 的 `normalizeChatCompletionStream` 把停止原因保留到流结束。** 迟到的
  usage 会保留，且不会替换该原因。
- **没有停止原因的流是错误**，绝不是完成的回复。
- **一起到达的事件一起发出**（`src/lib/event-stream.ts` 的 `streamText`）。事件循环同一轮中写入的文本
  合成一块；不会等到下一轮，所以第一个事件不会被压住。
- **客户端读得慢，中继就从 Copilot 读得慢。** `streamText` 和 `src/lib/http-server.ts` 的
  `writeResponse` 会等客户端跟上，再继续读取。
- **客户端离开会结束 Copilot 调用。** `createHttpServer` 把 web `Request` 保留到连接关闭。这个对象一
  旦被垃圾回收，它的中止信号就不再传递。
- **中继发送对话之后就放开它**，因为回复可能流式输出几分钟：`src/routes/claude.ts` 的 `deliverReply`
  和 `src/copilot/native.ts` 的 `answerNativeRequest`。只有提供 WebSearch 的轮次才保留对话，因为搜索之
  后的请求要再次发送它。HTTP 客户端把正文交给 socket 后立即放开它。
- **中继为上游正文拼出的文本都经过 `src/lib/flat-text.ts` 的 `flatText`。** 只要有一个拼接或切片得到的
  字符串，或一个删除过键的对象，V8 写出整个正文就要慢约一倍。发出的字节相同。

## WebSearch

中继在 `src/claude/web-search.ts` 中经 Copilot 的 `/responses` 自己执行搜索。

- **提供 WebSearch 的回合仍然流式返回。** Claude Code 每个回合都提供它，所以缓冲会拖慢几乎所有流量。
- **文本从不证明不会有搜索。** Copilot 常常先写一句话。`src/claude/web-search-stream.ts` 的
  `resolveWebSearchStreamDecision` 只在出现搜索调用或结束原因时下结论，其他工具的调用不算。漏掉的搜
  索会以客户端无法应答的调用到达客户端。
- **调用所指的工具决定它是不是搜索**（`createWebSearchResolver`）。名为 `web_search` 的客户端工具属
  于客户端。没有工具声明的搜索名，用第一个已声明的搜索工具执行。
- **没有查询词的调用不执行。** Claude Code 会收到一个普通的工具调用，所以模型可以更正。Codex 无法应
  答它，所以在那里它成为失败的搜索。
- **一个回合最多执行 `maxSearchesPerTurn`（5）次，或工具更低的 `max_uses` 次。** 每次搜索都是一次
  premium 请求。
- **无法到达 Copilot 的搜索是失败的搜索**，模型仍会回答。客户端取消，或请求自身的截止时间到期，会结束
  整个请求。
- **最终轮去掉搜索工具，保留其他工具。** 第二次搜索调用会泄漏给客户端。它之前的历史字节不变，以便命
  中缓存。
- **只支持 chat 的模型从不代替搜索**（`getWebSearchBackendModel`）。搜索会失败，也不会改用未选中的模
  型。
- **交给模型的文本把搜索结果标明为不可信数据。**

### 原生 WebSearch 历史

- **客户端看到 `server_tool_use`，Claude 看到它自己的调用和结果。** `srvtoolu_relay_` ID 保存原始 ID
  和名称，`normalizeNativeHistory` 据此还原真实的回合。它不是 provider 签名。
- **结果按 ID 查找，不按位置。** 客户端保存回合时可能省略一些块。
- **中继无法读取的历史返回 HTTP 400**，不会被扁平化。在 chat 路由上开始的搜索会话不能在原生路由上继续。
- **`validateNativeMessages` 拒绝强制搜索。** 后续轮会重发 `tool_choice`，可能要求第二次搜索。重复的
  搜索会失败而不循环；Codex 则会收到该调用。

## Prompt 缓存

每条路由发送什么、如何测量命中率，见 [Prompt 缓存](ZH-Prompt-Caching.md)。

- **请求的开头在下一个请求中不能改变。** `tests/unit/chat-route-cache.test.ts` 重放 Claude Code 的请
  求形状，前缀改变时失败。
- **`prompt_cache_key` 是完整会话 ID 的 SHA-256 哈希**，没有 ID 时用 system prompt
  （`src/copilot/responses.ts` 的 `deriveResponsesCacheKey`）。它不能依赖模型或 effort，后段才不同的
  两个 ID 也不能共用一个 key。
- **key 隐藏了 ID，但请求没有。** 同一个 ID 还会放在 `user` 字段中发往上游，截断到 64 个字符，不做哈
  希（`sanitizeUserIdentifier`）。
- **在 Chat 上，每个 `cache_control` 标记变成 `copilot_cache_control`**，放在包含该块的消息上
  （`markMessageBreakpoints`）。翻译后为空的回合，其标记移到前一条消息。除下文的 Claude 路径外，只保
  留最后四个标记。`/responses` 不带标记。
- **Chat 和 `/responses` 的 `input_tokens` 包含缓存输入，原生路由不包含。** 比较路由之前先把各部分相
  加，`src/lib/cache-report.ts` 就是这样做的。

### 回放历史中的 assistant 思考块

- **Chat 上的 `claude-opus-5.5` 丢弃之前的思考**（`omitsReplayedThinking`）。Chat 没有思考块，思考会
  读作 assistant 自己的话。代价是缓存命中率：在一次八回合试验中为 88%，保留时为 99%。
- **其他翻译目标把思考并入文本**，从而保持前缀。原生路由保留思考块。

### Chat 路由：system 回合与缓存断点

- **对留在 Chat 上的 Claude 模型，后来的 system 消息变成 user 回合**，放在原位置，带
  `<system-reminder>`（`toSystemReminder`）。Claude Code 在每个请求中都添加一条，而每个新的 system
  回合会把缓存读取限制在工具和最初的 system prompt。2026-10-03 时，第五个请求用 system 回合有 92.78%
  读自缓存，用 user 回合为 98.27%。
- **代价是权威。** 之后的操作者指令以 user 回合到达。`claudeUpstreamApi: messages` 保留 system 角色。
- **可以回退到 `/responses` 的请求保留 system 角色**（`src/routes/claude.ts` 的
  `translationOptions`）。改变后的角色会带进重试。
- **Claude Code 改变请求形状时，记录新的形状并更新测试。** 使用有独立端口和 home 的隔离中继。只保留
  角色、块类型和标记，不保留文本。

### 为什么原生是默认

`claudeUpstreamApi: auto` 优先使用 `/v1/messages`，因为它保留签名历史。在 2026-12-07 的 Claude Code
匹配对照中，它有 94.78% 读自缓存，Chat 为 94.11%；调用次数为 21 对 29，产生的文件相同。2026-09-30 的
试验在热回合上为 99.80% 对 99.84%；它的重复试验在第一个原生请求被拒答时停止。两者都没有比较成本，因
为 Chat 不报告缓存写入；也都没有说明 Chat 为何有时拒答。

## Token 计数

`src/routes/claude.ts` 中的 `count_tokens` 在本地计算，只供参考。

- **它从不联系 Copilot，并按路由实际发送的内容计数**，包括折叠进来的工具、提醒和 schema 回合。
- **目录给出 tokenizer 时，就不再使用 Claude 模型的余量。** 额外的 15% 会让 Claude Code 过早压缩。
- **第一次计数之前不加载任何东西。** 之后 `src/lib/bpe.ts` 才读取该编码的表，并保存为一个 buffer 加一个
  哈希索引，约 5 MB。同一张表用 JavaScript 字符串保存要超过 50 MB。
- **表是生成的，不提交到仓库。** `npm ci` 会运行 `scripts/token-tables.mjs`，它用开发依赖
  `gpt-tokenizer` 写出 `tokens/`。npm 包带上 `tokens/` 和该库的许可证。

## 上游连接、重试与截止时间

### 重新发送

重试规则在 `src/copilot/client.ts` 的 `fetchCopilot` 中。

- **Copilot 可能已收到的请求最多发送两次**（`maxDeliverableSends`）。Copilot 对收到的请求计费。
- **不可能完整到达的请求最多发送五次**（`maxSends`）。`src/lib/connection-failure.ts` 的
  `connectionFailureDelivery` 按 socket 错误码判断：没有建立连接，或服务器无法解密上传的一部分。脱敏
  可能改写消息，所以不看消息文本。
- **连接失败先等待 2 秒，之后加倍，最长 8 秒。** 连接重置成簇出现：在一次失败后一秒内发送的请求约有
  三分之一也会失败。5xx 或本地失败会立即重试。
- **4xx 不在这里重试**，因为它可能带有调用方需要的错误码。**已开始的流从不重新发送**，因为客户端已经
  收到一部分。

### 连接与代理

`src/lib/http-client.ts` 的 `HttpClient` 基于 `node:http` 和 `node:https` 发送每个请求。它返回 `fetch`
的 Response，失败方式也与 `fetch` 相同，但空闲连接保留更久，支持代理，占用的内存和时间更少。
`src/lib/upstream-dispatcher.ts` 持有 Copilot 和 GitHub 共用的唯一客户端。

- **空闲连接保留 50 秒。** 如果只保留通常的几秒，稍作停顿后的请求就要重新做 TLS 握手。Copilot 复用了空
  闲 60 秒的连接，而空闲 120 秒的已被关闭。代价是：NAT 悄悄丢弃空闲连接时，会使一个请求失败，然后重试。
- **请求在空的异步上下文中发送**（`outsideRequests`）。socket 会保留最近一次使用它的上下文，而请求的
  上下文持有其正文，否则每个空闲连接都会让一个已结束的请求留在内存中。
- **正文最多比客户端多读 64 KiB。** 这样慢客户端会让 Copilot 放慢，而无人读取的简短错误仍会释放连接。
- **时间限制：** 打开连接（包括 TLS）10 秒，服务器无数据 300 秒。客户端慢不算无数据。
- **代理总是收到 `CONNECT` 隧道请求**，上游是 `http` 时也一样，所以代理不会缓冲流。
- **`configureUpstreamDispatcher` 只运行一次，早于第一次调用。**
- **空的 `upstreamProxy` 保持为默认值。** 该键会写入每份配置，所以 `env` 会让为其他工具设置了
  `HTTPS_PROXY` 的安装改走代理。请求失败时记录一次提示。
- **`sanitizeTransportError` 在任何代码记录错误之前清理它。** Node 会保存无法解析的回复的原始字节，而代理可能
  回显 `Proxy-Authorization`。
- **`status` 的更新检查是独立的**（`src/lib/update-check.ts` 的 `findNewerVersion`）。它在询问 npm
  之前保存时间，所以失败的检查同样要等一天。Node 无法取消连接尝试，所以检查被切断时，`status` 会结束
  自己的进程。

### Token

Copilot token 由 `src/lib/auth.ts` 的 `setupProxyAuth` 管理。

- **401，或整个正文为 `forbidden` 的 403，会刷新 token 并再发送一次。** 未过期的 token 仍可能被拒
  绝。其他 403 属于策略，原样返回。
- **所有调用方共用一次刷新。** 被拒绝的 token 及其代数用来区分迟到的拒绝和新的拒绝，即使新 token 的
  文本相同。
- **放弃等待的调用方不会取消其他调用方的刷新。** 刷新有自己的时限，`upstreamTimeoutSeconds` 为 `0`
  时也一样。
- **刷新定时器使用 `unref()`，并在任何请求之外运行。** 它们不能让命令或已完成的请求一直存活。

### 截止时间

- **一次操作只有一个截止时间**（`src/lib/deadline.ts`）：上传、目录发现、搜索和推理共用它。调用方自
  己的截止时间（例如探测的）从不重置。
- **它在完整捕获的目录就绪之后开始计时**（`RequestTrace.create`）。缓慢的磁盘不能占用上游时间。
- **客户端响应结束时释放它。** 否则定时器会让已完成的请求留在内存中。

## 错误

- **提示词超限变成 Anthropic 自己的错误**（`src/copilot/client.ts` 的 `toPromptTooLongError`），覆盖
  Copilot 的每种措辞以及它的 413。Claude Code 只在读到 `prompt is too long` 时压缩。
- **在流上，只有已知安全的消息到达客户端**：上面这条、错误的工具输入，以及
  `CopilotUnreachableError`。其他错误都用通用消息，并带上请求 ID。
- **取消的请求是 499，超过截止时间是 504。** 两者都不重试。

## 捕获与离线重放

`src/lib/request-trace.ts` 的 `RequestTrace` 记录请求。目录、上限和重放结果见
[日志与问题排查](ZH-Logging-Troubleshooting.md)。

- **记录从不改变请求。** 它按引用保留消费方读取的数据块，不多读。缓慢的磁盘或已满的队列会把捕获标为
  不完整。
- **失败捕获在请求需要它之前留在内存中。** 以下情况会写入磁盘：`keepFailureCapture` 要求保留、占用过多
  （`maxHeldResponseBytes`、`maxHeldBytes`），或关闭时（`flushCaptures`）。崩溃会丢失内存中的内容。
  完整捕获则随到随写。
- **写入第一个正文之前，先把待定的 manifest 同步到磁盘**，系统允许时也同步它所在的目录。清理会跳过无法
  读取 manifest 的捕获，否则断电之后正文会一直留下。保留的捕获先同步正文，再写最终的 manifest，后者不能把
  缺失的正文称为完整。
- **不完整的捕获从不标为完整。** 待定的 manifest 保留到最后一步，删除无异常的捕获时也一样。
- **`keepFailureCapture` 在有疑问时保留捕获。** 出现过一次的失败就算失败，不论之后发生什么。例外是同
  一路径上后来的调用已经应答的连接丢失。
- **失败从协议字段读取，从不从文本中的词语判断。** 达到 token 上限不算失败。
- **正文是原始内容，可能含有密钥。** 请求头经过允许列表，元数据中的已知凭据会被脱敏。
- **每次写入都检查目录、文件和链接数。** 清理只删除已知文件，从不删除整个目录；待定的捕获只有在
  `ESRCH` 证明所有者已退出时才删除。
- **清理等到读取配置的保留天数之后才进行。** 默认值不能删除其他设置要保留的文件。
- **捕获包含重放所需的内容**：策略、目录及其年龄，以及每个失败连接的 `delivery`。没有捕获的请求从不
  复制目录。

`src/replay.ts` 的 `replayCapture` 用当前处理器重放捕获：

- **没有网络、socket、登录或写入。** 捕获中没有的调用算作差异，base URL 也无法解析。
- **只忽略中继自己生成的 ID 和时间**（`normalizeWebSearchIds`、`withoutClock`）。provider 的 ID 必须
  一致。
- **差异只打印路径和原因，从不打印值。**

## 日志

日志由 `src/lib/log.ts` 写入。

- **一条日志是一行。** `formatLogValue` 同时需要 `compact: true` 和 `breakLength: Infinity`。对一个
  真实的四层错误，`compact: 3` 产生 10 行，`compact: 1` 产生 22 行，`true` 产生 1 行。所有日志搜索都
  依赖这一点。
- **先脱敏，再转义和截断。** 被切成一半的密钥不再匹配。控制台和文件得到相同的文本。
- **登记过的密钥在进程存活期间一直有效。** 迟到的回复仍可能重复旧 token。
- **文件在记录日志时按本地日期选定。** 轮转不需要定时器，午夜之前的条目留在当天的文件中。
- **保留策略读取文件名中的日期。** 备份和编辑器会改变 mtime。文件名没有日期的文件不属于中继，会保留。
- **一个队列按调用顺序写入**，每次最多 256 KiB，并在条目边界结束。Node 会拆分更大的写入，另一个进程
  可能插在中间。
- **只有路径能证明仍是同一个私有文件和目录时，才复用已打开的文件**（`isStillActive`）。Windows 的路
  径无法证明，所以在那里每一批都重新打开文件。
- **空闲一秒后关闭文件。** 目录中有打开的文件时，Windows 无法移动该目录。
- **写入失败从不使请求失败，日志也从不让请求留在内存中。** 写入器和控制台在请求的异步上下文之外运行
  （`outsideRequests`）。
- **控制台的一行由 `src/lib/console-log.ts` 生成**：在 CI 中是纯文本前缀，其他情况下是图标，在终端中还有颜色
  和时间。错误写入 stderr。重复的日志只计数，不再重复输出。
- **citty 是开发依赖，构建时打包进来**，并用 `src/lib/citty-colors.ts` 代替它导入的 consola。安装后
  两个包都不会加载。
- **`status` 从日志文本统计请求**（`src/lib/recent-requests.ts`）。改变措辞会破坏统计；
  `tests/integration/recent-requests.test.ts` 用真实条目检查它。

## 用量合计

- `RequestTrace.logCompletion` 为调用计价并写日志，再把 `parseCompletionLine` 读回的结果交给 `recordUsage`，所以日志与 `usage.json` 统计同一批调用。
- 只有由 `startRelay` 启动的中继才记录。请求从不等待写入：一个定时器每 5 秒加入等待中的数量，关停时再写一次。
- 写入成功后数量才离开内存，所以重启或第二个中继都不会重复或丢失调用。损坏的文件保持原样。
- `session=` 是 SHA-256 的 8 位十六进制，从不发给上游。`usage.json` 不含会话，所以 `--by session` 读取日志。
- 预算警告比较写入前后当天的费用，所以重启不会重复警告。

## 终端视图

每个命令的视图都用 `src/lib/terminal.ts` 构建。JSON 从不经过它。

- **`printableCell` 在测量、截断或填充文本之前运行。** 它先去掉隐藏字符，再去掉密钥。被切成两半或中
  间藏有隐藏字符的密钥会漏过去。
- **ID 或精确数字从不截断。** 表格会超过 80 列时，细节移到该行下方，或省略一个可选列。
- **每个状态都带标记。** 只有颜色是不够的。

## 测试

命令和 CI 矩阵见[开发指南](ZH-Development.md)。

- **每个测试进程都预载 `scripts/test-bootstrap.mjs`**，单独运行一个测试时也一样。它给进程独立的 home
  和客户端目录。没有它，测试会写入开发者真实的文件。它还把 umask 设为 022，因为中继拒绝使用组可写的
  文件夹，而有些系统默认用 002。
- **自行选择 home 的测试要在导入 `src/` 之前设置它。** `src/lib/paths.ts` 只读取一次 home。`HOME` 和
  `USERPROFILE` 都要设置，Windows 读取后者。
- **任何测试都不联系 Copilot 或 GitHub。** Copilot 是本地服务器。GitHub 调用不使用全局 `fetch`，所以
  请用 `tests/fixtures/network.ts` 的 `startFakeGitHub`、`redirectGitHubTo` 和
  `refuseExternalConnections`。
- **在第一个 `test()` 之前启动这类服务器。** `node:test` 可能在之后的顶层 `await` 期间运行 `after()`
  钩子，服务器随后会让进程一直存活。
- **测试文件不向 stdout 打印任何内容。** 运行器从那里读取结果，其他文本可能使结果丢失。bootstrap 把
  日志发往 stderr。
- **用 `tests/fixtures/logs.ts` 的 `readLogs()` 查找已记录的条目。** 午夜前刚记录的条目在前一天的文
  件中。测试写入器本身的用例固定 `Date`，而且只固定 `Date`。

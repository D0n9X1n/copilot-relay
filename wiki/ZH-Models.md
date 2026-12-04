# 选择模型及其顺序

`models:` 是非空的 Copilot ID 列表，第一项是默认模型。全新安装的配置为：

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## 选择一次，按需应用

`copilot-relay models` 列出上游目录；加上搜索词可按 ID 或显示名称查找。两种操作都不会改变选择。运行 `copilot-relay models select` 用键盘选择并排列模型，或运行 `copilot-relay models select gpt-6.2-astra claude-opus-5.5` 从指定的准确 ID 开始。空格切换选中状态。要把 `[default]` 移到另一个已勾选的模型，将光标移到该行并按 `d`，无需取消原默认项的勾选。在核对界面用 `PgUp` 和 `PgDn` 翻阅客户端详情。确认顺序和默认项后，可以只保存中继配置，也可以将所选列表应用到指定客户端。以后还可用 `copilot-relay setup` 应用已保存的列表；非交互调用请明确指定目标。见[命令](ZH-Commands.md)。

`start` 在监听前对照目录校验每个所选模型，但**只探测默认模型**，不配置客户端。用 `models --deep --model <id>` 单独验证其他模型（消耗 Copilot 用量）。`GET /v1/models` 按配置顺序公布列表；它既不是健康检查，也不是访问控制名单。

## 哪个模型回答？

对于 Messages 路由，精确匹配的 ID 优先，不区分大小写并忽略 `[1m]`。`opus` 等 Claude 系列别名匹配列表中该系列的第一项；没有匹配项时使用默认模型。其他名称仅仅包含 `opus` 并不算系列别名。端点和 effort 限制仍然适用。Responses 路由有自己的准入规则，见 [Codex](ZH-Codex.md)。

## 1M context

Claude Code 把模型 ID 末尾的 `[1m]` 理解为一百万 token 的 context 窗口。模型自身在模型目录中
的窗口至少为 1,000,000 token 时，中继加上这个后缀，无需任何配置。已知窗口更小时显示不带后缀
的 ID；窗口未知时，不会擅自添加后缀。中继调用 Copilot 前会去掉 `[1m]`。

| Copilot ID | 总 context | Claude Code 看到的 ID |
| --- | ---: | --- |
| `gpt-6.2-astra` | 1,050,000 | `gpt-6.2-astra[1m]` |
| `claude-opus-5.5` | 1,000,000 | `claude-opus-5.5[1m]` |
| `grok-4.7` | 500,000 | `grok-4.7` |

数值来自 2026-11-20 检查的模型目录。要查看你的情况，运行 `copilot-relay models` 或读取
`GET /v1/models`。

## 费用

`copilot-relay models` 显示 Copilot 模型目录中每个模型的费用：输入和输出价格，单位是每百万
token 的美元，例如 `gpt-6.2-astra` 为 `8/40`，`claude-opus-5.5` 为 `4/20`。只公布高级请求
倍率的账号显示为 `1×`、`0.33×` 或 `0×`；没有费用数据的模型显示 `–`。

## Effort 与端点

**Effort。** 模型公布的推理等级按原样发送。其他等级改为不高于它的最高公布等级；没有更低的
公布等级时，改为最低的公布等级。不公布任何等级的模型，仍会以 HTTP 400
`relay_unsupported_effort` 拒绝明确指定的 effort。

**端点。** 有些模型在目录中列出了 `/chat/completions`，但 Copilot 在那里以
`no_available_model_endpoints` 拒绝它们。如果该模型同时列出了 `/responses`，中继会把这样的
请求在 `/responses` 上重试一次。

模型可选不等于它支持每个客户端参数。例如在 Codex 的 Claude 路由上，`--output-schema` 仅作为指令发送，不强制验证；不提供托管的 `web_search`。在 Messages 上，即便自动工具选择可用，强制 `tool_choice` 也可能失败。报告问题时请写明实际模型 ID 和路由，见 [Codex](ZH-Codex.md) 与[配置说明](ZH-Configuration.md)。

## 各客户端如何显示列表

| 目标 | 显式配置后的行为 |
| --- | --- |
| Claude Code CLI | `modelPicker` 中的每一项将真实模型 ID 与目录显示名配对；标签不会改变上游身份。见 [Claude Code 选择器参考](https://code.claude.com/docs/en/settings-reference#modelpicker)。 |
| Claude 桌面版 | 网关 `inferenceModels` 只能表示兼容的 Claude 身份。setup 给出可由客户端或 MDM 手动应用的 `inferenceProvider: gateway`、`inferenceGatewayBaseUrl`、`inferenceCredentialKind: static` 和 `inferenceModels`（真实 ID 与 `labelOverride`）；密钥在客户端输入。不写私有配置，不编造 Anthropic ID。请先查看配置结果。 |
| Codex CLI 和 app | 二者共用 `config.toml` 和目录文件，使用不带后缀的真实 ID、易读名称及兼容的默认项。见 [Codex](ZH-Codex.md)。 |
| Copilot CLI | 配置中继提供方的可选模型，不替换其他提供方；环境变量可以覆盖文件设置。 |
| Copilot app | 在应用内添加 BYOK 提供方后，模型发现会读取中继列表。没有公开写入接口时，setup 提供手动步骤，不修改私有存储。见 [Copilot app 与 CLI](ZH-Copilot-App.md)。 |

按上例窗口，Claude CLI 选择器对应以下字段（仅为节选，不要用它覆盖整个设置文件）：

```json
{
  "model": "gpt-6.2-astra[1m]",
  "modelPicker": {
    "replaceBuiltInOptions": true,
    "options": [
      { "model": "gpt-6.2-astra[1m]", "label": "GPT-6.2 Astra" },
      { "model": "claude-opus-5.5[1m]", "label": "Claude Opus 5.5" }
    ]
  }
}
```

### 验证范围

使用隔离的主目录，Claude Code CLI **2.1.332** 与 Copilot CLI **1.0.119** 都显示了所选模型的目录标签。选中非 Claude 测试模型后，Claude Code 通过 `/v1/messages`、Copilot CLI 通过 `/v1/responses` 把真实 ID 发到了本地模拟端点。Claude Code 保留 **Default**；Copilot CLI 还显示不可用的内置项。此检查验证了 CLI 的选择及请求身份，**不证明真实 Copilot 接受该请求**。本次未运行 Codex 可执行文件或 Claude、Codex、Copilot 三款桌面应用。

应用设置后重新打开客户端。成功写入文件不代表正在运行的选择器已经加载它，也不能证明模型接受所有请求参数。Anthropic 不支持通过网关运行非 Claude 模型；见 [LLM gateway](https://code.claude.com/docs/en/llm-gateway)。

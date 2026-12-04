# 为每个客户端选择模型

Claude Code 默认使用 `gptModel` 和 `opusModel`。需要更多选择时，可将 `geminiModel`、`grokModel` 或两者设为 Copilot 模型 ID。这两个可选槽位不改变 Codex 或桌面应用的设置。其他配置项见[配置说明](ZH-Configuration.md)。

## Claude 请求如何选择槽位

```yaml
gptModel: gpt-6.2-astra
opusModel: claude-opus-5.5
geminiModel:
grokModel:
```

中继匹配请求名称时忽略首尾空白、大小写和 `[1m]` 标记，按下表顺序采用首条匹配规则：

| 请求中的模型名 | 使用的槽位 |
| --- | --- |
| 与配置的 ID 完全匹配 | 依次检查 `opusModel`、`gptModel`、`geminiModel`、`grokModel`，取第一个匹配项 |
| 包含 `opus` | `opusModel` |
| 包含 `gemini` 且已启用该槽位 | `geminiModel` |
| 包含 `grok` 且已启用该槽位 | `grokModel` |
| 其他名称，包括 `sonnet` 和 `haiku` | `gptModel` |

- 若设置 `gptModel: grok-4.6` 和 `grokModel: grok-4.7`，请求 `grok-4.6` 仍精确匹配原 ID，请求 `grok` 则使用 `grok-4.7`。若 `grokModel` 留空，即使目录列出 Grok 模型，`grok` 关键词也不起作用。
- `GET /v1/models` 依次列出 GPT、Opus 以及已启用的 Gemini 和 Grok 槽位。多个槽位使用同一个 ID 时，只列出第一项。
- 该规则适用于 Claude Code 的路由（`POST /v1/messages` 和 `/v1/messages/count_tokens`）。
  Codex 的路由 `POST /v1/responses` 保留自己的规则；见 [Codex](ZH-Codex.md)。
- 槽位修改对新请求和 `GET /v1/models` 生效；处理中的请求仍使用原模型。Codex 只列出 GPT 和 Opus 槽位，更新该列表需要重启中继。
- 全新安装从 `gptModel: gpt-6.2-astra` 开始。已有的 `config.yaml` 保留它自己的值。

## 设置上游模型 ID

`copilot-relay models` 列出你的 Copilot 账号可用的每个模型，以及它的费用和 context 窗口：

```text
copilot-relay models
```

将每个已启用的槽位设为所需的上游模型 ID。启动时只检查和探测 `gptModel` 和 `opusModel`；目录缺少其中任何一个，启动就会停止。可选值缺失、为空或只有空白时，该槽位不启用。如果值仅由 `[1m]` 标记组成，就没有可用的模型 ID。中继不会在 `GET /v1/models` 中列出它，CLI 设置也不会将它添加到模型选择器。请求该槽位会报错，不会联系 Copilot。若 Copilot 拒绝已启用的可选模型，请求会报错并指明模型 ID，不会改用 GPT，也不会停止中继。

旧版本写入的配置中可能还有一行 `models:`。它不起任何作用，也不会检查它的值；可以删除。

## 1M context

Claude Code 把模型 ID 末尾的 `[1m]` 理解为一百万 token 的 context 窗口。槽位自己在模型目录中
的窗口至少为 1,000,000 token 时，中继加上这个后缀，无需任何配置。已知窗口更小时显示不带后缀
的 ID；窗口未知时，配置中的 ID 按原样保留。中继调用 Copilot 前会去掉 `[1m]`。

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

## Claude Code CLI

`claudeSetup` 和 `copilot-relay setup claude-code-cli` 会把中继地址、token 和预算写入
`~/.claude/settings.json`；尚未选择模型时，还把 `model` 设为 Claude Code 看到的 `gptModel`。
Claude Code 自己的模型选择器别名随后遵循上面的规则：Opus 到达 `opusModel`，Sonnet 和 Haiku
到达 `gptModel`。

启用可选槽位后，CLI 设置会把尚未列出的完整 ID 追加到 `modelPicker.options`。已有选项的标签、顺序、默认选择和模型覆盖值均保留，包括 Sonnet、Haiku 和子代理设置。设置过程不会清理旧选项。未启用可选槽位时，选择器保持原样。

要在 `/model` 中按各自的名称显示 GPT 和 Opus，请在用户级 `~/.claude/settings.json` 中添加
`modelPicker`（Claude Code 2.1.242 或更新版本），并保留中继连接和其他所有设置：

```json
{
  "modelPicker": {
    "options": [
      { "model": "opus[1m]", "label": "Opus" },
      { "model": "gpt-6.2-astra[1m]", "label": "GPT-6.2 Astra", "behavesAs": "claude-sonnet-5" }
    ],
    "replaceBuiltInOptions": true
  },
  "env": {
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus-5.5[1m]"
  }
}
```

- `model` 按原样发送，所以请使用 Claude Code 看到的 ID，中继显示 `[1m]` 的就带上 `[1m]`。
  `ANTHROPIC_DEFAULT_OPUS_MODEL` 让 `opus[1m]` 指向 `opusModel` 的 1M 版本。
- `behavesAs`（Claude Code 2.1.257 或更新版本）取你的 Claude Code 版本已经认识的模型 ID，
  例如 `claude-sonnet-5`。
- `replaceBuiltInOptions: true` 只显示这些行以及 **Default**。

见 [modelPicker 参考](https://code.claude.com/docs/en/settings-reference#modelpicker)
和[模型配置](https://code.claude.com/docs/en/model-config)。Anthropic 不支持通过网关把
Claude Code 路由到非 Claude 模型；见 [LLM gateway](https://code.claude.com/docs/en/llm-gateway)。

## Claude Code app

`copilot-relay setup claude-code-app` 把 `opusModel` 作为 app 的 Opus 档位，把 `gptModel`
作为 Sonnet 档位；见[命令](ZH-Commands.md)。

## Codex

`start` 时的 `codexSetup`，以及 `copilot-relay setup codex-cli codex-app`，会把两个槽位写入
`~/.copilot-relay/codex-models.json`，使用不带 `[1m]` 的 Copilot ID，`gptModel` 排在第一位
作为默认。Codex 当前选择的模型如果是其中之一，会被保留；否则改为 `gptModel`。Codex 仍可指定
Copilot 模型目录列出的其他任何模型。见 [Codex](ZH-Codex.md)。

## Copilot app 与 Copilot CLI

按照 [GitHub Copilot app 与 Copilot CLI](ZH-Copilot-App.md) 的说明把中继添加为自定义提供方，
为每个槽位添加一个模型条目，使用不带 `[1m]` 的 Copilot ID。对于 Copilot CLI，把
`COPILOT_MODEL` 设为任一槽位，或用 `/model` 切换。

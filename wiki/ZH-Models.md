# 选择模型及其顺序

[English](EN-Models.md)

`models:` 是非空的 Copilot ID 列表，第一项是默认模型。全新安装的配置为：

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## 选择一次，按需应用

`copilot-relay models` 列出上游目录；加上搜索词可按 ID 或显示名称查找。两种操作都不会改变选择。运行 `copilot-relay models select` 用键盘选择并排列模型，或运行 `copilot-relay models select gpt-6.2-astra claude-opus-5.5` 从指定的准确 ID 开始。空格切换选中状态。要把 `[default]` 移到另一个已勾选的模型，将光标移到该行并按 `d`，无需取消原默认项的勾选。在核对界面用 `PgUp` 和 `PgDn` 翻阅客户端详情。确认顺序和默认项后，可以只保存中继配置，也可以将所选列表应用到指定客户端。以后还可用 `copilot-relay setup` 应用已保存的列表；非交互调用请明确指定目标。见[命令](ZH-Commands.md)。

**我选了哪些客户端？** 打开完整选择器中的 **Choose clients**，即可核对上次确认的客户端。选择 **Save and apply** 会记住这些选择。`copilot-relay setup codex-cli` 之类的命令只影响点名的目标，不会取消其他客户端的选择。取消操作或选择 **Save only** 都不会改变记住的客户端。运行 `copilot-relay status` 可检查所选客户端的文件，其他客户端会单独列出。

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

Codex CLI 和 Codex app 请参阅[配置 Codex](ZH-Codex.md)；Copilot CLI 和 GitHub Copilot app 请参阅[提供方指南](ZH-Copilot-App.md)。请按客户端选择对应章节：CLI 的提供方文件不会配置 app。

### Claude Code CLI

1. 运行 `copilot-relay setup claude-code-cli`，核对模型后选择 **Save and apply**。setup 的目标是 `$CLAUDE_CONFIG_DIR/settings.json`（通常为 `~/.claude/settings.json`），不会启动中继。
2. 确认中继正在运行，重新启动 `claude` 并输入 `/model`，根据名称和上下文大小选择已保存的模型。自动生成的副标题以 **Via Copilot Relay** 开头；目录提供价格或高级请求倍率时，副标题也会显示这些信息。如果为同一个模型设置过自定义说明，则可能显示该说明。首个兼容 ID 是保存的默认项，列表中还可能出现 **Default**。标签和副标题不会改变上游 ID。
3. 如果结果为 `overridden`，运行 `copilot-relay setup claude-code-cli --details` 查看有冲突的设置名称。重试前检查所列的 shell 或设置文件覆盖项，不要复制其他提供方的凭据。若未检测到配置目录，可先打开一次 Claude Code；如确实要在首次启动前配置，可显式使用 `--force`。

按上例的窗口和价格，[选择器字段](https://code.claude.com/docs/en/settings-reference#modelpicker)如下（仅为节选，不要用它覆盖整个设置文件）：

```json
{
  "model": "gpt-6.2-astra[1m]",
  "modelPicker": {
    "replaceBuiltInOptions": true,
    "options": [
      { "model": "gpt-6.2-astra[1m]", "label": "GPT-6.2 Astra (1M context)", "description": "Via Copilot Relay · $8 input / $40 output per 1M tokens" },
      { "model": "claude-opus-5.5[1m]", "label": "Claude Opus 5.5 (1M context)", "description": "Via Copilot Relay · $4 input / $20 output per 1M tokens" }
    ]
  }
}
```

### Claude Desktop

1. 运行 `copilot-relay setup claude-code-app` 并确认 **Save and apply**。至少选中一个兼容 Claude 模型时，`manual: Ready to import` 表示文件已准备好，**不代表桌面版已配置**。复制输出中位于 `~/.copilot-relay/imports/` 下的文件路径。即使没有检测到配置目录，点名配置也能准备可移植的导入文件；这不会安装桌面版，也不修改其私有设置。
2. 在 Claude Desktop 中选择 **Import configuration** 并选取该文件，然后选择 **Apply Changes → Relaunch now**。确认中继正在运行，重新打开模型列表，在新对话中试用所选模型。完成后删除导入文件。它含有中继 `apiKey`（未设置时为占位值），不要分享或粘贴文件内容。

v2 导入文件使用不带 `/v1` 的中继网关地址；`models.list` 只包含兼容的 Claude ID。如果所选 ID 均不兼容，请选择兼容的 Claude 模型或改用其他客户端，不要把 GPT 改名冒充 Claude。

### 验证范围

在隔离的主目录中，Claude Code CLI **2.1.332** 为 `Atlas Preview (1M context)` 显示目录中的输入和输出价格（美元／百万 token），为 `Birch Standard (200K context)` 显示 `1.5×` 高级请求倍率副标题。在 `/model` 中分别选中后，本地 `/v1/messages` 模拟服务收到的都是准确的原始 ID；只有选中 1M 模型时才会发送 1M beta 请求头。这里的模型和价格都是测试数据，不验证 Copilot 的实际计费或在线模型访问权限。

Copilot CLI **1.0.119** 也显示了所选模型的目录标签；选中非 Claude 测试模型后，本地 `/v1/responses` 模拟服务收到了它的真实 ID。Claude Code 保留 **Default**；Copilot CLI 还显示不可用的内置项。这些 CLI 检查没有运行 Codex 可执行文件或 Claude、Codex、Copilot 三款桌面应用。

应用设置后重新打开客户端。成功写入文件不代表正在运行的选择器已经加载它，也不能证明模型接受所有请求参数。Anthropic 不支持通过网关运行非 Claude 模型；见 [LLM gateway](https://code.claude.com/docs/en/llm-gateway)。

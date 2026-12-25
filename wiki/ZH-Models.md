# 选择模型及其顺序

[English](EN-Models.md)

`config.yaml` 中的 `models:` 是一个有序的 Copilot 模型 ID 列表，第一项是默认模型。全新安装使用：

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## 选择一次，按需应用

1. 运行 `copilot-relay models` 查看 Copilot 提供哪些模型。加一个词可以搜索。
2. 运行 `copilot-relay models select` 进行选择。空格勾选一行，`d` 把已勾选的行设为 `[default]`，
   `PgUp` 和 `PgDn` 翻阅核对界面。
3. 选择 **Save only** 只修改中继；选择 **Save and apply** 还会写入你选定的客户端。以后可用
   `copilot-relay setup` 应用已保存的列表。
4. **Choose clients** 显示你上次确认的客户端，`copilot-relay status` 检查它们的文件。点名其中一个，
   例如 `copilot-relay setup codex-cli`，不会改变这个选择。

全部选项见[命令](ZH-Commands.md)。`start` 对照目录检查每个 ID，但**只测试默认模型**，
也从不写客户端设置。用 `copilot-relay models --deep --model <id>` 测试其他模型，这会消耗一些配额。

## 哪个模型回答？

请求指明的那个，否则没有。名称必须是已选 ID；首尾空白、大小写和 `[1m]` 不影响匹配。
其他名称或缺少名称都会得到 HTTP 400。没有别名，也不会回退到默认模型。`GET /v1/models` 列出所选模型。

Claude Code 的后台工作也遵守这条规则，例如标题和快速探索。setup 用 `ANTHROPIC_DEFAULT_HAIKU_MODEL`
让它使用所选模型中最便宜的一个，并保留你自己设置的值。它从不设置 `CLAUDE_CODE_SUBAGENT_MODEL`，
也不设置已弃用的 `ANTHROPIC_SMALL_FAST_MODEL`。如果你设置了其中之一，请把它的模型加入 `models`。
`webSearchBackend` 可以指定列表之外的模型；客户端仍然不能请求它。

## 1M context

Claude Code 把 ID 末尾的 `[1m]` 理解为一百万 token 的 context 窗口。目录给出的窗口至少为 1,000,000
token 时，中继会加上它，并在调用 Copilot 之前去掉。2026-11-20 时两个默认模型都符合：`gpt-6.2-astra`
为 1,050,000 token，`claude-opus-5.5` 为 1,000,000。`grok-4.7` 为 500,000，保持原 ID。

## 费用、effort 与端点

- **费用。** `copilot-relay models` 显示每百万 token 的输入和输出价格（美元，如 `$8/$40`）、
  高级请求倍率（如 `0.33×`），目录两者都没有时显示 `–`。
- **Effort。** 模型不提供的等级会改为它提供的下一个更低等级，没有更低的就用最低等级。
  没有任何等级的模型会以 `relay_unsupported_effort` 拒绝明确指定的 effort。
- **端点。** 由目录决定。模型仍可能拒绝某个客户端功能，例如强制的 `tool_choice`，
  见[配置说明](ZH-Configuration.md)和 [Codex](ZH-Codex.md)。

## 各客户端如何显示列表

Codex 见 [Codex](ZH-Codex.md)，Copilot 见 [Copilot app 与 CLI](ZH-Copilot-App.md)。

### Claude Code CLI

想先试用，运行 `copilot-relay launch claude`。它只给这一次会话使用这些设置，不保存任何内容。
要让每次会话都使用：

1. 运行 `copilot-relay setup claude-code-cli`，选择 **Save and apply**。它写入
   `$CLAUDE_CONFIG_DIR/settings.json`，通常是 `~/.claude/settings.json`。如果 Claude Code
   从未在这台机器上运行，先打开一次，或加上 `--force`。
2. 在中继运行时重新启动 `claude`，输入 `/model`。条目会显示 **Via Copilot Relay** 和费用，
   除非你写过自己的说明。列表中还可能出现 **Default**。
3. 如果结果是 `overridden`，加上 `--details` 查看是哪个 shell 或设置值优先。

setup 会写入这些[选择器字段](https://code.claude.com/docs/en/settings-reference#modelpicker)。
这只是节选，不要用它替换你的文件：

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

1. 运行 `copilot-relay setup claude-code-app`，选择 **Save and apply**。`manual: Ready to import`
   表示 `~/.copilot-relay/imports/` 下的文件已准备好，**不表示** Desktop 已配置。
2. 在 Claude Desktop 中选择 **Import configuration** 和该文件，再选择
   **Apply Changes → Relaunch now**。之后删除该文件：它含有你的中继 `apiKey`，绝不要分享。
3. 文件中的 `models.list` 只有 Desktop 接受的 Claude 模型。把 GPT 模型改名没有用。

### 验证范围

使用虚构的模型时，Claude Code CLI **2.1.332** 显示了带价格的 `Atlas Preview (1M context)` 和带
`1.5×` 的 `Birch Standard (200K context)`。每次选择都把准确的 ID 发给模拟的 `/v1/messages`，只有 1M
的那个发送了 1M beta 请求头。Copilot CLI **1.0.119** 把正确的 ID 发给了模拟的 `/v1/responses`。
这不检查计费、真实的模型访问权限、Codex CLI 或各桌面应用。Anthropic
不支持通过[网关](https://code.claude.com/docs/en/llm-gateway)使用非 Claude 模型。

# Choose and order models

[中文](ZH-Models.md)

`models:` in `config.yaml` is an ordered list of Copilot IDs, the default first. A new install uses:

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## Choose once, apply where needed

1. Run `copilot-relay models` to see what Copilot offers. Add a word to search.
2. Run `copilot-relay models select` to choose. Space checks a row, `d` makes a checked row the
   `[default]`, and `PgUp` and `PgDn` page through the review.
3. Choose **Save only** to change just the relay, or **Save and apply** to also write the clients
   you picked. `copilot-relay setup` applies the saved list later.
4. **Choose clients** shows the clients you confirmed last, and `copilot-relay status` checks their
   files. Naming one, as in `copilot-relay setup codex-cli`, does not change that choice.

All options are in [Commands](EN-Commands.md). `start` checks every ID against the catalog but tests
**only the default**, and never writes client settings. Test another with
`copilot-relay models --deep --model <id>`, which uses some of your quota.

## Which model answers?

The one the request names, or none. The name must be a selected ID; spaces around it, upper or lower
case and `[1m]` do not matter. Any other or missing name gets HTTP 400, with no alias and no
fallback to the default. `GET /v1/models` lists the selection.

This also holds for Claude Code's background work, such as titles and quick exploration. Setup points
it at your cheapest selected model with `ANTHROPIC_DEFAULT_HAIKU_MODEL`, and keeps a value you set
yourself. It never sets `CLAUDE_CODE_SUBAGENT_MODEL`, nor the deprecated
`ANTHROPIC_SMALL_FAST_MODEL`. If you set one of these, add its model to `models`. `webSearchBackend`
may name a model outside the list; clients still cannot request it.

## 1M context

Claude Code reads `[1m]` at the end of an ID as a context window of one million tokens. The relay
adds it when the catalog gives the model at least 1,000,000 tokens, and removes it before it calls
Copilot. On 2026-11-20 both default models qualified, with 1,050,000 tokens for `gpt-6.2-astra` and
1,000,000 for `claude-opus-5.5`. `grok-4.7`, with 500,000, keeps its plain ID.

## Cost, effort and endpoint

- **Cost.** `copilot-relay models` shows the input and output price in USD per million tokens
  (`$8/$40`), a premium-request multiplier (`0.33×`), or `–` when the catalog has neither.
- **Effort.** A level the model does not offer becomes the next lower one it does, or its lowest. A
  model with no levels refuses an explicit effort with `relay_unsupported_effort`.
- **Endpoint.** The catalog decides it. A model can still refuse a client feature, such as a forced
  `tool_choice`; see [Configuration](EN-Configuration.md) and [Codex](EN-Codex.md).

## How clients see the selection

For Codex see [Codex](EN-Codex.md). For Copilot see [Copilot app and CLI](EN-Copilot-App.md).

### Claude Code CLI

To try it first, run `copilot-relay launch claude`. It gives one session these settings and saves
nothing. To set up every session:

1. Run `copilot-relay setup claude-code-cli` and choose **Save and apply**. It writes
   `$CLAUDE_CONFIG_DIR/settings.json`, normally `~/.claude/settings.json`. If Claude Code never ran
   here, open it once or add `--force`.
2. With the relay running, restart `claude` and enter `/model`. Entries say **Via Copilot Relay**
   and the cost, unless you wrote your own description. **Default** may also appear.
3. If the result is `overridden`, add `--details` to see which shell or settings value wins.

Setup writes these [picker fields](https://code.claude.com/docs/en/settings-reference#modelpicker).
This is an excerpt; do not replace your file with it:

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

1. Run `copilot-relay setup claude-code-app`, then **Save and apply**. `manual: Ready to import`
   means a file is ready under `~/.copilot-relay/imports/`, **not** that Desktop is set up.
2. In Claude Desktop, choose **Import configuration**, that file, then
   **Apply Changes → Relaunch now**. Delete the file afterwards: it holds your relay `apiKey`, so
   never share it.
3. The file's `models.list` has only Claude models that Desktop accepts. Renaming a GPT model does
   not help.

### What was verified

With made-up models, Claude Code CLI **2.1.332** showed `Atlas Preview (1M context)` with prices and
`Birch Standard (200K context)` with `1.5×`. Each choice sent its exact ID to a mock `/v1/messages`,
and only the 1M one sent the 1M beta header. Copilot CLI **1.0.119** sent the right ID to a mock
`/v1/responses`. This does not check billing, real model access, the Codex CLI or the desktop apps.
Anthropic does not support non-Claude models through a
[gateway](https://code.claude.com/docs/en/llm-gateway).

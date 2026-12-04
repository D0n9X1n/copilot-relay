# Choose and order models

`models:` is a nonempty list of Copilot IDs. The first is the default. Fresh installs use:

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## Choose once, apply where needed

`copilot-relay models` lists the upstream catalog; add search words to find an ID or display name. Neither changes your selection. Run `copilot-relay models select` to choose and order models with the keyboard, or `copilot-relay models select gpt-6.2-astra claude-opus-5.5` to start with exact IDs. Space toggles a row. To move `[default]` to another checked model without unchecking the current one, focus that row and press `d`. In the review, `PgUp` and `PgDn` page through client details. Save just the relay configuration, or apply the selection to chosen clients. `copilot-relay setup` can apply the saved list later; name targets explicitly for a noninteractive invocation. See [Commands](EN-Commands.md).

`start` checks every selection against the catalog and probes **only the default** before listening. It does not configure clients. Use `models --deep --model <id>` to test another model (consumes Copilot usage). `GET /v1/models` advertises the selection in order; it is not a health probe or an access-control list.

## Which model answers?

On the Messages routes an exact ID wins, ignoring case and `[1m]`. A Claude family alias such as `opus` uses the first selected member of that family, or the default if none matches. An unrelated name containing `opus` does not count as a family alias. Endpoint and effort constraints still apply. The Responses route has its own admission rules; see [Codex](EN-Codex.md).

## 1M context

Claude Code reads `[1m]` at the end of a model ID as a one-million-token context
window. The relay adds it to a model whose catalog window is at least 1,000,000
tokens; nothing is configured. A smaller known window shows the plain ID, and an
unknown window does not justify adding a suffix. The relay strips `[1m]` before
calling Copilot.

| Copilot ID | Total context | Claude Code sees |
| --- | ---: | --- |
| `gpt-6.2-astra` | 1,050,000 | `gpt-6.2-astra[1m]` |
| `claude-opus-5.5` | 1,000,000 | `claude-opus-5.5[1m]` |
| `grok-4.7` | 500,000 | `grok-4.7` |

Values from the catalog checked on 2026-11-20. To check yours, run
`copilot-relay models` or read `GET /v1/models`.

## Cost

`copilot-relay models` shows each model's cost from Copilot's catalog: the input and
output price in USD per million tokens, such as `8/40` for `gpt-6.2-astra` and
`4/20` for `claude-opus-5.5`. An account that reports only a premium-request
multiplier shows it as `1×`, `0.33×` or `0×`; a model with no cost data shows `–`.

## Effort and endpoint

**Effort.** A reasoning effort the model advertises is sent as is. Any other level
becomes the highest advertised level at or below it, or the lowest advertised level
when none is below. A model that advertises no levels still rejects an explicit
effort with HTTP 400 `relay_unsupported_effort`.

**Endpoint.** Some models list `/chat/completions` in the catalog but Copilot refuses
them there with `no_available_model_endpoints`. When the model also lists
`/responses`, the relay retries such a request once on `/responses`.

A selectable model is not a promise that every client flag works. For example, on Codex’s Claude route `--output-schema` is sent as an instruction, not enforced, and hosted `web_search` is not provided. On Messages, a forced `tool_choice` can fail even when automatic tool use succeeds. Use the actual model ID and route when reporting a failure; see [Codex](EN-Codex.md) and [Configuration](EN-Configuration.md).

## How clients see the selection

| Target | What to expect after explicit setup |
| --- | --- |
| Claude Code CLI | `modelPicker` rows pair the real model ID with its catalog label. A picker label does not change the upstream identity. See the [Claude Code picker reference](https://code.claude.com/docs/en/settings-reference#modelpicker). |
| Claude desktop | Gateway `inferenceModels` can represent only compatible Claude identities. Setup provides manual settings for the client or MDM: `inferenceProvider: gateway`, `inferenceGatewayBaseUrl`, `inferenceCredentialKind: static`, and `inferenceModels` with real IDs and `labelOverride`. Enter the key in the client. No private profile write or invented Anthropic ID. Read the result before relying on a choice. |
| Codex CLI and app | Both use the same `config.toml` and catalog, with plain wire IDs, friendly names and an eligible default. See [Codex](EN-Codex.md). |
| Copilot CLI | Setup configures the relay provider’s selectable models, without replacing unrelated providers. Environment settings can override the file. |
| Copilot app | Add a BYOK provider through the app; model discovery reads the relay list. Where there is no public writer, setup gives manual instructions rather than editing private storage. See [Copilot app and CLI](EN-Copilot-App.md). |

With the example limits above, the Claude CLI picker fields look like this (an excerpt, not a file to overwrite your settings with):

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

### What was verified

In isolated homes, Claude Code CLI **2.1.332** and Copilot CLI **1.0.119** both displayed the selected catalog labels. Selecting a non-Claude test model sent its real ID to a local mock: `/v1/messages` from Claude Code and `/v1/responses` from Copilot CLI. Claude Code retained **Default**; Copilot CLI also displayed unavailable built-ins. These checks cover CLI selection and request identity, **not** live Copilot acceptance. The Codex binary and the Claude, Codex and Copilot desktop apps were not exercised in this check.

Reopen the client after applying settings. A successful file write is not evidence that a running picker has loaded it or that a model accepts every request flag. Anthropic does not support non-Claude models through a gateway; see [LLM gateway](https://code.claude.com/docs/en/llm-gateway).

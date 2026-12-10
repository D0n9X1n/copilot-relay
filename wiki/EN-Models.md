# Choose and order models

[中文](ZH-Models.md)

`models:` is a nonempty list of Copilot IDs. The first is the default. Fresh installs use:

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## Choose once, apply where needed

`copilot-relay models` lists the upstream catalog; add search words to find an ID or display name. Neither changes your selection. Run `copilot-relay models select` to choose and order models with the keyboard, or `copilot-relay models select gpt-6.2-astra claude-opus-5.5` to start with exact IDs. Space toggles a row. Checked rows show their selection order: `#1 [default]`, `#2`, `#3`, and so on. Filtering keeps these global numbers; toggling or promoting a model updates them. Unchecked rows have no number. After removing the default, the remaining rows are numbered without `[default]` until a new default is chosen. To move `[default]` to another checked model without unchecking the current one, focus that row and press `d`. In the review, `PgUp` and `PgDn` page through client details. Save just the relay configuration, or apply the selection to chosen clients. `copilot-relay setup` can apply the saved list later; name targets explicitly for a noninteractive invocation. See [Commands](EN-Commands.md).

**Which clients did I choose?** Open **Choose clients** in the full picker to review your last confirmed setup choices. **Save and apply** remembers those choices. A named command such as `copilot-relay setup codex-cli` affects only its named scope; it does not deselect your other clients. Cancelling or choosing **Save only** leaves the remembered client choices alone. Run `copilot-relay status` to check the picked clients’ files; the remaining clients are listed separately.

`start` checks every selection against the catalog and probes **only the default** before listening. It does not configure clients. Use `models --deep --model <id>` to test another model (consumes Copilot usage). `GET /v1/models` advertises the selection in order; it reflects the client allowlist, but is not a health probe.

## Which model answers?

`models` is the client model allowlist for Messages, token counting, and Responses. Requests must name an exact selected ID after trimming surrounding whitespace, ignoring case, and removing every `[1m]`. These are spelling normalizations only; the upstream receives the catalog's canonical casing. Missing, null, non-string, empty, and unselected models return HTTP 400 before request-triggered discovery, inference, tokenization, or SSE starts. There is no family alias, unselected-version match, catalog-only admission, default fallback, or implicit `codex-auto-review` exception. A bare name is accepted only if it is literally selected; normal configuration uses actual catalog IDs. Endpoint and effort constraints still apply. See [Codex](EN-Codex.md) for Responses errors.

This intentionally breaks clients that relied on remapping. The first selection remains the setup/preflight default, not a substitute for an invalid request. Claude Code background title, Explore, Haiku, and subagent requests must also use explicitly selected IDs or receive HTTP 400. Setup does not set `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, or `CLAUDE_CODE_SUBAGENT_MODEL`. Align the client's requested IDs or the relay's `models` list yourself; the relay does not silently change setup or environment settings.

An explicit operator-configured `webSearchBackend` is independent of the client allowlist. Internal deep probes temporarily select their target ID and restore the previous selection; clients cannot use that as a bypass.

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

For Codex CLI or the Codex app, follow [Set up Codex](EN-Codex.md). For Copilot CLI or the GitHub Copilot app, follow the [provider guide](EN-Copilot-App.md). Use the section for your client: the CLI’s provider file does not configure the app.

### Claude Code CLI

1. Run `copilot-relay setup claude-code-cli`. Review the selection and choose **Save and apply**. Setup targets `$CLAUDE_CONFIG_DIR/settings.json` (normally `~/.claude/settings.json`). It does not start the relay.
2. With the relay running, restart `claude` and enter `/model`. Choose the saved model by name and context size. A generated subtitle starts with **Via Copilot Relay** and includes prices or a premium-request multiplier if the catalog supplies them. A custom description for the same model can appear instead. The first eligible ID is the saved default; **Default** may also appear. The label and subtitle do not change the upstream ID.
3. If the result is `overridden`, inspect `copilot-relay setup claude-code-cli --details` for the names of conflicting settings. Check the named shell or settings-file overrides before retrying; do not copy credentials from another provider. If no profile is detected, open Claude Code once or deliberately use `--force` to set it up before first launch.

With the example limits and prices above, the [picker fields](https://code.claude.com/docs/en/settings-reference#modelpicker) look like this (an excerpt, not a settings file to overwrite yours with):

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

1. Run `copilot-relay setup claude-code-app` and confirm **Save and apply**. With at least one compatible Claude model, `manual: Ready to import` means the file is ready, **not** that Desktop is configured. Copy its printed path under `~/.copilot-relay/imports/`. A named setup can prepare a portable import even if no profile is detected; it does not install Desktop or edit its private settings.
2. In Claude Desktop, choose **Import configuration**, select that file, then choose **Apply Changes → Relaunch now**. With the relay running, open the model picker and try the model in a new chat. Delete the import file when finished. It contains your relay `apiKey` (or a placeholder if unset); never share or paste its contents.

The v2 import sets the gateway to the bare relay address, without `/v1`. Its `models.list` contains only compatible Claude IDs. If no selected ID qualifies, choose a compatible Claude model or use a different client; renaming GPT to look like Claude will not work.

### What was verified

In an isolated home, Claude Code CLI **2.1.332** showed `Atlas Preview (1M context)` with catalog input/output prices in USD per million tokens, and `Birch Standard (200K context)` with a `1.5×` premium-request subtitle. Selecting each in `/model` sent its exact base ID to a local `/v1/messages` mock. Only the 1M selection sent the 1M beta header. These were synthetic models and prices: the check did not verify Copilot billing or live model access.

Copilot CLI **1.0.119** also showed the selected catalog labels; choosing a non-Claude test model sent its real ID to a local `/v1/responses` mock. Claude Code retained **Default**; Copilot CLI also displayed unavailable built-ins. These CLI checks did not exercise the Codex binary or the Claude, Codex or Copilot desktop apps.

Reopen the client after applying settings. A successful file write is not evidence that a running picker has loaded it or that a model accepts every request flag. Anthropic does not support non-Claude models through a gateway; see [LLM gateway](https://code.claude.com/docs/en/llm-gateway).

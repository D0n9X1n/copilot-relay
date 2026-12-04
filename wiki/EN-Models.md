# Choose models for each agent

Claude Code uses `gptModel` and `opusModel` by default. To add another choice, set `geminiModel`, `grokModel`, or both to a Copilot model ID. These optional slots do not change Codex or desktop setup. See [Configuration](EN-Configuration.md) for the other keys.

## How Claude requests select a slot

```yaml
gptModel: gpt-6.2-astra
opusModel: claude-opus-5.5
geminiModel:
grokModel:
```

The relay ignores surrounding whitespace, case and `[1m]` markers when matching the request. The first matching rule wins:

| Requested model name | Slot |
| --- | --- |
| Exact configured ID | First match in `opusModel`, `gptModel`, `geminiModel`, `grokModel` order |
| Contains `opus` | `opusModel` |
| Contains `gemini` and the slot is enabled | `geminiModel` |
| Contains `grok` and the slot is enabled | `grokModel` |
| Anything else, including `sonnet` and `haiku` | `gptModel` |

- With `gptModel: grok-4.6` and `grokModel: grok-4.7`, `grok-4.6` keeps its exact match and `grok` selects `grok-4.7`. With `grokModel` blank, the Grok keyword has no effect, even if the catalog lists Grok models.
- `GET /v1/models` lists GPT, Opus, then enabled Gemini and Grok slots. If slots share an ID, only the first entry appears.
- The rule applies to Claude Code's routes (`POST /v1/messages` and
  `/v1/messages/count_tokens`). Codex's route, `POST /v1/responses`, keeps its own
  rule; see [Codex](EN-Codex.md).
- Slot changes apply to new requests and `GET /v1/models`. An in-flight request keeps its model. Restart the relay to update the Codex list, which uses only GPT and Opus.
- A fresh install starts with `gptModel: gpt-6.2-astra`. An existing `config.yaml`
  keeps its own value.

## Set the upstream IDs

`copilot-relay models` lists every model your Copilot account can use, with its cost
and context window:

```text
copilot-relay models
```

Set each enabled slot to the exact upstream ID you want. Startup checks and probes only `gptModel` and `opusModel` and stops if either is missing. A missing or blank optional value disables its slot. A value made up of `[1m]` markers has no model ID. The relay omits it from `GET /v1/models`, and CLI setup does not add it to the picker. A request for that slot fails without contacting Copilot. If Copilot rejects an enabled optional model, the request reports the model ID; it does not retry on GPT or stop the relay.

A config written by an earlier release may still have a `models:` line. It has no
effect and its value is not checked; you can delete it.

## 1M context

Claude Code reads `[1m]` at the end of a model ID as a one-million-token context
window. The relay adds it to a slot whose own catalog window is at least 1,000,000
tokens; nothing is configured. A smaller known window shows the plain ID, and an
unknown window leaves the configured ID as written. The relay strips `[1m]` before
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

## Claude Code CLI

`claudeSetup` and `copilot-relay setup claude-code-cli` write the relay's address,
token and budgets to `~/.claude/settings.json`, and set `model` to `gptModel` as
Claude Code sees it when no model is chosen yet. Claude Code's own picker aliases
then follow the rule above: Opus reaches `opusModel`, Sonnet and Haiku reach
`gptModel`.

When you enable an optional slot, CLI setup appends its full ID to `modelPicker.options` unless that ID is already present. It keeps existing labels, order, the default selection and model overrides, including Sonnet, Haiku and subagents. Setup never removes old rows. With no optional slots it leaves the picker untouched.

To show the GPT and Opus slots by their own names in `/model`, add a `modelPicker` to your user
`~/.claude/settings.json` (Claude Code 2.1.242 or newer), keeping the relay connection
and every other setting:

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

- `model` is sent verbatim, so use the ID Claude Code sees, with `[1m]` where the
  relay shows it. `ANTHROPIC_DEFAULT_OPUS_MODEL` makes `opus[1m]` name the 1M
  version of `opusModel`.
- `behavesAs` (Claude Code 2.1.257 or newer) takes the ID of a model your Claude Code
  version already knows, such as `claude-sonnet-5`.
- `replaceBuiltInOptions: true` shows only these rows plus **Default**.

See the [modelPicker reference](https://code.claude.com/docs/en/settings-reference#modelpicker)
and [model configuration](https://code.claude.com/docs/en/model-config). Anthropic
does not support routing Claude Code to non-Claude models through a gateway; see
[LLM gateway](https://code.claude.com/docs/en/llm-gateway).

## Claude Code app

`copilot-relay setup claude-code-app` gives the app `opusModel` as its Opus tier and
`gptModel` as its Sonnet tier; see [Commands](EN-Commands.md).

## Codex

`codexSetup` at `start`, and `copilot-relay setup codex-cli codex-app`, write
`~/.copilot-relay/codex-models.json` with the two slots as plain Copilot IDs without
`[1m]`, `gptModel` first as the default. A Codex model selection that is one of them
is kept; any other is replaced by `gptModel`. Codex can still name any other model
Copilot's catalog lists. See [Codex](EN-Codex.md).

## Copilot app and Copilot CLI

Add the relay as a custom provider as [GitHub Copilot app and Copilot CLI](EN-Copilot-App.md)
describes, with one model entry per slot, using the plain Copilot ID without `[1m]`.
For Copilot CLI, set `COPILOT_MODEL` to either slot, or switch with `/model`.

# Codex CLI and the Codex app

[中文](ZH-Codex.md)

The relay serves the OpenAI Responses API at `POST /v1/responses`, the only wire
API Codex speaks. Codex CLI, the Codex app, and the IDE extension read the same
`~/.codex/config.toml` and run the same `codex app-server`. Explicit setup writes the eligible subset of the [selected models](EN-Models.md); no ChatGPT sign-in is required.

Earlier transport testing used Codex CLI 0.164.0 against a live relay, not the current setup writer: `codex exec` turns on
GPT-6 Astra and on Claude Opus 5.5 each created a file with `apply_patch`, ran a
shell command and completed, and the app server listed exactly those two models.

## Set up Codex

Run `copilot-relay setup codex-cli` or `copilot-relay setup codex-app`. They share one configuration. Restart Codex or the app after applying, so it reads the files; restarting the relay never configures Codex. With the relay running, open a fresh session and choose the saved model (`/model` in the CLI, the model picker in the app). If setup reports no profile, open the client once or use `--force` to create its configuration; this does not install Codex. For `overridden`, check the active Codex profile for model or provider settings before retrying.

- `~/.copilot-relay/codex-models.json`: eligible plain Copilot IDs in selected order, with friendly catalog names. The first eligible ID becomes the Codex default.
- In `~/.codex/config.toml`:

```toml
model_provider = "copilot-relay"
model_catalog_json = "/Users/you/.copilot-relay/codex-models.json"
model = "gpt-6.2-astra"

[model_providers.copilot-relay]
# Written by copilot-relay setup; edits in this table are replaced on the next setup.
name = "copilot-relay"
base_url = "http://127.0.0.1:4142/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

With `apiKey` set, the table also gets `http_headers = { "x-api-key" = "…" }`, and the file is published owner-only. Unrelated keys, tables and comments are preserved. A conflicting provider table not owned by setup is left unchanged.

| Key | Why |
| --- | --- |
| `model_catalog_json` | Points Codex at the generated eligible model list. Reopen Codex to load it; a verified file is not proof of what every client version displays. |
| `base_url` | The relay's address with `/v1`. Codex appends `/responses`. |
| `wire_api = "responses"` | The only value Codex accepts. |
| `requires_openai_auth = false` | Codex skips the ChatGPT sign-in and sends no OpenAI credential to the relay. |
| `supports_websockets = false` | The relay speaks HTTP and SSE only. |
| `name` | Anything except `OpenAI`. Codex turns on OpenAI-only behavior for that name, such as remote compaction, which the relay does not serve. |
| `http_headers` | Sends the `apiKey`. The Codex app is often started without your shell's variables, so an `env_key` would stop every turn there. |

Setup refuses to edit, and reports why, when `config.toml` defines
`model_providers.copilot-relay` outside its own table, with dotted keys or an inline
table, or when the edited file would not read back as the original with only these
values changed. A project's `.codex/config.toml` cannot set a provider; Codex ignores it there.

### Set it up by hand

Alternatively, write these keys yourself. Without `model_catalog_json`, Codex shows its own model list.

## Models

A non-Claude ID needs advertised `/responses`; a Claude ID needs native `/v1/messages`. Setup explains excluded models and does not create an empty catalog when none qualify. After changing `models`, reapply setup; a relay restart does not update the picker.

Setup asks the installed [OpenAI Codex](https://github.com/openai/codex) for its own model list with `codex debug models --bundled`, so entries match your Codex version.

- A model in that list, such as `gpt-6-astra`, keeps Codex's own entry: its
  tuned instructions, `apply_patch` tool and reasoning levels.
- Any other model, such as `claude-opus-5.5`, gets an entry the relay builds: Codex's
  `apply_patch` tool and shell, the reasoning levels Copilot lists, and the relay's
  own short instructions.

If `codex` is not on `PATH`, is too old for the command, takes over 10 seconds or prints
a list the relay cannot read, every model gets a relay-built entry. Setup still works,
and `copilot-relay setup codex-cli --details` shows the reason. The Codex app alone may
not put `codex` on `PATH`. After you install or update Codex, run setup again to
refresh the entries.

Every model's context window comes from Copilot's catalog, so a 1M-context model is
used as one rather than at Codex's usual 272k. `context_window`, the window Codex
works in and compacts at 90% of, is the most input Copilot accepts that still leaves
room for a full reply: `min(input limit, total window - output limit)`, for example
922k for GPT-6 Astra and 872k for Claude Opus 5.5, or the whole input limit when a
full reply may fill the total window. `max_context_window` is
Copilot's input limit; it only bounds a `model_context_window` you set in
`config.toml`. If the catalog is unavailable, setup cannot verify eligible models and makes no changes. Missing limit metadata for an otherwise eligible model leaves the window in Codex's own entry in place, or none in a relay-built entry.

How the relay serves each model (exact selected IDs only; case, surrounding whitespace and `[1m]` normalize spelling, not identity). This intentionally removes implicit aliases and default remapping. Update client requests or the selected list; setup does not silently fix background model requests. The Responses error envelope is `{error:{message,type:"invalid_request_error",code}}`, including before SSE opens.

| Requested model | Sent to Copilot |
| --- | --- |
| a selected GPT ID Copilot lists with `/responses` | `/responses`, forwarded |
| a selected `claude-*` ID Copilot lists with `/v1/messages` | `/v1/messages`, translated; see "Claude models" |
| an unselected ID, including catalog-only IDs, family aliases and `codex-auto-review` | refused before discovery with HTTP 400 `relay_model_not_allowed`; no fallback |
| a missing, null, non-string or empty model | refused with HTTP 400 `missing_model` |
| a selected Claude ID absent from the discovered catalog, or a retired desktop route | refused with HTTP 400 `relay_unsupported_model` |
| a selected ID without a usable endpoint | refused with HTTP 400 `relay_unsupported_endpoint` |

## What the relay changes for GPT models

The request body is forwarded as Codex sent it, including its `prompt_cache_key`,
encrypted reasoning, `apply_patch` grammar tool and `client_metadata`. Only what
Copilot answers with HTTP 400 is changed:

| Codex sends | The relay |
| --- | --- |
| `service_tier` | removes it |
| a tool of type `image_generation` | removes that tool |
| a `reasoning.effort` the model does not take, such as `ultra` | sends the highest level the model lists below it, such as `max` |

Copilot's SSE comes back as it is sent, except that every event about one output
item names it by the same id: Copilot gives each event a new id, and the Codex app
would show the reply twice. Upstream errors keep their status, body and
`retry-after`.

## Claude models

Copilot serves Claude only on Messages and Chat Completions, so for a `claude-*`
model the relay translates each Responses request into a native Claude Messages
request, and Claude's stream back into Responses events:

- `instructions` and the leading developer messages become the system prompt.
  Function tools keep their schema; `apply_patch` becomes a tool with one string
  input, its grammar in the description. Hosted tools other than `web_search` are
  dropped.
- Text, thinking and tool calls come back as message, reasoning and
  `function_call` or `custom_tool_call` items. Claude's signed thinking travels in
  the reasoning item's `encrypted_content`, so the next turn sends it back.
- The effort Codex sends is clamped to Claude's levels and sent as adaptive thinking.
- Prompt-cache breakpoints go where Claude Code puts them, so later turns read the
  earlier ones from cache.

### Web search

Codex's `web_search` works for Claude models as it does in Claude Code: Claude asks for
a search, the relay runs it on a GPT model through Copilot, and Claude answers from the
results. Codex shows each search as a web search step, and later turns still see the
sources.

- The search model is `webSearchBackend`, or the first selected model with `/responses`;
  see [Configuration](EN-Configuration.md). With neither, every search fails.
- A reply runs at most 5 searches, each a separate Copilot request. A search that fails,
  goes past the limit or has no query goes back to Claude as failed, and Claude still
  answers.
- If Claude searches again after its results, Codex answers that call with
  `unsupported call: web_search`, and Claude continues from there.
- Codex's `web_search = "cached"` or `"live"` reaches Copilot as `external_web_access`, as
  it does for GPT models. Copilot accepts the setting but does not say whether it follows
  it, so a cached-only search may still read live pages. The indexed mode is sent as live.
  Codex's location and context size settings are not used.
- The tool is left out when `web_search = "disabled"`, and when the request has
  `allowed_domains` or `tool_choice: "required"`, which the relay's search cannot honor.

## Shared behavior

A prompt over the model's input limit, which Copilot reports as HTTP 400, reaches a
streaming Codex request as `response.failed` with code `context_length_exceeded`,
the event Codex answers by compacting the conversation. So does a request body over
about 5 MiB, which Copilot refuses with a plain-text HTTP 413. Without a stream, a
model on `/responses` gets either answer from Copilot unchanged, and a Claude model
gets HTTP 400 `invalid_request_error` `prompt is too long`.

`x-initiator` is `user` when the last input item is a user message and `agent`
otherwise, such as after a tool call. Codex's subagents (review, compaction,
memory consolidation, spawned agents) are always `agent`.

## Check it works

```sh
codex exec --skip-git-repo-check "Reply with the single word: ok"
codex exec --skip-git-repo-check -m claude-opus-5.5 "Reply with the single word: ok"
```

Then look for the requests in the relay log:

```sh
grep 'client=codex' ~/.copilot-relay/logs/copilot-relay.$(date +%F).log | tail -3
```

```text
info request_id=… Model request client=codex requested_model=gpt-6-astra upstream_model=gpt-6-astra upstream_api=responses requested_think_effort=medium effective_think_effort=medium initiator=user
info request_id=… Model request client=codex requested_model=claude-opus-5.5 upstream_model=claude-opus-5.5 upstream_api=messages effective_think_effort=medium initiator=user
```

`copilot-relay cache` counts Codex requests with the rest of the `/responses` and
`/v1/messages` traffic. Codex closes a GPT stream as soon as it reads
`response.completed`, a moment before Copilot ends the body, so a finished GPT
request is often logged with `body=cancelled` next to
`response_status=completed terminal=true`. That pair means the answer arrived in full.

## Limitations

- `--output-schema` with a Claude model is sent to Claude as an instruction, not
  enforced; check the reply if a script depends on it.
- HTTP and SSE only: no WebSockets, and no `/responses/compact`. Codex compacts
  long conversations itself with ordinary requests.
- `upstreamTimeoutSeconds` caps each request, including a long streamed answer.
- Default `captureFailures: true` retains failed/indeterminate Codex requests;
  `logLevel: debug` retains all admitted captures. Bodies are unredacted, including
  temporary recordings; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
  `copilot-relay replay` runs them again offline, for GPT and Claude models. A GPT
  stream Codex closed before Copilot ended the body reports `INCOMPLETE`.
- The relay was checked with Codex CLI 0.164.0 and its app server. Later Codex
  versions can change what they send.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Codex shows its own models or asks you to sign in | Check the result of `copilot-relay setup codex-cli`, `$CODEX_HOME`, and whether Codex has been reopened. |
| Setup refused to edit | `config.toml` defines `copilot-relay` or `model_providers` with dotted keys or an inline table, is not valid TOML, or holds something the edit would change; the line says which. Fix it, or set up Codex by hand. |
| HTTP 401 | The relay has an `apiKey` and the request lacks it; reapply Codex setup and reopen the client. |
| HTTP 400 `relay_model_not_allowed` | The requested exact ID is not in `models`; internal/background names have no exception. |
| HTTP 400 `missing_model` | Supply a nonempty string model. |
| HTTP 400 `relay_unsupported_model` | A selected Claude ID absent from discovery, or a retired synthetic desktop route. |
| HTTP 400 `relay_unsupported_endpoint` | The model has no usable endpoint on Copilot; check `copilot-relay models`. |
| HTTP 400 `unsupported_value` from Copilot | Codex sent a field Copilot rejects that the relay does not yet change. The log line before it names the request. |
| HTTP 415 | The request was not sent as `application/json`. |
| HTTP 500 `Unsupported Claude API route` on `/responses` | `base_url` lacks `/v1`. |

For log format and other failures see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
How the route works inside the relay is in [Internals](EN-Internals.md).

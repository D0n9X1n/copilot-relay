# Codex CLI and the Codex app

[中文](ZH-Codex.md)

Codex CLI, the Codex app and the IDE extension can use your [selected models](EN-Models.md) through
the relay, without a ChatGPT sign-in. All three read the same `~/.codex/config.toml`, so one setup
serves them all.

## Set up Codex

1. Run `copilot-relay setup codex-cli` or `copilot-relay setup codex-app`; both write the same
   files. If Codex has never run here, open it once or add `--force`.
2. With the relay running, restart Codex or the app.
3. Open a new session and choose the model: `/model` in the CLI, the model picker in the app.

If the result is `overridden`, your active Codex profile sets another model or provider; `--details`
names the keys. Run setup again after you change `models` or update Codex: a relay restart does not
change Codex.

Setup writes `~/.copilot-relay/codex-models.json`, the list Codex shows, and these keys in
`~/.codex/config.toml`, or in `$CODEX_HOME`:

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

| Key | Why |
| --- | --- |
| `model` | The first of your models that Codex can use. |
| `base_url` | The relay's address with `/v1`; Codex adds `/responses`. |
| `wire_api`, `supports_websockets` | The relay serves the Responses API over HTTP, not over WebSockets. |
| `requires_openai_auth` | With `false`, Codex skips the ChatGPT sign-in and sends the relay no OpenAI credential. |
| `name` | Any name but `OpenAI`. That name turns on features the relay does not serve, such as remote compaction. |
| `http_headers` | Setup adds `{ "x-api-key" = "…" }` when the relay has an `apiKey`. Do not use `env_key`: the app often starts without your shell's variables. |

The rest of the file stays as it is, with its comments, and only you can read it afterwards. Setup
changes nothing and says why when it cannot edit safely: the file is not valid TOML, `copilot-relay`
is defined with dotted keys, in an inline table or by someone else, or its table has extra keys.

You can also write these keys by hand. Without `model_catalog_json`, Codex shows its own model list.
Put them in your own `config.toml`: Codex ignores a provider in a project's `.codex/config.toml`.

## Models

Codex can use a selected GPT or other model that Copilot serves on `/responses`, and a selected
Claude model that it serves on `/v1/messages`. Setup leaves out the others and names them. When none
is left, it writes nothing.

Setup asks the installed Codex for its own list with `codex debug models --bundled`:

- **A model in that list**, such as `gpt-6-astra`, keeps Codex's own instructions, tools and
  reasoning levels.
- **Any other model**, such as `claude-opus-5.5`, gets an entry from the relay: Codex's
  `apply_patch` and shell tools, the reasoning levels Copilot lists, and short instructions of the
  relay's own.

Every model gets the second kind when `codex` is not on `PATH`, is too old, needs more than 10
seconds or prints a list the relay cannot read. Setup still works, and its output gives the reason.
This can happen when only the Codex app is installed.

The context window comes from Copilot, so a 1M model is used as one, not at Codex's usual 272k.
Codex compacts at 90% of `context_window`. That is the largest input that still leaves room for a
full reply: 922k for GPT-6 Astra, 872k for Claude Opus 5.5. A `model_context_window` you set in
`config.toml` can raise it up to Copilot's input limit.

## What the relay changes

### GPT models

The request goes to Copilot as Codex sent it, except for what Copilot refuses:

| Codex sends | The relay |
| --- | --- |
| `service_tier` | removes it |
| an `image_generation` tool | removes the tool |
| a `reasoning.effort` the model does not have, such as `ultra` | sends the next lower level it has, such as `max` |
| Claude's reasoning and searches, after a switch from a Claude model | removes them; the rest of the conversation stays |

The answer comes back unchanged, except that all events of one output item get the same ID. Without
that, the app would show a reply twice. Errors keep their status, text and `retry-after`.

### Claude models

Copilot does not serve Claude on `/responses`, so the relay translates each request to Claude
Messages and the answer back:

- Text, reasoning and tool calls work, `apply_patch` included. Claude's signed reasoning goes back
  to it on the next turn.
- The effort is limited to the levels Claude has.
- Prompt caching works as it does for Claude Code.
- Hosted tools other than `web_search` are left out.
- `--output-schema` reaches Claude as an instruction and is not enforced. Check the reply if a
  script depends on it.

### Web search with Claude models

Claude asks for a search, the relay runs it on a GPT model through Copilot, and Claude answers from
the results. Codex shows each search, and later turns still see the sources.

- The search model is `webSearchBackend`, or the first selected model with `/responses`; see
  [Configuration](EN-Configuration.md). Without either, every search fails.
- A reply runs at most 5 searches, and each is a Copilot request of its own. A search that fails,
  has no query or is over the limit goes back to Claude as failed, and Claude still answers.
- When Claude searches again after its results, Codex shows `unsupported call: web_search`, and
  Claude goes on from there.
- `web_search = "cached"` or `"live"` is passed to Copilot, for GPT models too. Copilot does not say
  whether it follows it, so a cached search may still read live pages. Indexed mode is sent as live.
  Codex's location and context size settings are not used.
- There is no search with `web_search = "disabled"`, `allowed_domains` or `tool_choice: "required"`.
  The relay's search cannot follow the last two.

## Check it works

Run `copilot-relay logs` in one terminal and these in another:

```sh
codex exec --skip-git-repo-check "Reply with the single word: ok"
codex exec --skip-git-repo-check -m claude-opus-5.5 "Reply with the single word: ok"
```

Each logs a line with `client=codex`, the requested and the upstream model, and
`upstream_api=responses` for GPT or `upstream_api=messages` for Claude.

A finished GPT request often shows `body=cancelled` next to `response_status=completed`. The answer
arrived in full: Codex closes the stream a moment before Copilot does. For the same reason,
`copilot-relay replay` can report `INCOMPLETE` for it.

## Limits

- No WebSockets and no `/responses/compact`. Codex compacts a long conversation with ordinary
  requests.
- A prompt over the model's input limit, or a request over about 5 MiB, makes Codex compact the
  conversation. A request without a stream gets the error instead.
- `upstreamTimeoutSeconds` limits each request, a long streamed answer included.
- Failed requests are recorded on disk with their full text; see
  [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
- Checked with Codex CLI 0.164.0 and its app server. Later versions can send other fields.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Codex shows its own models or asks you to sign in | Look at the result of `copilot-relay setup codex-cli` and at `$CODEX_HOME`, then restart Codex. |
| Setup refused to edit | Fix what the message names, or write the keys by hand. |
| HTTP 401 | The relay has an `apiKey` that Codex does not send. Run setup again and restart Codex. |
| HTTP 400 `relay_model_not_allowed` | The model is not in `models`. This includes family names and Codex's own background models, such as `codex-auto-review`; the relay never picks another model. Select it, or change the request. |
| HTTP 400 `missing_model` | Send a model name. |
| HTTP 400 `relay_unsupported_model` | Copilot does not list this Claude model, or the name is an old desktop one. Check `copilot-relay models`. |
| HTTP 400 `relay_unsupported_endpoint` | Copilot does not serve the model on the route Codex needs. Choose another. |
| HTTP 400 `unsupported_value` | Codex sent a field Copilot refuses and the relay does not change yet. The log line before it names the request. |
| HTTP 415 | Send the request as `application/json`. |
| HTTP 500 `Unsupported Claude API route` | `base_url` lacks `/v1`. |

For other failures see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
[Internals](EN-Internals.md) explains the route.

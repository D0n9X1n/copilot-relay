# GitHub Copilot app and Copilot CLI

[中文](ZH-Copilot-App.md)

The GitHub Copilot app and Copilot CLI can use a custom model provider, a preview
feature GitHub calls bring your own key (BYOK). The relay advertises your ordered selection through `GET /v1/models`. Forwarded usage appears in its logs and in `copilot-relay cache`.

The app already talks to GitHub Copilot directly, with the same models. Route it
through the relay when you want one place to see logs and the prompt-cache hit
rate across all your clients; otherwise the built-in provider does the same job
with one hop fewer. Usage through the relay still runs on your own Copilot seat:
see "Personal use only" in [Configuration](EN-Configuration.md).

This was checked with Copilot CLI 1.0.103, which runs the same provider engine as
the app, against a live relay: a plain reply and a five-step tool-call session
each completed on GPT-6 Astra and on Claude Opus 5.5.

## Choose the provider settings

The relay serves two of the wire formats these clients speak. Pick one row:

| Provider type | Base URL | Relay route | Result |
| --- | --- | --- | --- |
| OpenAI-compatible, wire API **Responses** | `http://127.0.0.1:4142/v1` | `POST /v1/responses` | Works for an exposed model that Copilot serves on the endpoint the relay needs: `/v1/messages` for a Claude model, `/responses` for any other. Another model gets HTTP 400 `relay_unsupported_endpoint`. Recommended. |
| **Anthropic** | `http://127.0.0.1:4142` | `POST /v1/messages` | Works for an exposed model that Copilot serves on an endpoint the relay can use for it: `/chat/completions` or `/responses` for most models, and for a Claude model the one `claudeUpstreamApi` selects. Copilot CLI warns that it knows no token multiplier for an Anthropic `gpt-6-astra`, so its token estimates for that model are approximate. |
| OpenAI-compatible, wire API **Chat completions** (the default) | `http://127.0.0.1:4142/v1` | `POST /v1/chat/completions` | Fails. The relay does not serve this route and answers `500 Unsupported Claude API route`. |

Use the port from your `config.yaml` if it is not `4142`. The Responses base URL
ends in `/v1` because the client appends `/responses`; the Anthropic one does not,
because the client appends `/v1/messages`.

With the Responses wire API, the relay passes GPT requests through to Copilot
`/responses` and translates Claude requests to native Messages, as it does for
Codex; see [Codex](EN-Codex.md).

## Copilot app

Run `copilot-relay setup copilot-app --details` to see which wire API to use for each selected ID. In the app, open **Settings → Model providers**, add a provider, and fill it in:

| Field | Value |
| --- | --- |
| Name | `Copilot Relay (local)` |
| Type | OpenAI-compatible |
| Base URL | `http://127.0.0.1:4142/v1` |
| Wire API | Responses |
| API key | your relay `apiKey` |

Save the provider and refresh model discovery. The relay publishes the ordered IDs and display names from [Models](EN-Models.md). If a client version requires manual entries, use the actual IDs for this provider, not an alias for a different vendor. For example, label `gpt-6.2-astra` as `GPT-6.2 Astra · Relay` and `claude-opus-5.5` as `Claude Opus 5.5 · Relay`.

If the form offers no Responses choice, use the Anthropic type with base URL
`http://127.0.0.1:4142` and the same key and models instead.

The API key is the `apiKey` value in `~/.copilot-relay/config.yaml`. The app
stores it in the operating system's secure storage. With `apiKey` empty the relay
accepts any key, so any placeholder works when the form insists on one.

If the form asks for token limits, use what Copilot advertises for each model.
The relay logs them at startup, on its `Model token limits` lines, and
"Use the model's full context and output budgets" in
[Configuration](EN-Configuration.md) explains them and why output needs room
within the total context.

`copilot-relay setup copilot-app` reports `manual` because the provider must be saved in the app. It does not write private app storage or operating-system credentials. `start` never configures either Copilot client.

## Set up Copilot CLI

Run `copilot-relay setup copilot-cli` to configure the relay as a provider with eligible named models, preserving unrelated providers. Existing provider environment variables can override the file; check the setup result. The default file is `$COPILOT_HOME/providers.json` (`~/.copilot/providers.json`); `COPILOT_PROVIDERS_CONFIG` selects an explicit file. Setup adds or updates only its owned provider/model entries. It assigns a Responses provider to models usable on that wire API and an Anthropic provider to eligible Messages-only models, using the catalog name when available. If the result is `overridden`, use `copilot-relay setup copilot-cli --details` to identify the override. `COPILOT_PROVIDER_BASE_URL` takes precedence unless you explicitly select a providers file: unset it or set `COPILOT_PROVIDERS_CONFIG` to the intended file before retrying. `COPILOT_MODEL` selects the session model; unset it or use `/model` to switch.

Restart Copilot CLI, enter `/model`, and choose the model under the relay provider rather than a built-in model with the same name.

For a manual shell-specific alternative, in zsh or bash:

```sh
export COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:4142/v1
export COPILOT_PROVIDER_TYPE=openai
export COPILOT_PROVIDER_WIRE_API=responses
export COPILOT_PROVIDER_API_KEY="<your relay apiKey>"
export COPILOT_MODEL=gpt-6.2-astra
```

In PowerShell:

```powershell
$env:COPILOT_PROVIDER_BASE_URL = "http://127.0.0.1:4142/v1"
$env:COPILOT_PROVIDER_TYPE = "openai"
$env:COPILOT_PROVIDER_WIRE_API = "responses"
$env:COPILOT_PROVIDER_API_KEY = "<your relay apiKey>"
$env:COPILOT_MODEL = "gpt-6.2-astra"
```

Set `COPILOT_MODEL` to `claude-opus-5.5` for Opus, or switch with `/model` in a
session. For the Anthropic type, set `COPILOT_PROVIDER_TYPE=anthropic`, use base
URL `http://127.0.0.1:4142`, and leave `COPILOT_PROVIDER_WIRE_API` unset.

## Check it works

1. Pick `GPT-6.2 Astra · Relay` and send a message, then do the same with
   `Claude Opus 5.5 · Relay`.
2. Watch the relay log while you do:

   ```sh
   tail -f ~/.copilot-relay/logs/copilot-relay.$(date +%F).log | grep -E 'POST /v1/(responses|messages)'
   ```

   Each message logs `POST /v1/responses -> 200`, or `POST /v1/messages -> 200`
   with the Anthropic type. The relay labels Responses traffic `client=codex`,
   since it is the same route Codex uses.
3. After a few turns, run `copilot-relay cache` to see the hit rate per model and
   upstream route. A request whose prompt prefix is not cached yet, such as a
   session's first, writes the cache rather than reading it, which can lower a
   short session's measured hit rate; see [Prompt caching](EN-Prompt-Caching.md).

## Limitations

- Custom model providers are a preview in the Copilot app and Copilot CLI, and
  their settings can change between releases.
- The relay serves no `/v1/chat/completions` route, so the OpenAI-compatible
  default wire API does not work.
- The app still requires a GitHub sign-in. It does not require a Copilot plan
  with a custom provider, which is why the relay must only be used by the account
  that ran `copilot-relay auth`.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `500 Unsupported Claude API route`, and the log shows `POST /v1/chat/completions` | The wire API is chat completions. Choose Responses, or the Anthropic type. |
| `500 Unsupported Claude API route` on another path, such as `/v1/v1/messages` or `/responses` | The base URL has the wrong ending: `/v1` for Responses, none for Anthropic. |
| `401` with `authentication_error` | The key does not match `apiKey`. Copy it again from `config.yaml`. |
| Connection refused | The relay is not running, or listens on another port. Run `copilot-relay status`. |
| A model is missing from the picker | Refresh provider discovery, check `models` and the wire API above; if necessary, add the eligible wire ID manually. |

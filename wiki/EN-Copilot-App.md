# GitHub Copilot app and Copilot CLI

[中文](ZH-Copilot-App.md)

The GitHub Copilot app and Copilot CLI can use a custom model provider. GitHub calls this bring your
own key (BYOK), and it is a preview, so its settings can change between releases.

Both already reach Copilot directly, with the same models. Use the relay when you want one log and
one prompt-cache report for all your clients. The usage still runs on your own Copilot seat, so only
the account that ran `copilot-relay auth` may use it: see "Personal use only" in
[Configuration](EN-Configuration.md).

## Choose the provider settings

| Provider type | Base URL | Relay route | Result |
| --- | --- | --- | --- |
| OpenAI-compatible, wire API **Responses** | `http://127.0.0.1:4142/v1` | `POST /v1/responses` | Recommended. Needs a model Copilot serves on `/responses`, or on `/v1/messages` for Claude. Any other gets HTTP 400 `relay_unsupported_endpoint`. |
| **Anthropic** | `http://127.0.0.1:4142` | `POST /v1/messages` | Works for every model the relay can route. |
| OpenAI-compatible, wire API **Chat completions** (the default) | `http://127.0.0.1:4142/v1` | `POST /v1/chat/completions` | Fails with `500 Unsupported Claude API route`. The relay does not serve it. |

Use your own port if it is not `4142`. Mind the ending: `/v1` for Responses, none for Anthropic,
because the client adds the rest.

Both working types were checked with Copilot CLI 1.0.103, which shares the app's provider engine: a
plain reply and a five-step tool session on GPT-6 Astra and on Claude Opus 5.5.

## Copilot app

`copilot-relay setup copilot-app` tells you which provider types your selected models need. It
reports `manual`, because only the app can save a provider. The app still asks for a GitHub sign-in.

Open **Settings → Model providers**, add a provider, and fill it in:

| Field | Value |
| --- | --- |
| Name | `Copilot Relay (local)` |
| Type | OpenAI-compatible |
| Base URL | `http://127.0.0.1:4142/v1` |
| Wire API | Responses |
| API key | `apiKey` from `~/.copilot-relay/config.yaml`; any text when it is empty |

Save it and refresh the model list. If your version wants the models typed in, use the real IDs, for
example `gpt-6.2-astra` as `GPT-6.2 Astra · Relay` and `claude-opus-5.5` as
`Claude Opus 5.5 · Relay`. If it offers no Responses choice, use the Anthropic type. If it asks for
token limits, take them from the `Model token limits` lines the relay logs at startup.

## Set up Copilot CLI

1. Run `copilot-relay setup copilot-cli`. It adds the relay and your selected models to
   `$COPILOT_HOME/providers.json`, normally `~/.copilot/providers.json`, or to the file
   `COPILOT_PROVIDERS_CONFIG` names. Other providers stay.
2. Restart Copilot CLI and enter `/model`. Choose the model under the relay provider, not a built-in
   one with the same name.

If the result is `overridden`, run `copilot-relay setup copilot-cli --details`:

- `COPILOT_PROVIDER_BASE_URL` wins over the file. Unset it, or set `COPILOT_PROVIDERS_CONFIG`.
- `COPILOT_MODEL` picks the starting model. Unset it, or switch with `/model`.

To set one shell by hand instead, in zsh or bash:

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

For the Anthropic type, set `COPILOT_PROVIDER_TYPE=anthropic`, use `http://127.0.0.1:4142`, and
leave `COPILOT_PROVIDER_WIRE_API` unset.

## Check it works

1. Run `copilot-relay logs` and send a message with each model. Each logs
   `POST /v1/responses -> 200`, or `POST /v1/messages -> 200` with the Anthropic type. Responses
   traffic is labeled `client=codex`, because Codex uses the same route.
2. After a few turns, run `copilot-relay cache` for the hit rate per model. A session's first
   request usually reads nothing from cache; see [Prompt caching](EN-Prompt-Caching.md).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `500 Unsupported Claude API route` for `POST /v1/chat/completions` | The wire API is chat completions. Choose Responses, or the Anthropic type. |
| The same error for another path, such as `/v1/v1/messages` or `/responses` | The base URL has the wrong ending: `/v1` for Responses, none for Anthropic. |
| `401` with `authentication_error` | The key is not the relay's `apiKey`. Copy it again from `config.yaml`. |
| Connection refused | The relay is not running, or uses another port. Run `copilot-relay status`. |
| A model is missing from the picker | Refresh the model list, then check `models` and the provider type. |
| Copilot CLI warns about a token multiplier for `gpt-6-astra` | It knows none for that model under the Anthropic type. Its token estimate is approximate. |

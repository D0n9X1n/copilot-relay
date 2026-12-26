# Architecture

[中文](ZH-Architecture.md)

`copilot-relay` is a local server that lets Claude Code and Codex use a GitHub Copilot subscription.
A client speaks its own protocol to the relay; the relay picks an upstream route, translates when
the protocols differ, and answers in the client's protocol. This page is the map for maintainers:
the parts, how a request moves through them, and where the boundaries are. The rules inside each
part, and why they exist, are in [Internals](EN-Internals.md).

## The shape of it

```mermaid
flowchart TD
    Claude["Claude Code"] -->|"Messages"| Server["Admission and HTTP server"]
    Codex["Codex"] -->|"Responses"| Server
    Server --> Routes["Routes and request policy snapshot"]
    Routes --> Translate["Chat / Responses translation"]
    Routes --> Native["Native Claude Messages"]
    Routes --> Pass["Responses passthrough"]
    Translate --> Upstream["GitHub Copilot"]
    Native --> Upstream
    Pass --> Upstream
    Config["Config and model catalog"] -.-> Routes
    Auth["Live token refresh"] -.-> Upstream
    Routes -.-> Capture["Private request captures"]
```

## Request flow

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as Local route
    participant U as GitHub Copilot
    C->>R: POST /v1/messages
    R->>R: Admit, freeze policy, then read the body
    alt Native Claude selected
        R->>U: POST /v1/messages, history and controls kept
    else Translated path
        R->>U: POST /responses or /chat/completions
    end
    U-->>R: JSON or SSE
    R-->>C: Claude JSON or SSE
```

- `src/routes/claude.ts` (`claudeRoutes`, `handleClaudeMessageRequest`) tries native Claude first.
  Otherwise `createChatCompletions` in `src/copilot/chat.ts` picks chat or Responses.
- `src/routes/responses.ts` serves Codex: it forwards to Copilot `/responses`, or translates to
  native Messages for a Claude model. See [Codex](EN-Codex.md).
- `snapshotProxyConfig` and `snapshotRuntimeState` freeze the policy and the catalog for the whole
  request, retries and search passes included. Only the bearer token stays live, so the next attempt
  uses a refreshed one.
- A WebSearch turn can add searches and a final model pass.

## Public API

| Route | Answered by |
| --- | --- |
| `POST /v1/messages` | Copilot, through one of the three upstream routes |
| `POST /v1/messages/count_tokens` | The relay, with a local tokenizer |
| `GET /v1/models` | The relay, from `models` and the cached catalog |
| `POST /v1/responses` | Copilot; used by Codex |
| `GET /healthz` | The relay: `{"ok": true, "version": "..."}` |
| `GET\|HEAD /api/hello` | The relay: an empty `200`, for Claude Code's reachability probe |

Do not add a public route without a product decision. `POST /v1/responses` is the only
OpenAI-compatible one.

### Admission

`src/server.ts` checks each request in this order, before it reads the body:

| Check | Refused with |
| --- | --- |
| `Host` names loopback or the configured host, with the listener's real port | `403` |
| `Origin`, when sent, is that same origin | `403` |
| With `apiKey` set, the key is in `x-api-key` or `Authorization: Bearer`; `/healthz` and `/api/hello` stay open | `401` |
| A nonempty POST body to a message, count or Responses route is `application/json` | `415` |

After that, a `model` that is not a selected ID gets `400`. An unknown route gets `500`, and its
payload is logged for compatibility work.

Without `apiKey` these checks are **not network authentication**: any program that reaches the port
can use your Copilot account. Keep `host` on loopback, or set `apiKey` first. See
[Configuration](EN-Configuration.md).

### What the cheap endpoints prove

`/healthz`, `/api/hello` and `/v1/models` never contact Copilot. They answer `200` even when the
Copilot token has expired, so a `200` means only that the relay is listening. `POST /v1/messages`
and `POST /v1/responses` use the token and call Copilot. That is why `copilot-relay status --deep`
exists.

`version` in `/healthz` is the build that is answering, not the CLI that asked. `status` compares
the two to tell you that an upgrade still needs a restart.

## Model routing

`models` is the client allowlist. `src/lib/models.ts` matches the requested ID after it trims
spaces, ignores case and removes `[1m]`. There is no alias and no fallback to the default. See
[Models](EN-Models.md).

Which upstream route a model uses is a separate choice, made by `src/copilot/endpoint.ts` from the
endpoints the catalog lists. A new model needs no code change. For Claude models,
`claudeUpstreamApi` can force a route; see [Configuration](EN-Configuration.md). A native failure or
refusal never switches to another route silently, and native signed history does not mix with
translated history.

## Main modules

| Module | What it does |
| --- | --- |
| **Commands** | |
| `src/main.ts`, `src/completion.ts` | Register the commands; shell completion |
| `src/start.ts`, `src/stop.ts`, `src/restart.ts` | Run and end the relay |
| `src/launch.ts`, `src/lib/windows-command.ts` | `launch`: one Claude Code session, with its own relay if needed |
| `src/background.ts`, `src/lib/background-job.ts` | `start --background`: the login job on each system |
| `src/status.ts`, `src/lib/relay-probe.ts`, `src/lib/recent-requests.ts` | Relay state, health, and the last hour's requests |
| `src/setup.ts`, `src/lib/client-setup.ts` | Plan and apply client settings, one adapter per client |
| `src/models.ts`, `src/models-select.ts` | List, probe and choose models |
| `src/logs.ts`, `src/replay.ts` | Read the log; rerun a captured request offline |
| `src/cache.ts`, `src/usage.ts` | Prompt-cache hit rates from the log; Copilot plan and quota from GitHub, or tokens and estimated cost |
| `src/lib/usage-totals.ts`, `src/lib/usage-report.ts` | Daily token and cost totals; the `usage --by` reports |
| **Server and routes** | |
| `src/server.ts` | Admission, the route table, request log, probes, unknown routes |
| `src/lib/http-server.ts`, `src/lib/event-stream.ts` | Requests and answers on Node's own HTTP server; reads and writes server-sent events |
| `src/routes/claude.ts` | Messages, token counting, model list |
| `src/routes/responses.ts` | The Responses route for Codex |
| **Claude protocol** | |
| `src/claude/translate.ts`, `src/claude/stream.ts` | Claude to chat and back; `stream.ts` keeps the SSE block state |
| `src/claude/web-search.ts`, `src/claude/web-search-stream.ts` | Searches the relay runs itself, without giving up streaming |
| `src/claude/billing-line.ts` | Removes Claude Code's billing line from the system prompt |
| `src/claude/initiator.ts` | Whether a person or Claude Code started a request (`x-initiator`) |
| `src/claude/tool-names.ts`, `src/claude/tool-changes.ts` | Tool names Copilot accepts; tools added in mid-conversation |
| **Codex protocol** | |
| `src/codex/request.ts`, `src/codex/item-ids.ts` | The few changes to a GPT request and its stream |
| `src/codex/messages.ts`, `src/codex/thinking.ts` | Responses to native Messages for Claude models |
| `src/codex/setup.ts`, `src/codex/catalog.ts`, `src/codex/installed-models.ts` | Codex settings and model catalog |
| **Copilot side** | |
| `src/copilot/client.ts` | Headers, tokens, retries, timing |
| `src/copilot/chat.ts`, `src/copilot/responses.ts`, `src/copilot/native.ts` | One adapter per upstream route |
| `src/copilot/models.ts`, `src/copilot/endpoint.ts` | Catalog, limits, effort, and the route choice |
| `src/copilot/tool-schema.ts` | Tool schemas Copilot accepts |
| `src/copilot/sse.ts`, `src/copilot/stream.ts` | Reads event streams; complete-stream checks |
| **Shared** | |
| `src/lib/app-config.ts`, `src/lib/config.ts`, `src/lib/state.ts` | Config file, hot reload, request snapshots |
| `src/lib/auth.ts` | GitHub sign-in and Copilot token refresh |
| `src/lib/http-client.ts` | The HTTP client on `node:http`: keep-alive, time limits, redirects, proxy tunnels |
| `src/lib/upstream-dispatcher.ts` | The one client for Copilot and GitHub, with `upstreamProxy` |
| `src/lib/preflight.ts` | Startup checks |
| `src/lib/tokenizer.ts`, `src/lib/bpe.ts` | Token counting: the chat format's overhead; the encodings |
| `src/lib/lifecycle.ts` | Finds and stops relay processes; the pid file |
| `src/lib/log.ts`, `src/lib/console-log.ts`, `src/lib/redact.ts`, `src/lib/request-trace.ts` | Log, redaction, captures and outcomes |
| `src/lib/atomic-file.ts`, `src/lib/stable-read.ts`, `src/lib/file-identity.ts` | Safe reads and replacement of user files |
| `src/lib/terminal.ts` | Tables, marks and color for every view |

## Startup flow

`startRelay` in `src/start.ts` runs these steps in order:

1. `readAppConfig` checks the config and adds only missing keys. `start` stops here if a relay
   already answers on the address.
2. `configureUpstreamDispatcher` builds the connections from `upstreamProxy`.
3. `setupProxyAuth` loads or refreshes the GitHub and Copilot tokens.
4. `validateUpstream` checks every selected ID and its route against the catalog, and sends one
   short request to the default model only.
5. `startServer` binds the socket, and `writeRelayPidFile` records the process.
6. `watchAppConfig` watches the config for hot reload.

A failed check stops startup before the socket is bound. The other selected models are not tried.
The GitHub user lookup runs beside these steps and nothing waits for it. `start` never writes client
settings.

## Lifecycle boundaries

On `SIGINT` or `SIGTERM`, `startRelay` stops accepting connections and calls
`closeIdleConnections()` at once. Active requests get 2 seconds, then `closeAllConnections()` ends
them. This grace must stay shorter than the 5 seconds `stop` waits before `SIGKILL`. Last, the relay
removes its own pid record and flushes captures and logs. A crash or `SIGKILL` cannot promise
complete files.

`status` and `stop` find relays differently on purpose. `findRelayOnPort` answers for the configured
port only. `findRelayProcessIds` scans the whole machine, so that `stop` ends strays on any port.
See [Internals](EN-Internals.md).

## Runtime files

Everything the relay writes for itself is under `~/.copilot-relay/`:

| Path | Content |
| --- | --- |
| `config.yaml` | Settings |
| `github_token` | The long-lived sign-in token |
| `copilot_token.json` | The short-lived Copilot token and its refresh time |
| `copilot-relay.pid` | Host, port, pid, start time and version of the running relay |
| `logs/copilot-relay.<local-date>.log` | One log file per local day |
| `failures/<local-date>/<request-id>/` | Captures of failed or unclear requests |
| `captures/<local-date>/<request-id>/` | All captures, with `logLevel: debug` |
| `codex-models.json` | The model catalog for Codex |
| `client-picks.json`, `client-verifications/`, `setup-receipts/` | Which clients you chose and what setup wrote |
| `backups/`, `imports/` | First originals of changed settings; the Claude Desktop import file |
| `usage.json` | Daily token and cost totals per model and route |
| `update-check.json` | The last answer from npm |
| `background/` | The background job's link to Node, named `Copilot Relay` |

A capture folder holds `meta.json`, `client-request.bin`, `client-response.bin`, and
`upstream-<order>-request.bin` and `-response.bin` for each upstream call.

## Configuration model

A behavior that can vary per user is a key in `config.yaml`, not a constant. `readAppConfig()` keeps
your text and adds only missing keys, so a changed default reaches new installs only. An invalid
value fails and the file is left alone. The watcher only reads, and a bad edit keeps the last good
settings. Every key, its default and whether it needs a restart are in
[Configuration](EN-Configuration.md).

## Logging

`src/lib/log.ts` writes each entry as one line to the console and to the file of its local date. It
removes sensitive URL tails (`scrubSensitiveUrls`) and registered secrets first, at every level.
HTTP `200` in the log is not proof of a finished answer; the outcome entry reports stop reason,
refusal and token use.

`src/lib/request-trace.ts` can store full request and response bodies apart from the log. Those
bodies are **not redacted**: prompts and tool results can hold secrets, so never share a capture
folder. Recording never changes a request, its route or its retries. What is kept, for how long, and
how to replay it are in [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## Testing strategy

Unit tests cover logic that needs no server: routing, config and protocol edge cases. Integration
tests run the relay against a local mock of Copilot, mostly in process through
`createServer(config).fetch`. No test calls the real Copilot or GitHub. Commands and the CI matrix
are in [Development](EN-Development.md).

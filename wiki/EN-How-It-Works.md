# How copilot-relay works

[中文](ZH-How-It-Works.md)

`copilot-relay` is a local Claude Messages API relay backed by GitHub Copilot. It
also serves Codex the OpenAI Responses API; see [Codex](EN-Codex.md).

Claude Code talks to:

```text
http://127.0.0.1:4142/v1/messages
```

`copilot-relay` routes the request to GitHub Copilot, either translating it or
preserving native Claude Messages. Keep it on loopback: Host/Origin/JSON checks
are local admission controls, not network authentication. To serve other
machines, set `apiKey` before binding `host` beyond loopback; see
[Configuration](EN-Configuration.md).

This page is the short version. For the design map see
[Architecture](EN-Architecture.md); for the mechanics and invariants behind it
see [Internals](EN-Internals.md).

## Runtime flow

```mermaid
flowchart TD
    C["Claude Code"] -->|"POST /v1/messages"| R["Admission and frozen request policy"]
    R --> T["Chat / Responses translation"]
    R --> N["Native Claude Messages"]
    T --> U["GitHub Copilot"]
    N --> U
    U --> B["Claude JSON or SSE response"]
    B --> C
    R -.->|"Failure or debug capture"| D["Private observed-body captures"]
    B -.-> D
    D -.-> P["Offline current-handler replay"]
```

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as Local relay
    participant U as GitHub Copilot
    C->>R: Claude messages and tools
    R->>R: Snapshot routing, controls and catalog
    R->>U: Translated or native request with live credentials
    U-->>R: JSON response or streamed chunks
    R-->>C: Claude response or streamed events
```

Source entry points: `src/server.ts` (`createServer`) and
`src/routes/claude.ts` (`claudeRoutes`, `handleClaudeMessageRequest`).
`src/copilot/native.ts` selects native Claude before translation;
`src/copilot/chat.ts` (`createChatCompletions`) chooses chat/Responses otherwise.
WebSearch may add retrieval and a final model call. Reloads affect the next
request, not an active turn's policy; token refresh remains live.

## Startup flow

```mermaid
flowchart TD
    A[copilot-relay start] --> B[Validate config and append absent defaults]
    B --> C[Load or refresh authentication]
    C --> D[Validate selected IDs and routes and probe default]
    D --> E[Listen on host and port]
    E --> F[Write PID record]
    F --> H[Watch config for hot reload]
```

`src/start.ts` (`startRelay`) runs `validateUpstream` before binding. Every selection must pass catalog and route checks, but only the first receives an inference probe. The PID record is written once the listener is ready. `start` does not configure clients; run `copilot-relay setup` separately.

## Stopping

On `SIGINT` or `SIGTERM`, `startRelay` stops accepting connections and calls
`closeIdleConnections()` immediately. Active requests get a 2-second grace
period before remaining connections close; the PID record is cleared after the
server closes, then pending captures and logs are flushed. A crash/SIGKILL cannot
promise complete files. The connection grace period is shorter than stop's
5-second escalation wait. Changing host or port does not move the running listener;
restart it to rebind.
The source and detection boundaries are mapped in [Architecture](EN-Architecture.md).

## Public API surface

Claude Code's endpoints, and the one Codex uses, are public:

- `POST /v1/messages`
- `POST /v1/messages/count_tokens`
- `GET /v1/models`
- `GET /healthz`
- `GET|HEAD /api/hello`
- `POST /v1/responses` — the OpenAI Responses API for Codex CLI and the Codex app

`/api/hello` is a reachability probe Claude Code sends on startup and around
real traffic. Like `/healthz`, it is answered locally and never contacts
Copilot, so a `200` means the relay is listening — not that it can serve a
request. Use `copilot-relay status --deep` for that.

`/healthz` answers `{"ok": true, "version": "..."}`, where `version` is the
build of the process answering — the running relay, not whichever CLI asked.
That is what lets `copilot-relay status` tell you an upgrade has been installed
but not restarted.

Other OpenAI-compatible routes, such as Chat Completions, are intentionally not public.

## Model routing

`models` is an ordered, nonempty client allowlist; the first ID is the setup/preflight default. Messages, token counting and Responses require an exact selected ID after whitespace, case and `[1m]` normalization. Missing, malformed and unselected IDs return HTTP 400 before request-triggered discovery or streaming, with no family alias or model fallback. Catalog membership alone grants no permission. A retired synthetic desktop route is also rejected. Background title/Explore/Haiku/subagent requests follow the same rule. `GET /v1/models` advertises the selection. Explicit internal search backends and temporary deep-probe selections remain separate. See [Models](EN-Models.md).

## Copilot API surface

The upstream paths are `/chat/completions`, `/responses`, and native
`/v1/messages`. `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.4`, and the `gpt-5.5`/`gpt-5.6`
family use `/responses`. Claude models use native `/v1/messages` by default.

The default `claudeUpstreamApi: auto` enables native Claude when the catalog
advertises it and otherwise takes the translated route the catalog advertises;
`messages` forces native, and `chat-completions` keeps `/chat/completions`. Non-Claude routing does not change. Native transport
preserves signed thinking and controls without a covert failure/refusal fallback.
Old chat-bridge conversations cannot be assumed interchangeable with native
history. A 2026-12-07 matched benchmark of real Claude Code sessions found the
native cache rate no lower than chat's, with fewer prompt tokens and no refusal on
either route. Results, including the earlier interrupted trial, are in
[Internals](EN-Internals.md); protocol selection is in [Configuration](EN-Configuration.md).

## Auth and tokens

`github_token` is the long-lived token created by device login.

`copilot_token.json` stores a short-lived Copilot bearer token:

```json
{
  "refreshedAt": 0,
  "refreshIn": 0,
  "token": "..."
}
```

On startup, the relay reuses the cached Copilot token if it has more than 60
seconds left. Otherwise it refreshes from `github_token`.

Authentication machinery does not log bearer values. That is not a guarantee
about secrets you include in prompts or tool results, including failure/debug captures.

## Streaming

The translated path converts Copilot chat chunks into Claude SSE, with explicit
block start/delta/stop ordering. The native path keeps Claude blocks and signed
thinking, and checks for a real terminal event instead of treating EOF as success.
Refusal, output-budget exhaustion and reported cache usage are separate from
HTTP 200 in completion diagnostics.

Advertising WebSearch does not disable streaming. Search decisions are intercepted
before client tool execution; native bridge search allows automatic selection and
up to five searches per turn, run in parallel. Continuation/history details are in
[Internals](EN-Internals.md).

## Debug captures and offline replay

Default `captureFailures: true` streams every admitted `/v1/*` POST's raw observed
client/upstream/downstream bodies to private disk under
`~/.copilot-relay/failures/<local-date>/<request-id>/`. After settlement it deletes
clean complete requests and keeps failures/indeterminate outcomes. Deletion is not
secure erasure. `false` disables failure-only recording, but `logLevel: debug`
still retains all admitted captures under `~/.copilot-relay/captures/<local-date>/<request-id>/`.
Both roots share `logRetentionDays`, with no total disk quota. Capture does not
change provider responses, routing or retries. Auth headers are excluded,
but prompts and tool results can themselves contain secrets: **never share these
captures wholesale**. Normal logs remain bounded one-line entries; capture failure
or overload is explicitly incomplete.

`copilot-relay replay <request-id|directory>` runs the current handler using only
recorded transport and refresh results, without sockets, authentication, or token/
config writes. A UUID searches both roots; duplicate IDs are refused. It replays
Messages and count-tokens captures; Responses and unknown paths are inspection-only
(`MALFORMED` in replay). A match means the local
transformation still matches, not that Copilot will answer the same way now. See
[Logs and troubleshooting](EN-Logging-Troubleshooting.md) for limits and exit codes.

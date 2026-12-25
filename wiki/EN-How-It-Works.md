# How copilot-relay works

[中文](ZH-How-It-Works.md)

Claude Code speaks the Claude Messages API, and Codex speaks the OpenAI Responses API.
`copilot-relay` runs on your machine, accepts both, and answers them with your GitHub Copilot
subscription. Clients talk to it at `http://127.0.0.1:4142`.

This is the short version. The map of the code is in [Architecture](EN-Architecture.md), and the
exact rules are in [Internals](EN-Internals.md).

## One request

```mermaid
sequenceDiagram
    participant C as Claude Code
    participant R as copilot-relay
    participant U as GitHub Copilot
    C->>R: Messages and tools
    R->>R: Check the request, fix its settings
    R->>U: The same request, translated if needed
    U-->>R: Answer, in one piece or streamed
    R-->>C: Claude answer, in one piece or streamed
```

- **Check.** The request must be addressed to the relay, carry your `apiKey` if you set one, and
  name a model from your list. Otherwise the relay refuses it. Without an `apiKey` nothing proves
  who is calling, so keep `host` on this machine or set a key first. See
  [Configuration](EN-Configuration.md).
- **Fix the settings.** A request keeps the settings it started with. A change to `config.yaml`
  applies to the next one.
- **Send.** Copilot has three interfaces, and the relay picks the one Copilot lists for the model.
  Claude models normally use `/v1/messages`, which is Claude's own format, so signed thinking and
  tool history pass through. Other models use `/responses` or `/chat/completions`, and the relay
  translates both ways.
- **Stream.** Answers stream as they arrive. The relay waits for the real end marker, so a broken
  connection is reported as an error and not as a finished answer.
- **Search.** The relay runs Claude Code's WebSearch itself through a Copilot model, up to five
  searches per turn, and then lets the model answer.

Codex uses `POST /v1/responses`; see [Codex](EN-Codex.md).

## Models

`models` in `config.yaml` is an ordered list of Copilot model IDs. A request must name one of them.
The relay never swaps in another model, not even for Claude Code's background requests. The first ID
is the default that setup writes and startup tests. See [Models](EN-Models.md).

## Sign-in

`copilot-relay auth`, or the first `start`, signs you in to GitHub with a device code and stores a
long-lived token. The relay trades it for a short-lived Copilot token and renews that by itself.
Neither token is written to the log.

## Start and stop

```mermaid
flowchart TD
    A["copilot-relay start"] --> B["Read config, add missing keys"]
    B --> C["Sign in or refresh the token"]
    C --> D["Check every model, test the first"]
    D --> E["Listen on host and port"]
    E --> F["Serve and watch config"]
    F -->|"stop, SIGINT or SIGTERM"| G["Close idle connections"]
    G --> H["Give active requests 2 seconds"]
    H --> I["Write remaining logs and exit"]
```

A failed check ends the start before the relay listens. `start` does not change any client's
settings; run `copilot-relay setup` for that. A new `host` or `port` needs a restart.
`copilot-relay start --background` runs the relay at every login; see [Run in the
background](EN-Background.md).

## Is it working?

`copilot-relay status` asks the relay whether it is up. That does not call Copilot, so it cannot see
an expired token. `copilot-relay status --deep` sends a small real request through Copilot. See
[Commands](EN-Commands.md).

## When something fails

The relay keeps a daily log, and private copies of the requests that failed. `copilot-relay replay`
runs such a copy again on your machine, without calling Copilot. It shows whether the relay still
handles the request the same way, not what Copilot would answer today.

These copies hold your prompts and tool results as they were, secrets included.
**Never share a whole copy.** What is stored, for how long, and how to turn it off are in [Logs and
troubleshooting](EN-Logging-Troubleshooting.md).

## Where to read the code

| Step | Source |
| --- | --- |
| Request checks and routes | `src/server.ts`, `src/routes/claude.ts` (`claudeRoutes`) |
| Choice of Copilot interface | `src/copilot/endpoint.ts` |
| Start, and `closeIdleConnections` on stop | `src/start.ts` (`startRelay`) |

# Configuration

[中文](ZH-Configuration.md)

Settings live in `~/.copilot-relay/config.yaml`. The first start creates the file. Later starts keep
your text, comments and values, and only add keys that are missing. An upgrade never changes a value
you already have.

`copilot-relay status` shows every key as the file has it now.

## Example

These are the defaults of a new install:

```yaml
host: 127.0.0.1
port: 4142
apiKey:
copilotBaseUrl: https://api.githubcopilot.com
upstreamProxy:
updateCheck: true
dailyBudgetUsd:
logLevel: info
captureFailures: true
logRetentionDays: 3
thinkEffort: max
upstreamTimeoutSeconds: 180
youngGenerationMiB: 4
webSearchBackend:
claudeUpstreamApi: auto
models:
  - gpt-6.2-astra
  - claude-opus-5.5
```

## Keys

| Key | Default | What it does |
| --- | --- | --- |
| `host` | `127.0.0.1` | The address the relay listens on. Set `apiKey` before you use any other address. See [Require a client key](#require-a-client-key). |
| `port` | `4142` | The port, from 1 to 65535. |
| `apiKey` | empty | The key each client must send. Empty accepts every client. See [Require a client key](#require-a-client-key). |
| `copilotBaseUrl` | `https://api.githubcopilot.com` | The Copilot API address. Change it only if your company uses its own. See [copilotBaseUrl rules](#copilotbaseurl-rules). |
| `upstreamProxy` | empty | The proxy for all calls to Copilot, GitHub and npm: empty, `env` or a URL. See [Proxy](#proxy). |
| `updateCheck` | `true` | Lets `status` ask npm for a newer version, at most once a day. `false` turns it off. See [Commands](EN-Commands.md). |
| `dailyBudgetUsd` | empty | A local day's estimated cost in USD, such as `25` or `7.50`. Above it, the relay logs one `error` entry and `status` and `usage --by day` show a warning. It never blocks a request. See [Commands](EN-Commands.md). |
| `logLevel` | `info` | `error`, `info` or `debug`. `debug` also stores every request and response body. See [Logs and troubleshooting](EN-Logging-Troubleshooting.md). |
| `captureFailures` | `true` | Keeps the bodies of failed or unclear requests on disk, **not redacted**. `false` stops this, but `debug` still stores all of them. See [Logs and troubleshooting](EN-Logging-Troubleshooting.md). |
| `logRetentionDays` | `3` | How many local days of logs and captures to keep, today included. At least 1. |
| `thinkEffort` | `max` | The effort when a request names none: `low`, `medium`, `high`, `xhigh` or `max`. See [Thinking effort](#thinking-effort). |
| `upstreamTimeoutSeconds` | `180` | The longest one request may wait for Copilot, all calls together. `0` removes the limit; the client's and Copilot's own limits still apply. |
| `youngGenerationMiB` | `4` | Memory for new objects, 0 to 64. See [Memory](#memory-young-generation-size). |
| `webSearchBackend` | empty | The model that runs web searches. It needs Copilot's `/responses`. Empty uses the first selected model that has it. |
| `claudeUpstreamApi` | `auto` | The Copilot route for Claude models: `auto`, `messages` or `chat-completions`. See [Choose Claude's upstream protocol](#choose-claudes-upstream-protocol). |
| `models` | see the example | The models clients may use, the default first. See [Models](EN-Models.md). |

## Edit the file

Use `copilot-relay models select` to change `models`: it checks the catalog and shows the result
before it saves. For other keys open the file:

```sh
${EDITOR:-vi} ~/.copilot-relay/config.yaml                             # macOS or Linux
yq -i '.models[0] = "gpt-6-astra"' ~/.copilot-relay/config.yaml        # one key, with yq v4
```

```powershell
notepad "$env:USERPROFILE\.copilot-relay\config.yaml"
```

- Write one `key: value` per line. Only `models` is a list, with one `- id` per line.
- An unknown key is ignored and kept. A key given twice, a wrong value or other YAML syntax is an
  error. The message never shows the value, and the file is left as it is.
- To get a default back, write the value. A running relay refuses a file with a missing key.

### Hot reload vs restart

The relay reads the file once a second. A valid edit applies to new requests; a request in progress
keeps its settings. Only these keys need `copilot-relay restart`: `host`, `port`, `upstreamProxy`
and `youngGenerationMiB`.

An invalid edit changes nothing. The relay logs one error and keeps the last good settings:

```text
Could not reload config (<path to config.yaml>): Invalid upstreamTimeoutSeconds: expected a non-negative integer (0 disables the deadline). Keeping the previous runtime settings.
```

A reload never writes client files. After you change `models` or `apiKey`, run `copilot-relay setup`
for the clients you use.

## Choose models and thinking effort

A client can use only the IDs in `models`. [Models](EN-Models.md) explains the order, the matching
and each client's picker. `copilot-relay models` lists what Copilot offers; `/model` changes the
model in a Claude Code session. To test one with a real request, run
`copilot-relay models --deep --model <id>`;
[Logs and troubleshooting](EN-Logging-Troubleshooting.md) explains the result.

A model can refuse a client feature. On 2026-09-23 `claude-opus-5.5` answered a `tool_choice` of
`tool` or `any` with HTTP 400 on the chat route; automatic choice worked. The relay passes such an
error on. It does not change the request to `auto`.

### Thinking effort

The first of these that is set decides:

1. `output_config.effort` in the request, as Claude Code sends it.
2. `reasoning_effort` in the request, an older field.
3. `thinkEffort` in the config.

`thinking.budget_tokens` is not an effort and is not turned into one. Then the catalog decides what
the relay sends:

| The catalog says | The relay sends |
| --- | --- |
| The model has this level | The level |
| The model has other levels | The highest one below it, else the lowest. `grok-4.7` has no `max`, so it gets `xhigh`. |
| The model has no effort (`reasoning_effort` is `false`, empty or left out) | None. If the request itself asked for an effort, it gets HTTP 400 `relay_unsupported_effort`. |
| Nothing about the model's abilities | The level, unchanged |

`none` works only in a request, for a model that has it. In the config it is an error:

```text
Invalid thinkEffort. Valid values: low, medium, high, xhigh, max. "none" is not allowed as a configured default.
```

You can change the effort in the middle of a Claude Code session. The new level starts with your
next message or the next tool result. On the chat and Responses routes this can cost a cache hit; on
native Messages it need not. See the
[official effort guide](https://platform.claude.com/docs/en/build-with-claude/effort). More effort
usually costs more time and more tokens.

### Context and output budgets

The relay never cuts a prompt. It keeps a small output budget, but sends at least the 16 tokens that
`/responses` needs. Copilot decides whether a prompt fits. Each start logs the limits of your models
in `Model token limits` lines, and `GET /v1/models` returns them. The catalog gave this on
2026-09-23:

| Model | Total context | Maximum prompt | Maximum output |
| --- | ---: | ---: | ---: |
| `claude-opus-5.5` | 1,000,000 | 1,000,000 | 128,000 |

Prompt and reply share the total, so a full prompt leaves no room for a full reply. `[1m]` at the
end of an ID tells Claude Code to count a 1M window; it does not make the model larger. For a
smaller window use the plain ID.

`copilot-relay setup claude-code-cli` writes the budgets for you. To set them by hand for one
session, use the numbers of your own catalog:

```sh
CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000 claude --model 'claude-opus-5.5[1m]'
CLAUDE_CODE_MAX_CONTEXT_TOKENS=500000 claude --model grok-4.7
```

In PowerShell set `$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = "128000"` first, then run `claude`. See
Claude's
[context rules](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id).

`/v1/messages/count_tokens` is a local estimate, not a bill. An image always counts as 4,096 tokens.

### Recommended auto-compact window

With 1M models, let Claude Code compact at **800K** tokens. A full reply needs 128,000 of the
1,000,000, which leaves 872,000 for the prompt. The other 72,000 are room for tool output and
counting errors. This is advice with a margin, not a measured best value. Claude Code's own default
can be too close to 1M.

| To set it | Use |
| --- | --- |
| Now, and save it | `/autocompact 800k` in a session |
| For one launch | `claude --autocompact 800k` |
| In `~/.claude/settings.json` | `{ "autoCompactWindow": 800000 }` |
| From the environment; it wins over the others | `CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000 claude` |
| Back to the default | `/autocompact auto`, after you remove the variable |

The variable takes a plain number, not `800k`. For a smaller model, subtract the reply you plan for
from the total window, take the prompt limit if it is lower, and leave some room. Use the smallest
result of the models you switch between. Keep auto-compact on. See the
[official guidance](https://code.claude.com/docs/en/model-config).

## Choose Claude's upstream protocol

`claudeUpstreamApi` matters only for models whose ID starts with `claude-`:

| Value | Route |
| --- | --- |
| `auto` | Native `/v1/messages` when the catalog lists it, else `/chat/completions` or `/responses`. |
| `messages` | Always `/v1/messages`, even when the catalog does not list it. |
| `chat-completions` | Always `/chat/completions`. If the catalog excludes it, the request fails. |

For every other model, `supported_endpoints` in the catalog decides between `/chat/completions` and
`/responses`. When both are listed, or the catalog says nothing, GPT-5.4 (not mini), GPT-5.5,
GPT-5.6 and GPT-6 Astra use `/responses` and the rest use chat.
`copilot-relay models --deep --model <id> --details` shows the reason as `route_source`.

What the choice changes for Claude:

- **Native keeps signed thinking, cache marks and system messages as sent.** The chat route turns
  them into other forms. [Prompt caching](EN-Prompt-Caching.md) compares the two.
- **Structured output.** Native passes `output_config.format` on. The other routes send the JSON
  schema as a field and as a closing instruction, and nobody checks the reply. `gemini-4-neon` needs
  a larger budget with a schema: on 2026-12-07, 300 tokens gave no text and 2,000 worked.
- **WebSearch on native needs automatic tool choice.** A forced search is refused with HTTP 400.
- **A search conversation stays on its route.** After you switch, start a new one.

The relay never moves a failed or refused native request to another route. An install that saved
another value keeps it; set `auto` to switch.

## Require a client key

By default the relay asks nobody for a key. With `host: 127.0.0.1` only programs on your computer
can connect. With any other address, **every client that reaches the port can use your Copilot
account**. Set `apiKey` first:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

```yaml
apiKey: <the value it printed>
```

Clients send it as `x-api-key: <key>` or `Authorization: Bearer <key>`. Any other request gets HTTP
401 before its body is read. Only `GET /healthz` and `GET` or `HEAD /api/hello` stay open.

- A key has at least 16 visible ASCII characters and no spaces. Put quotes around one that starts
  with `#`. Without them YAML reads a comment, the key is empty and **the check is off**.
- Logs, `status` and `models` show the key as `[redacted]`. Captures leave out the header that
  carries it, but a key inside a prompt is stored.
- Keep `config.yaml` private. A new file is readable only by you, but the relay never changes the
  mode of an existing one. On macOS and Linux it logs an error when others can read the key; run the
  `chmod 600` it names.

### Reach the relay from your other devices

Set `host` to the exact address your device will use, such as `192.168.1.20`, and restart. The relay
refuses a request that names another host with HTTP 403. `0.0.0.0` listens everywhere but accepts
only local names, so another device cannot use it. Without `apiKey` the relay still starts there,
and logs a warning.

The relay speaks plain HTTP. On a network you do not trust, others can read the key and your
prompts.

### Personal use only

The relay is for the GitHub account that ran `copilot-relay auth`, used by that account's owner.
Every request runs on your Copilot seat and counts toward your account's limits and charges, whoever
sent it. The relay cannot tell who that is: it only checks `apiKey`.

This is the project's rule, not only a security setting. Copilot is
[licensed per user](https://docs.github.com/en/billing/concepts/product-billing/github-copilot-licenses),
and [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)
do not allow sharing a login. Sharing your relay may break them and get your account suspended.

- Keep `apiKey` to yourself. It keeps others out; it is not a way to share.
- Do not let another person reach the relay through `0.0.0.0`, a LAN address, port forwarding or a
  tunnel such as ngrok or Tailscale Funnel. Another address is for your own devices.
- Do not point another person's client at your relay, even one that needs no subscription. The
  GitHub Copilot app needs only a GitHub sign-in for a custom provider, so its user would use your
  seat.
- Each person installs the relay and signs in with their own Copilot account.

### Rotate the key

1. Change `apiKey` in `config.yaml`. The next request must carry the new key.
2. Run `copilot-relay setup` for each client, or change its key yourself. A restart of the relay
   does not do this.
3. Restart running clients. Until then they send the old key and get HTTP 401.

## Proxy

`upstreamProxy` sends every call to Copilot, GitHub and npm through an HTTP proxy, sign-in and
`copilot-relay usage` included. Calls to the relay itself never use it. It needs a restart.

| Value | Route |
| --- | --- |
| empty | Direct. `HTTPS_PROXY` and `HTTP_PROXY` are ignored. |
| `env` | `HTTPS_PROXY`, else `HTTP_PROXY`, read at start. Hosts in `NO_PROXY` connect directly. Lower-case names work too. |
| a URL | That proxy, such as `http://proxy.example:3128`. |

- Write `env` in lower case. The system's proxy settings and PAC files are not read.
- HTTPS stays encrypted through the proxy.
- **For a relay in the background, write a URL.** It does not see your shell's variables.
- A URL starts with `http://` or `https://` and has no path, query or fragment. `socks5://` does not
  work.
- For a login, write both parts: `http://user:password@proxy.example:3128`. Percent-encode special
  characters, such as `%40` for `@` and `%23` for `#`.
- With `env`, only `http://` and `https://` proxies work too. Any other value, such as
  `HTTPS_PROXY=socks5://…`, stops the start with an error that names the variable, not its value.
- With `env`, a user name without a password is accepted, and no login is sent.
- `status` and the start log show only the proxy's origin. The log replaces `user:password` with
  `[redacted]`, but not a user name or password alone, nor a pair shorter than 8 characters.

If a call fails, `upstreamProxy` is empty and a proxy variable is set, the relay logs one hint that
says to use `upstreamProxy: env`.

## copilotBaseUrl rules

The value must be a full `http://` or `https://` URL without a user name or password. Percent-encode
quotes, backticks, angle brackets and spaces, such as `%20` for a space. Otherwise the relay does
not start.

A path can hold a secret, so logs and `status` show only the origin:

```text
copilot base url: https://gateway.example (path/query/fragment hidden)
```

## Memory: young generation size

`youngGenerationMiB` limits the memory V8 keeps for new objects, in MiB for each of its two halves.
Node alone may take up to 64. With `4`, twelve 4 MB requests peaked at about 275 MB instead of 317
MB and settled at 230 MB instead of 317 MB, for a few more milliseconds per request. An idle relay
uses about 70 MB either way.

`start` and `restart` apply it by starting the process again once, with the same pid and with
`--max-semi-space-size` in `NODE_OPTIONS`. The log says what is in use:

| Log line | When |
| --- | --- |
| `Young generation: 4 MiB semi-space limit` | The limit applies. |
| `… no semi-space limit (youngGenerationMiB: 0)` | You set `0`, which leaves the size to Node. |
| `… limit set by NODE_OPTIONS or the command line` | You already gave Node a limit. Yours wins. |
| `… Node default (relaunch …)` | Windows, or Node older than 26.1. Set `NODE_OPTIONS=--max-semi-space-size=4` yourself. |
| `… Node default; next start applies the limit` | This start converted an old config file. |

Use a higher value, or `0`, if speed matters more to you than memory.

## Client setup files

`start` never writes a client's files. `copilot-relay setup` and **Save and apply** in
`models select` do, after you confirm. [Commands](EN-Commands.md) lists the files of each client;
[Codex](EN-Codex.md) and [Copilot app and CLI](EN-Copilot-App.md) have their own pages.

### Claude Code settings

`copilot-relay setup claude-code-cli` writes the model picker ([Models](EN-Models.md)) and these
variables to `~/.claude/settings.json`:

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | The relay's address |
| `ANTHROPIC_AUTH_TOKEN` | Your `apiKey`, or `dummy` when there is none. Never your GitHub or Copilot token. |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | The **smallest** limits of your models, because Claude Code has one budget for all |
| `CLAUDE_CODE_AUTO_MODE_SERVER` | `0`, only when you have not set it |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | The model for background work such as titles: your cheapest one by output price, then input price, or the first when none has a price |

- A background model you set yourself stays. Setup later changes only a value it wrote, which it
  records in `COPILOT_RELAY_MANAGED_BACKGROUND_MODEL`.
- A budget you set yourself stays, and setup reports it. If the catalog lacks a limit, setup writes
  no budget. The relay still applies each model's own limit.
- `CLAUDE_CODE_AUTO_MODE_SERVER=0` stops a notice about auto mode that cannot apply through the
  relay; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md). Remove it if Claude Code
  later connects without the relay.
- The file becomes readable only by you on macOS and Linux. A file that is not valid JSON, or that
  uses another provider or key, is left alone.

## Back up and restore

Before the relay changes an existing client file, or converts an old `config.yaml`, it saves the
first original under `~/.copilot-relay/backups/` and tells you where. It keeps one copy per file,
from before the first change. A backup can hold keys, so keep it private.

To restore a file:

1. Close the client. For `config.yaml`, stop the relay.
2. If you want to keep later edits, copy the current file somewhere else. A restore removes them.
3. Copy the backup to its original place, then open the client or start the relay.

If setup says it could not back up a file, no client file was written. Let any other setup finish
and try again. If the message stays and no setup is running, you may delete a **completely empty**
folder inside `backups/`. Never delete `backups/` itself, a file in it, or a folder that is not
empty. Backups need a local disk that supports hard links.

### Upgrade from a two-model config

An old file has `gptModel` and `opusModel` instead of `models`. Run `start` or `restart`, or save in
`setup` or `models select`. The relay backs up the file, writes one `models` list with the GPT model
first, and drops `claudeSetup` and `codexSetup`. The rest of the file stays, and no client is
changed.

- Read-only commands, such as `status`, understand the old file and leave it alone.
- A file that mixes old and new model keys is an error. Keep one format.
- To go back, restore the backup and install the older relay version.

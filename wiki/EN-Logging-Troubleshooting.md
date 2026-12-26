# Logs and troubleshooting

[中文](ZH-Logging-Troubleshooting.md)

Find your symptom below, or start with the first checks. All options are in
[Commands](EN-Commands.md).

## First checks

| Question | Run |
| --- | --- |
| Is the relay running, and did requests fail in the last hour? | `copilot-relay status` |
| Does Copilot answer through it? | `copilot-relay status --deep` |
| What is failing right now? | `copilot-relay logs --errors` |
| What happened to one request? | `copilot-relay logs --request <id>` |
| Does one model work? | `copilot-relay models --deep --model <id>` |
| Can I run a failed request again without calling Copilot? | `copilot-relay replay <id>` |

`status` exits `0` when the relay runs and answers, `1` when none runs, and `2` when it does not
answer or its state is unknown.

**Only `--deep` proves that Copilot answers.** Plain `status`, `/healthz` and `/v1/models` never
contact Copilot, so they pass even when your sign-in has expired. `--deep` sends a real, short
request and uses a few tokens. `output budget exhausted before visible text` still means success:
the model used the small budget to think.

## Find one failed request

1. **Get its ID.** Errors from the relay end in `(request_id=<id>)`. Each reply also has it in the
   `x-copilot-relay-request-id` header. Otherwise look at `copilot-relay logs --errors`.
2. **Read its entries** with `copilot-relay logs --request <id>`. The first 8 characters are enough.
   It searches every day that is kept.
3. **Look at the outcome, not only the HTTP status.** A stream opens with HTTP 200 before Copilot
   answers. The `request outcome` entry says how it ended; see [Read an entry](#read-an-entry).
4. **Replay it** with `copilot-relay replay <id>` if the relay kept a capture. See
   [Debug captures and offline replay](#debug-captures-and-offline-replay).

`unknown` in an entry means that nothing was reported. It does not prove a network or provider
failure.

## Test a model

```sh
copilot-relay models --deep --model claude-opus-5.5 --details
```

This sends one short, real request through a relay inside the command, not through the one that is
running. It uses your quota. Without `--model` it tests every model. A pass does not explain why a
long conversation failed.

| Status | Meaning |
| --- | --- |
| `PASS` | The model answered with text. Tools and other effort levels are not tested. |
| `INCOMPLETE` | The answer did not finish, usually because the output budget ran out. |
| `FAIL` | An error, a timeout, a refusal, an empty answer, or another model answered. |
| `SKIPPED` | Nothing was sent. The catalog lists no route, effort or chat type the relay can use. |
| `NOT_TESTED` | The time limit passed or you stopped the command first. |

`*` after a result means that the catalog did not list the model's efforts or endpoints. The command
prints a next step for most failures. `--details` adds the evidence:

- `planned_route` and `route_source` say which endpoint was chosen and why: `catalog`, `policy`
  (`claudeUpstreamApi`), `legacy` (the catalog says nothing) or `unavailable`.
  `advertised_endpoints` is what the catalog lists as `supported_endpoints`.
- `client_http`, `upstream_http` and `outcome` are separate. HTTP 200 with `refusal` is a refusal.
- `effort=omitted` is normal for a model without `reasoning_effort` in the catalog.
- `capture=complete` comes with the `replay` command to run. `capture=off` means none was kept, and
  `capture=incomplete` that it cannot be replayed.

## Startup failed

**You see** `Startup preflight failed` or `copilot-relay could not start`, and the command exits
`1`.

| The message says | Do this |
| --- | --- |
| `A relay already runs on …` | Use it, or run `copilot-relay stop` first. |
| `Required Copilot model(s) unavailable upstream` | Choose models your account has with `copilot-relay models select`. |
| `Preflight failed for model=…` | The status and text behind it are Copilot's. Test the model, or choose another default. |
| `EADDRINUSE` | Another program uses the port. Change `port`; see [Configuration](EN-Configuration.md). |
| `Invalid <key>` or a config line | Fix `config.yaml`; see [Configuration](EN-Configuration.md). |
| 401, 403 or a token failure | Run `copilot-relay auth`, then start again. |
| `Upstream request failed without a response` | Your network needs a proxy. Set `upstreamProxy`; see [Configuration](EN-Configuration.md). |

For a relay in the background, `status` shows how the last run ended; see
[Run in the background](EN-Background.md).

## The config is broken, or `stop` does not finish

**You see** `status` exit `2`, or `Could not reload config` in the log.

**Why:** the file has an error or lacks a key. A running relay keeps its last good settings.

**Do:** fix the file; the relay reads it again within a second. `copilot-relay stop` also works with
a broken file. If it says it could not confirm that the relay stopped, run it again. Check what a
process is before you kill it yourself.

## A new version did not take effect

**You see** `version … MISMATCH` in `status`.

**Why:** `npm install -g` replaces the files, but the running relay keeps the old version. The first
line of `status` is the command you ran; `version` is the relay that answers. `unknown` means a very
old relay.

**Do:** run `copilot-relay restart`. If a job you wrote yourself runs the relay, restart that job.

## Request returns 400 or 500

| You see | Why | Do this |
| --- | --- | --- |
| 400 `The requested model is not allowed` | The model is not in `models` | See [Wrong model](#wrong-model-or-model-not-allowed) |
| 400 `relay_unsupported_effort` | The model has no effort setting | Remove the effort from the request |
| 400 about `system controls` | On a translated route, a system message may only change `effort`, to `low` to `max` | Use `claudeUpstreamApi: auto`, or remove the control |
| 400 on a forced WebSearch, or on old search history | Native Messages needs automatic tool choice and its own search history | Start a new conversation |
| 400 with Copilot's own text | Copilot refused a field or a tool | Read it with `logs --request`. Update the client if it sent something new |
| 401 `Missing or invalid API key` | The client does not send the relay's `apiKey` | See [Claude Code settings](#claude-code-settings-are-wrong) |
| 403 `Request authority` or `origin is not allowed` | The request names another host, or comes from a web page | Use the exact address in `host` |
| 415 | The body is not sent as `application/json` | Set the content type |
| 429 | Copilot limits your requests | Wait. Retries and tests count too |
| 500 `Unsupported Claude API route` | The path is wrong | Check the base URL in the client; see [Codex](EN-Codex.md) |
| 500 `Internal server error` | A bug, or an answer the relay could not read | Read it with `logs --request`, and replay it |

If the error is about your sign-in or access to a model:

```sh
copilot-relay auth
copilot-relay restart
copilot-relay status --deep
```

Do not check this with `/v1/models`. It only lists your config. A 403 can also mean that your plan
or company does not allow the model; a new sign-in does not change that.

## Could not reach Copilot

**You see** HTTP 502 or a stream error,
`Could not reach Copilot: network failure after N attempts.`, or `failed (network)` in `status`.

**Why:** the connection broke. The relay tries again by itself, but Copilot bills what it receives:

| Failure | Sent at most |
| --- | --- |
| No connection was opened, or `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` | 5 times |
| Any other lost connection, such as `ECONNRESET`, or a 5xx answer | 2 times, also when both kinds mix |

After a lost connection it waits 2, 4, 8 and 8 seconds. A stream that has started is never sent
again.

**Do:** `copilot-relay logs --errors` shows the cause.

- `ERR_SSL_TLS_ALERT_BAD_RECORD_MAC` means that the data was damaged on the way. If large requests
  fail most, try another network or Wi-Fi band.
- A router, VPN or proxy that drops idle connections in under 50 seconds can break the next request.
  The relay then sends it again, or it ends as a timeout.
- Behind a company proxy, set `upstreamProxy`; see [Configuration](EN-Configuration.md).

## Prompt is too long

**You see** `prompt is too long: 131008 tokens > 128000 maximum`, or Claude Code compacts.

**Why:** Copilot refused the prompt because it is over the model's limit. Without numbers, the
request body was over about 5 MiB (HTTP 413). The relay never shortens a prompt. It uses Anthropic's
wording so that Claude Code knows to compact. The limit can depend on the route: for
`claude-haiku-4.5`, Copilot named 200,000 on `/v1/messages` and 136,000 on `/chat/completions`.

**Do:** run `/compact`, start a new conversation, or use a model with a larger limit. For long
sessions set the 800K auto-compact window in [Configuration](EN-Configuration.md).

## "Safeguards flagged this message"

**You see** this text in Claude Code, and a `request refused` entry in the log.

**Why:** the model or Copilot stopped the answer: `refusal`, or `content_filter` on
`/chat/completions`. The relay does not try another route. The entry, and `diagnostics` in the
capture's `meta.json`, hold counts and labels, never your text:

| Field | Meaning |
| --- | --- |
| `upstream_path`, `upstream_request_id` | The call that refused |
| `refusal_category` | The provider's reason, such as `cyber`. `unreported` means none; Copilot's chat route never gives one |
| `reasoning_chars`, `text_chars` | How much thinking and visible text came before the stop |
| `reasoning_signature` | Whether a signature for the thinking was `forwarded`, `dropped` or `absent` |
| `thinking_history`, `thinking_unsigned` | Earlier thinking blocks in the request, and how many have no signature |
| `thinking_replay` | How they were sent: `text`, `omitted`, `blocks` or `none` |
| `thinking_replay_chars`, `assistant_text_chars` | Thinking sent as normal text, and visible assistant text |
| `prior_refusals` | Refusals that Claude Code noted earlier in this conversation |

**Do:** try again in a new session, because the stopped answer stays in the old one. Use
`claudeUpstreamApi: auto`, so Claude models use native Messages and keep their signed thinking. With
`unreported`, `thinking_replay=text` and a large `thinking_replay_chars`, the cause may be
[earlier thinking shown as text](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback).
The entry alone does not prove it.

## Wrong model, or model not allowed

**You see** another model than you expected, or HTTP 400 `The requested model is not allowed` (for
Codex `relay_model_not_allowed`, or `missing_model` when there is no name).

**Why:** a client may use only the IDs in `models`. The relay never picks another model.

**Do:** in `copilot-relay logs --request <id>`, compare `requested_model`, what the client sent,
with `upstream_model`, what Copilot got. Then add the ID to `models`, or change it in the client.
Claude Code's titles, Explore, Haiku and subagents also name models; see [Models](EN-Models.md).

## Wrong think effort used

**You see** `effective_think_effort` in the `Model request` entry differ from what you want.

**Why:** the request's own effort wins over `thinkEffort`, and the relay sends only a level the
model has. `requested_think_effort=unset` means that the request named none. `omitted` means that
the model has none.

**Do:** set it in the client, or change `thinkEffort`. The rules are in
[Configuration](EN-Configuration.md).

## WebSearch fails or returns no results

**You see** a search error in the answer. The reply itself is still HTTP 200.

**Why:** the relay runs each search as its own Copilot `/responses` request. The text says what
happened:

| Text | Do this |
| --- | --- |
| `requires a compatible chat model with a Responses endpoint` | Select a model with `/responses`, or set `webSearchBackend` |
| `upstream … (HTTP 503; model …)` | 429: wait. 401: sign in. 403: the account has no access. 5xx: try later |
| `The connection to Copilot failed` | See [Could not reach Copilot](#could-not-reach-copilot) |
| `response incomplete (max_output_tokens)` | The search used up its output budget, at most 1,200 tokens. Ask a narrower question |
| `response incomplete (content_filter)`, `failed`, `cancelled`, `not complete` | Copilot did not finish. The relay does not use partial links or try again |
| `without usable source URLs`, `without extractable text or sources` | The search gave no link. Ask in another way, or set another `webSearchBackend` |
| `Not searched: this turn allows at most 5 web searches` | Ask again in the next turn. A tool can set a lower limit |

`Copilot web search completion` in the log has the search model, status and token counts, never the
query. Links in a text do not prove that a search ran.

## Slow responses

**You see** a long wait, HTTP 499 or HTTP 504.

| Status | Why | Do this |
| --- | --- | --- |
| 504 `upstream_timeout` | `upstreamTimeoutSeconds` passed | Raise it, or set `0` for no limit |
| 499 | The **client** closed the request first | Raise the client's own timeout. The relay's setting does not help |

For a slow answer run `copilot-relay logs --request <id>`. Compare `ms=` in `return from upstream`
with the time in `POST … -> 200`, or in `stream completed` for a stream. If they are close, the time
went to Copilot or the model. A lower effort or a shorter conversation is often faster.

## Prompt-cache hit rate dropped

**You see** a lower rate in `copilot-relay cache`.

**Do:** run `copilot-relay cache --hourly` to find the hour it changed. Then look at what changed:
the model, `claudeUpstreamApi`, the client version, or longer pauses between your messages. A pause
of more than 5 minutes often loses the cache. [Prompt caching](EN-Prompt-Caching.md) explains the
numbers and what each model does.

## Sign-in waits or seems stuck

**You see** a code and a URL, and the command waits.

**Why:** it waits until you enter the code in the browser. It stops when the code expires, after
about 15 minutes, or at once when you refuse. A network error is tried again.

**Do:** open the URL and enter the code. If it expired, run `copilot-relay auth` again. Behind a
proxy set `upstreamProxy` first. On Windows a click in the window can pause all output; press
**Esc** or **Enter**.

`Logged in; GitHub user unavailable` is fine: the sign-in was saved, only your name is missing.

## Token cache problems

**You see** `Failed to refresh Copilot token`, or HTTP 401 again and again.

**Why:** `~/.copilot-relay/github_token` is your sign-in. From it the relay gets a short-lived
Copilot token, kept in `copilot_token.json`, and renews it before it ends. If Copilot rejects the
token early, the relay renews it once and sends the request again.

**Do:** if one refresh failed, wait; the relay tries again after a minute. If it keeps failing, run
`copilot-relay auth`, then `copilot-relay restart`. You need not delete a file. Never print or share
these two files.

## Claude Code settings are wrong

**You see** Claude Code use another service, an old model list, or HTTP 401.

**Why:** `start` never writes client settings, and a running client keeps the settings it loaded.

**Do:** run `copilot-relay setup claude-code-cli --details`. It writes the settings and names any
shell variable or setting that wins over them. Then restart Claude Code. In
`~/.claude/settings.json`, `ANTHROPIC_BASE_URL` should be `http://127.0.0.1:4142` or your own `host`
and `port`, and `ANTHROPIC_AUTH_TOKEN` your `apiKey`, or `dummy` without one. With an `apiKey` the
file holds a secret: do not print or share it.

## Claude Code says the session isn't eligible for auto mode

**You see** `this session isn't eligible because your requests go through 127.0.0.1:4142`.

**Why:** auto mode asks the server to check actions such as shell commands. Those checks do not get
through the relay, so Claude Code sends its own check requests, which are billed as before. Nothing
is broken.

**Do:** set `CLAUDE_CODE_AUTO_MODE_SERVER=0`, which `copilot-relay setup claude-code-cli` does when
you have not set it. It stops the notice, not the requests. The variable is temporary; see
[Claude Code's page](https://code.claude.com/docs/en/auto-mode-classifier-billing).

## Copilot plan and quota

`copilot-relay usage` asks GitHub for your plan and quotas. No relay needs to run. Numbers are
GitHub's own; `?` or `not reported` means that GitHub did not send the value.

`--json` prints `copilot_plan`, `access_type_sku`, `quota_reset_date` and `quota_snapshots`. The
last one always has `chat`, `completions` and `premium_interactions`, each with `unlimited`,
`entitlement`, `remaining`, `percent_remaining`, `overage_permitted`, `overage_count`,
`token_based_billing` and `credits_used`. A value GitHub did not send is `null`.

A failure prints one line and exits `1`:

| Message | Do this |
| --- | --- |
| `No GitHub token at …`, or `GitHub rejected the stored token` | Run `copilot-relay auth` |
| `Could not read the config at …`, or `Invalid HTTPS_PROXY` or another proxy variable | Fix it; see [Configuration](EN-Configuration.md) |
| `Could not reach GitHub`, or `did not answer within 30 seconds` | Check the network and `upstreamProxy` |
| Another HTTP status, or `not a JSON object` | GitHub's answer was not usable. Try later |
| `contains the stored token, so none of it is printed` | Something between you and GitHub returns your token. Check the proxy |

## Log format and retention

The log is `~/.copilot-relay/logs/copilot-relay.<local-date>.log`. A new file starts at local
midnight. Each entry is one line, `<UTC time> <level> <message>`:

```text
2026-06-06T04:00:00.000Z info request_id=3b241101-… POST /v1/messages -> 200 1234ms
```

| `logLevel` | What is logged |
| --- | --- |
| `error` | Failures and refused requests. `status` and `cache` cannot count requests from it |
| `info` | Also each request, its model, effort, upstream calls, outcome and token use |
| `debug` | Also health checks and more timing. **It stores the body of every request** in a capture |

- `logRetentionDays` counts local days, today included: `3` keeps today and the two days before. The
  date in the file name decides. A log without a date in its name is never deleted.
- There is no size limit. A long value is cut and marked `[truncated]`, and an entry has at most 64
  KiB.
- If you move or delete today's file, the next entry starts a new one. On Windows, wait a second
  after the last entry or stop the relay before you move the folder.

### Read an entry

| Entry | What it tells you |
| --- | --- |
| `request received`, `POST /v1/messages -> 200 1234ms` | The request and the HTTP status the client got. `error="…"` follows a failure |
| `Model request` | `client` (`claude`, `codex`, or `generic` for the start check), the models, the efforts, and `initiator`: `user` for a prompt a person typed, `agent` for the rest |
| `send upstream`, `return from upstream` | One call to Copilot, with its `path`, `status`, `ms` and `attempt` |
| `request failed; retrying (1/5)` | A lost connection that is sent again, with the cause |
| `Failed to create responses`, `Failed to create chat completions` | Copilot's error, then a part of the request |
| `completion path=…` | How one Copilot answer ended, with its tokens; `session`, a short one-way hash, when the client named its session; `estimated_cost_usd` when the model has a price |
| `stream completed` | The stream closed. It does **not** mean that the answer was good |
| `request outcome` | How the whole request ended: `stop_reason` or `finish_reason`, `terminal`, `error` and tokens |
| `capture=… capture_state=complete` | Where the failed request is stored |
| `Preflight OK: probed default …` | The start check passed for the default model only |

A missing token count is unknown, not zero.

## Debug captures and offline replay

A capture is a folder with the full bodies of one request, as sent and received. **Bodies are not
redacted.** They can hold prompts, code, tool results and any secret in them.

| Setting | What stays on disk | Folder in `~/.copilot-relay/` |
| --- | --- | --- |
| `captureFailures: true` (default) | Requests that failed, were refused or ended unclearly | `failures/<local-date>/<request-id>/` |
| `logLevel: debug` | Every `POST /v1/*` that passes the address, key and type checks | `captures/<local-date>/<request-id>/` |
| `captureFailures: false` with `info` or `error` | Nothing | |

- **By default, the bodies of a good request normally never reach the disk.** The relay keeps them in
  memory and writes them only when the request is one to keep. Two cases are written while the
  request runs, and deleted if it ends well: an answer over 256 KiB, and requests that together hold
  over 16 MiB. That is not a secure erase. To store no bodies, use the last row.
- **A crash can lose the capture of a request that was still running.** A normal stop writes it.
- Use `debug` only for a short time. It stores all requests, not only the one you look for, and it
  cannot bring back earlier ones.
- Folders are readable only by you on macOS and Linux. Sign-in headers, tokens and the `apiKey`
  header are left out.
- Kept: HTTP errors, stopped requests, refusals, failed searches, broken streams and failed
  attempts. Not kept: a good answer, an answer that only reached its token limit, and a lost
  connection that a retry made good.
- Captures follow `logRetentionDays`. One that may still be in use, or holds unknown files, stays.
  **There is no size limit**, so check the folder after a long debug session.
- A request body over 8 MiB, a slow disk or a stopped relay leaves an incomplete capture. The
  request itself is not affected. `meta.json` says what is missing.

### Replay

```sh
copilot-relay replay <request-id>
copilot-relay replay /absolute/path/to/capture-directory
```

Replay runs the recorded request through the installed relay, with the recorded answers. It never
contacts Copilot, uses no sign-in and writes nothing. It works for `/v1/messages`, its
`count_tokens` and `/v1/responses`.

| Result | Exit | Meaning |
| --- | ---: | --- |
| `MATCH` | `0` | The relay does the same again, including the same error. It does not say that the answer was good. |
| `DIFF` | `2` | The relay now acts differently. The list has paths and reasons, never your text. |
| `INCOMPLETE` | `2` | The recording did not finish. |
| `UNSUPPORTED` | `1` | Replay cannot run that path. |
| `MISSING`, `MALFORMED` | `1` | No such capture, two with the same ID, a damaged one, or one over 16 MiB of metadata or 256 MiB of bodies. |

An older capture can show `DIFF` only because an error text or the model rules changed. `MALFORMED`
at `capture.format` means that an older relay recorded it; replay it with that version.

## Share a log safely

**Never share a whole capture.** The log hides known tokens, the `apiKey` and the paths of private
gateways, but an error can hold a part of a request. Read everything before you share it.

A good bug report has:

- the time, the request ID and its entries from `copilot-relay logs --request <id>`, checked by you
- the output of `copilot-relay status` and the result of `replay`; `NO_COLOR=1` removes the colors
- the config keys that matter, without `apiKey`, proxy logins and private addresses

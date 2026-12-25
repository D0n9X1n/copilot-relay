# Configuration

[中文](ZH-Configuration.md)

## Minimal config

The first start creates `~/.copilot-relay/config.yaml`. The first entry in `models` is the default:

```yaml
models:
  - gpt-6.2-astra
  - claude-opus-5.5
apiKey:                     # set a key before binding beyond 127.0.0.1
```

Changes apply to new requests without restarting. To review or apply the list, see [Models](EN-Models.md).

### Upgrading from a two-model configuration

Start the relay or confirm a save in `copilot-relay setup`. You do not need to move the old file. The relay saves a private copy under `~/.copilot-relay/backups/`, then converts `gptModel` and `opusModel` into one list, GPT first. It drops `claudeSetup` and `codexSetup` without changing any client. Their snake_case spellings are also recognized. Your key, host, port and proxy stay in place. If old and new model settings are mixed, or the file cannot be safely converted, setup leaves the original alone.

Read-only commands such as `status` do not convert the file or create a backup. When you apply client setup, the relay also keeps the first original of each existing settings file it will replace. A backup may contain credentials: keep it private. To **restore**, close the affected client (or stop the relay), copy the reported backup back to its original location, then reopen the client. To return to the old relay format, use the matching older relay version. Restoring the first original also removes any later edits to that file. Keep a copy of your current settings if you want to keep those edits. If setup reports an incomplete backup, let any other setup finish and retry. If the warning persists, keep the original settings file. Once no setup or upgrade is running, a **completely empty** per-file folder under `backups/` contains no recovery copy: you may remove that empty folder and retry. Never remove the top-level backup folder, a file, or a nonempty folder to clear the warning. A filesystem without hard-link support needs a supported local volume instead.

## The file

`copilot-relay` stores runtime configuration under:

```text
~/.copilot-relay/config.yaml
```

The file is created from the package template on first start. On subsequent
loads, the relay preserves your existing text, comments, key order, unknown flat
scalar keys, and explicit values; it appends defaults only for absent keys.
Writes use a checked file snapshot and atomic replacement of the resolved target,
so a symlink remains a symlink and detected concurrent edits are not overwritten.
Upgrades do not migrate saved values to new defaults.

Use flat scalar keys, except for the `models:` block sequence. Invalid known values, duplicate keys (including
aliases), and unsupported syntax fail before write-back; the file is left for you
to correct. Empty `webSearchBackend` is valid, not an instruction to erase other
settings. Hot reload is **read-only** and accepts only a stable, valid document
containing every materialized key; a partial or empty editor save keeps the last
valid runtime settings. Restore the missing keys rather than deleting one to
request its default. See [Internals](EN-Internals.md) for the writer's guarantees.

To see every key after defaults are resolved, and which of them need a restart,
run `copilot-relay status`. These are the values *on disk*, not proof the daemon
has loaded them. With broken config, `status` exits `2` with a safe diagnostic;
`stop` can still attempt recovery using verified process identities. See
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## Example

```yaml
host: 127.0.0.1
port: 4142
apiKey:
copilotBaseUrl: https://api.githubcopilot.com
upstreamProxy:
updateCheck: true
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

| Key | Purpose |
| --- | --- |
| `host` | Local bind host for the Claude-compatible HTTP server. Keep `127.0.0.1` for local-only use; set `apiKey` before binding beyond loopback. |
| `port` | Local port. Default: `4142`. |
| `apiKey` | Optional key that clients must send as `x-api-key` or `Authorization: Bearer`. Empty, the default, disables the check. A set key is at least 16 visible ASCII characters with no spaces; a shorter one is rejected and the previous key stays. With it empty the relay accepts any key, and setup gives each client a placeholder. Hot-reloads. See [Require a client key](#require-a-client-key). |
| `copilotBaseUrl` | GitHub Copilot API base URL. Must be an absolute `http://` or `https://` URL, and may not contain credentials. Keep the default unless you know you need a tenant-specific endpoint. See [copilotBaseUrl rules](#copilotbaseurl-rules). |
| `upstreamProxy` | Outbound proxy for Copilot and GitHub calls, sign-in included. Empty (the default) connects directly; `env` uses `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`; otherwise an absolute `http://` or `https://` proxy URL. Requires restart. See [upstreamProxy rules](#upstreamproxy-rules). |
| `updateCheck` | `true` (default) lets `copilot-relay status` ask npm, at most once a day, whether a newer version exists; `false` turns that off. Only `true` or `false` is valid. The relay never reads it: each `status` does. See [`status`](EN-Commands.md). |
| `logLevel` | One of `error`, `info`, `debug`. `debug` automatically captures full observed request/response bodies as well as bounded logs; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md) before enabling it. Any other value fails startup. |
| `captureFailures` | `true` (default) retains failure/indeterminate captures; `false` disables failure-only capture, but `debug` still records all admitted `/v1/*` POSTs. Only `true` or `false` is valid. Hot-reloads for new requests. See the privacy rules below. |
| `logRetentionDays` | Local calendar days to retain normal relay logs, failure captures and debug captures, including today; positive integer, default `3`. Active/unknown captures are protected; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md) for cleanup rules. |
| `thinkEffort` | Fallback reasoning effort when the request omits it: `low`, `medium`, `high`, `xhigh`, `max`. |
| `upstreamTimeoutSeconds` | Max seconds one Claude request can wait for upstream Copilot calls. Default: `180`; `0` disables the relay deadline. |
| `youngGenerationMiB` | Size in MiB of each of V8's two young generation semi-spaces, from `0` to `64`. Default: `4`, which keeps resident memory down for a few milliseconds of extra garbage collection on large requests. `0` keeps Node's own sizing. Requires restart; applied on macOS and Linux with Node 26.1 or later. See [Memory: young generation size](#memory-young-generation-size). |
| `webSearchBackend` | Optional Copilot Responses model for bridge-managed WebSearch. Empty uses the first compatible selected Responses model. An explicit backend takes precedence. |
| `claudeUpstreamApi` | Claude upstream protocol: `auto` (default), `messages`, or `chat-completions`. Does not change non-Claude routing. |
| `models` | Ordered nonempty block list of unique Copilot IDs. IDs that differ only by case or `[1m]` are duplicates. The list is the client allowlist; unselected or missing request IDs return HTTP 400, never the default. The first is the setup/preflight default; `GET /v1/models` advertises the selection. See [Models](EN-Models.md). |

Failure-only mode temporarily streams **every admitted `/v1/*` POST** to private disk,
then deletes clean, complete requests after settlement. It does not wait for an
error before recording. Retained bodies live under
`~/.copilot-relay/failures/<local-date>/<request-id>/`; debug keeps all captures
under `captures/` instead, even with `captureFailures: false`. To disable body
capture, set `captureFailures: false` and use `info` or `error`.

Observed payloads are **unredacted**. Authentication headers and bearer state are
excluded, but a secret inside a prompt or tool result is still stored. Deletion
is not secure erasure; there is no total disk quota. Both roots use
`logRetentionDays`. Capture does not change provider responses, routing or retries.
For conservative retention rules and replay limits, see
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## Choose Claude's upstream protocol

Model selection happens first. For a selected
upstream ID starting with `claude-`, `claudeUpstreamApi` then chooses:

| Value | Behavior |
| --- | --- |
| `chat-completions` | Keep the translated Copilot `/chat/completions` path. |
| `auto` | Default. Use native `/v1/messages` when the current provider's cached model catalog advertises that endpoint; otherwise use the translated route the catalog advertises (`/chat/completions` or `/responses`). |
| `messages` | Force native `/v1/messages` for Claude models, even without an advertised capability. Upstream rejection remains an error. |

Non-Claude models use catalog-driven chat/Responses selection in every mode.
The current provider's `supported_endpoints` chooses `/chat/completions` or
`/responses`, including newly advertised model IDs. If both are advertised, the
relay preserves its existing preference: Responses for GPT-5.5, GPT-5.6 and GPT-6
Astra families, Chat for other models. Catalog order cannot change that choice.
Missing or malformed endpoint metadata keeps this legacy preference, marked
unverified; an explicit empty list means no advertised route. Other protocols
and non-chat types remain unsupported, not evidence that an account lacks access.

Claude `chat-completions` pins Chat: if the catalog excludes it, the request has a
protocol-policy conflict rather than silently switching. `auto` without native
support uses the catalog-driven translated choice. `messages` remains an explicit
native override even when endpoint metadata disagrees. Deep probes, startup
preflight and normal configured-target requests share these rules. A non-OK
`unsupported_api_for_model` can retry Chat through Responses once only when the
catalog (or missing metadata) and protocol policy permit it; other errors,
refusals and partially delivered streams never trigger an API switch.

Native transport preserves signed thinking, cache markers, in-place system roles
and controls; it does not silently retry a refusal or failure through another API.
`auto` is the shipped default. A matched 2026-12-07 benchmark ran the same
three-session Claude Code workload on `claude-opus-5.5` through two isolated relays
that differed only in this key, two rounds with alternating route order. Native read
94.78% of prompt tokens from cache against 94.11% for chat, used 28% fewer prompt
tokens for the same results (359,264 against 498,810, because Claude Code batched
tool calls into fewer turns), and neither route refused. Native also honors
structured output (`output_config.format`), which the translated route drops. Billing
equivalence is still unmeasured: native reports cache writes (18,487), chat reports
none. An existing install keeps its saved value; set `auto` to switch. Methods are in
[Internals](EN-Internals.md).

Native bridge-managed WebSearch supports automatic selection only. With WebSearch
advertised, `any` or an explicitly forced search returns HTTP 400 JSON before
retrieval/SSE. A turn runs up to five searches in parallel; further calls get an error result. Each deterministic relay marker restores the original signed provider
history on continuation. Old chat-bridge history and native-bridge history are
not transparently interchangeable: keep an existing search conversation on its
original route, or begin a new conversation after switching. See
[Internals](EN-Internals.md) for protocol boundaries, not just model availability.

## Choose models and thinking effort

Client requests must use exact IDs in `models`. Case, surrounding whitespace and `[1m]` only normalize spelling; family names, other versions and catalog-only IDs do not qualify. There is no default or `codex-auto-review` fallback, even without a cached catalog. Rejection is HTTP 400 before upstream I/O or streaming. See [Models](EN-Models.md) for the intentional compatibility break, including Claude Code background title/Explore/Haiku/subagent requests and the background model setup sets. An explicit `webSearchBackend` is a separate internal selection, not a client permission.

### List available models

Model availability depends on your Copilot account, organization policy, and
configured gateway. To fetch the complete catalog advertised by your relay's
upstream, run:

```sh
copilot-relay models
```

The command makes a fresh authenticated `GET /models` at the configured
`copilotBaseUrl`, reusing the relay's cached credentials, token refresh, and
`upstreamTimeoutSeconds`. Without usable cached credentials, the existing device
login flow may ask you to authenticate. All valid upstream IDs are printed in
sorted order, with duplicates removed; relay aliases such as `[1m]` are not added.
The listing includes models outside your selection. Chat models are shown by default; `--all` includes non-chat entries. Rows show exact IDs, catalog names where space permits, cost, context window and selection order. A warning explains why a model cannot be used. Control characters and sensitive gateway URL tails are removed before display.

To find the value for a model, search by ID or display name. The search ignores
case, spaces and punctuation:

```sh
copilot-relay models sol fast
```

Searching does not select or save a model. Use `copilot-relay models select` to review and save a list. A search with no match suggests the closest IDs and exits `1`. Search cannot be combined with `--deep`; use `--deep --model <id>` for a specific probe.

A running relay applies a changed `models` list to new requests. An empty
catalog is reported explicitly with exit code `0`. A search that matches nothing,
and configuration, authentication, network, HTTP, timeout, and malformed-catalog
failures exit `1`. A local timeout is reported separately from a real upstream
HTTP 504.

It works while the relay is stopped and when a configured model ID is absent
upstream, which it reports as a warning. It does not bind a port, run startup
preflight or inference probes, change your selected models, or alter Claude
settings. The config loader still materializes resolved keys in `config.yaml`, and
authentication may update its token cache, just as with other commands.

**Advertised does not mean verified.** A catalog entry is not proof of successful
inference or compatibility with relay requests, tools, or a particular effort.
After choosing models, startup checks all selected IDs and probes only the default;
`copilot-relay status --deep` checks a real request through the running relay.
In contrast, `copilot-relay status` shows configured relay IDs, and local
`GET /v1/models` also includes cached `context_window`, `max_input_tokens`, and
`max_tokens` when discovery supplied them. Neither fetches the upstream catalog.

For an interactive picker and any effort metadata it exposes, you can also run
GitHub Copilot CLI (`copilot`), then enter `/model` **inside its interactive
session**. Use the same account as the relay. That selection changes only the
Copilot CLI session, not the relay configuration; a custom gateway may advertise
a different catalog. Never paste bearer tokens into commands, logs, or issue
reports.

### Test model availability

Catalog listing is free of inference. Deep mode is opt-in and **consumes real
Copilot usage**; use an exact model selection to avoid probing the whole catalog:

```sh
copilot-relay models --deep --model claude-opus-5.5
copilot-relay models --deep --timeout 20 --total-timeout 120
copilot-relay models --deep --model gpt-6-astra --effort low --max-tokens 4096
```

The compact table shows `MODEL`, `STATUS`, `TIME`, and a short `RESULT`, followed
by nonzero outcome counts. A model ID appears once; long IDs wrap rather than
being silently shortened. Rows arrive as each sequential probe finishes. `*`
means effort or endpoint metadata was not advertised, not that it was verified.

Each status starts with a mark that does not need color: `✓ PASS`, `✗ FAIL`,
`! INCOMPLETE`, and `– SKIPPED` or `– NOT_TESTED` (`ok`, `x`, `!` and `-` where the
terminal cannot show them). TTY output adds green for PASS, red for FAIL, yellow
for INCOMPLETE and muted SKIPPED/NOT_TESTED. `status` and `status --deep` use the same policy for
health, upstream checks and version mismatches. Text labels remain authoritative;
color never changes an exit code. Pipes and dumb terminals default to plain text;
`NO_COLOR` or `FORCE_COLOR=0` disables ANSI; `FORCE_COLOR=1` (also `2`, `3`, `true`
or an empty value) enables it explicitly. `NO_COLOR` takes precedence.
`status --json` is always uncolored.

Routine deep-command setup messages stay in the log file rather than cluttering
the table; required sign-in instructions and setup errors remain visible. Probe
response text, tool arguments and raw errors are never printed. Nonpassing probes
include their generated `request_id`, and repeated next-step hints are deduplicated.

To see safe evidence for each probe, request details on the same invocation:

```sh
copilot-relay models --deep --model claude-opus-5.5 --details
```

Details include planned/actual routes, `route_source` (`catalog`, `legacy`,
`policy`, or `unavailable`), known `advertised_endpoints`, an `unknown_endpoints`
count, exact sent/reported IDs, effective effort/output cap, client/upstream HTTP
status, completion state, correlation IDs and capture state. Untrusted unknown
endpoint strings are never printed. `SKIPPED` means no inference was sent.
A replay command appears only for a complete existing private capture. Default
`captureFailures: true` can retain a failed/indeterminate probe even at `info`;
`models --deep` initializes retention with the configured `logRetentionDays` and
flushes capture writes before exit. This is still a **new real probe**, not offline inspection of an earlier failure; see
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

| Status | Meaning |
| --- | --- |
| `PASS` | The selected model returned completed nonempty text. This is not tool coverage, all-effort coverage, or proof the answer is correct. |
| `INCOMPLETE` | Generation did not finish. Positive reported output usage with budget exhaustion establishes reachability, not a completed answer. |
| `FAIL` | HTTP/auth/network failure, timeout, refusal, unexpected output, missing/mismatched model, a listed model that upstream rejects as `model_not_supported`, or empty completed response. |
| `SKIPPED` | Advertised metadata excludes the required relay endpoint/effort or identifies a non-chat model, or the ID is unsafe/noncanonical. |
| `NOT_TESTED` | The overall deadline or an interruption stopped the active probe or prevented a later probe; this is not a model failure. |

The scope is **isolated relay pipeline; not running-daemon health**. The CLI
passes a synthetic request through the normal in-process Messages handler,
translation, upstream client, token refresh, and response translation. It
selects the exact upstream ID in process-local routing for each sequential probe,
then restores state. This tests each exact model independently of the daemon’s configuration. No port
is bound, no daemon is restarted, and model config/Claude settings are unchanged.
Use `status --deep` to check the running daemon's configured route.

| Option | Default / behavior |
| --- | --- |
| `--model` | All advertised IDs; supplied ID must match the catalog exactly. Requires `--deep`. |
| `--details` | Include safe per-probe evidence and capture/replay availability. Requires `--deep`; does not add probes or retries. |
| `--max-tokens` | 4096 per probe, clamped to catalog output and native non-streaming ceilings. |
| `--effort` | Lowest advertised recognized value above `none` (`low`, `medium`, `high`, `xhigh`, `max`); `none` only when it is the sole advertised tier, because the relay never sends it on its own and some models advertise it yet reject it. Missing metadata uses `low` marked unverified. Explicit no-effort support omits the field (`effort=omitted`). An override unsupported by advertised metadata is skipped. |
| `--timeout` | 30 seconds per probe, capped by a positive `upstreamTimeoutSeconds`. |
| `--total-timeout` | 300 seconds for the probe phase. Discovery/auth precede this budget. |

Numeric options accept positive whole numbers up to 2,147,483; all probe options
require `--deep`. Even if config disables upstream deadlines, deep checks still
have their own deadlines. Missing endpoint metadata is marked unverified rather
than treated as proof of support. Model matching removes the relay's known GPT
context suffix. Only for a native `/v1/messages` probe of catalog ID
`claude-opus-5.5`, it also accepts the observed provider spelling `claude-opus-5-5`.
Only for a `/responses` probe of catalog ID `gpt-5.6-sol-fast`, it also accepts
`gpt-5.6-sol`: that catalog entry is the priority service tier of `gpt-5.6-sol`,
and its replies report the base model. For an undated catalog ID it also accepts
that ID plus one `-YYYY-MM-DD` snapshot date, such as `gpt-5.5-2026-04-23` for
`gpt-5.5`; a dated ID must match exactly. Keep the catalog spelling in config and
`--model`; other mismatches still fail, including other `-fast` IDs and aliases
that upstream serves with another model, such as `gpt-4` answered by
`gpt-4.1-2025-04-14`.
Authentication can refresh tokens; the existing bounded retries may consume additional calls, but
there is no new per-model retry loop. Ctrl+C aborts the active probe and marks
remaining models not tested. Raw shared-pipeline logging is suppressed only for
these diagnostic calls; normal relay logging is unaffected.

Deep exit codes: `0` all selected models passed; `1` invalid options, selection,
authentication, or discovery failure; `2` any other non-pass result or no models;
`130` interruption. Ordinary `models` still reports an empty catalog with exit `0`.

### Switching models within a conversation

For example, `claude-opus-5.5` uses native Messages under the default Claude policy, while a selected GPT model that only advertises Responses uses Responses. A new request selects its destination from the current model
selector and resolves effort from that request's fields and history. An admitted
request keeps its routing and effort snapshot even if configuration changes
while its response or WebSearch passes are in flight.

When the destination is `claude-opus-5.5` on Chat Completions, the relay does not
replay earlier thinking as assistant speech. Native Messages keeps signed blocks.
See [Internals](EN-Internals.md) for the cache trade-off.

`tests/integration/model-effort-switching.test.ts` replays actual relay JSON/SSE
output into subsequent requests while switching both directions, including tool
results, long tool names, zero-argument tools, thinking text, inline effort
controls and translated WebSearch continuation. It checks destination model,
effort, output ceilings, tool-call/result pairing and stream completion against
strict mocked upstream requests. This is offline verification of relay-local
translation and the encoded wire-format invariants, **not live Copilot acceptance
proof**, including for tool IDs carried from another model. It does not establish
unchanged cache hit rates.

Native Messages protocol migration remains outside this coverage. Choose an
effort supported by the destination model; authentication, rate limits, network
failures, context limits and upstream rejection can still fail a request. The
relay does not substitute a model to conceal those failures; it changes only an
effort level the model does not advertise, as described below.
Merging or building a fix does not update an already running installed relay;
that runtime must be updated and restarted separately.

### Choose a compatible effort

`thinkEffort` is the default, not an override. The initial effort is the first non-null value:

1. Claude Code's native `output_config.effort`.
2. The legacy request field `reasoning_effort`.
3. `thinkEffort` in `config.yaml`, or the shipped default when unset.

For example, `output_config: {"effort": "low"}` uses `low` even when
`thinkEffort: max`. Missing or null request fields use the fallback.
`thinking.budget_tokens` is not an effort level and is not converted into one.
Malformed explicit effort returns `400` rather than silently choosing the default.
When `capabilities.supports.reasoning_effort` is `false` or a valid empty list, or
a well-formed `supports` object omits the key, the model advertises no effort
support: an implicit default is omitted, while an explicit request (including
`none`) returns local HTTP 400 `relay_unsupported_effort` before inference or
SSE. Copilot lists older chat models such as `gpt-4o`, `gpt-4.1` and
`claude-haiku-4.5` the last way, and each rejected any effort with
`invalid_reasoning_effort`. Activated inline effort also counts as explicit.
Native history forwards controls, so its pending or `clear_at` effort controls
are rejected too rather than silently discarded. A missing `supports` object, or
a `reasoning_effort` that is `true`, `null` or malformed, means unknown, not no
support. With a nonempty tier list, an advertised level is sent as chosen; any
other level, explicit or the configured default, becomes the highest advertised
level at or below it, or the lowest advertised level when none is below. For
example, `grok-4.7` advertises `low` through `xhigh`, so `max` is sent as `xhigh`.
Upstream rejection of the sent level remains an error.

You can change effort during a Claude Code conversation without clearing its
history. An in-message system `output_config` whose sole key is `effort` may use
`low`, `medium`, `high`, `xhigh`, or `max`. The latest marker before the latest
user turn selects the current effort; a user turn containing tool results counts
too. A marker after that user turn remains pending until the next user turn.
Older markers may have different levels and stay in the original history.

On translated chat/Responses routes, the relay maps the current effort to the
upstream request field, retaining system text and order and omitting empty
control-only messages. Extra/unknown control keys, malformed values, inline
`none`, and `clear_at` still return HTTP 400 JSON before inference or SSE.
Native Messages retains the initial setting and inline controls for upstream to
interpret. See [Internals](EN-Internals.md).

The selected effort is used for translated JSON/SSE and all WebSearch passes;
config reload cannot change it within an admitted request. Native follow-ups
retain control history, so a pending marker can activate when a later user/tool-result
turn is appended. Startup probes only the default model. It uses the configured effort when supported and otherwise omits it for explicitly non-reasoning models, logging
`think_effort=omitted` rather than claiming an effort was tested.
Preserving translated message prefixes avoids unnecessary history changes, but
request-level effort changes may still invalidate upstream caches. Native
per-message effort is the protocol mechanism for preserving that cache; see the
[official effort guide](https://platform.claude.com/docs/en/build-with-claude/effort).

Choose a default supported by the effort-capable targets in `models` and by
`webSearchBackend` when set. Search retrieval still requires the
Responses built-in search operation; selecting an ordinary chat model does not
establish search-tool support. Configured defaults accept only `low`, `medium`,
`high`, `xhigh`, and `max`.
Legacy config value `minimal` is normalized to `low`; it is not a separate tier.
Missing effort metadata means "not advertised," not "all tiers supported."

`thinkEffort: none` is not a valid relay-wide default. It and any other malformed
explicit value fail before authentication, upstream probes, or config write-back:

```text
Invalid thinkEffort. Valid values: low, medium, high, xhigh, max. "none" is not allowed as a configured default.
```

The invalid file is left unchanged so you can correct it; the relay never hides
an invalid value by writing `max`. Missing keys still use the shipped default.
An invalid hot reload logs its reason once and keeps the last valid runtime
settings. After correcting the file, normal reload resumes.

This restriction is on the configured fallback, not on request-level overrides.
Explicit request `none` is still passed through for models that support it, such
as GPT-5.6 Sol. It is not an instruction to use the fallback.

The live catalog checked on 2026-09-05 advertised `low`, `medium`, `high`, `xhigh`,
and `max` for both `gpt-6-astra` and `claude-opus-5`; `none` is not advertised for
Astra. Higher effort generally trades latency and token use for more reasoning.
Recheck the picker when changing either model instead of assuming every model
accepts `max`.

### Opus 5.5 compatibility

Fresh installs include `claude-opus-5.5`. Check `copilot-relay models` before choosing it: account entitlement, organization policy and gateway availability still apply.
The authenticated catalog and isolated relay checks on 2026-09-23 verified the
exact `claude-opus-5.5` ID, JSON/SSE, automatic tool use and tool-result continuation,
conversation continuation, `low`/`max` effort, and WebSearch final-answer recomposition.
The catalog advertises all five configured efforts. Its 1,000,000-token window
means Claude Code sees this Opus ID as `claude-opus-5.5[1m]`, its 1M version. WebSearch retrieval uses `webSearchBackend` when set, otherwise the first compatible selected model.

**The 2026-09-23 checks used the translated path:** `tool_choice` types `tool`
and `any` returned HTTP 400 for this model, while automatic selection worked.
That observation is not a native-API capability measurement. The relay preserves
upstream errors rather than silently converting a required tool call to `auto`.
Native bridge-search restrictions are described above. These are request-level
capability limits, not proof of an authentication failure.

An isolated 2026-09-30 check with real Claude Code 2.1.285 completed a native
`Read` → tool result → `OK` sequence over two model turns. The first two requests
received HTTP 400 for unsupported `safeguards`; Claude Code then downgraded its
own request. The relay did not strip that field or bypass a safeguard. This is
narrow compatibility evidence, not current production validation; see
[Internals](EN-Internals.md) for cache accounting and replay evidence.

### Update the relay config

Edit the existing keys, preserving unrelated settings. macOS or Linux:

```sh
${EDITOR:-vi} ~/.copilot-relay/config.yaml
```

Windows PowerShell:

```powershell
notepad "$env:USERPROFILE\.copilot-relay\config.yaml"
```

To change just the default, edit the first entry. For example, with Mike Farah’s `yq` v4 on macOS/Linux, if your catalog advertises this ID:

```sh
yq -i '.models[0] = "gpt-6-astra"' ~/.copilot-relay/config.yaml
```

Prefer `copilot-relay models select` for a reviewed edit. A valid list hot-reloads. `copilot-relay restart` reruns catalog validation for all selected IDs and a real probe for the first only; it is not a test of every model. Use `models --deep --model <id>` to test others. Reapply setup separately to refresh a client’s saved catalog.

### Use the model's full context and output budgets

Keep the canonical `gpt-6-astra` in relay config. The relay exposes
`gpt-6-astra[1m]` to Claude Code and sends only `gpt-6-astra` to Copilot. `[1m]`
controls Claude Code's context accounting; it does not enlarge upstream capacity.
The relay adds `[1m]` to every ID, Claude or not, whose own catalog window is at
least 1,000,000 tokens, and shows the plain ID for a smaller known window; see
[Models](EN-Models.md). The live catalog checked on 2026-11-19
reported these total windows:

| Model | Total context | Claude Code ID |
| --- | ---: | --- |
| `gpt-6.2-astra` | 1,050,000 | `gpt-6.2-astra[1m]` |
| `gpt-6.2-sol` | 1,050,000 | `gpt-6.2-sol[1m]` |
| `gpt-6-astra` | 1,050,000 | `gpt-6-astra[1m]` |
| `mai-code-2` | 1,050,000 | `mai-code-2[1m]` |
| `claude-opus-5.5` | 1,000,000 | `claude-opus-5.5[1m]` |
| `grok-4.7` | 500,000 | `grok-4.7` |

The prompt and output limits of Opus 5.5, checked on 2026-09-23:

| Model | Total context | Maximum prompt | Maximum output |
| --- | ---: | ---: | ---: |
| `claude-opus-5.5` (checked 2026-09-23) | 1,000,000 | 1,000,000 | 128,000 |

Startup logs limits for the selected models on its `Model token limits` lines. These are discovered values, not hardcoded runtime limits or results of a
million-token production request. Leave room for output, including reasoning,
within the total window. The relay never truncates input or expands an explicit
smaller output budget. Upstream remains the authority on whether a prompt fits.
Local `/v1/messages/count_tokens` is advisory, not billing. Text uses the available
tokenizer; each image contributes a fixed 4096-token allowance without tokenizing,
decoding or fetching its base64/URL data. Native usage separates noncached input,
cache reads and cache writes, so native `input_tokens` alone is not total prompt
size. See [Internals](EN-Internals.md) for measured counts and denominators.

Both streamed and completed JSON responses can use the model's full output limit.
Opus 5.5 advertises a native non-streaming ceiling of 16,000 tokens; above it the
relay requests upstream SSE and buffers it for JSON callers. The 1M prompt ceiling
does not mean a 1M prompt plus 128K output fits in the 1M total window.

For an existing Claude Code setup, select the new identity explicitly:

```sh
CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000 claude --model 'gpt-6-astra[1m]'
```

Or enter `/model gpt-6-astra[1m]` inside Claude Code. Check for a wrapper that pins `--model`: it can override the file. Use the configured identity for the correct client-side context budget.

For a window below 1M, use the plain ID. Claude’s `[1m]` suffix would override its numeric context setting. When several compatible models share one CLI configuration, setup uses their smallest known common window, not the largest. For example, manual
Grok 4.7 setup with the catalog above is:

```sh
CLAUDE_CODE_MAX_CONTEXT_TOKENS=500000 claude --model grok-4.7
```

On PowerShell, assign each value with `$env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = "128000"`
(and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` when needed), then run the same `claude`
command. Use values from your catalog, not from another account's model limits.
Claude settings, shell environment, auto-compaction, and provider limits can
still constrain the effective context; managed setup never disables compaction.
See Claude's [context override rules](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id).

For responses that may take longer than the saved deadline, explicitly set:

```yaml
upstreamTimeoutSeconds: 0
```

This hot-reloads and removes only the relay's total deadline. Client cancellation
and client/provider/transport timeouts still apply. The fresh-install default
remains `180`, and existing saved values are never migrated.

### Recommended auto-compact window

For the documented **1M-context Opus 5.5 / GPT-6 Astra pair**, start conservatively
with an **800K auto-compact window**, keeping auto-compaction enabled. This is a
relay recommendation with headroom, not a measured optimum or a guarantee against
API errors. The catalog checked on 2026-09-09 gave Astra an 872K prompt limit and
128K maximum output; reserving 128K from a 1M total also leaves 872K. An 800K target
keeps roughly 72K additional room for tool output, compaction and token-estimation
error. The client can compact earlier after its own output/buffer reservations.

Set it for the current session and save it to user settings:

```text
/autocompact 800k
```

Or use it for one launch without changing saved settings:

```sh
claude --autocompact 800k
```

The equivalent user-settings fragment is:

```json
{ "autoCompactWindow": 800000 }
```

For an environment override, use plain token counts:

```sh
CLAUDE_CODE_AUTO_COMPACT_WINDOW=800000 claude
```

`CLAUDE_CODE_AUTO_COMPACT_WINDOW` takes precedence over the command, flag and saved
setting. Do not use `800k` in that environment variable. `/autocompact auto` returns
to the model-tuned default after removing any environment override;
`claude --autocompact auto` does so for one launch. Managed settings can override
what the interactive command saves. See the official
[auto-compact window guidance](https://code.claude.com/docs/en/model-config)
and [environment variables](https://code.claude.com/docs/en/env-vars).

Use a smaller value when your gateway advertises lower limits. A useful upper
bound for choosing a window is `min(maximum prompt, total context - planned output
reserve) - extra headroom`; use the most restrictive model you switch to. Large
tool/image outputs or uncertain local token counts call for more headroom, not a
larger window. A native near-1M default (roughly 967K on some client models) can
already exceed a gateway's 872K prompt allowance. `[1m]` and client window settings
do not increase upstream limits. Do not disable compaction or automatically
rewrite existing settings to apply this recommendation.

## copilotBaseUrl rules

`copilotBaseUrl` is validated when the config is loaded, and startup fails if it
is not:

- **Absolute `http://` or `https://`.** A relative value (`/tenant/v1`), a bare
  host (`api.githubcopilot.com`), or another scheme (`ftp://`, `file://`) is
  rejected. Plain HTTP is allowed, so a local gateway such as
  `http://127.0.0.1:8080` is a valid value.
- **No credentials in the URL.** `https://user:password@host` is rejected. The
  upstream HTTP client refuses these at request time anyway, so accepting one
  would only turn a clear startup error into a confusing request failure.
- **No raw quotes, angle brackets, whitespace, or control characters.** These
  are what marks the end of a URL in a log line, so a value containing one
  cannot be recognised as a whole URL afterwards and its tail would be printed
  unredacted. Percent-encode them instead: `%27` for `'`, `%22` for `"`, `%60`
  for a backtick, `%3C`/`%3E` for `<`/`>`, `%20` for a space, `%09` for a tab.
  The encoded form is accepted and used exactly as written. Spaces or tabs
  *around* the value are just trimmed, as with every other config key.

The error names the key and the rule; it never repeats the value you configured,
because that message can end up on a terminal or in a log file.

### What logs and `status` show

If your `copilotBaseUrl` has a path, query string, or fragment — for example a
custom gateway like `https://gateway.example/tenant/abc123` — only its origin is
shown:

```text
copilot base url: https://gateway.example (path/query/fragment hidden)
```

The same applies to the `copilotBaseUrl` row in `copilot-relay status` and in
`copilot-relay status --json`, and to upstream URLs that appear in error
messages in `~/.copilot-relay/logs/`, which are written as
`https://gateway.example[redacted]`.

This matters because a gateway path can carry a token, and the log file is the
one thing users are asked to attach to a bug report. A base URL with no path,
such as the default `https://api.githubcopilot.com`, is shown in full — there is
nothing in it to hide.

## Require a client key

By default the relay authenticates no caller. With the default `host: 127.0.0.1`
only local processes can connect. With `0.0.0.0` or a LAN address, any client that
reaches the port can send requests, and each one uses your Copilot account. Set
`apiKey` before you bind `host` beyond loopback:

```yaml
apiKey: <a long random value>
```

One way to generate a value:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

With `apiKey` set, every request except `GET /healthz` and `GET`/`HEAD /api/hello`
must carry the key as `x-api-key: <key>` or `Authorization: Bearer <key>`. Without
it, or with a different key, the relay answers HTTP `401` with an Anthropic-style
`authentication_error`, before it reads the body or runs any route. An empty
`apiKey`, the default, disables the check.

- A key is at least 16 visible ASCII characters, with no spaces. Generated from
  letters and digits, like the value above, it never needs quotes. Quote a key
  that starts with `#`: unquoted, YAML reads it as a comment, which leaves the key
  empty and the check off.
- The key is never logged or displayed. `copilot-relay status` shows it as
  `[redacted]`, in text and in `--json`, and sends it on its `GET /v1/models` probe
  and on the `--deep` `POST /v1/messages` probe. `copilot-relay models` prints
  `[redacted]` wherever a model ID, a display name, a configured model or a search
  holds it, and `--deep` does not probe an ID that holds it.
- Failure and debug captures leave out the header that carries the key, but keep
  request and response bodies unredacted, so a key that a client puts in a prompt is stored
  there; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
- `config.yaml` then holds the key. A new `config.yaml` is created `0600`,
  readable only by you; an existing one keeps its mode, and the relay never
  changes it. On Linux and macOS, when `apiKey` is set and `config.yaml`, or the
  file it links to, gives other local users any access, startup and each reload
  that sets or changes the key log one error that names the file and its mode
  and says to run `chmod 600` on it. Windows has no such mode bits.
- Explicit Claude CLI setup writes the key as Claude Code's
  `ANTHROPIC_AUTH_TOKEN`; see [Claude Code settings](#claude-code-settings).
- When `host` is not a loopback address and `apiKey` is empty, startup logs one
  warning that names `apiKey`. The relay still starts, so an existing `0.0.0.0`
  setup keeps working.
- Admission also checks the request's Host. A remote client must use the address
  set in `host`; a wildcard bind such as `0.0.0.0` admits only loopback names. See
  [Architecture](EN-Architecture.md).
- The relay speaks plain HTTP. On a network you do not trust, the key and your
  prompts can be read in transit.

### Personal use only

The relay is for the GitHub account that ran `copilot-relay auth`, used by that
account's owner. Everything it forwards is authenticated with the Copilot token
issued to your account, so all of that usage is attributed to your Copilot seat
and counts toward your account's limits and charges, whoever sent it. The relay
cannot tell who is behind a request: it only checks `apiKey`.

This is the project's rule, not only a security setting. Copilot is
[licensed per user](https://docs.github.com/en/billing/concepts/product-billing/github-copilot-licenses),
and [GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)
do not allow sharing a login. Letting someone else use your relay may break those
terms and put your account at risk of suspension. In practice:

- Keep `host: 127.0.0.1` and keep `apiKey` to yourself. They keep other people
  out; they are not a way to share access.
- Do not expose the relay with `0.0.0.0`, a LAN address, port forwarding or a
  tunnel such as ngrok or Tailscale Funnel so that another person can reach it.
  Binding beyond loopback is for reaching your own relay from your own devices.
- Do not point another person's client at your relay. This includes clients
  that need no subscription of their own: the GitHub Copilot app needs only a
  GitHub sign-in when it uses a custom model provider, so a person without
  Copilot signed in there and pointed at your relay would use your seat.
- Each person who wants to use the relay installs it and runs
  `copilot-relay auth` with their own Copilot account.

### Rotate the key

`apiKey` hot-reloads: once the relay applies a valid edit, the next request must
carry the new key. An edit that fails validation keeps the previous key and logs
the reason, never the value. A client keeps the token it loaded, so after a
change:

1. Edit `apiKey` in `~/.copilot-relay/config.yaml`.
2. Run `copilot-relay setup` for the clients you want to update, or set the new key in each client yourself. Restarting the relay never rotates a client credential.
3. Restart running Claude Code sessions. Until then they send the old key and get
   `401`.

## upstreamProxy rules

`upstreamProxy` sends the relay's outbound calls through an HTTP proxy: every
Copilot request, the startup check, token refresh, GitHub sign-in, the
`copilot-relay usage` request, and the update check `status` makes. Calls to the relay's own listener, such as the
`status` probes, never use it, nor a proxy from the environment, even when
`NODE_USE_ENV_PROXY=1` makes Node's own `fetch` use `HTTP_PROXY`.

| Value | Route |
| --- | --- |
| empty (default) | Direct. `HTTPS_PROXY` and `HTTP_PROXY` are ignored. |
| `env` | `HTTPS_PROXY` or `HTTP_PROXY`, read when the relay starts. With only `HTTP_PROXY` set, it is used for HTTPS too. Hosts listed in `NO_PROXY` connect directly. Lower-case names work too. |
| a URL | That proxy, such as `http://proxy.example:3128`. |

The relay tunnels each call through the proxy with `CONNECT`, so its HTTPS calls
stay encrypted end to end. It reads no other proxy setting, such as the operating
system's proxy configuration or a PAC file.

`copilot-relay usage` reads `upstreamProxy` from `config.yaml` without writing the
file. Without a `config.yaml` it connects directly; with one it cannot read, or
one that is invalid, it stops before sending anything. See
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

`upstreamProxy` is validated when the config is loaded, and startup fails if it
is not:

- **Empty, `env`, or an absolute `http://` or `https://` URL.** `env` must be
  lower case. `socks5://` and other schemes, a bare `proxy.example:3128`, and a
  URL without a host are rejected.
- **No path, query or fragment.** `http://proxy.example:3128/` is accepted;
  `http://proxy.example:3128/path` is not.
- **A user name and a password together, or neither.**
  `http://user:password@proxy.example:3128` sends a `Basic`
  `Proxy-Authorization`. A user name without a password, or the reverse, is
  rejected, because no credentials would be sent at all. Percent-encode reserved
  characters in either, such as `%40` for `@` and `%23` for `#`.

As with `copilotBaseUrl`, the error names the key and the rule and never repeats
the value. These rules apply to the URL in `config.yaml`. With `env`, undici
reads `HTTPS_PROXY` and `HTTP_PROXY` as they are, without these checks: a value
with a path, query or fragment, a malformed percent-escape, or no scheme stops
startup with an error that names the variables, not their value, and a user name
without a password is accepted and sends no credentials.

The user name and password are credentials. Once the relay has set up its
upstream connections, its logs show `user:password`, as written or decoded, and
the `Basic` value it sends as `[redacted]`. A user name or password alone is not
redacted there: redaction applies to every log line, and a short or common one,
such as `copilot`, would also be cut out of ordinary text, such as
`copilot-relay`. For the same reason, a form shorter than 8 characters is not
redacted. The error of an upstream request that fails without a response is
cleaned before anything logs it: every form of the proxy's credentials in it is
replaced, short ones and a user name or password alone included, and the raw
bytes of a reply the relay could not parse are dropped. `copilot-relay status`
and the startup log show only the proxy's origin:

```text
Upstream proxy: http://proxy.example:3128 (credentials hidden)
```

### Why empty is the default

`readAppConfig()` writes every key back to `config.yaml`, so a default of `env`
would be written into every existing install on upgrade, and an install whose
shell sets `HTTPS_PROXY` for other tools would change route without being asked.
Opt in with `env` or a URL instead.

If an upstream request fails without a response while `upstreamProxy` is empty
and `HTTPS_PROXY` or `HTTP_PROXY` is set, the relay logs this once per process:

```text
Upstream request failed without a response. HTTPS_PROXY or HTTP_PROXY is set, but upstreamProxy is empty, so copilot-relay connected directly. To use that proxy, set upstreamProxy: env in <path to config.yaml>, then run the command again or restart the relay.
```

### Background services

A relay in the background does not start from your shell, so `env` does not see variables
exported in your shell profile. Set a URL in `config.yaml` instead. See
[Run in the background](EN-Background.md).

## Memory: young generation size

`youngGenerationMiB` sets how much memory V8 keeps for new objects. Node's own
sizing reserves up to 64 MiB for each of the two semi-spaces on a large machine,
which the relay rarely needs. With the default `4`, the built relay serving
twelve 4 MB requests measured about 275 MB at peak and 230 MB settled, against
317 MB and 317 MB with Node's sizing, for a few milliseconds of extra garbage
collection per request. Idle memory, about 144 MB, is unchanged.

`start` and `restart` apply it by relaunching once, before anything else, with
`--max-semi-space-size` added to `NODE_OPTIONS`. The process keeps its pid, so a
service manager, the pid file, `status` and `stop` see the same relay. The start
log names the sizing in use:

```text
Young generation: 4 MiB semi-space limit
```

| Setting | Result |
| --- | --- |
| `youngGenerationMiB: 4` (default) | Relaunches with `--max-semi-space-size=4`. |
| `youngGenerationMiB: 0` | The relay sets no limit. `Young generation: no semi-space limit (youngGenerationMiB: 0)`. |
| `--max-semi-space-size` already in `NODE_OPTIONS` or on the `node` command line | Your value wins; no relaunch. `Young generation: limit set by NODE_OPTIONS or the command line`. |
| The start that converts an old `config.yaml` | Keeps Node's sizing so the backup notice is not lost; the next start applies the limit. |
| Started by `child_process.fork` with an IPC channel | Node's sizing is kept, because the relaunch would close the channel. |
| Windows, or Node older than 26.1 | Node's sizing is kept: Windows has no `execve`, and before 26.1 a failed `execve` aborts the process. `Young generation: Node default (relaunch not supported on Windows)` or `(relaunch needs Node 26.1 or later)`. To set a limit there, put `NODE_OPTIONS=--max-semi-space-size=4` in the service definition. |

Raise it, or set `0`, if request latency matters more than memory on your machine.
See [Internals](EN-Internals.md) for the mechanism and measurements.

## Hot reload vs restart

Hot-reloaded, applying to work that starts after the change:

- `logLevel`
- `captureFailures`
- `logRetentionDays`
- `thinkEffort`
- `upstreamTimeoutSeconds`
- `copilotBaseUrl`
- `webSearchBackend`
- `claudeUpstreamApi`
- `models`
- `apiKey`

The relay does not use `updateCheck`; the next `copilot-relay status` reads it.

Requires restart:

- `host`
- `port`
- `upstreamProxy`
- `youngGenerationMiB`

`host` and `port` require restart because the listening socket is already bound.
`upstreamProxy` builds the upstream connections once, at startup.
`youngGenerationMiB` sizes the V8 heap, which Node fixes when the process starts.

The relay checks `config.yaml` once per second. An edit that fails validation
keeps the previous runtime settings and logs one error that names the file and
the reason:

```text
Could not reload config (<path to config.yaml>): Invalid upstreamTimeoutSeconds: expected a non-negative integer (0 disables the deadline). Keeping the previous runtime settings.
```

The relay keeps retrying every second without repeating that line. Saving the
file again, or a different reason, logs again. When a corrected file applies,
the relay logs `Config reloaded:` at `info`.

Each admitted request snapshots routing, protocol mode, timeout, search backend,
effort fallback, capture policy, and the catalog view before reading its body.
Reloads affect new requests, not retries or later passes of an active turn. Credentials are the
exception: each attempt reads the live refreshed token.

A valid `models` edit changes routing and `GET /v1/models` for new requests. It does not update any client files. Run `copilot-relay setup` again for clients whose model list or credentials should change.

## Claude Code settings

`copilot-relay setup claude-code-cli` writes:

```text
ANTHROPIC_BASE_URL=http://127.0.0.1:4142
ANTHROPIC_AUTH_TOKEN=<apiKey, or dummy if no key is required>
CLAUDE_CODE_MAX_CONTEXT_TOKENS=<common verified context limit>
CLAUDE_CODE_MAX_OUTPUT_TOKENS=<common verified output limit>
CLAUDE_CODE_AUTO_MODE_SERVER=0
ANTHROPIC_DEFAULT_HAIKU_MODEL=<cheapest selected model>
```

into:

```text
~/.claude/settings.json
```

Setup writes the configured `apiKey` as `ANTHROPIC_AUTH_TOKEN`, or `dummy` when no key is required, not the upstream token. The settings file is owner-only on POSIX. If an environment variable or another provider would redirect the request or send different credentials, read the reported conflict before retrying. Malformed files are not overwritten.

Claude’s budget variables are global: when every eligible model advertises limits, setup uses the **minimum** context and output limits across those models. It preserves explicit budgets and reports overrides; without complete data it does not guess. The relay still enforces the actual routed model’s limit per request. You can set these variables manually instead of applying setup.

`ANTHROPIC_DEFAULT_HAIKU_MODEL` is the model for background work, such as titles.
Setup picks the selected model with the lowest catalog output price, then input
price, or the first one when no model has a price. The result shows the choice
and its price. Running setup again updates only a value it wrote itself, which it
records in `COPILOT_RELAY_MANAGED_BACKGROUND_MODEL`; your own value stays.

`CLAUDE_CODE_AUTO_MODE_SERVER=0` is also written only when the key is absent. In
auto mode, Claude Code asks the server to check actions such as shell commands.
Through the relay those checks did not reach Claude Code on the `chat-completions`
or `messages` route, so it made its own classifier requests and printed a notice
that the session isn't eligible for auto mode's no-charge classifier requests.
With `0`, Claude Code skips the server check and the notice; the classifier
requests stay as they were. The value stays in `~/.claude/settings.json`: remove
or change it when Claude Code connects without the relay, or through a gateway
that supports the server checks. Claude Code documents the variable as temporary;
see [auto mode classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing).

The dummy token is **not network authentication**. Host/Origin checks and JSON
content-type validation reduce browser-origin misuse, not access by an arbitrary
network client. Keep the listener on loopback, or set `apiKey` before binding
beyond it; see [Require a client key](#require-a-client-key) and
[Architecture](EN-Architecture.md).

### Choose models in the picker

Use `copilot-relay setup claude-code-cli` to apply the selected IDs and their catalog names to the CLI’s `modelPicker`. For desktop gateway compatibility and other client-specific limits see [Models](EN-Models.md).

## Runtime files

```text
~/.copilot-relay/
  config.yaml
  github_token
  copilot_token.json
  codex-models.json
  setup-receipts/<target>.json
  logs/copilot-relay.2026-07-25.log   <- active, rotates at local midnight
  logs/copilot-relay.2026-07-24.log
  captures/<local-date>/<request-id>/   <- debug: all admitted captures; private bodies
  failures/<local-date>/<request-id>/   <- default: retain failure/indeterminate bodies
```

`github_token` is the login source. `copilot_token.json` is a short-lived Copilot
bearer-token cache with refresh metadata.

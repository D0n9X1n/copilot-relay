# Internals

[中文](ZH-Internals.md)

The precise mechanics behind the boundaries drawn in
[Architecture](EN-Architecture.md). This page is written for anyone — human or
coding agent — who has to change the relay without breaking something that was
expensive to learn.

Source paths and symbol names are given so they can be located by search. Line
numbers are deliberately omitted; they go stale, names do not.

## Module map

```text
src/
  main.ts                     CLI entry (citty), including dispatch for models select
  server.ts                   Hono app, request logging, health/root endpoints
  start.ts                    startup sequence and hot-reload wiring
  stop.ts                     process discovery and shutdown escalation
  restart.ts                  stop + start
  background.ts               start --background: checks, loads the job, waits for the relay
  status.ts                   detection, health probe, --deep, --json, exit codes
  auth.ts                     GitHub device login command
  setup.ts                    explicit client setup and per-target results
  models-select.ts            shared keyboard review, save and apply
  replay.ts                   replayCapture: validated offline current-handler replay

  routes/claude.ts            POST /v1/messages, count_tokens, GET /v1/models
  routes/responses.ts         POST /v1/responses: Codex passthrough to Copilot /responses

  codex/
    request.ts                Codex model choice, Copilot field rewrites, x-initiator
    messages.ts               Responses <-> Claude Messages translation for Claude models
    item-ids.ts               one id per output item in a streamed GPT reply
    catalog.ts                the exposed-model catalog Codex reads (model_catalog_json)
    installed-models.ts       the installed Codex's own model entries, read by running it
    setup.ts                  explicit setup: catalog file and config.toml edits
    thinking.ts               Claude thinking carried in a reasoning item's encrypted_content

  claude/
    types.ts                  the subset of Claude Messages types used
    translate.ts              non-streaming Claude <-> Copilot translation
    stream.ts                 Copilot chunks -> Claude SSE state machine
    web-search.ts             bridge-managed WebSearch execution
    web-search-stream.ts      resolveWebSearchStreamDecision
    tool-names.ts             Claude <-> Copilot tool name normalization
    utils.ts                  shared translation helpers

  copilot/
    client.ts                 authenticated HTTP client, retries, timing
    chat.ts                   chat abstraction, routing, think effort
    models.ts                 provider-scoped model catalog and token limits
    endpoint.ts               catalog-driven endpoint choice and protocol policy
    responses.ts              Responses API translation, prompt_cache_key
    native.ts                 native Claude transport and signed WebSearch history
    stream.ts                 shared accumulation and complete-stream validation
    chat-payload.ts           outgoing chat payload and user identifier truncation
    tool-schema.ts            Responses and Gemini chat tool schema compatibility
    types.ts                  upstream payload types

  lib/
    app-config.ts             readAppConfig(), write-back, hot reload
    config.ts                 runtime proxy config and request policy snapshots
    atomic-file.ts            checked file snapshots and atomic replacement
    address.ts                listener/client URL normalization
    request-trace.ts          RequestTrace, ordered transport capture and outcomes
    defaults.ts               shipped defaults
    paths.ts                  ~/.copilot-relay layout, resolved at import time
    auth.ts                   token storage and refresh scheduling
    models.ts                 ordered model routing, 1M IDs, thinkEffort validation
    preflight.ts              startup upstream verification
    lifecycle.ts              pid file, findRelayOnPort, findRelayProcessIds
    log.ts                    formatLogValue, rotation, retention
    recent-requests.ts        the last hour's requests and failures, read from the log for status
    redact.ts                 pure URL/secret redaction
    claude-settings.ts        ~/.claude/settings.json management
    tokenizer.ts              count_tokens heuristics
    upstream-diagnostics.ts   upstream error context capture
    upstream-dispatcher.ts    one undici dispatcher for Copilot and GitHub calls, upstreamProxy
    update-check.ts           asks npm for a newer version, for status only
    error.ts                  error shaping
    state.ts                  runtime state, request snapshots, routing generations
    terminal.ts               shared view kit: tables, marks, widths, color
    version.ts                build version
```

## Config resolution, write-back, and reload

`readAppConfig()` in `src/lib/app-config.ts` validates scalar settings and the `models:` block list,
resolves runtime values, then `materializeMissingKeys` appends **only absent keys**
to the original text. Comments, unknown scalar keys, ordering, quote spelling and
existing line endings survive. Duplicate canonical keys/aliases, unsupported YAML
and invalid known values fail before write-back; an empty required value is not
a missing key. Fresh files use the package template. Read-only commands can interpret the old two-model format without writing it. A start or confirmed save converts it only after protecting the original; mixed or malformed settings fail closed. See [Configuration](EN-Configuration.md) for recovery.

`readFileSnapshot` / `writeFileSnapshot` in `src/lib/atomic-file.ts` resolve symlinks
without replacing them, retain file mode, write a private temporary file and
publish complete bytes atomically. Identity, target and content checks reject
observed concurrent edits; an initially absent file is published exclusively.
Cooperative writers serialize in process. This is **not an OS-wide compare-and-swap
rename**: an external writer can still race the final check and replacement.
`planClaudeConfig` shares this boundary, preserves unrelated settings and refuses
malformed or already-empty JSON rather than overwriting it.
A read whose only inconsistent identity field is `ctime` may be reacquired
immediately, with at most three total attempts. Each retry must reproduce the
first read's bytes, target, mode and other identity fields; other changes and
persistent inconsistency fail closed. Publication checks may reacquire a read,
but still compare its full identity (including `ctime`) against the caller's
original snapshot. Stale writes are never retried.

`readStableFile` in `src/lib/stable-read.ts` applies the same `ctime`-only retry
rule to saved client choices, verification receipts, client files inspected by
`status`, Claude Desktop imports and first-original backups. Each retry reopens
the file, checks the handle against the path and compares the bytes with the
first read. The function returns the bytes and final file metadata from the same
stable attempt. Write checks still compare `ctime`.

> Once a key is materialized, its saved value wins over a new shipped default.

No default migration is added. A user's pin belongs to the user; the old
`configVersion` migration machinery was removed in #26 for that reason.

### Hot reload vs restart

Hot-reloaded — applies to work that starts after the change:

`logLevel`, `captureFailures`, `logRetentionDays`, `thinkEffort`, `upstreamTimeoutSeconds`,
`copilotBaseUrl`, `webSearchBackend`, `claudeUpstreamApi`, `models`, `apiKey`

Requires restart:

`host`, `port`, `upstreamProxy`, `youngGenerationMiB`

`host` and `port` cannot move because the listening socket is already bound.
`upstreamProxy` builds the dispatcher once before the first upstream call; see [Outbound proxy](#outbound-proxy). Changing `models` changes routing, not client settings.

A reload logs what it applied:

```text
info Config reloaded: logLevel=debug thinkEffort=xhigh upstreamTimeoutSeconds=180
```

`ConfiguredReasoningEffort` and `configurableReasoningEfforts` keep the allowed
fallback choices separate from request-level `ReasoningEffort`. `normalizeThinkEffort`
rejects `none` and malformed explicit defaults before config write-back or auth;
`startRelay` also validates programmatically supplied defaults. Missing keys alone
use the shipped default. Invalid reloads log their reason once and retain active
settings. Validation messages name a key, a line or a rule and never repeat a
value, because a value typed under the wrong key can be a credential.

`watchAppConfig` is read-only: every known materialized key, even the optional
empty search backend, must be present. Empty/partial saves do not reinstate
defaults. It verifies a second snapshot before application and does not mark a
failed read/application as accepted, so correction can be retried. Each tick
retries, but a failure is logged once per pair of file snapshot and reason
(`isSameFailure`). A successful reload, or a clean read of the applied file,
clears that record. A save that lands while the file is read or verified is not
a failure (`readConfigSnapshot`): the next tick reads the newer file. A path
that is not a regular file (`NotRegularFileError`) is a failure like any other,
and so is any error thrown while applying a reload.

Adding a key means updating `config.default.yaml`, the README, and
[Configuration](EN-Configuration.md) in both languages.

## Request translation

### Admission and request policy

`src/server.ts` checks Host/authority, supplied Origin, the optional `apiKey`, and
JSON content type before inference, in that order. Host/authority, Origin and
content type are browser-origin/local request checks, **not authentication**;
without `apiKey`, a reachable non-loopback listener is not protected by the dummy
Claude token.

`apiKey` is read from the live `ProxyConfig` on every request, so a hot reload
applies to the next one. `isOpenProbe` exempts `GET /healthz` and
`GET`/`HEAD /api/hello`; every other route, unknown ones included, needs the key.
`presentsApiKey` hashes the configured key and each presented value, `x-api-key`
and the `Authorization: Bearer` token, with SHA-256 and compares the fixed-length
digests with `timingSafeEqual`, which never stops at the first byte that differs. A
refusal is HTTP `401` `authentication_error` with `WWW-Authenticate: Bearer`,
returned before the body is read and before the unknown-route handler can log a
payload; it never echoes the presented value. `applyRuntimeConfig` in
`src/start.ts` registers the key with `registerLogSecret` at startup and on every
reload, and `status` and `models` register it before they use it. `RequestTrace`
keeps it out of the headers a capture records, whichever header carried it, but
captured body files are unredacted by design, so a key that a client puts in a
prompt is stored there. `toStatusConfig` shows the key as `[redacted]`. In
`copilot-relay models`, `printable` in `src/models.ts` replaces the key in every
model, config and search string before a row is shortened or padded, `safeId` in
`src/lib/model-probe.ts` keeps an ID that holds it from being probed or printed,
and both paths scrub each printed line again. While Claude Code's settings hold
the key, `planClaudeConfig` publishes them owner-only through the `ownerOnly`
option of `writeFileSnapshot`.

Before consuming a POST body, `snapshotProxyConfig` in `src/lib/config.ts` and
`snapshotRuntimeState` / `withRuntimeState` in `src/lib/state.ts` freeze routing,
base URL, timeout, protocol mode, search backend, effort and catalog view for the
request. Subsequent async passes use that request scope rather than mutable
process globals. Token and generation getters deliberately stay live so retries
see refreshed credentials. Discovery needed for that snapshot's provider can
update its own catalog without switching the turn to newly reloaded policy.
After admission discovery, `pinCopilotModelCatalog` fixes that catalog reference
for all passes, even if the target was absent from discovery. Output bounding
cannot rediscover and change capabilities after SSE starts; token counting remains
local and never pins or refreshes the inference catalog.

A selected model the catalog does not list can trigger discovery, so a model Copilot added
since startup is found. `ensureCopilotModelCatalog` does not repeat that for a
catalog the relay fetched less than 60 seconds ago: such a catalog that still
omits the model is taken as current. Unselected models, including `codex-auto-review`,
are rejected before this helper or any upstream request. A catalog for another
base URL is rediscovered at once. Freshness is judged at the request's
`admittedAt`, set by `snapshotProxyConfig`, so every pass of one request decides
it the same way. Failure and debug captures record the catalog's age at admission as
`catalogAgeMs`, and replay pins `admittedAt` and backdates the catalog by that
age, so a replay rediscovers exactly when the capture did.

### Claude Code's billing line

Claude Code puts a billing attribution line first in the top-level system prompt:

```text
x-anthropic-billing-header: cc_version=2.1.288.976; cc_entrypoint=sdk-cli;
```

It is metadata for Anthropic's API, not an instruction to the model.
`removeBillingLine` in `src/claude/billing-line.ts` removes it when `POST /v1/messages`
and `POST /v1/messages/count_tokens` parse the body, so every route and the local
token count see the same system prompt. It removes only a line that opens a system
block, or a string `system`, with `x-anthropic-billing-header:`, and the blank lines
after it. A block with no other text is dropped; the other blocks keep their
`cache_control` and the rest of their text. A later mention of the header is ordinary
text. The relay never logs the line.

Before #157, the chat route joined the line into the one system message that
`handleSystemPrompt` builds. With `claude-haiku-4.5` and `claude-opus-5.5`, Copilot's
`/chat/completions` returned HTTP 200, but the model did not return a secret word from
that message, and the token counts were consistent with Copilot omitting the whole
message, Claude Code's instructions included. On a relay without this fix,
`CLAUDE_CODE_ATTRIBUTION_HEADER=0` in Claude Code's environment stops Claude Code from
sending the line.

### Who started a request: `x-initiator`

Every Copilot call carries `x-initiator: user` or `agent`. `getClaudeRequestInitiator`
in `src/claude/initiator.ts` decides it once per `POST /v1/messages`, from the body as
Claude Code sent it. That is before `removeBillingLine`, and before the relay adds turns
of its own, such as the `Continue based on the context above.` turn the chat route
appends.

The request is `agent` when:

- the billing line carries `cc_is_subagent=true;` (every request from a subagent) or
  `cc_workload=cron;` (the scheduler's cron jobs);
- a system block starts with the prompt of a request Claude Code makes on its own: the
  dedicated compaction summarizer or the session title;
- it ends on an assistant message (a prefill), or holds no user message.

Otherwise the rule reads the turn backward and stops at the first block that says who
started it. The turn is the user messages after the last assistant message. The rule
skips `role: "system"` turns and removes `<system-reminder>` spans, nested ones too.

- A tool result is `agent`: a tool continuation.
- A pasted image or an attached document is `user`.
- A message the person sent while the model was working, directly or through a bound
  thread, is `user`.
- Texts that start a request without the person are `agent`:
  - the compaction instruction, with both of its parts;
  - the summary that resumes a session after compaction;
  - recovery and retry nudges;
  - hook feedback;
  - messages from plugins, other sessions, observers, channels, teammates and the
    scheduler.
- Texts Claude Code adds beside what started the turn do not decide: interrupt notices,
  a hook's additional context, and a skill's body after the Skill tool. A prompt typed
  after an interrupt is therefore `user`.
- Any other text is the person's, so `user`, including an instruction typed while
  approving a tool call.

The relay's own requests are `agent`:

- the WebSearch execution;
- the WebSearch final pass;
- the native WebSearch follow-up;
- the startup preflight;
- the `models --deep` probes, which mark themselves in-process, where no client can;
- the `status --deep` probe, which reaches the relay over HTTP and is known by its exact
  body: a fixed prompt, a fixed `max_tokens` and no other fields. Claude Code always adds a
  system prompt, so a person typing the same words still reads as `user`.

Retries reuse the value of the attempt they replace. Only the header changes: the
upstream body is the same either way, so prompt-cache prefixes are untouched. The
`Model request` log line records the value as `initiator=`.

The recognized texts are Claude Code 2.1.288's. If a later version rewords one, that
case reads as any other text. A person's text that starts exactly like one of Claude
Code's, such as pasted hook feedback, reads as Claude Code's. With
`CLAUDE_CODE_ATTRIBUTION_HEADER=0` there is no billing line, so a subagent's first
request reads as `user`.

### Translated history

`src/claude/translate.ts` handles non-streaming payloads in both directions:
Claude request -> Copilot chat request, and Copilot response -> Claude response.
It maps tool calls and thinking/text blocks between the two protocol shapes.
In-message system text keeps its original position, including after tool results; it
must not become assistant speech or acquire an assistant continuation prompt. It stays
`role: system`, except when the resolved upstream model is a Claude model sent to
`/chat/completions` with no `/responses` fallback: there it becomes a `role: user` turn holding
`<system-reminder>…</system-reminder>`, because a changing system turn stops Copilot's chat
route from caching the history after it (see "Chat route: system turns and cache
breakpoints" under Prompt caching). `validateClaudeMessages` accepts translated system controls
only when `output_config` has exactly one key, `effort`, with a value of `low`,
`medium`, `high`, `xhigh`, or `max`. Different historical values are valid.
`isEffortOnlyControl` in `src/claude/utils.ts` is shared by validation and effort
selection so accepted switches cannot silently disappear.

#### Mid-conversation tool changes

Claude Code can change the offered tools partway through a conversation. It does this after
compaction and in background sessions, when it surfaces a deferred tool such as `EnterWorktree`.
It appends a `role: "system"` message that holds its announcement text plus one or more of these
blocks:

- `tool_addition` holding a `tool_definition`: a whole tool, absent from `tools[]` (beta
  `inline-tools-2026-09-15`);
- `tool_addition` holding a `tool_reference`: a tool already in `tools[]` with
  `defer_loading: true` (beta `mid-conversation-tool-changes-2026-07-01`);
- `tool_removal` holding a `tool_reference`.

`validateClaudeMessages` accepts text and these blocks on every route and rejects every other
block type in a system message. A definition must be a client tool: a string `name`, an object
`input_schema`, no `type` other than `custom`, and a `description` that is a string when present.
A typed server tool such as `web_search` cannot be defined in a message. A reference needs a
string `name`. A malformed change is a 400 that names its block
type. That is the wording Claude Code recognises when it retries a request without the change.
Its other recovery checks do not match the generic "System message content must contain only
text." message, so a session that got that 400 kept getting it.

The native route forwards the blocks and the client's `anthropic-beta` header unchanged; Copilot's
`/v1/messages` accepts all three shapes. Chat Completions and Responses have no such block, so
`foldClaudeToolChanges` in `src/claude/tool-changes.ts` builds the tool list those routes send.
Each tool defined by value replaces a tool of the same name in place, or is appended in the
order it first appears. `handleClaudeMessageRequest` and the `count_tokens` route fold once,
after validation, before WebSearch detection, the tool-name mapper and translation. Claude Code's
client `WebSearch` defined by value is therefore run by the relay like a declared one, and its
`max_uses` holds.

References and removals change nothing on these routes. The translated routes already send
every declared tool, deferred or not, and a list that only grows keeps the cached prefix that
starts with it. A removed tool therefore stays offered there. When the model calls it, Claude
Code answers that the tool is not available, which is the handling Anthropic recommends for
removals. Honouring a removal would change `tools[]` at the front of the cached prompt on every
removal.

Messages are never rewritten. Translation reads only a system message's text blocks. A message
that holds only tool changes adds no message, and `markMessageBreakpoints`, which reads the
original blocks, moves its breakpoint to the previous message. An empty `content: []` keeps its
existing translation. An `output_config.effort` on the same message still takes effect at the
next user turn. On 2026-11-22 an isolated relay replayed the real failing request on the chat
route: a tool defined by value folded into `tools[]`, and four warm requests read 99.9% of
their input from cache.

Upstream tool-call `arguments` become Claude `tool_use.input` through
`parseUpstreamToolInput` in `src/claude/utils.ts`, shared by `translateToClaude`
and the streaming `translateChunkToClaudeEvents`. Copilot sends an empty string,
not `{}`, for tools that take no parameters, so blank or whitespace-only text is
the empty object; the stream then emits `partial_json: "{}"`, because clients
parse the accumulated text and `""` is not a JSON object. Non-empty text that is
not a JSON object raises `UpstreamToolInputError`: HTTP 502 `api_error` on the
non-streaming path, and the same message in the SSE `error` event when streaming.
The message names the tool and never echoes the argument text, which can carry
user data. Other streaming failures keep the generic error message, except a
prompt over the model's input limit (see "Prompt over the input limit" below).

The native Messages route does not use `parseUpstreamToolInput`. A tool that takes
no parameters streams one empty `input_json_delta` there, and `collectNative` in
`src/copilot/native.ts` reads blank input as `{}` too. Streamed `input_json_delta`
text is parsed only when the turn stops with `tool_use`; then text that is not a JSON
object is a plain error: HTTP 500 for a JSON caller, the generic SSE `error` event
for a streaming one. Under any other stop reason, such as `max_tokens`, the tool
block is dropped unparsed. A block that streams no delta keeps the `input` its start
event carried.

`getClaudeTurnEffort` first validates the initial top-level request effort, then
walks messages without mutation. A valid system effort marker is pending until a
subsequent `role: user` message, including a tool-result-only message, activates
it. The last active value wins; a marker after the latest user stays pending.
Translation retains system text and order, consumes empty effort-only messages
without inserting empty system prompts, and maps the current effort into the
upstream request field. Appending a switch does not rewrite the translated prefix
or insert a control between a tool call and its result.

Additional/unknown keys, null/array controls, inline `none`, and any `clear_at`
remain rejected on translated paths. Unknown roles and malformed system text
are rejected too. Admission validates before inference or SSE, returning HTTP 400
JSON even with `stream: true`; `translateToOpenAI` repeats validation for direct
callers and token counting. Native messages retain their initial setting and
per-message controls for upstream to evaluate. The helper ignores controls it
cannot interpret on that path rather than rewriting them for diagnostics.

`src/claude/tool-names.ts` normalizes Claude tool names into Copilot-compatible
names on the way out and maps them back on the way in. Claude Code's tool names
are not always valid upstream identifiers, and a response carrying the normalized
name would not match the tool the client registered.

`getRequestReasoningEffort` and `resolveReasoningEffort` in `src/lib/models.ts`
retain their initial-field precedence and configured fallback. The Claude-specific
helper resolves active inline controls before translation freezes effort in the
chat payload. Chat/Responses, requested/effective logs, and WebSearch retrieval use
that current value; the translated final-answer payload inherits it. Request-scoped
runtime snapshots prevent config reload from changing a pass's fallback.
Native requests keep their original controls; diagnostics and search retrieval use
normalized outgoing history, including restored user tool-result turns. A native
follow-up can activate a pending marker by appending a user tool result. Invalid initial effort
still fails even when a later marker is valid. See [Configuration](EN-Configuration.md).

Stable translated text prefixes and Responses cache keys are regression invariants,
not a guarantee of unchanged cache hit rates: translated APIs express effort at
request level, which can reset upstream caching. Native per-message controls are
left intact for the provider's cache-preserving semantics.

`src/claude/types.ts` defines only the subset of Claude Messages API types the
proxy needs. It is intentionally not a full Claude SDK — an unused type is a
maintenance cost with no test covering it.

## Model routing

`src/lib/models.ts` prepares the ordered selection once per routing generation and catalog. `snapshotRuntimeState` keeps an admitted request on that generation during reloads. `getSelectedModelIds()` returns the Claude-facing IDs used by `GET /v1/models`; `getUpstreamModelIds()` returns the ordered wire IDs used by preflight and tokenizer preload.

- `matchModelId` accepts unknown input safely and checks only the selected `byKey` index after trim/lowercase/every-`[1m]` removal. Catalog data supplies wire casing, never client permission. `routeModelId` rejects unmatched models with a static Anthropic HTTP 400 `{type:"error",error:{type:"invalid_request_error",message}}`; retired synthetic desktop IDs retain their setup error. No family index or default fallback is used.
- `resolveCodexModel` checks the same membership before discovery, pins capabilities, then rematches only the selected ID for wire casing. Its HTTP 400 uses `{error:{message,type:"invalid_request_error",code:"relay_model_not_allowed"}}`; malformed parsed models keep `missing_model`. Endpoint/capability failures remain separate. Messages and count_tokens validate before inference/SSE or tokenization; an admitted `upstreamModel` is not rerouted by translation.
- The immutable per-request `routingGeneration` survives reload: in-flight requests keep the old selection; new requests reject removed IDs. Internal deep probes temporarily set `modelRouting={models:[id]}` and restore it. An explicit `webSearchBackend` uses canonicalization independently, not client admission. Neither is a client-controlled bypass. Claude Code background title/Explore/Haiku/subagent IDs must also be selected; setup does not set `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, or `CLAUDE_CODE_SUBAGENT_MODEL`.
- `canonicalModelId` strips `[1m]` and uses catalog spelling when available, otherwise lowercase. A weakly keyed index over the immutable catalog avoids rescanning it or retaining arbitrary client-supplied names. `routingPreparations()` and `modelNormalizations()` expose the optimization to tests.
- `normalizeClaudeModelId(model, contextWindowTokens?)` gives the ID Claude Code sees:
  any ID, Claude or not, whose own catalog window is at least 1,000,000 gets `[1m]`
  (the model's 1M version; the catalog has no separate `-1m` IDs), a smaller known
  window gives the plain ID, and an unknown window leaves the ID as given.
  Explicit Claude CLI setup uses each eligible model’s own window for its picker ID.
- `loadCopilotModelCatalog` sends `x-github-api-version: 2026-06-01`
  (`catalogApiVersion`) on the `/models` request only, because that version reports
  `billing.token_prices`; inference keeps the client's default version. `parseBilling`
  converts the prices, given in hundredths of a USD per `batch_size` tokens, to USD per
  million tokens. A model reported with `batch_size` 0 and every price 0 is free; any
  other malformed, missing or non-finite price falls back to the premium-request
  `multiplier`, and with neither the cost is unknown, never shown as free.
  `copilot-relay models` shows the result in its COST column.

`clampReasoningEffort(requested, advertised)` in `src/copilot/models.ts` sends an
advertised level as is, a level the relay does not know as is, and any other level as
the highest advertised level at or below it, or the lowest advertised level when none
is below. An empty list gives no effort. With no list it uses the levels Copilot's own
error names, `none` through `max`. `resolveModelReasoningEffort` clamps the requested
or configured effort for every Claude adapter, and `createNativeMessages` in
`src/copilot/native.ts` clamps each forwarded system message's `output_config.effort`
the same way. A model whose catalog entry advertises no levels still answers an
explicit effort with HTTP 400 `relay_unsupported_effort`. The Codex route uses the
same function.

`createChatCompletions` in `src/copilot/chat.ts` retries a failed `/chat/completions`
call once on `/responses` when the endpoint selection allows it (`responsesFallback`,
set by `selectCopilotEndpoint` in `src/copilot/endpoint.ts` when Chat was chosen and
the model also lists `/responses`) and the HTTP 400 error code is in
`responsesRetryCodes`: `unsupported_api_for_model` or `no_available_model_endpoints`.
Copilot answers `mai-code-2` with the second code on Chat although the catalog lists
Chat for it. A second failure is returned to the client; there is no third attempt.

User-facing behavior and per-client setup are in [Models](EN-Models.md).

## Native Messages, chat and Responses

`src/copilot/chat.ts` sends already-resolved upstream IDs for routes and startup
preflight. `selectCopilotEndpoint` in `src/copilot/endpoint.ts` reads the current
provider's `supported_endpoints` through `getCachedCopilotModel`; probes and normal
requests share it. The frozen legacy preference breaks ties and handles missing
metadata, not an expanding allowlist. Its one later entry is `gpt-5.4` (not
`gpt-5.4-mini`): Copilot's `/chat/completions` answers its tool-bearing requests with
HTTP 400, while `/responses` accepts them. `requireCopilotEndpoint` turns fixed
unsupported reasons into local errors at admission before SSE. Claude's explicit
protocol policy takes precedence; the selection includes whether the narrowly
coded `/chat/completions` to `/responses` recovery is allowed. Failed recovered
bodies are marked discarded and cancelled so capture/replay records the same
exchange order.

`resolveModelReasoningEffort` in `src/copilot/models.ts` distinguishes an explicit
request from a configured default. `translateToOpenAI` carries
`getClaudeTurnEffort().requested`; the adapter resolves once, and neither the Chat
nor Responses builder reinstates a deliberately omitted value. In
`parseReasoningEfforts`, catalog `reasoning_effort: false` and a `supports` object
without the key both become `reasoningEfforts: []`; a missing `supports` object and
malformed endpoint/tier arrays stay unknown instead of being filtered into
authoritative empty arrays.
These existing array fields round-trip through capture/replay without a new format.
The probe's `route_source` and allowlisted endpoint details expose this decision
without printing raw metadata. See [Configuration](EN-Configuration.md) for policy.

`src/copilot/responses.ts` translates between the Copilot Responses API and
chat-completion-like results for any selected compatible model. Retrieval remains
a distinct Responses `web_search_preview` operation; decision/final passes use
the shared adapters, but a chat-only search backend produces a structured failed
search instead of ordinary chat masquerading as retrieval. Missing capabilities
remain unverified, not proof of built-in search support. An explicit `webSearchBackend` wins; otherwise the first compatible selected model is used. If none qualifies, retrieval fails without substituting an unselected model.

### Structured output

Claude Code asks for a structured reply with a top-level `output_config.format` of
type `json_schema`, for example to judge a `/goal` condition. The native route forwards
it unchanged. On the translated routes, `translateToOpenAI` in
`src/claude/translate.ts` sends the schema two ways: as `response_format`
(`json_schema`) on `/chat/completions`, which `buildResponsesRequestPayload` turns into
`text.format` on `/responses`, and as a closing user turn that states the schema.

Both are needed. On 2026-12-07 Copilot honored the schema field for GPT and Grok but
ignored it for `gemini-4-neon` and for Claude on `/chat/completions`. The closing turn
comes after every earlier message, so the cached prefix does not change. A format
that is not a `json_schema` with an object schema is rejected with HTTP 400 rather
than answered without a shape. The relay does not validate the reply against the
schema. With a schema, `gemini-4-neon` reasons longer before answering: a 300-token
budget ended with `max_tokens` and no text, while 2,000 tokens returned valid JSON.

The schema field is `strict` only when the schema already meets OpenAI strict mode:
`isStrictCompatibleSchema` checks for an object root without a root-level `anyOf`,
and that every object, through `properties`, `items`, `prefixItems`, `anyOf`,
`$defs` and `definitions`, sets `additionalProperties: false` and has a `required`
array that lists exactly its properties, empty when it has none. A node counts as an
object when its `type` is or includes `object`, or it has `properties`. A schema that
uses a keyword strict mode rejects (`allOf`, `oneOf`, `not`, `if`, `then`, `else`,
`dependentRequired`, `dependentSchemas`) is never strict. Other strict-mode limits,
such as nesting depth, are not checked.
Copilot enforces these rules on
`/responses` and rejects other schemas with HTTP 400. Anthropic allows optional
properties, and Claude Code's prompt-hook evaluator leaves `impossible` optional, so
such a schema is sent unchanged with `strict: false`. Making a property required
would change the reply the client asked for.

### Native Claude boundary

`shouldUseNativeMessages` in `src/copilot/native.ts` applies only to routed IDs
starting with `claude-`. `auto` requires advertised `/v1/messages` support from
the current provider's catalog, `messages` forces native, and `chat-completions`
pins Chat translation. `auto` is the default; non-Claude models use the
catalog-driven translated selector regardless of this Claude-only setting.

`createNativeMessages` preserves message/block structure, signed thinking and
redacted-thinking blocks, cache markers, in-place system roles/controls and native
response metadata instead of flattening them through chat. It still routes the
model, bounds output, resolves effort, and adapts the relay's WebSearch declaration.
Protocol headers are explicit (`anthropic-version`, optional `anthropic-beta`);
upstream authentication uses the shared Copilot client, not client auth headers.
Above a native non-streaming ceiling it requests SSE and collects a JSON result.
`nativeEvents` / `collectNative` retain signatures and trailing usage and require
a stop reason plus `message_stop` for SSE. An error or premature EOF cannot become
success. Native errors/refusals are not retried on another API to bypass them.

`probeModels` in `src/lib/model-probe.ts` compares the returned model with
the exact catalog selection through `reportsSelectedModel`. Beyond existing GPT
context-suffix normalization, it accepts only these observed provider behaviors:

- Native spelling: endpoint `/v1/messages`, selected `claude-opus-5.5`, reported
  `claude-opus-5-5`.
- Priority tier: endpoint `/responses`, selected `gpt-5.6-sol-fast`, reported
  `gpt-5.6-sol`. The catalog names that entry "GPT-5.6 Sol Fast", and a live reply
  reported `model: gpt-5.6-sol` with `service_tier: priority`.
- Dated snapshot: an undated selected ID reported with one `-YYYY-MM-DD` date
  appended, as live replies reported `gpt-5.5-2026-04-23` for `gpt-5.5` and
  `gpt-4o-2024-11-20` for `gpt-4o`. A dated selection must match exactly.

None is general punctuation normalization, `-fast` or suffix stripping, or a new
catalog alias. `claude-opus-5-5-preview`, `claude-opus-5`, `gpt-6-sol-fast`
reported as `gpt-6-sol`, `gpt-5.5-preview`, and aliases that upstream serves with
another model (`gpt-4` and `gpt-4o-2024-05-13` both reported `gpt-4.1-2025-04-14`)
still fail. Config and discovery keep the catalog ID, while `SENT/REPORTED` retains
both actual spellings. Acceptance still requires the usual completed-text/terminal
checks; a refusal cannot become `PASS` merely because the model matches.

An upstream HTTP 400 with code `model_not_supported` becomes its own
`Model not supported` result, apart from payload rejections. `trajectory-compaction`
is listed in the catalog yet answers that way.

The implicit probe effort is the lowest advertised tier above `none`. `none` is
probed only when it is the sole advertised tier: the relay never sends it on its
own, and `gpt-6.1-sol` advertises it yet rejects it with HTTP 400
`invalid_request_body`. An explicit `--effort none` is still sent as asked.

### Output budget

Copilot `/responses` answers HTTP 400 to a `max_output_tokens` below 16. Clients
send less to probe a model: the Claude Code app checks each one with
`max_tokens: 1`. `buildResponsesRequestPayload` raises a smaller positive whole budget to 16; any
other value is sent as it came, so an invalid one is still refused.

### Tool-schema compatibility

`normalizeResponsesToolSchema` in `src/copilot/tool-schema.ts` adapts function
parameters at the shared `buildResponsesRequestPayload` boundary. Copilot rejects
JSON Schema `pattern` constraints containing Unicode property escapes such as
`\p{Cc}` and `\P{L}`, and lookahead/lookbehind assertions such as `(?!...)`.
Claude Code's `Artifact` tool includes these patterns in its `field`, `database`,
and `doc_id` parameters even when the user never calls that tool. Removing only
the Unicode pattern reveals a second upstream rejection for the lookaheads.

The relay omits those patterns from the upstream copy, keeping supported patterns
and other schema fields. Escaped literals and lookaround-like text inside
character classes remain intact. It visits schema-bearing keywords, not literal
data in `default`, `const`, `enum`, or `examples`, and does not rewrite property names.
Chat Completions does not strip these patterns. Client-side tool validation uses the original Claude schema. The same
adaptation covers streaming, non-streaming, and WebSearch model passes that use
Responses. Normalization is copy-on-write: a schema that needs no change is sent
as the same object, and an omitted pattern copies only the objects on its path, so
a long tool list is not rebuilt for every request.

For `gemini-4-neon` and `gemini-4-carbon` on `/chat/completions`, `buildChatRequestPayload` adapts three declaration shapes. An array enum of scalar choices matching the item type moves onto `items` unless the items already specify `const` or `enum`. An enum of whole arrays stays in the description as guidance, not an enforced item constraint, and keeps any existing `items` without inventing one when `items` is absent. A strictly vacuous sibling `anyOf` (every arm is `{}` or `true`) is omitted when the array node is rewritten and left untouched otherwise. For an adapted nullable array, the wire type is `array` and the description records the original type. For supported object unions, `type` and `required` move inside the `anyOf` alternatives; null remains an option only if the original accepts it. To preserve schema semantics, Gemini normalization descends only through positive structural containers (`properties`, `patternProperties`, `additionalProperties`, single-schema `items`, `prefixItems`, `additionalItems`, `allOf`, `anyOf`), leaves tuple `items` arrays, predicates, and definition containers (`oneOf`, `not`, `if`, `then`, `else`, `contains`, `$defs`, `definitions`, `dependentSchemas`, `dependencies`, `unevaluatedItems`, `unevaluatedProperties`, `propertyNames`, `contentSchema`) intact.

Copilot can reject a declaration with `items` but no local `type`. In JSON Schema, `items` constrains arrays only. For a property value or array element with `items` set to an object or `true`, the relay uses `anyOf`: one branch declares `type: "array"` and keeps `items`, `prefixItems`, `additionalItems`, `minItems`, `maxItems` and `uniqueItems` together. The other admits objects, strings, numbers, booleans and `null`. Other constraints and annotations stay on the parent. Whenever the relay adds an array type, including one copied from a reference, it replaces `items: true` with `items: {}` because Copilot rejects the boolean form. The repair skips the parameters root, `allOf` and `anyOf` arms themselves, and nodes with a type, a reference, `enum`, `const`, `anyOf`, `oneOf`, `allOf` or `not`.

Copilot does not resolve references for these models, so a node's own `type` decides what the model sends, and an array type also needs `items`. A node with `items`, no `type`, and a string `$ref` as its only reference gets a copy of the first own `type` along its chain of local JSON Pointer (RFC 6901) references, when that type is `array`, or `array` with `null` in either order. The chain ends without a type at a pointer that does not resolve, at a node it has already visited, or at a node that has no own `type` and holds another reference keyword. The relay reads targets after it adapts the other nodes. Under JSON Schema 2020-12 the target already requires the copied type, and draft-07 ignores keywords beside `$ref`. The copy itself excludes no further values and preserves nullable types. Other nodes with references keep their own keywords.

Declarations with references skip array enum and object union rewrites. To keep pointer paths intact, the relay still adds `type: "array"` in place on eligible nodes along a pointer path, including the target. This excludes non-array values there. Unrelated fields can still use `anyOf`. An unresolved pointer, `$dynamicRef`, `$recursiveRef` or a string `$id` below the root (even in literal data) forces the in-place repair throughout the declaration. A nested `$id` also prevents type copying. Only string references in schema positions count, not property names or literal data. A reference outside the walk or one that does not start with `#` leaves the entire declaration unchanged. A declaration that needs no change is sent as the same object, and normalizing it again gives the same result. The conversion changes neither tool-call arguments nor results. A retry on `/responses` starts with the original declarations.

`translateTools` in `src/copilot/responses.ts` also sets `strict: false` on every
Responses function tool. Omitting it lets upstream normalize compatible schemas
into strict mode, which can make optional properties required. Explicit non-strict
mode preserves optional `Agent.isolation`, `Read.pages`, and nested properties
without injecting nulls or defaults. Returned arguments are not stripped or
rewritten. This setting does not apply to built-in `web_search_preview` or to
`/chat/completions` tools.

### Images in tool results

Claude Code returns an image from a tool, such as `Read` opening a PNG, as an `image`
block inside a `tool_result`. `mapContent` and `handleUserMessage` in
`src/claude/translate.ts` turn it into a `role: "tool"` message whose content holds
`image_url` parts. Each route then puts the image where its models read it (#150):

- **`/responses`.** gpt-6-astra, gpt-5.4 and gpt-5.5 read a tool's image as an
  `input_image` item inside `function_call_output.output`. `stringifyToolOutput` keeps
  only the text parts, or sends the whole result as JSON text when it has none: the image
  is dropped, or arrives as base64 text. `translateToolOutput` in
  `src/copilot/responses.ts` therefore sends a tool message that holds an image as an
  array of `input_text` and `input_image` items, in their original order.
  `translateToolOutputPart` leaves out an empty text part and gives an `input_image`
  item no `detail`: a Claude image block has none, and the shape verified in #150 had
  none. caozhiyuan/copilot-api issues 361 and 362 report that Copilot rejects, in tool
  output, a `detail` other than `low` or `high`, and an empty text part. Every other
  tool message keeps the plain `stringifyToolOutput` string, so an existing history
  sends the same bytes and keeps its prompt-cache prefix. The
  retry from `/chat/completions` to `/responses` resends the unadapted
  payload and takes the same path.
- **`/chat/completions`, non-Claude models.** Copilot accepts `image_url` parts in a tool
  message, but in #150 gpt-5-mini replied `NO IMAGE` and gemini-3.8-flash named colors
  it never saw. Both read the same image when it followed in a user message.
  `moveToolImagesToUserMessages` in `src/copilot/chat.ts` runs before
  `normalizeFinalAssistantPrefill`. In each run of consecutive tool messages, a tool
  message that holds images keeps only its text parts, joined with blank lines like
  text-only tool content, or the fixed note
  `Image output follows in the next user message.` when it has none. Its images move to
  the start of the user message that follows the run, or to a new user message inserted
  after the run, each call's images led by `Image output of tool call <id>:`. A tool
  message without an image is left as it is. A payload with no tool-message images is
  returned unchanged.
- **`/chat/completions`, Claude models.** When `isClaudeModelId` matches the upstream
  model, the payload keeps its shape: claude-opus-5.5 read the image inside the tool
  message in #150, and the `copilot_cache_control` marks described in "Chat route:
  system turns and cache breakpoints" under Prompt caching are placed on that shape.

`messagesIncludeImage` in `src/copilot/chat.ts` inspects the payload actually sent, so a
request whose images moved still carries `copilot-vision-request: true`; the
`/responses` retry checks the payload it resends. The native `/v1/messages` route sends
Claude's own blocks and uses none of these adapters.

### Upstream connections

`fetchCopilot` in `src/copilot/client.ts` and the GitHub calls in `src/lib/auth.ts`
send every upstream request through `fetchUpstream` in
`src/lib/upstream-dispatcher.ts`, which uses the process's one upstream undici
dispatcher, limited to HTTP/1.1. Copilot sends no `Keep-Alive` hint, so undici's
4-second default closed every connection idle for longer, and the next request
paid for a new TCP and TLS handshake. In #141 Copilot reused a connection idle for
60 seconds and had closed one idle for 120 seconds; the dispatcher keeps idle
connections for 50 seconds, through a proxy too.

`package.json` requires undici 7.30 or later. undici 7.28 checked an idle socket
with an unref'd zero-delay timer before reusing it, and on Windows that timer can
wait for the next system timer tick. `tests/unit/copilot-client.test.ts` covers
both.

Keeping idle connections longer has a cost. Before undici writes a request to an
idle connection, it processes any FIN or RST already received on it, so a
connection Copilot closed is not reused. A connection that a NAT or proxy between
the relay and Copilot drops without sending either still looks open. If the
request written to it gets a reset back, `fetchCopilot` retries it once, as it
retries any request Copilot may have received. If nothing comes back, the request
fails when the operating system gives up on the connection, which is also retried
once, or when the `upstreamTimeoutSeconds` deadline passes first, which fails with
a 504 that is not retried. With the 4-second default, only a NAT or proxy that
drops connections idle for less than 4 seconds could cause this; now one that
drops them within 50 seconds can.

**What may be sent again.** Copilot bills what it receives, so `fetchCopilot` sends a request
Copilot may have received at most twice (`maxDeliverableSends`). A request that cannot have
arrived whole may be sent five times in all (`maxSends`). `connectionFailureDelivery` in `src/lib/connection-failure.ts` decides: no
connection was opened, or the server reported a TLS record it could not decrypt. TLS records are
read in order and nothing follows the request on its connection, so that record is a missing part
of the request. A capture records the decision per call as `delivery`, so a replay retries the
same way.

### Prompt over the input limit

Copilot answers a prompt over the model's `max_prompt_tokens` with HTTP 400 on
both `/chat/completions` and `/responses`:

```json
{"error":{"message":"prompt token count of 131008 exceeds the limit of 128000","code":"model_max_prompt_tokens_exceeded"}}
```

On `/v1/messages`, Copilot also answered with HTTP 400, but with Anthropic's
envelope and wording plus its own code. `>` arrived escaped as `\u003e`; the
request id here is a placeholder:

```json
{"error":{"code":"model_max_prompt_tokens_exceeded","message":"prompt is too long: 230024 tokens \u003e 200000 maximum","type":"invalid_request_error"},"request_id":"req_placeholder","type":"error"}
```

For `claude-haiku-4.5`, Copilot named a limit of 200000 on `/v1/messages`, while
`/chat/completions` enforced the catalog's 136000.

Claude Code 2.1.288 recognizes an overflow by the text `prompt is too long` or
`input is too long for requested model`, and reads the two counts with
`prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)`. The wording on
`/chat/completions` and `/responses` matches neither.

`toPromptTooLongError` in `src/copilot/client.ts` recognizes the rejection where a
failed upstream response becomes an error: `logUpstreamError` in
`src/copilot/chat.ts` for `/chat/completions` and `/responses`, and
`createNativeMessages` in `src/copilot/native.ts` for `/v1/messages`. It requires
HTTP 400 and a JSON body whose `error.code` is `model_max_prompt_tokens_exceeded`,
or Anthropic's own `invalid_request_error` envelope whose message starts with
`prompt is too long`. It also takes HTTP 413 with any body: Copilot refuses a request
body over about 5 MiB with a plain-text 413 before any model reads it, and that
becomes `prompt is too long` without counts. It reads only the two counts, with anchored patterns, and
returns `PromptTooLongError` from `src/lib/error.ts`: an `HTTPError` whose body is
what Anthropic's API sends.

```json
{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 131008 tokens > 128000 maximum"}}
```

When the counts cannot be read, the message is `prompt is too long`. No other
upstream text reaches the client, so a recognized native body is rebuilt rather
than passed on; the upstream wording stays in the error's `detail`, which only the
logs show.

A JSON request gets that body with HTTP 400. A streaming request already has
HTTP 200: after admission and any catalog lookup, the inference call runs inside
the open SSE response, so a slow upstream cannot hold back the response headers
(the delayed-upstream streaming test in `tests/integration/claude-routes.test.ts`
pins this). `translateErrorToClaudeErrorEvent` in `src/claude/stream.ts` sends the
same type and message as the SSE `error` event; the route appends
` (request_id=<id>)`, which the count pattern does not read. Claude Code 2.1.288
acts on the message, not the HTTP status: its SDK turns an SSE `error` event into
an error whose message is the event's JSON, and its overflow check reads only that
message. A turn it retries without streaming gets the HTTP 400 above.

Every other upstream error keeps its handling: a JSON request gets the upstream
body and status, and a stream gets the generic message or
`UpstreamToolInputError`'s own. An `error` event inside a native stream that has
already started is not inspected. Coverage lives in
`tests/unit/prompt-too-long.test.ts` and the #158 tests in
`tests/integration/claude-routes.test.ts`.

### Outbound proxy

`buildUpstreamDispatcher` turns the resolved `upstreamProxy` into one of three
undici dispatchers, all with the same HTTP/1.1 and keep-alive options:

| `upstreamProxy` | Dispatcher |
| --- | --- |
| empty | `Agent`: direct, as in every release before #153 |
| `env` | `EnvHttpProxyAgent`: `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` |
| a URL | `ProxyAgent` for that proxy |

`configureUpstreamDispatcher` builds it once per process, after the config is read
and before the first upstream call: in `startRelay`, and in the `auth`, `models`
and `usage` commands. `applyRuntimeConfig` never calls it, which is why
`upstreamProxy`, like `host` and `port`, takes effect on restart. It is never
undici's global dispatcher. The `status` probes call the relay's own listener
through `relayListener` in `src/status.ts`: undici's `fetch` with a direct `Agent`
of their own, neither this dispatcher nor the global one. With
`NODE_USE_ENV_PROXY=1`, Node's own `fetch` sends even a request to localhost
through `HTTP_PROXY` unless `NO_PROXY` exempts it, and through a proxy that
refuses, `status` would report a healthy relay as unusable.

The update check `status` makes, `findNewerVersion` in `src/lib/update-check.ts`,
builds a dispatcher of its own with `buildUpstreamDispatcher` and destroys it after
the request. It saves the time of the attempt before it asks, so a check that fails
also waits a day, and one whose time cannot be saved is not made. It never reads or
writes `update-check.json` through a link. It takes only a strict version string from
the answer. The two-second limit covers the file as well as the request. Node cannot cancel a connection
attempt or a name lookup, so when the limit cut the check off, `status` ends its
process once the output is written.

Both load undici through `loadUndici` in `src/lib/undici.ts`, on the first call
rather than at import, and the default direct dispatcher is built on first use.
Commands that make no HTTP call, such as `stop`, `cache`, `setup`, `--help` and
the `completion --models` call shell completion makes on TAB, never evaluate
undici, which is a sizeable share of CLI startup.
`tests/unit/cli-startup.test.ts` loads every command module and fails if undici
is loaded.

`usage` writes no file, so `loadCopilotUsage` in `src/lib/usage.ts` reads the
config with `readExistingAppConfig` rather than `readAppConfig`, which creates or
completes `config.yaml`. It resolves an existing file without rewriting it and
returns nothing when there is none, so the request then connects directly. The
command runs under `withoutLogging`, so a line the request would log never reaches
the log file.

`EnvHttpProxyAgent` reads the proxy variables when it is built, the lower-case
spelling first, and uses `HTTP_PROXY` for HTTPS targets when `HTTPS_PROXY` is
unset. It checks `NO_PROXY` on each request. For a malformed variable undici
throws an error that repeats the value, so `buildUpstreamDispatcher` replaces it
with one that names the variables and the rule.

`ProxyAgent` tunnels with `CONNECT`, for HTTP targets too, and sends a `Basic`
`Proxy-Authorization` only when the URL has both a user name and a password. It
rejects a proxy URL with a path, query or fragment, and a credential with a
malformed percent-escape fails when it is decoded. `normalizeUpstreamProxy` in
`src/lib/app-config.ts` applies those rules to the URL in `config.yaml` when the
config is read, so the error comes at startup and never repeats the value. The
proxy variables that `env` uses do not go through it: only undici's own checks
apply when `buildUpstreamDispatcher` builds the `EnvHttpProxyAgent`, and they
accept a user name without a password. `formatUpstreamProxyForDisplay` in
`src/lib/redact.ts` shows only the proxy's origin in `status` and the startup log.

`configureUpstreamDispatcher` registers the credentials of each proxy URL the
dispatcher can use, the one in `config.yaml` or each proxy variable that
`EnvHttpProxyAgent` reads, with `registerLogSecret`: `user:password` as written
and decoded, and the `Basic` value undici sends, each when it is at least 8
characters long. It never registers a user name or password alone.
`registerLogSecret` replaces a value in every log line, so a short or common one
would cut ordinary text: a user name `copilot` would turn `copilot-relay` into
`[redacted]-relay`, and a user name `a` would break the `completion path=` entries
that `copilot-relay cache` reads. A config reload registers nothing, because it
never rebuilds the dispatcher.

`fetchUpstream` cleans the error of a request that fails without a response in
place, before it rethrows it (`sanitizeTransportError`). Anywhere in the cause
chain it drops `data` and `body`, where undici keeps raw bytes from the peer:
`HTTPParserError` keeps the unparsed rest of a reply, so a proxy that answers
`CONNECT` with a malformed reply that echoes `Proxy-Authorization` would carry
the password into every log line that prints the error. It also replaces every
form of the active proxy's credentials, short ones and a user name or password
alone included, in each message and in the head of each stack: only this one
error changes. The error keeps its type, `code` and `cause`, which callers read,
such as `failureReason` in `src/lib/usage.ts`.

When an upstream request fails without a response while `upstreamProxy` is empty
and `HTTPS_PROXY` or `HTTP_PROXY` is set, `fetchUpstream` logs once per process
that the variable was not used and how to opt in. A failure under
`withoutLogging`, such as a `models --deep` probe, writes nothing and leaves the
hint for a later failure. The default is not `env`:
`readAppConfig` writes every key back to disk, so an `env` default would reroute an
existing install that sets those variables for other tools.
`tests/integration/upstream-proxy.test.ts` runs each mode against a local
recording proxy.

## Codex: the Responses route

`POST /v1/responses` (`src/routes/responses.ts`, `src/codex/request.ts`) serves
Codex CLI and the Codex app. Codex speaks only the OpenAI Responses API, and Copilot
serves its GPT models on `/responses`, so the route is a passthrough. It does not
reuse `buildResponsesRequestPayload`: that builds a body from chat messages, so it
would turn Codex's `custom` grammar tool (`apply_patch`) into a function tool, drop
`include`, and lose encrypted reasoning. Setup is on [Codex](EN-Codex.md).

**Model.** `resolveCodexModel` rejects IDs outside the selected list before discovery, with no family or default remapping, including without a catalog. A selected ID may refresh missing capabilities (`ensureCopilotModelCatalog`); the pinned catalog then supplies canonical wire casing. Selected Claude IDs require a discovered chat-capable `/v1/messages` route. Selected non-Claude IDs use `/responses`, and incompatible advertised endpoints or non-chat types are rejected before inference. Missing metadata keeps the existing capability policy; it never admits an unselected ID. Codex's own payload metadata remains intact; see [Codex](EN-Codex.md).

**Rewrites.** `prepareCodexPayload` changes only what Copilot answered with HTTP 400
when probed with Codex-shaped bodies on 2026-10-23 (`gpt-5.4-nano`, `gpt-6-astra`,
`gpt-5.6-sol`): `service_tier` (any value), a tool of type `image_generation`, and
`reasoning.effort` `ultra`. `clampReasoningEffort` (see Model routing above) sends the highest level the
catalog lists at or below the request, the lowest listed level when none is below,
and no effort for a model that lists none. When the catalog lists no levels it uses
the ones Copilot's own error names, `none` through `max`. The same probes accepted
`store: false`, `include`, `client_metadata`, `prompt_cache_key`,
`parallel_tool_calls`, `text.verbosity`, `reasoning.summary`, `custom` grammar tools,
`web_search`, namespace tools, `developer` messages, every image `detail` value, and
a replayed `custom_tool_call` carrying its ~420-character upstream `id`; those pass
through. Leaving Codex's body intact keeps its `prompt_cache_key` and prefix stable:
in a two-turn live check the second turn read 10,897 of 11,067 input tokens from
cache.

**Initiator.** `getCodexInitiator` returns `agent` when `x-openai-subagent` is set
(Codex sends `review`, `compact`, `memory_consolidation` or `collab_spawn`) or when
the last input item is not a user message, and `user` otherwise. It answers the same
question `getClaudeRequestInitiator` answers for Claude Code: who started this turn.
`includesImage` sets `copilot-vision-request` for an image anywhere in the input,
including tool output.

**Response.** SSE and JSON come back unchanged, with a short header allowlist.
Upstream errors keep their status, body and `retry-after`. Codex treats HTTP 400 as
fatal and recognizes a context overflow only as `response.failed` with code
`context_length_exceeded`. So a streaming request whose prompt Copilot rejects as
too long (`toPromptTooLongError`) gets that one event instead
(`contextOverflowStream`), and Codex compacts. Errors the relay raises itself use
the Responses shape `{error: {message, type, code}}`.

**Trace.** The route runs inside the `/v1/*` capture middleware, so its upstream call
logs the usual `completion path=/responses` entry that `copilot-relay cache` reads.
`RequestTrace.handlerSettled` cancels every upstream body still open, so the route
calls `deferHandler`, and `settleWhenDone` settles the handler only after the body's
last byte, an error, or the client's cancellation. Codex closes its stream as soon
as it reads `response.completed`, slightly before Copilot ends the body, so a
finished Codex request often logs `body=cancelled` with
`response_status=completed terminal=true`.

**One id per item.** Copilot's `/responses` SSE gives one output item a new opaque id
on every event. For a streamed GPT reply, `StableItemIds` (`src/codex/item-ids.ts`)
rewrites `item_id`, `item.id` and the terminal `response.output` ids to the id of
that output index's `response.output_item.added`; the Codex app keys items by id and
would otherwise render the streamed text and the finished item separately. Frames
are split on blank lines across chunks, an event's `data:` lines are joined as SSE
defines, and a frame that needs no change is passed on byte for byte.

**Claude models.** `toClaudeRequest` and `toCodexEvents` (`src/codex/messages.ts`)
translate a Codex request for a `claude-*` model into a native Messages request,
sent through `streamNativeMessages`, and Claude's stream back into Responses events.
`instructions` and leading developer messages become `system`; a later developer
message becomes user text in place, keeping the history order and the cache prefix.
Function and namespace tools keep their schema under names `CodexToolNames` makes
Claude-safe and maps back; a `custom` tool (`apply_patch`) gets one string `input`
with its grammar in the description; hosted tools other than `web_search` are dropped. A reasoning item's
`encrypted_content` carries the signed Claude thinking block under a relay prefix
(`decodeThinking`), so Claude gets it back unchanged on the next turn; reasoning from
another model is dropped. Effort is clamped to Claude's levels and sent as adaptive
thinking. Cache breakpoints go on the system prompt, the last tool, the end of the
conversation and the user turn before it: four, Claude's limit. On the way back,
usage folds Claude's cache read and creation into `input_tokens`. Codex runs a call
as soon as its item is done, so from the first tool call on, blocks are held in
order until Claude stops: released with their calls when it stops with `tool_use`,
without them otherwise. While a call is held or a search runs, `streamNativeMessages`
yields a `ping` after 30 quiet seconds, which becomes a `response.in_progress` event and
keeps Codex's 300-second SSE idle timeout from ending the turn. `max_tokens` and `refusal` become
`response.incomplete`; a broken stream, or one that stops with a block still open,
becomes `response.failed`. A `json_schema` `text.format` (`--output-schema`) is
sent as a system instruction, since Copilot's Messages endpoint takes no schema.
Going the other way, `prepareCodexPayload` removes the relay's Claude thinking and search
items from a GPT request (`isRelayThinking`, `isRelaySearchItem`, `src/codex/thinking.ts`).

**Claude web search in Codex.** `toClaudeRequest` turns the hosted `web_search` into the
`web_search_20250305` tool, so `handleNativeMessages` runs the searches as it does for
Claude Code (see "Native WebSearch history"). `streamNativeMessages` gives its events to
`toCodexEvents`, which returns one `web_search_call` per result. Codex 0.164 replays that
item without sources, and clears `encrypted_content` on every item except reasoning for a
provider that is not OpenAI. So all search blocks of a reply also travel in one reasoning
item (`encodeSearches`), with each call's place among the reply's other blocks.
`pushSearches` puts them back, and `normalizeNativeHistory` restores the same Claude turns. The next request therefore starts with the messages of the follow-up pass.
`client: "codex"` changes four things in `handleNativeMessages`: a call without a query
becomes a failed search with `invalid_input`; Claude gets a follow-up pass even when every
search failed; a search after the results goes to the client instead of failing the
request; and usage is that of the last pass, because Codex compacts by the reported input
tokens. Each pass keeps its own tokens in the relay log.

**Codex setup.** Only explicit client setup runs `planCodexSetup` (`src/codex/setup.ts`). `buildCodexCatalog` (`src/codex/catalog.ts`) generates `~/.copilot-relay/codex-models.json` with catalog labels and plain IDs in selected order, excluding models without a verified route. A model the installed Codex ships keeps
Codex's own entry; any other gets `generatedEntry`, with the relay's own instructions,
because Codex 0.164 rejects a catalog with an entry that has none.
`readInstalledCodexModels` (`src/codex/installed-models.ts`) reads those entries during
planning by running `codex debug models --bundled` without a shell, for at most 10 seconds
and 16 MiB of output. Codex writes helper files under `CODEX_HOME` and loads its `.env`
on every start, so it runs in an empty temporary `CODEX_HOME`, removed afterwards. Node
cannot run npm's `codex.cmd` on Windows, so `findWindowsCodex` takes the first
`codex.exe` or `codex.cmd` on `PATH`; for a `codex.cmd`, the relay's Node runs the
`codex.js` it names.
Any failure means generated entries for every model and one line in the outcome's `detail`.
Codex 0.164 treats a `model_catalog_json` file as its whole list
(`StaticModelsManager`); that is the catalog contract, not GUI verification. `editCodexConfig` then
sets `model_provider`, `model_catalog_json` and `model` (the first eligible ID), and rewrites the relay-owned `[model_providers.copilot-relay]` table. It edits
line by line, so comments and layout stay: headers and keys are read with quoted
parts, and lines inside multi-line strings are skipped. It refuses a provider defined
by dotted keys or an inline table, and an inline `model_providers` table. Then it
parses the result with `smol-toml`, integers past JavaScript's safe range as
`BigInt`, and refuses unless it reads as the original with only those values
changed, comparing every value with its type. The Codex adapter edits from the same snapshot it
publishes against, so an edit saved in between is a conflict, not lost, and a file
holding the apiKey is made owner-only again even when its content is current.

`tests/unit/codex-request.test.ts`, `codex-messages.test.ts` and `codex-setup.test.ts`
pin the pure decisions, and `tests/integration/codex-responses.test.ts` runs the route,
GPT and Claude, against a mocked Copilot.

## Streaming

### Long context and output budgets

`loadCopilotModelCatalog` in `src/copilot/models.ts` retains the catalog read
during preflight. Limits remain scoped to the exact upstream base URL; a change
refreshes discovery before using a budget, concurrent refreshes share one request,
and an older response cannot overwrite a newer provider's catalog. Missing or
invalid limit metadata is not converted into a guessed capacity.

`boundModelOutputTokens` caps a request at its routed model's advertised output
maximum without increasing an explicit smaller budget. Preflight and deep-health
requests keep their 16-token budgets. Prompt content is never sliced to fit.
`count_tokens` uses a supported discovered tokenizer when available and skips the old
Claude-family 15% padding in that case, so a reported tokenizer does not still
force premature compaction through a model-name heuristic. Local model discovery
returns cached limits and makes no upstream call.

After preflight, `start` loads `o200k_base`, the fallback, and each supported
tokenizer the configured models report before it listens, so the first
`count_tokens` request does not wait for an encoder to be built. A model swapped
in by hot reload loads its tokenizer on first use.

`gpt-tokenizer` is a dev dependency, so an install does not download it. The build
bundles the five encodings `src/lib/tokenizer.ts` imports into `dist/`. Encoding
tables are separate files, read only when their tokenizer loads.
`tsdown.config.ts` copies the package's MIT license to `dist/gpt-tokenizer-LICENSE`.

`src/lib/tokenizer.ts` assigns **4096 advisory tokens per image** before any
text encoder call. It never tokenizes base64/URL text, decodes an image or fetches
its URL. Text still uses the selected tokenizer; other message/tool heuristics
and any legacy padding still apply. This fixed image allowance is a UI budget
estimate, **not provider billing** or evidence a multimodal prompt will fit.

Some models advertise a lower `max_non_streaming_output_tokens` than their
streaming ceiling. `createChatCompletions` requests upstream SSE above that
threshold, then `collectChatCompletionStream` returns a completed chat response
for JSON callers and WebSearch final passes. It reuses the WebSearch accumulator,
preserves usage, reasoning, tool fragments and `length` termination, and refuses
an incomplete stream rather than synthesizing success. Ordinary streaming
callers still receive chunks as they arrive.

Managed Claude budgets, model-selector handling, and the opt-in unlimited relay
deadline are described in [Configuration](EN-Configuration.md). Boundary tests in
`tests/integration/model-text-limits.test.ts` preserve tokenizer-measured prompts
of 872K/936K tokens and outputs of 128K/64K through both response modes, with a
mocked upstream and no paid million-token generation.

### Claude SSE translation

`src/claude/stream.ts` converts streaming Copilot chat chunks into Claude SSE
events. It is a state machine because Claude requires explicit content block
start/delta/stop events in the correct order for text, thinking, and tool use —
a Copilot chunk stream carries no such framing.

Terminal status and usage are distinct: output exhaustion maps to `max_tokens`,
filter/refusal stays a refusal, failed/cancelled Responses terminals surface as
errors, and late usage must not erase a terminal reason. Interleaved tool-argument
fragments must never target a closed Claude content block. Regression coverage
lives in `tests/unit/stream-terminals.test.ts` and `tests/unit/native-messages.test.ts`.

### WebSearch without giving up streaming

Claude WebSearch is bridge-managed: the relay executes it through Copilot
`/responses` with `web_search_preview`, then sends the retrieved context through
a final model pass and returns Claude `server_tool_use` /
`web_search_tool_result` blocks. The final pass keeps the client's other tools
available, so the model can act on what it found in the same turn.

The problem this creates: the relay must know whether the model selected
`web_search` before it can choose between an ordinary completion and the bridge
path. That used to be settled by forcing `stream: false` on any request that
merely *advertised* the tool — and Claude Code advertises it on every turn, so
nearly all traffic paid for a buffered completion replayed as synthetic SSE.

`resolveWebSearchStreamDecision` in `src/claude/web-search-stream.ts` reads the
decision pass only as far as it takes to rule a search call in or out, emitting
each consumed chunk as it goes:

- **no search** — the turn is indistinguishable from an ordinary stream
- **search** — the response is accumulated and handed to the bridge path unchanged

A tool call counts as a search when the route's `createWebSearchResolver` resolves its name to a
search tool (see "Native WebSearch history" below). A call to a declared client tool that shares a
search name, such as a client `web_search`, keeps the stream going. A search name no tool declares
starts accumulation, as before.

**Text never settles the question.** Copilot routinely writes a preamble ("I'll
search for that now.") before calling the tool. Treating content as proof that no
search is coming lets the later `web_search` call escape unintercepted and reach
Claude Code as a *client* `tool_use` named `WebSearch` — a malformed turn, since
the client expects the server to have executed it. Only a named tool call or a
`finish_reason` settles it. `tests/unit/web-search-stream.test.ts` pins this.

When a search is detected after a preamble has already streamed, the search
blocks continue the open message rather than starting a second one, giving the
native order `text` → `server_tool_use` → `web_search_tool_result` → `text`.

### Native WebSearch history

`handleNativeMessages` keeps retrieval on Copilot Responses while the conversation
stays native Claude. Native bridge search supports automatic selection only:
`validateNativeMessages` rejects forced `any` with WebSearch advertised, an
explicitly forced search, or unrecognized bridge history with HTTP 400 JSON before
upstream work/SSE, even for streaming callers. `runClaudeWebSearches` runs a turn's search calls in
parallel. Each call counts against the tool it called: its `max_uses` when that is a non-negative
integer, otherwise 5. The whole turn is capped at `maxSearchesPerTurn` (5), because each search is
a premium `/responses` request, and only searches that run count toward that cap. A call past
either limit returns a `max_uses_exceeded` `web_search_tool_result` error.

A call is a search only when the tool it names is a search tool.
`createWebSearchResolver` in `src/claude/web-search.ts` maps a called name to the declared tool
that name belongs to, since tool names are unique in a request. A name that belongs to a client
tool, such as a client `web_search` with an `input_schema`, is that client's call: it goes back to
the client as a `tool_use`, starts no retrieval, and a `tool_choice` naming it is accepted. A
search name that no tool declares still runs with the first declared search tool, as before. The
same resolver drives the streaming decision, call extraction, the translated final pass and the
native checks.

A search that cannot reach Copilot becomes a failed search like one Copilot rejects. A
client cancel, or the end of the request's own deadline, still ends the whole request.
Tool arguments the native route holds are sent on as the text Copilot streamed, not
written again from the parsed value.

A search call without a query never runs. Every Claude Code route returns it to the client as an ordinary
`tool_use`, next to the turn's other calls, so the client reports the bad input and the model can
correct it.

On native, search starts only from a search tool declared in `tools[]`. A client tool defined
inline by a system message only marks its name as a client call. An inline `WebSearch` neither
starts a search nor takes a name away from a declared search tool. On the chat route the searches' text, with any
source it does not already name, stays in the reply, so a turn that hands client
tools back without a final pass keeps its sources; the native route keeps them in
the result blocks it restores. Each call gets
its own marker, its result blocks follow the decision in call order, and
`normalizeNativeHistory` restores every marker into one `tool_result` turn. A search
requested again after the results fails rather than looping, except for Codex. Text/thinking can stream before a decision; tool
blocks are held until the relay knows whether it must execute a server search.

The decision's signed blocks and original provider tool ID/name are preserved in
the continuation sent upstream. For the client, the relay replaces only the search
call with `server_tool_use`, followed by `web_search_tool_result`. A deterministic
`srvtoolu_relay_` marker encodes the original tool ID/name and block/turn boundary.
`normalizeNativeHistory` decodes and validates it to reconstruct the decision,
a user tool-result turn, and any final assistant blocks on the next request.
Clients may save the turn without some blocks, so the recorded positions are not
trusted. Each result is found by its `tool_use_id`. The searches must come before
their results, and the results must follow in search order with nothing between them.
The marker is **not a provider signature**; no thinking signature is invented or
rewritten. Search data is explicitly untrusted. Sibling client tool calls retain
their IDs and are handed back to the client rather than executed by the relay.

Unrecognized old chat-bridge search history is rejected on native, not silently
flattened. Switching protocols is not a transparent migration of an existing
search conversation. Tests pin reconstruction, not live cache performance or the
cause of any historical refusal.

## Prompt caching

Long Claude Code sessions resend a large, mostly-stable prefix (system prompt,
tool definitions, prior turns) every request. Prompt cache hits on that prefix
are the main lever for input-token cost and latency. Keep the earlier translated
chat/Responses measurements separate from the bounded 2026-09-30 native comparison
below; neither establishes behavior for every account or workload.

[Prompt caching](EN-Prompt-Caching.md) describes, route by route, what the relay
sends for caching and how to measure the hit rate; this section keeps the symbols,
the precise mechanics and the measurements.

### `/responses` cache routing with `prompt_cache_key`

The relay sends a stable `prompt_cache_key` as a cache-routing hint. Earlier
Copilot `/responses` tests with the GPT-5.5/5.6 family found cache reads dropping
to 0 without it. That does not establish that every model requires the key:
Astra also cached requests without it in the controlled check below. A key alone
neither guarantees a cache hit nor replaces a stable prompt prefix.

`buildResponsesRequestPayload` derives a per-conversation key:

- hash the complete client conversation id (`metadata.user_id`, surfaced as `payload.user`). Two ids that differ only after character 64 must not share a key merely because their forwarded `user` fields match;
- fall back to a hash of the system prompt when there is no user id.

The key itself is a SHA-256 digest: `cr-` plus 32 hex characters from a user id,
`cr-sys-` plus 32 hex characters from the system prompt, and no key with neither.
So `prompt_cache_key` does not expose the identifier it was derived from.

**That is not an anonymization guarantee for the request as a whole.**
`buildResponsesRequestPayload` sets `prompt_cache_key` *and*, separately,
`user: sanitizeUserIdentifier(payload.user)`. `sanitizeUserIdentifier` in
`src/copilot/chat-payload.ts` truncates the value to 64 characters without hashing it, so
the identifier Claude Code sent is forwarded upstream in the `user` field of
the same request. The `/chat/completions` path forwards it the same way.

Operationally: treat `metadata.user_id` as a value GitHub Copilot will see.
Do not put secrets or personal data in it. Hashing the cache key protects the
cache-routing value, not the identifier.

Earlier end-to-end measurements with `gpt-5.5`, a stable user id, and a large
prefix showed ~100% warm cache reads versus 0 without the key. Treat that as a
measurement of that model and workload, not a universal cache requirement.

### GPT-6 Astra cache check

On 2026-09-05 (UTC), six small non-streaming calls to Copilot `/responses` used
`gpt-6-astra`, `low` effort, a synthetic prefix, and the relay's actual
`buildResponsesRequestPayload`. Each arm had its own prefix marker and three
identical requests. Both arms kept a stable synthetic `user`; the no-key arm
removed only `prompt_cache_key` from the constructed payload.

| Request | With stable key: cached / input tokens | Without key: cached / input tokens |
| --- | --- | --- |
| First (cold) | 0 / 9,789 | 0 / 9,789 |
| Second | 9,786 / 9,789 (99.97%) | 9,786 / 9,789 (99.97%) |
| Third | 9,786 / 9,789 (99.97%) | 9,786 / 9,789 (99.97%) |

All six returned HTTP 200 and `OK`, with 5 output tokens each. The relay's
Responses-to-Claude translation preserved `cache_read_input_tokens: 9786` and
reported 3 uncached input tokens on the warm calls.

This confirms that Astra accepts the existing key and returns cache hits with it.
The no-key control also hit cache, so the experiment does **not** prove that Astra
requires the key or that it improves hit rates. Keep the stable key, but measure
real workloads: this short single-account run at `low` effort does not establish
behavior at `max`, under concurrency, after cache expiry, or near the 1M limit.

### Assistant thinking in replayed history

For `claude-opus-5.5` on `/chat/completions`, `handleAssistantMessage` keeps
visible text and tool calls, not `thinking` or `redacted_thinking` blocks.
Otherwise prior reasoning would become ordinary assistant speech or a prefill.
When no visible text remains, a tool call has `content: null` and a turn without
calls is omitted. Local token estimates use the same rule. This does not change
how the relay reports a refusal or establish what caused one.

Native Messages preserves signed blocks. Other translated targets still fold
thinking text into assistant content for cache reuse. Changing the prefix can
cost cache hits: in one eight-turn trial above the cache threshold, keeping
thinking yielded about 99% hits (130 full-price tokens per turn), versus 88%
(1,066) without it. That trial does not predict the cost for a particular session.

### Opus 5.5 matched cache trial (2026-09-30)

A bounded live comparison used `low` effort, the same synthetic 720-reference-record
format, independent prefix markers per route, and three append-only conversation
turns on each route. The completed trial reported:

| Chat turn | Total input tokens | Cache-read tokens | Output tokens |
| --- | ---: | ---: | ---: |
| 1 (cold) | 25,960 | 0 | 4 |
| 2 | 25,981 | 25,939 | 4 |
| 3 | 26,002 | 25,960 | 4 |

| Native turn | Noncached `input_tokens` | Cache-write tokens | Cache-read tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: |
| 1 (cold) | 21 | 25,936 | 0 | 4 |
| 2 | 42 | 0 | 25,936 | 4 |
| 3 | 63 | 0 | 25,936 | 4 |

Native input accounting is additive: noncached `input_tokens` plus
`cache_creation_input_tokens` plus `cache_read_input_tokens`. Chat total input
already includes cached input. Do not divide native cache reads by its noncached
`input_tokens`, or compare those fields alone across APIs.

For warm turns 2–3, the token-weighted cache-read fractions were:

- Chat: `(25,939 + 25,960) / (25,981 + 26,002)` = **99.8384%**.
- Native: `(25,936 + 25,936) / ((42 + 0 + 25,936) + (63 + 0 + 25,936))` = **99.7980%**.

The native fraction was about **0.04 percentage points lower** in this completed
trial. A second, counterbalanced trial began with native; its first cold request
returned a refusal and the trial was stopped. That interruption is part of the
result, not an omitted successful control or evidence of a completed repeat.

These small `low`-effort observations show warm cache reuse in the tested sequence,
not broad non-regression across effort, concurrency, cache expiry, long sessions
or near-limit prompts. **Billing-cost equivalence is unavailable**: native reports
cold cache writes explicitly, while chat does not expose an equivalent category.
That trial alone did not justify promotion. Preserving signed history is a
correctness requirement, but reasoning flattening is still not proven to have caused
the historical refusal.

### Matched Claude Code benchmark (2026-12-07)

This benchmark promoted `auto` to the shipped default. Two relays ran from isolated
homes on separate ports and differed only in `claudeUpstreamApi`
(`chat-completions` against `auto`). Real Claude Code drove `claude-opus-5.5`
through the same three sessions on a fresh folder: read six files with separate tool
calls and write an index, add a function, then answer a question about it. The
benchmark ran two rounds, chat first in one and native first in the other.

| Route | Calls | Prompt tokens | Cache read | Cache write | Uncached | Output | Refusals |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/chat/completions` | 29 | 498,810 | 469,437 (94.11%) | not reported | 29,373 | 3,306 | 0 |
| `/v1/messages` | 21 | 359,264 | 340,495 (94.78%) | 18,487 | 282 | 3,229 | 0 |

Prompt tokens count every input category on both routes, as above. All twelve
sessions produced the same files. Native needed fewer calls because Claude Code
issued parallel tool calls in one turn there. Billing equivalence is still not
measured: chat reports no cache-write category, so its uncached count includes what
native reports as writes.

Over 2026-12-04 to 2026-12-06, 39 Opus responses on the live relay ended with Chat
`finish_reason=content_filter`, which Claude Code shows as "safeguards flagged".
All were on `/chat/completions`; Gemini, GPT and Grok had none. The benchmark had no
refusal on either route; it does not show why the chat route refused.

### Isolated Claude Code checks (2026-09-30)

Real Claude Code **2.1.285** completed a native `Read` → tool result → `OK`
sequence over two model turns. Its first two requests received HTTP 400 for the
unsupported `safeguards` field, after which the **client** downgraded its own
request. The relay did not strip `safeguards`, add a refusal fallback, or bypass
provider safety controls. This proves only that observed client/tool continuation,
not general support for the rejected field or every Claude Code feature.

The warmed second turn's cache-read fraction over all reported input categories
was `3029 / (3029 + 146 + 2)` = **95.34%**. That is a separate workload from the
synthetic comparison and must not be pooled into its warm rate.

A separate real CLI run on the chat route also completed two tool turns and
returned `OK` after the redundant-inline-effort fix. The independent client runs
therefore exercised both protocols successfully, but were **not a matched cache
comparison**. The validation session used 18 of its 20 allotted requests and its
HOME-state hash was unchanged; those operational checks do not establish general
client compatibility or production readiness.

Full raw observed bodies were captured privately; recorded success and refusal
cases both returned offline `MATCH` through the current-handler replay. A matching
refusal is still a refusal, and replay is not a fresh upstream validation. These
were isolated checks, **not validation of the current production relay**; the
production listener on port 4142 was untouched. Only aggregate evidence belongs
here, never the private capture bodies or credentials.

### Chat route: system turns and cache breakpoints

Claude Code 2.1.288 sends a mid-conversation `role: "system"` message on every request (its
per-turn token reminder), and that message carries the newest `cache_control` breakpoint. The
system prompt carries two more breakpoints; tool definitions carry none. v0.4.4 forwarded the
message in place as a chat `system` message. On 2026-10-03, isolated test relays measured
claude-opus-5.5 over five sequential tool turns, with cache reads as a share of total input:

| Reminder message on the chat route | Request 2 | Request 5 | Cache reads, requests 2–5 |
| --- | ---: | ---: | --- |
| None | 97.68% | 98.39% | 29,242 → 30,904 |
| `role: "system"` on every request (v0.4.4) | 97.54% | 92.78% | 29,242 on every request |
| `role: "system"` on request 1 only | 98.30% | 98.39% | 29,446 → 30,924 |
| `role: "user"` on every request | 98.19% | 98.27% | 29,430 → 30,982 |

Real Claude Code on v0.4.4 showed the same cap: three rounds of 14 parallel `Read` calls read
18,444 tokens from cache on every warm request while total input grew from 25,177 to 28,457.
A new system turn on each request caps cache reads at the tools plus the original system
prompt; one system turn at the start does not. That fits Copilot folding chat `system`
messages into Claude's system prompt, which then changes in front of the history. It is an
inference from cache sizes, not an observed upstream request.

When the resolved upstream model is a Claude model and `selectCopilotEndpoint` picks
`/chat/completions` with no `/responses` fallback, `translateClaudeMessagesToOpenAI` therefore
sends each mid-conversation system message as a `role: "user"` turn holding
`<system-reminder>…</system-reminder>` in its original position, the form Claude Code uses for
most harness context. `translationOptions` in `src/routes/claude.ts` passes the first
endpoint and the fallback decision separately for requests and token counts. A Claude
Chat request can fall back in `auto` mode when its endpoint metadata is absent, or when
it advertises Chat and Responses but not native Messages. Its operator turns retain
`role: "system"` on both attempts; explicit breakpoints appear only on the Chat wire.
The same separation applies to non-Claude Chat models, which always keep system roles. With
`claudeUpstreamApi: chat-completions`, a Claude model never falls back. Validation and effort
selection run on the original messages first. GPT models keep `role: "system"`: with the
reminder sent as `role: "system"` on every request, gpt-6-astra on `/responses` read
98.16–98.25% of each warm request from cache. The native route forwards the original roles and
breakpoints unchanged.

This deliberately relaxes the system-role preservation described under Translated history, on
this route only: the text keeps its position and is never assistant speech or part of the
leading system prompt, but a later operator instruction arrives with user-turn authority. The
measurements cover caching, not how the model weighs a later operator instruction.
`claudeUpstreamApi: messages` keeps the system role.

Chat Completions has no `cache_control`. On every model's Copilot Chat attempt the relay sets
`copilot_cache_control: { "type": "ephemeral" }`, the field VS Code Copilot Chat sends, on the
translated message that holds each breakpoint's block (`markMessageBreakpoints` in
`src/claude/translate.ts`). `handleUserMessage` turns each `tool_result` into its own tool
message, so a marked result marks that tool message. Blocks that join into one message share
its mark, so a breakpoint on an earlier block moves to the end of that message. That covers the
blocks of the system prompt, of a system turn and of an assistant message, and the blocks of a
user message other than its tool results. Of the two system breakpoints Claude Code 2.1.288
sends, one is on the last system block and the other moves to the end of the joined prompt. A
breakpoint on a message that translates to nothing marks the previous message. With marks and
no reminder, request 2 read 29,422 tokens instead of 29,242, because the first user message was
cached too.

A build with this change, measured the same day: with the reminder sent as `role: "system"` on
every request, the five-turn harness read 98.21% of request 2 and 98.30% of request 5 from cache
(29,470 → 31,072 tokens). Real Claude Code 2.1.288, in the same three rounds of 14 parallel
`Read` calls, read 23,534, 25,195 and 26,856 tokens from cache on its warm requests, against
previous-request totals of 23,538, 25,199 and 26,860. Those requests each add 14 file results
to a small prompt, so their per-request rates were 93.39–94.16%.

`tests/unit/chat-route-cache.test.ts` replays this Claude Code request shape. It fails if a
translated request carries a system turn after the prompt starts, or if, with cache marks
removed, a request's messages stop being a prefix of the next request's messages. It also pins
the fallback rule above and where each breakpoint lands. When Claude Code changes how it sends
harness text or breakpoints, capture a new request shape: run the client, with a placeholder API
key, through a capture proxy to an isolated test relay on its own port, never the relay in daily
use. That relay runs with a temporary HOME holding a Copilot login, so the tool loop gets real
replies. Record only roles, block types and `cache_control` placement, never text or
credentials; delete the temporary HOME afterwards and update the test. The test itself mocks
upstream like every other test.

## Memory: young generation relaunch

`src/lib/heap.ts` sizes V8's young generation for the relay process.
`prepareStartup` in `src/start.ts` reads the config and calls
`applyYoungGeneration(youngGenerationMiB)` before `setLogLevel`, log cleanup,
`stopExistingRelay` or any listener; `restart` calls `prepareStartup` before it
stops the old relay.

`youngGenerationRelaunch` decides, in order:

| Condition | Outcome |
| --- | --- |
| `COPILOT_RELAY_YOUNG_GENERATION_MIB` is set | `applied` when it matches the config and the flag is present, else `already-set`. Never a second relaunch, whatever a preload did to `NODE_OPTIONS`. |
| `youngGenerationMiB` is `0` | `disabled` |
| `--max-semi-space-size` (dashes or underscores, alone or `=value`; one leading dash also counts on the command line) is in `process.execArgv`, or a token of `NODE_OPTIONS` split on spaces outside double quotes as Node splits it | `already-set` |
| Windows; Node below 26.1, where a failed `execve` aborts instead of throwing; or a parent forked the relay with an IPC channel (`process.channel`), which `execve` would close | `unsupported`, with the reason |
| `prepareStartup` saw `config.yaml` converted in this start | `deferred`: the backup notice is already written, and a relaunch could drop it from a pipe |
| otherwise | `relaunch` |

A relaunch calls `process.execve(process.execPath, [argv0, ...execArgv, ...argv.slice(1)], env)`
with `--max-semi-space-size=<n>` appended to `NODE_OPTIONS` and
`COPILOT_RELAY_YOUNG_GENERATION_MIB=<n>` set. The invariants it depends on:

- **The flag travels in `NODE_OPTIONS`, never argv.** `nodeDaemonEntry` in
  `src/lib/lifecycle.ts` accepts only `--import tsx` before the entry, so `stop`'s
  global scan would not recognize `node --max-semi-space-size=4 dist/main.js start`.
- **Nothing is open yet.** `execve` keeps stdio and the pid but runs no exit
  handlers, so the relaunch must precede the log file, pid file, captures and
  listener. `restart` stops the old relay once, in the relaunched process.
- **The same command line.** `argv[0]` is passed through as `process.argv0`, so
  `ps` shows the command the process started with and `stop`'s identity check
  matches before and after.
- **No loop.** The marker variable alone stops a second relaunch. Config was
  already written back by the first read, so a format conversion does not run
  twice.
- **A failed `execve` is not fatal.** The relay relaunches only on Node 26.1 and
  later, where a failure throws. It logs `relaunch failed` and the error code, never
  the message or path, at error level, so any `logLevel` shows it, and keeps
  Node's sizing.
- **One attempt, reported first.** Each command calls `prepareStartup` once and
  reports the outcome right after it sets the log level: `start` before log
  cleanup and the proxy, `restart` before it stops the old relay. A failed attempt
  is neither retried nor hidden by a later startup failure.
- The relay starts no Node child processes, so the inherited `NODE_OPTIONS`
  reaches nothing else.

V8 reads the semi-space size only at startup: `v8.setFlagsFromString` after
startup measured no change, which is why the relaunch exists.

### Measurements

In-process relay, mocked upstream, 4 MB `/v1/messages` bodies with every third
request a `count_tokens`, five interleaved runs, medians (Node 26.14, macOS):

| `--max-semi-space-size` | Peak RSS | Settled RSS | V8 heap total | CPU per request |
| --- | --- | --- | --- | --- |
| Node default | 288 MB | 181 MB | 109 MB | 41 ms |
| 1 | ~241 MB | ~129 MB | 47 MB | ~44 ms |
| 2 | ~240 MB | ~131 MB | 50 MB | ~42 ms |
| 4 | 222 MB | 135 MB | 53 MB | 44–50 ms |
| 8 | ~247 MB | ~138 MB | 61 MB | ~41 ms |

The built relay, started with `copilot-relay start` and a mocked upstream, serving
twelve 4 MB requests (every third a `count_tokens`), five interleaved runs, medians:

| `youngGenerationMiB` | Idle RSS | Peak RSS | Settled RSS |
| --- | --- | --- | --- |
| `0` (Node default) | 144 MB | 317 MB | 317 MB |
| `4` | 144 MB | 275 MB | 230 MB |

Measured and not adopted: loading the tokenizer in a worker that exits when idle
(process RSS did not fall after `terminate()`, and it would bring back the
first-`count_tokens` delay that startup preloading removes); `countTokens` in
place of `encode().length` (same counts, no RSS gain on this workload); fewer
request-body copies (about 15 MB of allocation per 4 MB request); a
`#!/usr/bin/env -S node …` shebang (BusyBox and coreutils older than 8.30 lack
`env -S`, so the relay would not start at all there).

## Tokens

`github_token` is the long-lived login/refresh source.

`copilot_token.json` caches the short-lived Copilot bearer token and metadata:

```json
{
  "refreshedAt": 0,
  "refreshIn": 0,
  "token": "..."
}
```

On startup, the cached Copilot token is reused if it has more than 60 seconds
remaining; otherwise it is refreshed from `github_token`. Refresh timers must use
`unref()` so they do not keep short-lived commands alive.

A future refresh deadline is not proof that upstream still accepts the token.
`setupProxyAuth` installs a non-interactive refresh callback on the runtime config.
`fetchCopilot` in `src/copilot/client.ts` uses it for HTTP 401 and HTTP 403 whose
entire body is plain `forbidden` (case/whitespace insensitive, at most 128 bytes).
Structured model/policy/quota denials are returned unchanged. The provider keeps
its base URL but reads the current token for each attempt.

Timer and request refreshes share one in-flight exchange. The attempted token and
refresh generation identify late rejections, so they reuse an already-completed
refresh even if the replacement token text is identical. A replacement is written
to a private temporary file and atomically renamed over the cache before updating
live state and rescheduling renewal. Each upstream operation allows one resend after a
token refresh, on top of the send limits under "What may be sent again" above;
chat-to-Responses fallback is a separate operation under the same caller deadline.
A 5xx, or a local failure such as a blocked port, is retried at once. A request
whose connection failed waits `connectionResetRetryDelayMs` (2 s) first, and twice as long after
each further failure, up to 8 s. `connectionFailureDelivery` decides by the socket error code in the error's cause, such as
`ECONNRESET`, `EPIPE`, `ENETUNREACH` or `UND_ERR_SOCKET`, not by the message, which redaction can
change. A TLS record that failed its integrity check (`ERR_SSL_TLS_ALERT_BAD_RECORD_MAC`,
`ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC`) counts as a connection failure too: the bytes were
damaged on the way, and an immediate retry failed again 27% of the time. The wait exists because resets come in bursts: a send under a second after
one failed about a third of the time. The wait ends early when the caller cancels
(499 `request_cancelled`) or the deadline passes (504 `upstream_timeout`), and
nothing is sent again.

A cancelled/timed-out caller stops waiting and is never replayed; other callers
may still use the shared exchange, which has its own finite upstream timeout
(180 seconds when the configured timeout is disabled). Only rejected HTTP
responses are recovered, never a successful response or a started stream. Refresh
failures surface without device login or being retried as network failures.

Token recovery logs contain status, route and outcome, not bearer credentials or
response payloads. This is not a guarantee for raw captures: user-supplied prompts
or upstream echoes may themselves contain secrets.

## Background job

`src/lib/background-job.ts` holds one small adapter per system: the job's text, and how to load,
unload and read it. `src/background.ts` drives it. What must stay true:

- The job runs plain `start`, so `stop` recognizes the process as any other relay.
- `stop` removes the job before it signals a process. After a SIGKILL the system would otherwise
  start the relay again.
- Unloading waits until the system no longer lists the job. launchd returns early, and loading
  again too soon fails and leaves no job.
- `SuccessfulExit` is the only `KeepAlive` condition, because launchd restarts when any one holds.
- `ProcessType` is `Interactive`. As a background process macOS starves the relay on a busy machine.
- The job's output is discarded on macOS, since launchd never rotates it. `start` therefore logs the
  reason it failed.
- Windows uses one trigger, every minute, with new instances ignored. A logon trigger for any user
  needs administrator rights. `conhost --headless` hides the window, and hides the relay's exit code.
- Nothing restarts a relay for answering slowly. A checker that did so cut answers in progress on a
  busy machine. A true freeze would need a check inside the process: from a worker thread only
  SIGKILL ends a blocked main thread.

## Lifecycle: status and stop ask different questions

`src/lib/lifecycle.ts` exposes two detection strategies, and **they must stay
different**:

| Command | Function | Strategy |
| --- | --- | --- |
| `status` | `findRelayOnPort` | pid file when its port matches, else the port-listener check. Never the global process scan. |
| `stop` | `findRelayProcessIds` | scans globally, because cleaning up strays on any port is the point. |

Do not "unify" these. Giving `status` the global scan makes it report a relay on
a port nothing is listening on (#33); scoping `stop` would leave strays behind.

Whatever `status` reports, **pid and address must come from the same record**.
Pairing a pid found one way with an address taken from another is how #33 printed
a live pid next to a dead port.

`isRelayStartProcess` recognizes both `start` and the long-running `restart`
process, using narrow executable/entrypoint checks rather than arbitrary command
substrings. Before signalling and before escalation, lifecycle code checks a
coherent command, working-directory and creation-time identity. Unavailable
identity is not proof of exit, and PID reuse does not authorize killing a
replacement. Unknown/live PID records are preserved rather than cleared as if
cleanup succeeded. Ambiguous flattened POSIX paths require filesystem evidence
for the exact entrypoint and absence of earlier executable/script interpretations;
this is conservative, not an OS-atomic identity guarantee. Unknown initial discovery
retries within a bounded grace period, then fails without signalling. `status`
reports inspection uncertainty as a diagnostic exit `2`, not absence.

A `node <entry> start|restart` process whose entrypoint is not under a
`copilot-relay` or `copilot-relay-*` directory, such as a release runtime at
`~/.copilot-relay/runtime/0.4.1/dist/main.js`, is identified by the package
manifest instead (#113): `packagedEntryCandidate` in `src/lib/lifecycle.ts`
accepts an absolute or cwd-resolved `dist/main.js` or `src/main.ts`, and
`packageEntryProof` requires that path to be a regular file whose canonical
`../package.json` has `name: "copilot-relay"`. Any failure to prove that is
`nonrelay`, the verdict these commands had before, so an unrelated
`node app/dist/main.js start` is never signalled and never blocks `stop`.

Broken config makes `status` emit a safe diagnostic and exit `2` before probing;
it is not a claim the daemon stopped. `stop` can continue without a config port
hint, using only verified identities. Repair config before restarting.

### Exit codes are a contract

| Code | Meaning |
| --- | --- |
| `0` | a live process **and** a passing health probe |
| `1` | no relay running |
| `2` | unusable or status cannot be established — health/deep probe failed, or config could not be read |

Printing `FAILED` while exiting `0` makes every scripted caller treat a broken
relay as fine (#34).

`--deep` additionally sends a real request through Copilot. It is the only check
that proves the relay can actually serve Claude Code, because `/healthz` and
`/v1/models` never contact upstream. It is opt-in because it spends a few tokens.

### Recent requests come from the log

`readRecentRequests` in `src/lib/recent-requests.ts` reads the log backwards, 256 KiB at a
time, and stops at the first entry older than an hour. An hour that crosses local
midnight is read from both days' files. A request counts when its status line
(`POST /v1/messages -> 200 9ms`) is in that hour. Its `request outcome` and
`Error during Claude stream request` entries show a stream that broke after HTTP 200,
and its last `return from upstream` or `upstream failed` entry gives the cause.
`tests/integration/recent-requests.test.ts` runs real requests and reads the entries
they log, so a changed log text fails there.

### Shutdown: `server.close()` alone does not shut down

`server.close()` waits for existing connections, and an idle Claude Code
keep-alive socket never finishes on its own. Shutdown therefore hangs until
`stop` escalates to `SIGKILL` — which skips pid-file cleanup and severs streams
anyway (#35).

The handler must call `closeIdleConnections()` immediately and
`closeAllConnections()` after a grace period **shorter than `stopProcess`'s 5s
timeout**. A grace period at or beyond that timeout reintroduces the bug.
After server closure, `startRelay` stops the config watcher, clears its PID record,
then awaits `flushCaptures` and `flushLogs`; forced process termination cannot
promise the same durability.

## Capture and offline replay

`RequestTrace` in `src/lib/request-trace.ts` wraps the admitted client body and
consumed upstream/downstream streams without an independent tee. `recordedFetch`
and `recordedRefresh` retain ordered attempts, discarded retry responses and
refresh outcomes. The manifest records the request's policy/catalog snapshot,
chunk lengths, observed byte counts, body state and handler settlement; final
metadata for retained captures replaces `meta.json` atomically after queued body
writes settle. The relay-owned upstream deadline starts after local capture setup,
even when setup fails. Disk latency therefore does not consume that budget before
the route starts. Upload, discovery and inference still share one deadline.
A caller-owned deadline, such as a model probe's, is never reset or extended.
Only a capturing trace holds a copy of the catalog: `RequestTrace.create` fills
`manifest.runtime.models` from the catalog the request started with
(`runtime.modelCatalog`, else `config.modelCatalog`) after it decides to capture and
before its first filesystem write. A request that is not captured leaves `models`
unset and never copies the catalog; `catalogCurrent` and `catalogAgeMs` are recorded
either way.
Private file handles retain append targets; directory/file identity and single-link
checks reject observed path substitution. This is not protection against every
possible same-user filesystem race. A transport/body failure is not the same as
a semantically refused answer.

`OutcomeObserver` extracts bounded metadata independently of body storage:
HTTP status, stop/finish/response terminal state, refusal category, incomplete
reason and reported input/output/cache usage. Missing or oversized metadata is
unknown, not a successful completion or zero cache use. Normal `info` outcome
lines contain this metadata, not prompt or response text.

`withTraceObserver` gives an in-process caller a request-scoped handle without
publishing a new HTTP API or reading captured files. The callback only stores the
handle: the response must be consumed before awaiting `finished`. `probeModels`
bounds that diagnostic wait, then uses `diagnosticSnapshot` rather than dumping
the manifest. The snapshot rechecks allowlisted identifiers against every
registered credential, including refreshed tokens, and emits only known routes,
statuses, outcomes and capture states. Unknown errors do not prove upstream blame.

`src/lib/model-probe-output.ts` owns presentation; `src/lib/terminal.ts` owns color
policy independently of the environment at module import. Status text shares
that policy but its JSON and detection logic do not change. Deep setup uses
`withoutConsoleLogging` so file evidence remains; inference and body consumption
use `withoutLogging` to avoid raw payload disclosure, then one safe failure summary
is logged. Device-auth instructions bypass quiet setup through an explicit callback.

At admission, `createServer` selects debug capture first, otherwise failure-only
capture unless `captureFailures: false`. Replay transport always disables recording.
Only admitted `/v1/*` POSTs reach this recorder: pre-admission Host/Origin/auth/
content-type rejections and non-POST requests do not create captures. The chosen
mode is fixed for the request; hot reload applies to subsequent admissions.

Debug writes all captures under `captures/<local-date>/<request-id>/`. Default
`captureFailures: true` streams every admitted request to private disk under
`failures/<local-date>/<request-id>/` before its outcome is known. After handler,
client body, cancellation and writes settle, `keepFailureCapture` retains errors
and indeterminate records. It combines trace status with `OutcomeObserver` flags
that latch across later completion metadata. HTTP/transport/handler/refresh errors,
aborts (`499`), recovered failed attempts, protocol refusals (including Responses
refusal events/content) and WebSearch errors are retained. The exception is a
transport failure (no status) that a later non-discarded call on the same path answered
with a status below 400 (`recoveredTransportFailure`). Responses failed/cancelled or
non-token-limit incomplete outcomes also count. No content keyword scanning is
used. Ordinary `length`, `max_tokens` or `max_output_tokens` alone is not failure.
Missing generation terminal markers, malformed metadata, or overflow beyond
2 × 1024 × 1024 decoded characters (whole JSON body or one SSE line, about 2 MiB
for ASCII) are indeterminate; count-tokens does not require a generation terminal.
Capture errors/incomplete body states also cause retention. None of these flags
changes provider responses, routing or retries.

For a clean complete record, handles close before `deleteCapture` checks the
remembered directory/file identities and known single-link file set. It unlinks
body files before metadata, leaving the pending manifest until deletion finishes;
interruption must not leave a complete-labelled partial record. Unknown or changed
files are retained, never recursively removed. Successful deletion makes the
diagnostic capture state `off`; this can mean not retained, not just disabled.
Retained failure paths and capture state are logged at `info` after settlement.
Deleting successful bodies is **not secure erasure**.

`safeHeaders` is an allowlist excluding auth headers; policy snapshots omit bearer
tokens and private upstream URL tails.
**Raw body bytes are intentionally not redacted** and can include credentials
placed in prompts, tool results or provider echoes. A bounded async write queue
never blocks forwarding on disk throughput; overload/write failure marks the
capture incomplete rather than silently truncating a purportedly replayable file.
The limits are 8 MiB queued bytes per request and 100,000 chunks per body. A single
outbound body above 8 MiB cannot be fully recorded by this queue. There is no total
disk quota; successful traffic is written temporarily in failure-only mode too.
Failure/cancellation never drains hidden bytes to complete a recording. Partial
supported captures replay as `INCOMPLETE`, not `MATCH`.
Operational limits, permissions and safe handling are in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

`cleanupCaptures` shares `logRetentionDays` with logs, using local-calendar date
directories in both roots, and runs on startup/reload. `models --deep` initializes
it with the configured days before probing and flushes captures before exit, so
retained complete probe failures can offer replay even at `info`. There is no
implicit sweep before configured retention is initialized. `cleanupCapturesIfDue`
adds an hourly request-time check outside replay. It retains active captures and
pending records with live/unknown owners; only `ESRCH` proves a pending owner has exited. Sweeping
requires validated directory/manifest identity and known regular single-link files,
leaving unknown or changing content alone. `flushCaptures` waits for cleanup and
pending captures during graceful shutdown; it cannot rescue a crash or SIGKILL.

`replayCapture` in `src/replay.ts` resolves a UUID across both `captures/` and
`failures/` date directories, rejecting duplicates across roots or dates as
ambiguous; an explicit directory remains supported. It validates metadata/schema,
fixed body filenames, chunk totals, paths and size limits before running
`createServer(config).fetch` in process. The client path allowlist accepts
`/v1/messages`, `/v1/messages/count_tokens` and `/v1/responses`; other `/v1/`
paths are inspection-only and return `UNSUPPORTED`. `withRecordedTransport` supplies
only recorded upstream responses, errors and refresh outcomes in their original order. No listener/socket, device
auth, token refresh exchange, config write or new capture is created. It compares
actual current outgoing JSON and final JSON/SSE with the recording; unused or
unexpected operations are differences, not a network fallback. The validated
manifest request ID is supplied through internal recorded transport so local error
correlation text is reproduced exactly; client headers never select that identity.
Older error recordings can legitimately differ when the current error text changes.
A recorded transport error keeps its name and `delivery`, not its socket code. Replay
retries a failed connection as often as the live request did, without the waits. When the live request's deadline
passed during that wait, it sent no second request, and replay reports the retry
replay makes as an unexpected operation.

Comparison ignores transport chunk boundaries and normalizes only known freshly
generated bridge IDs while protecting provider IDs and literal content. For a Codex
reply translated from Claude it also ignores what depends on the clock (`withoutClock`):
the value of `created_at` and every `response.in_progress`, which Codex ignores. A forwarded GPT
reply is compared in full. Diff
output prints structural paths and fixed reasons, never values or payload-derived
property names. `MATCH` is local transformation agreement, not a new model run,
a cache benchmark, or proof of a historical refusal's cause. Incomplete/aborted
captures cannot produce a match; see the CLI verdict table in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## Terminal views

Every command's human output is built from `src/lib/terminal.ts`, so all views share
one look and one set of rules. JSON output never passes through it.

- `printableCell(text)` runs before a cell is measured, cut or padded: controls and
  hidden characters go first (one inside a secret would keep it from matching), then
  registered secrets (`scrubLogSecrets`) and secret-bearing URLs
  (`scrubSensitiveUrls`). A secret cut in two would escape the scrub, so nothing is
  cut before this runs.
- `displayWidth(text)` counts terminal columns per grapheme (`Intl.Segmenter`): East
  Asian wide and fullwidth characters, the supplementary ideograph planes and emoji
  in emoji presentation take two; a combining mark or zero-width character takes
  none; a symbol in text presentation, such as `®` or `✓`, takes one.
- `renderTable(columns, rows, color, minimumWidths)` gives a two-space indent and
  gutter, and every column as wide as its widest cell, so an ID is never cut.
  `columnWidths` computes the same widths ahead of time for a table printed one row
  at a time. Color wraps each cell's text and padding stays outside it, so the plain
  text is the same with color on or off and no line ends in spaces.
- `mark(state)` gives `✓` `✗` `!` `–`, or `ok` `x` `!` `-` where
  `unicodeEnabled()` says the terminal cannot show them: on Windows only Windows
  Terminal or an editor's terminal, elsewhere a UTF-8 locale. A state always carries
  a mark, so it never depends on color alone. `colorEnabled()` decides color from
  the TTY and `NO_COLOR`/`FORCE_COLOR`.
- `heading(title, detail)` is a view's first line: the command, then ` · ` and its
  subject.

The views keep to 80 columns and at most five table columns. When a table would
pass 80, the view moves detail to a line under its row or leaves out an optional
column, such as `models`' NAME; an exact value, such as a model ID or a quota
amount, is never cut.
`tests/unit/terminal.test.ts` pins the width rules; each command's own test pins
its view.

## Logging invariants

The one-line and rotation rules were learned from a log that reached 9.3 GB.
Raw capture files are a separate diagnostic channel, not larger normal log entries.

### One entry, one physical line

`formatLogValue` in `src/lib/log.ts` needs *both* `compact: true` and
`breakLength: Infinity`.

The Node docs read as though the default `compact: 3` suffices — it does not.
The number counts inner elements united, not a threshold, so it only collapses
payloads nesting no deeper than that count. On a real 4-level error payload:

| Setting | Lines produced |
| --- | --- |
| `compact: 3` | 10 |
| `compact: 1` | 22 |
| `compact: true` | **1** |

`tests/unit/log-format.test.ts` pins this; do not "simplify" it away. Multi-line
dumps also break every `grep` recipe in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md), because a search
returns the first fragment of a payload rather than the matching entry.

Object inspection is bounded at depth 6, 100 array elements, and 4000 characters
per contained string. URL and registered credential redaction precede line escaping
and final UTF-8-safe bounds: 16 KiB per rendered argument and 64 KiB per file entry,
including framing. Both sinks receive the same bounded payload; `[truncated]`
marks the final cap. These limits do not truncate the separate raw capture.

### Retention needs rotation

The active file is `copilot-relay.<local-date>.log`, resolved for each entry when
it is logged, so it rotates at local midnight with no timer.

Retention ages files by the **filename date**. mtime is not used: backups, `cp`
and editors rewrite it, which would silently extend or shorten the window. A file
without a valid date in its name is not a relay log, so it is left alone.

Local date, not UTC: `logRetentionDays` is a human "how many days" setting, and a
UTC stamp would roll the file over in the middle of the local afternoon for
anyone west of Greenwich.

Log volume is bounded by time, not size. Accepted (#25).

### One queue, one open file

`wrapFileLog` in `src/lib/log.ts` stamps each entry and picks its dated file when
it is logged, then queues it. One drain at a time appends queued entries in call
order through a handle kept open between batches, in writes of at most 256 KiB
that end on entry boundaries: `FileHandle.appendFile` writes a larger buffer in
512 KiB pieces, and another process appending to the same file could land
between two of them.

The handle is closed once no entry has been written for a second, because Windows
cannot rename or move a folder while a file in it is open. The next entry reopens
the file with the full checks below. The close goes through the same write chain,
so it never runs during a drain. Its timer comes from `node:timers`, not the
global `setTimeout`: tests replace the global to capture or run the timers of the
code they drive, and a log entry must not add one to theirs.

On POSIX the handle is reused across batches. On Windows each batch opens the
file again: a Windows path stat can report `dev` 0, and NTFS can give a file
created at once at the same path the file index of one just renamed away, so no
path stat proves that the path still names the open file. Batching keeps that to
one open per drain. On POSIX the device and inode do prove it: no other file can
take the inode while the handle holds it open, so another writer's appends never
force a reopen.

The handle is reused only while its path still names the same private file with
one link and, on POSIX, mode 0600, and the app and logs directories are still the
directories checked when it was opened: real directories, not links, with mode
0700 on POSIX. lstat of the file follows links in its parent path, so without the
directory check a logs directory replaced by a link to where the open file was
moved would pass. A rename, deletion, replacement, second hard link, replaced
directory or loosened mode makes the next batch reopen the path with the full
checks: real private directories, then no symlink, one link, the same file before
and after the open, and chmod 0600. A failed write never fails a request; it drops
that batch and closes the handle. `flushLogs` waits for queued writes, then closes
the file; each call waits for the close it queued, so overlapping calls both
finish.

On Windows a stat of the open handle and a stat of its path can disagree on `dev` for the
same file: Node 22.13.1 reports `dev` 0 for the path stat and the volume serial number for
the handle stat, so comparing `dev` there would refuse every open and drop each batch.
`sameOpenedFile` in `src/lib/file-identity.ts` therefore treats a `dev` of 0 on Windows as
unreported and compares only the file index (`ino`), which is weaker evidence than both;
two nonzero `dev` values must still match, and other platforms compare both. Two path
stats are compared with the strict `sameFile`. The body capture writer, capture retention
and `copilot-relay replay` use the same pair.

Before #141 each entry ran its own directory checks, open, stat, chmod, append and
close, and a burst could reach the file out of order.
`tests/unit/log-format.test.ts` covers call order, call-time stamps and the reuse
checks.

### Redaction

`src/lib/redact.ts` is pure and covers URLs that may carry credentials in a path,
query string, or fragment. A secret-bearing gateway tail must not survive into
normal logs. `copilotBaseUrl` validation rejects raw quotes, angle brackets,
whitespace and control characters because they make whole-URL recognition
ambiguous. `registerLogSecret` in `src/lib/log.ts` keeps known authentication
credentials in memory, including rotated values and the `upstreamProxy`
`user:password` and `Basic` value, and removes raw/escaped echoes from ordinary logs. Nested adjacent URLs are scrubbed independently even after
inspection escapes their separators. This is not a promise to remove arbitrary
prompt/tool secrets; review bounded excerpts before sharing, and never upload raw
captures wholesale. See [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## Testing

```sh
npm run typecheck
npm run test:unit
npm run test:integration
npm run build
```

### Home directory redirection

The npm test scripts preload `scripts/test-bootstrap.mjs` **before `tsx` and any
source import**. It assigns each test process a private `HOME`, `USERPROFILE`,
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, Copilot and desktop profile paths,
and temporary root, and cleans up only its owned directory on exit. This protects
static imports too; use the same preload when running a focused test.

A suite that needs its own log/config fixture must still redirect before that
module's first import: `src/lib/paths.ts` resolves `os.homedir()` once. For example:

```ts
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-"))
process.env.HOME = tempHome
process.env.USERPROFILE = tempHome

const { readAppConfig } = await import("../../src/lib/app-config")
```

Set **both `HOME` and `USERPROFILE`**. Node reads `USERPROFILE` on Windows and CI
runs `windows-latest`, so setting only `HOME` leaves the redirect silently
ineffective there. Without this the suite writes into the developer's live
`~/.copilot-relay/logs` on every run.

### Test stdout

A test file's stdout carries the result frames its runner reads back, so nothing
else may write there. Plain text before a frame can make Node's runner join two
reads out of order and lose the file's results. In a test file the runner started,
recognized by `NODE_TEST_CONTEXT=child-v8` and the file as `argv[1]`, the bootstrap
sends the relay logger and the console to stderr, which the runner reports as
diagnostics. A process a test starts itself keeps its stdout, because the test
reads it as data.

### Test log reads

The logger files an entry under the local date when it is logged, so an entry
logged just before midnight stays in that day's file while `getLogPath()` already
names the next day's. A test that looks for an entry it logged reads with
`readLogs()` from `tests/fixtures/logs.ts`, which reads every dated log file,
oldest first. A test of the log writer itself acts on today's file by its path,
so it pins the clock with `t.mock.timers`. It mocks only `Date`: the writer reads
the clock only to stamp entries and schedule cleanup, and its idle-close timer
stays real.

### Mocked upstream

Integration tests run the Hono app against a local mocked Copilot HTTP server.
They must never call the real service — not from CI, not locally.

GitHub calls go through the relay's upstream dispatcher, not the global `fetch`,
so replacing `fetch` does not fake them. `tests/fixtures/network.ts` provides the
stand-ins: `startFakeGitHub` answers GitHub locally, `redirectGitHubTo` patches
undici's `Agent` so requests for `github.com` and `api.github.com` reach it, and
`refuseExternalConnections` makes any other connection off the machine throw.
`withProxyEnvironment` sets proxy variables for one test and restores them.
`startRecordingProxy` records the requests a proxy receives, and
`startEchoingProxy` answers each `CONNECT` with a reply undici cannot parse that
echoes the credentials it received.

Start such a stand-in before the first `test()` in the file. `node:test` runs the
global `after()` hooks as soon as every test registered so far has finished, which
can happen during a top-level `await` placed between tests, and an `after()` hook
registered later never runs. The stand-in then keeps listening and the test process
never exits.

### Structural documentation tests

`tests/unit/wiki-docs.test.ts` enforces the documentation contract itself: that
`wiki/` is flat, that every `EN-` page has a `ZH-` counterpart, that every
relative link resolves, and that the real code-aware `scripts/publish-wiki.py`
transform leaves no broken published navigation. It invokes the same script as
the workflow, plus Python fixtures; it does not maintain a second regex transform.
It also checks that each Commands page has a section for every command
`src/main.ts` registers, naming its options and arguments; it reads those source
files with the TypeScript compiler API rather than importing them. The suite
imports no relay source, and isolates both home variables for its Python
subprocesses. See [Development](EN-Development.md) for offline and post-publish checks.

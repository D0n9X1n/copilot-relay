# Internals

[中文](ZH-Internals.md)

For a maintainer or a coding agent about to change the relay: the rules that must hold, why, and the
source symbol that holds each one. [Architecture](EN-Architecture.md) maps modules and flows.

## Startup

`startRelay` in `src/start.ts` holds the order.

- **Preflight runs before the port opens.** `validateUpstream` in `src/lib/preflight.ts` checks
  every selected model against the catalog and probes only the first. A client never reaches a relay
  that cannot serve, and a start costs one short request.
- **`start` never writes client settings.** Only `setup` and the confirmed apply step do.
- **`start` asks first whether a relay already answers on the port.** It then refuses at once,
  before it contacts GitHub or Copilot.
- **Every start failure is logged.** A background job has no terminal to print it on.
- **Each command loads its own modules** (`src/main.ts`). A module stays in memory for as long as the
  relay runs, so `start` loads no setup or status code. `tests/unit/cli-startup.test.ts` holds it.

### Young generation relaunch

V8 reads the semi-space size only when a process starts, so `applyYoungGeneration` in
`src/lib/heap.ts` replaces the process once with `process.execve`.

- **It runs before anything is opened, printed or stopped.** `execve` keeps stdio and the pid but
  runs no exit handlers. `restart` therefore relaunches before it stops the old relay.
- **The flag travels in `NODE_OPTIONS`, and argv stays the same**, `argv[0]` included. `stop` knows
  a relay by its command line, and `nodeDaemonEntry` accepts only `--import tsx` before the entry.
- **No relaunch on Windows, below Node 26.1, or with an IPC channel.** Windows has no `execve`, a
  failed one aborts older Node versions, and `execve` closes the channel.

`src/lib/release-memory.ts` has V8 return a burst's memory a few seconds after it ends, instead of
after up to half a minute. `src/main.ts` imports it first, because V8 starts its first wait early.

## Lifecycle: status and stop ask different questions

`src/lib/lifecycle.ts` finds a relay in two ways. They must stay different.

- **`status` uses `findRelayOnPort`**: the pid file when its port matches, else the process that
  listens on the port. A scan of the machine would report a relay on a port nothing listens on.
- **`stop` uses `findRelayProcessIds`**, which also scans every process. Its purpose is to clean up
  a stray on any port.
- **The pid and address `status` prints come from one record.** Mixing two sources can pair a live
  process with a dead port.
- **An unknown identity is never "gone" and never allows a signal.** `observeProcess` needs the same
  start time before and after its other reads. `stopProcess` checks again before SIGTERM and before
  SIGKILL, because a pid can be reused.
- **A relay is recognized by its exact title or command shape** (`isRelayStartProcess`) or the package
  manifest beside its entry (`packageEntryProof`). A text match would let `stop` kill an editor.
- **When the command line can be read two ways, the files decide** (`verifyCommand`). Without proof,
  nothing is signalled.
- **`stop` works without a valid config.** The port is only a hint, and a bad edit must not leave
  the old relay running.
- **A private relay of `launch` runs as `launch private-relay`, not `start`, and writes no pid file.**
  So `status` and `stop` never take it for the main one. It exits when its IPC channel closes, which
  happens even if the launcher is killed (`servePrivately` in `src/launch.ts`).

### Exit codes are a contract

[Commands](EN-Commands.md) lists the codes; `resolveExitCode` in `src/status.ts` gives them.

- **`0` needs a live process and a passing health probe.** Otherwise a script treats a broken relay
  as fine. A state that cannot be read is `2`, not `1`.
- **Only `--deep` proves that Copilot answers.** `/healthz` and `/v1/models` never contact it.
- **The probes connect directly**, through `relayListener`. With `NODE_USE_ENV_PROXY=1`, Node's own
  `fetch` sends even a localhost request to the proxy.

### Shutdown

- **`server.close()` alone does not end the process.** An idle keep-alive connection never closes by
  itself. The handler in `startRelay` calls `closeIdleConnections()` at once and
  `closeAllConnections()` after `shutdownGraceMs`.
- **`shutdownGraceMs` stays below `stopTimeoutMs`** in `src/lib/lifecycle.ts`. Otherwise `stop`
  escalates to SIGKILL, which skips the cleanup.
- **After the close come the pid file, `flushCaptures` and `flushLogs`.** `clearRelayPidFile`
  removes only this process's own record, because a new relay may have written one.

## Background job

`src/lib/background-job.ts` holds one adapter per system; `src/background.ts` drives it.

- **The job runs plain `start`, with Node linked as `copilot-relay`** (`linkProgram`). Windows and the
  Login Items of macOS show that file name. `stop` recognizes it like any other relay.
- **`stop` removes the job before it signals a process.** The system would start the relay again.
- **Unloading waits until the system no longer lists the job.** launchd returns early, and a load
  that comes too soon fails and leaves no job.
- **macOS: `SuccessfulExit` is the only `KeepAlive` condition**, because launchd restarts when any
  one holds. `ProcessType` is `Interactive`, or macOS starves the relay on a busy machine. The
  output is discarded, since launchd never rotates it.
- **Windows: one trigger, every minute, with new instances ignored.** A logon trigger for any user
  needs administrator rights. `conhost --headless` hides the window, and also the relay's exit code.
- **Nothing restarts a relay for answering slowly.** That cuts answers in progress. A real freeze
  would need a check in a worker thread, which can only end the blocked main thread with SIGKILL.

## Config and client setup files

### config.yaml

`src/lib/app-config.ts` parses, completes and watches the file.

- **Only missing keys are added** (`materializeMissingKeys`). Every byte the user wrote stays.
- **A saved value wins over a new default.** The first start writes every key, so a changed default
  reaches new installs only. There is no migration code for defaults.
- **Invalid, duplicate or unsupported text fails before any write.** An empty required value is
  invalid, not missing.
- **An error message never repeats a value.** One typed under the wrong key can be a credential.
- **Only a start, a restart or a confirmed save converts the old two-model format**, after
  `saveFirstOriginal` verified a private backup. Other commands read it with `readSelectionDocument`
  or `readExistingAppConfig` and write nothing.
- **`watchAppConfig` never writes, and needs every key.** An editor can save half a file, and a
  missing key there does not ask for its default.
- **A failed reload keeps the last good settings and is tried again every second**, but is logged
  once per file version and reason (`isSameFailure`).
- **`host`, `port`, `upstreamProxy` and `youngGenerationMiB` need a restart.** The socket, the
  dispatcher and V8's heap exist once per process. Only `status` reads `updateCheck`. Every other
  key reloads through `applyRuntimeConfig` in `src/start.ts`.

### Files the user owns

- **A write is refused when the file changed since it was read.** `writeFileSnapshot` in
  `src/lib/atomic-file.ts` compares path, bytes, mode and identity, and never retries a stale write.
- **Publishing is atomic and keeps links.** A private temporary file replaces the link's target. A
  new file is published with a hard link, which fails if one appeared meanwhile.
- **This is not a lock.** Another program can still write between the last check and the rename.
- **A read is retried only when `ctime` alone changed**, at most three times and with equal bytes.
  Windows can move `ctime` when a new file is opened. `readFileSnapshot` and `readStableFile` in
  `src/lib/stable-read.ts` share this rule.
- **A file that holds the apiKey is written owner-only** (`ownerOnly`), whatever mode it had.

### Client setup

`planClientSetup` in `src/lib/client-setup.ts` builds a plan; `applyClientSetup` runs it.

- **The write uses the preview's snapshots.** An edit made while the user reads the preview is a
  conflict, not a loss.
- **First originals are backed up and verified before the first write**, by `prepareFiles` in
  `src/lib/setup-files.ts`. Setup then reads the result back before it reports success.
- **A provider, key or table the relay did not write is refused, not replaced**, in
  `planClaudeConfig` and in `editCodexConfig` in `src/codex/setup.ts`.
- **A value setup may change later has a marker beside it in `env`** (`COPILOT_RELAY_MANAGED_*`). When
  the two differ, the user changed it and it stays.
- **`editCodexConfig` edits lines, which keeps comments, then parses the result.** It must match the
  original except for the values the relay manages, types included.
- **Setup asks the installed Codex for its own model entries** (`readInstalledCodexModels` in
  `src/codex/installed-models.ts`), in an empty temporary `CODEX_HOME`. Codex writes there on every
  start, and the user has not confirmed yet.

## Admission and request policy

- **`createServer` in `src/server.ts` checks Host, Origin, `apiKey` and content type, in that order,
  before it reads the body.** A refused body is never logged or captured.
- **Host and Origin are not authentication.** They stop other web pages. Without `apiKey`, anyone
  who can reach the port can use the relay.
- **`presentsApiKey` compares SHA-256 digests with `timingSafeEqual`**, so the time taken says
  nothing about the key. The reply never repeats what was sent.
- **Only `GET /healthz` and `GET` or `HEAD /api/hello` work without the key.** An unknown route
  needs it too, because its handler logs the payload.
- **The key is registered with `registerLogSecret` before anything can log it**, in
  `applyRuntimeConfig`, `status` and `models`.
- **One request keeps one policy.** `snapshotProxyConfig` in `src/lib/config.ts` and
  `snapshotRuntimeState` in `src/lib/state.ts` freeze routing, base URL, effort and protocol. Only
  the token stays live, so a retry sends the refreshed one.
- **`pinCopilotModelCatalog` fixes the catalog at admission.** After SSE has started, a new catalog
  could change the protocol of a later pass.

## Model routing and catalog

`src/lib/models.ts` maps names; `src/copilot/models.ts` holds the catalog.

- **Only a selected ID is served.** `matchModelId` ignores case, outer spaces and `[1m]`, and
  nothing else. There is no alias or default, so a client cannot spend on a model the user did not
  choose. Claude Code's background models follow the same rule.
- **An unselected ID is refused before discovery, streaming or counting**, in `routeModelId` and
  `resolveCodexModel`. A made-up name must not cost a catalog request.
- **Missing metadata means unknown, and an empty list means none.** `parseReasoningEfforts` reads
  `reasoning_effort: false` or an absent key as an empty list. A malformed list stays unknown,
  because filtering it could look like "not supported".
- **A catalog under 60 seconds old is trusted when it lacks a model**, judged at the request's
  `admittedAt` in `ensureCopilotModelCatalog`. An older one is fetched again.
- **A catalog belongs to its base URL** (`publishCopilotModelCatalog`). A late answer from an old
  provider must not replace the new one's.

### Endpoint choice

`selectCopilotEndpoint` in `src/copilot/endpoint.ts` decides for real requests, preflight and
probes, so a model that passes a check is routed the same way later. The `route_source` a deep probe
prints says why.

- **The catalog's `supported_endpoints` decide.** `legacyResponsesPattern` only breaks a tie or
  fills in missing metadata; it is not a list of allowed models. It holds `gpt-5.4` because
  Copilot's `/chat/completions` answers its requests that carry tools with HTTP 400.
- **An unusable model fails at admission** (`requireCopilotEndpoint`), before SSE opens, so the
  client gets an HTTP 400.
- **One retry moves a request from Chat to `/responses`**, only for the codes in
  `responsesRetryCodes` in `src/copilot/chat.ts`. Copilot can list Chat for a model and refuse it
  there. The retry starts from the unadapted payload.
- **A native error or refusal is never retried on another API.** That would bypass it.

### Effort and output budget

- **An effort is clamped, not rejected.** `clampReasoningEffort` sends the highest advertised level
  at or below the request, or else the lowest one. Copilot answers HTTP 400 to any other level.
- **An explicit effort for a model without effort support is HTTP 400**, in
  `resolveModelReasoningEffort`. The configured default is left out silently, since nobody asked.
- **`boundModelOutputTokens` caps a budget and never raises it.** The one exception is
  `buildResponsesRequestPayload`: `/responses` answers HTTP 400 below 16, and the Claude app checks
  models with `max_tokens: 1`. A prompt is never cut to fit.
- **A budget over `max_non_streaming_output_tokens` goes upstream as SSE** and is collected for a
  JSON client. Shortening it would lose output.

### Deep probes

`probeModels` in `src/lib/model-probe.ts` sends real requests through an in-process relay.

- **Only the exact model passes**, plus the provider differences in `reportsSelectedModel`. Each was
  seen in a live reply. A general rule would pass an alias that another model answers.

## Claude requests

### Claude Code's billing line

- **`removeBillingLine` in `src/claude/billing-line.ts` runs before any route or count reads the
  system prompt.** A Claude model on Copilot's chat route acts as if a system message that starts
  with this line were absent, and Claude Code's instructions are lost with it.
- **It removes only a line that starts a system block.** A later mention is ordinary text.

### Who started a request: `x-initiator`

`getClaudeRequestInitiator` in `src/claude/initiator.ts` answers `user` or `agent` once per request.

- **It reads the body before the billing line is removed**, because that line marks subagents and
  cron jobs, and before the relay adds turns of its own.
- **The last block that says who started the turn decides.** A tool result is `agent`; an image, a
  document or any unknown text is `user`. Reminders and hook context do not decide.
- **The relay's own requests are `agent`**: searches, their final pass, preflight and probes. A
  retry keeps the value of the attempt it replaces.
- **The known texts are those of Claude Code 2.1.288.** If a later version rewords one, it reads as
  the person's. With `CLAUDE_CODE_ATTRIBUTION_HEADER=0`, a subagent's first request reads as `user`.

### Translated history

`src/claude/translate.ts` serves `/chat/completions` and `/responses`.

- **System text in the middle of a conversation keeps its place.** It never becomes assistant speech
  and never joins the leading system prompt.
- **`validateClaudeMessages` rejects what these routes cannot express**, before SSE opens. Dropping
  a control would be silent.
- **An effort switch waits for the next user turn** (`getClaudeTurnEffort` in
  `src/claude/utils.ts`). It adds nothing between a tool call and its result and leaves the earlier
  prefix alone.
- **`gemini-4-neon` gets parallel results in call order** (`orderNeonToolResults` in
  `src/copilot/chat-payload.ts`). It expects that order even though each result has its call's ID.
- **Blank tool input is `{}`** (`parseUpstreamToolInput`). Copilot sends an empty string for a tool
  without parameters. Other bad input is an error that names the tool, never the text, which can
  hold user data.

### Mid-conversation tool changes

- **A malformed change is a 400 that names its block type.** Claude Code looks for that wording to
  retry without the change; with another message, the session repeats the error.
- **The native route forwards changes; the others fold them into `tools[]`**
  (`foldClaudeToolChanges` in `src/claude/tool-changes.ts`) before anything reads the tool list.
- **A removed tool stays offered on the translated routes.** `tools[]` is at the front of the cached
  prompt, so removing one drops the cache. Claude Code answers a call to it.

### Structured output

- **A translated route sends the JSON schema twice**: in a field and as a closing user turn
  (`withOutputSchemaInstruction`). On 2026-12-07 Copilot honored the field for GPT and Grok but
  ignored it for `gemini-4-neon` and for Claude on Chat. The turn comes last, so the prefix stays.
- **`strict` is set only when the schema already meets strict mode** (`isStrictCompatibleSchema`).
  Making an optional property required would change the reply the client asked for.

### Tool schemas

`src/copilot/tool-schema.ts` changes only the copy sent upstream; the client checks the original. A
schema that needs no change is sent as the same object, so a long list is not rebuilt each time.

- **`/responses`: unsupported `pattern` values are left out** (`normalizeResponsesToolSchema`).
  Copilot rejects `\p{…}` and lookaround, and Claude Code's `Artifact` tool has both, called or not.
- **`/responses`: every function tool says `strict: false`.** Without it, upstream can make optional
  properties required.
- **`gemini-4-neon` and `gemini-4-carbon`: three shapes are rewritten**
  (`normalizeGeminiChatTools`): an `enum` on an array, an object with `anyOf`, and `items` without a
  `type`. Copilot can reject the last one, and it does not resolve a `$ref` to find the type. The
  model must still be able to send the values the original allows.
- **The rewrite enters only positive keywords**, such as `properties`, `items` and `allOf`. Under
  `not`, `oneOf` or `if`, a narrower schema can mean a wider one.
- **A `$ref` keeps pointing at the same place.** Nodes on a pointer's path are typed in place, and a
  declaration with a reference the walk cannot follow is sent unchanged.

### Images in tool results

- **`/responses` puts the image inside the tool output** (`translateToolOutput` in
  `src/copilot/responses.ts`), without `detail` or empty text parts. An output without an image
  stays a plain string, so old histories keep their cached prefix.
- **Chat, not Claude: the image moves to the next user message** (`moveToolImagesToUserMessages`).
  gpt-5-mini and gemini-3.8-flash accept an image in a tool message but do not see it.
- **Chat, Claude: the shape stays.** claude-opus-5.5 reads it there, and the cache marks rely on it.

## Native Claude Messages

`src/copilot/native.ts` sends `/v1/messages`.

- **Blocks, signatures, cache marks and system roles go upstream as sent**, so signed history stays
  exact. The relay changes only the model, output budget, effort and WebSearch.
- **Of the client's headers, only `anthropic-version` and `anthropic-beta` go upstream.** Its
  credentials never do.
- **A stream is complete only with a stop reason and `message_stop`** (`nativeEvents`). An early end
  must not look like success.
- **Tool blocks are held until the stop reason is known**, and dropped unless it is `tool_use`. A
  call cut off by `max_tokens` must not run.

## Codex route

`src/routes/responses.ts` serves `POST /v1/responses`. [Codex](EN-Codex.md) lists what the relay
changes.

- **GPT requests are forwarded, not rebuilt.** `prepareCodexPayload` in `src/codex/request.ts`
  changes only what Copilot answers with HTTP 400. Building the body from chat messages would lose
  `apply_patch`'s grammar, encrypted reasoning and `include`.
- **A prompt that is too long becomes `response.failed` with `context_length_exceeded`** on a stream
  (`contextOverflowStream`). Codex compacts only on that event.
- **The handler settles after the last byte** (`settleWhenDone`). The trace cancels every upstream
  body still open when a handler settles.
- **Each output item keeps one ID** (`StableItemIds` in `src/codex/item-ids.ts`). Copilot gives
  every event a new one, and the Codex app would show the reply twice. Other frames pass unchanged.

For a Claude model, `src/codex/messages.ts` translates both ways:

- **Claude's signed thinking travels in a reasoning item's `encrypted_content`** (`encodeThinking`).
  Codex clears that field on every other item, so a turn's searches travel there too
  (`encodeSearches`). `prepareCodexPayload` removes both from a GPT request.
  `pushSearches` puts each search back in its place, so the next request keeps the cached prefix.
- **A later developer message becomes user text in its place**, so the prefix stays the same.
- **Tool calls are held until Claude stops with `tool_use`.** Codex runs a call as soon as its item
  is done.
- **Tool arguments are sent on as Copilot streamed them** (`streamedInputs`). Parsing would round a
  large integer. Arguments that are not JSON reach Codex too, so the model can correct them.
- **A quiet stream sends a `ping` every 30 seconds** (`streamNativeMessages`). Codex ends a stream
  that is silent for 300 seconds.
- **Usage is that of the last pass, cached input included.** Codex compacts by this number.

## Streaming

- **The SSE response opens before the inference call**, in `src/routes/claude.ts`. A slow upstream
  must not hold back the headers. Every check that answers HTTP 400 therefore comes before it.
- **`translateChunkToClaudeEvents` in `src/claude/stream.ts` keeps one block open at a time**, as
  Claude's protocol needs. Tool calls are sent at the end, when their input is whole and valid.
- **`normalizeChatCompletionStream` in `src/copilot/stream.ts` holds the stop reason until the
  stream ends.** Late usage is kept and cannot replace the reason.
- **A stream without a stop reason is an error**, never a finished reply.
- **Events that arrive together leave together** (`streamText` in `src/lib/event-stream.ts`). Text
  written in one turn of the event loop is one chunk; nothing waits for a later turn, so the first
  event is not held back.
- **A slow client slows the read from Copilot.** `streamText` and `writeResponse` in
  `src/lib/http-server.ts` stop asking for more until the client has caught up.
- **A client that leaves ends the Copilot call.** `createHttpServer` keeps the web `Request` until
  the connection closes. Once that object is collected as garbage, its abort signal goes silent.
- **The relay lets go of the conversation once it was sent**, since the reply can stream for minutes:
  `deliverReply` in `src/routes/claude.ts` and `answerNativeRequest` in `src/copilot/native.ts`. Only
  a turn that offers WebSearch keeps it, because the pass after a search sends it again. The HTTP
  client drops the body text as soon as it is handed to the socket.
- **Text the relay builds for an upstream body goes through `flatText`** in `src/lib/flat-text.ts`. One
  joined or sliced string, or one object with a deleted key, makes V8 write the whole body about
  twice as slowly. The bytes are the same.

## WebSearch

The relay runs searches itself, in `src/claude/web-search.ts`, through Copilot's `/responses`.

- **A turn that offers WebSearch still streams.** Claude Code offers it on every turn, so buffering
  would slow nearly all traffic.
- **Text never proves that no search is coming.** Copilot often writes a sentence first.
  `resolveWebSearchStreamDecision` in `src/claude/web-search-stream.ts` settles only on a search
  call or a finish reason, not on another tool's call. A missed search would reach the client as a
  call it cannot answer.
- **The tool a call names decides whether it is a search** (`createWebSearchResolver`). A client
  tool named `web_search` belongs to the client. A search name no tool declares runs with the first
  declared search tool.
- **A call without a query is not run.** Claude Code gets it back as a normal tool call, so the
  model can correct it. Codex cannot answer it, so there it becomes a failed search.
- **A turn runs at most `maxSearchesPerTurn` (5), or the tool's lower `max_uses`.** Each search is a
  premium request.
- **A search that cannot reach Copilot is a failed search**, and the model still answers. A client
  cancel, or the end of the request's own deadline, ends the whole request.
- **The final pass drops the search tool and keeps the others.** A second search call would leak to
  the client. The history before it stays the same bytes, for the cache.
- **A chat-only model never stands in for search** (`getWebSearchBackendModel`). The search fails,
  and no unselected model is used.
- **The text the model gets marks search results as untrusted data.**

### Native WebSearch history

- **The client sees `server_tool_use`; Claude sees its own call and result.** The `srvtoolu_relay_`
  ID holds the original ID and name, and `normalizeNativeHistory` rebuilds the real turns from it.
  It is not a provider signature.
- **Results are found by ID, not by position.** A client may save a turn without some blocks.
- **History the relay cannot read is HTTP 400**, not flattened. A search conversation started on the
  chat route cannot continue on native.
- **`validateNativeMessages` refuses a forced search.** The follow-up pass resends `tool_choice` and
  could demand a second one. A repeated search fails instead of looping; Codex gets the call.

## Prompt caching

[Prompt caching](EN-Prompt-Caching.md) says what each route sends and how to measure the hit rate.

- **The start of a request must not change on the next one.** `tests/unit/chat-route-cache.test.ts`
  replays Claude Code's request shape and fails when a prefix changes.
- **`prompt_cache_key` is a SHA-256 hash of the full conversation ID**, else of the system prompt
  (`deriveResponsesCacheKey` in `src/copilot/responses.ts`). It must not depend on the model or the
  effort, and two IDs that differ late must not share a key.
- **The key hides the ID, but the request does not.** The same ID also goes upstream in the `user`
  field, cut to 64 characters and not hashed (`sanitizeUserIdentifier`).
- **On Chat, each `cache_control` mark becomes `copilot_cache_control`** on the message that holds
  its block (`markMessageBreakpoints`). A mark on a turn that translates to nothing moves to the
  message before it. Except on the Claude path below, only the last four marks stay. None go to
  `/responses`.
- **`input_tokens` includes cached input on Chat and `/responses`, but not on native.** Add the
  parts before you compare routes, as `src/lib/cache-report.ts` does.

### Assistant thinking in replayed history

- **`claude-opus-5.5` on Chat drops earlier thinking** (`omitsReplayedThinking`). Chat has no
  thinking blocks, so it would read as the assistant's own words. This costs cache hits: 88% against
  99% in one eight-turn trial.
- **Other translated models fold it into the text**, which keeps the prefix. Native keeps blocks.

### Chat route: system turns and cache breakpoints

- **For a Claude model that stays on Chat, a later system message becomes a user turn** with
  `<system-reminder>`, in its place (`toSystemReminder`). Claude Code adds one to every request, and
  each new system turn limits cache reads to the tools and the first system prompt. On 2026-10-03
  the fifth request read 92.78% from cache with system turns and 98.27% with user turns.
- **The price is authority.** A later operator instruction arrives as a user turn.
  `claudeUpstreamApi: messages` keeps the system role.
- **A request that can fall back to `/responses` keeps the system role** (`translationOptions` in
  `src/routes/claude.ts`). A changed role would survive the retry.
- **When Claude Code changes its request shape, record a new one and update the test.** Use an
  isolated relay on its own port and home. Keep only roles, block types and marks, never text.

### Why native is the default

`claudeUpstreamApi: auto` prefers `/v1/messages` because it keeps signed history. In a matched
Claude Code run on 2026-12-07 it read 94.78% from cache against 94.11% on Chat, with 21 calls
against 29 and the same files. A trial on 2026-09-30 gave 99.80% against 99.84% on warm turns; its
repeat stopped when the first native request was refused. Neither compares cost, because Chat
reports no cache writes, and neither explains why Chat sometimes refuses.

## Token counting

`count_tokens` in `src/routes/claude.ts` is local and only advice.

- **It never contacts Copilot, and it counts what the route would send**: folded tools, reminders
  and the schema turn included.
- **A tokenizer the catalog names replaces the padding for Claude models.** The extra 15% would make
  Claude Code compact too early.
- **Nothing is loaded before the first count.** `src/lib/bpe.ts` then reads the encoding's table and
  keeps it as one buffer with a hash index, about 5 MB. The same table as JavaScript strings takes
  over 50 MB.
- **The tables are generated, not checked in.** `npm ci` runs `scripts/token-tables.mjs`, which writes
  `tokens/` from the `gpt-tokenizer` dev dependency. The package ships `tokens/` with that library's
  license.

## Upstream connections, retries and deadlines

### Sending again

`fetchCopilot` in `src/copilot/client.ts` holds the retry rules.

- **A request Copilot may have received is sent at most twice** (`maxDeliverableSends`). Copilot
  bills what it receives.
- **One that cannot have arrived whole is sent up to five times** (`maxSends`).
  `connectionFailureDelivery` in `src/lib/connection-failure.ts` decides from the socket error code:
  no connection was opened, or the server could not decrypt part of the upload. Redaction can change
  a message, so the text is not used.
- **A failed connection waits 2 seconds, doubling up to 8.** Resets come in bursts: a send within a
  second of one failed about a third of the time. A 5xx or a local failure is retried at once.
- **A 4xx is not retried here**, because it can carry a code the caller needs. **A started stream is
  never sent again**, because the client already has part of it.

### Connections and proxy

`HttpClient` in `src/lib/http-client.ts` sends every request, on `node:http` and `node:https`. It
answers with a `fetch` Response and fails as `fetch` does, but adds a longer keep-alive and proxies,
and takes less memory and time. `src/lib/upstream-dispatcher.ts` owns the one client for Copilot and
GitHub.

- **Idle connections stay open for 50 seconds.** With the usual few seconds, a request after a short
  pause pays for a new TLS handshake. Copilot reused one after 60 seconds and had closed one after
  120. The cost: a NAT that silently drops an idle connection can break a request, which is then
  retried.
- **Requests are sent from an empty async context** (`outsideRequests`). A socket keeps the context it
  was last used in, and a request's context holds its bodies, so each idle connection would otherwise
  keep one finished request in memory.
- **The body reads at most 64 KiB ahead of the client.** A slow client then slows Copilot down, and a
  short error that nobody reads still frees its connection.
- **Time limits:** 10 seconds to open a connection, TLS included, and 300 seconds without data from
  the server. A slow client does not count as silence.
- **A proxy always gets a `CONNECT` tunnel**, also for an `http` upstream, so it never buffers a
  stream.
- **`configureUpstreamDispatcher` runs once, before the first call.**
- **An empty `upstreamProxy` stays the default.** The key is written into every config, so `env`
  would reroute installs that set `HTTPS_PROXY` for other tools. A failed request logs one hint.
- **`sanitizeTransportError` cleans an error before anyone can log it.** Node keeps the raw bytes
  of a reply it cannot parse, and a proxy can echo `Proxy-Authorization`.
- **The update check in `status` stands apart** (`findNewerVersion` in `src/lib/update-check.ts`).
  It saves the time before it asks npm, so a failed check also waits a day. Node cannot cancel a
  connection attempt, so `status` ends its own process when the check was cut off.

### Tokens

`setupProxyAuth` in `src/lib/auth.ts` holds the Copilot token.

- **A 401, or a 403 whose whole body is `forbidden`, refreshes the token and sends once more.** An
  unexpired token can still be rejected. Other 403 replies are policy, and pass unchanged.
- **All callers share one refresh.** The rejected token and its generation tell a late rejection
  from a new one, even when the new token has the same text.
- **A caller that gives up does not cancel the refresh for the others.** The refresh has its own
  time limit, also when `upstreamTimeoutSeconds` is `0`.
- **Refresh timers use `unref()` and run outside any request.** They must not keep a command or a
  finished request alive.

### Deadlines

- **One operation owns one deadline** (`src/lib/deadline.ts`): upload, discovery, searches and
  inference share it. A caller's own deadline, such as a probe's, is never reset.
- **It starts after a full capture's folder is ready** (`RequestTrace.create`). A slow disk must not
  use the upstream time.
- **It is released when the client response settles.** A timer would keep the finished request in
  memory.

## Errors

- **A prompt over the limit becomes Anthropic's own error** (`toPromptTooLongError` in
  `src/copilot/client.ts`), for every wording Copilot uses and for its 413. Claude Code compacts
  only when it reads `prompt is too long`.
- **On a stream, only known safe messages reach the client**: that one, bad tool input, and
  `CopilotUnreachableError`. Anything else is generic and carries the request ID.
- **A cancelled request is 499 and a passed deadline is 504.** Neither is retried.

## Captures and offline replay

`RequestTrace` in `src/lib/request-trace.ts` records a request.
[Logs and troubleshooting](EN-Logging-Troubleshooting.md) has the folders, limits and verdicts.

- **Recording never changes a request.** It keeps the chunks the consumer reads, by reference, and
  reads no more. A slow disk or a full queue marks the capture incomplete.
- **A failure capture stays in memory until the request needs it.** It goes to disk when
  `keepFailureCapture` says so, when it holds too much (`maxHeldResponseBytes`, `maxHeldBytes`), or
  at shutdown (`flushCaptures`). A crash loses what is held. A full capture is written as it arrives.
- **The pending manifest is synced before the first body is written**, with its folder where the
  system allows. Cleanup skips a capture whose manifest it cannot read, so after a power loss the
  bodies would stay for good. The bodies of a kept capture are synced before the final manifest, which
  must not call missing bodies complete.
- **Incomplete is never called complete.** The pending manifest stays until the last step, also
  while a clean capture is deleted.
- **`keepFailureCapture` keeps a capture when in doubt.** A failure seen once counts, whatever comes
  later. The exception is a lost connection that a later call on the same path answered.
- **Failure is read from protocol fields, never from words in the text.** Reaching a token limit is
  not a failure.
- **Bodies are raw and can hold secrets.** Headers go through an allowlist, and a known credential
  in the metadata is redacted.
- **Every write checks folder, file and link count.** Cleanup deletes only known files, never a
  whole folder, and a pending capture only when `ESRCH` proves that its owner has exited.
- **Cleanup waits for the configured retention.** A default must not delete another setting's files.
- **A capture holds what replay needs**: the policy, the catalog and its age, and `delivery` for
  each failed connection. A request without a capture never copies the catalog.

`replayCapture` in `src/replay.ts` runs the current handler against a capture:

- **No network, socket, login or write.** A call the capture does not hold is a difference, and the
  base URL cannot resolve.
- **Only IDs and times the relay makes itself are ignored** (`normalizeWebSearchIds`,
  `withoutClock`). A provider's ID must match.
- **A difference prints a path and a reason, never a value.**

## Logging

`src/lib/log.ts` writes the log.

- **One entry is one line.** `formatLogValue` needs both `compact: true` and
  `breakLength: Infinity`. `compact: 3` gave 10 lines for a real four-level error, `compact: 1` gave
  22, `true` gave 1. Every search of the log relies on this.
- **Redaction comes before escaping and cutting.** Half a secret no longer matches. The console and
  the file get the same text.
- **A registered secret stays registered** for the life of the process. A late reply can still
  repeat an old token.
- **The file is chosen when the entry is logged**, by local date. Rotation needs no timer, and an
  entry made before midnight stays in its day.
- **Retention reads the date in the file name.** Backups and editors change mtime. A file without a
  dated name is not the relay's and stays.
- **One queue writes in call order**, in pieces of at most 256 KiB that end on an entry. Node splits
  a larger write, and another process could land in between.
- **The open file is reused only while its path proves the same private file and folders**
  (`isStillActive`). A Windows path cannot prove it, so there each batch opens the file again.
- **The file is closed after one idle second.** Windows cannot move a folder with an open file.
- **A failed write never fails a request, and a log line never keeps one in memory.** The writer and
  the console run outside the request's async context (`outsideRequests`).
- **The console line is made in `src/lib/console-log.ts`**: a plain prefix in CI, otherwise an icon,
  with color and the time in a terminal. Errors go to stderr. A repeated entry is counted instead of
  printed again.
- **citty is a dev dependency that the build includes**, with `src/lib/citty-colors.ts` in place of
  consola, which it imports. An install loads neither package.
- **`status` counts requests from log text** (`src/lib/recent-requests.ts`). A changed wording
  breaks the count; `tests/integration/recent-requests.test.ts` checks it against real entries.

## Usage totals

- `RequestTrace.logCompletion` prices a call, logs it and passes what `parseCompletionLine` reads back to `recordUsage`, so logs and `usage.json` count the same calls.
- Only a relay started by `startRelay` records. No request waits for a write: one timer adds waiting counts every 5 seconds, and shutdown does so once more.
- Counts leave memory only after a successful write, so a restart or a second relay repeats and drops nothing. A damaged file is left alone.
- `session=` is 8 hex digits of a SHA-256, never sent upstream. `usage.json` holds no session, so `--by session` reads the logs.
- The budget warning compares a day's cost before and after a write, so a restart does not repeat it.

## Terminal views

Every command's view is built with `src/lib/terminal.ts`. JSON never passes through it.

- **`printableCell` runs before text is measured, cut or padded.** It removes hidden characters
  first, then secrets. A secret cut in two, or with a hidden character inside, would get through.
- **An ID or an exact number is never cut.** When a table would pass 80 columns, detail moves below
  the row or an optional column goes.
- **A state always has a mark.** Color alone is not enough.

## Testing

[Development](EN-Development.md) has the commands and the CI matrix.

- **Every test process preloads `scripts/test-bootstrap.mjs`**, a focused run too. It gives the
  process its own home and client folders. Without it, a test writes to the developer's real files.
  It also sets the umask to 022, because the relay refuses folders that a group can write to, and
  some systems use 002.
- **A test that picks its own home sets it before it imports `src/`.** `src/lib/paths.ts` reads the
  home once. Set both `HOME` and `USERPROFILE`; Windows reads the second.
- **No test contacts Copilot or GitHub.** Copilot is a local server. GitHub calls do not use the
  global `fetch`, so use `startFakeGitHub`, `redirectGitHubTo` and `refuseExternalConnections` from
  `tests/fixtures/network.ts`.
- **Start such a server before the first `test()`.** `node:test` can run the `after()` hooks during
  a later top-level `await`, and the server would then keep the process alive.
- **A test file prints nothing to stdout.** The runner reads its results there, and other text can
  lose them. The bootstrap sends logs to stderr.
- **Find a logged entry with `readLogs()`** from `tests/fixtures/logs.ts`. One logged just before
  midnight is in the earlier file. A test of the writer itself pins `Date`, and only `Date`.

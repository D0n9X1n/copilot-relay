# Prompt caching

Every Claude Code request resends the whole conversation: the system prompt, the
tool definitions and every earlier turn. Most of it repeats the previous request.
When Copilot serves that repeated prefix from its prompt cache, those input tokens
are read from cache instead of being processed again. In long sessions that is the
main lever for input-token cost and latency.

This page explains who caches, what Claude Code marks for caching, what the relay
sends on each upstream route, what keeps a conversation's prefix stable, and how to
measure the hit rate. The precise mechanics and the measurements are under "Prompt
caching" in [Internals](EN-Internals.md).

## Who caches

Copilot does. The relay keeps no prompt cache of its own, and it cannot make
Copilot cache a request or keep an entry. It decides only what it forwards: on some
routes it passes on Claude Code's cache marks, on `/responses` it sends a cache key,
and on the rest it sends no cache hint. It learns how much input was read from cache
only from the usage Copilot reports for each call. None of this guarantees a cache
hit.

## What Claude Code marks

Claude Code marks the end of each prefix it wants cached with `cache_control` on a
content block. In the request shape recorded from Claude Code 2.1.288, in
`tests/unit/chat-route-cache.test.ts`, three blocks carry it: two in the system
prompt, and the token reminder Claude Code sends as the last message of every
request, a mid-conversation `role: "system"` message. Earlier reminders are replayed
as plain strings without a mark, and the tool definitions carry none. Other Claude
Code versions may mark other blocks.

## What the relay sends on each route

Which route a request takes depends on the model, its catalog entry and
`claudeUpstreamApi`; see `claudeUpstreamApi` in [Configuration](EN-Configuration.md).

| Route | Cache hint the relay sends | Mid-conversation system message |
| --- | --- | --- |
| `/v1/messages` | Claude Code's `cache_control`, forwarded as sent | Kept as `role: "system"` |
| `/chat/completions`, Claude model whose request cannot fall back to `/responses` | `copilot_cache_control` on each message that holds a marked block | Sent as a `role: "user"` turn holding `<system-reminder>`, in its original position |
| `/chat/completions`, a request that can fall back, or a model that is not Claude | `copilot_cache_control` on up to the last four distinct client-marked messages | Kept as `role: "system"` |
| `/responses` | `prompt_cache_key`, when there is a source for it | Kept as `role: "system"` |

On every route, the relay first removes Claude Code's billing attribution line from
the top-level system prompt. A block that held only that line is dropped; the other
blocks keep their `cache_control`. See "Claude Code's billing line" in
[Internals](EN-Internals.md).

### `/chat/completions`

For any model sent to Copilot Chat, the relay maps client breakpoints to
`copilot_cache_control: { "type": "ephemeral" }` on the translated messages. Blocks
joined into one message share its mark. Except on the established Claude-only Chat
path, at most the last four distinct marked messages are sent. The relay does not
add marks to unmarked prompts or tool definitions. A hint does not guarantee a hit.

Only on Claude Chat without a Responses fallback, a mid-conversation system message is sent as a `role: "user"`
turn holding `<system-reminder>…</system-reminder>`, in its original position.
Measured with claude-opus-5.5, a new `role: "system"` message on every request
capped cache reads at the tools plus the original system prompt, and a user turn did
not; see "Chat route: system turns and cache breakpoints" in
[Internals](EN-Internals.md). The cost is authority: a later operator instruction
arrives with user-turn authority. The measurements cover caching, not how the model
weighs that instruction. `claudeUpstreamApi: messages` keeps the system role.

A Claude request can fall back only in `auto` mode, for a model with no endpoint
metadata in the catalog, or whose catalog entry lists `/chat/completions` and
`/responses` but not `/v1/messages`. When Copilot answers `/chat/completions` with
`unsupported_api_for_model`, the retry keeps `role: "system"` but serializes the
history in Responses format, without the Chat-only marks. The same rule applies
when a non-Claude Chat request retries on Responses. With
`claudeUpstreamApi: chat-completions`, a Claude model never falls back.

### `/responses`

The relay sends no cache marks to `/responses`. It sends `prompt_cache_key`, a
cache-routing hint derived with SHA-256:

- `cr-` plus 32 hex characters, from the **full** `metadata.user_id`. The 64-character
  limit on the separate `user` field does not truncate the hash input;
- `cr-sys-` plus 32 hex characters, from the system prompt text, when there is no
  `user` identifier;
- no key when there is neither.

The key does not guarantee a cache hit. Earlier Copilot tests with the GPT-5.5/5.6
family found cache reads dropping to 0 without it, while GPT-6 Astra also cached
requests without it.

Hashing the key does not hide the identifier: the relay also sends the identifier
itself, truncated to 64 characters, in the request's `user` field, on `/responses`
and on `/chat/completions`. Treat `metadata.user_id` as a value Copilot sees.

## How cached input is reported

Claude Code receives usage in the Messages API form: `input_tokens` for uncached
input, plus `cache_read_input_tokens` and `cache_creation_input_tokens`. Copilot
reports usage differently per route, and the relay maps it:

| Route | Copilot reports | Claude Code receives |
| --- | --- | --- |
| `/v1/messages` | Messages API usage | The same fields |
| `/chat/completions` | `prompt_tokens`, which includes cached input, and `prompt_tokens_details.cached_tokens` | `input_tokens` = `prompt_tokens` minus `cached_tokens`; `cache_read_input_tokens` = `cached_tokens` |
| `/responses` | `input_tokens`, which includes cached input, and `input_tokens_details.cached_tokens` | `input_tokens` = `input_tokens` minus `cached_tokens`; `cache_read_input_tokens` = `cached_tokens` |

Only `/v1/messages` reports cache writes. When Copilot reports no cached count, the
relay leaves `cache_read_input_tokens` out rather than sending `0`. The exception is
a `/v1/messages` request whose WebSearch the relay runs itself: it adds up the usage
of that request's passes and always sends both cache fields, counting a missing
value as `0`. The relay's own
log keeps each route's counts as Copilot reported them, so its `input_tokens`
includes cached input on `/chat/completions` and `/responses` but not on
`/v1/messages`; `copilot-relay cache` accounts for that, as "What is counted" below
explains.

## What keeps the prefix stable

A cache hit needs the start of a request to match, byte for byte, what an earlier
request sent. These keep it stable on the relay's side:

- `claude-opus-5.5` on `/chat/completions` omits replayed thinking rather than
  treating it as assistant speech. This can reduce cache hits. For other routes
  and the measured trade-off, see "Assistant thinking in replayed history" in
  [Internals](EN-Internals.md).
- On `/chat/completions`, for a Claude model that cannot fall back, a reminder stays
  a user turn in its original position rather than becoming a new system message on
  every request.
- `tests/unit/chat-route-cache.test.ts` replays Claude Code's request shape. It fails
  if a translated request carries a system turn after the prompt starts, or if, with
  cache marks removed, a request's messages stop being a prefix of the next
  request's messages.
- On `/responses`, the key stays the same while the `user` identifier, or the system
  prompt when there is no identifier, stays the same.

Anything that changes an earlier part of the request starts a new prefix from that
point: a different system prompt, a changed tool list, or edited or compacted
history. Copilot decides what to cache and when an entry expires, so a stable prefix
makes a hit possible, not certain.

## Measured cache rates by model (2026-12-07 UTC)

**26 of 37 chat models reused more than 90% of their input tokens across the two follow-ups. None exceeded 90% when the initial request was included.** These are observations from one controlled run, not expected rates for everyday traffic.

An isolated relay running commit `d779387`, which routes Claude models through native Messages by default (`claudeUpstreamApi: auto`), tested all 37 chat models in the 45-entry Copilot catalog. Each model received a fresh session and a synthetic system prefix of about 5,300–9,700 tokens as the upstream counted it, marked with `cache_control`, followed by two short appended turns that kept the prefix. Requests entered through `/v1/messages`; the table names the upstream route that returned usage. All 111 calls returned HTTP 200 and reported input and cache-read counts.

Each percentage is **total cached input tokens divided by total input tokens** for the indicated calls, rounded to two decimal places. On `/v1/messages` the input total adds the uncached, cache-write and cache-read counts. The warm column includes both follow-ups, even when one read zero tokens. A zero in this table is a measured zero, not a missing counter.

| Copilot model ID | Upstream route | Warm: both follow-ups | All 3 calls |
| --- | --- | ---: | ---: |
| `claude-haiku-4.5` | `/v1/messages` | 99.47% | 66.39% |
| `claude-haiku-5.5` | `/v1/messages` | 99.64% | 66.48% |
| `claude-opus-5.5` | `/v1/messages` | 99.64% | 66.48% |
| `claude-sonnet-5` | `/v1/messages` | 99.66% | 66.49% |
| `claude-sonnet-5.5` | `/v1/messages` | 99.62% | 66.47% |
| `gemini-4-neon` | `/chat/completions` | 67.80% | 45.26% |
| `gpt-3.5-turbo` | `/chat/completions` | 97.76% | 65.27% |
| `gpt-3.5-turbo-0613` | `/chat/completions` | 97.74% | 65.25% |
| `gpt-4` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4-0125-preview` | `/chat/completions` | 95.35% | 63.66% |
| `gpt-4-0613` | `/chat/completions` | 95.38% | 63.67% |
| `gpt-4-o-preview` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4.1` | `/chat/completions` | 95.38% | 63.67% |
| `gpt-4.1-2025-04-14` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o-2024-05-13` | `/chat/completions` | 0.00% | 0.00% |
| `gpt-4o-2024-08-06` | `/chat/completions` | 96.33% | 64.36% |
| `gpt-4o-2024-11-20` | `/chat/completions` | 47.68% | 31.83% |
| `gpt-4o-mini` | `/chat/completions` | 97.74% | 65.25% |
| `gpt-4o-mini-2024-07-18` | `/chat/completions` | 48.87% | 32.63% |
| `gpt-5.3-codex` | `/responses` | 97.73% | 65.25% |
| `gpt-5.4-nano` | `/responses` | 90.58% | 60.48% |
| `gpt-5.6-luna` | `/responses` | 99.63% | 66.52% |
| `gpt-5.6-sol` | `/responses` | 99.63% | 66.52% |
| `gpt-5.6-sol-fast` | `/responses` | 99.63% | 66.52% |
| `gpt-6-astra` | `/responses` | 99.63% | 66.52% |
| `gpt-6-luna` | `/responses` | 99.63% | 66.52% |
| `gpt-6-sol` | `/responses` | 99.61% | 66.52% |
| `gpt-6.1-sol` | `/responses` | 99.63% | 66.52% |
| `gpt-6.1-terra` | `/responses` | 99.61% | 66.52% |
| `gpt-6.2-astra` | `/responses` | 99.63% | 66.52% |
| `gpt-6.2-sol` | `/responses` | 99.63% | 66.52% |
| `grok-4.6` | `/responses` | 98.85% | 65.97% |
| `grok-4.7` | `/responses` | 49.42% | 39.83% |
| `mai-code-1.1-flash` | `/responses` | 97.73% | 65.25% |
| `mai-code-2` | `/responses` | 45.29% | 30.24% |
| `mai-code-2-flash` | `/responses` | 45.29% | 30.24% |

### What limits each model

These patterns come from the table above, a two-session comparison with Copilot CLI on 2026-12-06, and the live relay's logs from 2026-12-04 to 2026-12-06.

- **Copilot's own client does not cache better.** With the same task, Copilot CLI and the relay usually left about the same number of tokens uncached on each call after the first: `gemini-4-neon` 2,138–2,363 direct against 2,133–2,260 through the relay, and mostly 65–265 for Opus, GPT and Grok on both. One warm GPT call through the relay left 2,292 uncached. Most of the gap in hit rate came from prompt size: Copilot CLI sent about 18,000 tokens, Claude Code about 11,000.
- **Gemini leaves a tail uncached.** On warm calls `gemini-4-neon` left about 2,100 tokens at the end uncached, on both clients tested, and reused nothing across sessions. Its warm rate rises as the prompt grows.
- **Some models cache intermittently.** `grok-4.7`, `mai-code-2`, `mai-code-2-flash` and several older GPT chat models read part or all of the prefix on one call and nothing on the next. A single run can land on either side.
- **Idle gaps expire the cache.** On live traffic (calls above 5,000 tokens), Opus read 96% within a minute of its previous call, 90% at 1–5 minutes and 11% at 5–60 minutes; GPT 96%, 91% and 73%; Grok 62%, 22% and 5%. A model used in bursts, such as a small fast model, looks worse for this reason.
- **The first call of a session is usually cold.** 36 of 37 first calls read nothing from cache; `grok-4.7` read 1,408 tokens. A session that is short or started often reports a lower rate than the warm column.

## Measure the hit rate

`copilot-relay cache` reports how much of each model's input the prompt cache
served, per upstream route. It reads retained logs and, for the summary, the local configuration.
It does not contact the relay or Copilot, refresh credentials, or write files. Its options and exit codes are under
`cache` in [Commands](EN-Commands.md). To find the hour a hit rate changed, or one
cache-read size repeated across many requests, see "Finding a regression" in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

```sh
copilot-relay cache                      # last 24 hours, one row per model and route
copilot-relay cache --hourly             # hourly trend over the last 24 hours
copilot-relay cache --daily              # daily trend across the retained logs
copilot-relay cache --timeline           # hourly totals and per-model rates over the last 24 hours
copilot-relay cache --timeline --daily   # daily totals and per-model rates across retained logs
copilot-relay cache --since 6h           # a duration, or an ISO date or time
copilot-relay cache --model opus         # names containing "opus", ignoring case
copilot-relay cache --goal 97.5          # rates below 97.5% marked ✗ (default 95)
copilot-relay cache --json               # an array of rows, for scripts
```

The summary starts with the selected `models` in configuration order, then lists other IDs
observed in the window, including models no longer selected. `--model` filters both groups.
Without a config file it uses the factory selection without creating a file. It can read a valid two-model configuration without upgrading it. If the file is invalid, a warning goes to stderr and only observed rows are shown.
Hourly and daily trends contain actual observations only, never empty time buckets.

Example with illustrative counters, not a benchmark:

```text
Prompt-cache hit rate · last 24 h · goal 95%

  MODEL               ROUTE              KNOWN/ALL  TOKENS  HIT RATE    WARM
  gpt-unused          –                        0/0       –         –       –
  claude-opus-5.5     /chat/completions        1/2   31.4K  ✓ 98.38%       –
  claude-opus-5-5     /v1/messages             1/1   31.7K  ✓ 98.36%       –
  gpt-5.5-2026-04-23  /responses               3/3   19.3K  ✗ 92.86%  98.75%

1 of 3 rows with a known rate is below the goal.
WARM: hit rate of calls within 5 min of the last call on that model and route.
0/0: no eligible completion observed in retained logs for this window.
HIT RATE leaves out 1 call that logged no cache_read_input_tokens.
```

| Column | Meaning |
| --- | --- |
| `MODEL`, `ROUTE` | The upstream model ID and path. When Copilot changes or omits the model ID, the completion retains the reported `model` if present and records the actual outbound ID as `wire_model`. The report prefers `wire_model`, otherwise uses `model` (or `unknown`). For a selected ID, the summary combines logged spellings that differ only in case or trailing `[1m]` suffixes; hourly and daily trends preserve each logged spelling. Dotted, dashed and friendly names are never guessed to be aliases. |
| `KNOWN/ALL` | Calls with a cache-read count / eligible upstream calls, per row: `(requests - unknownCacheRequests) / requests` in JSON. `1/2` means one of two calls contributed tokens; `0/0` means no eligible call in the window. |
| `TOKENS` | Total input of the calls whose caching is known, shortened to K, M or B. It shows how much traffic a rate rests on: a 0% hour of 12K tokens matters less than one of 300M. |
| `HIT RATE` | Input tokens read from the prompt cache, divided by total input, truncated to two decimals, after a mark: `✓` at or above `--goal`, `✗` below it. On a color terminal the mark and rate are also green or red. A measured zero read with positive input gives `0.00%`; known zero total input gives `n/a`. `–` means there is no measurement. Where the terminal cannot show those marks (the Windows console host outside Windows Terminal, or a locale that is not UTF-8), they are `ok`, `x` and `-`. |
| `WARM` | The hit rate of the warm calls alone: those that came within 5 minutes of the previous call of known caching on the same model and route. It has no mark and no color; `HIT RATE` is the one number judged against the goal. `–` means the row had no warm call; `n/a` means its warm calls had no input. |

`WARM` separates the cold calls from the steady state. The first call of a
session, and a call after a pause of more than 5 minutes, usually reads little
or nothing from the cache, so a row with many such calls has a low `HIT RATE`
even when every warm call hits. Calls up to 5 minutes before the window decide
whether the first calls in it are warm. A call with unknown caching is never
warm and does not restart the 5 minutes. `WARM` is the last column; on a table
that would be wider than 80 columns with it, the column and its note are left
out. `--timeline` does not show it.

A call whose entry carried no `cache_read_input_tokens` has unknown caching, not
zero. It counts in `ALL` but contributes no tokens, including writes, to the rate. The line under the table
says how many such calls there are; with none, the line is left out. The token
counts behind the rate (total input, cache read, uncached and cache write), and
the counts of calls with unknown caching and with a cache read of 0, are in
`--json`.

The mark says whether a row meets the goal, with or without color, so the table
reads the same under `NO_COLOR` or in a pipe; `--json` carries it as `belowGoal`. A
line under the table counts the rows with a known rate that are below the goal.
`HIT RATE` is truncated rather than rounded, so a rate below the goal never prints as
the goal. `--goal` takes at most two decimals, and a rate is marked `✗` exactly when
the printed `HIT RATE` is below the goal.

`--hourly` and `--daily` lead with an `HOUR` or `DAY` column in local time,
matching the dates in the log file names, shown once for the rows that share it.
`HOUR` gives the month and day with the first hour of each day, such as
`10-03 12:00`, and the time alone after it; `--json` keeps the full date.
They leave out `ROUTE`, which the summary shows; a model that used more than one
route in the window gets a short route name after its name: `chat`, `messages`
or `responses`, such as `claude-opus-5.5 (messages)`.

```text
Prompt-cache hit rate by hour · last 24 h · goal 95%

  HOUR         MODEL               KNOWN/ALL  TOKENS  HIT RATE    WARM
  10-03 12:00  claude-opus-5-5           1/1   31.7K  ✓ 98.36%       –
               claude-opus-5.5           1/2   31.4K  ✓ 98.38%       –
               gpt-5.5-2026-04-23        3/3   19.3K  ✗ 92.86%  98.75%
```

When clocks go back, a local hour that happens twice gets one row per real hour,
each with a short UTC offset in the table, such as `01:00-04` and `01:00-05`;
`--json` keeps the full buckets, `2026-11-01 01:00 UTC-04:00` and
`2026-11-01 01:00 UTC-05:00`. Without `--since`,
the summary and the hourly trend cover the last 24 hours and the daily trend
covers every retained day. A duration counts back from now; a date, or a time
without `Z` or an offset, is local.

`--timeline` uses the same time buckets and filters. Read the timestamped row for the token-weighted total, then the indented rows for each model across its routes. The number next to a model counts input tokens from calls with known caching; it is blank when no call reported caching. Every row uses the same 0–100% scale. Full timestamps, including the UTC offsets of repeated local hours, and full model IDs wrap on narrow terminals rather than being shortened, so two IDs that share a long prefix never print the same label. Where a model row must wrap, its token count is left out.

With color enabled, a model keeps its label color across the report. A rate at or above the goal is green, a rate up to five percentage points below is amber, and a lower rate is red. Color is optional: the numbers and `ok` / `below` / `-` still work with `NO_COLOR` or piped output. `0.00%` is a measured miss; `n/a` means known zero input, and `unknown` means no cache count was reported. `--timeline --json` returns exactly the same rows as `--hourly --json` or `--daily --json`.

For example, if one model reads all 100 of its input tokens from cache and another reads none of its 900, the hour is **10.00%**, not the mean of the two rates (50.00%). The two model rows show **100.00%** and **0.00%** respectively.

`--json` prints one object per row with `bucket`, `model`, `route`, `requests`,
`unknownCacheRequests`, `zeroCacheReadRequests`, `totalInputTokens`,
`cacheReadTokens`, `uncachedInputTokens`, `cacheWriteTokens`, `hitRate`,
`belowGoal`, `warmRequests`, `warmInputTokens`, `warmCacheReadTokens` and
`warmHitRate`. `hitRate` and `warmHitRate` are fractions from 0 to 1, or `null`; `bucket` is `null`
in the summary, and `cacheWriteTokens` is `null` when no measured call reported writes. A selected model with no eligible completion has `route: null`,
`requests: 0`, `hitRate: null` and `belowGoal: false`: no route or miss is inferred.
With no matching observations or selections, the array is empty.

### What is counted

The command reads the `completion` entry the relay logs at `info` for each
upstream call, from the dated files in `~/.copilot-relay/logs/`. An entry counts
only with `http_status=200`, a numeric `input_tokens`, and a route of
`/chat/completions`, `/responses` or `/v1/messages`. Its `body` and `terminal`
values do not matter, so a call cut off after its usage arrived still shows what
it read from cache. The `request outcome` entry reports usage again, for the
client request (both entries are described under "HTTP requests" in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md)), so it is
never read: counting it would count calls twice. Malformed lines, and a last line
the relay is still writing, are skipped. JSON and SSE use the same per-hop record, including
translated and raw Responses traffic, WebSearch passes and retries; a failed attempt does not count.

`input_tokens` means different things per route, so the total input that `HIT RATE`
divides by (`totalInputTokens` in `--json`) is normalized:

| Route | Total input |
| --- | --- |
| `/chat/completions`, `/responses` | `input_tokens`, which already includes cached input |
| `/v1/messages` | `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens` |

On `/v1/messages`, an absent `cache_creation_input_tokens` counts as 0. Hours and
days are local time.

How far back the command can see depends on `logRetentionDays` (default `3`).
`completion` entries are written at `info`, so a relay running with
`logLevel: error` throughout the window leaves nothing to measure. An unobserved selection
is not evidence of a cache miss.

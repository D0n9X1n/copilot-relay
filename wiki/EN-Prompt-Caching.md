# Prompt caching

[中文](ZH-Prompt-Caching.md)

Claude Code resends the whole conversation with every request. When Copilot finds the repeated start
of it in its prompt cache, it reads those tokens instead of processing them again. In a long session
that decides most of the input cost and the wait. Copilot does the caching. The relay keeps no
prompt cache and cannot make Copilot store or keep an entry. It decides only which hints it forwards
and whether the start of a conversation stays the same. A hint never guarantees a hit.

## What Claude Code marks

Claude Code puts `cache_control` on the block that ends a prefix it wants cached. In the request
shape recorded in `tests/unit/chat-route-cache.test.ts` (Claude Code 2.1.288), three blocks carry
it: two in the system prompt, and the token reminder that ends every request. That reminder is a
`role: "system"` message in the middle of the conversation. Older reminders and the tool definitions
carry no mark. Other versions may differ.

## What the relay sends on each route

The model, its catalog entry and `claudeUpstreamApi` decide the route; see
[Configuration](EN-Configuration.md).

| Route | Cache hint | System message in mid-conversation |
| --- | --- | --- |
| `/v1/messages` | Claude Code's `cache_control`, as sent | Stays `role: "system"` |
| `/chat/completions`, Claude model that cannot fall back to `/responses` | `copilot_cache_control` on every message with a marked block | Becomes a `role: "user"` turn holding `<system-reminder>`, in the same place |
| `/chat/completions`, any other request | `copilot_cache_control` on the last four marked messages at most | Stays `role: "system"` |
| `/responses` | `prompt_cache_key`, when there is a source for it | Stays `role: "system"` |

On every route the relay first removes Claude Code's billing line from the system prompt; the other
blocks keep their marks. It never marks a block the client did not mark.

### `/chat/completions`

A system message that becomes a user turn keeps the cache growing. Measured with `claude-opus-5.5`,
a new system message on every request held cache reads at the tools plus the first system prompt,
and a user turn did not. The numbers are in [Internals](EN-Internals.md). The price is authority: a
later operator instruction arrives with the weight of a user turn. `claudeUpstreamApi: messages`
keeps the system role.

A Claude request can fall back only with `claudeUpstreamApi: auto`, when the catalog gives no
endpoints for the model, or lists `/chat/completions` and `/responses` but not `/v1/messages`. When
Copilot then refuses chat with `unsupported_api_for_model` or `no_available_model_endpoints`, the
relay retries once on `/responses`, without the chat marks.

### `/responses`

`prompt_cache_key` is a routing hint made with SHA-256:

- `cr-` plus 32 hex characters, from the full `metadata.user_id`;
- `cr-sys-` plus 32 hex characters, from the system prompt, when there is no user ID;
- no key when there is neither.

In earlier tests the GPT-5.5 and 5.6 family read nothing from cache without the key, while GPT-6
Astra also hit without it. The hash does not hide the ID. The relay also sends the ID itself, cut to
64 characters, as `user` on `/responses` and `/chat/completions`. **Treat `metadata.user_id` as a
value Copilot sees.**

## How cached input is reported

Claude Code receives `input_tokens` for uncached input, and `cache_read_input_tokens` apart from it.
Copilot reports the two differently per route:

| Route | Copilot's input count | Copilot's cached count |
| --- | --- | --- |
| `/v1/messages` | `input_tokens`, without cached input | `cache_read_input_tokens`, plus `cache_creation_input_tokens` for writes |
| `/chat/completions` | `prompt_tokens`, cached input included | `prompt_tokens_details.cached_tokens` |
| `/responses` | `input_tokens`, cached input included | `input_tokens_details.cached_tokens` |

The relay forwards the first as it is and subtracts the cached count on the other two. Only
`/v1/messages` reports writes. Without a cached count the relay leaves the field out, because
unknown is not zero. One exception: on `/v1/messages`, when the relay runs WebSearch itself, it adds
up the passes and always sends both cache fields. The log keeps Copilot's own numbers.

## What keeps the prefix stable

A hit needs the start of a request to match an earlier one byte for byte. A changed system prompt, a
changed tool list, or edited or compacted history starts a new prefix at that point. On the relay's
side:

- The user turn described above keeps a reminder where it was sent, so history only grows.
- The `/responses` key stays the same while the user ID does, or the system prompt when there is no
  ID.
- `claude-opus-5.5` on `/chat/completions` drops replayed thinking, so it is not taken for assistant
  speech. This can lower the hit rate; see [Internals](EN-Internals.md) for the measured cost.
- `tests/unit/chat-route-cache.test.ts` fails when the messages of one translated request stop being
  a prefix of the next, or when a system turn appears after the prompt.

## Measured cache rates by model (2026-12-07 UTC)

**26 of 37 chat models reused more than 90% of their input across the two follow-up calls. None
passed 90% when the first call was counted.** This is one controlled run, not a forecast for daily
use.

An isolated relay with `claudeUpstreamApi: auto` tested all 37 chat models of the 45 catalog
entries. Each model got a new session with a made-up system prefix of about 5,300–9,700 tokens,
marked with `cache_control`, and then two short turns that kept it. All 111 calls entered through
`/v1/messages`, returned HTTP 200 and reported both counts.

A rate is **all cached input tokens divided by all input tokens** of the calls in that column,
rounded to two decimals. On `/v1/messages`, input is the uncached, written and read counts together.
A zero here was measured; it is not a missing count.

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

These points also use a comparison with Copilot CLI on 2026-12-06 and the log of a relay in daily
use from 2026-12-04 to 2026-12-06.

- **Copilot's own client does no better.** For the same task, both left about the same number of
  tokens uncached per call after the first: 2,138–2,363 direct and 2,133–2,260 through the relay for
  `gemini-4-neon`, and mostly 65–265 on both for Opus, GPT and Grok. One warm GPT call through the
  relay left 2,292. The rates differed mostly because Copilot CLI sent about 18,000 tokens and
  Claude Code about 11,000.
- **Gemini leaves a tail uncached**: about 2,100 tokens on every warm call, in both clients, and
  nothing is reused across sessions. A longer prompt gives a higher rate.
- **Some models cache on and off.** `grok-4.7`, `mai-code-2`, `mai-code-2-flash` and several older
  GPT models read the prefix on one call and nothing on the next.
- **The first call is usually cold.** 36 of 37 first calls read nothing; `grok-4.7` read 1,408
  tokens. Short sessions therefore show lower rates.
- **Pauses expire the cache.** On daily traffic above 5,000 tokens per call, Opus read 96% within a
  minute of its previous call, 90% after 1–5 minutes and 11% after 5–60; GPT read 96%, 91% and 73%;
  Grok 62%, 22% and 5%.

## Measure the hit rate

`copilot-relay cache` shows the last 24 hours, one row per model and route. `--hourly`, `--daily`
and `--timeline` show a trend, and `--json` gives rows for a script. The command only reads the log
and the config. It contacts nothing and writes nothing. All options are in
[Commands](EN-Commands.md). An example with made-up numbers:

```text
Prompt-cache hit rate · last 24 h · goal 95%

  MODEL               ROUTE              KNOWN/ALL  TOKENS  HIT RATE    WARM
  gpt-unused          –                        0/0       –         –       –
  claude-opus-5.5     /chat/completions        1/2   31.4K  ✓ 98.38%       –
  gpt-5.5-2026-04-23  /responses               3/3   19.3K  ✗ 92.86%  98.75%
```

| Column | Meaning |
| --- | --- |
| `MODEL`, `ROUTE` | The ID sent to Copilot and the upstream path. Your selected models come first, even without calls. Similar names are never merged by guess. |
| `KNOWN/ALL` | Calls that reported a cache count, out of all counted calls. `0/0` means no call, not a miss. |
| `TOKENS` | Input of the known calls. A 0% hour of 12K tokens matters less than one of 300M. |
| `HIT RATE` | Cached input divided by input, cut to two decimals, so a rate below the goal never prints as the goal. `✓` meets `--goal` (default 95), `✗` does not. `0.00%` is a measured miss, `n/a` is zero input, `–` is no measurement. |
| `WARM` | The rate of calls that came within 5 minutes of the previous one on the same model and route. It shows the steady state without cold starts. It is left out when the table would pass 80 columns. |

`--hourly` and `--daily` use local time and list only hours or days with calls. A model that used
several routes gets the route after its name. An hour that repeats when clocks go back gets one row
each, with its UTC offset.

`--timeline` shows one total per hour or day, weighted by tokens, and a bar for each model below it.
On a color terminal, green meets the goal, amber is up to five points below, and red is lower. The
words `ok`, `below` and `-` say the same without color, and `unknown` means that no call reported a
cache count.

A `--json` row has `bucket`, `model`, `route`, `requests`, `unknownCacheRequests`,
`zeroCacheReadRequests`, `totalInputTokens`, `cacheReadTokens`, `uncachedInputTokens`,
`cacheWriteTokens`, `hitRate`, `belowGoal`, `warmRequests`, `warmInputTokens`, `warmCacheReadTokens`
and `warmHitRate`. Rates are fractions from 0 to 1. A value that was not measured is `null`, as is
`bucket` in the summary and `route` for a selected model without calls.

### What is counted

The report reads the `completion` entry the relay logs for each upstream call. It counts an entry
with HTTP 200, an input count and a known route, also when the answer was cut off later. Failed
attempts do not count; WebSearch passes and later retries do. A call without a cache count stays in
`ALL` but adds no tokens. Input is `input_tokens` on `/chat/completions` and `/responses`, and all
three input counts together on `/v1/messages`. The report reaches back as far as `logRetentionDays`
(default `3`), and it has no data for a time when `logLevel` was `error`. To find when a rate
dropped, see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

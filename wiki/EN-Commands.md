# Commands

[中文](ZH-Commands.md)

`copilot-relay` is one executable with several commands. This page lists what
each command does, its options, what it reads, writes and contacts, and how it
exits. Settings live in `~/.copilot-relay/config.yaml`; see
[Configuration](EN-Configuration.md).

`--help` or `-h` prints the usage of the CLI, or of one command, and exits `0`:

```sh
copilot-relay --help
copilot-relay models --help
```

There is no `--version` option: `copilot-relay --version` prints
`No version specified` and exits `1`. `copilot-relay status` prints the version of
the CLI that ran it and, when a relay is running, the version that relay reports,
or `unknown` for a relay that does not report one.

### Color and style

On a terminal every command styles its output the same way. Titles, section labels
and column names are bold, so the eye finds them first. A state, verdict or result
is colored green, yellow or red, and always carries a mark and a word as well, so
nothing depends on color. Detail that supports a value, such as a pid in
parentheses or an unset setting's note, is gray. In `models`, COST runs from green
at the cheapest price to red at the dearest; see [`models`](#models).

By default, pipes and `TERM=dumb` turn styling off, including bold. `FORCE_COLOR=1`,
`2`, or `3` requests 16, 256, or 16 million colors even in a pipe; `NO_COLOR`
(any value) takes precedence. Data rows have the same text either way. When space
allows, a colored `cache --timeline` also prints a color key. `--json` is never styled.

## Summary

| Command | What it does | Contacts |
| --- | --- | --- |
| `start` | Runs the relay in the foreground | GitHub, Copilot |
| `stop` | Stops every relay it finds, on any port | Nothing |
| `restart` | Runs `stop`, then `start` | GitHub, Copilot |
| `status` | Shows whether the relay on the configured port is running and usable | The relay; npm, at most once a day; with `--deep`, Copilot through the relay |
| `auth` | Signs in to GitHub with a device code | GitHub |
| `setup` | Applies reviewed client settings or supplies manual steps | GitHub, Copilot |
| `models` | Lists, searches, tests or selects Copilot models | GitHub, Copilot |
| `usage` | Shows the Copilot plan and quota; with `--by`, tokens and estimated cost | GitHub; with `--by`, nothing |
| `cache` | Reports prompt-cache hit rates from local logs | Nothing |
| `logs` | Follows today's local log file from its last ten lines | Nothing |
| `replay` | Replays a retained failure or debug capture offline | Nothing |
| `completion` | Prints a shell completion script | Nothing |

`auth`, `stop`, `status`, ordinary `models`, `cache`, `usage` and `completion --models` can read `config.yaml` but do not rewrite it. If the file uses a supported older format, they interpret it in memory. `logs`, `replay` and `completion <SHELL>` do not read the file.

`start` and `restart` can create the file or fill in missing defaults. They back up a valid legacy file before converting it, as does a confirmed save in `models select` or `setup`. Merely opening or cancelling a review does neither. An invalid document is not rewritten. For backup and restore, see [Configuration](EN-Configuration.md).

## `start`

```sh
copilot-relay start
copilot-relay start --background
```

| Option | Description |
| --- | --- |
| `--background` | Run at every login and restart after a crash, instead of in this terminal. copilot-relay stop undoes it. |

With `--background` it hands the relay to your system, waits until it answers and
returns. It exits `0` when the relay answers or already runs in the background, and
`1` when it could not start, in which case no job is left. See
[Run in the background](EN-Background.md).

Without it, it runs the relay's HTTP server in the foreground until it receives
`SIGINT` or `SIGTERM`. In order, it:

1. Loads `config.yaml`. If the file cannot be loaded, it stops here, before it
   signs in.
2. Reads the GitHub token stored in `~/.copilot-relay/github_token`. With no
   stored token, it starts a device-code sign-in: it logs a URL and a code, waits
   until the code is entered, and stores the new token.
3. Gets a Copilot token. It reuses the one stored in
   `~/.copilot-relay/copilot_token.json` while more than 60 seconds of it remain,
   and otherwise exchanges the GitHub token for a new one. If GitHub refuses to
   issue a Copilot token, it runs the device-code sign-in again and retries the
   exchange once.
4. Validate every selected ID against the catalog and probe only the first (default) model. Failure stops startup before binding.
5. Listens on `host` and `port`, writes its pid to
   `~/.copilot-relay/copilot-relay.pid`, and logs
   `copilot-relay listening on <url>`.

`start` never creates or updates client settings. Run `copilot-relay setup` separately.

While it runs, it applies changes to `config.yaml`, except for the keys listed as
requiring a restart under "Hot reload vs restart" in
[Configuration](EN-Configuration.md). With `upstreamProxy` set, its GitHub and
Copilot requests go through that proxy. It writes its log to
`~/.copilot-relay/logs/` and applies `logRetentionDays` to logs and both capture
roots. Default `captureFailures: true` temporarily records admitted `/v1/*` POSTs
in `~/.copilot-relay/failures/<local-date>/<request-id>/`, deleting clean complete
requests after settlement and retaining failures/indeterminate outcomes. `false`
disables this mode, not debug's all-request capture under `captures/`. Capture
policy changes apply to new requests. Bodies are unredacted, deletion is not secure
erasure, and there is no total disk quota; see [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

On `SIGINT` or `SIGTERM` it stops accepting connections, closes idle connections at
once and the rest after two seconds, then removes the pid file and waits for
capture/log writes before exit.

It exits `1` when startup fails, for example when the port is already in use. After
a signal it exits `0`, or `1` if closing the server failed.

## `stop`

```sh
copilot-relay stop
```

Stops every copilot-relay server on the machine, on any port. It has no options.

It collects candidates from the pid file, the processes listening on the configured
port and the process list, and signals only a process it has verified to be a
copilot-relay server: `SIGTERM`, then `SIGKILL` if the process is still running
five seconds later. It then logs one outcome line, such as
`Stopped copilot-relay (pid 65686)` or, for several,
`Stopped copilot-relay (pids 101, 202)`. With none found, it logs
`No existing copilot-relay instance found`. It removes the pid file unless the
process it names is still running.

It does not need a valid `config.yaml`. When the file cannot be loaded, it logs
that and still stops the relays it can verify, without the configured port as a
hint. When the file loads, it also applies `logRetentionDays` to the logs.

It exits `0` when it stopped every relay it found, or found none, and `1` when it
could not inspect the processes or could not stop a relay it found.

It first removes the job `start --background` made, so the system does not start the
relay again, and says how to bring it back. A job you wrote yourself is not removed and
may start the relay again. Why `stop` searches every port
while `status` checks only the configured one is under "Lifecycle: status and stop
ask different questions" in [Internals](EN-Internals.md).

## `restart`

```sh
copilot-relay restart
```

Stops every relay it finds, as `stop` does, then starts one, as `start` does, in
the same process: the new relay runs in the foreground of the terminal that ran
`restart`. It has no options.

Unlike `stop`, it needs a valid `config.yaml`: when the file cannot be loaded, it
exits `1` before it stops anything. It also exits `1` when it cannot stop a running
relay. From then on it exits as `start` does.

When the relay runs in the background, `restart` starts it there again instead of in the
terminal, and exits `0` once it answers.

Run it after an upgrade, so the relay serves the version you installed.

## `status`

```sh
copilot-relay status
copilot-relay status --deep --json
```

| Option | Description |
| --- | --- |
| `--deep` | Also send a real request through Copilot. Proves the relay works end to end; spends a few tokens. |
| `--json` | Emit machine-readable JSON. |

Shows whether the relay on the configured port is running and usable. It finds that
relay from the pid file when the file's port matches, and otherwise from the process
listening on the port; it never reports a relay on another port. For a running
relay it requests `/healthz` and, when that passes, `/v1/models`; with `--deep` it
also sends a short `POST /v1/messages`, which goes through the relay to Copilot.
`/healthz` and `/v1/models` never contact Copilot.

The heading names the CLI that ran `status` and, when a relay runs, its address.
Each row under it answers one question and starts with a mark that does not need
color: `✓` yes, `✗` failed, `!` needs attention, `–` not checked or not running
(`ok`, `x`, `!` and `-` where the terminal cannot show them). A running relay that
reports the installed version gets no `version` row, since the heading already
shows it; the row appears with `unknown` for a relay that does not report one, or
with a mismatch and the command to restart it. The log and config paths follow
under `Files`, from `~` when they are under the home directory, and every resolved
key under `Config`, ending with the keys that take effect only on restart.

```text
copilot-relay 0.8.0 · http://127.0.0.1:4142

  ✓ process   running (pid 65686, up 2d 21h)
  ✓ health    ok (3ms)
  – upstream  not checked (use --deep)
  ! recent    58 requests, 7 failed (network)
  ✓ models    gpt-6.2-astra[1m], claude-opus-5.5[1m]

Files
    log       ~/.copilot-relay/logs/copilot-relay.2026-11-20.log
    config    ~/.copilot-relay/config.yaml

Config
    host                    127.0.0.1
    port                    4142
    …
    host, port, upstreamProxy and youngGenerationMiB take effect
    on restart; the rest hot-reload.
```

The `recent` row counts the last hour's requests to `/v1/messages` and `/v1/responses`. It reads them from the local log, so it needs no request of its own. A stream that broke after HTTP 200 counts as failed. A request the client ended itself does not. Nor does a Codex stream that simply stops without an error, because the log does not record that as a failure. The row names the most common cause:

| Cause | `--json` key | Meaning |
| --- | --- | --- |
| `network` | `network` | Copilot could not be reached, or the connection broke. |
| `upstream 5xx` | `upstream5xx` | Copilot answered with a server error. |
| `rate limit` | `rateLimit` | Copilot answered `429`. |
| `refused locally` | `refused` | The relay refused the request, for example for a model that is not selected. |
| `other` | `other` | Anything else, such as a request Copilot rejected or a timeout. |

The mark is `✓` with no failures, `!` with any, and `–` with no requests. It is also `–` when the log is missing or cannot be read, and with `logLevel: error`, which does not log requests that work. `status --json` has the counts under `recent`: `requests`, `failed` and every cause under `causes`. `recent` is `null` when the hour is unknown, and absent when no relay runs. Failed requests never change the exit code.

An `update` row appears when npm has a newer version. It names the version and the command that installs it:

```text
  ! update    1.1.0 is available: npm install -g copilot-relay@latest
```

`status` asks `registry.npmjs.org` for the latest `copilot-relay`, at most once a day, through `upstreamProxy`. The request is a plain `GET` with no version, account or machine data. The whole check has two seconds. One that fails says nothing and also waits a day. The answer is kept in `~/.copilot-relay/update-check.json`. Before that directory exists, `status` does not ask. A prerelease is named only when the installed version is one. `status --json` has `update` with a `version` only when the row would show. The check never changes the exit code, and nothing is updated by itself. The relay process never contacts npm. Set `updateCheck: false` in `config.yaml` to turn the check off.

Each time you run `status`, it checks the settings files for the clients you picked in setup and lists the other clients separately. “Changed since setup” compares the file with **this client’s** last verified setup. Any byte can differ, even whitespace. For example, setting up just the Codex app can refresh a catalog shared with Codex CLI; the CLI then correctly shows a change. This does not mean someone edited the file or the client is broken. For a GUI that needs an import or a manual step, a prepared file or instructions do not prove the app used them. To confirm that, reopen the app and check its model picker.

`status --json` keeps the `setup` advisory: `current`, `stale` and `unknown` compare the recorded model list with the current selection. The additional `clientSetup` field reports the client choices and setup evidence. Older setup history is not proof that you chose a client. Neither advisory changes the exit codes below.

| Exit | Meaning |
| --- | --- |
| `0` | A relay is running and passed `/healthz`, and `--deep` if given. A version mismatch still exits `0`. |
| `1` | No relay is running on the configured port. |
| `2` | `/healthz` or `--deep` failed, `config.yaml` could not be loaded, or the process state could not be verified. |

Scripts can rely on these codes; see "Exit codes are a contract" in
[Internals](EN-Internals.md), and "What the cheap endpoints do and do not prove" in
[Architecture](EN-Architecture.md).

## `auth`

```sh
copilot-relay auth
```

Signs in to GitHub with a device code, even when a GitHub token is already stored.
It has no options. It logs a URL and a code, waits until the code is entered, and
writes the new token to `~/.copilot-relay/github_token`. It then gets a Copilot
token: it reuses the one stored in `~/.copilot-relay/copilot_token.json` while more
than 60 seconds of it remain, and otherwise exchanges the new GitHub token for a
new one. It logs the GitHub account it signed in to when GitHub returns it. It
starts no relay.

Its requests go through `upstreamProxy`, so when GitHub is reachable only through a
proxy, set `upstreamProxy` in `config.yaml` first. It exits `1` when loading
`config.yaml`, the sign-in or getting the Copilot token fails, and `0` otherwise.
Looking up the account name is best effort: when it fails, the command logs that
and still exits `0`.

`start` and `models` run the same device-code sign-in when no GitHub token is
stored, so `auth` is for signing in ahead of time or replacing a stored token.
`usage` never signs in. Both token files are described under "Token cache
problems" in [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## `setup`

```sh
copilot-relay setup                     # choose targets and review interactively
copilot-relay setup claude-code-cli codex-app
copilot-relay setup codex-cli --force   # even if Codex has not run here
```

`[TARGETS]` accepts `claude-code-cli`, `claude-code-app`, `codex-cli`, `codex-app`, `copilot-cli` and `copilot-app`. Explicit targets authorize those clients only. Without targets or `--yes`, a terminal review requires confirmation; a noninteractive invocation refuses to apply. `--yes` applies the configured selection without a prompt or device login. Name targets to limit scope; `setup --yes` authorizes applying to all targets. `--force` permits setup before an eligible client has run; it does not install a client or authorize other targets. Setup starts no listener.

| Target | Settings affected |
| --- | --- |
| Claude Code CLI | `$CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`): relay connection and `modelPicker`, with catalog labels on the eligible IDs. |
| Claude Desktop | `manual: Ready to import` means a private gateway import file is ready, not that Desktop has loaded it. Follow the [Claude Desktop instructions](EN-Models.md); setup does not edit the app’s private profile. |
| Codex CLI/app | Shared `$CODEX_HOME/config.toml` (default `~/.codex`) and `~/.copilot-relay/codex-models.json`, written once for both. Also runs `codex debug models --bundled` to read Codex's own model list. See [Codex](EN-Codex.md). |
| Copilot CLI/app | CLI provider settings are separate from the app. Existing BYOK app providers discover the selected list via `GET /v1/models`; add the provider in the app if needed. See [Copilot app and CLI](EN-Copilot-App.md). |

Read each target’s result: `applied` means settings were written; `unchanged` means they already matched; `manual` means follow the instructions in the client; `overridden` means another setting takes precedence; `skipped` means the target was not applied (check the detected profile and supported endpoints); `failed` means the operation could not complete safely. After **Save and apply**, read the action and follow the Wiki link for that client. Use `--details` for file paths, exact overrides, excluded model IDs or a partial-write diagnostic; inspect files before retrying. The two Codex targets share a result when their path and outcome match. See the [client instructions](EN-Models.md). Unrelated providers are not replaced. A settings check is not a test of a running picker.

Setup exits `1` for invalid input, config, authentication or catalog errors; `2` for a failed target or receipt; otherwise `0`. A zero exit is not proof that a `manual` or `skipped` target was applied.

## `models`

```sh
copilot-relay models                                   # list chat models
copilot-relay models --all                             # list every model
copilot-relay models opus                              # search by ID or display name
copilot-relay models select [ids...]                   # review an ordered selection
copilot-relay models --deep --model claude-opus-5.5    # test one model
```

| Argument or option | Description |
| --- | --- |
| `[SEARCH]` | Find models by ID or display name without changing the selection. |
| `--deep` | Send real inference probes through an isolated relay pipeline; consumes Copilot usage. |
| `--details` | Show safe request, route and replay evidence for each probe (requires --deep). |
| `--model` | Test only this exact upstream ID (requires --deep). |
| `--effort` | Probe effort override; otherwise use the lowest advertised effort, or unverified low. |
| `--max-tokens` | Output budget per probe (default 4096; bounded by catalog limits). |
| `--timeout` | Positive per-probe timeout in seconds (default 30; bounded by configured timeout). |
| `--total-timeout` | Positive timeout in seconds for all probes (default 300). |
| `--all` | List every advertised model, including those that are not chat models. |

Lists the chat models Copilot's catalog advertises as a table of exact IDs, display
names, costs and context windows. COST is what the catalog reports, in USD per
million input/output tokens (`$8/$40`), or premium requests per call (`1×`) when it
reports only a multiplier, or `–`. A price is colored by its output price on a log
scale over the priced rows shown: the cheapest paid price is green, the dearest red,
those between amber and orange, and a free one (`$0/$0`) green; a multiplier, or a
listing with nothing to compare, is not colored. Orange needs a 256-color terminal;
on 16 colors the scale is three bands, green, yellow and red. Selected IDs are green; SELECTED shows their order in plain text too. A window of at least 1M is marked `[1m]`, the ID
suffix Claude Code reads as a 1M model. SELECTED marks selection order and default. `--all` includes non-chat entries with a `!` reason in NOTE. A long note appears below its row so the ID and reason are not truncated.
COST and CONTEXT are right-aligned. Without Unicode the marks are ASCII: `<` for `◀`, `x` for
`×` and `-` for `–`. The listing does not verify that a model works. The token-cache notices go to stderr, so stdout holds only the answer.

```text
Copilot chat models · 4 of 6

  MODEL              NAME                 COST    CONTEXT  SELECTED
  claude-opus-5.5    Claude Opus 5.5    $4/$20    1M [1m]  ◀ 2 selected
  claude-sonnet-5.5  Claude Sonnet 5.5  $2/$10    1M [1m]
  gpt-6.2-astra      GPT-6.2 Astra      $8/$40  1.1M [1m]  ◀ 1 default
  grok-4.7           Grok 4.7            $2/$6       500K

2 models that are not chat models are hidden: copilot-relay models --all
```

NAME appears only when every name fits whole on an 80-column line; otherwise the table leaves it out, because
a cut name such as `Claude Op…` loses what tells two models apart and MODEL already names each one. An ID is
never cut, so it can be copied. Unquoted words form one search,
and a search prints matching models or the closest IDs. It never writes a selection. Use `models select [ids...]` to review the order, then save only or apply to selected clients. See [Models](EN-Models.md).
`--deep` checks the `--model` ID, or every entry in the catalog. It sends a real
request only to an entry it can probe before the total timeout; the other entries
get a status without a request. The requests go through a relay pipeline built
inside the command's own process rather than a running relay, and consume Copilot
usage. `--details`, `--model`, `--effort`, `--max-tokens`, `--timeout` and
`--total-timeout` require `--deep`; `--all` does not. A search cannot be combined
with `--deep`: find the ID first, then test it with `--deep --model <id>`. It loads
`config.yaml` and signs in as `start` does; with `--deep`, the device-code prompt
goes to stderr.

`models --deep` uses the same capture policy: default `captureFailures: true` can
retain a failure/indeterminate probe at `info`, without enabling debug. `--details`
offers offline replay only for a complete retained capture; `capture=off` can also
mean a clean request was deleted, not just disabled capture. The command initializes
capture retention with the configured `logRetentionDays` before probing and waits
for capture writes before exit. These captures do not add provider calls or retries.

| Exit | Meaning |
| --- | --- |
| `0` | The list was printed, a search matched, or every entry `--deep` checked passed. |
| `1` | A search matched nothing (the closest IDs are printed, if any), an option was unusable, the `--model` ID is not in the catalog, or loading the config, signing in, loading the catalog or running the checks failed. |
| `2` | An entry `--deep` checked did not pass, including one it could not probe, or there was no entry to check. |
| `130` | `SIGINT` or `SIGTERM` interrupted `--deep`. |

How to choose models, and how to read the `--deep` output, are under "Choose models
and thinking effort" in [Configuration](EN-Configuration.md).

### `models select [ids...]`

`[IDS]` are exact catalog IDs, default first. Without a terminal, supply at least one: `copilot-relay models select gpt-6.2-astra claude-opus-5.5` replaces the relay selection but writes **no client**. `--apply` also applies it to supported clients (`--details` adds setup diagnostics after apply); to limit the scope, save only and run `setup` with named targets instead. Selection requires a usable catalog and cached credentials when unattended. Unavailable or duplicate IDs fail before any settings change.

In a terminal, use Up/Down to move, Space to toggle and `/` to filter; filtering does not drop earlier picks. `>` marks keyboard focus, not selection. `[x]` is selected (green when styled); `[ ]` is not. Checked rows show their selection order as `#1`, `#2`, `#3`, and so on; filtering preserves these global numbers. `[default]` marks the confirmed first model. Removing that default leaves numbered rows without the badge until a new default is chosen. Unchecked rows have no number. Focus another checked row and press `d` to make it the default; both stay checked. Enter reviews the order, additions/removals and per-client plan. Use `PgUp` and `PgDn` to read client details that do not fit on screen. If the previous default was removed and several picks remain, choose a new default. Choose **Save only**, **Save and apply**, **Back** or **Choose clients**. Ctrl+C cancels before saving. Setup uses the same review. Exit `1` for invalid input/auth/catalog or a save conflict; `2` for a failed client apply or receipt after saving. Inspect each target before retrying.

## `usage`

```sh
copilot-relay usage
copilot-relay usage --json
copilot-relay usage --by model
copilot-relay usage --by day --since 2026-12-01
```

| Option | Description |
| --- | --- |
| `--by` | Show tokens and estimated cost by model, day or session, from local records. Contacts nothing. |
| `--since` | With --by, the start of the window: a duration such as 6h or 2d, or an ISO date or time. Without it, the last 30 days, or every retained log by session. |
| `--json` | Print the plan and quota as a JSON object, or the --by rows as a JSON array. |

Without `--by`, shows the Copilot plan of the account behind the stored GitHub token, and how much
of each quota is left. It sends the token from `~/.copilot-relay/github_token` to
GitHub, through `upstreamProxy` when `config.yaml` sets it, so no relay needs to
run. It never signs in, exchanges no Copilot token and writes nothing, the log
included. It exits `0` with the report, or `1` with a one-line reason on stderr,
such as no stored token. The fields and messages are under "Copilot plan and quota"
in [Logs and troubleshooting](EN-Logging-Troubleshooting.md).

```text
Copilot plan · enterprise · resets 2026-12-01
SKU copilot_enterprise_seat

  QUOTA                 LEFT                  OVERAGE
  chat                  unlimited             not permitted
  completions           unlimited             not permitted
  premium_interactions  919,253 of 1,000,000  permitted
                        91.92531% left
```

A limited quota shows what is left of its entitlement. Its details follow on their
own lines under it: GitHub's percent left, then the overage used and the credits
used when GitHub reports them. A quota below 20% left is marked `!`, and below 5% `✗` (`x`
where the terminal cannot show `✗`); color only adds emphasis. Numbers get thousands separators and
keep every decimal GitHub sent; `--json` prints them as GitHub sent them.

### Tokens and estimated cost

```text
Usage by model · estimated cost · last 30 days

  MODEL            REQUESTS  INPUT  CACHED  WRITES  OUTPUT     COST
  claude-opus-5.5     1,204   2.1M  148.3M    6.4M    1.9M  $137.72
  gpt-6.2-astra         310   4.8M   21.5M       0  402.1K   $63.08
```

`--by model` and `--by day` read the daily totals in `~/.copilot-relay/usage.json`,
which outlive the logs. `--by session` reads the retained logs. None needs a running
relay, contacts anything or writes a file.

- `COST` is an estimate at the catalog's price when each call ended, not a bill. Without
  a cache price, cached tokens count at the input price. `–` means no known price; a
  free model shows `$0`.
- `REQUESTS` counts calls to Copilot that answered HTTP 200 with token counts. One
  WebSearch request can make several. The startup check and `models --deep` are not counted.
- `INPUT`, `CACHED` and `WRITES` never overlap, whatever the route reports.
- `--by model` and `--by day` count whole local days. `--by session` starts at the exact
  time, so give a date to compare it with a day.
- A session is a short one-way hash of the client's own session ID; `unknown` means the
  client sent none. The table shows the ten dearest; `--json` lists all.
- `--by day` marks a day above `dailyBudgetUsd` with `!`.
- The relay saves new calls every 5 seconds and when it stops; a crash can lose the last
  few seconds. Totals start when an updated relay is restarted.

`--json` prints one object per row, with `estimatedCostUsd` `null` when unknown and
`unpricedRequests` for the calls it leaves out. An empty report exits `0`; an invalid
option or an unreadable totals file exits `1`.


## `cache`

```sh
copilot-relay cache
copilot-relay cache --hourly --since 2d
copilot-relay cache --timeline
```

| Option | Description |
| --- | --- |
| `--hourly` | Show the trend by local hour. Covers the last 24 hours unless --since is given. |
| `--daily` | Show the trend by local day. Covers every retained day unless --since is given. |
| `--timeline` | Show a colored hit-rate timeline per model by observed local hour, or by day with --daily. |
| `--since` | Start of the window: a duration such as 6h or 2d, or an ISO date or time. Without it, the summary covers the last 24 hours. |
| `--model` | Only count models whose name contains this text, ignoring case. |
| `--json` | Print the rows as a JSON array. |
| `--goal` | Hit-rate goal in percent, with at most two decimals. A hit rate below it is marked ✗ (x without unicode) and shown in red. |

Reports how much of each model's input the prompt cache served, per upstream route,
from the `completion` entries in `~/.copilot-relay/logs/`.

The default summary includes configured models even when there was no eligible completion in the window, as well as observed models no longer configured. In `--json`, an unobserved configured model has `"route": null` and `"hitRate": null`; it did **not** record a cache miss. An observed row with only missing measurements also has an unknown rate, but its route is known. When only some calls reported usage, the rate uses only their measured tokens; the text report indicates coverage. A measured rate of zero is different from no measurement. The last column, `WARM`, shows the hit rate of calls that came within 5 minutes of the previous call on the same model and route, so cold first calls do not hide a steady-state rate; it is left out when the table would be wider than 80 columns.

`--hourly` and `--daily` are sparse: they do not invent empty buckets or routes. They cannot be combined. `--timeline` shows a token-weighted total for each observed hour (or day with `--daily`), followed by the individual models on the same 0–100% scale. Each model combines its routes. Labels, percentages and `ok` / `below` / `-` remain visible without color; `--timeline --json` emits the exact same JSON array as `--hourly --json` or `--daily --json`. `--goal` defaults to `95`; only a known rate can be below goal. With no config file, the summary uses the fresh-install selection without creating a file; an unreadable config warns and leaves historical observations available. The command only reads existing config and logs; it does not create config, contact the relay or Copilot, or change any settings. Any report, an empty one included, exits `0`; invalid options or unreadable logs exit `1`. See [Prompt caching](EN-Prompt-Caching.md) for the calculation.

## `logs`

```sh
copilot-relay logs
copilot-relay logs --errors
copilot-relay logs --request 3b241101
```

| Option | Description |
| --- | --- |
| `--errors` | Only error entries. |
| `--request` | Print every retained entry of one request, by its ID or at least its first 8 characters, then exit. |

Prints the last ten lines of today's local log file (`~/.copilot-relay/logs/copilot-relay.<local-date>.log`), then new lines as they are appended. When the relay writes the first entry of the next local day, it moves to that day's file. A file that is cut short or replaced is read again from its start. The lines are printed as they are, with no banner or extra formatting.

With `--errors` it prints the last ten `error` entries of today's file and then follows only `error` entries.

With `--request` it searches every retained day, prints the entries of that request in time order and exits `0`. It exits `1` with one line when nothing matches, or when the start of an ID matches more than one request. With `--errors` as well, it prints only the error entries of that request. Find the ID in the relay's error message, in the `x-copilot-relay-request-id` response header or in any log entry.

It only reads log files, in the same way on macOS, Linux and Windows. It does not read `config.yaml` or tokens, contact the relay or Copilot, or create or modify any file. If today's log file is empty, it waits for new lines. If today's log file does not exist yet, or if a log file or its directories are symlinks or not regular, it writes a message to stderr and exits `1` without creating anything.

Press Ctrl+C to stop following (exits `0`). It also exits `0` on `SIGTERM` on POSIX and when the program that reads its output closes the pipe. It exits `1` when a log file is unsafe or unreadable, or when its output cannot be written. See [Logs and troubleshooting](EN-Logging-Troubleshooting.md) for the log format and search recipes.

## `replay`

```sh
copilot-relay replay <request-id>
copilot-relay replay /absolute/path/to/capture-directory
```

| Argument | Description |
| --- | --- |
| `<TARGET>` | Request ID or capture directory |

Replays a retained failure or debug capture through the relay's current request
handling and compares the result with the recording, offline. Default
`captureFailures: true` retains failure/indeterminate records under
`~/.copilot-relay/failures/<local-date>/<request-id>/`; `logLevel: debug` retains
all admitted captures under `~/.copilot-relay/captures/<local-date>/<request-id>/`.
A UUID searches both roots' date directories; duplicate IDs across roots or dates
are ambiguous and refused. An explicit directory can be outside `~/.copilot-relay`.
Replay opens no socket, uses no real credentials, writes no token, config or new
capture, and does not read `config.yaml` or run retention cleanup.

Replay runs captures of `/v1/messages`, `/v1/messages/count_tokens` and
`/v1/responses`. A capture of any other path is inspection-only: replay reports
`UNSUPPORTED`, not a new provider call. Partial recordings
cannot produce `MATCH`; replay reports `INCOMPLETE` for unfinished supported captures.

The result names the verdict with a mark and what it means, the recorded request,
and one row per upstream exchange with its status, outcome and token counts. A
`DIFF` lists the differing fields by path and a fixed reason under the table; it
never quotes request or response text. A path is never cut: one too long to sit
beside its reason on an 80-column line prints on its own line, with the reason
indented under it. Every difference is listed; the comparison stops after 100.

```text
Replay · POST /v1/messages

  ✓ MATCH       the relay reproduces the recording
    request     status 200 · outcome end_turn · 0 tool calls
    blocks      text

  #  UPSTREAM           STATUS  OUTCOME  IN  OUT  CACHED  WRITTEN
  1  /chat/completions     200  stop      7    3       5        –
```

It exits `0` for `MATCH`, `2` for `DIFF` or `INCOMPLETE`, and `1` for `MISSING`,
`UNSUPPORTED` or `MALFORMED`. What each verdict means, and why a capture must not be shared whole,
are under "Debug captures and offline replay" in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

## `completion`

```sh
copilot-relay completion zsh
copilot-relay completion bash
copilot-relay completion fish
copilot-relay completion powershell
```

| Argument or option | Description |
| --- | --- |
| `[SHELL]` | Shell to complete: `zsh`, `bash`, `fish`, `powershell`. |
| `--models` | Print the ordered model IDs from config.yaml, one per line, for a completion script. |

Prints a completion script for the shell, so Tab completes the commands, each
command's options, and the values the relay knows: `setup` targets, `completion`
shells, `cache --since` examples (`6h`, `24h`, `2d`, `7d`), directories for
`replay`, and your selected IDs for `models --model` and
`cache --model`. The script is built from the same command definitions as
`--help`, so it always matches the installed version. It prints and writes
nothing else: load it from your shell's startup file.

| Shell | Load it |
| --- | --- |
| zsh | Add `eval "$(copilot-relay completion zsh)"` to `~/.zshrc`, after `compinit` (oh-my-zsh runs `compinit` before your own lines). |
| bash | Add `eval "$(copilot-relay completion bash)"` to `~/.bashrc`. It works with bash 3.2, the macOS default. |
| fish | Run `copilot-relay completion fish > ~/.config/fish/completions/copilot-relay.fish` once, and again after an upgrade. |
| PowerShell | Add `copilot-relay completion powershell \| Out-String \| Invoke-Expression` to `$PROFILE`. |

The scripts complete model options by running `copilot-relay completion --models`
when you press Tab, so a model change in `config.yaml` shows at once. That reads
`config.yaml` without creating or changing it, contacts nothing, and prints
nothing when the file is missing or cannot be read. A free-form value, such as a
`models` search or `--timeout`, completes nothing.

It exits `0` with the script, or with the models for `--models`, and `1` when
the shell is missing or not one of the four.

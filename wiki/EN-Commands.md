# Commands

[中文](ZH-Commands.md)

Each command has the same parts: what it does, its options, what it reads, writes and contacts, and
its exit codes. A path without a folder is in `~/.copilot-relay/`. GitHub, Copilot and npm are
reached through `upstreamProxy` when it is set.

`--help` or `-h` after `copilot-relay` or after a command prints its usage. There is no `--version`:
`copilot-relay status` shows the installed version and the one that runs.

## Summary

| Command | What it does |
| --- | --- |
| `start` | Runs the relay, in this terminal or in the background |
| `stop` | Stops every relay on this machine |
| `restart` | Stops every relay, then starts one |
| `status` | Shows whether the relay runs and works |
| `launch` | Runs one Claude Code session through the relay |
| `auth` | Signs in to GitHub |
| `setup` | Writes the settings of Claude Code, Codex and Copilot clients |
| `models` | Lists, searches, tests or selects Copilot models |
| `usage` | Shows the Copilot plan and quota; with `--by`, tokens and estimated cost |
| `cache` | Reports prompt-cache hit rates |
| `logs` | Follows the log, or shows one request |
| `replay` | Runs a recorded request again, offline |
| `completion` | Prints a shell completion script |

`auth`, `launch`, `stop`, `status`, `models`, `cache`, `usage` and `completion --models` read
`config.yaml` but never change it. They read a supported older format in memory. `logs`, `replay` and the completion
scripts do not read it.

`start` and `restart` create `config.yaml` or add missing defaults. They back up a file in the older
format before they convert it, and so does a confirmed save in `models select` or `setup`. Opening
or cancelling a review changes nothing, and an invalid file is never rewritten. See
[Configuration](EN-Configuration.md) for the keys and for how to restore a backup.

### Color

Every state has a mark, so no color is needed: `✓` yes, `✗` failed, `!` needs attention, `–` not
known (`ok`, `x`, `!` and `-` without Unicode). A pipe, `TERM=dumb` and `--json` get no color.
`NO_COLOR` with any value turns color off. Otherwise `FORCE_COLOR=1`, `2` or `3` asks for 16, 256 or
16 million colors, even in a pipe.

## `start`

Runs the relay in this terminal until Ctrl+C. With `--background` it runs at every login and restarts
after a crash instead, and the command returns when the relay answers. `copilot-relay stop` undoes
it. See [Run in the background](EN-Background.md).

In order, `start`:

1. Loads `config.yaml`. A file it cannot load ends the start here, before any sign-in.
2. Reads the stored GitHub token. Without one it prints a URL and a code, waits until you enter the
   code on GitHub, and stores the token.
3. Gets a Copilot token. It reuses the stored one when more than 60 seconds of it remain. If GitHub
   refuses to give one, it asks you to sign in again, once.
4. Checks every ID in `models` against Copilot's catalog, and sends a test request to the first one,
   the default.
5. Listens on `host` and `port` and logs `copilot-relay listening on <url>`.

While it runs, it applies changes to `config.yaml`, except to the keys that need a restart; see
[Configuration](EN-Configuration.md). It never writes client settings: that is [`setup`](#setup).
Ctrl+C or `SIGTERM` closes idle connections at once and all others after two seconds.

- **Reads:** `config.yaml`, `github_token`, `copilot_token.json`.
- **Writes:** the same three files, `copilot-relay.pid`, `logs/`, and request recordings in
  `failures/` or `captures/`. **Recordings hold whole prompts and answers.** A request that
  ends well normally leaves none; a large one can be written while it runs. `captureFailures` and `logLevel` control this; see
  [Logs and troubleshooting](EN-Logging-Troubleshooting.md). `logRetentionDays` limits their age.
- **Contacts:** GitHub, Copilot.
- **Exits:** `0` after Ctrl+C or `SIGTERM`. `1` when it could not start or shut down, for example
  because the port is in use or a relay already runs there. With `--background`, `0` once the relay
  answers or when it already runs there, and `1` when it could not start; then no job is left.

## `stop`

Stops every copilot-relay server on this machine, on any port, and says which. It has no options.

It first removes the job of `start --background`, so the system does not start the relay again. A
job you wrote yourself stays, and may start it again. A process gets a signal only after `stop` has
verified that it is a relay: `SIGTERM`, then `SIGKILL` if it still runs after five seconds.

- **Reads:** `copilot-relay.pid`, the process list, and `config.yaml` for the port. It works without
  a valid `config.yaml`.
- **Writes:** `logs/`. Removes `copilot-relay.pid`, the job, and logs older than `logRetentionDays`.
- **Contacts:** nothing.
- **Exits:** `0` when it stopped every relay it found, or found none. `1` when it could not inspect
  the processes, stop a relay or remove the job.

## `restart`

Does what `stop` does, then what `start` does, in this terminal. It has no options. When the relay
runs in the background, it starts there again and the command returns once it answers. Run it after
an upgrade, so that the new version serves.

- **Reads, writes, contacts:** as `stop` and `start`. A background job stays.
- **Exits:** `1` before it stops anything when `config.yaml` is invalid, and `1` when a relay does
  not stop. After that as `start`. If a background relay does not come up, it exits `1`, and the job
  tries again every minute.

## `status`

Shows whether the relay on the configured port runs and works. It never reports a relay on another
port. `--deep` also sends a short real request through the relay to Copilot, which spends a few
tokens. `--json` prints everything as JSON.

```text
copilot-relay 0.8.0 · http://127.0.0.1:4142

  ✓ process   running (pid 65686, up 2d 21h)
  ✓ health    ok (3ms)
  – upstream  not checked (use --deep)
  ! recent    58 requests, 7 failed (network)
  ✓ models    gpt-6.2-astra[1m], claude-opus-5.5[1m]
```

The log and config paths, every config value and the client checks follow. `health` and `models` ask
only the relay: **only `--deep` proves that Copilot answers.** A `version` row appears when the
running relay is not the installed version, or does not say which it is; run
`copilot-relay restart`. A `login job` row appears for a relay in the
[background](EN-Background.md).

- **Reads:** `config.yaml`, `copilot-relay.pid`, `logs/`, the background job, and the settings files
  and records of client setup.
- **Writes:** `update-check.json`.
- **Contacts:** the relay; npm at most once a day; with `--deep`, Copilot through the relay.
- **Exits:** `0` when a relay runs and passed the health check, and `--deep` if given. `1` when no
  relay runs on the port. `2` when the health check or `--deep` failed, `config.yaml` cannot be
  loaded, or the process cannot be verified; for the last two, `--json` prints `error` and
  `configPath`. Scripts can rely on these codes: a version mismatch, failed recent requests, an
  update and the client checks never change them.

### Recent requests

`recent` counts the last hour's `/v1/messages` and `/v1/responses` requests in the log and names the
most common cause of failure: `network` (no connection, or a broken one), `upstream 5xx` (an error
in Copilot), `rate limit` (HTTP `429`), `refused locally` (by the relay, for example for a model that
is not selected) or `other` (such as a timeout, or a request Copilot rejected).

A stream that broke after HTTP 200 is a failure. A request the client ended is not. A Codex stream
that stops without an error is not counted as one, because the log does not show it. The state is
unknown when the log cannot be read, and with `logLevel: error`, which does not log requests that
work. `--json` has `requests`, `failed` and `causes` (`network`, `upstream5xx`, `rateLimit`,
`refused`, `other`) under `recent`, which is `null` when unknown and absent when no relay runs.

### Budget

With `dailyBudgetUsd` set, `budget` compares it with today's estimated cost and is marked `!` above
it. `--json` has the estimate as `costTodayUsd`, or `null` when it cannot be read.

### Update check

`update` appears when npm has a newer version, with the command to install it:
`npm install -g copilot-relay@latest`. A prerelease is named only when you run one. `status` asks
`registry.npmjs.org` at most once a day, for at most two seconds, through `upstreamProxy`, and sends
no version, account or machine data. A failed check says nothing and also waits a day. The relay
itself never contacts npm, and nothing is updated by itself. `--json` has `update.version` when the
row shows. `updateCheck: false` in `config.yaml` turns the check off.

### Client checks

`status` compares the files of the clients you picked in `setup` with what that client's last setup
wrote, and lists the other clients. **Changed since setup** means that any byte differs, even a
space. It does not mean that the client is broken: setting up only the Codex app also refreshes the
model list it shares with Codex CLI, which then shows a change. A file that is ready to import does
not prove that an app loaded it; open the app and look at its model picker.

`--json` has these checks under `clientSetup`. Its `setup` field only compares the model list of the
last setup with the current one: `current`, `stale`, or `unknown` without a record.

## `launch`

```sh
copilot-relay launch claude                # one session; needs no setup
copilot-relay launch claude -- --resume    # options after -- go to Claude Code
```

Runs one Claude Code session through the relay. `<CLIENT>` is `claude`, which must be on your
`PATH`. If you are not signed in, a terminal shows the device login first.

- **Relay:** the one on the configured port, once the process there is proven to be a copilot-relay.
  Otherwise it starts one on a free port, for this session only. That one ends with the session,
  also when the terminal closes. `status` and `stop` do not see it, and it ignores later config edits.
- **Settings:** the address, key and models go to Claude Code in a private temporary file through
  `--settings`, so you cannot pass your own `--settings`. The file is removed at exit. Your own
  settings file is never read or changed.
- **Reads:** `config.yaml` and the token files.
- **Writes:** that temporary file, the token files and `logs/`.
- **Contacts:** GitHub, Copilot.
- **Exits:** with Claude Code's own code, or 128 plus the signal number. `1` also when Claude Code
  was not found, sign-in failed or the relay did not start; one line says which.

## `auth`

Signs in to GitHub with a device code, even when a token is already stored, and logs the account. It
has no options and starts no relay. `start`, `models` and an interactive `setup` sign in by
themselves when no token is stored, so use `auth` to sign in ahead of time or to change the account.

- **Reads:** `config.yaml`, `copilot_token.json`. Set `upstreamProxy` first if GitHub needs a proxy.
- **Writes:** `github_token`, `copilot_token.json`, `logs/`. It keeps a stored Copilot token that has
  more than 60 seconds left.
- **Contacts:** GitHub.
- **Exits:** `0` when signed in, also when the account name cannot be read. `1` when `config.yaml`
  cannot be loaded, the sign-in fails or GitHub gives no Copilot token.

## `setup`

```sh
copilot-relay setup
copilot-relay setup claude-code-cli codex-app
copilot-relay setup codex-cli --force
```

Points clients at the relay and gives them your model list. In a terminal it shows a review, and
writes only after you confirm. Without a terminal, name the targets or pass `--yes`. Other providers
in a client's settings stay as they are.

| Argument or option | Description |
| --- | --- |
| `[TARGETS]` | Clients to set up: `claude-code-cli`, `claude-code-app`, `codex-cli`, `codex-app`, `copilot-cli`, `copilot-app`. Only the named ones are written. Default: all. |
| `--yes` | Apply the configured models without a prompt or device login. Without targets, to all clients. |
| `--details` | Also show file paths, overrides, left-out model IDs and technical reasons after applying. |
| `--force` | Also set up a client that has not run on this machine yet. It does not install the client. |

| Target | What setup writes |
| --- | --- |
| Claude Code CLI | `$CLAUDE_CONFIG_DIR/settings.json`, normally `~/.claude/settings.json`. See [Models](EN-Models.md). |
| Claude Desktop | A file to import in the app. It does not change the app's own settings. See [Models](EN-Models.md). |
| Codex CLI and app | `config.toml` in `$CODEX_HOME`, normally `~/.codex`, and `codex-models.json`, once for both. See [Codex](EN-Codex.md). |
| Copilot CLI | `providers.json`, normally in `~/.copilot`. For the Copilot app it writes nothing and tells you what to enter. See [Copilot app and CLI](EN-Copilot-App.md). |

| Result | Meaning |
| --- | --- |
| `applied`, `unchanged` | The settings were written, or already matched. |
| `manual` | You must do a step in the client; the output says which. |
| `overridden` | Another setting wins, in the client or your shell. `--details` names it and says if nothing was written. |
| `skipped` | Nothing was written: the client was not found, or it can use none of your models. |
| `failed` | Setup could not finish safely. Look at the files with `--details` before you try again. |

A written file does not prove that a running client uses it: restart the client and look at its
model picker.

- **Reads:** `config.yaml`, both token files, and the settings of the clients. For Codex it also runs
  `codex debug models --bundled`.
- **Writes:** the files above, `config.yaml`, the first originals in `backups/`, and records of your
  choice for `status`.
- **Contacts:** GitHub, Copilot. It starts no relay.
- **Exits:** `1` for invalid input, or when the config, sign-in or catalog fails. `2` when a target
  failed or its result could not be recorded. Otherwise `0`, **also for `manual` and `skipped`**.

## `models`

```sh
copilot-relay models                                   # list chat models
copilot-relay models opus                              # search by ID or display name
copilot-relay models select                            # choose models and their order
copilot-relay models --deep --model claude-opus-5.5    # test one model
```

Lists the models Copilot offers your account. A listed model is not tested: use `--deep`.

| Argument or option | Description |
| --- | --- |
| `[SEARCH]` | Find models by ID or display name. Several words form one search. Case, spaces and punctuation do not matter. Without a match it shows the closest IDs. |
| `--all` | List every advertised model, including those that are not chat models. |
| `--deep` | Send a real request to each model, or to the one in `--model`. **Consumes Copilot usage.** It does not use a running relay. |
| `--model` | Test only this exact ID. |
| `--details` | Show the request, route and replay evidence of each test. |
| `--effort` | Test with this effort. Default: the lowest advertised one, or `low` when none is advertised. |
| `--max-tokens` | Output limit per test. Default 4096, or less if the model allows less. |
| `--timeout` | Seconds per test. Default 30, and never more than `upstreamTimeoutSeconds`. |
| `--total-timeout` | Seconds for all tests. Default 300. |

The options after `--deep` need `--deep`, and a search cannot be combined with it.
[Logs and troubleshooting](EN-Logging-Troubleshooting.md) explains the results of `--deep`.

`COST` is in USD per million input and output tokens, or `1×` premium requests per call. The color
runs from green for the cheapest output price shown to red for the dearest. `[1m]` marks a context
window of at least 1M. `!` marks a model that cannot be selected, with the reason. `NAME` is left out
when the names do not fit in 80 columns; an ID is never cut.

- **Reads:** `config.yaml`, both token files. It signs in as `start` does.
- **Writes:** the token files and `logs/`; with `--deep` also recordings, as `start` does, and it
  deletes those older than `logRetentionDays`. The list is on stdout, notices are on stderr.
- **Contacts:** GitHub, Copilot.
- **Exits:** `0` when the list was printed, a search matched, or every tested model passed. `1` when
  a search matched nothing, an option or the `--model` ID was wrong, or the config, sign-in or
  catalog failed. `2` when a tested model did not pass or could not be tested, or there was none.
  `130` when Ctrl+C or `SIGTERM` ended `--deep`.

### `models select [ids...]`

Chooses the models clients may use, and their order. The first is the default. In a terminal it opens
a picker, then a review. A running relay uses a saved list for new requests.

| Argument or option | Description |
| --- | --- |
| `[IDS]` | Exact IDs, default first, such as `gpt-6.2-astra claude-opus-5.5`. Without a terminal they are required, and they replace the list at once. |
| `--apply` | Also write the client settings. Without a terminal, to all clients; to choose, save only and run `setup` with targets. |
| `--details` | As in `setup`. |

| Key in the picker | What it does |
| --- | --- |
| Up, Down | Move. `>` marks the row you are on, not a selected one. |
| Space | Check or uncheck the row: `[x]` or `[ ]`. A checked row has its place in the order, such as `#2`. |
| `d` | Make a checked row the `[default]`. |
| `/` | Filter the list. Your checks stay. |
| Enter | Go to the review. If you unchecked the default, first choose a new one. |
| `PgUp`, `PgDn` | Page through the client details in the review. |
| Ctrl+C | Cancel. Nothing is saved. |

The review shows what changes and offers **Save only** (just the relay), **Save and apply** (also the
clients), **Back** and **Choose clients**.

- **Reads, writes, contacts:** as `setup`; without applying, it writes only `config.yaml`, its backup
  and the token files.
- **Exits:** `0` when saved or cancelled. `1` for an unknown or repeated ID, a failed sign-in or
  catalog, or a file that changed meanwhile. `2` when the list is saved but a client failed.

## `usage`

```sh
copilot-relay usage                                  # plan and quota left
copilot-relay usage --by model                       # cost of the last 30 days
copilot-relay usage --by day --since 2026-12-01
```

| Option | What it does |
| --- | --- |
| `--by` | Show tokens and estimated cost by `model`, `day` or `session`. |
| `--since` | With `--by`, the start: a duration such as `6h` or `2d`, or an ISO date or time. Without it, the last 30 days, or all kept logs by session. |
| `--json` | Print the plan and quota as one JSON object, or the `--by` rows as an array. |

Without `--by`, shows the Copilot plan of the signed-in account and what is left of each quota. A
quota below 20% is marked `!`, and below 5% `✗`. The numbers are GitHub's own, not rounded. In
`--json`, a field GitHub did not report is `null`. No relay needs to run.

- **Reads:** `github_token`, `config.yaml`; with `--by`, only `usage.json` or `logs/`, and the
  budget in `config.yaml`.
- **Writes:** nothing, not even the log.
- **Contacts:** GitHub; with `--by`, nothing. It never signs in: run `copilot-relay auth` first.
- **Exits:** `0` with the report, also an empty one. `1` with one line on stderr that gives the
  reason.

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

Reports how much of each model's input came from the prompt cache, by model and Copilot route.
[Prompt caching](EN-Prompt-Caching.md) explains the columns and what is counted.

| Option | Description |
| --- | --- |
| `--hourly` | One row per local hour. |
| `--daily` | One row per local day, for every day in the log. Not together with `--hourly`. |
| `--timeline` | Draw a bar per model for each hour, or for each day with `--daily`. |
| `--since` | Start of the window: a duration such as `6h` or `2d`, or an ISO date or time. Default: 24 hours, or all days with `--daily`. |
| `--model` | Only models whose name contains this text. Case does not matter. |
| `--goal` | Goal in percent, with at most two decimals. Default 95. A lower rate is marked `✗`. |
| `--json` | Print the rows as a JSON array. `--timeline` gives the same rows as `--hourly` or `--daily`. |

The summary also lists selected models without calls. In `--json` such a row has `"route": null` and
`"hitRate": null`: that is no measurement, not a miss.

- **Reads:** `logs/`, `config.yaml`. If the config cannot be read, it warns and shows only the models
  in the log.
- **Writes, contacts:** nothing.
- **Exits:** `0` with a report, even an empty one. `1` for a wrong option or a log it cannot read.

## `logs`

```sh
copilot-relay logs
copilot-relay logs --errors
copilot-relay logs --request 3b241101
```

Prints the last ten lines of today's log, `logs/copilot-relay.<local-date>.log`, and then every new
line, until Ctrl+C. After midnight it goes on with the new day's file.

| Option | Description |
| --- | --- |
| `--errors` | Only error entries. |
| `--request` | Print every retained entry of one request, by its ID or at least its first 8 characters, then exit. With `--errors`, only its errors. |

The request ID is in the relay's error message, in the `x-copilot-relay-request-id` response header
and in the log entries. [Logs and troubleshooting](EN-Logging-Troubleshooting.md) explains them.

- **Reads:** `logs/`. It refuses a log file or folder that is a link.
- **Writes, contacts:** nothing.
- **Exits:** `0` when you stop it, when the reader of a pipe is gone, or when the request was found.
  `1` when there is no log for today yet, a file cannot be read, nothing matches the ID, or the start
  of an ID matches more than one request.

## `replay`

Runs a recorded request through the installed version, offline, and compares the result with the
recording. It works for `/v1/messages`, `/v1/messages/count_tokens` and `/v1/responses`.
`<TARGET>` is a request ID or a recording's folder. An ID found twice is refused; give the folder.

`DIFF` lists each difference by its path and a reason, up to 100, and never quotes the request or the
answer. A recording from an older version can differ only because an error text changed since.
[Logs and troubleshooting](EN-Logging-Troubleshooting.md) says what is recorded and why you must not
share a whole recording.

- **Reads:** the recording, in `failures/` or `captures/`.
- **Writes, contacts:** nothing.
- **Exits:** `0` for `MATCH`. `2` for `DIFF`, or `INCOMPLETE` when the recording has no end. `1` for
  `MISSING`, `MALFORMED`, or `UNSUPPORTED` when it is for another path.

## `completion`

Prints a script that completes commands, options and known values, such as your selected model IDs,
when you press Tab.

| Argument or option | Description |
| --- | --- |
| `[SHELL]` | `zsh`, `bash`, `fish` or `powershell`. |
| `--models` | Print the selected model IDs from `config.yaml`, one per line. The scripts call this on Tab. |

| Shell | How to load it |
| --- | --- |
| zsh | Add `eval "$(copilot-relay completion zsh)"` to `~/.zshrc`, after `compinit`. With oh-my-zsh, any later line works. |
| bash | Add `eval "$(copilot-relay completion bash)"` to `~/.bashrc`. The bash 3.2 of macOS works. |
| fish | Run `copilot-relay completion fish > ~/.config/fish/completions/copilot-relay.fish` once, and again after an upgrade. |
| PowerShell | Add `copilot-relay completion powershell \| Out-String \| Invoke-Expression` to `$PROFILE`. |

- **Reads:** `config.yaml`, only with `--models`.
- **Writes, contacts:** nothing.
- **Exits:** `0` with the script, or with `--models`, which prints nothing when the config cannot be
  read. `1` when the shell is missing or unknown.

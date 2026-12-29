# CLAUDE.md

Working conventions for `copilot-relay`. Read before opening a PR or cutting a release.

## Workflow

**Milestone → issue → PR → release.** This is the standard for all work.

1. **Milestone first.** Titled exactly like the release tag it ships in (`v0.2.4`). Create it before the issues that target it.
2. **Issue.** Every change gets one, on the milestone. Labels: `bug`, `enhancement`, `documentation`, `question`.
3. **PR.** Branch off `main`, `Closes #N` in the commit body so the issue auto-closes on merge. Put the PR on the milestone too. Fill in `.github/pull_request_template.md`. Merge commit, delete the branch — the remote keeps only `main` plus active branches.
4. **Release.** Bump `package.json`, commit as `Release vX.Y.Z`, tag, push. Close the milestone.

Nothing lands on `main` without an issue and a PR. (Some history predates this — `v0.2.2` shipped by direct push and has no PR — but it is the rule going forward.)

**Post-merge cleanup is required.** After confirming a PR is merged, remove its inactive local and remote feature branches and temporary worktrees, then prune stale remote-tracking refs. Inspect worktree status, unique commits, and session ownership first; never discard active or unmerged work. Preserve exceptions and report them. Follow the safe sequence in `wiki/EN-Development.md` / `wiki/ZH-Development.md` before calling the PR complete.

## Cloud agent

The GitHub Copilot cloud agent takes an issue when the owner assigns it to themself (`.github/workflows/assign-copilot.yml`). `EN-Cloud-Agent` / `ZH-Cloud-Agent` show how to turn this on. These rules replace the local steps above and below for that agent:

- **Do:** solve only the assigned issue, on the session's own branch. Add a failing test first, run the four commands under [Tests](#tests), update both wiki languages when behavior changes, and fill in the PR template. Put `Closes #N` in the PR body.
- **Ask in the PR.** The agent does not see issue comments added after the assignment. Write the open question in the draft PR and stop there; the owner answers with `@copilot`.
- **Follow up.** When a review, a failed check or a conflict starts a new session on the PR, fix the cause on the same branch, run the four commands again, and answer each review comment with what changed or why nothing did.
- **Leave to the owner:** merging, tags, releases, milestones, labels, repository settings, closing issues by hand, and the post-merge cleanup of a local clone.
- **Say what did not run.** Copilot sessions run on Linux, so macOS and Windows results come only from CI. If a tool is missing, name it in the PR; do not skip or weaken a test.

## Releasing

**Pushing a tag is irreversible.** `.github/workflows/publish.yml` fires on a `v[0-9]+.[0-9]+.[0-9]+*` tag and publishes to **npm** and **GitHub Packages**. npm cannot be meaningfully unpublished. There is no dry run.

**Stable releases use `vX.Y.Z`.** Prereleases use a matching SemVer prerelease tag, such as `vX.Y.Z-rc.N`, as described below. Create one annotated version tag on the verified merge commit; for a stable release, use `git tag -a vX.Y.Z -m "vX.Y.Z"`. No codename or prefixed tags (`apollo-…`), and no second tag beside it.

The workflow first requires the tagged commit to be on `main` with a successful `main` CI run for that exact commit, then validates the tag against both package manifests, builds and packs candidates once, refuses a tag that moved after the provenance check (the GitHub release re-reads the local and exact remote tag before each write and after the last, stops on a moved or unreadable tag, and never deletes a release; registry publishes are not undone), and gates all three publishers on source tests plus those exact tarballs. A prerelease (`vX.Y.Z-rc.N`) publishes to npm's `next` dist-tag and a GitHub prerelease, never `latest`. Publishers verify checksums and reuse the tested bytes; reruns refuse a different existing artifact. Run the full gate locally on the exact tree being tagged anyway — CI passing on the PR is not the same tree as the release commit.

```sh
gh pr checks <N>                          # all legs green first
gh pr merge <N> --merge --delete-branch
git checkout main && git pull --ff-only
npm version X.Y.Z --no-git-tag-version
git checkout -b release/vX.Y.Z && git commit -am "Release vX.Y.Z"   # a release PR, like any change
gh pr checks <release-PR> && gh pr merge <release-PR> --merge --delete-branch
sha=$(gh pr view <release-PR> --json mergeCommit --jq .mergeCommit.oid)   # one SHA for every step below
git fetch origin && git checkout --detach "$sha"
npm ci && npm run typecheck && npm test && npm run build   # on the exact tree to be tagged
gh run list --commit "$sha" --workflow CI   # main CI must have passed on this exact commit
gh issue list --state open && gh pr list --state open   # both must be empty
git tag -a vX.Y.Z -m "vX.Y.Z" "$sha" && git push origin vX.Y.Z   # ← point of no return
```

**No release notes.** The repository keeps none, and the GitHub release only links to the wiki, which describes the current version. Pull requests hold the history.

**Leave nothing open at release.** Before tagging, no issue and no pull request may be open: fix every known issue first, and merge the release PR. Tag the same verified merge SHA you checked; never tag an implicit `HEAD` that another merge may have moved.

Then verify it actually shipped — `npm view copilot-relay version` and `gh release view vX.Y.Z` — and close the milestone.

CI runs Node 26 on `ubuntu-latest`, `macos-latest`, **and `windows-latest`**. All three legs must be green. Use `npm ci`; keep `package.json` and `package-lock.json` versions synchronized.

## Milestones

- One per release tag, same title.
- **Membership is decided by commit ancestry, not close dates.** Use `git tag --contains <merge-sha>` and take the earliest tag. Close timestamps are misleading: an issue closed minutes after a tag ships in the *next* release, and three issues were assigned wrongly this way before being corrected.
- Items closed `wontfix` / `NOT_PLANNED` get **no milestone** — they shipped nothing, and attaching them misrepresents the release.
- Close the milestone when its release ships.

## Documentation

**`wiki/` is the only in-repo documentation tree and the source for the GitHub Wiki tab.** There is no `docs/`. It was merged into `wiki/` in #49/#50 — two trees meant the same fact was written twice, drifted, and a reader had to know which one was current.

Both audiences live there. High-level architecture *and* precise technical detail belong in `wiki/`, written to be navigable by humans and by coding agents:

- `EN-How-It-Works` / `ZH-How-It-Works` — the short, approachable version.
- `EN-Architecture` / `ZH-Architecture` — the map: modules, request and startup flow, public API, runtime files, boundaries.
- `EN-Internals` / `ZH-Internals` — precise mechanics and the invariants that hold them: translation, streaming, prompt caching, lifecycle, logging, testing. Name source paths and symbols, not line numbers — line numbers go stale, names do not.
- `EN-Development` / `ZH-Development` — setup, tests, CI matrix, workflow, releasing.
- `EN-Cloud-Agent` / `ZH-Cloud-Agent` — the Copilot cloud agent: one-time setup, daily use, what to do when it stops.
- `EN-Configuration` / `ZH-Configuration` — user-facing config reference.
- `EN-Models` / `ZH-Models` — choosing and ordering `models`: the default, routing, 1M detection, cost, and explicit client setup.
- `EN-Commands` / `ZH-Commands` — every CLI command: options, what it reads, writes and contacts, exit codes. `tests/unit/wiki-docs.test.ts` fails when a page misses a command `src/main.ts` registers, or one of its options.
- `EN-Prompt-Caching` / `ZH-Prompt-Caching` — how prompt caching works: what Claude Code marks, what the relay sends on each route, how to measure the hit rate.
- `EN-Codex` / `ZH-Codex` — Codex CLI and Codex app setup, model choice, what the relay changes, limits.
- `EN-Copilot-App` / `ZH-Copilot-App` — GitHub Copilot app and Copilot CLI custom-provider setup, which wire API reaches a relay route, limits.
- `EN-Logging-Troubleshooting` / `ZH-Logging-Troubleshooting` — what to do per symptom, log format, captures and replay.
- `EN-Background` / `ZH-Background` — `start --background`, what it writes on each system, and moving from a hand-written job.

Keep the split clean *within* the wiki: user-facing configuration stays in Configuration, deep mechanics stay in Internals, and pages cross-link rather than restating each other. Duplicated prose is how the two trees drifted in the first place.

**English and 中文 must stay synchronized.** Every `EN-` page has a `ZH-` counterpart with matching structure and technically equivalent content — not a fragmentary machine translation. `tests/unit/wiki-docs.test.ts` fails the build if a pair is missing.

Publishing constraints, all enforced by that same test:

- **Flat only.** `.github/workflows/publish-wiki.yml` runs `scripts/publish-wiki.py`; the shared, code-aware publisher and verifier reject subdirectories and symlinks rather than silently omitting them.
- **Source links keep `.md`** — `](EN-Internals.md)` — so they resolve when browsing the folder. The workflow strips the extension for the tab and renames `README.md` to `Home.md`.
- **No cross-page anchors.** `](EN-Internals.md#section)` is not rewritten by the transform and 404s on the tab. Same-page `#anchor` links are fine.
- Preserve real external links (`https://docs.anthropic.com/...`); they are not internal references.

**One-way.** Edits made in the wiki tab's browser editor are overwritten on the next publish. Change `wiki/`.

**Every `wiki/` update is incomplete until the publish workflow has succeeded and the live tab has been verified.** Merging is not shipping — the workflow can fail, and a broken link only appears after the transform runs:

```sh
gh run list --workflow=publish-wiki.yml --limit 1     # expect success on your merge SHA
gh run view <run-id> --log                            # read it when it is not

git clone https://github.com/D0n9X1n/copilot-relay.wiki.git /tmp/relay-wiki
ls /tmp/relay-wiki                                    # Home.md present, tree flat
python3 scripts/publish-wiki.py verify /tmp/relay-wiki # checks actual links outside code
```

Then open the tab and click through both the English and 中文 navigation from `Home`, including any page you added or renamed.

The wiki used to be a separate repo, outside the PR surface. #21 changed the log filename in v0.2.3, the wiki was not updated, and 30 stale log paths survived two releases before #29 caught them — every documented `tail` and `grep` silently matching nothing. In-repo, that change and its doc update land in the same review. Treat a user-visible path, flag, or command change as incomplete until `wiki/` reflects it.

## Config

`readAppConfig()` writes the resolved config back to `~/.copilot-relay/config.yaml`, so an existing install has **every key materialized**. A `?? defaultConfig.x` fallback is never consulted again there.

Consequence: **changing a shipped default reaches fresh installs only.** That is intended. A user's config value is theirs; do not add migration machinery to push a new default onto existing installs. A `configVersion` mechanism existed briefly for exactly that and was removed in #26 as unnecessary complexity.

**Serving and client setup are separate.** `start` validates the selected models against the catalog and probes only the first. It never writes client settings. Change client settings only through explicit setup or the confirmed apply action in `models select`. A recognized two-model config is the one supported format upgrade: project it without writes for read-only commands; on start, restart or confirmed save, verify a private first-original backup before converting it. Retired setup flags never authorize client writes. Mixed, malformed or ambiguous configuration stays untouched.

Configuration-first rule: if behavior might reasonably vary per user, add a config key rather than hardcoding. Reflect any new key in `config.default.yaml`, README, and `wiki/` — `EN-Configuration.md` **and** `ZH-Configuration.md`.

## Logging

Two invariants, both learned from a log that reached 9.3 GB:

**One entry, one physical line.** `formatLogValue` needs *both* `compact: true` and `breakLength: Infinity`. The Node docs read as though the default `compact: 3` suffices — it does not. The number counts inner elements united, not a threshold, so it only collapses payloads nesting no deeper than that count. On a real 4-level error payload: `compact: 3` → 10 lines, `compact: 1` → **22**, `compact: true` → 1. `tests/unit/log-format.test.ts` pins this; do not "simplify" it away. Multi-line dumps also break `copilot-relay logs --errors`, `logs --request` and every line search.

**Retention needs rotation.** The active file is `copilot-relay.<local-date>.log`, resolved for each entry when it is logged, so it rotates at local midnight with no timer. Retention ages files by the **filename date**, never by mtime, which every append refreshes; a file without a valid date in its name is left alone. Local date, not UTC — `logRetentionDays` is a human "how many days" setting.

Log volume is bounded by time, not size. Accepted (#25).

## Code style

Write for the next human reader. Brace every `if`/`else`/`for`/`while`/`do` body, put one statement per line, keep `else`/`catch`/`finally` on the line that closes the previous block, and leave a blank line after each multi-line block statement. `tests/unit/code-style.test.ts` enforces these and the other mechanical rules (`===`, `const`/`let` with one variable each, no nested ternaries, no blank line just inside braces or two in a row, no issue or PR numbers, no compound one-line statements in Python) and fails CI with `file:line`. It needs no linter: it parses source with the TypeScript compiler API the project already depends on.

The test cannot check judgment: blank lines between logical steps, names that say what a value is or does, and comments that state how the code works and why rather than restate the next line. The full rule table, the closest ESLint rules and the reasons are under "Code style" in `wiki/EN-Development.md` and `wiki/ZH-Development.md`.

**Code states how it works, never its history.** Comments, test names and strings say what the code does, how it works and the facts it depends on. They never cite an issue or PR number (such as "See #34") or tell how a bug was found; the code-style test fails on an issue or PR number. That history belongs in commit messages, PR descriptions and the wiki; a reader must not need the issue tracker to understand the code.

Keep formatting-only commits apart from renames and logic changes, so a reviewer can confirm the formatting commit compiles to the same program.

## Tests

```sh
npm run typecheck
npm run test:unit
npm run test:integration
npm run build
```

The package test commands preload `scripts/test-bootstrap.mjs` before `tsx`, isolating each process's home and temporary directory. Any suite that selects its own log/config fixture **must redirect the home directory before importing** `src/` — `paths.ts` resolves from `os.homedir()` at import time, so use a dynamic `import()` after setting it.

A test file's stdout carries its runner's result frames, and plain text there can make Node's runner lose the file's results. So in a test file the runner started, the bootstrap sends the relay logger and the console to stderr; a process a test starts keeps its stdout.

A test that looks for an entry it logged reads with `readLogs()` from `tests/fixtures/logs.ts`, not `getLogPath()`: an entry logged just before local midnight stays in that day's file. A test of the log writer itself names today's file, so it pins the clock with `t.mock.timers`, mocking only `Date`.

Set **both `HOME` and `USERPROFILE`**, and `CODEX_HOME` and `CLAUDE_CONFIG_DIR` for anything that can write client settings (a spawned relay gets its own, under its home). Node reads `USERPROFILE` on Windows, and CI runs `windows-latest`, so setting only `HOME` leaves the redirect silently ineffective there. Without this the suite writes into the developer's live `~/.copilot-relay/logs` on every run.

Integration tests mock upstream Copilot. They must never call the real service.

**Diagnosing regressions:** Reproduce the failure with the smallest input that shows it. Compare the same input on a known-good revision and the failing revision, then trace the first difference that explains what the caller sees. Add a regression test that fails before the fix and passes after it.

## Public API

Claude Code-compatible routes plus the Responses route Codex uses: `POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models`, `GET /healthz`, `GET|HEAD /api/hello`, and `POST /v1/responses` (Codex CLI and the Codex app; a passthrough to Copilot `/responses` that changes only the fields Copilot rejects, or a translation to native Messages for Claude models, see `wiki/EN-Codex.md`). Unknown routes return 500 and log the payload for later compatibility work. Do not add routes outside this surface without a deliberate product decision. `/api/hello` is Claude Code's reachability probe, answered statically by `src/server.ts` — the client sends it, so it is part of the surface rather than scaffolding to remove.

**`/healthz`, `/v1/models`, and `/api/hello` prove nothing about upstream.** The first and third are static handlers; the second maps config and never contacts Copilot. A relay whose token expired an hour ago passes all three. Only `POST /v1/messages` and `POST /v1/responses` exercise token refresh and a real Copilot call — that is why `copilot-relay status --deep` exists and why the cheap checks are not enough on their own.

**`status` and `stop` ask different questions, and must detect differently.** `status` uses `findRelayOnPort` — pid file when its port matches, else the port-listener check, never the global process scan. `stop` uses `findRelayProcessIds`, which does scan globally, because cleaning up strays on any port is the point. Do not "unify" these: giving `status` the global scan makes it report a relay on a port nothing is listening on (#33), and scoping `stop` would leave strays behind.

Whatever `status` reports, pid and address must come from the same record. Pairing a pid found one way with an address taken from another is how #33 printed a live pid next to a dead port.

**Exit codes are a contract.** `0` requires a live process *and* a passing health probe; `1` is no relay; `2` is running but not usable. Printing `FAILED` while exiting `0` makes every scripted caller treat a broken relay as fine (#34).

**`server.close()` alone does not shut down.** It waits for existing connections, and an idle Claude Code keep-alive socket never finishes on its own — so shutdown hangs until `stop` escalates to `SIGKILL`, which skips pid-file cleanup and severs streams anyway (#35). The handler must call `closeIdleConnections()` immediately and `closeAllConnections()` after a grace period shorter than `stopProcess`'s 5s timeout.

Model IDs are Copilot upstream IDs. Verify against the live `/models` endpoint rather than assuming a name exists.

Never log token values.

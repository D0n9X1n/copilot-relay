# Development

[中文](ZH-Development.md)

Setup, checks, and the workflow every change goes through. For the design map see
[Architecture](EN-Architecture.md); for the mechanics and invariants see
[Internals](EN-Internals.md).

## Goal and scope

`copilot-relay` is just another relay for Claude Code and Codex to use a GitHub
Copilot subscription. The public API serves Claude Code and Codex:

- `POST /v1/messages`
- `POST /v1/messages/count_tokens`
- `GET /v1/models`
- `GET /healthz`
- `GET|HEAD /api/hello`
- `POST /v1/responses` (Codex CLI and the Codex app)

The relay may call Copilot `/chat/completions`, `/responses` or native `/v1/messages`
internally. `POST /v1/responses` is the one public OpenAI-compatible route, added for
Codex; do not expand the public surface further without a product decision. Unknown admitted routes return `500` with bounded
compatibility diagnostics. Host/Origin/JSON admission is not network authentication;
keep real listeners on loopback. See [Architecture](EN-Architecture.md).

## Setup and checks

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run test:unit
npm run test:integration
npm run build
```

Use the committed `package-lock.json`; CI/release installs use `npm ci`, not an
unlocked dependency resolution. Keep root package and lockfile versions aligned.

`npm test` runs the unit and integration suites together. Tests use Node's
built-in runner via `tsx`, with `scripts/test-bootstrap.mjs` preloaded first to
isolate `HOME`, `USERPROFILE`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and temporary paths **before any source import**.
Focused tests must retain that preload; see [Internals](EN-Internals.md).
Release-note tests also require Git and Python
3.12 or newer (`python3` on POSIX, `python` on Windows, or the executable named by
`PYTHON`). They use temporary Git repositories and mocked GitHub metadata, never
live GitHub API calls. CI provisions Python 3.12 on all six legs. Python is a
development/release dependency only, not a requirement for running the relay.

Offline release-pipeline tests also need Bash, `jq`, `mkdir`, `cp`, `mktemp`, `rm`,
`basename`, `cmp`, `grep`, and a `tar` that reads archives from standard input on
PATH. Git Bash supplies the shell and Unix utilities on Windows; install `jq`
separately if absent. Both Windows' BSD tar and Git's GNU tar are supported:
`package-smoke.mjs` lists and extracts the same checksummed bytes through stdin,
with the extraction directory set as the child working directory rather than a
Windows drive-qualified archive argument.

Release provenance capture retains output caps and timeouts. On Windows, a child
that has exited with both captured pipes fully drained does not invoke `taskkill`;
exceptions and unfinished captures still perform best-effort tree cleanup.
Detached descendants that close the captured pipes are not guaranteed to be
reaped. POSIX still cleans up the process group; descendants that create a new
session with `setsid` can escape that group.

Prefer unit tests for pure logic — config validation, model routing, token-count
heuristics, Claude/Copilot protocol edge cases. Use integration tests only when
Hono routing or mocked upstream behavior is part of the contract.

Integration tests mock the upstream GitHub Copilot API with a local HTTP server.
They must never call real Copilot services.

## Supported runtimes and CI

`package.json` requires Node `>=22`. CI (`.github/workflows/ci.yml`) runs a
matrix of **Node 22 and 26** across **`ubuntu-latest`, `macos-latest`, and
`windows-latest`** — six legs, all of which must be green:

- install locked dependencies with `npm ci`
- typecheck
- unit tests
- integration tests
- build

Windows is not decorative. It is why any suite touching the config or log path
must set both `HOME` and `USERPROFILE`; see the testing section of
[Internals](EN-Internals.md).

## CLI lifecycle

```sh
copilot-relay auth
copilot-relay start
copilot-relay status
copilot-relay restart
copilot-relay stop
```

`status` and `stop` detect a running relay differently and deliberately so —
`status` is scoped to a port, `stop` scans globally. The reasoning, and the exit
code contract, are in [Internals](EN-Internals.md).

## Workflow: milestone → issue → PR → release

This is the standard for all work. Nothing lands on `main` without an issue and a
PR.

1. **Milestone first.** Titled exactly like the release tag it ships in
   (`v0.2.4`). Create it before the issues that target it.
2. **Issue.** Every change gets one, on the milestone. Labels: `bug`,
   `enhancement`, `documentation`, `question`.
3. **PR.** Branch off `main`, `Closes #N` in the commit body so the issue
   auto-closes on merge. Put the PR on the milestone too. Fill in
   `.github/pull_request_template.md`. Merge commit, delete the branch — the
   remote keeps only `main` plus active branches.
4. **Release.** Bump `package.json`, commit as `Release vX.Y.Z`, tag, push. Close
   the milestone.

Some history predates this — `v0.2.2` shipped by direct push and has no PR — but
it is the rule going forward.

### Required post-merge cleanup

A merged PR is not complete until its inactive feature branches and temporary
worktrees are cleaned up, or preserved exceptions are explicitly reported.

1. Confirm the PR is merged and fetch the current base branch. Check
   `git status --short`, `git worktree list --porcelain`, and branch ancestry;
   a branch's age or name does not prove its work was merged.
2. Check which sessions own the worktrees and locks. Never remove an active
   worktree or clear another session's lock merely to make cleanup succeed.
3. Switch away from the merged feature branch only in a checkout you own.
   Remove clean, inactive worktrees before deleting their local branches with
   `git branch -d`. Use ordinary `git worktree remove`, not forced removal.
4. Delete the confirmed merged remote branch if it remains, then run
   `git fetch --prune origin`. Keep `main` and genuinely active branches.
5. Report the final working-tree status, remaining branches/worktrees, and any
   preserved exceptions. Remove only disposable build outputs, never credentials,
   runtime state, or another session's files.

Uncommitted changes or unique commits block ordinary deletion. Preserve them in
place, or create and verify a private recovery archive before an explicitly
agreed stale-work cleanup. Do not use forced deletion to bypass these checks.

`git branch -d` relies on ancestry and can refuse a squash/rebase-merged branch.
For that case only, `git branch -D` is permitted after confirming all of these:

- The PR is merged and its merge result is reachable from the current base.
- The local branch tip exactly matches the PR's head commit recorded at merge,
  not the resulting squash/rebase commit. Extra or rewritten local commits mean
  preserve the branch, even when the original PR diff landed.
- All changes from that recorded PR head landed. `git cherry -v main <branch>`
  with no `+` entries confirms per-commit patch equivalence; a multi-commit squash
  may still show `+`, so compare the complete PR diff with its squash commit.

Recheck each branch tip immediately before deletion, including the remote tip;
if it changed or the recorded PR head/equivalence cannot be verified, preserve it.
Never infer safety from a PR being closed, or use this exception to force-remove
a dirty or active worktree.

### Milestone membership

Membership is decided by **commit ancestry, not close dates**. Use
`git tag --contains <merge-sha>` and take the earliest tag. Close timestamps are
misleading: an issue closed minutes after a tag ships in the *next* release, and
three issues were assigned wrongly this way before being corrected.

Items closed `wontfix` / `NOT_PLANNED` get **no milestone** — they shipped
nothing, and attaching them misrepresents the release.

## Releasing

**Pushing a tag is irreversible.** `.github/workflows/publish.yml` fires on a
`v[0-9]+.[0-9]+.[0-9]+*` tag and publishes to **npm** and **GitHub Packages**. npm
cannot be meaningfully unpublished. There is no dry run.

Stable releases use `vX.Y.Z`; prereleases use a matching SemVer prerelease tag,
such as `vX.Y.Z-rc.N`. Create one annotated version tag on the verified merge
commit. Do not create codename or prefixed tags such as `apollo-…`, or a second
tag beside it.

The workflow first requires the tagged commit to be on `main` with a successful
`main` CI run for that exact commit. It then validates the tag's committed
package/lockfile versions, builds one locked candidate artifact, and gates all
three publishing jobs on six source-test **and packed-artifact smoke** legs.
`validate` refuses a tag that moved after the provenance check. The two registry
publishers then publish the validated commit's tested bytes and do not read the
tag again. The GitHub release compares both the checked-out tag and the exact
tag ref on the remote with the validated commit: before it renders the notes,
just before each create, upload and edit, and after the last write. A tag that
moved, or could not be read, stops the job and fails it. It never deletes a
release: an unreadable tag is not proof of a move, and the release at the tag
may no longer be the one the job wrote. A failure after a write means a person
checks the release; it does not undo the registry publishes. Repository tag
protection that forbids moving `v*` tags closes the last gap, between a check
and the write after it. Run the full local gate on the exact tree being tagged anyway: CI passing on the PR is
not the same tree as the release commit.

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
python3 scripts/release-notes.py --preview "$sha" <previous-tag>   # read the notes first
gh issue list --state open && gh pr list --state open   # both must be empty
git tag -a vX.Y.Z -m "vX.Y.Z" "$sha" && git push origin vX.Y.Z   # ← point of no return
```

Leave nothing open at release: before tagging, no issue and no pull request may
be open. Tag the same merge SHA you previewed and checked, not an implicit `HEAD`
that another merge may have moved.

`npm version ... --no-git-tag-version` must update both `package.json` and
`package-lock.json`; include both in the release commit. Then verify all publish
jobs and actual availability (`npm view copilot-relay version` and
`gh release view vX.Y.Z`) before closing the milestone.

### Immutable candidate gate

`.github/workflows/publish.yml` resolves the release tag to one commit and checks
its package version against the committed lockfile. `candidates` performs one
`npm ci` and build, packs the npm tarball with scripts disabled, and derives the
GitHub Packages tarball by changing only the scoped package name while keeping
`dist` identical. Both tarballs and their `SHA256SUMS` enter one workflow artifact.

All **Node 22/26 × Linux/macOS/Windows** legs run source typecheck/unit/integration/
build and download those exact candidates. `scripts/package-smoke.mjs` checks
checksums, package name/version, then runs only packed JavaScript in an isolated
home with production dependencies from that leg's lockfile install. It exercises
help, the running version, exact token counts from two bundled tokenizers (which
`start` loads before its server listens) and both translated model routes against a guarded
local mock. It checks the ordered defaults in the packed template, asserts startup
probes only the first model and compares isolated client profiles before and after serving. It cannot call real Copilot or the installed relay, and it cleans up
only its own child, sockets and temporary files.

Publish jobs verify and publish the already-gated tarball bytes with scripts
disabled: no publish-time rebuild or version rewrite. On rerun, a registry version
is skipped only if its `dist.integrity` matches the candidate. Different integrity
or a lookup failure other than a confirmed missing version aborts publication.
Existing GitHub Release assets are downloaded and byte-compared; missing assets
may be added, differing assets are never clobbered. A rerun is not permission to
replace immutable artifacts. Release notes may still be updated separately.

### Release-note generation

`scripts/release-notes.py` follows SonicTerm's deterministic release-message
format: Downloads, Resolved issues, optional Manually closed issues (unverified
release linkage), Changes since the previous tag, and Verification. It reuses
SonicTerm's `scripts/release-issues.py` provenance collector; the upstream MIT
notice is preserved in `scripts/LICENSE-SonicTerm`.

The base is the previous reachable tag from the release commit's parent, not the
highest version number. Issue candidates come from closing keywords and associated
PRs across the exact base-exclusive/head-inclusive range, including merge commits.
Only closure events tied to active, in-range commits or merged PRs enter Resolved
issues; deduplication and canonical reverts prevent claiming previously shipped or
reverted fixes. Manual closures are disclosed separately, not treated as proof.
Displayed changes are one line per change that landed on `main`, newest first.
The generator walks the first-parent history of the release range: a pull-request
merge commit shows the PR title (the first line of the merge body) and `#N`, and a
commit pushed directly to `main` shows its subject and short hash. Commits inside a
pull request, including "Merge main into …" commits in its branch, are not listed.
Write PR titles for release readers.

Generation requires complete Git history, GitHub CLI authentication with issue/PR
read access, a tag matching that commit's package version, and the npm tarball plus
matching `SHA256SUMS`. Missing history/assets, ambiguous provenance, or failed API
lookups fail before any notes are emitted. `PREVIOUS_TAG` may select an explicit
ancestor base; `RELEASE_FIRST=1` is the explicit first-release opt-in and cannot be
combined with `PREVIOUS_TAG`.

A release can add hand-written sections, such as breaking changes or measurements,
in `release-notes/<tag>.md`. The generator reads that file from the tagged commit,
never the checkout, and appends it after Verification, so every rerun of the
workflow reproduces the same body. Commit it in the feature PR, where it is
reviewed like any other file.

The publish workflow generates notes before creating or updating the GitHub
Release. This does not gate the parallel npm/GitHub Packages jobs: verify all
publish jobs, not just package availability. Running the generator alone never
creates a tag or publishes a package. Its offline tests run under `npm run test:unit`.

Before tagging, preview the notes for the exact merge commit:
`python3 scripts/release-notes.py --preview <merge-sha> <previous-tag>`. It prints
Resolved issues and Changes since that tag, without a tag or assets.

The GitHub Release is titled `copilot-relay vX.Y.Z`, matching the notes heading. A
prerelease tag (one with a hyphen, such as `v1.2.0-rc.1`) publishes to npm's `next`
dist-tag on both registries and creates a GitHub prerelease, so it never becomes
`latest`.

### Publishing details

- `0.0.x` versions were used for registry publishing smoke tests; they are still real, irreversible publications. Use offline candidate smoke tests for development.
- Pushing a `vX.Y.Z` tag creates or updates the GitHub Release and uploads the npm
  tarball plus `SHA256SUMS`.
- npm publish uses npm Trusted Publishing with GitHub Actions OIDC, so it
  requires `id-token: write` in the workflow instead of `NPM_TOKEN`.
- Configure npm's trusted publisher for repository `D0n9X1n/copilot-relay` and
  workflow filename `publish.yml`; npm matches these fields exactly.
- GitHub Packages publish uses `GITHUB_TOKEN`.
- The GitHub package is published as `@<owner>/copilot-relay`.

## Documentation

`wiki/` is the **only** in-repo documentation tree and the source for the GitHub
Wiki tab. `.github/workflows/publish-wiki.yml` publishes relevant changes on
`main`. It runs `scripts/publish-wiki.py build wiki wiki-repo`, renaming
`README.md` to `Home.md` and rewriting flat internal `.md` link destinations
(including links back to `README.md`). Inline code, fenced code, external URLs,
and same-page anchors are preserved. The workflow and tests run this same script,
not independent regular-expression copies.

Rules that keep publishing correct:

- **Flat only.** The script accepts only top-level `.md` pages and rejects
  subdirectories and symlinks; it preserves the destination's `.git` metadata
  and non-page files, and removes only stale top-level `.md` files.
- **Source links keep `.md`** — `](EN-Internals.md)` — so they resolve when
  browsing the folder in the repo. The workflow strips the extension for the tab.
- **No cross-page anchors.** An actual link like `](EN-Internals.md#section)`
  is rejected before publishing; the transform does not rewrite it. Same-page
  `#anchor` links and examples inside code are fine.
- **English and 中文 stay synchronized.** Every `EN-` page has a `ZH-`
  counterpart with matching structure.
- **The sidebar links every page.** `wiki/_Sidebar.md` is the one page with no
  `EN-`/`ZH-` pair and the only underscore page the publisher accepts; GitHub
  shows it beside every page. It has an English group, open, and a 中文 group,
  folded, and each links Home and every page of its language exactly once. A new
  or renamed page goes into both groups in the same change.

**One-way.** Edits made in the wiki tab's browser editor are overwritten on the
next publish. Change `wiki/`.

The wiki used to be a separate repo, outside the PR surface. #21 changed the log
filename in v0.2.3, the wiki was not updated, and 30 stale log paths survived two
releases before #29 caught them — every documented `tail` and `grep` silently
matching nothing. In-repo, that change and its doc update land in the same
review. Treat a user-visible path, flag, or command change as incomplete until
`wiki/` reflects it.

### The README screenshot

`npm run screenshot` regenerates `.github/assets/models.svg` with a fixed synthetic catalog and the same table and selection-guide renderers as `copilot-relay models`. It does not launch a CLI, read credentials, or contact the network. The prices and windows are examples, not current quotes. Regenerate the asset with changes to the listing.

### Verifying a wiki change

A merged doc change is not done until the publish workflow succeeded **and** the
live tab shows it:

```sh
gh run list --workflow=publish-wiki.yml --limit 1
gh run view <run-id> --log

git clone https://github.com/D0n9X1n/copilot-relay.wiki.git /tmp/relay-wiki
ls /tmp/relay-wiki                       # Home.md present, tree flat
python3 scripts/publish-wiki.py verify /tmp/relay-wiki
```

Run the verifier from the code checkout. It examines link destinations outside
code, checks `Home.md`, flatness, and target existence, and exits nonzero for an
internal `.md` link left in published prose. It does not flag literal examples
or its own documented command. For an offline preview, build into a separate,
empty temporary folder, then run `verify` on that folder. A nonempty destination
must already be a wiki checkout or build; never use the source folder as the
destination.

Run the offline publisher and structural checks before review:

```sh
python3 scripts/publish-wiki_tests.py
node --import ./scripts/test-bootstrap.mjs --import tsx --test tests/unit/wiki-docs.test.ts
```

Keep flow diagrams in Mermaid, with roughly twelve nodes or fewer per diagram.
Render locally only if a renderer is already installed; do not install one or
upload private source just for a preview. Structural tests do not prove rendering.
After publication, open the tab and click through EN and ZH navigation from `Home`,
and check that Mermaid diagrams render in both languages. An offline check is
not a claim the live wiki was published or verified.

## Structural tests for documentation

`tests/unit/wiki-docs.test.ts` enforces the rules above mechanically: `docs/` is
absent, `wiki/` is flat, `EN-`/`ZH-` pairs match, every relative link resolves,
no cross-page anchor link exists, the publish transform leaves no broken link,
no tracked file references the removed `docs/` tree, and each Commands page has a
section for every command `src/main.ts` registers, naming its options and
arguments. `tests/unit/wiki-sidebar.test.ts` checks the sidebar: its two groups in
order, English open and 中文 folded, and each page linked once in its group.

It invokes the production publisher on the real wiki and also runs
`scripts/publish-wiki_tests.py`: offline fixtures for navigation, code spans,
backtick/tilde fences, external URLs, verification, and safe flat-directory
replacement. These tests use temporary folders and isolated `HOME` and
`USERPROFILE`, without importing the relay or contacting Copilot.

They run in the normal unit suite. A documentation change that breaks publishing
fails CI rather than the wiki tab.

## Code style

Write for the next human reader. `tests/unit/code-style.test.ts` enforces the
mechanical rules below on every script under `src/`, `tests/` and `scripts/`, plus
root config files. It runs in the normal unit suite, so a violation fails CI with
its `file:line`. The check parses source with the TypeScript compiler API the
project already uses, so it adds no linter dependency.

| Enforced rule | Closest ESLint rule |
| --- | --- |
| Every `if`, `else`, `for`, `while` and `do` body is a braced block; only `else if` is exempt | `curly: "all"` |
| Contents never share a line with the `{` or `}` of a non-empty block or a `switch`, class, interface or enum body — no `if (x) { return }` | `@stylistic/brace-style: "1tbs"` |
| `else`, `catch` and `finally` continue the line that closes the previous block | `@stylistic/brace-style: "1tbs"` |
| One statement per line — no `a(); b()` | `@stylistic/max-statements-per-line` |
| A blank line follows each multi-line block statement (`if`, loop, `try`, `switch`, function) | `@stylistic/padding-line-between-statements` (`multiline-block-like`) |
| No blank line directly after `{` or before `}` of a non-empty block or body | `@stylistic/padded-blocks: "never"` |
| At most one blank line in a row outside string and template literals; Python keeps PEP 8's two around top-level definitions | `@stylistic/no-multiple-empty-lines` with `max: 1` |
| No ternary inside a ternary's branch — use `if`/`else`, an early return or a lookup | `no-nested-ternary` |
| `===` and `!==`; `== null` only to match both `null` and `undefined` | `eqeqeq` with `null: "ignore"` |
| `const` or `let` with one variable per declaration; loop headers excepted | `no-var`, `one-var: "never"` |
| Python: no compound one-line statements, `case` clauses included, and no `;` separators | PEP 8 (pycodestyle E701–E704) |
| Comments and strings, test names included, cite no issue or PR: no `#N`, `name#N` or `owner/repo#N`; no `issue`, `PR`, `pull request` or `GH` followed by a number (after a space, `#`, `:`, `-`, `no.` or `number`); no path to an issue, pull request or merge request page. Code outside comments and strings is not read. A template literal or f-string is read whole, without the code in its fields, so a link continues across a field; a string inside a field is read on its own. Python reads f-strings from 3.12; up to 3.11 an f-string is one token, so its text is not checked. Other links, HTML entities, and a 3-, 4-, 6- or 8-digit color that fills a string or follows a CSS color property are not citations. Ordinals take no hash. The release scripts' test fixtures, which hold real references as data, are exempt | none (project rule) |

This brace rule is deliberately stricter than the Google, Airbnb and Microsoft
guides, which each allow some brace-less one-line bodies. It matches ESLint's
`curly` default and [CERT C EXP19-C](https://wiki.sei.cmu.edu/confluence/display/c/EXP19-C.+Use+braces+for+the+body+of+an+if%2C+for%2C+or+while+statement):
without braces, a line added under a one-statement body looks conditional but
always runs. That is the shape of Apple's 2014 `goto fail` TLS bug, which CERT
blames "in large part" on not following this recommendation. Adam Langley's
[write-up](https://www.imperialviolet.org/2014/02/22/applebug.html) is more
cautious, because indentation can mislead with braces too: braces remove one easy
mistake, not every misleading layout.

Reviewed rather than enforced:

- Blank lines separate the logical steps of a function, not only blocks.
- Names say what a value is or does; booleans read as predicates; no unexplained
  abbreviations. Renames never change public API, config keys, error codes or
  wire fields.
- Comments state how the code works and why — an invariant, ordering constraint or
  non-obvious reason — not what the next line already says. Fix stale comments
  instead of adding more.
- Code states how it works today, never its history: no story of how a bug was
  found. That history belongs in commit messages, PR descriptions and the wiki.
- Prefer guard clauses to deep nesting.
- Tests separate arrange, act and assert with blank lines; fixtures do not hide
  the behavior under test.

Keep formatting-only commits apart from renames and logic changes, so a reviewer
can confirm the formatting commit compiles to the same program.

## Configuration-first rule

Prefer config over hardcoded behavior. If a behavior can reasonably vary per
user, add it to `config.default.yaml` and reflect the new key in the README and
in [Configuration](EN-Configuration.md) in **both** languages.

`readAppConfig()` preserves the original document and appends only absent keys;
shipped default changes do not migrate saved values. Snapshot/atomic writes must
preserve symlinks and detect observed concurrent edits. The watcher is read-only
and rejects partial documents, retaining the last valid settings. Do not reintroduce
default migrations; see [Internals](EN-Internals.md).

`claudeUpstreamApi` defaults to `auto`. Tests that exercise the translated chat
route set `claudeUpstreamApi: "chat-completions"` themselves instead of relying on
the default. Native protocol correctness and signed-history tests do not explain
historical refusals. Preserve the evidence and limitations, including the 2026-12-07
matched benchmark, in [Internals](EN-Internals.md).

## Logging rules

| Level | Logs |
| --- | --- |
| `error` | Startup, preflight, request, token refresh, and upstream failures |
| `info` | Errors plus startup/preflight status, request IDs, model/effort summaries, upstream lifecycle, HTTP codes and separate completion/cache outcomes |
| `debug` | Info plus timing/capture-path logs and private raw observed-body captures; no routine payload-object dumps |

Any other `logLevel` value is invalid and must fail startup. Separately,
`captureFailures: true` (default) temporarily records every admitted `/v1/*` POST,
then retains failure/indeterminate captures under `failures/` and deletes clean
complete requests after settlement. `false` disables that mode, not debug's
all-request capture under `captures/`. Both use `logRetentionDays`; there is no
total disk quota, and deletion is not secure erasure.

Keep model/effort metadata at `info`; native requests also identify their API.
Report completion/refusal/truncation and cache usage separately from HTTP 200.
Do not promote bounded error-context logs into purported byte-exact recordings.
Only the separate capture channel stores raw observed bodies. Routine debug logs
report timing and capture paths; remaining request/response context is bounded
error logging, not a second full-payload dump. Examples and privacy rules are in
[Logs and troubleshooting](EN-Logging-Troubleshooting.md).

Exclude auth headers/token state from capture metadata. Raw prompts/tool results
can still contain secrets and **must never be shared wholesale**. Capture overload
or failure must be explicitly incomplete; offline replay must not open a socket
or touch credentials/config. Keep the safety and diagnostic contracts in
[Internals](EN-Internals.md) and [Logs and troubleshooting](EN-Logging-Troubleshooting.md).
The one-line and rotation invariants are not stylistic — do not simplify them away.

## Things intentionally removed

Do not reintroduce these without a product decision:

- public `/v1/chat/completions`
- public `/v1/embeddings`
- `/usage`
- Codex support
- Automatic model-selection mode (not the `claudeUpstreamApi: auto` protocol selector)
- rate limiting
- Bun-only scripts
- `configVersion` migration machinery (removed in #26)

Model IDs are Copilot upstream IDs. Verify against the live `/models` endpoint
rather than assuming a name exists.

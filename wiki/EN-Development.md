# Development

[中文](ZH-Development.md)

Setup, checks, and the workflow every change goes through. The design is in
[Architecture](EN-Architecture.md), and the rules a change could break are in
[Internals](EN-Internals.md).

## Setup and checks

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run test:unit
npm run test:integration
npm run build
```

Install with `npm ci`, so the committed `package-lock.json` decides the versions. `npm test` runs
both suites.

The tests also need these tools on `PATH`:

- Python 3.12 or newer, for the wiki and code-style tests. It is `python3`, `python` on Windows, or
  the program that `PYTHON` names. The relay itself needs no Python.
- Git, Bash, `tar`, `jq` and the usual Unix tools, for the release tests. On Windows, Git Bash has
  all of them except `jq`.

Run one test file with the same preload the npm scripts use. It gives the process a private home and
temporary folder **before any source is imported**, so a test cannot touch your real settings:

```sh
node --import ./scripts/test-bootstrap.mjs --import tsx --test tests/unit/wiki-docs.test.ts
```

To run one test by name:

```sh
node --import ./scripts/test-bootstrap.mjs --import tsx --test --test-name-pattern="wiki/ is flat" tests/unit/wiki-docs.test.ts
```

Use a unit test for logic, and an integration test only when the server or the mocked upstream is
part of what you check. No test may call the real Copilot or GitHub. Test rules, such as how to
redirect the home folder and read logs, are in [Internals](EN-Internals.md).

## Supported runtimes and CI

`package.json` requires Node `>=26`. `.github/workflows/ci.yml` runs **Node 26** on
**`ubuntu-latest`, `macos-latest` and `windows-latest`**. All three legs must pass: install,
typecheck, unit tests, integration tests, build.

## Workflow: milestone → issue → PR → release

Nothing lands on `main` without an issue and a PR.

1. **Milestone.** Its title is exactly the release tag it ships in, such as `v1.2.0`. Create it
   first.
2. **Issue.** Every change has one, on the milestone. Labels: `bug`, `enhancement`, `documentation`,
   `question`.
3. **PR.** Branch off `main`. Put `Closes #N` in the commit body, so the merge closes the issue. Put
   the PR on the milestone and fill in `.github/pull_request_template.md`. Use a merge commit and
   delete the branch.
4. **Release.** See [Releasing](#releasing). Close the milestone when it has shipped.

### Required post-merge cleanup

A PR is not complete until its inactive branches and worktrees are gone, or you have reported why
one stays.

1. Confirm that the PR is merged and fetch the base branch. Check `git status --short`,
   `git worktree list --porcelain` and the branch's ancestry. A name or an age does not prove that
   work was merged.
2. Check which session owns each worktree and lock. Never remove an active worktree or another
   session's lock.
3. Leave the merged branch only in a checkout you own. Remove clean, inactive worktrees with plain
   `git worktree remove`, then delete their branches with `git branch -d`.
4. Delete the merged remote branch if it remains, then run `git fetch --prune origin`. Keep `main`
   and active branches.
5. Report the final status, what remains and why. Remove only build output that can be made again,
   never credentials, runtime state or another session's files.

Uncommitted changes or unique commits stay where they are. Before an agreed cleanup of stale work,
make and check a private archive first. Never force a deletion to get past these checks.

`git branch -d` can refuse a squash- or rebase-merged branch. Only then, `git branch -D` is allowed,
after all of these hold:

- The PR is merged, and its result is reachable from the current base.
- The local branch tip is exactly the PR head recorded at merge. If you have extra or rewritten
  commits, keep the branch.
- Every change of that head has landed. `git cherry -v main <branch>` without a `+` line proves it.
  After a multi-commit squash it can still show `+`; then compare the whole PR diff with the squash
  commit.

Check each local and remote tip again right before you delete it. If it moved, or you cannot verify
it, keep it. A closed PR is not proof of a merge.

### Milestone membership

**Commit ancestry decides membership, not close dates.** Run `git tag --contains <merge-sha>` and
take the earliest tag. An issue closed minutes after a tag ships in the *next* release. Items closed
as `wontfix` or `NOT_PLANNED` get no milestone, because they shipped nothing.

## Work with the Copilot cloud agent

An issue can become a pull request without a local machine:

1. Write the issue with the wanted result and how to check it, and put it on the milestone. Keep it
   small: a session stops after 59 minutes.
2. Assign it to yourself. `.github/workflows/assign-copilot.yml` hands it to Copilot, but only when
   the owner assigns an issue to themself. Read an issue from someone else before you assign it.
3. Copilot writes the change and its tests, runs the checks on Linux and opens a draft PR from its
   own `copilot/` branch. It asks open questions in that PR. Its rules are in `CLAUDE.md`.
4. Read the diff, above all under `.github/workflows/`, then select **Approve and run workflows** so
   CI runs.
5. Answer or ask for changes in a PR comment that starts with `@copilot`. Copilot does not see issue comments
   added after the assignment.
6. Put the PR on the milestone, mark it ready and merge it when all three CI legs pass. Copilot
   cannot merge, tag or release.

If the issue shows no Copilot assignee, open the **Hand issue to Copilot** run in the Actions tab. It
fails when the token is missing or expired, or when GitHub did not assign Copilot. After a fix, rerun
it or assign the issue again.

`.github/workflows/copilot-setup-steps.yml` installs the tools of the Linux CI leg before each
session. If a step fails, Copilot still starts, without the rest.

### One-time setup

1. The `copilot-assign` environment allows only the `main` branch. This keeps the token away from
   workflows that an agent changes on its own branch.
2. Create a fine-grained personal access token for this repository only: **Metadata** read, and
   **Actions**, **Contents**, **Issues** and **Pull requests** read and write.
3. Save it in that environment as the secret `COPILOT_ASSIGN_TOKEN`, not as a repository secret.
   Replace it before it expires.
4. Keep **Require approval for workflow runs** on, under Settings → Copilot → Cloud agent. Without
   it, a workflow that Copilot changed runs before you have read it.

## Releasing

**Pushing a tag cannot be undone.** `.github/workflows/publish.yml` starts on a
`v[0-9]+.[0-9]+.[0-9]+*` tag and publishes to **npm** and **GitHub Packages**. There is no dry run,
and npm has no real unpublish.

A stable release is `vX.Y.Z`. A prerelease is `vX.Y.Z-rc.N`. Create one annotated tag on the
verified merge commit, with no prefix or code name, and no second tag beside it.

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

- `npm version` must change both `package.json` and `package-lock.json`. Commit both.
- Run the full gate on the tagged tree even when the PR passed: it is not the same tree.
- Leave nothing open. Before you tag, no issue and no PR may be open.
- Tag the SHA you checked, never `HEAD`, which another merge can move.

Afterwards, check that every publish job passed, then run `npm view copilot-relay version` and
`gh release view vX.Y.Z`, and close the milestone.

### What the workflow checks

| Job | What it does |
| --- | --- |
| `provenance` | Refuses a commit that is not on `main` or has no green `main` CI run of its own |
| `validate` | Refuses a tag that moved, or that does not match the version in both package files |
| `candidates` | Installs and builds once, then packs the npm and GitHub Packages tarballs with `SHA256SUMS`. They differ only in the package name |
| `test` | On all three legs: the full source checks, then `scripts/package-smoke.mjs` on both tarballs |
| `publish-npm`, `publish-github` | Publish exactly the tested bytes, with scripts disabled |
| `github-release` | Creates or updates the GitHub Release with the npm tarball and `SHA256SUMS`. It has no notes, only a link to the wiki |

`scripts/package-smoke.mjs` checks the checksums, then runs only the packed code in a private home
against a local mock. It checks help, version, token counts, both model routes, that startup tests
only the first model, and that no client setting changes. It cannot reach Copilot or an installed
relay.

**A rerun never replaces what is published.** A registry version is skipped only when its
`dist.integrity` matches the candidate; anything else stops the job. Release files that exist are
compared byte by byte, and only missing ones are added.

**The release job watches the tag.** It compares the local and the remote tag with the validated
commit first, before every write and after the last one. A tag that moved or cannot be
read fails the job. It never deletes a release and cannot undo the registry publishes, so a failure
after a write needs a person. A repository rule that forbids moving `v*` tags closes the last gap.

### Publishing details

- A prerelease goes to the `next` dist-tag on both registries and is a GitHub prerelease. It never
  becomes `latest`.
- npm uses Trusted Publishing, so the workflow needs `id-token: write` and no `NPM_TOKEN`. On npm,
  the trusted publisher must be exactly repository `D0n9X1n/copilot-relay` and workflow
  `publish.yml`.
- GitHub Packages uses `GITHUB_TOKEN` and the name `@<owner>/copilot-relay`.
- The publish jobs run side by side, so check every one.

## Documentation

`wiki/` is the **only** documentation in the repository and the source of the GitHub Wiki tab.
`.github/workflows/publish-wiki.yml` publishes it from `main` with `scripts/publish-wiki.py`, which
renames `README.md` to `Home.md` and removes `.md` from links. An edit made in the browser is lost
at the next publish.

- **Flat.** Only top-level `.md` pages. Folders and symlinks are refused.
- **Links keep `.md`**, such as `](EN-Internals.md)`, so they also work in the repository.
- **No link to a heading of another page.** `](EN-Internals.md#section)` is refused. A same-page
  `#anchor` is fine.
- **English and 中文 match.** Every `EN-` page has a `ZH-` page with the same structure and facts,
  changed in the same commit.
- **The sidebar links every page once per language.** Add a new page to both groups of
  `wiki/_Sidebar.md`.
- **Diagrams use Mermaid**, with about twelve nodes at most.

A change to a path, option or command that users see is not finished until `wiki/` shows it.

`tests/unit/wiki-docs.test.ts` and `tests/unit/wiki-sidebar.test.ts` enforce these rules in the unit
suite. They also fail when a Commands page misses a command or an option. Check the publisher itself
with `python3 scripts/publish-wiki_tests.py`. For an offline preview, build into an empty folder
with `publish-wiki.py build wiki <folder>`, then run `verify` on it.

After the merge, check the workflow and the live tab:

```sh
gh run list --workflow=publish-wiki.yml --limit 1
gh run view <run-id> --log

git clone https://github.com/D0n9X1n/copilot-relay.wiki.git /tmp/relay-wiki
ls /tmp/relay-wiki                       # Home.md present, tree flat
python3 scripts/publish-wiki.py verify /tmp/relay-wiki
```

Then open the tab, click through both languages from `Home`, and see that the diagrams render. No
offline check proves that.

### The README screenshot

`npm run screenshot` draws `.github/assets/models.svg` from a fixed, made-up catalog with the same
code as `copilot-relay models`. It reads no credentials and no network. Run it when the listing
changes. Its prices are examples.

## Code style

Write for the next human reader. `tests/unit/code-style.test.ts` checks the rules below on every
script under `src/`, `tests/` and `scripts/` and on root config files, and fails with `file:line`.
It uses the TypeScript compiler the project already has, so there is no linter to install.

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
| Another file names every export in `src` | none (project rule) |
| Comments and strings, test names included, cite no issue or PR | none (project rule) |

A citation is `#N`, `name#N` or `owner/repo#N`; `issue`, `PR`, `pull request` or `GH` followed by a
number, also after `#`, `:`, `-`, `no.` or `number`; or a path to an issue, pull request or merge
request page. Only comments and strings are read. A template literal or f-string is read whole,
without the code in its fields, and f-strings are read from Python 3.12 on. Other links, HTML
entities, and a color of 3, 4, 6 or 8 digits that fills a string or follows a CSS color property are
not citations. An ordinal takes no hash.

The brace rule is stricter than the Google, Airbnb and Microsoft guides on purpose. It follows
ESLint's `curly` default and [CERT C
EXP19-C](https://wiki.sei.cmu.edu/confluence/display/c/EXP19-C.+Use+braces+for+the+body+of+an+if%2C+for%2C+or+while+statement):
without braces, a line added under a one-statement body looks conditional but always runs. Apple's
`goto fail` TLS bug had [that shape](https://www.imperialviolet.org/2014/02/22/applebug.html).

A reviewer checks what the test cannot:

- Blank lines separate the logical steps of a function, not only blocks.
- Names say what a value is or does. Booleans read as predicates. No unexplained abbreviations. A
  rename never changes public API, config keys, error codes or wire fields.
- Comments state how the code works and why: an invariant, an order, a reason that is not obvious.
  They do not repeat the next line. Fix a stale comment instead of adding one.
- Code says how it works today, never its history. History belongs in commits, PRs and issues.
- Guard clauses come before deep nesting.
- Tests separate arrange, act and assert with blank lines. Fixtures do not hide the behavior under
  test.

Keep formatting-only commits apart from renames and logic, so a reviewer can confirm that they
compile to the same program.

## Product rules

- **Configuration first.** A behavior that can vary per user is a config key. A new key goes into
  `config.default.yaml`, the README and both [Configuration](EN-Configuration.md) pages.
- **A saved value is the user's.** A changed default reaches new installs only. Do not add
  migrations.
- **Model IDs are Copilot's.** Check a name against the live `/models` list, for example with
  `copilot-relay models`.
- **Tests of the translated Claude route** set `claudeUpstreamApi: "chat-completions"` themselves,
  because the default is `auto`.
- **Logs never hold tokens, and what they show of a body is cut short.** `error` has failures,
  `info` adds one-line summaries, and `debug` adds timing and capture paths. Only captures store
  whole bodies, apart from the log. Keep one entry on one line, and the date in the file name; see
  [Internals](EN-Internals.md).

These were left out on purpose. Do not add one without a product decision: public
`/v1/chat/completions` or `/v1/embeddings`, a `/usage` route, automatic model choice, rate limiting,
Bun-only scripts, and config migrations.

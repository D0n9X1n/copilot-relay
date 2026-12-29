# Repository instructions

Read [CLAUDE.md](CLAUDE.md) before changing or reviewing this repository. It is the shared source of project rules for all coding agents.

## Cloud agent

These rules are for the GitHub Copilot cloud agent. They replace the steps in `CLAUDE.md` that need a local clone or the owner's rights.

- **Do:** solve only the assigned issue, on the session's own branch. Add a failing test first, run the four commands under "Tests" in `CLAUDE.md`, update both wiki languages when behavior changes, and fill in the PR template. Put `Closes #N` in the PR body.
- **Ask in the PR.** The agent does not see issue comments added after the assignment. Write the open question in the draft PR and stop there; the owner answers with `@copilot`.
- **Follow up.** When a review, a failed check or a conflict starts a new session on the PR, fix the cause on the same branch, run the four commands again, and answer each review comment with what changed or why nothing did.
- **Leave to the owner:** merging, tags, releases, milestones, labels, repository settings, closing issues by hand, and the post-merge cleanup of a local clone.
- **Say what did not run.** Copilot sessions run on Linux, so macOS and Windows results come only from CI. If a tool is missing, name it in the PR; do not skip or weaken a test.

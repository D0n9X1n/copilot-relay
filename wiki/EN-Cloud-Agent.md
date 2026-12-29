# Cloud agent

[中文](ZH-Cloud-Agent.md)

Assign an issue to yourself on GitHub, and the GitHub Copilot cloud agent writes the change, tests it
and opens a pull request. No local machine is involved. This page shows how to start a
task, how to turn the flow on and what to do when it stops.

```mermaid
flowchart LR
    issue["You assign the issue to yourself"] --> handover["assign-copilot.yml hands it over"]
    handover --> setup["copilot-setup-steps.yml installs the tools"]
    setup --> agent["Copilot writes and tests the change"]
    agent --> pr["Draft pull request"]
    pr --> review["You read it, run CI and merge"]
```

| Part | What it does |
| --- | --- |
| `.github/workflows/assign-copilot.yml` | Hands an issue to Copilot, only when the owner assigns it to themself |
| `.github/workflows/copilot-setup-steps.yml` | Installs the tools of the Linux CI leg before each session |
| Environment `copilot-assign` | Holds the token, and admits only the `main` branch |
| Secret `COPILOT_ASSIGN_TOKEN` | Lets the workflow assign Copilot in your name |
| `CLAUDE.md`, "Cloud agent" | The rules Copilot follows here |

## Start a task

You can do all of this on github.com or in the GitHub mobile app. The flow must be
[turned on](#turn-it-on) once first.

### From your own idea

1. Open a [new issue](https://github.com/D0n9X1n/copilot-relay/issues/new/choose). Say what you want,
   and how to check that it works. Keep it small: a session stops after 59 minutes.
2. Put it on the milestone and add a label.
3. Under **Assignees**, choose yourself. This starts the flow, also when you do it while you create
   the issue.

A good issue is short and can be checked:

```text
Wanted: `copilot-relay logs` prints a clear message when there is no log file.
Check: run it in an empty home folder. It prints the message and exits with code 1.
Add a test. Update both Commands pages.
```

### From someone else's issue

Nothing starts until **you** assign the issue to **yourself**, whoever wrote it. If someone else
assigns it to you, the run is skipped before it can read the token, so it uses none of your Copilot
quota. The workflow checks both the assignee and the person who assigned.

1. **Read all of it.** Copilot follows the text of the issue. Look for links, commands or requests that
   have nothing to do with the problem.
2. **Decide.** If something is missing, ask in a comment and wait. If you do not want the change, close
   the issue. If the text is unclear or you do not trust it, write your own issue and link to this one.
3. **Add what Copilot needs** in a comment before you assign: the result you want, limits and how to
   check it. It does not see issue comments added later.
4. Put the issue on the milestone, then choose yourself under **Assignees**.

### After you assign

1. Within a minute, **Copilot** appears next to you in the assignees, and a draft PR opens. Copilot
   works on its own `copilot/` branch and asks open questions in the PR.
2. When it is done, read the diff, above all under `.github/workflows/`. Then select **Approve and run
   workflows** so CI runs.
3. To answer or ask for changes, write a PR comment that starts with `@copilot`.
4. Put the PR on the milestone, mark it ready and merge it when all three CI legs pass. Copilot cannot
   merge, tag or release.

You can also choose **Copilot** itself under **Assignees**. That starts the same work and needs no
token.

## Turn it on

Do this once. You need admin access to the repository, a paid Copilot plan and the
[GitHub CLI](https://cli.github.com).

### 1. Check that Copilot can take issues

```sh
gh api graphql -f query='{repository(owner:"D0n9X1n",name:"copilot-relay"){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:20){nodes{login}}}}' --jq '.data.repository.suggestedActors.nodes[].login'
```

The list must contain `copilot-swe-agent`. If it does not, turn on the Copilot cloud agent for your
account and for this repository in the GitHub settings.

### 2. Create the environment

These commands create `copilot-assign` and allow only `main` to use it. A workflow that an agent
changes on its own branch then cannot read the token.

```sh
gh api -X PUT repos/D0n9X1n/copilot-relay/environments/copilot-assign --input - <<'JSON'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
gh api -X POST repos/D0n9X1n/copilot-relay/environments/copilot-assign/deployment-branch-policies \
  -f name=main -f type=branch
```

### 3. Create the token

Copilot accepts work only from a user's token, so the workflow's own `GITHUB_TOKEN` cannot do this.
Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new):

- **Repository access:** only `copilot-relay`.
- **Permissions:** **Metadata** read; **Actions**, **Contents**, **Issues** and **Pull requests**
  read and write.

The login token of the GitHub CLI also works, but it reaches every repository of your account. Prefer
the fine-grained token.

### 4. Save the token

Run this and paste the token when asked. Save it in the environment, never as a repository secret,
which a workflow on any branch could read.

```sh
gh secret set COPILOT_ASSIGN_TOKEN --env copilot-assign -R D0n9X1n/copilot-relay
```

Run the same command again to replace the token before it expires.

### 5. Keep the approval of workflow runs

Under **Settings → Copilot → Cloud agent**, leave **Require approval for workflow runs** on. Without
it, a workflow that Copilot changed runs before you have read it.

### 6. Try it

Assign a small issue to yourself, then check the run:

```sh
gh run list --workflow assign-copilot.yml --limit 3
```

One run must succeed, and the issue must list **Copilot** next to you. A second, skipped run is
normal: it is the event of Copilot's own assignment.

## When it stops

| What you see | What to do |
| --- | --- |
| The **Hand issue to Copilot** run was skipped and Copilot is not assigned | Someone else assigned the issue to you. If you want the work, remove the assignment and assign yourself |
| The run fails and asks for `GH_TOKEN` | The secret is missing. Do step 4 |
| The run fails with HTTP 401 or 403 | The token expired or lacks a permission. Do steps 3 and 4 |
| The run fails with "GitHub did not assign Copilot" | Do step 1, and check that your Copilot plan has quota left |
| A tool is missing in the session | Read the **Copilot setup steps** run. If a setup step fails, Copilot still starts, without the rest |
| CI does not run on the PR | Select **Approve and run workflows** on the PR |

After a fix, remove your assignment and assign yourself again. To turn the flow off, disable the
**Hand issue to Copilot** workflow in the Actions tab and delete the secret.

The other development rules are in [Development](EN-Development.md).

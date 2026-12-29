import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))

const readWorkflow = (name: string): string =>
  fs.readFileSync(path.join(root, ".github/workflows", name), "utf8").replace(/\r\n/g, "\n")

// Git Bash on Windows, never WSL, as the hosted runner does for `shell: bash`.
const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe")
  : "/bin/bash"

// The fake records each argument on its own line, and applies the script's own --jq filter to a canned reply. The
// first GH_EMPTY calls answer with an empty reply, and calls after the first GH_SUCCEEDING exit with GH_STATUS.
const fakeGh = `#!/bin/bash
printf '%s\\n' "$@" -- >> "$GH_ARGUMENTS"
printf . >> "$GH_ARGUMENTS.calls"
if [ "$GH_STATUS" != 0 ] && [ "$(wc -c < "$GH_ARGUMENTS.calls")" -gt "$GH_SUCCEEDING" ]; then
  exit "$GH_STATUS"
fi
reply="$GH_REPLY"
if [ "$(wc -c < "$GH_ARGUMENTS.calls")" -le "$GH_EMPTY" ]; then
  reply="$GH_EMPTY_REPLY"
fi
while [ $# -gt 0 ] && [ "$1" != --jq ]; do
  shift
done
if [ $# -gt 0 ]; then
  printf '%s' "$reply" | jq -r "$2" | tr -d '\\r'
fi
`

type Assignee = { login: string; type: string }
type Outcome = { status: number | null; stderr: string; calls: string[][] }

const scriptBlock = /^( +)run: \|\n((?:\1 {2}.*\n|\n)+)/gm

const runStep = (step: number, reply: unknown, { status = 0, succeeding = 0, empty = 0, emptyReply = {} as unknown } = {}): Outcome => {
  const block = [...readWorkflow("assign-copilot.yml").matchAll(scriptBlock)][step]
  assert.ok(block, `the hand-over workflow has shell block ${step}`)
  const script = block[2].replace(new RegExp(`^${block[1]}  `, "gm"), "")

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cloud-agent-"))
  try {
    const recorded = path.join(work, "arguments")
    fs.writeFileSync(path.join(work, "gh"), fakeGh, { mode: 0o700 })
    fs.writeFileSync(path.join(work, "step.sh"), script)
    // Bash reads this file first, so the script's waits take no time.
    fs.writeFileSync(path.join(work, "no-wait.sh"), "sleep() { :; }\n")

    const inheritedPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? ""
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"))
    const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "step.sh"], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...environment,
        PATH: `${work}${path.delimiter}${inheritedPath}`,
        BASH_ENV: "./no-wait.sh",
        REPO: "owner/relay",
        ISSUE: "assigned-issue",
        BASE: "main",
        GH_ARGUMENTS: recorded.replace(/\\/g, "/"),
        GH_REPLY: JSON.stringify(reply),
        GH_EMPTY: String(empty),
        GH_EMPTY_REPLY: JSON.stringify(emptyReply),
        GH_STATUS: String(status),
        GH_SUCCEEDING: String(succeeding),
      },
      timeout: 60_000,
    })
    assert.ok(fs.existsSync(recorded), `gh was not called: ${result.stderr}`)
    const calls = fs.readFileSync(recorded, "utf8").replace(/\r/g, "").split("\n--\n").slice(0, -1)
    return { status: result.status, stderr: result.stderr, calls: calls.map((call) => call.split("\n")) }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const runHandover = (assignees: Assignee[], status = 0): Outcome => runStep(0, { assignees }, { status })

const owner: Assignee = { login: "D0n9X1n", type: "User" }
// The assignees endpoint calls the agent a User, and other endpoints call the same account a Bot.
const copilot: Assignee = { login: "Copilot", type: "User" }

test("the hand-over assigns the issue to the Copilot agent on the default branch", () => {
  assert.equal(runHandover([owner, { ...copilot, type: "Bot" }]).status, 0)
  const { status, stderr, calls } = runHandover([owner, copilot])
  assert.equal(status, 0, stderr)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, calls[0].indexOf("--jq")), [
    "api", "--method", "POST", "repos/owner/relay/issues/assigned-issue/assignees",
    "-f", "assignees[]=copilot-swe-agent[bot]",
    "-f", "agent_assignment[target_repo]=owner/relay",
    "-f", "agent_assignment[base_branch]=main",
  ])
})

test("the hand-over fails when GitHub accepts the call without assigning the Copilot agent", () => {
  const otherUser: Assignee = { login: "copilot-helper", type: "User" }
  const otherBot: Assignee = { login: "other-agent", type: "Bot" }
  for (const assignees of [[], [owner], [owner, otherUser], [owner, otherBot]]) {
    const { status, stderr } = runHandover(assignees)
    assert.equal(status, 1, JSON.stringify(assignees))
    assert.match(stderr, /did not assign Copilot/)
  }
})

test("the hand-over fails when the GitHub call fails", () => {
  assert.notEqual(runHandover([owner, copilot], 4).status, 0)
})

type Pull = { id: string; headRefName: string; isCrossRepository: boolean; repository: { nameWithOwner: string } }

const pullsReply = (nodes: Pull[]): unknown => ({
  data: { repository: { issue: { closedByPullRequestsReferences: { nodes } } } },
})

const agentPull: Pull = {
  id: "agent-pull", headRefName: "copilot/fix", isCrossRepository: false, repository: { nameWithOwner: "owner/relay" },
}
const unrelatedPulls: Pull[] = [
  { ...agentPull, id: "other-branch", headRefName: "feat/fix" },
  { ...agentPull, id: "from-a-fork", isCrossRepository: true },
  // A pull request in any repository can say that it closes this issue.
  { ...agentPull, id: "in-another-repository", repository: { nameWithOwner: "stranger/relay" } },
]

test("the follow-up waits for the agent's pull request and lets Copilot fix what blocks it", () => {
  const { status, stderr, calls } = runStep(1, pullsReply([...unrelatedPulls, agentPull]), {
    empty: 2, emptyReply: pullsReply(unrelatedPulls),
  })
  assert.equal(status, 0, stderr)
  assert.equal(calls.length, 4, "two lookups without the pull request, one with it, one call to turn it on")
  assert.ok(calls[2].includes("owner=owner") && calls[2].includes("name=relay") && calls[2].includes("issue=assigned-issue"))

  const change = calls[3].join("\n")
  assert.match(change, /^pull=agent-pull$/m)
  assert.match(change, /enablePullRequestAgentMerge/)
  assert.match(change, /allowedActions: \[FIX_CI, RESOLVE_MERGE_CONFLICTS, RESPOND_TO_REVIEWERS, RESPOND_TO_COPILOT_CODE_REVIEWS\]/)
})

test("the follow-up fails when no pull request of the agent appears", () => {
  const { status, stderr, calls } = runStep(1, pullsReply(unrelatedPulls))
  assert.equal(status, 1)
  assert.match(stderr, /opened no pull request/)
  assert.ok(calls.every((call) => !call.join("\n").includes("enablePullRequestAgentMerge")))
})

test("the follow-up fails when either GitHub call fails", () => {
  for (const succeeding of [0, 1]) {
    const { status, calls } = runStep(1, pullsReply([agentPull]), { status: 4, succeeding })
    assert.notEqual(status, 0)
    assert.equal(calls.length, succeeding + 1)
  }
})

// Everything outside the scripts, word for word: who starts it, that GITHUB_TOKEN can do nothing, which environment
// holds the token, and that no issue title or body reaches the shell.
test("only the owner starts the hand-over, with the protected token and no issue text", () => {
  const workflow = readWorkflow("assign-copilot.yml").replace(/^ *#.*\n/gm, "")
  assert.equal(workflow.replace(scriptBlock, "$1run: script\n"), `name: Hand issue to Copilot

on:
  issues:
    types: [assigned]

permissions: {}

jobs:
  assign:
    if: github.event.assignee.login == 'D0n9X1n' && github.event.sender.login == 'D0n9X1n'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    environment: copilot-assign
    env:
      GH_TOKEN: \${{ secrets.COPILOT_ASSIGN_TOKEN }}
      REPO: \${{ github.repository }}
      ISSUE: \${{ github.event.issue.number }}
      BASE: \${{ github.event.repository.default_branch }}
    steps:
      - name: Assign the Copilot cloud agent
        shell: bash
        run: script
      - name: Let Copilot follow up on its pull request
        shell: bash
        run: script
`)

  for (const [, , script] of workflow.matchAll(scriptBlock)) {
    assert.doesNotMatch(script, /\$\{\{/, "a script reads only its environment")
  }
})

// Copilot looks for this exact job name, and a tool missing from the session makes tests skip silently.
test("a Copilot session installs what the Linux CI job installs", () => {
  const steps = (workflow: string): string => workflow
    .slice(workflow.indexOf("    steps:\n"))
    .replace(/^ *#.*\n/gm, "")
    .replace("- if: runner.os == 'Linux'\n        run:", "- run:")

  const ci = steps(readWorkflow("ci.yml"))
  const setup = readWorkflow("copilot-setup-steps.yml")
  assert.match(setup, /^jobs:\n(?: *#.*\n)* {2}copilot-setup-steps:\n {4}runs-on: ubuntu-latest\n/m)
  assert.match(setup, /^ {4}permissions:\n {6}contents: read\n {4}steps:\n/m)
  assert.equal(steps(setup), ci.slice(0, ci.indexOf("      - run: npm run typecheck\n")))
})

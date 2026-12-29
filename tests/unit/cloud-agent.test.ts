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

// The fake records each argument on its own line and applies the script's own --jq filter to a canned reply.
const fakeGh = `#!/bin/bash
printf '%s\\n' "$@" > "$GH_ARGUMENTS"
if [ "$GH_STATUS" != 0 ]; then
  exit "$GH_STATUS"
fi
while [ "$1" != --jq ]; do
  shift
done
printf '%s' "$GH_REPLY" | jq -r "$2" | tr -d '\\r'
`

type Assignee = { login: string; type: string }

const runHandover = (assignees: Assignee[], status = 0): { status: number | null; stderr: string; args: string[] } => {
  const block = readWorkflow("assign-copilot.yml").match(/^( +)run: \|\n((?:\1 {2}.*\n|\n)+)/m)
  assert.ok(block, "the hand-over workflow has one shell block")
  const script = block[2].replace(new RegExp(`^${block[1]}  `, "gm"), "")

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cloud-agent-"))
  try {
    const recorded = path.join(work, "arguments")
    fs.writeFileSync(path.join(work, "gh"), fakeGh, { mode: 0o700 })
    fs.writeFileSync(path.join(work, "step.sh"), script)

    const inheritedPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? ""
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"))
    const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "step.sh"], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...environment,
        PATH: `${work}${path.delimiter}${inheritedPath}`,
        REPO: "owner/relay",
        ISSUE: "assigned-issue",
        BASE: "main",
        GH_ARGUMENTS: recorded.replace(/\\/g, "/"),
        GH_REPLY: JSON.stringify({ assignees }),
        GH_STATUS: String(status),
      },
      timeout: 30_000,
    })
    assert.ok(fs.existsSync(recorded), `gh was not called: ${result.stderr}`)
    return { status: result.status, stderr: result.stderr, args: fs.readFileSync(recorded, "utf8").trim().split(/\r?\n/) }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const owner: Assignee = { login: "D0n9X1n", type: "User" }
// The assignees endpoint calls the agent a User, and other endpoints call the same account a Bot.
const copilot: Assignee = { login: "Copilot", type: "User" }

test("the hand-over assigns the issue to the Copilot agent on the default branch", () => {
  assert.equal(runHandover([owner, { ...copilot, type: "Bot" }]).status, 0)
  const { status, stderr, args } = runHandover([owner, copilot])
  assert.equal(status, 0, stderr)
  assert.deepEqual(args.slice(0, args.indexOf("--jq")), [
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

// Everything outside the script, word for word: who starts it, that GITHUB_TOKEN can do nothing, which environment
// holds the token, and that no issue title or body reaches the shell.
test("only the owner starts the hand-over, with the protected token and no issue text", () => {
  const workflow = readWorkflow("assign-copilot.yml").replace(/^ *#.*\n/gm, "")
  assert.equal(workflow.slice(0, workflow.indexOf("        run: |\n")), `name: Hand issue to Copilot

on:
  issues:
    types: [assigned]

permissions: {}

jobs:
  assign:
    if: github.event.assignee.login == 'D0n9X1n' && github.event.sender.login == 'D0n9X1n'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    environment: copilot-assign
    steps:
      - name: Assign the Copilot cloud agent
        shell: bash
        env:
          GH_TOKEN: \${{ secrets.COPILOT_ASSIGN_TOKEN }}
          REPO: \${{ github.repository }}
          ISSUE: \${{ github.event.issue.number }}
          BASE: \${{ github.event.repository.default_branch }}
`)

  const script = workflow.slice(workflow.indexOf("        run: |\n")).split("\n").slice(1, -1)
  assert.ok(script.every((line) => line.startsWith("          ")), "nothing follows the script")
  assert.ok(script.every((line) => !line.includes("${{")), "the script reads only its environment")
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
  const expected = ci.slice(0, ci.indexOf("      - run: npm run typecheck\n"))
    .replace("node-version: 26\n", 'node-version: ">=26.15.0 <27"\n')
  assert.equal(steps(setup), expected)
})

import assert from "node:assert/strict"
import test from "node:test"

import {
  applyYoungGeneration,
  describeYoungGeneration,
  youngGenerationRelaunch,
  type ProcessSurface,
} from "../../src/lib/heap"

const execPath = "/usr/local/bin/node"

const surface = (overrides: Partial<ProcessSurface> = {}): ProcessSurface => ({
  env: {},
  execArgv: [],
  argv: [execPath, "/opt/copilot-relay/dist/main.js", "start"],
  argv0: "node",
  execPath,
  platform: "darwin",
  nodeVersion: "v26.14.0",
  execve: () => {
    throw new Error("unexpected relaunch")
  },
  hasIpcChannel: false,
  ...overrides,
})

interface ExecveCall {
  file: string
  args: Array<string>
  env: NodeJS.ProcessEnv
}

const recordingExecve = (calls: Array<ExecveCall>) => (file: string, args: Array<string>, env: NodeJS.ProcessEnv): void => {
  calls.push({ file, args, env })
}

test("relaunch appends the semi-space flag to NODE_OPTIONS and keeps what was there", () => {
  assert.deepEqual(youngGenerationRelaunch(4, surface()), { kind: "relaunch", nodeOptions: "--max-semi-space-size=4" })
  assert.deepEqual(youngGenerationRelaunch(8, surface({ env: { NODE_OPTIONS: "--enable-source-maps" } })), {
    kind: "relaunch",
    nodeOptions: "--enable-source-maps --max-semi-space-size=8",
  })
})

test("a semi-space limit the user gave Node wins, in every spelling Node accepts", () => {
  for (const nodeOptions of [
    "--max-semi-space-size=2",
    "--max_semi_space_size=8",
    "--max-semi-space-size 8",
    "--enable-source-maps \"--max-semi-space-size=8\"",
  ]) {
    assert.deepEqual(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: nodeOptions } })), { kind: "already-set" }, nodeOptions)
  }

  assert.deepEqual(youngGenerationRelaunch(4, surface({ execArgv: ["--max_semi_space_size=16"] })), { kind: "already-set" })
  // The command line also takes V8's one-dash spelling.
  assert.deepEqual(youngGenerationRelaunch(4, surface({ execArgv: ["-max-semi-space-size=8"] })), { kind: "already-set" })
})

test("NODE_OPTIONS splits on spaces only, as Node splits it", () => {
  // A tab stays inside the value of --conditions, so no limit is set.
  const tabbed = "--conditions=example\t--max-semi-space-size=9"
  assert.deepEqual(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: tabbed } })), {
    kind: "relaunch",
    nodeOptions: `${tabbed} --max-semi-space-size=4`,
  })

  // A trailing tab belongs to the last value and is kept.
  assert.deepEqual(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: "--conditions=x\t" } })), {
    kind: "relaunch",
    nodeOptions: "--conditions=x\t --max-semi-space-size=4",
  })

  // NODE_OPTIONS rejects the one-dash spelling, so it is not a limit there.
  assert.equal(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: "-max-semi-space-size=8" } })).kind, "relaunch")
})

test("a lookalike inside another option's value is not the flag", () => {
  const nodeOptions = "--title=\"x --max-semi-space-size=9\""

  assert.deepEqual(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: nodeOptions } })), {
    kind: "relaunch",
    nodeOptions: `${nodeOptions} --max-semi-space-size=4`,
  })
})

test("no relaunch where execve is missing, aborts on failure, or would close an IPC channel", () => {
  assert.deepEqual(youngGenerationRelaunch(4, surface({ platform: "win32" })), { kind: "unsupported", reason: "not supported on Windows" })
  assert.deepEqual(youngGenerationRelaunch(4, surface({ execve: undefined, nodeVersion: "v22.10.0" })), {
    kind: "unsupported",
    reason: "needs Node 26.1 or later",
  })
  // Node 22.15 to 26.0 have execve, but a failed one aborts the process instead of throwing.
  assert.deepEqual(youngGenerationRelaunch(4, surface({ nodeVersion: "v22.15.0" })), { kind: "unsupported", reason: "needs Node 26.1 or later" })
  assert.deepEqual(youngGenerationRelaunch(4, surface({ nodeVersion: "v26.0.0" })), { kind: "unsupported", reason: "needs Node 26.1 or later" })
  assert.deepEqual(youngGenerationRelaunch(4, surface({ hasIpcChannel: true })), { kind: "unsupported", reason: "forked with IPC" })
})

test("zero disables the relaunch before any platform check", () => {
  assert.deepEqual(youngGenerationRelaunch(0, surface({ platform: "win32" })), { kind: "disabled" })
})

test("the relaunch keeps argv[0], Node switches and arguments, so ps shows the same command", () => {
  const calls: Array<ExecveCall> = []
  const outcome = applyYoungGeneration(4, {}, surface({
    env: { PATH: "/bin", NODE_OPTIONS: "--enable-source-maps" },
    execArgv: ["--import", "tsx"],
    execve: recordingExecve(calls),
  }))

  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, execPath)
  assert.deepEqual(calls[0].args, ["node", "--import", "tsx", "/opt/copilot-relay/dist/main.js", "start"])
  assert.equal(calls[0].env.PATH, "/bin")
  assert.equal(calls[0].env.NODE_OPTIONS, "--enable-source-maps --max-semi-space-size=4")
  assert.equal(calls[0].env.COPILOT_RELAY_YOUNG_GENERATION_MIB, "4")
  // A stubbed execve returns; a real one never does.
  assert.equal(outcome.kind, "relaunch")
})

test("the relaunch marker alone prevents a second relaunch, even if a preload cleared NODE_OPTIONS", () => {
  const relaunched = applyYoungGeneration(4, {}, surface({
    env: { NODE_OPTIONS: "--max-semi-space-size=4", COPILOT_RELAY_YOUNG_GENERATION_MIB: "4" },
  }))
  assert.deepEqual(relaunched, { kind: "applied" })
  assert.equal(describeYoungGeneration(relaunched, 4), "Young generation: 4 MiB semi-space limit")

  const cleared = applyYoungGeneration(4, {}, surface({ env: { COPILOT_RELAY_YOUNG_GENERATION_MIB: "4" } }))
  assert.deepEqual(cleared, { kind: "already-set" })

  // The config changed to 8 after a relaunch with 4; the running limit is still 4.
  const stale = applyYoungGeneration(8, {}, surface({
    env: { NODE_OPTIONS: "--max-semi-space-size=4", COPILOT_RELAY_YOUNG_GENERATION_MIB: "4" },
  }))
  assert.deepEqual(stale, { kind: "already-set" })
})

test("a deferred start keeps Node's sizing and does not relaunch", () => {
  const outcome = applyYoungGeneration(4, { defer: true }, surface())

  assert.deepEqual(outcome, { kind: "deferred" })
  assert.match(describeYoungGeneration(outcome, 4), /next start applies the limit/)
})

test("only the error code is kept from a failed execve, never its message or path", () => {
  const outcome = applyYoungGeneration(4, {}, surface({
    execve: () => {
      throw Object.assign(new Error(`execve /${"very-long/".repeat(40)}node failed`), { code: "E".repeat(100) })
    },
  }))

  assert.deepEqual(outcome, { kind: "failed", reason: "E".repeat(40) })

  const uncoded = applyYoungGeneration(4, {}, surface({
    execve: () => {
      throw new Error("no code")
    },
  }))
  assert.deepEqual(uncoded, { kind: "failed", reason: "unknown" })
})

test("an escaped newline inside quotes stays in its NODE_OPTIONS token, as Node reads it", () => {
  const nodeOptions = "--conditions=\"one\\\n --max-semi-space-size=9 tail\""

  assert.equal(youngGenerationRelaunch(4, surface({ env: { NODE_OPTIONS: nodeOptions } })).kind, "relaunch")
})

test("a failed execve is reported and startup continues", () => {
  const outcome = applyYoungGeneration(4, {}, surface({
    execve: () => {
      throw Object.assign(new Error("execve failed"), { code: "ENOENT" })
    },
  }))

  assert.deepEqual(outcome, { kind: "failed", reason: "ENOENT" })
  assert.equal(describeYoungGeneration(outcome, 4), "Young generation: Node default (relaunch failed)")
})

test("every startup line fits 80 columns with the console's prefix", () => {
  const outcomes = [
    { kind: "applied" },
    { kind: "disabled" },
    { kind: "already-set" },
    { kind: "unsupported", reason: "not supported on Windows" },
    { kind: "unsupported", reason: "needs Node 26.1 or later" },
    { kind: "unsupported", reason: "forked with IPC" },
    { kind: "deferred" },
    { kind: "failed", reason: "ERR_WORKER_UNSUPPORTED_OPERATION" },
    { kind: "relaunch", nodeOptions: "" },
  ] as const

  // consola's widest console prefix is "[error] ".
  for (const outcome of outcomes) {
    const line = `[error] ${describeYoungGeneration(outcome, 64)}`
    assert.ok(line.length <= 80, `${line.length}: ${line}`)
  }

  const code = `[error] Relaunch error code: ${"E".repeat(200)}`.slice(0, "[error] Relaunch error code: ".length + 40)
  assert.ok(code.length <= 80, `${code.length}: ${code}`)
})

test("every outcome has a startup log line that names its cause", () => {
  assert.equal(
    describeYoungGeneration({ kind: "disabled" }, 0),
    "Young generation: no semi-space limit (youngGenerationMiB: 0)",
  )
  assert.equal(
    describeYoungGeneration({ kind: "already-set" }, 4),
    "Young generation: limit set by NODE_OPTIONS or the command line",
  )
  assert.equal(
    describeYoungGeneration({ kind: "unsupported", reason: "not supported on Windows" }, 4),
    "Young generation: Node default (relaunch not supported on Windows)",
  )
})

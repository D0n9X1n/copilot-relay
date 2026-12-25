import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { testHomeEnv } from "../fixtures/test-home.mjs"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-cfg-"))
Object.assign(process.env, testHomeEnv(tempHome))
process.env.CONSOLA_LEVEL = "0"

const { readAppConfig, watchAppConfig } = await import("../../src/lib/app-config")
const { paths } = await import("../../src/lib/paths")
const { log } = await import("../../src/lib/log")

const writeConfigFile = async (content: string): Promise<void> => {
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(paths.configPath, content)
}

const readConfigFile = (): Promise<string> =>
  fs.readFile(paths.configPath, "utf8")

test.beforeEach(async () => {
  await fs.rm(paths.configPath, { force: true })
})

// Why: the whole rule in one test. readAppConfig() writes the resolved config
// back to disk, so an existing install has every key materialized; a shipped
// default must never overwrite what the user's file already holds.
test("returns persisted values unchanged", async () => {
  await writeConfigFile(
    [
      "models:",
      "  - gpt-5.5",
      "  - claude-opus-4.8",
      "port: 5000",
      "logLevel: debug",
      "logRetentionDays: 7",
      "thinkEffort: low",
      "upstreamTimeoutSeconds: 90",
      "",
    ].join("\n"),
  )

  const config = await readAppConfig()

  assert.deepEqual(config.models, ["gpt-5.5", "claude-opus-4.8"])
  assert.equal(config.port, 5000)
  assert.equal(config.logLevel, "debug")
  assert.equal(config.logRetentionDays, 7)
  assert.equal(config.thinkEffort, "low")
  assert.equal(config.upstreamTimeoutSeconds, 90)
})

// Why: this is the behavior the removed migration used to change. Asserting it
// directly records the accepted tradeoff - a superseded model stays until the
// user edits it, and no start silently moves them off it.
test("never rewrites a superseded model on repeated reads", async () => {
  await writeConfigFile("models:\n  - claude-opus-4.8\n")

  assert.deepEqual((await readAppConfig()).models, ["claude-opus-4.8"])
  assert.deepEqual((await readAppConfig()).models, ["claude-opus-4.8"])
  assert.match(await readConfigFile(), /  - claude-opus-4\.8/)
})

// Why: a default applies exactly where a key is absent, and nowhere else.
test("applies defaults only to absent keys", async () => {
  await writeConfigFile("port: 5000\n")

  const config = await readAppConfig()

  assert.equal(config.port, 5000)
  assert.deepEqual(config.models, ["gpt-6.2-astra", "claude-opus-5.5"])
  assert.equal(config.logRetentionDays, 3)
})

// Why: a fresh install has no file at all and must land on current defaults.
test("uses shipped defaults for a fresh install", async () => {
  const config = await readAppConfig()

  assert.deepEqual(config.models, ["gpt-6.2-astra", "claude-opus-5.5"])
  assert.match(await readConfigFile(), /^models:\r?\n  - gpt-6\.2-astra\r?\n  - claude-opus-5\.5$/m)
  for (const key of ["gptModel", "opusModel", "claudeSetup", "codexSetup"]) {
    assert.ok(!Object.hasOwn(config, key))
    assert.doesNotMatch(await readConfigFile(), new RegExp(`^${key}:`, "m"))
  }
})

test("materializes an explicitly disabled deadline without restoring the default", async () => {
  await writeConfigFile("upstreamTimeoutSeconds: 0\n")

  assert.equal((await readAppConfig()).upstreamTimeoutSeconds, 0)
  assert.equal((await readAppConfig()).upstreamTimeoutSeconds, 0)
  assert.match(await readConfigFile(), /upstreamTimeoutSeconds: 0/)
})

test("invalid effort is rejected without rewriting the user's config", async () => {
  for (const value of ["none", "NONE", "ultra", "\"\"", "42"]) {
    const original = `# preserve this file\nthinkEffort: ${value}\nport: 5000\n`
    await writeConfigFile(original)

    await assert.rejects(readAppConfig(), /Invalid thinkEffort/)
    assert.equal(await readConfigFile(), original)
  }
})

test("generated effort guidance lists only valid fallback choices", async () => {
  await writeConfigFile("port: 5000\n")

  assert.equal((await readAppConfig()).thinkEffort, "max")

  const written = await readConfigFile()
  assert.match(written, /# Fallback effort when the request omits it: low, medium, high, xhigh, max\./)
  assert.doesNotMatch(written, /# Fallback effort[^\n]*none/)
})

test("invalid effort reload reports an error, keeps runtime settings, and can recover", async (t) => {
  await writeConfigFile("thinkEffort: high\n")
  let active = await readAppConfig()
  const complete = await readConfigFile()

  const errors: string[] = []
  t.mock.method(log, "error", (...values: unknown[]) => {
    errors.push(values.join(" "))
  })

  // Capture the watcher's polling callback instead of scheduling it, so the
  // test runs each poll itself.
  let poll: (() => void | Promise<void>) | undefined
  t.mock.method(globalThis, "setInterval", (callback: () => void | Promise<void>) => {
    poll = callback
    return { unref() {} } as unknown as ReturnType<typeof setInterval>
  })
  watchAppConfig((next) => {
    active = next
  })
  assert.ok(poll)
  await poll()

  const invalid = complete.replace("thinkEffort: high", "thinkEffort: none")
  await writeConfigFile(invalid)
  await poll()
  assert.match(errors[0], /Invalid thinkEffort.*Valid values: low, medium, high, xhigh, max/)
  assert.equal(active.thinkEffort, "high")
  assert.equal(await readConfigFile(), invalid)

  errors.length = 0
  await writeConfigFile("malformed PRIVATE_CONFIG_SENTINEL\n")
  await poll()
  assert.match(errors[0], /Could not reload config/)
  assert.doesNotMatch(errors[0], /PRIVATE_CONFIG_SENTINEL/)
  assert.equal(active.thinkEffort, "high")

  const recovered = complete.replace("thinkEffort: high", "thinkEffort: low")
  await writeConfigFile(recovered)
  await poll()
  assert.equal(active.thinkEffort, "low")
  assert.equal(await readConfigFile(), recovered)
})

// Why: v0.2.3 wrote configVersion into real user configs. It remains inert,
// just like any other unknown key, and preservation must not resurrect migration.
test("preserves but ignores a leftover configVersion line from v0.2.3", async () => {
  await writeConfigFile("configVersion: 2\nmodels:\n  - claude-opus-4.8\n")

  const config = await readAppConfig()

  assert.deepEqual(config.models, ["claude-opus-4.8"])
  assert.ok(!("configVersion" in config))
  assert.match(await readConfigFile(), /^configVersion: 2$/m)
})

// Why: an install from before apiKey existed gains the key empty, so an
// upgrade leaves the relay exactly as open to local clients as it was.
test("materializes an empty apiKey for an install that predates it", async () => {
  await writeConfigFile("port: 5000\n")

  assert.equal((await readAppConfig()).apiKey, "")
  assert.match(await readConfigFile(), /^apiKey:[ \t]*$/m)
})

test("a fresh install ships with the apiKey disabled", async () => {
  assert.equal((await readAppConfig()).apiKey, "")
  assert.match(await readConfigFile(), /^apiKey:[ \t\r]*$/m)
})

test.after(async () => {
  await fs.rm(tempHome, { force: true, recursive: true })
})

test("a fresh install sizes the young generation at 4 MiB and documents the key", async () => {
  const config = await readAppConfig()

  assert.equal(config.youngGenerationMiB, 4)
  assert.match(await readConfigFile(), /^# .*young generation.*\r?\n(?:# .*\r?\n)*youngGenerationMiB: 4$/im)
})

test("an existing install gains youngGenerationMiB without losing its own values", async () => {
  await writeConfigFile("port: 5000\n")

  assert.equal((await readAppConfig()).youngGenerationMiB, 4)
  assert.match(await readConfigFile(), /^port: 5000$/m)
  assert.match(await readConfigFile(), /^youngGenerationMiB: 4$/m)
})

test("a fresh install routes Claude through advertised native Messages", async () => {
  const config = await readAppConfig()

  assert.equal(config.claudeUpstreamApi, "auto")
  assert.match(await readConfigFile(), /^claudeUpstreamApi: auto$/m)
})

test("an existing install keeps its saved Claude upstream protocol", async () => {
  await writeConfigFile("claudeUpstreamApi: chat-completions\n")

  assert.equal((await readAppConfig()).claudeUpstreamApi, "chat-completions")
  assert.match(await readConfigFile(), /^claudeUpstreamApi: chat-completions$/m)
})

test("youngGenerationMiB keeps a user's value, including 0 for Node's own sizing", async () => {
  await writeConfigFile("youngGenerationMiB: 0\n")
  assert.equal((await readAppConfig()).youngGenerationMiB, 0)

  await writeConfigFile("youngGenerationMiB: 16\n")
  assert.equal((await readAppConfig()).youngGenerationMiB, 16)
})

test("an invalid youngGenerationMiB stops config loading", async () => {
  for (const value of ["-1", "65", "1.5", "four"]) {
    await writeConfigFile(`youngGenerationMiB: ${value}\n`)
    await assert.rejects(readAppConfig(), /Invalid youngGenerationMiB/)
  }
})

test("the daily budget is unset by default, and a set one is kept as written", async () => {
  assert.equal((await readAppConfig()).dailyBudgetUsd, undefined)
  assert.match(await readConfigFile(), /^dailyBudgetUsd: *$/m)

  await writeConfigFile("daily_budget_usd: 12.50\n")
  assert.equal((await readAppConfig()).dailyBudgetUsd, 12.5)
  assert.match(await readConfigFile(), /^daily_budget_usd: 12\.50$/m)

  await writeConfigFile("dailyBudgetUsd: 0\n")
  await assert.rejects(readAppConfig(), /Invalid dailyBudgetUsd/)
})

test("failure capture defaults on and persists strict boolean settings and aliases", async () => {
  assert.equal((await readAppConfig()).captureFailures, true)
  assert.match(await readConfigFile(), /^captureFailures: true$/m)

  for (const key of ["captureFailures", "capture_failures"]) {
    await writeConfigFile(`${key}: false\n`)
    assert.equal((await readAppConfig()).captureFailures, false)
    assert.equal((await readAppConfig()).captureFailures, false)
    assert.match(await readConfigFile(), new RegExp(`^${key}: false$`, "m"))
  }

  for (const value of ["TRUE", "False", "1", "yes", "", "SYNTHETIC_SECRET"]) {
    const original = `captureFailures: ${value}\n`
    await writeConfigFile(original)
    await assert.rejects(readAppConfig(), { message: "Invalid captureFailures: expected true or false" })
    assert.equal(await readConfigFile(), original)
  }
})

test("the update check defaults on, can be turned off under both spellings, and accepts only a boolean", async () => {
  assert.equal((await readAppConfig()).updateCheck, true)
  assert.match(await readConfigFile(), /^updateCheck: true$/m)

  for (const key of ["updateCheck", "update_check"]) {
    await writeConfigFile(`${key}: false\n`)
    assert.equal((await readAppConfig()).updateCheck, false)
    assert.match(await readConfigFile(), new RegExp(`^${key}: false$`, "m"))
  }

  await writeConfigFile("updateCheck: SYNTHETIC_SECRET\n")
  await assert.rejects(readAppConfig(), { message: "Invalid updateCheck: expected true or false" })
})

test("failure capture reload applies only to future policy snapshots", async (t) => {
  const { readProxyConfig, snapshotProxyConfig } = await import("../../src/lib/config")
  await writeConfigFile("captureFailures: true\n")
  let active = readProxyConfig(await readAppConfig())
  const complete = await readConfigFile()
  const admitted = snapshotProxyConfig(active)
  assert.equal(admitted.captureFailures, true)
  let poll: (() => void | Promise<void>) | undefined
  t.mock.method(globalThis, "setInterval", (callback: () => void | Promise<void>) => {
    poll = callback
    return { unref() {} } as unknown as ReturnType<typeof setInterval>
  })
  const errors: string[] = []
  t.mock.method(log, "error", (...values: unknown[]) => {
    errors.push(values.join(" "))
  })
  const timer = watchAppConfig((next) => {
    active = readProxyConfig(next)
  })
  try {
    assert.ok(poll)
    await poll()
    await writeConfigFile(complete.replace("captureFailures: true", "capture_failures: false"))
    await poll()
    assert.equal(active.captureFailures, false)
    assert.equal(admitted.captureFailures, true)
    await writeConfigFile(complete.replace("captureFailures: true", "captureFailures: SYNTHETIC_SECRET"))
    await poll()
    assert.equal(active.captureFailures, false)
    assert.match(errors.join("\n"), /Invalid captureFailures/)
    assert.doesNotMatch(errors.join("\n"), /SYNTHETIC_SECRET/)
  } finally {
    clearInterval(timer)
  }
})

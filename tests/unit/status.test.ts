import test from "node:test"
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-status-"))
Object.assign(process.env, testHomeEnv(tempHome))

// The port-scoping regressions use an empty synthetic listener inventory, never
// the developer's processes. Capture the boundary before lifecycle promisifies it.
const originalExecFile = childProcess.execFile
const originalKill = process.kill
const discoveryCalls: Array<{ file: string; args: string[] }> = []
const signalCalls: Array<Parameters<typeof process.kill>> = []
const fakeExecFile = () => {
  throw new Error("Real process discovery is forbidden")
}

Object.defineProperty(fakeExecFile, promisify.custom, {
  value: async (file: string, args: string[]) => {
    discoveryCalls.push({ file, args })
    if (file === "launchctl") {
      throw Object.assign(new Error("no such job"), { code: 113 })
    }

    return { stdout: "", stderr: "" }
  },
})
childProcess.execFile = fakeExecFile as unknown as typeof childProcess.execFile
process.kill = (...args) => {
  signalCalls.push(args)
  throw new Error("Real signals are forbidden")
}

syncBuiltinESMExports()

const { relayListener } = await import("../../src/lib/relay-probe")
const { checkDeep, hasVersionMismatch, readModels, renderStatus, resolveExitCode, toStatusConfig } =
  await import("../../src/status")
const { findRelayOnPort, readRelayPidFileEntry, writeRelayPidFile } =
  await import("../../src/lib/lifecycle")
const { paths } = await import("../../src/lib/paths")
const { setupTargets } = await import("../../src/lib/client-setup")
const { appVersion } = await import("../../src/lib/version")
const { npmRegistry } = await import("../../src/lib/update-check")
const { refuseNpmRegistry } = await import("../fixtures/npm-registry")
const { displayWidth } = await import("../../src/lib/terminal")
type RelayStatus = Awaited<
  ReturnType<typeof import("../../src/status").collectStatus>
>

// Every probe in this file is stubbed through relayListener. One that is not fails here instead
// of reaching a relay listening on this machine, such as a developer's own on 4142.
relayListener.fetch = async () => {
  throw new Error("An unstubbed status probe")
}

refuseNpmRegistry(npmRegistry)

// Routed through toStatusConfig so every render below exercises the real
// AppConfig -> StatusConfig mapping rather than a hand-written parallel shape.
const baseConfig = toStatusConfig({
  apiKey: "",
  captureFailures: true,
  copilotBaseUrl: "https://api.githubcopilot.com",
  models: ["gpt-5.6-sol", "claude-opus-5"],
  host: "127.0.0.1",
  logLevel: "info",
  logRetentionDays: 3,
  port: 4142,
  thinkEffort: "max",
  upstreamTimeoutSeconds: 180,
  updateCheck: true,
  youngGenerationMiB: 4,
  webSearchBackend: undefined,
})

test("fresh status reports no saved client choices and keeps historical JSON without creating relay files", async () => {
  const { collectStatus } = await import("../../src/status")
  const result = await collectStatus({ deep: false })
  const lookup = discoveryCalls.pop()
  assert.ok(lookup?.args.join(" ").includes(String(result.config.port)))
  await assert.rejects(fs.stat(paths.appDir), { code: "ENOENT" })
  assert.ok(result.config.models.length > 0)
  assert.deepEqual(result.setup, Object.fromEntries(setupTargets.map((target) => [target, "unknown"])))
  assert.equal(result.clientSetup.choice, "unrecorded")
  assert.deepEqual(result.clientSetup.picked, [])
  const text = renderStatus(result).join("\n")
  assert.match(text, /No client selection saved/)
  assert.doesNotMatch(text, /unknown|Not selected|Previously set up/i)
})

const baseStatus: RelayStatus = {
  clientSetup: { choice: "unrecorded", picked: [], unpicked: [], previous: [] },
  config: baseConfig,
  setup: {},
  configPath: "/home/u/.copilot-relay/config.yaml",
  logLevel: "info",
  logPath: "/home/u/.copilot-relay/logs/copilot-relay.2026-07-25.log",
  running: false,
  thinkEffort: "max",
  version: "0.2.5",
}

const runningStatus: RelayStatus = {
  ...baseStatus,
  baseUrl: "http://127.0.0.1:4142",
  daemonVersion: "0.2.5",
  health: { ms: 2, ok: true },
  models: ["gpt-5.6-sol[1m]", "claude-opus-5"],
  pid: 93_744,
  port: 4142,
  recent: { requests: 58, failed: 0, causes: { network: 0, upstream5xx: 0, rateLimit: 0, refused: 0, other: 0 } },
  running: true,
  startedAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
}

const render = (status: RelayStatus): string => renderStatus(status).join("\n")

test("an unreadable choice never calls clients unpicked; a confirmed empty choice does", () => {
  const clientSetup: RelayStatus["clientSetup"] = { choice: "saved", picked: [], unpicked: [...setupTargets], previous: [] }
  const empty = renderStatus({ ...baseStatus, clientSetup }, false, false, 24)
  assert.match(empty.join("\n"), /No clients selected/)
  const quiet = empty.slice(empty.indexOf("Not selected") + 1)
  for (const name of ["Claude Code CLI", "Claude Desktop", "Codex CLI", "Codex app", "Copilot CLI", "GitHub Copilot app"]) {
    assert.ok(quiet.some((line) => line.includes(name)), name)
  }

  const damaged = renderStatus({ ...baseStatus, clientSetup: { ...clientSetup, choice: "unreadable" } }, true, false).join("\n")
  assert.match(damaged, /\u001b\[31mx Could not read saved client selection/)
  assert.doesNotMatch(damaged, /No clients selected|Not selected|GitHub Copilot app|copilot-relay setup/)
  assert.match(damaged, /Check .*client-picks\.json/)
})

test("file drift gets an inspection hint even when a different client needs setup", () => {
  const lines = renderStatus({
    ...runningStatus,
    clientSetup: { choice: "saved", picked: [
      { target: "codex-cli", state: "changed" }, { target: "copilot-cli", state: "missing" },
    ], unpicked: [], previous: [] },
  }, false, false)
  assert.ok(lines.includes("  Review changed settings."))
  assert.deepEqual(lines.filter((line) => line.includes("copilot-relay setup")), ["  copilot-relay setup copilot-cli"])
})

test("each picked client keeps its disk state in plain text, even in a narrow ASCII terminal", () => {
  const checks = [
    ["match", "Files match setup"], ["changed", "Changed since setup"], ["missing", "File missing"],
    ["unreadable", "Could not read settings"], ["profile-changed", "Profile changed"], ["selection-changed", "Relay settings changed"],
    ["unverified", "Not verified"], ["import-ready", "Ready to import"], ["in-app", "Check in app"],
    ["overridden", "Overridden"], ["failed", "Setup failed"],
  ] as const
  for (const [state, label] of checks) {
    const status: RelayStatus = {
      ...runningStatus,
      clientSetup: { choice: "saved", picked: [{ target: "claude-code-app", state }], unpicked: ["copilot-app"], previous: [] },
    }
    for (const width of [24, 40, 80]) {
      const lines = renderStatus(status, false, false, width)
      const selected = lines.indexOf("Selected clients")
      const quiet = lines.indexOf("Not selected")
      assert.ok(selected >= 0 && selected < quiet)
      const detail = lines.slice(selected + 1, quiet).join(" ").replace(/\s+/g, " ")
      assert.ok(detail.includes("[x] Claude Desktop"), detail)
      assert.ok(detail.includes(label), detail)
      if (["missing", "unverified", "selection-changed", "profile-changed", "failed"].includes(state)) {
        assert.match(detail, /copilot-relay setup claude-code-app/)
      } else if (state === "changed") {
        assert.match(detail, /Review changed settings/)
        assert.doesNotMatch(detail, /copilot-relay setup|repair/i)
      } else if (state === "unreadable") {
        assert.match(detail, /Check file permissions/)
      }

      assert.doesNotMatch(detail, /GitHub Copilot app|broken|\u001b/i)
      assert.ok(lines.slice(quiet + 1).some((line) => line.includes("GitHub Copilot app")))
      for (const line of lines.slice(selected)) {
        assert.ok(displayWidth(line) <= width, `${width}: ${line}`)
        assert.doesNotMatch(line, /[^\x20-\x7e]/)
      }
    }
  }
})

// Why: status answers "is it up and usable" first. A heading names the build and address, state
// rows lead with a mark so they read without color, and the paths and config follow under their own
// headings because they are reference, not the answer.
test("a running relay reads as a heading, marked state rows, files and config", () => {
  const lines = renderStatus({ ...runningStatus, deep: { ms: 890, ok: true } }, false, true)

  assert.deepEqual(lines.slice(0, 9), [
    "copilot-relay 0.2.5 · http://127.0.0.1:4142",
    "",
    "  ✓ process   running (pid 93744, up 1h 30m)",
    "  ✓ health    ok (2ms)",
    "  ✓ upstream  ok (890ms) — end-to-end Copilot round trip",
    "  ✓ recent    58 requests, none failed",
    "  ✓ models    gpt-5.6-sol[1m], claude-opus-5",
    "",
    "Files",
  ])
  assert.deepEqual(lines.slice(9, 12), [
    "    log       /home/u/.copilot-relay/logs/copilot-relay.2026-07-25.log",
    "    config    /home/u/.copilot-relay/config.yaml",
    "",
  ])
  assert.equal(lines[12], "Config")
  assert.ok(lines.some((line) => /^ {4}models {18}gpt-5\.6-sol, claude-opus-5$/.test(line)))
})

test("state rows mark failure, warning and not-checked without relying on color", () => {
  const broken = renderStatus({
    ...runningStatus,
    daemonVersion: "0.2.6",
    version: "0.3.0",
    health: { detail: "timed out", ok: false },
    models: [],
  }, false, true).join("\n")

  assert.match(broken, /^ {2}✗ health {4}FAILED — timed out$/m)
  assert.match(broken, /^ {2}! version {3}0\.2\.6 — MISMATCH, 0\.3\.0 is installed$/m)
  assert.match(broken, /^ {2}! models {4}unavailable$/m)
  assert.match(renderStatus(runningStatus, false, true).join("\n"), /^ {2}– upstream {2}not checked \(use --deep\)$/m)
  assert.match(renderStatus(runningStatus, false, false).join("\n"), /^ {2}- upstream {2}not checked \(use --deep\)$/m)
})

// Why: health passes on a relay whose requests fail, so the last hour's failures get their own row. It
// is a warning, never an exit code: that answers whether the process works, not how the hour went.
test("the recent row counts the last hour's failures and names the most common cause", () => {
  const none = runningStatus.recent!.causes
  const cases: Array<[RelayStatus["recent"], string]> = [
    [{ requests: 58, failed: 7, causes: { ...none, network: 4, upstream5xx: 3 } }, "! recent    58 requests, 7 failed (network)"],
    [{ requests: 5, failed: 3, causes: { ...none, network: 1, upstream5xx: 2 } }, "! recent    5 requests, 3 failed (upstream 5xx)"],
    [{ requests: 2, failed: 1, causes: { ...none, rateLimit: 1 } }, "! recent    2 requests, 1 failed (rate limit)"],
    [{ requests: 1, failed: 1, causes: { ...none, refused: 1 } }, "! recent    1 request, 1 failed (refused locally)"],
    [{ requests: 0, failed: 0, causes: none }, "– recent    no requests in the last hour"],
    [null, "– recent    unknown (could not read the log)"],
  ]
  for (const [recent, row] of cases) {
    const status = { ...runningStatus, recent }
    assert.ok(renderStatus(status, false, true).includes(`  ${row}`), render(status))
    assert.equal(resolveExitCode(status), 0)
  }

  assert.match(render({ ...runningStatus, recent: null, logLevel: "error" }), /recent {4}unknown \(logLevel error records no requests\)/)
  assert.doesNotMatch(render(baseStatus), /^ {2}\S+ recent/m)
})

test("a daily budget adds one row with today's estimate", () => {
  const withBudget = (costTodayUsd: number | null | undefined) =>
    renderStatus({ ...runningStatus, config: { ...runningStatus.config, dailyBudgetUsd: 25 }, costTodayUsd }, false, true)

  assert.ok(withBudget(12.3).includes("  ✓ budget    $12.30 estimated today, within dailyBudgetUsd $25"))
  assert.ok(withBudget(31).includes("  ! budget    $31.00 estimated today, above dailyBudgetUsd $25"))
  assert.ok(withBudget(null).includes("  – budget    unknown (could not read usage.json)"))
  assert.doesNotMatch(renderStatus(runningStatus, false, true).join("\n"), /^ {2}\S+ budget/m)
})

test("a newer version is one row that names the command, whether or not a relay runs", () => {
  const row = "  ! update    1.1.0 is available: npm install -g copilot-relay@latest"
  for (const status of [baseStatus, runningStatus]) {
    const newer = { ...status, update: { version: "1.1.0" } }
    assert.ok(renderStatus(newer, false, true).includes(row), render(newer))
    assert.equal(resolveExitCode(newer), resolveExitCode(status))
    assert.doesNotMatch(render(status), /update {4}/)
  }
})

test("status --json holds update only when npm has a newer version, and the exit code stays", async (t) => {
  const { status: command } = await import("../../src/status")
  const statePath = path.join(paths.appDir, "update-check.json")
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(paths.configPath, "port: 4199\nupstreamProxy: env\n")
  const originalExit = process.exitCode
  t.after(async () => {
    process.exitCode = originalExit
    await fs.rm(paths.configPath)
    await fs.rm(statePath, { force: true })
  })
  const output: string[] = []
  t.mock.method(console, "log", (value: unknown) => output.push(String(value)))
  const run = command.run as (context: { args: Record<string, unknown> }) => Promise<void>

  let latest = ""
  const proxies: unknown[] = []
  // Mocked once: a second mock of the same method would outlive this test.
  t.mock.method(npmRegistry, "fetchLatest", async (upstreamProxy: unknown) => {
    proxies.push(upstreamProxy)
    return { version: latest }
  })
  for (const [version, update] of [["999.0.0", { version: "999.0.0" }], [appVersion, undefined]] as const) {
    await fs.rm(statePath, { force: true })
    latest = version
    await run({ args: { json: true } })
    assert.deepEqual(JSON.parse(output.at(-1)!).update, update)
    assert.equal(process.exitCode, 1)
  }

  assert.deepEqual(proxies, ["env", "env"])
})

test("a stopped relay reads as a heading, one marked row, files, config and the next step", () => {
  const lines = renderStatus(baseStatus, false, true)

  assert.deepEqual(lines.slice(0, 8), [
    "copilot-relay 0.2.5",
    "",
    "  – process   not running",
    "",
    "Files",
    "    log       /home/u/.copilot-relay/logs/copilot-relay.2026-07-25.log",
    "    config    /home/u/.copilot-relay/config.yaml",
    "",
  ])
  assert.equal(lines[8], "Config")
  assert.deepEqual(lines.slice(-2), ["", "Start it with: copilot-relay start"])
})

// Why: scripts parse `status --json`, so forced color must never put escape
// codes into it.
test("status JSON command stays uncolored even when color is forced", async (t) => {
  const { status: command } = await import("../../src/status")
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(paths.configPath, "port: 4199\nupdateCheck: false\n")
  const output: string[] = []
  t.mock.method(console, "log", (value: unknown) => {
    output.push(String(value))
  })
  const originalForce = process.env.FORCE_COLOR
  const originalExit = process.exitCode
  process.env.FORCE_COLOR = "1"

  try {
    const run = command.run as (context: { args: Record<string, unknown> }) => Promise<void>
    await run({ args: { json: true } })

    assert.equal(output.length, 1)
    assert.doesNotMatch(output[0], /\u001b/)
    const report = JSON.parse(output[0])
    assert.equal(report.running, false)
    assert.equal(process.exitCode, 1)
    assert.equal(report.config.port, 4199)
    assert.equal(report.clientSetup.choice, "unrecorded")
    assert.equal(report.setup["codex-cli"], "unknown")
  } finally {
    if (originalForce === undefined) {
      delete process.env.FORCE_COLOR
    } else {
      process.env.FORCE_COLOR = originalForce
    }

    process.exitCode = originalExit
    await fs.rm(paths.configPath, { force: true })
  }
})

test("status colors retain identical text and health semantics", () => {
  const plain = renderStatus({ ...runningStatus, daemonVersion: "0.1.0", deep: { ok: false, detail: "timed out" } }, false).join("\n")
  const colored = renderStatus({ ...runningStatus, daemonVersion: "0.1.0", deep: { ok: false, detail: "timed out" } }, true).join("\n")

  assert.equal(colored.replace(/\u001b\[[0-9;]*m/g, ""), plain)
  assert.match(colored, /\u001b\[32mrunning\u001b\[0m/)
  assert.match(colored, /\u001b\[32mok\u001b\[0m/)
  assert.match(colored, /\u001b\[31mFAILED\u001b\[0m/)
  assert.match(colored, /\u001b\[33mMISMATCH\u001b\[0m/)
  assert.doesNotMatch(plain, /\u001b/)
  assert.match(renderStatus(runningStatus, true).join("\n"), /\u001b\[90mnot checked\u001b\[0m/)
  assert.match(renderStatus(baseStatus, true).join("\n"), /\u001b\[33mnot running\u001b\[0m/)
})

// Why: "not running" is an answer, not an error. It must say so plainly and
// point at the fix rather than making the user infer it.
test("reports not running with a next step", () => {
  const out = render(baseStatus)

  assert.match(out, /not running/)
  assert.match(out, /copilot-relay start/)
  assert.doesNotMatch(out, /pid/)
})

// Why: with no relay there is nothing to have measured, so claiming health or
// models would be fabrication. Anchored to the rows themselves, not to a model
// name: the config block legitimately prints models whether or not anything
// is running, and matching on the bare string would conflate "configured to
// route here" with "discovered from a live relay". The live models row is
// indented two spaces; the config block's models key is indented four.
test("claims no health or models when not running", () => {
  const out = render(baseStatus)

  assert.doesNotMatch(out, /health\s+ok/)
  assert.doesNotMatch(out, /^ {2}models\s/m)
})

test("reports pid, address, and uptime when running", () => {
  const out = render(runningStatus)

  assert.match(out, /running \(pid 93744, up 1h 30m\)/)
  assert.match(out, /http:\/\/127\.0\.0\.1:4142/)
})

// Why: /healthz and /v1/models both pass on a
// relay whose Copilot token expired an hour ago, so a green status line without
// --deep must not read as "working".
test("states upstream was not checked without --deep", () => {
  const out = render(runningStatus)

  assert.match(out, /health\s+ok/)
  assert.match(out, /upstream\s+not checked \(use --deep\)/)
})

test("reports a successful end-to-end check under --deep", () => {
  const out = render({ ...runningStatus, deep: { ms: 890, ok: true } })

  assert.match(out, /upstream\s+ok \(890ms\)/)
  assert.match(out, /end-to-end/)
})

const exhaustedProbeResponse = {
  type: "message",
  role: "assistant",
  model: "gpt-6-astra[1m]",
  content: [],
  stop_reason: "max_tokens",
  usage: { input_tokens: 11, output_tokens: 16 },
}

for (const [name, body, detail] of [
  ["visible text", {
    ...exhaustedProbeResponse,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
  }, undefined],
  ["reasoning that exhausts the output budget", exhaustedProbeResponse,
    "output budget exhausted before visible text"],
] as const) {
  test(`deep probe accepts ${name} without overriding effort`, async (t) => {
    let captured: { url: unknown; init?: RequestInit } | undefined
    t.mock.method(relayListener, "fetch", async (url: unknown, init?: RequestInit) => {
      captured = { url, init }
      return Response.json(body)
    })

    const result = await checkDeep("http://127.0.0.1:4142", "gpt-6-astra[1m]", "")

    assert.equal(captured?.url, "http://127.0.0.1:4142/v1/messages")
    assert.equal(captured?.init?.method, "POST")
    assert.deepEqual(captured?.init?.headers, {
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    })
    // The probe sends no effort, so the relay applies the effort it is configured with.
    assert.deepEqual(JSON.parse(String(captured?.init?.body)), {
      max_tokens: 16,
      messages: [{ content: "Reply with the single word: ok", role: "user" }],
      model: "gpt-6-astra[1m]",
    })
    assert.ok(captured?.init?.signal instanceof AbortSignal)
    assert.equal(result.ok, true)
    assert.equal(result.detail, detail)
    assert.equal(typeof result.ms, "number")
    assert.equal(resolveExitCode({ ...runningStatus, deep: result }), 0)
    if (detail) {
      const text = render({ ...runningStatus, deep: result })
      assert.ok(text.includes(detail))
      assert.doesNotMatch(text, /copilot-relay auth/)
    }
  })
}

for (const [name, body] of [
  ["empty completed response", { ...exhaustedProbeResponse, stop_reason: "end_turn" }],
  ["zero output usage", { ...exhaustedProbeResponse, usage: { output_tokens: 0 } }],
  ["missing usage", { ...exhaustedProbeResponse, usage: undefined }],
  ["string output usage", { ...exhaustedProbeResponse, usage: { output_tokens: "16" } }],
  ["negative output usage", { ...exhaustedProbeResponse, usage: { output_tokens: -1 } }],
  ["wrong response type", { ...exhaustedProbeResponse, type: "error" }],
  ["wrong response role", { ...exhaustedProbeResponse, role: "user" }],
  ["missing content", { ...exhaustedProbeResponse, content: undefined }],
  ["non-array content", { ...exhaustedProbeResponse, content: "" }],
  ["missing response", null],
] as const) {
  test(`deep probe rejects ${name}`, async (t) => {
    t.mock.method(relayListener, "fetch", async () => Response.json(body))
    const result = await checkDeep("http://127.0.0.1:4142", "gpt-6-astra[1m]", "")

    assert.equal(result.ok, false)
    assert.equal(result.detail, "empty response")
    assert.equal(resolveExitCode({ ...runningStatus, deep: result }), 2)
  })
}

for (const [status, body, detail] of [
  [401, { error: { message: "unauthorized" } }, "http 401: unauthorized"],
  [500, exhaustedProbeResponse, "http 500"],
] as const) {
  test(`deep probe rejects HTTP ${status} regardless of response content`, async (t) => {
    t.mock.method(relayListener, "fetch", async () => Response.json(body, { status }))
    const result = await checkDeep("http://127.0.0.1:4142", "gpt-6-astra[1m]", "")

    assert.equal(result.ok, false)
    assert.equal(result.detail, detail)
    assert.equal(resolveExitCode({ ...runningStatus, deep: result }), 2)
  })
}

for (const [name, response, detail] of [
  ["invalid JSON", () => new Response("not JSON"), "empty response"],
  ["network failure", () => {
    throw new Error("fetch failed")
  }, "fetch failed"],
  ["timeout", () => {
    throw new DOMException("timeout", "TimeoutError")
  }, "timed out"],
] as const) {
  test(`deep probe rejects ${name}`, async (t) => {
    t.mock.method(relayListener, "fetch", async () => response())
    const result = await checkDeep("http://127.0.0.1:4142", "gpt-6-astra[1m]", "")

    assert.equal(result.ok, false)
    assert.equal(result.detail, detail)
    assert.equal(resolveExitCode({ ...runningStatus, deep: result }), 2)
  })
}

// Why: listening but unable to reach Copilot is the failure users actually hit,
// and the fix is not obvious from the symptom.
test("points at auth when the relay is up but upstream fails", () => {
  const out = render({
    ...runningStatus,
    deep: { detail: "http 401: unauthorized", ok: false },
  })

  assert.match(out, /upstream\s+FAILED/)
  assert.match(out, /http 401: unauthorized/)
  assert.match(out, /copilot-relay auth/)
})

// Why: a process can be alive while its socket is not answering. Reporting that
// as healthy would be worse than reporting nothing.
test("surfaces a failed local health probe", () => {
  const out = render({
    ...runningStatus,
    health: { detail: "timed out", ok: false },
    models: [],
  })

  assert.match(out, /health\s+FAILED/)
  assert.match(out, /timed out/)
  assert.match(out, /models\s+unavailable/)
})

// Why: an unparseable or absent startedAt must degrade to "unknown" rather than
// rendering NaN or a negative duration.
test("renders uptime across ranges and degrades safely", () => {
  const cases: Array<[string | undefined, RegExp]> = [
    [new Date(Date.now() - 30 * 1000).toISOString(), /up 30s/],
    [new Date(Date.now() - 45 * 60 * 1000).toISOString(), /up 45m/],
    [new Date(Date.now() - 26 * 3600 * 1000).toISOString(), /up 1d 2h/],
    [undefined, /up unknown/],
    ["not-a-date", /up unknown/],
  ]

  for (const [startedAt, expected] of cases) {
    const status: RelayStatus = { ...runningStatus }
    if (startedAt === undefined) {
      delete status.startedAt
    } else {
      status.startedAt = startedAt
    }

    assert.match(render(status), expected)
  }
})

// Why: the log path is the first thing a user needs when status says something
// is wrong, and it must be today's dated file rather than the pre-v0.2.3 name.
test("shows the dated log path", () => {
  const out = render(runningStatus)

  assert.match(out, /copilot-relay\.\d{4}-\d{2}-\d{2}\.log/)
  assert.doesNotMatch(out, /logs\/copilot-relay\.log/)
})

// Why: the exit code is the contract every scripted caller depends on. It must
// not be 0 while status prints "health FAILED", or anything gating on it treats
// an unreachable relay as fine.
test("exits non-zero when the health probe fails", () => {
  assert.equal(
    resolveExitCode({
      ...runningStatus,
      health: { detail: "fetch failed", ok: false },
    }),
    2,
  )
})

// Why: absent health is not passing health. Defaulting to 0 on missing data
// would make a broken relay exit 0.
test("treats absent health as not usable", () => {
  const status = { ...runningStatus }
  delete status.health

  assert.equal(resolveExitCode(status), 2)
})

// Why: 1 and 2 mean different things — no relay at all versus a relay that is
// up but cannot serve. They call for different responses.
test("separates not-running from running-but-broken", () => {
  assert.equal(resolveExitCode(baseStatus), 1)
  assert.equal(
    resolveExitCode({ ...runningStatus, deep: { detail: "http 401", ok: false } }),
    2,
  )
})

test("exits 0 only when running and healthy", () => {
  assert.equal(resolveExitCode(runningStatus), 0)
  assert.equal(resolveExitCode({ ...runningStatus, deep: { ms: 8, ok: true } }), 0)
})

// Why: after `npm i -g copilot-relay@X` without a restart, the CLI is the new
// version while the old process keeps serving. status must report the daemon's
// version, which is what you run it to check.
test("reports the daemon's version, not the CLI's", () => {
  const out = render({ ...runningStatus, daemonVersion: "0.2.6", version: "0.3.0" })

  assert.match(out, /version\s+0\.2\.6/)
})

// Why: the mismatch is the finding, and a bare version row reads as trivia
// beside a green health line. It has to say which build is serving, which is
// installed, and what to do about it.
test("surfaces a version mismatch and names the next step", () => {
  const out = render({ ...runningStatus, daemonVersion: "0.2.6", version: "0.3.0" })

  assert.match(out, /MISMATCH/)
  assert.match(out, /running relay is 0\.2\.6; 0\.3\.0 is installed/)
  assert.match(out, /copilot-relay restart/)
})

// Why: a stale build still serves traffic. Mapping that to 2 would tell every
// scripted caller the relay is broken when it is merely not the build you
// installed, so the mismatch is surfaced in text and the contract holds.
test("keeps exit code 0 on a version mismatch", () => {
  const mismatched = { ...runningStatus, daemonVersion: "0.2.6", version: "0.3.0" }

  assert.equal(hasVersionMismatch(mismatched), true)
  assert.equal(resolveExitCode(mismatched), 0)
})

// Why: the warning must fire only on a real difference. Warning when the
// versions agree would train users to ignore it.
test("stays quiet when daemon and CLI versions agree: the heading carries the version", () => {
  const matched = { ...runningStatus, daemonVersion: "0.3.0", version: "0.3.0" }
  const out = renderStatus(matched, false, true).join("\n")
  const ascii = renderStatus(matched, false, false)
  assert.equal(ascii[0], `copilot-relay 0.3.0 - ${matched.baseUrl}`)

  assert.equal(hasVersionMismatch(matched), false)
  assert.match(out, /^copilot-relay 0\.3\.0 · /m)
  assert.doesNotMatch(out, /^ {2}. version/m)
  assert.doesNotMatch(out, /MISMATCH/)
  assert.doesNotMatch(out, /is installed/)
})

test("home paths read from ~, the restart note fits, and every line of a normal status fits 80 columns", () => {
  const home = os.homedir()
  const status = {
    ...runningStatus,
    logPath: path.join(home, ".copilot-relay", "logs", "copilot-relay.2026-07-25.log"),
    configPath: path.join(home, ".copilot-relay", "config.yaml"),
  }
  const lines = renderStatus(status, false, true)

  assert.ok(lines.includes(`    log       ${path.join("~", ".copilot-relay", "logs", "copilot-relay.2026-07-25.log")}`), lines.join("\n"))
  assert.ok(lines.includes(`    config    ${path.join("~", ".copilot-relay", "config.yaml")}`))
  for (const line of lines) {
    assert.ok(displayWidth(line) <= 80, `${displayWidth(line)}: ${line}`)
  }
})

test("a daemon version or model ID holding control sequences prints without them", () => {
  const out = renderStatus({ ...runningStatus, daemonVersion: "0.2.6\u001b[31m", version: "0.3.0", models: ["evil\u001b[2Kmodel"] }, false, true).join("\n")

  assert.doesNotMatch(out, /\u001b/)
  assert.match(out, /0\.2\.6 — MISMATCH/)
  assert.match(out, /evilmodel/)
})

test("a health or upstream failure detail prints without control sequences or line breaks", () => {
  const out = renderStatus({
    ...runningStatus,
    health: { detail: "bad\u001b[2Jgateway\u009b31m", ok: false },
    deep: { detail: "http 500: line one\nline two\u001b[31m", ok: false },
  }, false, true)

  assert.doesNotMatch(out.join("\n"), /\u001b|\u009b/)
  assert.ok(out.some((line) => line.endsWith("health    FAILED — badgateway31m")), out.join("\n"))
  assert.ok(out.some((line) => /upstream {2}FAILED — http 500: line one ?line two$/.test(line)), out.join("\n"))
})

// Why: a daemon older than v0.3.1 reports no version at all. Unknown is not a
// mismatch — filling the gap with the CLI's version is precisely the bug, and
// warning on every old daemon would be noise.
test("reports unknown for a daemon that predates version reporting", () => {
  const unknown = { ...runningStatus }
  delete unknown.daemonVersion
  const out = render(unknown)

  assert.equal(hasVersionMismatch(unknown), false)
  assert.match(out, /version\s+unknown/)
  assert.doesNotMatch(out, /MISMATCH/)
  assert.equal(resolveExitCode(unknown), 0)
})

// Why: a stopped relay has no version to report, and printing a row about one
// would imply something was inspected.
test("omits the daemon version row when not running", () => {
  const out = render(baseStatus)

  assert.doesNotMatch(out, /version\s+unknown/)
  assert.doesNotMatch(out, /MISMATCH/)
})

// Why: the pid file is the source that covers a daemon which is up but not yet
// answering /healthz. It records the version of the process that wrote it, so
// it must survive the write/read round trip.
test("round-trips the daemon version through the pid file", async () => {
  await writeRelayPidFile({ host: "127.0.0.1", port: 4142 })

  const entry = await readRelayPidFileEntry()
  assert.equal(entry?.version, appVersion)

  await fs.rm(paths.pidPath, { force: true })
})

// Why: a pid file written before v0.3.1 has no version field. It must still
// parse — degrading to "unknown" — rather than being discarded as corrupt,
// which would make status report "not running" for a live relay.
test("reads a pre-v0.3.1 pid file without a version", async () => {
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(
    paths.pidPath,
    JSON.stringify({
      host: "127.0.0.1",
      pid: process.pid,
      port: 4142,
      startedAt: new Date().toISOString(),
    }),
  )

  const entry = await readRelayPidFileEntry()
  assert.equal(entry?.pid, process.pid)
  assert.equal(entry?.version, undefined)

  await fs.rm(paths.pidPath, { force: true })
})

// Why: a pid found by scanning every process on the machine, paired with an
// address taken from config, can describe a relay "running" on a port nothing
// listens on. Detection must be scoped to the port asked about.
test("ignores a pid file describing a different port", async () => {
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(
    paths.pidPath,
    JSON.stringify({
      host: "127.0.0.1",
      pid: process.pid,
      port: 4142,
      startedAt: new Date().toISOString(),
    }),
  )

  // Asked about 4199; the pid file describes 4142. Must not answer with it.
  assert.equal(
    await findRelayOnPort({ host: "127.0.0.1", port: 4199 }),
    undefined,
  )

  await fs.rm(paths.pidPath, { force: true })
})

test("returns nothing when no pid file and nothing is listening", async () => {
  await fs.rm(paths.pidPath, { force: true })

  assert.equal(
    await findRelayOnPort({ host: "127.0.0.1", port: 4199 }),
    undefined,
  )
})

// Why: status is the command you run when something looks wrong, so it shows
// every resolved config key, in text and in --json, and answers "which model is
// this actually routing to?".
test("renders every resolved config key", () => {
  const out = render(runningStatus)

  const expected: Array<[string, string]> = [
    ["host", "127.0.0.1"],
    ["port", "4142"],
    ["apiKey", "(unset — clients need no key)"],
    ["copilotBaseUrl", "https://api.githubcopilot.com"],
    ["logLevel", "info"],
    ["logRetentionDays", "3"],
    ["thinkEffort", "max"],
    ["upstreamTimeoutSeconds", "180"],
    ["youngGenerationMiB", "4"],
    ["models", "gpt-5.6-sol, claude-opus-5"],
  ]

  for (const [key, value] of expected) {
    assert.match(out, new RegExp(`^\\s+${key}\\s+${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"))
  }
})

// Why: an unset optional key rendered as a blank value is indistinguishable
// from a bug that dropped it. It has to say it is unset *and* what happens
// instead, because the fallback is not guessable from the key name.
test("names the fallback for an unset webSearchBackend", () => {
  const out = render(runningStatus)

  assert.match(out, /webSearchBackend\s+\(unset — first eligible selected Responses model\)/)
})

test("prints webSearchBackend when it is set", () => {
  const out = render({
    ...runningStatus,
    config: { ...baseConfig, webSearchBackend: "gpt-5.6-sol" },
  })

  assert.match(out, /^\s+webSearchBackend\s+gpt-5\.6-sol$/m)
  assert.doesNotMatch(out, /\(unset — first eligible selected Responses model\)/)
})

// Why: unset, upstreamProxy means the relay connects directly. A blank
// value would read like a bug that dropped the key, and "direct" is not
// guessable from the key name.
test("names the direct route for an unset upstreamProxy", () => {
  const out = render(runningStatus)

  assert.match(out, /^\s+upstreamProxy\s+\(unset — connects directly\)$/m)
})

test("shows a daily budget, or that none is set, in text and in --json", () => {
  assert.match(render(runningStatus), /^\s+dailyBudgetUsd\s+\(unset — no daily budget\)$/m)
  assert.equal(baseConfig.dailyBudgetUsd, null)
  assert.match(render({ ...runningStatus, config: { ...baseConfig, dailyBudgetUsd: 25 } }), /^\s+dailyBudgetUsd\s+25$/m)
})

test("prints upstreamProxy env as written", () => {
  const out = render({
    ...runningStatus,
    config: { ...baseConfig, upstreamProxy: "env" },
  })

  assert.match(out, /^\s+upstreamProxy\s+env$/m)
})

// Why: these are the values on disk, which is not the same question as what a
// live daemon is honouring. applyRuntimeConfig() does
// not rebind the socket on host/port changes and does not rebuild the upstream
// dispatcher on upstreamProxy changes — so printing every key beside a
// green health line would imply the running process had read values it has not.
test("flags the restart-only keys while running", () => {
  const out = render(runningStatus)

  assert.match(out, /host, port, upstreamProxy and youngGenerationMiB take effect\n {4}on restart/)
})

// Why: with nothing running every value applies at the next start, so the
// footnote would be noise. The config itself still shows — it is usually what
// you want to check before starting the relay again.
test("shows the config but not the restart note when not running", () => {
  const out = render(baseStatus)

  assert.match(out, /^\s+models\s+gpt-5\.6-sol, claude-opus-5$/m)
  assert.match(out, /^\s+upstreamTimeoutSeconds\s+180$/m)
  assert.doesNotMatch(out, /take effect on restart/)
})

// Why: JSON.stringify drops undefined properties. Leaving webSearchBackend or
// upstreamProxy optional would drop those keys on a default install and emit
// them on a customized one, so anything parsing `status --json` would see the
// key set change under it. null keeps every AppConfig key present.
test("keeps the --json config key set stable when optional keys are unset", () => {
  const parsed = JSON.parse(JSON.stringify(baseStatus)) as {
    config: Record<string, unknown>
  }

  assert.equal(Object.keys(parsed.config).length, 16)
  assert.ok("webSearchBackend" in parsed.config)
  assert.equal(parsed.config.webSearchBackend, null)
  assert.ok("upstreamProxy" in parsed.config)
  assert.equal(parsed.config.upstreamProxy, null)
})

// Why: the top-level logLevel/thinkEffort predate the config block and may be
// parsed by something, so they stay. They are safe to keep only because both
// they and config.* are derived from one appConfig — this pins that the
// mapping passes values through rather than transforming them, which is what
// makes the two impossible to disagree.
test("passes config values through unchanged except unset optional keys", () => {
  const appConfig = {
    apiKey: "",
    captureFailures: true,
    copilotBaseUrl: "https://example.invalid",
    models: ["gpt-x", "opus-x"],
    host: "0.0.0.0",
    logLevel: "debug" as const,
    logRetentionDays: 7,
    port: 4199,
    thinkEffort: "low" as const,
    upstreamTimeoutSeconds: 42,
    updateCheck: true,
    youngGenerationMiB: 0,
    webSearchBackend: undefined,
  }

  const status = toStatusConfig(appConfig)

  assert.equal(status.logLevel, appConfig.logLevel)
  assert.equal(status.thinkEffort, appConfig.thinkEffort)
  assert.equal(status.port, appConfig.port)
  assert.deepEqual(status.models, ["gpt-x", "opus-x"])
  assert.equal(status.webSearchBackend, null)
  assert.equal(status.upstreamProxy, null)
  assert.equal(status.claudeUpstreamApi, "auto")
})

// Config carrying a credential in the URL path, used for the disclosure tests
// below. This is a working custom-gateway shape: it is used as `${base}/models`.
const secretUrlConfig = {
  apiKey: "",
  captureFailures: true,
  copilotBaseUrl:
    "https://gateway.example/tenant/PATH_SENTINEL?key=QUERY_SENTINEL#FRAG_SENTINEL",
  models: ["gpt-5.6-sol", "claude-opus-5"],
  host: "127.0.0.1",
  logLevel: "info" as const,
  logRetentionDays: 3,
  port: 4142,
  thinkEffort: "max" as const,
  upstreamTimeoutSeconds: 180,
  updateCheck: true,
  youngGenerationMiB: 4,
  webSearchBackend: undefined,
}

const sentinels = ["PATH_SENTINEL", "QUERY_SENTINEL", "FRAG_SENTINEL"]

const secretConfigWith = (copilotBaseUrl: string) => ({
  ...secretUrlConfig,
  copilotBaseUrl,
})

// Why: the default base URL carries nothing secret, so redaction must not fire
// on it. A fix that mangles the common case would be worse than the bug.
test("leaves an origin-only copilot base url unchanged", () => {
  assert.equal(
    toStatusConfig(secretConfigWith("https://api.githubcopilot.com"))
      .copilotBaseUrl,
    "https://api.githubcopilot.com",
  )

  const out = render(runningStatus)
  assert.match(out, /^\s+copilotBaseUrl\s+https:\/\/api\.githubcopilot\.com$/m)
})

// Why: `status` is the command a user runs when reporting a problem, and
// its output is what they paste into an issue. A credential in the configured
// path must not survive into that text.
test("hides copilot base url path, query and fragment in text output", () => {
  const out = render({ ...runningStatus, config: toStatusConfig(secretUrlConfig) })

  for (const sentinel of sentinels) {
    assert.ok(!out.includes(sentinel), `status text leaked ${sentinel}`)
  }

  // The origin survives: it answers "which gateway is this talking to".
  assert.ok(out.includes("https://gateway.example"))
  assert.match(out, /copilotBaseUrl\s+https:\/\/gateway\.example \(path/)
})

// Why: --json is the machine-readable surface of the same command and is just
// as likely to be attached to a bug report.
test("hides copilot base url path, query and fragment in --json output", () => {
  const serialized = JSON.stringify(
    { ...runningStatus, config: toStatusConfig(secretUrlConfig) },
    null,
    2,
  )

  for (const sentinel of sentinels) {
    assert.ok(!serialized.includes(sentinel), `status --json leaked ${sentinel}`)
  }

  const parsed = JSON.parse(serialized) as { config: Record<string, unknown> }
  // Key set and count must not shift just because one value is now redacted.
  assert.equal(Object.keys(parsed.config).length, 16)
  assert.ok(String(parsed.config.copilotBaseUrl).includes("https://gateway.example"))
})

// Why: a proxy URL can carry a user name and password, and `status`
// output is what a user pastes into an issue. Text and --json show only the
// proxy's origin, and say that credentials were there.
test("hides upstreamProxy credentials in text and --json output", () => {
  const config = toStatusConfig({
    ...secretUrlConfig,
    copilotBaseUrl: "https://api.githubcopilot.com",
    upstreamProxy: "http://PROXY_USER_SENTINEL:PROXY_PASS_SENTINEL@proxy.example:3128",
  })
  const status = { ...runningStatus, config }
  const out = render(status)

  assert.doesNotMatch(out + JSON.stringify(status), /PROXY_USER_SENTINEL|PROXY_PASS_SENTINEL/)
  assert.equal(config.upstreamProxy, "http://proxy.example:3128 (credentials hidden)")
  assert.match(out, /^\s+upstreamProxy\s+http:\/\/proxy\.example:3128 \(credentials hidden\)$/m)

  const plain = toStatusConfig({ ...secretUrlConfig, upstreamProxy: "http://proxy.example:3128" })
  assert.equal(plain.upstreamProxy, "http://proxy.example:3128")
})

// Why: status writes config values
// straight to stdout, so raw control bytes in a config string could clear the
// line and paint status rows the relay never produced.
test("cannot inject terminal rows from a config value", () => {
  const injected = toStatusConfig(
    secretConfigWith(
      "https://gateway.example/\u001B[2K\rhealth     ok",
    ),
  )
  const out = render({ ...runningStatus, config: injected })

  assert.ok(
    !out.includes("\u001B"),
    "status text emitted a raw escape byte",
  )
  assert.ok(!out.includes("\r"), "status text emitted a raw carriage return")
  // The forged row must not appear as its own line.
  assert.doesNotMatch(out, /^health {5}ok$/m)
})

// Why: redaction must not disturb the contract every scripted caller depends
// on. Exit codes and the reported key order are unchanged by it.
test("keeps key order and exit codes unchanged under redaction", () => {
  const status = { ...runningStatus, config: toStatusConfig(secretUrlConfig) }
  const out = render(status)

  const order = [
    "host",
    "port",
    "apiKey",
    "copilotBaseUrl",
    "upstreamProxy",
    "logLevel",
    "logRetentionDays",
    "thinkEffort",
    "upstreamTimeoutSeconds",
    "youngGenerationMiB",
    "webSearchBackend",
    "models",
  ]
  const positions = order.map((key) => out.indexOf(`    ${key.padEnd(24)}`))

  assert.ok(
    positions.every((position, index) =>
      index === 0 ? position > -1 : position > positions[index - 1],
    ),
    `config rows out of order: ${positions.join(", ")}`,
  )

  assert.equal(resolveExitCode(status), 0)
  assert.equal(resolveExitCode({ ...status, running: false }), 1)
  assert.equal(
    resolveExitCode({ ...status, health: { ok: false } }),
    2,
  )
})

// Why: status output is pasted into bug reports, so the apiKey row says
// whether a key is set and never what it is, in text and in --json alike.
test("shows whether an apiKey is set, never the key itself", () => {
  const key = "STATUS_RENDER_KEY_SENTINEL"
  const status = {
    ...runningStatus,
    config: toStatusConfig({ ...secretConfigWith("https://api.githubcopilot.com"), apiKey: key }),
  }

  assert.equal(status.config.apiKey, "[redacted]")
  assert.match(render(status), /^\s+apiKey\s+\[redacted\]$/m)
  assert.ok(!render(status).includes(key))
  assert.ok(!JSON.stringify(status).includes(key))
})

// Why: with an apiKey set, the /v1 routes answer 401 without it, so the
// probes of those routes send it, and only when one is configured.
test("the models probe sends the apiKey only when one is configured", async (t) => {
  const calls: Array<{ url: unknown; headers: unknown }> = []
  t.mock.method(relayListener, "fetch", async (url: unknown, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers })
    return Response.json({ data: [{ id: "gpt-6-astra" }] })
  })

  assert.deepEqual(await readModels("http://127.0.0.1:4142", "probe-fixture-key-0001"), ["gpt-6-astra"])
  assert.deepEqual(await readModels("http://127.0.0.1:4142", ""), ["gpt-6-astra"])
  assert.deepEqual(calls, [
    { url: "http://127.0.0.1:4142/v1/models", headers: { "x-api-key": "probe-fixture-key-0001" } },
    { url: "http://127.0.0.1:4142/v1/models", headers: {} },
  ])
})

test("the deep probe sends the apiKey with its message request", async (t) => {
  let captured: RequestInit | undefined
  t.mock.method(relayListener, "fetch", async (_url: unknown, init?: RequestInit) => {
    captured = init
    return Response.json({
      ...exhaustedProbeResponse,
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
    })
  })

  const result = await checkDeep("http://127.0.0.1:4142", "gpt-6-astra[1m]", "probe-fixture-key-0001")

  assert.equal(result.ok, true)
  assert.deepEqual(captured?.headers, {
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    "x-api-key": "probe-fixture-key-0001",
  })
})

// Why: the key must never reach printed status, in text or --json. The
// config row is redacted, and the whole output is scrubbed as a backstop.
test("status command output never contains the configured apiKey", async (t) => {
  const { status: command } = await import("../../src/status")
  const key = "STATUS_COMMAND_KEY_SENTINEL"
  await fs.mkdir(paths.appDir, { recursive: true })
  // The key appears again in a displayed config field, outside the explicitly redacted apiKey row.
  await fs.writeFile(paths.configPath, ["port: 4199", "updateCheck: false", `apiKey: ${key}`, `webSearchBackend: ${key}`, ""].join("\n"))
  const output: string[] = []
  t.mock.method(console, "log", (value: unknown) => {
    output.push(String(value))
  })
  t.mock.method(console, "error", (value: unknown) => {
    output.push(String(value))
  })
  const originalExit = process.exitCode

  try {
    const run = command.run as (context: { args: Record<string, unknown> }) => Promise<void>
    await run({ args: { json: true } })
    await run({ args: {} })

    assert.equal(output.length, 2)
    assert.equal(JSON.parse(output[0]).config.apiKey, "[redacted]")
    assert.match(output[1], /^\s+apiKey\s+\[redacted\]$/m)
    // Even the complete rendered output must not disclose a key from another field.
    const visible = (text: string): string => text.replace(/[\x80-\x9f]|\p{Cf}|\p{Zl}|\p{Zp}/gu, "")
    assert.ok(output.every((text) => !visible(text).includes(key)), "status printed the key")
  } finally {
    process.exitCode = originalExit
    await fs.rm(paths.configPath, { force: true })
  }
})

test("consecutive status checks reread only the picked client's state and never repair its files", async () => {
  const { collectStatus } = await import("../../src/status")
  const { readClientPicks, saveClientPicks } = await import("../../src/lib/client-status")
  const { getCopilotProvidersPath } = await import("../../src/lib/defaults")
  const providers = getCopilotProvidersPath()
  const choice = await readClientPicks()
  await saveClientPicks(choice, setupTargets, ["copilot-cli"])
  await fs.writeFile(paths.configPath, "port: 4199\nupdateCheck: false\n")
  await fs.mkdir(path.dirname(providers), { recursive: true })
  try {
    await fs.writeFile(providers, "{}")
    const before = await collectStatus({ deep: false })
    assert.deepEqual(before.clientSetup.picked, [{ target: "copilot-cli", state: "unverified" }])
    assert.match(render(before), /\[x\] Copilot CLI\s+! Not verified/)
    await fs.writeFile(providers, "{broken")
    const after = await collectStatus({ deep: false })
    assert.deepEqual(after.clientSetup, {
      choice: "saved", picked: [{ target: "copilot-cli", state: "unreadable" }],
      unpicked: setupTargets.filter((target) => target !== "copilot-cli"), previous: [],
    })
    assert.match(render(after), /\[x\] Copilot CLI\s+\S+ Could not read settings/)
    assert.deepEqual(before.setup, after.setup)
    assert.equal(await fs.readFile(providers, "utf8"), "{broken")
    assert.equal(resolveExitCode({ ...after, running: true, health: { ok: true } }), 0)
  } finally {
    await fs.rm(choice.snapshot.requestedPath)
    await fs.rm(providers, { force: true })
    await fs.rm(paths.configPath)
  }
})

test("old receipts stay historical after a reorder and imply neither picks nor health", async () => {
  const { collectStatus } = await import("../../src/status")
  const { recordSetupSelection } = await import("../../src/lib/setup-receipt")
  const original = ["first", "second"]
  const reordered = ["second", "first"]
  const setModels = (models: string[]) => fs.writeFile(paths.configPath, `port: 4199\nupdateCheck: false\nmodels:\n  - ${models.join("\n  - ")}\n`)
  await fs.mkdir(paths.appDir, { recursive: true })
  await setModels(original)
  await recordSetupSelection("claude-code-cli", original)
  await recordSetupSelection("codex-cli", original)
  const before = await collectStatus({ deep: false })
  assert.equal(before.setup["claude-code-cli"], "current")
  assert.equal(before.setup["codex-cli"], "current")
  assert.equal(before.clientSetup.choice, "unrecorded")
  assert.deepEqual(before.clientSetup.picked, [])

  await setModels(reordered)
  await recordSetupSelection("codex-cli", reordered)
  const after = await collectStatus({ deep: false })
  assert.deepEqual(after.config.models, reordered)
  assert.equal(after.setup["claude-code-cli"], "stale")
  assert.equal(after.setup["codex-cli"], "current")
  const output = render(after)
  assert.match(output, /No client selection saved/)
  assert.match(output, /Previously set up: Claude Code CLI, Codex CLI/)
  assert.doesNotMatch(output, /\[x\]|Not selected|Files match setup|stale|unknown/)
  assert.match(output, /copilot-relay setup/)

  assert.equal(resolveExitCode(after), 1)
  assert.equal(resolveExitCode({ ...after, running: true, health: { ok: true } }), 0)
  assert.equal(resolveExitCode({ ...after, running: true, health: { ok: false } }), 2)
})

// Why: a connection attempt cut off at the time limit cannot be cancelled and would keep the process
// alive for seconds after its answer, so the command ends itself, but only then.
test("status ends the process itself only when the request to npm was cut off", async (t) => {
  const { status: command } = await import("../../src/status")
  await fs.writeFile(paths.configPath, "port: 4199\nupdateCheck: false\n")
  const originalExit = process.exitCode
  t.after(async () => {
    process.exitCode = originalExit
    await fs.rm(paths.configPath)
  })
  t.mock.method(console, "log", () => {})
  const exits: unknown[] = []
  t.mock.method(process, "exit", () => exits.push(process.exitCode))
  const run = command.run as (context: { args: Record<string, unknown> }) => Promise<void>
  await run({ args: {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(exits, [])

  t.mock.method(npmRegistry, "gaveUp", () => true)
  await run({ args: {} })
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()))
  assert.deepEqual(exits, [1])
})

test.after(async () => {
  childProcess.execFile = originalExecFile
  process.kill = originalKill
  syncBuiltinESMExports()
  await fs.rm(tempHome, { force: true, recursive: true })
  assert.deepEqual(signalCalls, [])

  // Each status also asks the system once about the background job.
  const isJobQuery = ({ file, args }: typeof discoveryCalls[number]) =>
    file === "launchctl" || file === "systemctl" || args.join(" ").includes("Get-ScheduledTask")
  const portLookups = discoveryCalls.filter((call) => !isJobQuery(call))
  assert.ok(discoveryCalls.filter(isJobQuery).every(({ args }) => /^(print|--user show|-NoProfile)/.test(args.join(" "))))

  // Each port lookup asked about 4199 only and never scanned every process.
  assert.equal(portLookups.length, 13)
  for (const { file, args } of portLookups) {
    if (process.platform === "win32") {
      assert.equal(file, "powershell.exe")
      assert.match(args.join(" "), /Get-NetTCPConnection -LocalPort 4199/)
      assert.doesNotMatch(args.join(" "), /Win32_Process/)
    } else {
      assert.equal(file, "lsof")
      assert.deepEqual(args, ["-nP", "-iTCP:4199", "-sTCP:LISTEN", "-t"])
    }
  }
})

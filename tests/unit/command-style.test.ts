import assert from "node:assert/strict"
import test from "node:test"
import { stripVTControlCharacters } from "node:util"

// paths.ts resolves the home directory when it is imported, and status and cache import it.
const { renderStatus, toStatusConfig } = await import("../../src/status")
const { renderSetupReport } = await import("../../src/setup")
const { renderCacheReport } = await import("../../src/lib/cache-report")
const { renderCopilotUsage, parseCopilotUsage } = await import("../../src/lib/usage")
const { renderReplay } = await import("../../src/replay")
const { renderProbeHeader, renderProbeSummary } = await import("../../src/lib/model-probe-output")
const { renderModelRows } = await import("../../src/lib/model-listing")

const bold = (text: string): string => `\u001b[1m${text}\u001b[22m`
const gray = (text: string): string => `\u001b[90m${text}\u001b[0m`

const config = toStatusConfig({
  apiKey: "",
  captureFailures: true,
  copilotBaseUrl: "https://api.githubcopilot.com",
  models: ["gpt-6.2-astra", "claude-opus-5.5"],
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
const running = {
  baseUrl: "http://127.0.0.1:4142",
  clientSetup: { choice: "saved" as const, picked: [], unpicked: [], previous: [] },
  config,
  configPath: "/home/u/.copilot-relay/config.yaml",
  daemonVersion: "0.8.1",
  deep: { ms: 890, ok: true },
  health: { ms: 2, ok: true },
  logLevel: "info",
  logPath: "/home/u/.copilot-relay/logs/copilot-relay.2026-11-21.log",
  models: ["gpt-6.2-astra[1m]"],
  pid: 4242,
  port: 4142,
  running: true,
  setup: { "codex-cli": "current" as const },
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  thinkEffort: "max",
  version: "0.8.1",
}

test("status bolds its title, section labels and the command to run, and grays detail", () => {
  const lines = renderStatus(running, true, true)

  assert.equal(lines[0], `${bold("copilot-relay 0.8.1")} · http://127.0.0.1:4142`)
  assert.ok(lines.includes(bold("Files")))
  assert.ok(lines.includes(bold("Config")))
  // A latency in parentheses is gray, also when a description follows it.
  assert.ok(lines.some((line) => line.endsWith(` ${gray("(2ms)")}`)))
  assert.ok(lines.some((line) => line.includes(` ${gray("(890ms)")} — end-to-end Copilot round trip`)))
  assert.ok(lines.some((line) => line.includes(gray("on restart; the rest hot-reload."))))
  // An unset setting's note is gray; a set value is plain.
  assert.ok(lines.some((line) => line.includes(gray("(unset — clients need no key)"))))

  const stopped = renderStatus({ ...running, running: false }, true, true)
  assert.ok(stopped.includes(`Start it with: ${bold("copilot-relay start")}`))
})

test("client picks stay green independently of their marked disk checks, with other clients muted", () => {
  const status: Parameters<typeof renderStatus>[0] = {
    ...running,
    clientSetup: {
      choice: "saved", picked: [
        { target: "codex-cli", state: "changed" }, { target: "codex-app", state: "match" },
        { target: "copilot-cli", state: "unreadable" },
      ], unpicked: ["claude-code-cli", "claude-code-app", "copilot-app"], previous: [],
    },
  }
  const lines = renderStatus(status, true, true)
  assert.deepEqual(lines.map(stripVTControlCharacters), renderStatus(status, false, true))
  assert.ok(lines.includes(bold("Selected clients")))
  const split = lines.indexOf(bold("Not selected"))
  assert.notEqual(split, -1)
  const selected = lines.slice(0, split).join("\n")
  for (const name of ["Codex CLI", "Codex app", "Copilot CLI"]) {
    assert.ok(selected.includes(`\u001b[32m[x] ${name}\u001b[0m`), name)
  }

  assert.match(selected, /\u001b\[33m! Changed since setup\u001b\[0m/)
  assert.match(selected, /\u001b\[32m✓ Files match setup\u001b\[0m/)
  assert.match(selected, /\u001b\[31m✗ Could not read settings\u001b\[0m/)
  assert.doesNotMatch(selected, /GitHub Copilot app|Claude Desktop|Claude Code CLI/)
  assert.match(selected, /Check file permissions/)
  assert.doesNotMatch(selected, /copilot-relay setup/)
  assert.ok(lines.slice(split + 1).some((line) => line.includes(gray("Claude Code CLI, Claude Desktop, GitHub Copilot app"))))
})

test("a setup retry names only the picked clients that need it in one bold command", () => {
  const lines = renderStatus({
    ...running, clientSetup: { choice: "saved", picked: [
      { target: "codex-cli", state: "missing" }, { target: "claude-code-cli", state: "selection-changed" },
      { target: "copilot-cli", state: "match" },
    ], unpicked: ["codex-app"], previous: [] },
  }, true, true)
  assert.deepEqual(lines.filter((line) => line.includes("copilot-relay setup")), [`  ${bold("copilot-relay setup codex-cli claude-code-cli")}`])
})

test("setup, usage, cache and replay emphasize their headings", () => {
  const setup = renderSetupReport([{ target: "codex-cli", path: "/x/config.toml", status: "applied" }], "http://127.0.0.1:4142", { color: true, unicode: true })
  assert.ok(setup.includes(bold("Next steps")))

  const usage = renderCopilotUsage(parseCopilotUsage({ copilot_plan: "business", quota_reset_date: "2026-12-01", quota_snapshots: {} }), true, true)
  assert.equal(usage[0], `${bold("Copilot plan")} · business · resets 2026-12-01`)

  const cache = renderCacheReport([{
    bucket: null, model: "claude-opus-5.5", route: "/v1/messages", requests: 3, unknownCacheRequests: 0, zeroCacheReadRequests: 0,
    totalInputTokens: 100, cacheReadTokens: 96, uncachedInputTokens: 4, cacheWriteTokens: null, hitRate: 0.96, belowGoal: false,
    warmRequests: 0, warmInputTokens: 0, warmCacheReadTokens: 0, warmHitRate: null,
  }], { view: "summary", goal: 95 }, true, true)
  assert.ok(cache[0].startsWith(`${bold("Prompt-cache hit rate")} · `), cache[0])
  assert.ok(cache[2].startsWith(`  ${bold("MODEL")}`))

  const replay = renderReplay({ verdict: "DIFF", exitCode: 2, differences: [{ path: "client.body", reason: "Value differs" }] }, true, true)
  assert.equal(replay[0], bold("Replay"))
  assert.ok(replay.includes(bold("Differences (1)")))
})

test("models --deep bolds its header row and Summary label", () => {
  assert.ok(renderProbeHeader(14, true).startsWith(`  ${bold("MODEL")}`))
  assert.ok(renderProbeSummary([], true).startsWith(bold("Summary:")))
  assert.equal(stripVTControlCharacters(renderProbeSummary([], true)), renderProbeSummary([]))
})

test("a search heading and the models --deep title are bold too", async () => {
  const { modelCheckTitle } = await import("../../src/lib/model-probe")
  assert.equal(modelCheckTitle(2, true, true), `${bold("Model check")} · 2 models · real Copilot usage`)
  assert.equal(modelCheckTitle(1, false, false), "Model check - 1 model - real Copilot usage")
})

test("models grays NAME", () => {
  const lines = renderModelRows([
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", chat: true, price: { input: 4, output: 20 } },
    { id: "gpt-6-luna", name: "GPT-6 Luna", chat: true, price: { input: 0.1, output: 0.5 } },
  ], 8, true)

  assert.ok(lines[1].includes(gray("Claude Opus 5.5")))
})

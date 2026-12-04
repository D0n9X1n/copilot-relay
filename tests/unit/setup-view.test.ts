import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { stripVTControlCharacters } from "node:util"
import type { SetupOutcome, SetupTarget } from "../../src/lib/client-setup"

// The test bootstrap owns this home and all client settings paths before setup is imported.
const { renderSetupReport } = await import("../../src/setup")
const { displayWidth } = await import("../../src/lib/terminal")
const { planClientSetup, applyClientSetup } = await import("../../src/lib/client-setup")
const { readSelectionDocument } = await import("../../src/lib/app-config")
const baseUrl = "http://127.0.0.1:4142"
const wiki = "https://github.com/D0n9X1n/copilot-relay/wiki/"
const destinations: Record<SetupTarget, string> = {
  "claude-code-cli": "EN-Models#claude-code-cli", "claude-code-app": "EN-Models#claude-desktop",
  "codex-cli": "EN-Codex#set-up-codex", "codex-app": "EN-Codex#set-up-codex",
  "copilot-cli": "EN-Copilot-App#set-up-copilot-cli", "copilot-app": "EN-Copilot-App#copilot-app",
}
const links = (lines: string[]): string[] => lines.filter((line) => line.startsWith("https://"))
const overrides = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_MAX_CONTEXT_TOKENS"]
const codex: SetupOutcome = { target: "codex-cli", path: path.join(os.homedir(), ".codex", "config.toml"), status: "applied" }
const results: SetupOutcome[] = [
  { target: "claude-code-cli", path: "settings.json", status: "overridden", summary: "Model and budget overrides take precedence.", detail: overrides.join(", ") },
  { target: "claude-code-app", path: "", status: "manual", summary: "Gateway setup needs a manual step.", omittedModels: ["gpt-one", "grok-two", "gemini-three"], detail: 'Apply {"inferenceModels":[{"name":"claude-opus"}]}.' },
  codex, { ...codex, target: "codex-app" },
  { target: "copilot-cli", path: "providers.json", status: "skipped", summary: "No client profile detected." },
  { target: "copilot-app", path: "", status: "manual", summary: "Add the relay as a provider.", detail: "OpenAI-compatible, wire API Responses, models: gpt-one. Anthropic, models: claude-opus." },
]

test("the default report separates results from actions, not raw diagnostics or duplicate writes", () => {
  const lines = renderSetupReport(results, baseUrl, { color: false, unicode: false, width: 80 })
  const output = lines.join("\n")
  const [resultsText, actions] = output.split("Needs attention")
  assert.match(resultsText, /Claude Code CLI\s+! overridden[^\n]*[Mm]odel and budget/)
  assert.match(resultsText, /Claude Desktop\s+! manual/)
  assert.match(resultsText, /Codex CLI and app\s+ok applied/)
  assert.match(resultsText, /Copilot CLI\s+- skipped[^\n]*[Nn]o client profile detected/)
  assert.match(resultsText, /GitHub Copilot app\s+! manual/)
  assert.equal((resultsText.match(/ok applied/g) ?? []).length, 1)
  assert.match(output, /3 (?:models )?omitted/i)
  assert.match(actions, /overrid/i)
  assert.match(actions, /gateway/i)
  assert.match(actions, /[Mm]odel providers/)
  assert.doesNotMatch(actions, /! manual|ok applied/)
  assert.doesNotMatch(output, /ANTHROPIC_|CLAUDE_CODE_|inferenceModels|wire API Responses, models|is not installed/)
  assert.deepEqual(new Set(links(lines)), new Set(Object.values(destinations).map((suffix) => wiki + suffix)))
  assert.equal(links(lines).length, 5)
  assert.ok(lines.every((line) => displayWidth(line) <= 80))
})

test("forty-column output wraps words and diagnostics but leaves each guide URL copyable", () => {
  const lines = renderSetupReport(results, baseUrl, { width: 40, details: true, unicode: false })
  const output = lines.join("\n")
  assert.match(output, /Details/)
  for (const key of overrides) {
    assert.ok(output.includes(key), key)
  }

  for (const id of ["gpt-one", "grok-two", "gemini-three"]) {
    assert.ok(output.includes(id), id)
  }

  assert.ok(output.includes(path.join("~", ".codex", "config.toml")))
  assert.equal(links(lines).length, 5)
  for (const line of lines.filter((line) => !links(lines).includes(line))) {
    assert.ok(displayWidth(line) <= 40, line)
  }

  const colored = renderSetupReport(results, baseUrl, { width: 40, details: true, color: true, unicode: false })
  assert.deepEqual(colored.map(stripVTControlCharacters), lines)
  assert.deepEqual(links(colored), links(lines))
  assert.ok(colored.some((line) => line.includes("\u001b[")))
})

test("the actual setup report distinguishes a missing profile from incompatible models", async () => {
  const { config } = await readSelectionDocument()
  const catalog = { baseUrl: "http://upstream.invalid", models: new Map([
    ["alpha", { supportedEndpoints: ["/responses"] }], ["chat-only", { name: "Chat Only", supportedEndpoints: ["/chat/completions"] }],
  ]) }
  const context = { appConfig: { ...config, models: ["alpha", "chat-only"], copilotBaseUrl: catalog.baseUrl }, catalog, baseUrl, force: false }
  const missing = await applyClientSetup(await planClientSetup(["codex-cli"], context))
  const missingReport = renderSetupReport(missing, baseUrl).join("\n")
  assert.match(missingReport, /skipped: Codex settings not found\./)
  assert.match(missingReport, /Install or open Codex once/)
  assert.doesNotMatch(missingReport, /not installed|not run here/i)

  const outcomes = await applyClientSetup(await planClientSetup(["codex-cli", "codex-app"], { ...context, force: true }))
  const report = renderSetupReport(outcomes, baseUrl).join("\n")
  assert.match(report, /Codex CLI and app.*applied.*Omitted: Chat Only/)
  assert.doesNotMatch(report, /chat-only/)
  assert.match(renderSetupReport(outcomes, baseUrl, { details: true }).join("\n"), /chat-only/)
})

test("a partly eligible selection keeps the restart action for the usable models", () => {
  for (const [target, restart] of [["codex-cli", /Restart Codex CLI/], ["claude-code-cli", /Restart Claude Code.*\/model/]] as const) {
    for (const status of ["applied", "unchanged"] as const) {
      const lines = renderSetupReport([{ ...codex, target, status, omittedModels: ["Chat Only"] }], baseUrl, { unicode: false })
      const [resultsText, actions] = lines.join("\n").split("Needs attention")
      assert.match(resultsText, /Omitted: Chat Only/)
      assert.match(actions, restart)
      assert.match(actions, /--details/)
      assert.doesNotMatch(actions, /ok applied|ok unchanged|Chat Only/)
    }
  }
})

test("a prepared Desktop import has a single copyable path after its action, even at 40 columns", () => {
  const file = path.join(os.homedir(), ".copilot-relay", "imports", `claude-desktop-${"a".repeat(64)}.json`)
  const action = "Use the file shown below: Import configuration → Apply Changes → Relaunch now."
  const row: SetupOutcome = { target: "claude-code-app", path: file, status: "manual", summary: "Ready to import", action, detail: "The import contains your relay credential." }
  for (const details of [true, false]) {
    const lines = renderSetupReport([row], baseUrl, { width: 40, details })
    const shown = lines.indexOf(file)
    assert.ok(shown > lines.findIndex((line) => line.includes("Apply Changes")))
    assert.equal(lines.filter((line) => line.includes("claude-desktop-")).length, 1)
    assert.deepEqual(links(lines), [wiki + destinations["claude-code-app"]])
    assert.doesNotMatch(lines.join("\n"), /inferenceGateway|apiKey/)
  }
})

test("backed-up originals are acknowledged once and restore paths appear only in details", () => {
  const original = path.join(os.homedir(), "Profile with spaces", "x".repeat(55), "config.toml")
  const copy = path.join(os.homedir(), ".copilot-relay", "backups", "a".repeat(64), "original.toml")
  for (const status of ["applied", "failed"] as const) {
    const shared = { ...codex, status, backups: [{ original, copy }] }
    const rows: SetupOutcome[] = [shared, { ...shared, target: "codex-app" }]
    const normal = renderSetupReport(rows, baseUrl)
    assert.match(normal.join("\n"), /[Ff]irst originals/)
    assert.ok(normal.includes("~/.copilot-relay/backups/"))
    assert.match(normal.join(" "), /To restore, close the client and copy its original settings back\./)
    assert.doesNotMatch(normal.join("\n"), /--details for restore|original\.toml|config\.toml/)
    const verbose = renderSetupReport(rows, baseUrl, { details: true, width: 40 })
    const details = verbose.join("\n")
    assert.equal(verbose.filter((line) => line === copy).length, 1)
    assert.equal(verbose.filter((line) => line === original).length, 1)
    assert.match(details, /[Cc]lose.*client/)
    assert.match(details, /[Cc]opy(?:.|\n)*back/)
    assert.deepEqual(links(verbose), links(normal))
  }

  assert.doesNotMatch(renderSetupReport([codex], baseUrl, { details: true }).join("\n"), /Originals saved|Restore to:/)
})

test("only equal Codex outcomes share a result; distinct results still share one guide", () => {
  for (const difference of [{ path: "other.toml" }, { detail: "different reason" }, { status: "failed" as const }, { omittedModels: ["other-model"] }]) {
    const lines = renderSetupReport([codex, { ...codex, target: "codex-app", ...difference }], baseUrl)
    assert.doesNotMatch(lines.join("\n"), /Codex CLI and app/)
    assert.match(lines.join("\n"), /Codex CLI\s+/)
    assert.match(lines.join("\n"), /Codex app\s+/)
    assert.deepEqual(links(lines), [wiki + destinations["codex-app"]])
  }
})

test("each single target gets only its fixed guide and an action appropriate to the result", () => {
  for (const target of Object.keys(destinations) as SetupTarget[]) {
    for (const status of ["applied", "unchanged", "manual", "overridden", "skipped", "failed"] as const) {
      const lines = renderSetupReport([{ target, status, path: "", detail: "\u001b]8;;https://private.invalid/key\u0007private\u001b]8;;\u0007" }], baseUrl, { unicode: false })
      assert.deepEqual(links(lines), [wiki + destinations[target]], `${target}: ${status}`)
      assert.doesNotMatch(lines.join("\n"), /\u001b|private/)
      if (status === "skipped" || status === "failed") {
        assert.match(lines.join("\n"), /retry|try again|--details/i)
        assert.doesNotMatch(lines.join("\n"), /choose a saved|successfully/i)
      }
    }
  }

  const pickers = renderSetupReport([results[0], results[4]].map((row) => ({ ...row, status: "applied", summary: undefined })), baseUrl).join("\n")
  assert.match(pickers, /Restart Claude Code.*\/model/)
  assert.match(pickers, /Restart Copilot CLI.*\/model/)
  assert.deepEqual(links(renderSetupReport([], baseUrl)), [])
})

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

// src/lib/paths reads the home directory on import, so redirect HOME and USERPROFILE (Windows) first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-one-million-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"
process.env.CODEX_HOME = path.join(home, "codex")
process.env.CLAUDE_CONFIG_DIR = path.join(home, "claude")
// These tests exercise setup in a clean fixture, not the invoking client's environment overrides.
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|MAX_|SUBAGENT_MODEL))/.test(key)) {
    delete process.env[key]
  }
}

const { planClaudeConfig } = await import("../../src/lib/claude-settings")
const { planClientSetup, applyClientSetup } = await import("../../src/lib/client-setup")
const { paths } = await import("../../src/lib/paths")
const { readAppConfig } = await import("../../src/lib/app-config")
const { getSelectedModelIds } = await import("../../src/lib/models")
const { runtimeState } = await import("../../src/lib/state")

test.after(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

test.afterEach(() => {
  delete runtimeState.modelRouting
  delete runtimeState.modelCatalog
  delete runtimeState.upstreamBaseUrl
})

const limitsFor = (window: number) => ({
  max_context_window_tokens: window,
  max_prompt_tokens: window,
  max_output_tokens: 1000,
})

// Each client's view of one selection at the threshold: just below 1M, exactly 1M, and unknown.
const cases = [
  { label: "999,999", window: 999_999 as number | undefined },
  { label: "1,000,000", window: 1_000_000 as number | undefined },
  { label: "unknown", window: undefined },
]

for (const { label, window } of cases) {
  const capabilities = window === undefined ? {} : { limits: limitsFor(window) }
  const oneMillion = window !== undefined && window >= 1_000_000

  test(`GET /v1/models offers the selection as ${oneMillion ? "<id>[1m]" : "its plain ID"} at a ${label} window`, () => {
    runtimeState.modelRouting = { models: ["gpt-fixture", "claude-opus-5.5"] }
    runtimeState.upstreamBaseUrl = "https://fixture.invalid"
    runtimeState.modelCatalog = {
      baseUrl: "https://fixture.invalid",
      models: new Map([["gpt-fixture", capabilities], ["claude-opus-5.5", {}]]),
    }

    assert.equal(getSelectedModelIds()[0], oneMillion ? "gpt-fixture[1m]" : "gpt-fixture")
  })

  test(`Claude Code CLI settings save the selection as ${oneMillion ? "<id>[1m]" : "its plain ID"} at a ${label} window`, async () => {
    const directory = await fs.mkdtemp(path.join(home, "settings-"))
    const configPath = path.join(directory, ".claude", "settings.json")
    const plan = await planClaudeConfig({
      baseUrl: "http://127.0.0.1:4142",
      configPath,
      models: [{ id: "gpt-fixture", capabilities }],
    })
    assert.equal((await plan.apply()).status, "applied")
    const settings = JSON.parse(await fs.readFile(configPath, "utf8"))
    const model = oneMillion ? "gpt-fixture[1m]" : "gpt-fixture"
    const context = oneMillion ? "1M" : label

    assert.equal(settings.model, model)
    assert.deepEqual(settings.modelPicker.options, [{
      model, label: window === undefined ? model : `gpt-fixture (${context} context)`, description: "Via Copilot Relay",
    }])
  })

  test(`the Codex catalog lists the bare selection with its own limits at a ${label} window`, async () => {
    const baseUrl = "https://fixture.invalid"
    const catalog = { baseUrl, models: new Map([["gpt-fixture", { ...capabilities, supportedEndpoints: ["/responses"] }]]) }
    const appConfig = { ...await readAppConfig(), copilotBaseUrl: baseUrl, models: ["gpt-fixture[1m]"] }
    const plan = await planClientSetup(["codex-cli"], { appConfig, baseUrl, catalog, force: true })
    const [outcome] = await applyClientSetup(plan)
    assert.equal(outcome.status, "applied")
    const [entry] = JSON.parse(await fs.readFile(paths.codexCatalogPath, "utf8")).models
    assert.equal(entry.slug, "gpt-fixture")
    assert.equal(entry.max_context_window, window)
  })

  test(`the Desktop import marks 1M support from the prompt limit at a ${label} window`, async () => {
    const baseUrl = "http://localhost:4142"
    const model = "claude-sonnet-fixture"
    const catalog = { baseUrl, models: new Map([[model, { ...capabilities, supportedEndpoints: ["/v1/messages"] }]]) }
    const appConfig = { ...await readAppConfig(), apiKey: "", copilotBaseUrl: baseUrl, claudeUpstreamApi: "auto" as const, models: [model] }
    const [row] = await applyClientSetup(await planClientSetup(["claude-code-app"], { baseUrl, appConfig, catalog, force: true }))
    assert.equal(row.status, "manual")
    const gateway = JSON.parse(await fs.readFile(row.path, "utf8"))
    assert.deepEqual(gateway.inference.credential, { kind: "static", apiKey: "dummy" })
    const [entry] = gateway.models.list
    assert.equal(entry.name, "claude-sonnet-fixture")
    assert.equal(entry.supports1m, oneMillion ? true : undefined)
    assert.equal(entry.prefer1m, oneMillion ? true : undefined)
  })
}

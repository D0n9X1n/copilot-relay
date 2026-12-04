import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { CopilotModelCatalog } from "../../src/copilot/models"
import type { AppConfig } from "../../src/lib/app-config"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-client-plan-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = path.join(home, "codex")
process.env.CLAUDE_CONFIG_DIR = path.join(home, "claude")
const setup = await import("../../src/lib/client-setup")
const { paths } = await import("../../src/lib/paths")
const catalog: CopilotModelCatalog = {
  baseUrl: "http://upstream.invalid",
  models: new Map([
    ["alpha", { name: "Alpha", supportedEndpoints: ["/responses"] }],
    ["chat-only", { supportedEndpoints: ["/chat/completions"] }],
    ["native-only", { supportedEndpoints: ["/v1/messages"] }],
    ["unknown", {}],
    ["claude-sonnet-5", { supportedEndpoints: ["/v1/messages"] }],
  ]),
}
const context = (models: string[]) => ({
  appConfig: { models, apiKey: "fixture-private-key", copilotBaseUrl: catalog.baseUrl, claudeUpstreamApi: "auto" } as AppConfig,
  baseUrl: "http://127.0.0.1:4142",
  catalog,
  force: true,
})

test("one read-only preview applies both Codex targets once and reports excluded IDs", async () => {
  const selection = context(["alpha", "chat-only", "claude-sonnet-5"])
  const plan = await setup.planClientSetup(["codex-app", "codex-cli", "codex-cli"], selection)
  assert.deepEqual(plan.rows.map((row) => row.target), ["codex-app", "codex-cli"])
  assert.deepEqual(await fs.readdir(home), [])
  assert.doesNotMatch(JSON.stringify(plan), /fixture-private-key/)
  assert.match(plan.rows[0]!.detail ?? "", /chat-only.*responses/i)
  const outcomes = await setup.applyClientSetup(plan)
  assert.deepEqual(outcomes, plan.rows)
  const entries = JSON.parse(await fs.readFile(paths.codexCatalogPath, "utf8")).models
  assert.deepEqual(entries.map((entry: { slug: string }) => entry.slug), ["alpha", "claude-sonnet-5"])
  const next = await setup.planClientSetup(["codex-cli", "codex-app"], context(["alpha", "claude-sonnet-5"]))
  assert.deepEqual((await setup.applyClientSetup(next)).map((row) => row.status), ["unchanged", "unchanged"])
})

test("no target does nothing and unverifiable or incompatible selections give a reason without writing", async () => {
  assert.deepEqual(await setup.applyClientSetup(await setup.planClientSetup([], context([]))), [])
  const before = await fs.readFile(paths.codexCatalogPath, "utf8")
  for (const [ids, reason] of [[[], /no .*selected/i], [["missing"], /missing.*catalog/i], [["native-only"], /native-only.*responses/i], [["unknown"], /unknown.*endpoint/i]] as const) {
    const plan = await setup.planClientSetup(["codex-cli"], context([...ids]))
    assert.match(plan.rows[0]!.detail ?? "", reason)
    assert.notEqual((await setup.applyClientSetup(plan))[0]!.status, "applied")
    assert.equal(await fs.readFile(paths.codexCatalogPath, "utf8"), before)
  }
})

test("Claude CLI skips an unused home unless forced, then previews the eligible picker", async () => {
  const selection = context(["alpha", "native-only"])
  const before = await setup.planClientSetup(["claude-code-cli"], { ...selection, force: false })
  assert.equal(before.rows[0]?.status, "skipped")
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|MAX_|SUBAGENT_MODEL))/.test(key)))
  for (const key of Object.keys(env)) {
    delete process.env[key]
  }

  try {
    const plan = await setup.planClientSetup(["claude-code-cli"], selection)
    assert.match(plan.rows[0]!.detail ?? "", /native-only.*Messages/)
    await assert.rejects(fs.stat(process.env.CLAUDE_CONFIG_DIR!), { code: "ENOENT" })
    const result = await setup.applyClientSetup(plan)
    assert.equal(result[0]!.status, "applied")
    assert.deepEqual(JSON.parse(await fs.readFile(result[0]!.path, "utf8")).modelPicker.options, [{ model: "alpha", label: "Alpha" }])
  } finally {
    Object.assign(process.env, env)
  }
})

test("catalog labels cannot put a credential in an unkeyed catalog or a control sequence in a picker", async () => {
  const selection = context(["label-test"])
  const catalog = { ...selection.catalog, models: new Map([["label-test", { supportedEndpoints: ["/responses"], name: "\u001b[31mName fixture-private-key" }]]) }
  const plan = await setup.planClientSetup(["codex-cli"], { ...selection, catalog })
  assert.equal((await setup.applyClientSetup(plan))[0]!.status, "applied")
  const raw = await fs.readFile(paths.codexCatalogPath, "utf8")
  const label = JSON.parse(raw).models[0].display_name
  assert.doesNotMatch(raw, /fixture-private-key/)
  assert.equal(label, "Name [redacted]")
})

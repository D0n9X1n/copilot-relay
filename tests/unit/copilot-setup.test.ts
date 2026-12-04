import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { AppConfig } from "../../src/lib/app-config"
import type { CopilotModelCatalog } from "../../src/copilot/models"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-byok-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = path.join(home, ".codex")
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude")
process.env.COPILOT_HOME = path.join(home, ".copilot")
process.env.COPILOT_PROVIDERS_CONFIG = path.join(home, "override", "providers.json")
const { planClientSetup, applyClientSetup } = await import("../../src/lib/client-setup")
const catalog: CopilotModelCatalog = { baseUrl: "http://catalog.invalid", models: new Map([
  ["alpha", { supportedEndpoints: ["/responses"], name: "Friendly Alpha" }],
  ["beta", { supportedEndpoints: ["/chat/completions"], name: "Friendly Beta" }],
]) }
const context = { appConfig: { models: ["alpha", "beta"], copilotBaseUrl: catalog.baseUrl, apiKey: "fixture-explicit-key" } as AppConfig, catalog, baseUrl: "http://127.0.0.1:4142", force: true }

test("Copilot app offers provider discovery first and copyable settings only for eligible wire APIs", async () => {
  const [row] = await applyClientSetup(await planClientSetup(["copilot-app"], context))
  assert.equal(row.status, "manual")
  const action = row.action ?? ""
  assert.match(action, /already connected.*discover.*Settings.*Model providers.*Add provider/i)
  assert.match(action, /OpenAI-compatible.*Responses.*http:\/\/127\.0\.0\.1:4142\/v1/)
  assert.match(action, /Anthropic.*http:\/\/127\.0\.0\.1:4142(?!\/)/)
  assert.ok(action.split(/\s+/).includes(context.baseUrl))
  assert.ok(action.split(/\s+/).includes(`${context.baseUrl}/v1`))
  assert.match(action, /^[\x20-\x7e]+$/)
  assert.match(action, /enter your relay API key.*placeholder/i)
  assert.doesNotMatch(JSON.stringify(row), /fixture-explicit-key|alpha|beta|installed/i)
  for (const [id, excluded] of [["alpha", "Anthropic"], ["beta", "Responses"]]) {
    const appConfig = { ...context.appConfig, models: [id] }
    const [oneRoute] = await applyClientSetup(await planClientSetup(["copilot-app"], { ...context, appConfig }))
    assert.ok(!oneRoute.action?.includes(excluded))
  }

  assert.deepEqual(await fs.readdir(home), [])
})

test("Copilot CLI merges owned models in selected order and retains foreign providers and credentials", async () => {
  const file = process.env.COPILOT_PROVIDERS_CONFIG!
  await fs.mkdir(path.dirname(file), { recursive: true })
  const foreign = { name: "mine", type: "openai", baseUrl: "https://foreign.invalid", apiKey: "foreign-secret" }
  const userModel = { provider: "mine", id: "alpha", name: "Other alpha" }
  await fs.writeFile(file, JSON.stringify({ providers: [foreign], models: [userModel], unrelated: 42 }))
  process.env.COPILOT_PROVIDER_BASE_URL = "https://ignored.invalid"
  try {
    const plan = await planClientSetup(["copilot-cli"], context)
    assert.equal(plan.rows[0]!.path, file)
    assert.equal((await applyClientSetup(plan))[0]!.status, "applied")
    const result = JSON.parse(await fs.readFile(file, "utf8"))
    assert.deepEqual(result.providers[0], foreign)
    assert.equal(result.unrelated, 42)
    const [responses, messages] = result.providers.slice(1)
    // The provider name is part of the slash-completion ID, not just picker text.
    assert.match(responses.name, /^[a-z0-9-]+$/)
    assert.match(messages.name, /^[a-z0-9-]+$/)
    assert.equal(responses.baseUrl, `${context.baseUrl}/v1`)
    assert.equal(responses.type, "openai")
    assert.equal(responses.wireApi, "responses")
    assert.equal(messages.type, "anthropic")
    assert.equal(messages.baseUrl, context.baseUrl)
    assert.equal(messages.apiKey, context.appConfig.apiKey)
    assert.deepEqual(result.models, [userModel, { provider: responses.name, id: "alpha", name: "Friendly Alpha" }, { provider: messages.name, id: "beta", name: "Friendly Beta" }])
    assert.doesNotMatch(JSON.stringify(plan), /foreign-secret|fixture-explicit-key/)
    const next = await planClientSetup(["copilot-cli"], context)
    assert.equal((await applyClientSetup(next))[0]!.status, "unchanged")
    if (process.platform !== "win32") {
      await fs.chmod(file, 0o644)
      assert.equal((await applyClientSetup(await planClientSetup(["copilot-cli"], context)))[0]!.status, "applied")
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
    }

    const fewer = { ...context, appConfig: { ...context.appConfig, models: ["beta"] } }
    await applyClientSetup(await planClientSetup(["copilot-cli"], fewer))
    const updated = JSON.parse(await fs.readFile(file, "utf8"))
    assert.deepEqual(updated.providers, [foreign, messages])
    assert.deepEqual(updated.models, [userModel, result.models[2]])
    for (const raw of ["{bad", '{"providers":{}}', JSON.stringify({ providers: [messages], models: [] })]) {
      await fs.writeFile(file, raw)
      const [row] = await applyClientSetup(await planClientSetup(["copilot-cli"], context))
      assert.equal(row!.status, "failed")
      assert.equal(await fs.readFile(file, "utf8"), raw)
    }
  } finally {
    delete process.env.COPILOT_PROVIDER_BASE_URL
  }
})

test("legacy provider environment outranks the default Copilot home but never modifies the shell", async () => {
  const override = process.env.COPILOT_PROVIDERS_CONFIG!
  delete process.env.COPILOT_PROVIDERS_CONFIG
  process.env.COPILOT_PROVIDER_BASE_URL = "https://conflict.invalid"
  try {
    const [row] = await applyClientSetup(await planClientSetup(["copilot-cli"], context))
    assert.equal(row!.status, "overridden")
    assert.equal(row!.path, path.join(process.env.COPILOT_HOME!, "providers.json"))
    assert.match(row!.detail ?? "", /COPILOT_PROVIDER_BASE_URL/)
    assert.doesNotMatch(JSON.stringify(row), /conflict.invalid/)
    await assert.rejects(fs.stat(row!.path), { code: "ENOENT" })
    assert.equal(process.env.COPILOT_PROVIDER_BASE_URL, "https://conflict.invalid")
  } finally {
    delete process.env.COPILOT_PROVIDER_BASE_URL
    process.env.COPILOT_PROVIDERS_CONFIG = override
  }
})

test("adding relay models later does not claim a reserved provider the user added independently", async () => {
  const file = process.env.COPILOT_PROVIDERS_CONFIG!
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "{}")
  const one = { ...context, appConfig: { ...context.appConfig, models: ["alpha"] } }
  await applyClientSetup(await planClientSetup(["copilot-cli"], one))
  const parsed = JSON.parse(await fs.readFile(file, "utf8"))
  parsed.providers.push({ name: "copilot-relay-anthropic", type: "anthropic", baseUrl: "https://foreign.invalid", apiKey: "foreign-secret" })
  const original = JSON.stringify(parsed)
  await fs.writeFile(file, original)
  const [row] = await applyClientSetup(await planClientSetup(["copilot-cli"], context))
  assert.equal(row!.status, "failed")
  assert.equal(await fs.readFile(file, "utf8"), original)
})

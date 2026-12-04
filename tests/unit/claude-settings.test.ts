import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-picker-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude")
process.env.CODEX_HOME = path.join(home, ".codex")
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTHROPIC_|CLAUDE_CODE_(?:USE_|MAX_|SUBAGENT_MODEL))/.test(key)) {
    delete process.env[key]
  }
}

const { planClaudeConfig } = await import("../../src/lib/claude-settings")
const models = [
  { id: "alpha", capabilities: { name: "Alpha Display", limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 1_000_000, max_output_tokens: 128_000 } } },
  { id: "beta", capabilities: { limits: { max_context_window_tokens: 200_000, max_prompt_tokens: 170_000, max_output_tokens: 16_000 } } },
]
const fixture = async () => ({ configPath: path.join(await fs.mkdtemp(path.join(home, "case-")), "settings.json"), baseUrl: "http://127.0.0.1:4142", models })

test("the picker uses real models, labels and the common safe budgets without moving foreign credentials", async () => {
  const input = await fixture()
  await fs.writeFile(input.configPath, JSON.stringify({ theme: "dark", permissions: { allow: ["Read"] }, env: {
    ANTHROPIC_BASE_URL: "https://foreign.invalid", ANTHROPIC_AUTH_TOKEN: "foreign-secret", KEEP: "yes",
  } }))
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
  const raw = await fs.readFile(input.configPath, "utf8")
  assert.doesNotMatch(raw, /foreign/)
  const settings = JSON.parse(raw)
  assert.deepEqual(settings.modelPicker, { replaceBuiltInOptions: true, options: [{ model: "alpha[1m]", label: "Alpha Display" }, { model: "beta", label: "beta" }] })
  assert.equal(settings.model, "alpha[1m]")
  assert.equal(settings.theme, "dark")
  assert.deepEqual(settings.permissions, { allow: ["Read"] })
  assert.deepEqual(settings.env, { ANTHROPIC_BASE_URL: input.baseUrl, ANTHROPIC_AUTH_TOKEN: "dummy", KEEP: "yes", CLAUDE_CODE_AUTO_MODE_SERVER: "0", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000", COPILOT_RELAY_MANAGED_LIMITS: "200000:16000" })
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
  const current = await planClaudeConfig(input)
  await fs.writeFile(input.configPath, '{"model":"new choice"}')
  assert.equal((await current.apply()).status, "failed")
  assert.equal(await fs.readFile(input.configPath, "utf8"), '{"model":"new choice"}')
})

test("unknown limits do not invent budgets and a saved model environment override is reported", async () => {
  const input = await fixture()
  await fs.writeFile(input.configPath, JSON.stringify({ env: { ANTHROPIC_MODEL: "another-model" } }))
  const plan = await planClaudeConfig({ ...input, models: [models[0]!, { id: "unknown" }] })
  assert.equal(plan.status, "overridden")
  assert.match(plan.detail ?? "", /ANTHROPIC_MODEL/)
  await plan.apply()
  const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  assert.equal(settings.env.ANTHROPIC_MODEL, "another-model")
  assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined)
  assert.equal(settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined)
})

test("unrelated credentials, malformed JSON and unexpected managed shapes are never overwritten", async () => {
  const input = await fixture()
  for (const raw of ["", "{bad", "null", "[]", '{"env":[]}', '{"model":8}', '{"modelPicker":[]}', '{"env":{"ANTHROPIC_API_KEY":"foreign-secret"}}', '{"apiKeyHelper":"private-command"}']) {
    await fs.writeFile(input.configPath, raw)
    const result = await (await planClaudeConfig(input)).apply()
    assert.match(result.status, /failed|manual/)
    assert.doesNotMatch(JSON.stringify(result), /foreign-secret|private-command/)
    assert.equal(await fs.readFile(input.configPath, "utf8"), raw)
  }
})

test("a symlinked credential file stays linked, private and atomic, including when its content is current", { skip: process.platform === "win32" }, async () => {
  const input = { ...await fixture(), apiKey: "fixture-explicit-key" }
  const real = path.join(path.dirname(input.configPath), "managed.json")
  await fs.writeFile(real, "{}\n", { mode: 0o644 })
  await fs.symlink(real, input.configPath)
  const reader = await fs.open(real)
  try {
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
    assert.equal(await reader.readFile("utf8"), "{}\n")
  } finally {
    await reader.close()
  }

  const bytes = await fs.readFile(real, "utf8")
  assert.equal(JSON.parse(bytes).env.ANTHROPIC_AUTH_TOKEN, input.apiKey)
  await fs.chmod(real, 0o644)
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
  assert.equal((await fs.stat(real)).mode & 0o777, 0o600)
  assert.equal(await fs.readlink(input.configPath), real)
  assert.equal(await fs.readFile(real, "utf8"), bytes)
})

test("a conflicting shell endpoint or API key is reported without writing credentials", async () => {
  const input = { ...await fixture(), apiKey: "fixture-explicit-key" }
  process.env.ANTHROPIC_BASE_URL = "https://different.invalid"
  try {
    const result = await (await planClaudeConfig(input)).apply()
    assert.equal(result.status, "overridden")
    assert.match(result.detail ?? "", /ANTHROPIC_BASE_URL/)
    assert.doesNotMatch(JSON.stringify(result), /different.invalid|fixture-explicit-key/)
    await assert.rejects(fs.stat(input.configPath), { code: "ENOENT" })
  } finally {
    delete process.env.ANTHROPIC_BASE_URL
  }
})

test("changing the selection updates only picker-owned token limits, including removing unknown limits", async () => {
  const input = await fixture()
  await (await planClaudeConfig(input)).apply()
  const smaller = { id: "small", capabilities: { limits: { max_output_tokens: 8000, max_prompt_tokens: 92000, max_context_window_tokens: 100000 } } }
  const plan = await planClaudeConfig({ ...input, models: [smaller] })
  assert.equal((await plan.apply()).status, "applied")
  const read = async () => JSON.parse(await fs.readFile(input.configPath, "utf8"))
  const previous = await read()
  assert.equal(previous.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "100000")
  assert.equal(previous.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "8000")
  previous.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = "4096"
  await fs.writeFile(input.configPath, JSON.stringify(previous))
  const unknown = await planClaudeConfig({ ...input, models: [{ id: "unknown" }] })
  assert.equal((await unknown.apply()).status, "overridden")
  const next = await read()
  assert.equal(next.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined)
  assert.equal(next.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "4096")
})

test("refuses malformed picker entries, credentials and limits instead of replacing their values", async () => {
  const input = await fixture()
  for (const value of [
    { modelPicker: { options: [42] } }, { modelPicker: { options: [{ model: 4 }] } },
    { modelPicker: { replaceBuiltInOptions: "false" } }, { env: { ANTHROPIC_BASE_URL: [] } },
    { env: { ANTHROPIC_AUTH_TOKEN: { key: "private-token" } } }, { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: 4000 } },
  ]) {
    const raw = JSON.stringify(value)
    await fs.writeFile(input.configPath, raw)
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "failed")
    assert.equal(await fs.readFile(input.configPath, "utf8"), raw)
  }
})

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

const { planClaudeConfig, sessionClaudeSettings } = await import("../../src/lib/claude-settings")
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
  assert.deepEqual(settings.modelPicker, { replaceBuiltInOptions: true, options: [
    { model: "alpha[1m]", label: "Alpha Display (1M context)", description: "Via Copilot Relay" },
    { model: "beta", label: "beta (200K context)", description: "Via Copilot Relay" },
  ] })
  assert.equal(settings.model, "alpha[1m]")
  assert.equal(settings.theme, "dark")
  assert.deepEqual(settings.permissions, { allow: ["Read"] })
  const { COPILOT_RELAY_MANAGED_DESCRIPTIONS, ...otherEnv } = settings.env
  assert.match(COPILOT_RELAY_MANAGED_DESCRIPTIONS, /^[0-9a-f]{64} [0-9a-f]{64}$/)
  assert.deepEqual(otherEnv, { ANTHROPIC_BASE_URL: input.baseUrl, ANTHROPIC_AUTH_TOKEN: "dummy", KEEP: "yes", CLAUDE_CODE_AUTO_MODE_SERVER: "0", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16000", COPILOT_RELAY_MANAGED_LIMITS: "200000:16000", ANTHROPIC_DEFAULT_HAIKU_MODEL: "alpha[1m]", COPILOT_RELAY_MANAGED_BACKGROUND_MODEL: "alpha[1m]" })
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
  const current = await planClaudeConfig(input)
  await fs.writeFile(input.configPath, '{"model":"new choice"}')
  assert.equal((await current.apply()).status, "failed")
  assert.equal(await fs.readFile(input.configPath, "utf8"), '{"model":"new choice"}')
})

test("catalog context tags do not duplicate or contradict the verified picker context", async () => {
  const input = { ...await fixture(), models: [
    { ...models[0]!, capabilities: { ...models[0]!.capabilities, name: "Alpha (preview) (1M)" } },
    { id: "beta", capabilities: { ...models[1]!.capabilities, name: "Beta (1M context)" } },
    { id: "unknown", capabilities: { name: "Unknown [1m]" } },
  ] }
  await (await planClaudeConfig(input)).apply()
  const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  assert.deepEqual(settings.modelPicker.options.map((row: { label: string }) => row.label), [
    "Alpha (preview) (1M context)", "Beta (200K context)", "Unknown",
  ])
})

test("picker descriptions use catalog token prices before premium multipliers, including zero", async () => {
  const input = { ...await fixture(), models: [
    { id: "priced", capabilities: { price: { input: 0.25, output: 3.75 }, multiplier: 2 } },
    { id: "free", capabilities: { price: { input: 0, output: 0 } } },
    { id: "premium", capabilities: { multiplier: 1.5 } },
    { id: "included", capabilities: { multiplier: 0 } },
    { id: "unknown" },
  ] }
  await (await planClaudeConfig(input)).apply()
  const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  assert.deepEqual(settings.modelPicker.options.map((row: { description: string }) => row.description), [
    "Via Copilot Relay · $0.25 input / $3.75 output per 1M tokens",
    "Via Copilot Relay · $0 input / $0 output per 1M tokens",
    "Via Copilot Relay · 1.5× premium request multiplier",
    "Via Copilot Relay · 0× premium request multiplier",
    "Via Copilot Relay",
  ])
})

test("only the same picker ID contributes a custom description and behavior, never a label, alias or credentials", async () => {
  const input = { ...await fixture(), models: [models[0]!, { id: "claude-opus-5" }, { id: "beta" }] }
  await fs.writeFile(input.configPath, JSON.stringify({ modelPicker: { options: [
    { model: "ALPHA[1M]", label: "Custom title", description: "My writing model", behavesAs: "sonnet", apiKey: "fixture-row-secret" },
    { model: "opus", label: "claude-opus-5", description: "Other model", behavesAs: "opus" },
    { model: "be[1m]ta", description: "Not a suffix", behavesAs: "haiku" },
  ] } }))
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
  const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  assert.deepEqual(settings.modelPicker.options, [
    { model: "alpha[1m]", label: "Alpha Display (1M context)", description: "My writing model", behavesAs: "sonnet" },
    { model: "claude-opus-5", label: "claude-opus-5", description: "Via Copilot Relay" },
    { model: "beta", label: "beta", description: "Via Copilot Relay" },
  ])
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
})

test("ambiguous old picker rows and empty custom fields yield plain generated options", async () => {
  const input = await fixture()
  await fs.writeFile(input.configPath, JSON.stringify({ modelPicker: { options: [
    { model: "alpha", description: "First", behavesAs: "opus" },
    { model: "ALPHA[1m]", description: "Second", behavesAs: "sonnet" },
    { model: "beta", description: "   ", behavesAs: "" },
  ] } }))
  await (await planClaudeConfig(input)).apply()
  const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  assert.deepEqual(settings.modelPicker.options, [
    { model: "alpha[1m]", label: "Alpha Display (1M context)", description: "Via Copilot Relay" },
    { model: "beta", label: "beta (200K context)", description: "Via Copilot Relay" },
  ])
})

test("reapplying refreshes generated billing but preserves user edits, even when they resemble generated copy", async () => {
  const input = { ...await fixture(), models: [
    { id: "alpha", capabilities: { price: { input: 1, output: 2 } } }, { id: "beta", capabilities: { multiplier: 2 } },
    { id: "custom" }, { id: "unknown" },
  ] }
  await (await planClaudeConfig(input)).apply()
  const read = async () => JSON.parse(await fs.readFile(input.configPath, "utf8"))
  const saved = await read()
  const edit = "Via Copilot Relay · $9 input / $4 output per 1M tokens"
  saved.modelPicker.options[2].description = edit
  await fs.writeFile(input.configPath, JSON.stringify(saved))
  const changed = { ...input, models: [
    { id: "custom", capabilities: { multiplier: 0 } }, { id: "beta", capabilities: { multiplier: 0.5 } },
    { id: "unknown", capabilities: { price: { input: 0, output: 0 } } }, { id: "alpha", capabilities: { price: { input: 2, output: 3 } } },
  ] }
  assert.equal((await (await planClaudeConfig(changed)).apply()).status, "applied")
  assert.deepEqual((await read()).modelPicker.options.map((row: { description: string }) => row.description), [
    edit, "Via Copilot Relay · 0.5× premium request multiplier", "Via Copilot Relay · $0 input / $0 output per 1M tokens",
    "Via Copilot Relay · $2 input / $3 output per 1M tokens",
  ])
  assert.equal((await (await planClaudeConfig(changed)).apply()).status, "unchanged")
})

test("picker metadata never persists controls, escape payloads, or current and replaced credentials", async () => {
  const input = { ...await fixture(), apiKey: "fixture-new-token", models: [
    { id: "alpha", capabilities: { name: "\u001b[31mA\u001b[0m\u001b]0;hidden-title\u0007lpha‮" } },
    { id: "beta", capabilities: { name: "fixture-new-token" } },
  ] }
  await fs.writeFile(input.configPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "fixture-old-token" }, modelPicker: { options: [
    { model: "alpha", description: "My \u001b[32mplain\u001b[0m\r\n note\u001b]8;;private-target\u001b\\\u001b]8;;\u001b\\ fixture-old-token", behavesAs: "opus\u001b[0m" },
    { model: "beta", description: "fixture-‮new-token", behavesAs: "fixture-old-token" },
  ] } }))
  const plan = await planClaudeConfig(input)
  assert.doesNotMatch(JSON.stringify(plan), /fixture-(new|old)-token|private-target/)
  assert.equal((await plan.apply()).status, "applied")
  const raw = await fs.readFile(input.configPath, "utf8")
  assert.doesNotMatch(raw, /fixture-old-token|private-target|hidden-title/)
  const settings = JSON.parse(raw)
  assert.deepEqual(settings.modelPicker.options, [
    { model: "alpha", label: "Alpha", description: "My plain note [redacted]" },
    { model: "beta", label: "[redacted]", description: "[redacted]" },
  ])
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, input.apiKey)
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
})

for (const [prior, id, label] of [["x", "gpt-5.1-codex", "Codex"], ["Sonnet", "claude-sonnet", "Claude Sonnet"]]) {
  test(`a short prior token cannot censor ${label} or its custom subtitle`, async () => {
    const input = { ...await fixture(), apiKey: "fixture-new-token", models: [{ id, capabilities: { name: label } }, { id: "other" }] }
    const subtitle = `Examples and explanations for ${label}`
    await fs.writeFile(input.configPath, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: prior }, modelPicker: { options: [
      { model: id, description: `${subtitle}: fixture-new-token` }, { model: "other", description: `  \u001b[32m${prior}\u001b[0m  ` },
    ] } }))
    assert.equal((await (await planClaudeConfig({ ...input, models: [{ id: prior }] })).apply()).status, "failed")
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
    const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
    assert.deepEqual(settings.modelPicker.options, [
      { model: id, label, description: `${subtitle}: [redacted]` },
      { model: "other", label: "other", description: "[redacted]" },
    ])
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
  })
}

test("the public placeholder stays public when setup installs a real relay key", async () => {
  const input = { ...await fixture(), models: [{ id: "dummy" }] }
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "applied")
  assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
  const keyed = { ...input, apiKey: "fixture-new-token" }
  assert.equal((await (await planClaudeConfig(keyed)).apply()).status, "applied")
  assert.equal(JSON.parse(await fs.readFile(input.configPath, "utf8")).model, "dummy")
  assert.equal((await (await planClaudeConfig(keyed)).apply()).status, "unchanged")
})

test("a wire ID containing controls or a replaced credential cannot be repaired into a different model", async () => {
  const input = await fixture()
  const original = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "fixture-old-token" } })
  await fs.writeFile(input.configPath, original)
  for (const id of ["alpha\u001b[0m", "alpha-fixture-old-token"]) {
    const result = await (await planClaudeConfig({ ...input, models: [{ id }] })).apply()
    assert.equal(result.status, "failed")
    assert.doesNotMatch(JSON.stringify(result), /fixture-old-token|alpha/)
    assert.equal(await fs.readFile(input.configPath, "utf8"), original)
  }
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

test("background work gets the cheapest priced selection, or the first one when none has a price", async () => {
  const price = (input: number, output: number) => ({ capabilities: { price: { input, output } } })
  for (const [selection, id, cost] of [
    [[{ id: "dear", ...price(1, 40) }, { id: "cheap", ...price(4, 20) }, { id: "unknown" }], "cheap", "$4 input / $20 output per 1M tokens"],
    [[{ id: "same-output", ...price(3, 9) }, { id: "less-input", ...price(2, 9) }], "less-input", "$2 input / $9 output per 1M tokens"],
    [[{ id: "first" }, { id: "second", capabilities: { multiplier: 0 } }], "first", ""],
  ] as const) {
    const input = { ...await fixture(), models: [...selection] }
    const plan = await planClaudeConfig(input)
    assert.equal(plan.summary, `Background model: ${id}${cost && ` (${cost})`}.`)
    assert.equal((await plan.apply()).status, "applied")
    const settings = JSON.parse(await fs.readFile(input.configPath, "utf8"))
    assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, id)
    assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, undefined)
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "unchanged")
  }
})

test("a changed selection moves the background model setup wrote, never one the user chose", async () => {
  const input = await fixture()
  const read = async () => JSON.parse(await fs.readFile(input.configPath, "utf8"))
  await (await planClaudeConfig(input)).apply()
  const changed = { ...input, models: [models[1]!] }
  assert.equal((await (await planClaudeConfig(changed)).apply()).status, "applied")
  const settings = await read()
  assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "beta")

  settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "my-model"
  await fs.writeFile(input.configPath, JSON.stringify(settings))
  const plan = await planClaudeConfig(input)
  assert.equal((await plan.apply()).status, "overridden")
  assert.match(plan.detail ?? "", /ANTHROPIC_DEFAULT_HAIKU_MODEL/)
  assert.doesNotMatch(plan.summary ?? "", /Background model/)
  assert.equal((await read()).env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "my-model")
  assert.equal((await read()).env.COPILOT_RELAY_MANAGED_BACKGROUND_MODEL, undefined)
})

test("one session gets the settings setup writes, plus empty values that turn off another provider", async () => {
  const input = { ...await fixture(), apiKey: "fixture-explicit-key" }
  await (await planClaudeConfig(input)).apply()
  const written = JSON.parse(await fs.readFile(input.configPath, "utf8"))
  const session = sessionClaudeSettings(input) as typeof written
  const cleared = Object.keys(session.env).filter((key) => session.env[key] === "")
  for (const key of cleared) {
    delete session.env[key]
  }

  assert.deepEqual(session, written)
  assert.deepEqual(cleared.sort(), [
    "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_VERTEX",
  ])
})

test("a background model set in the shell is reported beside the one setup wrote", async () => {
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "shell-model"
  try {
    const plan = await planClaudeConfig(await fixture())
    assert.equal(plan.status, "overridden")
    assert.match(plan.summary ?? "", /override your picks\. Background model: Alpha Display\./)
    assert.match(plan.detail ?? "", /ANTHROPIC_DEFAULT_HAIKU_MODEL/)
  } finally {
    delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  }
})

test("refuses malformed picker entries, credentials and limits instead of replacing their values", async () => {
  const input = await fixture()
  for (const value of [
    { modelPicker: { options: [42] } }, { modelPicker: { options: [{ model: 4 }] } },
    { modelPicker: { options: [{ model: "alpha", description: { apiKey: "fixture-row-secret" } }] } },
    { modelPicker: { options: [{ model: "alpha", behavesAs: ["sonnet"] }] } },
    { env: { COPILOT_RELAY_MANAGED_DESCRIPTIONS: {} } },
    { modelPicker: { replaceBuiltInOptions: "false" } }, { env: { ANTHROPIC_BASE_URL: [] } },
    { env: { ANTHROPIC_AUTH_TOKEN: { key: "private-token" } } }, { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: 4000 } },
  ]) {
    const raw = JSON.stringify(value)
    await fs.writeFile(input.configPath, raw)
    assert.equal((await (await planClaudeConfig(input)).apply()).status, "failed")
    assert.equal(await fs.readFile(input.configPath, "utf8"), raw)
  }
})

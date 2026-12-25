import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import { buildCodexCatalog } from "../../src/codex/catalog"
import { readInstalledCodexModels } from "../../src/codex/installed-models"
import { CodexConfigError, editCodexConfig, planCodexSetup } from "../../src/codex/setup"
import { findWindowsCommand } from "../../src/lib/windows-command"

// No Codex is on PATH unless a test installs a fake one, so a real one never answers here.
process.env.PATH = await fs.mkdtemp(path.join(os.tmpdir(), "no-codex-"))

// An entry as Codex prints it, including a field the relay does not know.
const astraEntry = {
  slug: "gpt-6-astra",
  display_name: "Codex Name",
  visibility: "hide",
  priority: 9,
  context_window: 272_000,
  max_context_window: 272_000,
  model_messages: { instructions_template: "Codex's tuned instructions" },
  later_codex_field: true,
}
const bundled = new Map<string, Record<string, unknown>>([[astraEntry.slug, astraEntry]])

// The line of npm's codex.cmd that starts Codex; the lines before it only locate node.exe.
const npmShim = "@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n"

/** Puts a `codex` running this Node script on PATH, laid out as npm installs it on this platform. */
const installFakeCodex = async (t: TestContext, script: string): Promise<void> => {
  const bin = await fs.mkdtemp(path.join(os.tmpdir(), "fake-codex-"))
  if (process.platform === "win32") {
    const target = path.join(bin, "node_modules", "@openai", "codex", "bin", "codex.js")
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, script)
    await fs.writeFile(path.join(bin, "codex.cmd"), npmShim)
  } else {
    await fs.writeFile(path.join(bin, "codex"), `#!${process.execPath}\n${script}`, { mode: 0o755 })
  }

  const original = process.env.PATH
  process.env.PATH = bin
  t.after(async () => {
    process.env.PATH = original
    await fs.rm(bin, { recursive: true, force: true, maxRetries: 3 })
  })
}

const applySetup = async (setup: Parameters<typeof planCodexSetup>[0]) => (await planCodexSetup(setup)).apply()

const input = {
  baseUrl: "http://127.0.0.1:4142",
  catalogPath: "/home/u/.copilot-relay/codex-models.json",
  models: ["gpt-6-astra", "claude-opus-5.5"],
}

test("editCodexConfig writes the provider, model list and default model into an empty file", () => {
  const text = editCodexConfig("", input)

  assert.equal(text, [
    "model_provider = \"copilot-relay\"",
    "model_catalog_json = \"/home/u/.copilot-relay/codex-models.json\"",
    "model = \"gpt-6-astra\"",
    "",
    "[model_providers.copilot-relay]",
    "# Written by copilot-relay setup; edits in this table are replaced on the next setup.",
    "name = \"copilot-relay\"",
    "base_url = \"http://127.0.0.1:4142/v1\"",
    "wire_api = \"responses\"",
    "requires_openai_auth = false",
    "supports_websockets = false",
    "",
  ].join("\n"))
})

test("editCodexConfig keeps other keys, tables and comments, and replaces only what it manages", () => {
  const existing = [
    "# my settings",
    "model = \"gpt-5.6-terra\"",
    "model_reasoning_effort = \"medium\"",
    "model_provider = \"openai\"",
    "",
    "[projects.\"/work\"]",
    "trust_level = \"trusted\"",
    "",
    "[model_providers.copilot-relay]",
    "# Written by copilot-relay start (codexSetup); edits in this table are replaced on the next start.",
    "name = \"old\"",
    "base_url = \"http://127.0.0.1:9999/v1\"",
    "",
    "[model_providers.other]",
    "name = \"other\"",
    "",
  ].join("\n")
  const text = editCodexConfig(existing, { ...input, apiKey: "relay-key-1234567890" })

  assert.match(text, /^# my settings\nmodel = "gpt-6-astra"\nmodel_reasoning_effort = "medium"\nmodel_provider = "copilot-relay"\nmodel_catalog_json = /)
  assert.match(text, /\[projects\."\/work"\]\ntrust_level = "trusted"/)
  assert.match(text, /\[model_providers\.other\]\nname = "other"/)
  assert.equal(text.match(/\[model_providers\.copilot-relay\]/g)?.length, 1)
  assert.doesNotMatch(text, /9999/)
  assert.match(text, /http_headers = \{ "x-api-key" = "relay-key-1234567890" \}\n$/)
})

test("editCodexConfig sets the first selected model as the default", () => {
  const text = editCodexConfig("model = \"claude-opus-5.5\"\n", input)

  assert.match(text, /^model = "gpt-6-astra"$/m)
})

test("editCodexConfig is stable: a second run changes nothing, and CRLF files stay CRLF", () => {
  const once = editCodexConfig("model = \"x\"\r\n\r\n[tui]\r\ntheme = \"dark\"\r\n", input)
  const twice = editCodexConfig(once, input)

  assert.equal(twice, once)
  assert.doesNotMatch(once.replaceAll("\r\n", ""), /\n/)
})

test("editCodexConfig refuses a provider defined with dotted keys or an inline table", () => {
  assert.throws(
    () => editCodexConfig("model_providers.copilot-relay.name = \"x\"\n", input),
    CodexConfigError,
  )
  assert.throws(
    () => editCodexConfig("[model_providers]\ncopilot-relay = { name = \"x\" }\n", input),
    CodexConfigError,
  )
})

test("editCodexConfig ignores header-like lines inside multi-line strings", () => {
  const text = editCodexConfig("notes = \"\"\"\n[model_providers.copilot-relay]\n\"\"\"\n", input)

  assert.match(text, /notes = """\n\[model_providers\.copilot-relay\]\n"""/)
})

test("buildCodexCatalog keeps Codex's own entry for a model it ships and builds one for any other", () => {
  const catalog = buildCodexCatalog([
    { id: "gpt-6-astra", capabilities: { name: "Astra Catalog Name" } },
    {
      id: "claude-opus-5.5",
      capabilities: {
        name: "Claude Opus 5.5",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        limits: { max_prompt_tokens: 1_000_000, max_output_tokens: 64_000, max_context_window_tokens: 1_000_000 },
      },
    },
    { id: "gpt-6-astra" },
  ], bundled) as { models: Array<Record<string, any>> }

  assert.deepEqual(catalog.models.map((model) => model.slug), ["gpt-6-astra", "claude-opus-5.5"])

  const [astra, opus] = catalog.models
  assert.deepEqual(astra, { ...astraEntry, display_name: "Astra Catalog Name", visibility: "list", priority: 1 })

  assert.equal(opus!.display_name, "Claude Opus 5.5")
  assert.equal(opus!.apply_patch_tool_type, "freeform")
  assert.equal(opus!.visibility, "list")
  assert.equal(opus!.priority, 2)
  assert.equal(opus!.default_reasoning_level, "medium")
  assert.deepEqual(opus!.supported_reasoning_levels.map((level: { effort: string }) => level.effort), ["low", "medium", "high", "xhigh", "max"])
  assert.equal(opus!.context_window, 936_000)
  assert.equal(opus!.max_context_window, 1_000_000)
  // Codex rejects the whole catalog when an entry has no instructions.
  assert.match(opus!.model_messages.instructions_template, /AGENTS\.md[^]*apply_patch/)
})

test("buildCodexCatalog gives every model the whole window Copilot allows, a bundled one included", () => {
  const catalog = buildCodexCatalog([
    {
      id: "gpt-6-astra",
      capabilities: { limits: { max_prompt_tokens: 1_050_000, max_output_tokens: 128_000, max_context_window_tokens: 1_050_000 } },
    },
    {
      id: "gpt-5.3-codex",
      capabilities: { limits: { max_prompt_tokens: 272_000, max_output_tokens: 128_000, max_context_window_tokens: 400_000 } },
    },
  ], bundled) as { models: Array<Record<string, any>> }

  const [astra, codex] = catalog.models
  assert.equal(astra!.context_window, 922_000)
  assert.equal(astra!.max_context_window, 1_050_000)
  assert.deepEqual(astra!.model_messages, astraEntry.model_messages)
  assert.equal(codex!.context_window, 272_000)
  assert.equal(codex!.max_context_window, 272_000)
})

test("buildCodexCatalog keeps a window below Copilot's input limit and never publishes an empty one", () => {
  const catalog = buildCodexCatalog([
    {
      id: "input-limited",
      capabilities: { limits: { max_prompt_tokens: 100_000, max_output_tokens: 128_000, max_context_window_tokens: 400_000 } },
    },
    {
      id: "reply-fills-window",
      capabilities: { limits: { max_prompt_tokens: 1_000_000, max_output_tokens: 1_000_000, max_context_window_tokens: 1_000_000 } },
    },
    { id: "unknown-limits" },
  ], bundled) as { models: Array<Record<string, any>> }

  const [inputLimited, replyFillsWindow, unknownLimits] = catalog.models
  assert.equal(inputLimited!.context_window, 100_000)
  assert.equal(replyFillsWindow!.context_window, 1_000_000)
  assert.equal(replyFillsWindow!.max_context_window, 1_000_000)
  assert.equal(Object.hasOwn(unknownLimits!, "context_window"), false)
  assert.equal(Object.hasOwn(unknownLimits!, "max_context_window"), false)
})

test("setup skips a machine without Codex and writes both files when Codex is installed", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "relay-codex-setup-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const codexHome = path.join(root, ".codex")
  const catalogPath = path.join(root, ".copilot-relay", "codex-models.json")
  const setup = { baseUrl: "http://127.0.0.1:4142", catalogPath, codexHome, models: [{ id: "gpt-6-astra" }, { id: "claude-opus-5.5" }] }

  const skipped = await applySetup(setup)
  assert.equal(skipped.status, "skipped")
  await assert.rejects(fs.stat(catalogPath))

  await fs.mkdir(codexHome)
  const first = await applySetup(setup)
  const second = await applySetup(setup)
  assert.deepEqual([first.status, second.status], ["applied", "unchanged"])

  const catalog = JSON.parse(await fs.readFile(catalogPath, "utf8")) as { models: Array<{ slug: string }> }
  assert.deepEqual(catalog.models.map((model) => model.slug), ["gpt-6-astra", "claude-opus-5.5"])
  assert.match(await fs.readFile(path.join(codexHome, "config.toml"), "utf8"), /model_provider = "copilot-relay"/)
})

const temporarySetup = async (t: TestContext) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "relay-codex-ask-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const codexHome = path.join(root, ".codex")
  await fs.mkdir(codexHome)
  return {
    baseUrl: input.baseUrl,
    catalogPath: path.join(root, "codex-models.json"),
    codexHome,
    models: [{ id: "gpt-6-astra" }, { id: "claude-opus-5.5" }],
  }
}

const readEntries = async (catalogPath: string): Promise<Array<Record<string, any>>> =>
  JSON.parse(await fs.readFile(catalogPath, "utf8")).models

test("setup asks the installed Codex for its own entry, away from the user's Codex home", async (t) => {
  const callPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codex-call-")), "call.json")
  // The second entry makes the list several megabytes long, as many entries with long instructions do.
  await installFakeCodex(t, `
    const fs = require("node:fs")
    const home = process.env.CODEX_HOME
    fs.writeFileSync(require("node:path").join(home, "written-by-codex"), "")
    fs.writeFileSync(${JSON.stringify(callPath)}, JSON.stringify({ args: process.argv.slice(2), home }))
    const long = { slug: "other-model", instructions: "x".repeat(3 * 1024 * 1024) }
    process.stdout.write(JSON.stringify({ models: [${JSON.stringify(astraEntry)}, long] }) + "\\n")
  `)
  const setup = await temporarySetup(t)
  const plan = await planCodexSetup(setup)
  assert.equal(plan.detail, undefined)
  assert.deepEqual(await fs.readdir(setup.codexHome), [])
  await assert.rejects(fs.stat(setup.catalogPath), { code: "ENOENT" })

  const call = JSON.parse(await fs.readFile(callPath, "utf8"))
  assert.deepEqual(call.args, ["debug", "models", "--bundled"])
  await assert.rejects(fs.stat(call.home), { code: "ENOENT" })

  assert.equal((await plan.apply()).status, "applied")
  const [astra, opus] = await readEntries(setup.catalogPath)
  assert.deepEqual(astra, { ...astraEntry, display_name: "gpt-6-astra", visibility: "list", priority: 1 })
  assert.match(opus!.description, /through copilot-relay/)
})

test("setup builds every entry itself and says why when Codex gives no usable list", async (t) => {
  const print = (text: string) => `process.stdout.write(${JSON.stringify(text)})`
  const cases: Array<[string | undefined, RegExp]> = [
    [undefined, /not found on PATH/],
    ["process.exit(2)", /failed.*too old/],
    ["setInterval(() => {}, 1000)", /in time/],
    ["setInterval(() => process.stdout.write('x'.repeat(1024 * 1024)), 0)", /failed/],
    [print("{\"models\":["), /could not read/],
    [print("{\"models\":[]}"), /could not read/],
    [print("{\"models\":[{\"display_name\":\"no slug\"}]}"), /could not read/],
  ]
  for (const [script, reason] of cases) {
    await t.test(String(reason), async (t) => {
      if (script !== undefined) {
        await installFakeCodex(t, script)
      }

      const setup = await temporarySetup(t)
      // Only the script that never answers may meet the short limit.
      const limit = reason.source === "in time" ? 500 : 30_000
      const outcome = await (await planCodexSetup(setup, () => readInstalledCodexModels(limit))).apply()
      assert.equal(outcome.status, "applied")
      assert.match(outcome.detail ?? "", reason)
      assert.match(outcome.detail ?? "", /entry built by the relay\.$/)
      const entries = await readEntries(setup.catalogPath)
      assert.deepEqual(entries.map((entry) => entry.slug), ["gpt-6-astra", "claude-opus-5.5"])
      assert.ok(entries.every((entry) => entry.model_messages.instructions_template.length > 0))
    })
  }
})

test("on Windows the first codex on PATH is found as a program or as the script its shim starts", async () => {
  const find = (searchPath: string, files: Record<string, string>) => findWindowsCommand("codex", searchPath, {
    exists: async (file) => Object.hasOwn(files, file),
    readText: async (file) => {
      if (!Object.hasOwn(files, file)) {
        throw new Error("missing")
      }

      return files[file]!
    },
  })
  const npm = "C:\\Users\\Me You\\AppData\\Roaming\\npm"
  const script = { file: process.execPath, args: [`${npm}\\node_modules\\@openai\\codex\\bin\\codex.js`] }

  assert.deepEqual(await find(`C:\\Windows;"${npm}"`, { [`${npm}\\codex.cmd`]: npmShim }), script)
  assert.deepEqual(await find(`${npm};D:\\codex`, { "D:\\codex\\codex.exe": "", [`${npm}\\codex.cmd`]: npmShim }), script)
  assert.deepEqual(await find(`D:\\codex;${npm}`, { "D:\\codex\\codex.exe": "", [`${npm}\\codex.cmd`]: npmShim }), { file: "D:\\codex\\codex.exe", args: [] })

  // pnpm and a local node_modules\.bin name the script relative to a parent of the shim.
  const parentShim = "@\"%~dp0\\node.exe\"  \"%~dp0\\..\\@openai\\codex\\bin\\codex.js\" %*"
  assert.deepEqual(await find("C:\\app\\node_modules\\.bin", { "C:\\app\\node_modules\\.bin\\codex.cmd": parentShim }), {
    file: process.execPath, args: ["C:\\app\\node_modules\\@openai\\codex\\bin\\codex.js"],
  })

  // A relative PATH entry would run a program from whatever folder setup was started in.
  assert.equal(await find(".;", { "codex.exe": "", ".\\codex.exe": "" }), undefined)
  assert.equal(await find(npm, { [`${npm}\\codex.cmd`]: "@echo a shim of another kind" }), undefined)
})

test("editCodexConfig replaces a quoted top-level key instead of adding a second one", () => {
  const text = editCodexConfig("\"model_provider\" = \"openai\"\n", input)

  assert.equal(text.match(/^"?model_provider"? =/gm)?.length, 1)
  assert.match(text, /^model_provider = "copilot-relay"$/m)
})

test("editCodexConfig leaves a key-like line inside a multi-line string alone", () => {
  const existing = "developer_instructions = '''\nmodel = \"other\"\n'''\n"
  const text = editCodexConfig(existing, input)

  assert.match(text, /^developer_instructions = '''\nmodel = "other"\n'''\n/)
  assert.match(text, /^model = "gpt-6-astra"$/m)
})

test("editCodexConfig reads triple quotes in a comment as a comment", () => {
  const existing = "# use \"\"\" for long text\nmodel = \"x\"\n\n[tui]\ntheme = \"dark\"\n"
  const text = editCodexConfig(existing, input)

  assert.match(text, /^model_provider = "copilot-relay"$/m)
  assert.equal(editCodexConfig(text, input), text)
})

test("editCodexConfig keeps a table whose quoted name holds brackets after the managed table", () => {
  const existing = [
    "[model_providers.copilot-relay]",
    "# Written by copilot-relay start (codexSetup); edits in this table are replaced on the next start.",
    "name = \"old\"",
    "",
    "[projects.\"/tmp/Archive [2024]\"]",
    "trust_level = \"trusted\"",
    "",
  ].join("\n")
  const text = editCodexConfig(existing, input)

  assert.match(text, /\[projects\."\/tmp\/Archive \[2024\]"\]\ntrust_level = "trusted"/)
  assert.doesNotMatch(text, /"old"/)
})

test("editCodexConfig refuses an inline model_providers table and a file that is not TOML", () => {
  assert.throws(
    () => editCodexConfig("model_providers = { other = { name = \"Other\" } }\n", input),
    CodexConfigError,
  )
  assert.throws(() => editCodexConfig("model = \n", input), (error: unknown) => {
    return error instanceof CodexConfigError && /line 1/.test(error.message)
  })
})

test("editCodexConfig refuses an edit it cannot make without changing other values", () => {
  const existing = "model = \"\"\"\ngpt-5\n\"\"\"\n"

  assert.throws(() => editCodexConfig(existing, input), CodexConfigError)
})

test("setup makes a config.toml holding the apiKey owner-only again", { skip: process.platform === "win32" }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "relay-codex-mode-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const codexHome = path.join(root, ".codex")
  await fs.mkdir(codexHome)
  const setup = {
    apiKey: "relay-key-1234567890",
    baseUrl: "http://127.0.0.1:4142",
    catalogPath: path.join(root, ".copilot-relay", "codex-models.json"),
    codexHome,
    models: [{ id: "gpt-6-astra" }, { id: "claude-opus-5.5" }],
  }
  const configPath = path.join(codexHome, "config.toml")

  await applySetup(setup)
  assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600)

  await fs.chmod(configPath, 0o644)
  const again = await applySetup(setup)
  assert.equal(again.status, "applied")
  assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600)
})

test("editCodexConfig compares values with their types, so a string never stands in for a number", () => {
  const existing = "extras = { model = nan }\nmodel = \"number:NaN\"\n"

  assert.match(editCodexConfig(existing, { ...input, models: ["number:NaN"] }), /extras = \{ model = nan \}/)
  // A multi-line inline table hides its keys from the line scanner; the typed comparison catches the edit.
  assert.throws(() => editCodexConfig("extras = {\n  model = nan\n}\nmodel = \"number:NaN\"\n", { ...input, models: ["number:NaN"] }), CodexConfigError)
})

test("editCodexConfig accepts an integer past JavaScript's safe range", () => {
  const text = editCodexConfig("history.max_bytes = 9223372036854775807\n", input)

  assert.match(text, /^history\.max_bytes = 9223372036854775807$/m)
})

test("a malformed Codex config leaves the catalog and its directory untouched", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "malformed-codex-"))
  const configPath = path.join(codexHome, "config.toml")
  await fs.writeFile(configPath, "not valid TOML")
  const catalogDir = path.join(codexHome, "catalog")
  await assert.rejects(applySetup({ ...input, codexHome, catalogPath: path.join(catalogDir, "models.json"), models: [{ id: "model" }] }), CodexConfigError)
  assert.deepEqual(await fs.readdir(codexHome), ["config.toml"])
  assert.equal(await fs.readFile(configPath, "utf8"), "not valid TOML")
})

test("a provider using the relay ID but not written by setup is not overwritten", () => {
  const foreign = '[model_providers.copilot-relay]\nname = "Personal"\nenv_key = "PRIVATE"\n'
  assert.throws(() => editCodexConfig(foreign, input), /ownership|owned/)
})

test("a prepared Codex setup detects edits to either original before publishing either file", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-preview-"))
  const codexHome = path.join(root, "codex")
  const catalogPath = path.join(root, "catalog.json")
  const plan = await planCodexSetup({ ...input, catalogPath, codexHome, force: true, models: [{ id: "alpha" }] })
  assert.deepEqual(await fs.readdir(root), [])
  await fs.mkdir(codexHome)
  const configPath = path.join(codexHome, "config.toml")
  await fs.writeFile(configPath, "# concurrent\n")
  const outcome = await plan.apply()
  assert.equal(outcome.status, "failed")
  assert.match(outcome.detail ?? "", /changed/)
  await assert.rejects(fs.stat(catalogPath), { code: "ENOENT" })
  assert.equal(await fs.readFile(configPath, "utf8"), "# concurrent\n")
})

test("an unclaimed catalog or malformed known TOML key leaves every related file intact", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "unclaimed-codex-"))
  const configPath = path.join(codexHome, "config.toml")
  const catalogPath = path.join(codexHome, "catalog.json")
  const setup = { ...input, codexHome, catalogPath, models: [{ id: "alpha" }] }
  await fs.writeFile(catalogPath, '{"private":"keep"}')
  await assert.rejects(applySetup(setup), /catalog/i)
  assert.equal(await fs.readFile(catalogPath, "utf8"), '{"private":"keep"}')
  await assert.rejects(fs.stat(configPath), { code: "ENOENT" })
  await fs.rm(catalogPath)
  for (const key of ["model", "model_provider", "model_catalog_json"]) {
    await fs.writeFile(configPath, `${key} = 123`)
    await assert.rejects(applySetup(setup), /string/)
    assert.equal(await fs.readFile(configPath, "utf8"), `${key} = 123`)
    await assert.rejects(fs.stat(catalogPath), { code: "ENOENT" })
  }
})

test("a failed second publication reports the partial state and never loses the user's TOML", async (t) => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "partial-codex-"))
  const configPath = path.join(codexHome, "config.toml")
  const catalogPath = path.join(codexHome, "catalog.json")
  await fs.writeFile(configPath, "# private\n")
  const plan = await planCodexSetup({ ...input, codexHome, catalogPath, models: [{ id: "alpha" }] })
  const realRename = fs.rename.bind(fs)
  t.mock.method(fs, "rename", async (source: string, dest: string) => {
    if (path.basename(dest) === "config.toml") {
      throw new Error("private-value")
    }

    return realRename(source, dest)
  })
  const result = await plan.apply()
  assert.equal(result.status, "failed")
  assert.match(result.detail ?? "", /1 of 2 files written/)
  assert.match(result.detail ?? "", /catalog.json/)
  assert.deepEqual(result.backups?.map(({ original }) => original), [configPath])
  assert.equal(await fs.readFile(result.backups![0].copy, "utf8"), "# private\n")
  assert.doesNotMatch(JSON.stringify(result), /private-value/)
  assert.equal(await fs.readFile(configPath, "utf8"), "# private\n")
  assert.deepEqual((await fs.readdir(codexHome)).sort(), ["catalog.json", "config.toml"])
})

test("an active Codex profile that overrides the relay is preserved and reported", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "profile-codex-"))
  const configPath = path.join(codexHome, "config.toml")
  const original = 'profile = "work"\n[profiles.work]\nmodel_provider = "private-name"\n'
  await fs.writeFile(configPath, original)
  const plan = await planCodexSetup({ ...input, codexHome, catalogPath: path.join(codexHome, "catalog.json"), models: [{ id: "alpha" }] })
  const result = await plan.apply()
  assert.equal(result.status, "overridden")
  assert.match(result.detail ?? "", /profile.*model_provider.*not found on PATH/i)
  assert.doesNotMatch(JSON.stringify(result), /private-name/)
  assert.match(await fs.readFile(configPath, "utf8"), /\[profiles.work\]\nmodel_provider = "private-name"/)
})

test("a relay provider table with an additional user credential is never regenerated", () => {
  const existing = editCodexConfig("", input) + 'env_key = "private-var"\n'
  assert.throws(() => editCodexConfig(existing, input), /additional|unmanaged/)
})

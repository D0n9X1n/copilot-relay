import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

// Own the whole tree we remove, even when this test is run without the common bootstrap.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-selection-"))
Object.assign(process.env, testHomeEnv(home))
const config = await import("../../src/lib/app-config")
const { FileConflictError } = await import("../../src/lib/atomic-file")
const { paths } = await import("../../src/lib/paths")

test.after(() => fs.rm(home, { recursive: true, force: true }))

test.beforeEach(async () => {
  await fs.rm(paths.appDir, { recursive: true, force: true })
})

const writeConfig = async (text: string): Promise<void> => {
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.writeFile(paths.configPath, text)
}

const readConfig = (): Promise<string> => fs.readFile(paths.configPath, "utf8")

test("reading an absent selection does not import a legacy config or create a file", async () => {
  const legacy = path.join(path.dirname(paths.appDir), ".copilot-relay.yaml")
  await fs.writeFile(legacy, "port: 5555\n")
  try {
    const document = await config.readSelectionDocument()
    assert.equal(document.snapshot.raw, null)
    assert.equal(document.config.port, 4142)
    assert.deepEqual(document.config.models, ["gpt-6.2-astra", "claude-opus-5.5"])
    await assert.rejects(fs.stat(paths.appDir), { code: "ENOENT" })

    const started = await config.readAppConfig()
    assert.deepEqual(started, document.config)
    assert.equal(await fs.readFile(legacy, "utf8"), "port: 5555\n")
  } finally {
    await fs.unlink(legacy)
  }
})

test("selection on a fresh install publishes normalized model IDs in the chosen order", async () => {
  const document = await config.readSelectionDocument()
  await config.writeModelSelection(document, [" CLAUDE-custom[1M] ", "GPT-fixture_2.1"])
  const created = await readConfig()
  assert.match(created, /^models:\r?\n  - claude-custom\r?\n  - gpt-fixture_2\.1$/m)
  assert.deepEqual((await config.readAppConfig()).models, ["claude-custom", "gpt-fixture_2.1"])
  assert.equal(await readConfig(), created, "a freshly created config is complete")
})

test("changing a model list preserves surrounding bytes, comments, CRLF and no final newline", async () => {
  const original = "# heading\r\nmodels:  # order\r\n    - old\r\n    # group\r\n    - 'Second'  # note\r\ncustom_hint: 'kept # literally'"
  await writeConfig(original)
  const document = await config.readSelectionDocument()
  assert.deepEqual(document.config.models, ["old", "second"])
  assert.equal(await readConfig(), original)

  await config.writeModelSelection(document, ["first", "second", "third"])
  assert.equal(await readConfig(), original.replace("- old", "- first").replace("\r\ncustom_hint", "\r\n    - third\r\ncustom_hint"))
})

test("a shorter or longer selection at EOF keeps the operator's newline choice", async () => {
  for (const ending of ["", "\r\n"]) {
    await writeConfig("models:\r\n  - one\r\n  - two" + ending)
    await config.writeModelSelection(await config.readSelectionDocument(), ["three"])
    assert.equal(await readConfig(), "models:\r\n  - three" + ending)
    await config.writeModelSelection(await config.readSelectionDocument(), ["three", "four"])
    assert.equal(await readConfig(), "models:\r\n  - three\r\n  - four" + ending)
  }
})

test("an absent list can be appended without materializing unrelated defaults", async () => {
  const partial = "# mine\r\nport: 4901"
  await writeConfig(partial)
  await config.writeModelSelection(await config.readSelectionDocument(), ["one"])
  assert.equal(await readConfig(), partial + "\r\nmodels:\r\n  - one")
})

test("an unchanged selection verifies file identity but does not publish new bytes", async () => {
  const original = "models:\n  - 'One' # unchanged\n"
  await writeConfig(original)
  const document = await config.readSelectionDocument()
  await config.writeModelSelection(document, ["one"])
  assert.deepEqual((await config.readSelectionDocument()).snapshot, document.snapshot)
  await fs.writeFile(paths.configPath + ".new", original)
  await fs.rename(paths.configPath + ".new", paths.configPath)
  await assert.rejects(config.writeModelSelection(document, ["one"]), FileConflictError)
  await assert.rejects(config.writeModelSelection(document, ["two"]), FileConflictError)
  assert.equal(await readConfig(), original)
})

test("an absent snapshot cannot publish over a file created during selection", async () => {
  const document = await config.readSelectionDocument()
  await writeConfig("# operator edit")
  await assert.rejects(config.writeModelSelection(document, ["one"]), FileConflictError)
  assert.equal(await readConfig(), "# operator edit")
})

test("a symlink retargeted while selecting models is a conflict", async (t) => {
  const original = "models:\n  - one\n"
  await fs.mkdir(paths.appDir)
  const first = path.join(paths.appDir, "first")
  const second = path.join(paths.appDir, "second")
  await fs.writeFile(first, original)
  await fs.writeFile(second, original)
  try {
    await fs.symlink(first, paths.configPath, "file")
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("Windows host does not permit file symlinks")
      return
    }

    throw error
  }

  const document = await config.readSelectionDocument()
  await fs.unlink(paths.configPath)
  await fs.symlink(second, paths.configPath, "file")
  await assert.rejects(config.writeModelSelection(document, ["two"]), FileConflictError)
  assert.equal(await fs.readFile(first, "utf8"), original)
  assert.equal(await fs.readFile(second, "utf8"), original)
  assert.equal(await fs.readlink(paths.configPath), second)
})

test("a model selection rejects empty, duplicate or unsafe IDs without writing", async () => {
  const document = await config.readSelectionDocument()
  for (const models of [[], [""], ["One[1M]", "one"], ["&alias"], ["one\ntwo"], ["one\r"], ["\tone"], ["one\u009b"], ["\u202eone"], ["one # fake"], ["[1m]"]]) {
    await assert.rejects(config.writeModelSelection(document, models), /Invalid models/)
    await assert.rejects(fs.stat(paths.configPath), { code: "ENOENT" })
  }
})

test("a config rejects ambiguous YAML, controls and duplicate canonical IDs without rewriting", async () => {
  for (const value of ["[]", "one", "&selection", "\n  - !tag one", "\n  - *alias", "\n  - {one: two}", "\n  - one\n   - two", "\n\t- one", "\n  - 'one\u001b'", "\n  - \"one\\r\"", "\n  - one\n  - ONE[1m]", "\n  - one\n    nested: two"]) {
    const original = `models: ${value}\n`
    await writeConfig(original)
    await assert.rejects(config.readAppConfig(), /invalid|unsupported/i)
    assert.equal(await readConfig(), original)
  }
})

test("all removed key spellings and line numbers are reported without values or migration", async () => {
  const oldKeys = ["gptModel", "gpt_model", "opusModel", "opus_model", "claudeSetup", "claude_setup", "codexSetup", "codex_setup"]
  const original = ["# header", "models: [unsupported]", ...oldKeys.map((key) => `${key}: PRIVATE_CONFIG_SENTINEL`)].join("\r\n")
  await writeConfig(original)
  for (const read of [config.readAppConfig, config.readSelectionDocument, config.readExistingAppConfig]) {
    await assert.rejects(read(), (error: Error) => {
      for (const [index, key] of oldKeys.entries()) {
        assert.match(error.message, new RegExp(`${key} \\(line ${index + 3}\\)`))
      }

      assert.match(error.message, /move .*aside/i)
      assert.match(error.message, /copilot-relay setup/)
      assert.match(error.message, /edit .*manually|manually edit/i)
      assert.doesNotMatch(error.message, /PRIVATE_CONFIG_SENTINEL/)
      return true
    })
    assert.equal(await readConfig(), original)
  }
})

test("removing a commented list item retains its note", async () => {
  const original = "models:\n  - one\n  - two  # operator note\n# footer\n"
  await writeConfig(original)
  await config.writeModelSelection(await config.readSelectionDocument(), ["one"])
  assert.equal(await readConfig(), "models:\n  - one\n  # operator note\n# footer\n")
})

test("startup preserves a missing final newline when appending defaults", async () => {
  const original = "# partial\r\nport: 4901"
  await writeConfig(original)
  await config.readAppConfig()
  const completed = await readConfig()
  assert.ok(completed.startsWith(original + "\r\n"))
  assert.ok(!completed.endsWith("\n"))
  assert.doesNotMatch(completed, /(?<!\r)\n/)
})

test("saving to an existing empty file adds only the selected models", async () => {
  await writeConfig("")
  await config.writeModelSelection(await config.readSelectionDocument(), ["one"])
  assert.equal(await readConfig(), "models:\n  - one")
})

test("unsupported YAML indicators are rejected even in an unrelated scalar", async () => {
  for (const scalar of ["- nested", "? key", "ends:"]) {
    const original = `custom_hint: ${scalar}\n`
    await writeConfig(original)
    await assert.rejects(config.readAppConfig(), /unsupported YAML/)
    assert.equal(await readConfig(), original)
  }
})

test("a mapping colon needs YAML separation before a model list comment", async () => {
  const original = "models:# not a mapping in YAML\n  - one\n"
  await writeConfig(original)
  await assert.rejects(config.readAppConfig(), /Invalid config syntax/)
  assert.equal(await readConfig(), original)
})

test("Unicode whitespace in a plain model ID is not a YAML separator", async () => {
  const original = "models:\n  -  one \n"
  await writeConfig(original)
  await assert.rejects(config.readAppConfig(), /Invalid models/)
  assert.equal(await readConfig(), original)
})

for (const [label, heading] of [["first key", ""], ["first comment", "# user's list\r\n"]]) {
  test(`a leading BOM before the ${label} survives selection edits and startup`, async () => {
    const prefix = `﻿${heading}models: # order\r\n  - `
    const middle = "\r\n  # next\r\n  - "
    const suffix = "\r\nport: 4901 # local"
    const original = prefix + "one" + middle + "two" + suffix
    await writeConfig(original)

    const document = await config.readSelectionDocument()
    assert.equal(document.snapshot.raw, original)
    assert.deepEqual(document.config.models, ["one", "two"])
    assert.deepEqual(await config.readExistingAppConfig(), document.config)
    await config.writeModelSelection(document, ["two", "one"])
    const reordered = Buffer.from(prefix + "two" + middle + "one" + suffix)
    assert.deepEqual(await fs.readFile(paths.configPath), reordered)

    assert.equal((await config.readAppConfig()).port, 4901)
    const completed = await fs.readFile(paths.configPath)
    assert.deepEqual(completed.subarray(0, reordered.length), reordered)
  })
}

test("a retired key after a leading BOM is diagnosed on line one without writing", async () => {
  const original = "﻿gpt_model: PRIVATE_SENTINEL\r\n# comment\r\nclaudeSetup: PRIVATE_SENTINEL"
  await writeConfig(original)
  await assert.rejects(config.readAppConfig(), (error: Error) => {
    assert.ok(error instanceof config.RemovedConfigKeysError)
    assert.match(error.message, /gpt_model \(line 1\)/)
    assert.match(error.message, /claudeSetup \(line 3\)/)
    assert.doesNotMatch(error.message, /PRIVATE_SENTINEL/)
    return true
  })
  assert.deepEqual(await fs.readFile(paths.configPath), Buffer.from(original))
})

test("only one initial BOM is ignored; any subsequent BOM or control rejects the file", async () => {
  for (const [tail, line] of [["﻿# comment", 1], ["# header\r\n﻿models:", 2], ["models:\n  - o﻿ne", 2], ["# header\n# \u001b", 2]]) {
    const original = "﻿" + tail
    await writeConfig(original)
    await assert.rejects(config.readSelectionDocument(), new RegExp(`Invalid config text on line ${line}`))
    assert.deepEqual(await fs.readFile(paths.configPath), Buffer.from(original))
  }
})

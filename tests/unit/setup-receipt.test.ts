import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-receipts-"))
Object.assign(process.env, testHomeEnv(home))
const { paths } = await import("../../src/lib/paths")

test.after(() => fs.rm(home, { recursive: true, force: true }))

test("receipts independently compare each verified target with the ordered selection", async () => {
  const { readSetupSelection, recordSetupSelection } = await import("../../src/lib/setup-receipt")
  const models = ["Private-Model[1m]", "SECOND"]
  const reordered = ["second", "private-model"]
  assert.equal(await readSetupSelection("codex-cli", models), "unknown")
  await assert.rejects(fs.stat(paths.appDir), { code: "ENOENT" })

  await Promise.all([
    recordSetupSelection("codex-cli", models),
    recordSetupSelection("claude-code-cli", reordered),
  ])
  assert.equal(await readSetupSelection("codex-cli", ["private-model", "second"]), "current")
  assert.equal(await readSetupSelection("codex-cli", reordered), "stale")
  assert.equal(await readSetupSelection("claude-code-cli", reordered), "current")
  assert.equal(await readSetupSelection("codex-app", models), "unknown")
  assert.equal(await readSetupSelection("copilot-app", models), "unknown")

  const receipt = path.join(paths.appDir, "setup-receipts", "codex-cli.json")
  assert.doesNotMatch(await fs.readFile(receipt, "utf8"), /private-model|second/i)
  for (const corrupt of ["{", "{}", "null", JSON.stringify({ selection: "wrong" })]) {
    await fs.writeFile(receipt, corrupt)
    assert.equal(await readSetupSelection("codex-cli", models), "unknown")
    assert.equal(await fs.readFile(receipt, "utf8"), corrupt)
  }

  await recordSetupSelection("codex-cli", reordered)
  assert.equal(await readSetupSelection("codex-cli", reordered), "current")
})

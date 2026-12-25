import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { AppConfig } from "../../src/lib/app-config"
import type { SetupTarget } from "../../src/lib/client-setup"
import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-client-status-"))
Object.assign(process.env, testHomeEnv(home))
const { setupTargets } = await import("../../src/lib/client-setup")
const { paths } = await import("../../src/lib/paths")
const backend = await import("../../src/lib/client-status")

const config: AppConfig = {
  captureFailures: true,
  models: ["private-alpha", "private-beta"], apiKey: "fixture-private-key", host: "localhost", port: 4321,
  copilotBaseUrl: "https://example.invalid", logLevel: "info", logRetentionDays: 3, thinkEffort: "max", upstreamTimeoutSeconds: 180,
  updateCheck: true,
  youngGenerationMiB: 4,
}
const { getClaudeConfigPath, getCodexHome, getCopilotProvidersPath } = await import("../../src/lib/defaults")
const pick = async (...targets: SetupTarget[]) => backend.saveClientPicks(await backend.readClientPicks(), setupTargets, targets)
const report = (current = config) => backend.readClientStatus(current, {})
const proof = async (requestedPath: string, ownerOnly = true) => ({
  requestedPath, resolvedPath: await fs.realpath(requestedPath),
  digest: createHash("sha256").update(await fs.readFile(requestedPath)).digest("hex"), ownerOnly,
})
const write = async (file: string, text: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text, { mode: 0o600 })
}

test.beforeEach(async () => {
  for (const name of await fs.readdir(home)) {
    await fs.rm(path.join(home, name), { recursive: true, force: true })
  }
})
test.after(() => fs.rm(home, { recursive: true, force: true }))

test("a confirmed choice can explicitly select nobody without turning absence into an empty choice", async () => {
  const absent = await backend.readClientPicks()
  assert.equal(absent.targets, undefined)
  await assert.rejects(fs.stat(paths.appDir), { code: "ENOENT" })
  await backend.saveClientPicks(absent, setupTargets, [])
  const saved = await backend.readClientPicks()
  assert.deepEqual(saved.targets, [])
  if (process.platform !== "win32") {
    assert.equal(saved.snapshot.mode, 0o600)
  }
})

test("named confirmations preserve other picks and a stale full or named confirmation cannot overwrite them", async () => {
  const save = async (scope: readonly SetupTarget[], picked: readonly SetupTarget[]) =>
    backend.saveClientPicks(await backend.readClientPicks(), scope, picked)
  await save(setupTargets, ["codex-cli", "copilot-app"])
  const stale = await backend.readClientPicks()
  await save(["claude-code-cli", "codex-cli"], ["claude-code-cli"])
  assert.deepEqual((await backend.readClientPicks()).targets, ["claude-code-cli", "copilot-app"])
  await assert.rejects(backend.saveClientPicks(stale, ["codex-app"], []), /changed/i)
  await assert.rejects(save(["codex-cli"], ["claude-code-app"]))
  await save(setupTargets, ["codex-app"])
  assert.deepEqual((await backend.readClientPicks()).targets, ["codex-app"])
})

test("invalid choices cannot be mistaken for absence or silently repaired", async () => {
  const { snapshot } = await backend.readClientPicks()
  await fs.mkdir(paths.appDir)
  for (const raw of ["{", "{}", "null", '{"targets":[] ,"path":"/untrusted"}', '{"targets":["codex-cli","codex-cli"]}', '{"targets":["../../outside"]}']) {
    await fs.writeFile(snapshot.requestedPath, raw)
    await assert.rejects(backend.readClientPicks(), { name: "ClientPicksError" })
    assert.equal(await fs.readFile(snapshot.requestedPath, "utf8"), raw)
  }
})

test("legacy history never infers picks, even when the choice is absent, empty, or unreadable", async () => {
  const history = { "codex-cli": "stale", "copilot-app": "current", "codex-app": "unknown", other: "current" } as const
  assert.deepEqual(await backend.readClientStatus(config, history), {
    choice: "unrecorded", picked: [], unpicked: [], previous: ["codex-cli", "copilot-app"],
  })
  assert.deepEqual(await fs.readdir(home), [])
  await pick()
  assert.deepEqual(await backend.readClientStatus(config, history), { choice: "saved", picked: [], unpicked: [...setupTargets], previous: [] })
  const { snapshot } = await backend.readClientPicks()
  await fs.writeFile(snapshot.requestedPath, "{")
  assert.equal((await backend.readClientStatus(config, history)).choice, "unreadable")
  assert.deepEqual((await backend.readClientStatus(config, history)).unpicked, [])
  assert.equal(await fs.readFile(snapshot.requestedPath, "utf8"), "{")
})

test("without a baseline only picked files are inspected and parsed, GUI state is never inferred", async () => {
  const claude = getClaudeConfigPath()
  const codex = path.join(getCodexHome(), "config.toml")
  await pick(...setupTargets)
  const states = async () => (await report()).picked.map((row) => row.state)
  assert.deepEqual(await states(), ["missing", "in-app", "missing", "missing", "missing", "in-app"])
  await write(claude, "{broken")
  await write(codex, "[broken")
  await write(paths.codexCatalogPath, '{"models":[]}')
  await write(getCopilotProvidersPath(), "[]")
  assert.deepEqual(await states(), ["unreadable", "in-app", "unreadable", "unreadable", "unreadable", "in-app"])
  await write(claude, "{}")
  await write(codex, "one = 9223372036854775807")
  await write(getCopilotProvidersPath(), "{}")
  const before = await fs.stat(claude)
  assert.deepEqual(await states(), ["unverified", "in-app", "unverified", "unverified", "unverified", "in-app"])
  assert.equal((await fs.stat(claude)).mtimeMs, before.mtimeMs)
  assert.deepEqual((await fs.readdir(paths.appDir)).sort(), ["client-picks.json", "codex-models.json"])
})

test("a verified file is compared afresh with exact private bytes and the relay context, not with advisory history", async () => {
  const target = "claude-code-cli"
  const file = getClaudeConfigPath()
  const text = '{"private":"私密"}\r\n'
  await pick(target)
  await write(file, text)
  const verified = await proof(file)
  const state = async (current = config) => (await report(current)).picked[0].state
  await backend.recordClientVerification(target, config, { status: "applied", path: file, summary: config.apiKey }, [verified])
  assert.equal(await state(), "match")
  assert.equal(await state({ ...config, models: [...config.models].reverse() }), "selection-changed")
  assert.equal(await state({ ...config, apiKey: "new" }), "selection-changed")
  assert.equal(await state({ ...config, host: "127.0.0.1" }), "selection-changed")
  assert.equal(await state({ ...config, port: config.port + 1 }), "selection-changed")
  assert.equal(await state({ ...config, logRetentionDays: 42 }), "match")
  await write(file, text.trim())
  assert.equal(await state(), "changed")
  await write(file, "{")
  assert.equal(await state(), "unreadable")
  await fs.writeFile(file, Buffer.from([0xff]))
  assert.equal(await state(), "unreadable")
  await write(file, text)
  if (process.platform !== "win32") {
    await fs.chmod(file, 0o644)
    assert.equal(await state(), "changed")
    assert.equal((await fs.stat(file)).mode & 0o777, 0o644)
  }

  await fs.unlink(file)
  assert.equal(await state(), "missing")
  for (const name of await fs.readdir(paths.appDir, { recursive: true })) {
    const stored = path.join(paths.appDir, name)
    const stat = await fs.stat(stored)
    if (stat.isFile()) {
      const metadata = await fs.readFile(stored, "utf8")
      assert.doesNotMatch(metadata, /fixture-private|private-alpha|private-beta|私密|settings\.json|localhost/)
      if (process.platform !== "win32") {
        assert.equal(stat.mode & 0o777, 0o600)
      }
    }
  }
})

test("both Codex files have independent roles, and each target keeps its own baseline", async () => {
  const cli = "codex-cli"
  const app = "codex-app"
  const file = path.join(getCodexHome(), "config.toml")
  const catalog = paths.codexCatalogPath
  await pick(cli, app)
  await write(file, 'model = "alpha"')
  await write(catalog, '{"models":[]}')
  const proofs = [await proof(catalog, false), await proof(file)]
  const states = async () => (await report()).picked.map((row) => row.state)
  await backend.recordClientVerification(cli, config, { status: "unchanged" }, proofs)
  assert.deepEqual(await states(), ["match", "unverified"])
  await backend.recordClientVerification(app, config, { status: "overridden" }, proofs)
  assert.deepEqual(await states(), ["match", "overridden"])
  await write(catalog, '{"models":[]}\n')
  assert.deepEqual(await states(), ["changed", "changed"])
  await write(catalog, '{"models":[]}')
  await write(file, "# changed\n")
  assert.deepEqual(await states(), ["changed", "changed"])
  await fs.unlink(catalog)
  await write(file, 'model = "alpha"')
  assert.deepEqual(await states(), ["missing", "missing"])
})

test("an unsuccessful, skipped, or manual setup records no spurious success and does not unpick the target", async () => {
  const target = "copilot-cli"
  await pick(target, "copilot-app")
  await write(getCopilotProvidersPath(), "{}")
  const states = async () => (await report()).picked.map((row) => row.state)
  for (const [status, state] of [["failed", "failed"], ["skipped", "unverified"], ["overridden", "overridden"], ["manual", "unverified"]] as const) {
    await backend.recordClientVerification(target, config, { status }, [])
    await backend.recordClientVerification("copilot-app", config, { status: "manual", path: "/untrusted" }, [])
    assert.deepEqual(await states(), [state, "in-app"])
  }
})

test("receipts reject wrong destinations, incomplete proof and downgraded privacy without reading paths from metadata", async () => {
  const target = "codex-cli"
  const file = path.join(getCodexHome(), "config.toml")
  await pick(target)
  await write(file, "")
  await write(paths.codexCatalogPath, '{"models":[]}')
  const a = await proof(file)
  const b = await proof(paths.codexCatalogPath, false)
  for (const files of [[a], [b, b], [a, { ...b, digest: "untrusted" }], [{ ...a, ownerOnly: false }, b], [{ ...a, requestedPath: path.join(home, "private") }, b]]) {
    await assert.rejects(backend.recordClientVerification(target, config, { status: "applied" }, files))
  }

  await backend.recordClientVerification(target, config, { status: "unchanged" }, [a, b])
  const receipt = path.join(paths.appDir, "client-verifications", `${target}.json`)
  const stored = JSON.parse(await fs.readFile(receipt, "utf8"))
  await write(receipt, JSON.stringify({ ...stored, files: [{ ...stored.files[0], path: path.join(home, "outside") }, stored.files[1]] }))
  assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  await write(receipt, "{invalid")
  assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  assert.equal(await fs.readFile(receipt, "utf8"), "{invalid")
})

test("a changed client profile or redirected verified link is reported before reading its replacement", { skip: process.platform === "win32" }, async () => {
  const target = "claude-code-cli"
  const file = getClaudeConfigPath()
  const original = path.join(home, "original")
  await pick(target)
  await write(original, "{}")
  await fs.mkdir(path.dirname(file))
  await fs.symlink(original, file)
  await backend.recordClientVerification(target, config, { status: "applied" }, [await proof(file)])
  const state = async () => (await report()).picked[0].state
  assert.equal(await state(), "match")
  const alternate = path.join(home, "alternate")
  await write(alternate, "not a directory")
  process.env.CLAUDE_CONFIG_DIR = alternate
  try {
    assert.equal(await state(), "profile-changed")
  } finally {
    process.env.CLAUDE_CONFIG_DIR = path.dirname(file)
  }

  await fs.unlink(original)
  assert.equal(await state(), "missing")
  await fs.unlink(file)
  await fs.symlink(path.join(home, "different-missing-file"), file)
  assert.equal(await state(), "profile-changed")
  await fs.unlink(file)
  await fs.symlink(path.dirname(file), file)
  assert.equal(await state(), "profile-changed")
})

test("only a verified, private, directly contained Desktop import can be ready, never an active GUI profile", async () => {
  const target = "claude-code-app"
  const text = '{"$schemaVersion":2}'
  const name = `claude-desktop-${createHash("sha256").update(text).digest("hex")}.json`
  const imports = path.join(paths.appDir, "imports")
  const file = path.join(imports, name)
  await pick(target)
  await write(file, text)
  const state = async () => (await report()).picked[0].state
  const verified = await proof(file)
  for (const destination of [path.join(home, name), path.join(imports, "unknown.json"), `${file}\n`, path.join(imports, "subfolder", name)]) {
    await assert.rejects(backend.recordClientVerification(target, config, { status: "manual", path: destination }, [{ ...verified, requestedPath: destination }]))
  }

  await assert.rejects(backend.recordClientVerification(target, config, { status: "manual", path: file }, [{ ...verified, digest: "b".repeat(64) }]))
  await backend.recordClientVerification(target, config, { status: "manual", path: file }, [verified])
  assert.equal(await state(), "import-ready")
  await write(file, "{}")
  assert.equal(await state(), "changed")
  await fs.unlink(file)
  assert.equal(await state(), "missing")
  if (process.platform !== "win32") {
    const other = path.join(home, "private-gui.json")
    await write(other, '{"$schemaVersion":2}')
    await fs.symlink(other, file)
    assert.notEqual(await state(), "import-ready")
    await assert.rejects(backend.recordClientVerification(target, config, { status: "manual", path: file }, [await proof(file)]))
    await fs.unlink(file)
    await fs.rmdir(imports)
    await fs.symlink(home, imports)
    await write(path.join(home, name), '{"$schemaVersion":2}')
    assert.notEqual(await state(), "import-ready")
  }
})

test("relay-owned stores never read or replace a linked leaf or a linked parent", { skip: process.platform === "win32" }, async () => {
  const outside = path.join(home, "outside")
  const target = "copilot-app"
  await fs.mkdir(outside)
  await fs.symlink(outside, paths.appDir)
  await assert.rejects(backend.readClientPicks(), { name: "ClientPicksError" })
  await fs.unlink(paths.appDir)
  const absent = await backend.readClientPicks()
  await fs.mkdir(paths.appDir)
  const decoy = path.join(outside, "choices.json")
  await write(decoy, '{"targets":[]}')
  await fs.symlink(decoy, absent.snapshot.requestedPath)
  await assert.rejects(backend.readClientPicks(), { name: "ClientPicksError" })
  await assert.rejects(backend.saveClientPicks(absent, setupTargets, []))
  await fs.unlink(absent.snapshot.requestedPath)
  await pick(target)
  const dir = path.join(paths.appDir, "client-verifications")
  await fs.symlink(outside, dir)
  await assert.rejects(backend.recordClientVerification(target, config, { status: "manual" }, []))
  assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  await fs.unlink(dir)
  await fs.mkdir(dir)
  await fs.symlink(decoy, path.join(dir, `${target}.json`))
  await assert.rejects(backend.recordClientVerification(target, config, { status: "manual" }, []))
  assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  assert.deepEqual(await fs.readdir(outside), ["choices.json"])
  assert.equal(await fs.readFile(decoy, "utf8"), '{"targets":[]}')
})

test("each recording salts its context separately; invalid salts and unknown import paths are never used", async () => {
  const target = "claude-code-app"
  const name = `claude-desktop-${createHash("sha256").update("{}").digest("hex")}.json`
  const file = path.join(paths.appDir, "imports", name)
  await pick(target)
  await write(file, "{}")
  const files = [await proof(file)]
  const receipt = path.join(paths.appDir, "client-verifications", `${target}.json`)
  const recordAgain = async () => {
    await backend.recordClientVerification(target, config, { status: "manual" }, files)
    return JSON.parse(await fs.readFile(receipt, "utf8"))
  }

  const first = await recordAgain()
  const second = await recordAgain()
  assert.notEqual(first.files[0].digest, files[0].digest, "no unsalted fingerprint of an import containing a key")
  assert.notEqual(first.context, second.context)
  assert.notEqual(first.salt, second.salt)
  assert.deepEqual((await report()).picked, [{ target, state: "import-ready" }])
  for (const change of [{ salt: "/outside" }, { salt: null }, ...["../GUI.json", path.join(home, name), `${name}\n`, `sub/${name}`, `${name}\u0000`].map((importName) => ({ importName }))]) {
    await write(receipt, JSON.stringify({ ...second, ...change }))
    assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  }
})

test("world-writable choice and verification metadata cannot steer status or supply a baseline", { skip: process.platform === "win32" }, async () => {
  const target = "claude-code-cli"
  await pick(target)
  const file = getClaudeConfigPath()
  await write(file, "{}")
  await backend.recordClientVerification(target, config, { status: "applied" }, [await proof(file)])
  const receipt = path.join(paths.appDir, "client-verifications", `${target}.json`)
  await fs.chmod(receipt, 0o666)
  assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
  const { snapshot } = await backend.readClientPicks()
  await fs.chmod(snapshot.requestedPath, 0o666)
  assert.equal((await report()).choice, "unreadable")
  await assert.rejects(backend.readClientPicks(), { name: "ClientPicksError" })
})

test("JSON and TOML validation is tied to the client's role, including alternate provider filenames", async () => {
  const target = "copilot-cli"
  const previous = getCopilotProvidersPath()
  process.env.COPILOT_PROVIDERS_CONFIG = path.join(home, "my-providers.toml")
  try {
    await pick(target)
    const file = getCopilotProvidersPath()
    await write(file, '{"providers":"invalid"}')
    assert.deepEqual((await report()).picked, [{ target, state: "unreadable" }])
    await write(file, '{}')
    assert.deepEqual((await report()).picked, [{ target, state: "unverified" }])
    await pick("claude-code-cli")
    await write(getClaudeConfigPath(), '{"env":[]}')
    assert.deepEqual((await report()).picked, [{ target: "claude-code-cli", state: "unreadable" }])
    await pick("codex-cli")
    await write(path.join(getCodexHome(), "config.toml"), "")
    await write(paths.codexCatalogPath, '{"models":[null]}')
    assert.deepEqual((await report()).picked, [{ target: "codex-cli", state: "unreadable" }])
  } finally {
    process.env.COPILOT_PROVIDERS_CONFIG = previous
  }
})

test("a redirected home cannot vouch for a relay-owned choice or import", { skip: process.platform === "win32" }, async () => {
  await pick("claude-code-app")
  const moved = home + "-moved"
  await fs.rename(home, moved)
  try {
    await fs.symlink(moved, home)
    assert.equal((await report()).choice, "unreadable")
    await assert.rejects(backend.readClientPicks(), { name: "ClientPicksError" })
  } finally {
    await fs.rm(home, { force: true })
    await fs.rename(moved, home)
  }
})

test("reapplying only the Codex app after a reorder does not certify the CLI for the new selection", async () => {
  const file = path.join(getCodexHome(), "config.toml")
  const catalog = paths.codexCatalogPath
  const states = async (current: AppConfig) => (await report(current)).picked.map((row) => row.state)
  const verify = async (target: SetupTarget, current: AppConfig) => backend.recordClientVerification(target, current, { status: "applied" }, [await proof(file), await proof(catalog, false)])
  await pick("codex-cli", "codex-app")
  await write(file, 'model = "alpha"')
  await write(catalog, '{"models":[]}')
  await verify("codex-cli", config)
  await verify("codex-app", config)
  const reordered = { ...config, models: [...config.models].reverse() }
  await write(file, 'model = "beta"')
  await verify("codex-app", reordered)
  assert.deepEqual(await states(reordered), ["selection-changed", "match"])
  await fs.appendFile(file, "\n# user edit\n")
  assert.deepEqual(await states(reordered), ["selection-changed", "changed"])
  await fs.unlink(catalog)
  assert.deepEqual(await states(reordered), ["missing", "missing"])
})

test("shared verified catalog bytes need no JSON parse; a changed or unverified catalog is validated once per report", async () => {
  const file = path.join(getCodexHome(), "config.toml")
  const catalog = paths.codexCatalogPath
  const text = JSON.stringify({ models: [{ slug: "count-catalog-parses" }] })
  await pick("codex-cli", "codex-app")
  await write(file, 'model = "alpha"')
  await write(catalog, text)
  const files = [await proof(file), await proof(catalog, false)]
  for (const target of ["codex-cli", "codex-app"] as const) {
    await backend.recordClientVerification(target, config, { status: "applied" }, files)
  }

  // Count invocations of the real parser for this catalog alone; never substitute a parsed result.
  const parse = JSON.parse
  let parses = 0
  JSON.parse = (...args) => {
    if (args[0].includes("count-catalog-parses")) {
      parses++
    }

    return parse(...args)
  }

  try {
    const states = async () => (await report()).picked.map((row) => row.state)
    assert.deepEqual(await states(), ["match", "match"])
    assert.equal(parses, 0)
    await write(catalog, text + "\n")
    assert.deepEqual(await states(), ["changed", "changed"])
    assert.equal(parses, 1)
    await write(catalog, text.slice(0, -1))
    assert.deepEqual(await states(), ["unreadable", "unreadable"])
    assert.equal(parses, 2)
    await write(catalog, text)
    await fs.rm(path.join(paths.appDir, "client-verifications"), { recursive: true })
    assert.deepEqual(await states(), ["unverified", "unverified"])
    assert.equal(parses, 3)
  } finally {
    JSON.parse = parse
  }
})

test("refreshing catalog limits for the Codex app leaves the CLI compared to its own last verified catalog", async () => {
  const file = path.join(getCodexHome(), "config.toml")
  const catalog = paths.codexCatalogPath
  const catalogFor = (contextWindow: number) => JSON.stringify({ models: [{ slug: config.models[0], context_window: contextWindow }] })
  const verify = async (target: SetupTarget) => backend.recordClientVerification(target, config, { status: "applied" }, [await proof(file), await proof(catalog, false)])
  const states = async () => (await report()).picked.map((row) => row.state)
  await pick("codex-cli", "codex-app")
  await write(file, `model = "${config.models[0]}"`)
  await write(catalog, catalogFor(200_000))
  await verify("codex-cli")
  await verify("codex-app")
  assert.deepEqual(await states(), ["match", "match"])
  await write(catalog, catalogFor(1_000_000))
  await verify("codex-app")
  assert.deepEqual(await states(), ["changed", "match"])
})

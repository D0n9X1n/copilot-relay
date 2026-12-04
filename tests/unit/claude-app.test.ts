import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { CopilotModel } from "../../src/copilot/models"
import type { AppConfig } from "../../src/lib/app-config"
import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-gateway-"))
Object.assign(process.env, testHomeEnv(home))
const { planClientSetup, applyClientSetup } = await import("../../src/lib/client-setup")

const { verifiedFiles } = await import("../../src/lib/setup-files")

const baseUrl = "http://127.0.0.1:4142"
const catalog = { baseUrl: "http://upstream.invalid", models: new Map([["claude-opus-5", { supportedEndpoints: ["/v1/messages"] }]]) }
const context = {
  appConfig: { models: ["claude-opus-5"], apiKey: "sensitive-key", claudeUpstreamApi: "auto", copilotBaseUrl: catalog.baseUrl } as AppConfig,
  baseUrl, catalog, force: false,
}
const profile = process.platform === "win32" ? path.join(process.env.APPDATA!, "Claude") : path.join(home, "Library", "Application Support", "Claude")
const hasProfileLocation = process.platform === "darwin" || process.platform === "win32"

test.beforeEach(async () => {
  await fs.mkdir(home, { recursive: true })
})

test.afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

test("untargeted Desktop setup without a profile skips even when models are eligible", async () => {
  const plan = await planClientSetup(["claude-code-app"], context)
  const [row] = await applyClientSetup(plan)
  assert.equal(row.status, "skipped")
  assert.equal(row.summary, hasProfileLocation ? "No Claude Desktop profile detected." : "Could not locate Claude Desktop settings.")
  assert.match(row.action ?? "", /setup claude-code-app/)
  assert.doesNotMatch(JSON.stringify(row), /installed|sensitive-key/)
  assert.deepEqual(await fs.readdir(home), [])
})

for (const [location, appData, options] of [
  ["missing", undefined, { namedTargets: true }],
  ["relative", "relative-settings", { force: true }],
  ["root-relative", "\\relative-settings", { namedTargets: true }],
] as const) {
  test(`Windows with ${location} APPDATA skips automatic setup but can deliberately prepare a portable import`, async () => {
    const { checkDesktopProfile } = await import("../../src/lib/claude-app")
    const previous = process.env.APPDATA
    try {
      if (appData === undefined) {
        delete process.env.APPDATA
      } else {
        process.env.APPDATA = appData
      }

      const automatic = await checkDesktopProfile(false, "win32")
      assert.equal(automatic?.status, "skipped")
      assert.equal(automatic.summary, "Could not locate Claude Desktop settings.")
      assert.match(automatic.action ?? "", /setup claude-code-app/)
      assert.doesNotMatch(JSON.stringify(automatic), /installed|relative-settings|sensitive-key/i)
      assert.equal(await checkDesktopProfile(true, "win32"), undefined)
      const portable = await planClientSetup(["claude-code-app"], { ...context, ...options })
      assert.deepEqual(await fs.readdir(home), [])

      const [ready] = await applyClientSetup(portable)
      assert.equal(ready.status, "manual")
      assert.equal(ready.summary, "Ready to import")
      assert.equal(path.dirname(ready.path), path.join(home, ".copilot-relay", "imports"))
    } finally {
      if (previous === undefined) {
        delete process.env.APPDATA
      } else {
        process.env.APPDATA = previous
      }
    }
  })
}

test("a writable relay folder names the permission problem instead of advising a reinstall", { skip: process.platform === "win32" }, async () => {
  const relay = path.join(home, ".copilot-relay")
  await fs.mkdir(relay)
  await fs.chmod(relay, 0o775)
  const [row] = await applyClientSetup(await planClientSetup(["claude-code-app"], { ...context, namedTargets: true }))
  assert.equal(row.status, "failed")
  assert.match(row.action ?? "", /home or .copilot-relay folder is writable by other users/i)
  assert.equal((await fs.stat(relay)).mode & 0o777, 0o775)
  assert.deepEqual(await fs.readdir(relay), [])
})

test("a non-directory Desktop profile is a path error even for a requested portable import", { skip: !hasProfileLocation }, async () => {
  await fs.mkdir(path.dirname(profile), { recursive: true })
  await fs.writeFile(profile, "private-profile-fixture")
  for (const options of [{}, { namedTargets: true }, { force: true }]) {
    const [row] = await applyClientSetup(await planClientSetup(["claude-code-app"], { ...context, ...options }))
    assert.equal(row.status, "failed")
    assert.match(row.action ?? "", /permissions/)
    assert.doesNotMatch(JSON.stringify(row), /private-profile-fixture|sensitive-key/)
  }

  assert.equal(await fs.readFile(profile, "utf8"), "private-profile-fixture")
  await assert.rejects(fs.stat(path.join(home, ".copilot-relay")), { code: "ENOENT" })
})

test("an inaccessible Desktop directory is not treated as an absent profile", { skip: process.platform !== "darwin" || process.getuid?.() === 0 }, async () => {
  await fs.mkdir(profile, { recursive: true })
  await fs.chmod(profile, 0o000)
  try {
    const [row] = await applyClientSetup(await planClientSetup(["claude-code-app"], { ...context, force: true }))
    assert.equal(row.status, "failed")
    assert.match(row.action ?? "", /permissions/)
  } finally {
    await fs.chmod(profile, 0o700)
  }
})

test("a detected Desktop profile gets a private v2 import, not an edit to the app", { skip: !hasProfileLocation }, async () => {
  const store = path.join(profile, "private-profile.json")
  await fs.mkdir(profile, { recursive: true })
  await fs.writeFile(store, "sensitive private app data")
  const ids = ["claude-sonnet-5", "other-vendor", "claude-missing", "claude-opus-5"]
  const limits = { max_prompt_tokens: 999_999, max_context_window_tokens: 1_200_000, max_output_tokens: 1000 }
  const selectedCatalog = { ...catalog, models: new Map<string, CopilotModel>([
    ["claude-opus-5", { supportedEndpoints: ["/v1/messages"], limits }],
    ["other-vendor", { supportedEndpoints: ["/responses"], name: "Other vendor" }],
    ["claude-sonnet-5", { supportedEndpoints: ["/v1/messages"], limits: { ...limits, max_prompt_tokens: 1_000_000 }, name: "Sonnet label" }],
  ]) }
  const appConfig = { ...context.appConfig, models: ids }
  const plan = await planClientSetup(["claude-code-app"], { ...context, appConfig, catalog: selectedCatalog })
  assert.doesNotMatch(JSON.stringify(plan), /sensitive-key|private-profile|Ready to import/)
  await assert.rejects(fs.stat(path.join(home, ".copilot-relay")), { code: "ENOENT" })
  const [row] = await applyClientSetup(plan)
  assert.equal(row.status, "manual")
  assert.equal(row.summary, "Ready to import")
  const bytes = await fs.readFile(row.path)
  const digest = createHash("sha256").update(bytes).digest("hex")
  assert.equal(row.path, path.join(home, ".copilot-relay", "imports", `claude-desktop-${digest}.json`))
  assert.ok(!row.action?.includes(row.path))
  assert.match(row.action ?? "", /file shown below/)
  assert.match(row.action ?? "", /Import configuration → Apply Changes → Relaunch now/)
  assert.match(row.action ?? "", /delete.*after/i)
  assert.match(row.detail ?? "", /contains your relay credential/i)
  assert.doesNotMatch(JSON.stringify(row), /sensitive-key|private-profile|sensitive private app data/)
  assert.deepEqual(row.omittedModels, ["Other vendor", "claude-missing"])
  assert.deepEqual(JSON.parse(bytes.toString("utf8")), {
    $schemaVersion: 2,
    inference: { provider: "gateway", baseUrl, credential: { kind: "static", apiKey: appConfig.apiKey } },
    models: { discoveryEnabled: false, list: [
      { name: "claude-sonnet-5", labelOverride: "Sonnet label", supports1m: true, prefer1m: true },
      { name: "claude-opus-5", labelOverride: "claude-opus-5" },
    ] },
  })
  assert.deepEqual(await fs.readdir(profile), ["private-profile.json"])
  assert.equal(await fs.readFile(store, "utf8"), "sensitive private app data")
  assert.deepEqual(await fs.readdir(path.join(home, ".copilot-relay")), ["imports"])
})

test("named or forced portable preparation reuses the writer's proof without a generic path read", async (t) => {
  const readFile = fs.readFile.bind(fs)
  let genericReads = 0
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    if (typeof args[0] === "string" && path.basename(args[0]).startsWith("claude-desktop-")) {
      genericReads++
    }

    return readFile(...args)
  })
  const named = await planClientSetup(["claude-code-app"], { ...context, namedTargets: true })
  assert.deepEqual(verifiedFiles(named.rows[0]), [])
  assert.deepEqual(await fs.readdir(home), [])
  const [first] = await applyClientSetup(named)
  assert.equal(first.status, "manual")
  assert.equal(first.summary, "Ready to import")
  const stat = await fs.lstat(first.path)
  const digest = createHash("sha256").update(await readFile(first.path)).digest("hex")
  const expected = [{ requestedPath: first.path, resolvedPath: await fs.realpath(first.path), ownerOnly: true, digest }]
  assert.deepEqual(verifiedFiles(first), expected)
  const [again] = await applyClientSetup(await planClientSetup(["claude-code-app"], { ...context, force: true }))
  assert.deepEqual(again, first)
  assert.equal((await fs.lstat(first.path)).ino, stat.ino)
  assert.deepEqual(verifiedFiles(again), expected)
  assert.equal(genericReads, 0)
  await assert.rejects(fs.stat(profile), { code: "ENOENT" })
  assert.doesNotMatch(JSON.stringify(again), /active|installed|sensitive-key/i)
})

test("Desktop status proves the generated file only until the user deletes it", async () => {
  const { readClientPicks, readClientStatus, recordClientVerification, saveClientPicks } = await import("../../src/lib/client-status")
  const target = "claude-code-app"
  await saveClientPicks(await readClientPicks(), [target], [target])
  const [row] = await applyClientSetup(await planClientSetup([target], { ...context, namedTargets: true }))
  await recordClientVerification(target, context.appConfig, row, verifiedFiles(row))
  const status = async () => (await readClientStatus(context.appConfig, {})).picked
  assert.deepEqual(await status(), [{ target, state: "import-ready" }])
  await fs.unlink(row.path)
  assert.deepEqual(await status(), [{ target, state: "missing" }])
})

test("an existing file in place of the imports directory survives a failed Desktop apply", async () => {
  const plan = await planClientSetup(["claude-code-app"], { ...context, namedTargets: true })
  const imports = path.join(home, ".copilot-relay", "imports")
  await fs.mkdir(path.dirname(imports))
  await fs.writeFile(imports, "existing fixture")
  const [row] = await applyClientSetup(plan)
  assert.equal(row.status, "failed")
  assert.deepEqual(verifiedFiles(row), [])
  assert.doesNotMatch(JSON.stringify(row), /existing fixture|sensitive-key|Ready to import/)
  assert.equal(await fs.readFile(imports, "utf8"), "existing fixture")
})

test("refuses an unsafe export destination without printing credentials or inspecting private app data", { skip: process.platform === "win32" }, async () => {
  const plan = await planClientSetup(["claude-code-app"], { ...context, force: true })
  const directory = path.join(home, ".copilot-relay", "imports")
  const privateStore = path.join(home, "private-profile")
  await fs.mkdir(privateStore)
  await fs.mkdir(path.dirname(directory), { recursive: true })
  await fs.symlink(privateStore, directory)
  const [row] = await applyClientSetup(plan)
  assert.equal(row.status, "failed")
  assert.deepEqual(verifiedFiles(row), [])
  assert.doesNotMatch(JSON.stringify(row), /Ready to import|sensitive-key|private-profile/i)
  assert.deepEqual(await fs.readdir(privateStore), [])
})

test("Desktop skips non-Claude, mixed vendor and retired identities without preparing an empty export", async () => {
  const models = ["gpt-fixture", "claude-gpt-custom", "claude-sonnet-relay"]
  const selection = {
    ...context, force: true, appConfig: { ...context.appConfig, models },
    catalog: { ...catalog, models: new Map(models.map((id) => [id, { supportedEndpoints: ["/chat/completions"] }])) },
  }
  const [row] = await applyClientSetup(await planClientSetup(["claude-code-app"], selection))
  assert.equal(row.status, "skipped")
  assert.match(row.action ?? "", /select.*Claude model/i)
  for (const id of models) {
    assert.ok(row.detail?.includes(id))
  }

  assert.deepEqual(await fs.readdir(home), [])
})

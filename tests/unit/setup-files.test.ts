import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-setup-files-"))
Object.assign(process.env, testHomeEnv(home))
const { readFileSnapshot } = await import("../../src/lib/atomic-file")
const { prepareFiles } = await import("../../src/lib/setup-files")
const { paths } = await import("../../src/lib/paths")
test.afterEach(() => fs.rm(paths.appDir, { recursive: true, force: true }))
test.after(() => fs.rm(home, { recursive: true, force: true }))

test("repairing only the permissions protects the original credential file", { skip: process.platform === "win32" }, async () => {
  const file = path.join(home, "permission-only.json")
  const content = "{\"user\":\"kept\"}\n"
  await fs.writeFile(file, content)
  await fs.chmod(file, 0o644)
  const plan = prepareFiles(file, [{ snapshot: await readFileSnapshot(file), content, ownerOnly: true }])
  assert.equal(plan.backups, undefined)
  const result = await plan.apply()
  assert.equal(result.status, "applied")
  assert.deepEqual(result.backups?.map(({ original }) => original), [file])
  assert.equal(await fs.readFile(result.backups![0].copy, "utf8"), content)
  assert.equal((await fs.stat(result.backups![0].copy)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})

test("first originals for a pair are verified before either settings file is replaced", async () => {
  const first = path.join(home, "config.toml")
  const second = path.join(home, "catalog.json")
  const originals = ["# fixture-private-sentinel\r\n", "{\"custom\":true}\n"]
  await fs.writeFile(first, originals[0])
  await fs.writeFile(second, originals[1])
  const prepare = async (version: string) => prepareFiles(first, [
    { snapshot: await readFileSnapshot(first), content: `${version}-first` },
    { snapshot: await readFileSnapshot(second), content: `${version}-second` },
  ])
  const plan = await prepare("one")
  assert.equal(plan.backups, undefined)
  await assert.rejects(fs.stat(path.join(paths.appDir, "backups")), { code: "ENOENT" })
  const result = await plan.apply()
  assert.equal(result.status, "applied")
  assert.deepEqual(result.backups?.map(({ original }) => original), [first, second])
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-sentinel/)
  for (const [i, backup] of result.backups!.entries()) {
    assert.ok(backup.copy.startsWith(path.join(paths.appDir, "backups") + path.sep))
    assert.deepEqual(await fs.readFile(backup.copy), Buffer.from(originals[i]))
  }

  const noChange = await (await prepare("one")).apply()
  assert.equal(noChange.status, "unchanged")
  assert.equal(noChange.backups, undefined)
  await fs.writeFile(result.backups![1].copy, "bad backup")
  const failure = await (await prepare("two")).apply()
  assert.equal(failure.status, "failed")
  assert.deepEqual(failure.backups, [result.backups![0]])
  assert.match(failure.summary ?? "", /backup|back up/i)
  assert.match(failure.detail ?? "", /no .*files (?:were )?written/i)
  assert.equal(await fs.readFile(first, "utf8"), "one-first")
  assert.equal(await fs.readFile(second, "utf8"), "one-second")
})

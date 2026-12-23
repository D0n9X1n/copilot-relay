import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "checked-reads-"))
Object.assign(process.env, testHomeEnv(home))
const { FileConflictError, readFileSnapshot } = await import("../../src/lib/atomic-file")
const { ClientPicksError, readClientPicks, saveClientPicks } = await import("../../src/lib/client-status")
const { desktopImportPath, saveFirstOriginal, writeDesktopImport } = await import("../../src/lib/first-original")
const picks = path.join(home, ".copilot-relay", "client-picks.json")
const original = '{"targets":["codex-cli"]}\n'
const edited = '{"targets":["codex-app"]}\n'
const timestamp = 1_700_000_000

test.beforeEach(async () => {
  await fs.mkdir(path.dirname(picks), { mode: 0o700 })
  await fs.writeFile(picks, original, { mode: 0o600 })
  await fs.utimes(picks, timestamp, timestamp)
})
test.afterEach(() => fs.rm(path.dirname(picks), { recursive: true, force: true }))
test.after(() => fs.rm(home, { recursive: true, force: true }))

// Pin ctime at open, not by lstat call number: parent and permission checks can stat the leaf too.
const driftAtOpen = (t: TestContext, name: string, changes: number, afterClose?: (attempt: number) => Promise<void>) => {
  const open = fs.open.bind(fs)
  const lstat = fs.lstat.bind(fs)
  const calls = { opens: 0, reads: 0, closes: 0 }
  let retryObserved = false
  let ctime = 100
  const afterRead: Partial<Stats> = {}
  t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
    if (path.basename(String(args[0])) !== name) {
      return lstat(...args)
    }

    retryObserved ||= calls.closes > 0
    return Object.assign(await lstat(...args), { ctimeMs: ctime }, calls.reads === 1 && afterRead)
  })
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (path.basename(String(args[0])) !== name) {
      return handle
    }

    if (++calls.opens <= changes) {
      ctime++
    }

    const stat = handle.stat.bind(handle)
    const read = handle.readFile.bind(handle)
    const close = handle.close.bind(handle)
    t.mock.method(handle, "stat", async () => Object.assign(await stat(), { ctimeMs: ctime }))
    t.mock.method(handle, "readFile", async () => {
      calls.reads++
      return read()
    })
    t.mock.method(handle, "close", async () => {
      await close()
      calls.closes++
      await afterClose?.(calls.closes)
    })
    return handle
  })
  return { calls, afterRead, retried: () => retryObserved, advance: () => ctime++ }
}

for (const changes of [0, 1, 2, 3]) {
  test(`saved choices require a stable read and a usable snapshot after ${changes} ctime changes`, async (t) => {
    const { calls } = driftAtOpen(t, path.basename(picks), changes)
    if (changes === 3) {
      await assert.rejects(readClientPicks(), ClientPicksError)
    } else {
      const choice = await readClientPicks()
      assert.deepEqual(choice.targets, ["codex-cli"])
      assert.equal(choice.snapshot.identity?.ctimeMs, 100 + changes)
      await saveClientPicks(choice, ["codex-cli", "codex-app"], ["codex-app"])
      assert.equal(await fs.readFile(picks, "utf8"), edited)
    }

    const attempts = Math.min(changes + 1, 3)
    assert.deepEqual(calls, { opens: attempts, reads: attempts, closes: attempts })
  })
}

test("a ctime change after the stable choice still blocks publication", async (t) => {
  const clock = driftAtOpen(t, path.basename(picks), 1)
  const choice = await readClientPicks()
  clock.advance()
  await assert.rejects(saveClientPicks(choice, ["codex-cli"], []), FileConflictError)
  assert.equal(await fs.readFile(picks, "utf8"), original)
})

const attributes = ({ dev, size, mode, mtimeMs, uid, gid, nlink }: Stats) => ({ dev, size, mode, mtimeMs, uid, gid, nlink })

test("reacquiring a choice rejects another file even with identical bytes and matching attributes", async (t) => {
  const before = await fs.lstat(picks)
  const other = `${picks}.other`
  await fs.writeFile(other, original, { mode: 0o600 })
  await fs.utimes(other, timestamp, timestamp)
  const { calls, retried } = driftAtOpen(t, path.basename(picks), 1, async (attempt) => {
    if (attempt === 1) {
      await fs.rename(other, picks)
    }
  })
  await assert.rejects(readClientPicks(), ClientPicksError)
  assert.equal(retried(), true)
  const after = await fs.lstat(picks)
  assert.notEqual(before.ino, after.ino)
  assert.deepEqual(attributes(after), attributes(before))
  assert.equal(await fs.readFile(picks, "utf8"), original)
  assert.equal(calls.closes, calls.opens)
})

for (const changes of [1, 2]) {
  test(`different choice bytes on the same file reject even if ctime drifts ${changes} times`, async (t) => {
    const before = await fs.lstat(picks)
    const { calls } = driftAtOpen(t, path.basename(picks), changes, async (attempt) => {
      if (attempt === 1 || changes === 2) {
        await fs.writeFile(picks, attempt === 1 ? edited : original)
        await fs.utimes(picks, timestamp, timestamp)
      }
    })
    await assert.rejects(readClientPicks(), ClientPicksError)
    const after = await fs.lstat(picks)
    assert.equal(before.ino, after.ino)
    assert.deepEqual(attributes(after), attributes(before))
    assert.equal(await fs.readFile(picks, "utf8"), changes === 1 ? edited : original)
    assert.deepEqual(calls, { opens: 2, reads: 2, closes: 2 })
  })
}

test("disappearance during reacquisition is not an unrecorded choice", async (t) => {
  const { retried } = driftAtOpen(t, path.basename(picks), 1, async () => fs.unlink(picks))
  await assert.rejects(readClientPicks(), ClientPicksError)
  assert.equal(retried(), true)
  await assert.rejects(fs.stat(picks), { code: "ENOENT" })
})

test("matching bytes cannot excuse a different modification time on retry", async (t) => {
  const { retried } = driftAtOpen(t, path.basename(picks), 1, async () => fs.utimes(picks, timestamp, timestamp + 1))
  await assert.rejects(readClientPicks(), ClientPicksError)
  assert.equal(retried(), true)
})

for (const field of ["mode", "nlink", "uid", "gid", "mtimeMs", "size"] as const) {
  test(`a changed ${field} during the read is not ctime-only drift`, async (t) => {
    const before = await fs.lstat(picks)
    const { calls, afterRead } = driftAtOpen(t, path.basename(picks), 1)
    afterRead[field] = before[field] + 1
    await assert.rejects(readClientPicks(), ClientPicksError)
    assert.deepEqual(calls, { opens: 1, reads: 1, closes: 1 })
  })
}

test("a failed open is not a metadata retry", async (t) => {
  const open = t.mock.method(fs, "open", async () => {
    throw Object.assign(new Error("Denied"), { code: "EACCES" })
  })
  await assert.rejects(readClientPicks(), ClientPicksError)
  assert.equal(open.mock.callCount(), 1)
})

test("a redirected choice on retry is refused before reading it", async (t) => {
  const { calls } = driftAtOpen(t, path.basename(picks), 1)
  const realpath = fs.realpath.bind(fs)
  let redirected = false
  t.mock.method(fs, "realpath", async (file: string) => {
    if (calls.closes && file === picks) {
      redirected = true
      return `${file}.elsewhere`
    }

    return realpath(file)
  })
  await assert.rejects(readClientPicks(), ClientPicksError)
  assert.equal(redirected, true)
  assert.equal(calls.reads, 1)
  assert.equal(calls.closes, calls.opens)
})

for (const name of ["claude-code-cli.json", "settings.json"]) {
  test(`status can verify the saved client when ${name} needs a second read`, async (t) => {
    const { readSelectionDocument } = await import("../../src/lib/app-config")
    const { readClientStatus, recordClientVerification } = await import("../../src/lib/client-status")
    const { config } = await readSelectionDocument()
    const target = "claude-code-cli"
    const file = path.join(home, ".claude", "settings.json")
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, "{}", { mode: 0o600 })
    await fs.writeFile(picks, JSON.stringify({ targets: [target] }))
    await recordClientVerification(target, config, { status: "applied" }, [{
      requestedPath: file, resolvedPath: await fs.realpath(file), ownerOnly: true,
      digest: createHash("sha256").update("{}").digest("hex"),
    }])
    const { calls } = driftAtOpen(t, name, 1)
    const report = await readClientStatus(config, {})
    assert.deepEqual(report.picked, [{ target, state: "match" }])
    assert.deepEqual(calls, { opens: 2, reads: 2, closes: 2 })
  })
}

test("a wrong Desktop digest cannot be retried as ctime drift", async (t) => {
  const file = desktopImportPath(original)
  await fs.mkdir(path.dirname(file), { mode: 0o700 })
  await fs.writeFile(file, edited, { mode: 0o600 })
  const { calls } = driftAtOpen(t, path.basename(file), 1)
  await assert.rejects(writeDesktopImport(original), /Cannot safely store/)
  assert.deepEqual(calls, { opens: 1, reads: 1, closes: 1 })
})

test("Desktop proof uses the stable import identity after reopening", async (t) => {
  const file = desktopImportPath(original)
  const { calls } = driftAtOpen(t, path.basename(file), 1)
  assert.equal((await writeDesktopImport(original)).resolvedPath, await fs.realpath(file))
  assert.deepEqual(calls, { opens: 2, reads: 2, closes: 2 })
})

test("rechecking a private original tolerates only a settled metadata change", async (t) => {
  const snapshot = await readFileSnapshot(picks)
  const file = await saveFirstOriginal(snapshot)
  const { calls } = driftAtOpen(t, path.basename(file), 1)
  assert.equal(await saveFirstOriginal(snapshot), file)
  assert.deepEqual(calls, { opens: 2, reads: 2, closes: 2 })
})

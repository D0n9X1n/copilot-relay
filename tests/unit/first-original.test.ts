import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const home = await fs.mkdtemp(path.join(os.tmpdir(), "first-original-"))
Object.assign(process.env, testHomeEnv(home))
const { readFileSnapshot } = await import("../../src/lib/atomic-file")
const app = path.join(home, ".copilot-relay")
const backups = path.join(app, "backups")
const imports = path.join(app, "imports")
const posix = process.platform !== "win32"
const source = async (content: string | Buffer, name = "settings.json") => {
  const file = path.join(await fs.mkdtemp(path.join(home, "client-")), name)
  await fs.writeFile(file, content)
  return file
}

test.afterEach(() => fs.rm(app, { recursive: true, force: true }))
test.after(async () => fs.rm(home, { recursive: true, force: true }))

test("refuses lossy UTF-8 snapshots without exposing a path or bytes in the error", async () => {
  const file = await source(Buffer.from([0x61, 0x80, 0x62]))
  await assert.rejects(readFileSnapshot(file), { message: "File is not valid UTF-8." })
})

test("saves an exact private first original and reuses it across subsequent edits", async () => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  await fs.mkdir(app, { mode: 0o755 })
  const bytes = Buffer.from("﻿{\"label\":\"正�\"}\r\n")
  const file = await source(bytes)
  const original = await saveFirstOriginal(await readFileSnapshot(file))
  const slot = path.dirname(original)
  assert.equal(await fs.realpath(path.dirname(slot)), await fs.realpath(backups))
  assert.match(path.basename(original), /settings\.json/)
  assert.deepEqual(await fs.readFile(original), bytes)
  const stat = await fs.lstat(original)
  assert.equal(stat.nlink, 1)
  if (posix) {
    assert.equal(stat.mode & 0o777, 0o600)
    for (const dir of [backups, slot]) {
      assert.equal((await fs.lstat(dir)).mode & 0o777, 0o700)
    }
  }

  await fs.writeFile(file, "later edits")
  assert.equal(await saveFirstOriginal(await readFileSnapshot(file)), original)
  assert.deepEqual(await fs.readFile(original), bytes)
  assert.deepEqual(await fs.readdir(slot), [path.basename(original)])
})

test("calculating an import path uses the UTF-8 digest without creating the store", async () => {
  const { desktopImportPath } = await import("../../src/lib/first-original")
  const content = "{\"label\":\"示例\"}\n"
  const digest = createHash("sha256").update(content).digest("hex")
  assert.equal(desktopImportPath(content), path.join(imports, `claude-desktop-${digest}.json`))
  await assert.rejects(fs.stat(app), { code: "ENOENT" })
})

const incomplete = /^Error: Backup is incomplete or in use\b/
const unsafeImport = { message: "Cannot safely store the Desktop import." }

test("same-basename originals belong to their canonical sources, even when moved between slots", async () => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const snapshots = await Promise.all(["one", "two"].map(async (text) => readFileSnapshot(await source(text))))
  const [first, second] = await Promise.all(snapshots.map(saveFirstOriginal))
  assert.notEqual(path.dirname(first), path.dirname(second))
  await fs.unlink(second)
  const transplanted = path.join(path.dirname(second), path.basename(first))
  await fs.copyFile(first, transplanted)
  await assert.rejects(saveFirstOriginal(snapshots[1]), incomplete)
  assert.equal(await fs.readFile(transplanted, "utf8"), "one")
})

for (const damage of ["empty", "staging", "corrupt", "extra", "hardlink", "symlink", "mode", "slot mode"]) {
  test(`leaves an unsafe first-original slot alone: ${damage}`, {
    skip: !posix && ["mode", "slot mode", "symlink"].includes(damage),
  }, async () => {
    const { saveFirstOriginal } = await import("../../src/lib/first-original")
    const file = await source("first")
    const original = await saveFirstOriginal(await readFileSnapshot(file))
    const slot = path.dirname(original)
    const outside = await source("untouched")
    if (damage === "empty" || damage === "staging") {
      await fs.unlink(original)
      if (damage === "staging") {
        await fs.writeFile(path.join(slot, ".stage.tmp"), "left over")
      }
    } else if (damage === "corrupt") {
      await fs.writeFile(original, "wrong")
    } else if (damage === "extra") {
      await fs.writeFile(path.join(slot, "extra"), "unexpected")
    } else if (damage === "hardlink") {
      await fs.link(original, `${outside}.link`)
    } else if (damage === "symlink") {
      await fs.unlink(original)
      await fs.symlink(outside, original)
    } else if (damage === "mode") {
      await fs.chmod(original, 0o644)
    } else {
      await fs.chmod(slot, 0o755)
    }

    const entries = await fs.readdir(slot)
    await fs.writeFile(file, "today")
    await assert.rejects(saveFirstOriginal(await readFileSnapshot(file)), incomplete)
    assert.deepEqual(await fs.readdir(slot), entries)
    assert.equal(await fs.readFile(outside, "utf8"), "untouched")
    if (damage === "corrupt") {
      assert.equal(await fs.readFile(original, "utf8"), "wrong")
    }
  })
}

test("rejects hard-linked, stale, and absent sources without claiming a slot", async () => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const file = await source("synthetic")
  await fs.link(file, `${file}.alias`)
  await assert.rejects(saveFirstOriginal(await readFileSnapshot(file)))
  await fs.unlink(`${file}.alias`)
  const snapshot = await readFileSnapshot(file)
  const replacement = await source("synthetic")
  await fs.rename(replacement, file)
  await assert.rejects(saveFirstOriginal(snapshot))
  await assert.rejects(saveFirstOriginal(await readFileSnapshot(replacement)))
  await assert.rejects(fs.stat(backups), { code: "ENOENT" })
})

test("a source alias shares the resolved target's original; retargeting invalidates the snapshot", { skip: !posix }, async () => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const file = await source("synthetic original", "target.json")
  const alias = `${file}.alias`
  await fs.symlink(file, alias)
  const snapshot = await readFileSnapshot(alias)
  const original = await saveFirstOriginal(snapshot)
  assert.equal(original, await saveFirstOriginal(await readFileSnapshot(file)))
  assert.match(path.basename(original), /target\.json/)
  await fs.unlink(alias)
  await fs.symlink(await source("other"), alias)
  await assert.rejects(saveFirstOriginal(snapshot))
  assert.equal(await fs.readFile(original, "utf8"), "synthetic original")
})

test("neither stored files nor a requested source inside the store can themselves become originals", async () => {
  const { saveFirstOriginal, writeDesktopImport } = await import("../../src/lib/first-original")
  const file = await source("fixture")
  const original = await saveFirstOriginal(await readFileSnapshot(file))
  const { requestedPath: artifact } = await writeDesktopImport("{}\n")
  const keys = await fs.readdir(backups)
  for (const stored of [original, artifact]) {
    await assert.rejects(saveFirstOriginal(await readFileSnapshot(stored)))
  }

  if (posix) {
    const alias = path.join(backups, "source.json")
    await fs.symlink(file, alias)
    await assert.rejects(saveFirstOriginal(await readFileSnapshot(alias)))
    await fs.unlink(alias)
  }

  assert.deepEqual(await fs.readdir(backups), keys)
})

test("imports never replace existing paths, including matching bytes with unsafe metadata", async () => {
  const { desktopImportPath, writeDesktopImport } = await import("../../src/lib/first-original")
  const content = "{\"synthetic\":1}\n"
  const artifact = desktopImportPath(content)
  const proof = await writeDesktopImport(content)
  assert.deepEqual(proof, {
    requestedPath: artifact, resolvedPath: await fs.realpath(artifact), ownerOnly: true,
    digest: createHash("sha256").update(content).digest("hex"),
  })
  const first = await fs.lstat(artifact)
  assert.deepEqual(await writeDesktopImport(content), proof)
  assert.equal((await fs.lstat(artifact)).ino, first.ino)
  assert.notEqual((await writeDesktopImport(content + "\n")).requestedPath, artifact)
  if (posix) {
    assert.equal(first.mode & 0o777, 0o600)
    assert.equal((await fs.lstat(imports)).mode & 0o777, 0o700)
    await fs.chmod(artifact, 0o644)
    await assert.rejects(writeDesktopImport(content), unsafeImport)
    assert.equal((await fs.lstat(artifact)).mode & 0o777, 0o644)
    await fs.chmod(artifact, 0o600)
  }

  const alias = path.join(home, "import-link")
  await fs.link(artifact, alias)
  await assert.rejects(writeDesktopImport(content), unsafeImport)
  await fs.unlink(alias)
  await fs.writeFile(artifact, "bad data")
  await assert.rejects(writeDesktopImport(content), unsafeImport)
  assert.equal(await fs.readFile(artifact, "utf8"), "bad data")
  if (posix) {
    await fs.unlink(artifact)
    const other = await source(content)
    await fs.symlink(other, artifact)
    await assert.rejects(writeDesktopImport(content), unsafeImport)
    assert.equal(await fs.readlink(artifact), other)
  }
})

test("linked directory components never redirect publication outside the private store", async () => {
  const { saveFirstOriginal, writeDesktopImport } = await import("../../src/lib/first-original")
  const file = path.join(os.tmpdir(), "synthetic-client.json")
  await fs.writeFile(file, "private fixture", { flag: "wx" })
  const snapshot = await readFileSnapshot(file)
  const slot = path.dirname(await saveFirstOriginal(snapshot))
  await writeDesktopImport("initial")
  for (const directory of [slot, imports, backups, app, home]) {
    const moved = `${directory}.moved`
    const foreign = await fs.mkdtemp(path.join(os.tmpdir(), "foreign-"))
    await fs.rename(directory, moved)
    try {
      await fs.symlink(foreign, directory, posix ? "dir" : "junction")
      if (directory !== imports) {
        await assert.rejects(saveFirstOriginal(snapshot))
      }

      if ([imports, app, home].includes(directory)) {
        await assert.rejects(writeDesktopImport("synthetic credential"), unsafeImport)
      }

      assert.deepEqual(await fs.readdir(foreign), [])
    } finally {
      await fs.unlink(directory)
      await fs.rename(moved, directory)
      await fs.rmdir(foreign)
    }
  }
})

test("writable home or app and nonprivate stores are refused rather than chmodded", { skip: !posix }, async () => {
  const { saveFirstOriginal, writeDesktopImport } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("private"))
  await saveFirstOriginal(snapshot)
  await writeDesktopImport("initial")
  for (const dir of [home, app, backups, imports]) {
    const mode = (await fs.lstat(dir)).mode & 0o777
    const isParent = [home, app].includes(dir)
    const unsafe = isParent ? 0o775 : 0o750
    const permissions = { name: "PrivateStorePermissionsError", message: "Your home or .copilot-relay folder is writable by other users. Remove group and other write permissions, then retry." }
    await fs.chmod(dir, unsafe)
    try {
      if (dir !== imports) {
        await assert.rejects(saveFirstOriginal(snapshot), isParent ? permissions : incomplete)
      }

      if (dir !== backups) {
        await assert.rejects(writeDesktopImport("synthetic credential"), isParent ? permissions : unsafeImport)
      }

      assert.equal((await fs.lstat(dir)).mode & 0o777, unsafe)
    } finally {
      await fs.chmod(dir, mode)
    }
  }
})

test("independent processes contend for one complete immutable first original", { timeout: 20_000 }, async (t) => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("shared fixture"))
  const script = `
    import fs from 'node:fs/promises';
    import { readFileSnapshot } from './src/lib/atomic-file.ts';
    import { saveFirstOriginal } from './src/lib/first-original.ts';
    const link = fs.link;
    fs.link = async (...args) => {
      await link(...args);
      process.stdout.write('linked\\n');
      for await (const _ of process.stdin) { break; }
    };
    process.stdout.write(await saveFirstOriginal(await readFileSnapshot(process.argv[1])));
  `
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, snapshot.requestedPath], {
    cwd: path.resolve(import.meta.dirname, "../.."), stdio: ["pipe", "pipe", "inherit"],
  })
  t.after(() => child.kill())
  const closed = once(child, "close")
  const [ready] = await Promise.race([once(child.stdout, "data"), closed.then(() => assert.fail("worker exited before publication"))])
  assert.equal(ready.toString(), "linked\n")
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)

  let published = ""
  child.stdout.on("data", (chunk: Buffer) => {
    published += chunk.toString()
  })
  child.stdin.end("finish")
  assert.deepEqual(await closed, [0, null])
  assert.equal(await fs.readFile(published, "utf8"), "shared fixture")
  assert.deepEqual(await fs.readdir(path.dirname(published)), [path.basename(published)])
  assert.equal((await fs.lstat(published)).nlink, 1)
  assert.equal(await saveFirstOriginal(snapshot), published)
})

test("a writable or redirected ancestor of HOME cannot redirect a Desktop import", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "store-ancestor-"))
  const ancestor = path.join(root, "profiles")
  const foreign = path.join(root, "elsewhere")
  await fs.mkdir(foreign, { mode: 0o700 })
  const script = `
    import { writeDesktopImport } from './src/lib/first-original.ts';
    try { await writeDesktopImport('synthetic'); process.stdout.write('accepted'); }
    catch (error) { process.stdout.write(error.message); }
  `
  const probe = async () => {
    const testHome = path.join(ancestor, "home")
    await fs.mkdir(testHome, { mode: 0o700 })
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, ...testHomeEnv(testHome) }, cwd: path.resolve(import.meta.dirname, "../.."), stdio: ["ignore", "pipe", "inherit"],
    })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    assert.deepEqual(await once(child, "close"), [0, null])
    assert.equal(output, unsafeImport.message)
    assert.deepEqual(await fs.readdir(testHome), [])
  }

  try {
    await fs.symlink(foreign, ancestor, posix ? "dir" : "junction")
    await probe()
    await fs.unlink(ancestor)
    if (posix) {
      await fs.mkdir(ancestor)
      await fs.chmod(ancestor, 0o777)
      await probe()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("a winning writer accepts only the digest it published", async (t) => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("expected"))
  const unlink = fs.unlink.bind(fs)
  const wrongDigest = createHash("sha256").update("not the source").digest("hex")
  let substituted = false
  t.mock.method(fs, "unlink", async (file: string) => {
    await unlink(file)
    if (file.endsWith(".tmp")) {
      const slot = path.dirname(file)
      const [original] = await fs.readdir(slot)
      const other = path.join(slot, original.replace(/[a-f0-9]{64}$/, wrongDigest))
      await fs.writeFile(other, "not the source", { flag: "wx", mode: 0o600 })
      await unlink(path.join(slot, original))
      substituted = true
    }
  })
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)
  assert.equal(substituted, true)
})

test("an incomplete extra entry appearing during verification prevents a successful restore path", async (t) => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("private fixture"))
  const original = await saveFirstOriginal(snapshot)
  const open = fs.open.bind(fs)
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (args[0] === original) {
      await fs.writeFile(path.join(path.dirname(original), ".incomplete"), "", { flag: "wx" })
    }

    return handle
  })
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)
  assert.equal(await fs.readFile(original, "utf8"), "private fixture")
})

test("a filesystem without hard links leaves no staged bytes and an unrecoverable empty slot", async (t) => {
  const { saveFirstOriginal, writeDesktopImport } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("private fixture"))
  const link = t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("synthetic unsupported hard link"), { code: "ENOTSUP" })
  })
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)
  await assert.rejects(writeDesktopImport("fixture"), unsafeImport)
  link.mock.restore()
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)
  const [key] = await fs.readdir(backups)
  assert.deepEqual(await fs.readdir(path.join(backups, key)), [])
  assert.deepEqual(await fs.readdir(imports), [])
})

test("a digest-matching slot cannot attest to a lossy text original", async () => {
  const { saveFirstOriginal } = await import("../../src/lib/first-original")
  const snapshot = await readFileSnapshot(await source("valid text"))
  const original = await saveFirstOriginal(snapshot)
  const invalid = Buffer.from([0x61, 0x80])
  const digest = createHash("sha256").update(invalid).digest("hex")
  const substituted = original.replace(/[a-f0-9]{64}$/, digest)
  await fs.unlink(original)
  await fs.writeFile(substituted, invalid, { flag: "wx", mode: 0o600 })
  await assert.rejects(saveFirstOriginal(snapshot), incomplete)
  assert.deepEqual(await fs.readFile(substituted), invalid)
})

for (const replacedPath of ["parent", "leaf"]) {
  test(`refuses Desktop proof when the verified ${replacedPath} is replaced before the writer returns`, async (t) => {
    const { desktopImportPath, writeDesktopImport } = await import("../../src/lib/first-original")
    const content = "synthetic private import"
    const file = desktopImportPath(content)
    const open = fs.open.bind(fs)
    let replaced = false
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args)
      if (args[0] === file) {
        const close = handle.close.bind(handle)
        t.mock.method(handle, "close", async () => {
          await close()
          if (replacedPath === "parent") {
            await fs.rename(imports, `${imports}.moved`)
            await fs.mkdir(imports, { mode: 0o700 })
          } else {
            await fs.rename(file, `${file}.moved`)
          }

          await fs.writeFile(file, content, { mode: 0o600, flag: "wx" })
          replaced = true
        })
      }

      return handle
    })
    await assert.rejects(writeDesktopImport(content), unsafeImport)
    assert.equal(replaced, true)
  })
}

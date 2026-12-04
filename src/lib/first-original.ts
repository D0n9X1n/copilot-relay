import { createHash, randomUUID } from "node:crypto"
import type { Stats } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { assertFileSnapshotUnchanged, decodeFileText, type FileSnapshot } from "./atomic-file"
import { sameFile, sameOpenedFile } from "./file-identity"
import { paths } from "./paths"
import type { VerifiedFile } from "./setup-files"

const posix = process.platform !== "win32"
const safeRead = fs.constants.O_RDONLY | (posix ? fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : 0)
const digest = (content: string) => createHash("sha256").update(content).digest("hex")
const requireSafe = (condition: boolean): void => {
  if (!condition) {
    throw new Error("Unsafe storage path.")
  }
}

const exists = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST"
const owned = (stat: Stats) => !posix || stat.uid === process.getuid!()
const privateFile = (stat: Stats) => stat.isFile() && stat.nlink === 1 && owned(stat)
  && (!posix || (stat.mode & 0o7777) === 0o600)

export class PrivateStorePermissionsError extends Error {
  constructor() {
    super("Your home or .copilot-relay folder is writable by other users. Remove group and other write permissions, then retry.")
    this.name = "PrivateStorePermissionsError"
  }
}

interface Directory {
  path: string
  stat: Stats
  access: "ancestor" | "owned" | "private"
}

const checkDir = (stat: Stats, access: Directory["access"]) => {
  requireSafe(stat.isDirectory())
  if (!posix) {
    return
  }

  if (access === "ancestor") {
    // A sticky system temp directory protects each owned child name from other users.
    requireSafe((owned(stat) || stat.uid === 0) && ((stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0))
  } else {
    requireSafe(owned(stat))
    if (access === "private") {
      requireSafe((stat.mode & 0o7777) === 0o700)
    } else if ((stat.mode & 0o022) !== 0) {
      throw new PrivateStorePermissionsError()
    }
  }
}

const checkParents = async (parents: Directory[]) => {
  for (const dir of parents) {
    const current = await fs.lstat(dir.path)
    checkDir(current, dir.access)
    requireSafe(sameFile(dir.stat, current))
  }
}

const syncDir = async (dir: Directory) => {
  if (posix) {
    const handle = await fs.open(dir.path, safeRead | fs.constants.O_DIRECTORY)
    try {
      requireSafe(sameOpenedFile(dir.stat, await handle.stat()))
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}

const addDirectory = async (parents: Directory[], name: string, access: "owned" | "private") => {
  await checkParents(parents)
  const parent = parents[parents.length - 1]
  const file = path.join(parent.path, name)
  let created = true
  try {
    await fs.mkdir(file, { mode: 0o700 })
  } catch (error) {
    if (!exists(error)) {
      throw error
    }

    created = false
  }

  const stat = await fs.lstat(file)
  checkDir(stat, access)
  parents.push({ path: file, stat, access })
  await checkParents(parents)
  if (created) {
    await syncDir(parent)
  }

  return created
}

const openStore = async (name: "backups" | "imports") => {
  const home = os.homedir()
  requireSafe(path.isAbsolute(home) && home === path.resolve(home) && paths.appDir === path.join(home, ".copilot-relay"))
  if (!posix) {
    requireSafe(/^[a-z]:\\/i.test(home))
  }

  const parents: Directory[] = []
  const ancestry: string[] = []
  for (let dir = home; ; dir = path.dirname(dir)) {
    ancestry.unshift(dir)
    if (path.dirname(dir) === dir) {
      break
    }
  }

  for (const dir of ancestry) {
    const stat = await fs.lstat(dir)
    // These root-owned system aliases in macOS temp paths cannot be replaced by local users.
    if (process.platform === "darwin" && dir !== home && ["/var", "/tmp"].includes(dir) && stat.isSymbolicLink()) {
      const target = `/private${dir}`
      requireSafe(stat.uid === 0 && await fs.realpath(dir) === target)
      parents.push({ path: target, stat: await fs.lstat(target), access: "ancestor" })
    } else {
      parents.push({ path: dir, stat, access: dir === home ? "owned" : "ancestor" })
    }
  }

  await addDirectory(parents, ".copilot-relay", "owned")
  await addDirectory(parents, name, "private")
  return parents
}

const checkVerifiedFile = (verified: Stats, current: Stats) => {
  requireSafe(privateFile(current) && sameFile(verified, current) && verified.size === current.size
    && verified.ctimeMs === current.ctimeMs && verified.mtimeMs === current.mtimeMs)
}

const readVerified = async (parents: Directory[], file: string, expectedDigest: string) => {
  await checkParents(parents)
  const before = await fs.lstat(file)
  requireSafe(privateFile(before))
  const handle = await fs.open(file, safeRead)
  try {
    const opened = await handle.stat()
    requireSafe(privateFile(opened) && sameOpenedFile(before, opened))
    requireSafe(digest(decodeFileText(await handle.readFile())) === expectedDigest)
    checkVerifiedFile(before, await fs.lstat(file))
    await checkParents(parents)
    return before
  } finally {
    await handle.close()
  }
}

const publish = async (parents: Directory[], file: string, content: string, acceptExisting: boolean) => {
  const dir = parents[parents.length - 1]
  const temporary = path.join(dir.path, `.${randomUUID()}.tmp`)
  await checkParents(parents)
  const handle = await fs.open(temporary, "wx", 0o600)
  try {
    const opened = await handle.stat()
    const checkTemporary = async () => {
      await checkParents(parents)
      const current = await fs.lstat(temporary)
      requireSafe(sameOpenedFile(opened, current))
      return current
    }

    try {
      requireSafe(privateFile(await checkTemporary()))
      await handle.writeFile(content, "utf8")
      await handle.sync()
      requireSafe(privateFile(await checkTemporary()))
      try {
        await fs.link(temporary, file)
      } catch (error) {
        if (!acceptExisting || !exists(error)) {
          throw error
        }
      }
    } finally {
      // A replaced parent or staging name is no longer ours to clean up.
      await checkTemporary()
      await fs.unlink(temporary)
    }
  } finally {
    await handle.close()
  }

  await syncDir(dir)
}

const checkSource = async (snapshot: FileSnapshot) => {
  const identity = snapshot.identity
  const current = await fs.lstat(snapshot.resolvedPath)
  requireSafe(identity !== null && current.isFile() && current.nlink === 1 && sameFile(identity, current)
    && identity.size === current.size && identity.mtimeMs === current.mtimeMs && identity.ctimeMs === current.ctimeMs
    && snapshot.mode === (current.mode & 0o777) && await fs.realpath(snapshot.requestedPath) === snapshot.resolvedPath)
}

const outsideStores = async (snapshot: FileSnapshot) => {
  const app = path.join(await fs.realpath(os.homedir()), ".copilot-relay")
  const requested = path.join(await fs.realpath(path.dirname(snapshot.requestedPath)), path.basename(snapshot.requestedPath))
  for (const name of ["imports", "backups"]) {
    for (const file of [requested, snapshot.resolvedPath]) {
      const relative = path.relative(path.join(app, name), file)
      requireSafe(relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
    }
  }
}

export const saveFirstOriginal = async (snapshot: FileSnapshot): Promise<string> => {
  try {
    if (snapshot.raw === null) {
      throw new Error("Missing source.")
    }

    await checkSource(snapshot)
    await outsideStores(snapshot)
    await assertFileSnapshotUnchanged(snapshot)
    const parents = await openStore("backups")
    const key = digest(snapshot.resolvedPath)
    const leaf = path.basename(snapshot.resolvedPath).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48)
    const prefix = `v1-${leaf}-${key}-`
    await checkSource(snapshot)
    const claimed = await addDirectory(parents, key, "private")
    const slot = parents[parents.length - 1].path
    const expected = prefix + digest(snapshot.raw)
    if (claimed) {
      await publish(parents, path.join(slot, expected), snapshot.raw, false)
    }

    const entries = await fs.readdir(slot)
    const [name] = entries
    requireSafe(entries.length === 1 && name.startsWith(prefix) && /^[a-f0-9]{64}$/.test(name.slice(prefix.length)))
    requireSafe(!claimed || name === expected)
    const original = path.join(slot, name)
    await readVerified(parents, original, name.slice(prefix.length))
    await checkSource(snapshot)
    const final = await fs.readdir(slot)
    requireSafe(final.length === 1 && final[0] === name)
    await checkParents(parents)
    return original
  } catch (error) {
    if (error instanceof PrivateStorePermissionsError) {
      throw error
    }

    throw new Error("Backup is incomplete or in use, or the source cannot be safely backed up.")
  }
}

export const desktopImportPath = (content: string): string =>
  path.join(paths.appDir, "imports", `claude-desktop-${digest(content)}.json`)

export const writeDesktopImport = async (content: string): Promise<VerifiedFile> => {
  try {
    const parents = await openStore("imports")
    const file = desktopImportPath(content)
    const existing = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error
      }
    })

    if (!existing) {
      await publish(parents, file, content, true)
    }

    const expectedDigest = digest(content)
    const verified = await readVerified(parents, file, expectedDigest)
    const store = parents[parents.length - 1]
    const resolvedStore = await fs.realpath(store.path)
    const resolvedPath = await fs.realpath(file)
    requireSafe(resolvedPath === path.join(resolvedStore, path.basename(file)) && sameFile(store.stat, await fs.lstat(resolvedStore)))
    checkVerifiedFile(verified, await fs.lstat(resolvedPath))
    await checkParents(parents)
    return { requestedPath: file, resolvedPath, digest: expectedDigest, ownerOnly: true }
  } catch (error) {
    if (error instanceof PrivateStorePermissionsError) {
      throw error
    }

    throw new Error("Cannot safely store the Desktop import.")
  }
}

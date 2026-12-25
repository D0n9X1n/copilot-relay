import type { Stats } from "node:fs"
import fs from "node:fs/promises"

import { sameFile, sameOpenedFile } from "./file-identity"

// O_NOFOLLOW rejects a symlink swapped in after a check of the path, and O_NONBLOCK keeps a FIFO
// swapped in from blocking the open. Windows defines neither flag.
export const checkedReadFlags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
const unchanged = (left: Stats, right: Stats) => right.isFile() && left.size === right.size
  && left.mtimeMs === right.mtimeMs && left.mode === right.mode && left.nlink === right.nlink
  && left.uid === right.uid && left.gid === right.gid

const conflict = () => new Error("File changed during verification.")

// Opening a new file on Windows can advance ctime alone. Never let a retry establish a new baseline.
export const readStableFile = async (
  file: string,
  initial: Stats,
  checkPath: () => Promise<void>,
  checkBytes?: (bytes: Buffer) => void,
) => {
  let first: { opened: Stats; bytes: Buffer } | undefined
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (first) {
      await checkPath()
    }

    const before = first ? await fs.lstat(file) : initial
    if (!sameFile(initial, before) || !unchanged(initial, before)) {
      throw conflict()
    }

    const handle = await fs.open(file, checkedReadFlags)
    try {
      const opened = await handle.stat()
      if (!sameOpenedFile(before, opened) || !unchanged(before, opened) || first && !sameFile(first.opened, opened)) {
        throw conflict()
      }

      await checkPath()
      const bytes = await handle.readFile()
      checkBytes?.(bytes)
      const after = await fs.lstat(file)
      if (!sameFile(before, after) || !unchanged(before, after) || after.size !== bytes.length
        || first && !first.bytes.equals(bytes)) {
        throw conflict()
      }

      await checkPath()
      if (before.ctimeMs === opened.ctimeMs && before.ctimeMs === after.ctimeMs) {
        return { bytes, stat: after }
      }

      first ??= { opened, bytes }
    } finally {
      await handle.close()
    }
  }

  throw conflict()
}

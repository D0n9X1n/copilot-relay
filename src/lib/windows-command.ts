// Finds a client's command on a Windows PATH as something Node can start without a shell.
import fs from "node:fs/promises"
import path from "node:path"

interface FileLookup {
  exists(file: string): Promise<boolean>
  readText(file: string): Promise<string>
}

const diskLookup: FileLookup = {
  exists: async (file) => fs.access(file).then(() => true, () => false),
  readText: async (file) => fs.readFile(file, "utf8"),
}

// What an npm or pnpm shim starts, relative to the shim's own folder (%~dp0, or npm's dp0 copy).
// Claude Code's package holds a script in old versions and a program in current ones.
const shimTargets = {
  codex: /"%(?:~dp0|dp0%)\\([^"%]*codex\.js)"/,
  claude: /"%(?:~dp0|dp0%)\\([^"%]*claude-code\\[^"%]*\.(?:js|exe))"/,
}

/**
 * The first `name` on a Windows PATH.
 *
 * Node cannot run npm's .cmd shim directly, so what that shim names runs instead: a script under
 * this Node, a program as it is. Relative PATH entries are skipped: they would run a program from
 * the current folder.
 */
export const findWindowsCommand = async (name: keyof typeof shimTargets, searchPath: string, files = diskLookup): Promise<{ file: string; args: Array<string> } | undefined> => {
  for (const entry of searchPath.split(";")) {
    const dir = entry.replaceAll("\"", "").trim()
    if (!path.win32.isAbsolute(dir)) {
      continue
    }

    const program = path.win32.join(dir, `${name}.exe`)
    if (await files.exists(program)) {
      return { file: program, args: [] }
    }

    const shim = await files.readText(path.win32.join(dir, `${name}.cmd`)).catch(() => undefined)
    if (shim !== undefined) {
      // The first one is the one the user runs; a later one could be another version.
      const target = shimTargets[name].exec(shim)?.[1]
      if (target === undefined) {
        return undefined
      }

      const file = path.win32.join(dir, target)
      return target.endsWith(".js") ? { file: process.execPath, args: [file] } : { file, args: [] }
    }
  }

  return undefined
}

// The model list the installed Codex ships with, read by running `codex debug models --bundled`.
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

// The list is a few megabytes at most: each entry carries that model's full instructions.
const maxOutputBytes = 16 * 1024 * 1024

type JsonRecord = Record<string, unknown>

export interface InstalledCodexModels {
  // Codex's own entries by slug; empty when there is a problem.
  entries: Map<string, JsonRecord>
  // Why Codex gave no usable list, as the start of a sentence for the user.
  problem?: string
}

interface CodexCommand {
  file: string
  args: Array<string>
}

interface FileLookup {
  exists(file: string): Promise<boolean>
  readText(file: string): Promise<string>
}

const diskLookup: FileLookup = {
  exists: async (file) => fs.access(file).then(() => true, () => false),
  readText: async (file) => fs.readFile(file, "utf8"),
}

// The script an npm or pnpm shim starts, relative to the shim's own folder (%~dp0, or npm's dp0 copy).
const shimScript = /"%(?:~dp0|dp0%)\\([^"%]*codex\.js)"/

/**
 * The first Codex on a Windows PATH, as something Node can start without a shell.
 *
 * Node cannot run npm's codex.cmd directly, so the script that shim names runs under this Node
 * instead. Relative PATH entries are skipped: they would run a program from the current folder.
 */
export const findWindowsCodex = async (searchPath: string, files = diskLookup): Promise<CodexCommand | undefined> => {
  for (const entry of searchPath.split(";")) {
    const dir = entry.replaceAll("\"", "").trim()
    if (!path.win32.isAbsolute(dir)) {
      continue
    }

    const program = path.win32.join(dir, "codex.exe")
    if (await files.exists(program)) {
      return { file: program, args: [] }
    }

    const shim = await files.readText(path.win32.join(dir, "codex.cmd")).catch(() => undefined)
    if (shim !== undefined) {
      // The first Codex is the one the user runs; a later one could have other models.
      const script = shimScript.exec(shim)?.[1]
      return script ? { file: process.execPath, args: [path.win32.join(dir, script)] } : undefined
    }
  }

  return undefined
}

// The entries by slug, or undefined when the output is not a list of named models.
const parseEntries = (output: string): Map<string, JsonRecord> | undefined => {
  try {
    const { models } = JSON.parse(output) as { models: Array<JsonRecord> }
    const entries = new Map(models.map((entry) => [entry.slug as string, entry]))
    return entries.size > 0 && [...entries.keys()].every((slug) => typeof slug === "string") ? entries : undefined
  } catch {
    return undefined
  }
}

const describeFailure = (error: unknown): string => {
  const { code, killed } = error as { code?: unknown; killed?: boolean }
  if (code === "ENOENT") {
    return "Codex was not found on PATH"
  }

  return killed ? "Codex did not list its models in time" : "codex debug models --bundled failed; this Codex may be too old"
}

/**
 * Asks the installed Codex for its own model entries. It never throws: setup works without them.
 *
 * Codex writes helper files under CODEX_HOME and loads its .env on every start, so it gets an empty
 * temporary home, which is also its working folder, and the user's stays untouched before setup is
 * confirmed.
 */
export const readInstalledCodexModels = async (timeoutMs = 10_000): Promise<InstalledCodexModels> => {
  let home: string | undefined
  try {
    const command = process.platform === "win32" ? await findWindowsCodex(process.env.PATH ?? "") : { file: "codex", args: [] }
    if (!command) {
      return { entries: new Map(), problem: "Codex was not found on PATH" }
    }

    home = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-codex-"))
    const { stdout } = await execFileAsync(command.file, [...command.args, "debug", "models", "--bundled"], {
      cwd: home,
      env: { ...process.env, CODEX_HOME: home },
      // A process that ignores SIGTERM would hold setup past the limit.
      killSignal: "SIGKILL",
      maxBuffer: maxOutputBytes,
      timeout: timeoutMs,
      windowsHide: true,
    })
    const entries = parseEntries(stdout)
    return entries ? { entries } : { entries: new Map(), problem: "Codex printed a model list the relay could not read" }
  } catch (error) {
    return { entries: new Map(), problem: describeFailure(error) }
  } finally {
    if (home) {
      // A stopped Codex can briefly hold the folder on Windows; a leftover in the temp folder is harmless.
      await fs.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
}

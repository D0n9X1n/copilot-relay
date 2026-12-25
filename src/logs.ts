// `copilot-relay logs`: follow the relay's log across days, only its errors, or show one request.
import { once } from "node:events"
import fs, { type FileHandle } from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { defineCommand } from "citty"

import { sameOpenedFile } from "~/lib/file-identity"
import { datedLogFilePattern } from "~/lib/log"
import { getLogPath, homeRelative, paths } from "~/lib/paths"
import { checkedReadFlags } from "~/lib/stable-read"
import { terminalText } from "~/lib/terminal"

const shownLines = 10
const pollIntervalMs = 250

// The relay cuts every entry to this size. It is also how much is read or written at once.
const maxEntryBytes = 64 * 1024

/** Ends the command with exit code 1. The message is shown to the user as it is. */
class LogsError extends Error {}

type Write = (text: string) => Promise<void>

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code

// The relay creates a day's file with that day's first entry, and retention can delete one at any time.
const undefinedIfMissing = (error: unknown): undefined => {
  if (errorCode(error) !== "ENOENT") {
    throw error
  }
}

/**
 * An open log file and how far it was read. Text is latin1, also when it is written: that maps each
 * byte to one character and back, so encoding and line endings survive unchanged.
 */
class LogReader {
  readonly handle: FileHandle
  position = 0
  unfinished = ""

  constructor(handle: FileHandle) {
    this.handle = handle
  }

  /** Everything between the position and the end of the file, or the given earlier end. */
  async* pieces(end = Infinity): AsyncGenerator<string> {
    const buffer = Buffer.allocUnsafe(maxEntryBytes)
    while (true) {
      const { bytesRead } = await this.handle.read(buffer, 0, Math.min(buffer.length, end - this.position), this.position)
      if (bytesRead === 0) {
        return
      }

      this.position += bytesRead
      yield buffer.toString("latin1", 0, bytesRead)
    }
  }

  /** The lines a piece completes, without their "\n". The start of the next one is kept for later. */
  takeLines(piece: string): Array<string> {
    const lines = (this.unfinished + piece).split("\n")
    this.unfinished = lines.pop() ?? ""
    return lines
  }
}

const checkDirectories = async (): Promise<void> => {
  for (const directory of [paths.appDir, paths.logsDir]) {
    if (!(await fs.lstat(directory)).isDirectory()) {
      throw new LogsError(`Refusing to read logs through an unsafe directory: ${homeRelative(directory)}`)
    }
  }
}

/**
 * Opens a log file for reading, only as a regular file inside real directories. Undefined when the
 * path still names the file that is already open.
 */
const openLog = async (logPath: string, alreadyOpen?: LogReader): Promise<LogReader | undefined> => {
  await checkDirectories()

  const unsafeFile = new LogsError(`Refusing to read a non-regular or symlink log file: ${homeRelative(logPath)}`)
  const observed = await fs.lstat(logPath)
  if (!observed.isFile()) {
    throw unsafeFile
  }

  if (alreadyOpen !== undefined && sameOpenedFile(await alreadyOpen.handle.stat(), observed)) {
    return undefined
  }

  const handle = await fs.open(logPath, checkedReadFlags)
  try {
    // Checked again on the open handle, in case the path was swapped between the lstat and the open.
    const opened = await handle.stat()
    if (!opened.isFile() || !sameOpenedFile(observed, opened) || !sameOpenedFile(opened, await fs.lstat(logPath))) {
      throw unsafeFile
    }

    return new LogReader(handle)
  } catch (error) {
    await handle.close()
    throw error
  }
}

const joinLines = (lines: Array<string>): string => lines.map((line) => `${line}\n`).join("")

// Every entry starts with its UTC time and its level.
const isErrorEntry = (line: string): boolean => /^\S+ error /.test(line)

// An entry names its own request first, as text or as a field of an inspected object. A later ID is
// only quoted by the entry, such as in a logged payload.
const entryRequestId = (line: string): string | undefined =>
  /(?: request_id=|\brequestId: ')([0-9a-f-]{36})\b/.exec(line)?.[1]

const follow = async (write: Write, errorsOnly: boolean, signal: AbortSignal): Promise<void> => {
  let log = await openLog(getLogPath()).catch(undefinedIfMissing)
  if (log === undefined) {
    throw new LogsError(`No log file for today yet: ${homeRelative(getLogPath())}. Start the relay with: copilot-relay start`)
  }

  try {
    // The last ten lines of any level start within this much of the end; errors can be anywhere.
    // Entries added meanwhile are left to the loop below, which prints every one of them.
    const { size } = await log.handle.stat()
    log.position = errorsOnly ? 0 : Math.max(0, size - (shownLines + 1) * maxEntryBytes)
    let recent: Array<string> = []
    for await (const piece of log.pieces(size)) {
      const lines = log.takeLines(piece)
      recent = [...recent, ...(errorsOnly ? lines.filter(isErrorEntry) : lines)].slice(-shownLines)
    }

    // An unfinished last line counts as one of the ten.
    const unfinished = errorsOnly ? "" : log.unfinished
    await write(joinLines(unfinished === "" ? recent : recent.slice(1 - shownLines)) + unfinished)

    while (!signal.aborted) {
      // Midnight or a replacement puts another file at today's path. It is looked up before the last
      // read of the open one: the relay writes in order, so once a new day's file exists the old one
      // is complete.
      const successor: LogReader | undefined = await openLog(getLogPath(), log).catch(undefinedIfMissing)
      for await (const piece of log.pieces()) {
        await write(errorsOnly ? joinLines(log.takeLines(piece).filter(isErrorEntry)) : piece)
      }

      if (successor !== undefined) {
        await log.handle.close()
        log = successor
      } else if ((await log.handle.stat()).size < log.position) {
        // Cut short: read it again from its start.
        log = new LogReader(log.handle)
      } else {
        await sleep(pollIntervalMs)
      }
    }
  } finally {
    await log.handle.close()
  }
}

const showRequest = async (write: Write, request: string, errorsOnly: boolean): Promise<void> => {
  const wanted = request.toLowerCase()
  if (!/^[0-9a-f-]{8,36}$/.test(wanted)) {
    throw new LogsError("--request needs a request ID or at least its first 8 characters.")
  }

  const entries: Array<string> = []
  await checkDirectories().catch(undefinedIfMissing)
  const names = await fs.readdir(paths.logsDir).catch(undefinedIfMissing) ?? []
  for (const name of names.filter((candidate) => datedLogFilePattern.test(candidate))) {
    const log = await openLog(path.join(paths.logsDir, name)).catch(undefinedIfMissing)
    if (log === undefined) {
      continue
    }

    for await (const piece of log.pieces()) {
      entries.push(...log.takeLines(piece).filter((line) => line.includes(wanted) && entryRequestId(line)?.startsWith(wanted)))
    }

    await log.handle.close()
  }

  const ids = new Set(entries.map(entryRequestId))
  if (ids.size > 1) {
    throw new LogsError(`${wanted} matches ${ids.size} requests. Give more of the ID.`)
  }

  const shown = errorsOnly ? entries.filter(isErrorEntry) : entries
  if (shown.length === 0) {
    throw new LogsError(`No ${errorsOnly ? "error " : ""}entries for request ${wanted} in the retained logs.`)
  }

  // By time stamp, not by file: a change of time zone can put later entries in an earlier day's file.
  const timeOf = (line: string): number => Date.parse(line.slice(0, line.indexOf(" ")))
  await write(joinLines(shown.sort((left, right) => timeOf(left) - timeOf(right))))
}

/** Runs the command and resolves to its exit code. */
export const runLogs = async (
  options: { errors?: boolean; request?: string },
  output: NodeJS.WritableStream = process.stdout,
): Promise<number> => {
  // write's callback reports the error; without a listener the stream would also throw it.
  output.on("error", () => {})
  const write: Write = async (text) => {
    // A full disk takes part of a write without an error; only the next write reports it.
    for (let start = 0; start < text.length; start += maxEntryBytes) {
      await new Promise<void>((resolve, reject) => {
        output.write(text.slice(start, start + maxEntryBytes), "latin1", (error) => error ? reject(error) : resolve())
      })
    }
  }

  const stopped = new AbortController()
  const stop = (): void => stopped.abort()

  try {
    if (options.request !== undefined) {
      await showRequest(write, options.request, options.errors === true)
      return 0
    }

    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)

    // A write to a full pipe can wait forever, so a signal does not wait for it.
    await Promise.race([follow(write, options.errors === true, stopped.signal), once(stopped.signal, "abort")])
    return 0
  } catch (error) {
    // The reader of the pipe is gone, as after `| head`.
    if (["EPIPE", "EOF"].includes(errorCode(error) ?? "")) {
      return 0
    }

    // Not thrown: citty would log it, and this command must not write to the log it reads.
    const { message } = error as Error
    const directory = homeRelative(paths.logsDir)
    console.error(terminalText(error instanceof LogsError
      ? message
      : `Could not read the logs in ${directory}: ${message.replaceAll(paths.logsDir, directory)}`))
    return 1
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
  }
}

export const logs = defineCommand({
  meta: {
    name: "logs",
    description: "Follow the relay's log from its last ten lines, or show one request.",
  },
  args: {
    errors: { type: "boolean", description: "Only error entries." },
    request: { type: "string", description: "Print every retained entry of one request, by its ID or at least its first 8 characters, then exit." },
  },
  async run({ args }) {
    // exit, not exitCode: after a signal, a write to a full pipe would keep the process alive.
    process.exit(await runLogs(args))
  },
})

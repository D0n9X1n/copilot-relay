// `copilot-relay logs`: follow today's local log file using the platform's native follower.
import { spawn, type ChildProcess } from "node:child_process"
import { writeSync } from "node:fs"
import fs from "node:fs/promises"
import { defineCommand } from "citty"

import { sameOpenedFile } from "~/lib/file-identity"
import { getLogPath, homeRelative, paths } from "~/lib/paths"
import { sanitizeTerminalString } from "~/lib/redact"

const forceKillDelayMs = 2_000
const maxChildStderrBytes = 8 * 1024
const maxErrorDetailLength = 240
const windowsCtrlCExitUnsigned = 0xC000013A
const windowsCtrlCExitSigned = -1073741510
const hiddenCharacters = /[\x80-\x9f]|\p{Cf}|\p{Zl}|\p{Zp}/gu

export const windowsLogPathEnvVar = "COPILOT_RELAY_LOG_PATH"

// Static PowerShell script: the log path is passed only via environment data so special characters
// or PowerShell syntax in the path are never interpreted. Uses one shared FileStream handle to
// snapshot the initial length, reverse-scan in bounded chunks for the last ten LF-delimited lines,
// and stream raw bytes from that cursor through subsequent appends without re-encoding or seeking
// to a fresh EOF.
export const windowsFollowerScript = [
  "$ErrorActionPreference = 'Stop';",
  "$share = [System.IO.FileShare]([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete);",
  "$stream = $null;",
  "$stdout = $null;",
  "try {",
  `$stream = New-Object System.IO.FileStream($env:${windowsLogPathEnvVar}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share);`,
  "$stdout = [Console]::OpenStandardOutput();",
  "$bufSize = 65536;",
  "$buf = New-Object byte[] $bufSize;",
  "$initialLength = $stream.Length;",
  "$cursor = [int64]0;",
  "if ($initialLength -gt 0) {",
  "$scanPos = $initialLength;",
  "$newlines = 0;",
  "$found = $false;",
  "while ($scanPos -gt 0 -and -not $found) {",
  "$toRead = [int]([System.Math]::Min([int64]$bufSize, [int64]$scanPos));",
  "$scanPos -= $toRead;",
  "$stream.Position = $scanPos;",
  "$filled = 0;",
  "while ($filled -lt $toRead) {",
  "$r = $stream.Read($buf, $filled, $toRead - $filled);",
  "if ($r -le 0) { break };",
  "$filled += $r;",
  "};",
  "$i = $filled - 1;",
  "if ($filled -gt 0 -and ($scanPos + $filled) -eq $initialLength -and $buf[$i] -eq 10) { $i-- };",
  "while ($i -ge 0) {",
  "$idx = [System.Array]::LastIndexOf($buf, [byte]10, [int]$i);",
  "if ($idx -lt 0) { break };",
  "$newlines++;",
  "if ($newlines -eq 10) { $cursor = $scanPos + $idx + 1; $found = $true; break };",
  "$i = $idx - 1;",
  "}",
  "}",
  "};",
  "$stream.Position = $cursor;",
  "$running = $true;",
  "while ($running) {",
  "$read = $stream.Read($buf, 0, $buf.Length);",
  "if ($read -gt 0) {",
  "try {",
  "$stdout.Write($buf, 0, $read);",
  "$stdout.Flush();",
  "} catch [System.IO.IOException] {",
  "$ex = $_.Exception;",
  "while ($null -ne $ex.InnerException) { $ex = $ex.InnerException };",
  "if ($ex.HResult -eq -2147024787 -or $ex.HResult -eq -2147024664 -or $ex.HResult -eq -2147024663) { $running = $false } else { throw }",
  "}",
  "} else {",
  "[System.Threading.Thread]::Sleep(50);",
  "}",
  "}",
  "} finally {",
  "if ($null -ne $stdout) { try { $stdout.Flush() } catch {}; try { $stdout.Dispose() } catch {} };",
  "if ($null -ne $stream) { try { $stream.Dispose() } catch {} }",
  "}",
].join(" ")

export interface FollowerInvocation {
  command: string
  args: Array<string>
  env?: NodeJS.ProcessEnv
}

export const buildFollowerInvocation = (
  logPath: string,
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): FollowerInvocation => {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", windowsFollowerScript],
      env: {
        ...baseEnv,
        [windowsLogPathEnvVar]: logPath,
      },
    }
  }

  return {
    command: "tail",
    args: ["-n", "10", "-f", "--", logPath],
  }
}

export type LogValidationResult =
  | { ok: true }
  | { ok: false; message: string }

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined

const sanitizeOneLine = (value: string, maxLength = maxErrorDetailLength): string => {
  const firstLine = value
    .split(/\r?\n/)
    .map((line) => sanitizeTerminalString(line).replace(hiddenCharacters, "").replace(/\s+/g, " ").trim())
    .find((line) => line !== "")

  if (firstLine === undefined) {
    return ""
  }

  return firstLine.length > maxLength ? `${firstLine.slice(0, maxLength - 3)}...` : firstLine
}

const displayLogPath = (target: string): string =>
  sanitizeOneLine(homeRelative(target), 1024)

const missingLogMessage = (logPath: string): string =>
  `No log file for today yet: ${displayLogPath(logPath)}. Start the relay with: copilot-relay start`

const unsafeLogDirectoryMessage = (directory: string): string =>
  `Refusing to follow logs through an unsafe directory: ${displayLogPath(directory)}`

const unsafeLogFileMessage = (logPath: string): string =>
  `Refusing to follow a non-regular or symlink log file: ${displayLogPath(logPath)}`

const unreadableLogMessage = (logPath: string, detail: string): string => {
  const reason = sanitizeOneLine(detail.replaceAll(logPath, displayLogPath(logPath))) || "unreadable"
  return `Could not read today's log file ${displayLogPath(logPath)}: ${reason}`
}

export interface ValidateLogFileOptions {
  directories?: Array<string>
  platform?: NodeJS.Platform
}

/**
 * Verifies that today's log file exists as a readable regular file inside non-symlink directories,
 * without creating any directory or file.
 */
export const validateLogFile = async (
  logPath: string,
  options: ValidateLogFileOptions = {},
): Promise<LogValidationResult> => {
  const directories = options.directories ?? [paths.appDir, paths.logsDir]
  const platform = options.platform ?? process.platform

  for (const directory of directories) {
    let observed
    try {
      observed = await fs.lstat(directory)
    } catch (error) {
      const code = errorCode(error)
      if (code === "ENOENT") {
        return { ok: false, message: missingLogMessage(logPath) }
      }

      if (code === "ENOTDIR") {
        return { ok: false, message: unsafeLogDirectoryMessage(directory) }
      }

      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, message: unreadableLogMessage(logPath, detail) }
    }

    if (observed.isSymbolicLink() || !observed.isDirectory()) {
      return { ok: false, message: unsafeLogDirectoryMessage(directory) }
    }
  }

  let observed
  try {
    observed = await fs.lstat(logPath)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") {
      return { ok: false, message: missingLogMessage(logPath) }
    }

    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: unreadableLogMessage(logPath, detail) }
  }

  if (observed.isSymbolicLink() || !observed.isFile()) {
    return { ok: false, message: unsafeLogFileMessage(logPath) }
  }

  // O_NOFOLLOW rejects a symlink swapped in after lstat, and O_NONBLOCK prevents opening a FIFO
  // swapped in from blocking indefinitely. Windows defines neither flag.
  const openFlags = fs.constants.O_RDONLY
    | (platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)

  let handle
  try {
    handle = await fs.open(logPath, openFlags)
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") {
      return { ok: false, message: missingLogMessage(logPath) }
    }

    if (code === "ELOOP") {
      return { ok: false, message: unsafeLogFileMessage(logPath) }
    }

    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: unreadableLogMessage(logPath, detail) }
  }

  try {
    const opened = await handle.stat()
    const current = await fs.lstat(logPath)

    if (
      !opened.isFile()
      || current.isSymbolicLink()
      || !sameOpenedFile(observed, opened, platform)
      || !sameOpenedFile(opened, current, platform)
    ) {
      return { ok: false, message: unsafeLogFileMessage(logPath) }
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") {
      return { ok: false, message: missingLogMessage(logPath) }
    }

    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: unreadableLogMessage(logPath, detail) }
  } finally {
    await handle.close().catch(() => undefined)
  }

  return { ok: true }
}

const isWindowsCtrlCExit = (platform: NodeJS.Platform, code: number | null): boolean =>
  platform === "win32" && (code === windowsCtrlCExitUnsigned || code === windowsCtrlCExitSigned)

// Writes one diagnostic line directly to stderr without touching Node's SIGPIPE default or leaving
// unhandled stream errors when stderr is already a closed pipe.
const writeDiagnostic = (
  line: string,
  target?: Pick<NodeJS.WritableStream, "write">,
): void => {
  const payload = `${line}\n`
  if (target !== undefined && target !== process.stderr) {
    try {
      target.write(payload)
    } catch {
      // Diagnostic output is best-effort.
    }

    return
  }

  const bytes = Buffer.from(payload, "utf8")
  let offset = 0

  while (offset < bytes.length) {
    try {
      const written = writeSync(2, bytes, offset, bytes.length - offset)
      if (written <= 0) {
        break
      }

      offset += written
    } catch (error) {
      if (errorCode(error) === "EINTR") {
        continue
      }

      break
    }
  }
}

export interface RunLogsOptions {
  now?: Date
  platform?: NodeJS.Platform
  spawnFollower?: typeof spawn
  stderr?: Pick<NodeJS.WritableStream, "write">
}

export const runLogsCommand = async (options: RunLogsOptions = {}): Promise<number> => {
  const platform = options.platform ?? process.platform
  const spawnFollower = options.spawnFollower ?? spawn

  // Resolved once for today's local calendar date; does not roll over at midnight.
  // Validation always checks the host filesystem using the host platform semantics.
  const logPath = getLogPath(options.now ?? new Date())
  const validation = await validateLogFile(logPath)

  if (!validation.ok) {
    writeDiagnostic(validation.message, options.stderr)
    return 1
  }

  const invocation = buildFollowerInvocation(logPath, platform)

  // The follower can write to the shared stdout before spawn returns, so a Ctrl+C can arrive before
  // the handlers below exist. Catch it from here on; Node's default handler would end the CLI by
  // signal instead of stopping the follower and exiting 0.
  let signalledBeforeFollower = false
  const onEarlySignal = (): void => {
    signalledBeforeFollower = true
  }

  const removeEarlySignalHandlers = (): void => {
    process.off("SIGINT", onEarlySignal)
    process.off("SIGTERM", onEarlySignal)
  }

  process.on("SIGINT", onEarlySignal)
  process.on("SIGTERM", onEarlySignal)

  let child: ChildProcess
  try {
    child = spawnFollower(invocation.command, invocation.args, {
      env: invocation.env,
      shell: false,
      stdio: ["ignore", "inherit", "pipe"],
      windowsHide: true,
    })
  } catch (error) {
    removeEarlySignalHandlers()
    const rawDetail = error instanceof Error ? error.message : String(error)
    const detail = sanitizeOneLine(rawDetail.replaceAll(logPath, displayLogPath(logPath))) || "spawn failed"
    writeDiagnostic(`Could not start ${invocation.command} to follow ${displayLogPath(logPath)}: ${detail}`, options.stderr)
    return 1
  }

  return await new Promise<number>((resolve) => {
    let stoppedBySignal = false
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const stderrChunks: Array<Buffer> = []
    let stderrBytes = 0

    const clearForceKillTimer = (): void => {
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer)
        forceKillTimer = undefined
      }
    }

    const stopChild = (): void => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return
      }

      try {
        child.kill(platform === "win32" ? undefined : "SIGTERM")
      } catch {
        return
      }

      if (forceKillTimer === undefined) {
        forceKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL")
            } catch {
              // The child exited between the check and the kill call.
            }
          }
        }, forceKillDelayMs)
        forceKillTimer.unref()
      }
    }

    const onSignal = (): void => {
      stoppedBySignal = true
      stopChild()
    }

    const settle = (code: number): void => {
      if (settled) {
        return
      }

      settled = true
      clearForceKillTimer()
      child.stderr?.destroy()
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      resolve(code)
    }

    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    removeEarlySignalHandlers()

    if (signalledBeforeFollower) {
      onSignal()
    }

    child.stderr?.on("error", () => {})

    // Buffer a bounded slice of child stderr instead of forwarding raw multiline or ANSI-styled
    // tool output directly to the user's terminal.
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBytes >= maxChildStderrBytes) {
        return
      }

      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      const remaining = maxChildStderrBytes - stderrBytes
      stderrChunks.push(bytes.length > remaining ? bytes.subarray(0, remaining) : bytes)
      stderrBytes += Math.min(bytes.length, remaining)
    })

    child.once("exit", () => {
      clearForceKillTimer()
      if (stoppedBySignal) {
        child.stderr?.destroy()
      }
    })

    child.once("error", (error) => {
      if (settled) {
        return
      }

      const rawDetail = error instanceof Error ? error.message : String(error)
      const detail = sanitizeOneLine(rawDetail.replaceAll(logPath, displayLogPath(logPath))) || "spawn failed"
      writeDiagnostic(`Could not start ${invocation.command} to follow ${displayLogPath(logPath)}: ${detail}`, options.stderr)
      settle(1)
    })

    child.once("close", (code, signal) => {
      if (settled) {
        return
      }

      if (stoppedBySignal || signal === "SIGINT" || signal === "SIGPIPE" || isWindowsCtrlCExit(platform, code)) {
        settle(0)
        return
      }

      if (code === 0 && signal === null) {
        settle(0)
        return
      }

      const rawSummary = Buffer.concat(stderrChunks).toString("utf8").replaceAll(logPath, displayLogPath(logPath))
      const summary = sanitizeOneLine(rawSummary)
      const fallback = signal !== null ? `terminated by ${signal}` : `exited with code ${code ?? 1}`
      const detail = summary || fallback
      writeDiagnostic(`Could not follow today's log file ${displayLogPath(logPath)}: ${detail}`, options.stderr)
      settle(1)
    })
  })
}

export const logs = defineCommand({
  meta: {
    name: "logs",
    description: "Follow today's local log file from its last ten lines.",
  },
  async run() {
    try {
      process.exitCode = await runLogsCommand()
    } catch (error) {
      // Reported directly to stderr rather than thrown: citty logs thrown errors with consola.error,
      // which src/lib/log.ts also writes to the log file, and this command only reads logs.
      const detail = sanitizeOneLine(error instanceof Error ? error.message : String(error)) || "unexpected error"
      writeDiagnostic(`Could not follow today's log file: ${detail}`)
      process.exitCode = 1
    }
  },
})

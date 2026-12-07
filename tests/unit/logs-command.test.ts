import assert from "node:assert/strict"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-logs-unit-"))
Object.assign(process.env, testHomeEnv(tempHome))

const {
  buildFollowerInvocation,
  runLogsCommand,
  validateLogFile,
  windowsFollowerScript,
  windowsLogPathEnvVar,
} = await import("../../src/logs")
const { getLogPath, paths } = await import("../../src/lib/paths")

test.after(async () => {
  await fs.rm(tempHome, { recursive: true, force: true })
})

test.beforeEach(async () => {
  await fs.rm(paths.appDir, { recursive: true, force: true })
})

interface FakeChild extends EventEmitter {
  pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stderr: PassThrough
  kills: Array<NodeJS.Signals | number | undefined>
  kill: (signal?: NodeJS.Signals | number) => boolean
}

const createFakeChild = (onKill?: (signal: NodeJS.Signals | number | undefined, child: FakeChild) => void): FakeChild => {
  const emitter = new EventEmitter() as FakeChild
  emitter.pid = 42424
  emitter.exitCode = null
  emitter.signalCode = null
  emitter.stderr = new PassThrough()
  emitter.kills = []
  emitter.kill = (signal?: NodeJS.Signals | number): boolean => {
    emitter.kills.push(signal)
    onKill?.(signal, emitter)
    return true
  }

  return emitter
}

const seedTodayLog = async (content = "initial\n", date = new Date()): Promise<string> => {
  const logPath = getLogPath(date)
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  await fs.writeFile(logPath, content, "utf8")
  return logPath
}

test("buildFollowerInvocation uses native tail on POSIX and an env-fed FileStream PowerShell follower on Windows", () => {
  const posixPath = "/tmp/-weird/copilot-relay.2026-12-06.log"
  const posix = buildFollowerInvocation(posixPath, "linux")
  assert.equal(posix.command, "tail")
  assert.deepEqual(posix.args, ["-n", "10", "-f", "--", posixPath])
  assert.equal(posix.env, undefined)

  const winPath = "C:\\Users\\O'Brien $(calc)\\.copilot-relay\\logs\\copilot-relay.2026-12-06.log"
  const win = buildFollowerInvocation(winPath, "win32", { PATH: "C:\\Windows" })
  assert.equal(win.command, "powershell.exe")
  assert.deepEqual(win.args, ["-NoProfile", "-NonInteractive", "-Command", windowsFollowerScript])
  assert.equal(win.args.join(" ").includes(winPath), false)
  assert.equal(win.env?.[windowsLogPathEnvVar], winPath)
  assert.equal(win.env?.PATH, "C:\\Windows")

  // Windows follower must stream raw bytes from one shared FileStream cursor rather than
  // Get-Content -Tail -Wait, preserving CRLF/UTF-8 bytes and never creating the file.
  assert.equal(windowsFollowerScript.includes("Get-Content"), false)
  assert.equal(windowsFollowerScript.includes("StreamWriter"), false)
  assert.equal(windowsFollowerScript.includes('"'), false)
  assert.match(windowsFollowerScript, /System\.IO\.FileStream/)
  assert.match(windowsFollowerScript, /\$env:COPILOT_RELAY_LOG_PATH/)
  assert.match(windowsFollowerScript, /\[System\.IO\.FileMode\]::Open\b/)
  assert.match(windowsFollowerScript, /\[System\.IO\.FileAccess\]::Read\b/)
  assert.match(windowsFollowerScript, /\[System\.IO\.FileShare\]::ReadWrite/)
  assert.match(windowsFollowerScript, /\[System\.IO\.FileShare\]::Delete/)
  assert.match(windowsFollowerScript, /\[Console\]::OpenStandardOutput\(\)/)
  assert.match(windowsFollowerScript, /\$stream\.Length/)
  assert.match(windowsFollowerScript, /\$stream\.Position/)
  assert.match(windowsFollowerScript, /\$stream\.Read\(/)
  assert.match(windowsFollowerScript, /\$stdout\.Write\(/)
  assert.match(windowsFollowerScript, /\$stdout\.Flush\(\)/)
})

test("validateLogFile rejects missing files and directories without creating anything", async () => {
  const logPath = getLogPath()
  const result = await validateLogFile(logPath)
  assert.equal(result.ok, false)

  if (!result.ok) {
    assert.match(result.message, /No log file for today yet:/)
    assert.match(result.message, /copilot-relay start/)
  }

  await assert.rejects(fs.access(paths.appDir), { code: "ENOENT" })
})

test("validateLogFile rejects symlinks and non-regular files", async () => {
  const logPath = getLogPath()
  await fs.mkdir(paths.logsDir, { recursive: true })
  await fs.mkdir(logPath)

  const dirResult = await validateLogFile(logPath)
  assert.equal(dirResult.ok, false)

  if (!dirResult.ok) {
    assert.match(dirResult.message, /non-regular or symlink log file/)
  }

  await fs.rmdir(logPath)

  if (process.platform !== "win32") {
    const outside = path.join(tempHome, "outside.log")
    await fs.writeFile(outside, "secret\n", "utf8")
    await fs.symlink(outside, logPath)

    const fileLinkResult = await validateLogFile(logPath)
    assert.equal(fileLinkResult.ok, false)

    if (!fileLinkResult.ok) {
      assert.match(fileLinkResult.message, /non-regular or symlink log file/)
    }

    await fs.rm(paths.logsDir, { recursive: true, force: true })
    const externalDir = path.join(tempHome, "external-logs")
    await fs.mkdir(externalDir, { recursive: true })
    await fs.symlink(externalDir, paths.logsDir)

    const dirLinkResult = await validateLogFile(logPath)
    assert.equal(dirLinkResult.ok, false)

    if (!dirLinkResult.ok) {
      assert.match(dirLinkResult.message, /unsafe directory/)
    }
  }
})

test("runLogsCommand inherits stdout, does not touch SIGPIPE listeners, and treats native SIGPIPE as clean exit 0", async () => {
  await seedTodayLog("hello\n")
  let capturedOptions: SpawnOptions | undefined
  let sigpipeDuringRun = -1
  const sigpipeBefore = process.listenerCount("SIGPIPE")
  let diagnostic = ""

  const code = await runLogsCommand({
    platform: "linux",
    stderr: {
      write(chunk: string | Uint8Array): boolean {
        diagnostic += String(chunk)
        return true
      },
    },
    spawnFollower: ((_command: string, _args: ReadonlyArray<string>, options: SpawnOptions) => {
      capturedOptions = options
      const child = createFakeChild()
      queueMicrotask(() => {
        sigpipeDuringRun = process.listenerCount("SIGPIPE")
        child.signalCode = "SIGPIPE"
        child.emit("exit", null, "SIGPIPE")
        child.emit("close", null, "SIGPIPE")
      })

      return child as unknown as ChildProcess
    }) as typeof import("node:child_process").spawn,
  })

  assert.equal(code, 0)
  assert.equal(diagnostic, "")
  assert.deepEqual(capturedOptions?.stdio, ["ignore", "inherit", "pipe"])
  assert.equal(capturedOptions?.shell, false)
  assert.equal(capturedOptions?.windowsHide, true)
  assert.equal(sigpipeDuringRun, sigpipeBefore)
  assert.equal(process.listenerCount("SIGPIPE"), sigpipeBefore)
})

test("runLogsCommand reports nonzero follower errors with sanitized stderr", async () => {
  await seedTodayLog("hello\n")
  let diagnostic = ""

  const code = await runLogsCommand({
    platform: "linux",
    stderr: {
      write(chunk: string | Uint8Array): boolean {
        diagnostic += String(chunk)
        return true
      },
    },
    spawnFollower: (() => {
      const child = createFakeChild()
      queueMicrotask(() => {
        child.stderr.end("\u001b[31mtail: stdout: File too large\u001b[0m\nsecond line\n")
        child.exitCode = 1
        child.emit("exit", 1, null)
        child.emit("close", 1, null)
      })

      return child as unknown as ChildProcess
    }) as typeof import("node:child_process").spawn,
  })

  assert.equal(code, 1)
  assert.match(diagnostic, /^Could not follow today's log file .*: tail: stdout: File too large\n$/)
  assert.doesNotMatch(diagnostic, /\u001b\[/)
  assert.doesNotMatch(diagnostic, /second line/)
})

test("runLogsCommand reports spawn errors and exits 1", async () => {
  await seedTodayLog("hello\n")
  let diagnostic = ""
  const sigintBefore = process.listenerCount("SIGINT")
  const sigtermBefore = process.listenerCount("SIGTERM")

  const code = await runLogsCommand({
    platform: "linux",
    stderr: {
      write(chunk: string | Uint8Array): boolean {
        diagnostic += String(chunk)
        return true
      },
    },
    spawnFollower: (() => {
      const child = createFakeChild()
      queueMicrotask(() => {
        const error = Object.assign(new Error("spawn tail ENOENT"), { code: "ENOENT" })
        child.emit("error", error)
        child.emit("close", -2, null)
      })

      return child as unknown as ChildProcess
    }) as typeof import("node:child_process").spawn,
  })

  assert.equal(code, 1)
  assert.match(diagnostic, /^Could not start tail to follow .*: spawn tail ENOENT\n$/)
  assert.equal(process.listenerCount("SIGINT"), sigintBefore)
  assert.equal(process.listenerCount("SIGTERM"), sigtermBefore)
})

test("runLogsCommand stops only its child on SIGINT and exits 0", async () => {
  await seedTodayLog("hello\n")
  let capturedChild: FakeChild | undefined
  let diagnostic = ""
  const sigintBefore = process.listeners("SIGINT")

  const resultPromise = runLogsCommand({
    platform: "linux",
    stderr: {
      write(chunk: string | Uint8Array): boolean {
        diagnostic += String(chunk)
        return true
      },
    },
    spawnFollower: (() => {
      const child = createFakeChild((signal, target) => {
        target.signalCode = (signal as NodeJS.Signals | undefined) ?? "SIGTERM"
        target.emit("exit", null, target.signalCode)
        target.emit("close", null, target.signalCode)
      })
      capturedChild = child
      queueMicrotask(() => {
        const added = process.listeners("SIGINT").filter((listener) => !sigintBefore.includes(listener))
        for (const listener of added) {
          listener("SIGINT")
        }
      })

      return child as unknown as ChildProcess
    }) as typeof import("node:child_process").spawn,
  })

  const code = await resultPromise
  assert.equal(code, 0)
  assert.equal(diagnostic, "")
  assert.deepEqual(capturedChild?.kills, ["SIGTERM"])
  assert.equal(process.listenerCount("SIGINT"), sigintBefore.length)
})

for (const signalName of ["SIGINT", "SIGTERM"] as const) {
  test(`runLogsCommand handles a ${signalName} that arrives while it is starting the follower`, async () => {
    await seedTodayLog("hello\n")
    let capturedChild: FakeChild | undefined
    const before = process.listeners(signalName)
    let handledDuringSpawn = false

    const code = await runLogsCommand({
      platform: "linux",
      stderr: { write: () => true },
      spawnFollower: (() => {
        // The signal arrives before spawn returns: only a handler installed beforehand catches it.
        const added = process.listeners(signalName).filter((listener) => !before.includes(listener))
        handledDuringSpawn = added.length > 0
        for (const listener of added) {
          listener(signalName)
        }

        // A real child reports its exit on a later tick, after the command has attached its listeners.
        const child = createFakeChild((signal, target) => {
          target.signalCode = (signal as NodeJS.Signals | undefined) ?? "SIGTERM"
          setImmediate(() => {
            target.emit("exit", null, target.signalCode)
            target.emit("close", null, target.signalCode)
          })
        })
        capturedChild = child

        // Without an early handler nothing stops this child; end it so the test fails rather than hangs.
        if (!handledDuringSpawn) {
          setTimeout(() => {
            child.exitCode = 0
            child.emit("exit", 0, null)
            child.emit("close", 0, null)
          }, 50)
        }

        return child as unknown as ChildProcess
      }) as typeof import("node:child_process").spawn,
    })

    assert.equal(handledDuringSpawn, true)
    assert.equal(code, 0)
    assert.deepEqual(capturedChild?.kills, ["SIGTERM"])
    assert.equal(process.listenerCount(signalName), before.length)
  })
}

test("runLogsCommand leaves no signal listener behind when spawning the follower throws", async () => {
  await seedTodayLog("hello\n")
  const sigintBefore = process.listenerCount("SIGINT")
  const sigtermBefore = process.listenerCount("SIGTERM")
  let diagnostic = ""

  const code = await runLogsCommand({
    platform: "linux",
    stderr: {
      write(chunk: string | Uint8Array): boolean {
        diagnostic += String(chunk)
        return true
      },
    },
    spawnFollower: (() => {
      throw new Error("spawn refused")
    }) as typeof import("node:child_process").spawn,
  })

  assert.equal(code, 1)
  assert.match(diagnostic, /spawn refused/)
  assert.equal(process.listenerCount("SIGINT"), sigintBefore)
  assert.equal(process.listenerCount("SIGTERM"), sigtermBefore)
})

test("runLogsCommand treats Windows Ctrl-C exit codes as clean exit 0", async () => {
  await seedTodayLog("hello\n")

  for (const exitCode of [0xC000013A, -1073741510]) {
    let diagnostic = ""
    const code = await runLogsCommand({
      platform: "win32",
      stderr: {
        write(chunk: string | Uint8Array): boolean {
          diagnostic += String(chunk)
          return true
        },
      },
      spawnFollower: (() => {
        const child = createFakeChild()
        queueMicrotask(() => {
          child.exitCode = exitCode
          child.emit("exit", exitCode, null)
          child.emit("close", exitCode, null)
        })

        return child as unknown as ChildProcess
      }) as typeof import("node:child_process").spawn,
    })

    assert.equal(code, 0)
    assert.equal(diagnostic, "")
  }
})

import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const entry = fileURLToPath(new URL("../../src/main.ts", import.meta.url))
const cwd = fileURLToPath(new URL("../../", import.meta.url))

const formatLocalDate = (date: Date): string =>
  [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-")

const todayLogPath = (home: string, date = new Date()): string =>
  path.join(home, ".copilot-relay", "logs", `copilot-relay.${formatLocalDate(date)}.log`)

const splitLines = (text: string): Array<string> =>
  text.replace(/\r\n/g, "\n").split("\n").filter((line) => line !== "")

interface FollowerRun {
  child: ChildProcess
  stdout: () => string
  stdoutBytes: () => Buffer
  stderr: () => string
  exited: () => boolean
  waitForOutput: (predicate: (output: string) => boolean, timeoutMs?: number) => Promise<void>
  waitForBytes: (predicate: (bytes: Buffer) => boolean, timeoutMs?: number) => Promise<void>
  waitForExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stop: (signal?: NodeJS.Signals) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

const spawnLogsCli = (
  home: string,
  extraArgs: Array<string> = [],
  extraEnv: NodeJS.ProcessEnv = {},
): FollowerRun => {
  const child = spawn(process.execPath, ["--import", "tsx", entry, "logs", ...extraArgs], {
    cwd,
    env: { ...process.env, ...testHomeEnv(home), NO_COLOR: "1", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  })

  const outChunks: Array<Buffer> = []
  const errChunks: Array<Buffer> = []
  let closed = false
  let exitResult: { code: number | null; signal: NodeJS.Signals | null } | undefined
  const waiters = new Set<() => void>()

  const currentStdoutBytes = (): Buffer => Buffer.concat(outChunks)
  const currentStdout = (): string => currentStdoutBytes().toString("utf8")
  const currentStderr = (): string => Buffer.concat(errChunks).toString("utf8")

  const notify = (): void => {
    for (const waiter of waiters) {
      waiter()
    }
  }

  child.stdout?.on("data", (chunk) => {
    outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    notify()
  })

  child.stderr?.on("data", (chunk) => {
    errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    notify()
  })

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      closed = true
      exitResult = { code, signal }
      notify()
      resolve(exitResult)
    })

    child.once("error", () => {
      closed = true
      exitResult = { code: null, signal: null }
      notify()
      resolve(exitResult)
    })
  })

  const waitForBytes = async (predicate: (bytes: Buffer) => boolean, timeoutMs = 15_000): Promise<void> => {
    if (predicate(currentStdoutBytes())) {
      return
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check)
        reject(new Error(`Timed out waiting for logs output.\nstdout:\n${currentStdout()}\nstderr:\n${currentStderr()}`))
      }, timeoutMs)

      const check = (): void => {
        if (predicate(currentStdoutBytes())) {
          clearTimeout(timer)
          waiters.delete(check)
          resolve()
          return
        }

        if (closed) {
          clearTimeout(timer)
          waiters.delete(check)
          reject(new Error(`logs exited before expected output (code=${exitResult?.code}, signal=${exitResult?.signal}).\nstdout:\n${currentStdout()}\nstderr:\n${currentStderr()}`))
        }
      }

      waiters.add(check)
      check()
    })
  }

  const waitForOutput = async (predicate: (output: string) => boolean, timeoutMs = 15_000): Promise<void> => {
    await waitForBytes((bytes) => predicate(bytes.toString("utf8")), timeoutMs)
  }

  const waitForExit = async (timeoutMs = 15_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exitResult !== undefined) {
      return exitResult
    }

    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for logs exit.\nstdout:\n${currentStdout()}\nstderr:\n${currentStderr()}`))
      }, timeoutMs)

      exitPromise.then((result) => {
        clearTimeout(timer)
        resolve(result)
      })
    })
  }

  const stop = async (signal: NodeJS.Signals = "SIGINT"): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exitResult !== undefined) {
      return exitResult
    }

    // On Windows kill() ends the process at once, whatever the signal.
    child.kill(signal)

    try {
      return await waitForExit(5_000)
    } catch {
      child.kill("SIGKILL")
      return await waitForExit(5_000)
    }
  }

  return {
    child,
    stdout: currentStdout,
    stdoutBytes: currentStdoutBytes,
    stderr: currentStderr,
    exited: () => closed,
    waitForOutput,
    waitForBytes,
    waitForExit,
    stop,
  }
}

test("logs prints the last ten lines of today's log and follows appended lines", { timeout: process.platform === "win32" ? 60_000 : 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-cmd-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })

  const initialLines = Array.from({ length: 15 }, (_, index) => `2026-12-05T00:00:${String(index).padStart(2, "0")}.000Z info entry-${index + 1}`)
  await fs.writeFile(logFile, `${initialLines.join("\n")}\n`, "utf8")

  const started = performance.now()
  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  // The first CLI launch on Windows has its own startup budget. Appends below keep the normal
  // 15-second deadline.
  await follower.waitForOutput((output) => splitLines(output).length >= 10, process.platform === "win32" ? 45_000 : 15_000)
  if (process.platform === "win32") {
    t.diagnostic(`Initial log follower output after ${Math.round(performance.now() - started)}ms`)
  }

  assert.deepEqual(splitLines(follower.stdout()), initialLines.slice(-10))

  const appended = "2026-12-05T00:01:00.000Z info appended-after-start"
  await fs.appendFile(logFile, `${appended}\n`, "utf8")

  await follower.waitForOutput((output) => output.includes(appended))
  assert.deepEqual(splitLines(follower.stdout()), [...initialLines.slice(-10), appended])
  assert.equal(follower.stderr(), "")

  if (process.platform !== "win32") {
    const exit = await follower.stop("SIGINT")
    assert.equal(exit.code, 0)
    assert.equal(exit.signal, null)
  }
})

test("logs delivers consecutive immediate appends without extra wakeup writes and preserves CRLF and multibyte UTF-8 across the 64 KiB boundary", { timeout: 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-immediate-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })

  // Place a 3-byte UTF-8 character across byte offset 65536 of the emitted last ten lines so
  // reading in 64 KiB pieces splits its bytes without corrupting raw output.
  const padding = "a".repeat(7_000)
  const earlierLines = [
    "2026-12-06T00:00:00.000Z info skipped-1",
    "2026-12-06T00:00:01.000Z info skipped-2",
  ]
  const middleLines = Array.from(
    { length: 9 },
    (_, index) => `2026-12-06T00:00:${String(index + 2).padStart(2, "0")}.000Z info chunk-${index + 3} ${padding}`,
  )
  const straddleChar = "日"
  const straddleBytes = Buffer.from(straddleChar, "utf8")
  const emittedPrefix = `${middleLines.join("\r\n")}\r\n`
  const line12Header = "2026-12-06T00:00:11.000Z info chunk-12 "
  const boundaryPadLength = 65_535 - Buffer.byteLength(emittedPrefix, "utf8") - Buffer.byteLength(line12Header, "utf8")
  assert.ok(boundaryPadLength > 0)

  const line12 = `${line12Header}${"b".repeat(boundaryPadLength)}${straddleChar}-tail`
  const initialLines = [...earlierLines, ...middleLines, line12]
  await fs.writeFile(logFile, `${initialLines.join("\r\n")}\r\n`, "utf8")

  let expectedBytes = Buffer.from(`${initialLines.slice(-10).join("\r\n")}\r\n`, "utf8")
  assert.deepEqual(expectedBytes.subarray(65_535, 65_538), straddleBytes)

  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  await follower.waitForBytes((bytes) => bytes.length >= expectedBytes.length)
  assert.deepEqual(follower.stdoutBytes(), expectedBytes)

  const appendLines = [
    "2026-12-06T00:01:01.000Z info immediate-1",
    "2026-12-06T00:01:02.000Z info immediate-2 日志测试",
    "2026-12-06T00:01:03.000Z info immediate-3 café",
    "2026-12-06T00:01:04.000Z info immediate-4 日本語",
    "2026-12-06T00:01:05.000Z info immediate-5 final",
  ]

  for (const line of appendLines) {
    const chunk = Buffer.from(`${line}\r\n`, "utf8")
    expectedBytes = Buffer.concat([expectedBytes, chunk])
    await fs.appendFile(logFile, chunk)
    await follower.waitForBytes((bytes) => bytes.length >= expectedBytes.length, 5_000)
    assert.deepEqual(follower.stdoutBytes(), expectedBytes)
  }

  assert.equal(follower.stderr(), "")

  if (process.platform !== "win32") {
    const exit = await follower.stop("SIGINT")
    assert.equal(exit.code, 0)
    assert.equal(exit.signal, null)
  }
})

test("logs tails an unterminated 12th line from the 3rd line and streams immediate continuation bytes without inserting a newline", { timeout: 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-unterminated-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })

  const initialLines = Array.from(
    { length: 12 },
    (_, index) => `2026-12-06T00:02:${String(index).padStart(2, "0")}.000Z info partial-${index + 1}`,
  )
  await fs.writeFile(logFile, initialLines.join("\n"), "utf8")

  let expectedBytes = Buffer.from(initialLines.slice(2).join("\n"), "utf8")

  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  await follower.waitForBytes((bytes) => bytes.length >= expectedBytes.length)
  assert.deepEqual(follower.stdoutBytes(), expectedBytes)

  const continuation = Buffer.from("-continued 日志\n", "utf8")
  expectedBytes = Buffer.concat([expectedBytes, continuation])
  await fs.appendFile(logFile, continuation)
  await follower.waitForBytes((bytes) => bytes.length >= expectedBytes.length, 5_000)
  assert.deepEqual(follower.stdoutBytes(), expectedBytes)

  const nextLine = Buffer.from("2026-12-06T00:02:13.000Z info line-13\n", "utf8")
  expectedBytes = Buffer.concat([expectedBytes, nextLine])
  await fs.appendFile(logFile, nextLine)
  await follower.waitForBytes((bytes) => bytes.length >= expectedBytes.length, 5_000)
  assert.deepEqual(follower.stdoutBytes(), expectedBytes)

  assert.equal(follower.stderr(), "")

  if (process.platform !== "win32") {
    const exit = await follower.stop("SIGINT")
    assert.equal(exit.code, 0)
    assert.equal(exit.signal, null)
  }
})

test("logs exits 1 without creating files when today's log is missing", { timeout: 20_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-missing-"))
  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  const exit = await follower.waitForExit()
  assert.equal(exit.code, 1)
  assert.equal(exit.signal, null)
  assert.equal(follower.stdout(), "")
  assert.match(follower.stderr(), /No log file for today yet:/)
  assert.match(follower.stderr(), /copilot-relay start/)
  await assert.rejects(fs.access(path.join(home, ".copilot-relay")), { code: "ENOENT" })
})

test("logs waits on an empty log file and streams Unicode lines", { timeout: 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-empty-unicode-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, "", "utf8")

  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(follower.exited(), false)
  assert.equal(follower.stdout(), "")

  const unicodeLine = "2026-12-06T00:00:00.000Z info 日志测试 café 日本語"
  await fs.appendFile(logFile, `${unicodeLine}\n`, "utf8")

  await follower.waitForOutput((output) => output.includes(unicodeLine))
  assert.deepEqual(splitLines(follower.stdout()), [unicodeLine])
  assert.equal(follower.stderr(), "")

  if (process.platform !== "win32") {
    const exit = await follower.stop("SIGINT")
    assert.equal(exit.code, 0)
    assert.equal(exit.signal, null)
  }
})

test("logs exits 0 on POSIX when the downstream stdout pipe closes", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-sigpipe-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, "first-line\n", "utf8")

  const follower = spawnLogsCli(home)
  t.after(async () => {
    await follower.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  await follower.waitForOutput((output) => output.includes("first-line"))
  follower.child.stdout?.destroy()
  await fs.appendFile(logFile, `${"y".repeat(64 * 1024)}\n`, "utf8")

  const exit = await follower.waitForExit(10_000)
  assert.equal(exit.code, 0)
  assert.equal(exit.signal, null)
  assert.equal(follower.stderr(), "")
})

test("logs exits 0 on SIGINT even when the stdout pipe is full", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-backpressure-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, `${"x".repeat(256 * 1024)}\n`, "utf8")

  const child = spawn(process.execPath, ["--import", "tsx", entry, "logs"], {
    cwd,
    env: { ...process.env, ...testHomeEnv(home), NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  })

  let stderr = ""
  child.stderr?.on("data", (chunk) => {
    stderr += Buffer.from(chunk).toString("utf8")
  })

  t.after(async () => {
    child.kill("SIGKILL")
    child.stdout?.destroy()
    child.stderr?.destroy()
    await fs.rm(home, { recursive: true, force: true })
  })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.stdout?.off("readable", onReadable)
      child.off("exit", onEarlyExit)
      reject(new Error(`Timed out waiting for first byte on backpressured stdout. stderr:\n${stderr}`))
    }, 10_000)

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer)
      child.stdout?.off("readable", onReadable)
      reject(new Error(`logs exited before producing output (code=${code}, signal=${signal}). stderr:\n${stderr}`))
    }

    const onReadable = (): void => {
      const byte = child.stdout?.read(1) as Buffer | null
      if (byte !== null) {
        clearTimeout(timer)
        child.stdout?.off("readable", onReadable)
        child.off("exit", onEarlyExit)
        assert.equal(byte.toString("utf8"), "x")
        resolve()
      }
    }

    child.stdout?.on("readable", onReadable)
    child.once("exit", onEarlyExit)
  })

  // The pipe stays open and undrained, so the write in progress never completes.
  child.kill("SIGINT")

  // Wait for process exit rather than stream close because stdout stays intentionally undrained.
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }

    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for logs exit after SIGINT. stderr:\n${stderr}`))
    }, 8_000)

    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })

  assert.equal(exit.code, 0, stderr)
  assert.equal(exit.signal, null)
})

test("logs exits 1 on stdout EFBIG, and when the log is missing and stderr is closed", { skip: process.platform === "win32", timeout: 25_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-posix-edge-"))
  const logFile = todayLogPath(home)
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, `${"x".repeat(256 * 1024)}\n`, "utf8")
  t.after(async () => {
    await fs.rm(home, { recursive: true, force: true })
  })

  const python = process.env.PYTHON || "python3"
  const script = [
    "import json, os, pathlib, resource, signal, subprocess, sys",
    "node, entry, tmp = sys.argv[1:4]",
    "env = dict(os.environ)",
    "def limit_file():",
    "  signal.signal(signal.SIGXFSZ, signal.SIG_IGN)",
    "  resource.setrlimit(resource.RLIMIT_FSIZE, (512, 512))",
    "def cleanup(proc):",
    "  if proc.poll() is None:",
    "    try:",
    "      os.killpg(proc.pid, signal.SIGKILL)",
    "    except ProcessLookupError:",
    "      pass",
    "    proc.wait(timeout=5)",
    "with (pathlib.Path(tmp) / 'capped').open('wb') as out:",
    "  p1 = subprocess.Popen([node, '--import', 'tsx', entry, 'logs'], stdout=out, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, env=env, start_new_session=True, preexec_fn=limit_file)",
    "  try:",
    "    code1 = p1.wait(timeout=12)",
    "    err1 = p1.stderr.read().decode('utf8', 'replace')",
    "  finally:",
    "    cleanup(p1)",
    "rd, wr = os.pipe()",
    "os.close(rd)",
    "try:",
    "  p2 = subprocess.Popen([node, '--import', 'tsx', entry, 'logs'], stdout=subprocess.DEVNULL, stderr=wr, stdin=subprocess.DEVNULL, env={**env, 'HOME': str(pathlib.Path(tmp) / 'empty-home')}, start_new_session=True)",
    "  try:",
    "    code2 = p2.wait(timeout=10)",
    "  finally:",
    "    cleanup(p2)",
    "finally:",
    "  os.close(wr)",
    "print(json.dumps({'code1': code1, 'err1': err1, 'code2': code2}))",
  ].join("\n")

  const result = spawnSync(python, ["-I", "-c", script, process.execPath, entry, home], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...testHomeEnv(home), NO_COLOR: "1" },
    timeout: 20_000,
  })

  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout.trim()) as { code1: number; err1: string; code2: number }
  assert.notEqual(parsed.code1, 0)
  assert.notEqual(parsed.err1.trim(), "")
  assert.equal(parsed.err1.includes("node:events"), false, parsed.err1)
  assert.equal(parsed.code2, 1)
})

test("logs --request prints a finished request and exits by itself", { timeout: 30_000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-logs-request-"))
  const logFile = todayLogPath(home)
  const id = "3b241101-e2bb-4255-8caf-4136c566a962"
  const entry = `2026-12-06T00:00:01.000Z error request_id=${id} ${"日".repeat(20_000)}\n`
  await fs.mkdir(path.dirname(logFile), { recursive: true })
  await fs.writeFile(logFile, `2026-12-06T00:00:00.000Z info other\n${entry.repeat(8)}`)

  const command = spawnLogsCli(home, ["--errors", "--request", id])
  t.after(async () => {
    await command.stop("SIGTERM")
    await fs.rm(home, { recursive: true, force: true })
  })

  // More than a pipe holds, so an exit before the last write completed would lose the end.
  assert.deepEqual(await command.waitForExit(), { code: 0, signal: null })
  assert.equal(command.stdout(), entry.repeat(8))
  assert.equal(command.stderr(), "")
})

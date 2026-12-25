import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Writable } from "node:stream"
import test, { type TestContext } from "node:test"

import { testHomeEnv } from "../fixtures/test-home.mjs"

const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-logs-unit-"))
Object.assign(process.env, testHomeEnv(tempHome))

const { runLogs } = await import("../../src/logs")
const { getLogPath, paths } = await import("../../src/lib/paths")

type LogsOptions = Parameters<typeof runLogs>[0]

const firstId = "3b241101-e2bb-4255-8caf-4136c566a962"
const secondId = "3b241101-0000-4255-8caf-4136c566a962"
const beforeMidnight = new Date(2026, 11, 5, 23, 59, 50)
const afterMidnight = new Date(2026, 11, 6, 0, 0, 5)

test.after(async () => {
  await fs.rm(tempHome, { recursive: true, force: true })
})

test.beforeEach(async () => {
  // Windows refuses to remove a folder while a command that was just stopped still has a log open.
  await fs.rm(paths.appDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const writeLog = async (lines: Array<string>, date = new Date()): Promise<string> => {
  const logPath = getLogPath(date)
  await fs.mkdir(paths.logsDir, { recursive: true })
  await fs.writeFile(logPath, lines.map((line) => `${line}\n`).join(""))
  return logPath
}

const appendLine = (logPath: string, line: string): Promise<void> => fs.appendFile(logPath, `${line}\n`)

/** Runs the command in this process: what it printed, what it reported, and a way to signal it. */
const run = (t: TestContext, options: LogsOptions = {}, failure?: NodeJS.ErrnoException) => {
  const listeners = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") }
  let printed = ""
  const messages: Array<string> = []
  t.mock.method(console, "error", (message: string) => {
    messages.push(message)
  })

  const output = new Writable({
    write(chunk, _encoding, callback) {
      printed += String(chunk)
      callback(failure)
    },
  })
  const code = runLogs(options, output)

  // Calls only the listeners the command added: the test process has its own.
  const send = (signal: "SIGINT" | "SIGTERM"): void => {
    for (const listener of process.listeners(signal)) {
      if (!listeners[signal].includes(listener)) {
        listener(signal)
      }
    }
  }

  const settled = async (): Promise<number> => {
    const result = await code
    assert.deepEqual(process.listeners("SIGINT"), listeners.SIGINT)
    assert.deepEqual(process.listeners("SIGTERM"), listeners.SIGTERM)
    return result
  }

  return {
    messages,
    send,
    settled,
    printed: () => printed,
    until: async (text: string): Promise<void> => {
      const deadline = performance.now() + 10_000
      while (!printed.includes(text)) {
        assert.ok(performance.now() < deadline, `no ${JSON.stringify(text)} in ${JSON.stringify(printed)} ${messages.join()}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    stop: async (): Promise<void> => {
      send("SIGINT")
      assert.equal(await settled(), 0)
      assert.deepEqual(messages, [])
    },
  }
}

test("a missing log ends with one message and creates nothing", async (t) => {
  for (const options of [{}, { errors: true }]) {
    const command = run(t, options)
    assert.equal(await command.settled(), 1)
    assert.equal(command.printed(), "")
    assert.equal(command.messages.length, 1)
    assert.match(command.messages[0], /^No log file for today yet: ~.*copilot-relay start$/)
  }

  await assert.rejects(fs.access(paths.appDir), { code: "ENOENT" })
})

for (const options of [{}, { request: firstId }]) {
  const name = JSON.stringify(options)

  test(`${name} refuses a log file that is not a regular file`, async (t) => {
    await fs.mkdir(getLogPath(), { recursive: true })
    const command = run(t, options)
    assert.equal(await command.settled(), 1)
    assert.match(command.messages.join(), /^Refusing to read a non-regular or symlink log file: ~/)
  })

  test(`${name} refuses a symlinked log file`, { skip: process.platform === "win32" }, async (t) => {
    const outside = path.join(tempHome, "outside.log")
    await fs.writeFile(outside, `2026-12-05T00:00:00.000Z info request_id=${firstId} outside\n`)
    await fs.mkdir(paths.logsDir, { recursive: true })
    await fs.symlink(outside, getLogPath())

    const command = run(t, options)
    assert.equal(await command.settled(), 1)
    assert.equal(command.printed(), "")
    assert.match(command.messages.join(), /^Refusing to read a non-regular or symlink log file: ~/)
  })

  test(`${name} refuses a linked logs directory`, async (t) => {
    const outside = path.join(tempHome, "outside-logs")
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, path.basename(getLogPath())), `2026-12-05T00:00:00.000Z info request_id=${firstId} outside\n`)
    await fs.mkdir(paths.appDir, { recursive: true })
    await fs.symlink(outside, paths.logsDir, "junction")

    const command = run(t, options)
    assert.equal(await command.settled(), 1)
    assert.equal(command.printed(), "")
    assert.match(command.messages.join(), /^Refusing to read logs through an unsafe directory: ~/)
  })
}

test("the last ten lines of a large file are whole, even when every entry has the largest size", async (t) => {
  const lines = Array.from({ length: 30 }, (_, index) => `entry-${index} `.padEnd(64 * 1024 - 1, "x"))
  await writeLog(lines)
  const command = run(t)
  await command.until("entry-29 ")
  await command.stop()
  // The command stops in the middle of a write, so only what it printed is compared.
  assert.ok(`${lines.slice(-10).join("\n")}\n`.startsWith(command.printed()))
})

test("entries added while the log is first read are all printed", async (t) => {
  const logPath = await writeLog(["first"])
  const added = Array.from({ length: 15 }, (_, index) => `added-${index}`)
  const probe = await fs.open(logPath)
  const read = t.mock.method(Object.getPrototypeOf(probe), "read", async function (this: unknown, ...args: Array<unknown>) {
    read.mock.restore()
    await fs.appendFile(logPath, `${added.join("\n")}\n`)
    return Reflect.apply((probe as unknown as { read: (...values: Array<unknown>) => unknown }).read, this, args)
  })
  await probe.close()

  const command = run(t)
  await command.until("added-14\n")
  await command.stop()
  assert.equal(command.printed(), `${["first", ...added].join("\n")}\n`)
})

test("--request refuses a linked logs directory that holds no log", async (t) => {
  const outside = path.join(tempHome, "empty-logs")
  await fs.mkdir(outside, { recursive: true })
  await fs.mkdir(paths.appDir, { recursive: true })
  await fs.symlink(outside, paths.logsDir, "junction")

  const command = run(t, { request: firstId })
  assert.equal(await command.settled(), 1)
  assert.match(command.messages.join(), /^Refusing to read logs through an unsafe directory: ~/)
})

test("following moves to the next local day's file after the last entries of the old one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight })
  const oldLog = await writeLog(["evening"])
  const command = run(t)
  await command.until("evening\n")

  // Midnight alone changes nothing: the new file appears with the new day's first entry.
  t.mock.timers.setTime(afterMidnight.getTime())
  await appendLine(oldLog, "stamped before midnight")
  await command.until("stamped before midnight\n")

  await appendLine(oldLog, "last of the old day")
  const newLog = await writeLog(["first of the new day"])
  assert.notEqual(newLog, oldLog)
  await command.until("first of the new day\n")
  await appendLine(newLog, "morning")
  await command.until("morning\n")
  await command.stop()
  assert.equal(command.printed(), "evening\nstamped before midnight\nlast of the old day\nfirst of the new day\nmorning\n")
})

test("following refuses a symlink at the next day's path", { skip: process.platform === "win32" }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight })
  await writeLog(["evening"])
  const command = run(t)
  await command.until("evening\n")

  const outside = path.join(tempHome, "outside.log")
  await fs.writeFile(outside, "outside\n")
  await fs.symlink(outside, getLogPath(afterMidnight))
  t.mock.timers.setTime(afterMidnight.getTime())
  assert.equal(await command.settled(), 1)
  assert.equal(command.printed(), "evening\n")
  assert.match(command.messages.join(), /^Refusing to read a non-regular or symlink log file: ~/)
})

test("following reads a truncated or replaced file from its start", async (t) => {
  const logPath = await writeLog(["a first entry that is longer than the next one"])
  const command = run(t)
  await command.until("next one\n")

  await fs.writeFile(logPath, "truncated\n")
  await command.until("truncated\n")

  await fs.rename(logPath, `${logPath}.old`)
  await writeLog(["replaced by a file that is not shorter"])
  await command.until("not shorter\n")
  await command.stop()
})

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} ends following with 0, even as it starts`, async (t) => {
    await writeLog(["entry"])
    const starting = run(t)
    starting.send(signal)
    assert.equal(await starting.settled(), 0)

    const following = run(t)
    await following.until("entry\n")
    following.send(signal)
    assert.equal(await following.settled(), 0)
    assert.deepEqual(following.messages, [])
  })
}

test("a closed pipe ends with 0 and any other write error with 1", async (t) => {
  await writeLog([`2026-12-05T00:00:00.000Z error request_id=${firstId} failed`])

  for (const options of [{}, { errors: true }, { request: firstId }]) {
    const closed = run(t, options, Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    assert.equal(await closed.settled(), 0)
    assert.deepEqual(closed.messages, [])

    const full = run(t, options, Object.assign(new Error("ENOSPC: no space left on device\n\u001b[31mwrite"), { code: "ENOSPC" }))
    assert.equal(await full.settled(), 1)
    assert.deepEqual(full.messages, ["Could not read the logs in ~/.copilot-relay/logs: ENOSPC: no space left on devicewrite".replaceAll("/", path.sep)])
  }
})

test("--errors prints the last ten error entries, then only new ones", async (t) => {
  const entries = Array.from({ length: 24 }, (_, index) =>
    `2026-12-05T00:00:00.000Z ${index % 2 === 0 ? "error" : "info"} entry-${index} said error once`)
  const logPath = await writeLog(entries)
  const command = run(t, { errors: true })
  await command.until("entry-22 ")

  const expected = entries.filter((_, index) => index % 2 === 0).slice(-10)
  assert.equal(command.printed(), `${expected.join("\n")}\n`)

  // An entry that arrives in two pieces is judged and printed once it is whole.
  await fs.appendFile(logPath, "2026-12-05T00:00:01.000Z info between\n2026-12-05T00:00:02.000Z er")
  await new Promise((resolve) => setTimeout(resolve, 600))
  await appendLine(logPath, "ror appended 日志")
  await command.until("appended")
  await command.stop()
  assert.equal(command.printed(), `${[...expected, "2026-12-05T00:00:02.000Z error appended 日志"].join("\n")}\n`)
})

test("--errors follows into the next day's file", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight })
  await writeLog(["2026-12-05T00:00:00.000Z error evening"])
  const command = run(t, { errors: true })
  await command.until("evening\n")
  t.mock.timers.setTime(afterMidnight.getTime())
  await writeLog(["2026-12-06T00:00:00.000Z info start", "2026-12-06T00:00:01.000Z error morning"])
  await command.until("morning\n")
  await command.stop()
  assert.equal(command.printed(), "2026-12-05T00:00:00.000Z error evening\n2026-12-06T00:00:01.000Z error morning\n")
})

const requestEntries = [
  `2026-12-05T23:59:58.000Z info request_id=${firstId} request received method=POST path=/v1/messages`,
  `2026-12-05T23:59:59.000Z error Unhandled Claude API request error { path: '/v1/messages', requestId: '${firstId}' }`,
  `2026-12-06T00:00:01.000Z error Failed to create responses: route=/responses request_id=${firstId} { requestId: '${firstId}' }`,
  `2026-12-06T00:00:02.000Z info request_id=${firstId} POST /v1/messages -> 500 1ms`,
]

const writeRequestLogs = async (): Promise<void> => {
  await writeLog([
    `2026-12-05T10:00:00.000Z info request_id=${secondId} mentions request_id=${firstId}`,
    ...requestEntries.slice(0, 2),
  ], beforeMidnight)
  // Out of order across files, as after a change of time zone.
  await writeLog([requestEntries[3]], afterMidnight)
  await writeLog([
    `2026-12-06T00:00:00.500Z info request_id=${secondId} upstream_request_id=${firstId} other`,
    requestEntries[2],
  ], new Date(2026, 11, 7))
  await fs.writeFile(path.join(paths.logsDir, "other.log"), `${requestEntries[0]}\n`)
}

test("--request prints every retained entry of one request in time order and exits", async (t) => {
  await writeRequestLogs()

  for (const request of [firstId, firstId.toUpperCase(), firstId.slice(0, 13)]) {
    const command = run(t, { request })
    assert.equal(await command.settled(), 0)
    assert.equal(command.printed(), `${requestEntries.join("\n")}\n`)
    assert.deepEqual(command.messages, [])
  }

  const errors = run(t, { request: firstId, errors: true })
  assert.equal(await errors.settled(), 0)
  assert.equal(errors.printed(), `${requestEntries.slice(1, 3).join("\n")}\n`)
})

test("--request explains in one line why it printed nothing", async (t) => {
  await writeRequestLogs()
  const unknown = "ffffffff-e2bb-4255-8caf-4136c566a962"

  for (const [options, expected] of [
    [{ request: unknown }, `No entries for request ${unknown} in the retained logs.`],
    [{ request: secondId, errors: true }, `No error entries for request ${secondId} in the retained logs.`],
    [{ request: "3b241101" }, "3b241101 matches 2 requests. Give more of the ID."],
    ...["", "3b24110", "not an ID at all", `${firstId}0`].map((request) =>
      [{ request }, "--request needs a request ID or at least its first 8 characters."] as const),
  ] as const) {
    const command = run(t, options)
    assert.equal(await command.settled(), 1)
    assert.equal(command.printed(), "")
    assert.deepEqual(command.messages, [expected])
  }

  await fs.rm(paths.appDir, { recursive: true })
  const empty = run(t, { request: firstId })
  assert.equal(await empty.settled(), 1)
  assert.deepEqual(empty.messages, [`No entries for request ${firstId} in the retained logs.`])
})

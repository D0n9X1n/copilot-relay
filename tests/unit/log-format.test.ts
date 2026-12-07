import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { inspect, promisify, type InspectOptions } from "node:util"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"

import { readLogs } from "../fixtures/logs"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-fmt-"))
process.env.HOME = tempHome
process.env.USERPROFILE = tempHome

const {
  log,
  setLogLevel,
  isDebugLogging,
  flushLogs,
  withoutConsoleLogging,
  withoutLogging
} = await import("../../src/lib/log")
const { formatLogDate, getLogPath, paths } = await import("../../src/lib/paths")

// Capture console output instead of printing it, so tests can compare it with
// the file.
const consoleOutput: Array<string> = []
log.setReporters([{
  log: (entry: { args: Array<unknown> }) => {
    consoleOutput.push(entry.args
      .map((value) => typeof value === "string" ? value : inspect(value))
      .join(" "))
  },
}])

const readActiveLog = async (): Promise<string> => {
  // File writes are fire-and-forget so logging never blocks a request.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const content = await readLogs()
    if (content) {
      return content
    }

    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  throw new Error("log file was never written")
}

// Pins Date at the real time, so the file the writer picks and the path a test names stay on the
// same day. Timers stay real: the writer reads the clock only to stamp entries and schedule cleanup.
const pinClock = (t: TestContext) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
}

test.beforeEach(async () => {
  await flushLogs()
  await fs.rm(paths.logsDir, { force: true, recursive: true })
  consoleOutput.length = 0
  setLogLevel("debug")
})

// The quiet scope is still open when "visible request" logs from outside it,
// so console suppression must follow the async scope, not a global switch.
test("console-only quiet scopes retain file evidence without suppressing other requests", async () => {
  let release!: () => void
  const pending = withoutConsoleLogging(async () => {
    log.info("quiet setup")
    await new Promise<void>((resolve) => {
      release = resolve
    })
    log.error("quiet error")
    withoutLogging(() => log.info("fully suppressed"))
  })

  log.info("visible request")
  release()
  await pending
  await flushLogs()

  assert.deepEqual(consoleOutput, ["visible request"])

  const file = await readLogs()
  assert.match(file, /quiet setup/)
  assert.match(file, /quiet error/)
  assert.match(file, /visible request/)
  assert.doesNotMatch(file, /fully suppressed/)
  assert.equal(file.trim().split("\n").length, 3)
})

// Why: this was two thirds of the 9.3 GB. inspect(depth: null) pretty-printed
// each payload across thousands of indented lines - 226,488 of 275,442 sampled
// lines were object-dump continuations. One entry must be one line.
test("collapses a nested payload onto a single line", async () => {
  log.error("Failed to create responses", {
    request: {
      messages: [{ content: "hello", role: "user" }],
      model: "gpt-5.6-sol",
      tools: [{ function: { name: "Read", parameters: { type: "object" } } }],
    },
    response: { body: { error: { message: "bad request" } }, status: 400 },
  })

  const content = await readActiveLog()
  const lines = content.trimEnd().split("\n")

  assert.equal(lines.length, 1)
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T[\d:.]+Z error Failed to create responses/)
  assert.match(lines[0], /status: 400/)
})

// Why: the grep recipes in wiki/EN-Logging-Troubleshooting.md search for a
// message and expect the matching line to carry its context. Multi-line dumps
// returned a fragment.
test("keeps message and context greppable on one line", async () => {
  log.error("Startup preflight failed", {
    detail: { attempted: ["gpt-5.6-sol", "claude-opus-5"] },
    model: "claude-opus-5",
  })

  const content = await readActiveLog()
  const matched = content
    .split("\n")
    .filter((line) => line.includes("Startup preflight failed"))

  assert.equal(matched.length, 1)
  assert.match(matched[0], /claude-opus-5/)
})

// Why: an unbounded string in a payload (a pasted file, a base64 blob) could
// otherwise write megabytes in a single entry.
test("truncates oversized strings inside payloads", async () => {
  log.error("Large payload", { blob: "x".repeat(50_000) })

  const content = await readActiveLog()
  const lines = content.trimEnd().split("\n")

  assert.equal(lines.length, 1)
  assert.ok(
    lines[0].length < 10_000,
    `expected truncation, got ${lines[0].length} bytes`,
  )
  assert.match(lines[0], /more characters/)
})

for (const [name, payload] of [
  ["plain string", "request failed " + "x".repeat(2 * 1024 * 1024)],
  ["escaped multiline string", "request failed " + "line\r\n".repeat(400_000)],
  ["multibyte string", "request failed " + "診断".repeat(400_000)],
] as const) {
  test(`bounds a multi-MiB ${name} to 16 KiB in both sinks`, async () => {
    log.error(payload)
    await flushLogs()

    // Strip the timestamp, level and trailing newline to compare the file line
    // with what the console received.
    const file = await readLogs()
    const rendered = file.slice(0, -1).replace(/^\S+ error /, "")
    assert.ok(Buffer.byteLength(rendered) <= 16 * 1024, "one rendered argument exceeded 16 KiB")
    assert.equal(consoleOutput.length, 1)
    assert.equal(rendered, consoleOutput[0])
    assert.ok(rendered.startsWith("request failed "))
    assert.ok(rendered.endsWith("[truncated]"))
    assert.doesNotMatch(rendered, /[\r\n]/)
    assert.ok(!rendered.includes(String.fromCodePoint(0xfffd)), "truncation split a UTF-8 character")
  })
}

test("bounds a multi-argument entry to 64 KiB including file framing", async () => {
  // Each of the 32 arguments fits the 16 KiB bound on its own; together they
  // far exceed 64 KiB.
  log.error(
    "argument-0 " + "x".repeat(12 * 1024),
    ...Array.from({ length: 31 }, (_, index) => `argument-${index + 1} ` + "x".repeat(12 * 1024))
  )
  await flushLogs()

  const file = await readLogs()
  const rendered = file.slice(0, -1).replace(/^\S+ error /, "")
  assert.ok(Buffer.byteLength(file) <= 64 * 1024, "whole entry exceeded 64 KiB")
  assert.equal(consoleOutput.length, 1)
  assert.equal(rendered, consoleOutput[0])
  assert.ok(rendered.startsWith("argument-0 "))
  assert.ok(rendered.endsWith("[truncated]"))
})

// Why: deeply nested tool schemas recurse far enough to be worth bounding, but
// the entry must still identify what failed.
test("bounds depth without losing the message", async () => {
  const deep = { a: { b: { c: { d: { e: { f: { g: { h: "bottom" } } } } } } } }
  log.error("Deep payload", deep)

  const content = await readActiveLog()
  const lines = content.trimEnd().split("\n")

  assert.equal(lines.length, 1)
  assert.match(lines[0], /Deep payload/)
})

// Why: plain strings are the common case and must not be quoted or reformatted,
// or every documented grep pattern would need to change.
test("passes string messages through unchanged", async () => {
  log.info("request_id=abc123 POST /v1/messages -> 200 1234ms")

  const content = await readActiveLog()

  assert.match(content, /info request_id=abc123 POST \/v1\/messages -> 200 1234ms/)
})

test("keeps an Error stack on one physical line without losing frames", async () => {
  const error = new Error("upstream failed")
  error.stack = "Error: upstream failed\n    at request (relay.ts:12:3)\n    at dispatch (relay.ts:24:5)"
  log.error("Request failed", error)

  const content = await readActiveLog()

  // One physical line: the only line break is the final newline.
  assert.match(content, /\n$/)
  assert.doesNotMatch(content.slice(0, -1), /[\r\n]/)
  assert.match(content, /upstream failed/)
  assert.match(content, /request \(relay\.ts:12:3\)/)
  assert.match(content, /dispatch \(relay\.ts:24:5\)/)
})

for (const [name, separator] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]]) {
  test(`keeps literal ${name} strings on one physical line`, async () => {
    log.error(`first${separator}second`, `context${separator}last`)

    const content = await readActiveLog()

    assert.match(content, /\n$/)
    assert.doesNotMatch(content.slice(0, -1), /[\r\n]/)
    for (const word of ["first", "second", "context", "last"]) {
      assert.ok(content.includes(word), `lost diagnostic text: ${word}`)
    }
  })
}

for (const existing of [false, true]) {
  test(`keeps ${existing ? "existing" : "new"} log paths private under umask 022`, {
    skip: process.platform === "win32",
  }, async (t) => {
    pinClock(t)

    await fs.rm(paths.appDir, { recursive: true, force: true })
    const previousUmask = process.umask(0o022)
    try {
      if (existing) {
        await fs.mkdir(paths.logsDir, { recursive: true })
        await fs.writeFile(getLogPath(), "")
        await fs.chmod(paths.appDir, 0o755)
        await fs.chmod(paths.logsDir, 0o755)
        await fs.chmod(getLogPath(), 0o644)
      }

      log.error("private diagnostic")
      await readActiveLog()

      const modes = await Promise.all(
        [paths.appDir, paths.logsDir, getLogPath()].map(async (filePath) =>
          (await fs.stat(filePath)).mode & 0o777,
        ),
      )
      assert.deepEqual(modes, [0o700, 0o700, 0o600])
    } finally {
      process.umask(previousUmask)
    }
  })
}

test("does not append through an active log symlink or change its target mode", {
  skip: process.platform === "win32",
}, async () => {
  const home = await fs.mkdtemp(path.join(tempHome, "symlink-"))
  try {
    // beforeExit runs only after the logger's fire-and-forget filesystem work
    // drains, so this observes completion rather than sleeping for a guessed delay.
    const script = `
      import fs from "node:fs/promises";
      import { readFileSync, statSync } from "node:fs";
      import path from "node:path";
      const { log } = await import(${JSON.stringify(new URL("../../src/lib/log.ts", import.meta.url).href)});
      const { paths, getLogPath } = await import(${JSON.stringify(new URL("../../src/lib/paths.ts", import.meta.url).href)});
      log.setReporters([]);
      const target = path.join(process.env.HOME, "outside.log");
      await fs.writeFile(target, "untouched\\n");
      await fs.chmod(target, 0o644);
      await fs.mkdir(paths.logsDir, { recursive: true });
      await fs.symlink(target, getLogPath());
      process.once("beforeExit", () => {
        process.stdout.write(JSON.stringify({ content: readFileSync(target, "utf8"), mode: statSync(target).mode & 0o777 }));
      });
      log.error("must not reach outside");
    `

    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval", script,
    ], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout: 10_000,
    })

    assert.deepEqual(JSON.parse(stdout), { content: "untouched\n", mode: 0o644 })
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// Why: guards against "simplifying" the logger back to Node's default compact.
// The Node docs say breakLength: Infinity formats on one line "in combination
// with compact set to true or any number >= 1", which reads as though the
// default compact: 3 would do. It does not - the number counts inner elements
// united, not a threshold - so it only collapses payloads nesting no deeper
// than that count. Asserted directly against inspect so the reason this option
// is set survives independently of the logger's own output.
test("compact: true is required beyond the default compact depth", () => {
  // Four levels deep, the shape a Copilot upstream error actually logs.
  const payload = {
    request: {
      messages: [{ content: "hello", role: "user" }],
      tools: [{ function: { name: "Read", parameters: { type: "object" } } }],
    },
    response: { body: { error: { message: "bad request" } }, status: 400 },
  }

  const lines = (options: InspectOptions): number =>
    inspect(payload, { breakLength: Infinity, depth: 6, ...options })
      .split("\n")
      .length

  // The default does not collapse this payload, breakLength notwithstanding.
  assert.ok(
    lines({ compact: 3 }) > 1,
    "expected default compact: 3 to leave this payload multi-line",
  )
  // Lowering the count makes it worse, which no threshold reading predicts.
  assert.ok(lines({ compact: 1 }) > lines({ compact: 3 }))
  // compact: true is depth-independent and is what the logger relies on.
  assert.equal(lines({ compact: true }), 1)
})

test("debug logging reflects the current file log level", () => {
  for (const [level, expected] of [["error", false], ["info", false], ["debug", true]] as const) {
    setLogLevel(level)
    assert.equal(isDebugLogging(), expected)
  }
})

test("flushLogs waits for queued writes without making logging synchronous", async (t) => {
  pinClock(t)

  let release!: () => void
  let opened!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  const entered = new Promise<void>((resolve) => {
    opened = resolve
  })

  // The log file's append pauses until release(), so flushLogs is observed
  // while a write is still in flight.
  const realOpen = fs.open.bind(fs)
  const mockOpen = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await realOpen(...args)
    if (args[0] === getLogPath()) {
      const append = handle.appendFile.bind(handle)
      t.mock.method(handle, "appendFile", async (...values: Parameters<typeof handle.appendFile>) => {
        opened()
        await waiting
        return append(...values)
      })
    }

    return handle
  })

  log.error("queued flush fixture")
  let flushed = false
  let flushing: Promise<void> | undefined
  try {
    flushing = flushLogs().then(() => {
      flushed = true
    })
    await entered
    assert.equal(flushed, false)

    release()
    await flushing
    assert.match(await fs.readFile(getLogPath(), "utf8"), /queued flush fixture/)
  } finally {
    release()
    await flushing
    await flushLogs()
    mockOpen.mock.restore()
  }
})

// Why: two overlapping flushLogs calls each waited for the close the other had just queued, so
// neither resolved and the loop starved the process. A child process keeps a
// regression from hanging this suite.
test("concurrent flushLogs calls both resolve", async () => {
  const home = await fs.mkdtemp(path.join(tempHome, "concurrent-flush-"))
  try {
    const script = `
      const { log, flushLogs } = await import(${JSON.stringify(new URL("../../src/lib/log.ts", import.meta.url).href)});
      log.setReporters([]);
      log.error("before concurrent flushes");
      await Promise.all([flushLogs(), flushLogs()]);
      process.stdout.write("flushed");
    `

    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval", script,
    ], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout: 10_000,
    })

    assert.equal(stdout, "flushed")
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

// Why: each entry used to run its own directory checks, open, stat, chmod, append and close, and a
// burst of them could finish out of order. A burst now shares one open and keeps call order.
test("a burst of entries is appended in call order through one open", async (t) => {
  pinClock(t)
  const open = t.mock.method(fs, "open")

  for (let index = 0; index < 50; index += 1) {
    log.info(`burst entry ${index}`)
  }

  await flushLogs()

  const lines = (await fs.readFile(getLogPath(), "utf8")).trimEnd().split("\n")
  assert.deepEqual(
    lines.map((line) => line.replace(/^\S+ info /, "")),
    Array.from({ length: 50 }, (_, index) => `burst entry ${index}`),
  )
  assert.equal(open.mock.calls.filter((call) => call.arguments[0] === getLogPath()).length, 1)
})

// Why: the timestamp and the dated file used to be read after the write's own awaits, so a slow
// disk could stamp an entry late or file it under the next day. Both now come from the call. The
// clock starts just before local midnight, so the minute that passes before the write crosses it.
test("an entry is stamped when it is logged, not when it is written", async (t) => {
  const loggedAt = new Date(2026, 6, 24, 23, 59, 30)
  t.mock.timers.enable({ apis: ["Date"], now: loggedAt })

  log.info("stamped at call time")
  t.mock.timers.setTime(loggedAt.getTime() + 60_000)
  await flushLogs()

  assert.equal(
    await fs.readFile(getLogPath(loggedAt), "utf8"),
    `${loggedAt.toISOString()} info stamped at call time\n`,
  )
})

// An entry logged just before local midnight stays in that day's file, while getLogPath() names the
// next day's once the date changes. readLogs() reads every dated file, so it returns the entries from
// both sides of midnight, in the order they were logged.
test("readLogs returns the entries from both sides of local midnight in order", async (t) => {
  const beforeMidnight = new Date(2026, 6, 24, 23, 59, 59)
  const afterMidnight = new Date(2026, 6, 25, 0, 0, 1)
  t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight })

  log.info("logged before midnight")
  t.mock.timers.setTime(afterMidnight.getTime())
  log.info("logged after midnight")
  await flushLogs()

  assert.match(await fs.readFile(getLogPath(beforeMidnight), "utf8"), /^\S+ info logged before midnight\n$/)
  assert.match(await fs.readFile(getLogPath(afterMidnight), "utf8"), /^\S+ info logged after midnight\n$/)
  assert.deepEqual(
    (await readLogs()).trimEnd().split("\n").map((line) => line.replace(/^\S+ info /, "")),
    ["logged before midnight", "logged after midnight"],
  )
})

// The folder lists its files in whatever order the filesystem keeps. readLogs() sorts the dated names,
// so the oldest day comes first, and skips every file that is not a dated log.
test("readLogs joins the dated log files oldest first and skips other files", async (t) => {
  const days = [new Date(2026, 6, 23, 12), new Date(2026, 6, 24, 12), new Date(2026, 6, 25, 12)]
  await fs.mkdir(paths.logsDir, { recursive: true })
  for (const day of days) {
    await fs.writeFile(getLogPath(day), `entry from ${formatLogDate(day)}\n`)
  }

  const otherFile = path.join(paths.logsDir, "copilot-relay.old.log")
  await fs.writeFile(otherFile, "not a dated log\n")

  // The listing starts with the other file, then the dated files newest first.
  const newestFirst = [otherFile, ...days.map((day) => getLogPath(day)).reverse()].map((file) => path.basename(file))
  t.mock.method(fs, "readdir", async () => newestFirst)

  assert.equal(await readLogs(), "entry from 2026-07-23\nentry from 2026-07-24\nentry from 2026-07-25\n")
})

// Why: the log file stays open between batches written within a second. A file that was renamed,
// replaced, linked elsewhere or loosened must not keep receiving entries through the reused handle.
test("an entry logged after the active file is renamed goes to a new file", async (t) => {
  pinClock(t)

  log.info("before rename")
  await readActiveLog()
  await fs.rename(getLogPath(), `${getLogPath()}.old`)

  log.info("after rename")
  await flushLogs()

  assert.match(await fs.readFile(`${getLogPath()}.old`, "utf8"), /^\S+ info before rename\n$/)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /^\S+ info after rename\n$/)
})

// Why: a rotation tool may rename the active file and create an empty one at its path. lstat shows
// the new file as a regular private file with one link, like the open one; only the file identity
// tells them apart.
test("an entry logged after the active file is replaced goes to the new file", async (t) => {
  pinClock(t)

  log.info("before replace")
  await readActiveLog()
  await fs.rename(getLogPath(), `${getLogPath()}.old`)
  await fs.writeFile(getLogPath(), "", { mode: 0o600 })

  log.info("after replace")
  await flushLogs()

  assert.match(await fs.readFile(`${getLogPath()}.old`, "utf8"), /^\S+ info before replace\n$/)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /^\S+ info after replace\n$/)
})

// Runs the writer's platform checks as on Windows until the test ends. Node 22 has no
// t.mock.property, so the property is replaced and put back by hand.
const runAsWindows = (t: TestContext): void => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  t.after(() => {
    Object.defineProperty(process, "platform", platform)
  })
}

// Why: NTFS can give a file created at once in the same directory the file index of one just renamed
// away, and a Windows path stat can report dev 0, so the identity alone looks unchanged there. On
// Windows each batch therefore opens the file again. This runs the writer as on Windows, with the
// replaced path reporting the old identity, as it can there.
test("on Windows an entry after the active file is replaced goes to the new file even when the path reports the old identity", async (t) => {
  pinClock(t)

  log.info("before identical replace")
  await readActiveLog()
  const original = await fs.lstat(getLogPath())
  await fs.rename(getLogPath(), `${getLogPath()}.old`)
  await fs.writeFile(getLogPath(), "", { mode: 0o600 })

  // A path stat made to decide whether to reuse the handle reports the old identity, as it can on
  // Windows. The checks that open the file compare the path with the new handle and see the real file.
  const lstat = fs.lstat
  t.mock.method(fs, "lstat", async (target: Parameters<typeof fs.lstat>[0]) => {
    const forReuse = new Error().stack?.includes("isStillActive") === true
    const stat = await lstat(target)
    if (String(target) === getLogPath() && forReuse) {
      stat.dev = original.dev
      stat.ino = original.ino
    }

    return stat
  })
  runAsWindows(t)

  log.info("after identical replace")
  await flushLogs()

  assert.match(await fs.readFile(`${getLogPath()}.old`, "utf8"), /^\S+ info before identical replace\n$/)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /^\S+ info after identical replace\n$/)
})

// Why: on Windows a reused handle could keep writing to a renamed file whose path looks unchanged,
// so every batch opens the file again; batching still keeps that to one open per drain.
test("on Windows each batch opens the log file again", async (t) => {
  pinClock(t)
  runAsWindows(t)
  const open = t.mock.method(fs, "open")

  log.info("first batch")
  await readActiveLog()
  log.info("second batch")
  await flushLogs()

  assert.equal(open.mock.calls.filter((call) => call.arguments[0] === getLogPath()).length, 2)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /first batch\n.*second batch\n$/)
})

// Why: a copy back to the path has the renamed file's size and mode, and a regular single link.
// Only the file identity tells it apart.
test("an entry after the active file is copied back goes to the copy", async (t) => {
  pinClock(t)

  log.info("before copy back")
  await readActiveLog()
  await fs.rename(getLogPath(), `${getLogPath()}.old`)
  await fs.copyFile(`${getLogPath()}.old`, getLogPath())
  await fs.chmod(getLogPath(), 0o600)

  log.info("after copy back")
  await flushLogs()

  assert.match(await fs.readFile(`${getLogPath()}.old`, "utf8"), /^\S+ info before copy back\n$/)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /info before copy back\n\S+ info after copy back\n$/)
})

// Why: another process appending to the same file, even while the reuse check runs, changes only its
// size. The identity of the file is what the writer compares, so it keeps one open handle.
test("another writer appending between batches does not reopen the file", {
  skip: process.platform === "win32",
}, async (t) => {
  pinClock(t)
  const open = t.mock.method(fs, "open")

  log.info("first own batch")
  await readActiveLog()

  // The other writer appends right as the reuse check reads the path, as well as between batches.
  const lstat = fs.lstat
  let index = 0
  t.mock.method(fs, "lstat", async (target: Parameters<typeof fs.lstat>[0]) => {
    const stat = await lstat(target)
    if (String(target) === getLogPath()) {
      index += 1
      await fs.appendFile(getLogPath(), `2026-12-07T00:00:0${index}.000Z info other writer ${index}\n`)
    }

    return stat
  })

  for (const batch of [1, 2, 3]) {
    log.info(`own batch ${batch}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  await flushLogs()

  assert.ok(index >= 3, "the reuse check must have run for each batch")
  assert.equal(open.mock.calls.filter((call) => call.arguments[0] === getLogPath()).length, 1)
  const content = await fs.readFile(getLogPath(), "utf8")
  for (const batch of [1, 2, 3]) {
    assert.match(content, new RegExp(`other writer ${batch}\\n`))
    assert.match(content, new RegExp(`own batch ${batch}\\n`))
  }
})

// Why: reusing one open handle across batches is the point of the writer. A reuse check that never
// passed would reopen the file for every batch and still pass the tests above.
test("batches written within a second share one open of the unchanged file", {
  skip: process.platform === "win32",
}, async (t) => {
  pinClock(t)
  const open = t.mock.method(fs, "open")
  log.info("first batch")
  await readActiveLog()
  await new Promise((resolve) => setTimeout(resolve, 20))
  log.info("second batch")
  await new Promise((resolve) => setTimeout(resolve, 20))
  log.info("third batch")
  await flushLogs()

  assert.equal(open.mock.calls.filter((call) => call.arguments[0] === getLogPath()).length, 1)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /first batch\n.*second batch\n.*third batch\n$/)
})

test("an entry is not appended through a second hard link to the active file", async (t) => {
  pinClock(t)

  log.info("before link")
  await readActiveLog()
  const linked = path.join(paths.logsDir, "linked.log")
  await fs.link(getLogPath(), linked)

  log.info("after link")
  await flushLogs()

  assert.match(await fs.readFile(linked, "utf8"), /^\S+ info before link\n$/)
})

test("a loosened active log mode is restored before the next append", {
  skip: process.platform === "win32",
}, async (t) => {
  pinClock(t)

  log.info("before chmod")
  await readActiveLog()
  await fs.chmod(getLogPath(), 0o644)

  log.info("after chmod")
  await flushLogs()

  assert.equal((await fs.stat(getLogPath())).mode & 0o777, 0o600)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /before chmod\n.*after chmod\n$/)
})

// Why: lstat of the log path follows links in its parent path. A logs folder replaced by a link to
// the folder the open file was moved to leads back to the same file, so the directories are
// checked before the handle is reused.
test("an entry is not appended through a logs folder replaced by a link", async (t) => {
  pinClock(t)

  log.info("before move")
  await readActiveLog()
  const moved = path.join(paths.appDir, "logs-moved")
  await fs.mkdir(moved)
  await fs.rename(getLogPath(), path.join(moved, path.basename(getLogPath())))
  await fs.rmdir(paths.logsDir)
  await fs.symlink(moved, paths.logsDir, "junction")
  try {
    log.info("after move")
    await flushLogs()

    assert.match(await fs.readFile(path.join(moved, path.basename(getLogPath())), "utf8"), /^\S+ info before move\n$/)
  } finally {
    await fs.unlink(paths.logsDir)
    await fs.rm(moved, { recursive: true, force: true })
  }
})

test("a loosened logs folder mode is restored before the next append", {
  skip: process.platform === "win32",
}, async (t) => {
  pinClock(t)

  log.info("before folder chmod")
  await readActiveLog()
  await fs.chmod(paths.logsDir, 0o755)

  log.info("after folder chmod")
  await flushLogs()

  assert.equal((await fs.stat(paths.logsDir)).mode & 0o777, 0o700)
  assert.match(await fs.readFile(getLogPath(), "utf8"), /before folder chmod\n.*after folder chmod\n$/)
})

// Why: Windows cannot rename or move a folder while a file in it is open, and the kept-open handle
// locked the logs folder for as long as the relay ran.
test("the log file is closed after a second without entries", async (t) => {
  pinClock(t)
  const open = t.mock.method(fs, "open")
  log.info("before idle")
  await readActiveLog()
  await new Promise((resolve) => setTimeout(resolve, 1500))

  const calls = open.mock.calls.filter((call) => call.arguments[0] === getLogPath())
  assert.equal(calls.length, 1)
  const handle = await calls[0].result
  assert.ok(handle)
  assert.equal(handle.fd, -1)
})

// Why: tests replace the global setTimeout to capture or run the timers of the code they drive. The
// idle close used it, so an entry drained during such a test added a timer the test then counted or
// ran: auth-recovery.test.ts captured two timers where it expects the token refresh alone.
test("the idle close timer does not use the global setTimeout", async (t) => {
  const original = globalThis.setTimeout
  const delays: Array<number | undefined> = []
  const recording = ((callback: (...args: Array<unknown>) => void, delay?: number, ...args: Array<unknown>) => {
    delays.push(delay)
    return original(callback, delay, ...args)
  }) as typeof setTimeout
  t.mock.method(globalThis, "setTimeout", recording)

  log.info("idle timer source")
  await flushLogs()
  t.mock.restoreAll()

  assert.deepEqual(delays, [])
})

test.after(async () => {
  await flushLogs()
  await fs.rm(tempHome, { force: true, recursive: true })
})

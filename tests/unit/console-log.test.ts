// What the relay prints on the console, in a terminal and in a pipe, with and without color.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { isDiscarded } from "../../src/lib/console-log"

const root = fileURLToPath(new URL("../../", import.meta.url))
const sink = new URL("../../src/lib/console-log.ts", import.meta.url).href

// The sink reads its environment when it loads, so each case runs in a process of its own.
const printed = (env: Record<string, string>, columns: number, script: string) => {
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !["CI", "NO_COLOR", "FORCE_COLOR", "TERM", "DEBUG", "TEST", "NODE_ENV", "NODE_TEST_CONTEXT", "CONSOLA_LEVEL"].includes(name)))
  // On Windows the console colors even a pipe, unless it is told not to.
  const uncolored = process.platform === "win32" && env.FORCE_COLOR === undefined ? { NO_COLOR: "1" } : {}
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    Object.defineProperty(process.stdout, "columns", { value: ${columns} })
    Date.prototype.toLocaleTimeString = () => "7:03:12 PM"
    const { consoleTarget, defaultConsoleLevel, printToConsole } = await import(${JSON.stringify(sink)})
    ${script}
  `], { cwd: root, encoding: "utf8", env: { ...inherited, ...uncolored, TERM: "xterm-256color", WT_SESSION: "1", ...env } })
  assert.equal(result.status, 0, result.stderr)
  return { stdout: result.stdout, stderr: result.stderr }
}

const three = 'printToConsole("info", "Run `copilot-relay auth`"); printToConsole("debug", "detail"); printToConsole("error", "failed")'

test("a pipe gets an icon per entry on stdout, and errors on stderr", () => {
  assert.deepEqual(printed({}, 0, three), {
    stdout: "ℹ Run copilot-relay auth\n⚙ detail\n",
    stderr: "\n ERROR  failed\n\n",
  })
})

test("CI gets a plain prefix and unchanged text, even when color is forced", () => {
  assert.deepEqual(printed({ CI: "true", FORCE_COLOR: "1" }, 120, three), {
    stdout: "[info] Run `copilot-relay auth`\n[debug] detail\n",
    stderr: "[error] failed\n",
  })
})

test("color marks the entry's kind and its code spans", () => {
  assert.deepEqual(printed({ FORCE_COLOR: "1" }, 0, three), {
    stdout: "\x1b[36mℹ\x1b[39m Run \x1b[36mcopilot-relay auth\x1b[39m\n\x1b[90m⚙\x1b[39m detail\n",
    stderr: "\n\x1b[41m\x1b[30m ERROR \x1b[39m\x1b[49m failed\n\n",
  })
})

test("a terminal shows the time at its right edge, or in front when it does not fit", () => {
  const { stdout } = printed({}, 80, 'printToConsole("info", "ok"); printToConsole("info", "診断"); printToConsole("info", "x".repeat(70))')
  assert.deepEqual(stdout.split("\n"), [
    `ℹ ok${" ".repeat(63)}7:03:12 PM`,
    `ℹ 診断${" ".repeat(61)}7:03:12 PM`,
    `[7:03:12 PM] ℹ ${"x".repeat(70)}`,
    "",
  ])
  assert.equal(printed({}, 79, 'printToConsole("info", "ok")').stdout, "[7:03:12 PM] ℹ ok\n")
})

test("a command whose stdout is data keeps every entry out of it", () => {
  assert.deepEqual(printed({}, 0, 'consoleTarget.stderrOnly = true; printToConsole("info", "note")'), { stdout: "", stderr: "ℹ note\n" })
})

test("an entry repeated at once is printed six times, then counted", () => {
  const { stdout } = printed({}, 0, 'for (let i = 0; i < 9; i++) printToConsole("info", "same"); printToConsole("info", "other"); printToConsole("info", "other")')
  assert.equal(stdout, `${"ℹ same\n".repeat(6)}ℹ same (repeated 3 times)\nℹ other\nℹ other\n`)
  // Without another entry the count is printed once the repeats stop.
  assert.equal(printed({}, 0, 'for (let i = 0; i < 8; i++) printToConsole("info", "same")').stdout, `${"ℹ same\n".repeat(6)}ℹ same (repeated 2 times)\n`)
})

test("the environment sets the level until the config does", () => {
  for (const [env, level] of [[{}, "3"], [{ DEBUG: "1" }, "4"], [{ NODE_ENV: "test" }, "0"], [{ CONSOLA_LEVEL: "0", DEBUG: "1" }, "0"]] as const) {
    assert.equal(printed(env, 0, "process.stdout.write(String(defaultConsoleLevel()))").stdout, level)
  }
})

for (const [arg, message] of [["nope", "Unknown command nope"], ["--version", "No version specified"]] as const) {
  test(`an argument that makes no command prints help and exits 1: ${arg}`, () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts", arg], { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", CI: "" } })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /^COMMANDS$/m)
    assert.equal(result.stderr, `\n ERROR  ${message}\n\n`)
  })
}

test("only the null device discards what is written to it", { skip: process.platform === "win32" }, () => {
  const nullDevice = fs.openSync(os.devNull, "w")
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-console-"))
  const file = fs.openSync(path.join(directory, "out"), "w")
  try {
    assert.equal(isDiscarded(nullDevice), true)
    assert.equal(isDiscarded(file), false)
  } finally {
    fs.closeSync(nullDevice)
    fs.closeSync(file)
    fs.rmSync(directory, { recursive: true })
  }
})

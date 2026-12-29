// Loaded before tsx and source modules in every test process. A private tmpdir
// also contains existing per-suite mkdtemp homes, including ones not removed by
// their suite. Never infer cleanup ownership from a mutable environment value.
import { Console } from "node:console"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isMainThread } from "node:worker_threads"

import { testHomeEnv } from "../tests/fixtures/test-home.mjs"

// tsx's unawaited disk-cache writes can race exit cleanup in loader workers.
process.env.TSX_DISABLE_CACHE = "1"

if (isMainThread) {
  // The relay refuses folders that others can write to. Under a group-sharing umask, such as 002, the
  // folders a test makes would be refused, so every test starts from the usual 022.
  process.umask(0o022)

  const owned = mkdtempSync(join(tmpdir(), "copilot-relay-test-"))
  const home = join(owned, "home")
  const temporary = join(owned, "tmp")
  mkdirSync(home)
  mkdirSync(temporary)

  // os.homedir() reads USERPROFILE on Windows and HOME elsewhere, and os.tmpdir()
  // reads TMPDIR, TMP or TEMP depending on the platform, so every variant is set.
  Object.assign(process.env, testHomeEnv(home))
  process.env.TMPDIR = temporary
  process.env.TMP = temporary
  process.env.TEMP = temporary

  // Silences the logger of this process without silencing the commands it starts: the level reads as
  // "0" here, but it is not among the variables a child process copies.
  delete process.env.CONSOLA_LEVEL
  process.env = new Proxy(process.env, {
    get: (env, name) => env[name] ?? (name === "CONSOLA_LEVEL" ? "0" : undefined),
    // process.env refuses the property definition that a proxy makes of a plain assignment.
    set: (env, name, value) => {
      env[name] = value
      return true
    },
  })

  // rmSync, not rm: Node abandons queued async work once "exit" listeners return.
  process.once("exit", () => {
    rmSync(owned, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  // A test file's stdout carries the result frames its runner reads back. Plain text there can make
  // Node's runner join two reads out of order and lose the file's results. So in a test file the
  // runner started, the console, which the relay logger prints with, writes to stderr, which the
  // runner reports as diagnostics. A process a test starts itself keeps its stdout: that test reads it as data.
  const isRunnerTestFile =
    process.env.NODE_TEST_CONTEXT === "child-v8" && /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? "")

  if (isRunnerTestFile) {
    globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })
  }
}

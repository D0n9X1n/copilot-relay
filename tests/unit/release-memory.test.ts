import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import test from "node:test"

// Why: the relay works in short bursts and then waits, often for minutes. The memory of a burst must
// not stay with it for the half minute V8 waits by default. stderr is checked because V8 reports a
// setting it no longer knows only there.
test("memory from a burst is given back within seconds", { timeout: 30_000 }, () => {
  // Run as plain JavaScript: loading TypeScript allocates enough to start V8's first wait too early.
  const settings = fs.readFileSync(new URL("../../src/lib/release-memory.ts", import.meta.url), "utf8")
  const script = `
    ${settings}
    let held = Array.from({ length: 400_000 }, (_, index) => ({ index, text: "item " + index }))
    const burst = process.memoryUsage().heapTotal
    held = undefined
    setTimeout(() => {
      console.log(JSON.stringify({ burst, rest: process.memoryUsage().heapTotal }))
    }, 8_000)
  `
  const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: "" },
  })

  assert.equal(stderr, "")
  const { burst, rest } = JSON.parse(stdout) as { burst: number; rest: number }
  assert.ok(rest < burst / 2, `${rest} of ${burst} bytes kept`)
})

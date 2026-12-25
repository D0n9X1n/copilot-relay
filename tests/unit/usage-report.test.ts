import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { UsageTotal } from "../../src/lib/usage-totals"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// paths.ts resolves the home directory when it loads, so it is redirected first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-usage-report-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

const { buildUsageRows, renderUsageReport, resolveUsageOptions } = await import("../../src/lib/usage-report")
const { paths } = await import("../../src/lib/paths")
const { displayWidth } = await import("../../src/lib/terminal")

test.beforeEach(() => fs.mkdir(paths.appDir, { recursive: true }))
test.afterEach(() => fs.rm(paths.appDir, { recursive: true, force: true }))
test.after(() => fs.rm(home, { recursive: true, force: true }))

const now = new Date(2026, 9, 31, 12, 0)

const total = (fields: Partial<UsageTotal>): UsageTotal => ({
  day: "2026-10-31",
  model: "claude-opus-5.5",
  route: "/v1/messages",
  requests: 1,
  uncachedInputTokens: 100,
  cacheReadTokens: 900,
  cacheWriteTokens: 0,
  outputTokens: 10,
  estimatedCostUsd: 1.5,
  unpricedRequests: 0,
  ...fields,
})

const writeTotals = (...totals: Array<UsageTotal>): Promise<void> =>
  fs.writeFile(paths.usagePath, JSON.stringify({ version: 1, totals }))

const report = async (args: Record<string, unknown>) => {
  const options = resolveUsageOptions(args, now)
  assert.ok(options)
  const rows = await buildUsageRows(options)

  return { rows, lines: renderUsageReport(rows, options, false, true) }
}

test("by model joins a model's days and routes, dearest first, and models without a price last", async () => {
  await writeTotals(
    total({ model: "unpriced", estimatedCostUsd: null, unpricedRequests: 1 }),
    total({ model: "gpt-6.2-astra", route: "/responses", estimatedCostUsd: 0.2 }),
    total({ day: "2026-10-30" }),
    total({ route: "/chat/completions", cacheWriteTokens: 2_000_000 }),
    total({ model: "free", estimatedCostUsd: 0 }),
  )

  const { rows, lines } = await report({ by: "model" })

  assert.deepEqual(rows[0], {
    model: "claude-opus-5.5",
    requests: 2,
    uncachedInputTokens: 200,
    cacheReadTokens: 1800,
    cacheWriteTokens: 2_000_000,
    outputTokens: 20,
    estimatedCostUsd: 3,
    unpricedRequests: 0,
  })
  assert.deepEqual(lines, [
    "Usage by model · estimated cost · last 30 days",
    "",
    "  MODEL            REQUESTS  INPUT  CACHED  WRITES  OUTPUT   COST",
    "  claude-opus-5.5         2    200    1.8K      2M      20  $3.00",
    "  gpt-6.2-astra           1    100     900       0      10  $0.20",
    "  free                    1    100     900       0      10     $0",
    "  unpriced                1    100     900       0      10      –",
    "",
    "Total: 5 requests, $3.20 estimated.",
    "INPUT leaves out input read from the cache (CACHED) or written to it (WRITES).",
    "Costs leave out 1 request whose model had no known price.",
  ])
})

test("by day joins a day's models, oldest first", async () => {
  await writeTotals(
    total({ day: "2026-10-31" }),
    total({ day: "2026-10-30", model: "gpt-6.2-astra", route: "/responses" }),
    total({ day: "2026-10-31", model: "gpt-6.2-astra", route: "/responses" }),
  )

  const { rows, lines } = await report({ by: "day" })

  assert.deepEqual(rows.map((row) => ["day" in row && row.day, row.requests, row.estimatedCostUsd]), [["2026-10-30", 1, 1.5], ["2026-10-31", 2, 3]])
  assert.equal(lines[0], "Usage by day · estimated cost · last 30 days")
})

test("the window counts whole local days, 30 of them unless --since is given", async () => {
  await writeTotals(total({ day: "2026-10-01" }), total({ day: "2026-10-02" }), total({ day: "2026-10-30" }), total({ day: "2026-10-31" }))
  const days = async (since?: string) => (await report({ by: "day", since })).rows.map((row) => "day" in row && row.day)

  assert.deepEqual(await days(), ["2026-10-02", "2026-10-30", "2026-10-31"])
  assert.deepEqual(await days("20h"), ["2026-10-30", "2026-10-31"])
  assert.deepEqual(await days("2026-10-31"), ["2026-10-31"])
  assert.deepEqual(await days("0900-01-01"), ["2026-10-01", "2026-10-02", "2026-10-30", "2026-10-31"])
  assert.match((await report({ by: "day", since: "20h" })).lines[0], /since 2026-10-30$/)
})

test("small costs never print as free, and large ones are grouped", async () => {
  await writeTotals(total({ model: "small", estimatedCostUsd: 0.004 }), total({ model: "large", estimatedCostUsd: 12_345.678 }))

  const { lines } = await report({ by: "model" })
  assert.match(lines[3], /^ {2}large .* \$12,345\.68$/)
  assert.match(lines[4], /^ {2}small .* <\$0\.01$/)
})

test("the widest usual row fits 80 columns", async () => {
  await writeTotals(total({
    model: "a-model-id-of-twenty-five",
    requests: 123_456,
    uncachedInputTokens: 123_400_000,
    cacheReadTokens: 999_900_000,
    cacheWriteTokens: 123_400_000,
    outputTokens: 123_400_000,
    estimatedCostUsd: 1234.56,
  }))

  const { lines } = await report({ by: "model" })
  assert.ok(lines.every((line) => displayWidth(line) <= 80), lines.join("\n"))
})

test("an empty report says in one line why, before the first totals and outside the window", async () => {
  const why = "An updated relay records it once restarted."
  assert.deepEqual((await report({ by: "model" })).lines, [`No usage in the last 30 days. ${why}`])

  await writeTotals(total({ day: "2026-01-01" }))
  assert.deepEqual((await report({ by: "day" })).lines, [`No usage in the last 30 days. ${why}`])
  assert.deepEqual((await report({ by: "day", since: "2d" })).lines, [`No usage since 2026-10-29. ${why}`])
})

test("the flags are checked before anything is read", () => {
  assert.equal(resolveUsageOptions({}, now), undefined)
  assert.throws(() => resolveUsageOptions({ by: "route" }, now), /^Error: --by needs model or day\./)
  assert.throws(() => resolveUsageOptions({ by: ["model", "day"] }, now), /Give --by once\./)
  assert.throws(() => resolveUsageOptions({ since: "2d" }, now), /--since needs --by\./)
  assert.throws(() => resolveUsageOptions({ by: "day", since: "soon" }, now), /--since needs a duration/)
})

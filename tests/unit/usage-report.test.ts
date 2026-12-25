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
const { getLogPath, paths } = await import("../../src/lib/paths")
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

const report = async (args: Record<string, unknown>, dailyBudgetUsd?: number) => {
  const options = resolveUsageOptions(args, now)
  assert.ok(options)
  options.dailyBudgetUsd = dailyBudgetUsd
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
    "Costs leave out 1 request with no known price.",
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
  assert.throws(() => resolveUsageOptions({ by: "route" }, now), /^Error: --by needs model, day or session\./)
  assert.throws(() => resolveUsageOptions({ by: ["model", "day"] }, now), /Give --by once\./)
  assert.throws(() => resolveUsageOptions({ since: "2d" }, now), /--since needs --by\./)
  assert.throws(() => resolveUsageOptions({ by: "day", since: "soon" }, now), /--since needs a duration/)
})

test("by day marks each day above the daily budget, and says so without color", async () => {
  await writeTotals(total({ day: "2026-10-30", estimatedCostUsd: 12.5 }), total({ day: "2026-10-31", estimatedCostUsd: 10 }))

  const { rows, lines } = await report({ by: "day" }, 10)
  assert.deepEqual(rows.map((row) => "overBudget" in row && row.overBudget), [true, false])
  assert.match(lines[3], /^ {2}2026-10-30 .* ! \$12\.50$/)
  assert.match(lines[4], /^ {2}2026-10-31 .* {2}\$10\.00$/)
  assert.ok(lines.includes("! marks a day above dailyBudgetUsd ($10)."), lines.join("\n"))

  const unset = await report({ by: "day" })
  assert.deepEqual(unset.rows.map((row) => "overBudget" in row && row.overBudget), [null, null])
  assert.doesNotMatch(unset.lines.join("\n"), /!/)
})

// One completion entry as the relay writes it, in the file for its local day.
const logCall = async (time: Date, fields: string): Promise<void> => {
  await fs.mkdir(paths.logsDir, { recursive: true })
  await fs.appendFile(getLogPath(time), `${time.toISOString()} info request_id=r upstream_request_id=u completion path=/v1/messages http_status=200 body=complete ${fields}\n`)
}

const usageFields = "input_tokens=100 output_tokens=10 cache_read_input_tokens=1000 cache_creation_input_tokens=50"

test("by session reads the kept logs: dearest first, with models, first and last time, and unknown for a call without one", async () => {
  await logCall(new Date(2026, 9, 30, 9, 5), `model=claude-opus-5.5 ${usageFields} session=aaaaaaaa estimated_cost_usd=0.500000000`)
  await logCall(new Date(2026, 9, 31, 10, 0), `model=gpt-6.2-astra ${usageFields} session=aaaaaaaa estimated_cost_usd=0.250000000`)
  await logCall(new Date(2026, 9, 31, 11, 0), `model=claude-opus-5.5 ${usageFields} session=bbbbbbbb estimated_cost_usd=2.000000000`)
  await logCall(new Date(2026, 9, 31, 11, 30), `model=claude-opus-5.5 ${usageFields}`)

  const { rows, lines } = await report({ by: "session" })

  assert.deepEqual(rows[1], {
    session: "aaaaaaaa",
    models: ["claude-opus-5.5", "gpt-6.2-astra"],
    firstRequest: new Date(2026, 9, 30, 9, 5).toISOString(),
    lastRequest: new Date(2026, 9, 31, 10, 0).toISOString(),
    requests: 2,
    uncachedInputTokens: 200,
    cacheReadTokens: 2000,
    cacheWriteTokens: 100,
    outputTokens: 20,
    estimatedCostUsd: 0.75,
    unpricedRequests: 0,
  })
  assert.deepEqual(lines, [
    "Usage by session · estimated cost · retained logs",
    "",
    "  SESSION   REQUESTS  TOKENS   COST  FIRST        LAST",
    "  bbbbbbbb         1    1.2K  $2.00  10-31 11:00  10-31 11:00",
    "    claude-opus-5.5",
    "  aaaaaaaa         2    2.3K  $0.75  10-30 09:05  10-31 10:00",
    "    claude-opus-5.5, gpt-6.2-astra",
    "  unknown          1    1.2K      –  10-31 11:30  10-31 11:30",
    "    claude-opus-5.5",
    "",
    "Total: 4 requests, $2.75 estimated.",
    "Costs leave out 1 request with no known price.",
  ])

  const since = await report({ by: "session", since: "2026-10-31T10:30" })
  assert.deepEqual(since.rows.map((row) => "session" in row && row.session), ["bbbbbbbb", "unknown"])
  assert.match(since.lines[0], /since 2026-10-31 10:30$/)
})

test("by session shows the ten dearest, counts the rest, and fits 80 columns however many models a session used", async () => {
  const models = Array.from({ length: 6 }, (_, index) => `model-with-a-long-name-${index}`)
  for (let index = 0; index < 12; index += 1) {
    for (const model of index === 11 ? models : ["claude-opus-5.5"]) {
      await logCall(new Date(2026, 9, 31, 9, index), `model=${model} ${usageFields} session=${String(index).padStart(8, "0")} estimated_cost_usd=${index + 1}.000000000`)
    }
  }

  const { rows, lines } = await report({ by: "session" })
  assert.equal(rows.length, 12)
  assert.equal(lines.filter((line) => /^ {2}\d{8} /.test(line)).length, 10)
  assert.ok(lines.includes("2 more sessions are in the total; --json lists every one."), lines.join("\n"))
  assert.ok(lines.every((line) => displayWidth(line) <= 80), lines.join("\n"))
})

test("an empty session report says where sessions come from", async () => {
  assert.deepEqual((await report({ by: "session" })).lines, ["No usage in the retained logs. The relay logs it at logLevel info or debug."])
})

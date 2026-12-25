import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { CompletionRecord } from "../../src/lib/cache-report"
import { readLogs } from "../fixtures/logs"
import { testHomeEnv } from "../fixtures/test-home.mjs"

// paths.ts resolves the home directory when it loads, so it is redirected first.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-usage-totals-"))
Object.assign(process.env, testHomeEnv(home))
process.env.CONSOLA_LEVEL = "0"

const { countCall, estimateCostUsd, flushUsageTotals, readUsageTotals, recordUsage, setDailyBudget, startUsageTotals, stopUsageTotals } =
  await import("../../src/lib/usage-totals")
const { flushLogs } = await import("../../src/lib/log")
const { paths } = await import("../../src/lib/paths")

assert.ok(paths.usagePath.startsWith(home), paths.usagePath)

// Long enough that no test sees a write it did not ask for.
const never = 60 * 60 * 1000

test.beforeEach(async () => {
  await fs.mkdir(paths.appDir, { recursive: true })
})

test.afterEach(async () => {
  await stopUsageTotals()
  setDailyBudget(undefined)
  await flushLogs()
  await fs.rm(paths.appDir, { recursive: true, force: true })
})

test.after(() => fs.rm(home, { recursive: true, force: true }))

const call = (fields: Partial<CompletionRecord> = {}): CompletionRecord => ({
  timestamp: new Date(2026, 9, 3, 12, 0),
  model: "claude-opus-5.5",
  route: "/v1/messages",
  inputTokens: 100,
  cacheReadTokens: 1000,
  cacheWriteTokens: 50,
  outputTokens: 10,
  costUsd: 0.25,
  ...fields,
})

const missing = (file: string): Promise<boolean> => fs.stat(file).then(() => false, () => true)

test("input is counted once: Messages reports it without cached input, the other routes with it", () => {
  const messages = countCall(call())
  const responses = countCall(call({ route: "/responses", inputTokens: 1150 }))

  assert.deepEqual(messages, {
    requests: 1,
    uncachedInputTokens: 100,
    cacheReadTokens: 1000,
    cacheWriteTokens: 50,
    outputTokens: 10,
    estimatedCostUsd: 0.25,
    unpricedRequests: 0,
  })
  assert.deepEqual(responses, messages)
})

test("each kind of token is charged at its own price, in USD per million", () => {
  const price = { input: 4, output: 20, cache: 0.4, cacheWrite: 5 }

  // 100 * 4 + 1000 * 0.4 + 50 * 5 + 10 * 20, over a million.
  assert.equal(estimateCostUsd(call(), price), 0.00125)
})

test("cached input is charged at the input price when the catalog gives no cache price", () => {
  // (100 + 1000 + 50) * 4 + 10 * 20, over a million.
  assert.equal(estimateCostUsd(call(), { input: 4, output: 20 }), 0.0048)
})

test("a free model costs zero and a model without a price has no cost", () => {
  assert.equal(estimateCostUsd(call(), { input: 0, output: 0 }), 0)
  assert.equal(estimateCostUsd(call(), undefined), undefined)
  assert.deepEqual(
    [countCall(call({ costUsd: undefined })).estimatedCostUsd, countCall(call({ costUsd: undefined })).unpricedRequests],
    [null, 1],
  )
})

test("calls add up per local day, model and route, and only a flush writes them", async () => {
  startUsageTotals(never)
  recordUsage(call())
  recordUsage(call())
  recordUsage(call({ route: "/chat/completions", inputTokens: 1150 }))
  recordUsage(call({ timestamp: new Date(2026, 9, 4, 0, 0), costUsd: undefined }))
  assert.ok(await missing(paths.usagePath), "recording a call must not write")

  await flushUsageTotals()

  assert.deepEqual(
    (await readUsageTotals()).map((total) => [total.day, total.model, total.route, total.requests, total.cacheReadTokens, total.estimatedCostUsd]),
    [
      ["2026-10-03", "claude-opus-5.5", "/v1/messages", 2, 2000, 0.5],
      ["2026-10-03", "claude-opus-5.5", "/chat/completions", 1, 1000, 0.25],
      ["2026-10-04", "claude-opus-5.5", "/v1/messages", 1, 1000, null],
    ],
  )

  if (process.platform !== "win32") {
    assert.equal((await fs.stat(paths.usagePath)).mode & 0o777, 0o600)
  }
})

test("a second flush, a second read and a restart never count a call twice", async () => {
  startUsageTotals(never)
  recordUsage(call())
  await flushUsageTotals()
  await flushUsageTotals()
  await stopUsageTotals()

  startUsageTotals(never)
  recordUsage(call())
  await stopUsageTotals()

  await readUsageTotals()
  assert.deepEqual((await readUsageTotals()).map((total) => [total.requests, total.estimatedCostUsd]), [[2, 0.5]])
})

test("the last save is tried again when another relay wrote the file in between", async (t) => {
  startUsageTotals(never)
  recordUsage(call())
  const mkdir = t.mock.method(fs, "mkdir", async () => {
    mkdir.mock.restore()
    const other = { day: "2026-10-03", model: "claude-opus-5.5", route: "/v1/messages", ...countCall(call()) }
    await fs.writeFile(paths.usagePath, JSON.stringify({ version: 1, totals: [other] }))
  })

  await stopUsageTotals()
  assert.deepEqual((await readUsageTotals()).map((total) => total.requests), [2])
})

test("the running relay writes on its own within the interval", async () => {
  startUsageTotals(10)
  recordUsage(call())

  const deadline = Date.now() + 10_000
  while (await missing(paths.usagePath) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.equal((await readUsageTotals())[0]?.requests, 1)
})

test("a process that is not the running relay records nothing", async () => {
  recordUsage(call())
  await flushUsageTotals()

  assert.ok(await missing(paths.usagePath))
  assert.deepEqual(await readUsageTotals(), [])
})

test("a damaged file is left as it is, reported once, and the counts wait until it is gone", async () => {
  const damaged = "{\"version\":1,\"totals\":[{\"day\":\"PRIVATE\"}]}"
  await fs.writeFile(paths.usagePath, damaged)
  startUsageTotals(never)
  recordUsage(call())
  await flushUsageTotals()
  recordUsage(call())
  await flushUsageTotals()
  await flushLogs()

  assert.equal(await fs.readFile(paths.usagePath, "utf8"), damaged)
  await assert.rejects(readUsageTotals(), /not a usage totals file/)
  const reported = (await readLogs()).split("\n").filter((line) => line.includes("usage totals"))
  assert.equal(reported.length, 1)
  assert.match(reported[0], / error /)
  assert.doesNotMatch(reported[0], /PRIVATE/)

  await fs.rm(paths.usagePath)
  await flushUsageTotals()
  assert.equal((await readUsageTotals())[0]?.requests, 2)
})

test("the file holds counts, models and routes and nothing else", async () => {
  startUsageTotals(never)
  recordUsage(call())
  await flushUsageTotals()

  const document = JSON.parse(await fs.readFile(paths.usagePath, "utf8")) as { totals: Array<Record<string, unknown>> }
  assert.deepEqual(document, {
    version: 1,
    totals: [{ day: "2026-10-03", model: "claude-opus-5.5", route: "/v1/messages", ...countCall(call()) }],
  })
})

const budgetEntries = async (): Promise<Array<string>> => {
  await flushLogs()
  return (await readLogs()).split("\n").filter((line) => line.includes("dailyBudgetUsd"))
}

test("the first call past the daily budget logs one error, and later calls and a restart log none", async () => {
  setDailyBudget(0.5)
  startUsageTotals(never)
  recordUsage(call())
  recordUsage(call())
  await flushUsageTotals()
  assert.deepEqual(await budgetEntries(), [], "spending exactly the budget does not pass it")

  recordUsage(call())
  await flushUsageTotals()
  const entries = await budgetEntries()
  assert.equal(entries.length, 1)
  assert.match(entries[0], / error Estimated cost for 2026-10-03 is \$0\.75, above dailyBudgetUsd \(\$0\.5\)\. Requests continue\.$/)

  recordUsage(call())
  await stopUsageTotals()
  startUsageTotals(never)
  recordUsage(call())
  await flushUsageTotals()
  assert.equal((await budgetEntries()).length, 1)

  recordUsage(call({ timestamp: new Date(2026, 9, 4, 12, 0), costUsd: 1 }))
  await flushUsageTotals()
  assert.equal((await budgetEntries()).length, 2, "each day has its own budget")
})

test("a budget set below what the day already cost is reported at the next call, once", async () => {
  startUsageTotals(never)
  recordUsage(call())
  await flushUsageTotals()

  setDailyBudget(0.1)
  for (let calls = 0; calls < 2; calls += 1) {
    recordUsage(call())
    await flushUsageTotals()
    setDailyBudget(0.1)
  }

  assert.equal((await budgetEntries()).length, 1)
})

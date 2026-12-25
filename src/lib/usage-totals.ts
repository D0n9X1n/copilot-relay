// Daily token and cost totals per model and upstream route, in ~/.copilot-relay/usage.json, so
// `copilot-relay usage` can look back further than logRetentionDays.
//
// Only the running relay writes the file. A finished call is added in memory; a timer adds what is
// waiting to the file every few seconds, and shutdown does so once more, so no request waits for a
// write and a crash loses at most the last few seconds. What is waiting is dropped only after it is
// written, so a restart, a failed write or a second relay on the same file neither repeats nor loses
// a call. The file holds counts, model IDs and routes: no prompt, request ID or session.
import type { ModelPrice } from "~/copilot/models"
import { FileConflictError, readFileSnapshot, writeFileSnapshot } from "./atomic-file"
import { isCompletionRoute, type CompletionRecord, type CompletionRoute } from "./cache-report"
import { log } from "./log"
import { formatLogDate, homeRelative, paths } from "./paths"

export interface UsageCounts {
  requests: number
  /** Input neither read from the prompt cache nor written to it, on every route. */
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  /** The sum over the calls whose price was known; null when no call's was. */
  estimatedCostUsd: number | null
  /** Calls left out of estimatedCostUsd, because their model had no known price. */
  unpricedRequests: number
}

export interface UsageTotal extends UsageCounts {
  /** Local calendar day the call ended on, as YYYY-MM-DD. */
  day: string
  model: string
  route: CompletionRoute
}

/** The file exists but is not one this version can read. The message quotes none of it. */
export class UsageTotalsError extends Error {}

// Costs are kept in whole billionths of a dollar. Sums of the same calls are then equal however the
// calls are grouped, and none ends in a floating-point tail.
const roundUsd = (value: number): number => Math.round(value * 1e9) / 1e9

/** One call's counts. Messages reports input without cached input; the other routes include it. */
export const countCall = (call: CompletionRecord): UsageCounts => {
  const cacheReadTokens = call.cacheReadTokens ?? 0
  const cacheWriteTokens = call.cacheWriteTokens ?? 0

  return {
    requests: 1,
    uncachedInputTokens: call.route === "/v1/messages" ?
      call.inputTokens
    : Math.max(0, call.inputTokens - cacheReadTokens - cacheWriteTokens),
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: call.outputTokens ?? 0,
    estimatedCostUsd: call.costUsd ?? null,
    unpricedRequests: call.costUsd === undefined ? 1 : 0,
  }
}

/** The call at the catalog's prices. A cache price the catalog leaves out counts as the input price. */
export const estimateCostUsd = (call: CompletionRecord, price: ModelPrice | undefined): number | undefined => {
  if (price === undefined) {
    return undefined
  }

  const counts = countCall(call)
  const millionths = counts.uncachedInputTokens * price.input
    + counts.cacheReadTokens * (price.cache ?? price.input)
    + counts.cacheWriteTokens * (price.cacheWrite ?? price.input)
    + counts.outputTokens * price.output

  return roundUsd(millionths / 1_000_000)
}

export const addCounts = (left: UsageCounts, right: UsageCounts): UsageCounts => ({
  requests: left.requests + right.requests,
  uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
  cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
  cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  estimatedCostUsd: left.estimatedCostUsd === null || right.estimatedCostUsd === null ?
    left.estimatedCostUsd ?? right.estimatedCostUsd
  : roundUsd(left.estimatedCostUsd + right.estimatedCostUsd),
  unpricedRequests: left.unpricedRequests + right.unpricedRequests,
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0

const isTotal = (value: unknown): value is UsageTotal =>
  isRecord(value)
  && typeof value.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.day)
  && typeof value.model === "string"
  && isCompletionRoute(value.route)
  && [
    value.requests,
    value.uncachedInputTokens,
    value.cacheReadTokens,
    value.cacheWriteTokens,
    value.outputTokens,
    value.unpricedRequests,
  ].every(isCount)
  && (value.estimatedCostUsd === null
    || typeof value.estimatedCostUsd === "number" && Number.isFinite(value.estimatedCostUsd) && value.estimatedCostUsd >= 0)

const parseTotals = (raw: string | null): Array<UsageTotal> => {
  if (raw === null) {
    return []
  }

  let document: unknown
  try {
    document = JSON.parse(raw)
  } catch {
    // Reported below with every other shape this version cannot read.
  }

  if (!isRecord(document) || document.version !== 1 || !Array.isArray(document.totals) || !document.totals.every(isTotal)) {
    throw new UsageTotalsError(`${homeRelative(paths.usagePath)} is not a usage totals file this version can read.`)
  }

  return document.totals
}

/** Every recorded total; none before the relay first records one. */
export const readUsageTotals = async (): Promise<Array<UsageTotal>> =>
  parseTotals((await readFileSnapshot(paths.usagePath)).raw)

const mergeTotals = (totals: Iterable<UsageTotal>): Map<string, UsageTotal> => {
  const merged = new Map<string, UsageTotal>()

  for (const total of totals) {
    const key = JSON.stringify([total.day, total.model, total.route])
    const known = merged.get(key)
    merged.set(key, known === undefined ? total : { ...known, ...addCounts(known, total) })
  }

  return merged
}

const flushIntervalMs = 5_000

let flushTimer: ReturnType<typeof setInterval> | undefined
let waiting = new Map<string, UsageTotal>()
let flushChain: Promise<void> = Promise.resolve()
let failureReported = false
let dailyBudgetUsd: number | undefined
let budgetChanged = false

/** Adds one finished call. It does nothing in a process that is not the running relay. */
export const recordUsage = (call: CompletionRecord): void => {
  if (flushTimer === undefined) {
    return
  }

  const total = { day: formatLogDate(call.timestamp), model: call.model, route: call.route, ...countCall(call) }
  waiting = mergeTotals([...waiting.values(), total])
}

/** The daily budget from config.yaml, at start and after a reload. */
export const setDailyBudget = (usd: number | undefined): void => {
  if (usd !== dailyBudgetUsd) {
    dailyBudgetUsd = usd
    // A budget set while the relay runs can already be passed; one read at start was judged before.
    budgetChanged = flushTimer !== undefined
  }
}

const costOn = (day: string, totals: Iterable<UsageTotal>): number =>
  [...totals].filter((total) => total.day === day).reduce((sum, total) => roundUsd(sum + (total.estimatedCostUsd ?? 0)), 0)

/** Today's estimate, as the relay last saved it. */
export const readCostToday = async (): Promise<number> => costOn(formatLogDate(new Date()), await readUsageTotals())

// Judged from the file before and after a write, so a restart does not repeat the warning.
const warnAboveBudget = (before: Array<UsageTotal>, after: Map<string, UsageTotal>, batch: Map<string, UsageTotal>): void => {
  const budget = dailyBudgetUsd
  if (budget === undefined) {
    return
  }

  for (const day of new Set([...batch.values()].map((total) => total.day))) {
    const cost = costOn(day, after.values())
    if (cost > budget && (budgetChanged || costOn(day, before) <= budget)) {
      log.error(`Estimated cost for ${day} is $${cost.toFixed(2)}, above dailyBudgetUsd ($${budget}). Requests continue.`)
    }
  }

  budgetChanged = false
}

const writeWaiting = async (): Promise<void> => {
  if (waiting.size === 0) {
    return
  }

  const batch = waiting
  waiting = new Map()

  try {
    // shortcut: the whole file is rewritten each time; split it by year if it ever outgrows a few MB.
    const snapshot = await readFileSnapshot(paths.usagePath)
    const recorded = parseTotals(snapshot.raw)
    const totals = mergeTotals([...recorded, ...batch.values()])
    await writeFileSnapshot(snapshot, `${JSON.stringify({ version: 1, totals: [...totals.values()] })}\n`, { ownerOnly: true })
    failureReported = false
    warnAboveBudget(recorded, totals, batch)
  } catch (error) {
    waiting = mergeTotals([...batch.values(), ...waiting.values()])

    // Another relay wrote between the read and the write. The next flush adds to its totals.
    if (error instanceof FileConflictError || failureReported) {
      return
    }

    failureReported = true
    log.error(`Could not save usage totals; counts stay in memory and are retried: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Writes what is waiting. Flushes run one at a time, in order, and never reject. */
export const flushUsageTotals = (): Promise<void> => {
  flushChain = flushChain.then(writeWaiting)
  return flushChain
}

/** Starts recording in this process, the relay. One timer for all calls, so none holds a request. */
export const startUsageTotals = (intervalMs = flushIntervalMs): void => {
  flushTimer = setInterval(() => void flushUsageTotals(), intervalMs)
  flushTimer.unref()
}

export const stopUsageTotals = async (): Promise<void> => {
  clearInterval(flushTimer)
  flushTimer = undefined
  // Relays of several sessions share the file. Nothing retries after this, so a write that lost to
  // another relay is tried again here.
  for (let attempt = 0; attempt < 5 && (attempt === 0 || waiting.size > 0); attempt++) {
    await flushUsageTotals()
  }
}

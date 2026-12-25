// Tokens and estimated cost for `copilot-relay usage --by model|day`, from the daily totals the
// running relay keeps in usage.json. This module only reads, and opens no connection.
import { CacheUsageError, parseSince, singleValue } from "./cache-report"
import { formatLogDate } from "./paths"
import { formatCount, formatTokens, heading, mark, renderTable, unicodeEnabled, type TableColumn } from "./terminal"
import { addCounts, readUsageTotals, type UsageCounts } from "./usage-totals"

const views = ["model", "day"] as const
export type UsageView = typeof views[number]

export interface ModelUsage extends UsageCounts {
  model: string
}

export interface DayUsage extends UsageCounts {
  day: string
}

export type UsageRow = ModelUsage | DayUsage

export interface UsageReportOptions {
  view: UsageView
  /** Start of the window. The totals are per local day, so all of the day it falls on counts. */
  since: Date
  /** True when --since set the start; otherwise it is the default 30 days. */
  sinceGiven: boolean
}

const defaultDays = 30

/** The report --by and --since ask for, or undefined for plain `usage`. */
export const resolveUsageOptions = (args: { by?: unknown; since?: unknown }, now: Date): UsageReportOptions | undefined => {
  const by = singleValue(args.by, "--by")
  const sinceText = singleValue(args.since, "--since")

  if (by === undefined) {
    if (sinceText !== undefined) {
      throw new CacheUsageError("--since needs --by. Without --by, usage shows the quota left now.")
    }

    return undefined
  }

  const view = views.find((candidate) => candidate === by)
  if (view === undefined) {
    throw new CacheUsageError("--by needs model or day.")
  }

  const since = sinceText === undefined ?
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - (defaultDays - 1))
  : parseSince(sinceText, now)

  return { view, since, sinceGiven: sinceText !== undefined }
}

// As the totals write it. formatLogDate leaves a year below 1000 unpadded, which would sort after
// every recorded day.
const firstDayOf = (since: Date): string => formatLogDate(since).padStart(10, "0")

const tokensOf = (row: UsageCounts): number =>
  row.uncachedInputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.outputTokens

// Dearest first. A row whose cost is unknown comes after every known one, free ones included.
const byCost = (left: UsageCounts, right: UsageCounts): number =>
  (right.estimatedCostUsd ?? -1) - (left.estimatedCostUsd ?? -1) || tokensOf(right) - tokensOf(left)

/** One row per model, dearest first, or per day, oldest first. */
export const buildUsageRows = async (options: UsageReportOptions): Promise<Array<UsageRow>> => {
  const firstDay = firstDayOf(options.since)
  const groups = new Map<string, UsageRow>()

  for (const { day, model, route: _route, ...counts } of await readUsageTotals()) {
    if (day < firstDay) {
      continue
    }

    const name = options.view === "model" ? { model } : { day }
    const key = options.view === "model" ? model : day
    const known = groups.get(key)
    groups.set(key, { ...name, ...(known === undefined ? counts : addCounts(known, counts)) })
  }

  return options.view === "model" ? [...groups.values()].sort(byCost) : [...groups.keys()].sort().map((day) => groups.get(day)!)
}

// Cents, except that a cost too small for them is not shown as free and an unknown one is not shown
// as a cost.
const formatUsd = (cost: number | null, unicode: boolean): string => {
  if (cost === null) {
    return mark("off", unicode)
  }

  if (cost === 0) {
    return "$0"
  }

  return cost < 0.01 ? "<$0.01" : `$${cost.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const columnsOf = (view: UsageView, unicode: boolean): Array<TableColumn<UsageRow>> => [
  view === "model" ?
    { header: "MODEL", align: "left", cell: (row) => "model" in row ? row.model : "" }
  : { header: "DAY", align: "left", cell: (row) => "day" in row ? row.day : "" },
  { header: "REQUESTS", align: "right", cell: (row) => formatCount(row.requests) },
  { header: "INPUT", align: "right", cell: (row) => formatTokens(row.uncachedInputTokens) },
  { header: "CACHED", align: "right", cell: (row) => formatTokens(row.cacheReadTokens) },
  { header: "WRITES", align: "right", cell: (row) => formatTokens(row.cacheWriteTokens) },
  { header: "OUTPUT", align: "right", cell: (row) => formatTokens(row.outputTokens) },
  { header: "COST", align: "right", cell: (row) => formatUsd(row.estimatedCostUsd, unicode) },
]

const requestsText = (count: number): string => `${formatCount(count)} ${count === 1 ? "request" : "requests"}`

export const renderUsageReport = (rows: Array<UsageRow>, options: UsageReportOptions, color = false, unicode = unicodeEnabled()): Array<string> => {
  const scope = options.sinceGiven ? `since ${firstDayOf(options.since)}` : `last ${defaultDays} days`

  if (rows.length === 0) {
    return [`No usage ${options.sinceGiven ? scope : `in the ${scope}`}. An updated relay records it once restarted.`]
  }

  const counts: Array<UsageCounts> = rows
  const total = counts.reduce((sum, row) => addCounts(sum, row))

  return [
    [heading(`Usage by ${options.view}`, undefined, color), "estimated cost", scope].join(unicode ? " · " : " - "),
    "",
    ...renderTable(columnsOf(options.view, unicode), rows, color),
    "",
    `Total: ${requestsText(total.requests)}, ${formatUsd(total.estimatedCostUsd, unicode)} estimated.`,
    "INPUT leaves out input read from the cache (CACHED) or written to it (WRITES).",
    ...(total.unpricedRequests > 0 ? [`Costs leave out ${requestsText(total.unpricedRequests)} whose model had no known price.`] : []),
  ]
}

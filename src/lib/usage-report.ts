// Tokens and estimated cost for `copilot-relay usage --by model|day|session`. This module only reads,
// and opens no connection.
//
// A model or day comes from the daily totals the running relay keeps in usage.json, which outlive the
// logs and hold no session. A session comes from the `completion` entries in the retained logs. No
// report adds the two together, so no call is counted twice.
import { CacheUsageError, formatLocalTime, parseSince, readCompletionRecords, singleValue } from "./cache-report"
import { formatLogDate } from "./paths"
import {
  colorText,
  formatCount,
  formatTokens,
  heading,
  mark,
  renderTable,
  unicodeEnabled,
  wrapText,
  type TableColumn,
} from "./terminal"
import { addCounts, countCall, readUsageTotals, type UsageCounts } from "./usage-totals"

const views = ["model", "day", "session"] as const
type UsageView = typeof views[number]

interface ModelUsage extends UsageCounts {
  model: string
}

interface DayUsage extends UsageCounts {
  day: string
  /** Whether the day's estimate is above dailyBudgetUsd; null without a budget or a known cost. */
  overBudget: boolean | null
}

interface SessionUsage extends UsageCounts {
  /** A short one-way hash, or "unknown" for the calls whose client named no session. */
  session: string
  models: Array<string>
  firstRequest: string
  lastRequest: string
}

type UsageRow = ModelUsage | DayUsage | SessionUsage

export interface UsageReportOptions {
  view: UsageView
  /**
   * Start of the window. The daily totals count all of the local day it falls on; sessions start at
   * the instant itself, or with the oldest retained log when it is absent.
   */
  since?: Date
  /** True when --since set the start; otherwise it is the view's default. */
  sinceGiven: boolean
  dailyBudgetUsd?: number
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
    throw new CacheUsageError("--by needs model, day or session.")
  }

  if (sinceText !== undefined) {
    return { view, since: parseSince(sinceText, now), sinceGiven: true }
  }

  return {
    view,
    ...(view !== "session" && { since: new Date(now.getFullYear(), now.getMonth(), now.getDate() - (defaultDays - 1)) }),
    sinceGiven: false,
  }
}

// As the totals write it. formatLogDate leaves a year below 1000 unpadded, which would sort after
// every recorded day.
const firstDayOf = (since: Date): string => formatLogDate(since).padStart(10, "0")

const tokensOf = (row: UsageCounts): number =>
  row.uncachedInputTokens + row.cacheReadTokens + row.cacheWriteTokens + row.outputTokens

// Dearest first. A row whose cost is unknown comes after every known one, free ones included.
const byCost = (left: UsageCounts, right: UsageCounts): number =>
  (right.estimatedCostUsd ?? -1) - (left.estimatedCostUsd ?? -1) || tokensOf(right) - tokensOf(left)

const groupTotals = async (key: "model" | "day", since: Date | undefined): Promise<Map<string, UsageCounts>> => {
  const firstDay = since === undefined ? "" : firstDayOf(since)
  const groups = new Map<string, UsageCounts>()

  for (const total of await readUsageTotals()) {
    if (total.day >= firstDay) {
      const { day: _day, model: _model, route: _route, ...counts } = total
      const known = groups.get(total[key])
      groups.set(total[key], known === undefined ? counts : addCounts(known, counts))
    }
  }

  return groups
}

const readSessions = async (since: Date | undefined): Promise<Array<SessionUsage>> => {
  const sessions = new Map<string, SessionUsage>()

  for await (const call of readCompletionRecords(since)) {
    const session = call.session ?? "unknown"
    const time = call.timestamp.toISOString()
    const known = sessions.get(session)

    sessions.set(session, known === undefined ?
      { session, models: [call.model], firstRequest: time, lastRequest: time, ...countCall(call) }
    : {
        session,
        models: known.models.includes(call.model) ? known.models : [...known.models, call.model],
        // Two relays can log out of order.
        firstRequest: time < known.firstRequest ? time : known.firstRequest,
        lastRequest: time > known.lastRequest ? time : known.lastRequest,
        ...addCounts(known, countCall(call)),
      })
  }

  return [...sessions.values()]
}

/** One row per model or session, dearest first, or per day, oldest first. */
export const buildUsageRows = async (options: UsageReportOptions): Promise<Array<UsageRow>> => {
  if (options.view === "session") {
    return (await readSessions(options.since)).sort(byCost)
  }

  const groups = [...await groupTotals(options.view, options.since)]
  if (options.view === "model") {
    return groups.map(([model, counts]) => ({ model, ...counts })).sort(byCost)
  }

  const budget = options.dailyBudgetUsd
  return groups
    .sort(([left], [right]) => left < right ? -1 : 1)
    .map(([day, counts]) => ({
      day,
      ...counts,
      overBudget: budget === undefined || counts.estimatedCostUsd === null ? null : counts.estimatedCostUsd > budget,
    }))
}

// Cents, except that a cost too small for them is not shown as free and an unknown one is not shown
// as a cost.
export const formatUsd = (cost: number | null, unicode: boolean): string => {
  if (cost === null) {
    return mark("off", unicode)
  }

  if (cost === 0) {
    return "$0"
  }

  return cost < 0.01 ? "<$0.01" : `$${cost.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const isOverBudget = (row: UsageRow): boolean => "overBudget" in row && row.overBudget === true

const costColumn = (unicode: boolean): TableColumn<UsageRow> => ({
  header: "COST",
  align: "right",
  cell: (row) => `${isOverBudget(row) ? `${mark("warn", unicode)} ` : ""}${formatUsd(row.estimatedCostUsd, unicode)}`,
  tone: (row) => isOverBudget(row) ? "warning" : undefined,
})

const requestsColumn: TableColumn<UsageRow> = { header: "REQUESTS", align: "right", cell: (row) => formatCount(row.requests) }

const totalsTable = (rows: Array<UsageRow>, color: boolean, unicode: boolean): Array<string> => renderTable([
  "model" in rows[0] ?
    { header: "MODEL", align: "left", cell: (row) => "model" in row ? row.model : "" }
  : { header: "DAY", align: "left", cell: (row) => "day" in row ? row.day : "" },
  requestsColumn,
  { header: "INPUT", align: "right", cell: (row) => formatTokens(row.uncachedInputTokens) },
  { header: "CACHED", align: "right", cell: (row) => formatTokens(row.cacheReadTokens) },
  { header: "WRITES", align: "right", cell: (row) => formatTokens(row.cacheWriteTokens) },
  { header: "OUTPUT", align: "right", cell: (row) => formatTokens(row.outputTokens) },
  costColumn(unicode),
], rows, color)

// Local time without the year, which the retained logs never need.
const shortTime = (time: string): string => formatLocalTime(new Date(time)).slice(5)

const shownSessions = 10
const modelIndent = "    "

// A session's models go on their own line below its row: a session can use several, and no ID is cut.
const sessionsTable = (sessions: Array<SessionUsage>, color: boolean, unicode: boolean): Array<string> => {
  const shown = sessions.slice(0, shownSessions)
  const columns: Array<TableColumn<SessionUsage>> = [
    { header: "SESSION", align: "left", cell: (row) => row.session },
    requestsColumn,
    { header: "TOKENS", align: "right", cell: (row) => formatTokens(tokensOf(row)) },
    costColumn(unicode),
    { header: "FIRST", align: "left", cell: (row) => shortTime(row.firstRequest) },
    { header: "LAST", align: "left", cell: (row) => shortTime(row.lastRequest) },
  ]
  const [header, ...lines] = renderTable(columns, shown, color)

  return [header, ...lines.flatMap((line, index) => [
    line,
    ...wrapText(shown[index].models.join(", "), 80 - modelIndent.length).map((part) => modelIndent + colorText(part, "muted", color)),
  ])]
}

const describeScope = (options: UsageReportOptions): string => {
  if (options.sinceGiven && options.since !== undefined) {
    return `since ${options.view === "session" ? formatLocalTime(options.since) : firstDayOf(options.since)}`
  }

  return options.view === "session" ? "retained logs" : `last ${defaultDays} days`
}

const requestsText = (count: number): string => `${formatCount(count)} ${count === 1 ? "request" : "requests"}`

export const renderUsageReport = (rows: Array<UsageRow>, options: UsageReportOptions, color = false, unicode = unicodeEnabled()): Array<string> => {
  const scope = describeScope(options)

  if (rows.length === 0) {
    const reason = options.view === "session" ?
      "The relay logs it at logLevel info or debug."
    : "An updated relay records it once restarted."
    return [`No usage ${options.sinceGiven ? scope : `in the ${scope}`}. ${reason}`]
  }

  const sessions = rows.filter((row) => "session" in row)
  const counts: Array<UsageCounts> = rows
  const total = counts.reduce((sum, row) => addCounts(sum, row))
  const hidden = sessions.length - shownSessions
  const notes = [`Total: ${requestsText(total.requests)}, ${formatUsd(total.estimatedCostUsd, unicode)} estimated.`]

  if (hidden > 0) {
    notes.push(`${hidden} more ${hidden === 1 ? "session is" : "sessions are"} in the total; --json lists every one.`)
  }

  if (sessions.length === 0) {
    notes.push("INPUT leaves out input read from the cache (CACHED) or written to it (WRITES).")
  }

  if (rows.some(isOverBudget)) {
    notes.push(`${mark("warn", unicode)} marks a day above dailyBudgetUsd ($${options.dailyBudgetUsd}).`)
  }

  if (total.unpricedRequests > 0) {
    notes.push(`Costs leave out ${requestsText(total.unpricedRequests)} with no known price.`)
  }

  return [
    [heading(`Usage by ${options.view}`, undefined, color), "estimated cost", scope].join(unicode ? " · " : " - "),
    "",
    ...(sessions.length > 0 ? sessionsTable(sessions, color, unicode) : totalsTable(rows, color, unicode)),
    "",
    ...notes,
  ]
}

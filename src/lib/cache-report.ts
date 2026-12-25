// Prompt-cache hit rates read back from the relay's own logs, for `copilot-relay cache`.
//
// The source is the `completion` entry that src/lib/request-trace.ts writes at info for every
// upstream call. Each is one physical line, shown wrapped here:
//
//   <utc time> info request_id=... upstream_request_id=... completion path=/v1/messages
//   http_status=200 body=complete ... input_tokens=2 cache_read_input_tokens=31136 ...
//
// The `request outcome` entry reports usage again, for the client request, so it is never read:
// counting it would count every call twice.
//
// This module only reads. It writes no file, reads no config, and opens no connection.
import { createReadStream, type Dirent } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"

import { formatLogDate, homeRelative, paths } from "~/lib/paths"
import {
  boldText,
  colorText,
  displayWidth,
  formatCount,
  formatTokens,
  heading,
  italicText,
  mark,
  printableCell,
  renderTable,
  terminalText,
  unicodeEnabled,
  wrapCells,
  wrapText,
  type ColorDepth,
  type TableColumn,
  type TerminalTone,
} from "~/lib/terminal"

const completionRoutes = ["/chat/completions", "/responses", "/v1/messages"] as const

/** The upstream routes whose input_tokens the report knows how to read. */
export type CompletionRoute = typeof completionRoutes[number]

/** A summary of the window, or a trend by local hour or local day. */
export type CacheView = "summary" | "hourly" | "daily"

/** One successful upstream call, as its completion entry recorded it. */
export interface CompletionRecord {
  timestamp: Date
  /** Made terminal-safe when the line is read. */
  model: string
  route: CompletionRoute
  /** As reported: on /v1/messages it excludes cached input, on the other routes it includes it. */
  inputTokens: number
  /** Absent when the entry did not report it, which makes the call's caching unknown, not zero. */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  /** The relay's estimate when the call ended; absent when the model had no known price. */
  costUsd?: number
  /** A short one-way hash of the client's session; absent when the client named none. */
  session?: string
}

/**
 * One model on one upstream route, for the whole window or for one hour or day of a trend.
 *
 * The token counts and hitRate cover only the calls whose caching is known, so hitRate is always
 * cacheReadTokens / totalInputTokens of the same row.
 */
export interface CacheRow {
  /**
   * Local "YYYY-MM-DD HH:00" or "YYYY-MM-DD" in a trend; null in the summary. When clocks go back,
   * the rows of each hour that repeats end in their UTC offset, such as " UTC-04:00".
   */
  bucket: string | null
  model: string
  /** null only for an unobserved selection in the summary. */
  route: CompletionRoute | null
  /** Every counted call, including those whose caching is unknown. */
  requests: number
  /** Calls whose entry carried no cache_read_input_tokens. */
  unknownCacheRequests: number
  /** Calls that reported a cache read of exactly 0. */
  zeroCacheReadRequests: number
  /** Input including cached input, whatever the route reports. */
  totalInputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  /** null when no call of known caching reported cache_creation_input_tokens. */
  cacheWriteTokens: number | null
  /** A fraction from 0 to 1; null when the row has no input of known caching. */
  hitRate: number | null
  belowGoal: boolean
  /** Calls of known caching that came within warmGapMs of the previous one on this model and route. */
  warmRequests: number
  /** Input, including cached input, of those warm calls. */
  warmInputTokens: number
  warmCacheReadTokens: number
  /** The hit rate of the warm calls alone; null when there were none or they had no input. */
  warmHitRate: number | null
}

/** One observed local hour or day aggregated across all filtered models and routes. */
export interface CacheTimelinePoint {
  /** Local "YYYY-MM-DD HH:00" (with UTC offset when clocks repeat) or "YYYY-MM-DD". */
  bucket: string
  /** Every counted call in this bucket, including those whose caching is unknown. */
  requests: number
  /** Calls in this bucket whose entry carried no cache_read_input_tokens. */
  unknownCacheRequests: number
  /** Calls in this bucket that reported a cache read of exactly 0. */
  zeroCacheReadRequests: number
  /** Input including cached input across all calls of known caching in this bucket. */
  totalInputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  /** Token-weighted fraction from 0 to 1; null when the bucket has no input of known caching. */
  hitRate: number | null
  belowGoal: boolean
}

export interface CacheReportOptions {
  view: CacheView
  /** Render the trend as a horizontal timeline, one bar per bucket and per model, rather than a table. */
  timeline?: boolean
  /** Selected upstream IDs, in configuration order; only the summary includes unobserved IDs. */
  selectedIds?: readonly string[]
  /** Only entries at or after this instant; every retained entry when absent. */
  since?: Date
  /** True when --since set the start; otherwise a start is the default last 24 hours. */
  sinceGiven?: boolean
  /** Only models whose name contains this text, ignoring case. */
  model?: string
  /** The hit-rate goal, in percent, with at most two decimals; buildCacheReport refuses others. */
  goal: number
}

/** A flag the command cannot use. The message is shown to the user as it is. */
export class CacheUsageError extends Error {}

export const defaultGoal = 95

// The exact form Date#toISOString writes at the start of every entry.
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const fieldPattern = /^([A-Za-z0-9_]+)=(\S+)$/
const countPattern = /^\d+$/
const sessionPattern = /^[0-9a-f]{8}$/
const costPattern = /^\d+\.\d+$/
const countFields = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]

export const isCompletionRoute = (value: unknown): value is CompletionRoute =>
  completionRoutes.some((route) => route === value)

const parseTimestamp = (text: string): Date | undefined => {
  if (!timestampPattern.test(text)) {
    return undefined
  }

  const date = new Date(text)

  // Date rolls an impossible day such as 02-30 into the next month instead of rejecting it.
  if (Number.isNaN(date.getTime()) || date.toISOString() !== text) {
    return undefined
  }

  return date
}

const isCount = (value: string | undefined): boolean =>
  value !== undefined && countPattern.test(value) && Number.isSafeInteger(Number(value))

// The count in a field that isCount accepted, or undefined when the field is absent.
const countField = (fields: Map<string, string>, key: string): number | undefined => {
  const value = fields.get(key)

  return value === undefined ? undefined : Number(value)
}

/**
 * The completion entry on a log line, or undefined for any other line.
 *
 * Only a successful call is returned: an info entry for HTTP 200 on one of the three routes, with
 * a numeric input_tokens. A line that is not exactly what the relay writes is skipped rather than
 * guessed at, since one bad count would skew a whole row.
 */
export const parseCompletionLine = (line: string): CompletionRecord | undefined => {
  // Nearly every entry is something else, so it is turned away before any splitting.
  if (!line.includes(" completion path=")) {
    return undefined
  }

  const tokens = line.split(" ")
  const timestamp = parseTimestamp(tokens[0])
  const marker = tokens.indexOf("completion", 2)

  if (timestamp === undefined || tokens[1] !== "info" || marker === -1) {
    return undefined
  }

  // The tokens before the marker are key=value ids, so a message that merely contains
  // "completion path=" does not pass for an entry.
  if (!tokens.slice(2, marker).every((token) => fieldPattern.test(token))) {
    return undefined
  }

  const fields = new Map<string, string>()

  for (const token of tokens.slice(marker + 1)) {
    const field = fieldPattern.exec(token)

    if (field === null || fields.has(field[1])) {
      return undefined
    }

    fields.set(field[1], field[2])
  }

  // A count that is present but not a whole number marks a damaged line, not an unknown one.
  if (countFields.some((key) => fields.has(key) && !isCount(fields.get(key)))) {
    return undefined
  }

  const cost = fields.get("estimated_cost_usd")
  if (cost !== undefined && !costPattern.test(cost)) {
    return undefined
  }

  const session = fields.get("session")
  const route = fields.get("path")
  const inputTokens = countField(fields, "input_tokens")
  const cacheReadTokens = countField(fields, "cache_read_input_tokens")
  const cacheWriteTokens = countField(fields, "cache_creation_input_tokens")
  const outputTokens = countField(fields, "output_tokens")

  if (!isCompletionRoute(route) || fields.get("http_status") !== "200" || inputTokens === undefined) {
    return undefined
  }

  // Chat Completions and Responses count cached input inside input_tokens, so a cache read larger
  // than the input cannot have come from a real response.
  if (route !== "/v1/messages" && cacheReadTokens !== undefined && cacheReadTokens > inputTokens) {
    return undefined
  }

  // When the provider omits or changes the model ID, wire_model names the model actually sent.
  // Older entries have only the provider's evidence. Never infer one ID from a similar spelling.
  // A log file can be edited, so sanitize either source before grouping or printing it.
  const model = terminalText(fields.get("wire_model") ?? fields.get("model") ?? "") || "unknown"

  return {
    timestamp,
    model,
    route,
    inputTokens,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(cost !== undefined && { costUsd: Number(cost) }),
    ...(session !== undefined && sessionPattern.test(session) && { session }),
  }
}

// Dated files only, as getLogPath names them. The undated pre-rotation file has not been written
// since rotation arrived, which was before completion entries existed, so it holds none.
const datedLogFilePattern = new RegExp(`^${paths.logFileBaseName}\\.(\\d{4})-(\\d{2})-(\\d{2})\\.log$`)

// A calendar day as one number, so days compare as dates. formatLogDate does not pad a year below
// 1000, and as text "999-12-30" sorts after "2026-10-03".
const dayNumber = (year: number, month: number, day: number): number => year * 10_000 + month * 100 + day

// Entries are capped at 64 KiB by log.ts, so a run without a line break that grows past 1 MiB did
// not come from the relay. It is dropped rather than held in memory.
const maxLineLength = 1024 * 1024

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "ENOENT"

const readLogDirectory = async (): Promise<Array<Dirent>> => {
  try {
    return await fs.readdir(paths.logsDir, { withFileTypes: true })
  } catch (error) {
    // Nothing has been logged yet, which the report states as having no data.
    if (isMissing(error)) {
      return []
    }

    throw error
  }
}

/**
 * The dated log files that can hold entries at or after `since`; all of them without it.
 *
 * A file is named for the local date its entries were written on. UTC offsets span 26 hours, from
 * UTC-12 to UTC+14, so after a time-zone change an entry can sit in a file dated up to two days
 * before the date the current zone gives `since`. Those days are read too, and every entry is then
 * checked against `since` itself.
 */
const listLogFiles = async (since: Date | undefined): Promise<Array<string>> => {
  let earliestDay = Number.NEGATIVE_INFINITY

  if (since !== undefined) {
    const twoDaysBefore = new Date(since.getTime())
    twoDaysBefore.setDate(twoDaysBefore.getDate() - 2)

    // A window that starts at the very beginning of the Date range has no earlier day to read.
    if (!Number.isNaN(twoDaysBefore.getTime())) {
      earliestDay = dayNumber(twoDaysBefore.getFullYear(), twoDaysBefore.getMonth() + 1, twoDaysBefore.getDate())
    }
  }

  const entries = await readLogDirectory()

  return entries
    .filter((entry) => {
      const date = datedLogFilePattern.exec(entry.name)

      if (!entry.isFile() || date === null) {
        return false
      }

      return dayNumber(Number(date[1]), Number(date[2]), Number(date[3])) >= earliestDay
    })
    .map((entry) => path.join(paths.logsDir, entry.name))
}

// The relay writes "\n", but a file that passed through a Windows tool may end lines in "\r\n".
const withoutCarriageReturn = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line)

/**
 * The complete lines of a file. A last line without its line break is dropped: the relay may still
 * be appending it, and half an entry can hold a cut-off count that still parses as a number.
 */
async function* readLines(filePath: string): AsyncGenerator<string> {
  const stream: AsyncIterable<string> = createReadStream(filePath, { encoding: "utf8" })
  let partial = ""
  let oversized = false

  for await (const chunk of stream) {
    const pieces = chunk.split("\n")
    const unfinished = pieces.pop() ?? ""

    for (const piece of pieces) {
      if (!oversized) {
        yield withoutCarriageReturn(partial + piece)
      }

      partial = ""
      oversized = false
    }

    if (!oversized) {
      partial += unfinished
    }

    if (partial.length > maxLineLength) {
      partial = ""
      oversized = true
    }
  }
}

const isInWindow = (record: CompletionRecord, since: Date | undefined): boolean =>
  since === undefined || record.timestamp.getTime() >= since.getTime()

/**
 * A call is warm when it came within this long of the previous call of known caching on its model
 * and route: five minutes, the usual lifetime of a prompt-cache entry. Later calls, and the first
 * one, are cold; the cache may have expired between them.
 */
export const warmGapMs = 5 * 60 * 1000

// The earliest time a Date can hold. A window that starts near it reads from there.
const earliestTime = -8_640_000_000_000_000

// Calls up to warmGapMs before the window decide whether the window's first calls are warm.
const lookbackStart = (since: Date | undefined): Date | undefined =>
  since === undefined ? undefined : new Date(Math.max(since.getTime() - warmGapMs, earliestTime))

/** Every completion entry in the retained logs from `readFrom` on, or all of them, oldest file first. */
export async function* readCompletionRecords(readFrom: Date | undefined): AsyncGenerator<CompletionRecord> {
  const files = (await listLogFiles(readFrom)).sort()

  for (const filePath of files) {
    try {
      for await (const line of readLines(filePath)) {
        const record = parseCompletionLine(line)

        if (record !== undefined && isInWindow(record, readFrom)) {
          yield record
        }
      }
    } catch (error) {
      // Retention can delete a file between the listing and the read.
      if (!isMissing(error)) {
        throw error
      }
    }
  }
}

/** Where a record falls in the report. */
interface Bucket {
  /** CacheRow.bucket: a local hour or day, or null in the summary. */
  label: string | null
  /** For an hour, the UTC offset it was in. With the label, it names one real hour. */
  utcOffset?: string
}

type CacheTotals = Omit<CacheRow, "uncachedInputTokens" | "hitRate" | "belowGoal" | "warmHitRate"> & {
  route: CompletionRoute
  utcOffset?: string
  /** When the earliest call counted in the row was made. */
  firstCall: number
}

const emptyCounts = {
  requests: 0,
  unknownCacheRequests: 0,
  zeroCacheReadRequests: 0,
  totalInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: null,
  warmRequests: 0,
  warmInputTokens: 0,
  warmCacheReadTokens: 0,
}

const emptyTotals = (bucket: Bucket, model: string, record: CompletionRecord): CacheTotals => ({
  bucket: bucket.label,
  ...(bucket.utcOffset !== undefined && { utcOffset: bucket.utcOffset }),
  firstCall: record.timestamp.getTime(),
  model,
  route: record.route,
  ...emptyCounts,
})

// Chat Completions and Responses count cached input inside input_tokens; Messages reports it
// apart, in the two cache fields.
const totalInputOf = (record: CompletionRecord, cacheReadTokens: number): number =>
  record.route === "/v1/messages" ?
    record.inputTokens + cacheReadTokens + (record.cacheWriteTokens ?? 0)
  : record.inputTokens

const addRecord = (totals: CacheTotals, record: CompletionRecord): void => {
  totals.requests += 1
  totals.firstCall = Math.min(totals.firstCall, record.timestamp.getTime())

  // Without a cache read the call's caching is unknown, not zero. It stays out of every token
  // count, so that hitRate is always the row's cache read over the row's input.
  if (record.cacheReadTokens === undefined) {
    totals.unknownCacheRequests += 1
    return
  }

  const totalInput = totalInputOf(record, record.cacheReadTokens)

  totals.totalInputTokens += totalInput
  totals.cacheReadTokens += record.cacheReadTokens

  if (record.cacheReadTokens === 0) {
    totals.zeroCacheReadRequests += 1
  }

  if (record.cacheWriteTokens !== undefined) {
    totals.cacheWriteTokens = (totals.cacheWriteTokens ?? 0) + record.cacheWriteTokens
  }
}

/** A call of known caching, kept to decide after the read whether it was warm. */
interface KnownCall {
  time: number
  totalInput: number
  cacheReadTokens: number
  /** The row it counts in, or undefined for a call before the window that only starts the gap. */
  totals: CacheTotals | undefined
}

// A call is warm when the call before it, in time, on the same model and route came at most
// warmGapMs earlier. The log is read in file order, and two writers can append out of time order,
// so the calls are sorted first. An unknown cache read is not among them, so it neither counts as
// warm nor restarts the gap.
const addWarmCalls = (callsByModelRoute: Map<string, Array<KnownCall>>): void => {
  for (const calls of callsByModelRoute.values()) {
    calls.sort((left, right) => left.time - right.time)

    for (let index = 1; index < calls.length; index += 1) {
      const call = calls[index]

      if (call.totals === undefined || call.time - calls[index - 1].time > warmGapMs) {
        continue
      }

      call.totals.warmRequests += 1
      call.totals.warmInputTokens += call.totalInput
      call.totals.warmCacheReadTokens += call.cacheReadTokens
    }
  }
}

// The hit rate in hundredths of a percent, truncated: the rate the report prints, as an integer.
// BigInt keeps it exact however large the token totals grow.
const hitBasisPoints = (cacheReadTokens: number, totalInputTokens: number): number =>
  Number((BigInt(cacheReadTokens) * 10_000n) / BigInt(totalInputTokens))

const toRow = (totals: CacheTotals, goal: number): CacheRow => {
  const hasInput = totals.totalInputTokens > 0

  return {
    bucket: totals.bucket,
    model: totals.model,
    route: totals.route,
    requests: totals.requests,
    unknownCacheRequests: totals.unknownCacheRequests,
    zeroCacheReadRequests: totals.zeroCacheReadRequests,
    totalInputTokens: totals.totalInputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    uncachedInputTokens: totals.totalInputTokens - totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    hitRate: hasInput ? totals.cacheReadTokens / totals.totalInputTokens : null,
    // Both sides are whole hundredths of a percent, so a row is flagged exactly when its printed
    // rate is below the goal. In floating point, 95.4 * 10,500 comes out a little above 1,001,700,
    // which put a row that sits on that goal below it.
    belowGoal: hasInput && hitBasisPoints(totals.cacheReadTokens, totals.totalInputTokens) < Math.round(goal * 100),
    warmRequests: totals.warmRequests,
    warmInputTokens: totals.warmInputTokens,
    warmCacheReadTokens: totals.warmCacheReadTokens,
    warmHitRate: totals.warmInputTokens > 0 ? totals.warmCacheReadTokens / totals.warmInputTokens : null,
  }
}

const twoDigits = (value: number): string => String(value).padStart(2, "0")

// "UTC-04:00" for the offset of the zone in effect at `timestamp`.
const formatUtcOffset = (timestamp: Date): string => {
  const minutes = -timestamp.getTimezoneOffset()
  const sign = minutes < 0 ? "-" : "+"
  const absolute = Math.abs(minutes)

  return `UTC${sign}${twoDigits(Math.floor(absolute / 60))}:${twoDigits(absolute % 60)}`
}

// Local time, matching the dates in the log file names.
const bucketOf = (timestamp: Date, view: CacheView): Bucket => {
  if (view === "daily") {
    return { label: formatLogDate(timestamp) }
  }

  if (view === "hourly") {
    // When clocks go back, a local hour happens twice, first at one UTC offset and then at another,
    // so the offset tells the two apart where the label cannot.
    return {
      label: `${formatLogDate(timestamp)} ${twoDigits(timestamp.getHours())}:00`,
      utcOffset: formatUtcOffset(timestamp),
    }
  }

  return { label: null }
}

const compareText = (left: string, right: string): number => {
  if (left < right) {
    return -1
  }

  return left > right ? 1 : 0
}

// The rows of one hour, day or summary: the label, and for an hour the UTC offset.
const segmentOf = (totals: CacheTotals): string => JSON.stringify([totals.bucket, totals.utcOffset ?? null])

// Oldest hour or day first, so the latest one ends the table, then by model and route. Hours and
// days sort by their earliest call, not by label, so hours that repeat when clocks go back stay in
// the order they happened. A call's own minutes cannot date its hour: Pacific/Chatham goes back at
// 45 minutes past, so its second 02:00 begins at 02:45.
const sortTotals = (groups: Array<CacheTotals>): Array<CacheTotals> => {
  const firstCalls = new Map<string, number>()

  for (const totals of groups) {
    const segment = segmentOf(totals)
    firstCalls.set(segment, Math.min(firstCalls.get(segment) ?? totals.firstCall, totals.firstCall))
  }

  const firstCallOf = (totals: CacheTotals): number => firstCalls.get(segmentOf(totals)) ?? totals.firstCall

  return [...groups].sort((left, right) =>
    firstCallOf(left) - firstCallOf(right)
    || compareText(left.model, right.model)
    || compareText(left.route, right.route))
}

// When clocks go back, the rows of each hour that repeats end in their UTC offset, so the table
// and --json tell the two hours apart.
const labelRepeatedHours = (sorted: Array<CacheTotals>): void => {
  const offsetsByLabel = new Map<string, Set<string>>()

  for (const totals of sorted) {
    if (totals.utcOffset !== undefined && totals.bucket !== null) {
      const offsets = offsetsByLabel.get(totals.bucket) ?? new Set<string>()
      offsets.add(totals.utcOffset)
      offsetsByLabel.set(totals.bucket, offsets)
    }
  }

  for (const totals of sorted) {
    const offsets = totals.bucket === null ? undefined : offsetsByLabel.get(totals.bucket)

    if (totals.utcOffset !== undefined && offsets !== undefined && offsets.size > 1) {
      totals.bucket = `${totals.bucket} ${totals.utcOffset}`
    }
  }
}

// Only casing and trailing context-window decorations are equivalent to a configured ID.
// This is an offline comparison, not model routing: no catalog, family aliases or default model.
const selectionKey = (id: string): string => id.replace(/(?:\[1m\])+$/i, "").toLowerCase()

// The map starts in configuration order. Historical IDs not selected are appended as we visit
// the sorted observations, preserving their model/route order without rescanning for each ID.
const reconcileSelections = (rows: CacheRow[], selectedIds: readonly string[]): CacheRow[] => {
  const byModel = new Map<string, CacheRow[]>(selectedIds.map((id) => [id, []]))
  for (const row of rows) {
    const group = byModel.get(row.model)
    if (group === undefined) {
      byModel.set(row.model, [row])
    } else {
      group.push(row)
    }
  }

  return [...byModel].flatMap(([model, observed]) => observed.length ? observed : [{
    bucket: null, model, route: null, ...emptyCounts, uncachedInputTokens: 0, hitRate: null, belowGoal: false, warmHitRate: null,
  }])
}

/** One row per observed bucket, model and route, plus unobserved selections in a summary. */
export const buildCacheReport = async (options: CacheReportOptions): Promise<Array<CacheRow>> => {
  // Options built in code follow the --goal rule too. Rows are compared in whole hundredths of a
  // percent, so a finer goal would be applied rounded under a heading that shows it unrounded.
  parseGoal(String(options.goal))

  const modelFilter = options.model?.toLowerCase()
  const matches = (id: string): boolean => modelFilter === undefined || id.toLowerCase().includes(modelFilter)
  const roster = options.view === "summary" ? options.selectedIds : undefined
  const selectedByKey = roster && new Map(roster.map((id) => [selectionKey(id), id]))
  const groups = new Map<string, CacheTotals>()
  const callsByModelRoute = new Map<string, Array<KnownCall>>()

  for await (const record of readCompletionRecords(lookbackStart(options.since))) {
    const model = selectedByKey?.get(selectionKey(record.model)) ?? record.model
    if (!matches(model)) {
      continue
    }

    // The warm gap follows the model as the row names it, so WARM and KNOWN/ALL count the same calls.
    const inWindow = isInWindow(record, options.since)
    let totals: CacheTotals | undefined

    if (inWindow) {
      totals = totalsFor(groups, record, model, options.view)
      addRecord(totals, record)
    }

    if (record.cacheReadTokens !== undefined) {
      const modelRoute = JSON.stringify([model, record.route])
      const calls = callsByModelRoute.get(modelRoute) ?? []
      calls.push({
        time: record.timestamp.getTime(),
        totalInput: totalInputOf(record, record.cacheReadTokens),
        cacheReadTokens: record.cacheReadTokens,
        totals,
      })
      callsByModelRoute.set(modelRoute, calls)
    }
  }

  addWarmCalls(callsByModelRoute)

  const sorted = sortTotals([...groups.values()])
  labelRepeatedHours(sorted)

  const rows = sorted.map((totals) => toRow(totals, options.goal))
  return roster ? reconcileSelections(rows, roster.filter(matches)) : rows
}

const totalsFor = (groups: Map<string, CacheTotals>, record: CompletionRecord, model: string, view: CacheView): CacheTotals => {
  const bucket = bucketOf(record.timestamp, view)
  const key = JSON.stringify([bucket.label, bucket.utcOffset ?? null, model, record.route])
  let totals = groups.get(key)

  if (totals === undefined) {
    totals = emptyTotals(bucket, model, record)
    groups.set(key, totals)
  }

  return totals
}

const minuteMs = 60 * 1000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs
const durationUnits: Record<string, number> = { m: minuteMs, h: hourMs, d: dayMs }
const durationPattern = /^(\d+)([mhd])$/i
const isoTimePattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i
const sinceUsage =
  "--since needs a duration such as 30m, 6h or 2d, or an ISO date or time such as 2026-10-03 or 2026-10-03T09:00."
// At most two decimals: the report prints and compares rates in hundredths of a percent.
const goalPattern = /^(\d+(?:\.\d{1,2})?)%?$/
const goalUsage = "--goal needs a percentage from 0 to 100 with at most two decimals, such as --goal 95 or --goal 97.5."

const isCalendarDate = (year: number, month: number, day: number): boolean => {
  const date = new Date(year, month - 1, day)

  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

const parseIsoTime = (text: string): Date | undefined => {
  const match = isoTimePattern.exec(text)

  if (match === null) {
    return undefined
  }

  const [, year, month, day, hour, minute, second = "00"] = match

  if (!isCalendarDate(Number(year), Number(month), Number(day))) {
    return undefined
  }

  // A bare date is local midnight. Date.parse would read it as UTC midnight.
  if (hour === undefined) {
    return new Date(Number(year), Number(month) - 1, Number(day))
  }

  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return undefined
  }

  // Date.parse reads a date and time without Z or an offset as local time, and rejects an offset
  // it cannot represent.
  const time = Date.parse(text.toUpperCase().replace(" ", "T"))

  return Number.isNaN(time) ? undefined : new Date(time)
}

/**
 * The start of the window for --since: a duration counted back from `now`, or an ISO date or
 * time. A date, or a time without Z or an offset, is local, like every other time in the report.
 */
export const parseSince = (value: string, now: Date): Date => {
  const text = value.trim()
  const duration = durationPattern.exec(text)

  if (duration !== null) {
    const unit = durationUnits[duration[2].toLowerCase()]
    const start = new Date(now.getTime() - Number(duration[1]) * unit)

    if (Number.isNaN(start.getTime())) {
      throw new CacheUsageError(sinceUsage)
    }

    return start
  }

  const time = parseIsoTime(text)

  if (time === undefined) {
    throw new CacheUsageError(sinceUsage)
  }

  return time
}

/** The hit-rate goal for --goal, in percent with at most two decimals, with or without a trailing "%". */
export const parseGoal = (value: string): number => {
  const match = goalPattern.exec(value.trim())

  if (match === null || Number(match[1]) > 100) {
    throw new CacheUsageError(goalUsage)
  }

  return Number(match[1])
}

/** The command's flags as citty parses them. */
export interface CacheArguments {
  daily?: unknown
  goal?: unknown
  hourly?: unknown
  model?: unknown
  since?: unknown
  timeline?: unknown
}

// citty hands over a repeated string flag as an array of its values.
export const singleValue = (value: unknown, flag: string): string | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (typeof value !== "string") {
    throw new CacheUsageError(`Give ${flag} once.`)
  }

  return value
}

/**
 * The report options for the command's flags.
 *
 * The summary and the hourly trend cover the last 24 hours by default, and the daily trend every
 * retained day. --timeline defaults to hourly and pairs with --daily for days. --since replaces
 * either default.
 */
export const resolveCacheOptions = (args: CacheArguments, now: Date): CacheReportOptions => {
  if (args.hourly && args.daily) {
    throw new CacheUsageError("Choose one of --hourly and --daily.")
  }

  const timeline = Boolean(args.timeline)
  let view: CacheView = "summary"

  if (args.hourly) {
    view = "hourly"
  } else if (args.daily) {
    view = "daily"
  } else if (timeline) {
    view = "hourly"
  }

  const sinceText = singleValue(args.since, "--since")
  const goalText = singleValue(args.goal, "--goal")
  const model = singleValue(args.model, "--model")?.trim()
  let since: Date | undefined

  if (sinceText !== undefined) {
    since = parseSince(sinceText, now)
  } else if (view !== "daily") {
    since = new Date(now.getTime() - dayMs)
  }

  if (model === "") {
    throw new CacheUsageError("--model needs part of a model name, such as --model opus.")
  }

  return {
    view,
    ...(timeline && { timeline: true }),
    goal: goalText === undefined ? defaultGoal : parseGoal(goalText),
    ...(since !== undefined && { since }),
    ...(sinceText !== undefined && { sinceGiven: true }),
    ...(model !== undefined && { model }),
  }
}

const knownRequests = (row: CacheRow): number => row.requests - row.unknownCacheRequests

const formatBasisPoints = (basisPoints: number): string =>
  `${Math.floor(basisPoints / 100)}.${twoDigits(basisPoints % 100)}%`

// Truncated rather than rounded, so a row below the goal never prints as the goal itself. The same
// integer decides belowGoal, so the mark always agrees with the printed rate.
const formatHitRate = (row: CacheRow, unicode: boolean): string => {
  if (row.hitRate === null) {
    return knownRequests(row) > 0 ? "n/a" : mark("off", unicode)
  }

  const rate = formatBasisPoints(hitBasisPoints(row.cacheReadTokens, row.totalInputTokens))

  return `${mark(row.belowGoal ? "fail" : "ok", unicode)} ${rate}`
}

// The mark says whether a row meets the goal; color only adds emphasis to it.
const hitRateTone = (row: CacheRow): TerminalTone => {
  if (row.hitRate === null) {
    return "muted"
  }

  return row.belowGoal ? "bad" : "good"
}

// A trend names a route in a few letters so a model on two routes still fits 80 columns; the summary's
// ROUTE column keeps the full path.
const shortRoutes: Record<CompletionRoute, string> = {
  "/chat/completions": "chat",
  "/v1/messages": "messages",
  "/responses": "responses",
}

// Models that used more than one route in these rows. A trend names the route only for them, so it
// stays within five columns.
const modelsOnSeveralRoutes = (rows: Array<CacheRow>): Set<string> => {
  const routes = new Map<string, Set<string>>()

  for (const row of rows) {
    if (row.route === null) {
      continue
    }

    const seen = routes.get(row.model) ?? new Set<string>()
    seen.add(row.route)
    routes.set(row.model, seen)
  }

  return new Set([...routes].filter(([, seen]) => seen.size > 1).map(([model]) => model))
}

// " UTC-04:00" becomes "-04" and " UTC+05:45" becomes "+0545": enough to tell a repeated hour apart.
const shortOffset = (suffix: string): string => {
  const match = /^UTC([+-])(\d{2}):(\d{2})$/.exec(suffix)
  if (match === null) {
    return suffix === "" ? "" : ` ${suffix}`
  }

  return `${match[1]}${match[2]}${match[3] === "00" ? "" : match[3]}`
}

// An hour's label in the trend: "MM-DD HH:00" for the first hour of each day and "HH:00" after it, so
// the column stays narrow. A repeated hour keeps a short UTC offset, such as "01:00-04". The bucket
// itself, with its full offset, is unchanged in JSON.
const hourLabels = (rows: Array<CacheRow>): Map<CacheRow, string> => {
  const labels = new Map<CacheRow, string>()
  let day = ""
  let bucket = ""
  for (const row of rows) {
    const [date = "", hour = "", ...offset] = (row.bucket ?? "").split(" ")
    const time = `${hour}${shortOffset(offset.join(" "))}`
    if (row.bucket === bucket) {
      labels.set(row, "")
    } else if (date === day) {
      labels.set(row, time)
    } else {
      labels.set(row, `${date.slice(5)} ${time}`)
    }

    day = date
    bucket = row.bucket ?? ""
  }

  // A later hour lines up under the time of the first: the date part is right-aligned, the time and
  // any offset left-aligned after it.
  const dateWidth = Math.max(0, ...[...labels.values()].map((label) => label.indexOf(" ") + 1))
  for (const [row, label] of labels) {
    const space = label.indexOf(" ")
    const datePart = space === -1 ? "" : label.slice(0, space + 1)
    const timePart = space === -1 ? label : label.slice(space + 1)
    labels.set(row, label === "" ? "" : `${datePart.padStart(dateWidth)}${timePart}`)
  }

  return labels
}

// The table answers whether the cache works for each model and route: what the row is, how much
// traffic its rate rests on, and the rate. The summary has a ROUTE column; a trend leads with the
// hour or day, shown once for the rows that share it, and names a route only where a model used two.
const tableColumns = (rows: Array<CacheRow>, view: CacheView, unicode: boolean): Array<TableColumn<CacheRow>> => {
  const several = view === "summary" ? undefined : modelsOnSeveralRoutes(rows)
  const hours = view === "hourly" ? hourLabels(rows) : undefined
  const model: TableColumn<CacheRow> = {
    header: "MODEL",
    align: "left",
    cell: (row) => row.route !== null && several?.has(row.model) ? `${row.model} (${shortRoutes[row.route]})` : row.model,
  }

  const leads: Record<CacheView, Array<TableColumn<CacheRow>>> = {
    summary: [model, { header: "ROUTE", align: "left", cell: (row) => row.route ?? mark("off", unicode) }],
    hourly: [{ header: "HOUR", align: "left", cell: (row) => hours?.get(row) ?? "" }, model],
    daily: [{ header: "DAY", align: "left", cell: (row) => row.bucket ?? "", repeatBlank: true }, model],
  }
  const lead = leads[view]

  return [
    ...lead,
    { header: "KNOWN/ALL", align: "right", cell: (row) => `${formatCount(knownRequests(row))}/${formatCount(row.requests)}` },
    { header: "TOKENS", align: "right", cell: (row) => knownRequests(row) > 0 ? formatTokens(row.totalInputTokens) : mark("off", unicode) },
    { header: "HIT RATE", align: "right", cell: (row) => formatHitRate(row, unicode), tone: hitRateTone },
  ]
}

// The warm rate, unmarked and uncolored: HIT RATE stays the one number judged against the goal.
const formatWarmRate = (row: CacheRow, unicode: boolean): string => {
  if (row.warmHitRate === null) {
    return row.warmRequests > 0 ? "n/a" : mark("off", unicode)
  }

  return formatBasisPoints(hitBasisPoints(row.warmCacheReadTokens, row.warmInputTokens))
}

const warmColumn = (unicode: boolean): TableColumn<CacheRow> =>
  ({ header: "WARM", align: "right", cell: (row) => formatWarmRate(row, unicode) })

export const warmNote = "WARM: hit rate of calls within 5 min of the last call on that model and route."

// WARM is the last column and the only optional one: it and its note are left out when they would
// take the table past 80 columns.
const maxTableWidth = 80

const viewTitles: Record<CacheView, string> = {
  summary: "Prompt-cache hit rate",
  hourly: "Prompt-cache hit rate by hour",
  daily: "Prompt-cache hit rate by day",
}

export const formatLocalTime = (date: Date): string =>
  `${formatLogDate(date)} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`

// The window in local time, and the model filter, which is the user's own text echoed back. In a
// sentence the window reads "in the last 24 h" or "in all retained logs"; in a title it stands alone.
const describeScope = (options: CacheReportOptions, inSentence = false): string => {
  let span = inSentence ? "in all retained logs" : "all retained logs"
  if (options.since !== undefined && options.sinceGiven === true) {
    span = `since ${formatLocalTime(options.since)}`
  } else if (options.since !== undefined) {
    span = inSentence ? "in the last 24 h" : "last 24 h"
  }

  const model = options.model === undefined ? "" : `, models matching "${terminalText(options.model)}"`

  return `${span}${model}`
}

// One sentence under the table: how many rows with a known rate miss the goal.
const goalNote = (rows: Array<CacheRow>): string | undefined => {
  const known = rows.filter((row) => row.hitRate !== null)
  if (known.length === 0) {
    return undefined
  }

  const below = known.filter((row) => row.belowGoal).length
  if (known.length === 1) {
    return below === 0 ? "The only row with a known rate meets the goal." : "The only row with a known rate is below the goal."
  }

  if (below === 0) {
    return `All ${formatCount(known.length)} rows with a known rate meet the goal.`
  }

  return `${formatCount(below)} of ${formatCount(known.length)} rows with a known rate ${below === 1 ? "is" : "are"} below the goal.`
}

// ALL counts the calls that logged no cache read and HIT RATE leaves them out, so a line under
// the table says how many there are.
const unknownNote = (calls: number): string =>
  `HIT RATE leaves out ${formatCount(calls)} ${calls === 1 ? "call" : "calls"} that logged no cache_read_input_tokens.`

/**
 * Aggregates ordered trend rows into one token-weighted point per observed local bucket without
 * rescanning logs or filling unobserved gaps.
 */
export const buildCacheTimeline = (
  rows: ReadonlyArray<CacheRow>,
  goal: number,
): Array<CacheTimelinePoint> => {
  parseGoal(String(goal))

  const goalBasisPoints = Math.round(goal * 100)
  const buckets: Array<{
    bucket: string
    requests: number
    unknownCacheRequests: number
    zeroCacheReadRequests: number
    totalInputTokens: number
    cacheReadTokens: number
  }> = []
  const byBucket = new Map<string, typeof buckets[number]>()

  for (const row of rows) {
    if (row.bucket === null) {
      continue
    }

    let totals = byBucket.get(row.bucket)

    if (totals === undefined) {
      totals = {
        bucket: row.bucket,
        requests: 0,
        unknownCacheRequests: 0,
        zeroCacheReadRequests: 0,
        totalInputTokens: 0,
        cacheReadTokens: 0,
      }
      byBucket.set(row.bucket, totals)
      buckets.push(totals)
    }

    totals.requests += row.requests
    totals.unknownCacheRequests += row.unknownCacheRequests
    totals.zeroCacheReadRequests += row.zeroCacheReadRequests
    totals.totalInputTokens += row.totalInputTokens
    totals.cacheReadTokens += row.cacheReadTokens
  }

  return buckets.map((totals) => {
    const hasInput = totals.totalInputTokens > 0

    return {
      bucket: totals.bucket,
      requests: totals.requests,
      unknownCacheRequests: totals.unknownCacheRequests,
      zeroCacheReadRequests: totals.zeroCacheReadRequests,
      totalInputTokens: totals.totalInputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      uncachedInputTokens: totals.totalInputTokens - totals.cacheReadTokens,
      hitRate: hasInput ? totals.cacheReadTokens / totals.totalInputTokens : null,
      belowGoal: hasInput && hitBasisPoints(totals.cacheReadTokens, totals.totalInputTokens) < goalBasisPoints,
    }
  })
}

const timelineKnownRequests = (point: CacheTimelinePoint): number =>
  point.requests - point.unknownCacheRequests

type TimelineKind = "rate" | "na" | "unknown"

const timelineKind = (point: CacheTimelinePoint): TimelineKind => {
  if (timelineKnownRequests(point) === 0) {
    return "unknown"
  }

  return point.totalInputTokens === 0 ? "na" : "rate"
}

const formatTimelineValue = (point: CacheTimelinePoint): string => {
  const kind = timelineKind(point)

  if (kind === "unknown") {
    return "unknown"
  }

  if (kind === "na") {
    return "n/a"
  }

  return formatBasisPoints(hitBasisPoints(point.cacheReadTokens, point.totalInputTokens))
}

const formatTimelineGoal = (point: CacheTimelinePoint): string => {
  if (timelineKind(point) !== "rate") {
    return "-"
  }

  return point.belowGoal ? "below" : "ok"
}

const eighthBlocks = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const
const minBarWidth = 10
const maxBarWidth = 40

// One horizontal 0-100% bar as plain text, keeping 0.00%, tiny non-zero rates, 99.99%, 100%,
// known zero-input (n/a), and unknown-only buckets visually distinct.
const renderTimelineBar = (point: CacheTimelinePoint, barWidth: number, unicode: boolean): string => {
  const kind = timelineKind(point)

  if (kind === "unknown") {
    const glyph = unicode ? "·" : "."
    return ` ${glyph.repeat(barWidth)} `
  }

  if (kind === "na") {
    const dash = unicode ? "–" : "-"
    return ` ${dash}${" ".repeat(Math.max(0, barWidth - 1))} `
  }

  const rail = unicode ? "│" : "|"
  const basisPoints = hitBasisPoints(point.cacheReadTokens, point.totalInputTokens)

  if (unicode) {
    const maxUnits = barWidth * 8
    let units = Math.floor((basisPoints * maxUnits) / 10_000)

    if (basisPoints > 0 && units === 0) {
      units = 1
    } else if (basisPoints < 10_000 && units === maxUnits) {
      units = maxUnits - 1
    }

    const full = Math.floor(units / 8)
    const remainder = units % 8
    const filled = "█".repeat(full) + eighthBlocks[remainder]
    const empty = " ".repeat(barWidth - full - (remainder > 0 ? 1 : 0))

    return `${rail}${filled}${empty}${rail}`
  }

  const exact = (basisPoints * barWidth) / 10_000
  let cells = Math.floor(exact)
  let partial = ""

  if (basisPoints > 0 && cells === 0) {
    partial = ":"
  } else if (basisPoints < 10_000 && cells === barWidth) {
    cells = barWidth - 1
    partial = ":"
  } else if (basisPoints < 10_000 && exact - cells >= 0.5 && cells < barWidth) {
    partial = ":"
  }

  const filled = "#".repeat(cells) + partial
  const empty = " ".repeat(barWidth - filled.length)

  return `${rail}${filled}${empty}${rail}`
}

const renderTimelineScale = (barWidth: number): string => {
  const totalWidth = barWidth + 2
  const left = "0%"
  const right = "100%"

  if (barWidth < 14) {
    return `${left}${" ".repeat(Math.max(1, totalWidth - left.length - right.length))}${right}`
  }

  const mid = "50%"
  const midStart = Math.floor((totalWidth - mid.length) / 2)
  const leftPad = midStart - left.length
  const rightPad = totalWidth - midStart - mid.length - right.length

  return `${left}${" ".repeat(leftPad)}${mid}${" ".repeat(rightPad)}${right}`
}

// Wraps separator-joined heading segments without leaving a leading separator on continuation lines,
// bolding only the title segment when styling is on.
const wrapTitleSegments = (
  title: string,
  rest: ReadonlyArray<string>,
  separator: string,
  columns: number,
  style: boolean,
): Array<string> => {
  const limit = Math.max(1, columns)
  const titleWrapped = displayWidth(title) <= limit ? [title] : wrapText(title, limit)
  const lines = titleWrapped.slice(0, -1).map((line) => boldText(line, style))
  let currentPlain = titleWrapped[titleWrapped.length - 1]
  let currentStyled = boldText(currentPlain, style)

  for (const segment of rest) {
    const candidate = `${currentPlain}${separator}${segment}`

    if (displayWidth(candidate) <= limit) {
      currentPlain = candidate
      currentStyled = `${currentStyled}${separator}${segment}`
    } else {
      lines.push(currentStyled)
      const wrapped = displayWidth(segment) <= limit ? [segment] : wrapText(segment, limit)
      lines.push(...wrapped.slice(0, -1))
      currentPlain = wrapped[wrapped.length - 1]
      currentStyled = currentPlain
    }
  }

  lines.push(currentStyled)
  return lines
}

// Places a bucket label on its own stacked line without ever clipping repeated-hour offsets.
const formatStackedBucket = (bucket: string, columns: number): Array<string> => {
  if (displayWidth(bucket) + 2 <= columns) {
    return [`  ${bucket}`]
  }

  if (displayWidth(bucket) <= columns) {
    return [bucket]
  }

  return wrapText(bucket, Math.max(1, columns))
}

const timelineGoalNote = (
  points: ReadonlyArray<CacheTimelinePoint>,
  view: CacheView,
  goal: number,
): string | undefined => {
  const known = points.filter((point) => point.hitRate !== null)

  if (known.length === 0) {
    return undefined
  }

  const unitSingular = view === "daily" ? "day" : "hour"
  const unitPlural = view === "daily" ? "days" : "hours"
  const below = known.filter((point) => point.belowGoal).length

  if (known.length === 1) {
    return below === 0 ?
      `The only ${unitSingular} with a known rate meets the ${goal}% goal.`
    : `The only ${unitSingular} with a known rate is below the ${goal}% goal.`
  }

  if (below === 0) {
    return `All ${formatCount(known.length)} ${unitPlural} with a known rate meet the ${goal}% goal.`
  }

  return `${formatCount(below)} of ${formatCount(known.length)} ${unitPlural} with a known rate ${below === 1 ? "is" : "are"} below the ${goal}% goal.`
}

const resolveColumns = (width: number | undefined): number =>
  width !== undefined && Number.isFinite(width) && width > 0 ? Math.floor(width) : 80

const renderEmptyTimeline = (options: CacheReportOptions, style: boolean, columns: number): Array<string> => {
  const lead = "No prompt-cache data"
  const firstWrapped = wrapText(`${lead} ${describeScope(options, true)}.`, columns)

  if (style && firstWrapped.length > 0 && firstWrapped[0].startsWith(lead)) {
    firstWrapped[0] = `${boldText(lead, true)}${firstWrapped[0].slice(lead.length)}`
  }

  const sourceWrapped = wrapText(`The report reads upstream completion entries in ${homeRelative(paths.logsDir)},`, columns)
  const hintWrapped = wrapText("written at logLevel info or debug and kept for logRetentionDays.", columns)
    .map((line) => italicText(line, style))

  return [...firstWrapped, ...sourceWrapped, ...hintWrapped]
}

// Status colors for a rate: at or above the goal, within nearGoalPoints below it, or further below.
// Green, amber and red read on a dark and a light background at each depth; sixteen colors use
// the terminal's own green, yellow and red.
type TimelineStatus = "good" | "near" | "bad" | "muted"

const nearGoalBasisPoints = 500

const statusShades: Record<Exclude<ColorDepth, 0>, Record<Exclude<TimelineStatus, "muted">, string>> = {
  4: { good: "32", near: "33", bad: "31" },
  8: { good: "38;5;34", near: "38;5;172", bad: "38;5;160" },
  24: { good: "38;2;22;163;74", near: "38;2;217;119;6", bad: "38;2;220;38;38" },
}

// One color per model, chosen away from green, amber and red, which carry the goal status, so a
// model never reads as a verdict. Blue, purple, cyan, pink, indigo and sky, in that order; a
// seventh model reuses the first.
const modelShades: Record<Exclude<ColorDepth, 0>, Array<string>> = {
  4: ["94", "95", "96", "34", "35", "36"],
  8: ["38;5;33", "38;5;135", "38;5;44", "38;5;205", "38;5;99", "38;5;39"],
  24: [
    "38;2;59;130;246",
    "38;2;168;85;247",
    "38;2;6;182;212",
    "38;2;236;72;153",
    "38;2;99;102;241",
    "38;2;14;165;233",
  ],
}

const timelineStatus = (point: CacheTimelinePoint, goal: number): TimelineStatus => {
  if (timelineKind(point) !== "rate") {
    return "muted"
  }

  if (!point.belowGoal) {
    return "good"
  }

  const gap = Math.round(goal * 100) - hitBasisPoints(point.cacheReadTokens, point.totalInputTokens)

  return gap <= nearGoalBasisPoints ? "near" : "bad"
}

interface TimelineStyle {
  depth: ColorDepth
  bold: boolean
}

const statusShade = (status: TimelineStatus, depth: Exclude<ColorDepth, 0>): string =>
  status === "muted" ? "muted" : statusShades[depth][status]

// Paints a bar drawn by renderTimelineBar: muted rails, the filled part in the status color, and
// the empty part left plain. The text is unchanged, so color only adds meaning to it.
const paintTimelineBar = (bar: string, status: TimelineStatus, style: TimelineStyle): string => {
  if (style.depth === 0) {
    return bar
  }

  if (status === "muted") {
    return colorText(bar, "muted", true)
  }

  const characters = [...bar]
  const inner = characters.slice(1, -1).join("")
  const filled = inner.replace(/ +$/, "")
  const empty = inner.slice(filled.length)
  const rail = (text: string): string => colorText(text, "muted", true)

  const fill = filled === "" ? "" : colorText(filled, statusShade(status, style.depth), true)

  return `${rail(characters[0])}${fill}${empty}${rail(characters.at(-1) ?? "")}`
}

const paintStatusText = (text: string, status: TimelineStatus, style: TimelineStyle): string => {
  if (style.depth === 0) {
    return text
  }

  return colorText(text, statusShade(status, style.depth), true)
}

// One point per model in each bucket, token-weighted across that model's routes. Models keep one
// order, alphabetical, in every bucket, so a model sits in the same place and color each hour.
const modelTimeline = (rows: ReadonlyArray<CacheRow>, goal: number): Map<string, Array<CacheTimelinePoint & { model: string }>> => {
  const groups = new Map<string, Map<string, Array<CacheRow>>>()

  for (const row of rows) {
    if (row.bucket === null) {
      continue
    }

    let models = groups.get(row.bucket)

    if (models === undefined) {
      models = new Map()
      groups.set(row.bucket, models)
    }

    const modelRows = models.get(row.model) ?? []
    modelRows.push(row)
    models.set(row.model, modelRows)
  }

  const byBucket = new Map<string, Array<CacheTimelinePoint & { model: string }>>()

  for (const [bucket, models] of groups) {
    const points = [...models.keys()]
      .sort(compareText)
      .map((model) => ({ ...buildCacheTimeline(models.get(model) ?? [], goal)[0], model }))
    byBucket.set(bucket, points)
  }

  return byBucket
}

const timelineTokens = (point: CacheTimelinePoint): string =>
  timelineKnownRequests(point) > 0 ? formatTokens(point.totalInputTokens) : ""

interface TimelineRow {
  // Plain label text, used for width; the painted label may add color.
  label: string
  painted: string
  // A model row's label with one space before the token count, for a stacked row too narrow to
  // align the counts, and its bullet and name alone, wrapped when even that does not fit.
  compact?: { label: string; painted: string }
  name?: string
  point: CacheTimelinePoint
  isModel: boolean
}

const renderCacheTimeline = (
  rows: Array<CacheRow>,
  options: CacheReportOptions,
  style: TimelineStyle,
  unicode: boolean,
  width: number | undefined,
): Array<string> => {
  const columns = resolveColumns(width)
  const bold = style.bold

  if (rows.length === 0) {
    return renderEmptyTimeline(options, bold, columns)
  }

  const points = buildCacheTimeline(rows, options.goal)

  if (points.length === 0) {
    return renderEmptyTimeline(options, bold, columns)
  }

  const models = modelTimeline(rows, options.goal)
  const modelOrder = [...new Set(rows.filter((row) => row.bucket !== null).map((row) => row.model))].sort(compareText)
  const modelIndex = new Map(modelOrder.map((model, index) => [model, index]))
  const bullet = unicode ? "●" : "*"
  // Model names are never cut: IDs that share a long prefix, such as claude-sonnet-4.5 and
  // claude-sonnet-4.6, would print the same label, and color alone would tell them apart.
  const names = new Map(modelOrder.map((model) => [model, printableCell(model)]))
  let nameWidth = 0
  let tokenWidth = 0
  for (const name of names.values()) {
    nameWidth = Math.max(nameWidth, displayWidth(name))
  }

  for (const bucketModels of models.values()) {
    for (const point of bucketModels) {
      tokenWidth = Math.max(tokenWidth, timelineTokens(point).length)
    }
  }

  const paintModel = (model: string, text: string): string => {
    if (style.depth === 0) {
      return text
    }

    const shades = modelShades[style.depth]
    return colorText(text, shades[(modelIndex.get(model) ?? 0) % shades.length], true)
  }

  const modelLabel = (point: CacheTimelinePoint & { model: string }): Pick<TimelineRow, "label" | "painted" | "compact" | "name"> => {
    const name = names.get(point.model)!
    const label = `  ${bullet} ${name}`
    const painted = `  ${paintModel(point.model, `${bullet} ${name}`)}`
    const tokens = timelineTokens(point)
    if (!tokens) {
      return { label, painted, name: `${bullet} ${name}` }
    }

    const mutedTokens = colorText(tokens, "muted", style.depth !== 0)
    const padding = " ".repeat(nameWidth - displayWidth(name) + 1 + tokenWidth - tokens.length)
    return {
      label: label + padding + tokens,
      painted: painted + padding + mutedTokens,
      compact: { label: `${label} ${tokens}`, painted: `${painted} ${mutedTokens}` },
      name: `${bullet} ${name}`,
    }
  }

  const timelineRows: Array<TimelineRow> = points.flatMap((point) => [
    { label: point.bucket, painted: boldText(point.bucket, bold), point, isModel: false },
    ...(models.get(point.bucket) ?? []).map((modelPoint) => ({ ...modelLabel(modelPoint), point: modelPoint, isModel: true })),
  ])

  const title = options.view === "daily" ? "Cache timeline (daily)" : "Cache timeline (hourly)"
  const separator = unicode ? " · " : " - "
  const axisHeader = options.view === "daily" ? "DAY" : "HOUR"
  const valueHeader = "HIT RATE"
  const goalHeader = "GOAL"

  let labelWidth = axisHeader.length
  let valueWidth = valueHeader.length
  let goalWidth = goalHeader.length
  for (const { label, point } of timelineRows) {
    labelWidth = Math.max(labelWidth, displayWidth(label))
    valueWidth = Math.max(valueWidth, formatTimelineValue(point).length)
    goalWidth = Math.max(goalWidth, formatTimelineGoal(point).length)
  }

  // Single-line layout: 2 indent + label + 2 + (bar + 2 rails) + 2 + value + 2 + goal.
  const singleOverhead = 2 + labelWidth + 2 + 2 + 2 + valueWidth + 2 + goalWidth
  const singleBarAvailable = columns - singleOverhead
  // Stacked bar layout: 4 indent + (bar + 2 rails) + 2 + value + 2 + goal.
  const stackedOverhead = 4 + 2 + 2 + valueWidth + 2 + goalWidth
  const stackedBarAvailable = columns - stackedOverhead

  const lines = [
    ...wrapTitleSegments(title, [`goal ${options.goal}%`, describeScope(options)], separator, columns, bold),
    "",
  ]

  const fields = (point: CacheTimelinePoint) => {
    const status = timelineStatus(point, options.goal)
    const value = formatTimelineValue(point)
    const goal = formatTimelineGoal(point)
    return {
      status,
      value: paintStatusText(value, status, style),
      // Below the goal is one verdict, so the word is red even when the bar is amber. A row with
      // no measured rate has no verdict and stays muted.
      goal: paintStatusText(goal, status !== "muted" && point.belowGoal ? "bad" : status, style),
      padding: " ".repeat(valueWidth - value.length),
      compactWidth: value.length + 1 + goal.length,
    }
  }

  const metrics = (point: CacheTimelinePoint, barWidth: number): string => {
    const { status, value, goal, padding } = fields(point)
    const bar = paintTimelineBar(renderTimelineBar(point, barWidth, unicode), status, style)
    return `${bar}  ${padding}${value}  ${goal}`
  }

  if (singleBarAvailable >= minBarWidth) {
    const barWidth = Math.min(maxBarWidth, singleBarAvailable)
    const header = `  ${axisHeader.padEnd(labelWidth)}  ${renderTimelineScale(barWidth)}  ${valueHeader.padStart(valueWidth)}  ${goalHeader}`.trimEnd()
    lines.push(boldText(header, bold))

    for (const row of timelineRows) {
      const padding = " ".repeat(Math.max(0, labelWidth - displayWidth(row.label)))
      lines.push(`  ${row.painted}${padding}  ${metrics(row.point, barWidth)}`.trimEnd())
    }
  } else if (stackedBarAvailable >= minBarWidth) {
    const barWidth = Math.min(maxBarWidth, stackedBarAvailable)
    const scaleLine = `    ${renderTimelineScale(barWidth)}  ${valueHeader.padStart(valueWidth)}  ${goalHeader}`.trimEnd()
    lines.push(boldText(`  ${axisHeader}`, bold))
    lines.push(boldText(scaleLine, bold))

    for (const row of timelineRows) {
      // A loop rather than a spread: one very long ID can wrap into more lines than a call accepts.
      for (const line of stackedLabel(row, columns, bold)) {
        lines.push(line)
      }

      lines.push(`    ${metrics(row.point, barWidth)}`.trimEnd())
    }
  } else {
    // Ultra-narrow fallback: omit the bar rather than clipping labels or overflowing columns.
    const metricHeader = `    ${valueHeader.padStart(valueWidth)}  ${goalHeader}`.trimEnd()
    lines.push(boldText(`  ${axisHeader}`, bold))
    if (displayWidth(metricHeader) <= columns) {
      lines.push(boldText(metricHeader, bold))
    } else {
      lines.push(...wrapText(`${valueHeader} ${goalHeader}`, columns).map((line) => boldText(line, bold)))
    }

    for (const row of timelineRows) {
      const { value, goal, padding, compactWidth } = fields(row.point)
      // A loop rather than a spread: one very long ID can wrap into more lines than a call accepts.
      for (const line of stackedLabel(row, columns, bold)) {
        lines.push(line)
      }

      if (4 + padding.length + compactWidth + 1 <= columns) {
        lines.push(`    ${padding}${value}  ${goal}`)
      } else if (compactWidth <= columns) {
        lines.push(`${value} ${goal}`)
      } else {
        lines.push(value, goal)
      }
    }
  }

  const unitPlural = options.view === "daily" ? "days" : "hours"
  const notes: Array<string> = []
  const goalSummary = timelineGoalNote(points, options.view, options.goal)

  if (goalSummary !== undefined) {
    notes.push(goalSummary)
  }

  notes.push(`Token-weighted over observed local ${unitPlural}; unobserved gaps are omitted.`)

  const hasUnknown = timelineRows.some((row) => timelineKind(row.point) === "unknown")
  const hasNa = timelineRows.some((row) => timelineKind(row.point) === "na")

  if (hasUnknown || hasNa) {
    const legendParts: Array<string> = []

    if (hasUnknown) {
      legendParts.push("unknown = no cache_read_input_tokens logged")
    }

    if (hasNa) {
      legendParts.push("n/a = known caching with 0 input tokens")
    }

    notes.push(`${legendParts.join("; ")}.`)
  }

  const unknownCalls = rows.reduce((total, row) => total + row.unknownCacheRequests, 0)

  if (unknownCalls > 0) {
    notes.push(unknownNote(unknownCalls))
  }

  lines.push("", ...notes.flatMap((note) => wrapText(note, columns)))

  // With color, one line keys the bar colors; the GOAL column says the same in words.
  if (style.depth !== 0) {
    const block = unicode ? "■" : "#"
    const key = [
      paintStatusText(`${block} at or above ${options.goal}%`, "good", style),
      paintStatusText(`${block} within 5 points`, "near", style),
      paintStatusText(`${block} further below`, "bad", style),
    ].join("  ")
    const plainKey = `${block} at or above ${options.goal}%  ${block} within 5 points  ${block} further below`

    if (displayWidth(plainKey) <= columns) {
      lines.push(key)
    }
  }

  return lines
}

// A bucket on its own line, or a model row's label, without clipping.
const stackedLabel = (row: TimelineRow, columns: number, bold: boolean): Array<string> => {
  if (!row.isModel) {
    return formatStackedBucket(row.label, columns).map((line) => boldText(line, bold))
  }

  if (displayWidth(row.label) <= columns) {
    return [row.painted]
  }

  if (row.compact !== undefined && displayWidth(row.compact.label) <= columns) {
    return [row.compact.painted]
  }

  // Too narrow for the token count: drop it, and wrap the name under a one-space indent so each
  // piece still reads as part of the bucket above. Cutting by cells rather than at spaces keeps
  // every character, so two IDs that differ only in spacing still print differently.
  // A piece that fills the width, such as a wide character on a two-column terminal, goes
  // without the indent.
  return wrapCells(row.name ?? row.label.trimStart(), Math.max(1, columns - 1)).map((line) =>
    displayWidth(line) < columns ? ` ${line}` : line,
  )
}

/** The report as text lines. Kept free of IO, so it is tested without a terminal. */
export const renderCacheReport = (
  rows: Array<CacheRow>,
  options: CacheReportOptions,
  color = false,
  unicode = unicodeEnabled(),
  width?: number,
  depth: ColorDepth = color ? 4 : 0,
): Array<string> => {
  if (options.timeline === true) {
    return renderCacheTimeline(rows, options, { depth: color ? depth : 0, bold: color }, unicode, width)
  }

  if (rows.length === 0) {
    return [
      `${boldText("No prompt-cache data", color)} ${describeScope(options, true)}.`,
      `The report reads upstream completion entries in ${homeRelative(paths.logsDir)},`,
      italicText("written at logLevel info or debug and kept for logRetentionDays.", color),
    ]
  }

  const columns = tableColumns(rows, options.view, unicode)
  const withWarm = renderTable([...columns, warmColumn(unicode)], rows, color)
  const showWarm = withWarm.every((line) => displayWidth(stripVTControlCharacters(line)) <= maxTableWidth)
  const lines = [
    [heading(viewTitles[options.view], undefined, color), describeScope(options), `goal ${options.goal}%`].join(unicode ? " · " : " - "),
    "",
    ...(showWarm ? withWarm : renderTable(columns, rows, color)),
  ]

  const notes = [goalNote(rows), showWarm ? warmNote : undefined]
  if (rows.some((row) => row.route === null)) {
    notes.push("0/0: no eligible completion observed in retained logs for this window.")
  }

  const unknownCalls = rows.reduce((total, row) => total + row.unknownCacheRequests, 0)
  if (unknownCalls > 0) {
    notes.push(unknownNote(unknownCalls))
  }

  const present = notes.filter((note) => note !== undefined)
  if (present.length > 0) {
    lines.push("", ...present)
  }

  return lines
}

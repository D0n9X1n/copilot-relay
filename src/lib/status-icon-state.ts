// What the status icon shows, as text and numbers that are ready to draw. The helpers for macOS and
// Windows only place them, so both show the same and every rule is tested here.
import type { ModelActivity } from "~/lib/request-history"
import { formatCount } from "~/lib/terminal"

interface IconModel {
  id: string
  name: string
  /** Such as "58 requests"; empty when there were none. */
  requests: string
  /** Such as "1 failed"; empty when nothing failed. */
  failed: string
  /** Such as "95%", or "N/A" without data. */
  cache: string
  /** The height of each twelfth of the range, from 0 to 1. */
  points: Array<number>
  /** True for each twelfth in which a request failed. */
  marks: Array<boolean>
}

interface IconRange {
  key: string
  label: string
  requests: string
  failed: string
  /** The models that had requests, the busiest first. */
  models: Array<IconModel>
  /** The selected models that had none. */
  idle: Array<IconModel>
  idleLabel: string
}

export interface IconQuota {
  text: string
  /** The part that is left, from 0 to 1. */
  left: number
}

export interface IconState {
  state: "running" | "failing"
  ranges: Array<IconRange>
  quota: IconQuota | null
}

interface RangeRule {
  key: string
  label: string
  since: (now: Date) => Date
  /** How many days of logs the range needs. */
  days: number
}

const minutesBefore = (minutes: number) => (now: Date): Date => new Date(now.getTime() - minutes * 60_000)
const startOfDay = (daysBefore: number) => (now: Date): Date =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBefore)

const rangeRules: Array<RangeRule> = [
  { key: "15m", label: "Last 15 minutes", since: minutesBefore(15), days: 1 },
  { key: "1h", label: "Last hour", since: minutesBefore(60), days: 1 },
  { key: "6h", label: "Last 6 hours", since: minutesBefore(360), days: 1 },
  { key: "today", label: "Today", since: startOfDay(0), days: 1 },
  { key: "3d", label: "Last 3 days", since: startOfDay(2), days: 3 },
]

// One failure among two requests is no trend, so a quiet relay does not turn red over it.
const minimumRequests = 5
// A model with one request at a time would otherwise draw as tall as a busy one.
const fullHeightRequests = 4

const requestsText = (count: number): string => count === 0 ? "" : `${formatCount(count)} request${count === 1 ? "" : "s"}`
const failedText = (count: number): string => count === 0 ? "" : `${formatCount(count)} failed`

const sum = (activity: Array<ModelActivity>, key: "requests" | "failed"): number =>
  activity.reduce((total, row) => total + row[key], 0)

export const isFailing = (lastHour: Array<ModelActivity>, failurePercent: number): boolean => {
  const requests = sum(lastHour, "requests")
  return requests >= minimumRequests && sum(lastHour, "failed") / requests * 100 > failurePercent
}

interface IconStateInput {
  now: Date
  summarize: (since: Date, until: Date) => Array<ModelActivity>
  /** The upstream IDs of the selected models, in their configured order. */
  selected: readonly string[]
  /** What Copilot calls a model, when it has a name for it. */
  nameOf: (id: string) => string | undefined
  failurePercent: number
  logRetentionDays: number
  quota: IconQuota | null
}

const emptyActivity = (model: string): ModelActivity =>
  ({ model, requests: 0, failed: 0, cacheRate: null, slots: [], failures: [] })

const buildRange = (rule: RangeRule, { now, summarize, selected, nameOf }: IconStateInput): IconRange => {
  const activity = summarize(rule.since(now), now)
  const seen = new Set(activity.map((row) => row.model))
  const rows = [...activity, ...selected.filter((id) => !seen.has(id)).map(emptyActivity)]

  // Two models with one name, such as dated versions, are told apart by their IDs.
  const names = rows.flatMap((row) => row.model === undefined ? [] : [nameOf(row.model)])
  const nameFor = (id: string): string => {
    const name = nameOf(id)
    return name === undefined || names.filter((other) => other === name).length > 1 ? id : name
  }

  const toModel = ({ model, requests, failed, cacheRate, slots, failures }: ModelActivity): IconModel => ({
    id: model ?? "",
    // A request can be refused before the relay knows its model.
    name: model === undefined ? "Other requests" : nameFor(model),
    requests: requestsText(requests),
    failed: failedText(failed),
    // Rounded down, so 100% means all of it.
    cache: cacheRate === null ? "N/A" : `${Math.floor(cacheRate * 100)}%`,
    points: slots.map((count) => Number((count / Math.max(fullHeightRequests, ...slots)).toFixed(3))),
    marks: failures.map((count) => count > 0),
  })
  const idle = rows.filter((row) => row.requests === 0 && row.model !== undefined && selected.includes(row.model))

  return {
    key: rule.key,
    label: rule.label,
    requests: requestsText(sum(activity, "requests")),
    failed: failedText(sum(activity, "failed")),
    models: rows.filter((row) => row.requests > 0).sort((left, right) => right.requests - left.requests).map(toModel),
    idle: idle.map(toModel),
    idleLabel: `${idle.length} model${idle.length === 1 ? "" : "s"} had no requests`,
  }
}

export const buildIconState = (input: IconStateInput): IconState => ({
  // Always the last hour, whatever range the window shows: an old problem must not keep it red.
  state: isFailing(input.summarize(minutesBefore(60)(input.now), input.now), input.failurePercent) ? "failing" : "running",
  ranges: rangeRules.filter((rule) => rule.days <= input.logRetentionDays).map((rule) => buildRange(rule, input)),
  quota: input.quota,
})

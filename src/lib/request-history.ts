// Requests, failures and cache use per model for the status icon. It follows the relay's own log as
// it grows, so the code that serves requests knows nothing about it, and it counts by the same rules
// as `status` and `cache`.
import fs from "node:fs/promises"

import { parseCompletionLine, totalInputOf } from "~/lib/cache-report"
import { flatText } from "~/lib/flat-text"
import { getLogPath } from "~/lib/paths"
import { addEvidence, entryPattern, failureCause, logReadFlags, type Evidence } from "~/lib/recent-requests"
import { terminalText } from "~/lib/terminal"

/** One model in one time range. */
export interface ModelActivity {
  /** The upstream ID; undefined for requests that failed before their model was known. */
  model: string | undefined
  requests: number
  failed: number
  /** A fraction from 0 to 1; null when no call in the range reported its caching. */
  cacheRate: number | null
  /** Requests in each twelfth of the range, oldest first. */
  slots: Array<number>
  /** Failed requests in each twelfth of the range. */
  failures: Array<number>
}

interface TrackedRequest {
  time: number
  model?: string
  evidence: Evidence
}

interface Call {
  time: number
  model: string
  totalInput: number
  cacheRead: number
}

interface ReadPosition {
  offset: number
  /** The start of an entry whose end was not written yet. */
  rest: string
}

const dayMs = 24 * 60 * 60 * 1000
const historyDays = 3
export const slotCount = 12
const blockBytes = 256 * 1024
// A debug log can hold gigabytes a day. A larger file is read from this far before its end, so a
// start stays short and the oldest requests of such a day are missing.
const maxReadBytes = 64 * 1024 * 1024

const requestIdPattern = / request_id=(\S+)/
const upstreamModelPattern = / upstream_model=(\S+)/

const startOfDay = (date: Date, daysBefore = 0): Date =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysBefore)

export class RequestHistory {
  private readonly requests = new Map<string, TrackedRequest>()
  private calls: Array<Call> = []
  private readonly positions = new Map<string, ReadPosition>()
  private lastRead: Date | undefined
  // One copy of each model ID. A piece of a log block would keep the whole block in memory.
  private readonly modelIds = new Map<string, string>()

  /**
   * Reads what was logged since the last update; the first one reads the last three days. Resolves
   * false when nothing was added, so that a quiet relay does no further work.
   */
  async update(now: Date): Promise<boolean> {
    const firstDay = this.lastRead === undefined ? startOfDay(now, historyDays - 1) : startOfDay(this.lastRead)
    const files: Array<string> = []
    // Entries go to the file of their local day, so the day before may have grown since as well.
    for (let day = firstDay; day <= now; day = startOfDay(day, -1)) {
      files.push(getLogPath(day))
    }

    let grew = false
    for (const file of files) {
      grew = await this.readNew(file) || grew
    }

    for (const file of this.positions.keys()) {
      if (!files.includes(file)) {
        this.positions.delete(file)
      }
    }

    this.lastRead = now
    this.forget(now.getTime() - historyDays * dayMs)
    return grew
  }

  /** Every model with a request or a call from `since` to `until`, in the order they were first seen. */
  summarize(since: Date, until: Date): Array<ModelActivity> {
    const start = since.getTime()
    const length = until.getTime() - start
    const inRange = (time: number): boolean => time >= start && time <= until.getTime()
    const rows = new Map<string | undefined, ModelActivity & { input: number; cached: number }>()
    const rowOf = (model: string | undefined) => {
      let row = rows.get(model)
      if (row === undefined) {
        row = { model, requests: 0, failed: 0, cacheRate: null, slots: Array(slotCount).fill(0), failures: Array(slotCount).fill(0), input: 0, cached: 0 }
        rows.set(model, row)
      }

      return row
    }

    for (const { time, model, evidence } of this.requests.values()) {
      if (evidence.status === undefined || !inRange(time)) {
        continue
      }

      const row = rowOf(model)
      const slot = Math.min(slotCount - 1, Math.floor((time - start) / length * slotCount))
      row.requests++
      row.slots[slot]++
      if (failureCause(evidence)) {
        row.failed++
        row.failures[slot]++
      }
    }

    for (const call of this.calls) {
      if (inRange(call.time)) {
        const row = rowOf(call.model)
        row.input += call.totalInput
        row.cached += call.cacheRead
      }
    }

    return [...rows.values()].map(({ input, cached, ...row }) => ({ ...row, cacheRate: input > 0 ? cached / input : null }))
  }

  private async readNew(file: string): Promise<boolean> {
    const handle = await fs.open(file, logReadFlags).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return undefined
      }

      throw error
    })
    if (handle === undefined) {
      return false
    }

    try {
      const stat = await handle.stat()
      if (!stat.isFile()) {
        throw new Error("The log is not a regular file")
      }

      let position = this.positions.get(file)
      // A file shorter than what was read is a new one or was emptied.
      if (position === undefined || stat.size < position.offset) {
        position = { offset: Math.max(0, stat.size - maxReadBytes), rest: "" }
        this.positions.set(file, position)
      }

      if (position.offset === stat.size) {
        return false
      }

      const block = Buffer.alloc(Math.min(blockBytes, stat.size - position.offset))
      while (position.offset < stat.size) {
        const { bytesRead } = await handle.read(block, 0, Math.min(block.length, stat.size - position.offset), position.offset)
        if (bytesRead === 0) {
          break
        }

        position.offset += bytesRead
        // Every text matched here is ASCII, and latin1 cannot split a character between two blocks.
        const lines = (position.rest + block.toString("latin1", 0, bytesRead)).split("\n")
        position.rest = flatText(lines.pop()!)
        for (const line of lines) {
          this.addLine(line)
        }
      }

      return true
    } finally {
      await handle.close()
    }
  }

  private addLine(line: string): void {
    const [, time, id, message] = entryPattern.exec(line) ?? []
    if (time === undefined) {
      return
    }

    // The translated chat route names the model before the request, so its entry has no leading ID.
    if (line.includes(" Model request ")) {
      const requestId = requestIdPattern.exec(line)?.[1]
      const model = upstreamModelPattern.exec(line)?.[1]
      if (requestId !== undefined && model !== undefined) {
        this.track(requestId, time).model ??= this.modelId(model)
      }

      return
    }

    if (id === undefined) {
      return
    }

    const call = parseCompletionLine(line)
    if (call !== undefined) {
      if (call.cacheReadTokens !== undefined) {
        this.calls.push({
          time: call.timestamp.getTime(),
          model: this.modelId(call.model),
          totalInput: totalInputOf(call, call.cacheReadTokens),
          cacheRead: call.cacheReadTokens,
        })
      }

      return
    }

    const request = this.track(id, time)
    const hadStatus = request.evidence.status !== undefined
    addEvidence(request.evidence, message)
    // The error's text only tells failures apart, and would keep its log block in memory.
    delete request.evidence.error
    if (!hadStatus && request.evidence.status !== undefined) {
      request.time = Date.parse(time)
    }
  }

  private track(id: string, time: string): TrackedRequest {
    let request = this.requests.get(id)
    if (request === undefined) {
      request = { time: Date.parse(time), evidence: {} }
      this.requests.set(flatText(id), request)
    }

    return request
  }

  private modelId(text: string): string {
    let id = this.modelIds.get(text)
    if (id === undefined) {
      id = flatText(terminalText(text))
      this.modelIds.set(flatText(text), id)
    }

    return id
  }

  private forget(before: number): void {
    for (const [id, request] of this.requests) {
      // An entry of another route, such as a model list, never gets a status here. An open request
      // does within the day.
      if (request.time < before || (request.evidence.status === undefined && request.time < before + (historyDays - 1) * dayMs)) {
        this.requests.delete(id)
      }
    }

    this.calls = this.calls.filter((call) => call.time >= before)
  }
}

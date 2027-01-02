// Counts the last hour's client requests and their failures for `status`, from the relay's own log.
import fs from "node:fs/promises"

import { getLogPath } from "~/lib/paths"

export type FailureCause = "network" | "upstream5xx" | "rateLimit" | "refused" | "other"

export interface RecentRequests {
  requests: number
  failed: number
  causes: Record<FailureCause, number>
}

// What the log says about one request. Entries are read newest first, so the first upstream answer
// seen is the last one the request got. request-history.ts reads them oldest first and uses only
// whether a request failed, which does not depend on the order.
export interface Evidence {
  // The HTTP status the client got; absent for a request that was not to a message route.
  status?: number
  error?: string
  // The status Copilot answered with, or "failed" when no answer came.
  upstream?: number | "failed"
  broken?: boolean
  clientLeft?: boolean
}

const windowMs = 60 * 60 * 1000
const blockBytes = 256 * 1024
/** Opens a log for reading, and never a link or a pipe in its place. */
export const logReadFlags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)

export const entryPattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \w+ (?:request_id=(\S+) (.*))?/
const summaryPattern = /^POST \/v1\/(?:messages|responses) -> (\d{3}) \d+ms(?: error="(.*))?/
const upstreamPattern = /^(?:upstream failed|return from upstream) method=\S+ path=\S+(?: status=(\d{3}))?/
const outcomePattern = /^request outcome http_status=\S+ body=(\S+) (.*)/
const streamErrorPattern = /^Error during Claude stream request: (.{0,200})/

export const addEvidence = (evidence: Evidence, message: string): void => {
  const summary = summaryPattern.exec(message)
  if (summary) {
    evidence.status = Number(summary[1])
    evidence.error ??= summary[2]
    return
  }

  const upstream = upstreamPattern.exec(message)
  if (upstream) {
    evidence.upstream ??= upstream[1] === undefined ? "failed" : Number(upstream[1])
    return
  }

  const streamError = streamErrorPattern.exec(message)
  if (streamError) {
    evidence.broken = true
    evidence.error = streamError[1]
    return
  }

  const outcome = outcomePattern.exec(message)
  if (outcome) {
    const [, body, fields] = outcome
    evidence.clientLeft = body === "cancelled"
    // terminal=unknown alone is no failure: a complete reply too large for the observer logs it too.
    evidence.broken ||= body === "error" || /\b(?:response_status=(?:failed|cancelled)|error=)/.test(fields)
    // A Codex stream has no entry of its own for its error; the HTTP client's is a TypeError.
    evidence.error ??= body === "error" && fields.includes("error=TypeError") ? "TypeError: terminated" : undefined
  }
}

/** Why a request failed, or undefined when it did not. */
export const failureCause = ({ status = 0, error = "", upstream, broken, clientLeft }: Evidence): FailureCause | undefined => {
  if (status === 499 || clientLeft || (status < 400 && !broken)) {
    return undefined
  }

  if (error.includes("timed out after")) {
    return "other"
  }

  if (upstream === "failed" || /Could not reach Copilot|TypeError: (?:fetch failed|terminated)/.test(error)) {
    return "network"
  }

  // The model catalog is fetched without the request's ID, so only this text tells its answer apart.
  const answered = upstream ?? (error.startsWith("Failed to validate upstream models") ? status : 200)
  if (answered === 429) {
    return "rateLimit"
  }

  if (answered >= 500) {
    return "upstream5xx"
  }

  return answered < 400 && status >= 400 && status < 500 ? "refused" : "other"
}

/**
 * Reads one log from its end, a block at a time, and stops at the first entry before `since`, so
 * only the last hour of a large file is read. False when an entry before `since` was reached.
 *
 * shortcut: every entry of that hour is read, however many; a debug log can hold hundreds of MB in
 * one hour, and then needs a byte limit here.
 */
const readBackwards = async (file: string, since: string, requests: Map<string, Evidence>): Promise<boolean> => {
  const handle = await fs.open(file, logReadFlags)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) {
      throw new Error("The log is not a regular file")
    }

    const block = Buffer.alloc(blockBytes)
    let position = stat.size
    let rest = ""
    while (position > 0) {
      const length = Math.min(blockBytes, position)
      position -= length
      const { bytesRead } = await handle.read(block, 0, length, position)
      // Every text matched here is ASCII, and latin1 cannot split a character between two blocks.
      const lines = (block.toString("latin1", 0, bytesRead) + rest).split("\n")
      // The first line may begin in the block before this one.
      rest = position > 0 ? lines.shift()! : ""
      for (const line of lines.reverse()) {
        const [, time, id, message] = entryPattern.exec(line) ?? []
        if (time !== undefined && time < since) {
          return false
        }

        if (id !== undefined) {
          const evidence = requests.get(id) ?? {}
          requests.set(id, evidence)
          addEvidence(evidence, message)
        }
      }
    }

    return true
  } finally {
    await handle.close()
  }
}

/** Null when no log could be read, which is not the same as an hour without requests. */
export const readRecentRequests = async (now = new Date()): Promise<RecentRequests | null> => {
  const since = new Date(now.getTime() - windowMs)
  const requests = new Map<string, Evidence>()
  let read = false
  // Entries go to the file of their local day, so an hour that crosses midnight is in two files.
  for (const file of new Set([getLogPath(now), getLogPath(since)])) {
    try {
      const more = await readBackwards(file, since.toISOString(), requests)
      read = true
      if (!more) {
        break
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return null
      }
    }
  }

  if (!read) {
    return null
  }

  const recent: RecentRequests = {
    requests: 0,
    failed: 0,
    causes: { network: 0, upstream5xx: 0, rateLimit: 0, refused: 0, other: 0 },
  }
  for (const evidence of requests.values()) {
    if (evidence.status === undefined) {
      continue
    }

    recent.requests++
    const cause = failureCause(evidence)
    if (cause) {
      recent.failed++
      recent.causes[cause]++
    }
  }

  return recent
}

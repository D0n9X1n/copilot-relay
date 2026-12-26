import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import fs, { type FileHandle } from "node:fs/promises"
import type { Stats } from "node:fs"
import path from "node:path"

import type { CopilotModelCatalog, ModelPrice } from "~/copilot/models"
import { parseCompletionLine } from "./cache-report"
import { claudeUpstreamPolicy, type ProxyConfig } from "./config"
import { connectionFailureDelivery, type ConnectionFailureDelivery } from "./connection-failure"
import { createUpstreamDeadline } from "./deadline"
import { sameFile, sameOpenedFile } from "./file-identity"
import { log, registerLogSecret } from "./log"
import { defaultModelRouting } from "./models"
import { formatLogDate, paths } from "./paths"
import { routingGeneration, type RuntimeState } from "./state"
import { estimateCostUsd, recordUsage } from "./usage-totals"
import { appVersion } from "./version"

const headerNames = new Set([
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "claude-beta",
  "x-request-id",
  "x-github-request-id",
  "x-copilot-service-request-id",
  "retry-after",
])
const maxQueuedBytes = 8 * 1024 * 1024
// How much a failure capture may keep in memory before it writes that to disk. Requests are bounded
// by the shared limit alone, because the relay holds what it sends for a retry anyway.
const maxHeldResponseBytes = 256 * 1024
const maxHeldBytes = 16 * 1024 * 1024
let heldBytes = 0 // By all requests together, until dropped or until their write has ended.
// Capture directories still being written; the retention sweep skips them.
const activeCaptures = new Set<string>()
const traceContext = new AsyncLocalStorage<RequestTrace>()
const transportContext = new AsyncLocalStorage<RecordedTransport>()
const traceObserver = new AsyncLocalStorage<(trace: RequestTrace) => void>()
const responseExchanges = new WeakMap<Response, CapturedExchange>()
const pendingCaptures = new Set<RequestTrace>()
// No implicit sweep before a serving command initializes its configured retention.
let captureRetentionDays: number | undefined
let nextCleanupAt = 0
let pendingCleanup: Promise<void> = Promise.resolve()

// For shutdown. A request that has not ended may never do so, so what it holds is written first.
export const flushCaptures = async (): Promise<void> => {
  for (const trace of pendingCaptures) {
    trace.writeSoon()
  }

  await pendingCleanup
  while (pendingCaptures.size) {
    await Promise.all([...pendingCaptures].map((trace) => trace.finished))
  }
}

export const markDiscardedResponse = (response: Response): void => {
  const exchange = responseExchanges.get(response)
  if (exchange) {
    exchange.discarded = true
  }
}

const credentialPattern = /(?:gh[pousr]_|github_pat_|sk-|eyJ)[A-Za-z0-9_-]+/
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

// Node defines no O_NOFOLLOW on Windows.
const noFollow = process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW

// safeValue and errorName pass on a value read from a body or an error only when it is a short
// plain identifier with no known credential prefix, or one of a few standard error names (any
// other error becomes "Error"). safeValue does not know the registered credentials, so it alone
// does not make a value safe to record: the capture's metadataValue also rejects any value that
// contains one.
const safeValue = (value: unknown): string | undefined =>
  typeof value === "string"
  && /^[A-Za-z0-9_.:/[\]-]{1,160}$/.test(value)
  && !/(?:gh[pousr]_|github_pat_|sk-|eyJ)[A-Za-z0-9_-]+/.test(value)
    ? value
    : undefined
const errorName = (error: unknown): string =>
  error instanceof Error && ["AbortError", "TimeoutError", "TypeError", "SyntaxError"].includes(error.name)
    ? error.name
    : "Error"
const record = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type BodyState = "pending" | "complete" | "cancelled" | "error" | "absent"

export interface CapturedBody {
  file: string
  bytes: number
  chunks: number[]
  state: BodyState
  error?: string
}

// Body bytes that still have to be written, as the relay received or sent them, never a copy.
interface UnwrittenChunk {
  body: CapturedBody
  data: Uint8Array | string
  bytes: number
}

const releaseChunks = (chunks: UnwrittenChunk[]): void => {
  heldBytes -= chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)
}

export interface CapturedExchange {
  order: number
  method: string
  path: string
  upstreamRequestId: string
  requestHeaders: Record<string, string>
  request: CapturedBody
  response?: CapturedBody
  status?: number
  responseHeaders?: Record<string, string>
  error?: string
  // For a failed connection: whether Copilot can have received the request, which decides the retry.
  delivery?: ConnectionFailureDelivery
  outcome?: Record<string, unknown>
  discarded?: boolean
}

export interface CaptureManifest {
  format: 2
  relayVersion: string
  requestId: string
  method: string
  path: string
  headers: Record<string, string>
  startedAt: string
  ownerPid?: number
  captureState: "pending" | "complete" | "incomplete"
  captureError?: string
  handlerSettled: boolean
  request: CapturedBody
  response?: CapturedBody
  status?: number
  responseHeaders?: Record<string, string>
  exchanges: CapturedExchange[]
  refreshes: Array<{ order: number; outcome: "success" | "failure" | "cancelled"; error?: string }>
  abort?: { exchange: number; upstreamBytes: number; clientBytes: number; error: string }
  config: {
    host: string
    port: number
    upstreamTimeoutMs: number
    vsCodeVersion: string
    webSearchBackend?: string
    claudeUpstreamApi?: string
  }
  runtime: Omit<RuntimeState, "modelCatalog" | "modelRouting" | "upstreamBaseUrl"> & {
    selectedModelIds: readonly string[]
    models?: Array<[string, unknown]>
    catalogCurrent?: boolean
    // How old the catalog was when the request arrived, for one the relay fetched; replay rebuilds
    // it that old, so a missing model is rediscovered, or trusted, as it was at capture time.
    catalogAgeMs?: number
  }
  outcome?: Record<string, unknown>
  // Counts and labels for diagnosing the request, never content: the history shape the route
  // recorded and, for the upstream pass in `exchange`, reply lengths and what became of a
  // reasoning signature. `refusal_category` appears only for a refused request.
  diagnostics?: Record<string, number | string>
}

export interface RecordedRequest {
  outboundModel?: string
  method: string
  path: string
  headers: NonNullable<RequestInit["headers"]>
  body?: string
  upstreamRequestId: string
  signal?: AbortSignal
}

export interface RequestDiagnostic {
  requestId: string
  status?: number
  responseState?: BodyState
  stopReason?: string
  reportedModel?: string
  terminal: boolean
  failure?: "local-validation" | "invalid-tool-input" | "internal-error"
  capture: { state: "off" | "pending" | "complete" | "incomplete" | "failed" }
  exchanges: Array<{
    order: number
    path: string
    upstreamRequestId?: string
    providerRequestId?: string
    messageId?: string
    model?: string
    status?: number
    responseState?: BodyState
    finishReason?: string
    stopReason?: string
    responseStatus?: string
    refusalCategory?: string
    incompleteReason?: string
    error?: string
    discarded: boolean
  }>
  refreshes: Array<"success" | "failure" | "cancelled">
}

interface RecordedTransport {
  fetch: (request: RecordedRequest) => Promise<Response>
  refresh: () => Promise<void>
  requestId?: string
}

export const withTraceObserver = <T>(observe: (trace: RequestTrace) => void, run: () => T): T =>
  traceObserver.run(observe, run)

export const getReplayRequestId = (): string | undefined => {
  // Reuse only the validated internal replay identity; never trust a client's request-ID header.
  const id = transportContext.getStore()?.requestId
  return id && uuidPattern.test(id) ? id : undefined
}

export const withRecordedTransport = <T>(transport: RecordedTransport, run: () => T): T => transportContext.run(transport, run)
export const withRequestTrace = <T>(trace: RequestTrace, run: () => T): T => traceContext.run(trace, run)
export const getRequestTrace = (): RequestTrace | undefined => traceContext.getStore()
export const isReplayTransport = (): boolean => transportContext.getStore() !== undefined

const unwrapResponse = (payload: Record<string, any>): Record<string, any> => {
  if (record(payload.response)) {
    return payload.response
  }

  if (record(payload.message)) {
    return payload.message
  }

  return payload
}

const findUsage = (payload: Record<string, any>, response: Record<string, any>): Record<string, any> | undefined => {
  if (record(payload.usage)) {
    return payload.usage
  }

  if (record(response.usage)) {
    return response.usage
  }

  return undefined
}

// The upstream paths that generate a reply, as opposed to a model catalog or a token exchange.
const generationPaths = ["/chat/completions", "/responses", "/v1/messages"]
// The reply protocols OutcomeObserver counts. A Responses reply's counts would read as zero.
const countedPaths = ["/chat/completions", "/v1/messages"]

const textLength = (value: unknown): number => typeof value === "string" ? value.length : 0
const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0
const refusalContent = (content: unknown): boolean => record(content) && content.type === "refusal"
const refusalItem = (item: unknown): boolean => record(item)
  && (refusalContent(item) || Array.isArray(item.content) && item.content.some(refusalContent))

class OutcomeObserver {
  private decoder = new TextDecoder()
  private pending = ""
  private overflow = false
  readonly fields: Record<string, unknown> = {}
  failure = false
  indeterminate = false
  // Set by a refusal signal alone, unlike `failure`, which search errors and cancellations also set.
  refused = false
  // Reply lengths and a count of reasoning signatures, kept apart from `fields` so routine log
  // entries and outcomes stay as they were.
  readonly counts = { reasoningChars: 0, textChars: 0, signatures: 0 }

  private readonly sse: boolean
  private readonly metadataValue: (value: unknown) => string | undefined

  constructor(sse: boolean, metadataValue = safeValue) {
    this.sse = sse
    this.metadataValue = metadataValue
  }

  // Holds at most 2 * 1024 * 1024 characters: the whole body for JSON, or one line at a time for
  // SSE. A body or line past that is skipped rather than parsed, so memory stays bounded.
  push(bytes: Uint8Array): void {
    const text = this.decoder.decode(bytes, { stream: true })
    if (!this.sse) {
      if (this.pending.length + text.length <= 2 * 1024 * 1024) {
        this.pending += text
      } else {
        this.overflow = true
        this.indeterminate = true
      }

      return
    }

    // Each part runs through one line break, kept on the part, or to the end of the chunk.
    for (let start = 0; start < text.length;) {
      const lineEnd = text.indexOf("\n", start)
      const end = lineEnd === -1 ? text.length : lineEnd + 1
      const part = text.slice(start, end)
      start = end
      if (this.pending.length + part.length <= 2 * 1024 * 1024 && !this.overflow) {
        this.pending += part
      } else {
        this.overflow = true
        this.indeterminate = true
      }

      if (part.endsWith("\n")) {
        if (!this.overflow && this.pending.startsWith("data:")) {
          this.parse(this.pending.slice(5).trim())
        }

        this.pending = ""
        this.overflow = false
      }
    }
  }

  finish(): void {
    if (!this.overflow && this.pending && (!this.sse || this.pending.startsWith("data:"))) {
      this.parse(this.sse ? this.pending.slice(5).trim() : this.pending)
    }

    this.pending = ""
  }

  private parse(text: string): void {
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      if (text !== "[DONE]") {
        this.indeterminate = true
      }

      return
    }

    if (!record(payload)) {
      this.indeterminate = true
      return
    }

    const value = unwrapResponse(payload)
    const id = this.metadataValue(value.id)
    if (id) {
      this.fields.message_id = id
    }

    const model = this.metadataValue(value.model)
    if (model) {
      this.fields.model = model
    }

    // Every choice counts: a refusal in any of them reaches the client, so content_filter wins, and a
    // refusal an earlier chunk reported stays the terminal reason.
    const choices = Array.isArray(value.choices) ? value.choices.filter(record) : []
    const finishes = choices
      .map((entry) => this.metadataValue(entry.finish_reason))
      .filter((reason): reason is string => reason !== undefined && ["stop", "length", "tool_calls", "content_filter"].includes(reason))
    const finish = finishes.includes("content_filter") ? "content_filter" : finishes[0]
    if (finish) {
      if (this.fields.finish_reason !== "content_filter") {
        this.fields.finish_reason = finish
      }

      this.fields.terminal = true
    }

    const choiceRefused = choices.some((entry) => nonEmpty(entry.message?.refusal) || nonEmpty(entry.delta?.refusal))

    const delta = record(payload.delta) ? payload.delta : undefined
    const stop = this.metadataValue(delta?.stop_reason ?? value.stop_reason)
    if (stop && ["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal"].includes(stop)) {
      this.fields.stop_reason = stop
      this.fields.terminal = true
    }

    const status = safeValue(value.status)
    if (status && ["completed", "failed", "cancelled", "incomplete"].includes(status)) {
      this.fields.response_status = status
      this.fields.terminal = true
    }

    const category = this.metadataValue((delta?.stop_details ?? value.stop_details)?.category)
    if (category) {
      this.fields.refusal_category = ["cyber", "bio", "reasoning_extraction", "general_harms", "frontier_llm"].includes(category) ? category : "unknown"
    }

    const incomplete = this.metadataValue(value.incomplete_details?.reason)
    if (incomplete) {
      this.fields.incomplete_reason = ["max_output_tokens", "content_filter"].includes(incomplete) ? incomplete : "unknown"
    }

    if (payload.type === "error" || record(payload.error)) {
      this.fields.error = "upstream_error"
    }

    // Inspect only protocol fields, never text patterns in user/model content. Flags latch even
    // when a later completion replaces the routine outcome fields.
    const failedContent = (content: unknown): boolean => {
      if (!record(content)) {
        return false
      }

      return refusalContent(content)
        || content.type === "web_search_tool_result_error"
        || content.type === "web_search_tool_result" && record(content.content)
          && content.content.type === "web_search_tool_result_error"
    }

    const failedItem = (item: unknown): boolean => record(item)
      && (failedContent(item) || Array.isArray(item.content) && item.content.some(failedContent))
    this.failure ||= finish === "content_filter"
      || stop === "refusal"
      || category !== undefined
      || status === "failed" || status === "cancelled"
      || status === "incomplete" && incomplete !== "max_output_tokens"
      || incomplete === "content_filter"
      || payload.type === "error" || record(payload.error) || record(value.error)
      || ["response.refusal.delta", "response.refusal.done", "response.failed", "response.cancelled"].includes(payload.type)
      || choiceRefused
      || Array.isArray(value.output) && value.output.some(failedItem)
      || Array.isArray(value.content) && value.content.some(failedContent)
      || failedContent(payload.content_block) || failedContent(payload.part) || failedItem(payload.item)
    this.refused ||= finish === "content_filter"
      || stop === "refusal"
      || category !== undefined
      || incomplete === "content_filter"
      || ["response.refusal.delta", "response.refusal.done"].includes(payload.type)
      || choiceRefused
      || Array.isArray(value.output) && value.output.some(refusalItem)
      || Array.isArray(value.content) && value.content.some(refusalContent)
      || refusalContent(payload.content_block) || refusalContent(payload.part) || refusalItem(payload.item)
    this.countReply(payload, value)

    // Counts are recorded under their Messages names but copied as reported, not normalized:
    // Chat Completions prompt_tokens and Responses input_tokens include cached input, while
    // Messages input_tokens excludes it, so recorded input_tokens differ in meaning by protocol.
    const usage = findUsage(payload, value)
    if (usage) {
      for (const [target, input] of [
        ["input_tokens", usage.input_tokens ?? usage.prompt_tokens],
        ["output_tokens", usage.output_tokens ?? usage.completion_tokens],
        [
          "cache_read_input_tokens",
          usage.cache_read_input_tokens
            ?? usage.prompt_tokens_details?.cached_tokens
            ?? usage.input_tokens_details?.cached_tokens,
        ],
        ["cache_creation_input_tokens", usage.cache_creation_input_tokens],
      ] as const) {
        if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) {
          this.fields[target] = input
        }
      }
    }
  }

  // Chat replies carry reasoning_text, content and reasoning_opaque in every choice; Messages replies
  // carry thinking and text in blocks and their deltas. Responses replies are not counted.
  private countReply(payload: Record<string, any>, value: Record<string, any>): void {
    for (const choice of Array.isArray(value.choices) ? value.choices : []) {
      for (const part of record(choice) ? [choice.delta, choice.message] : []) {
        if (!record(part)) {
          continue
        }

        this.counts.reasoningChars += textLength(part.reasoning_text ?? part.reasoning_content)
        this.counts.textChars += textLength(part.content)
        if (nonEmpty(part.reasoning_opaque)) {
          this.counts.signatures++
        }
      }
    }

    // A stream sends each block in its start event and its deltas; a complete reply holds them all.
    if (payload.type === "content_block_start") {
      this.countBlock(payload.content_block)
    } else if (payload.type === "content_block_delta") {
      this.countBlock(payload.delta)
    } else if (!this.sse && Array.isArray(value.content)) {
      for (const block of value.content) {
        this.countBlock(block)
      }
    }
  }

  private countBlock(block: unknown): void {
    if (!record(block)) {
      return
    }

    this.counts.reasoningChars += textLength(block.thinking)
    this.counts.textChars += textLength(block.text)
    if (nonEmpty(block.signature) || block.type === "redacted_thinking" && nonEmpty(block.data)) {
      this.counts.signatures++
    }
  }
}

// What became of a reasoning signature the upstream reply carried, judged by what the client got.
const signatureFate = (upstream: OutcomeObserver, client: OutcomeObserver): string => {
  if (upstream.counts.signatures === 0) {
    return "absent"
  }

  return client.counts.signatures > 0 ? "forwarded" : "dropped"
}

// The diagnostics a refusal entry prints after the upstream fields, in this order.
const refusalDiagnosticKeys = [
  "reasoning_chars",
  "text_chars",
  "reasoning_signature",
  "thinking_history",
  "thinking_unsigned",
  "thinking_replay",
  "thinking_replay_chars",
  "assistant_text_chars",
  "prior_refusals",
]

const emptyBody = (file: string, state: BodyState = "pending"): CapturedBody => ({
  file,
  bytes: 0,
  chunks: [],
  state,
})

const checkedDirectory = async (directory: string, expected?: Stats): Promise<Stats> => {
  const stat = await fs.lstat(directory)
  if (
    !stat.isDirectory()
    || stat.isSymbolicLink()
    || expected && !sameFile(expected, stat)
  ) {
    throw new Error("Unsafe capture directory.")
  }

  return stat
}

// At once, not in turn: each await waits for a turn of the event loop, which is slow under load.
const checkDirectories = async (directories: Map<string, Stats>): Promise<void> => {
  await Promise.all([...directories].map(([directory, observed]) => checkedDirectory(directory, observed)))
}

const privateDirectory = async (directory: string): Promise<Stats> => {
  await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") {
      throw error
    }
  })

  const observed = await checkedDirectory(directory)

  // Windows has no O_NOFOLLOW and no POSIX mode bits, so the lstat check is all it gets.
  if (process.platform === "win32") {
    return observed
  }

  const handle = await fs.open(directory, fs.constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    if (!opened.isDirectory() || !sameOpenedFile(observed, opened)) {
      throw new Error("Capture directory changed.")
    }

    await handle.chmod(0o700)
    return opened
  } finally {
    await handle.close()
  }
}

// Makes a new file's name in the directory survive a power loss too. Windows cannot open a directory
// for this, and some file systems refuse it.
const syncDirectory = async (directory: string): Promise<void> => {
  if (process.platform === "win32") {
    return
  }

  const handle = await fs.open(directory, fs.constants.O_RDONLY | noFollow)
  try {
    await handle.sync()
  } catch (error) {
    if (!["EINVAL", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw error
    }
  } finally {
    await handle.close()
  }
}

const createPrivateFile = async (file: string): Promise<FileHandle> => {
  // O_EXCL: the file must be new, so an existing file or link at this path makes the open fail.
  const handle = await fs.open(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
    0o600,
  )
  try {
    const opened = await handle.stat()
    const current = await fs.lstat(file)
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || current.isSymbolicLink()
      || !sameOpenedFile(opened, current)
    ) {
      throw new Error("Unsafe capture file.")
    }

    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

export class RequestTrace {
  readonly manifest: CaptureManifest
  captureDirectory?: string
  readonly finished: Promise<void>
  readonly controller = new AbortController()
  readonly signal: AbortSignal
  // The request's upstream deadline. It covers every Copilot call the request makes and never aborts
  // the trace itself, so the route still delivers its own timeout error. Released when the client
  // response settles, not when capture writes finish.
  upstreamDeadline: AbortSignal | undefined
  private releaseDeadline: () => void = () => {}
  private resolveFinished!: () => void
  private queue: Promise<void> = Promise.resolve()
  // "held" until the capture directory is made. A full capture makes it at once and writes chunks as
  // they arrive. A failure capture makes it only when the request fails, ends unclearly or holds too
  // much, so a request that succeeds normally never touches the disk.
  private recording: "off" | "held" | "disk" = "off"
  private writing = false
  private unwritten: UnwrittenChunk[] = []
  private unwrittenBytes = 0
  private unwrittenResponseBytes = 0
  private catalog?: CopilotModelCatalog
  private sequence = 0
  private openFiles = new Map<string, FileHandle>()
  private directories = new Map<string, Stats>()
  private metadataStat?: Stats
  private files = new Map<string, Stats>()
  private cancelling = new Set<Promise<void>>()
  private abortBodies = new Set<() => void>()
  private upstreamBodies = new Set<() => void>()
  private clientSettled = false
  private finalizing = false
  private deferredHandler = false
  private removeAbort?: () => void
  private readonly credentials = new Set<string>()
  private captureRequested: boolean | "failures" = false
  private notRetained = false
  private observedFailure = false
  private observedIndeterminate = false
  private handlerError = false
  private finishedSettling = false
  private failure?: RequestDiagnostic["failure"]
  private requestShape?: Record<string, number | string>
  private session?: string
  private clientObserver?: OutcomeObserver
  private readonly exchangeObservers = new WeakMap<CapturedExchange, OutcomeObserver>()

  recordFailure(failure: NonNullable<RequestDiagnostic["failure"]>): void {
    this.failure = failure
  }

  // The client's own session identifier, whatever its shape. Only a short one-way hash of it is kept,
  // for the completion entries that `usage --by session` reads; it is never sent anywhere.
  recordSession(id: unknown): void {
    if (typeof id === "string" && id !== "") {
      this.session = createHash("sha256").update(id).digest("hex").slice(0, 8)
    }
  }

  // The route's counts and labels for the request's history. Only whole numbers and plain
  // identifiers are kept, so nothing from the conversation can reach a log entry or meta.json.
  recordRequestShape(shape: object): void {
    const kept: Record<string, number | string> = {}
    for (const [key, value] of Object.entries(shape)) {
      if (!/^[a-z_]{1,40}$/.test(key)) {
        continue
      }

      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        kept[key] = value
      } else if (this.metadataValue(value) !== undefined) {
        kept[key] = value as string
      }
    }

    this.requestShape = kept
  }

  private diagnosticCaptureState(): RequestDiagnostic["capture"]["state"] {
    if (!this.captureRequested || this.notRetained) {
      return "off"
    }

    if (this.recording === "off" && !this.captureDirectory) {
      return "failed"
    }

    if (!this.finishedSettling) {
      return "pending"
    }

    return this.manifest.captureState === "complete" ? "complete" : "incomplete"
  }

  diagnosticSnapshot(): RequestDiagnostic {
    // The in-memory manifest is replay data, not a disclosure-safe CLI object.
    const known = (value: unknown, choices: string[]): string | undefined =>
      typeof value === "string" && choices.includes(value) ? value : undefined
    const id = (value: unknown): string | undefined => {
      const text = this.metadataValue(value)
      return text && /^[A-Za-z0-9_.:-]{1,160}$/.test(text) ? text : undefined
    }

    const modelId = (value: unknown): string | undefined => {
      const text = this.metadataValue(value)
      return text && /^[A-Za-z0-9_.\[\]-]{1,128}$/.test(text) ? text : undefined
    }

    const bodyState = (value: unknown): BodyState | undefined =>
      known(value, ["pending", "complete", "cancelled", "error", "absent"]) as BodyState | undefined
    const status = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
    const stopReasons = ["end_turn", "stop_sequence", "tool_use", "pause_turn", "refusal", "max_tokens"]

    return {
      requestId: this.requestId,
      status: status(this.manifest.status),
      responseState: bodyState(this.manifest.response?.state),
      stopReason: known(this.manifest.outcome?.stop_reason, stopReasons),
      reportedModel: modelId(this.manifest.outcome?.model),
      terminal: this.manifest.outcome?.terminal === true,
      failure: this.failure,
      capture: { state: this.diagnosticCaptureState() },
      exchanges: this.manifest.exchanges.map((exchange) => ({
        order: exchange.order,
        path: known(exchange.path, ["/models", "/chat/completions", "/responses", "/v1/messages"]) ?? "unknown",
        upstreamRequestId: id(exchange.upstreamRequestId),
        providerRequestId: ["x-copilot-service-request-id", "x-github-request-id", "x-request-id"]
          .map((key) => id(exchange.responseHeaders?.[key]))
          .find(Boolean),
        messageId: id(exchange.outcome?.message_id),
        model: modelId(exchange.outcome?.model),
        status: status(exchange.status),
        responseState: bodyState(exchange.response?.state),
        finishReason: known(exchange.outcome?.finish_reason, ["stop", "length", "tool_calls", "content_filter"]),
        stopReason: known(exchange.outcome?.stop_reason, stopReasons),
        responseStatus: known(exchange.outcome?.response_status, ["completed", "failed", "cancelled", "incomplete"]),
        refusalCategory: known(exchange.outcome?.refusal_category, ["cyber", "bio", "reasoning_extraction", "general_harms", "frontier_llm", "unknown"]),
        incompleteReason: known(exchange.outcome?.incomplete_reason, ["max_output_tokens", "content_filter", "unknown"]),
        error: known(exchange.error ?? exchange.response?.error, ["AbortError", "TimeoutError", "TypeError", "SyntaxError", "Error"]),
        discarded: exchange.discarded === true,
      })),
      refreshes: this.manifest.refreshes.map((refresh) => refresh.outcome),
    }
  }

  protectCredential(value: string | undefined): void {
    if (value) {
      this.credentials.add(value)
    }

    registerLogSecret(value)
  }

  private containsCredential(value: string): boolean {
    return credentialPattern.test(value) || [...this.credentials].some((secret) => value.includes(secret))
  }

  private readonly metadataValue = (value: unknown): string | undefined => {
    const text = safeValue(value)
    return text && !this.containsCredential(text) ? text : undefined
  }

  // Only allowlisted headers are recorded (never authorization or an API key), and only when they
  // are short and hold no credential.
  private safeHeaders(headers: NonNullable<RequestInit["headers"]>): Record<string, string> {
    return Object.fromEntries(
      [...new Headers(headers)].filter(
        ([key, value]) => headerNames.has(key) && value.length <= 16384 && !this.containsCredential(value),
      ),
    )
  }

  private serializeManifest(): string {
    let omitted = false
    const serialized = JSON.stringify(this.manifest, (_key, value: unknown) => {
      if (typeof value !== "string" || !this.containsCredential(value)) {
        return value
      }

      omitted = true
      return "[redacted]"
    })

    if (!omitted) {
      return serialized
    }

    // With a value redacted, the manifest is no longer a full record of the request.
    this.manifest.captureError = "sensitive_metadata_omitted"
    this.manifest.captureState = "incomplete"

    // Built from the redacted copy: this.manifest itself still holds the credential.
    return JSON.stringify({
      ...JSON.parse(serialized),
      captureError: this.manifest.captureError,
      captureState: "incomplete",
    })
  }

  private async writeManifest(file: "meta.json" | "meta.next.json"): Promise<void> {
    await checkDirectories(this.directories)
    const handle = await createPrivateFile(path.join(this.captureDirectory!, file))
    try {
      await handle.writeFile(this.serializeManifest())
      // A power loss must not leave bodies beside an unreadable manifest: cleanup skips such a
      // capture, and the raw prompts would outlive their retention.
      await handle.sync()
      const written = await handle.stat()
      this.files.set(file, written)
      if (file === "meta.json") {
        this.metadataStat = written
      }
    } finally {
      await handle.close()
    }
  }

  // Creates the capture directory with a pending manifest. A failure marks the capture incomplete
  // and stops the recording, never the request.
  private async openCapture(): Promise<void> {
    this.recording = "disk"
    this.manifest.runtime.models = this.catalog ? [...this.catalog.models.entries()] : undefined

    try {
      if (!uuidPattern.test(this.requestId)) {
        throw new Error("Invalid capture identifier.")
      }

      // Each level is made private and its identity remembered, so later writes can recheck that
      // none of them was replaced.
      const root = path.join(paths.appDir, this.captureRequested === "failures" ? "failures" : "captures")
      const dayDirectory = path.join(root, formatLogDate(new Date(this.manifest.startedAt)))
      for (const parent of [paths.appDir, root, dayDirectory]) {
        this.directories.set(parent, await privateDirectory(parent))
      }

      // Not recursive: the request's own directory must not exist yet.
      const directory = path.join(dayDirectory, this.requestId)
      await fs.mkdir(directory, { mode: 0o700 })
      this.directories.set(directory, await checkedDirectory(directory))
      this.captureDirectory = directory
      activeCaptures.add(directory)
      await this.writeManifest("meta.json")
      await syncDirectory(directory)
      log.debug(`request_id=${this.requestId} capture=${directory} privacy=full-bodies`)
    } catch {
      this.recording = "off"
      this.manifest.captureState = "incomplete"
      this.manifest.captureError = "capture_initialization_failed"
      log.error(`request_id=${this.requestId} capture initialization failed; request continues`)
    }
  }

  // Queues a write of what waits in memory, unless one is queued or running already.
  writeSoon(): void {
    if (this.writing || this.finalizing || this.recording === "off") {
      return
    }

    // Taken now, so that only what arrives from here on counts as waiting behind this write.
    this.writing = true
    const chunks = this.takeUnwritten()
    this.queue = this.queue.then(async () => {
      await this.writeChunks(chunks)
      while (this.mustWrite()) {
        await this.writeChunks(this.takeUnwritten())
      }

      this.writing = false
    })
  }

  private mustWrite(): boolean {
    return this.unwritten.length > 0 && (this.captureRequested !== "failures"
      || heldBytes > maxHeldBytes
      || this.unwrittenResponseBytes > maxHeldResponseBytes)
  }

  // The chunks no longer wait, but heldBytes counts them until releaseChunks.
  private takeUnwritten(): UnwrittenChunk[] {
    const chunks = this.unwritten
    this.unwritten = []
    this.unwrittenBytes = 0
    this.unwrittenResponseBytes = 0
    return chunks
  }

  readonly requestId: string
  // The catalog's price for an upstream model when it is asked, so one fetched during the request counts.
  private readonly priceOf: (model: string) => ModelPrice | undefined

  private constructor(requestId: string, request: Request, config: ProxyConfig, runtime: RuntimeState) {
    this.requestId = requestId

    // Registered first: the manifest built below already checks its headers against them, and the
    // log redacts them from here on.
    this.protectCredential(config.copilotToken)
    // The relay's own inbound key, whichever header carried it.
    this.protectCredential(config.apiKey)
    this.protectCredential(request.headers.get("authorization")?.replace(/^Bearer\s+/i, ""))
    this.protectCredential(request.headers.get("x-api-key") ?? undefined)

    this.signal = AbortSignal.any([request.signal, this.controller.signal])
    this.upstreamDeadline = undefined
    this.finished = new Promise((resolve) => {
      this.resolveFinished = resolve
    })

    this.priceOf = (model) => {
      const current = runtime.modelCatalog ?? config.modelCatalog
      return current?.baseUrl === config.copilotBaseUrl ? current.models.get(model)?.price : undefined
    }

    const { modelCatalog, modelRouting, upstreamBaseUrl: _base, ...policy } = runtime
    const catalog = modelCatalog ?? config.modelCatalog
    this.manifest = {
      format: 2,
      relayVersion: appVersion,
      requestId,
      ownerPid: process.pid,
      method: request.method,
      path: new URL(request.url).pathname,
      headers: this.safeHeaders(request.headers),
      startedAt: new Date().toISOString(),
      captureState: "pending",
      handlerSettled: false,
      request: emptyBody("client-request.bin", request.body ? "pending" : "absent"),
      exchanges: [],
      refreshes: [],
      config: {
        host: config.host,
        port: config.port,
        upstreamTimeoutMs: config.upstreamTimeoutMs,
        vsCodeVersion: config.vsCodeVersion,
        webSearchBackend: config.webSearchBackend,
        // The effective policy, so a replay never depends on the default of the replaying release.
        claudeUpstreamApi: claudeUpstreamPolicy(config),
      },
      runtime: {
        ...policy,
        selectedModelIds: routingGeneration(modelRouting ?? defaultModelRouting).models,
        catalogCurrent: catalog?.baseUrl === config.copilotBaseUrl,
        ...(catalog?.fetchedAt !== undefined && {
          catalogAgeMs: Math.max(0, (config.admittedAt ?? Date.now()) - catalog.fetchedAt),
        }),
      },
    }

    const abort = () => {
      const exchange = this.manifest.exchanges.at(-1)
      this.manifest.abort = {
        exchange: exchange?.order ?? 0,
        upstreamBytes: exchange?.response?.bytes ?? 0,
        clientBytes: this.manifest.response?.bytes ?? 0,
        error: errorName(this.signal.reason),
      }
      this.clientSettled = true
      this.releaseDeadline()
      for (const cancel of this.abortBodies) {
        cancel()
      }

      this.finalizeIfReady()
    }

    if (this.signal.aborted) {
      abort()
    } else {
      this.signal.addEventListener("abort", abort, { once: true })
      this.removeAbort = () => this.signal.removeEventListener("abort", abort)
    }
  }

  static async create(
    id: string,
    request: Request,
    config: ProxyConfig,
    runtime: RuntimeState,
    capture: boolean | "failures",
    // A deadline the caller owns, such as a model probe's; otherwise the trace arms and owns one.
    upstreamDeadline?: AbortSignal,
  ): Promise<RequestTrace> {
    const trace = new RequestTrace(id, request, config, runtime)
    trace.captureRequested = capture
    trace.catalog = capture ? runtime.modelCatalog ?? config.modelCatalog : undefined
    // A caller-owned deadline already runs independently; never reset it for capture work.
    trace.upstreamDeadline = upstreamDeadline
    // Observers retain a handle; awaiting settlement here would deadlock response consumption.
    traceObserver.getStore()?.(trace)

    if (capture) {
      pendingCaptures.add(trace)
      void trace.finished.finally(() => pendingCaptures.delete(trace))
      if (capture === "failures") {
        trace.recording = "held"
      } else {
        await trace.openCapture()
      }
    }

    // Local capture setup must not consume the upstream budget before the route can run.
    // Arm after successful or failed initialization; upload, discovery and inference still share it.
    if (!upstreamDeadline) {
      const deadline = createUpstreamDeadline(config.upstreamTimeoutMs)
      trace.upstreamDeadline = deadline.signal
      trace.releaseDeadline = deadline.dispose
    }

    // An abort before or during capture setup must not leave the newly armed timer alive.
    if (trace.clientSettled) {
      trace.releaseDeadline()
    }

    return trace
  }

  captureRequest(request: Request): Request {
    if (!request.body) {
      return new Request(request, { signal: this.signal })
    }

    const body = this.wrapBody(request.body, this.manifest.request)
    return new Request(request, { body, signal: this.signal, duplex: "half" } as RequestInit)
  }

  captureResponse(response: Response): Response {
    this.manifest.status = response.status
    this.manifest.responseHeaders = this.safeHeaders(response.headers)
    const captured = this.manifest.response = emptyBody("client-response.bin", response.body ? "pending" : "absent")
    const observer = new OutcomeObserver(
      response.headers.get("content-type")?.includes("text/event-stream") ?? false,
      this.metadataValue,
    )
    this.clientObserver = observer
    const done = () => {
      observer.finish()
      this.observeOutcome(observer, this.manifest.path !== "/v1/messages/count_tokens")
      this.manifest.outcome = { ...this.manifest.outcome, ...observer.fields }
      this.clientSettled = true
      this.releaseDeadline()
      this.finalizeIfReady()
    }

    if (!response.body) {
      done()
      return response
    }

    return new Response(
      this.wrapBody(response.body, captured, observer, done, true),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    )
  }

  deferHandler(): void {
    this.deferredHandler = true
  }

  responseReady(): void {
    if (!this.deferredHandler) {
      this.handlerSettled()
    }
  }

  handlerSettled(error?: unknown): void {
    this.manifest.handlerSettled = true
    if (error) {
      this.handlerError = true
      this.manifest.outcome = { ...(this.manifest.outcome ?? {}), error: errorName(error) }
    }

    for (const cancel of this.upstreamBodies) {
      cancel()
    }

    this.finalizeIfReady()
  }

  async fetch(input: RecordedRequest, fallback: () => Promise<Response>): Promise<Response> {
    this.signal.throwIfAborted()
    input.signal?.throwIfAborted()

    const order = ++this.sequence
    const exchange: CapturedExchange = {
      order,
      path: input.path,
      method: input.method,
      upstreamRequestId: input.upstreamRequestId,
      requestHeaders: this.safeHeaders(input.headers),
      request: emptyBody(`upstream-${order}-request.bin`, "complete"),
    }
    this.manifest.exchanges.push(exchange)
    this.append(exchange.request, input.body ?? "")
    // Read here, so that `done` below does not keep the request body in memory while the reply streams.
    const { outboundModel } = input

    try {
      // A replay supplies its recorded transport; otherwise the real request goes out.
      const response = await (transportContext.getStore()?.fetch(input) ?? fallback())
      exchange.status = response.status
      exchange.responseHeaders = this.safeHeaders(response.headers)
      exchange.response = emptyBody(`upstream-${order}-response.bin`, response.body ? "pending" : "absent")
      const observer = new OutcomeObserver(
        response.headers.get("content-type")?.includes("text/event-stream") ?? false,
        this.metadataValue,
      )
      this.exchangeObservers.set(exchange, observer)
      const done = () => {
        observer.finish()
        this.observeOutcome(observer, generationPaths.includes(exchange.path) && !exchange.discarded)
        exchange.outcome = observer.fields
        const wireModel = outboundModel === observer.fields.model ? undefined : this.metadataValue(outboundModel)
        const wireField = wireModel === undefined ? "" : ` wire_model=${wireModel}`
        this.logCompletion(`request_id=${this.requestId} upstream_request_id=${exchange.upstreamRequestId} completion path=${exchange.path} http_status=${response.status} body=${exchange.response!.state} ${this.formatOutcome(observer.fields)}${wireField}`)
      }

      if (!response.body) {
        done()
        return response
      }

      const wrapped = new Response(
        this.wrapBody(response.body, exchange.response, observer, done, false, true),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      )
      // A constructed Response has an empty url; keep the upstream one for callers that read it.
      Object.defineProperty(wrapped, "url", { value: response.url })
      responseExchanges.set(wrapped, exchange)
      return wrapped
    } catch (error) {
      exchange.error = errorName(error)
      const delivery = connectionFailureDelivery(error)
      if (delivery !== undefined) {
        exchange.delivery = delivery
      }

      throw error
    }
  }

  // The daily totals count what the entry itself says, read by the parser the reports use, so a
  // report from the totals and one from the logs agree on what a call is and what it cost.
  private logCompletion(outcome: string): void {
    const entry = this.session === undefined ? outcome : `${outcome} session=${this.session}`
    const call = parseCompletionLine(`${new Date().toISOString()} info ${entry}`)
    const costUsd = call && estimateCostUsd(call, this.priceOf(call.model))
    log.info(costUsd === undefined ? entry : `${entry} estimated_cost_usd=${costUsd.toFixed(9)}`)

    if (call) {
      recordUsage({ ...call, costUsd })
    }
  }

  async refresh(fallback: () => Promise<void>): Promise<void> {
    this.signal.throwIfAborted()
    // Refreshes and exchanges share one counter, so their order fields interleave as they happened.
    const refresh: CaptureManifest["refreshes"][number] = { order: ++this.sequence, outcome: "success" }
    this.manifest.refreshes.push(refresh)

    try {
      await (transportContext.getStore()?.refresh() ?? fallback())
    } catch (error) {
      refresh.outcome = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
        ? "cancelled"
        : "failure"
      refresh.error = errorName(error)
      throw error
    }
  }

  // Passes a body through to its consumer, appending each chunk the consumer pulls to the capture
  // and feeding it to the observer. `client` marks the relay's own response: cancelling it aborts
  // the whole request. `upstream` marks an upstream body, which is discarded once the handler has
  // settled without reading it to the end.
  private wrapBody(
    body: ReadableStream<Uint8Array>,
    capture: CapturedBody,
    observer?: OutcomeObserver,
    done?: () => void,
    client = false,
    upstream = false,
  ): ReadableStream<Uint8Array> {
    const reader = body.getReader()
    // Completion, error, abort, discard and cancellation can race. Whichever comes first sets
    // `closed`, so the body settles exactly once.
    let closed = false
    let controller: ReadableStreamDefaultController<Uint8Array>
    let cancellation: Promise<void> | undefined
    const settle = (state: BodyState, error?: unknown) => {
      closed = true
      this.abortBodies.delete(abort)
      this.upstreamBodies.delete(discard)
      capture.state = state
      if (error) {
        capture.error = errorName(error)
      }

      reader.releaseLock()
      done?.()
    }

    const cancel = (reason: unknown): Promise<void> => {
      if (closed) {
        return cancellation ?? Promise.resolve()
      }

      closed = true
      this.abortBodies.delete(abort)
      this.upstreamBodies.delete(discard)
      capture.state = "cancelled"

      // A rejected cancel still ends the body, so it settles as cancelled either way. Until it
      // has, this.cancelling holds finalizeIfReady back.
      cancellation = reader
        .cancel(reason)
        .catch(() => {})
        .then(() => settle("cancelled", reason))
        .finally(() => {
          this.cancelling.delete(cancellation!)
          this.finalizeIfReady()
        })
      this.cancelling.add(cancellation)
      return cancellation
    }

    const abort = () => {
      if (closed) {
        return
      }

      controller.error(this.signal.reason)
      void cancel(this.signal.reason)
    }

    const discard = () => {
      if (closed) {
        return
      }

      const reason = new DOMException("Upstream body no longer consumed.", "AbortError")
      controller.error(reason)
      void cancel(reason)
    }

    // highWaterMark 0: the source is read only when the consumer pulls, so nothing is buffered
    // ahead of it.
    return new ReadableStream<Uint8Array>(
      {
        start: (streamController) => {
          controller = streamController
          this.abortBodies.add(abort)
          if (upstream) {
            this.upstreamBodies.add(discard)
          }

          if (this.signal.aborted) {
            abort()
          }
        },
        pull: async () => {
          try {
            const next = await reader.read()

            // A cancellation that landed during the read settles the body itself.
            if (closed) {
              return
            }

            if (next.done) {
              settle("complete")
              controller.close()
              return
            }

            this.append(capture, next.value)
            observer?.push(next.value)
            controller.enqueue(next.value)
          } catch (error) {
            if (!closed) {
              settle("error", error)
              controller.error(error)
            }
          }
        },
        cancel: (reason) => {
          const pending = cancel(reason)
          if (client) {
            this.controller.abort(new DOMException("Client response cancelled.", "AbortError"))
          }

          return pending
        },
      },
      { highWaterMark: 0 },
    )
  }

  // Takes the bytes by reference: nobody writes to a chunk once it was read.
  private append(body: CapturedBody, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength
    // Counted even when not recorded, so the manifest still says how much passed through.
    body.bytes += bytes
    if (this.recording === "off" || this.manifest.captureError) {
      return
    }

    // shortcut: a single outbound body above 8 MiB exceeds this queue; stream its recording if
    // complete captures of larger outbound requests become required.
    // Past 100,000 chunks in one body, or 8 MiB waiting behind a slow write, recording stops so
    // memory stays bounded. The body itself keeps flowing to its consumer.
    if (body.chunks.length >= 100000 || (this.writing ? this.unwrittenBytes : 0) + bytes > maxQueuedBytes) {
      this.manifest.captureError = "capture_queue_limit"
      this.manifest.captureState = "incomplete"
      return
    }

    body.chunks.push(bytes)
    this.unwritten.push({ body, data, bytes })
    heldBytes += bytes
    this.unwrittenBytes += bytes
    if (body !== this.manifest.request && typeof data !== "string") {
      this.unwrittenResponseBytes += bytes
    }

    if (this.mustWrite()) {
      this.writeSoon()
    }
  }

  // Writes each file's chunks in order and at once, then releases them. Rechecks the directory chain
  // and each open file first. A failure marks the capture incomplete, never the request.
  private async writeChunks(chunks: UnwrittenChunk[]): Promise<void> {
    try {
      if (this.recording === "held") {
        await this.openCapture()
      }

      if (this.recording !== "disk" || chunks.length === 0) {
        return
      }

      await checkDirectories(this.directories)
      for (const [body, parts] of Map.groupBy(chunks, (chunk) => chunk.body)) {
        await this.writeBody(body, parts)
      }
    } catch {
      this.manifest.captureError = "capture_write_failed"
      this.manifest.captureState = "incomplete"
    } finally {
      releaseChunks(chunks)
    }
  }

  private async writeBody(body: CapturedBody, parts: UnwrittenChunk[]): Promise<void> {
    const file = path.join(this.captureDirectory!, body.file)
    let handle = this.openFiles.get(body.file)
    if (!handle) {
      handle = await createPrivateFile(file)
      this.openFiles.set(body.file, handle)
    }

    const opened = await handle.stat()
    const current = await fs.lstat(file)
    if (
      !current.isFile()
      || current.isSymbolicLink()
      || opened.nlink !== 1
      || !sameOpenedFile(opened, current)
    ) {
      throw new Error("Capture file changed.")
    }

    const { bytesWritten } = await handle.writev(parts.map(({ data }) => typeof data === "string" ? Buffer.from(data) : data))
    // Also catches a chunk whose memory was handed to another owner, which leaves it empty here.
    if (bytesWritten !== parts.reduce((sum, part) => sum + part.bytes, 0)) {
      throw new Error("Capture write was incomplete.")
    }

    this.files.set(body.file, await handle.stat())
  }

  // The upstream pass a request's diagnostics describe: the last one that refused, else the last
  // that generated a reply. A discarded attempt is never the one the client received.
  private describedExchange(): CapturedExchange | undefined {
    const generations = this.manifest.exchanges.filter((exchange) => generationPaths.includes(exchange.path) && !exchange.discarded)
    return generations.findLast((exchange) => this.exchangeObservers.get(exchange)?.refused) ?? generations.at(-1)
  }

  private diagnostics(exchange: CapturedExchange | undefined): Record<string, number | string> {
    const diagnostics: Record<string, number | string> = {}
    const upstream = exchange === undefined ? undefined : this.exchangeObservers.get(exchange)
    if (exchange) {
      diagnostics.exchange = exchange.order
    }

    if (exchange && upstream && countedPaths.includes(exchange.path)) {
      diagnostics.reasoning_chars = upstream.counts.reasoningChars
      diagnostics.text_chars = upstream.counts.textChars
      // Only a Messages client receives signatures in thinking blocks; Codex gets them encrypted.
      if (this.manifest.path === "/v1/messages" && this.clientObserver) {
        diagnostics.reasoning_signature = signatureFate(upstream, this.clientObserver)
      }
    }

    // The provider's category when it gave one; Copilot Chat never does.
    if (this.clientObserver?.refused) {
      const category = exchange?.outcome?.refusal_category ?? this.manifest.outcome?.refusal_category
      diagnostics.refusal_category = typeof category === "string" ? category : "unreported"
    }

    return { ...diagnostics, ...this.requestShape }
  }

  // One entry per refused request: the client path, the upstream pass that refused, and the
  // diagnostics recorded for it. Unknown fields are left out.
  private refusalEntry(exchange: CapturedExchange | undefined, diagnostics: Record<string, number | string>): string {
    const outcome = exchange?.outcome ?? {}
    const fields: Array<[string, unknown]> = [
      ["path", this.manifest.path],
      ["upstream_path", exchange?.path],
      ["upstream_request_id", exchange?.upstreamRequestId],
      ["model", outcome.model],
      ["finish_reason", outcome.finish_reason],
      ["stop_reason", outcome.stop_reason],
      ["incomplete_reason", outcome.incomplete_reason],
      ["refusal_category", diagnostics.refusal_category],
      ["output_tokens", outcome.output_tokens],
      ...refusalDiagnosticKeys.map((key): [string, unknown] => [key, diagnostics[key]]),
    ]
    const printed = fields.filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`)
    return `request_id=${this.requestId} request refused ${printed.join(" ")}`
  }

  // terminal, stop_reason and finish_reason are always printed, as unknown when missing, so a log
  // line shows when no terminal event arrived.
  private formatOutcome(fields: Record<string, unknown>): string {
    return [
      "message_id",
      "model",
      "finish_reason",
      "stop_reason",
      "response_status",
      "terminal",
      "refusal_category",
      "incomplete_reason",
      "input_tokens",
      "output_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "error",
    ]
      .filter((key) => fields[key] !== undefined || ["terminal", "stop_reason", "finish_reason"].includes(key))
      .map((key) => `${key}=${fields[key] ?? "unknown"}`)
      .join(" ")
  }

  private observeOutcome(observer: OutcomeObserver, generation: boolean): void {
    this.observedFailure ||= observer.failure
    this.observedIndeterminate ||= observer.indeterminate || generation && observer.fields.terminal !== true
  }

  private keepFailureCapture(): boolean {
    return this.failure !== undefined || this.handlerError
      || this.observedFailure || this.observedIndeterminate
      || this.settledState() !== "complete"
      || this.manifest.status === undefined || this.manifest.status >= 400
      || this.manifest.refreshes.some((refresh) => refresh.outcome !== "success")
      // A recovered retry may still explain what went wrong; do not hide failed WebSearch calls.
      // A transport failure that a later call on the same path answered is the exception: the
      // log already records its cause, and keeping every large body it touched fills the disk.
      || this.manifest.exchanges.some((exchange, index) => (exchange.error !== undefined
        || exchange.status === undefined || exchange.status >= 400)
        && !this.recoveredTransportFailure(exchange, index))
  }

  private recoveredTransportFailure(exchange: CapturedExchange, index: number): boolean {
    return exchange.error !== undefined && exchange.status === undefined
      && this.manifest.exchanges.slice(index + 1).some((later) => later.path === exchange.path
        && !later.discarded && later.error === undefined && later.status !== undefined && later.status < 400)
  }

  // Incomplete after a capture error or an abort, or when any body did not complete, except an
  // upstream response the relay discarded on purpose, whose cancellation is expected.
  private settledState(): "complete" | "incomplete" {
    const { captureError, abort, request, response, exchanges } = this.manifest
    const unfinished = (body: CapturedBody | undefined): boolean =>
      body !== undefined && ["pending", "error", "cancelled"].includes(body.state)

    return captureError || abort || unfinished(request) || unfinished(response)
      || exchanges.some((exchange) => unfinished(exchange.request)
        || unfinished(exchange.response) && !(exchange.discarded && exchange.response?.state === "cancelled"))
      ? "incomplete"
      : "complete"
  }

  private finalizeIfReady(): void {
    // Finalizes once, and only after the handler and the client body have both settled and no body
    // cancellation is still running.
    if (
      !this.manifest.handlerSettled
      || !this.clientSettled
      || this.cancelling.size
      || this.finalizing
    ) {
      return
    }

    this.finalizing = true
    this.removeAbort?.()
    const fields = this.manifest.outcome ?? {}
    log.info(`request_id=${this.requestId} request outcome http_status=${this.manifest.status ?? "unknown"} body=${this.manifest.response?.state ?? "unknown"} ${this.formatOutcome(fields)}`)
    const described = this.describedExchange()
    const diagnostics = this.diagnostics(described)
    if (Object.keys(diagnostics).length > 0) {
      this.manifest.diagnostics = diagnostics
    }

    // Written at error level, so a refusal is visible with info entries turned off.
    if (this.clientObserver?.refused) {
      log.error(this.refusalEntry(described, diagnostics))
    }

    // Not kept, so what still waits in memory is not needed. If an earlier write failed after all,
    // the capture is kept, as incomplete.
    if (this.captureRequested === "failures" && !this.keepFailureCapture()) {
      releaseChunks(this.takeUnwritten())
    }

    // Queued behind every pending write. However it ends, open files are closed and `finished`
    // resolves.
    void this.queue
      .then(async () => {
        if (this.captureRequested === "failures" && !this.keepFailureCapture()) {
          // Leave the original pending manifest until deletion finishes. An interrupted unlink
          // must never leave a complete-labelled record whose body files are already gone.
          // Close before unlink (required on Windows); stay active until deletion settles.
          for (const handle of this.openFiles.values()) {
            await handle.close()
          }

          this.openFiles.clear()
          if (this.captureDirectory) {
            await deleteCapture(this.captureDirectory, this.directories, this.files)
          }

          this.notRetained = true
          this.manifest.captureState = "complete"
          return
        }

        await this.writeChunks(this.takeUnwritten())
        this.manifest.captureState = this.settledState()
        if (this.captureDirectory) {
          // Body files reach the disk before the manifest that describes them is published.
          for (const handle of this.openFiles.values()) {
            await handle.sync()
          }

          await this.writeManifest("meta.next.json")
          await checkDirectories(this.directories)
          const manifest = path.join(this.captureDirectory, "meta.json")
          const current = await fs.lstat(manifest)

          // meta.json must still be the very file written when the capture started. The complete
          // manifest then replaces it by rename, so a reader sees one whole version or the other.
          if (
            !current.isFile()
            || current.isSymbolicLink()
            || current.nlink !== 1
            || !this.metadataStat
            || !sameOpenedFile(current, this.metadataStat)
            || current.size !== this.metadataStat.size
            || current.mtimeMs !== this.metadataStat.mtimeMs
            || current.ctimeMs !== this.metadataStat.ctimeMs
          ) {
            throw new Error("Unsafe capture metadata.")
          }

          await fs.rename(path.join(this.captureDirectory, "meta.next.json"), manifest)
        }
      })
      .catch(() => {
        this.manifest.captureState = "incomplete"
        log.error(`request_id=${this.requestId} capture finalization failed`)
      })
      .finally(async () => {
        await Promise.all(
          [...this.openFiles.values()].map((handle) => handle.close().catch(() => {})),
        )
        this.openFiles.clear()
        if (this.captureDirectory) {
          activeCaptures.delete(this.captureDirectory)
        }

        if (this.captureRequested === "failures" && this.captureDirectory && !this.notRetained) {
          log.info(`request_id=${this.requestId} capture=${this.captureDirectory} capture_state=${this.manifest.captureState} privacy=full-bodies`)
        }

        this.recording = "off"
        releaseChunks(this.takeUnwritten())
        this.finishedSettling = true
        this.resolveFinished()
      })
  }
}

// Outside a traced request these record nothing, but a replay transport, when present, still
// answers in place of the network.
export const recordedFetch = async (input: RecordedRequest, fallback: () => Promise<Response>): Promise<Response> => {
  const trace = getRequestTrace()
  return trace ? trace.fetch(input, fallback) : transportContext.getStore()?.fetch(input) ?? fallback()
}

export const recordedRefresh = async (fallback: () => Promise<void>): Promise<void> => {
  const trace = getRequestTrace()
  return trace ? trace.refresh(fallback) : transportContext.getStore()?.refresh() ?? fallback()
}

// Only ESRCH proves the owner is gone. EPERM or any other failure keeps the capture.
const ownerHasExited = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return false
  }

  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

// Capped at 16 MiB and checked before, during and after the read, so a file swapped or rewritten
// meanwhile is refused rather than parsed.
const readRetentionManifest = async (file: string): Promise<unknown> => {
  const observed = await fs.lstat(file)
  if (
    !observed.isFile()
    || observed.nlink !== 1
    || observed.size > 16 * 1024 * 1024
  ) {
    throw new Error("Unsafe capture metadata.")
  }

  const handle = await fs.open(file, fs.constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    if (!sameOpenedFile(observed, opened) || opened.nlink !== 1 || opened.size !== observed.size) {
      throw new Error("Capture metadata changed.")
    }

    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)

      // End of file before the size taken above: the file shrank.
      if (!bytesRead) {
        throw new Error("Capture metadata changed.")
      }

      offset += bytesRead
    }

    const current = await fs.lstat(file)
    if (
      !sameOpenedFile(opened, current)
      || current.size !== opened.size
      || current.mtimeMs !== opened.mtimeMs
    ) {
      throw new Error("Capture metadata changed.")
    }

    return JSON.parse(bytes.toString("utf8"))
  } finally {
    await handle.close()
  }
}

const deleteCapture = async (capture: string, directories: Map<string, Stats>, expected?: Map<string, Stats>): Promise<void> => {
  await checkDirectories(directories)
  const entries = await fs.readdir(capture, { withFileTypes: true })
  if (entries.some((file) => !file.isFile()
    || !/^(?:meta(?:\.next)?\.json|client-(?:request|response)\.bin|upstream-[1-9]\d*-(?:request|response)\.bin)$/.test(file.name)
    || expected && !expected.has(file.name))
    || expected && entries.length !== expected.size) {
    throw new Error("Unexpected capture files; retained.")
  }

  const files = expected ?? new Map(await Promise.all(entries.map(async (file) =>
    [file.name, await fs.lstat(path.join(capture, file.name))] as const)))
  const checkFile = async (name: string, stat: Stats) => {
    const current = await fs.lstat(path.join(capture, name))
    if (!(expected ? sameOpenedFile(current, stat) : sameFile(current, stat)) || !current.isFile() || current.isSymbolicLink()
      || current.nlink !== 1 || current.size !== stat.size
      || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) {
      throw new Error("Capture changed during deletion.")
    }
  }

  // Validate the entire known set before removing anything; metadata goes last. Recheck every
  // identity at each unlink and never recursively delete unexpected or replaced files.
  for (const [name, stat] of files) {
    await checkFile(name, stat)
  }

  const ordered = [...files].sort(([left], [right]) => Number(left === "meta.json") - Number(right === "meta.json"))
  for (const [name, stat] of ordered) {
    await checkDirectories(directories)
    await checkFile(name, stat)
    await fs.unlink(path.join(capture, name))
  }

  await checkDirectories(directories)
  await fs.rmdir(capture)
}

const sweepCaptures = async (root: string, days: number, now: Date): Promise<void> => {
  const parents = new Map<string, Stats>()
  try {
    parents.set(paths.appDir, await checkedDirectory(paths.appDir))
    parents.set(root, await checkedDirectory(root))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return
    }

    throw error
  }

  // Calendar days, as for logs: today and the days - 1 before it are kept.
  const cutoff = new Date(now)
  cutoff.setHours(0, 0, 0, 0)
  cutoff.setDate(cutoff.getDate() - (days - 1))
  const cutoffName = formatLogDate(cutoff)

  for (const dayEntry of await fs.readdir(root, { withFileTypes: true })) {
    // YYYY-MM-DD names sort by date, so a name at or after the cutoff is still being kept.
    if (
      !dayEntry.isDirectory()
      || !/^\d{4}-\d{2}-\d{2}$/.test(dayEntry.name)
      || dayEntry.name >= cutoffName
    ) {
      continue
    }

    // Parsed at local noon, clear of any DST change. The check rejects a name that is not a real
    // date, such as 2026-02-30, whether Date refuses it or rolls it into March.
    const parsed = new Date(`${dayEntry.name}T12:00:00`)
    if (!Number.isFinite(parsed.getTime()) || formatLogDate(parsed) !== dayEntry.name) {
      continue
    }

    const directory = path.join(root, dayEntry.name)
    await checkDirectories(parents)
    const dayStat = await checkedDirectory(directory)

    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const capture = path.join(directory, entry.name)
      if (!entry.isDirectory() || !uuidPattern.test(entry.name) || activeCaptures.has(capture)) {
        continue
      }

      try {
        await checkDirectories(parents)
        await checkedDirectory(directory, dayStat)
        const captureStat = await checkedDirectory(capture)
        const manifest = await readRetentionManifest(path.join(capture, "meta.json"))
        if (!record(manifest) || (manifest.format !== 1 && manifest.format !== 2) || manifest.requestId !== entry.name) {
          continue
        }

        // A capture that never settled may still be in progress; it goes only once its owning
        // process has exited.
        const settled = manifest.handlerSettled === true && ["complete", "incomplete"].includes(manifest.captureState)
        if (!settled && !ownerHasExited(manifest.ownerPid)) {
          continue
        }

        await deleteCapture(capture, new Map([...parents, [directory, dayStat], [capture, captureStat]]))
      } catch {
        // Unknown or changing records are retained rather than recursively removed.
      }
    }

    // rmdir removes only an empty directory, so a day that still holds a kept capture stays.
    await checkDirectories(parents)
    await checkedDirectory(directory, dayStat)
    await fs.rmdir(directory).catch(() => {})
  }
}

export const cleanupCaptures = (days: number, now = new Date()): Promise<void> => {
  captureRetentionDays = days
  nextCleanupAt = now.getTime() + 60 * 60 * 1000
  // Chained, so two sweeps never overlap and one failure does not stop the next.
  pendingCleanup = pendingCleanup
    .then(async () => {
      for (const name of ["captures", "failures"]) {
        await sweepCaptures(path.join(paths.appDir, name), days, now)
      }
    })
    .catch(() => {
      log.error("Capture retention failed; existing captures retained.")
    })
  return pendingCleanup
}

export const cleanupCapturesIfDue = (): void => {
  if (captureRetentionDays !== undefined && Date.now() >= nextCleanupAt) {
    void cleanupCaptures(captureRetentionDays)
  }
}

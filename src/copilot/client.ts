// Low-level GitHub Copilot HTTP client: adds required headers, retries transient failures,
// refreshes a rejected token once, and logs timing.
import { randomUUID } from "node:crypto"
import timers from "node:timers/promises"

import type { ProxyConfig } from "~/lib/config"
import { CopilotUnreachableError, HTTPError, PromptTooLongError, ProxyNotImplementedError } from "~/lib/error"
import { log, registerLogSecret } from "~/lib/log"
import { getRequestTrace, markDiscardedResponse, recordedFetch, recordedRefresh } from "~/lib/request-trace"
import { fetchUpstream } from "~/lib/upstream-dispatcher"

const copilotVersion = "0.26.7"
const editorPluginVersion = `copilot-chat/${copilotVersion}`
const userAgent = `GitHubCopilotChat/${copilotVersion}`
const apiVersion = "2025-04-01"
// Copilot may have received a request in full and still not answered it, and it bills what it
// received. So a request it may have received is sent at most twice.
const maxDeliverableSends = 2
// A request that never arrived whole can be sent again safely, up to this many sends in all.
const maxSends = 5
export const copilotRequestTimeoutMs = 180_000
// Connection resets to Copilot come in bursts: a send less than a second after one failed about
// a third of the time, and one two seconds later about as often as any other send. So a request
// whose connection failed waits this long before it is sent again.
export const connectionResetRetryDelayMs = 2_000
// The wait doubles after each further failed connection, up to this.
const maxRetryDelayMs = 8_000

export interface CopilotProviderContext {
  baseUrl: string
  token: string | undefined
  tokenGeneration?: number
  refreshToken?: ProxyConfig["refreshCopilotToken"]
  vsCodeVersion: string
}

export const getCopilotProviderContext = (
  config: ProxyConfig,
): CopilotProviderContext => ({
  baseUrl: config.copilotBaseUrl,
  get token() {
    return config.copilotToken
  },
  get tokenGeneration() {
    return config.copilotTokenGeneration ?? 0
  },
  refreshToken: config.refreshCopilotToken,
  vsCodeVersion: config.vsCodeVersion,
})

export interface FetchCopilotOptions {
  /** Completion attribution only; never sent to the provider. */
  outboundModel?: string
  vision?: boolean
  initiator?: "agent" | "user"
  requestId?: string
  signal?: AbortSignal
  timeoutMs?: number
  // The x-github-api-version to send instead of the default; the model catalog asks for a newer one.
  apiVersion?: string
}

interface CopilotRequestInit {
  body?: string
  headers?: RequestInit["headers"]
  method?: string
}

const shouldRetryResponse = (response: Response): boolean =>
  // Retry only transient upstream failures; 4xx responses may contain routing
  // signals, such as "unsupported_api_for_model", that callers need to inspect.
  response.status >= 500 && response.status <= 599

// The signal a Copilot call uses: its caller's signal and, inside a relay request, the request's
// own signal and upstream deadline. It never starts a timer: the operation that owns the call owns
// the deadline (see ~/lib/deadline) and passes its signal down.
export const createCopilotRequestSignal = (signal?: AbortSignal): AbortSignal | undefined => {
  const trace = getRequestTrace()
  const signals = [
    signal,
    trace?.signal,
    trace?.upstreamDeadline,
  ].filter((value): value is AbortSignal => value !== undefined)

  if (signals.length === 0) {
    return undefined
  }

  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

const getAbortName = (value: unknown): string | undefined =>
  typeof value === "object"
  && value !== null
  && "name" in value
  && typeof value.name === "string" ?
    value.name
  : undefined

const isAbortLikeError = (error: unknown): boolean => {
  const name = getAbortName(error)
  return name === "AbortError" || name === "TimeoutError"
}

const getErrorCode = (value: unknown): string | undefined =>
  typeof value === "object"
  && value !== null
  && "code" in value
  && typeof value.code === "string" ?
    value.code
  : undefined

export const isRetryableFetchError = (error: unknown): boolean =>
  getErrorCode(error) === "ERR_HTTP2_INVALID_SESSION"
  || (
    typeof error === "object"
    && error !== null
    && "cause" in error
    && getErrorCode(error.cause) === "ERR_HTTP2_INVALID_SESSION"
  )

// Socket errors that mean a connection to Copilot broke or could not be opened. undici's fetch
// rejects with a TypeError whose cause carries one of these codes. A local error, such as a
// blocked port, carries no code and is not a connection failure.
const connectionFailureCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  // A TLS record that failed its integrity check, reported by Copilot or seen locally. The
  // network path damaged the bytes; like a reset, the next send right after often fails too.
  "ERR_SSL_TLS_ALERT_BAD_RECORD_MAC",
  "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
])

// The socket or TLS error under a failed fetch. Its code can sit one or two causes deep, for
// example under a proxy's own error.
const findConnectionFailure = (error: unknown): object | undefined => {
  let current: unknown = error
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth++) {
    const code = getErrorCode(current)
    if (code !== undefined && connectionFailureCodes.has(code)) {
      return current
    }

    current = "cause" in current ? current.cause : undefined
  }

  return undefined
}

const failedToConnect = (failure: object): boolean =>
  ("syscall" in failure && failure.syscall === "connect")
  || getErrorCode(failure) === "UND_ERR_CONNECT_TIMEOUT"
  // One error per address tried, when a host has several.
  || (failure instanceof AggregateError && failure.errors.every((error: object) => failedToConnect(error)))

// True when Copilot cannot have received the whole request: no connection was opened, or the other
// end reported a record it could not decrypt. TLS records are read in order and nothing follows the
// request on its connection, so an unreadable record is a missing part of the request. The same
// failure seen on this side, ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC, is about the answer.
const wasNotDelivered = (failure: object): boolean =>
  failedToConnect(failure) || getErrorCode(failure) === "ERR_SSL_TLS_ALERT_BAD_RECORD_MAC"

export const toCopilotAbortHTTPError = (
  error: unknown,
  signal: AbortSignal | undefined,
  timeoutMs = copilotRequestTimeoutMs,
): HTTPError | undefined => {
  if (!signal?.aborted && !isAbortLikeError(error)) {
    return undefined
  }

  const timedOut =
    getAbortName(signal?.reason) === "TimeoutError"
    || getAbortName(error) === "TimeoutError"
  const message =
    timedOut ?
      `Copilot upstream request timed out after ${Math.round(timeoutMs / 1000)}s.`
    : "Client request cancelled before Copilot upstream completed."
  const code = timedOut ? "upstream_timeout" : "request_cancelled"

  return new HTTPError(
    message,
    new Response(JSON.stringify({ error: { message, code } }), {
      status: timedOut ? 504 : 499,
      headers: { "content-type": "application/json" },
    }),
    message,
  )
}

// A route's own abort checkpoint, between upstream calls. An expired request deadline throws the same
// 504 upstream_timeout HTTPError a timed-out Copilot call does, so the route answers it the same way;
// a caller's cancel is rethrown unchanged. The deadline can expire before any upstream call, since it
// starts when the request is admitted, while its body may still be uploading.
export const throwIfRequestAborted = (signal: AbortSignal | undefined, timeoutMs: number): void => {
  if (!signal?.aborted) {
    return
  }

  if (getAbortName(signal.reason) === "TimeoutError") {
    throw toCopilotAbortHTTPError(signal.reason, signal, timeoutMs)
  }

  throw signal.reason
}

// Copilot answers a prompt over the model's max_prompt_tokens with HTTP 400, this code and this
// wording. The native /v1/messages route can carry Anthropic's own wording instead.
const copilotPromptTooLongPattern = /^prompt token count of (\d+) exceeds the limit of (\d+)$/
const anthropicPromptTooLongPattern = /^prompt is too long: (\d+) tokens > (\d+) maximum$/

const parseJsonBody = (body: string): unknown => {
  try {
    return JSON.parse(body) as unknown
  } catch {
    return undefined
  }
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// A count is read only as a whole safe integer; anything else leaves it unread.
const parseTokenCount = (digits: string | undefined): number | undefined => {
  const count = Number(digits)
  return Number.isSafeInteger(count) ? count : undefined
}

// Recognizes an upstream rejection of a prompt over the model's input limit, in either shape.
// Only the two counts are read from the upstream message; no other upstream text reaches the client.
// Copilot also refuses a request body over about 5 MiB with a plain-text 413. Claude Code compacts
// only on "prompt is too long", so that refusal is reported the same way, without counts.
export const toPromptTooLongError = (
  status: number,
  body: string,
  detail?: string,
): PromptTooLongError | undefined => {
  if (status === 413) {
    return new PromptTooLongError(undefined, undefined, detail ?? (body.trim() || undefined))
  }

  if (status !== 400) {
    return undefined
  }

  const payload = parseJsonBody(body)
  const upstreamError = isJsonObject(payload) ? payload.error : undefined
  if (!isJsonObject(payload) || !isJsonObject(upstreamError)) {
    return undefined
  }

  const { code, message, type: errorType } = upstreamError
  const upstreamMessage = typeof message === "string" ? message : ""
  const isCopilotOverflow = code === "model_max_prompt_tokens_exceeded"
  const isAnthropicOverflow =
    payload.type === "error"
    && errorType === "invalid_request_error"
    && upstreamMessage.startsWith("prompt is too long")

  if (!isCopilotOverflow && !isAnthropicOverflow) {
    return undefined
  }

  const counts =
    copilotPromptTooLongPattern.exec(upstreamMessage)
    ?? anthropicPromptTooLongPattern.exec(upstreamMessage)

  // The upstream wording stays in the log detail when the caller passes none of its own.
  return new PromptTooLongError(
    parseTokenCount(counts?.[1]),
    parseTokenCount(counts?.[2]),
    detail ?? (upstreamMessage || undefined),
  )
}

export const readCopilotJson = async <T>(
  response: Response,
  signal: AbortSignal | undefined,
  timeoutMs = copilotRequestTimeoutMs,
): Promise<T> => {
  try {
    return (await response.json()) as T
  } catch (error) {
    throw toCopilotAbortHTTPError(error, signal, timeoutMs) ?? error
  }
}

export const readCopilotText = async (
  response: Response,
  signal: AbortSignal | undefined,
  timeoutMs = copilotRequestTimeoutMs,
): Promise<string> => {
  try {
    return await response.text()
  } catch (error) {
    throw toCopilotAbortHTTPError(error, signal, timeoutMs) ?? error
  }
}

const buildHeaders = (
  provider: CopilotProviderContext,
  init: CopilotRequestInit,
  options: FetchCopilotOptions,
  upstreamRequestId: string,
): Record<string, string> => {
  const headers = new Headers(init.headers)

  headers.set("authorization", `Bearer ${provider.token}`)
  headers.set("copilot-integration-id", "vscode-chat")
  headers.set("editor-version", `vscode/${provider.vsCodeVersion}`)
  headers.set("editor-plugin-version", editorPluginVersion)
  headers.set("user-agent", userAgent)
  headers.set("openai-intent", "conversation-panel")
  headers.set("x-github-api-version", options.apiVersion ?? apiVersion)
  headers.set("x-request-id", upstreamRequestId)
  headers.set("x-vscode-user-agent-library-version", "electron-fetch")

  if (options.vision) {
    headers.set("copilot-vision-request", "true")
  }

  if (options.initiator) {
    headers.set("x-initiator", options.initiator)
  }

  if (!headers.has("content-type") && init.body !== undefined) {
    headers.set("content-type", "application/json")
  }

  if (!headers.has("accept")) {
    headers.set("accept", "application/json")
  }

  return Object.fromEntries(headers.entries())
}

const formatRequestId = (requestId: string | undefined): string =>
  requestId ? `request_id=${requestId} ` : ""

const logUpstreamLifecycle = (
  requestId: string | undefined,
  message: string,
): void => {
  if (requestId) {
    log.info(`${formatRequestId(requestId)}${message}`)
    return
  }

  log.debug(message)
}

const waitWithSignal = <T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) {
    return pending
  }

  if (signal.aborted) {
    // Nothing awaits pending any more; observe its rejection so it is not reported as unhandled.
    void pending.catch(() => {})
    return Promise.reject(signal.reason)
  }

  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

const isAuthRejection = async (response: Response, signal: AbortSignal | undefined): Promise<boolean> => {
  if (response.status === 401) {
    return true
  }

  if (response.status !== 403) {
    return false
  }

  // A 403 is an auth rejection only when its whole body is plain "forbidden";
  // structured model, policy and quota denials reach the caller unchanged.
  const reader = response.clone().body?.getReader()
  if (!reader) {
    return false
  }

  const decoder = new TextDecoder()
  let text = ""
  let size = 0
  try {
    for (;;) {
      const chunk = await waitWithSignal(reader.read(), signal)
      if (chunk.done) {
        return (text + decoder.decode()).trim().toLowerCase() === "forbidden"
      }

      size += chunk.value.byteLength
      if (size > 128) {
        return false
      }

      text += decoder.decode(chunk.value, { stream: true })
    }
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }

    return false
  } finally {
    // A tee branch's cancellation may wait for the other branch to finish.
    void reader.cancel().catch(() => {})
  }
}

export const fetchCopilot = async (
  provider: CopilotProviderContext,
  path: string,
  init: CopilotRequestInit,
  options: FetchCopilotOptions = {},
) => {
  if (!provider.token) {
    throw new ProxyNotImplementedError(
      "Copilot token is not configured for copilot-relay.",
    )
  }

  const timeoutMs = options.timeoutMs ?? copilotRequestTimeoutMs
  const signal = createCopilotRequestSignal(options.signal)
  let deliverableSends = 0
  let undeliveredSends = 0
  let authRecoveryUsed = false

  // Ends by returning a response or throwing: every failed send counts against a limit below, and
  // the token is refreshed at most once.
  for (let attempt = 1; ; attempt++) {
    const upstreamRequestId = randomUUID()
    // A refresh is keyed to what this attempt sent, so a token another request
    // already replaced is not refreshed twice.
    const attemptedToken = provider.token!
    registerLogSecret(attemptedToken)
    getRequestTrace()?.protectCredential(attemptedToken)
    const attemptedGeneration = provider.tokenGeneration ?? 0

    let response: Response
    try {
      const started = performance.now()
      logUpstreamLifecycle(
        options.requestId,
        `send upstream method=${init.method ?? "GET"} path=${path} attempt=${attempt} upstream_request_id=${upstreamRequestId}`,
      )
      const headers = buildHeaders({ ...provider, token: attemptedToken }, init, options, upstreamRequestId)
      response = await recordedFetch(
        {
          method: init.method ?? "GET",
          path,
          body: init.body,
          outboundModel: options.outboundModel,
          headers,
          upstreamRequestId,
          signal,
        },
        () => fetchUpstream(`${provider.baseUrl}${path}`, {
          body: init.body,
          headers,
          method: init.method,
          signal,
        }),
      )
      const ms = Math.round(performance.now() - started)
      logUpstreamLifecycle(
        options.requestId,
        `return from upstream method=${init.method ?? "GET"} path=${path} status=${response.status} ms=${ms} attempt=${attempt} upstream_request_id=${upstreamRequestId}`,
      )
      log.debug(
        `${formatRequestId(options.requestId)}Copilot ${init.method ?? "GET"} ${path} -> ${response.status} ${ms}ms (attempt ${attempt}) upstream_request_id=${upstreamRequestId}`,
      )
    } catch (error) {
      const abortError = toCopilotAbortHTTPError(error, signal, timeoutMs)
      if (abortError) {
        logUpstreamLifecycle(
          options.requestId,
          `upstream failed method=${init.method ?? "GET"} path=${path} attempt=${attempt} upstream_request_id=${upstreamRequestId}`,
        )
        throw abortError
      }

      logUpstreamLifecycle(
        options.requestId,
        `upstream failed method=${init.method ?? "GET"} path=${path} attempt=${attempt} upstream_request_id=${upstreamRequestId}`,
      )
      const connectionFailure = findConnectionFailure(error)
      const undelivered = connectionFailure !== undefined && wasNotDelivered(connectionFailure)
      if (undelivered) {
        undeliveredSends++
      } else {
        deliverableSends++
      }

      const failedSends = deliverableSends + undeliveredSends
      if (deliverableSends >= maxDeliverableSends || failedSends >= maxSends) {
        log.error(
          `${formatRequestId(options.requestId)}Copilot ${path} request failed after ${attempt} attempts upstream_request_id=${upstreamRequestId}`,
          error,
        )
        throw connectionFailure === undefined ? error : new CopilotUnreachableError(attempt, error)
      }

      log.error(
        `${formatRequestId(options.requestId)}Copilot ${path} request failed; retrying (${failedSends}/${undelivered ? maxSends : maxDeliverableSends}) upstream_request_id=${upstreamRequestId}`,
        error,
      )
      if (connectionFailure !== undefined) {
        try {
          await timers.setTimeout(Math.min(connectionResetRetryDelayMs * 2 ** (failedSends - 1), maxRetryDelayMs), undefined, { signal })
        } catch (waitError) {
          throw toCopilotAbortHTTPError(waitError, signal, timeoutMs) ?? waitError
        }
      }

      continue
    }

    try {
      signal?.throwIfAborted()
      if (!authRecoveryUsed && provider.refreshToken && await isAuthRejection(response, signal)) {
        authRecoveryUsed = true
        log.info(`${formatRequestId(options.requestId)}Copilot ${path} authentication rejected status=${response.status}; refreshing token`)
        markDiscardedResponse(response)
        await response.body?.cancel()
        signal?.throwIfAborted()
        await recordedRefresh(() => waitWithSignal(provider.refreshToken!(attemptedToken, attemptedGeneration, signal), signal))
        signal?.throwIfAborted()
        log.info(`${formatRequestId(options.requestId)}Copilot token refresh completed; retrying ${path}`)
        continue
      }
    } catch (error) {
      void response.body?.cancel().catch(() => {})
      const abortError = toCopilotAbortHTTPError(error, signal, timeoutMs)
      if (abortError) {
        throw abortError
      }

      log.error(`${formatRequestId(options.requestId)}Copilot token recovery failed; request not replayed`)
      throw new Error("Copilot token recovery failed; request not replayed.")
    }

    if (!shouldRetryResponse(response) || ++deliverableSends >= maxDeliverableSends) {
      return response
    }

    log.error(`${formatRequestId(options.requestId)}Copilot ${path} returned ${response.status}; retrying (${deliverableSends}/${maxDeliverableSends}) upstream_request_id=${upstreamRequestId}`)
    markDiscardedResponse(response)
    await response.body?.cancel()
  }
}

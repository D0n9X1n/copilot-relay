// HTTP server assembly: exposes the Claude Code routes and the OpenAI Responses route Codex uses.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import type { Server } from "node:http"
import { isIPv4 } from "node:net"

import { snapshotProxyConfig, type ProxyConfig, type RelayBindings, type RelayContext, type RouteHandler } from "~/lib/config"
import { createHttpServer, type RelayAnswer, type RelayRequest } from "~/lib/http-server"
import { isDebugLogging, log } from "~/lib/log"
import { snapshotRuntimeState, withRuntimeState } from "~/lib/state"
import { cleanupCapturesIfDue, getReplayRequestId, isReplayTransport, RequestTrace, withRequestTrace } from "~/lib/request-trace"
import { appVersion } from "~/lib/version"
import { claudeRoutes } from "~/routes/claude"
import { responsesRoute } from "~/routes/responses"

const loggedRequestHeaders = [
  "anthropic-beta",
  "anthropic-version",
  "claude-beta",
  "content-type",
]

const readRequestPayloadForLog = async (request: Request): Promise<unknown> => {
  const text = await request.text().catch(() => "")
  if (!text) {
    return undefined
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

const getLoggedHeaders = (headers: Headers): Record<string, string> =>
  Object.fromEntries(
    loggedRequestHeaders.flatMap((name) => {
      const value = headers.get(name)
      return value ? [[name, value]] : []
    }),
  )

const formatStatusLog = (
  requestId: string,
  method: string,
  path: string,
  status: number,
  ms: number,
  errorMessage: string | undefined,
): string => {
  const base = `request_id=${requestId} ${method} ${path} -> ${status} ${ms}ms`
  return status >= 400 && errorMessage ? `${base} error=${JSON.stringify(errorMessage)}` : base
}

// Parse an authority, not an arbitrary URL. WHATWG URL alone would also accept
// userinfo, paths, escaped hostnames and shorthand/octal IPv4 spellings.
const parseAuthority = (authority: string, protocol: string): URL | undefined => {
  if (protocol !== "http:" && protocol !== "https:") {
    return undefined
  }

  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(authority)
  if (!match || (match[2] !== undefined && (Number(match[2]) < 1 || Number(match[2]) > 65535))) {
    return undefined
  }

  try {
    const url = new URL(`${protocol}//${authority}`)
    if (isIPv4(url.hostname) && url.hostname !== match[1]) {
      return undefined
    }

    return url
  } catch {
    return undefined
  }
}

const effectivePort = (url: URL): number => Number(url.port || (url.protocol === "https:" ? 443 : 80))

const isAllowedHostname = (hostname: string, configuredHost: string | undefined): boolean =>
  hostname === "localhost"
  || hostname === "[::1]"
  || (isIPv4(hostname) && hostname.startsWith("127."))
  || (hostname !== "0.0.0.0" && hostname !== "[::]" && hostname === configuredHost)

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest()

/**
 * True when the request carries the relay's apiKey as x-api-key or Authorization: Bearer.
 *
 * The configured key and each presented value are hashed with SHA-256, and timingSafeEqual compares
 * the fixed-length digests, so the comparison never stops at the first byte that differs. Both
 * headers are compared even after one matches.
 */
const presentsApiKey = (headers: Headers, apiKey: string): boolean => {
  const expected = sha256(apiKey)
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1]
  let matched = false
  for (const presented of [headers.get("x-api-key"), bearer]) {
    if (typeof presented === "string" && timingSafeEqual(sha256(presented), expected)) {
      matched = true
    }
  }

  return matched
}

// Routes whose request body is JSON; a body sent with another content type is refused with 415.
const jsonBodyPaths = new Set(["/v1/messages", "/v1/messages/count_tokens", "/v1/responses"])

// Static probes: they answer every caller the same way and never contact Copilot, so health
// checks and Claude Code's reachability probe work without the key. See their handlers below.
const isOpenProbe = (method: string, path: string): boolean =>
  (method === "GET" && path === "/healthz")
  || ((method === "GET" || method === "HEAD") && path === "/api/hello")

// Every route, by method and path. HEAD is answered as GET without the body.
const routes = new Map<string, RouteHandler>([
  ["GET /", () => Response.json({ name: "copilot-relay", status: "ok" })],

  // `version` is the build answering this request, which is what makes it
  // worth serving here: `status` already probes /healthz, so reporting the
  // daemon's own version costs no extra round trip and no new route.
  // Still static — process-local data, never an upstream call.
  ["GET /healthz", () => Response.json({ ok: true, version: appVersion })],

  // Claude Code probes this before and around real traffic. Three call sites in
  // the CLI: a fire-and-forget HEAD connection warmup that reads
  // ANTHROPIC_BASE_URL and lands here, plus a connectivity diagnostic and a
  // startup preflight that currently read the first-party base URL. The
  // preflight gates on status !== 200 and exits the process on failure, so the
  // cost of answering is a static 200 and the cost of not answering is a client
  // that hard-fails if that call site is ever pointed at a configured base URL.
  //
  // Static by design, like /healthz: it must not contact Copilot upstream. It
  // proves the relay is reachable, nothing more.
  ["GET /api/hello", () => new Response(null)],

  ["GET /v1/models", claudeRoutes.listModels],
  ["POST /v1/messages", claudeRoutes.createMessage],
  ["POST /v1/messages/count_tokens", claudeRoutes.countTokens],
  ["POST /v1/responses", responsesRoute],
])

// A URL's path with its percent escapes decoded, except the escapes of reserved characters and %25.
const readPath = (url: URL): string => url.pathname.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
  try {
    return decodeURI(escapes.replaceAll("%25", "%2525"))
  } catch {
    return escapes
  }
})

interface Refusal {
  status: number
  message: string
  // Replaces the plain { error: { message } } body.
  body?: object
  headers?: Record<string, string>
}

export const createServer = (config: ProxyConfig) => {
  // Hot reload mutates config, but cannot rebind the socket. Admission must
  // continue describing this listener until it is restarted.
  const { host, port } = config
  const configuredHost = parseAuthority(host.includes(":") && !host.startsWith("[") ? `[${host}]` : host, "http:")?.hostname

  // Browser-origin and local-request checks, then the optional apiKey, then the content type.
  // Without an apiKey, nothing here authenticates the caller. It reads headers only, so a refused
  // body is neither read nor logged.
  const findRefusal = ({ method, headers, incoming, hasBody }: RelayRequest, url: URL, path: string): Refusal | undefined => {
    // The socket gives the real port. This also pins an ephemeral listener; an unbound
    // in-process app with port 0 has no actual port yet.
    const boundPort = incoming?.socket.localPort ?? port
    const rawTarget = incoming?.url
    // An absolute-form request target names its own authority, which Host must match.
    const absoluteTarget =
      rawTarget && !rawTarget.startsWith("/") ?
        /^(https?):\/\/([^/?#]+)/i.exec(rawTarget)
      : undefined
    const authority =
      absoluteTarget ?
        parseAuthority(absoluteTarget[2], `${absoluteTarget[1].toLowerCase()}:`)
      : parseAuthority(url.host, url.protocol)
    const hostHeader = headers.get("host")
    const headerAuthority = hostHeader === null ? authority : parseAuthority(hostHeader, url.protocol)
    if (!authority || !headerAuthority || url.username || url.password
      || (rawTarget !== undefined && !rawTarget.startsWith("/") && !absoluteTarget)
      || headerAuthority.origin !== authority.origin
      || !isAllowedHostname(authority.hostname, configuredHost)
      || (boundPort !== 0 && effectivePort(authority) !== boundPort)
      || (incoming && (hostHeader === null || url.protocol !== "http:"))) {
      return { status: 403, message: "Request authority is not allowed" }
    }

    const origin = headers.get("origin")
    if (origin !== null) {
      const match = /^(https?:)\/\/([^/?#]+)$/i.exec(origin)
      const parsedOrigin = match ? parseAuthority(match[2], match[1].toLowerCase()) : undefined
      if (!parsedOrigin || parsedOrigin.origin !== authority.origin) {
        return { status: 403, message: "Request origin is not allowed" }
      }
    }

    // Read from the live config on every request, so a hot reload applies to the next one. Checked
    // before the body or any route, including the unknown-route handler that logs payloads.
    const apiKey = config.apiKey
    if (apiKey && !isOpenProbe(method, path) && !presentsApiKey(headers, apiKey)) {
      // Never echo the presented value.
      const message = "Missing or invalid API key: send the relay apiKey as x-api-key or Authorization: Bearer"
      return {
        status: 401,
        message,
        body: { type: "error", error: { type: "authentication_error", message } },
        headers: { "www-authenticate": "Bearer" },
      }
    }

    // A message request that carries a body must declare it as JSON.
    if (
      method === "POST"
      && jsonBodyPaths.has(path)
      && hasBody
      && headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json"
    ) {
      return { status: 415, message: "Content-Type must be application/json" }
    }

    return undefined
  }

  const answer = async (received: RelayRequest, bindings: RelayBindings = {}): Promise<RelayAnswer> => {
    const { method } = received
    const url = new URL(received.url)
    const path = readPath(url)
    const requestId = getReplayRequestId() ?? randomUUID()
    let request: Request | undefined
    const context: RelayContext = {
      config,
      requestId,
      bindings,
      // Made on first use: neither a refusal nor a static answer reads the request.
      get request() {
        request ??= received.toRequest()
        return request
      },
      set request(value) {
        request = value
      },
    }

    const answerUnknown: RouteHandler = async () => {
      const message = "Unsupported Claude API route"
      context.errorMessage = message
      log.error("Unsupported Claude API request", {
        requestId,
        method,
        path,
        headers: getLoggedHeaders(received.headers),
        payload: await readRequestPayloadForLog(context.request),
      })
      return Response.json({ error: { message } }, { status: 500 })
    }

    const handler = routes.get(`${method === "HEAD" ? "GET" : method} ${path}`) ?? answerUnknown

    // An abort reason is not always an Error. It passes through: the client that caused it has gone.
    const orInternalError = async (run: RouteHandler): Promise<Response> => {
      try {
        return await run(context)
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error
        }

        context.errorMessage = error.message
        log.error("Unhandled Claude API request error", { requestId, method, path, error })
        context.trace?.recordFailure("internal-error")
        return Response.json({ error: { message: `Internal server error (request_id=${requestId})` } }, { status: 500 })
      }
    }

    const respond = async (): Promise<Response> => {
      const refusal = findRefusal(received, url, path)
      if (refusal) {
        const { status, message, body = { error: { message } }, headers } = refusal
        context.errorMessage = message
        return Response.json(body, { status, headers })
      }

      if (!path.startsWith("/v1/") && path !== "/v1") {
        return orInternalError(handler)
      }

      const runtime = snapshotRuntimeState()
      runtime.upstreamBaseUrl = config.copilotBaseUrl
      runtime.modelCatalog = config.modelCatalog
      if (method !== "POST") {
        return withRuntimeState(runtime, () => orInternalError(handler))
      }

      if (!isReplayTransport()) {
        cleanupCapturesIfDue()
      }

      // Each request keeps the policy it was admitted with, even across a hot reload.
      const policy = snapshotProxyConfig(config)
      let capture: boolean | "failures" = false
      if (!isReplayTransport()) {
        capture = isDebugLogging() || (policy.captureFailures !== false && "failures")
      }

      const trace = await RequestTrace.create(requestId, context.request, policy, runtime, capture, bindings.upstreamDeadline)
      context.config = policy
      context.trace = trace
      context.request = trace.captureRequest(context.request)

      const response = trace.captureResponse(await withRuntimeState(runtime, () => withRequestTrace(trace, () => orInternalError(handler))))
      trace.responseReady()
      return response
    }

    // Health checks poll the static probes, and their entries would bury real traffic. A probe that
    // fails still gets its summary at info.
    const isProbe = isOpenProbe(method, path)
    log[isProbe ? "debug" : "info"](`request_id=${requestId} request received method=${method} path=${path}`)

    const started = performance.now()
    // Stays 200 when the client leaves before there is an answer.
    let status = 200
    try {
      const response = await orInternalError(respond)
      status = response.status
      response.headers.set("x-copilot-relay-request-id", requestId)
      return {
        response: method === "HEAD" ? new Response(null, response) : response,
        streamed: context.streamed === true,
      }
    } finally {
      const ms = Math.round(performance.now() - started)
      // Exactly one summary per request, whatever happened in the route; deeper diagnostics belong
      // to debug and error entries.
      log[isProbe && status < 400 ? "debug" : "info"](formatStatusLog(requestId, method, path, status, ms, context.errorMessage))
    }
  }

  // Answers a request made in this process, without a socket: tests, replay and the model probe.
  const fetch = async (request: Request, bindings?: RelayBindings): Promise<Response> => {
    const { response } = await answer({
      method: request.method,
      url: request.url,
      headers: request.headers,
      hasBody: request.body !== null,
      toRequest: () => request,
    }, bindings)
    return response
  }

  return {
    answer,
    fetch,
    request: (target: string, init?: RequestInit): Promise<Response> => fetch(new Request(new URL(target, "http://localhost"), init)),
  }
}

export const startServer = (config: ProxyConfig): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createHttpServer(createServer(config).answer, config.host)
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }

    const onListening = () => {
      server.off("error", onError)
      resolve(server)
    }

    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(config.port, config.host)
  })

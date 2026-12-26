// The HTTP client behind every call the relay makes, on node:http and node:https. It answers with
// a fetch Response and fails as fetch does, so callers treat it as fetch. Unlike fetch it keeps
// connections open for longer and can send requests through a proxy.
import { AsyncLocalStorage } from "node:async_hooks"
import http, { type Agent, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http"
import https from "node:https"
import type { Socket } from "node:net"
import { pipeline, type Duplex, type Readable } from "node:stream"
import { clearTimeout, setTimeout } from "node:timers"

export interface HttpRequestInit {
  body?: string
  headers?: Record<string, string>
  method?: string
  /** "error" fails on a redirect instead of following it. */
  redirect?: "error"
  signal?: AbortSignal
}

/** A proxy that tunnels each connection with CONNECT. */
export interface HttpProxy {
  /** The Proxy-Authorization value, when the proxy has credentials. */
  authorization?: string
  host: string
  port: number
  secure: boolean
}

interface HttpClientOptions {
  /** The proxy for a URL. Undefined connects directly. */
  proxyFor?: (url: URL) => HttpProxy | undefined
  /** How long a new connection may take, its TLS handshake included. */
  connectTimeoutMs?: number
  /** How long an open request may wait for the next byte from the server. */
  silenceTimeoutMs?: number
}

// Copilot sends no Keep-Alive hint. It reused a connection idle for 60 s, and one idle for 120 s was
// already closed; 50 s stays under the reused gap.
const idleConnectionMs = 50_000
const maxRedirects = 20
const redirectStatuses = new Set([301, 302, 303, 307, 308])
// The Response constructor refuses a body with these.
const bodylessStatuses = new Set([204, 205, 304])

// A socket keeps the async context it was last used in, and a relay request's context holds that
// request's bodies. Requests are sent from this empty context instead, so an idle connection does
// not keep a finished request in memory.
const outsideRequests = AsyncLocalStorage.snapshot()

// connectionFailureDelivery reads the code and syscall: a request on this connection was never sent.
const limitConnect = (socket: Duplex, readyEvent: "connect" | "secureConnect", ms: number): Duplex => {
  const timer = setTimeout(() => {
    socket.destroy(Object.assign(new Error(`No connection within ${ms} ms`), { code: "ETIMEDOUT", syscall: "connect" }))
  }, ms)
  const clear = () => clearTimeout(timer)
  return socket.once(readyEvent, clear).once("close", clear)
}

const silenceError = (ms: number): Error => new Error(`No data received for ${ms} ms`)

// What a request passes through its agent to createAgent's createConnection.
interface TunnelOptions extends RequestOptions {
  /** Called with the proxy request that opens this request's connection, so it can be cancelled. */
  onTunnel?: (tunnel: ClientRequest) => void
}

// Asks a proxy for a tunnel to `target`, a host:port pair, and hands over the raw connection.
const openTunnel = (
  proxy: HttpProxy,
  target: string,
  limits: { connect: number; silence: number },
  done: (error: Error | null, socket?: Duplex) => void,
): ClientRequest => {
  const request = (proxy.secure ? https : http).request({
    // One connection per tunnel; it is kept open as the tunnel, not as a proxy connection.
    agent: false,
    headers: {
      host: target,
      "proxy-connection": "keep-alive",
      ...(proxy.authorization && { "proxy-authorization": proxy.authorization }),
    },
    host: proxy.host,
    method: "CONNECT",
    path: target,
    port: proxy.port,
    timeout: limits.silence,
  })
  request.on("socket", (socket) => limitConnect(socket, proxy.secure ? "secureConnect" : "connect", limits.connect))
  request.on("timeout", () => request.destroy(silenceError(limits.silence)))
  request.on("error", done)
  request.on("connect", (response, socket) => {
    if (response.statusCode === 200) {
      done(null, socket)
      return
    }

    socket.destroy()
    done(new Error(`Proxy response (${response.statusCode}) !== 200 when HTTP Tunneling`))
  })
  request.end()
  return request
}

// zlib is loaded only for a compressed answer. A flush after each read passes on what a stream has
// sent so far, and accepts an answer that ends without its trailer.
const decoderFor = (encoding: string | undefined): Duplex | undefined => {
  // x-gzip is gzip's older name, which some gateways still use.
  const name = encoding?.trim().toLowerCase().replace("x-gzip", "gzip")
  if (name !== "br" && name !== "gzip") {
    return undefined
  }

  const { constants, createBrotliDecompress, createGunzip } = process.getBuiltinModule("node:zlib")
  const flush = name === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH
  return (name === "br" ? createBrotliDecompress : createGunzip)({ flush, finishFlush: flush })
}

// Reads up to 64 KiB ahead of the consumer. So a slow client slows the server down, and a short
// answer that nobody reads, such as an error's, still arrives whole and frees its connection.
const toBodyStream = (source: Readable, signal: AbortSignal | undefined): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      source.on("data", (chunk: Uint8Array) => {
        controller.enqueue(chunk)
        if (controller.desiredSize! <= 0) {
          source.pause()
        }
      })
      source.on("end", () => controller.close())
      source.on("error", (error) => {
        controller.error(signal?.aborted ? signal.reason : new TypeError("terminated", { cause: error }))
      })
    },
    pull: () => {
      source.resume()
    },
    cancel: () => {
      source.destroy()
    },
  }, { highWaterMark: 64 * 1024, size: (chunk) => chunk!.byteLength })

const toResponse = (message: IncomingMessage, source: Readable, url: URL, signal: AbortSignal | undefined): Response => {
  const headers = new Headers()
  for (let index = 0; index < message.rawHeaders.length; index += 2) {
    headers.append(message.rawHeaders[index], message.rawHeaders[index + 1])
  }

  const status = message.statusCode!
  const bodyless = bodylessStatuses.has(status)
  const response = new Response(bodyless ? null : toBodyStream(source, signal), {
    status,
    statusText: message.statusMessage,
    headers,
  })
  if (bodyless) {
    source.resume()
  }

  // The Response constructor cannot set url; upstream error logs report it.
  Object.defineProperty(response, "url", { value: url.href })
  return response
}

export class HttpClient {
  private readonly agents = new Map<string, Agent>()
  private readonly limits: { connect: number; silence: number }
  private readonly proxyFor: (url: URL) => HttpProxy | undefined

  constructor(options: HttpClientOptions = {}) {
    this.proxyFor = options.proxyFor ?? (() => undefined)
    this.limits = { connect: options.connectTimeoutMs ?? 10_000, silence: options.silenceTimeoutMs ?? 300_000 }
  }

  /** Follows redirects. Rejects with the signal's reason, or with "fetch failed" and the cause. */
  async fetch(input: string, init: HttpRequestInit = {}): Promise<Response> {
    let { body, headers = {}, method = "GET" } = init

    try {
      let url = new URL(input)
      for (let redirects = 0; ; redirects++) {
        const response = await this.send(url, { body, headers, method, signal: init.signal })
        const location = redirectStatuses.has(response.status) ? response.headers.get("location") : null
        if (location === null) {
          return response
        }

        void response.body?.cancel()
        if (init.redirect === "error" || redirects === maxRedirects) {
          throw new Error("unexpected redirect")
        }

        const next = new URL(location, url)
        if (next.origin !== url.origin) {
          headers = Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"))
        }

        // As browsers do: only 307 and 308 send a POST again.
        if (method !== "GET" && (response.status === 303 || (response.status < 303 && method === "POST"))) {
          method = "GET"
          body = undefined
        }

        url = next
      }
    } catch (error) {
      throw init.signal?.aborted ? init.signal.reason : new TypeError("fetch failed", { cause: error })
    }
  }

  /** Sends one request and answers once its headers arrive. */
  async send(url: URL, init: Omit<HttpRequestInit, "redirect">): Promise<Response> {
    const { headers, method, signal } = init
    // The listeners below live as long as the reply and keep every variable they can see, so the body
    // is dropped as soon as it is handed over.
    let { body } = init
    signal?.throwIfAborted()

    return outsideRequests(() => new Promise<Response>((resolve, reject) => {
      const secure = url.protocol === "https:"
      let tunnel: ClientRequest | undefined
      const options: TunnelOptions = {
        agent: this.agentFor(url),
        // What fetch sends by default. GitHub refuses a request without a user agent.
        headers: {
          accept: "*/*",
          "accept-encoding": secure ? "br, gzip" : "gzip",
          "accept-language": "*",
          "sec-fetch-mode": "cors",
          "user-agent": "node",
          ...headers,
        },
        method,
        onTunnel: (opening) => {
          tunnel = opening
        },
        timeout: this.limits.silence,
      }
      const request = (secure ? https : http).request(url, options)
      // The body the caller reads, once the headers have arrived.
      let source: Readable | undefined
      let connection: Socket | undefined

      const fail = (error: Error) => {
        reject(error)
        if (source === undefined) {
          request.destroy(error)
          // The request has no socket of its own until its tunnel is open.
          tunnel?.destroy()
        } else {
          source.destroy(error)
        }
      }

      const onAbort = () => fail(new Error("aborted"))
      const onSilence = () => {
        // Paused means the caller is slow, not the server, so wait for another period.
        if (source?.isPaused()) {
          connection?.setTimeout(this.limits.silence)
          return
        }

        fail(silenceError(this.limits.silence))
      }

      // The signal and the connection both outlive this request.
      const release = () => {
        signal?.removeEventListener("abort", onAbort)
        connection?.off("timeout", onSilence)
      }

      signal?.addEventListener("abort", onAbort, { once: true })
      request.on("socket", (socket) => {
        connection = socket.on("timeout", onSilence)
      })
      request.on("error", fail)
      request.on("close", () => {
        if (source === undefined) {
          release()
        }
      })
      request.on("response", (message) => {
        const decoder = decoderFor(message.headers["content-encoding"])
        source = decoder === undefined ? message : pipeline(message, decoder, () => {})
        source.on("close", release)
        // The server gets a full period again after a slow caller.
        source.on("resume", () => connection?.setTimeout(this.limits.silence))

        try {
          resolve(toResponse(message, source, url, signal))
        } catch (error) {
          // A status or header that Response refuses.
          fail(error as Error)
        }
      })
      request.end(body)
      body = undefined
    }))
  }

  /** Closes idle connections. One in use closes once it has been idle for its usual time. */
  close(): void {
    for (const agent of this.agents.values()) {
      for (const socket of Object.values(agent.freeSockets).flatMap((sockets) => sockets ?? [])) {
        socket.destroy()
      }
    }
  }

  // One agent, and so one connection pool, per protocol and proxy.
  private agentFor(url: URL): Agent {
    const proxy = this.proxyFor(url)
    const key = `${url.protocol}${proxy === undefined ? "" : `${proxy.host}:${proxy.port}`}`
    let agent = this.agents.get(key)
    if (agent === undefined) {
      agent = this.createAgent(url.protocol === "https:", proxy)
      this.agents.set(key, agent)
    }

    return agent
  }

  private createAgent(secure: boolean, proxy: HttpProxy | undefined): Agent {
    const agent = new (secure ? https : http).Agent({ keepAlive: true, timeout: idleConnectionMs })
    const connect = agent.createConnection.bind(agent)
    const readyEvent = secure ? "secureConnect" : "connect"

    agent.createConnection = (options: TunnelOptions, callback) => {
      const { onTunnel } = options
      // The agent keeps these options with the connection, and the callback would keep its request.
      options.onTunnel = undefined
      if (proxy === undefined) {
        return limitConnect(connect(options)!, readyEvent, this.limits.connect)
      }

      const host = options.host?.includes(":") ? `[${options.host}]` : options.host
      const tunnel = openTunnel(proxy, `${host}:${options.port}`, this.limits, (error, socket) => {
        if (socket === undefined || !secure) {
          callback?.(error, socket!)
          return
        }

        callback?.(null, limitConnect(connect({ ...options, socket } as typeof options)!, readyEvent, this.limits.connect))
      })
      onTunnel?.(tunnel)
      return undefined
    }

    return agent
  }
}

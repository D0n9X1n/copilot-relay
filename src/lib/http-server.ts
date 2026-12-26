// The relay's HTTP layer on node:http. Hands each request to one function as a web Request, made
// only when something reads it, and writes the web Response it returns.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

/** One request as the relay's routing sees it, from a socket or from a call in this process. */
export interface RelayRequest {
  method: string
  url: string
  headers: Headers
  hasBody: boolean
  // Set for a request from a socket only.
  incoming?: IncomingMessage
  // The request with its body and abort signal. A refused request never asks for it, so its body
  // is never read.
  toRequest: () => Request
}

export interface RelayAnswer {
  response: Response
  // The body is sent as it is produced. Any other body is sent whole, with its length.
  streamed: boolean
}

const plainText = "text/plain; charset=UTF-8"
// How long, and for how much, the rest of an upload is read after its answer has been sent.
const maxDrainMs = 500
const maxDrainBytes = 64 * 1024 * 1024

// The full URL a request asks for, or undefined when its target or Host cannot form one. Admission
// checks the authority; this refuses only what URL parsing would silently turn into another host.
const readUrl = (incoming: IncomingMessage, defaultHost: string): string | undefined => {
  const target = incoming.url ?? ""
  try {
    if (/^https?:\/\//.test(target)) {
      return new URL(target).href
    }

    const host = incoming.headers.host || defaultHost
    const url = new URL(`http://${host}${target}`)
    return url.hostname.length === host.length || url.hostname === host.replace(/:\d+$/, "") ? url.href : undefined
  } catch {
    return undefined
  }
}

const readHeaders = (incoming: IncomingMessage): Headers => {
  const headers = new Headers()
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1])
  }

  return headers
}

// highWaterMark 0: a chunk leaves the socket only when the body's reader asks for it. Cancelling
// leaves the connection open, so the client still gets its answer.
const readBody = (incoming: IncomingMessage): ReadableStream<Uint8Array> => {
  const chunks = incoming.iterator({ destroyOnReturn: false })
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await chunks.next()
      if (next.done) {
        controller.close()
      } else {
        controller.enqueue(next.value as Uint8Array)
      }
    },
  }, { highWaterMark: 0 })
}

// An answer can go out before its upload has ended. Dropping the rest lets the client finish
// sending and read the answer, and keeps the connection usable; an upload that goes on too long
// loses its connection instead.
const drainUpload = (incoming: IncomingMessage): void => {
  if (incoming.complete || incoming.destroyed) {
    return
  }

  let size = 0
  const drop = (chunk: Uint8Array) => {
    size += chunk.byteLength
    if (size > maxDrainBytes) {
      incoming.socket.destroySoon()
    }
  }

  const timer = setTimeout(() => incoming.socket.destroySoon(), maxDrainMs)
  incoming.on("data", drop)
  incoming.once("close", () => clearTimeout(timer))
  incoming.resume()
}

const writeResponse = async ({ response, streamed }: RelayAnswer, outgoing: ServerResponse): Promise<void> => {
  try {
    const headers = Object.fromEntries(response.headers)
    headers["content-type"] ??= plainText
    if (!response.body) {
      outgoing.writeHead(response.status, headers).end()
      return
    }

    if (!streamed) {
      const body = new Uint8Array(await response.arrayBuffer())
      headers["content-length"] = String(body.byteLength)
      outgoing.writeHead(response.status, headers).end(body)
      return
    }

    // The first event can be a while; the headers tell the client now that the answer has begun.
    outgoing.writeHead(response.status, headers).flushHeaders()
    const reader = response.body.getReader()
    let resume: (() => void) | undefined
    outgoing.on("drain", () => resume?.())
    outgoing.once("close", () => {
      void reader.cancel().catch(() => {})
      resume?.()
    })

    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      // False when the client reads more slowly than Copilot sends: nothing more is read from
      // Copilot until the client catches up. A closed connection never drains; the next read ends
      // the loop, because closing cancelled the body.
      if (!outgoing.write(next.value) && !outgoing.destroyed) {
        await new Promise<void>((resolve) => {
          resume = resolve
        })
      }
    }

    outgoing.end()
  } catch (error) {
    // Closing without the final chunk tells the client that the answer is incomplete.
    console.error(error)
    outgoing.destroy()
  }
}

/** A server that answers every request with `answer`. `defaultHost` stands in for a missing Host. */
export const createHttpServer = (answer: (request: RelayRequest) => Promise<RelayAnswer>, defaultHost: string): Server =>
  createServer(async (incoming, outgoing) => {
    const method = incoming.method ?? "GET"
    const url = readUrl(incoming, defaultHost)
    if (url === undefined) {
      outgoing.writeHead(400, { "content-type": plainText }).end()
      return
    }

    // A web Request passes its signal on only while the Request itself is in memory, so it is held
    // here until the connection closes. Otherwise a client that leaves during a long wait for
    // Copilot would not end the Copilot call.
    let request: Request | undefined
    const client = new AbortController()
    outgoing.once("finish", () => drainUpload(incoming))
    outgoing.once("close", () => {
      if (!outgoing.writableFinished) {
        client.abort(incoming.errored ? String(incoming.errored) : "Client connection prematurely closed.")
      }

      request = undefined
    })

    const toRequest = (headers: Headers): Request => {
      // A web Request takes no TRACE method and no GET or HEAD body; nothing reads either.
      const bodyless = ["GET", "HEAD", "TRACE"].includes(method)
      request = new Request(url, {
        method: bodyless ? "GET" : method,
        headers,
        signal: client.signal,
        ...(!bodyless && { body: readBody(incoming), duplex: "half" }),
      } as RequestInit)
      return request
    }

    let reply: RelayAnswer
    try {
      const headers = readHeaders(incoming)
      reply = await answer({
        method,
        url,
        headers,
        hasBody: headers.has("transfer-encoding") || Number(headers.get("content-length") ?? 0) > 0,
        incoming,
        toRequest: () => toRequest(headers),
      })
    } catch {
      reply = { response: new Response(null, { status: 500 }), streamed: false }
    }

    await writeResponse(reply, outgoing)
  })

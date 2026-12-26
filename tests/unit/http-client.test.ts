import assert from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import { getEventListeners, once } from "node:events"
import http, { type IncomingHttpHeaders, type RequestListener } from "node:http"
import https from "node:https"
import net from "node:net"
import test, { type TestContext } from "node:test"
import tls from "node:tls"
import v8 from "node:v8"
import vm from "node:vm"
import { brotliCompressSync, createGzip, gzipSync } from "node:zlib"

import { connectionFailureDelivery } from "../../src/lib/connection-failure"
import { HttpClient } from "../../src/lib/http-client"
import { startRecordingProxy, waitForNoConnections } from "../fixtures/network"

// A self-signed certificate for localhost and 127.0.0.1, made for these tests and used nowhere else.
const testKey = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgJLENrwwrLEtHTvnc
lkoG12AFW5zio24rx3MHYKL68+ahRANCAARElOwKt8NsjIq4je1qtJLHiDy2m+qI
vrRfiNEF4BnxFxv+sH02xYTfRamheVpsWyYH/De3g9XJq78lQWC7Bjpn
-----END PRIVATE KEY-----`
const testCertificate = `-----BEGIN CERTIFICATE-----
MIIBejCCASCgAwIBAgIUYcHA8T4Wjibmztcq0mCZfkJcaEYwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyNjAzMTkxMloYDzIxMjYxMjAy
MDMxOTEyWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARElOwKt8NsjIq4je1qtJLHiDy2m+qIvrRfiNEF4BnxFxv+sH02xYTf
RamheVpsWyYH/De3g9XJq78lQWC7Bjpno04wTDAdBgNVHQ4EFgQUGg2T7FPhbt+I
i/nVPcUnBb3VOPUwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIhAMlrfIWF7w90QEUcBnp4uV14JptI
OL0IGyJiY35/n/yhAiBaI/UHcGweeDXJQo68X8KS8lkhcgqWGyLWgfRwx7tFug==
-----END CERTIFICATE-----`

const listen = async (t: TestContext, server: net.Server): Promise<number> => {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    if (server instanceof http.Server || server instanceof https.Server) {
      server.closeAllConnections()
    }

    server.close()
  })
  return (server.address() as net.AddressInfo).port
}

const serve = async (t: TestContext, handler: RequestListener): Promise<string> =>
  `http://127.0.0.1:${await listen(t, http.createServer(handler))}`

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(() => assert.fail("Expected a rejection"), (error: unknown) => error)

test("a request carries fetch's default headers, and the caller's own replace them", async (t) => {
  const received: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders }> = []
  const origin = await serve(t, ({ method, url, headers }, response) => {
    received.push({ method, url, headers })
    response.end()
  })
  const client = new HttpClient()

  await (await client.fetch(`${origin}/models?a=1`)).text()
  await (await client.fetch(origin, { method: "POST", body: "é", headers: { accept: "text/plain", "user-agent": "test" } })).text()

  const { host, ...defaults } = received[0].headers
  assert.equal(`http://${host}`, origin)
  assert.deepEqual([received[0].method, received[0].url], ["GET", "/models?a=1"])
  assert.deepEqual(defaults, {
    accept: "*/*",
    "accept-encoding": "gzip",
    "accept-language": "*",
    connection: "keep-alive",
    "sec-fetch-mode": "cors",
    "user-agent": "node",
  })
  assert.equal(received[1].headers.accept, "text/plain")
  assert.equal(received[1].headers["user-agent"], "test")
  assert.equal(received[1].headers["content-length"], "2")
})

test("a response keeps its status, headers and URL, and a 204 has no body", async (t) => {
  const origin = await serve(t, (request, response) => {
    if (request.url === "/empty") {
      response.writeHead(204).end()
      return
    }

    response.writeHead(429, "Slow Down", [["x-one", "1"], ["set-cookie", "a=1"], ["set-cookie", "b=2"]]).end("wait")
  })
  const client = new HttpClient()

  const limited = await client.fetch(`${origin}/limited`)
  assert.deepEqual([limited.status, limited.statusText, limited.ok, limited.url], [429, "Slow Down", false, `${origin}/limited`])
  assert.equal(limited.headers.get("x-one"), "1")
  assert.deepEqual(limited.headers.getSetCookie(), ["a=1", "b=2"])
  assert.equal(await limited.text(), "wait")

  const empty = await client.fetch(`${origin}/empty`)
  assert.equal(empty.status, 204)
  assert.equal(empty.body, null)
})

// Why: Response throws on a status it does not know. Thrown inside a socket callback, that would end
// the whole relay.
test("a status that Response refuses fails the request only", async (t) => {
  const origin = await serve(t, (_request, response) => response.writeHead(999).end("odd"))
  const error = await rejectionOf(new HttpClient().fetch(origin))
  assert.ok(error instanceof TypeError && error.cause instanceof RangeError, String(error))
})

test("a compressed body is decoded", async (t) => {
  const origin = await serve(t, (request, response) => {
    const encoding = request.url!.slice(1)
    const encode = { gzip: gzipSync, "x-gzip": gzipSync, br: brotliCompressSync, unknown: Buffer.from }[encoding]!
    response.writeHead(200, { "content-encoding": encoding }).end(encode("plain text"))
  })
  const client = new HttpClient()

  for (const encoding of ["gzip", "x-gzip", "br", "unknown"]) {
    assert.equal(await (await client.fetch(`${origin}/${encoding}`)).text(), "plain text", encoding)
  }
})

// Why: an event stream can be compressed too, and a client must see each event as it is sent.
test("a compressed stream is passed on before it ends", { timeout: 10_000 }, async (t) => {
  const origin = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-encoding": "gzip" })
    const gzip = createGzip()
    gzip.pipe(response)
    gzip.write("data: first\n\n")
    gzip.flush()
  })

  const reader = (await new HttpClient().fetch(origin)).body!.getReader()
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "data: first\n\n")
  await reader.cancel()
})

test("an abort rejects with the signal's reason, before the headers and during the body", { timeout: 10_000 }, async (t) => {
  const closed: Array<Promise<unknown>> = []
  const origin = await serve(t, (request, response) => {
    closed.push(once(response, "close"))
    if (request.url === "/body") {
      response.write("start")
    }
  })
  const client = new HttpClient()
  const reason = new DOMException("The operation timed out.", "TimeoutError")

  const waiting = new AbortController()
  const pending = rejectionOf(client.fetch(`${origin}/headers`, { signal: waiting.signal }))
  while (closed.length === 0) {
    await sleep(5)
  }

  waiting.abort(reason)
  assert.equal(await pending, reason)

  const reading = new AbortController()
  const reader = (await client.fetch(`${origin}/body`, { signal: reading.signal })).body!.getReader()
  await reader.read()
  const next = rejectionOf(reader.read())
  reading.abort(reason)
  assert.equal(await next, reason)

  assert.equal(await rejectionOf(client.fetch(origin, { signal: AbortSignal.abort(reason) })), reason)
  // The server is told at once, so Copilot stops generating.
  await Promise.all(closed)
  assert.equal(closed.length, 2)
})

test("cancelling a body closes its connection", { timeout: 10_000 }, async (t) => {
  const closed = Promise.withResolvers<void>()
  const origin = await serve(t, (_request, response) => {
    response.on("close", closed.resolve)
    response.write("start")
  })

  await (await new HttpClient().fetch(origin)).body!.cancel()
  await closed.promise
})

// Why: the retry rules depend on these. A connection that never opened sent nothing; one that broke
// later may have delivered a request that Copilot bills.
test("a failure says whether the request can have arrived", { timeout: 10_000 }, async (t) => {
  // Accepts connections and never answers the TLS handshake.
  const silent = `https://127.0.0.1:${await listen(t, net.createServer(() => {}))}`
  const hangsUp = await serve(t, (request) => request.socket.destroy())
  const client = new HttpClient({ connectTimeoutMs: 50 })

  const cases: Array<[string, "undelivered" | "unknown"]> = [
    [silent, "undelivered"],
    ["http://127.0.0.1:1", "undelivered"],
    [hangsUp, "unknown"],
  ]
  for (const [url, delivery] of cases) {
    const error = await rejectionOf(client.fetch(url, { method: "POST", body: "{}" }))
    assert.ok(error instanceof TypeError && error.message === "fetch failed", String(error))
    assert.equal(connectionFailureDelivery(error), delivery, url)
  }
})

test("a connection lost during the body ends the read with an error", async (t) => {
  const origin = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-length": "100" }).write("start")
    setTimeout(() => response.destroy(), 20)
  })

  const error = await rejectionOf((await new HttpClient().fetch(origin)).text())
  assert.ok(error instanceof TypeError && error.message === "terminated", String(error))
  assert.equal((error.cause as NodeJS.ErrnoException).code, "ECONNRESET")
})

test("a server that goes silent is given up on, before the headers and during the body", { timeout: 10_000 }, async (t) => {
  const origin = await serve(t, (request, response) => {
    if (request.url === "/body") {
      response.write("start")
    }
  })
  const client = new HttpClient({ silenceTimeoutMs: 100 })

  const failed = await rejectionOf(client.fetch(`${origin}/headers`)) as Error
  assert.match(String(failed.cause), /No data received for 100 ms/)
  // The request may have arrived, but no connection broke.
  assert.equal(connectionFailureDelivery(failed), undefined)

  const terminated = await rejectionOf((await client.fetch(`${origin}/body`)).text()) as Error
  assert.match(String(terminated.cause), /No data received for 100 ms/)
})

// Why: a client that reads slowly leaves the connection quiet, but the server has done its part.
test("a slow reader is not taken for a silent server", { timeout: 20_000 }, async (t) => {
  const size = 32 * 1024 * 1024
  const origin = await serve(t, (_request, response) => response.end(Buffer.alloc(size)))
  const response = await new HttpClient({ silenceTimeoutMs: 100 }).fetch(origin)

  await sleep(500)
  assert.equal((await response.arrayBuffer()).byteLength, size)
})

// Why: reading ahead without a limit would hold a whole answer in memory for a client that stopped.
test("a body that nobody reads stops the server from sending", async (t) => {
  // One piece at a time: Windows takes a single write of any size whole, read or not.
  const piece = Buffer.alloc(1024 * 1024)
  const pieces = 64
  let sent = 0
  const origin = await serve(t, (_request, response) => {
    const sendNext = () => {
      if (sent < pieces) {
        sent++
        response.write(piece, sendNext)
      }
    }

    sendNext()
  })
  const response = await new HttpClient().fetch(origin)

  await sleep(500)
  assert.ok(sent < pieces / 2, `${sent} of ${pieces} MiB sent`)
  await response.body!.cancel()
})

test("a short answer that nobody reads frees its connection for the next request", async (t) => {
  const ports = new Set<number | undefined>()
  const origin = await serve(t, (request, response) => {
    ports.add(request.socket.remotePort)
    response.writeHead(502).write("bad ")
    setTimeout(() => response.end("gateway"), 10)
  })
  const client = new HttpClient()

  await client.fetch(origin)
  await sleep(50)
  await client.fetch(origin)
  assert.equal(ports.size, 1)
})

// Why: a request's signal can outlive it, and a listener left on it would keep the request.
test("a finished request leaves no listener on its signal", async (t) => {
  const origin = await serve(t, (_request, response) => response.end("ok"))
  const { signal } = new AbortController()

  await (await new HttpClient().fetch(origin, { signal })).text()
  await rejectionOf(new HttpClient().fetch("http://127.0.0.1:1", { signal }))
  await sleep(20)
  assert.equal(getEventListeners(signal, "abort").length, 0)
})

test("redirects are followed as fetch follows them", async (t) => {
  const seen: string[] = []
  const other = await serve(t, (request, response) => {
    seen.push(`${request.method} other ${request.headers.authorization}`)
    response.end("moved")
  })
  const origin = await serve(t, (request, response) => {
    seen.push(`${request.method} ${request.url} ${request.headers.authorization}`)
    const location = { "/303": "/end", "/307": "/end", "/away": other, "/loop": "/loop" }[request.url!]
    response.writeHead(location ? Number(request.url!.slice(1)) || 302 : 200, location ? { location } : {}).end("end")
  })
  const client = new HttpClient()
  const init = { method: "POST", body: "{}", headers: { authorization: "secret" } }

  assert.equal((await client.fetch(`${origin}/303`, init)).url, `${origin}/end`)
  await client.fetch(`${origin}/307`, init)
  assert.equal(await (await client.fetch(`${origin}/away`, init)).text(), "moved")
  assert.deepEqual(seen, [
    "POST /303 secret",
    "GET /end secret",
    "POST /307 secret",
    "POST /end secret",
    "POST /away secret",
    "GET other undefined",
  ])

  await assert.rejects(client.fetch(`${origin}/loop`), { message: "fetch failed" })
  await assert.rejects(client.fetch(`${origin}/303`, { redirect: "error" }), { message: "fetch failed" })
})

// Why: Copilot is reached over TLS. The certificate must be checked against the trusted ones and the
// host's name, also when a proxy sits between, and the proxy must see only ciphertext.
test("TLS is verified, directly and through a proxy, and its connection is reused", async (t) => {
  let connections = 0
  const server = https.createServer({ key: testKey, cert: testCertificate }, (_request, response) => response.end("secure"))
  server.on("secureConnection", () => {
    connections++
  })
  const port = await listen(t, server)
  const proxy = await startRecordingProxy()
  t.after(() => proxy.close())
  const { hostname, port: proxyPort } = new URL(proxy.url)
  const proxied = { proxyFor: () => ({ host: hostname, port: Number(proxyPort), secure: false }) }

  const untrusted = await rejectionOf(new HttpClient(proxied).fetch(`https://localhost:${port}`)) as Error
  assert.equal((untrusted.cause as NodeJS.ErrnoException).code, "DEPTH_ZERO_SELF_SIGNED_CERT")

  const trusted = tls.getCACertificates("default")
  tls.setDefaultCACertificates([...trusted, testCertificate])
  t.after(() => tls.setDefaultCACertificates(trusted))
  proxy.records.length = 0
  connections = 0
  const clients = [new HttpClient(), new HttpClient(proxied)]
  for (const client of clients) {
    for (let count = 0; count < 2; count++) {
      assert.equal(await (await client.fetch(`https://localhost:${port}`)).text(), "secure")
      await sleep(20)
    }
  }

  assert.equal(connections, 2)
  assert.deepEqual(proxy.records.map(({ method, target }) => [method, target]), [["CONNECT", `localhost:${port}`]])

  // Closing a client ends its idle connections, the one inside the tunnel included.
  clients.forEach((client) => client.close())
  await waitForNoConnections(server)
})

test("a proxy that refuses the tunnel fails the request with its status", async (t) => {
  const proxy = await startRecordingProxy({ refuseAll: true })
  t.after(() => proxy.close())
  const { hostname, port } = new URL(proxy.url)
  const client = new HttpClient({ proxyFor: () => ({ host: hostname, port: Number(port), secure: false }) })

  const error = await rejectionOf(client.fetch("https://copilot.test/")) as Error
  assert.match(String(error.cause), /Proxy response \(403\) !== 200/)
  assert.equal(connectionFailureDelivery(error), undefined)
})

// Why: a proxy can accept a connection and never answer. Each cancelled turn would then leave a
// socket open until the silence limit ends it, five minutes later.
test("cancelling a request ends the tunnel it was waiting for", { timeout: 10_000 }, async (t) => {
  const proxy = net.createServer()
  const port = await listen(t, proxy)
  const client = new HttpClient({ proxyFor: () => ({ host: "127.0.0.1", port, secure: false }) })
  const controller = new AbortController()

  const pending = rejectionOf(client.fetch("https://copilot.test/", { signal: controller.signal }))
  const [socket] = await once(proxy, "connection") as [net.Socket]
  await once(socket, "data")
  const closed = once(socket, "close")
  controller.abort()

  assert.equal(await pending, controller.signal.reason)
  await closed
})

// Why: a relay request's async context, and what the client was given for it, hold its bodies. An idle
// connection stays open for 50 seconds, and with 20 of them the relay would hold 20 finished requests.
test("an idle connection does not keep the request that used it in memory", async (t) => {
  v8.setFlagsFromString("--expose-gc")
  const collect = vm.runInNewContext("gc") as () => void
  const origin = await serve(t, (_request, response) => response.end("ok"))
  const proxy = await startRecordingProxy()
  t.after(() => proxy.close())
  const { hostname, port } = new URL(proxy.url)
  const clients = [new HttpClient(), new HttpClient({ proxyFor: () => ({ host: hostname, port: Number(port), secure: false }) })]
  const context = new AsyncLocalStorage<object>()
  const send = (client: HttpClient): Promise<Array<WeakRef<object>>> => {
    const request = {}
    return context.run(request, async () => {
      const { signal } = new AbortController()
      await (await client.fetch(origin, { signal })).text()
      return [new WeakRef(request), new WeakRef(signal)]
    })
  }

  const references: Array<WeakRef<object>> = []
  for (const client of clients) {
    references.push(...await send(client), ...await send(client))
  }

  for (let round = 0; round < 20 && references.some((reference) => reference.deref()); round++) {
    await sleep(10)
    collect()
  }

  assert.deepEqual(references.map((reference) => reference.deref() === undefined), references.map(() => true))
})

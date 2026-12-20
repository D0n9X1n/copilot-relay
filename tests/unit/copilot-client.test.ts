import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-client-test-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { connectionResetRetryDelayMs, fetchCopilot } = await import("../../src/copilot/client")
const { HTTPError } = await import("../../src/lib/error")
const { withRecordedTransport } = await import("../../src/lib/request-trace")
const { flushLogs, log } = await import("../../src/lib/log")

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

// An upstream that counts the TCP connections it accepts. Like Copilot, it sends no Keep-Alive
// hint, and it never closes an idle connection itself, so only the relay's client can close one.
const countingUpstream = async () => {
  let connections = 0
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  server.keepAliveTimeout = 0
  server.on("connection", () => {
    connections++
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    connections: () => connections,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const get = async (baseUrl: string): Promise<void> => {
  const response = await fetchCopilot({ baseUrl, token: "test-token", vsCodeVersion: "1.99.3" }, "/models", { method: "GET" })
  await response.text()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// undici 7.28 held each request on a reused idle connection for an unref'd setTimeout(0). On
// Windows that lasts until the next system timer tick unless other I/O wakes the event loop.
test("a request on a reused idle upstream connection does not wait for a zero-delay timer", async (t) => {
  const upstream = await countingUpstream()
  t.after(() => upstream.close())

  await get(upstream.baseUrl)
  await sleep(100)

  const original = globalThis.setTimeout
  const delays: Array<number | undefined> = []
  const recording = ((callback: (...args: Array<unknown>) => void, delay?: number, ...args: Array<unknown>) => {
    delays.push(delay)
    return original(callback, delay, ...args)
  }) as typeof setTimeout
  t.mock.method(globalThis, "setTimeout", recording)

  await get(upstream.baseUrl)
  t.mock.restoreAll()

  assert.equal(upstream.connections(), 1, "the second request must reuse the idle connection")
  assert.deepEqual(delays.filter((delay) => !delay), [])
})

// Copilot sends no Keep-Alive hint, so undici's 4 s default closed every upstream connection idle
// for longer, and the next request paid for a new TCP and TLS handshake.
test("an upstream connection idle for longer than undici's 4 s default is reused", async (t) => {
  const upstream = await countingUpstream()
  t.after(() => upstream.close())

  await get(upstream.baseUrl)
  await sleep(5_500)
  await get(upstream.baseUrl)

  assert.equal(upstream.connections(), 1)
})

test("a request sends x-github-api-version 2025-04-01 unless it names another version", async (t) => {
  const versions: Array<string | undefined> = []
  const server = createServer((request, response) => {
    const version = request.headers["x-github-api-version"]
    versions.push(Array.isArray(version) ? version[0] : version)
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  assert(address && typeof address === "object")
  const provider = { baseUrl: `http://127.0.0.1:${address.port}`, token: "test-token", vsCodeVersion: "1.99.3" }

  await (await fetchCopilot(provider, "/chat/completions", { method: "POST", body: "{}" })).text()
  await (await fetchCopilot(provider, "/models", { method: "GET" }, { apiVersion: "2026-06-01" })).text()

  assert.deepEqual(versions, ["2025-04-01", "2026-06-01"])
})

// An upstream that resets the first connection before answering, then answers 200.
const resettingUpstream = async () => {
  const arrivals: number[] = []
  const server = createServer((request, response) => {
    arrivals.push(performance.now())
    if (arrivals.length === 1) {
      request.socket.destroy()
      return
    }

    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    arrivals,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("a reset connection is retried after a wait, not at once", async (t) => {
  const upstream = await resettingUpstream()
  t.after(() => upstream.close())

  const response = await fetchCopilot(
    { baseUrl: upstream.baseUrl, token: "test-token", vsCodeVersion: "1.99.3" },
    "/chat/completions",
    { method: "POST", body: "{}" },
  )
  await response.text()

  assert.equal(response.status, 200)
  assert.equal(upstream.arrivals.length, 2)
  // Resets come in bursts, and a send within a second of one often fails as well.
  assert.equal(connectionResetRetryDelayMs, 2_000)
  assert.ok(upstream.arrivals[1] - upstream.arrivals[0] >= 2_000 - 50)
})

for (const ending of [
  { name: "cancelled", status: 499, code: "request_cancelled", reason: () => new DOMException("aborted", "AbortError") },
  { name: "past its deadline", status: 504, code: "upstream_timeout", reason: () => new DOMException("The operation timed out.", "TimeoutError") },
]) {
  test(`a request ${ending.name} during the retry wait answers ${ending.status} without another attempt`, { timeout: 10_000 }, async (t) => {
    const upstream = await resettingUpstream()
    t.after(() => upstream.close())

    const controller = new AbortController()
    let markRetryLogged = () => {}
    const retryLogged = new Promise<void>((resolve) => {
      markRetryLogged = resolve
    })
    const logError = log.error.bind(log)
    t.mock.method(log, "error", (...args: Parameters<typeof log.error>) => {
      if (String(args[0]).includes("request failed; retrying")) {
        markRetryLogged()
      }

      logError(...args)
    })
    // Abort once the first attempt has failed, so the abort lands inside the wait.
    const request = fetchCopilot(
      { baseUrl: upstream.baseUrl, token: "test-token", vsCodeVersion: "1.99.3" },
      "/chat/completions",
      { method: "POST", body: "{}" },
      { signal: controller.signal },
    )
    // The client logs the retry just before it starts the wait.
    await retryLogged
    const aborted = performance.now()
    controller.abort(ending.reason())
    const error = await request.then(() => undefined, (failure: unknown) => failure)

    assert.ok(error instanceof HTTPError, String(error))
    assert.equal(error.response.status, ending.status)
    const body = await error.response.json() as { error: { code: string } }
    assert.equal(body.error.code, ending.code)
    assert.ok(performance.now() - aborted < connectionResetRetryDelayMs / 2)
    await sleep(connectionResetRetryDelayMs)
    assert.equal(upstream.arrivals.length, 1)
  })
}

test("a fetch that fails locally, with no socket error, is retried at once", async (t) => {
  // undici refuses this port before connecting, with TypeError("fetch failed") and cause "bad port".
  const retries: string[] = []
  const logError = log.error.bind(log)
  t.mock.method(log, "error", (...args: Parameters<typeof log.error>) => {
    if (String(args[0]).includes("request failed")) {
      retries.push(String(args[0]))
    }

    logError(...args)
  })
  const started = performance.now()
  await assert.rejects(fetchCopilot(
    { baseUrl: "http://127.0.0.1:6667", token: "test-token", vsCodeVersion: "1.99.3" },
    "/models",
    { method: "GET" },
  ), (error: unknown) => error instanceof TypeError && error.message === "fetch failed")

  assert.ok(performance.now() - started < connectionResetRetryDelayMs / 2)
  assert.equal(retries.length, 2)
  assert.match(retries[0], /request failed; retrying \(1\/2\)/)
  assert.match(retries[1], /request failed after 2 attempts/)
})

test("a failure before any connection is retried at once", async () => {
  const sent: number[] = []
  const started = performance.now()
  const response = await withRecordedTransport({
    fetch: async () => {
      sent.push(performance.now())
      if (sent.length === 1) {
        throw new Error("local failure before the request was sent")
      }

      return new Response("{}", { headers: { "content-type": "application/json" } })
    },
    refresh: async () => {},
  }, () => fetchCopilot(
    { baseUrl: "https://fixture.invalid", token: "test-token", vsCodeVersion: "1.99.3" },
    "/chat/completions",
    { method: "POST", body: "{}" },
  ))
  await response.text()

  assert.equal(sent.length, 2)
  assert.ok(performance.now() - started < connectionResetRetryDelayMs / 2)
})

for (const code of ["ENETUNREACH", "EHOSTUNREACH"]) {
  test(`a connection failing with ${code} under a proxy's error waits before its retry`, async () => {
    const sent: number[] = []
    const response = await withRecordedTransport({
      fetch: async () => {
        sent.push(performance.now())
        if (sent.length === 1) {
          // undici's TypeError, whose cause is a proxy error, whose cause is the socket error.
          const socketError = Object.assign(new Error("socket"), { code })
          throw new TypeError("fetch failed", { cause: new Error("proxy", { cause: socketError }) })
        }

        return new Response("{}", { headers: { "content-type": "application/json" } })
      },
      refresh: async () => {},
    }, () => fetchCopilot(
      { baseUrl: "https://fixture.invalid", token: "test-token", vsCodeVersion: "1.99.3" },
      "/chat/completions",
      { method: "POST", body: "{}" },
    ))
    await response.text()

    assert.equal(sent.length, 2)
    assert.ok(sent[1] - sent[0] >= 2_000 - 50)
  })
}

for (const code of ["ERR_SSL_TLS_ALERT_BAD_RECORD_MAC", "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC"]) {
  test(`a TLS record that fails its integrity check (${code}) waits before its retry`, async () => {
    // Damaged uploads come in bursts like resets: an immediate retry failed again 27% of the
    // time, while retries after the wait failed about 5% of the time.
    const sent: number[] = []
    const response = await withRecordedTransport({
      fetch: async () => {
        sent.push(performance.now())
        if (sent.length === 1) {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("tls alert bad record mac"), { code }) })
        }

        return new Response("{}", { headers: { "content-type": "application/json" } })
      },
      refresh: async () => {},
    }, () => fetchCopilot(
      { baseUrl: "https://fixture.invalid", token: "test-token", vsCodeVersion: "1.99.3" },
      "/chat/completions",
      { method: "POST", body: "{}" },
    ))
    await response.text()

    assert.equal(sent.length, 2)
    assert.ok(sent[1] - sent[0] >= 2_000 - 50)
  })
}

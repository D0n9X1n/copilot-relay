import assert from "node:assert/strict"
import { createServer as createHttpServer, type ServerResponse } from "node:http"
import test from "node:test"

import type { ProxyConfig } from "../../src/lib/config"
import { createServer } from "../../src/server"
import { flushLogs } from "../../src/lib/log"
import { readRecentRequests } from "../../src/lib/recent-requests"
import { flushCaptures } from "../../src/lib/request-trace"
import { runtimeState } from "../../src/lib/state"

const model = "gpt-6-astra"
const reply = {
  id: "resp_fixture", model, created_at: 1, status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
}
const sse = (event: { type: string }): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
const opening = sse({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } } as { type: string })
  + sse({ type: "response.output_text.delta", output_index: 0, delta: "OK" } as { type: string })

const answers: Record<string, (response: ServerResponse) => void> = {
  complete: (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(opening + sse({ type: "response.completed", response: reply } as { type: string }))
  },
  "drop the connection": (response) => response.destroy(),
  "break after the first event": (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(opening, () => setTimeout(() => response.destroy(), 20))
  },
  "end without a last event": (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(opening)
  },
  "reply cancelled": (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(opening + sse({ type: "response.cancelled", response: { ...reply, status: "cancelled" } } as { type: string }))
  },
  // Over the 2 MiB of a JSON reply the relay reads for its own log.
  "a complete 3 MiB reply": (response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ ...reply, padding: "x".repeat(3 * 1024 * 1024) }))
  },
  "never finish": (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(opening)
  },
  "status 503": (response) => {
    response.writeHead(503).end("{}")
  },
  "status 429": (response) => {
    response.writeHead(429).end("{}")
  },
  "status 400": (response) => {
    response.writeHead(400).end("{}")
  },
}

// The log is the only link between the relay and `status`, so the entries counted here are the ones
// the relay itself writes.
test("the relay's own log entries give each failed request its cause", async (t) => {
  let answer = answers.complete
  const upstream = createHttpServer((request, response) => {
    request.resume().on("end", () => answer(response))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    upstream.closeAllConnections()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    delete runtimeState.modelRouting
  })

  const address = upstream.address()
  assert(address && typeof address !== "string")
  const baseUrl = `http://127.0.0.1:${address.port}`
  runtimeState.modelRouting = { models: [model] }
  const catalog = { baseUrl, models: new Map([[model, { supportedEndpoints: ["/responses"] }]]) }
  const config: ProxyConfig = {
    host: "127.0.0.1", port: 0, copilotBaseUrl: baseUrl, copilotToken: "fixture-only",
    upstreamTimeoutMs: 30_000, vsCodeVersion: "test", captureFailures: false, modelCatalog: catalog,
  }
  const app = createServer(config)
  const send = (route: string, stream: boolean, requested = model) => app.request(`http://localhost/v1/${route}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: requested, stream, input: "Hi", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
  })
  const counted = async () => {
    await flushCaptures()
    await flushLogs()
    const recent = await readRecentRequests()
    assert.ok(recent)
    return recent
  }

  let expected = { requests: 0, failed: 0, causes: { network: 0, upstream5xx: 0, rateLimit: 0, refused: 0, other: 0 } }
  const cases: Array<[route: string, stream: boolean, answer: string, cause?: keyof typeof expected.causes, catalog?: "stale"]> = [
    ["messages", true, "complete"],
    ["responses", true, "complete"],
    ["messages", false, "drop the connection", "network"],
    ["messages", true, "drop the connection", "network"],
    ["responses", true, "drop the connection", "network"],
    ["messages", true, "break after the first event", "network"],
    ["responses", true, "break after the first event", "network"],
    ["messages", true, "end without a last event", "other"],
    // The Codex route passes such a stream on, and the log cannot tell it from a reply too large to read.
    ["responses", true, "end without a last event"],
    ["responses", false, "a complete 3 MiB reply"],
    ["responses", true, "reply cancelled", "other"],
    ["messages", true, "status 503", "upstream5xx"],
    ["responses", false, "status 503", "upstream5xx"],
    ["messages", true, "status 429", "rateLimit"],
    ["responses", true, "status 429", "rateLimit"],
    ["messages", true, "status 400", "other"],
    // The request fails while the relay asks Copilot for its model list.
    ["messages", true, "drop the connection", "network", "stale"],
    ["responses", true, "status 503", "upstream5xx", "stale"],
  ]
  for (const [route, stream, name, cause, state] of cases) {
    answer = answers[name]
    config.modelCatalog = state === "stale" ? { ...catalog, baseUrl: "https://stale.invalid" } : catalog
    await (await send(route, stream)).text().catch(() => undefined)
    expected = {
      requests: expected.requests + 1,
      failed: expected.failed + (cause ? 1 : 0),
      causes: cause ? { ...expected.causes, [cause]: expected.causes[cause] + 1 } : expected.causes,
    }
    assert.deepEqual(await counted(), expected, `${route} stream=${stream}: ${name}`)
  }

  config.modelCatalog = catalog
  await (await send("messages", true, "not-selected")).text()
  expected = { requests: expected.requests + 1, failed: expected.failed + 1, causes: { ...expected.causes, refused: 1 } }
  assert.deepEqual(await counted(), expected, "a request the relay refused")

  // A client that goes away ends its own request.
  for (const route of ["messages", "responses"]) {
    answer = answers["never finish"]
    const reader = (await send(route, true)).body!.getReader()
    await reader.read()
    await reader.cancel()
    expected = { ...expected, requests: expected.requests + 1 }
    assert.deepEqual(await counted(), expected, `${route}: the client went away`)
  }

  await (await send("messages/count_tokens", false)).text()
  assert.deepEqual(await counted(), expected, "a token count is not a message request")
})

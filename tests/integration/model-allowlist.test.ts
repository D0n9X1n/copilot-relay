import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import test from "node:test"

import { readLogs } from "../fixtures/logs"
import { createServer } from "../../src/server"
import { flushLogs, registerLogSecret } from "../../src/lib/log"
import { runtimeState } from "../../src/lib/state"
import { flushCaptures, withTraceObserver, type RequestTrace } from "../../src/lib/request-trace"
import type { ProxyConfig } from "../../src/lib/config"

const message = "The requested model is not allowed. Use an exact ID from the configured models list."
const selected = "GPT-6-Astra"
const backgroundHaiku = "claude-haiku-4-5-20251001"
const denied = ["unknown", "catalog-only", "opus", "sonnet", "haiku", "claude-opus-4.8", "default", "codex-auto-review", backgroundHaiku, "claude-3-5-haiku-20241022", undefined, null, 42, false, {}, [], "", "  ", "[1m]", "gpt-6-astra[2m]", "claude-\u001b[2Jprivate"]

test.afterEach(async () => {
  await flushCaptures()
  delete runtimeState.modelRouting
  delete runtimeState.modelCatalog
  delete runtimeState.upstreamBaseUrl
})

for (const route of ["messages", "messages/count_tokens", "responses"]) {
  for (const stream of [false, true]) {
    for (const catalogState of ["warm", "stale", "absent"]) {
      test(`${route} stream=${stream} catalog=${catalogState}: deny unselected IDs, built-in Haiku, and malformed models before any upstream I/O`, async (t) => {
        const paths: string[] = []
        const wireModels: string[] = []
        const upstream = createHttpServer(async (request, response) => {
          paths.push(request.url ?? "")
          let raw = ""
          for await (const chunk of request) {
            raw += chunk
          }

          response.setHeader("content-type", "application/json")
          if (request.url === "/models") {
            response.end(JSON.stringify({ data: [selected, "catalog-only", backgroundHaiku].map((id) => ({
              id, supported_endpoints: ["/responses"], capabilities: { type: "chat" },
            })) }))
            return
          }

          const body = JSON.parse(raw)
          wireModels.push(body.model)
          const reply = {
            id: "resp_allowed", model: body.model, created_at: 1, status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }
          if (body.stream) {
            response.setHeader("content-type", "text/event-stream")
            response.end([
              { type: "response.created", response: { ...reply, output: [] } },
              { type: "response.output_text.delta", output_index: 0, delta: "OK" },
              { type: "response.completed", response: reply },
            ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
            return
          }

          response.end(JSON.stringify(reply))
        })
        await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
        t.after(async () => {
          upstream.closeAllConnections()
          await new Promise<void>((resolve) => upstream.close(() => resolve()))
        })
        const address = upstream.address()
        assert(address && typeof address !== "string")
        const baseUrl = `http://127.0.0.1:${address.port}`
        const config: ProxyConfig = {
          host: "127.0.0.1", port: 0, copilotBaseUrl: baseUrl, copilotToken: "fixture-only",
          upstreamTimeoutMs: 2000, vsCodeVersion: "test", captureFailures: false,
          modelCatalog: catalogState === "absent" ? undefined : {
            baseUrl: catalogState === "stale" ? "https://stale.invalid" : baseUrl,
            models: new Map([selected, "catalog-only", backgroundHaiku].map((id) => [id, { supportedEndpoints: ["/responses"] }])),
          },
        }
        runtimeState.modelRouting = { models: [selected, "claude-opus-5.5"] }
        const app = createServer(config)
        const send = (model: unknown) => app.request(`http://localhost/v1/${route}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, stream, input: "Hi", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
        })

        for (const model of denied) {
          const response = await send(model)
          const text = await response.text()
          assert.equal(response.status, 400, `${JSON.stringify(model)}: ${text}`)
          assert.match(response.headers.get("content-type") ?? "", /application\/json/)
          const malformed = typeof model !== "string" || model.trim() === ""
          assert.deepEqual(JSON.parse(text), route === "responses" ? {
            error: { message: malformed ? "The request needs a model." : message, type: "invalid_request_error", code: malformed ? "missing_model" : "relay_model_not_allowed" },
          } : { type: "error", error: { type: "invalid_request_error", message } })
          assert.deepEqual(paths, [], "denial must not discover /models or perform inference")
        }

        const response = await send("  GPT-6-ASTRA[1M][1m]  ")
        assert.equal(response.status, 200, await response.clone().text())
        const text = await response.text()
        if (route === "messages/count_tokens") {
          assert.ok(JSON.parse(text).input_tokens > 0)
          assert.deepEqual(paths, [])
        } else {
          assert.match(text, /OK/)
          assert.deepEqual(paths, catalogState === "stale" ? ["/models", "/responses"] : ["/responses"])
          assert.deepEqual(wireModels, [catalogState === "absent" ? selected.toLowerCase() : selected])
        }
      })
    }
  }
}

for (const route of ["messages", "messages/count_tokens", "responses"]) {
  test(`${route}: an unselected Claude Code built-in Haiku request returns 400 and retains its failure capture without upstream I/O`, async () => {
    runtimeState.modelRouting = { models: [selected] }
    let trace: RequestTrace | undefined
    const response = await withTraceObserver((value) => {
      trace = value
    }, () => createServer({
      host: "127.0.0.1", port: 0, copilotBaseUrl: "http://127.0.0.1:1", copilotToken: "fixture-only",
      upstreamTimeoutMs: 100, vsCodeVersion: "test", captureFailures: true,
    }).request(`http://localhost/v1/${route}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: backgroundHaiku, input: "Hi", stream: false, max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
    }))
    const body = await response.text()
    assert.equal(response.status, 400)
    assert.deepEqual(JSON.parse(body), route === "responses" ? {
      error: { message, type: "invalid_request_error", code: "relay_model_not_allowed" },
    } : { type: "error", error: { type: "invalid_request_error", message } })
    assert(trace)
    await trace.finished
    assert(trace.captureDirectory)
    const manifest = JSON.parse(await fs.readFile(`${trace.captureDirectory}/meta.json`, "utf8"))
    assert.equal(manifest.status, 400)
    assert.deepEqual(manifest.exchanges, [])
    assert.equal(await fs.readFile(`${trace.captureDirectory}/client-response.bin`, "utf8"), body)
  })
}

for (const route of ["messages", "responses"]) {
  test(`${route}: discovery keeps the admitted selection when reload removes its ID`, async () => {
    const { withRecordedTransport } = await import("../../src/lib/request-trace")
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const paths: string[] = []
    const app = createServer({
      host: "127.0.0.1", port: 0, copilotBaseUrl: "https://discovery.invalid", copilotToken: "fixture-only",
      upstreamTimeoutMs: 2000, vsCodeVersion: "test", captureFailures: false,
      modelCatalog: { baseUrl: "https://discovery.invalid", models: new Map() },
    })
    runtimeState.modelRouting = { models: [selected] }
    const send = () => app.request(`http://localhost/v1/${route}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: selected, input: "Hi", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
    })
    await withRecordedTransport({
      fetch: async (request) => {
        paths.push(request.path)
        if (request.path === "/models") {
          entered.resolve()
          await release.promise
          return Response.json({ data: [{ id: selected, supported_endpoints: ["/responses"] }] })
        }

        assert.equal(JSON.parse(request.body!).model, selected)
        return Response.json({
          id: "resp_snapshot", model: selected, created_at: 1, status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        })
      },
      refresh: async () => assert.fail("unexpected credential refresh"),
    }, async () => {
      const pending = send()
      try {
        await entered.promise
        runtimeState.modelRouting = { models: ["replacement"] }
        release.resolve()
        const admitted = await pending
        assert.equal(admitted.status, 200, await admitted.text())
        assert.deepEqual(paths, ["/models", "/responses"])

        const denied = await send()
        const body = await denied.text()
        assert.equal(denied.status, 400, body)
        assert.match(body, /not allowed/)
        assert.deepEqual(paths, ["/models", "/responses"], "removed ID cannot even rediscover")
      } finally {
        release.resolve()
        await pending
      }
    })
  })
}

test("deep probes temporarily admit an unselected target and restore the client allowlist", async () => {
  const { probeModels } = await import("../../src/lib/model-probe")
  const { routeModelId } = await import("../../src/lib/models")
  const { withRecordedTransport } = await import("../../src/lib/request-trace")
  const selection = { models: [selected] }
  runtimeState.modelRouting = selection
  const target = "claude-probe"
  const baseUrl = "https://probe.invalid"
  const capability = { supportedEndpoints: ["/chat/completions"], reasoningEfforts: ["low"] }
  const sent: string[] = []
  const status = await withRecordedTransport({
    fetch: async (request) => {
      sent.push(request.path)
      assert.equal(JSON.parse(request.body!).model, target)
      return Response.json({
        id: "chat_probe", model: target, created: 1,
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    },
    refresh: async () => assert.fail("unexpected credential refresh"),
  }, () => probeModels({
    host: "127.0.0.1", port: 0, copilotBaseUrl: baseUrl, copilotToken: "fixture-only",
    upstreamTimeoutMs: 2000, vsCodeVersion: "test", captureFailures: false,
    modelCatalog: { baseUrl, models: new Map([[target, capability]]) },
  }, [[target, capability]], { maxTokens: 16, timeoutMs: 2000, totalTimeoutMs: 5000 }))
  assert.equal(status, 0)
  assert.deepEqual(sent, ["/chat/completions"])
  assert.equal(runtimeState.modelRouting, selection)
  assert.throws(() => routeModelId(target))
  assert.equal(routeModelId(selected), selected.toLowerCase())
})

for (const route of ["messages", "messages/count_tokens", "responses"]) {
  test(`${route}: a refused model is named in the error entry of its request, never in the reply`, async () => {
    runtimeState.modelRouting = { models: [selected] }
    const secret = `ghu_${"s".repeat(40)}`
    registerLogSecret(secret)
    const app = createServer({
      host: "127.0.0.1", port: 0, copilotBaseUrl: "http://127.0.0.1:1", copilotToken: "fixture-only",
      upstreamTimeoutMs: 100, vsCodeVersion: "test", captureFailures: false,
    })

    for (const [model, logged] of [
      ["gpt-9 \u001b[2J\u202e\u009b\nrequest_id=forged\"", '"gpt-9 request_id=forged\\""'],
      ["\u{1f600}".repeat(150), `"${"\u{1f600}".repeat(100)}"`],
      // The secret crosses the cut, so it is redacted before the name is shortened.
      [`${"x".repeat(80)}${secret}`, `"${"x".repeat(80)}[redacted]"`],
    ]) {
      const response = await app.request(`http://localhost/v1/${route}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "Hi", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
      })
      assert.equal(response.status, 400)
      assert.equal((await response.json() as { error: { message: string } }).error.message, message)

      await flushLogs()
      const requestId = response.headers.get("x-copilot-relay-request-id")
      const errors = (await readLogs()).split("\n").filter((line) => line.includes(` error request_id=${requestId} `))
      assert.equal(errors.length, 1)
      assert.ok(errors[0].includes(` requested_model=${logged}`), errors[0])
    }
  })
}

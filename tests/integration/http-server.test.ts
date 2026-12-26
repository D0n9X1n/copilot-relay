import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

// src/lib/paths reads the home directory on import, so redirect HOME and USERPROFILE (Windows) first.
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "relay-http-server-"))
process.env.HOME = tempHome
process.env.USERPROFILE = tempHome
process.env.CONSOLA_LEVEL = "0"

const { startServer } = await import("../../src/server")
const { runtimeState } = await import("../../src/lib/state")
const { flushLogs } = await import("../../src/lib/log")
const { flushCaptures } = await import("../../src/lib/request-trace")

setFlagsFromString("--expose-gc")
const collectGarbage = runInNewContext("gc") as () => void

test.after(async () => {
  delete runtimeState.modelRouting
  await flushCaptures()
  await flushLogs()
  await fs.rm(tempHome, { recursive: true, force: true })
})

const models = {
  "claude-opus-5.5": ["/v1/messages"],
  "gpt-6-astra": ["/responses"],
  "gemini-4-neon": ["/chat/completions"],
}

// Every streaming route, by the client's path, the model, and so the Copilot API behind it.
const routes = [
  ["/v1/messages", "claude-opus-5.5"],
  ["/v1/messages", "gpt-6-astra"],
  ["/v1/messages", "gemini-4-neon"],
  ["/v1/responses", "gpt-6-astra"],
  ["/v1/responses", "claude-opus-5.5"],
] as const

const usage = { input_tokens: 3, output_tokens: 5 }
const message = { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5.5", content: [], stop_reason: null, stop_sequence: null, usage }
const item = { id: "item_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "first second", annotations: [] }] }
const response = { id: "resp_1", object: "response", status: "completed", model: "gpt-6-astra", output: [item], usage: { ...usage, total_tokens: 8 } }
const chunk = (delta: object, finish: string | null = null) => ({
  id: "chat_1", created: 1, model: "gemini-4-neon", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }],
})

// What each Copilot API sends up to the text "first", one more text event, and the rest.
const upstreamStreams: Record<string, { first: object[]; text: (value: string) => object; last: object[] }> = {
  "/v1/messages": {
    first: [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    text: (text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    last: [
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
      { type: "message_stop" },
    ],
  },
  "/responses": {
    first: [
      { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", item_id: "item_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    ],
    text: (delta) => ({ type: "response.output_text.delta", item_id: "item_1", output_index: 0, content_index: 0, delta }),
    last: [
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ],
  },
  "/chat/completions": {
    first: [chunk({ role: "assistant", content: "" })],
    text: (content) => chunk({ content }),
    last: [{ ...chunk({}, "stop"), usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }],
  },
}

const frame = (event: object): string =>
  `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`

interface Relay {
  port: number
  // The next request Copilot receives, with its answer still open.
  nextUpstream: () => Promise<{ path: string; response: ServerResponse; closed: Promise<void> }>
}

const startRelay = async (t: TestContext): Promise<Relay> => {
  const waiting: Array<(value: { path: string; response: ServerResponse; closed: Promise<void> }) => void> = []
  const upstream = createHttpServer(async (request, reply) => {
    const closed = new Promise<void>((resolve) => reply.once("close", resolve))
    request.resume()
    await new Promise((resolve) => request.once("end", resolve))
    waiting.shift()?.({ path: request.url ?? "", response: reply, closed })
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const copilotBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  runtimeState.modelRouting = { models: Object.keys(models) }
  const server = await startServer({
    copilotBaseUrl,
    copilotToken: "fixture-only",
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 30_000,
    vsCodeVersion: "1.99.3",
    captureFailures: false,
    modelCatalog: {
      baseUrl: copilotBaseUrl,
      models: new Map(Object.entries(models).map(([id, supportedEndpoints]) => [id, {
        supportedEndpoints,
        limits: { max_context_window_tokens: 200_000, max_prompt_tokens: 180_000, max_output_tokens: 64_000 },
      }])),
    },
  })
  t.after(async () => {
    server.closeAllConnections()
    upstream.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await new Promise((resolve) => upstream.close(resolve))
  })

  return {
    port: (server.address() as AddressInfo).port,
    nextUpstream: () => new Promise((resolve) => waiting.push(resolve)),
  }
}

const requestBody = (route: string, model: string, stream: boolean, text: string): string =>
  JSON.stringify(route === "/v1/responses"
    ? { model, stream, input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] }
    : { model, stream, max_tokens: 64, messages: [{ role: "user", content: text }] })

const send = (relay: Relay, route: string, model: string, stream: boolean) => {
  const body = requestBody(route, model, stream, "hello")
  const request = httpRequest({
    host: "127.0.0.1",
    port: relay.port,
    path: route,
    method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
  })
  const answer = new Promise<IncomingMessage>((resolve, reject) => {
    request.once("response", resolve)
    request.once("error", reject)
  })
  // A test that disconnects never awaits the answer.
  answer.catch(() => {})
  request.end(body)
  return { request, answer }
}

const readUntil = async (answer: IncomingMessage, text: string): Promise<string> => {
  let received = ""
  answer.setEncoding("utf8")
  for await (const part of answer.iterator({ destroyOnReturn: false })) {
    received += part
    if (received.includes(text)) {
      return received
    }
  }

  throw new Error(`the answer ended without ${text}: ${received}`)
}

for (const [route, model] of routes) {
  test(`${route} with ${model} delivers the first text while Copilot still holds the rest`, { timeout: 20_000 }, async (t) => {
    const relay = await startRelay(t)
    const upstreamCall = relay.nextUpstream()
    const { answer } = send(relay, route, model, true)

    const upstream = await upstreamCall
    const script = upstreamStreams[upstream.path]
    upstream.response.writeHead(200, { "content-type": "text/event-stream" })
    upstream.response.write([...script.first, script.text("first ")].map(frame).join(""))

    // Copilot sends nothing more until this has been read.
    const received = await readUntil(await answer, "first ")
    assert.doesNotMatch(received, /second|message_stop|response\.completed/)

    upstream.response.end([script.text("second"), ...script.last].map(frame).join(""))
    await readUntil(await answer, route === "/v1/messages" ? "message_stop" : "response.completed")
  })

  for (const stream of [true, false]) {
    test(`${route} with ${model} ends the Copilot call when the client leaves (${stream ? "SSE" : "JSON"})`, { timeout: 20_000 }, async (t) => {
      const relay = await startRelay(t)
      const upstreamCall = relay.nextUpstream()
      const { request, answer } = send(relay, route, model, stream)

      const upstream = await upstreamCall
      if (stream) {
        const script = upstreamStreams[upstream.path]
        upstream.response.writeHead(200, { "content-type": "text/event-stream" })
        upstream.response.write([...script.first, script.text("first ")].map(frame).join(""))
        await readUntil(await answer, "first ")
      }

      // A long wait for Copilot spans garbage collections, which must not break the chain of abort
      // signals from the client's connection to the Copilot call.
      collectGarbage()
      await new Promise((resolve) => setTimeout(resolve, 20))
      collectGarbage()

      request.destroy()
      await upstream.closed
    })
  }

  test(`${route} with ${model} stops reading from Copilot while the client does not read`, { timeout: 20_000 }, async (t) => {
    const relay = await startRelay(t)
    const upstreamCall = relay.nextUpstream()
    const { request, answer } = send(relay, route, model, true)

    const upstream = await upstreamCall
    const script = upstreamStreams[upstream.path]
    upstream.response.writeHead(200, { "content-type": "text/event-stream" })
    upstream.response.write(script.first.map(frame).join(""))
    const paused = await answer
    paused.pause()

    // Socket buffers take a few megabytes; after that a write must stay pending.
    const block = frame(script.text("x".repeat(256 * 1024)))
    let accepted = 0
    let stalled = false
    while (!stalled && accepted < 256) {
      accepted++
      if (!upstream.response.write(block)) {
        stalled = await Promise.race([
          new Promise<boolean>((resolve) => upstream.response.once("drain", () => resolve(false))),
          new Promise<boolean>((resolve) => setTimeout(resolve, 1_000, true)),
        ])
      }
    }

    assert.ok(stalled, `the relay took ${accepted * 256} KiB from Copilot without a reader`)
    request.destroy()
    await upstream.closed
  })

  test(`${route} with ${model} does not hold the conversation while the reply streams`, { timeout: 20_000 }, async (t) => {
    const relay = await startRelay(t)
    const upstreamCall = relay.nextUpstream()
    // The pause lets finished work, such as the previous test's, drop its last references.
    const readHeapMiB = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      collectGarbage()
      return process.memoryUsage().heapUsed / 1024 / 1024
    }

    const before = await readHeapMiB()
    // Sent in pieces, so that this test holds no copy of the text itself.
    const [head, tail] = requestBody(route, model, true, "@").split("@")
    const piece = Buffer.alloc(1024 * 1024, "x ")
    const conversationMiB = 24
    const request = httpRequest({
      host: "127.0.0.1",
      port: relay.port,
      path: route,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": head.length + conversationMiB * piece.length + tail.length,
      },
    })
    const answer = new Promise<IncomingMessage>((resolve) => request.once("response", resolve))
    request.write(head)
    for (let count = 0; count < conversationMiB; count++) {
      request.write(piece)
    }

    request.end(tail)
    const upstream = await upstreamCall
    const script = upstreamStreams[upstream.path]
    upstream.response.writeHead(200, { "content-type": "text/event-stream" })
    upstream.response.write([...script.first, script.text("first ")].map(frame).join(""))
    await readUntil(await answer, "first ")

    const heldMiB = await readHeapMiB() - before
    // Nothing needs the conversation any more: not the client's request, its copy for Copilot, or the
    // body that was sent.
    assert.ok(heldMiB < conversationMiB / 4, `${heldMiB.toFixed(1)} MiB held after sending ${conversationMiB} MiB`)

    request.destroy()
    await upstream.closed
  })
}

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer as createHttpServer, type IncomingHttpHeaders, type ServerResponse } from "node:http"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

// src/ resolves its paths from the home directory at import time, so redirect it before importing.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-codex-responses-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { createServer } = await import("../../src/server")
const { runtimeState } = await import("../../src/lib/state")
const { flushLogs } = await import("../../src/lib/log")
const { readLogs } = await import("../fixtures/logs")

const { flushCaptures } = await import("../../src/lib/request-trace")

test.after(async () => {
  await flushCaptures()
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test.afterEach(() => {
  delete runtimeState.modelRouting
})

type UpstreamRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: Record<string, any> }
type Reply = (response: ServerResponse, request: UpstreamRequest) => void

const astra = {
  supportedEndpoints: ["/responses", "ws:/responses"],
  type: "chat",
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
}

// The SSE Copilot sends for one text answer, in the order it sends it, with no [DONE].
const sseEvents = [
  { type: "response.created", response: { id: "resp_codex_1", status: "in_progress", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
  },
  {
    type: "response.completed",
    response: {
      id: "resp_codex_1",
      model: "gpt-6-astra",
      status: "completed",
      output: [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1203,
      },
    },
  },
]
const sseBody = sseEvents.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")

const replySse: Reply = (response) => {
  response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "copilot-req-1" })
  response.end(sseBody)
}

const replyJson = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => (response) => {
  response.writeHead(status, { "content-type": "application/json", ...headers })
  response.end(JSON.stringify(body))
}

const userTurn = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] })

// A request body shaped like the ones Codex 0.164 sends to a custom provider.
const codexBody = (overrides: Record<string, unknown> = {}) => ({
  model: "gpt-6-astra",
  stream: true,
  input: [userTurn("Reply with ok.")],
  tools: [{ type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition: "start: x" } }],
  tool_choice: "auto",
  parallel_tool_calls: false,
  reasoning: { effort: "medium", summary: "auto" },
  store: false,
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "thread-fixture",
  client_metadata: { session_id: "session-fixture" },
  ...overrides,
})

interface Relay {
  requests: Array<UpstreamRequest>
  send: (body: unknown, headers?: Record<string, string>) => Promise<Response>
}

// Starts a mock Copilot that answers /responses with `reply` and /models with `catalog`, and a relay
// app pointed at it.
const startRelay = async (
  t: TestContext,
  reply: Reply,
  options: {
    models?: Array<[string, Record<string, unknown>]>
    catalog?: unknown
    apiKey?: string
    selectedModels?: string[]
  } = {},
): Promise<Relay> => {
  const requests: Array<UpstreamRequest> = []
  const upstream = createHttpServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) {
      raw += chunk
    }

    const request = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : {} }
    requests.push(request)

    if (req.url === "/models") {
      replyJson(200, options.catalog ?? { data: [] })(res, request)
      return
    }

    reply(res, request)
  })

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    upstream.closeAllConnections()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  })

  const address = upstream.address()
  assert(address && typeof address === "object")
  const baseUrl = `http://127.0.0.1:${address.port}`

  runtimeState.modelRouting = { models: options.selectedModels ?? ["gpt-6-astra", "claude-opus-5.5"] }
  const app = createServer({
    copilotBaseUrl: baseUrl,
    copilotToken: "fixture-only",
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 3000,
    vsCodeVersion: "1.99.3",
    apiKey: options.apiKey,
    modelCatalog: { baseUrl, models: new Map(options.models ?? [["gpt-6-astra", astra]]) },
  })

  const send = async (body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    await app.fetch(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }))

  return { requests, send }
}

const responsesCalls = (relay: Relay) => relay.requests.filter((request) => request.path === "/responses")

test("a streamed Codex request reaches Copilot /responses and its SSE comes back unchanged", async (t) => {
  const relay = await startRelay(t, replySse)
  const response = await relay.send(codexBody())

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  assert.equal(response.headers.get("x-request-id"), "copilot-req-1")
  assert.equal(await response.text(), sseBody)

  const [upstream] = responsesCalls(relay)
  assert.equal(upstream?.method, "POST")
  assert.equal(upstream?.headers.accept, "text/event-stream")
  assert.equal(upstream?.headers.authorization, "Bearer fixture-only")
  assert.equal(upstream?.headers["x-initiator"], "user")
  assert.equal(upstream?.headers["copilot-vision-request"], undefined)
  assert.deepEqual(upstream?.body, codexBody())
})

test("the completion of a Codex request is logged for the cache report", async (t) => {
  const relay = await startRelay(t, replySse)
  const response = await relay.send(codexBody())
  await response.text()
  await flushLogs()

  const requestId = response.headers.get("x-copilot-relay-request-id")
  const logs = await readLogs()
  const request = logs.split("\n").find((line) => line.includes(`request_id=${requestId} Model request client=codex`))
  const completion = logs.split("\n").find((line) => line.includes(`request_id=${requestId}`) && line.includes(" completion path=/responses"))

  assert.match(request ?? "", /requested_model=gpt-6-astra upstream_model=gpt-6-astra upstream_api=responses requested_think_effort=medium effective_think_effort=medium initiator=user/)
  assert.match(completion ?? "", /http_status=200 body=complete/)
  assert.match(completion ?? "", /input_tokens=1200/)
  assert.match(completion ?? "", /cache_read_input_tokens=1024/)
})

test("a non-streamed Codex request returns Copilot's JSON", async (t) => {
  const answer = { id: "resp_json", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } }
  const relay = await startRelay(t, replyJson(200, answer))
  const response = await relay.send(codexBody({ stream: false }))

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "application/json")
  assert.deepEqual(await response.json(), answer)
  assert.equal(responsesCalls(relay)[0]?.headers.accept, "application/json")
})

test("Codex completion records its outbound model if Copilot omits the model", async (t) => {
  const relay = await startRelay(t, replyJson(200, { id: "resp_omitted", status: "completed", output: [], usage: { input_tokens: 4, output_tokens: 1 } }))
  const response = await relay.send(codexBody({ stream: false }))
  assert.equal(response.status, 200)
  await response.text()
  await flushLogs()
  const requestId = response.headers.get("x-copilot-relay-request-id")
  const line = (await readLogs()).split("\n").find((value) => value.includes(`request_id=${requestId}`) && value.includes(" completion path=/responses"))
  assert.match(line ?? "", /wire_model=gpt-6-astra/)
})

test("only the fields Copilot rejects are changed", async (t) => {
  const relay = await startRelay(t, replySse)
  const body = codexBody({
    service_tier: "priority",
    reasoning: { effort: "ultra", summary: "auto" },
    tools: [{ type: "web_search" }, { type: "image_generation", output_format: "png" }],
  })
  await (await relay.send(body)).text()

  const sent = responsesCalls(relay)[0]?.body
  assert.equal(Object.hasOwn(sent ?? {}, "service_tier"), false)
  assert.deepEqual(sent?.reasoning, { effort: "max", summary: "auto" })
  assert.deepEqual(sent?.tools, [{ type: "web_search" }])
  assert.equal(sent?.prompt_cache_key, "thread-fixture")
  assert.deepEqual(sent?.include, ["reasoning.encrypted_content"])
})

test("a tool output or a Codex subagent is sent as the agent, and an image turns on vision", async (t) => {
  const relay = await startRelay(t, replySse)
  const image = { type: "input_image", image_url: "data:image/png;base64,AA" }
  const toolTurn = [
    userTurn("Look at a.png"),
    { type: "function_call", call_id: "call_1", name: "view_image", arguments: "{\"path\":\"a.png\"}" },
    { type: "function_call_output", call_id: "call_1", output: [image] },
  ]

  await (await relay.send(codexBody({ input: toolTurn }))).text()
  await (await relay.send(codexBody(), { "x-openai-subagent": "compact" })).text()

  const [toolCall, compaction] = responsesCalls(relay)
  assert.equal(toolCall?.headers["x-initiator"], "agent")
  assert.equal(toolCall?.headers["copilot-vision-request"], "true")
  assert.equal(compaction?.headers["x-initiator"], "agent")
})

test("an unselected internal model is rejected without discovery or inference", async (t) => {
  const listed = (id: string) => ({
    id,
    supported_endpoints: ["/responses"],
    capabilities: { type: "chat", supports: { reasoning_effort: ["low", "medium", "high"] } },
  })
  // No internal model name may implicitly use the first selection.
  const relay = await startRelay(t, replySse, {
    catalog: { data: [listed("gpt-6-astra"), listed("gpt-6-sol")] },
    selectedModels: ["gpt-6-sol"],
  })
  const response = await relay.send(codexBody({ model: "codex-auto-review" }))
  assert.equal(response.status, 400)
  assert.equal((await response.json() as { error: { code: string } }).error.code, "relay_model_not_allowed")
  assert.deepEqual(relay.requests, [])
})

const firstEvent = `event: ${sseEvents[0]!.type}\ndata: ${JSON.stringify(sseEvents[0])}\n\n`
const remainingEvents = sseBody.slice(firstEvent.length)

// Reads from the stream until `text` has arrived, failing if the stream ends first.
const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, received: string, text: string): Promise<string> => {
  const decoder = new TextDecoder()
  let all = received
  while (!all.includes(text)) {
    const chunk = await reader.read()
    assert.equal(chunk.done, false, "the stream ended before the expected text arrived")
    all += decoder.decode(chunk.value, { stream: true })
  }

  return all
}

test("a streamed answer reaches Codex as Copilot sends it, not after it ends", { timeout: 10_000 }, async (t) => {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  t.after(release)

  const relay = await startRelay(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(firstEvent)
    void released.then(() => response.end(remainingEvents))
  })
  const response = await relay.send(codexBody())
  const reader = response.body!.getReader()

  // Copilot has sent only the first event; it must already be readable.
  const first = await readUntil(reader, "", "\n\n")
  assert.equal(first, firstEvent)

  release()
  const all = await readUntil(reader, first, "response.completed")
  assert.equal(all, sseBody)
})

test("a client that stops reading closes the upstream connection", { timeout: 10_000 }, async (t) => {
  let upstreamClosed = () => {}
  const closed = new Promise<void>((resolve) => {
    upstreamClosed = resolve
  })

  const relay = await startRelay(t, (response) => {
    response.on("close", upstreamClosed)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(firstEvent)
  })
  const response = await relay.send(codexBody())
  const reader = response.body!.getReader()

  await readUntil(reader, "", "\n\n")
  await reader.cancel()
  await closed
})

test("a rejected model name is logged without terminal control characters", async (t) => {
  const relay = await startRelay(t, replySse)
  const response = await relay.send(codexBody({ model: "claude-\u001b[2Jfixture" }))

  assert.equal(response.status, 400)
  await response.text()
  await flushLogs()

  const requestId = response.headers.get("x-copilot-relay-request-id")
  const lines = (await readLogs()).split("\n").filter((line) => line.includes(`request_id=${requestId}`))
  assert.ok(lines.length > 0)
  for (const line of lines) {
    assert.equal(line.includes("\u001b"), false, line)
  }
})

test("a Claude model without Messages or a model without /responses is refused before any upstream call", async (t) => {
  const relay = await startRelay(t, replySse, {
    selectedModels: ["gpt-6-astra", "claude-haiku-4.5", "gpt-4o"],
    models: [
      ["gpt-6-astra", astra],
      ["claude-haiku-4.5", { supportedEndpoints: ["/chat/completions"], type: "chat" }],
      ["gpt-4o", { supportedEndpoints: ["/chat/completions"], type: "chat" }],
    ],
  })

  const claude = await relay.send(codexBody({ model: "claude-haiku-4.5" }))
  const chatOnly = await relay.send(codexBody({ model: "gpt-4o" }))

  assert.equal(claude.status, 400)
  assert.equal((await claude.json() as { error: { code: string } }).error.code, "relay_unsupported_endpoint")
  assert.equal(chatOnly.status, 400)
  assert.equal((await chatOnly.json() as { error: { code: string } }).error.code, "relay_unsupported_endpoint")
  assert.deepEqual(relay.requests, [])
})

test("an upstream error keeps its status, body and retry-after", async (t) => {
  const error = { error: { message: "Rate limit exceeded", code: "rate_limit_exceeded", type: "rate_limit_error" } }
  const relay = await startRelay(t, replyJson(429, error, { "retry-after": "7" }))
  const response = await relay.send(codexBody())

  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "7")
  assert.deepEqual(await response.json(), error)
})

test("a streamed prompt over the input limit becomes response.failed with context_length_exceeded", async (t) => {
  const overflow = {
    error: {
      message: "prompt token count of 1100000 exceeds the limit of 1050000",
      code: "model_max_prompt_tokens_exceeded",
    },
  }
  const relay = await startRelay(t, replyJson(400, overflow))

  const streamed = await relay.send(codexBody())
  assert.equal(streamed.status, 200)
  assert.equal(streamed.headers.get("content-type"), "text/event-stream")

  const text = await streamed.text()
  const event = JSON.parse(text.split("\n")[1]!.slice("data: ".length))
  assert.equal(event.type, "response.failed")
  assert.equal(event.response.error.code, "context_length_exceeded")
  assert.match(event.response.error.message, /1100000 tokens > 1050000 maximum/)

  const json = await relay.send(codexBody({ stream: false }))
  assert.equal(json.status, 400)
  assert.deepEqual(await json.json(), overflow)
})

test("Copilot's 413 for an oversized body is a context overflow on a stream and kept as is otherwise", async (t) => {
  const relay = await startRelay(t, (response) => {
    response.writeHead(413, { "content-type": "text/plain; charset=utf-8" })
    response.end("Request Entity Too Large\n")
  })

  const streamed = await relay.send(codexBody())
  assert.equal(streamed.status, 200)
  const event = JSON.parse((await streamed.text()).split("\n")[1]!.slice("data: ".length))
  assert.equal(event.type, "response.failed")
  assert.equal(event.response.error.code, "context_length_exceeded")
  assert.equal(event.response.error.message, "prompt is too long")

  // Without a stream Codex gets Copilot's answer unchanged, as for an over-limit HTTP 400.
  const json = await relay.send(codexBody({ stream: false }))
  assert.equal(json.status, 413)
  assert.equal(await json.text(), "Request Entity Too Large\n")
})

test("a body that is not JSON, or not declared as JSON, is refused", async (t) => {
  const relay = await startRelay(t, replySse)

  const invalid = await relay.send("{")
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json() as { error: { code: string } }).error.code, "invalid_json")

  const plain = await relay.send(codexBody(), { "content-type": "text/plain" })
  assert.equal(plain.status, 415)
  assert.deepEqual(relay.requests, [])
})

test("with an apiKey, Codex must send it as a bearer token or x-api-key", async (t) => {
  const relay = await startRelay(t, replySse, { apiKey: "codex-fixture-key" })

  assert.equal((await relay.send(codexBody())).status, 401)
  assert.equal((await relay.send(codexBody(), { authorization: "Bearer wrong" })).status, 401)

  const bearer = await relay.send(codexBody(), { authorization: "Bearer codex-fixture-key" })
  assert.equal(bearer.status, 200)
  await bearer.text()

  const header = await relay.send(codexBody(), { "x-api-key": "codex-fixture-key" })
  assert.equal(header.status, 200)
  await header.text()

  assert.equal(responsesCalls(relay).length, 2)
})

// The SSE Copilot's native Messages API sends for a thinking block, some text and one tool call.
const claudeEvents = [
  { type: "message_start", message: { id: "msg_codex", type: "message", role: "assistant", model: "claude-opus-5.5", content: [], usage: { input_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Check files." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-opus" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Listing." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_codex", name: "exec_command", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"cmd\":\"ls\"}" } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 30 } },
  { type: "message_stop" },
]

const replyClaudeEvents = (events: Array<{ type: string }>): Reply => (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
}

const replyClaudeSse = replyClaudeEvents(claudeEvents)

const opusEntry: [string, Record<string, unknown>] = ["claude-opus-5.5", {
  supportedEndpoints: ["/v1/messages", "/chat/completions"],
  type: "chat",
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  limits: { max_output_tokens: 64_000, max_prompt_tokens: 1_000_000, max_context_window_tokens: 1_000_000 },
}]

const execTool = { type: "function", name: "exec_command", description: "Run a command", strict: false, parameters: { type: "object", properties: { cmd: { type: "string" } } } }

const readEvents = (text: string): Array<Record<string, any>> =>
  text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice("data: ".length)))

test("a Claude model reaches Copilot's native Messages API and its stream comes back as Responses events", async (t) => {
  const relay = await startRelay(t, replyClaudeSse, { models: [["gpt-6-astra", astra], opusEntry] })
  const response = await relay.send(codexBody({
    model: "claude-opus-5.5",
    instructions: "You are Codex.",
    tools: [execTool],
    reasoning: { effort: "ultra", summary: "auto" },
  }))

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "text/event-stream")
  const events = readEvents(await response.text())

  const [upstream] = relay.requests
  assert.equal(upstream?.path, "/v1/messages")
  assert.equal(upstream?.headers["x-initiator"], "user")
  assert.equal(upstream?.body.model, "claude-opus-5.5")
  assert.equal(upstream?.body.stream, true)
  assert.deepEqual(upstream?.body.thinking, { type: "adaptive" })
  assert.deepEqual(upstream?.body.output_config, { effort: "max" })
  assert.equal(upstream?.body.system[0].text, "You are Codex.")
  assert.deepEqual(upstream?.body.tools.map((tool: { name: string }) => tool.name), ["exec_command"])

  assert.equal(events[0]?.type, "response.created")
  const completed = events.at(-1)
  assert.equal(completed?.type, "response.completed")
  assert.deepEqual(completed?.response.output.map((item: { type: string }) => item.type), ["reasoning", "message", "function_call"])
  assert.equal(completed?.response.output[2].arguments, "{\"cmd\":\"ls\"}")
  assert.equal(completed?.response.usage.input_tokens_details.cached_tokens, 1000)
})

test("tool arguments that are not JSON reach Codex as they came, so the model can correct them", async (t) => {
  const broken = '{"cmd":"ls'
  const events = claudeEvents.map((event) =>
    event.delta?.type === "input_json_delta" ? { ...event, delta: { ...event.delta, partial_json: broken } } : event)
  const relay = await startRelay(t, replyClaudeEvents(events), { models: [["gpt-6-astra", astra], opusEntry] })

  const completed = readEvents(await (await relay.send(codexBody({ model: "claude-opus-5.5", tools: [execTool] }))).text()).at(-1)
  assert.equal(completed?.type, "response.completed")
  assert.equal(completed?.response.output[2].arguments, broken)
})

test("the next Codex turn sends Claude's signed thinking and the tool result back upstream", async (t) => {
  const relay = await startRelay(t, replyClaudeSse, { models: [["gpt-6-astra", astra], opusEntry] })
  const first = readEvents(await (await relay.send(codexBody({ model: "claude-opus-5.5", tools: [execTool] }))).text())
  const output = first.at(-1)?.response.output as Array<Record<string, unknown>>

  // Codex sends back the items it received, then the tool's output.
  await (await relay.send(codexBody({
    model: "claude-opus-5.5",
    tools: [execTool],
    input: [userTurn("Reply with ok."), ...output, { type: "function_call_output", call_id: "toolu_codex", output: "a.txt" }],
  }))).text()

  const second = relay.requests[1]?.body
  assert.equal(relay.requests[1]?.headers["x-initiator"], "agent")
  const assistant = second?.messages[1]
  assert.deepEqual(assistant.content[0], { type: "thinking", thinking: "Check files.", signature: "sig-opus" })
  assert.equal(assistant.content[2].type, "tool_use")
  assert.equal(second?.messages[2].content[0].type, "tool_result")
  assert.equal(second?.messages[2].content[0].tool_use_id, "toolu_codex")
})

test("a non-streamed Claude request returns the final response as JSON", async (t) => {
  const relay = await startRelay(t, replyClaudeSse, { models: [["gpt-6-astra", astra], opusEntry] })
  const response = await relay.send(codexBody({ model: "claude-opus-5.5", stream: false }))

  assert.equal(response.status, 200)
  const body = await response.json() as Record<string, any>
  assert.equal(body.status, "completed")
  assert.equal(body.output.length, 3)
})

test("a Claude model's upstream error keeps its status and retry-after", async (t) => {
  const error = { type: "error", error: { type: "rate_limit_error", message: "Rate limit exceeded" } }
  const relay = await startRelay(t, replyJson(429, error, { "retry-after": "37" }), { models: [["gpt-6-astra", astra], opusEntry] })
  const response = await relay.send(codexBody({ model: "claude-opus-5.5" }))

  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "37")
})

test("Copilot's 413 for a Claude model is a context overflow, as the native route reports any overflow", async (t) => {
  const relay = await startRelay(t, (response) => {
    response.writeHead(413, { "content-type": "text/plain; charset=utf-8" })
    response.end("Request Entity Too Large\n")
  }, { models: [["gpt-6-astra", astra], opusEntry] })

  const streamed = await relay.send(codexBody({ model: "claude-opus-5.5" }))
  assert.equal(streamed.status, 200)
  const event = JSON.parse((await streamed.text()).split("\n")[1]!.slice("data: ".length))
  assert.equal(event.type, "response.failed")
  assert.equal(event.response.error.code, "context_length_exceeded")

  // The native route turns the refusal into Anthropic's overflow error before the Codex route sees it.
  const json = await relay.send(codexBody({ model: "claude-opus-5.5", stream: false }))
  assert.equal(json.status, 400)
  assert.deepEqual(await json.json(), { type: "error", error: { type: "invalid_request_error", message: "prompt is too long" } })
})

// Replies as Copilot does for a Claude model that searches: each /v1/messages call gets the next of
// `passes`, a stop reason and its content blocks, and each search on /responses gets `search`.
type ClaudePass = { stop: string; blocks: Array<Record<string, any>>; usage?: Record<string, number> }

const claudePassEvents = (pass: ClaudePass, index: number): string => {
  const usage = { input_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1, ...pass.usage }
  const events: Array<Record<string, unknown>> = [
    { type: "message_start", message: { id: `msg_pass_${index}`, type: "message", role: "assistant", model: "claude-opus-5.5", content: [], usage } },
    ...pass.blocks.flatMap((block, position) => {
      const { text, thinking, signature, input, ...start } = block
      const deltas = [
        ...(thinking === undefined ? [] : [{ type: "thinking_delta", thinking }, { type: "signature_delta", signature }]),
        ...(text === undefined ? [] : [{ type: "text_delta", text }]),
        ...(input === undefined ? [] : [{ type: "input_json_delta", partial_json: JSON.stringify(input) }]),
      ]
      return [
        { type: "content_block_start", index: position, content_block: { ...start, ...(text !== undefined && { text: "" }), ...(thinking !== undefined && { thinking: "" }), ...(input !== undefined && { input: {} }) } },
        ...deltas.map((delta) => ({ type: "content_block_delta", index: position, delta })),
        { type: "content_block_stop", index: position },
      ]
    }),
    { type: "message_delta", delta: { stop_reason: pass.stop, stop_sequence: null }, usage },
    { type: "message_stop" },
  ]
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
}

const searchReply = {
  id: "resp_search",
  status: "completed",
  output: [
    { type: "web_search_call", status: "completed", action: { type: "search", query: "relay" } },
    { type: "message", content: [{ type: "output_text", text: "1. Relay docs - https://example.com/relay" }] },
  ],
  usage: { input_tokens: 5000, output_tokens: 40 },
}

const startSearchRelay = async (t: TestContext, passes: Array<ClaudePass>, search: Reply = replyJson(200, searchReply)): Promise<Relay> => {
  let next = 0
  return await startRelay(t, (response, request) => {
    if (request.path === "/responses") {
      search(response, request)
      return
    }

    const pass = passes[next]
    assert.ok(pass, "an unexpected Claude request")
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(claudePassEvents(pass, next))
    next++
  }, { models: [["gpt-6-astra", astra], opusEntry] })
}

const hostedSearch = { type: "web_search", external_web_access: false }
const searchCall = (id: string, input: Record<string, unknown> = { query: `find ${id}` }) => ({ type: "tool_use", id, name: "web_search", input })
const claudeSearchBody = (overrides: Record<string, unknown> = {}) =>
  codexBody({ model: "claude-opus-5.5", tools: [execTool, hostedSearch], ...overrides })
const claudeCalls = (relay: Relay) => relay.requests.filter((request) => request.path === "/v1/messages")

// The fields Codex 0.164 keeps of the items it received, as it sends them to a provider other than
// OpenAI: encrypted_content stays only on reasoning items.
const asCodexReplays = (items: Array<Record<string, any>>): Array<Record<string, any>> =>
  items.map(({ encrypted_content: encrypted, ...item }) => item.type === "reasoning" ? { ...item, encrypted_content: encrypted } : item)

// A request's cached prefix ignores where the breakpoints are.
const withoutCacheMarks = (value: unknown): any =>
  JSON.parse(JSON.stringify(value, (key, content) => key === "cache_control" ? undefined : content))

for (const stream of [true, false]) {
  test(`a Claude model's searches run in the relay and come back as web_search_call items, stream=${stream}`, async (t) => {
    const relay = await startSearchRelay(t, [
      { stop: "tool_use", blocks: [{ type: "thinking", thinking: "Look it up.", signature: "sig-search" }, searchCall("toolu_a"), searchCall("toolu_b")] },
      { stop: "end_turn", blocks: [{ type: "text", text: "Found it." }], usage: { input_tokens: 7, cache_read_input_tokens: 1100 } },
      { stop: "end_turn", blocks: [{ type: "text", text: "Yes." }] },
    ])
    const response = await relay.send(claudeSearchBody({ stream }))
    assert.equal(response.status, 200)
    const final = stream ? readEvents(await response.text()).at(-1)?.response : await response.json()

    assert.equal(final.status, "completed")
    assert.deepEqual(final.output.map((item: { type: string }) => item.type), ["reasoning", "web_search_call", "web_search_call", "reasoning", "message"])
    assert.equal(final.output[1].status, "completed")
    assert.deepEqual(final.output.slice(1, 3).map((item: { action: unknown }) => item.action), [
      { type: "search", query: "find toolu_a" },
      { type: "search", query: "find toolu_b" },
    ])
    assert.equal(responsesCalls(relay).length, 2)
    assert.deepEqual(claudeCalls(relay)[0]?.body.tools.map((tool: { name: string; type?: string }) => [tool.name, tool.type]), [["exec_command", undefined], ["web_search", undefined]])

    // Codex takes the reported input as the size of its conversation, so only the last pass counts.
    assert.equal(final.usage.input_tokens, 1107)

    await (await relay.send(claudeSearchBody({
      stream,
      input: [userTurn("Reply with ok."), ...asCodexReplays(final.output), userTurn("Sure?")],
    }))).text()
    const [, answer, next] = claudeCalls(relay).map((request) => withoutCacheMarks(request.body))
    assert.deepEqual(next.messages.slice(0, answer.messages.length), answer.messages)
    assert.deepEqual(next.tools, answer.tools)
    assert.deepEqual(next.system, answer.system)
    assert.match(JSON.stringify(next.messages[2]), /https:\/\/example\.com\/relay/)
    assert.deepEqual(next.messages.slice(answer.messages.length).map((message: { role: string }) => message.role), ["assistant", "user"])
  })
}

test("a search beside a client tool call keeps the call for Codex and answers both on the next request", async (t) => {
  const relay = await startSearchRelay(t, [
    { stop: "tool_use", blocks: [searchCall("toolu_search"), { type: "tool_use", id: "toolu_ls", name: "exec_command", input: { cmd: "ls" } }] },
    { stop: "end_turn", blocks: [{ type: "text", text: "Done." }] },
  ])
  const events = readEvents(await (await relay.send(claudeSearchBody())).text())
  const output = events.at(-1)?.response.output as Array<Record<string, any>>
  assert.deepEqual(output.map((item) => item.type), ["function_call", "web_search_call", "reasoning"])

  await (await relay.send(claudeSearchBody({
    input: [userTurn("Reply with ok."), ...asCodexReplays(output), { type: "function_call_output", call_id: "toolu_ls", output: "a.txt" }],
  }))).text()

  const { messages } = claudeCalls(relay)[1]!.body
  assert.deepEqual(messages.map((message: { role: string }) => message.role), ["user", "assistant", "user"])
  assert.deepEqual(messages[1].content.map((block: { type: string; id: string }) => [block.type, block.id]), [["tool_use", "toolu_search"], ["tool_use", "toolu_ls"]])
  assert.deepEqual(messages[2].content.map((block: { tool_use_id: string }) => block.tool_use_id).sort(), ["toolu_ls", "toolu_search"])
})

test("text between two searches keeps its place on the next request, so the cached prefix holds", async (t) => {
  const relay = await startSearchRelay(t, [
    { stop: "tool_use", blocks: [{ type: "text", text: "First." }, searchCall("toolu_a"), { type: "text", text: "Then." }, searchCall("toolu_b")] },
    { stop: "end_turn", blocks: [{ type: "text", text: "Found it." }] },
    { stop: "end_turn", blocks: [{ type: "text", text: "Yes." }] },
  ])
  const final = readEvents(await (await relay.send(claudeSearchBody())).text()).at(-1)
  await (await relay.send(claudeSearchBody({ input: [userTurn("Reply with ok."), ...asCodexReplays(final?.response.output), userTurn("Sure?")] }))).text()

  const [, answer, next] = claudeCalls(relay).map((request) => withoutCacheMarks(request.body).messages)
  assert.deepEqual(next.slice(0, answer.length), answer)
})

for (const access of [true, false, undefined]) {
  test(`the search sends Codex's external_web_access ${access} to Copilot, and never to Claude`, async (t) => {
    const relay = await startSearchRelay(t, [
      { stop: "tool_use", blocks: [searchCall("toolu_a")] },
      { stop: "end_turn", blocks: [{ type: "text", text: "Found it." }] },
    ])
    const search = { type: "web_search", ...(access !== undefined && { external_web_access: access }) }
    await (await relay.send(claudeSearchBody({ tools: [search] }))).text()

    assert.deepEqual(responsesCalls(relay)[0]?.body.tools, [access === undefined ? { type: "web_search_preview" } : search])
    assert.equal(JSON.stringify(claudeCalls(relay)[0]?.body.tools).includes("external_web_access"), false)
  })
}

test("a prompt too long only for the answer after a search reaches Codex as context_length_exceeded", async (t) => {
  let passes = 0
  const relay = await startRelay(t, (response, request) => {
    if (request.path === "/responses") {
      replyJson(200, searchReply)(response, request)
    } else if (++passes === 1) {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(claudePassEvents({ stop: "tool_use", blocks: [searchCall("toolu_a")] }, 0))
    } else {
      replyJson(400, { error: { message: "prompt token count of 1100000 exceeds the limit of 1000000", code: "model_max_prompt_tokens_exceeded" } })(response, request)
    }
  }, { models: [["gpt-6-astra", astra], opusEntry] })
  const final = readEvents(await (await relay.send(claudeSearchBody())).text()).at(-1)
  assert.equal(final?.type, "response.failed")
  assert.equal(final?.response.error.code, "context_length_exceeded")
})

for (const [failure, input, search] of [
  ["rejected by Copilot", { query: "relay" }, replyJson(400, { error: { message: "down" } })],
  ["without a query", {}, replyJson(200, searchReply)],
] as Array<[string, Record<string, unknown>, Reply]>) {
  test(`a search ${failure} goes back to Claude as a failed search, and the turn still ends with an answer`, async (t) => {
    const relay = await startSearchRelay(t, [
      { stop: "tool_use", blocks: [searchCall("toolu_failed", input)] },
      { stop: "end_turn", blocks: [{ type: "text", text: "I could not search." }] },
    ], search)
    const final = readEvents(await (await relay.send(claudeSearchBody())).text()).at(-1)

    assert.equal(final?.type, "response.completed")
    assert.deepEqual(final?.response.output.map((item: { type: string; status?: string }) => [item.type, item.status]), [["web_search_call", "failed"], ["reasoning", undefined], ["message", "completed"]])
    assert.equal(responsesCalls(relay).length, "query" in input ? 1 : 0)
    const result = claudeCalls(relay)[1]?.body.messages[2].content[0]
    assert.equal(result.tool_use_id, "toolu_failed")
    assert.match(result.content, "query" in input ? /"error_code":"unavailable"/ : /"error_code":"invalid_input"/)
  })
}

test("a search Claude asks for after its results reaches Codex as a call, so the turn goes on", async (t) => {
  const relay = await startSearchRelay(t, [
    { stop: "tool_use", blocks: [searchCall("toolu_first")] },
    { stop: "tool_use", blocks: [searchCall("toolu_again")] },
    { stop: "end_turn", blocks: [{ type: "text", text: "Done." }] },
  ])
  const final = readEvents(await (await relay.send(claudeSearchBody())).text()).at(-1)
  assert.equal(final?.type, "response.completed")
  const call = final?.response.output.at(-1)
  assert.deepEqual([call.type, call.name, call.call_id], ["function_call", "web_search", "toolu_again"])

  // Codex answers a tool it does not know with this text.
  await (await relay.send(claudeSearchBody({
    input: [userTurn("Reply with ok."), ...asCodexReplays(final?.response.output), { type: "function_call_output", call_id: "toolu_again", output: "unsupported call: web_search" }],
  }))).text()
  assert.deepEqual(claudeCalls(relay)[2]?.body.messages.map((message: { role: string }) => message.role), ["user", "assistant", "user", "assistant", "user"])
})

test("a GPT model gets a Claude conversation without the relay's search items", async (t) => {
  const relay = await startSearchRelay(t, [
    { stop: "tool_use", blocks: [searchCall("toolu_a")] },
    { stop: "end_turn", blocks: [{ type: "text", text: "Found it." }] },
  ])
  const final = readEvents(await (await relay.send(claudeSearchBody())).text()).at(-1)
  const own = { type: "web_search_call", id: "ws_0123", status: "completed", action: { type: "search", query: "x" } }
  await (await relay.send(codexBody({ input: [userTurn("Hi"), ...asCodexReplays(final?.response.output), own, userTurn("Go on")] }))).text()

  assert.deepEqual(responsesCalls(relay).at(-1)?.body.input.map((item: { type: string; id?: string }) => item.type), ["message", "message", "web_search_call", "message"])
})

test("a streamed reply reaches Codex with one id per output item", async (t) => {
  const rotating = [
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "first", role: "assistant", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "second", delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "third", role: "assistant", content: [] } },
    { type: "response.completed", response: { id: "resp", status: "completed", output: [{ type: "message", id: "fourth", content: [] }] } },
  ]
  const relay = await startRelay(t, (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(rotating.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
  })
  const received = (await (await relay.send(codexBody())).text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)))

  assert.deepEqual(received.map((event) => event.item_id ?? event.item?.id ?? event.response.output[0].id), ["first", "first", "first", "first"])
})

for (const streaming of [false, true]) {
  test(`a refused Responses reply is captured byte for byte and replays offline, stream=${streaming}`, async (t) => {
    const { withTraceObserver } = await import("../../src/lib/request-trace")
    const { replayCapture } = await import("../../src/replay")
    let trace: import("../../src/lib/request-trace").RequestTrace | undefined
    const body = streaming
      ? 'event: response.refusal.delta\ndata: {"type":"response.refusal.delta","delta":"PRIVATE_REFUSAL"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
      : JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "PRIVATE_REFUSAL" }] }] })
    const relay = await startRelay(t, (response) => {
      response.writeHead(200, { "content-type": streaming ? "text/event-stream" : "application/json" })
      response.end(body)
    })
    const response = await withTraceObserver((value) => {
      trace = value
    }, () => relay.send(codexBody({ stream: streaming })))
    assert.equal(response.status, 200)
    assert.equal(await response.text(), body)
    assert.ok(trace)
    await trace.finished
    assert.equal(trace.diagnosticSnapshot().capture.state, "complete")
    assert.equal(path.basename(path.dirname(path.dirname(trace.captureDirectory!))), "failures")
    assert.equal(await fs.readFile(path.join(trace.captureDirectory!, "client-response.bin"), "utf8"), body)
    assert.equal((await replayCapture(trace.requestId)).verdict, "MATCH")
  })
}

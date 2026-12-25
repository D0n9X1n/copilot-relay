import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createServer as createHttpServer, type IncomingMessage } from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import timers from "node:timers/promises"

import {
  artifactFieldPattern,
  artifactToolSchema,
} from "../fixtures/artifact-tool"

// paths.ts resolves the log directory from os.homedir() at import time, and
// these tests exercise the real server, which logs. Without this redirect the
// suite appends to the developer's live ~/.copilot-relay/logs on every run.
// Static imports hoist above assignments, so the module graph must load via
// dynamic import after the home directory is set. Node reads HOME on POSIX and
// USERPROFILE on Windows, and CI runs windows-latest, so both are set.
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-relay-itest-"))
process.env.HOME = tempHome
process.env.USERPROFILE = tempHome
// Why: application stdout can corrupt the Node test-runner IPC framing.
process.env.CONSOLA_LEVEL = "0"

const { createServer } = await import("../../src/server")
const { runtimeState } = await import("../../src/lib/state")
const { appVersion } = await import("../../src/lib/version")
const { flushCaptures } = await import("../../src/lib/request-trace")
const { flushLogs } = await import("../../src/lib/log")
type ProxyConfig = import("../../src/lib/config").ProxyConfig

test.after(async () => {
  await flushCaptures()
  await flushLogs()
  await fs.rm(tempHome, { force: true, recursive: true })
})

interface CapturedRequest {
  body: unknown
  path: string
  initiator?: string | Array<string>
}

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const readJsonBody = async (request: IncomingMessage): Promise<unknown> => {
  let body = ""
  for await (const chunk of request) {
    body += String(chunk)
  }

  return body ? JSON.parse(body) as unknown : undefined
}

const withTimeout = async <T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })

  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) {
      clearTimeout(timer)
    }
  }
}

const startDelayedStreamingCopilot = async () => {
  let releaseResponse: () => void = () => {}
  const responseCanFinish = new Promise<void>((resolve) => {
    releaseResponse = resolve
  })
  const requests: Array<CapturedRequest> = []
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    const body = await readJsonBody(request)
    requests.push({ body, path })

    if (path !== "/chat/completions") {
      response.statusCode = 404
      response.end(JSON.stringify({ error: "not found" }))
      return
    }

    await responseCanFinish
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(`data: ${JSON.stringify({
      id: "chat_stream_1",
      created: 1,
      model: "claude-opus-4.8",
      choices: [
        {
          index: 0,
          delta: { content: "OK" },
          finish_reason: null,
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
    })}\n\n`)
    response.write(`data: ${JSON.stringify({
      id: "chat_stream_1",
      created: 1,
      model: "claude-opus-4.8",
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })}\n\n`)
    response.write("data: [DONE]\n\n")
    response.end()
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
    releaseResponse,
    requests,
  }
}

const startMockCopilot = async (
  responsesUsage: NonNullable<import("../../src/copilot/responses").ResponsesApiResponse["usage"]> = {
    input_tokens: 1,
    output_tokens: 1,
    total_tokens: 2,
  },
  onRequest?: (request: CapturedRequest) => void,
  options: {
    searchFailure?: { status: number; body: string }
    searchResponse?: Record<string, unknown>
    functionCall?: { name: string; arguments: string }
  } = {},
) => {
  const requests: Array<CapturedRequest> = []
  let webSearchChatCalls = 0
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    const body = await readJsonBody(request)
    const captured = { body, path, initiator: request.headers["x-initiator"] }
    requests.push(captured)
    onRequest?.(captured)

    response.setHeader("content-type", "application/json")

    if (path === "/models") {
      response.end(JSON.stringify({
        object: "list",
        data: [{ id: "gpt-5.5" }, { id: "claude-opus-4.8" }],
      }))
      return
    }

    if (path === "/chat/completions") {
      const payload = body as {
        model?: string
        stream?: boolean
        tools?: Array<{ function?: { name?: string } }>
      }
      // Real Copilot honors the stream flag. The relay branches on what it
      // asked for, not on what came back, so a mock that always returns JSON
      // would make a streamed request silently yield nothing.
      const writeSse = (...payloadObjects: Array<unknown>) => {
        response.setHeader("content-type", "text/event-stream")
        for (const payloadObject of payloadObjects) {
          response.write(`data: ${JSON.stringify(payloadObject)}\n\n`)
        }

        response.write("data: [DONE]\n\n")
        response.end()
      }

      // A real model selects web_search based on intent, not on the tool merely
      // being advertised. Gating on intent lets a test represent the common
      // Claude Code case: WebSearch is offered every turn and used on few.
      const messagesText = JSON.stringify(
        (body as { messages?: unknown }).messages ?? [],
      )
      const webSearchTool =
        /search/i.test(messagesText) ?
          payload.tools?.find(
            (tool) =>
              tool.function?.name === "web_search"
              || tool.function?.name === "WebSearch",
          )
        : undefined

      if (webSearchTool) {
        webSearchChatCalls += 1
        const toolCallId = `call_web_search_${webSearchChatCalls}`

        if (payload.stream) {
          // Real Copilot writes a preamble before calling the tool. Emitting the
          // tool call alone would let a classifier that mistakes text for "no
          // search coming" pass this test while leaking a client tool_use named
          // WebSearch on live traffic.
          writeSse(
            {
              id: "chat_web_search_call",
              object: "chat.completion.chunk",
              created: 1,
              model: payload.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "I'll search for that now." },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chat_web_search_call",
              object: "chat.completion.chunk",
              created: 1,
              model: payload.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: toolCallId,
                        type: "function",
                        function: {
                          name: webSearchTool.function?.name,
                          arguments: JSON.stringify({ query: "GitHub Copilot docs" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
          )
          return
        }

        response.end(JSON.stringify({
          id: "chat_web_search_call",
          created: 1,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call_web_search_${webSearchChatCalls}`,
                    type: "function",
                    function: {
                      name: webSearchTool.function?.name,
                      arguments: JSON.stringify({ query: "GitHub Copilot docs" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
        return
      }

      // A test that names a function call gets it on a non-streaming chat request too.
      if (options.functionCall && !payload.stream) {
        response.end(JSON.stringify({
          id: "chat_function_call",
          created: 1,
          model: payload.model,
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_chat_tool", type: "function", function: options.functionCall }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
        return
      }

      // The recompose pass after a search. Emitting a client tool call here is
      // the behavior a tool-less recompose pass would prevent: with no tools on the wire the model
      // could only describe what it intended to do. Non-streaming only: the
      // recompose pass is always buffered, so a streamed request that reaches
      // here is an ordinary turn and should fall through to the text response.
      const clientTool =
        payload.stream ? undefined : (
          payload.tools?.find((tool) => tool.function?.name === "Write")
        )

      if (clientTool) {
        response.end(JSON.stringify({
          id: "chat_client_tool_call",
          created: 1,
          model: payload.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_write_1",
                    type: "function",
                    function: {
                      name: "Write",
                      arguments: JSON.stringify({ path: "out.md" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
        return
      }

      if (payload.stream) {
        writeSse({
          id: "chat_1",
          object: "chat.completion.chunk",
          created: 1,
          model: payload.model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
        return
      }

      response.end(JSON.stringify({
        id: "chat_1",
        created: 1,
        model: payload.model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "OK" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
      return
    }

    if (path === "/responses") {
      const payload = body as {
        model?: string
        stream?: boolean
        tools?: Array<{
          type?: string
          name?: string
          parameters?: {
            properties?: {
              field?: { pattern?: string }
              database?: { pattern?: string }
              doc_id?: { pattern?: string }
            }
          }
        }>
      }

      // Copilot rejects the Artifact schema in two stages: the Unicode property escapes in `field`
      // first, then, once only those are dropped, the lookaheads in `doc_id` and `database`.
      if (payload.tools?.some(
        (tool) => tool.parameters?.properties?.field?.pattern === artifactFieldPattern,
      )) {
        response.statusCode = 400
        response.end(JSON.stringify({
          error: {
            code: "invalid_request_body",
            message: "Invalid schema for function 'Artifact': pattern is not a 'regex'.",
          },
        }))
        return
      }

      if (payload.tools?.some((tool) =>
        tool.parameters?.properties?.doc_id?.pattern === artifactToolSchema.properties.doc_id.pattern
        || tool.parameters?.properties?.database?.pattern === artifactToolSchema.properties.database.pattern,
      )) {
        response.statusCode = 400
        response.end(JSON.stringify({
          error: {
            code: "invalid_request_body",
            message: "Invalid JSON schema: regex lookaround is not supported.",
          },
        }))
        return
      }

      if (payload.tools?.some((tool) => tool.type === "web_search_preview")) {
        if (options.searchFailure) {
          response.statusCode = options.searchFailure.status
          response.end(options.searchFailure.body)
          return
        }

        response.end(JSON.stringify(options.searchResponse ?? {
          id: "resp_web_search",
          created_at: 1,
          model: payload.model,
          output: [
            {
              type: "web_search_call",
              action: {
                type: "search",
                query: "GitHub Copilot docs",
                queries: ["GitHub Copilot docs"],
              },
            },
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text:
                    "1. GitHub Copilot documentation - https://docs.github.com/en/copilot",
                },
              ],
            },
          ],
          usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
        }))
        return
      }

      // The same intent gate as the Chat Completions path above.
      const inputText = JSON.stringify((body as { input?: unknown }).input ?? [])
      const webSearchTool = /search/i.test(inputText) ?
          payload.tools?.find((tool) => tool.name === "WebSearch" || tool.name === "web_search")
        : undefined

      if (webSearchTool || options.functionCall) {
        const item = {
          type: "function_call",
          call_id: "call_responses_tool",
          name: options.functionCall?.name ?? webSearchTool?.name,
          arguments: options.functionCall?.arguments ?? JSON.stringify({ query: "GitHub Copilot docs" }),
        }
        const result = {
          id: "resp_web_search_call",
          created_at: 1,
          model: payload.model,
          output: [item],
          usage: responsesUsage,
        }

        if (payload.stream) {
          response.setHeader("content-type", "text/event-stream")
          for (const event of [
            { type: "response.created", response: { ...result, output: [] } },
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.completed", response: result },
          ]) {
            response.write(`data: ${JSON.stringify(event)}\n\n`)
          }

          response.end()
        } else {
          response.end(JSON.stringify(result))
        }

        return
      }

      const result = {
        id: "resp_1",
        created_at: 1,
        model: payload.model,
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "OK" }],
          },
        ],
        usage: responsesUsage,
      }

      if (payload.stream) {
        response.setHeader("content-type", "text/event-stream")
        for (const event of [
          { type: "response.created", response: { ...result, output: [] } },
          { type: "response.output_text.delta", output_index: 0, delta: "OK" },
          { type: "response.completed", response: result },
        ]) {
          response.write(`data: ${JSON.stringify(event)}\n\n`)
        }

        response.end()
        return
      }

      response.end(JSON.stringify(result))
      return
    }

    response.statusCode = 404
    response.end(JSON.stringify({ error: "not found" }))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
    requests,
  }
}

// These routes exercise the translated chat path, so the factory pins it; a test of
// native routing passes its own claudeUpstreamApi.
const createTestProxy = (baseUrl: string, overrides: Partial<ProxyConfig> = {}) => {
  const config: ProxyConfig = {
    copilotBaseUrl: baseUrl,
    copilotToken: "test-token",
    host: "127.0.0.1",
    port: 0,
    upstreamTimeoutMs: 180_000,
    vsCodeVersion: "1.99.3",
    claudeUpstreamApi: "chat-completions",
    ...overrides,
  }

  return createServer(config)
}

test.beforeEach(() => {
  runtimeState.thinkEffort = "xhigh"
  runtimeState.modelRouting = {
    models: ["gpt-5.5", "claude-opus-4.8"],
  }
})

test.afterEach(() => {
  delete runtimeState.thinkEffort
  delete runtimeState.modelRouting
})

const requestEffortCases: Array<{
  name: string
  fields: Record<string, unknown>
  expected: string
}> = [
  ...["none", "low", "medium", "high", "xhigh", "max"].map((effort) => ({
    name: `native ${effort}`,
    fields: { output_config: { effort } },
    expected: effort,
  })),
  { name: "legacy", fields: { reasoning_effort: "medium" }, expected: "medium" },
  {
    name: "native wins over legacy",
    fields: { output_config: { effort: "low" }, reasoning_effort: "high" },
    expected: "low",
  },
  { name: "configured fallback", fields: {}, expected: "xhigh" },
  {
    name: "thinking budget is not an effort",
    fields: { max_tokens: 8192, thinking: { type: "enabled", budget_tokens: 4096 } },
    expected: "xhigh",
  },
  {
    name: "null effort is absent",
    fields: { output_config: { effort: null }, reasoning_effort: null },
    expected: "xhigh",
  },
]

for (const model of ["gpt-5.5", "claude-opus-4.8"]) {
  for (const stream of [false, true]) {
    for (const { name, fields, expected } of requestEffortCases) {
      test(`request effort ${name}: model=${model} stream=${stream}`, async () => {
        const mock = await startMockCopilot()
        try {
          const app = createTestProxy(mock.baseUrl)

          const response = await app.fetch(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              stream,
              max_tokens: 16,
              messages: [{ role: "user", content: "Reply OK only." }],
              ...fields,
            }),
          }))

          assert.equal(response.status, 200)
          const text = await response.text()
          if (stream) {
            assert.match(text, /event: message_stop/)
            assert.doesNotMatch(text, /event: error/)
          }

          assert.equal(mock.requests.length, 1)
          const upstream = mock.requests[0]?.body as {
            reasoning_effort?: string
            reasoning?: { effort?: string }
          }
          // Opus goes upstream as Chat Completions (top-level effort), the default model as
          // Responses (effort nested under `reasoning`).
          assert.equal(
            model === "claude-opus-4.8" ? upstream.reasoning_effort : upstream.reasoning?.effort,
            expected,
          )
          // A per-request effort never changes the configured default.
          assert.equal(runtimeState.thinkEffort, "xhigh")
        } finally {
          await mock.close()
        }
      })
    }

    test(`mid-conversation effort switches reach upstream: model=${model} stream=${stream}`, async () => {
      const mock = await startMockCopilot()
      try {
        const app = createTestProxy(mock.baseUrl)
        const messages: import("../../src/claude/types").ClaudeMessage[] = [
          { role: "user", content: "Reply OK only." },
        ]
        let previousInput: unknown[] = []
        let cacheKey: unknown

        // The request-level effort stays low. From the second turn on, an inline system control
        // switches effort, and each switch must reach upstream.
        for (const effort of ["low", "high", "max", "medium", "low"] as const) {
          if (mock.requests.length > 0) {
            messages.push(
              { role: "assistant", content: "OK" },
              { role: "system", content: [], output_config: { effort } },
              { role: "user", content: "Reply OK again." },
            )
          }

          const payload = {
            model,
            stream,
            max_tokens: 16,
            system: "Stable fixture instructions.",
            metadata: { user_id: "session-effort-switch" },
            output_config: { effort: "low" },
            messages,
          }
          const original = structuredClone(payload)

          const countResponse = await app.fetch(new Request("http://localhost/v1/messages/count_tokens", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }))

          assert.equal(countResponse.status, 200)
          assert((await countResponse.json() as { input_tokens: number }).input_tokens > 0)

          const requestCount = mock.requests.length
          const response = await app.fetch(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }))

          assert.equal(response.status, 200)
          const text = await response.text()
          if (stream) {
            assert.match(text, /event: message_stop/)
            assert.doesNotMatch(text, /event: error/)
          }

          assert.equal(mock.requests.length, requestCount + 1)
          const sent = mock.requests.at(-1)!.body as {
            reasoning_effort?: string
            reasoning?: { effort?: string }
            messages?: unknown[]
            input?: unknown[]
            prompt_cache_key?: string
          }
          assert.equal(sent.reasoning_effort ?? sent.reasoning?.effort, effort)

          // Each turn only appends, so the cached prompt prefix survives the effort switch.
          const input = sent.messages ?? sent.input!
          assert.deepEqual(input.slice(0, previousInput.length), previousInput)
          previousInput = input

          // Responses requests (the default model) also keep one prompt cache key throughout.
          if (model !== "claude-opus-4.8") {
            assert(sent.prompt_cache_key)
            if (cacheKey !== undefined) {
              assert.equal(sent.prompt_cache_key, cacheKey)
            }

            cacheKey = sent.prompt_cache_key
          }

          // The relay neither mutates the client's payload nor changes the configured default.
          assert.deepEqual(payload, original)
          assert.equal(runtimeState.thinkEffort, "xhigh")
        }
      } finally {
        await mock.close()
      }
    })

    for (const { name, fields, markerEffort } of [
      { name: "explicit", fields: { output_config: { effort: "medium" } }, markerEffort: undefined },
      { name: "fallback", fields: {}, markerEffort: undefined },
      { name: "inline switch", fields: { output_config: { effort: "low" } }, markerEffort: "high" },
    ]) {
      test(`WebSearch request effort survives all passes: model=${model} stream=${stream} ${name}`, async () => {
        // Every upstream request moves the configured default to low, so a later pass that re-read
        // it, instead of keeping the effort resolved for this request, would send low.
        const mock = await startMockCopilot(undefined, () => {
          runtimeState.thinkEffort = "low"
        })
        const expected = markerEffort ?? ("output_config" in fields ? "medium" : "xhigh")
        try {
          const app = createTestProxy(mock.baseUrl)

          const response = await app.fetch(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              stream,
              max_tokens: 16,
              messages: [
                ...(markerEffort ? [
                  { role: "user", content: "Earlier task." },
                  { role: "assistant", content: "Done." },
                  { role: "system", content: [], output_config: { effort: markerEffort } },
                ] : []),
                { role: "user", content: "Search for Copilot documentation." },
              ],
              tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
              ...fields,
            }),
          }))

          assert.equal(response.status, 200)
          const text = await response.text()
          assert.match(text, /web_search_tool_result/)
          if (stream) {
            assert.match(text, /event: message_stop/)
          }

          assert.deepEqual(
            mock.requests.map((request) => request.path),
            model === "claude-opus-4.8" ?
              ["/chat/completions", "/responses", "/chat/completions"]
            : ["/responses", "/responses", "/responses"],
          )
          for (const request of mock.requests) {
            const body = request.body as { reasoning_effort?: string; reasoning?: { effort?: string } }
            assert.equal(body.reasoning_effort ?? body.reasoning?.effort, expected)
          }

          // Control: the default really moved, so a new request without an effort sends low.
          const followUp = await app.fetch(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              max_tokens: 16,
              messages: [{ role: "user", content: "Reply OK only." }],
            }),
          }))

          assert.equal(followUp.status, 200)
          await followUp.text()
          const followUpBody = mock.requests.at(-1)?.body as {
            reasoning_effort?: string
            reasoning?: { effort?: string }
          }
          assert.equal(followUpBody.reasoning_effort ?? followUpBody.reasoning?.effort, "low")
        } finally {
          await mock.close()
        }
      })
    }
  }
}

test("malformed inline controls still reject before SSE, counting or upstream calls", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    for (const control of [
      { output_config: null },
      { output_config: [] },
      { output_config: {} },
      { output_config: { effort: "none" } },
      { output_config: { effort: "ultra" } },
      { output_config: { effort: "high", format: {} } },
      { output_config: { effort: "high" }, clear_at: "next_user_message" },
    ]) {
      for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
        for (const stream of [false, true]) {
          const response = await app.fetch(new Request(`http://localhost${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "claude-opus-4.8",
              stream,
              max_tokens: 16,
              output_config: { effort: "low" },
              messages: [
                { role: "system", content: [], ...control },
                { role: "user", content: "Continue." },
              ],
            }),
          }))

          assert.equal(response.status, 400)
          assert.match(response.headers.get("content-type") ?? "", /application\/json/)
          assert.equal(
            (await response.json() as { error: { type: string } }).error.type,
            "invalid_request_error",
          )
        }
      }
    }

    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

test("upstream HTTP errors retain a generated relay correlation header", async () => {
  const mock = await startMockCopilot(undefined, undefined, {
    searchFailure: { status: 503, body: "fixture" },
  })
  const { withRecordedTransport } = await import("../../src/lib/request-trace")
  try {
    await withRecordedTransport(
      {
        fetch: async () => Response.json({ error: { message: "unavailable" } }, { status: 503 }),
        refresh: async () => {},
      },
      async () => {
        const response = await createTestProxy(mock.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-copilot-relay-request-id": "forged" },
          body: JSON.stringify({
            model: "claude-opus-4.8",
            max_tokens: 16,
            messages: [{ role: "user", content: "Fixture" }],
          }),
        }))

        assert.equal(response.status, 503)
        // A relay-generated UUID replaces the client's forged ID.
        assert.match(response.headers.get("x-copilot-relay-request-id") ?? "", uuidPattern)
        await response.text()
      },
    )
  } finally {
    await mock.close()
  }
})

test("relay-generated stream errors include their correlation ID without internal details", async () => {
  // Truncated tool arguments make the relay, not upstream, fail the stream.
  const mock = await startMockCopilot(undefined, undefined, {
    functionCall: { name: "Read", arguments: '{"private":' },
  })
  try {
    const app = createTestProxy(mock.baseUrl)

    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-copilot-relay-request-id": "client-forged-id" },
      body: JSON.stringify({
        model: "gpt-5.5",
        stream: true,
        max_tokens: 16,
        messages: [{ role: "user", content: "Read fixture" }],
        tools: [{ name: "Read", input_schema: { type: "object" } }],
      }),
    }))

    const requestId = response.headers.get("x-copilot-relay-request-id")
    assert.match(requestId ?? "", uuidPattern)
    const text = await response.text()
    assert.match(text, new RegExp(`request_id=${requestId}`))
    assert.match(text, /event: error/)
    // Neither the forged client ID nor the argument text reaches the client.
    assert.doesNotMatch(text, /client-forged-id|\\"private\\"/)
  } finally {
    await mock.close()
  }
})

// Copilot rejects a prompt over the model's max_prompt_tokens with HTTP 400 on every
// inference route. The catalog request still succeeds, as it does on the live service.
const startFailingCopilot = async (status: number, body: string) => {
  const paths: Array<string> = []
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    paths.push(path)
    // Read the whole request before replying, as the other mocks do.
    await readJsonBody(request)
    response.setHeader("content-type", "application/json")

    if (path === "/models") {
      response.end(JSON.stringify({
        object: "list",
        data: [{ id: "gpt-5.5" }, { id: "claude-opus-4.8" }],
      }))
      return
    }

    response.statusCode = status
    response.end(body)
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
    // The inference calls, without the catalog lookup.
    inferencePaths: () => paths.filter((requestPath) => requestPath !== "/models"),
  }
}

const postFixtureTurn = (
  app: ReturnType<typeof createTestProxy>,
  model: string,
  stream: boolean,
) => app.fetch(new Request("http://localhost/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    stream,
    max_tokens: 16,
    messages: [{ role: "user", content: "Fixture turn" }],
  }),
}))

// The stream opens before the inference call, so a call that fails is the stream's only event.
const readOnlyErrorEvent = async (response: Response): Promise<unknown> => {
  const frames = (await response.text()).split("\n\n").filter(Boolean)
  assert.equal(frames.length, 1, frames.join("\n\n"))

  const frame = /^event: error\ndata: (.+)$/.exec(frames[0])
  assert.ok(frame, frames[0])
  return JSON.parse(frame[1]) as unknown
}

const copilotOverflowBody = JSON.stringify({
  error: {
    message: "prompt token count of 131008 exceeds the limit of 128000",
    code: "model_max_prompt_tokens_exceeded",
  },
})
const overflowMessage = "prompt is too long: 131008 tokens > 128000 maximum"
// Claude Code 2.1.288 reads the token count and the limit with this pattern.
const claudeCodeCountPattern = /prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i

for (const [model, route] of [["claude-opus-4.8", "/chat/completions"], ["gpt-5.5", "/responses"]] as const) {
  test(`a prompt over the model's limit on ${route} reaches Claude Code as Anthropic's overflow error`, async () => {
    const mock = await startFailingCopilot(400, copilotOverflowBody)
    try {
      const app = createTestProxy(mock.baseUrl)

      const response = await postFixtureTurn(app, model, false)
      assert.equal(response.status, 400)
      assert.match(response.headers.get("content-type") ?? "", /application\/json/)
      assert.deepEqual(await response.json(), {
        type: "error",
        error: { type: "invalid_request_error", message: overflowMessage },
      })

      const streamed = await postFixtureTurn(app, model, true)
      const requestId = streamed.headers.get("x-copilot-relay-request-id")
      assert.equal(streamed.status, 200)
      assert.match(requestId ?? "", uuidPattern)

      const event = await readOnlyErrorEvent(streamed)
      assert.deepEqual(event, {
        type: "error",
        error: { type: "invalid_request_error", message: `${overflowMessage} (request_id=${requestId})` },
      })
      // Claude Code's SDK makes the event's JSON the error message; the request id is not read as a count.
      assert.deepEqual(claudeCodeCountPattern.exec(JSON.stringify(event))?.slice(1), ["131008", "128000"])

      assert.deepEqual(mock.inferencePaths(), [route, route])
    } finally {
      await mock.close()
    }
  })
}

test("other upstream errors keep their JSON body and stay generic on a stream", async () => {
  const cases: Array<{ body: string; overrides: Partial<ProxyConfig>; route: string }> = [
    // A Copilot rejection on the chat route, in Copilot's shape.
    {
      body: JSON.stringify({ error: { message: "Private fixture detail", code: "invalid_request_body" } }),
      overrides: {},
      route: "/chat/completions",
    },
    // Another invalid_request_error on the native route, in Anthropic's shape.
    {
      body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Private fixture detail" } }),
      overrides: { claudeUpstreamApi: "messages" },
      route: "/v1/messages",
    },
  ]

  for (const { body, overrides, route } of cases) {
    const mock = await startFailingCopilot(400, body)
    try {
      const app = createTestProxy(mock.baseUrl, overrides)

      const response = await postFixtureTurn(app, "claude-opus-4.8", false)
      assert.equal(response.status, 400)
      assert.equal(await response.text(), body)

      const streamed = await postFixtureTurn(app, "claude-opus-4.8", true)
      const requestId = streamed.headers.get("x-copilot-relay-request-id")
      assert.deepEqual(await readOnlyErrorEvent(streamed), {
        type: "error",
        error: {
          type: "api_error",
          message: `An unexpected error occurred during streaming. (request_id=${requestId})`,
        },
      })

      assert.deepEqual(mock.inferencePaths(), [route, route])
    } finally {
      await mock.close()
    }
  }
})

// The native route can carry Anthropic's own overflow error, and Copilot's coded one is recognized there too.
const nativeOverflowBodies = {
  "Anthropic's shape": JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "prompt is too long: 208310 tokens > 200000 maximum" },
    request_id: "req_fixture",
  }),
  "Copilot's shape": JSON.stringify({
    error: {
      message: "prompt token count of 208310 exceeds the limit of 200000",
      code: "model_max_prompt_tokens_exceeded",
    },
  }),
}

for (const [shape, body] of Object.entries(nativeOverflowBodies)) {
  test(`the native route passes on a prompt overflow given in ${shape}`, async () => {
    const mock = await startFailingCopilot(400, body)
    try {
      const app = createTestProxy(mock.baseUrl, { claudeUpstreamApi: "messages" })
      const message = "prompt is too long: 208310 tokens > 200000 maximum"

      const response = await postFixtureTurn(app, "claude-opus-4.8", false)
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), {
        type: "error",
        error: { type: "invalid_request_error", message },
      })

      const streamed = await postFixtureTurn(app, "claude-opus-4.8", true)
      const requestId = streamed.headers.get("x-copilot-relay-request-id")
      assert.deepEqual(await readOnlyErrorEvent(streamed), {
        type: "error",
        error: { type: "invalid_request_error", message: `${message} (request_id=${requestId})` },
      })

      assert.deepEqual(mock.inferencePaths(), ["/v1/messages", "/v1/messages"])
    } finally {
      await mock.close()
    }
  })
}

test("rejects invalid request effort before SSE or upstream calls", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    for (const fields of [
      { output_config: { effort: "ultra" } },
      // A valid legacy effort does not rescue an invalid native one.
      { output_config: { effort: 0 }, reasoning_effort: "low" },
      { output_config: [] },
      { output_config: "high" },
      { reasoning_effort: "" },
    ]) {
      for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
        for (const stream of [false, true]) {
          const response = await app.fetch(new Request(`http://localhost${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "claude-opus-4.8",
              stream,
              max_tokens: 16,
              messages: [{ role: "user", content: "Reply OK only." }],
              ...fields,
            }),
          }))

          assert.equal(response.status, 400)
          const body = await response.json() as { error: { type: string } }
          assert.equal(body.error.type, "invalid_request_error")
        }
      }
    }

    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

for (const model of ["gpt-6-astra[1m]", "claude-opus-4.8"]) {
  for (const stream of [false, true]) {
    for (const webSearch of [false, true]) {
      test(`Artifact schema works with model=${model} stream=${stream} WebSearch=${webSearch}`, async () => {
        const mock = await startMockCopilot()
        runtimeState.modelRouting = {
          models: ["gpt-6-astra", "claude-opus-4.8"],
        }

        try {
          const app = createTestProxy(mock.baseUrl)

          const response = await app.fetch(new Request("http://localhost/v1/messages", {
            body: JSON.stringify({
              max_tokens: 16,
              messages: [{ role: "user", content: "Reply OK only." }],
              model,
              stream,
              tools: [
                { name: "Artifact", input_schema: artifactToolSchema },
                ...webSearch ? [{
                  name: "WebSearch",
                  input_schema: { type: "object" },
                }] : [],
              ],
            }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }))

          assert.equal(response.status, 200)
          if (stream) {
            const events = await response.text()
            assert.match(events, /event: message_stop/)
            assert.match(events, /"text":"OK"/)
            assert.doesNotMatch(events, /event: error/)
          } else {
            const body = await response.json() as { content: Array<{ text?: string }> }
            assert.equal(body.content[0]?.text, "OK")
          }

          assert.equal(mock.requests.length, 1)
          const upstream = mock.requests[0]
          assert.ok(upstream)
          assert.equal(
            upstream.path,
            model === "claude-opus-4.8" ? "/chat/completions" : "/responses",
          )
          const payload = upstream.body as {
            tools: Array<{
              name?: string
              strict?: boolean
              parameters?: Record<string, unknown>
              function?: { name: string; parameters: Record<string, unknown>; strict?: boolean }
            }>
          }
          const tool = payload.tools.find(
            (candidate) => (candidate.name ?? candidate.function?.name) === "Artifact",
          )
          assert.ok(tool)
          assert.equal(tool.strict, model === "claude-opus-4.8" ? undefined : false)
          assert.equal(tool.function?.strict, undefined)
          // Only the Responses copy drops the patterns Copilot rejects; Chat Completions keeps the
          // client's schema.
          assert.deepEqual(
            tool.parameters ?? tool.function?.parameters,
            model === "claude-opus-4.8" ? artifactToolSchema : {
              ...artifactToolSchema,
              properties: {
                ...artifactToolSchema.properties,
                field: { type: "string" },
                database: { type: "string", maxLength: 1000 },
                doc_id: { type: "string" },
              },
            },
          )
        } finally {
          await mock.close()
        }
      })
    }
  }
}

for (const stream of [false, true]) {
  for (const optional of [false, true]) {
    test(`Responses optional tool arguments survive stream=${stream} supplied=${optional}`, async () => {
      const args = {
        description: "inspect",
        prompt: "read synthetic text",
        ...optional ? { isolation: "remote" } : {},
      }
      const schema = {
        type: "object",
        properties: {
          description: { type: "string" },
          prompt: { type: "string" },
          isolation: { type: "string", enum: ["worktree", "remote"] },
        },
        required: ["description", "prompt"],
      }
      const mock = await startMockCopilot(undefined, undefined, {
        functionCall: { name: "Agent", arguments: JSON.stringify(args) },
      })
      try {
        const response = await createTestProxy(mock.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-5.5",
            max_tokens: 128,
            stream,
            messages: [{ role: "user", content: "Call Agent." }],
            tools: [{ name: "Agent", input_schema: schema }],
          }),
        }))

        assert.equal(response.status, 200)
        if (stream) {
          const events = (await response.text())
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => JSON.parse(line.slice(6)))
          const inputJson = events
            .filter((event) => event.delta?.type === "input_json_delta")
            .map((event) => event.delta.partial_json)
            .join("")
          assert.deepEqual(JSON.parse(inputJson), args)
          assert.equal(events.filter((event) => event.type === "message_stop").length, 1)
        } else {
          const result = await response.json() as { content: Array<{ type: string; input?: unknown }> }
          assert.deepEqual(result.content.find((block) => block.type === "tool_use")?.input, args)
        }

        assert.equal(mock.requests.length, 1)
        assert.equal(mock.requests[0]?.path, "/responses")
        const sent = mock.requests[0]?.body as { tools: Array<{ strict: boolean; parameters: unknown }> }
        // Explicit non-strict mode keeps upstream from making the optional `isolation` required.
        assert.equal(sent.tools[0]?.strict, false)
        assert.deepEqual(sent.tools[0]?.parameters, schema)
      } finally {
        await mock.close()
      }
    })
  }

  for (const [status, output, detail] of [
    ["completed", [], "completed without extractable text or sources"],
    ["incomplete", [{ type: "reasoning", summary: [{ text: "PRIVATE_REASONING" }] }], "incomplete (max_output_tokens)"],
    ["failed", [{ type: "message", content: [{ type: "output_text", text: "Partial - https://example.com/partial" }] }], "response failed"],
    ["completed", [{ type: "web_search_call", status: "completed" }], "completed without extractable text or sources"],
  ] as const) {
    test(`WebSearch ${status} 2xx failure terminates once and preserves usage stream=${stream}`, async () => {
      const mock = await startMockCopilot(undefined, undefined, {
        searchResponse: {
          id: "resp_empty_evidence",
          status,
          output,
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 55, output_tokens: 1200, output_tokens_details: { reasoning_tokens: 1190 } },
        },
      })
      try {
        const response = await createTestProxy(mock.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-4.8",
            max_tokens: 4000,
            stream,
            messages: [{ role: "user", content: "Search the web for public docs." }],
            tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
          }),
        }))

        assert.equal(response.status, 200)
        const text = await response.text()
        assert(text.includes(detail))
        assert.match(text, /"type":"web_search_tool_result_error","error_code":"unavailable"/)
        // No reasoning summary or partial result from the failed search reaches the client.
        assert.doesNotMatch(text, /PRIVATE_REASONING|https:\/\/example.com\/partial/)

        // Usage adds the chat pass (1 in, 1 out) to the failed search pass (55 in, 1200 out).
        if (stream) {
          assert.equal((text.match(/event: message_start/g) ?? []).length, 1)
          assert.equal((text.match(/event: message_stop/g) ?? []).length, 1)
          const terminal = text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => JSON.parse(line.slice(5)))
            .find((event) => event.type === "message_delta")
          assert.deepEqual(terminal.usage, {
            input_tokens: 56,
            output_tokens: 1201,
            server_tool_use: { web_search_requests: 1 },
          })
          assert.doesNotMatch(text, /event: error/)
        } else {
          const result = JSON.parse(text)
          assert.equal(result.id, "resp_empty_evidence")
          assert.deepEqual(result.usage, {
            input_tokens: 56,
            output_tokens: 1201,
            server_tool_use: { web_search_requests: 1 },
          })
        }

        // The failure is final: no search retry and no recompose pass.
        assert.equal(mock.requests.filter((request) => request.path === "/chat/completions").length, 1)
        assert.equal(mock.requests.filter((request) => request.path === "/responses").length, 1)
      } finally {
        await mock.close()
      }
    })
  }

  for (const status of [503, 429, 401, 403, 400]) {
    test(`WebSearch HTTP ${status} stays a tool error with stream=${stream}`, async () => {
      const mock = await startMockCopilot(undefined, undefined, {
        searchFailure: {
          status,
          body: JSON.stringify({
            error: { message: "Please try again later." },
            request: { prompt: "PRIVATE_CONTEXT" },
          }),
        },
      })
      try {
        const response = await createTestProxy(mock.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-4.8",
            max_tokens: 128,
            stream,
            messages: [{ role: "user", content: "Search the web for public docs." }],
            tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
          }),
        }))

        assert.equal(response.status, 200)
        const text = await response.text()
        assert.match(text, new RegExp(`HTTP ${status}`))
        assert.match(text, /"type":"web_search_tool_result_error","error_code":"unavailable"/)
        assert.match(text, /Please try again later\./)
        assert.doesNotMatch(text, /not available for model|PRIVATE_CONTEXT/)
        if (stream) {
          assert.equal((text.match(/event: message_start/g) ?? []).length, 1)
          assert.equal((text.match(/event: message_stop/g) ?? []).length, 1)
          assert.doesNotMatch(text, /event: error/)
        }

        assert.equal(mock.requests.filter((request) => request.path === "/chat/completions").length, 1)
        // Of these statuses only 503 is retried; retrievals offer only the built-in search tool.
        const retrievals = mock.requests.filter((request) => request.path === "/responses")
        assert.equal(retrievals.length, status === 503 ? 2 : 1)
        for (const retrieval of retrievals) {
          assert.deepEqual((retrieval.body as { tools: unknown }).tools, [{ type: "web_search_preview" }])
        }
      } finally {
        await mock.close()
      }
    })
  }
}

// Why: Claude Code and humans can probe available models before sending a
// message. This scenario verifies the public model list is served locally from
// runtime config and does not need a real Copilot network call.
test("GET /v1/models returns configured Claude Code models", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/models"))
    const body = await response.json() as { data: Array<{ id: string }> }

    assert.equal(response.status, 200)
    assert.match(
      response.headers.get("x-copilot-relay-request-id") ?? "",
      uuidPattern,
    )
    assert.deepEqual(body.data.map((model) => model.id), [
      "gpt-5.5",
      "claude-opus-4.8",
    ])
  } finally {
    await mock.close()
  }
})

const countTokens = async (app: ReturnType<typeof createTestProxy>, model: string, extra = ""): Promise<{ status: number; tokens: number }> => {
  const response = await app.fetch(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: `Count the tokens in this sentence, please.${extra}` }] }),
  }))
  const body = await response.json() as { input_tokens: number }

  return { status: response.status, tokens: body.input_tokens }
}

test("count_tokens counts a conversation that spells a special token", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const plain = await countTokens(app, "gpt-5.5")
    const special = await countTokens(app, "gpt-5.5", " <|endoftext|>")

    assert.equal(special.status, 200)
    assert.ok(special.tokens > plain.tokens, `${special.tokens} > ${plain.tokens}`)
  } finally {
    await mock.close()
  }
})

test("count_tokens counts with the routed model and calls no upstream", async () => {
  const mock = await startMockCopilot()
  runtimeState.modelRouting = { models: ["gpt-5.5", "claude-sonnet-5"] }

  try {
    const app = createTestProxy(mock.baseUrl)
    const sonnet = await countTokens(app, "claude-sonnet-5")
    const gpt = await countTokens(app, "gpt-5.5")

    assert.equal(sonnet.status, 200)
    assert.equal(gpt.status, 200)
    // The selected Claude ID gets the Claude multiplier; the selected GPT ID does not.
    assert.ok(sonnet.tokens > gpt.tokens, `${sonnet.tokens} > ${gpt.tokens}`)
    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

test("count_tokens applies the Claude estimate regardless of the catalog ID casing", async () => {
  runtimeState.modelRouting = { models: ["claude-sonnet-5"] }
  const mock = await startMockCopilot()
  try {
    const config = (id: string) => createTestProxy(mock.baseUrl, { modelCatalog: { baseUrl: mock.baseUrl, models: new Map([[id, {}]]) } })
    const plain = await countTokens(config("claude-sonnet-5"), "claude-sonnet-5")
    const mixed = await countTokens(config("Claude-Sonnet-5"), "claude-sonnet-5")
    assert.deepEqual(mixed, plain)
    assert.ok(plain.tokens > 1)
    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

test("GET /v1/models lists only ordered selections with each model's limits and calls no upstream", async () => {
  const mock = await startMockCopilot()
  const windowed = (window?: number, name?: string) => ({
    name,
    type: "chat",
    ...(window !== undefined && {
      limits: { max_context_window_tokens: window, max_prompt_tokens: window - 1000, max_output_tokens: 1000 },
    }),
  })
  const catalog = {
    baseUrl: mock.baseUrl,
    models: new Map([
      ["gpt-5.5", windowed(1_050_000, "\u001b[31m Frien\u202edly GPT \u001b[0m")],
      ["claude-opus-4.8", windowed(200_000, " \n\t ")],
      ["gpt-6.2-astra", windowed(1_050_000)],
      ["grok-4.7", windowed(500_000)],
    ]),
  }
  runtimeState.modelRouting = { models: ["grok-4.7", "gpt-5.5", "claude-opus-4.8"] }
  runtimeState.upstreamBaseUrl = mock.baseUrl
  runtimeState.modelCatalog = catalog

  try {
    const app = createTestProxy(mock.baseUrl, { modelCatalog: catalog })
    const response = await app.fetch(new Request("http://localhost/v1/models"))
    const body = await response.json() as { data: Array<{ id: string; display_name: string; context_window?: number }> }

    assert.equal(response.status, 200)
    assert.deepEqual(body.data.map((model) => model.id), ["grok-4.7", "gpt-5.5[1m]", "claude-opus-4.8"])
    assert.deepEqual(body.data.map((model) => model.display_name), ["grok-4.7", "Friendly GPT", "claude-opus-4.8"])
    assert.equal(body.data.find((model) => model.id === "claude-opus-4.8")?.context_window, 200_000)
    assert.equal(mock.requests.length, 0)
  } finally {
    delete runtimeState.upstreamBaseUrl
    delete runtimeState.modelCatalog
    await mock.close()
  }
})

// Why: [1m] is a Claude Code context selector, not a Copilot model ID. The
// public list should expose it, while the full Messages-to-Responses path must
// strip it and preserve the configured max effort before touching Copilot.
test("advertises Astra's 1M identity and preserves its cache key and usage", async () => {
  const mock = await startMockCopilot({
    input_tokens: 9789,
    input_tokens_details: { cached_tokens: 9786 },
    output_tokens: 5,
    total_tokens: 9794,
  })
  runtimeState.thinkEffort = "max"
  runtimeState.modelRouting = {
    models: ["gpt-6-astra", "claude-opus-4.8"],
  }

  // [1m] comes from Astra's known window, so the catalog holds it.
  const catalog = {
    baseUrl: mock.baseUrl,
    models: new Map([["gpt-6-astra", {
      limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 922_000, max_output_tokens: 128_000 },
    }]]),
  }
  runtimeState.upstreamBaseUrl = mock.baseUrl
  runtimeState.modelCatalog = catalog

  try {
    const app = createTestProxy(mock.baseUrl, { modelCatalog: catalog })
    const modelsResponse = await app.fetch(new Request("http://localhost/v1/models"))
    const models = await modelsResponse.json() as { data: Array<{ id: string }> }
    assert.deepEqual(models.data.map((model) => model.id), [
      "gpt-6-astra[1m]",
      "claude-opus-4.8",
    ])

    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply OK only." }],
        model: "gpt-6-astra[1m]",
        metadata: { user_id: "astra-cache-session" },
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const body = await response.json() as {
      content: Array<{ text?: string }>
      model?: string
      usage: {
        input_tokens: number
        output_tokens: number
        cache_read_input_tokens: number
      }
    }

    assert.equal(response.status, 200)
    assert.equal(body.content[0]?.text, "OK")
    assert.equal(body.model, "gpt-6-astra[1m]")
    // Claude reports cache reads apart from input: 9789 input tokens less 9786 cached leaves 3.
    assert.deepEqual(body.usage, {
      input_tokens: 3,
      output_tokens: 5,
      cache_read_input_tokens: 9786,
    })

    const upstreamRequests = mock.requests.filter(
      (request) => request.path === "/responses" || request.path === "/chat/completions",
    )
    assert.deepEqual(upstreamRequests.map((request) => request.path), ["/responses"])
    assert.deepEqual(
      upstreamRequests.map((request) => (request.body as { model?: string }).model),
      ["gpt-6-astra"],
    )
    const upstream = upstreamRequests[0]?.body as {
      prompt_cache_key?: string
      reasoning?: { effort?: string }
    }
    assert.equal(upstream.reasoning?.effort, "max")
    assert.match(upstream.prompt_cache_key ?? "", /^cr-[a-f0-9]{32}$/)

    // A later turn of the same session, named without the [1m] selector, keeps the cache key.
    const repeatedResponse = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [
          { role: "user", content: "Reply OK only." },
          { role: "assistant", content: "OK" },
          { role: "user", content: "Reply again." },
        ],
        model: "gpt-6-astra",
        metadata: { user_id: "astra-cache-session" },
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))

    assert.equal(repeatedResponse.status, 200)
    await repeatedResponse.json()
    assert.equal(mock.requests.at(-1)?.path, "/responses")
    const repeatedUpstream = mock.requests.at(-1)?.body as {
      model: string
      prompt_cache_key: string
    }
    assert.equal(repeatedUpstream.model, "gpt-6-astra")
    assert.equal(repeatedUpstream.prompt_cache_key, upstream.prompt_cache_key)
  } finally {
    delete runtimeState.upstreamBaseUrl
    delete runtimeState.modelCatalog
    await mock.close()
  }
})

// Why: Opus is the special Claude Code path. This scenario exercises the full
// local HTTP route, Claude-to-Copilot translation, upstream mock, and response
// translation while asserting the upstream model and effective effort.
test("POST /v1/messages routes opus requests to configured opus model", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply OK only." }],
        model: "claude-opus-4.8",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const body = await response.json() as { content: Array<{ text?: string }> }

    assert.equal(response.status, 200)
    assert.equal(body.content[0]?.text, "OK")

    const upstream = mock.requests.find((request) => request.path === "/chat/completions")
    if (!upstream) {
      throw new Error("Expected /chat/completions upstream request")
    }

    assert.equal((upstream.body as { model?: string }).model, "claude-opus-4.8")
    assert.equal((upstream.body as { reasoning_effort?: string }).reasoning_effort, "xhigh")
  } finally {
    await mock.close()
  }
})

// Why: every non-Opus requested model should still work by routing to GPT.
// This scenario protects the default fallback path and verifies GPT requests
// use Copilot's Responses API shape with reasoning.effort.
test("POST /v1/messages routes non-opus requests to configured gpt model", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply OK only." }],
        model: "gpt-5.5",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const body = await response.json() as { content: Array<{ text?: string }> }

    assert.equal(response.status, 200)
    assert.equal(body.content[0]?.text, "OK")

    const upstream = mock.requests.find((request) => request.path === "/responses")
    if (!upstream) {
      throw new Error("Expected /responses upstream request")
    }

    assert.equal((upstream.body as { model?: string }).model, "gpt-5.5")
    assert.equal(
      ((upstream.body as { reasoning?: { effort?: string } }).reasoning)?.effort,
      "xhigh",
    )
  } finally {
    await mock.close()
  }
})

// Why: one slow upstream request must not serialize the relay. Claude Code can
// issue multiple model requests at once, so the server needs to accept and
// forward later requests even while an earlier upstream response is still open.
test("POST /v1/messages forwards concurrent requests without waiting for earlier responses", async () => {
  const requests: Array<CapturedRequest> = []
  let releaseFirstResponse: () => void = () => {}
  let sawSecondRequest: () => void = () => {}
  const firstResponseCanFinish = new Promise<void>((resolve) => {
    releaseFirstResponse = resolve
  })
  const secondRequestArrived = new Promise<void>((resolve) => {
    sawSecondRequest = resolve
  })
  let sawFirstRequest!: () => void
  const firstRequestArrived = new Promise<void>((resolve) => {
    sawFirstRequest = resolve
  })
  let chatRequestCount = 0
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    const body = await readJsonBody(request)
    requests.push({ body, path })
    response.setHeader("content-type", "application/json")

    if (path !== "/chat/completions") {
      response.statusCode = 404
      response.end(JSON.stringify({ error: "not found" }))
      return
    }

    chatRequestCount += 1
    const requestNumber = chatRequestCount
    const payload = body as { model?: string }
    if (requestNumber === 1) {
      sawFirstRequest()
      await firstResponseCanFinish
    } else if (requestNumber === 2) {
      sawSecondRequest()
    }

    response.end(JSON.stringify({
      id: `chat_${requestNumber}`,
      created: 1,
      model: payload.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `OK ${requestNumber}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === "object")

  const close = () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })

  try {
    const app = createTestProxy(`http://127.0.0.1:${address.port}`)
    const makeRequest = (content: string, includeAssistantPrefill = false) =>
      app.fetch(new Request("http://localhost/v1/messages", {
        body: JSON.stringify({
          max_tokens: 16,
          messages: [
            { role: "user", content },
            ...includeAssistantPrefill ?
              [{ role: "assistant" as const, content: "partial retry answer" }]
            : [],
          ],
          model: "claude-opus-4.8",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }))

    const firstResponse = makeRequest("first request waits upstream")
    await withTimeout(firstRequestArrived, 1000, "First request did not reach upstream")
    const secondResponse = makeRequest("second request should still forward", true)

    await withTimeout(
      secondRequestArrived,
      1000,
      "Second request was not forwarded while the first upstream response was pending",
    )

    const secondBody = await (await secondResponse).json() as {
      content: Array<{ text?: string }>
    }
    assert.equal(secondBody.content[0]?.text, "OK 2")

    releaseFirstResponse()
    const firstBody = await (await firstResponse).json() as {
      content: Array<{ text?: string }>
    }
    assert.equal(firstBody.content[0]?.text, "OK 1")

    assert.equal(requests.filter((entry) => entry.path === "/chat/completions").length, 2)
    // The second request ends on an assistant prefill. Copilot rejects a conversation that ends
    // on a non-user turn, so the relay keeps the prefill and appends a user turn to continue it.
    const secondUpstreamRequest = requests.filter(
      (entry) => entry.path === "/chat/completions",
    )[1]?.body as {
      messages?: Array<{ content?: string; role?: string }>
    }
    assert.equal(secondUpstreamRequest.messages?.at(-2)?.role, "assistant")
    assert.equal(secondUpstreamRequest.messages?.at(-1)?.role, "user")
    assert.match(
      secondUpstreamRequest.messages?.at(-1)?.content ?? "",
      /Continue the assistant response/,
    )
  } finally {
    // Unblock the held response even after a failure: close() waits for open connections.
    releaseFirstResponse()
    await close()
  }
})

// Why: Anthropic server-side WebSearch must be executed by the relay because
// Copilot cannot handle that Claude server-side tool directly. The route should
// run search through Copilot Responses web_search_preview, then send the
// retrieved context through a final model pass and return Claude-shaped server
// tool blocks.
test("POST /v1/messages handles Claude server-side WebSearch", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ role: "user", content: "search the web for copilot docs" }],
        model: "claude-opus-4.8",
        tools: [
          {
            name: "web_search",
            type: "web_search_20250305",
            max_uses: 1,
          },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const body = await response.json() as {
      content: Array<{
        content?: Array<{ title?: string; type?: string; url?: string }>
        input?: { query?: string }
        name?: string
        text?: string
        type: string
      }>
      usage?: { server_tool_use?: { web_search_requests?: number } }
    }
    const decisionRequest = mock.requests[0]?.body as {
      stream?: boolean
      tools?: Array<{ function?: { name?: string } }>
    }
    const searchRequest = mock.requests[1]?.body as {
      model?: string
      tools?: Array<{ type?: string }>
    }
    const finalRequest = mock.requests[2]?.body as {
      messages?: Array<{ content?: string; role?: string }>
      tools?: unknown
    }

    assert.equal(response.status, 200)
    assert.equal(mock.requests.length, 3)

    assert.equal(mock.requests[0]?.path, "/chat/completions")
    assert.equal(decisionRequest.stream, false)
    assert.equal(decisionRequest.tools?.[0]?.function?.name, "web_search")

    assert.equal(mock.requests[1]?.path, "/responses")
    assert.equal(searchRequest.model, "gpt-5.5")
    assert.deepEqual(searchRequest.tools, [{ type: "web_search_preview" }])

    assert.equal(mock.requests[2]?.path, "/chat/completions")
    // The native web_search schema arrives on Claude Code's nested search call,
    // which carries no other tools, so there is nothing left to advertise here.
    assert.equal(finalRequest.tools, undefined)
    assert.equal(finalRequest.messages?.at(-1)?.role, "user")
    // The default search fixture's web_search_call has no status, and the final pass is told so.
    assert.match(
      finalRequest.messages?.at(-1)?.content ?? "",
      /Bridge retrieval context: upstream reported a web_search_call but omitted its completion status/,
    )

    assert.equal(body.content[0]?.type, "server_tool_use")
    assert.equal(body.content[0]?.name, "web_search")
    assert.equal(body.content[0]?.input?.query, "GitHub Copilot docs")
    assert.equal(body.content[1]?.type, "web_search_tool_result")
    assert.deepEqual(body.content[1]?.content, [
      {
        type: "web_search_result",
        title: "GitHub Copilot documentation",
        url: "https://docs.github.com/en/copilot",
        encrypted_content: "",
        page_age: null,
      },
    ])
    assert.equal(body.content[2]?.text, "OK")
    assert.equal(body.usage?.server_tool_use?.web_search_requests, 1)
  } finally {
    await mock.close()
  }
})

test("POST /v1/messages reports only a typed prompt to Copilot as the person's", async () => {
  const billingHeader = "x-anthropic-billing-header: cc_version=2.1.288.976; cc_entrypoint=cli;"
  const tokenReminder = { role: "system", content: "<total_tokens>900 tokens left</total_tokens>" }
  const readTool = { name: "Read", input_schema: { type: "object" } }
  const history = [
    { role: "user", content: "Fix the failing test." },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "a.ts" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "export const a = 1" }] },
    { role: "assistant", content: [{ type: "text", text: "Fixed it." }] },
  ]
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    // Sends one request and returns the requests it made to Copilot, leaving out the model catalog.
    const send = async (system: string, messages: Array<unknown>, tools: Array<unknown> = [readTool]) => {
      const before = mock.requests.length
      const response = await app.fetch(new Request("http://localhost/v1/messages", {
        body: JSON.stringify({ max_tokens: 16, model: "claude-opus-4.8", system, messages: [...messages, tokenReminder], tools }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }))
      assert.equal(response.status, 200)
      // Reading the body to its end settles the request and releases its upstream deadline.
      await response.text()
      return mock.requests.slice(before).filter((request) => request.path !== "/models")
    }

    const typed = await send(`${billingHeader}\nYou are Claude Code.`, [...history, { role: "user", content: "Now add a test." }])
    const continued = await send(`${billingHeader}\nYou are Claude Code.`, [
      ...history,
      { role: "user", content: "Run it." },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_run", name: "Read", input: { file_path: "a.test.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_run", content: "ok" }] },
    ])
    const subagent = await send(
      `${billingHeader} cc_is_subagent=true;\nYou are Claude Code.`,
      [...history, { role: "user", content: "Now add a test." }],
    )
    const searched = await send(
      `${billingHeader}\nYou are Claude Code.`,
      [
        { role: "user", content: "Hello." },
        { role: "assistant", content: [{ type: "text", text: "Hi." }] },
        { role: "user", content: "Search the web for copilot docs." },
      ],
      [{ name: "web_search", type: "web_search_20250305", max_uses: 1 }],
    )

    assert.deepEqual(typed.map((request) => request.initiator), ["user"])
    assert.deepEqual(continued.map((request) => request.initiator), ["agent"])

    // The subagent marker changes only the header, so the request keeps its cached prefix.
    assert.deepEqual(subagent.map((request) => request.initiator), ["agent"])
    assert.equal(JSON.stringify(subagent[0]?.body), JSON.stringify(typed[0]?.body))

    // The decision pass carries the person's prompt; the search and the final pass are the relay's.
    assert.deepEqual(searched.map((request) => [request.path, request.initiator]), [
      ["/chat/completions", "user"],
      ["/responses", "agent"],
      ["/chat/completions", "agent"],
    ])

    // The model probe marks itself in-process, and the status --deep probe is known by its prompt.
    // The model probe's body sent by a client is the person's.
    const probeRequest = (content: string) => new Request("http://localhost/v1/messages", {
      body: JSON.stringify({ max_tokens: 16, model: "claude-opus-4.8", messages: [{ role: "user", content }] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    const beforeProbe = mock.requests.length
    await (await app.fetch(probeRequest("Reply with OK only."), { relayProbe: true })).text()
    await (await app.fetch(probeRequest("Reply with the single word: ok"))).text()
    await (await app.fetch(probeRequest("Reply with OK only."))).text()
    const probed = mock.requests.slice(beforeProbe).filter((request) => request.path !== "/models")
    assert.deepEqual(probed.map((request) => request.initiator), ["agent", "agent", "user"])
  } finally {
    await mock.close()
  }
})

// Why: Claude Code can cancel requests after 60s before response headers. The
// relay should open local SSE immediately, but it must not emit synthetic ping
// events before real upstream content because some clients reject them.
test("POST /v1/messages streaming opens before delayed upstream without ping", async () => {
  const mock = await startDelayedStreamingCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await withTimeout(
      Promise.resolve(app.fetch(new Request("http://localhost/v1/messages", {
        body: JSON.stringify({
          max_tokens: 16,
          messages: [{ role: "user", content: "Reply OK only." }],
          model: "claude-opus-4.8",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }))),
      500,
      "Streaming response did not open before upstream responded",
    )

    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)

    const reader = response.body?.getReader()
    assert.ok(reader)
    const pendingRead = reader.read()
    await assert.rejects(
      withTimeout(
        pendingRead,
        100,
        "No early SSE payload before upstream responded",
      ),
      /No early SSE payload/,
    )

    mock.releaseResponse()
    const firstChunk = await withTimeout(
      pendingRead,
      1_000,
      "Streaming response did not send upstream content after upstream responded",
    )
    assert.equal(firstChunk.done, false)

    const chunks: Array<string> = [new TextDecoder().decode(firstChunk.value)]
    while (true) {
      const chunk = await withTimeout(
        reader.read(),
        1_000,
        "Streaming response did not finish after upstream responded",
      )
      if (chunk.done) {
        break
      }

      chunks.push(new TextDecoder().decode(chunk.value))
    }

    assert.match(chunks.join(""), /event: message_stop/)
    assert.equal(mock.requests[0]?.path, "/chat/completions")
  } finally {
    // Release even after a failure: close() waits for the held response.
    mock.releaseResponse()
    await mock.close()
  }
})

test("POST /v1/messages streams Claude WebSearch response events", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [{ role: "user", content: "search the web for copilot docs" }],
        model: "claude-opus-4.8",
        stream: true,
        tools: [
          {
            name: "WebSearch",
            description: "Search the web",
            input_schema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const text = await response.text()

    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)
    assert.match(text, /"type":"server_tool_use"/)
    assert.match(text, /"type":"web_search_tool_result"/)
    assert.match(text, /"type":"input_json_delta"/)
  } finally {
    await mock.close()
  }
})

// Why: Claude Code may probe new Anthropic-compatible endpoints before the
// relay implements them. Returning a structured 500 while logging the payload
// makes unsupported API usage explicit and gives us the shape needed later.
test("unsupported Claude API routes return structured 500", async () => {
  const app = createTestProxy("http://127.0.0.1:1")
  const response = await app.fetch(new Request("http://localhost/v1/unknown_endpoint", {
    body: JSON.stringify({ model: "claude-opus-4.8", input: "capture this shape" }),
    headers: {
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    method: "POST",
  }))
  const body = await response.json() as { error?: { message?: string } }

  assert.equal(response.status, 500)
  assert.equal(body.error?.message, "Unsupported Claude API route")
})

// Why: Claude Code advertises WebSearch alongside its own tools. Without them on
// the recompose pass the model cannot emit a tool_use block, so a search turn
// that needs one ends as an unactioned plan. The recompose request must keep the
// client's tools, drop only the search tool, and end on a user message so
// Copilot's Claude-family models accept it.
test("POST /v1/messages keeps client tools usable after a WebSearch turn", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        messages: [
          {
            role: "user",
            content: "search the web for copilot docs then write a summary file",
          },
        ],
        model: "claude-opus-4.8",
        tools: [
          { name: "WebSearch", input_schema: { type: "object" } },
          { name: "Write", input_schema: { type: "object" } },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const body = await response.json() as {
      content: Array<{ name?: string; type: string }>
      stop_reason?: string
    }
    const finalRequest = mock.requests[2]?.body as {
      messages?: Array<{ content?: string; role?: string }>
      tool_choice?: unknown
      tools?: Array<{ function?: { name?: string } }>
    }

    assert.equal(response.status, 200)
    assert.equal(mock.requests.length, 3)

    // The recompose pass keeps Write and drops only WebSearch.
    assert.deepEqual(
      finalRequest.tools?.map((tool) => tool.function?.name),
      ["Write"],
    )
    assert.equal(finalRequest.messages?.at(-1)?.role, "user")
    assert.match(
      finalRequest.messages?.at(-1)?.content ?? "",
      /Bridge retrieval context: upstream reported a web_search_call but omitted its completion status/,
    )

    // The model can now act on what it found, in the same turn.
    assert.equal(body.content.at(-1)?.type, "tool_use")
    assert.equal(body.content.at(-1)?.name, "Write")
    assert.equal(body.stop_reason, "tool_use")
    assert.equal(body.content[0]?.type, "server_tool_use")
    assert.equal(body.content[1]?.type, "web_search_tool_result")
  } finally {
    await mock.close()
  }
})

// Why: Claude Code probes /api/hello on startup and around real traffic. The
// relay used to answer 500 from the unsupported-route handler. The call site
// that reaches us discards its result, but a sibling call site in the same CLI
// gates on status !== 200 and exits the process, so answering 200 removes a
// hard-failure mode that is one refactor away. Static by design: it must not
// contact Copilot, for the same reason /healthz does not.
test("HEAD and GET /api/hello return 200 without contacting upstream", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)

    const head = await app.fetch(new Request("http://localhost/api/hello", {
      method: "HEAD",
    }))
    const get = await app.fetch(new Request("http://localhost/api/hello"))

    assert.equal(head.status, 200)
    assert.equal(get.status, 200)
    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

// Why: /healthz is the source `status` prefers for the daemon's version,
// because it is answered by the process itself and so cannot be stale. It has
// to carry the running build's version, and — like every other thing /healthz
// does — must not contact Copilot to do it.
test("GET /healthz reports the running version without contacting upstream", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)

    const response = await app.fetch(new Request("http://localhost/healthz"))
    const body = (await response.json()) as { ok?: boolean; version?: string }

    assert.equal(response.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.version, appVersion)
    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

// Why: advertising WebSearch used to force
// `stream: false` on the decision pass, even when the model never selected it.
// Claude Code advertises WebSearch by default, so most streaming turns paid for
// a full non-streaming completion that was then replayed as synthetic SSE. The
// decision pass must now go upstream as a real stream.
test("POST /v1/messages streams turns that advertise WebSearch but do not use it", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      body: JSON.stringify({
        max_tokens: 16,
        // WebSearch is advertised, as Claude Code does on every turn, but the
        // prompt carries no search intent so the model never selects it.
        messages: [{ role: "user", content: "say OK" }],
        model: "claude-opus-4.8",
        stream: true,
        tools: [
          { name: "WebSearch", input_schema: { type: "object" } },
          { name: "Write", input_schema: { type: "object" } },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }))
    const text = await response.text()
    const upstream = mock.requests[0]?.body as { stream?: boolean }

    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)
    // The decision pass went upstream as a stream, not a buffered completion.
    assert.equal(upstream.stream, true)
    // Exactly one upstream call: no search, no recompose pass.
    assert.equal(mock.requests.length, 1)
    assert.match(text, /"type":"message_start"/)
    assert.match(text, /"type":"message_stop"/)
  } finally {
    await mock.close()
  }
})

// Copilot sends `arguments: ""` for zero-parameter tools such as
// mcp__playwright__browser_close. Both paths must return `input: {}`; text that
// is non-empty but invalid must map to an error naming the tool, not a bare 500.
const startToolArgumentsCopilot = async (argumentsText: string) => {
  const server = createHttpServer(async (request, response) => {
    const body = await readJsonBody(request) as { model?: string; stream?: boolean } | undefined
    response.setHeader("content-type", "application/json")

    if (request.url === "/models") {
      response.end(JSON.stringify({
        object: "list",
        data: [{ id: "gpt-5.5" }, { id: "claude-opus-4.8" }],
      }))
      return
    }

    const toolCall = {
      id: "call_noop",
      type: "function",
      function: { name: "noop", arguments: argumentsText },
    }

    if (body?.stream) {
      response.setHeader("content-type", "text/event-stream")
      const chunk = (delta: object, finish_reason: string | null) => ({
        id: "chat_tool",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
        ...(finish_reason && { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      })

      for (const payload of [
        chunk({ role: "assistant", tool_calls: [{ index: 0, ...toolCall }] }, null),
        chunk({}, "tool_calls"),
      ]) {
        response.write(`data: ${JSON.stringify(payload)}\n\n`)
      }

      response.end("data: [DONE]\n\n")
      return
    }

    response.end(JSON.stringify({
      id: "chat_tool",
      created: 1,
      model: body?.model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: null, tool_calls: [toolCall] },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

const postNoopToolTurn = (app: ReturnType<typeof createTestProxy>, stream: boolean) =>
  app.fetch(new Request("http://localhost/v1/messages", {
    body: JSON.stringify({
      max_tokens: 256,
      model: "claude-opus-4.8",
      stream,
      messages: [{ role: "user", content: "Call the noop tool." }],
      tools: [{
        name: "noop",
        description: "Takes no arguments.",
        input_schema: { type: "object", properties: {} },
      }],
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  }))

test("POST /v1/messages returns empty input for a zero-argument tool call", async () => {
  const mock = await startToolArgumentsCopilot("")
  try {
    const app = createTestProxy(mock.baseUrl)

    const response = await postNoopToolTurn(app, false)

    assert.equal(response.status, 200)
    const body = await response.json() as {
      stop_reason: string
      content: Array<{ type: string; name?: string; input?: unknown }>
    }
    assert.equal(body.stop_reason, "tool_use")
    assert.deepEqual(
      body.content
        .filter((block) => block.type === "tool_use")
        .map(({ name, input }) => ({ name, input })),
      [{ name: "noop", input: {} }],
    )

    const streamed = await (await postNoopToolTurn(app, true)).text()
    assert.match(streamed, /"partial_json":"\{\}"/)
    assert.match(streamed, /event: message_stop/)
    assert.doesNotMatch(streamed, /event: error/)
  } finally {
    await mock.close()
  }
})

test("POST /v1/messages maps invalid tool arguments to an error naming the tool", async () => {
  const mock = await startToolArgumentsCopilot('{"path":')
  try {
    const app = createTestProxy(mock.baseUrl)

    const response = await postNoopToolTurn(app, false)

    assert.equal(response.status, 502)
    const body = await response.json() as { error: { type: string; message: string } }
    assert.deepEqual(body.error, {
      type: "api_error",
      message: 'Upstream returned tool input for "noop" that is not valid JSON.',
    })

    // Streamed, the message arrives JSON-encoded inside SSE data, hence the escaped quotes.
    const streamed = await (await postNoopToolTurn(app, true)).text()
    assert.match(streamed, /Upstream returned tool input for \\"noop\\" that is not valid JSON\./)
  } finally {
    await mock.close()
  }
})

// Why: canonicalization is memoized per catalog, so a warm request on any route repeats none of it;
// the counter sits inside canonicalModelId itself, not in the routing memo.
test("warm requests repeat no model canonicalization on any route", async () => {
  const { modelNormalizations, normalizeCopilotModelId } = await import("../../src/lib/models")
  const mock = await startMockCopilot()
  const catalog = {
    baseUrl: mock.baseUrl,
    models: new Map([
      ["gpt-5.5", { type: "chat", supportedEndpoints: ["/responses"], limits: { max_context_window_tokens: 1_050_000, max_prompt_tokens: 1_000_000, max_output_tokens: 1000 } }],
      ["claude-opus-4.8", { type: "chat", supportedEndpoints: ["/chat/completions"] }],
    ]),
  }
  runtimeState.upstreamBaseUrl = mock.baseUrl
  runtimeState.modelCatalog = catalog

  const post = (app: ReturnType<typeof createTestProxy>, model: string, options: { webSearch?: boolean, stream?: boolean } = {}) =>
    app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        stream: options.stream === true,
        messages: [{ role: "user", content: options.webSearch ? "Search for Copilot documentation." : "hello" }],
        ...(options.webSearch && { tools: [{ name: "WebSearch", input_schema: { type: "object" } }] }),
      }),
    }))

  try {
    const app = createTestProxy(mock.baseUrl, { modelCatalog: catalog, claudeUpstreamApi: "chat-completions" })
    const cases: Array<[string, { webSearch?: boolean, stream?: boolean }]> = [
      ["gpt-5.5", {}],
      ["claude-opus-4.8", {}],
      ["claude-opus-4.8", { stream: true }],
      ["gpt-5.5", { stream: true }],
      ["gpt-5.5", { webSearch: true }],
    ]
    for (const [model, options] of cases) {
      await (await post(app, model, options)).text()
      const before = modelNormalizations()
      for (let index = 0; index < 100; index++) {
        const response = await post(app, model, options)
        assert.equal(response.status, 200)
        await response.text()
      }

      assert.equal(modelNormalizations() - before, 0, `${model} ${JSON.stringify(options)}`)
    }

    // Looking up arbitrary IDs does not evict configured spellings.
    for (let index = 0; index < 300; index++) {
      normalizeCopilotModelId(`churn-model-${index}`)
    }

    const beforeChurn = modelNormalizations()
    const afterChurn = await post(app, "gpt-5.5")
    assert.equal(afterChurn.status, 200)
    await afterChurn.text()
    assert.equal(modelNormalizations() - beforeChurn, 0, "after churn")

    // The known 1M model still reaches Claude Code as its [1m] version.
    const reply = await (await post(app, "gpt-5.5")).json() as { model: string }
    assert.equal(reply.model, "gpt-5.5[1m]")

    await countTokens(app, "gpt-5.5")
    const beforeCount = modelNormalizations()
    for (let index = 0; index < 100; index++) {
      assert.equal((await countTokens(app, "gpt-5.5")).status, 200)
    }

    assert.equal(modelNormalizations() - beforeCount, 0, "count_tokens")
  } finally {
    delete runtimeState.upstreamBaseUrl
    delete runtimeState.modelCatalog
    await mock.close()
  }
})

// Claude Code surfaces a deferred tool partway through a conversation with a system message that
// carries the tool by value or by reference beside its announcement text.
const surfacedDefinition = (name: string, extra: object = {}) => ({
  name,
  description: `${name} fixture.`,
  input_schema: { type: "object", properties: {} },
  ...extra,
})
const surfacedBy = (definition: object) => ({ type: "tool_addition", tool: { type: "tool_definition", definition } })

test("POST /v1/messages accepts mid-conversation tool changes and sends a tool defined by value upstream", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    for (const stream of [false, true]) {
      const response = await app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-beta": "mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15",
        },
        body: JSON.stringify({
          model: "claude-opus-4.8",
          stream,
          max_tokens: 16,
          tools: [surfacedDefinition("Read"), surfacedDefinition("LSP", { defer_loading: true })],
          messages: [
            { role: "user", content: "Continue the work." },
            {
              role: "system",
              content: [
                { type: "text", text: "The following tools just became available: EnterWorktree, LSP" },
                surfacedBy(surfacedDefinition("EnterWorktree")),
                { type: "tool_addition", tool: { type: "tool_reference", name: "LSP" } },
              ],
            },
            { role: "assistant", content: "OK" },
            { role: "user", content: "Next." },
            { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "LSP" } }] },
          ],
        }),
      }))

      assert.equal(response.status, 200, await response.clone().text())
      await response.text()
    }

    const sent = mock.requests.filter((request) => request.path === "/chat/completions")
    assert.equal(sent.length, 2)
    for (const request of sent) {
      const body = request.body as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }
      assert.deepEqual(body.tools?.map((tool) => tool.function.name), ["Read", "LSP", "EnterWorktree"])
      assert.deepEqual(body.messages.map((message) => message.role), ["user", "user", "assistant", "user"])
      assert.match(String(body.messages[1]?.content), /<system-reminder>\nThe following tools just became available: EnterWorktree, LSP\n<\/system-reminder>/)
    }
  } finally {
    await mock.close()
  }
})

test("a WebSearch defined by value is run by the relay and keeps its max_uses", async () => {
  // The model asks for two searches in one turn; max_uses 1 allows one retrieval.
  const paths: Array<string> = []
  const searchInputs: Array<string> = []
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    const body = await readJsonBody(request) as Record<string, unknown>
    paths.push(path)
    response.setHeader("content-type", "application/json")

    if (path === "/responses") {
      searchInputs.push(JSON.stringify(body.input))
      response.end(JSON.stringify({
        id: "resp_search",
        created_at: 1,
        model: "gpt-5.5",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "Copilot docs - https://docs.github.com/copilot" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }))
      return
    }

    const call = (id: string, query: string) => ({ id, type: "function", function: { name: "WebSearch", arguments: JSON.stringify({ query }) } })
    const firstPass = paths.filter((seen) => seen === "/chat/completions").length === 1
    response.end(JSON.stringify({
      id: "chat_search",
      created: 1,
      model: "claude-opus-4.8",
      choices: [{
        index: 0,
        message: firstPass
          ? { role: "assistant", content: null, tool_calls: [call("call_a", "copilot docs"), call("call_b", "copilot pricing")] }
          : { role: "assistant", content: "Done." },
        finish_reason: firstPass ? "tool_calls" : "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")

  try {
    const app = createTestProxy(`http://127.0.0.1:${address.port}`)
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-4.8",
        max_tokens: 16,
        messages: [
          { role: "user", content: "Hi." },
          { role: "system", content: [{ type: "text", text: "WebSearch is now available." }, surfacedBy({ name: "WebSearch", description: "Search the web.", input_schema: { type: "object", properties: { query: { type: "string" } } }, max_uses: 1 })] },
          { role: "system", content: [surfacedBy(surfacedDefinition("EnterWorktree"))] },
          { role: "user", content: "search the web for copilot docs and pricing" },
        ],
      }),
    }))
    const body = await response.json() as { content: Array<{ type: string; content?: unknown }> }

    assert.equal(response.status, 200)
    // The relay bridged both calls: no client tool_use reaches the client.
    assert.equal(body.content.some((block) => block.type === "tool_use"), false)
    const results = body.content.filter((block) => block.type === "web_search_tool_result")
    assert.equal(results.length, 2)
    assert.equal((results[1]?.content as { error_code?: string }).error_code, "max_uses_exceeded")
    // One retrieval ran; its input carries the announcement text and no tool-only system turn.
    assert.equal(searchInputs.length, 1)
    assert.match(searchInputs[0] ?? "", /WebSearch is now available/)
    assert.doesNotMatch(searchInputs[0] ?? "", /system: \\n/)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
})

test("other blocks in a system message still return 400 beside valid tool changes, before any upstream call", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const cases: Array<[unknown, RegExp]> = [
      [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }, /System message content must contain only text/],
      [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: 7, input_schema: {} } } }, /tool_addition/],
      [{ type: "tool_removal", tool: { type: "tool_definition", definition: surfacedDefinition("X") } }, /tool_removal/],
      [{ type: "tool_addition" }, /tool_addition/],
      [{ type: "tool_addition", tool: null }, /tool_addition/],
    ]

    for (const [block, message] of cases) {
      for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
        const response = await app.fetch(new Request(`http://localhost${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-4.8",
            max_tokens: 16,
            messages: [
              { role: "user", content: "Hi." },
              { role: "system", content: [surfacedBy(surfacedDefinition("EnterWorktree")), block] },
            ],
          }),
        }))
        const body = await response.json() as { error: { type: string; message: string } }

        assert.equal(response.status, 400, `${route} ${JSON.stringify(block)}`)
        assert.equal(body.error.type, "invalid_request_error")
        assert.match(body.error.message, message)
      }
    }

    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

test("count_tokens counts a tool defined by value the same as one declared in tools[]", async () => {
  const mock = await startMockCopilot()
  try {
    const app = createTestProxy(mock.baseUrl)
    const count = async (payload: object, beta?: string): Promise<number> => {
      const response = await app.fetch(new Request("http://localhost/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json", ...(beta && { "claude-beta": beta }) },
        body: JSON.stringify({ model: "claude-opus-4.8", max_tokens: 16, ...payload }),
      }))
      assert.equal(response.status, 200)
      return (await response.json() as { input_tokens: number }).input_tokens
    }

    for (const name of ["EnterWorktree", "mcp__fixture__lookup"]) {
      const tool = surfacedDefinition(name)
      const user = { role: "user", content: "Count the tokens in this sentence, please." }
      const inline = await count({ messages: [user, { role: "system", content: [surfacedBy(tool)] }] }, "claude-code-20250219")
      const declared = await count({ tools: [tool], messages: [user, { role: "system", content: [] }] }, "claude-code-20250219")
      const none = await count({ messages: [user] }, "claude-code-20250219")

      assert.equal(inline, declared, name)
      assert.ok(inline > none, `${name}: ${inline} > ${none}`)
    }

    assert.equal(mock.requests.length, 0)
  } finally {
    await mock.close()
  }
})

for (const [model, route] of [["claude-opus-4.8", "/chat/completions"], ["gpt-5.5", "/responses"]] as const) {
  test(`a long tool name defined by value keeps its own wire name and maps back on ${route}`, async () => {
    // The inline name is longer than any model allows. A top-level tool already uses the name it
    // would shorten to, so the mapper must give the inline tool a different wire name.
    const inline = `mcp__${"fixture_server_".repeat(10)}lookup`
    const schema = { type: "object", properties: {} }
    const messages = [
      { role: "user", content: "Hi." },
      { role: "system", content: [surfacedBy({ name: inline, input_schema: schema })] },
      { role: "user", content: "Use the lookup." },
    ]
    const wireNames = async (tools: Array<object>): Promise<Array<string>> => {
      let names: Array<string> = []
      const probe = await startMockCopilot(undefined, (request) => {
        if (request.path !== route) {
          return
        }

        const body = request.body as { tools: Array<{ name?: string; function?: { name: string } }> }
        names = body.tools.map((tool) => tool.function?.name ?? tool.name ?? "")
      })
      try {
        await (await createTestProxy(probe.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 32, tools, messages }),
        }))).text()
      } finally {
        await probe.close()
      }

      return names
    }

    // The wire name the inline tool takes when nothing else is declared.
    const [alone] = await wireNames([])
    assert.ok(alone && alone.length < inline.length)
    // Reserve that wire name for a top-level tool; the inline tool must move to another one.
    const names = await wireNames([{ name: alone, input_schema: schema }])
    assert.equal(names.length, 2)
    assert.equal(names[0], alone)
    assert.notEqual(names[1], alone)

    // The model calls the inline tool by its wire name; the client sees the original name.
    const calling = await startMockCopilot(undefined, undefined, {
      functionCall: { name: names[1]!, arguments: "{}" },
    })
    try {
      const response = await createTestProxy(calling.baseUrl).fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 32, tools: [{ name: alone, input_schema: schema }], messages }),
      }))
      const body = await response.json() as { content: Array<{ type: string; name?: string }> }

      assert.equal(response.status, 200)
      assert.equal(body.content.find((block) => block.type === "tool_use")?.name, inline)
    } finally {
      await calling.close()
    }
  })
}

// A client tool may share a search name with Claude Code's WebSearch. The relay runs only the
// declared search tool, so a call to the client tool reaches the client and starts no retrieval.
const clientNamedSearch = { name: "web_search", description: "A client lookup.", input_schema: { type: "object", properties: { query: { type: "string" } } } }
const claudeWebSearch = { name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } }

const startClientSearchCopilot = async () => {
  const retrievals: Array<unknown> = []
  const decisions: Array<{ path: string; stream?: boolean }> = []
  const server = createHttpServer(async (request, response) => {
    const path = request.url ?? "/"
    const body = await readJsonBody(request) as Record<string, any>
    const call = { name: "web_search", arguments: JSON.stringify({ query: "copilot docs" }) }

    if (path === "/responses" && (body.tools ?? []).some((tool: { type?: string }) => tool.type === "web_search_preview")) {
      retrievals.push(body)
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ id: "resp_search", created_at: 1, model: "gpt-5.5", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Docs https://example.com/docs" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
      return
    }

    decisions.push({ path, stream: body.stream })
    if (path === "/responses") {
      const item = { type: "function_call", call_id: "call_client", ...call }
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ id: "resp_decision", created_at: 1, model: body.model, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
      return
    }

    const toolCall = { index: 0, id: "call_client", type: "function", function: call }
    if (body.stream) {
      response.setHeader("content-type", "text/event-stream")
      for (const chunk of [
        { id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "Looking it up." }, finish_reason: null }] },
        { id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`)
      }

      response.end("data: [DONE]\n\n")
      return
    }

    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ id: "c", created: 1, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_client", type: "function", function: call }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    retrievals,
    decisions,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

for (const [model, stream] of [["claude-opus-4.8", false], ["claude-opus-4.8", true], ["gpt-5.5", false]] as const) {
  test(`a call to a client tool named web_search reaches the client, model=${model}, stream=${stream}`, async () => {
    const mock = await startClientSearchCopilot()
    try {
      for (const placement of ["top-level", "inline"] as const) {
        const response = await createTestProxy(mock.baseUrl).fetch(new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model,
            stream,
            max_tokens: 64,
            tools: placement === "top-level" ? [claudeWebSearch, clientNamedSearch] : [claudeWebSearch],
            messages: placement === "top-level"
              ? [{ role: "user", content: "search the web for copilot docs" }]
              : [{ role: "user", content: "Hi." }, { role: "system", content: [surfacedBy(clientNamedSearch)] }, { role: "user", content: "search the web for copilot docs" }],
          }),
        }))
        const text = await response.text()

        assert.equal(response.status, 200, text)
        // The client receives its own tool call, not a relay-run search.
        assert.match(text, /"type":"tool_use"[^}]*"name":"web_search"|"name":"web_search"[^}]*"type":"tool_use"/)
        assert.doesNotMatch(text, /server_tool_use|web_search_tool_result/)
      }

      assert.equal(mock.retrievals.length, 0)
      // A streamed decision is forwarded as a stream, not buffered for a search decision.
      assert.ok(mock.decisions.every((decision) => decision.stream === (model === "claude-opus-4.8" ? stream : decision.stream)))
    } finally {
      await mock.close()
    }
  })
}

for (const { stream, args } of [{ stream: false, args: "{}" }, { stream: false, args: undefined }, { stream: true, args: "{}" }]) {
  test(`a translated search call without a query goes back to the client (stream=${stream}, arguments=${args})`, async () => {
    const paths: Array<string> = []
    const server = createHttpServer(async (request, response) => {
      const body = await readJsonBody(request) as Record<string, any>
      paths.push(request.url ?? "/")
      const calls = [
        { index: 0, id: "call_search", type: "function", function: { name: "WebSearch", ...(args !== undefined && { arguments: args }) } },
        { index: 1, id: "call_client", type: "function", function: { name: "Read", arguments: "{\"file_path\":\"/fixture\"}" } },
      ]
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      const reply = { id: "c", created: 1, model: body.model, usage }
      if (body.stream) {
        response.setHeader("content-type", "text/event-stream")
        response.end([
          { ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls }, finish_reason: null }] },
          { ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n")
        return
      }

      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ ...reply, choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: calls }, finish_reason: "tool_calls" }] }))
    })
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address === "object")

    try {
      const response = await createTestProxy(`http://127.0.0.1:${address.port}`).fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-4.8",
          stream,
          max_tokens: 64,
          tools: [{ name: "WebSearch", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }],
          messages: [{ role: "user", content: "search the web for docs" }],
        }),
      }))
      const text = await response.text()

      assert.equal(response.status, 200)
      assert.match(text, /"id":"call_search"/)
      assert.match(text, /"id":"call_client"/)
      assert.match(text, /"stop_reason":"tool_use"/)
      assert.doesNotMatch(text, /server_tool_use"|web_search_tool_result/)
      // No search request: the only upstream call is the model's own.
      assert.deepEqual(paths, ["/chat/completions"])
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
    }
  })
}

test("a streamed call to a client tool named web_search is forwarded before the stream ends", async () => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const server = createHttpServer(async (request, response) => {
    const body = await readJsonBody(request) as Record<string, any>
    response.setHeader("content-type", "text/event-stream")
    const call = { index: 0, id: "call_client", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "docs" }) } }
    // The tool call comes first, so only a search decision would hold it back.
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] })}\n\n`)
    await held
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
    response.end("data: [DONE]\n\n")
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")

  try {
    const response = await createTestProxy(`http://127.0.0.1:${address.port}`).fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-4.8",
        stream: true,
        max_tokens: 64,
        tools: [claudeWebSearch, clientNamedSearch],
        messages: [{ role: "user", content: "search the web for docs" }],
      }),
    }))
    const reader = response.body!.getReader()
    // The relay forwards the client's call while the upstream still holds its terminal.
    const first = await withTimeout(reader.read(), 2000, "the client tool call was held back as a search decision")
    assert.match(new TextDecoder().decode(first.value), /message_start/)

    release()
    let rest = ""
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      rest += new TextDecoder().decode(chunk.value)
    }

    assert.doesNotMatch(rest, /server_tool_use/)
  } finally {
    release()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
})

for (const stream of [false, true]) {
  test(`a lost connection tells the client that Copilot could not be reached (stream=${stream})`, async (t) => {
    t.mock.method(timers, "setTimeout", async () => {})
    const server = createHttpServer((request) => request.socket.destroy())
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve)
    })
    t.after(() => new Promise((resolve) => server.close(resolve)))
    const address = server.address()
    assert.ok(address && typeof address === "object")

    const response = await createTestProxy(`http://127.0.0.1:${address.port}`).fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-4.8", stream, max_tokens: 64, messages: [{ role: "user", content: "Hi." }] }),
    }))
    const text = await response.text()

    assert.equal(response.status, stream ? 200 : 502)
    assert.match(text, /Could not reach Copilot: network failure after 2 attempts\./)
    assert.equal(text.includes(`127.0.0.1:${address.port}`), false)
    assert.equal(text.includes("test-token"), false)
  })
}

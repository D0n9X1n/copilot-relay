import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import type { ClaudeMessagesPayload } from "../../src/claude/types"
import type { CopilotModel } from "../../src/copilot/models"
import type { ProxyConfig } from "../../src/lib/config"
import type { RecordedRequest, RequestTrace } from "../../src/lib/request-trace"

// src/ resolves its paths from the home directory at import time, so redirect it before importing.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-catalog-routing-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { readLogs } = await import("../fixtures/logs")
const { createServer } = await import("../../src/server")
const { createChatCompletions } = await import("../../src/copilot/chat")
const { validateUpstream } = await import("../../src/lib/preflight")
const { runtimeState } = await import("../../src/lib/state")
const { withRecordedTransport, withTraceObserver } = await import("../../src/lib/request-trace")
const { flushLogs, log } = await import("../../src/lib/log")

const { flushCaptures } = await import("../../src/lib/request-trace")

test.after(async () => {
  await flushCaptures()
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test.afterEach(() => {
  delete runtimeState.modelRouting
  delete runtimeState.thinkEffort
  delete runtimeState.modelCatalog
  delete runtimeState.upstreamBaseUrl
})

// Chat models that routing by name once skipped as "Unsupported route"; each must now follow the
// endpoints its catalog entry advertises. The endpoint combinations are synthetic capabilities,
// not a live catalog snapshot.
const skippedModels = [
  "gpt-5.3-codex",
  "gpt-5.4-mini",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "grok-4.5",
  "grok-4.6",
  "grok-4.7",
  "mai-code-1.1-flash",
  "future-chat-model",
]

const baseUrl = "https://catalog-routing.invalid"

const configFor = (id: string, capabilities: CopilotModel): ProxyConfig => ({
  host: "localhost",
  port: 0,
  copilotBaseUrl: baseUrl,
  copilotToken: "fixture-only",
  vsCodeVersion: "test",
  upstreamTimeoutMs: 2000,
  modelCatalog: { baseUrl, models: new Map([[id, capabilities]]) },
})

const post = (config: ProxyConfig, payload: Partial<ClaudeMessagesPayload> = {}) =>
  createServer(config).fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: runtimeState.modelRouting!.models[0],
      max_tokens: 16,
      messages: [{ role: "user", content: "Reply OK." }],
      ...payload,
    }),
  }))

const sse = (values: unknown[], done = false) => new Response(
  values.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""),
  { headers: { "content-type": "text/event-stream" } },
)

const reply = (request: RecordedRequest): Response => {
  const body = JSON.parse(request.body!)

  if (request.path === "/responses") {
    const response = {
      id: "resp_catalog",
      model: body.model,
      created_at: 1,
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }

    if (body.stream) {
      return sse([
        { type: "response.created", response: { ...response, output: [] } },
        { type: "response.output_text.delta", output_index: 0, delta: "OK" },
        { type: "response.completed", response },
      ])
    }

    return Response.json(response)
  }

  if (request.path === "/v1/messages") {
    return Response.json({
      id: "msg_catalog",
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text: "OK" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  }

  if (body.stream) {
    return sse([{
      id: "chat_catalog",
      model: body.model,
      created: 1,
      choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
    }], true)
  }

  return Response.json({
    id: "chat_catalog",
    model: body.model,
    created: 1,
    choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}

const assertReply = async (response: Response, id: string, stream: boolean) => {
  assert.equal(response.status, 200, await response.clone().text())

  if (stream) {
    const text = await response.text()

    assert.match(text, /event: message_stop/)
    assert.match(text, /"stop_reason":"end_turn"/)
    assert.doesNotMatch(text, /event: error/)
    assert.match(text, new RegExp(`"model":"${id.replaceAll(".", "\\.")}"`))
  } else {
    const body = await response.json() as { model: string; stop_reason: string }

    assert.equal(body.model, id)
    assert.equal(body.stop_reason, "end_turn")
  }
}

const readFileCall = (id: string, file_path: string) => ({ type: "tool_use" as const, id, name: "Read", input: { file_path } })

async function sendToolHistory(model: string, payload: Partial<ClaudeMessagesPayload>, retry = false) {
  runtimeState.modelRouting = { models: [model] }
  const endpoints = retry ? ["/chat/completions", "/responses"] : ["/chat/completions"]
  const config = configFor(model, { supportedEndpoints: endpoints })
  const seen: RecordedRequest[] = []
  await withRecordedTransport({
    fetch: async (request) => {
      seen.push(request)
      if (retry && request.path === "/chat/completions") {
        return Response.json({ error: { code: "unsupported_api_for_model" } }, { status: 400 })
      }

      return reply(request)
    },
    refresh: async () => assert.fail("Unexpected refresh"),
  }, async () => assertReply(await post(config, payload), model, payload.stream ?? false))

  assert.deepEqual(seen.map((request) => request.path), endpoints)
  return seen.map((request) => JSON.parse(request.body!))
}

test("Neon chat keeps parallel reads in call order without swapping file contents", async () => {
  const [{ messages }] = await sendToolHistory("gemini-4-neon", {
    stream: true,
    tools: [{ name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
    messages: [
      { role: "user", content: "Match filenames to functions." },
      { role: "assistant", content: [readFileCall("z", "workers.py"), readFileCall("a", "dashboard.py")] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "a", content: "def report():" },
        { type: "tool_result", tool_use_id: "z", content: "def publish(worker, offset):" },
        { type: "text", text: "Quote the definitions." },
      ] },
    ],
  })

  assert.deepEqual(messages[1].tool_calls, [
    { id: "z", type: "function", function: { name: "Read", arguments: '{"file_path":"workers.py"}' } },
    { id: "a", type: "function", function: { name: "Read", arguments: '{"file_path":"dashboard.py"}' } },
  ])
  assert.deepEqual(messages.slice(2), [
    { role: "tool", tool_call_id: "z", content: "def publish(worker, offset):" },
    { role: "tool", tool_call_id: "a", content: "def report():" },
    { role: "user", content: "Quote the definitions." },
  ])
})

test("Neon chat orders each complete batch before moving images and leaves the Responses retry untouched", async () => {
  const read = (id: string) => readFileCall(id, `${id}.png`)
  const image = (id: string, data: string) => ({
    type: "tool_result" as const,
    tool_use_id: id,
    content: [{ type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } }],
  })
  const marked = { ...image("b", "BBBB"), cache_control: { type: "ephemeral" } }
  const [{ messages }, { input }] = await sendToolHistory("gemini-4-neon", {
    messages: [
      { role: "user", content: "Compare the images." },
      { role: "assistant", content: [read("a"), read("b"), read("c")] },
      { role: "user", content: [marked, image("c", "CCCC"), image("a", "AAAA")] },
      { role: "assistant", content: [read("d"), read("e")] },
      { role: "user", content: [image("e", "EEEE"), image("d", "DDDD")] },
    ],
  }, true)

  assert.deepEqual(messages.map((message: { role: string; tool_call_id?: string }) => message.tool_call_id ?? message.role),
    ["user", "assistant", "a", "b", "c", "user", "assistant", "d", "e", "user"])
  assert.deepEqual(messages[3].copilot_cache_control, { type: "ephemeral" })
  assert.deepEqual(messages[5].content, [
    { type: "text", text: "Image output of tool call a:" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    { type: "text", text: "Image output of tool call b:" },
    { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } },
    { type: "text", text: "Image output of tool call c:" },
    { type: "image_url", image_url: { url: "data:image/png;base64,CCCC" } },
  ])
  const outputs = input.filter((item: { type: string }) => item.type === "function_call_output")
  assert.deepEqual(outputs.map((item: { call_id: string }) => item.call_id), ["b", "c", "a", "e", "d"])
})

test("Neon chat leaves ambiguous or interrupted batches alone and other models keep client order", async () => {
  const read = (id: string) => readFileCall(id, `${id}.txt`)
  const result = (id: string) => ({ type: "tool_result" as const, tool_use_id: id, content: `file ${id}` })
  for (const [model, calls, results] of [
    ["gemini-4-neon", ["a", "b"], ["a", "b"]],
    ["gemini-4-neon", ["a", "b", "c"], ["b", "a"]],
    ["gemini-4-neon", ["a", "b"], ["b", "a", "c"]],
    ["gemini-4-neon", ["a", "b"], ["b", "x"]],
    ["gemini-4-neon", ["a", "b"], ["b", "b"]],
    ["gemini-4-neon", ["a", "a"], ["b", "a"]],
    ["gemini-4-neon", ["a", ""], ["", "a"]],
    ["gemini-4-neon", ["a", "b"], ["b", "pause", "a"]],
    ["gemini-4-carbon", ["a", "b"], ["b", "a"]],
    ["grok-4.7", ["a", "b"], ["b", "a"]],
  ] as const) {
    const [{ messages }] = await sendToolHistory(model, {
      messages: [
        { role: "user", content: "Read the files." },
        { role: "assistant", content: calls.map(read) },
        ...results.map((id) => ({ role: "user" as const, content: id === "pause" ? "pause" : [result(id)] })),
        { role: "user", content: "Continue." },
      ],
    })

    assert.deepEqual(messages.slice(2, -1), results.map((id) => id === "pause"
      ? { role: "user", content: "pause" }
      : { role: "tool", tool_call_id: id, content: `file ${id}` }), `${model}: ${calls} / ${results}`)
  }
})

const geminiChatModels = ["gemini-4-neon", "gemini-4-carbon"]

for (const model of geminiChatModels) {
  test(`${model} chat advertises scalar item choices without turning whole-array choices into item choices`, async () => {
    runtimeState.modelRouting = { models: [model] }
    const config = configFor(model, { supportedEndpoints: ["/chat/completions"] })
    const color = { type: ["array", "null"], items: { type: "integer" }, enum: [10, 20, 30] }
    const pairs = { type: "array", items: { type: "integer" }, enum: [[10, 20], [20, 30]] }
    const input_schema = { type: "object", properties: { color, pairs } }
    const seen: RecordedRequest[] = []
    await withRecordedTransport({
      fetch: async (request) => {
        seen.push(request)
        return reply(request)
      },
      refresh: async () => assert.fail("Unexpected refresh"),
    }, async () => assertReply(await post(config, { tools: [{ name: "choose", input_schema }] }), model, false))

    assert.deepEqual(seen.map((request) => request.path), ["/chat/completions"])
    assert.deepEqual(JSON.parse(seen[0]!.body!).tools[0].function.parameters.properties, {
      color: { type: "array", items: { type: "integer", enum: [10, 20, 30] }, description: '{type: ["array","null"]}' },
      pairs: { type: "array", items: { type: "integer" }, description: "{enum: [[10,20],[20,30]]}" },
    })
  })

  test(`${model} chat keeps nullable object alternatives and their required fields inside anyOf`, async () => {
    runtimeState.modelRouting = { models: [model] }
    const config = configFor(model, { supportedEndpoints: ["/chat/completions"] })
    const left = { properties: { kind: { const: "left" }, text: { type: "string" } }, required: ["text"] }
    const right = { properties: { kind: { const: "right" } } }
    const items = { type: ["object", "null"], required: ["kind"], anyOf: [left, right] }
    const input_schema = { type: "object", properties: { routes: { type: "array", items } } }
    const seen: RecordedRequest[] = []
    await withRecordedTransport({
      fetch: async (request) => {
        seen.push(request)
        return reply(request)
      },
      refresh: async () => assert.fail("Unexpected refresh"),
    }, async () => assertReply(await post(config, { tools: [{ name: "route", input_schema }] }), model, false))

    const actual = JSON.parse(seen[0]!.body!).tools[0].function.parameters.properties.routes.items
    assert.deepEqual(actual, { anyOf: [
      { ...left, type: "object", required: ["text", "kind"] },
      { ...right, type: "object", required: ["kind"] },
      { type: "null" },
    ] })
  })

  test(`${model} chat keeps non-arrays valid alongside a reference to a nullable array`, async () => {
    runtimeState.modelRouting = { models: [model] }
    const config = configFor(model, { supportedEndpoints: ["/chat/completions"] })
    const first = { type: ["array", "null"], items: { type: "string" } }
    const second = { $ref: "#/properties/first", description: "Synthetic test.", items: {} }
    const third = { items: { type: "string" } }
    const fourth = { $ref: "#/properties/second", items: true }
    const input_schema = { type: "object", properties: { first, second, third, fourth } }
    const seen: RecordedRequest[] = []
    await withRecordedTransport({
      fetch: async (request) => {
        seen.push(request)
        return reply(request)
      },
      refresh: async () => assert.fail("Unexpected refresh"),
    }, async () => assertReply(await post(config, { tools: [{ name: "sample_check", input_schema }] }), model, false))

    assert.deepEqual(seen.map((request) => request.path), ["/chat/completions"])
    assert.deepEqual(JSON.parse(seen[0]!.body!).tools[0].function.parameters.properties, {
      first,
      second: { ...second, type: ["array", "null"] },
      third: { anyOf: [
        { type: "array", items: { type: "string" } },
        { type: ["object", "string", "number", "boolean", "null"] },
      ] },
      fourth: { ...fourth, items: {}, type: ["array", "null"] },
    })
  })
}

test("chat schema compatibility stays on the selected upstream and does not leak into a Responses retry", async () => {
  const value = { type: "array", items: { type: "integer" }, enum: [1, 2] }
  const list = { items: { type: "string" } }
  const input_schema = { type: "object", properties: { value, list } }
  const first = { type: ["array", "null"], items: { type: "string" } }
  const second = { $ref: "#/properties/first", description: "Synthetic test.", items: {} }
  const referenced = { type: "object", properties: { first, second } }
  for (const model of ["claude-opus-5.5", "gemini-4-future", ...geminiChatModels]) {
    const adapt = geminiChatModels.includes(model)
    runtimeState.modelRouting = { models: [model] }
    const config = configFor(model, { supportedEndpoints: ["/chat/completions", "/responses"] })
    const paths: string[] = []
    await withRecordedTransport({
      fetch: async (request) => {
        paths.push(request.path)
        const tools = JSON.parse(request.body!).tools
        if (adapt && request.path === "/chat/completions") {
          assert.deepEqual(tools[0].function.parameters.properties, {
            value: { type: "array", items: { type: "integer", enum: [1, 2] } },
            list: { anyOf: [
              { type: "array", items: { type: "string" } },
              { type: ["object", "string", "number", "boolean", "null"] },
            ] },
          })
          assert.deepEqual(tools[1].function.parameters.properties, { first, second: { ...second, type: ["array", "null"] } })
          return Response.json({ error: { code: "unsupported_api_for_model" } }, { status: 400 })
        }

        const declared = tools.map((tool: { parameters?: unknown; function?: { parameters: unknown } }) =>
          request.path === "/responses" ? tool.parameters : tool.function!.parameters)
        assert.deepEqual(declared, [input_schema, referenced])
        return reply(request)
      },
      refresh: async () => assert.fail("Unexpected refresh"),
    }, async () => assertReply(await post(config, {
      tools: [{ name: "choose", input_schema }, { name: "sample_check", input_schema: referenced }],
    }), model, false))

    assert.deepEqual(paths, adapt ? ["/chat/completions", "/responses"] : ["/chat/completions"])
  }
})

test("Gemini chat keeps oneOf, bounded contains, and referenced tools intact while preserving tool arguments and results across two turns", async () => {
  const model = "gemini-4-neon"
  runtimeState.modelRouting = { models: [model] }
  const config = configFor(model, { supportedEndpoints: ["/chat/completions"] })
  const values = { type: ["array", "null"], items: { type: "integer" }, enum: [10, 20] }
  const oneOfField = {
    oneOf: [
      { type: "array", items: { type: "integer" }, enum: [[1]] },
      { type: "array", maxItems: 0 },
    ],
  }
  const boundedContains = {
    type: "array",
    contains: { type: "array", items: { type: "integer" }, enum: [[1]] },
    minContains: 0,
    maxContains: 1,
  }
  const refToolSchema = {
    type: "object",
    properties: {
      a: { type: "array", items: { type: "integer" }, enum: [1, 2] },
      n: { $ref: "#/properties/a/items" },
    },
  }
  const labels = { items: { type: "string" } }
  const tools = [
    { name: "choose", input_schema: { type: "object", properties: { values, oneOfField, boundedContains, labels } } },
    { name: "linked", input_schema: refToolSchema },
  ]

  // Both the declaration and the round trip must allow labels to be null.
  for (const [args, labelArgs] of [[[10, 20], ["red"]], [["10", "20"], null]] as const) {
    const marker = `tool-result-marker-${typeof args[0]}`
    const seen: Array<Record<string, any>> = []
    let turn = 0

    await withRecordedTransport({
      fetch: async (request) => {
        const body = JSON.parse(request.body!)
        seen.push(body)
        turn++
        if (turn === 1) {
          return Response.json({
            id: "chat_tool_turn1",
            model: body.model,
            created: 1,
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_choose_1",
                  type: "function",
                  function: { name: "choose", arguments: JSON.stringify({ values: args, labels: labelArgs }) },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })
        }

        return Response.json({
          id: "chat_tool_turn2",
          model: body.model,
          created: 2,
          choices: [{ index: 0, message: { role: "assistant", content: marker }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        })
      },
      refresh: async () => assert.fail("Unexpected refresh"),
    }, async () => {
      const turn1 = await post(config, { tools })
      assert.equal(turn1.status, 200, await turn1.clone().text())
      const firstBody = await turn1.json() as {
        stop_reason: string
        content: Array<{ type: string; id?: string; name?: string; input?: { values: unknown[]; labels: unknown } }>
      }
      assert.equal(firstBody.stop_reason, "tool_use")
      const toolUse = firstBody.content.find((block) => block.type === "tool_use")
      assert.ok(toolUse)
      assert.deepEqual(toolUse.input, { values: [...args], labels: labelArgs })

      const turn2 = await post(config, {
        tools,
        messages: [
          { role: "user", content: "Call choose." },
          { role: "assistant", content: firstBody.content as any },
          { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id!, content: marker }] },
        ],
      })
      assert.equal(turn2.status, 200, await turn2.clone().text())
      const secondBody = await turn2.json() as { stop_reason: string; content: Array<{ type: string; text?: string }> }
      assert.equal(secondBody.stop_reason, "end_turn")
      assert.equal(secondBody.content[0]?.text, marker)
    })

    assert.equal(seen.length, 2)
    assert.deepEqual(seen[0]!.tools[0].function.parameters.properties, {
      values: { type: "array", items: { type: "integer", enum: [10, 20] }, description: '{type: ["array","null"]}' },
      oneOfField,
      boundedContains,
      labels: { anyOf: [
        { type: "array", items: { type: "string" } },
        { type: ["object", "string", "number", "boolean", "null"] },
      ] },
    })
    assert.deepEqual(seen[0]!.tools[1].function.parameters, refToolSchema)
    assert.deepEqual(seen[1]!.tools, seen[0]!.tools)
    const assistantMessage = seen[1]!.messages.find((message: { role: string }) => message.role === "assistant")
    assert.deepEqual(JSON.parse(assistantMessage.tool_calls[0].function.arguments), { values: [...args], labels: labelArgs })
    const toolMessage = seen[1]!.messages.find((message: { role: string }) => message.role === "tool")
    assert.deepEqual(toolMessage, { role: "tool", tool_call_id: "call_choose_1", content: marker })
  }
})

for (const id of skippedModels) {
  for (const endpoint of ["/chat/completions", "/responses"] as const) {
    for (const stream of [false, true]) {
      test(`${id} uses its advertised ${endpoint} for ${stream ? "SSE" : "JSON"}`, async () => {
        runtimeState.modelRouting = { models: [id, "claude-unused"] }

        const config = configFor(id, {
          type: "chat",
          supportedEndpoints: [endpoint],
          reasoningEfforts: ["low"],
        })
        const sent: RecordedRequest[] = []

        await withRecordedTransport(
          {
            fetch: async (request) => {
              sent.push(request)
              assert.equal(request.path, endpoint)

              const body = JSON.parse(request.body!)
              assert.equal(body.model, id)
              // Responses nests the effort under `reasoning`; Chat Completions sends it top-level.
              assert.equal(
                endpoint === "/responses" ? body.reasoning?.effort : body.reasoning_effort,
                "low",
              )

              return reply(request)
            },
            refresh: async () => {
              throw new Error("Unexpected refresh")
            },
          },
          async () => {
            const response = await post(config, { stream, output_config: { effort: "low" } })
            await assertReply(response, id, stream)
          },
        )

        assert.equal(sent.length, 1)
      })
    }

    test(`${id} preflight agrees with advertised ${endpoint}`, async () => {
      runtimeState.modelRouting = { models: [id, "claude-fixture"] }

      // The preflight argument, not the process-wide default, is the effort under test.
      runtimeState.thinkEffort = "max"

      const config = configFor(id, {})
      const sent: RecordedRequest[] = []

      await withRecordedTransport(
        {
          fetch: async (request) => {
            if (request.path === "/models") {
              return Response.json({ data: [
                {
                  id,
                  supported_endpoints: [endpoint],
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low"] } },
                },
                { id: "claude-fixture", supported_endpoints: ["/chat/completions"] },
              ] })
            }

            sent.push(request)
            return reply(request)
          },
          refresh: async () => {
            throw new Error("Unexpected refresh")
          },
        },
        () => validateUpstream(config, "low"),
      )

      const sentSummary = sent.map((request) => {
        const body = JSON.parse(request.body!)
        return [request.path, body.model, body.reasoning?.effort ?? body.reasoning_effort]
      })

      assert.deepEqual(sentSummary, [
        [endpoint, id, "low"],
      ])
    })
  }
}

for (const endpoint of ["/chat/completions", "/responses", "/v1/messages"] as const) {
  test(`explicit no-effort capability omits the implicit default on ${endpoint}`, async () => {
    const id = endpoint === "/v1/messages" ? "claude-plain" : "plain-chat"
    const config = {
      ...configFor(id, { supportedEndpoints: [endpoint], reasoningEfforts: [] }),
      claudeUpstreamApi: "auto" as const,
    }
    let requestCount = 0

    runtimeState.modelRouting = { models: [id] }
    runtimeState.thinkEffort = "max"

    await withRecordedTransport(
      {
        fetch: async (request) => {
          requestCount++
          assert.equal(request.path, endpoint)

          const body = JSON.parse(request.body!)
          assert.equal(body.reasoning_effort, undefined)
          assert.equal(body.reasoning, undefined)
          assert.equal(body.output_config?.effort, undefined)

          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        await assertReply(await post(config), id, false)
      },
    )

    assert.equal(requestCount, 1)
  })

  for (const effort of ["low", "none"] as const) {
    for (const stream of [false, true]) {
      test(`explicit ${effort} is rejected before ${endpoint} inference or SSE for a no-effort model`, async () => {
        const id = endpoint === "/v1/messages" ? "claude-plain" : "plain-chat"
        const config = {
          ...configFor(id, { supportedEndpoints: [endpoint], reasoningEfforts: [] }),
          claudeUpstreamApi: "auto" as const,
        }
        let requestCount = 0

        runtimeState.modelRouting = { models: [id] }

        await withRecordedTransport(
          {
            fetch: async (request) => {
              requestCount++
              return reply(request)
            },
            refresh: async () => {},
          },
          async () => {
            const response = await post(config, { stream, output_config: { effort } })

            assert.equal(response.status, 400)
            // A JSON body, not an SSE error event: the rejection comes before any stream opens.
            assert.match(response.headers.get("content-type") ?? "", /application\/json/)
            assert.match(await response.text(), /relay_unsupported_effort/)
          },
        )

        assert.equal(requestCount, 0)
      })
    }
  }
}

// Both protocols must omit the configured default for a no-effort model and say so. Copilot also
// signals no effort support by leaving reasoning_effort out of supports.
const noEffortPreflightCases = [
  { id: "plain-chat", endpoint: "/chat/completions", claudeUpstreamApi: undefined, supports: { reasoning_effort: false } },
  { id: "claude-plain", endpoint: "/v1/messages", claudeUpstreamApi: "auto", supports: { reasoning_effort: false } },
  { id: "legacy-chat", endpoint: "/chat/completions", claudeUpstreamApi: undefined, supports: { streaming: true, tool_calls: true } },
] as const

for (const { id, endpoint, claudeUpstreamApi, supports } of noEffortPreflightCases) {
  test(`preflight sends no effort to no-effort model ${id} on ${endpoint} and logs it as omitted`, async (t) => {
    const config = { ...configFor(id, {}), claudeUpstreamApi }
    const infoLines: string[] = []
    let rejectTarget = false

    runtimeState.modelRouting = { models: [id, "claude-fixture"] }
    runtimeState.thinkEffort = "max"
    t.mock.method(log, "info", (message: unknown) => {
      infoLines.push(String(message))
    })

    await withRecordedTransport(
      {
        fetch: async (request) => {
          if (request.path === "/models") {
            return Response.json({ data: [
              {
                id,
                supported_endpoints: [endpoint],
                capabilities: { type: "chat", supports },
              },
              { id: "claude-fixture", supported_endpoints: ["/chat/completions"] },
            ] })
          }

          const body = JSON.parse(request.body!)

          if (body.model === id) {
            // Neither protocol may carry an effort field the model does not accept.
            assert.equal(request.path, endpoint)
            assert.equal(body.reasoning_effort, undefined)
            assert.equal(body.reasoning, undefined)
            assert.equal(body.output_config, undefined)

            if (rejectTarget) {
              return Response.json({ error: { message: "fixture rejection" } }, { status: 400 })
            }
          }

          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        await validateUpstream(config, "low")

        // A failure must name the effort actually sent, not the configured default.
        rejectTarget = true
        await assert.rejects(
          validateUpstream(config, "low"),
          new RegExp(`Preflight failed for model=${id} think_effort=omitted: 400`),
        )
      },
    )

    // Both the preflight summary and the per-request model line report the omission.
    assert(infoLines.some((line) => line.includes(`Preflight OK: model=${id} think_effort=omitted`)))
    assert(infoLines.some(
      (line) => line.includes(`upstream_model=${id}`) && line.includes("effective_think_effort=omitted"),
    ))
    assert(!infoLines.some((line) => line.includes("effective_think_effort=unset")))
  })
}

test("an admitted missing-model snapshot is not rediscovered after SSE opens", async () => {
  const id = "future-chat-model"
  const config = configFor("previous-model", {})
  const paths: string[] = []

  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport(
    {
      fetch: async (request) => {
        paths.push(request.path)

        if (request.path === "/models") {
          return Response.json({ data: [{ id: "previous-model" }] })
        }

        return reply(request)
      },
      refresh: async () => {},
    },
    async () => {
      await assertReply(await post(config, { stream: true }), id, true)
    },
  )

  assert.deepEqual(paths, ["/models", "/chat/completions"])
})

// Token recovery retries inside the transport after admission has chosen the route, so
// a refresh must replay the identical request. grok-4.6 sits outside the legacy Responses
// family: re-deriving its route from the name would send the Responses case to Chat.
for (const endpoint of ["/chat/completions", "/responses"] as const) {
  for (const stream of [false, true]) {
    test(`token refresh replays the catalog-selected ${endpoint} request for ${stream ? "SSE" : "JSON"}`, async () => {
      const id = "grok-4.6"
      runtimeState.modelRouting = { models: [id, "claude-unused"] }

      // Recovery only runs when a refresher is configured; the recorded transport
      // then performs the refresh in its place, so this one must never be called.
      const config: ProxyConfig = {
        ...configFor(id, { type: "chat", supportedEndpoints: [endpoint], reasoningEfforts: ["low"] }),
        refreshCopilotToken: async () => {
          throw new Error("Recorded refresh was bypassed")
        },
      }
      const sent: RecordedRequest[] = []
      let refreshes = 0

      await withRecordedTransport(
        {
          fetch: async (request) => {
            sent.push(request)

            // Reject the first attempt as an expired token and accept the replay.
            if (sent.length === 1) {
              return new Response("unauthorized", { status: 401 })
            }

            return reply(request)
          },
          refresh: async () => {
            refreshes++
          },
        },
        async () => {
          const response = await post(config, { stream, output_config: { effort: "low" } })
          await assertReply(response, id, stream)
        },
      )

      // One refresh, then the same endpoint with a byte-identical body: no catalog
      // rediscovery, no route re-selection and the same resolved effort.
      assert.equal(refreshes, 1)
      assert.deepEqual(sent.map((request) => request.path), [endpoint, endpoint])
      assert.equal(sent[1]?.body, sent[0]?.body)
    })
  }
}

test("provider reload cannot change an admitted Responses search final pass", async () => {
  const id = "future-chat-model"
  const config = configFor(id, {
    supportedEndpoints: ["/responses"],
    reasoningEfforts: ["low"],
    limits: {
      max_context_window_tokens: 1000,
      max_prompt_tokens: 900,
      max_output_tokens: 64,
    },
  })
  config.webSearchBackend = id

  runtimeState.modelRouting = { models: [id] }
  runtimeState.thinkEffort = "low"

  const app = createServer(config)
  const sent: Array<{ path: string; body: Record<string, any> }> = []

  await withRecordedTransport(
    {
      fetch: async (request) => {
        const body = JSON.parse(request.body!)
        sent.push({ path: request.path, body })

        if (sent.length === 1) {
          // Reload after admission, while the decision stream still owns the old snapshot.
          config.copilotBaseUrl = "https://new-provider.invalid"
          config.modelCatalog = {
            baseUrl: config.copilotBaseUrl,
            models: new Map([[id, {
              supportedEndpoints: ["/chat/completions"],
              reasoningEfforts: [],
            }]]),
          }
          runtimeState.thinkEffort = "high"
          runtimeState.modelRouting = { models: ["other-model"] }

          return sse([
            { type: "response.created", response: { id: "resp_search_decision", model: id, output: [] } },
            {
              type: "response.completed",
              response: {
                id: "resp_search_decision",
                model: id,
                status: "completed",
                output: [{
                  type: "function_call",
                  id: "fc_search",
                  call_id: "call_search",
                  name: "WebSearch",
                  arguments: '{"query":"fixture"}',
                }],
              },
            },
          ])
        }

        if (body.tools?.some((tool: { type: string }) => tool.type === "web_search_preview")) {
          return Response.json({
            id: "resp_retrieval",
            model: "reported-search-snapshot",
            status: "completed",
            output: [
              { type: "web_search_call", status: "completed", action: { query: "fixture" } },
              { type: "message", content: [{ type: "output_text", text: "Source https://example.com/reference" }] },
            ],
          })
        }

        return reply(request)
      },
      refresh: async () => {},
    },
    async () => {
      const response = await app.fetch(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: id,
          stream: true,
          max_tokens: 128,
          messages: [{ role: "user", content: "Find a reference" }],
          tools: [{
            name: "WebSearch",
            input_schema: { type: "object", properties: { query: { type: "string" } } },
          }],
        }),
      }))

      await assertReply(response, id, true)
    },
  )

  // The decision, retrieval and final passes all keep the admitted route, model and effort.
  assert.equal(sent.length, 3)

  for (const request of sent) {
    assert.equal(request.path, "/responses")
    assert.equal(request.body.model, id)
    assert.equal(request.body.reasoning.effort, "low")
  }

  await flushLogs()
  const retrieval = (await readLogs()).split("\n").find((line) => line.includes(" completion path=/responses") && line.includes("reported-search-snapshot"))
  assert.ok(retrieval?.includes(`wire_model=${id}`), retrieval)

  assert.equal(sent[0].body.max_output_tokens, 64)
  assert.equal(sent[2].body.max_output_tokens, 64)
  assert.equal(config.copilotBaseUrl, "https://new-provider.invalid")
})

const fallbackEndpointCases = [
  undefined,
  ["/chat/completions"],
  ["/chat/completions", "/responses"],
]

for (const mode of [undefined, "chat-completions", "auto"] as const) {
  for (const endpoints of fallbackEndpointCases) {
    for (const isClaude of [false, true]) {
      test(`unsupported-api recovery respects ${isClaude ? "Claude" : "other"} ${mode ?? "default"} ${JSON.stringify(endpoints)}`, async () => {
        const id = isClaude ? "claude-fixture" : "future-chat-model"
        const config = {
          ...configFor(id, { supportedEndpoints: endpoints }),
          claudeUpstreamApi: mode,
        }
        const sent: RecordedRequest[] = []
        const errorBytes = new TextEncoder().encode(JSON.stringify({
          error: { code: "unsupported_api_for_model" },
        }))
        let cancelled = false

        runtimeState.modelRouting = { models: [id] }

        await withRecordedTransport(
          {
            fetch: async (request) => {
              sent.push(request)

              if (request.path === "/responses") {
                return reply(request)
              }

              const response = new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(errorBytes)
                  },
                  cancel() {
                    cancelled = true
                  },
                }),
                { status: 400, headers: { "content-type": "application/json" } },
              )

              // Isolate cancellation from tee behavior; real HTTP capture/replay tests cover tees.
              Object.defineProperty(response, "clone", {
                value: () => new Response(errorBytes, { status: 400, headers: response.headers }),
              })

              return response
            },
            refresh: async () => {},
          },
          async () => {
            // An unset policy is the shipped auto default.
            const allowsFallback = (!isClaude || mode === "auto" || mode === undefined)
              && (endpoints === undefined || endpoints.includes("/responses"))
            const run = () => createChatCompletions(config, {
              model: id,
              max_tokens: 16,
              messages: [{ role: "user", content: "fixture" }],
            })

            if (allowsFallback) {
              const result = await run()

              assert("choices" in result)
              assert.equal(result.choices[0]?.message.content, "OK")
              // The error body never closes; falling back must cancel it, not leave it open.
              assert.equal(cancelled, true)
            } else {
              await assert.rejects(run(), error => error instanceof Error && "response" in error)
            }

            const expectedPaths = allowsFallback
              ? ["/chat/completions", "/responses"]
              : ["/chat/completions"]

            assert.deepEqual(sent.map((request) => request.path), expectedPaths)
          },
        )
      })
    }
  }
}

test("Opus Chat keeps the tool pair without replaying thinking and returns a streamed refusal once", async () => {
  const id = "claude-opus-5.5"
  const config = configFor(id, { supportedEndpoints: ["/chat/completions", "/responses"] })
  const seen: RecordedRequest[] = []
  let trace: RequestTrace | undefined
  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport({
    fetch: async (request) => {
      seen.push(request)
      return sse([{
        id: "chat_refused",
        model: id,
        choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
      }], true)
    },
    refresh: async () => assert.fail("unexpected refresh"),
  }, async () => {
    const response = await withTraceObserver((value) => {
      trace = value
    }, () => post(config, {
      stream: true,
      messages: [
        { role: "user", content: "Look up the color." },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private" },
            { type: "tool_use", id: "t1", name: "Lookup", input: { key: "color" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "blue" }] },
      ],
    }))

    assert.equal(response.status, 200)
    assert.equal((await response.text()).match(/"stop_reason":"refusal"/g)?.length, 1)
  })

  assert.deepEqual(seen.map((request) => request.path), ["/chat/completions"])
  const { messages } = JSON.parse(seen[0]!.body!)
  assert.deepEqual(messages[1], {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "t1", type: "function", function: { name: "Lookup", arguments: '{"key":"color"}' } }],
  })
  assert.deepEqual(messages[2], { role: "tool", tool_call_id: "t1", content: "blue" })

  // The error entry says what the route sent and what came back, so the refusal can be read later.
  await trace!.finished
  await flushLogs()
  const refusals = (await readLogs()).split("\n").filter((line) => line.includes(`request_id=${trace!.requestId} request refused`))
  assert.equal(refusals.length, 1)
  assert.match(refusals[0]!, / error request_id=\S+ request refused path=\/v1\/messages upstream_path=\/chat\/completions .* finish_reason=content_filter refusal_category=unreported .*reasoning_signature=absent thinking_history=1 thinking_unsigned=1 thinking_replay=omitted thinking_replay_chars=0 assistant_text_chars=0 prior_refusals=0$/)
})

test("malformed earlier thinking fails neither an Opus Chat request nor its diagnostics", async () => {
  const id = "claude-opus-5.5"
  const config = configFor(id, { supportedEndpoints: ["/chat/completions"] })
  let trace: RequestTrace | undefined
  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport({
    fetch: async () => sse([{ id: "chat_ok", model: id, choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }], true),
    refresh: async () => assert.fail("unexpected refresh"),
  }, async () => {
    const response = await withTraceObserver((value) => {
      trace = value
    }, () => post(config, {
      stream: true,
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: [{ type: "thinking", thinking: null, signature: 5 }, { type: "text", text: "Hello" }] },
        { role: "user", content: "Again" },
      ] as unknown as ClaudeMessagesPayload["messages"],
    }))

    assert.equal(response.status, 200)
    assert.match(await response.text(), /"text":"OK"/)
  })

  await trace!.finished
  assert.deepEqual(trace!.manifest.diagnostics, {
    exchange: 1,
    reasoning_chars: 0,
    text_chars: 2,
    reasoning_signature: "absent",
    thinking_history: 1,
    thinking_unsigned: 1,
    thinking_replay: "omitted",
    thinking_replay_chars: 0,
    assistant_text_chars: 5,
    prior_refusals: 0,
  })
})

for (const outcome of ["http-400", "refusal", "partial-stream"]) {
  test(`${outcome} never triggers protocol fallback`, async () => {
    const id = "future-chat-model"
    const config = configFor(id, { supportedEndpoints: ["/responses", "/chat/completions"] })
    const paths: string[] = []

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          paths.push(request.path)

          if (outcome === "http-400") {
            return Response.json({ error: { code: "invalid_parameter" } }, { status: 400 })
          }

          if (outcome === "partial-stream") {
            return sse([{
              id: "partial",
              model: id,
              choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }],
            }])
          }

          return Response.json({
            id: "refused",
            model: id,
            choices: [{
              index: 0,
              message: { role: "assistant", content: "Refused" },
              finish_reason: "content_filter",
            }],
          })
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, { stream: outcome === "partial-stream" })
        const body = await response.text()

        if (outcome === "http-400") {
          assert.equal(response.status, 400)
        } else if (outcome === "refusal") {
          assert.match(body, /"stop_reason":"refusal"/)
        } else {
          assert.match(body, /event: error/)
          assert.doesNotMatch(body, /event: message_stop/)
        }
      },
    )

    assert.deepEqual(paths, ["/chat/completions"])
  })
}

// Native forwards every control, so any effort control is rejected. Translated history
// rejects clear_at as an unsupported control first, and a pending translated marker
// does not yet request effort for this turn.
const expectedControlRejection = (native: boolean, position: string): RegExp | undefined => {
  if (native || position === "active") {
    return /relay_unsupported_effort/
  }

  return position === "clear-at" ? /Translated system controls/ : undefined
}

for (const position of ["active", "pending", "clear-at"] as const) {
  for (const native of [false, true]) {
    test(`${native ? "native" : "translated"} no-effort controls remain explicit at ${position}`, async () => {
      const id = native ? "claude-plain" : "plain-chat"
      const config = {
        ...configFor(id, {
          supportedEndpoints: [native ? "/v1/messages" : "/chat/completions"],
          reasoningEfforts: [],
        }),
        claudeUpstreamApi: "auto" as const,
      }
      const control = {
        role: "system" as const,
        content: [],
        output_config: { effort: "low" as const },
        ...(position === "clear-at" && { clear_at: "next_user_message" as const }),
      }
      const user = { role: "user" as const, content: "Fixture" }
      const messages = position === "pending" ? [user, control] : [control, user]
      const rejection = expectedControlRejection(native, position)
      let requestCount = 0

      runtimeState.modelRouting = { models: [id] }

      await withRecordedTransport(
        {
          fetch: async (request) => {
            requestCount++
            return reply(request)
          },
          refresh: async () => {},
        },
        async () => {
          const response = await post(config, { messages, stream: true })
          const text = await response.text()

          assert.equal(response.status, rejection ? 400 : 200)

          if (rejection) {
            assert.match(text, rejection)
          } else {
            assert.match(text, /event: message_stop/)
          }
        },
      )

      assert.equal(requestCount, rejection ? 0 : 1)
    })
  }
}

// An unset policy is the auto default, so a native-only control waits for catalog
// discovery instead of being rejected as translated history first.
for (const mode of [undefined, "auto"] as const) {
  test(`${mode ?? "default"} policy discovers native Messages before validating a clear_at control`, async () => {
    const id = "claude-discovered"
    const config = { ...configFor("previous-model", {}), claudeUpstreamApi: mode }
    const paths: string[] = []

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          paths.push(request.path)

          if (request.path === "/models") {
            return Response.json({ data: [{ id, supported_endpoints: ["/chat/completions", "/v1/messages"], capabilities: { type: "chat" } }] })
          }

          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, {
          model: id,
          messages: [
            { role: "user", content: "Fixture" },
            { role: "system", content: "Remember the question.", clear_at: "next_user_message" },
          ],
        })

        assert.equal(response.status, 200, await response.clone().text())
      },
    )

    assert.deepEqual(paths, ["/models", "/v1/messages"])
  })
}

test("catalog Responses preserves cache key and prefix across appended turns and effort changes", async () => {
  const id = "grok-4.7"
  const config = configFor(id, {
    supportedEndpoints: ["/responses"],
    reasoningEfforts: ["low", "high"],
  })
  const sent: Array<Record<string, any>> = []
  const firstHistory = [{ role: "user" as const, content: "First turn" }]
  const appendedHistory = [
    ...firstHistory,
    { role: "assistant" as const, content: "OK" },
    { role: "user" as const, content: "Next turn" },
  ]

  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport(
    {
      fetch: async (request) => {
        sent.push(JSON.parse(request.body!))
        return reply(request)
      },
      refresh: async () => {},
    },
    async () => {
      for (const [messages, effort] of [[firstHistory, "low"], [appendedHistory, "high"]] as const) {
        const response = await post(config, {
          messages,
          output_config: { effort },
          metadata: { user_id: "fixture-session" },
          system: "Stable prefix",
        })

        await assertReply(response, id, false)
      }
    },
  )

  assert.equal(sent[0].prompt_cache_key, sent[1].prompt_cache_key)
  assert.match(sent[0].prompt_cache_key, /^cr-/)
  assert.deepEqual(sent[1].input.slice(0, sent[0].input.length), sent[0].input)
  assert.equal(sent[0].reasoning.effort, "low")
  assert.equal(sent[1].reasoning.effort, "high")
})

test("cache metadata follows the negotiated route for every catalog model without changing the conversation", async () => {
  const mark = { type: "ephemeral" }
  const system = [{ type: "text" as const, text: "Fixed instructions", cache_control: mark }]
  const shared = "s".repeat(64)
  const history = [{ role: "user" as const, content: "First turn" }]
  const next = [...history, { role: "assistant" as const, content: "OK" }, { role: "user" as const, content: "Next turn" }]
  for (const model of ["claude-opus-5.5", "gpt-6.2-astra", "gemini-4-neon", "grok-4.7", "future-catalog-model"]) {
    const sent = new Map<string, Array<Record<string, any>>>()
    runtimeState.modelRouting = { models: [model] }
    for (const endpoint of ["/chat/completions", "/responses"]) {
      const bodies: Array<Record<string, any>> = []
      const config = configFor(model, { supportedEndpoints: [endpoint] })
      config.claudeUpstreamApi = "auto"
      await withRecordedTransport({
        fetch: async (request) => {
          assert.equal(request.path, endpoint)
          bodies.push(JSON.parse(request.body!))
          return reply(request)
        },
        refresh: async () => assert.fail("Unexpected refresh"),
      }, async () => {
        for (const [messages, suffix] of [[history, "a"], [next, "a"], [next, "b"]] as const) {
          const response = await post(config, {
            system, messages, metadata: { user_id: shared + suffix },
          })
          assert.equal(response.status, 200, await response.text())
        }
      })
      sent.set(endpoint, bodies)
    }

    const [firstChat, nextChat] = sent.get("/chat/completions")!
    assert.deepEqual(firstChat!.messages[0], { role: "system", content: "Fixed instructions", copilot_cache_control: mark })
    assert.deepEqual(nextChat!.messages.slice(0, firstChat!.messages.length), firstChat!.messages)
    const [first, appended, other] = sent.get("/responses")!
    assert.deepEqual(appended!.input.slice(0, first!.input.length), first!.input)
    assert.equal(first!.prompt_cache_key, appended!.prompt_cache_key)
    assert.notEqual(appended!.prompt_cache_key, other!.prompt_cache_key)
    assert.equal(appended!.user, shared)
    assert.equal(other!.user, shared)
    assert.equal(JSON.stringify(sent.get("/responses")).includes("copilot_cache_control"), false)
  }
})

for (const stream of [false, true]) {
  test(`a Chat-pinned Claude model without Chat reports a policy conflict before ${stream ? "SSE" : "JSON"}`, async () => {
    const id = "claude-responses-only"
    const config = { ...configFor(id, { supportedEndpoints: ["/responses"] }), claudeUpstreamApi: "chat-completions" as const }
    let requestCount = 0

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          requestCount++
          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, { stream })
        const body = await response.text()

        assert.equal(response.status, 400)
        assert.match(response.headers.get("content-type") ?? "", /application\/json/)
        assert.match(body, /relay_unsupported_endpoint/)
        assert.match(body, /protocol-policy-conflict/)
      },
    )

    assert.equal(requestCount, 0)
  })
}

const incompatibleModels = [
  [{ supportedEndpoints: [] }, "no-advertised-endpoint"],
  [{ supportedEndpoints: ["/future/private-endpoint"] }, "unsupported-relay-endpoint"],
  [{ supportedEndpoints: ["/v1/messages"] }, "unsupported-relay-endpoint"],
  [{ type: "embeddings", supportedEndpoints: ["/responses"] }, "unsupported-model-type"],
] as const

for (const [capabilities, reason] of incompatibleModels) {
  for (const stream of [false, true]) {
    test(`incompatible model ${reason} fails locally before ${stream ? "SSE" : "JSON"}`, async () => {
      const id = "incompatible-model"
      const config = configFor(id, {
        ...capabilities,
        // The `as const` case list is readonly; the catalog entry takes a mutable copy.
        supportedEndpoints: [...capabilities.supportedEndpoints],
      })
      let requestCount = 0

      runtimeState.modelRouting = { models: [id] }

      await withRecordedTransport(
        {
          fetch: async (request) => {
            requestCount++
            return reply(request)
          },
          refresh: async () => {},
        },
        async () => {
          const response = await post(config, { stream })

          assert.equal(response.status, 400)
          assert.match(await response.text(), new RegExp(reason))
        },
      )

      assert.equal(requestCount, 0)
    })
  }
}

test("retired desktop names return a setup error on both APIs and local counting", async () => {
  const config = configFor("gpt-6-astra", { supportedEndpoints: ["/responses"] })
  const app = createServer(config)
  let upstreamCalls = 0
  await withRecordedTransport({
    fetch: async (request) => {
      upstreamCalls++
      return reply(request)
    },
    refresh: async () => {},
  }, async () => {
    for (const route of ["messages", "messages/count_tokens", "responses"]) {
      const model = "claude-sonnet-relay[1m]"
      const body = route === "responses" ? { model, input: "hi" } : { model, messages: [{ role: "user", content: "hi" }], max_tokens: 16 }
      const response = await app.request(`http://localhost/v1/${route}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      })
      assert.equal(response.status, 400)
      assert.match((await response.json() as { error: { message: string } }).error.message, /setup/i)
    }

    assert.equal(upstreamCalls, 0)
  })
})

for (const [incoming, endpoint, model] of [
  ["messages", "/chat/completions", "claude-sonnet-wire"],
  ["messages", "/v1/messages", "claude-sonnet-wire"],
  ["messages", "/responses", "gpt-wire"],
  ["responses", "/responses", "gpt-wire"],
  ["responses", "/v1/messages", "claude-sonnet-wire"],
]) {
  test(`${incoming} to ${endpoint}: case and context spellings preserve the exact upstream body and local count`, async () => {
    const config = configFor(model, { supportedEndpoints: [endpoint], name: "Fixture Display Label" })
    config.claudeUpstreamApi = "auto"
    config.modelCatalog!.fetchedAt = Date.now()
    runtimeState.modelRouting = { models: [model, "unused-model"] }
    const app = createServer(config)
    const bodies: string[] = []
    const counts: number[] = []
    await withRecordedTransport({
      fetch: async (request) => {
        assert.equal(request.path, endpoint)
        bodies.push(request.body!)
        return reply(request)
      },
      refresh: async () => {},
    }, async () => {
      for (const requested of [model, `  ${model.toUpperCase()}[1M][1m]  `]) {
        const claude = {
          model: requested, max_tokens: 16, metadata: { user_id: "stable-session" },
          system: [{ type: "text", text: "Stable prefix", cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: "Hi" }],
        }
        const codex = { model: requested, instructions: "Stable prefix", input: "Hi", prompt_cache_key: "stable-thread" }
        const send = (route: string, payload: unknown) => app.request(`http://localhost/v1/${route}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
        })
        if (incoming === "messages") {
          const count = await send("messages/count_tokens", claude)
          assert.equal(count.status, 200)
          counts.push((await count.json() as { input_tokens: number }).input_tokens)
        }

        const response = await send(incoming, incoming === "messages" ? claude : codex)
        assert.equal(response.status, 200, await response.text())
      }
    })

    assert.equal(bodies.length, 2)
    assert.equal(JSON.parse(bodies[0]).model, model)
    assert.doesNotMatch(bodies[0], /unused-model|Fixture Display Label/)
    assert.equal(bodies[0], bodies[1])
    if (incoming === "messages") {
      assert.ok(counts[0] > 0)
      assert.equal(counts[0], counts[1])
    }
  })
}

const outputSchema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
}

for (const stream of [false, true]) {
  test(`an unusable output format is HTTP 400 before ${stream ? "SSE" : "JSON"} on a translated route`, async () => {
    const id = "plain-chat"
    const config = configFor(id, { supportedEndpoints: ["/chat/completions"] })
    let requestCount = 0

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          requestCount++
          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, { stream, output_config: { format: { type: "xml" } } } as never)
        const body = await response.text()

        assert.equal(response.status, 400)
        assert.match(response.headers.get("content-type") ?? "", /application\/json/)
        assert.match(body, /invalid_request_error/)
        assert.match(body, /output_config\.format/)
      },
    )

    assert.equal(requestCount, 0)
  })
}

for (const endpoint of ["/chat/completions", "/responses"] as const) {
  test(`a JSON schema is the last thing a translated ${endpoint} request says`, async () => {
    const id = endpoint === "/responses" ? "grok-4.7" : "plain-chat"
    const config = configFor(id, { supportedEndpoints: [endpoint] })
    const sent: Array<Record<string, any>> = []

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          sent.push(JSON.parse(request.body!))
          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, {
          messages: [
            { role: "user", content: "First" },
            { role: "assistant", content: "Noted." },
            { role: "user", content: "Answer with the schema." },
          ],
          output_config: { format: { type: "json_schema", schema: outputSchema } },
        } as never)

        assert.equal(response.status, 200, await response.clone().text())
      },
    )

    assert.equal(sent.length, 1)
    const turns: Array<{ role: string; content: unknown }> = endpoint === "/responses" ? sent[0].input : sent[0].messages
    const last = turns.at(-1)!
    const lastText = JSON.stringify(last.content)
    assert.equal(last.role, "user")
    assert.ok(lastText.includes(JSON.stringify(JSON.stringify(outputSchema)).slice(1, -1)), lastText)
    // The client's own final turn stays immediately before the instruction.
    assert.match(JSON.stringify(turns.at(-2)!.content), /Answer with the schema\./)

    if (endpoint === "/responses") {
      assert.deepEqual(sent[0].text, { format: { type: "json_schema", name: "output", strict: true, schema: outputSchema } })
    } else {
      assert.deepEqual(sent[0].response_format, { type: "json_schema", json_schema: { name: "output", strict: true, schema: outputSchema } })
    }
  })
}

for (const endpoint of ["/chat/completions", "/responses"] as const) {
  test(`a schema with an optional property reaches ${endpoint} unchanged and not strict`, async () => {
    const id = endpoint === "/responses" ? "grok-4.7" : "plain-chat"
    const config = configFor(id, { supportedEndpoints: [endpoint] })
    const sent: Array<Record<string, any>> = []
    const optionalSchema = {
      type: "object",
      properties: { ok: { type: "boolean" }, reason: { type: "string" }, impossible: { type: "boolean" } },
      required: ["ok", "reason"],
      additionalProperties: false,
    }

    runtimeState.modelRouting = { models: [id] }

    await withRecordedTransport(
      {
        fetch: async (request) => {
          sent.push(JSON.parse(request.body!))
          return reply(request)
        },
        refresh: async () => {},
      },
      async () => {
        const response = await post(config, { output_config: { format: { type: "json_schema", schema: optionalSchema } } } as never)

        assert.equal(response.status, 200, await response.clone().text())
      },
    )

    assert.equal(sent.length, 1)
    if (endpoint === "/responses") {
      assert.deepEqual(sent[0].text, { format: { type: "json_schema", name: "output", strict: false, schema: optionalSchema } })
    } else {
      assert.deepEqual(sent[0].response_format, { type: "json_schema", json_schema: { name: "output", strict: false, schema: optionalSchema } })
    }
  })
}

for (const endpoint of ["/chat/completions", "/responses", "/v1/messages"] as const) {
  for (const stream of [false, true]) {
    test(`Copilot's 413 on ${endpoint} reaches a ${stream ? "SSE" : "JSON"} client as a prompt too long`, async () => {
      const ids = { "/chat/completions": "plain-chat", "/responses": "grok-4.7", "/v1/messages": "claude-plain" }
      const id = ids[endpoint]
      const config = { ...configFor(id, { supportedEndpoints: [endpoint] }), claudeUpstreamApi: "auto" as const }
      const paths: Array<string> = []

      runtimeState.modelRouting = { models: [id] }

      await withRecordedTransport(
        {
          fetch: async (request) => {
            paths.push(request.path)
            return new Response("Request Entity Too Large\n", {
              status: 413,
              headers: { "content-type": "text/plain; charset=utf-8" },
            })
          },
          refresh: async () => {},
        },
        async () => {
          const response = await post(config, { stream })
          const body = await response.text()

          if (stream) {
            assert.match(body, /event: error/)
            assert.match(body, /"type":"invalid_request_error"/)
            assert.match(body, /prompt is too long/)
          } else {
            assert.equal(response.status, 400)
            assert.match(response.headers.get("content-type") ?? "", /application\/json/)
            assert.deepEqual(JSON.parse(body), {
              type: "error",
              error: { type: "invalid_request_error", message: "prompt is too long" },
            })
          }

          assert.doesNotMatch(body, /Request Entity Too Large/)
        },
      )

      assert.equal(paths[0], endpoint)
    })
  }
}

test("a Chat request that retries on Responses keeps the closing schema instruction", async () => {
  const id = "future-chat-model"
  const config = configFor(id, { supportedEndpoints: ["/chat/completions", "/responses"] })
  const sent: Array<{ path: string; body: Record<string, any> }> = []

  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport(
    {
      fetch: async (request) => {
        sent.push({ path: request.path, body: JSON.parse(request.body!) })

        if (request.path === "/chat/completions") {
          return Response.json({ error: { code: "unsupported_api_for_model" } }, { status: 400 })
        }

        return reply(request)
      },
      refresh: async () => {},
    },
    async () => {
      const response = await post(config, {
        model: id,
        messages: [
          { role: "user", content: "Answer with the schema." },
          { role: "assistant", content: "Here is" },
        ],
        output_config: { format: { type: "json_schema", schema: outputSchema } },
      } as never)

      assert.equal(response.status, 200, await response.clone().text())
    },
  )

  assert.deepEqual(sent.map((request) => request.path), ["/chat/completions", "/responses"])
  const retryLast = sent[1].body.input.at(-1)
  assert.equal(retryLast.role, "user")
  assert.ok(JSON.stringify(retryLast.content).includes(JSON.stringify(JSON.stringify(outputSchema)).slice(1, -1)), JSON.stringify(retryLast))
})

test("a WebSearch final pass still ends with the JSON schema after the search results", async () => {
  const id = "future-chat-model"
  const config = configFor(id, { supportedEndpoints: ["/responses"], reasoningEfforts: ["low"] })
  config.webSearchBackend = id
  const sent: Array<Record<string, any>> = []

  runtimeState.modelRouting = { models: [id] }

  await withRecordedTransport(
    {
      fetch: async (request) => {
        const body = JSON.parse(request.body!)
        sent.push(body)

        if (sent.length === 1) {
          const decision = {
            id: "resp_search_decision",
            model: id,
            status: "completed",
            output: [{ type: "function_call", id: "fc_search", call_id: "call_search", name: "WebSearch", arguments: '{"query":"fixture"}' }],
          }
          return Response.json(decision)
        }

        if (body.tools?.some((tool: { type: string }) => tool.type === "web_search_preview")) {
          return Response.json({
            id: "resp_retrieval",
            model: id,
            status: "completed",
            output: [
              { type: "web_search_call", status: "completed", action: { query: "fixture" } },
              { type: "message", content: [{ type: "output_text", text: "Source https://example.com/reference" }] },
            ],
          })
        }

        return reply(request)
      },
      refresh: async () => {},
    },
    async () => {
      const response = await post(config, {
        model: id,
        messages: [{ role: "user", content: "Find a reference" }],
        tools: [{ name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } }],
        output_config: { format: { type: "json_schema", schema: outputSchema } },
      } as never)

      assert.equal(response.status, 200, await response.clone().text())
    },
  )

  assert.equal(sent.length, 3)
  const final = sent[2]
  const last = final.input.at(-1)
  assert.equal(last.role, "user")
  assert.ok(JSON.stringify(last.content).includes(JSON.stringify(JSON.stringify(outputSchema)).slice(1, -1)), JSON.stringify(last))
  assert.ok(JSON.stringify(final.input).includes("example.com/reference"), "final pass lost the search results")
  assert.deepEqual(final.text, { format: { type: "json_schema", name: "output", strict: true, schema: outputSchema } })
})

for (const native of [true, false]) {
  test(`count_tokens counts the closing schema instruction only where a ${native ? "native" : "translated"} request sends it`, async () => {
    const id = native ? "claude-native" : "plain-chat"
    const config = { ...configFor(id, { supportedEndpoints: [native ? "/v1/messages" : "/chat/completions"] }), claudeUpstreamApi: "auto" as const }
    const count = async (payload: object): Promise<number> => {
      const response = await createServer(config).fetch(new Request("http://localhost/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: id, max_tokens: 16, messages: [{ role: "user", content: "Count this." }], ...payload }),
      }))
      assert.equal(response.status, 200, await response.clone().text())
      return (await response.json() as { input_tokens: number }).input_tokens
    }

    runtimeState.modelRouting = { models: [id] }

    const plain = await count({})
    const shaped = await count({ output_config: { format: { type: "json_schema", schema: outputSchema } } })

    if (native) {
      assert.equal(shaped, plain)
      // Native forwards the format to the provider, so counting does not judge it.
      assert.equal(await count({ output_config: { format: { type: "xml" } } }), plain)

      // A malformed output_config is still rejected, as native inference rejects it.
      for (const output_config of [[], "low", 3]) {
        const response = await createServer(config).fetch(new Request("http://localhost/v1/messages/count_tokens", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: id, max_tokens: 16, messages: [{ role: "user", content: "Count this." }], output_config }),
        }))
        assert.equal(response.status, 400, JSON.stringify(output_config))
      }
    } else {
      assert.ok(shaped > plain + JSON.stringify(outputSchema).length / 8, `${shaped} vs ${plain}`)
    }
  })
}

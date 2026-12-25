import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

// See log-rotation.test.ts: the home directory must be redirected before
// paths.ts loads, and Windows resolves it from USERPROFILE rather than HOME.
const home = await fs.mkdtemp(path.join(os.tmpdir(), "relay-native-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CONSOLA_LEVEL = "0"

const { createNativeMessages, shouldUseNativeMessages, handleNativeMessages, streamNativeMessages } = await import("../../src/copilot/native")
const { withRecordedTransport } = await import("../../src/lib/request-trace")
const { flushLogs } = await import("../../src/lib/log")
type ProxyConfig = import("../../src/lib/config").ProxyConfig

const base = "https://fixture.invalid"
const config: ProxyConfig = {
  host: "127.0.0.1", port: 0, copilotBaseUrl: base, copilotToken: "fake-only", upstreamTimeoutMs: 3000,
  vsCodeVersion: "test", claudeUpstreamApi: "auto",
  modelCatalog: { baseUrl: base, models: new Map([
    ["claude-opus-5.5", { supportedEndpoints: ["/v1/messages", "/chat/completions"] }],
    ["gpt-6.2-astra", { supportedEndpoints: ["/responses"] }],
  ]) },
}

test.after(async () => {
  await flushLogs()
  await fs.rm(home, { recursive: true, force: true })
})

test("native selection requires advertised support in auto mode", () => {
  assert.equal(shouldUseNativeMessages(config, "claude-opus-5.5"), true)
  assert.equal(shouldUseNativeMessages({ ...config, claudeUpstreamApi: "chat-completions" }, "claude-opus-5.5"), false)
  assert.equal(shouldUseNativeMessages({ ...config, modelCatalog: undefined }, "claude-opus-5.5"), false)
})

test("native request preserves signed blocks, cache markers and in-place operator turns", async () => {
  const messages = [
    { role: "user", content: "Hello" },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "fixture-signature" }, { type: "text", text: "Hi" }] },
    { role: "user", content: [{ type: "text", text: "Continue", cache_control: { type: "ephemeral" } }] },
    { role: "system", content: "Operator note" },
  ]
  let sent: unknown

  await withRecordedTransport({
    fetch: async (request) => {
      assert.equal(request.path, "/v1/messages")
      sent = JSON.parse(request.body!)
      assert.equal(new Headers(request.headers).get("anthropic-version"), "2023-06-01")
      // Only the model catalog asks for a newer API version; native Messages keeps the default.
      assert.equal(new Headers(request.headers).get("x-github-api-version"), "2025-04-01")
      return Response.json({
        id: "msg_native",
        type: "message",
        role: "assistant",
        model: "claude-opus-5.5",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    },
    refresh: async () => {
      throw new Error("Unexpected refresh")
    },
  }, () => createNativeMessages(
    config,
    { model: "claude-opus-5.5", max_tokens: 512, messages, output_config: { effort: "low" } } as never,
    { requestId: "native-test" },
  ))

  assert.deepEqual((sent as { messages: unknown }).messages, messages)
  assert.deepEqual((sent as { output_config: unknown }).output_config, { effort: "low" })
})

const message = (content: unknown[], stop_reason = "end_turn") => ({
  id: "msg_fixture", type: "message", role: "assistant", model: "claude-opus-5.5", content,
  stop_reason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 2 },
})

const streamResponse = (values: unknown[]) => new Response(
  values.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
)

for (const stream of [false, true]) {
  test(`native effort switches preserve initial config and controls (stream=${stream})`, async () => {
    const messages = [
      { role: "user" as const, content: "First turn." },
      { role: "assistant" as const, content: [{ type: "thinking", thinking: "", signature: "fixture-signature" }, { type: "text", text: "OK" }] },
      { role: "system" as const, content: [], output_config: { effort: "high" as const } },
      { role: "user" as const, content: [{ type: "text", text: "Continue.", cache_control: { type: "ephemeral" } }] },
    ]
    const payload = { model: "claude-opus-5.5", max_tokens: 32, stream, output_config: { effort: "low" as const }, messages }
    const original = structuredClone(payload)
    const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

    // Native requests forward the inline switch and its beta header unchanged
    // rather than resolving the effort locally.
    await withRecordedTransport({
      fetch: async (request) => {
        assert.equal(request.path, "/v1/messages")
        const sent = JSON.parse(request.body!)
        assert.deepEqual(sent.output_config, { effort: "low" })
        assert.deepEqual(sent.messages, original.messages)
        assert.equal(new Headers(request.headers).get("anthropic-beta"), "mid-conversation-output-config-2026-07-01")
        return stream ? streamResponse([
          { type: "message_start", message: message([], null as never) },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ]) : Response.json(message([{ type: "text", text: "OK" }]))
      },
      refresh: async () => {
        throw new Error("Unexpected refresh")
      },
    }, () => handleNativeMessages(
      config,
      payload as never,
      {
        requestId: "native-effort-switch",
        headers: new Headers({ "anthropic-beta": "mid-conversation-output-config-2026-07-01" }),
      },
      stream ? async (event) => {
        emitted.push(event)
      } : undefined,
    ))

    if (stream) {
      assert.equal(emitted.filter((event) => event.type === "message_stop").length, 1)
    }

    assert.deepEqual(payload, original)
  })
}

test("native search retrieval honors an active inline effort without flattening history", async () => {
  const messages = [
    { role: "user" as const, content: "First turn." },
    { role: "assistant" as const, content: "OK" },
    { role: "system" as const, content: [{ type: "text" as const, text: "" }, { type: "text" as const, text: "" }], output_config: { effort: "high" as const } },
    { role: "user" as const, content: "Look up a reference." },
  ]
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 32,
    output_config: { effort: "low" as const },
    messages,
    tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
  }
  const original = structuredClone(payload)
  const paths: string[] = []

  await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      const sent = JSON.parse(request.body!)
      if (request.path === "/responses") {
        assert.equal(sent.reasoning.effort, "high")
        assert.doesNotMatch(sent.input, /^system:/m)
        return Response.json({
          id: "resp_search",
          model: sent.model,
          status: "completed",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Reference https://example.com/reference" }] },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }

      assert.equal(request.path, "/v1/messages")
      assert.deepEqual(sent.output_config, { effort: "low" })
      assert.deepEqual(sent.messages.slice(0, messages.length), messages)

      // The first call decides to search; the call after retrieval answers.
      return Response.json(message(
        paths.length === 1 ? [
          { type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "reference" } },
        ] : [{ type: "text", text: "Answer" }],
        paths.length === 1 ? "tool_use" : "end_turn",
      ))
    },
    refresh: async () => {
      throw new Error("Unexpected refresh")
    },
  }, () => handleNativeMessages(config, payload, { requestId: "native-search-effort" }))

  assert.deepEqual(paths, ["/v1/messages", "/responses", "/v1/messages"])
  assert.deepEqual(payload, original)
})

test("native search resolves effort against restored tool-result user turns", async () => {
  // The inline switch activates only at a following user turn. Here that turn
  // exists only once the relay restores the tool-result turn from its own bridge
  // placeholder, so the search must run at high effort.
  const id = "srvtoolu_relay_" + Buffer.from(JSON.stringify(["toolu_prior", "WebSearch", 1, 0])).toString("base64url")
  const payload = {
    model: "claude-opus-5.5", max_tokens: 32, output_config: { effort: "low" },
    tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "Earlier lookup." },
      { role: "system", content: [], output_config: { effort: "high" } },
      { role: "assistant", content: [
        { type: "server_tool_use", id, name: "web_search", input: { query: "earlier" } },
        { type: "web_search_tool_result", tool_use_id: id, content: [] },
      ] },
    ],
  }
  const original = structuredClone(payload)
  const calls: Array<{ path: string; body: any }> = []

  await withRecordedTransport({
    fetch: async (request) => {
      const body = JSON.parse(request.body!)
      calls.push({ path: request.path, body })
      if (request.path === "/responses") {
        return Response.json({ id: "resp_empty", model: body.model, status: "completed", output: [] })
      }

      assert.deepEqual(body.messages.map((turn: { role: string }) => turn.role), ["user", "system", "assistant", "user"])
      assert.deepEqual(body.output_config, { effort: "low" })
      return Response.json(message([{ type: "tool_use", id: "toolu_next", name: "WebSearch", input: { query: "next" } }], "tool_use"))
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "native-restored-effort" }))

  assert.deepEqual(calls.map((call) => call.path), ["/v1/messages", "/responses"])
  assert.equal(calls[1].body.reasoning.effort, "high")
  assert.deepEqual(payload, original)
})

test("native output limit uses SSE and preserves signed blocks for JSON callers", async () => {
  // 32000 tokens exceeds the 8192 non-streaming limit, so even a JSON caller is
  // served from an upstream stream.
  const limited = {
    ...config,
    modelCatalog: {
      baseUrl: base,
      models: new Map([["claude-opus-5.5", {
        limits: { max_context_window_tokens: 1000000, max_prompt_tokens: 900000, max_output_tokens: 128000, max_non_streaming_output_tokens: 8192 },
      }]]),
    },
  }
  let streaming = false

  const result = await withRecordedTransport({
    fetch: async (request) => {
      const sent = JSON.parse(request.body!)
      streaming = sent.stream
      assert.equal(sent.max_tokens, 32000)
      return streamResponse([
        { type: "message_start", message: message([], null as never) },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "fixture-signature" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ])
    },
    refresh: async () => {},
  }, () => handleNativeMessages(
    limited,
    { model: "claude-opus-5.5", max_tokens: 32000, messages: [{ role: "user", content: "Hi" }] },
    { requestId: "native-limit" },
  ))

  assert.equal(streaming, true)
  assert.equal(result?.stop_reason, "end_turn")
  assert.equal(result?.usage.output_tokens, 5)
  assert.equal((result?.content[0] as unknown as { signature: string }).signature, "fixture-signature")
})

test("native streamed trailing usage cannot erase refusal reason or category", async () => {
  const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

  await withRecordedTransport({
    fetch: async () => streamResponse([
      { type: "message_start", message: message([], null as never) },
      { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } }, usage: { output_tokens: 4 } },
      { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]),
    refresh: async () => {},
  }, () => handleNativeMessages(
    config,
    { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Hi" }] },
    { requestId: "native-refusal" },
    async (event) => {
      emitted.push(event)
    },
  ))

  const final = emitted.findLast((event) => event.type === "message_delta")
  assert.equal(final?.type === "message_delta" ? final.delta.stop_reason : undefined, "refusal")
  assert.equal(final?.type === "message_delta" ? final.usage?.output_tokens : undefined, 5)
  assert.equal(emitted.filter((event) => event.type === "message_stop").length, 1)
})

test("native requests carry the caller's initiator, and the relay's own passes are agent", async () => {
  const tool = { name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } }
  const decision = message([{ type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "copilot docs" } }], "tool_use")
  const initiators: Array<string | null> = []

  await withRecordedTransport({
    fetch: async (request) => {
      initiators.push(new Headers(request.headers).get("x-initiator"))
      if (initiators.length === 1) {
        return Response.json(decision)
      }

      if (request.path === "/responses") {
        return Response.json({
          id: "resp_search",
          model: "gpt-test",
          status: "completed",
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{ type: "output_text", text: "Docs https://example.com/docs" }] },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }

      return Response.json(message([{ type: "text", text: "Answer" }]))
    },
    refresh: async () => {},
  }, () => handleNativeMessages(
    config,
    {
      model: "claude-opus-5.5",
      max_tokens: 512,
      messages: [
        { role: "user", content: "Fix the failing test." },
        { role: "assistant", content: [{ type: "text", text: "Fixed it." }] },
        { role: "user", content: "Look up the docs." },
      ],
      tools: [tool],
    },
    { requestId: "native-initiator", initiator: "user" },
  ))

  // The decision pass carries the person's prompt; the search and the follow-up are the relay's.
  assert.deepEqual(initiators, ["user", "agent", "agent"])
})

test("a native request whose caller names no initiator is agent", async () => {
  const initiators: Array<string | null> = []

  await withRecordedTransport({
    fetch: async (request) => {
      initiators.push(new Headers(request.headers).get("x-initiator"))
      return Response.json(message([{ type: "text", text: "OK" }]))
    },
    refresh: async () => {},
  }, () => createNativeMessages(
    config,
    { model: "claude-opus-5.5", max_tokens: 512, messages: [{ role: "user", content: "Reply with OK." }] },
    { requestId: "native-probe" },
  ))

  assert.deepEqual(initiators, ["agent"])
})

test("native search history reconstructs the exact signed continuation prefix", async () => {
  const history = [{ role: "user" as const, content: "Look up a reference." }]
  const tool = { name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } }
  const decision = message([
    { type: "thinking", thinking: "", signature: "original-signature" },
    { type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "  original query  " } },
    { type: "text", text: "Trailing decision text." },
  ], "tool_use")
  const calls: Array<{ path: string; body: any }> = []

  await withRecordedTransport({
    fetch: async (request) => {
      const body = JSON.parse(request.body!)
      calls.push({ path: request.path, body })
      if (calls.length === 1) {
        return Response.json(decision)
      }

      if (request.path === "/responses") {
        return Response.json({
          id: "resp_search",
          model: "gpt-test",
          status: "completed",
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{ type: "output_text", text: "Reference https://example.com/reference" }] },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }

      return Response.json(message([{ type: "thinking", thinking: "", signature: "final-signature" }, { type: "text", text: "Answer" }]))
    },
    refresh: async () => {},
  }, async () => {
    const response = await handleNativeMessages(
      config,
      { model: "claude-opus-5.5", max_tokens: 512, messages: history, tools: [tool] },
      { requestId: "native-search" },
    )
    assert(response)
    assert.equal(calls.length, 3)

    // The client's next turn replays the answer as history; upstream must see the
    // exact prefix the relay sent for the final answer.
    await createNativeMessages(config, {
      model: "claude-opus-5.5",
      max_tokens: 512,
      messages: [...history, { role: "assistant", content: response.content }, { role: "user", content: "Continue" }],
      tools: [tool],
    }, { requestId: "native-next" })

    assert.deepEqual(calls[3].body.messages.slice(0, calls[2].body.messages.length), calls[2].body.messages)
    assert.deepEqual(calls[2].body.messages[1].content, decision.content)
    assert.deepEqual(calls[2].body.tools, calls[3].body.tools)
    assert.equal(JSON.stringify(calls[3].body.messages).includes("server_tool_use"), false)
    assert.equal(calls[3].body.messages.at(-2).content[0].signature, "final-signature")
  })
})

test("native forced search is rejected before retrieval", async () => {
  let calls = 0

  // The relay runs WebSearch itself, so a tool_choice that forces it cannot be honored.
  await withRecordedTransport({
    fetch: async () => {
      calls++
      throw new Error("unexpected")
    },
    refresh: async () => {},
  }, async () => {
    await assert.rejects(handleNativeMessages(config, {
      model: "claude-opus-5.5",
      max_tokens: 32,
      messages: [{ role: "user", content: "Hi" }],
      tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
      tool_choice: { type: "tool", name: "WebSearch" },
    }, { requestId: "forced" }))
  })

  assert.equal(calls, 0)
})

test("native mixed search and client tools share the immediate result turn", async () => {
  const calls: Array<{ path: string; body: any }> = []
  const decision = message([
    { type: "thinking", thinking: "", signature: "decision-signature" },
    { type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "reference" }, cache_control: { type: "ephemeral" } },
    { type: "tool_use", id: "toolu_client", name: "Read", input: { file_path: "/fixture" } },
  ], "tool_use")
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    messages: [{ role: "user" as const, content: "Find and read." }],
    tools: [{ name: "WebSearch", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }],
  }

  await withRecordedTransport({
    fetch: async (request) => {
      calls.push({ path: request.path, body: JSON.parse(request.body!) })
      return request.path === "/responses"
        ? Response.json({ id: "resp_search", model: "gpt-test", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } })
        : Response.json(decision)
    },
    refresh: async () => {},
  }, async () => {
    const response = await handleNativeMessages(config, payload, { requestId: "mixed" })
    assert.equal(response?.stop_reason, "tool_use")

    // The client answers only its own tool; the relay adds the search result to
    // that same user turn.
    const content = [{ type: "tool_result", tool_use_id: "toolu_client", content: "Fixture", cache_control: { type: "ephemeral" } }]
    await createNativeMessages(config, {
      ...payload,
      messages: [...payload.messages, { role: "assistant", content: response!.content }, { role: "user", content } as never],
    }, { requestId: "mixed-next" })

    const sent = calls.at(-1)!.body.messages
    assert.deepEqual(sent[1].content, decision.content)
    assert.equal(sent.length, 3)
    assert.deepEqual(sent[2].content.map((block: any) => block.tool_use_id), ["toolu_search", "toolu_client"])
    assert.deepEqual(sent[2].content[1], content[0])
  })
})

for (const stream of [false, true]) {
  test(`native partial tool input is not fabricated as an executable empty object (${stream ? "SSE" : "JSON"})`, async () => {
    const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

    // 32 tokens exceeds the 16-token non-streaming limit, so the JSON caller is
    // also served from the truncated upstream stream.
    const limited = {
      ...config,
      modelCatalog: {
        baseUrl: base,
        models: new Map([["claude-opus-5.5", {
          limits: { max_context_window_tokens: 1000, max_prompt_tokens: 900, max_output_tokens: 512, max_non_streaming_output_tokens: 16 },
        }]]),
      },
    }

    const result = await withRecordedTransport({
      fetch: async () => streamResponse([
        { type: "message_start", message: message([], null as never) },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_partial", name: "Read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file_path":' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 32 } },
        { type: "message_stop" },
      ]),
      refresh: async () => {},
    }, () => handleNativeMessages(
      limited,
      { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Read" }] },
      { requestId: "partial" },
      stream ? async (event) => {
        emitted.push(event)
      } : undefined,
    ))

    if (stream) {
      assert.equal(emitted.some((event) => event.type === "content_block_start" && event.content_block.type === "tool_use"), false)
      assert.equal(emitted.find((event) => event.type === "message_delta")?.delta.stop_reason, "max_tokens")
    } else {
      assert.equal(result?.stop_reason, "max_tokens")
      assert.equal(result?.content.some((block) => block.type === "tool_use"), false)
    }
  })
}

for (const stream of [false, true]) {
  test(`a native tool that takes no parameters runs with an empty object (${stream ? "SSE" : "JSON"})`, async () => {
    const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

    // Copilot streams one empty fragment for a tool without parameters.
    const result = await withRecordedTransport({
      fetch: async () => streamResponse([
        { type: "message_start", message: message([], null as never) },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_empty", name: "TaskList", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
      ]),
      refresh: async () => {},
    }, () => handleNativeMessages(
      config,
      { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "List tasks" }] },
      { requestId: "empty-input" },
      stream ? async (event) => {
        emitted.push(event)
      } : undefined,
    ))

    if (stream) {
      const start = emitted.find((event) => event.type === "content_block_start")
      assert.equal(start?.type === "content_block_start" && start.index, 0)
      assert.deepEqual(start?.type === "content_block_start" && start.content_block, { type: "tool_use", id: "toolu_empty", name: "TaskList", input: {} })
      const partials = emitted.flatMap((event) =>
        event.type === "content_block_delta" && event.index === 0 && event.delta.type === "input_json_delta" ? [event.delta.partial_json] : [])
      assert.deepEqual(JSON.parse(partials.join("")), {})
      assert.equal(emitted.find((event) => event.type === "message_delta")?.delta.stop_reason, "tool_use")
    } else {
      assert.equal(result?.stop_reason, "tool_use")
      assert.deepEqual(result?.content, [{ type: "tool_use", id: "toolu_empty", name: "TaskList", input: {} }])
    }
  })
}

const completedToolTurn = (partialJson: string) => withRecordedTransport({
  fetch: async () => streamResponse([
    { type: "message_start", message: message([], null as never) },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_input", name: "Read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partialJson } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]),
  refresh: async () => {},
}, () => handleNativeMessages(
  config,
  { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Read" }] },
  { requestId: "tool-input" },
))

test("native whitespace-only tool input runs with an empty object", async () => {
  const result = await completedToolTurn("  \n")

  assert.deepEqual(result?.content, [{ type: "tool_use", id: "toolu_input", name: "Read", input: {} }])
})

for (const malformed of ["{", "[]", "null", "\"text\""]) {
  test(`native tool input ${malformed} on a completed tool_use turn is rejected, not run as {}`, async () => {
    await assert.rejects(completedToolTurn(malformed))
  })
}

// content_block_start carries each block with its content emptied; the deltas refill it.
const emptyContentFor = (type: string) => {
  if (type === "thinking") {
    return { thinking: "", signature: undefined }
  }

  if (type === "text") {
    return { text: "" }
  }

  return { input: {} }
}

// Replays a complete native response as the upstream SSE events that produce it.
const streamedNative = (response: ReturnType<typeof message>) => {
  const values: unknown[] = [{ type: "message_start", message: { ...response, content: [], stop_reason: null } }]

  for (const [index, value] of response.content.entries()) {
    const block = value as Record<string, any>
    const start = { ...block, ...emptyContentFor(block.type) }
    values.push({ type: "content_block_start", index, content_block: start })

    if (block.type === "thinking") {
      values.push(
        { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } },
        { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } },
      )
    } else if (block.type === "text") {
      values.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } })
    } else {
      values.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } })
    }

    values.push({ type: "content_block_stop", index })
  }

  values.push(
    { type: "message_delta", delta: { stop_reason: response.stop_reason }, usage: response.usage },
    { type: "message_stop" },
  )
  return streamResponse(values)
}

// Rebuilds the content blocks a client assembles from the emitted events, and
// fails on any delta aimed at a block that was already closed.
const collectClientBlocks = (events: import("../../src/claude/types").ClaudeStreamEventData[]) => {
  const content: Record<string, any>[] = []
  const inputs = new Map<number, string>()
  const closed = new Set<number>()

  for (const event of events) {
    if (event.type === "content_block_start") {
      assert.equal(event.index, content.length)
      content.push(structuredClone(event.content_block))
    }

    if (event.type === "content_block_delta") {
      assert.equal(closed.has(event.index), false)
      const block = content[event.index]

      if (event.delta.type === "text_delta") {
        block.text += event.delta.text
      }

      if (event.delta.type === "thinking_delta") {
        block.thinking += event.delta.thinking
      }

      if (event.delta.type === "signature_delta") {
        block.signature = (block.signature ?? "") + event.delta.signature
      }

      if (event.delta.type === "input_json_delta") {
        inputs.set(event.index, (inputs.get(event.index) ?? "") + event.delta.partial_json)
      }
    }

    if (event.type === "content_block_stop") {
      closed.add(event.index)
    }
  }

  for (const [index, input] of inputs) {
    content[index].input = JSON.parse(input)
  }

  assert.equal(closed.size, content.length)
  return content
}

for (const sibling of [false, true]) {
  test(`native streamed search keeps exact signed history with sibling=${sibling}`, async () => {
    const content = [
      { type: "thinking", thinking: "", signature: "signed-search-prefix" },
      { type: "text", text: "Checking" },
      { type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "reference" }, cache_control: { type: "ephemeral" } },
      ...(sibling ? [{ type: "tool_use", id: "toolu_client", name: "Read", input: { file_path: "/fixture" } }] : []),
    ]
    const payload = {
      model: "claude-opus-5.5",
      max_tokens: 512,
      messages: [{ role: "user" as const, content: "Look up a reference." }],
      tools: [{ name: "WebSearch", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }],
    }
    const calls: Array<{ path: string; body: any }> = []
    const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

    await withRecordedTransport({
      fetch: async (request) => {
        calls.push({ path: request.path, body: JSON.parse(request.body!) })
        if (calls.length === 1) {
          return streamedNative(message(content, "tool_use"))
        }

        if (request.path === "/responses") {
          return Response.json({
            id: "resp_search",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Reference https://example.com/reference" }] }],
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        }

        return streamedNative(message([{ type: "thinking", thinking: "", signature: "signed-final-prefix" }, { type: "text", text: "Answer" }]))
      },
      refresh: async () => {},
    }, async () => {
      await handleNativeMessages(config, payload, { requestId: "streamed-search" }, async (event) => {
        emitted.push(event)
      })

      assert.equal(emitted.filter((event) => event.type === "message_start").length, 1)
      assert.equal(emitted.filter((event) => event.type === "message_stop").length, 1)

      // The client rebuilds the assistant turn from the stream and sends it back;
      // the relay must restore the exact signed blocks the decision carried.
      const reconstructed = collectClientBlocks(emitted)
      const nextContent = sibling ? [{ type: "tool_result", tool_use_id: "toolu_client", content: "Fixture" }] : "Continue"
      await createNativeMessages(config, {
        ...payload,
        messages: [...payload.messages, { role: "assistant", content: reconstructed } as never, { role: "user", content: nextContent } as never],
      }, { requestId: "streamed-next" })

      const nextRequest = calls.at(-1)!.body
      assert.deepEqual(nextRequest.messages[1].content, content)
      assert.equal(JSON.stringify(nextRequest.messages).includes("server_tool_use"), false)
      if (sibling) {
        assert.deepEqual(nextRequest.messages[2].content.map((block: any) => block.tool_use_id), ["toolu_search", "toolu_client"])
      } else {
        assert.deepEqual(nextRequest.messages.slice(0, calls[2].body.messages.length), calls[2].body.messages)
      }

      assert.equal(reconstructed[0].signature, "signed-search-prefix")
    })
  })
}

for (const stream of [false, true]) {
  for (const { name, queries, sibling } of [
    { name: "beside a client tool", queries: [{}], sibling: true },
    { name: "alone", queries: [{}], sibling: false },
    { name: "beside a real search", queries: [{ query: " " }, { query: "reference" }], sibling: false },
  ]) {
    test(`a native search call without a query goes back to the client, ${name} (${stream ? "SSE" : "JSON"})`, async () => {
      const decision = message([
        ...queries.map((input, index) => ({ type: "tool_use", id: `toolu_search_${index}`, name: "WebSearch", input })),
        ...(sibling ? [{ type: "tool_use", id: "toolu_client", name: "Bash", input: { command: "true" } }] : []),
      ], "tool_use")
      const payload = {
        model: "claude-opus-5.5",
        max_tokens: 512,
        messages: [{ role: "user" as const, content: "Look it up." }],
        tools: [{ name: "WebSearch", input_schema: { type: "object" } }, { name: "Bash", input_schema: { type: "object" } }],
      }
      const calls: Array<{ path: string; body: any }> = []
      const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

      await withRecordedTransport({
        fetch: async (request) => {
          calls.push({ path: request.path, body: JSON.parse(request.body!) })
          if (request.path === "/responses") {
            return Response.json({
              id: "resp_search",
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "Reference https://example.com/reference" }] }],
              usage: { input_tokens: 1, output_tokens: 1 },
            })
          }

          return stream ? streamedNative(decision) : Response.json(decision)
        },
        refresh: async () => {},
      }, async () => {
        const response = await handleNativeMessages(
          config,
          payload,
          { requestId: "search-without-query" },
          stream ? async (event) => {
            emitted.push(event)
          } : undefined,
        )
        const content: any[] = stream ? collectClientBlocks(emitted) : response!.content
        const stopReason = stream
          ? (emitted.find((event) => event.type === "message_delta") as any).delta.stop_reason
          : response!.stop_reason

        // The client answers these calls itself: it reports the missing query to the model.
        const clientCalls = content.filter((block) => block.type === "tool_use")
        assert.equal(stopReason, "tool_use")
        assert.deepEqual(clientCalls.map((block) => block.id), ["toolu_search_0", ...(sibling ? ["toolu_client"] : [])])
        assert.deepEqual(clientCalls[0].input, queries[0])

        // Only a call with a query reaches the search backend.
        const realSearches = queries.length - 1
        assert.equal(calls.filter((call) => call.path === "/responses").length, realSearches)
        assert.equal(content.filter((block) => block.type === "web_search_tool_result").length, realSearches)

        const results = clientCalls.map((block) => ({ type: "tool_result", tool_use_id: block.id, content: "Fixture" }))
        await createNativeMessages(config, {
          ...payload,
          messages: [...payload.messages, { role: "assistant", content }, { role: "user", content: results }],
        } as never, { requestId: "search-without-query-next" })

        const sent = calls.at(-1)!.body.messages
        assert.deepEqual(sent[1].content, decision.content)
        assert.deepEqual(
          sent[2].content.map((block: any) => block.tool_use_id).sort(),
          decision.content.map((block: any) => block.id).sort(),
        )
      })
    })
  }
}

test("a native search call without an ID is rejected, with or without a query", async () => {
  for (const input of [{}, { query: "reference" }]) {
    const payload = {
      model: "claude-opus-5.5",
      max_tokens: 512,
      messages: [{ role: "user" as const, content: "Look it up." }],
      tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
    }
    await withRecordedTransport({
      fetch: async () => Response.json(message([{ type: "tool_use", name: "WebSearch", input }], "tool_use")),
      refresh: async () => {},
    }, () => assert.rejects(handleNativeMessages(config, payload, { requestId: "search-without-id" }), /Invalid native search call/))
  }
})

test("native redacted thinking survives request and streamed response unchanged", async () => {
  const redacted = { type: "redacted_thinking", data: "opaque-fixture" }
  const emitted: import("../../src/claude/types").ClaudeStreamEventData[] = []

  await withRecordedTransport({
    fetch: async (request) => {
      const sent = JSON.parse(request.body!)
      assert.deepEqual(sent.messages[1].content[0], redacted)
      return streamResponse([
        { type: "message_start", message: message([], null as never) },
        { type: "content_block_start", index: 0, content_block: redacted },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
        { type: "message_stop" },
      ])
    },
    refresh: async () => {},
  }, () => handleNativeMessages(
    config,
    {
      model: "claude-opus-5.5",
      max_tokens: 32,
      messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: [redacted] } as never, { role: "user", content: "Continue" }],
    },
    { requestId: "redacted-thinking" },
    async (event) => {
      emitted.push(event)
    },
  ))

  assert.deepEqual(collectClientBlocks(emitted)[0], redacted)
})

test("native rejects a delta targeting an already closed content block", async () => {
  await withRecordedTransport({
    fetch: async () => streamResponse([
      { type: "message_start", message: message([], null as never) },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]),
    refresh: async () => {},
  }, () => assert.rejects(handleNativeMessages(
    config,
    { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Hello" }] },
    { requestId: "late" },
  )))
})

test("native runs every search of a turn and restores each from history", async () => {
  const history = [{ role: "user" as const, content: "Compare two references." }]
  const tool = { name: "WebSearch", input_schema: { type: "object", properties: { query: { type: "string" } } } }
  const decision = message([
    { type: "thinking", thinking: "", signature: "decision-signature" },
    { type: "tool_use", id: "toolu_first", name: "WebSearch", input: { query: "first" } },
    { type: "tool_use", id: "toolu_second", name: "WebSearch", input: { query: "second" } },
  ], "tool_use")
  const calls: Array<{ path: string; body: any }> = []

  await withRecordedTransport({
    fetch: async (request) => {
      const body = JSON.parse(request.body!)
      calls.push({ path: request.path, body })
      if (request.path === "/responses") {
        const query = JSON.stringify(body).includes("second") ? "second" : "first"
        return Response.json({
          id: `resp_${query}`,
          model: "gpt-test",
          status: "completed",
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{ type: "output_text", text: `Source https://example.com/${query}` }] },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }

      if (calls.filter((call) => call.path === "/v1/messages").length === 1) {
        return Response.json(decision)
      }

      return Response.json(message([{ type: "text", text: "Both answered." }]))
    },
    refresh: async () => {},
  }, async () => {
    const response = await handleNativeMessages(
      config,
      { model: "claude-opus-5.5", max_tokens: 512, messages: history, tools: [tool] },
      { requestId: "native-two-searches" },
    )
    assert(response)
    assert.equal(calls.filter((call) => call.path === "/responses").length, 2)
    assert.deepEqual(response.content.map((block) => block.type), [
      "thinking", "server_tool_use", "server_tool_use", "web_search_tool_result", "web_search_tool_result", "text",
    ])
    assert.equal(response.usage.server_tool_use?.web_search_requests, 2)

    const final = calls.at(-1)!.body.messages
    assert.deepEqual(final[1].content, decision.content)
    assert.deepEqual(final[2].content.map((block: any) => block.tool_use_id), ["toolu_first", "toolu_second"])

    await createNativeMessages(config, {
      model: "claude-opus-5.5",
      max_tokens: 512,
      messages: [...history, { role: "assistant", content: response.content }, { role: "user", content: "Continue" }],
      tools: [tool],
    }, { requestId: "native-two-searches-next" })

    const next = calls.at(-1)!.body.messages
    assert.deepEqual(next.slice(0, final.length), final)
    assert.equal(JSON.stringify(next).includes("server_tool_use"), false)
  })
})

test("native forwards mid-conversation tool changes and their betas unchanged", async () => {
  const definition = { name: "EnterWorktree", description: "Create a git worktree.", input_schema: { type: "object", properties: {} } }
  const tools = [
    { name: "Read", description: "Read a file.", input_schema: { type: "object", properties: {} } },
    { name: "LSP", description: "Language server.", input_schema: { type: "object", properties: {} }, defer_loading: true },
  ]
  const messages = [
    { role: "user", content: "Hello" },
    {
      role: "system",
      content: [
        { type: "text", text: "EnterWorktree is now available." },
        { type: "tool_addition", tool: { type: "tool_definition", definition } },
        { type: "tool_addition", tool: { type: "tool_reference", name: "LSP" } },
      ],
    },
    { role: "assistant", content: "OK" },
    { role: "user", content: "Continue" },
    { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "LSP" } }] },
  ]
  const betas = "mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15"
  const payload = { model: "claude-opus-5.5", max_tokens: 32, tools, messages }
  const original = structuredClone(payload)
  let sent: { messages: unknown, tools: unknown } | undefined

  await withRecordedTransport({
    fetch: async (request) => {
      assert.equal(request.path, "/v1/messages")
      assert.equal(new Headers(request.headers).get("anthropic-beta"), betas)
      sent = JSON.parse(request.body!)
      return Response.json(message([{ type: "text", text: "OK" }]))
    },
    refresh: async () => {
      throw new Error("Unexpected refresh")
    },
  }, () => handleNativeMessages(
    config,
    payload as never,
    { requestId: "native-tool-changes", headers: new Headers({ "anthropic-beta": betas }) },
  ))

  assert.deepEqual(sent?.messages, original.messages)
  assert.deepEqual(sent?.tools, original.tools)
  assert.deepEqual(payload, original)
})

// A client tool that only shares a search name is the client's: the relay must not run it.
const nativeSearchTool = { name: "WebSearch", input_schema: { type: "object" } }
const clientNamedSearchTool = { name: "web_search", description: "A client tool.", input_schema: { type: "object", properties: {} } }
const inlineClientSearch = {
  role: "system" as const,
  content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: clientNamedSearchTool } }],
}

for (const placement of ["top-level", "inline"] as const) {
  test(`native returns a call to a ${placement} client tool named web_search to the client`, async () => {
    const paths: Array<string> = []
    const decision = message([
      { type: "tool_use", id: "toolu_client_search", name: "web_search", input: { query: "reference" } },
    ], "tool_use")
    const payload = {
      model: "claude-opus-5.5",
      max_tokens: 512,
      tools: placement === "top-level" ? [nativeSearchTool, clientNamedSearchTool] : [nativeSearchTool],
      messages: placement === "top-level"
        ? [{ role: "user" as const, content: "Look it up." }]
        : [{ role: "user" as const, content: "Look it up." }, inlineClientSearch],
    }

    const response = await withRecordedTransport({
      fetch: async (request) => {
        paths.push(request.path)
        return Response.json(decision)
      },
      refresh: async () => {},
    }, () => handleNativeMessages(config, payload as never, { requestId: `client-search-${placement}` }))

    assert.deepEqual(paths, ["/v1/messages"])
    assert.equal(response?.stop_reason, "tool_use")
    assert.deepEqual(response?.content.map((block: any) => [block.type, block.name]), [["tool_use", "web_search"]])
  })
}

test("native accepts a tool_choice naming a client tool that shares a search name", async () => {
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    tools: [nativeSearchTool, clientNamedSearchTool],
    tool_choice: { type: "tool", name: "web_search" },
    messages: [{ role: "user" as const, content: "Look it up." }],
  }

  const response = await withRecordedTransport({
    fetch: async () => Response.json(message([{ type: "text", text: "OK" }])),
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "client-search-choice" }))
  assert.equal(response?.stop_reason, "end_turn")

  // A choice naming the real search tool is still refused.
  await assert.rejects(
    withRecordedTransport({ fetch: async () => Response.json(message([])), refresh: async () => {} },
      () => handleNativeMessages(config, { ...payload, tool_choice: { type: "tool", name: "WebSearch" } } as never, { requestId: "search-choice" })),
    /Native bridge-managed WebSearch requires automatic tool choice/,
  )
})

test("an inline WebSearch alone does not start a native search", async () => {
  const paths: Array<string> = []
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user" as const, content: "Look it up." },
      { role: "system" as const, content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: nativeSearchTool } }] },
    ],
  }

  const response = await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      return Response.json(message([{ type: "tool_use", id: "toolu_inline_search", name: "WebSearch", input: { query: "reference" } }], "tool_use"))
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "inline-search" }))

  assert.deepEqual(paths, ["/v1/messages"])
  assert.deepEqual(response?.content.map((block: any) => block.type), ["tool_use"])
})

test("after a real search, a follow-up call to the client web_search reaches the client", async () => {
  const paths: Array<string> = []
  const decision = message([{ type: "tool_use", id: "toolu_search", name: "WebSearch", input: { query: "reference" } }], "tool_use")
  const followUp = message([{ type: "tool_use", id: "toolu_client_search", name: "web_search", input: { query: "more" } }], "tool_use")
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    tools: [nativeSearchTool, clientNamedSearchTool],
    messages: [{ role: "user" as const, content: "Look it up." }],
  }

  const response = await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      if (request.path === "/responses") {
        return Response.json({ id: "resp_search", model: "gpt-test", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Reference https://example.com/reference" }] }], usage: { input_tokens: 1, output_tokens: 1 } })
      }

      return Response.json(paths.filter((path) => path === "/v1/messages").length === 1 ? decision : followUp)
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "follow-up-client-search" }))

  assert.deepEqual(paths, ["/v1/messages", "/responses", "/v1/messages"])
  assert.equal(response?.content.at(-1)?.type, "tool_use")
  assert.equal((response?.content.at(-1) as { name?: string }).name, "web_search")
})

test("an inline WebSearch beside a top-level server web_search keeps WebSearch bridged with that tool's quota", async () => {
  const paths: Array<string> = []
  const serverSearchTool = { name: "web_search", type: "web_search_20250305", max_uses: 1 }
  const decision = message([
    { type: "tool_use", id: "toolu_one", name: "WebSearch", input: { query: "one" } },
    { type: "tool_use", id: "toolu_two", name: "WebSearch", input: { query: "two" } },
  ], "tool_use")
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    tools: [serverSearchTool],
    messages: [
      { role: "user" as const, content: "Look it up." },
      { role: "system" as const, content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: nativeSearchTool } }] },
    ],
  }

  const response = await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      if (request.path === "/responses") {
        return Response.json({ id: "resp_search", model: "gpt-test", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } })
      }

      return Response.json(paths.filter((path) => path === "/v1/messages").length === 1 ? decision : message([{ type: "text", text: "Done." }]))
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "inline-websearch-beside-server" }))

  // WebSearch resolves to the declared server tool, so its max_uses of 1 runs one retrieval.
  assert.deepEqual(paths.filter((path) => path === "/responses").length, 1)
  assert.ok(response?.content.some((block: any) => block.type === "server_tool_use"))
})

test("a client web_search defined after the server web_search is removed keeps its own calls", async () => {
  const paths: Array<string> = []
  const serverSearchTool = { name: "web_search", type: "web_search_20250305" }
  const payload = {
    model: "claude-opus-5.5",
    max_tokens: 512,
    tools: [serverSearchTool, { name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user" as const, content: "Hi." },
      { role: "system" as const, content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "web_search" } }] },
      { role: "assistant" as const, content: "OK" },
      { role: "user" as const, content: "Look it up." },
      inlineClientSearch,
    ],
  }
  const call = message([{ type: "tool_use", id: "toolu_client_search", name: "web_search", input: { query: "reference" } }], "tool_use")

  const response = await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      return Response.json(call)
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, payload as never, { requestId: "redefined-client-search" }))

  assert.deepEqual(paths, ["/v1/messages"])
  assert.deepEqual(response?.content.map((block: any) => [block.type, block.name]), [["tool_use", "web_search"]])

  // A tool_choice naming the client replacement is accepted too.
  const pinned = await withRecordedTransport({
    fetch: async () => Response.json(message([{ type: "text", text: "OK" }])),
    refresh: async () => {},
  }, () => handleNativeMessages(config, { ...payload, tool_choice: { type: "tool", name: "web_search" } } as never, { requestId: "redefined-client-choice" }))
  assert.equal(pinned?.stop_reason, "end_turn")
})

test("native search history replays after the client drops a block before the search", async () => {
  // The marker records search position 2 and result position 3 as the relay streamed them.
  // The client saved the turn without one earlier block, so both moved up by one.
  const id = "srvtoolu_relay_" + Buffer.from(JSON.stringify(["toolu_prior", "WebSearch", 3, 2])).toString("base64url")
  const payload = {
    model: "claude-opus-5.5", max_tokens: 32,
    tools: [{ name: "WebSearch", input_schema: { type: "object" } }, { name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "Look it up." },
      { role: "assistant", content: [
        { type: "thinking", thinking: "", signature: "fixture-signature" },
        { type: "server_tool_use", id, name: "web_search", input: { query: "earlier" } },
        { type: "web_search_tool_result", tool_use_id: id, content: [] },
        { type: "tool_use", id: "toolu_read", name: "Read", input: { path: "a" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "file" }] },
    ],
  }
  let sent: any

  await withRecordedTransport({
    fetch: async (request) => {
      sent = JSON.parse(request.body!)
      return Response.json(message([{ type: "text", text: "Done." }]))
    },
    refresh: async () => {},
  }, () => createNativeMessages(config, payload as never, { requestId: "native-dropped-block" }))

  assert.deepEqual(sent.messages.map((turn: any) => turn.role), ["user", "assistant", "user", "assistant", "user"])
  assert.deepEqual(sent.messages[1].content.map((block: any) => [block.type, block.id]), [
    ["thinking", undefined], ["tool_use", "toolu_prior"],
  ])
  assert.deepEqual(sent.messages[2].content.map((block: any) => block.tool_use_id), ["toolu_prior"])
  assert.deepEqual(sent.messages[3].content.map((block: any) => block.id), ["toolu_read"])
  assert.equal(JSON.stringify(sent.messages).includes("server_tool_use"), false)
})

test("native search history still rejects a result that is missing or out of order", async () => {
  const marker = (toolId: string) => "srvtoolu_relay_" + Buffer.from(JSON.stringify([toolId, "WebSearch", 2, 0])).toString("base64url")
  const first = marker("toolu_first")
  const second = marker("toolu_second")
  const histories = [
    [{ type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } }],
    [
      { type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } },
      { type: "server_tool_use", id: second, name: "web_search", input: { query: "b" } },
      { type: "web_search_tool_result", tool_use_id: second, content: [] },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
    ],
    [
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
      { type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } },
    ],
    [
      { type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
    ],
    [
      { type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } },
      { type: "web_search_tool_result", tool_use_id: second, content: [] },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
    ],
    [
      { type: "server_tool_use", id: first, name: "web_search", input: { query: "a" } },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
      { type: "web_search_tool_result", tool_use_id: second, content: [] },
    ],
    [
      { type: "text", text: "Both searches were dropped." },
      { type: "web_search_tool_result", tool_use_id: first, content: [] },
    ],
  ]

  const userTurn = [{ type: "web_search_tool_result", tool_use_id: first, content: [] }]
  for (const [role, content] of [...histories.map((history) => ["assistant", history] as const), ["user", userTurn] as const]) {
    await assert.rejects(
      withRecordedTransport({
        fetch: async () => Response.json(message([{ type: "text", text: "unreachable" }])),
        refresh: async () => {},
      }, () => createNativeMessages(config, {
        model: "claude-opus-5.5", max_tokens: 32,
        tools: [{ name: "WebSearch", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: "Look it up." }, { role, content }, { role: "user", content: "Next" }],
      } as never, { requestId: "native-bad-history" })),
      (error: Error) => /bridge (search history|decision boundary)/.test(error.message),
    )
  }
})

for (const client of ["claude", "codex"] as const) {
  test(`streamed tool arguments reach a ${client} client exactly as Copilot sent them`, async () => {
    // Parsing this would round the number and drop the spaces.
    const text = '{ "id": 9007199254740993, "rate": 1.0 }'
    const received: string[] = []
    await withRecordedTransport({
      fetch: async () => streamResponse([
        { type: "message_start", message: { ...message([]), stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_big", name: "read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: text.slice(0, 9) } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: text.slice(9) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]),
      refresh: async () => {},
    }, () => handleNativeMessages(
      config,
      { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Read" }] },
      { requestId: "exact-arguments", client },
      async (event) => {
        if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
          received.push(event.delta.partial_json)
        }
      },
    ))
    assert.equal(received.join(""), text)
  })
}

// Runs one search whose request to Copilot fails, and returns the paths sent and Claude's reply.
const withFailingSearch = async (fail: () => never, signal?: AbortSignal) => {
  const paths: string[] = []
  const reply = await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      if (request.path === "/responses") {
        return fail()
      }

      return Response.json(paths.length === 1
        ? message([{ type: "tool_use", id: "toolu_lost", name: "web_search", input: { query: "relay" } }], "tool_use")
        : message([{ type: "text", text: "I could not search." }]))
    },
    refresh: async () => {},
  }, () => handleNativeMessages(config, {
    model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Search" }],
    tools: [{ type: "web_search_20250305", name: "web_search" }],
  } as never, { requestId: "10000000-0000-4000-8000-000000000001", client: "codex", signal }))
  return { paths, reply }
}

for (const [failure, error] of [
  ["a connection reset", Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })],
  ["a timeout", new DOMException("Timed out", "TimeoutError")],
] as const) {
  test(`${failure} during a search is a failed search, and Claude still answers`, { timeout: 10_000 }, async () => {
    const { paths, reply } = await withFailingSearch(() => {
      throw error
    })
    assert.equal(paths.at(-1), "/v1/messages")
    const blocks = reply!.content as Array<Record<string, any>>
    assert.deepEqual(blocks.map((block) => block.type), ["server_tool_use", "web_search_tool_result", "text"])
    assert.equal(blocks[1].content.error_code, "unavailable")
  })
}

test("a client that cancels during a search ends the request, with no answer pass", async () => {
  const controller = new AbortController()
  let paths = 0
  await assert.rejects(withFailingSearch(() => {
    paths++
    controller.abort()
    throw controller.signal.reason
  }, controller.signal), /cancelled/)
  assert.equal(paths, 1)
})

const settled = () => new Promise((resolve) => setImmediate(resolve))

test("a stream of native events pings every 30 seconds while a tool call is held", { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const held = [
    { type: "message_start", message: { ...message([]), stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_long", name: "write", input: {} } },
  ]
  // The reply stays open after the tool call starts.
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode(held.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""))),
  })
  const events = await withRecordedTransport({
    fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    refresh: async () => {},
  }, () => streamNativeMessages(
    config,
    { model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Write" }] },
    { requestId: "native-ping", client: "codex" },
  ))
  assert.equal((await events.next()).value?.type, "message_start")

  for (let quiet = 0; quiet < 2; quiet++) {
    const next = events.next()
    await settled()
    t.mock.timers.tick(30_000)
    assert.equal((await next).value?.type, "ping")
  }

  await events.return(undefined)
})

test("a reader that leaves a stream of native events gets no follow-up request sent for it", { timeout: 10_000 }, async () => {
  const paths: string[] = []
  await withRecordedTransport({
    fetch: async (request) => {
      paths.push(request.path)
      return request.path === "/responses"
        ? Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "https://example.com/a" }] }] })
        : Response.json(message([{ type: "tool_use", id: "toolu_left", name: "web_search", input: { query: "relay" } }], "tool_use"))
    },
    refresh: async () => {},
  }, async () => {
    const events = await streamNativeMessages(config, {
      model: "claude-opus-5.5", max_tokens: 32, messages: [{ role: "user", content: "Search" }],
      tools: [{ type: "web_search_20250305", name: "web_search" }],
    } as never, { requestId: "native-left", client: "codex" })
    assert.equal((await events.next()).value?.type, "message_start")
    await events.return(undefined)
    for (let turn = 0; turn < 20; turn++) {
      await settled()
    }
  })
  assert.equal(paths.filter((sent) => sent === "/v1/messages").length, 1)
})

import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import type { ClaudeMessagesPayload } from "../../src/claude/types"
import {
  describeThinkingReplay,
  translateToClaude,
  translateToOpenAI,
} from "../../src/claude/translate"
import type { ChatCompletionResponse } from "../../src/copilot/types"
import { runtimeState } from "../../src/lib/state"

// The [1m] identity comes from each model's catalog window, so these runs record one.
const useWindows = (t: TestContext, windows: Record<string, number>): void => {
  runtimeState.upstreamBaseUrl = "https://fixture.invalid"
  runtimeState.modelCatalog = {
    baseUrl: "https://fixture.invalid",
    models: new Map(Object.entries(windows).map(([id, window]) => [
      id,
      { limits: { max_context_window_tokens: window, max_prompt_tokens: 1000, max_output_tokens: 1000 } },
    ])),
  }
  t.after(() => {
    delete runtimeState.modelCatalog
    delete runtimeState.upstreamBaseUrl
  })
}

const createChatResponse = (model: string): ChatCompletionResponse => ({
  id: "chat_test",
  created: 1,
  model,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "OK" },
      finish_reason: "stop",
    },
  ],
  usage: {
    prompt_tokens: 1,
    completion_tokens: 1,
    total_tokens: 2,
  },
})

test("Opus Chat replays visible answers and prefills without turning thinking into speech", () => {
  const thinking = { type: "thinking" as const, thinking: "private", cache_control: { type: "ephemeral" } }
  const payload: ClaudeMessagesPayload = {
    model: "claude-opus-5.5",
    max_tokens: 16,
    messages: [
      { role: "user", content: "start" },
      { role: "assistant", content: [thinking, { type: "text", text: "  " }] },
      { role: "user", content: "next" },
      { role: "assistant", content: [{ type: "text", text: "one" }, thinking, { type: "text", text: "two" }] },
      { role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }] },
      { role: "user", content: "continue" },
      { role: "assistant", content: [thinking, { type: "text", text: "prefix " }] },
    ],
  }
  const chat = { endpoint: "/chat/completions" as const, upstreamModel: "CLAUDE-OPUS-5.5[1m]" }
  const { messages } = translateToOpenAI(payload, undefined, undefined, chat)

  assert.deepEqual(messages.map((message) => message.content), [
    "start", "next", "one\n\ntwo", "continue", "prefix", "Continue the assistant response from the previous assistant message.",
  ])
  assert.deepEqual(messages[0]?.copilot_cache_control, { type: "ephemeral" })
  assert.deepEqual(messages[2]?.copilot_cache_control, { type: "ephemeral" })

  for (const options of [
    { ...chat, upstreamModel: "claude-opus-4.8" },
    { endpoint: "/responses" as const },
    { endpoint: "/v1/messages" as const },
  ]) {
    const other = translateToOpenAI(payload, undefined, undefined, options)
    assert.equal(other.messages[3]?.content, "one\n\nprivate\n\ntwo")
  }
})

test("Opus Chat does not turn a final thinking block into a continuation request", () => {
  const { messages } = translateToOpenAI({
    model: "claude-opus-5.5",
    max_tokens: 16,
    messages: [
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "thinking", thinking: "private" }] },
    ],
  }, undefined, undefined, { endpoint: "/chat/completions" })

  assert.deepEqual(messages, [{ role: "user", content: "start" }])
})

test("filtered chat output is a refusal, not normal completion", () => {
  const response = createChatResponse("test-model")
  response.choices[0]!.finish_reason = "content_filter"

  assert.equal(translateToClaude(response).stop_reason, "refusal")
})

test("describeThinkingReplay counts earlier thinking and says how each route sends it", () => {
  const notice = "<system-reminder>\nYour response above was stopped by a safety classifier — this is not a tool or API error.\n</system-reminder>"
  const messages = [
    { role: "user", content: "start" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "" },
        { type: "text", text: "Hi" },
        { type: "tool_use", id: "t1", name: "Read", input: {} },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: notice }] },
    {
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "opaque" },
        { type: "thinking", thinking: "more", signature: "sig" },
        { type: "text", text: "Done" },
      ],
    },
    { role: "user", content: "Your response above was stopped by a safety classifier — this is not a tool or API error." },
  ] as ClaudeMessagesPayload["messages"]
  const counts = { thinking_history: 3, thinking_unsigned: 1, assistant_text_chars: 6, prior_refusals: 2 }

  assert.deepEqual(describeThinkingReplay(messages, "/chat/completions", "claude-opus-5.5"), { ...counts, thinking_replay: "omitted", thinking_replay_chars: 0 })
  assert.deepEqual(describeThinkingReplay(messages, "/chat/completions", "claude-opus-4.8"), { ...counts, thinking_replay: "text", thinking_replay_chars: 8 })
  assert.deepEqual(describeThinkingReplay(messages, "/responses", "claude-opus-5.5"), { ...counts, thinking_replay: "text", thinking_replay_chars: 8 })
  assert.deepEqual(describeThinkingReplay(messages, "/v1/messages", "claude-opus-5.5"), { ...counts, thinking_replay: "blocks", thinking_replay_chars: 0 })
  assert.deepEqual(describeThinkingReplay([{ role: "user", content: "hi" }], "/chat/completions", "claude-opus-4.8"), {
    thinking_history: 0, thinking_unsigned: 0, assistant_text_chars: 0, prior_refusals: 0, thinking_replay: "none", thinking_replay_chars: 0,
  })

  // "text" means the translator folded exactly that thinking into assistant content.
  const assistantText = (model: string) => translateToOpenAI({ model, max_tokens: 16, messages }, undefined, undefined, { endpoint: "/chat/completions", upstreamModel: model })
    .messages.filter((message) => message.role === "assistant").map((message) => message.content).join("")
  assert.match(assistantText("claude-opus-4.8"), /plan[\s\S]*more/)
  assert.doesNotMatch(assistantText("claude-opus-5.5"), /plan|more/)
})

test("describeThinkingReplay counts malformed blocks as empty instead of throwing", () => {
  const messages = [
    { role: "assistant", content: [{ type: "thinking", thinking: null, signature: 5 }, { type: "text", text: 7 }, null] },
    { role: "user", content: [{ type: "text" }, "loose"] },
    null,
  ] as unknown as ClaudeMessagesPayload["messages"]

  assert.deepEqual(describeThinkingReplay(messages, "/chat/completions", "claude-opus-4.8"), {
    thinking_history: 1, thinking_unsigned: 1, assistant_text_chars: 0, prior_refusals: 0, thinking_replay: "text", thinking_replay_chars: 0,
  })
})

// Why: completed Copilot responses carry canonical upstream IDs. Claude Code
// must receive the client-facing context identity without rewriting unrelated
// model names.
test("normalizes completed response model metadata for Claude", (t) => {
  useWindows(t, { "gpt-6-astra": 1_000_000, "gpt-5.6-sol": 1_050_000 })
  assert.equal(
    translateToClaude(createChatResponse("gpt-6-astra")).model,
    "gpt-6-astra[1m]",
  )
  assert.equal(
    translateToClaude(createChatResponse("gpt-5.6-sol")).model,
    "gpt-5.6-sol[1m]",
  )
  assert.equal(
    translateToClaude(createChatResponse("claude-opus-4.8")).model,
    "claude-opus-4.8",
  )
})

// Why: Claude supports final assistant prefill, but GitHub Copilot rejects
// conversations ending with assistant content, so the bridge must preserve the
// prefix while making the upstream conversation end with a user turn.
test("normalizes final assistant prefill before sending upstream", () => {
  const payload = translateToOpenAI({
    max_tokens: 16,
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "partial answer  \n" },
    ],
    model: "claude-opus-5.5",
  })

  assert.equal(payload.messages.at(-2)?.role, "assistant")
  assert.equal(payload.messages.at(-2)?.content, "partial answer")
  assert.equal(payload.messages.at(-1)?.role, "user")
})

// Why: normal assistant turns in the middle of history are valid context and
// must not be rewritten as prefill.
test("keeps non-final assistant history unchanged", () => {
  const payload = translateToOpenAI({
    max_tokens: 16,
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "historical answer  " },
      { role: "user", content: "continue" },
    ],
    model: "claude-opus-5.5",
  })

  assert.equal(payload.messages[1]?.role, "assistant")
  assert.equal(payload.messages[1]?.content, "historical answer  ")
  assert.equal(payload.messages.at(-1)?.role, "user")
})

// Why: an empty final assistant prefill has no useful prefix to preserve and
// would be rejected upstream if left as the last message.
test("drops empty final assistant prefill", () => {
  const payload = translateToOpenAI({
    max_tokens: 16,
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "   \n" },
    ],
    model: "claude-opus-5.5",
  })

  assert.equal(payload.messages.length, 1)
  assert.equal(payload.messages.at(-1)?.role, "user")
})

// Why: the relay synthesizes web-search blocks with `encrypted_content: ""`,
// because valid values are Anthropic-signed and cannot be minted locally.
// Anthropic rejects a replayed search block whose encrypted_content is missing
// or modified with a 400. That is safe here only because these blocks are
// dropped before going upstream — Claude Code replays them in assistant history
// once a search turn can continue. If a future change forwards them instead,
// this test should fail loudly rather than produce unexplained 400s.
test("drops synthesized web-search blocks from replayed assistant history", () => {
  const payload = translateToOpenAI({
    max_tokens: 16,
    messages: [
      { role: "user", content: "compare rust async runtimes" },
      {
        role: "assistant",
        content: [
          {
            type: "server_tool_use",
            id: "srvtoolu_1",
            name: "web_search",
            input: { query: "rust async runtimes" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_1",
            content: [
              {
                type: "web_search_result",
                title: "Tokio",
                url: "https://tokio.rs",
                encrypted_content: "",
                page_age: null,
              },
            ],
          },
          { type: "text", text: "Tokio is the most widely used." },
        ],
      },
      { role: "user", content: "now write that to a file" },
    ],
    model: "claude-opus-5.5",
  })

  const serialized = JSON.stringify(payload.messages)

  assert.equal(serialized.includes("server_tool_use"), false)
  assert.equal(serialized.includes("web_search_tool_result"), false)
  assert.equal(serialized.includes("encrypted_content"), false)
  assert.equal(payload.messages.at(-2)?.content, "Tokio is the most widely used.")
})

// Upstream sends `arguments: ""` for zero-parameter tools (e.g.
// mcp__playwright__browser_close). That is `{}`, not a 500.
const toolCallResponse = (argumentsText: string): ChatCompletionResponse => {
  const response = createChatResponse("test-model")
  response.choices[0] = {
    index: 0,
    message: {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "call_1",
        type: "function",
        function: { name: "noop", arguments: argumentsText }
      }],
    },
    finish_reason: "tool_calls",
  }

  return response
}

for (const argumentsText of ["", "   ", "\n"]) {
  test(`blank tool arguments ${JSON.stringify(argumentsText)} translate to an empty input object`, () => {
    const result = translateToClaude(toolCallResponse(argumentsText))

    assert.equal(result.stop_reason, "tool_use")
    assert.deepEqual(
      result.content.filter((block) => block.type === "tool_use"),
      [{ type: "tool_use", id: "call_1", name: "noop", input: {} }]
    )
  })
}

test("tool arguments with content still parse as before", () => {
  const result = translateToClaude(toolCallResponse('{"text":"hi"}'))

  assert.deepEqual(
    result.content.find((block) => block.type === "tool_use"),
    { type: "tool_use", id: "call_1", name: "noop", input: { text: "hi" } }
  )
})

for (const [argumentsText, reason] of [
  ["{\"text\":", "is not valid JSON"],
  ["[1]", "is not a JSON object"],
  ["null", "is not a JSON object"]
] as const) {
  test(`invalid tool arguments ${argumentsText} map to a 502 naming the tool`, async () => {
    const { UpstreamToolInputError } = await import("../../src/claude/utils")

    let caught: unknown
    try {
      translateToClaude(toolCallResponse(argumentsText))
    } catch (error) {
      caught = error
    }

    assert.ok(caught instanceof UpstreamToolInputError)
    assert.equal(caught.message, `Upstream returned tool input for "noop" that ${reason}.`)
    assert.equal(caught.response.status, 502)

    const body = await caught.response.json() as { error: { type: string; message: string } }
    assert.equal(body.error.type, "api_error")
    assert.equal(body.error.message, caught.message)
    assert.ok(!caught.message.includes(argumentsText), "argument text must not be echoed")
  })
}

test("translateToOpenAI sends the admitted model instead of routing the payload's name again", () => {
  runtimeState.modelRouting = { models: ["gpt-6.2-astra", "claude-opus-5.5"] }
  try {
    const payload = translateToOpenAI(
      { model: "claude-opus-5.5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      undefined,
      undefined,
      { upstreamModel: "gpt-6.2-astra" },
    )

    assert.equal(payload.model, "gpt-6.2-astra")
  } finally {
    delete runtimeState.modelRouting
  }
})

import test from "node:test"
import assert from "node:assert/strict"

import {
  buildResponsesRequestPayload,
  translateResponsesToChatCompletion,
} from "../../src/copilot/responses"
import type { ChatCompletionsPayload } from "../../src/copilot/types"

for (const status of ["failed", "cancelled", "queued", "in_progress", "unknown"]) {
  test(`Responses ${status} cannot become a completed chat answer`, () => {
    assert.throws(() => translateResponsesToChatCompletion({
      id: "resp_failed", model: "gpt-6-astra", created_at: 1, status,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial answer" }] }],
    }), /did not complete/)
  })
}

test("Responses incomplete output keeps budget exhaustion and filtering distinct", () => {
  for (const [reason, expected] of [["max_output_tokens", "length"], ["content_filter", "content_filter"]]) {
    const result = translateResponsesToChatCompletion({
      id: "resp_partial", model: "gpt-6-astra", created_at: 1, status: "incomplete",
      incomplete_details: { reason },
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial answer" }] }],
    })

    assert.equal(result.choices[0]?.finish_reason, expected)
  }

  assert.throws(() => translateResponsesToChatCompletion({
    id: "resp_partial", model: "gpt-6-astra", created_at: 1, status: "incomplete", output: [],
  }), /response incomplete/)
})

const basePayload = (
  overrides: Partial<ChatCompletionsPayload> = {},
): ChatCompletionsPayload => ({
  model: "gpt-5.5",
  messages: [
    { role: "system", content: "You are a helpful senior engineer." },
    { role: "user", content: "Reply OK" },
  ],
  ...overrides,
})

for (const model of ["gpt-5.5", "gpt-5.6-sol", "gpt-6-astra"]) {
  test(`${model} keeps session cache keys stable across turns and effort changes`, () => {
    const first = buildResponsesRequestPayload(basePayload({ model, user: "session-AAA" }), "low")
    const next = buildResponsesRequestPayload(basePayload({
      model,
      user: "session-AAA",
      messages: [
        ...basePayload().messages,
        { role: "assistant", content: "OK" },
        { role: "user", content: "Reply again." },
      ],
    }), "max")
    const other = buildResponsesRequestPayload(basePayload({ model, user: "session-BBB" }), "low")

    assert.match(first.prompt_cache_key ?? "", /^cr-[a-f0-9]{32}$/)
    assert.equal(first.prompt_cache_key, next.prompt_cache_key)
    assert.notEqual(first.prompt_cache_key, other.prompt_cache_key)
    assert.equal(first.model, model)
    assert.deepEqual(next.reasoning, { effort: "max" })
  })

  test(`${model} derives the fallback key from the system prompt`, () => {
    const first = buildResponsesRequestPayload(basePayload({ model }), "low")
    const same = buildResponsesRequestPayload(basePayload({ model }), "low")
    const different = buildResponsesRequestPayload(basePayload({
      model,
      messages: [{ role: "system", content: "A different system prompt." }],
    }), "low")

    assert.match(first.prompt_cache_key ?? "", /^cr-sys-[a-f0-9]{32}$/)
    assert.equal(first.prompt_cache_key, same.prompt_cache_key)
    assert.notEqual(first.prompt_cache_key, different.prompt_cache_key)
  })
}

test("translated Responses hashes the full session ID independently of the limited wire user", () => {
  const shared = "x".repeat(64)
  const keys = new Set<string | null | undefined>()
  for (const model of ["claude-opus-5.5", "gpt-6.2-astra", "gemini-4-neon", "grok-4.7", "future-catalog-model"]) {
    const request = (suffix: string) => buildResponsesRequestPayload(basePayload({ model, user: shared + suffix }), "low")
    const first = request("-first")
    const second = request("-second")
    assert.equal(first.user, shared)
    assert.equal(second.user, shared)
    assert.match(first.prompt_cache_key ?? "", /^cr-[a-f0-9]{32}$/)
    assert.notEqual(first.prompt_cache_key, second.prompt_cache_key, model)
    assert.equal(first.prompt_cache_key, request("-first").prompt_cache_key)
    keys.add(first.prompt_cache_key)
  }

  assert.equal(keys.size, 1)
})

test("session cache keys do not encode the upstream model", () => {
  const keys = ["gpt-5.5", "gpt-5.6-sol", "gpt-6-astra"].map((model) =>
    buildResponsesRequestPayload(basePayload({ model, user: "session-AAA" }), "low").prompt_cache_key,
  )

  assert.equal(new Set(keys).size, 1)
  assert.match(keys[0] ?? "", /^cr-[a-f0-9]{32}$/)
})

test("omits a cache key without a user identifier or system prompt", () => {
  const payload = buildResponsesRequestPayload(basePayload({
    model: "gpt-6-astra",
    messages: [{ role: "user", content: "Reply OK" }],
  }), "low")

  assert.equal(payload.prompt_cache_key, undefined)
})

// Why: the Responses API expects reasoning effort nested as reasoning.effort,
// not the flat chat-completions reasoning_effort field. The newest "max" tier in
// particular must survive this translation so gpt-5.6 requests actually reason at
// the configured effort upstream.
test("maps reasoning effort into the nested reasoning.effort field", () => {
  for (const effort of ["none", "low", "medium", "high", "xhigh", "max"] as const) {
    const payload = buildResponsesRequestPayload(basePayload(), effort)
    assert.deepEqual(payload.reasoning, { effort })
  }
})

// Why: when no effort is resolved the relay must omit the reasoning field
// entirely rather than send reasoning: { effort: undefined }, which Copilot
// would reject.
test("omits reasoning when effort is undefined", () => {
  const payload = buildResponsesRequestPayload(basePayload(), undefined)

  assert.equal(payload.reasoning, undefined)
})

test("Responses function tools explicitly preserve optional argument schemas", () => {
  const tools: NonNullable<ChatCompletionsPayload["tools"]> = [
    {
      type: "function",
      function: {
        name: "Agent",
        parameters: {
          type: "object",
          properties: {
            description: { type: "string" },
            prompt: { type: "string" },
            isolation: { type: "string", enum: ["worktree", "remote"] },
          },
          required: ["description", "prompt"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "Read",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string" },
            pages: { type: "string" },
            options: {
              type: "object",
              properties: { encoding: { type: "string", enum: ["utf8"] } },
              additionalProperties: false,
            },
          },
          required: ["file_path"],
          additionalProperties: true,
        },
      },
    },
  ]
  const original = structuredClone(tools)
  const request = JSON.parse(JSON.stringify(
    buildResponsesRequestPayload(basePayload({ tools }), "low"),
  ))

  assert.deepEqual(request.tools, original.map((tool) => ({
    type: "function",
    name: tool.function.name,
    parameters: tool.function.parameters,
    strict: false,
  })))
  assert.deepEqual(tools, original)
  assert.equal("strict" in request, false)
})

test("Responses requests without tools do not add strictness or tools", () => {
  const request = JSON.parse(JSON.stringify(buildResponsesRequestPayload(basePayload(), "low")))

  assert.equal("tools" in request, false)
  assert.equal("strict" in request, false)
})

test("a max_tokens below Copilot's minimum of 16 is raised to 16 on /responses", () => {
  const base: ChatCompletionsPayload = { model: "gpt-6-astra", messages: [{ role: "user", content: "hi" }] }

  assert.equal(buildResponsesRequestPayload({ ...base, max_tokens: 1 }, undefined).max_output_tokens, 16)
  assert.equal(buildResponsesRequestPayload({ ...base, max_tokens: 4096 }, undefined).max_output_tokens, 4096)
  assert.equal(buildResponsesRequestPayload(base, undefined).max_output_tokens, undefined)
  // An invalid budget is not made valid; Copilot still refuses it.
  for (const invalid of [0, -1, 1.5]) {
    assert.equal(buildResponsesRequestPayload({ ...base, max_tokens: invalid }, undefined).max_output_tokens, invalid)
  }
})

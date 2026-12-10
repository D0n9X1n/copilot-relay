import assert from "node:assert/strict"
import test from "node:test"

import { requestedOutputSchema, translateToOpenAI } from "../../src/claude/translate"
import { buildResponsesRequestPayload } from "../../src/copilot/responses"

const schema = {
  type: "object",
  properties: { ok: { type: "boolean" }, reason: { type: "string" } },
  required: ["ok", "reason"],
  additionalProperties: false,
}

const request = (format?: unknown) => ({
  model: "gpt-6.2-astra",
  max_tokens: 64,
  messages: [{ role: "user" as const, content: "Is the sky blue on a clear day?" }],
  ...(format !== undefined && { output_config: { format } }),
})

test("a JSON schema reaches chat as response_format, leaving the messages for the send path", () => {
  const plain = translateToOpenAI(request() as never, undefined, undefined, { endpoint: "/chat/completions" })
  const translated = translateToOpenAI(request({ type: "json_schema", schema }) as never, undefined, undefined, { endpoint: "/chat/completions" })

  assert.deepEqual(translated.response_format, {
    type: "json_schema",
    json_schema: { name: "output", strict: true, schema },
  })
  // The closing instruction is added when the request is sent, after every pass's messages.
  assert.deepEqual(translated.messages, plain.messages)
})

test("a JSON schema reaches Responses as text.format", () => {
  const translated = translateToOpenAI(request({ type: "json_schema", schema }) as never, undefined, undefined, { endpoint: "/responses" })
  const payload = buildResponsesRequestPayload(translated, undefined)

  assert.deepEqual(payload.text, { format: { type: "json_schema", name: "output", strict: true, schema } })
})

test("a request without a format sends no format and no instruction", () => {
  const translated = translateToOpenAI(request() as never, undefined, undefined, { endpoint: "/chat/completions" })

  assert.equal(translated.response_format, undefined)
  assert.equal(translated.messages.length, 1)
  assert.equal(buildResponsesRequestPayload(translated, undefined).text, undefined)
})

test("an unusable format is rejected instead of silently dropped", () => {
  for (const format of [{ type: "json_schema" }, { type: "json_schema", schema: "not an object" }, { type: "json_schema", schema: [] }, { type: "xml" }]) {
    assert.throws(() => requestedOutputSchema(request(format) as never), /output_config\.format/)
  }
})

test("a null format means no format, like an absent one", () => {
  assert.equal(requestedOutputSchema(request(null) as never), undefined)
  assert.equal(requestedOutputSchema(request() as never), undefined)
})

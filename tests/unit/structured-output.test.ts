import assert from "node:assert/strict"
import test from "node:test"

import { translateToOpenAI } from "../../src/claude/translate"
import { buildResponsesRequestPayload } from "../../src/copilot/responses"

const schema = {
  type: "object",
  properties: { ok: { type: "boolean" }, reason: { type: "string" } },
  required: ["ok", "reason"],
  additionalProperties: false,
}

const request = (format?: unknown) => ({
  model: "gpt-4o-mini",
  max_tokens: 64,
  messages: [{ role: "user" as const, content: "Is the sky blue on a clear day?" }],
  ...(format !== undefined && { output_config: { format } }),
})

test("a JSON schema reaches chat as response_format and a closing instruction", () => {
  const translated = translateToOpenAI(request({ type: "json_schema", schema }) as never, undefined, undefined, { endpoint: "/chat/completions" })

  assert.deepEqual(translated.response_format, {
    type: "json_schema",
    json_schema: { name: "output", strict: true, schema },
  })
  const last = translated.messages.at(-1)
  assert.equal(last?.role, "user")
  assert.match(String(last?.content), /JSON Schema/)
  assert.ok(String(last?.content).includes(JSON.stringify(schema)))
})

test("the closing instruction leaves every earlier message unchanged", () => {
  const plain = translateToOpenAI(request() as never, undefined, undefined, { endpoint: "/chat/completions" })
  const shaped = translateToOpenAI(request({ type: "json_schema", schema }) as never, undefined, undefined, { endpoint: "/chat/completions" })

  assert.deepEqual(shaped.messages.slice(0, plain.messages.length), plain.messages)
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
  for (const format of [{ type: "json_schema" }, { type: "json_schema", schema: "not an object" }, { type: "xml" }]) {
    assert.throws(() => translateToOpenAI(request(format) as never, undefined, undefined, { endpoint: "/chat/completions" }), /output_config\.format/)
  }
})

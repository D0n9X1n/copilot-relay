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

// Claude Code's prompt-hook evaluator leaves `impossible` optional. OpenAI strict mode requires
// every property in `required`, and Copilot rejects such a schema with HTTP 400 under strict.
const optionalSchema = {
  type: "object",
  properties: { ok: { type: "boolean" }, reason: { type: "string" }, impossible: { type: "boolean" } },
  required: ["ok", "reason"],
  additionalProperties: false,
}

const strictOf = (format: unknown, endpoint: "/chat/completions" | "/responses"): unknown => {
  const translated = translateToOpenAI(request({ type: "json_schema", schema: format }) as never, undefined, undefined, { endpoint })
  if (endpoint === "/responses") {
    return (buildResponsesRequestPayload(translated, undefined).text?.format as { strict?: unknown }).strict
  }

  return translated.response_format?.type === "json_schema" ? translated.response_format.json_schema.strict : undefined
}

test("a schema with an optional property is sent unchanged and not strict", () => {
  for (const endpoint of ["/chat/completions", "/responses"] as const) {
    const translated = translateToOpenAI(request({ type: "json_schema", schema: optionalSchema }) as never, undefined, undefined, { endpoint })

    assert.deepEqual(translated.response_format, {
      type: "json_schema",
      json_schema: { name: "output", strict: false, schema: optionalSchema },
    }, endpoint)
    assert.deepEqual(buildResponsesRequestPayload(translated, undefined).text, {
      format: { type: "json_schema", name: "output", strict: false, schema: optionalSchema },
    }, endpoint)
  }
})

test("strict is kept only when every object already meets strict mode's rules", () => {
  const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
    ...extra,
  })
  const strictSchemas = [
    object({ ok: { type: "boolean" } }),
    object({ items: { type: "array", items: object({ id: { type: "string" } }) } }),
    object({ pair: { type: "array", prefixItems: [object({ a: { type: "string" } })] } }),
    object({ choice: { anyOf: [object({ a: { type: "string" } }), { type: "null" }] } }),
    object({ ref: { $ref: "#/$defs/node" } }, { $defs: { node: object({ id: { type: "string" } }) } }),
    object({ ref: { $ref: "#/definitions/node" } }, { definitions: { node: object({ id: { type: "string" } }) } }),
    object({ nullable: { type: ["string", "null"] } }),
    object({ maybe: { type: ["object", "null"], properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }),
    { type: "object", properties: {}, required: [], additionalProperties: false },
    object({ empty: { type: "object", required: [], additionalProperties: false } }),
  ]
  const looseSchemas = [
    optionalSchema,
    { ...object({ ok: { type: "boolean" } }), required: undefined },
    { ...object({ ok: { type: "boolean" } }), additionalProperties: undefined },
    { ...object({ ok: { type: "boolean" } }), additionalProperties: true },
    object({ items: { type: "array", items: { ...object({ id: { type: "string" } }), required: [] } } }),
    object({ pair: { type: "array", prefixItems: [{ ...object({ a: { type: "string" } }), additionalProperties: true }] } }),
    object({ choice: { anyOf: [{ ...object({ a: { type: "string" } }), required: [] }] } }),
    object({ ref: { $ref: "#/$defs/node" } }, { $defs: { node: { ...object({ id: { type: "string" } }), required: [] } } }),
    object({ ref: { $ref: "#/definitions/node" } }, { definitions: { node: { ...object({ id: { type: "string" } }), additionalProperties: true } } }),
    object({ nested: { ...object({ id: { type: "string" } }), required: [] } }),
    // The root must be an object, without a root-level anyOf.
    { type: "string" },
    { anyOf: [object({ a: { type: "string" } }), object({ b: { type: "string" } })] },
    { ...object({ a: { type: "string" } }), anyOf: [object({ b: { type: "string" } })] },
    // `required` must name exactly the properties: no missing, extra or malformed entries.
    { ...object({ ok: { type: "boolean" } }), required: ["ok", "extra"] },
    { ...object({ ok: { type: "boolean" } }), required: "ok" },
    // A nullable object is still an object node.
    object({ maybe: { type: ["object", "null"], properties: { id: { type: "string" } }, additionalProperties: false } }),
    // An object without a properties map still needs `additionalProperties: false` and a `required` array.
    { type: "object" },
    { type: "object", properties: {}, additionalProperties: false },
    { type: "object", properties: {}, additionalProperties: false, required: "invalid" },
    object({ nested: { type: "object" } }),
    object({ nested: { type: ["object", "null"] } }),
    { type: "object", properties: [], required: [], additionalProperties: false },
    { type: "object", properties: null, required: [], additionalProperties: false },
    // Keywords strict mode rejects turn it off, even when the objects inside them are closed.
    object({ result: { allOf: [{ ...object({ ok: { type: "boolean" }, reason: { type: "string" } }), required: ["ok"] }] } }),
    object({ result: { allOf: [object({ ok: { type: "boolean" } })] } }),
    object({ result: { oneOf: [object({ ok: { type: "boolean" } }), { type: "null" }] } }),
    object({ result: { type: "string", not: { const: "" } } }),
    object({ result: { type: "string", if: { const: "a" }, then: { const: "a" }, else: { const: "b" } } }),
    { ...object({ a: { type: "string" } }), dependentRequired: { a: [] } },
    { ...object({ a: { type: "string" } }), dependentSchemas: { a: object({}) } },
  ]

  for (const endpoint of ["/chat/completions", "/responses"] as const) {
    for (const schema of strictSchemas) {
      assert.equal(strictOf(schema, endpoint), true, `${endpoint} ${JSON.stringify(schema)}`)
    }

    for (const schema of looseSchemas) {
      assert.equal(strictOf(schema, endpoint), false, `${endpoint} ${JSON.stringify(schema)}`)
    }
  }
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

import assert from "node:assert/strict"
import test from "node:test"
import { isDeepStrictEqual } from "node:util"

import { normalizeGeminiChatTools, normalizeResponsesToolSchema } from "../../src/copilot/tool-schema"
import type { Tool } from "../../src/copilot/types"
import {
  artifactFieldPattern,
  artifactToolSchema,
} from "../fixtures/artifact-tool"

test("Gemini preserves ordinary schemas, conflicting item constraints, and keyword-shaped literal data", () => {
  const literal = { type: "array", items: { type: "string" }, enum: ["a"] }
  const parameters = { type: "object", properties: {
    example: { type: "object", default: literal, examples: [literal] },
    constrained: { ...literal, items: { type: "string", enum: ["b"] } },
    mixed: { ...literal, enum: ["a", ["b"]] },
    union: { type: ["object", "null"], anyOf: [{ const: null }], not: { const: null } },
  } }
  const tools: Tool[] = [{ type: "function", function: { name: "keep", parameters } }]
  assert.equal(normalizeGeminiChatTools(tools), tools)

  const choices = { ...literal, description: "Ordered colors.", enum: [["red", "blue"]] }
  const colorTool: Tool = { type: "function", function: { name: "choose", parameters: { properties: { choices } } } }
  const original = structuredClone(colorTool)
  const result = normalizeGeminiChatTools([...tools, colorTool])
  assert.equal(result[0], tools[0])
  assert.deepEqual(result[1]!.function.parameters, { properties: { choices: {
    type: "array", items: literal.items, description: 'Ordered colors.\n\n{enum: [["red","blue"]]}',
  } } })
  assert.deepEqual(colorTool, original)
  assert.equal(normalizeGeminiChatTools(result), result)
})

test("Gemini preserves the only oneOf branch that accepts an empty array", () => {
  const parameters = { type: "object", properties: { values: { oneOf: [
    { type: "array", items: { type: "integer" }, enum: [[1]] },
    { type: "array", maxItems: 0 },
  ] } } }
  const tools: Tool[] = [{ type: "function", function: { name: "choose", parameters } }]
  const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters
  // For [] both array types and maxItems: 0 pass, and there are no items to check.
  // Only the first branch's whole-array enum rules it out. oneOf needs exactly one match.
  const matchingBranches = (schema: typeof parameters) => schema.properties.values.oneOf.filter((arm) =>
    arm.enum === undefined || arm.enum.some((choice) => choice.length === 0)).length
  assert.equal(matchingBranches(parameters), 1)
  assert.equal(matchingBranches(wire), 1, "[] must still match exactly one branch")
})

test("Gemini preserves an integer accepted through a sibling reference", () => {
  const parameters = { type: "object", properties: {
    a: { type: "array", items: { type: "integer" }, enum: [1, 2] },
    n: { $ref: "#/properties/a/items" },
  } }
  const tools: Tool[] = [{ type: "function", function: { name: "choose", parameters } }]
  const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters
  // With a omitted, {n: 3} is constrained only by n's reference, not by a's enum.
  const argument = { n: 3 }
  const acceptsN = (schema: typeof parameters) => {
    assert.equal(schema.properties.n.$ref, "#/properties/a/items")
    const target: { type: string; enum?: number[] } = schema.properties.a.items
    assert.equal(target.type, "integer")
    return target.enum === undefined || target.enum.includes(argument.n)
  }

  assert.equal(acceptsN(parameters), true)
  assert.equal(acceptsN(wire), true, "{n: 3} must still be accepted when a is absent")
})

test("Gemini preserves bounded contains and excluded predicates while still adapting safe siblings", () => {
  const rows = {
    type: "array",
    contains: { type: "array", items: { type: "integer" }, enum: [[1]] },
    minContains: 0,
    maxContains: 1,
  }
  const notSchema = { not: { type: "array", items: { type: "integer" }, enum: [[1]] } }
  const conditional = {
    if: { type: "array", items: { type: "integer" }, enum: [[1]] },
    then: { maxItems: 1 },
  }
  const color = { type: "array", items: { type: "integer" }, enum: [1, 2] }
  const parameters = {
    type: "object",
    required: ["rows"],
    properties: { rows, notSchema, conditional, color },
  }
  const tools: Tool[] = [{ type: "function", function: { name: "filter", parameters } }]
  const normalized = normalizeGeminiChatTools(tools)
  const wire = normalized[0]!.function.parameters as typeof parameters

  assert.equal(wire.properties.rows, rows)
  assert.equal(wire.properties.notSchema, notSchema)
  assert.equal(wire.properties.conditional, conditional)
  assert.deepEqual(wire.properties.color, { type: "array", items: { type: "integer", enum: [1, 2] } })
  assert.equal(normalizeGeminiChatTools(normalized), normalized)
})

test("Gemini traverses only positive structural keywords and skips excluded containers without skipping siblings", () => {
  const arrayEnum = () => ({ type: "array", items: { type: "integer" }, enum: [1, 2] })
  const adapted = { type: "array", items: { type: "integer", enum: [1, 2] } }

  for (const keyword of ["properties", "patternProperties"]) {
    const tool: Tool = { type: "function", function: { name: "pos_map", parameters: { [keyword]: { v: arrayEnum() } } } }
    const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as Record<string, Record<string, unknown>>
    assert.deepEqual(wire[keyword]!.v, adapted, keyword)
  }

  for (const keyword of ["additionalProperties", "items", "additionalItems"]) {
    const tool: Tool = { type: "function", function: { name: "pos_nested", parameters: { [keyword]: arrayEnum() } } }
    const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as Record<string, unknown>
    assert.deepEqual(wire[keyword], adapted, keyword)
  }

  for (const keyword of ["prefixItems", "allOf", "anyOf"]) {
    const tool: Tool = { type: "function", function: { name: "pos_list", parameters: { [keyword]: [arrayEnum()] } } }
    const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as Record<string, unknown[]>
    assert.deepEqual(wire[keyword]![0], adapted, keyword)
  }

  // Draft-07 tuple `items` arrays are preserved verbatim without loosening positional elements.
  const tupleList = [{ type: "array", enum: [[1]] }]
  const tupleTool: Tool = {
    type: "function",
    function: { name: "tuple_keep", parameters: { type: "object", properties: { tuple: { type: "array", items: tupleList }, ok: arrayEnum() } } },
  }
  const tupleWire = normalizeGeminiChatTools([tupleTool])[0]!.function.parameters as {
    properties: { tuple: { items: unknown }; ok: unknown }
  }
  assert.equal(tupleWire.properties.tuple.items, tupleList)
  assert.deepEqual(tupleWire.properties.ok, adapted)

  for (const keyword of ["$defs", "definitions", "dependencies", "dependentSchemas"]) {
    const kept = { v: arrayEnum() }
    const tool: Tool = {
      type: "function",
      function: { name: "skip_map", parameters: { [keyword]: kept, properties: { ok: arrayEnum() } } },
    }
    const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as Record<string, unknown>
    assert.equal(wire[keyword], kept, keyword)
    assert.deepEqual((wire.properties as Record<string, unknown>).ok, adapted, keyword)
  }

  for (const keyword of [
    "contains",
    "contentSchema",
    "else",
    "if",
    "not",
    "oneOf",
    "propertyNames",
    "then",
    "unevaluatedItems",
    "unevaluatedProperties",
  ]) {
    const kept = keyword === "oneOf" ? [arrayEnum()] : arrayEnum()
    const tool: Tool = {
      type: "function",
      function: { name: "skip_nested", parameters: { [keyword]: kept, properties: { ok: arrayEnum() } } },
    }
    const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as Record<string, unknown>
    assert.equal(wire[keyword], kept, keyword)
    assert.deepEqual((wire.properties as Record<string, unknown>).ok, adapted, keyword)
  }
})

test("Gemini moves no node in a tool declaration when any schema-bearing keyword holds a real reference, ignoring map keys and literal data", () => {
  const arrayEnum = { type: "array", items: { type: "integer" }, enum: [1, 2] }

  for (const refKeyword of ["$ref", "$dynamicRef", "$recursiveRef"]) {
    const refNode = { [refKeyword]: "#target" }

    for (const mapKeyword of ["$defs", "definitions", "dependencies", "dependentSchemas", "patternProperties", "properties"]) {
      const parameters = mapKeyword === "properties"
        ? { properties: { target: refNode, ok: arrayEnum } }
        : { [mapKeyword]: { target: refNode }, properties: { ok: arrayEnum } }
      const tools: Tool[] = [{
        type: "function",
        function: { name: "ref_map", parameters },
      }]
      assert.equal(normalizeGeminiChatTools(tools), tools, `${refKeyword} under ${mapKeyword}`)
    }

    for (const nestedKeyword of [
      "additionalItems",
      "additionalProperties",
      "allOf",
      "anyOf",
      "contains",
      "contentSchema",
      "else",
      "if",
      "items",
      "not",
      "oneOf",
      "prefixItems",
      "propertyNames",
      "then",
      "unevaluatedItems",
      "unevaluatedProperties",
    ]) {
      const nestedValue = ["allOf", "anyOf", "oneOf", "prefixItems"].includes(nestedKeyword) ? [refNode] : refNode
      const tools: Tool[] = [{
        type: "function",
        function: { name: "ref_nested", parameters: { [nestedKeyword]: nestedValue, properties: { ok: arrayEnum } } },
      }]
      assert.equal(normalizeGeminiChatTools(tools), tools, `${refKeyword} under ${nestedKeyword}`)
    }
  }

  // Deeply nested reference (allOf -> not -> $ref) still blocks sibling adaptation across the declaration.
  const deepRefTools: Tool[] = [{
    type: "function",
    function: {
      name: "deep_ref",
      parameters: {
        allOf: [{ not: { $ref: "#/properties/ok/items" } }],
        properties: { ok: arrayEnum },
      },
    },
  }]
  assert.equal(normalizeGeminiChatTools(deepRefTools), deepRefTools)

  // Ordinary property names, string-array dependencies, literal data, inherited refs, and non-string refs are not schema references.
  const literal = { $ref: "#/properties/ok/items", $dynamicRef: "#a", $recursiveRef: "#" }
  const parameters = {
    type: "object",
    properties: {
      $ref: { type: "string" },
      $dynamicRef: { type: "string" },
      $recursiveRef: { type: "string" },
      ok: arrayEnum,
    },
    dependencies: { ok: ["$ref"] },
    default: literal,
    const: literal,
    enum: [literal],
    examples: [literal],
    "x-metadata": literal,
  }
  const tools: Tool[] = [{ type: "function", function: { name: "literal_ref", parameters } }]
  const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters
  assert.deepEqual(wire.properties.ok, { type: "array", items: { type: "integer", enum: [1, 2] } })

  const inheritedRefParams = Object.assign(Object.create({ $ref: "#/properties/ok/items" }), {
    type: "object",
    properties: { ok: arrayEnum },
  }) as Record<string, unknown>
  const inheritedWire = normalizeGeminiChatTools([
    { type: "function", function: { name: "inherited_ref", parameters: inheritedRefParams } },
  ])[0]!.function.parameters as { properties: { ok: unknown } }
  assert.deepEqual(inheritedWire.properties.ok, { type: "array", items: { type: "integer", enum: [1, 2] } })

  const nonStringRefParams = {
    type: "object",
    $ref: 123,
    $dynamicRef: null,
    $recursiveRef: { target: "#/properties/ok/items" },
    properties: { ok: arrayEnum },
  }
  const nonStringWire = normalizeGeminiChatTools([
    { type: "function", function: { name: "non_string_ref", parameters: nonStringRefParams } },
  ])[0]!.function.parameters as { properties: { ok: unknown } }
  assert.deepEqual(nonStringWire.properties.ok, { type: "array", items: { type: "integer", enum: [1, 2] } })
})

const geminiProperties = (properties: Record<string, unknown>) => {
  const tools: Tool[] = [{ type: "function", function: { name: "probe", parameters: { type: "object", properties } } }]
  return normalizeGeminiChatTools(tools)[0]!.function.parameters.properties as Record<string, unknown>
}

const assertGeminiUnchanged = (parameters: Record<string, unknown>, label: string) => {
  const tools: Tool[] = [{ type: "function", function: { name: "keep", parameters } }]
  assert.equal(normalizeGeminiChatTools(tools), tools, label)
}

const nonArray = { type: ["object", "string", "number", "boolean", "null"] }

test("Gemini preserves non-array inputs while constraining only the array branch", () => {
  const items = { type: "string", minLength: 2 }
  const examples = [["ok"], null]
  const value = { items, examples, default: null, minItems: 1, uniqueItems: true, minLength: 3 }
  const parameters = { type: "object", properties: { value, flags: { items: true } } }
  const tools: Tool[] = [{ type: "function", function: { name: "probe", parameters } }]
  const original = structuredClone(tools)
  const result = normalizeGeminiChatTools(tools)
  assert.deepEqual(result[0]!.function.parameters.properties, {
    value: { examples, default: null, minLength: 3, anyOf: [
      { type: "array", items, minItems: 1, uniqueItems: true },
      nonArray,
    ] },
    flags: { anyOf: [{ type: "array", items: {} }, nonArray] },
  })
  assert.deepEqual(tools, original)
  assert.equal(normalizeGeminiChatTools(result), result)
})

test("Gemini types a node that has items but no type, and copies the array type a reference beside items points at", () => {
  const first = { type: ["array", "null"], items: { type: "string" } }
  const second = (node: Record<string, unknown>) => geminiProperties({ first, second: node }).second

  // Each shape Neon and Carbon reject becomes one they accept. Copilot does not resolve the reference
  // for them, so the copied type is what tells the model to send an array. The target already
  // requires that type, so second still allows the null first allows.
  assert.deepEqual(second({ $ref: "#/properties/first", description: "Synthetic test.", items: {} }), {
    $ref: "#/properties/first",
    description: "Synthetic test.",
    items: {},
    type: ["array", "null"],
  })
  assert.deepEqual(second({ $ref: "#/properties/fir%73t", items: true }), {
    $ref: "#/properties/fir%73t",
    items: true,
    type: ["array", "null"],
  })
  assert.deepEqual(second({ description: "Synthetic test.", items: {} }), {
    description: "Synthetic test.",
    anyOf: [{ type: "array", items: {} }, nonArray],
  })
  assert.deepEqual(second({ items: { type: "string" } }), {
    anyOf: [{ type: "array", items: { type: "string" } }, nonArray],
  })
  assert.equal(geminiProperties({ first, second: { items: {} } }).first, first)

  // Shapes they already accept are sent as they are.
  for (const node of [
    { $ref: "#/properties/first", description: "Synthetic test." },
    { type: "array", items: {} },
    { $ref: "#/properties/first", type: "array", items: {} },
  ]) {
    assertGeminiUnchanged({ type: "object", properties: { first, second: node } }, JSON.stringify(node))
  }
})

test("Gemini leaves pointer paths in place without narrowing an unrelated parameter", () => {
  const values = { items: { type: "string" } }
  const alias = { $ref: "#/properties/a%20b/items" }
  const other = { items: { type: "integer" } }
  const wire = geminiProperties({ "a b": values, alias, other })
  assert.deepEqual(wire["a b"], { ...values, type: "array" })
  assert.equal(wire.alias, alias)
  assert.deepEqual(wire.other, { anyOf: [{ type: "array", ...other }, nonArray] })
})

test("Gemini copies an array type from any target a local pointer reaches, after typing the declaration's own nodes", () => {
  const list = { type: "array", items: { type: "string" } }
  const $defs = { List: list }
  const parameters = {
    type: "object",
    $defs,
    properties: {
      "a/b": list,
      plain: { items: { type: "string" } },
      fromDefs: { $ref: "#/$defs/List", items: {} },
      escaped: { $ref: "#/properties/a~1b", items: {} },
      fromTyped: { $ref: "#/properties/plain", items: { minLength: 1 } },
    },
  }
  const tools: Tool[] = [{ type: "function", function: { name: "copy", parameters } }]
  const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters

  assert.equal(wire.$defs, $defs)
  assert.deepEqual(wire.properties, {
    "a/b": list,
    plain: { items: { type: "string" }, type: "array" },
    fromDefs: { $ref: "#/$defs/List", items: {}, type: "array" },
    escaped: { $ref: "#/properties/a~1b", items: {}, type: "array" },
    fromTyped: { $ref: "#/properties/plain", items: { minLength: 1 }, type: "array" },
  })

  // Only null satisfies both first and the integer items. The copied type still allows null, so a
  // required second keeps a valid value.
  const first = { type: ["array", "null"], minItems: 1, items: { type: "string" } }
  const conflicting = { $ref: "#/properties/first", items: { type: "integer" } }
  assert.deepEqual(geminiProperties({ first, second: conflicting }).second, { ...conflicting, type: ["array", "null"] })

  // The copy is exact whatever items holds and whatever else sits beside the reference.
  for (const node of [
    { $ref: "#/$defs/List", items: false },
    { $ref: "#/$defs/List", items: [{ type: "string" }] },
    { $ref: "#/$defs/List", items: {}, enum: [["a"]] },
  ]) {
    const declared: Tool[] = [{ type: "function", function: { name: "any_items", parameters: { $defs, properties: { node } } } }]
    const properties = normalizeGeminiChatTools(declared)[0]!.function.parameters.properties as Record<string, unknown>
    assert.deepEqual(properties.node, { ...node, type: "array" }, JSON.stringify(node.items))
  }

  // Either order of a nullable array type is copied, as a new array.
  const reversed = { type: ["null", "array"], items: { type: "string" } }
  const reversedWire = geminiProperties({ reversed, n: { $ref: "#/properties/reversed", items: {} } })
  assert.deepEqual(reversedWire.n, { $ref: "#/properties/reversed", items: {}, type: ["null", "array"] })
  assert.notEqual((reversedWire.n as { type: unknown }).type, reversed.type)
})

test("Gemini follows a chain of $ref pointers to the first own type, in one pass whatever the property order", () => {
  const a = { type: "array", items: { type: "string" } }
  const b = { $ref: "#/properties/a", items: {} }
  const c = { $ref: "#/properties/b", items: {} }
  for (const properties of [{ a, b, c }, { c, b, a }]) {
    const tools: Tool[] = [{ type: "function", function: { name: "chain", parameters: { type: "object", properties } } }]
    const normalized = normalizeGeminiChatTools(tools)
    assert.deepEqual(normalized[0]!.function.parameters.properties, {
      a,
      b: { ...b, type: "array" },
      c: { ...c, type: "array" },
    })
    assert.equal(normalizeGeminiChatTools(normalized), normalized)
  }

  // A node with only a reference passes the chain on; it has no items, so it is not typed itself.
  const alias = { $ref: "#/properties/a" }
  assert.deepEqual(geminiProperties({ a, alias, d: { $ref: "#/properties/alias", items: {} } }), {
    a,
    alias,
    d: { $ref: "#/properties/alias", items: {}, type: "array" },
  })

  // The chain stops at the first own type, even when that node also holds a reference.
  const s = { type: "string" }
  const m = { $ref: "#/properties/s", type: "array", items: {} }
  assert.deepEqual(geminiProperties({ s, m, n: { $ref: "#/properties/m", items: {} } }).n, {
    $ref: "#/properties/m",
    items: {},
    type: "array",
  })

  const ends: Array<[string, Record<string, unknown>]> = [
    ["cycle", { p: { $ref: "#/properties/q", items: {} }, q: { $ref: "#/properties/p", items: {} } }],
    ["other reference keyword", { a, m: { $ref: "#/properties/a", $dynamicRef: "#/properties/a" }, n: { $ref: "#/properties/m", items: {} } }],
    ["object type", { o: { type: "object" }, m: { $ref: "#/properties/o" }, n: { $ref: "#/properties/m", items: {} } }],
  ]
  for (const [label, properties] of ends) {
    assertGeminiUnchanged({ type: "object", properties }, label)
  }
})

test("Gemini resolves a $ref as an RFC 6901 pointer and leaves the node unchanged when the pointer is not one", () => {
  const pair = { type: "array", prefixItems: [{ type: "array", items: { type: "string" } }] }
  const properties = {
    pair,
    "~1": { type: "array", items: {} },
    "/": { type: "string" },
    "~2": { type: "array", items: {} },
    "~": { type: "array", items: {} },
  }
  const copied = (reference: string) => geminiProperties({ ...properties, n: { $ref: reference, items: {} } }).n

  assert.deepEqual(copied("#/properties/pair/prefixItems/0"), { $ref: "#/properties/pair/prefixItems/0", items: {}, type: "array" })
  // ~01 is the literal ~1, not a slash.
  assert.deepEqual(copied("#/properties/~01"), { $ref: "#/properties/~01", items: {}, type: "array" })
  // The pointer is percent-decoded before it is split, so %2F separates tokens.
  assert.deepEqual(copied("#%2Fproperties%2Fpair%2FprefixItems%2F0"), {
    $ref: "#%2Fproperties%2Fpair%2FprefixItems%2F0",
    items: {},
    type: "array",
  })

  // # alone is the root, here an array.
  const rootTools: Tool[] = [{
    type: "function",
    function: { name: "root", parameters: { type: "array", items: { $ref: "#", items: {} } } },
  }]
  assert.deepEqual(normalizeGeminiChatTools(rootTools)[0]!.function.parameters, {
    type: "array",
    items: { $ref: "#", items: {}, type: "array" },
  })

  for (const reference of [
    "#/properties/pair/prefixItems/00",
    "#/properties/pair/prefixItems/-",
    "#/properties/~1",
    "#/properties/~2",
    "#/properties/~",
    "#",
    "#/",
  ]) {
    assertGeminiUnchanged({ type: "object", properties: { ...properties, n: { $ref: reference, items: {} } } }, reference)
  }
})

test("Gemini leaves a node with a reference unchanged unless its $ref resolves to an array type", () => {
  const list = { type: "array", items: { type: "string" } }
  const cases: Array<[string, Record<string, unknown>]> = [
    // n is an integer through its reference, so an array type would leave no valid value.
    ["non-array target", { a: { type: "array", items: { type: "integer" } }, n: { $ref: "#/properties/a/items", items: {} } }],
    ["typeless target", { a: { description: "Any value." }, n: { $ref: "#/properties/a", items: {} } }],
    ["anchor", { list, n: { $ref: "#list", items: {} } }],
    ["missing key", { list, n: { $ref: "#/properties/missing", items: {} } }],
    ["malformed encoding", { list, n: { $ref: "#/properties/%E0%A4%A", items: {} } }],
    ["other type array", { mixed: { type: ["array", "string"], items: {} }, n: { $ref: "#/properties/mixed", items: {} } }],
    ["three-member type array", { wide: { type: ["array", "null", "string"], items: {} }, n: { $ref: "#/properties/wide", items: {} } }],
    ["$ref beside $dynamicRef", { list, n: { $ref: "#/properties/list", $dynamicRef: "#/properties/list", items: {} } }],
    ["$dynamicRef", { list, n: { $dynamicRef: "#/properties/list", items: {} } }],
    ["$dynamicRef beside a null $ref", { list, n: { $ref: null, $dynamicRef: "#/properties/list", items: {} } }],
    ["chain through a $dynamicRef", { list, m: { $ref: null, $dynamicRef: "#/properties/list" }, n: { $ref: "#/properties/m", items: {} } }],
    ["$recursiveRef", { list, n: { $recursiveRef: "#", items: {} } }],
  ]
  for (const [label, properties] of cases) {
    assertGeminiUnchanged({ type: "object", properties }, label)
  }

  // A nested $id can change what a pointer resolves against. Literal data counts too. Nodes without
  // a reference are still typed.
  for (const holder of [
    { nested: { $id: "https://example.org/nested", type: "object" } },
    { nested: { type: "object", default: { $id: "https://example.org/data" } } },
  ]) {
    const wire = geminiProperties({ list, ...holder, n: { $ref: "#/properties/list", items: {} }, plain: { items: {} } })
    assert.deepEqual(wire.n, { $ref: "#/properties/list", items: {} })
    assert.deepEqual(wire.plain, { items: {}, type: "array" })
  }

  // A $id on the root, or one that is not a string, changes no base.
  const n = { $ref: "#/properties/list", items: {} }
  const rootId: Tool[] = [{
    type: "function",
    function: { name: "root_id", parameters: { $id: "https://example.org/root", type: "object", properties: { list, n } } },
  }]
  const rootWire = normalizeGeminiChatTools(rootId)[0]!.function.parameters.properties as Record<string, unknown>
  assert.deepEqual(rootWire.n, { ...n, type: "array" })
  assert.deepEqual(geminiProperties({ list, nested: { $id: 5, type: "object" }, n }).n, { ...n, type: "array" })
})

test("Gemini leaves typeless items alone at the root, beside keywords that decide the type, and outside the positive walk", () => {
  const typeless = () => ({ items: { type: "string" } })

  // The root is the function's object schema.
  assertGeminiUnchanged({ items: { type: "string" }, properties: { ok: { type: "string" } } }, "root")

  // An allOf or anyOf arm describes its parent's own value, which may be an object or null.
  assertGeminiUnchanged({ type: "object", allOf: [{ items: {} }] }, "allOf arm")
  assertGeminiUnchanged({
    type: "object",
    properties: { choice: { anyOf: [{ items: { type: "string" } }, { type: "null" }] } },
  }, "anyOf arm")

  // Each keyword can admit values that are not arrays, so an added array type could contradict it.
  const deciding: Array<[string, unknown]> = [
    ["enum", [["a"], null]],
    ["const", ["a"]],
    ["anyOf", [{ type: "array" }, { type: "null" }]],
    ["oneOf", [{ type: "array" }, { type: "null" }]],
    ["allOf", [{ maxItems: 2 }]],
    ["not", { type: "null" }],
  ]
  for (const [keyword, value] of deciding) {
    assertGeminiUnchanged({ type: "object", properties: { node: { ...typeless(), [keyword]: value } } }, keyword)
  }

  for (const keyword of [
    "contains",
    "contentSchema",
    "else",
    "if",
    "not",
    "oneOf",
    "propertyNames",
    "then",
    "unevaluatedItems",
    "unevaluatedProperties",
  ]) {
    const value = keyword === "oneOf" ? [typeless()] : typeless()
    assertGeminiUnchanged({ type: "object", properties: { node: { [keyword]: value } } }, keyword)
  }

  for (const keyword of ["$defs", "definitions", "dependencies", "dependentSchemas"]) {
    assertGeminiUnchanged({ type: "object", [keyword]: { node: typeless() } }, keyword)
  }

  assertGeminiUnchanged({ type: "object", properties: { pair: { type: "array", items: [typeless(), typeless()] } } }, "tuple")

  // Only a single-schema items is typed. With items: false and minItems: 1 no array is valid, so
  // the node accepts only values that are not arrays, such as null.
  assertGeminiUnchanged({ type: "object", properties: { none: { items: false, minItems: 1 } } }, "items false")
  assertGeminiUnchanged({ type: "object", properties: { pair: { items: [{ type: "string" }] } } }, "tuple items")
})

test("Gemini sends a declaration unchanged when a reference sits where the positive walk does not reach", () => {
  // b accepts only what a rejects. Typing a would let b accept 5, which the original rejects.
  const a = { items: { type: "string" } }
  assertGeminiUnchanged({ type: "object", properties: { a, b: { not: { $ref: "#/properties/a" } } } }, "not")

  const reference = { $ref: "#/properties/a" }
  const outside: Array<[string, unknown]> = [
    ["$defs", { b: reference }],
    ["contains", reference],
    ["dependentSchemas", { a: reference }],
    ["if", reference],
    ["oneOf", [reference]],
  ]
  for (const [keyword, value] of outside) {
    assertGeminiUnchanged({ type: "object", properties: { a }, [keyword]: value }, keyword)
  }

  assertGeminiUnchanged({ type: "object", properties: { a, pair: { type: "array", items: [reference] } } }, "tuple")

  // The walk enters only records, so a reference inside any other entry is outside it.
  assertGeminiUnchanged({ type: "object", properties: { a }, anyOf: [[reference]] }, "array inside anyOf")
  assertGeminiUnchanged({ type: "object", properties: { a }, patternProperties: { "^x": [reference] } }, "array in a map")

  // Another document may read a from a negated position, so a reference into one keeps the declaration as it is.
  assertGeminiUnchanged({ type: "object", properties: { a, b: { $ref: "https://example.org/other" } } }, "other document")
  assertGeminiUnchanged({ type: "object", properties: { a }, anyOf: [[{ $ref: "other.json" }]] }, "other document inside an array")
})

test("Gemini types a typeless items node in every value position and below arms, but never an arm itself", () => {
  const typeless = () => ({ items: { type: "string" } })
  const typed = { anyOf: [{ type: "array", items: { type: "string" } }, nonArray] }
  const flags = { items: true }

  // A local reference to an unrelated list must not change the accepted values.
  for (const extra of [{}, { list: { type: "array", items: {} }, alias: { $ref: "#/properties/list" } }]) {
    const label = Object.keys(extra).length === 0 ? "without references" : "with references"
    const arms = { allOf: [typeless()], anyOf: [typeless(), { type: "null" }] }
    const parameters = {
      type: "object",
      properties: { ...extra, value: typeless(), flags, choice: { anyOf: [{ properties: { v: typeless() } }, { type: "null" }] } },
      patternProperties: { "^x": typeless() },
      additionalProperties: typeless(),
      items: typeless(),
      additionalItems: typeless(),
      prefixItems: [typeless()],
      ...arms,
    }
    const tools: Tool[] = [{ type: "function", function: { name: "positions", parameters } }]
    const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters

    assert.deepEqual(wire.properties.value, typed, label)
    assert.deepEqual(wire.properties.flags, { anyOf: [{ type: "array", items: {} }, nonArray] }, label)
    assert.deepEqual(wire.properties.choice, { anyOf: [{ properties: { v: typed } }, { type: "null" }] }, label)
    assert.deepEqual(wire.patternProperties["^x"], typed, label)
    assert.deepEqual(wire.additionalProperties, typed, label)
    assert.deepEqual(wire.items, typed, label)
    assert.deepEqual(wire.additionalItems, typed, label)
    assert.deepEqual(wire.prefixItems, [typed], label)
    assert.deepEqual(wire.allOf, arms.allOf, label)
    assert.deepEqual(wire.anyOf, arms.anyOf, label)
  }

  // Dynamic references can read paths outside the local pointer walk, so keep the in-place fallback.
  const union = { type: ["object", "null"], anyOf: [{ properties: { kind: { const: "a" } } }] }
  const list = { type: "array", items: {} }
  for (const dynamic of [
    { $dynamicRef: "#/properties/list", items: {} },
    { $ref: "#/properties/list", $dynamicRef: "#/properties/list", items: {} },
    { $recursiveRef: "#", items: {} },
  ]) {
    const wire = geminiProperties({ list, d: dynamic, plain: typeless(), union })
    assert.deepEqual(wire, { list, d: dynamic, plain: { ...typeless(), type: "array" }, union })
    assert.equal(wire.d, dynamic)
    assert.equal(wire.union, union)
  }

  // The array type is copied below an arm, never onto the arm itself.
  const reference = () => ({ $ref: "#/properties/list", items: {} })
  const armParameters = {
    type: "object",
    properties: { list },
    allOf: [{ properties: { below: reference() } }],
    anyOf: [reference(), { type: "null" }],
  }
  const armTools: Tool[] = [{ type: "function", function: { name: "arms", parameters: armParameters } }]
  const armWire = normalizeGeminiChatTools(armTools)[0]!.function.parameters as typeof armParameters
  assert.deepEqual(armWire.allOf, [{ properties: { below: { ...reference(), type: "array" } } }])
  assert.equal(armWire.anyOf, armParameters.anyOf)
})

test("Gemini keeps every reference resolving to the node at the same path when it types a nested declaration", () => {
  const tags = { type: ["array", "null"], items: { type: "string" } }
  const parameters = {
    type: "object",
    properties: {
      groups: {
        type: "array",
        items: {
          type: ["object", "null"],
          properties: {
            tags,
            ids: { items: { type: "integer" } },
            labels: { $ref: "#/properties/groups/items/properties/tags", items: {} },
          },
        },
      },
      primary: { $ref: "#/properties/groups/items/properties/ids", items: { minimum: 0 } },
      backup: { $ref: "#/properties/groups/items/properties/labels", description: "Same as labels.", items: {} },
      matrix: { items: { items: { type: "number" } } },
      choice: { anyOf: [{ items: { type: "string" } }, { type: "null" }] },
    },
  }
  const original = structuredClone(parameters)
  const tools: Tool[] = [{ type: "function", function: { name: "nested", parameters } }]
  const normalized = normalizeGeminiChatTools(tools)
  const wire = normalized[0]!.function.parameters

  assert.deepEqual(wire, {
    type: "object",
    properties: {
      groups: {
        type: "array",
        items: {
          type: ["object", "null"],
          properties: {
            tags,
            ids: { items: { type: "integer" }, type: "array" },
            labels: { $ref: "#/properties/groups/items/properties/tags", items: {}, type: ["array", "null"] },
          },
        },
      },
      primary: { $ref: "#/properties/groups/items/properties/ids", items: { minimum: 0 }, type: "array" },
      backup: {
        $ref: "#/properties/groups/items/properties/labels",
        description: "Same as labels.",
        items: {},
        type: ["array", "null"],
      },
      matrix: { anyOf: [
        { type: "array", items: { anyOf: [{ type: "array", items: { type: "number" } }, nonArray] } },
        nonArray,
      ] },
      choice: { anyOf: [{ items: { type: "string" } }, { type: "null" }] },
    },
  })

  // Every reference keeps its string.
  const references = (node: unknown, path: string): Array<[string, string]> => {
    if (typeof node !== "object" || node === null) {
      return []
    }

    return Object.entries(node).flatMap(([key, value]) => key === "$ref" && typeof value === "string"
      ? [[path, value] as [string, string]]
      : references(value, `${path}/${key}`))
  }

  const resolve = (root: unknown, pointer: string) => pointer.slice(2).split("/").reduce<unknown>((node, token) => {
    assert.ok(typeof node === "object" && node !== null && Object.hasOwn(node, token), `${pointer} stops at ${token}`)
    return (node as Record<string, unknown>)[token]
  }, root)
  assert.deepEqual(references(wire, "#"), references(original, "#"))

  // Each reference lands on its original target, changed at most by an array type it lacked.
  for (const [, pointer] of references(wire, "#")) {
    const before = resolve(original, pointer) as Record<string, unknown>
    const after = resolve(wire, pointer) as Record<string, unknown>
    const { type, ...rest } = after
    const typed = !Object.hasOwn(before, "type") && (type === "array" || isDeepStrictEqual(type, ["array", "null"]))
    assert.ok(isDeepStrictEqual(after, before) || (typed && isDeepStrictEqual(rest, before)), pointer)
  }

  assert.deepEqual(parameters, original)
  assert.equal(normalizeGeminiChatTools(normalized), normalized)
})

test("Gemini handles vacuous anyOf on adapted arrays and leaves declined or non-vacuous anyOf unchanged", () => {
  for (const anyOf of [[{}], [true], [{}, true]]) {
    const parameters = {
      type: "object",
      properties: {
        ids: { type: ["array", "null"], items: { type: "integer" }, enum: [1, 2], anyOf },
      },
    }
    const tools: Tool[] = [{ type: "function", function: { name: "vacuous", parameters } }]
    const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as Record<string, Record<string, Record<string, unknown>>>
    assert.deepEqual(wire.properties!.ids, {
      type: "array",
      items: { type: "integer", enum: [1, 2] },
      description: '{type: ["array","null"]}',
    })
    assert.equal(Object.hasOwn(wire.properties!.ids!, "anyOf"), false)
  }

  // When array adaptation declines (conflicting item const), the node and its vacuous anyOf stay identical.
  const declinedNode = { type: "array", items: { type: "integer", const: 3 }, enum: [1, 2], anyOf: [{}] }
  const emptyAnyOf = { type: "array", items: { type: "integer" }, enum: [1, 2], anyOf: [] }
  const annotatingAnyOf = { type: "array", items: { type: "integer" }, enum: [1, 2], anyOf: [{}, { properties: { x: {} } }] }
  const keepTools: Tool[] = [{
    type: "function",
    function: { name: "keep_anyof", parameters: { type: "object", properties: { declinedNode, emptyAnyOf, annotatingAnyOf } } },
  }]
  assert.equal(normalizeGeminiChatTools(keepTools), keepTools)
})

test("Gemini supports whole-array enums with absent, non-record, or nested items and typed object unions", () => {
  const absentItems = { type: "array", enum: [["red", "blue"]] }
  const nullableAbsent = { type: ["array", "null"], enum: [[1, 2]] }
  const falseItems = { type: "array", items: false, enum: [[]] }
  const tupleItemsList = [{ type: "array", enum: [[1]] }]
  const tupleItems = { type: "array", items: tupleItemsList, enum: [[[1]]] }
  const nestedArrays = {
    type: "array",
    enum: [[[1]]],
    items: { type: "array", items: { type: "integer" }, enum: [[1]] },
  }
  const typedArmLeft = { type: "object", properties: { kind: { const: "left" } } }
  const typedArmRight = { type: "object", properties: { kind: { const: "right" } }, required: ["kind"] }
  const typedUnion = {
    type: ["object", "null"],
    required: ["kind"],
    anyOf: [typedArmLeft, typedArmRight],
  }
  const typedUnionNoOuterRequired = {
    type: "object",
    anyOf: [typedArmLeft, typedArmRight],
  }
  const tools: Tool[] = [{
    type: "function",
    function: {
      name: "shapes",
      parameters: {
        type: "object",
        properties: { absentItems, nullableAbsent, falseItems, tupleItems, nestedArrays, typedUnion, typedUnionNoOuterRequired },
      },
    },
  }]
  const original = structuredClone(tools)
  const first = normalizeGeminiChatTools(tools)
  const props = first[0]!.function.parameters.properties as Record<string, Record<string, unknown>>

  assert.deepEqual(props.absentItems, { type: "array", description: '{enum: [["red","blue"]]}' })
  assert.equal(Object.hasOwn(props.absentItems!, "items"), false)
  assert.deepEqual(props.nullableAbsent, { type: "array", description: '{enum: [[1,2]], type: ["array","null"]}' })
  assert.equal(Object.hasOwn(props.nullableAbsent!, "items"), false)
  assert.deepEqual(props.falseItems, { type: "array", items: false, description: "{enum: [[]]}" })
  assert.deepEqual(props.tupleItems, { type: "array", items: tupleItemsList, description: "{enum: [[[1]]]}" })
  assert.equal(props.tupleItems!.items, tupleItemsList)
  assert.deepEqual(props.nestedArrays, {
    type: "array",
    items: { type: "array", items: { type: "integer" }, description: "{enum: [[1]]}" },
    description: "{enum: [[[1]]]}",
  })
  assert.deepEqual(props.typedUnion, {
    anyOf: [
      { type: "object", properties: { kind: { const: "left" } }, required: ["kind"] },
      typedArmRight,
    ],
  })
  assert.equal((props.typedUnion!.anyOf as unknown[])[1], typedArmRight)
  assert.equal((props.typedUnionNoOuterRequired!.anyOf as unknown[])[0], typedArmLeft)
  assert.equal((props.typedUnionNoOuterRequired!.anyOf as unknown[])[1], typedArmRight)
  assert.deepEqual(tools, original)
  assert.equal(normalizeGeminiChatTools(first), first)

  // Responses normalization preserves its existing recursive nested-array traversal.
  assert.deepEqual(
    normalizeResponsesToolSchema({ anyOf: [[{ type: "string", pattern: "(?=a)" }]] }),
    { anyOf: [[{ type: "string" }]] },
  )
})

test("omits rejected Artifact patterns without changing other constraints or the input", () => {
  const original = structuredClone(artifactToolSchema)
  const normalized = normalizeResponsesToolSchema(artifactToolSchema)

  assert.deepEqual(normalized, {
    ...artifactToolSchema,
    properties: {
      ...artifactToolSchema.properties,
      field: { type: "string" },
      database: { type: "string", maxLength: 1000 },
      doc_id: { type: "string" },
    },
  })
  assert.deepEqual(artifactToolSchema, original)
  assert.deepEqual(normalizeResponsesToolSchema(normalized), normalized)
})

test("recognizes Unicode property escapes with odd backslash counts", () => {
  for (const pattern of [
    artifactFieldPattern,
    String.raw`^\p{L}+$`,
    String.raw`^[\P{N}]+$`,
    String.raw`^\p{Script=Greek}+$`,
    String.raw`^\\\p{L}$`,
    String.raw`^\\\\\P{N}$`,
  ]) {
    assert.deepEqual(
      normalizeResponsesToolSchema({ type: "string", pattern }),
      { type: "string" },
      pattern,
    )
  }
})

test("omits lookahead and lookbehind patterns rejected by Responses", () => {
  for (const pattern of [
    "^(?!__.*__$)[a-z]+$",
    "^(?=[a-z])[a-z0-9]+$",
    "(?<=prefix)[a-z]+",
    "(?<!prefix)[a-z]+",
    String.raw`^\\(?!_)[a-z]+$`,
    "[a-z](?!_)",
  ]) {
    assert.deepEqual(
      normalizeResponsesToolSchema({ type: "string", pattern }),
      { type: "string" },
      pattern,
    )
  }
})

test("preserves portable patterns, escaped literals, and unrelated invalid input", () => {
  for (const pattern of [
    "",
    "^[a-z0-9_-]+$",
    String.raw`^\d{1,3}\.\d+$`,
    String.raw`^\\p{L}$`,
    String.raw`^\\\\P{N}$`,
    "^(?:[a-z]+|[0-9]+)$",
    "^[()?!<=>]+$",
    "^[(?=!]+$",
    "^[()](?:[a-z]+)$",
    String.raw`^\(\?=foo\)$`,
    String.raw`^\(\?!foo\)$`,
    String.raw`^\(\?<=foo\)$`,
    String.raw`^\(\?<!foo\)$`,
    "[",
    null,
    12,
  ]) {
    const schema = { type: "string", pattern }
    assert.deepEqual(normalizeResponsesToolSchema(schema), schema)
  }
})

for (const keyword of [
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
]) {
  test(`normalizes schema values under ${keyword} without rewriting map keys`, () => {
    const schema = {
      [keyword]: {
        pattern: { type: "string", pattern: artifactFieldPattern },
        optional: true,
        forbidden: false,
      },
    }

    assert.deepEqual(normalizeResponsesToolSchema(schema), {
      [keyword]: {
        pattern: { type: "string" },
        optional: true,
        forbidden: false,
      },
    })
  })
}

for (const keyword of [
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]) {
  test(`normalizes nested schemas under ${keyword}`, () => {
    assert.deepEqual(
      normalizeResponsesToolSchema({
        [keyword]: { type: "string", pattern: artifactFieldPattern },
      }),
      { [keyword]: { type: "string" } },
    )

    for (const value of [true, false]) {
      assert.deepEqual(
        normalizeResponsesToolSchema({ [keyword]: value }),
        { [keyword]: value },
      )
    }
  })
}

for (const keyword of ["allOf", "anyOf", "oneOf", "prefixItems", "items"]) {
  test(`normalizes schema arrays under ${keyword}`, () => {
    assert.deepEqual(
      normalizeResponsesToolSchema({
        [keyword]: [
          { type: "array", items: { type: "string", pattern: artifactFieldPattern } },
          false,
        ],
      }),
      { [keyword]: [{ type: "array", items: { type: "string" } }, false] },
    )
  })
}

test("does not treat literal data or property names as schema keywords", () => {
  const data = {
    pattern: artifactFieldPattern,
    properties: { field: { pattern: artifactFieldPattern } },
  }
  const schema = {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        pattern: "^[a-z]+$",
        description: artifactFieldPattern,
        default: artifactFieldPattern,
      },
    },
    default: data,
    const: data,
    enum: [data],
    examples: [data],
    "x-metadata": data,
    dependencies: { pattern: ["field"] },
    required: ["pattern"],
    $ref: "#/$defs/pattern",
  }

  assert.deepEqual(normalizeResponsesToolSchema(schema), schema)
})

// Why: every request rebuilt every tool schema, though most need no change.
test("returns a schema that needs no change as the same object", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string", pattern: "^[a-z/]+$" },
      mode: { enum: ["read", "write"] },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["path"],
  }

  assert.equal(normalizeResponsesToolSchema(schema), schema)
})

test("copies only the path to an omitted pattern and never changes the input", () => {
  const schema = {
    type: "object",
    properties: {
      field: { type: "string", pattern: artifactFieldPattern },
      other: { type: "string", pattern: "^[a-z]+$" },
    },
    required: ["field"],
  }
  const original = structuredClone(schema)

  const normalized = normalizeResponsesToolSchema(schema)
  const properties = normalized.properties as typeof schema.properties

  assert.deepEqual(properties.field, { type: "string" })
  assert.equal(properties.other, schema.properties.other)
  assert.equal(normalized.required, schema.required)
  assert.deepEqual(schema, original)
})

// Why: the array copy replaced Array.prototype.map, which keeps holes and the array length. Holes
// written as undefined would make the copy differ from the input in more than the omitted pattern.
test("keeps the holes and length of a copied array", () => {
  const anyOf: Array<unknown> = []
  anyOf[0] = { type: "string", pattern: artifactFieldPattern }
  anyOf[2] = { type: "number" }
  anyOf.length = 4

  const copied = normalizeResponsesToolSchema({ anyOf }).anyOf as Array<unknown>

  assert.deepEqual(copied[0], { type: "string" })
  assert.equal(copied[2], anyOf[2])
  assert.equal(copied.length, 4)
  assert.ok(!(1 in copied))
  assert.ok(!(3 in copied))
})

test("keeps a __proto__ property name as data when copying", () => {
  const properties = JSON.parse('{"__proto__":{"type":"string"}}') as Record<string, unknown>
  properties.field = { type: "string", pattern: artifactFieldPattern }

  const copied = normalizeResponsesToolSchema({ type: "object", properties }).properties as Record<string, unknown>

  assert.deepEqual(Object.keys(copied), ["__proto__", "field"])
  assert.deepEqual(Object.getOwnPropertyDescriptor(copied, "__proto__")?.value, { type: "string" })
  assert.deepEqual(copied.field, { type: "string" })
  assert.equal(Object.getPrototypeOf(copied), Object.prototype)
})

import assert from "node:assert/strict"
import test from "node:test"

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

test("Gemini restricts array elements without making an untyped parameter array-only", () => {
  const items = { type: "string", minLength: 2 }
  const parameters = { type: "object", properties: {
    items: { type: "string" },
    loose: { description: "Any value.", items: {} },
    constrained: { items, minItems: 1 },
    rows: { type: "array", items: { items } },
  } }
  const tools: Tool[] = [{ type: "function", function: { name: "choices", parameters } }]
  const before = structuredClone(tools)
  const result = normalizeGeminiChatTools(tools)
  const other = { type: ["object", "string", "number", "boolean", "null"] }
  const strings = { type: "array", items }
  assert.deepEqual(result[0]!.function.parameters.properties, {
    items: { type: "string" },
    loose: { description: "Any value.", anyOf: [{ type: "array", items: {} }, other] },
    constrained: { anyOf: [{ ...strings, minItems: 1 }, other] },
    rows: { type: "array", items: { anyOf: [strings, other] } },
  })
  assert.deepEqual(tools, before)
  assert.equal(normalizeGeminiChatTools(result), result)
})

test("Gemini keeps six pointers to nullable arrays valid under nested objects and array items", () => {
  const keys = ["red", "blue/green", "a~b"]
  const lists = Object.fromEntries(keys.map((key) => [key, { type: ["array", "null"], items: { type: "string" } }]))
  const prefix = "#/properties/groups/items/properties/original/properties/"
  const refs = {
    red: { $ref: `${prefix}red`, description: "Red list.", items: {} },
    "blue/green": { $ref: `${prefix}blue~1green`, items: { type: "string", minLength: 2 } },
    "a~b": { $ref: `${prefix}a~0b`, items: {} },
  }
  const original = { type: ["object", "null"], properties: lists }
  const copy = { type: ["object", "null"], properties: refs }
  const items = { type: ["object", "null"], properties: { original, left: copy, right: structuredClone(copy) } }
  const parameters = { type: "object", properties: { groups: { type: "array", items } } }
  const tools: Tool[] = [{ type: "function", function: { name: "groups", parameters } }]
  const before = structuredClone(tools)
  const result = normalizeGeminiChatTools(tools)
  const wire = result[0]!.function.parameters as typeof parameters
  const group = wire.properties.groups.items.properties
  assert.equal(group.original, original)
  for (const side of [group.left, group.right]) {
    for (const key of Object.keys(refs) as Array<keyof typeof refs>) {
      const field = side.properties[key]
      assert.deepEqual(field, { ...refs[key], type: ["array", "null"] })
      const path = field.$ref.slice(2).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      const target = path.reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], wire)
      assert.equal(target, lists[key])
    }
  }

  assert.deepEqual(tools, before)
  assert.equal(normalizeGeminiChatTools(result), result)
})

test("Gemini types nested array references without following their targets or changing the input", () => {
  const base = { type: ["array", "null"], items: {} }
  const link = { $ref: "#/properties/base", items: {} }
  const copy = { $ref: link.$ref, items: structuredClone(link) }
  const parameters = { type: "object", properties: { base, link, copy } }
  const tools: Tool[] = [{ type: "function", function: { name: "matrix", parameters } }]
  const before = structuredClone(tools)
  const result = normalizeGeminiChatTools(tools)
  const wire = result[0]!.function.parameters as typeof parameters
  const typed = { ...link, type: ["array", "null"] }
  assert.deepEqual(wire.properties.copy, { ...typed, items: typed })
  assert.deepEqual(wire.properties.link, typed)
  assert.equal(wire.properties.base, base)
  assert.deepEqual(tools, before)
  assert.equal(normalizeGeminiChatTools(result), result)
})

test("Gemini keeps unrelated lists usable beside local references to strings and objects", () => {
  for (const first of [{ type: "string" }, { type: "object", properties: { label: { type: "string" } } }]) {
    const second = { $ref: "#/properties/first" }
    const loose = { items: { type: "integer" } }
    const nonArray = { ...second, items: {} }
    const parameters = { type: "object", properties: { first, second, nonArray, loose } }
    const tools: Tool[] = [{ type: "function", function: { name: "mixed", parameters } }]
    const before = structuredClone(tools)
    const result = normalizeGeminiChatTools(tools)
    const wire = result[0]!.function.parameters as typeof parameters
    assert.deepEqual(wire.properties.loose, { anyOf: [
      { type: "array", items: { type: "integer" } },
      { type: ["object", "string", "number", "boolean", "null"] },
    ] })
    assert.equal(wire.properties.first, first)
    assert.equal(wire.properties.second, second)
    assert.equal(wire.properties.nonArray, nonArray)
    assert.deepEqual(tools, before)
    assert.equal(normalizeGeminiChatTools(result), result)
  }
})

test("Gemini never moves an items path used by a pointer or guesses a type across a reference boundary", () => {
  const target = { type: "array", items: { type: "integer" } }
  const candidate = { items: target }
  const linked = { $ref: "#/properties/candidate/items", items: {} }
  const parameters = { type: "object", properties: { candidate, linked } }
  const tool: Tool = { type: "function", function: { name: "links", parameters } }
  const wire = normalizeGeminiChatTools([tool])[0]!.function.parameters as typeof parameters
  assert.equal(wire.properties.candidate.items, target)
  assert.deepEqual(wire.properties.linked, { ...linked, type: "array" })

  for (const boundary of [
    { $ref: "#/properties/missing" },
    { $ref: "#/properties/linked" },
    { $ref: "#/properties/candidate" },
    { $ref: "#/properties/other/items" },
    { $ref: "https://example.invalid/schema" },
    { $ref: "#/properties/bad~2name" },
    { $ref: "#/default" },
    { $dynamicRef: "#anchor" },
    { $recursiveRef: "#" },
    { $id: "child", $ref: linked.$ref },
  ]) {
    const properties = { candidate, linked: { ...boundary, items: {} }, other: { type: "string" }, "bad~2name": target }
    const tools: Tool[] = [{ type: "function", function: { name: "guard", parameters: { properties, default: target } } }]
    assert.equal(normalizeGeminiChatTools(tools), tools)
  }
})

test("Gemini leaves ambiguous targets and excluded predicates alone even next to an array reference", () => {
  const list = { type: "array", items: { type: "string" } }
  const linked = { $ref: "#/$defs/list", items: { type: "string" } }
  const predicates = { oneOf: [linked], not: linked, contains: linked, if: linked, then: linked }
  const parameters = { $defs: { list }, properties: { linked, predicates } }
  const tools: Tool[] = [{ type: "function", function: { name: "keep", parameters } }]
  const wire = normalizeGeminiChatTools(tools)[0]!.function.parameters as typeof parameters
  assert.equal(wire.$defs, parameters.$defs)
  assert.equal(wire.properties.predicates, predicates)
  assert.deepEqual(wire.properties.linked, { ...linked, type: "array" })

  for (const scoped of [{ $id: "other" }, { $dynamicRef: "#other" }, { $recursiveRef: "#" }, { $ref: "#/$defs/list" }]) {
    const target = { ...list, ...scoped }
    const guarded: Tool[] = [{ type: "function", function: {
      name: "guard",
      parameters: { ...parameters, $defs: { list: target } },
    } }]
    assert.equal(normalizeGeminiChatTools(guarded), guarded)
  }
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

test("Gemini skips an entire tool declaration when any schema-bearing keyword holds a real reference, ignoring map keys and literal data", () => {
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

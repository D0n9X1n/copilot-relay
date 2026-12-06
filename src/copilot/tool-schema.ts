import type { Tool } from "./types"

const schemaMapKeywords = new Set([
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
])

const nestedSchemaKeywords = new Set([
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
])

// Gemini rewrites only descend through monotonic positive structural containers, leaving
// exclusive/negated/conditional predicates, Draft-07 tuple items, and definition maps untouched.
const geminiSchemaMapKeywords = new Set([
  "patternProperties",
  "properties",
])

const geminiSingleSchemaKeywords = new Set([
  "additionalItems",
  "additionalProperties",
  "items",
])

const geminiSchemaListKeywords = new Set([
  "allOf",
  "anyOf",
  "prefixItems",
])

const schemaReferenceKeywords = ["$ref", "$dynamicRef", "$recursiveRef"] as const

const lookaroundPrefixes = ["(?=", "(?!", "(?<=", "(?<!"]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function hasUnsupportedPatternFeatures(pattern: string): boolean {
  let inCharacterClass = false
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]
    if (character === "\\") {
      if (
        (pattern[index + 1] === "p" || pattern[index + 1] === "P")
        && pattern[index + 2] === "{"
      ) {
        return true
      }

      index += 1
      continue
    }

    if (character === "[") {
      inCharacterClass = true
    } else if (character === "]") {
      inCharacterClass = false
    } else if (
      !inCharacterClass
      && character === "("
      && lookaroundPrefixes.some((prefix) => pattern.startsWith(prefix, index))
    ) {
      return true
    }
  }

  return false
}

// Returned by mapRecord's callback for a key to leave out.
const removed = Symbol("removed")

// Copy-on-write: the record itself is returned until a value changes or a key is left out, and only
// then copied. Object.fromEntries keeps an own "__proto__" key as data, as JSON.parse does.
function mapRecord(
  record: Record<string, unknown>,
  map: (key: string, value: unknown) => unknown,
): Record<string, unknown> {
  const keys = Object.keys(record)
  let entries: Array<[string, unknown]> | undefined
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    const value = record[key]
    const mapped = map(key, value)
    if (!entries && Object.is(mapped, value)) {
      continue
    }

    entries ??= keys.slice(0, index).map((kept): [string, unknown] => [kept, record[kept]])
    if (mapped !== removed) {
      entries.push([key, mapped])
    }
  }

  return entries ? Object.fromEntries(entries) : record
}

// Copy-on-write, like mapRecord. Holes and the length are kept, as Array.prototype.map keeps them.
function mapArray<T>(values: Array<T>, map: (value: T) => T): Array<T> {
  let copy: Array<T> | undefined
  for (let index = 0; index < values.length; index++) {
    if (!(index in values)) {
      continue
    }

    const value = values[index]!
    const mapped = map(value)
    if (!copy && Object.is(mapped, value)) {
      continue
    }

    copy ??= values.slice(0, index)
    copy[index] = mapped
  }

  if (!copy) {
    return values
  }

  copy.length = values.length

  return copy
}

type Schema = Record<string, unknown>

function normalizeResponsesValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return mapArray(value, normalizeResponsesValue)
  }

  return isRecord(value) ? normalizeResponsesToolSchema(value) : value
}

function mapGeminiSchemaChildren(schema: Schema, normalize: (node: Schema) => Schema): Schema {
  const visit = (value: unknown): unknown => isRecord(value) ? normalize(value) : value
  return mapRecord(schema, (key, value) => {
    if (geminiSchemaMapKeywords.has(key) && isRecord(value)) {
      return mapRecord(value, (_name, child) => visit(child))
    }

    if (geminiSingleSchemaKeywords.has(key)) {
      return visit(value)
    }

    if (geminiSchemaListKeywords.has(key) && Array.isArray(value)) {
      return mapArray(value, visit)
    }

    return value
  })
}

function hasNestedSchemaReference(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasNestedSchemaReference)
  }

  return isRecord(value) && hasSchemaReference(value)
}

// Scan all schema-bearing positions for real references without inspecting property names or
// literal data (default, const, enum, examples, unknown annotations).
function hasSchemaReference(schema: Schema): boolean {
  if (schemaReferenceKeywords.some((key) => Object.hasOwn(schema, key) && typeof schema[key] === "string")) {
    return true
  }

  for (const [key, value] of Object.entries(schema)) {
    if (schemaMapKeywords.has(key) && isRecord(value)) {
      if (Object.values(value).some(hasNestedSchemaReference)) {
        return true
      }
    } else if (nestedSchemaKeywords.has(key)) {
      if (hasNestedSchemaReference(value)) {
        return true
      }
    }
  }

  return false
}

// Responses rejects these otherwise valid Claude regex constraints. Adapt only what is sent
// upstream; the client keeps its original schema for tool validation. A schema that needs no
// change is returned as is, so a long tool list is not rebuilt on every request.
export function normalizeResponsesToolSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  return mapRecord(schema, (key, value) => {
    if (
      key === "pattern"
      && typeof value === "string"
      && hasUnsupportedPatternFeatures(value)
    ) {
      return removed
    }

    if (schemaMapKeywords.has(key) && isRecord(value)) {
      return mapRecord(value, (_name, nested) => normalizeResponsesValue(nested))
    }

    if (nestedSchemaKeywords.has(key)) {
      return normalizeResponsesValue(value)
    }

    return value
  })
}

const isNullableType = (type: unknown, name: string): boolean =>
  Array.isArray(type) && type.length === 2 && type.includes(name) && type.includes("null")

const isVacuousAnyOf = (value: unknown): boolean =>
  Array.isArray(value)
  && value.length > 0
  && value.every((arm) => arm === true || (isRecord(arm) && Object.keys(arm).length === 0))

function geminiArrayEnum(schema: Schema): Schema {
  const { enum: choices, items, type, description } = schema
  if (
    !Array.isArray(choices)
    || choices.length === 0
    || (type !== "array" && !isNullableType(type, "array"))
    || (description !== undefined && typeof description !== "string")
  ) {
    return schema
  }

  const notes: string[] = []
  let element: Schema | undefined
  if (choices.every(Array.isArray)) {
    // An enum of entire sequences is not an enum of their elements. Keep it as guidance on the wire.
    notes.push(`enum: ${JSON.stringify(choices)}`)
  } else if (
    isRecord(items)
    && !Object.hasOwn(items, "enum")
    && !Object.hasOwn(items, "const")
    && choices.every((choice) =>
      items.type === "integer" ? Number.isInteger(choice) :
        ["string", "number", "boolean"].includes(typeof choice) && typeof choice === items.type)
  ) {
    element = { ...items, enum: choices }
  } else {
    return schema
  }

  if (type !== "array") {
    notes.push(`type: ${JSON.stringify(type)}`)
  }

  const result: Schema = element === undefined ? { ...schema, type: "array" } : { ...schema, type: "array", items: element }
  delete result.enum
  if (isVacuousAnyOf(result.anyOf)) {
    delete result.anyOf
  }

  if (notes.length) {
    const hint = `{${notes.join(", ")}}`
    result.description = description ? `${description}\n\n${hint}` : hint
  }

  return result
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

function geminiObjectUnion(schema: Schema): Schema {
  const { anyOf, required, type, ...annotations } = schema
  if (!Array.isArray(anyOf) || !anyOf.length || (type !== "object" && !isNullableType(type, "object"))
    || (required !== undefined && !isStringList(required))
    || Object.keys(annotations).some((key) => key !== "description" && key !== "title")) {
    return schema
  }

  const alternatives: Schema[] = []
  let acceptsNull = false
  for (const arm of anyOf) {
    if (!isRecord(arm) || !isRecord(arm.properties) || (arm.type !== undefined && arm.type !== "object")
      || (arm.required !== undefined && !isStringList(arm.required))
      || Object.keys(arm).some((key) => !["properties", "type", "required", "description", "title"].includes(key))) {
      return schema
    }

    // An untyped properties/required branch matches null; a typed object branch does not.
    acceptsNull ||= arm.type === undefined
    const existingRequired = arm.required ?? []
    const addedRequired = required ? [...new Set(required)].filter((field) => !existingRequired.includes(field)) : []
    const branch = arm.type === "object" && addedRequired.length === 0
      ? arm
      : {
          ...arm,
          type: "object",
          ...(addedRequired.length > 0 && { required: [...new Set([...existingRequired, ...addedRequired])] }),
        }
    alternatives.push(branch)
  }

  if (type !== "object" && acceptsNull) {
    alternatives.push({ type: "null" })
  }

  return { ...annotations, anyOf: alternatives }
}

function normalizeGeminiNode(schema: Schema): Schema {
  const children = mapGeminiSchemaChildren(schema, normalizeGeminiNode)
  if (children.anyOf === undefined || isVacuousAnyOf(children.anyOf)) {
    return geminiArrayEnum(children)
  }

  return geminiObjectUnion(children)
}

function normalizeGeminiToolSchema(schema: Schema): Schema {
  if (hasSchemaReference(schema)) {
    return schema
  }

  return normalizeGeminiNode(schema)
}

export const normalizeGeminiChatTools = (tools: Tool[]): Tool[] => mapArray(tools, (tool) => {
  const parameters = normalizeGeminiToolSchema(tool.function.parameters)
  return parameters === tool.function.parameters ? tool : { ...tool, function: { ...tool.function, parameters } }
})

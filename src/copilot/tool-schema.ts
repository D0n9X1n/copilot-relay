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

// An allOf or anyOf arm describes its parent's own value. Every other keyword above reaches a
// separate value: a property, or an array element.
const geminiSchemaArmKeywords = new Set([
  "allOf",
  "anyOf",
])

// Each can admit values that are not arrays, so an added array type could leave no valid value.
const geminiTypeDecidingKeywords = ["enum", "const", "anyOf", "oneOf", "allOf", "not"]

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

function mapGeminiSchemaChildren(
  schema: Schema,
  normalizeValue: (node: Schema) => Schema,
  normalizeArm: (node: Schema) => Schema,
): Schema {
  const visit = (normalize: (node: Schema) => Schema) => (value: unknown): unknown =>
    isRecord(value) ? normalize(value) : value
  const visitValue = visit(normalizeValue)
  const visitArm = visit(normalizeArm)
  return mapRecord(schema, (key, value) => {
    if (geminiSchemaMapKeywords.has(key) && isRecord(value)) {
      return mapRecord(value, (_name, child) => visitValue(child))
    }

    if (geminiSingleSchemaKeywords.has(key)) {
      return visitValue(value)
    }

    if (geminiSchemaListKeywords.has(key) && Array.isArray(value)) {
      return mapArray(value, geminiSchemaArmKeywords.has(key) ? visitArm : visitValue)
    }

    return value
  })
}

const referenceValues = (schema: Schema): string[] => schemaReferenceKeywords.flatMap((key) => {
  const reference = schema[key]
  return Object.hasOwn(schema, key) && typeof reference === "string" ? [reference] : []
})

function hasNestedSchemaReference(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasNestedSchemaReference)
  }

  return isRecord(value) && hasSchemaReference(value)
}

// Scan all schema-bearing positions for real references without inspecting property names or
// literal data (default, const, enum, examples, unknown annotations).
function hasSchemaReference(schema: Schema): boolean {
  if (referenceValues(schema).length > 0) {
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

// Copilot rejects these models' declarations when a node has items but no type. Adding "array"
// narrows a typeless node, which also admitted values that are not arrays. The change moves no
// node, so every reference still resolves to the same place.
function geminiArrayItems(schema: Schema): Schema {
  const { items } = schema
  if (
    !Object.hasOwn(schema, "items")
    || Object.hasOwn(schema, "type")
    || (items !== true && !isRecord(items))
    || referenceValues(schema).length > 0
    || geminiTypeDecidingKeywords.some((key) => Object.hasOwn(schema, key))
  ) {
    return schema
  }

  return { ...schema, type: "array" }
}

function normalizeGeminiNode(schema: Schema): Schema {
  const children = mapGeminiSchemaChildren(
    schema,
    (node) => normalizeGeminiNode(geminiArrayItems(node)),
    normalizeGeminiNode,
  )

  if (children.anyOf === undefined || isVacuousAnyOf(children.anyOf)) {
    return geminiArrayEnum(children)
  }

  return geminiObjectUnion(children)
}

function typeGeminiArrays(schema: Schema): Schema {
  return mapGeminiSchemaChildren(schema, (node) => typeGeminiArrays(geminiArrayItems(node)), typeGeminiArrays)
}

const arrayIndexToken = /^(0|[1-9][0-9]*)$/

// Resolves a local JSON Pointer reference (RFC 6901) within the declaration. Anything else, such as
// an anchor, a malformed escape or a key that is not there, resolves to nothing.
function resolveLocalPointer(root: Schema, reference: string): unknown {
  let pointer: string
  try {
    pointer = decodeURIComponent(reference)
  } catch {
    return undefined
  }

  if (pointer === "#") {
    return root
  }

  if (!pointer.startsWith("#/")) {
    return undefined
  }

  let node: unknown = root
  for (const token of pointer.slice(2).split("/")) {
    if (/~(?![01])/.test(token)) {
      return undefined
    }

    const key = token.replaceAll("~1", "/").replaceAll("~0", "~")
    if (Array.isArray(node) && arrayIndexToken.test(key) && Number(key) < node.length) {
      node = node[Number(key)]
    } else if (isRecord(node) && Object.hasOwn(node, key)) {
      node = node[key]
    } else {
      return undefined
    }
  }

  return node
}

const isArrayType = (type: unknown): boolean => type === "array" || isNullableType(type, "array")

// A $ref is ANDed with the node that holds it, so a node accepts only what every node along its
// chain of $ref pointers accepts, and the first own type along the chain holds for it too.
function referencedArrayType(root: Schema, schema: Schema): unknown {
  const seen = new Set<unknown>([schema])
  let node = schema
  while (!Object.hasOwn(node, "type")) {
    const reference = node.$ref
    if (!Object.hasOwn(node, "$ref") || typeof reference !== "string" || referenceValues(node).length !== 1) {
      return undefined
    }

    const target = resolveLocalPointer(root, reference)
    if (!isRecord(target) || seen.has(target)) {
      return undefined
    }

    seen.add(target)
    node = target
  }

  return isArrayType(node.type) ? node.type : undefined
}

// Copilot does not resolve references for these models, so a node's own type decides what the
// model sends. Copying the array type its reference already requires changes nothing a validator
// accepts.
function geminiReferencedArrayType(schema: Schema, root: Schema): Schema {
  if (!Object.hasOwn(schema, "items") || Object.hasOwn(schema, "type") || !Object.hasOwn(schema, "$ref")) {
    return schema
  }

  const type = referencedArrayType(root, schema)
  if (type === undefined) {
    return schema
  }

  return { ...schema, type: Array.isArray(type) ? [...type] : type }
}

function copyGeminiReferencedTypes(schema: Schema, root: Schema): Schema {
  const visitArm = (node: Schema): Schema => copyGeminiReferencedTypes(node, root)
  return mapGeminiSchemaChildren(schema, (node) => visitArm(geminiReferencedArrayType(node, root)), visitArm)
}

// Literal data counts too, so the check errs toward leaving reference nodes as they are.
function hasId(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasId)
  }

  return isRecord(value) && ((Object.hasOwn(value, "$id") && typeof value.$id === "string") || Object.values(value).some(hasId))
}

// A reference the walk does not enter, or one into another document, could read a node from a
// negated or exclusive position, where narrowing that node would widen the declaration. The walk
// enters only records, so a reference under any other entry counts as outside it.
function hasReferenceOutsideGeminiWalk(schema: Schema): boolean {
  if (referenceValues(schema).some((reference) => !reference.startsWith("#"))) {
    return true
  }

  const outside = (child: unknown): boolean =>
    isRecord(child) ? hasReferenceOutsideGeminiWalk(child) : hasNestedSchemaReference(child)
  return Object.entries(schema).some(([key, value]) => {
    if (geminiSchemaMapKeywords.has(key) && isRecord(value)) {
      return Object.values(value).some(outside)
    }

    if (geminiSingleSchemaKeywords.has(key) && isRecord(value)) {
      return hasReferenceOutsideGeminiWalk(value)
    }

    if (geminiSchemaListKeywords.has(key) && Array.isArray(value)) {
      return value.some(outside)
    }

    if (schemaMapKeywords.has(key) && isRecord(value)) {
      return Object.values(value).some(hasNestedSchemaReference)
    }

    return nestedSchemaKeywords.has(key) && hasNestedSchemaReference(value)
  })
}

function normalizeGeminiToolSchema(schema: Schema): Schema {
  if (!hasSchemaReference(schema)) {
    return normalizeGeminiNode(schema)
  }

  // A rewrite that moves a node could break a reference, so a declaration with references only gets
  // types added, and none when a reference sits where the walk cannot follow it.
  if (hasReferenceOutsideGeminiWalk(schema)) {
    return schema
  }

  // Reference nodes read their targets after the other nodes are typed. A $id below the root gives
  // the pointers inside it another base, so they are not resolved.
  const typed = typeGeminiArrays(schema)
  if (Object.values(typed).some(hasId)) {
    return typed
  }

  return copyGeminiReferencedTypes(typed, typed)
}

export const normalizeGeminiChatTools = (tools: Tool[]): Tool[] => mapArray(tools, (tool) => {
  const parameters = normalizeGeminiToolSchema(tool.function.parameters)
  return parameters === tool.function.parameters ? tool : { ...tool, function: { ...tool.function, parameters } }
})

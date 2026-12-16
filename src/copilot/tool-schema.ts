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

// Only schema positions can contain references. A property name or literal default is data.
function visitSchemaReferences(value: unknown, visit: (node: Schema) => void): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      visitSchemaReferences(entry, visit)
    }

    return
  }

  if (!isRecord(value)) {
    return
  }

  if (schemaReferenceKeywords.some((key) => Object.hasOwn(value, key) && typeof value[key] === "string")) {
    visit(value)
  }

  for (const [key, child] of Object.entries(value)) {
    if (schemaMapKeywords.has(key) && isRecord(child)) {
      for (const entry of Object.values(child)) {
        visitSchemaReferences(entry, visit)
      }
    } else if (nestedSchemaKeywords.has(key)) {
      visitSchemaReferences(child, visit)
    }
  }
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

function geminiUntypedItems(schema: Schema): Schema {
  const { description, title, default: fallback, ...constraints } = schema
  if (Object.keys(constraints).some((key) => !["items", "minItems", "maxItems", "uniqueItems"].includes(key))) {
    return schema
  }

  // JSON Schema ignores items for non-arrays. A bare type: "array" would rule those inputs out.
  return {
    ...description !== undefined && { description },
    ...title !== undefined && { title },
    ...fallback !== undefined && { default: fallback },
    anyOf: [
      { type: "array", ...constraints },
      { type: ["object", "string", "number", "boolean", "null"] },
    ],
  }
}

function normalizeGeminiNode(schema: Schema, root = false): Schema {
  const children = mapGeminiSchemaChildren(schema, normalizeGeminiNode)
  if (!root && children.type === undefined && isRecord(children.items)) {
    return geminiUntypedItems(children)
  }

  if (children.anyOf === undefined || isVacuousAnyOf(children.anyOf)) {
    return geminiArrayEnum(children)
  }

  return geminiObjectUnion(children)
}

const hasReferenceScope = (node: Schema): boolean =>
  node.$id !== undefined || node.id !== undefined || node.$dynamicRef !== undefined || node.$recursiveRef !== undefined

function resolveLocalTarget(root: Schema, ref: unknown, pinned: Set<Schema>): Schema | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#/") || ref.includes("%")) {
    return undefined
  }

  const parts = ref.slice(2).split("/")
  let target = root
  for (let index = 0; index < parts.length; index++) {
    const keyword = parts[index]
    let child = target[keyword]
    if (schemaMapKeywords.has(keyword)) {
      const name = parts[++index]
      if (name === undefined || /~(?![01])/.test(name)) {
        return undefined
      }

      const key = name.replaceAll("~1", "/").replaceAll("~0", "~")
      if (!isRecord(child) || !Object.hasOwn(child, key)) {
        return undefined
      }

      child = child[key]
    } else if (!geminiSingleSchemaKeywords.has(keyword)) {
      return undefined
    }

    if (!isRecord(child) || hasReferenceScope(child) || child.$ref !== undefined) {
      return undefined
    }

    target = child
    pinned.add(target)
  }

  return target
}

function normalizeGeminiToolSchema(schema: Schema): Schema {
  const references: Schema[] = []
  visitSchemaReferences(schema, (node) => references.push(node))
  if (!references.length) {
    return normalizeGeminiNode(schema, true)
  }

  const pinned = new Set<Schema>()
  const arrayTypes = new Map<Schema, unknown>()
  let canMoveItems = true
  for (const node of references) {
    const target = resolveLocalTarget(schema, node.$ref, pinned)
    if (!target || hasReferenceScope(node)) {
      canMoveItems = false
    } else if (target.type === "array" || isNullableType(target.type, "array")) {
      arrayTypes.set(node, target.type)
    }
  }

  // A pointer may name an items schema directly. Keep its path and target intact, and never
  // apply the enum or object-union rewrites to a declaration containing references.
  const visit = (node: Schema): Schema => {
    if (hasReferenceScope(node)) {
      return node
    }

    if (typeof node.$ref === "string") {
      const type = arrayTypes.get(node)
      if (type === undefined) {
        return node
      }

      // A reference's own items can contain another reference. Never descend into its target.
      const children = mapGeminiSchemaChildren(node, visit)
      return node.type === undefined && isRecord(node.items) ? { ...children, type } : children
    }

    const children = mapGeminiSchemaChildren(node, visit)
    if (canMoveItems && node !== schema && !pinned.has(node) && node.type === undefined && isRecord(node.items)) {
      return geminiUntypedItems(children)
    }

    return children
  }

  return visit(schema)
}

export const normalizeGeminiChatTools = (tools: Tool[]): Tool[] => mapArray(tools, (tool) => {
  const parameters = normalizeGeminiToolSchema(tool.function.parameters)
  return parameters === tool.function.parameters ? tool : { ...tool, function: { ...tool.function, parameters } }
})

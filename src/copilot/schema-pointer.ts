export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type Schema = Record<string, unknown>

const schemaReferenceKeywords = ["$ref", "$dynamicRef", "$recursiveRef"] as const

export const referenceValues = (schema: Schema): string[] => schemaReferenceKeywords.flatMap((key) => {
  const reference = schema[key]
  return Object.hasOwn(schema, key) && typeof reference === "string" ? [reference] : []
})

export const isNullableType = (type: unknown, name: string): boolean =>
  Array.isArray(type) && type.length === 2 && type.includes(name) && type.includes("null")

const arrayIndexToken = /^(0|[1-9][0-9]*)$/

// Resolves a local JSON Pointer reference (RFC 6901) within the declaration. Anything else, such as
// an anchor, a malformed escape or a key that is not there, resolves to nothing.
export function resolveLocalPointer(
  root: Schema,
  reference: string,
  pinned?: Set<unknown>,
): unknown {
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

    pinned?.add(node)
  }

  return node
}

const isArrayType = (type: unknown): boolean => type === "array" || isNullableType(type, "array")

// A $ref is ANDed with the node that holds it, so a node accepts only what every node along its
// chain of $ref pointers accepts, and the first own type along the chain holds for it too.
export function referencedArrayType(root: Schema, schema: Schema): unknown {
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

// Literal data counts too, so the check errs toward leaving reference nodes as they are.
export function hasId(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasId)
  }

  return isRecord(value) && ((Object.hasOwn(value, "$id") && typeof value.$id === "string") || Object.values(value).some(hasId))
}

import path from "node:path"

import { parse, TomlError } from "smol-toml"

import { readFileSnapshot } from "~/lib/atomic-file"
import { checkClientProfile, prepareFiles, SetupInputError, type PreparedSetup } from "~/lib/setup-files"
import { buildCodexCatalog, type CatalogModel } from "./catalog"
import { readInstalledCodexModels } from "./installed-models"

export const codexProviderId = "copilot-relay"

export interface CodexConfigInput {
  // The relay's inbound apiKey; Codex sends it as x-api-key when set.
  apiKey?: string
  // The relay's base URL without /v1.
  baseUrl: string
  catalogPath: string
  // Model IDs the catalog lists, the first being the default.
  models: Array<string>
}

export interface CodexSetupInput extends Omit<CodexConfigInput, "models"> {
  codexHome: string
  models: Array<CatalogModel>
  // Create $CODEX_HOME when Codex has not run here yet.
  force?: boolean
}

export interface CodexSetupResult {
  configPath: string
  // Codex is not installed for this user: $CODEX_HOME does not exist, so nothing was written.
  skipped: boolean
  changed: boolean
}

/** config.toml holds the relay's provider in a form the relay will not rewrite safely. */
export class CodexConfigError extends SetupInputError {
  constructor(message: string) {
    super(message)
    this.name = "CodexConfigError"
  }
}

type TomlTable = Record<string, unknown>

const isTable = (value: unknown): value is TomlTable =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)

const tomlString = (value: string): string => JSON.stringify(value)

// Integers past JavaScript's safe range, such as a 64-bit byte limit, are valid TOML.
const parseOptions = { integersAsBigInt: "asNeeded" } as const

const providerPath = ["model_providers", codexProviderId]

// The provider table as config.toml lines, and as the value TOML reads from those lines.
const ownershipMarker = "# Written by copilot-relay setup; edits in this table are replaced on the next setup."
const previousMarker = "# Written by copilot-relay start (codexSetup); edits in this table are replaced on the next start."

const providerBlock = (input: CodexConfigInput): Array<string> => [
  `[model_providers.${codexProviderId}]`,
  ownershipMarker,
  `name = ${tomlString(codexProviderId)}`,
  `base_url = ${tomlString(`${input.baseUrl}/v1`)}`,
  "wire_api = \"responses\"",
  "requires_openai_auth = false",
  "supports_websockets = false",
  ...(input.apiKey ? [`http_headers = { "x-api-key" = ${tomlString(input.apiKey)} }`] : []),
]

const providerValue = (input: CodexConfigInput): TomlTable => ({
  name: codexProviderId,
  base_url: `${input.baseUrl}/v1`,
  wire_api: "responses",
  requires_openai_auth: false,
  supports_websockets: false,
  ...(input.apiKey ? { http_headers: { "x-api-key": input.apiKey } } : {}),
})

const isProviderPath = (parts: Array<string>): boolean =>
  providerPath.every((part, index) => parts[index] === part)

// Where the quote that opened just before `from` closes, or -1. Basic strings skip backslash escapes.
const findClose = (line: string, from: number, quote: string): number => {
  let at = from
  while (at < line.length) {
    if (quote === "\"" && line[at] === "\\") {
      at += 2
    } else if (line[at] === quote) {
      return at
    } else {
      at++
    }
  }

  return -1
}

const unescapeBasic = (raw: string): string => {
  try {
    return JSON.parse(`"${raw}"`) as string
  } catch {
    return raw
  }
}

const skipSpace = (line: string, from: number): number => {
  let at = from
  while (line[at] === " " || line[at] === "\t") {
    at++
  }

  return at
}

const bareKey = /[A-Za-z0-9_-]+/y

// The dotted key starting at `start`, as its unquoted parts, and the index after it.
const readKey = (line: string, start: number): { parts: Array<string>; end: number } | undefined => {
  const parts: Array<string> = []
  let at = skipSpace(line, start)
  while (at < line.length) {
    const quote = line[at]!
    if (quote === "\"" || quote === "'") {
      const close = findClose(line, at + 1, quote)
      if (close === -1) {
        return undefined
      }

      const raw = line.slice(at + 1, close)
      parts.push(quote === "\"" ? unescapeBasic(raw) : raw)
      at = close + 1
    } else {
      bareKey.lastIndex = at
      const match = bareKey.exec(line)
      if (!match) {
        return undefined
      }

      parts.push(match[0])
      at = bareKey.lastIndex
    }

    at = skipSpace(line, at)
    if (line[at] !== ".") {
      return { parts, end: at }
    }

    at = skipSpace(line, at + 1)
  }

  return undefined
}

// A table header's path, or undefined when the line is not a header.
const readHeader = (line: string): Array<string> | undefined => {
  const open = /^\s*\[\[?/.exec(line)
  if (!open) {
    return undefined
  }

  const key = readKey(line, open[0].length)
  if (!key) {
    return undefined
  }

  const close = open[0].trimStart() === "[[" ? "]]" : "]"
  const rest = line.slice(key.end)
  if (!rest.startsWith(close) || !/^\s*(?:#.*)?$/.test(rest.slice(close.length))) {
    return undefined
  }

  return key.parts
}

// The key a `key = value` line assigns, or undefined for any other line.
const readAssignedKey = (line: string): Array<string> | undefined => {
  const key = readKey(line, 0)
  if (!key || line[key.end] !== "=") {
    return undefined
  }

  return key.parts
}

type StringState = "" | "\"\"\"" | "'''"

// The multi-line string delimiter still open at the end of a line, or "" when none is.
const stringStateAfter = (line: string, state: StringState): StringState => {
  let open = state
  let at = 0
  while (at < line.length) {
    const char = line[at]!
    if (open === "\"\"\"" && char === "\\") {
      at += 2
    } else if (open !== "" && line.startsWith(open, at)) {
      at += 3
      // A closing delimiter can be followed by up to two quotes that belong to the string.
      while (line[at] === open[0]) {
        at++
      }

      open = ""
    } else if (open !== "") {
      at++
    } else if (char === "#") {
      return ""
    } else if (line.startsWith("\"\"\"", at) || line.startsWith("'''", at)) {
      open = line.slice(at, at + 3) as StringState
      at += 3
    } else if (char === "\"" || char === "'") {
      const close = findClose(line, at + 1, char)
      at = close === -1 ? line.length : close + 1
    } else {
      at++
    }
  }

  return open
}

interface ParsedLine {
  text: string
  // The table this line belongs to, as its path parts; [] before the first header.
  table: Array<string>
  header: boolean
  // The key this line assigns, relative to its table.
  key?: Array<string>
}

// Each line with its table and, for a header or an assignment, what it names. A line inside a
// multi-line string names nothing.
const parseLines = (lines: Array<string>): Array<ParsedLine> => {
  const parsed: Array<ParsedLine> = []
  let table: Array<string> = []
  let state: StringState = ""
  for (const text of lines) {
    if (state !== "") {
      parsed.push({ text, table, header: false })
    } else {
      const header = readHeader(text)
      if (header) {
        table = header
      }

      const key = header ? undefined : readAssignedKey(text)
      parsed.push({ text, table, header: header !== undefined, ...(key && { key }) })
    }

    state = stringStateAfter(text, state)
  }

  return parsed
}

const parseToml = (text: string): TomlTable => {
  try {
    return parse(text, parseOptions) as TomlTable
  } catch (error) {
    if (error instanceof TomlError) {
      // The parser's message quotes the line, which can hold a credential, so only its number is kept.
      throw new CodexConfigError(`config.toml is not valid TOML (line ${error.line}); fix it before retrying setup.`)
    }

    throw error
  }
}

// A parsed TOML value in a form two parses can be compared by: every value tagged with its type, so
// a string never matches a number or a date, and table keys sorted.
const canonical = (value: unknown): unknown => {
  if (value instanceof Date) {
    return ["date", value.toISOString()]
  }

  if (Array.isArray(value)) {
    return ["array", value.map(canonical)]
  }

  if (isTable(value)) {
    return ["table", Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))]
  }

  if (typeof value === "number" && Object.is(value, -0)) {
    return ["number", "-0"]
  }

  return [typeof value, String(value)]
}

const sameToml = (left: TomlTable, right: TomlTable): boolean =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))

const parsesTo = (text: string): TomlTable | undefined => {
  try {
    return parse(text, parseOptions) as TomlTable
  } catch {
    return undefined
  }
}

/**
 * config.toml with the relay's provider selected.
 *
 * Sets the top-level model_provider and model_catalog_json, and model to the first eligible selection. Replaces the [model_providers.copilot-relay] table, or appends it.
 * The edit works line by line so comments and layout stay, and is then checked by parsing: unless
 * the result reads as the original with only those values changed, it throws instead.
 */
const editParsedConfig = (text: string, input: CodexConfigInput, original: TomlTable): string => {
  for (const key of ["model", "model_provider", "model_catalog_json"]) {
    if (original[key] !== undefined && typeof original[key] !== "string") {
      throw new CodexConfigError(`Codex ${key} is not a string; left unchanged.`)
    }
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const parsed = parseLines(text.length === 0 ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/))

  for (const [index, line] of parsed.entries()) {
    if (line.key === undefined || isProviderPath(line.table)) {
      continue
    }

    const assigned = [...line.table, ...line.key]
    if (isProviderPath(assigned)) {
      throw new CodexConfigError(
        `config.toml line ${index + 1} defines model_providers.${codexProviderId} outside its own table; move it into [model_providers.${codexProviderId}] or remove it.`,
      )
    }

    if (assigned.length === 1 && assigned[0] === "model_providers") {
      throw new CodexConfigError(
        `config.toml line ${index + 1} defines model_providers as an inline table, which cannot take a [model_providers.${codexProviderId}] table; write it as [model_providers.<name>] tables.`,
      )
    }
  }

  const providerLines = parsed.filter((line) => isProviderPath(line.table))
  if (providerLines.length && !providerLines.some((line) => line.text === ownershipMarker || line.text === previousMarker)) {
    throw new CodexConfigError("The existing copilot-relay provider is not owned by setup; left unchanged.")
  }

  const provider = isTable(original.model_providers) ? original.model_providers[codexProviderId] : undefined
  if (isTable(provider)) {
    const managedKeys = new Set(["name", "base_url", "wire_api", "requires_openai_auth", "supports_websockets", "http_headers"])
    const headers = provider.http_headers
    if (Object.keys(provider).some((key) => !managedKeys.has(key)) || (headers !== undefined && (!isTable(headers) || Object.keys(headers).some((name) => name !== "x-api-key")))) {
      throw new CodexConfigError("The relay provider has additional, unmanaged settings. No files written.")
    }
  }

  // Drop the managed table and its subtables; they are written fresh at the end.
  const kept = parsed.filter((line) => !isProviderPath(line.table))
  const lines = kept.map((line) => line.text)
  let firstHeader = kept.findIndex((line) => line.header)
  if (firstHeader === -1) {
    firstHeader = lines.length
  }

  const model = input.models[0]
  if (!model) {
    throw new CodexConfigError("No eligible Codex model selected.")
  }

  const settings: Array<[string, string]> = [
    ["model_provider", codexProviderId],
    ["model_catalog_json", input.catalogPath],
    ["model", model],
  ]
  const inserted: Array<string> = []
  for (const [key, value] of settings) {
    const existing = kept.findIndex((line, index) => index < firstHeader && line.key?.length === 1 && line.key[0] === key)
    if (existing === -1) {
      inserted.push(`${key} = ${tomlString(value)}`)
    } else {
      lines[existing] = `${key} = ${tomlString(value)}`
    }
  }

  if (inserted.length > 0) {
    // New keys go after the last top-level line, before the blank lines that end the region.
    let insertAt = firstHeader
    while (insertAt > 0 && lines[insertAt - 1]!.trim() === "") {
      insertAt--
    }

    const needsGap = insertAt === firstHeader && firstHeader < lines.length
    lines.splice(insertAt, 0, ...inserted, ...(needsGap ? [""] : []))
  }

  while (lines.length > 0 && lines.at(-1)!.trim() === "") {
    lines.pop()
  }

  const block = providerBlock(input)
  const result = (lines.length > 0 ? [...lines, "", ...block] : block).join(eol) + eol

  const otherProviders = isTable(original.model_providers) ? original.model_providers : {}
  const expected: TomlTable = {
    ...original,
    model_provider: codexProviderId,
    model_catalog_json: input.catalogPath,
    model,
    model_providers: { ...otherProviders, [codexProviderId]: providerValue(input) },
  }
  const actual = parsesTo(result)
  if (actual === undefined || !sameToml(actual, expected)) {
    throw new CodexConfigError(
      `config.toml could not be edited without changing other settings; add the ${codexProviderId} provider by hand.`,
    )
  }

  return result
}

export const editCodexConfig = (text: string, input: CodexConfigInput): string => editParsedConfig(text, input, parseToml(text))

export const planCodexSetup = async (input: CodexSetupInput, askCodex = readInstalledCodexModels): Promise<PreparedSetup> => {
  const configPath = path.join(input.codexHome, "config.toml")
  const unavailable = await checkClientProfile("Codex", configPath, input.force)
  if (unavailable) {
    return unavailable
  }

  const config = await readFileSnapshot(configPath)
  const original = parseToml(config.raw ?? "")
  const next = editParsedConfig(config.raw ?? "", { ...input, models: input.models.map((model) => model.id) }, original)
  const catalog = await readFileSnapshot(input.catalogPath)
  if (config.resolvedPath === catalog.resolvedPath) {
    throw new CodexConfigError("Codex settings and catalog resolve to the same file.")
  }

  const installed = await askCodex()
  const entries = buildCodexCatalog(input.models, installed.entries)
  const content = `${JSON.stringify(entries, null, 2)}\n`
  if (catalog.raw !== null && catalog.raw !== content) {
    const providers = original.model_providers
    if (!isTable(providers) || !Object.hasOwn(providers, codexProviderId) || original.model_catalog_json !== input.catalogPath) {
      throw new CodexConfigError("The existing catalog is not owned by this Codex configuration; left unchanged.")
    }

    let existing: unknown
    try {
      existing = JSON.parse(catalog.raw)
    } catch {
      throw new CodexConfigError("The existing Codex catalog is not valid JSON; left unchanged.")
    }

    if (!isTable(existing) || !Array.isArray(existing.models) || !existing.models.every((row) => isTable(row) && typeof row.slug === "string")) {
      throw new CodexConfigError("The existing Codex catalog has unexpected contents; left unchanged.")
    }
  }

  const profile = typeof original.profile === "string" && isTable(original.profiles) ? original.profiles[original.profile] : undefined
  const desired: TomlTable = { model: input.models[0]?.id, model_provider: codexProviderId, model_catalog_json: input.catalogPath }
  const overrides = isTable(profile) ? Object.keys(desired).filter((key) => profile[key] !== undefined && profile[key] !== desired[key]) : []
  const details = [
    ...(overrides.length ? [`The active Codex profile overrides ${overrides.join(", ")}; inspect the profile before launching Codex.`] : []),
    ...(installed.problem ? [`${installed.problem}. Every model uses an entry built by the relay.`] : []),
  ]
  return prepareFiles(configPath, [
    { snapshot: catalog, content },
    { snapshot: config, content: next, ownerOnly: true },
  ], {
    ...(overrides.length && { status: "overridden" as const, summary: "Your active Codex profile uses different settings.", action: "Check the model and provider in your active Codex profile." }),
    ...(!overrides.length && installed.problem && { action: `Restart Codex to load the models. ${installed.problem}, so they use the relay's own entries.` }),
    ...(details.length && { detail: details.join(" ") }),
  })
}

export const applyCodexSetup = async (input: CodexSetupInput): Promise<CodexSetupResult> => {
  const outcome = await (await planCodexSetup(input)).apply()
  if (outcome.status === "failed") {
    throw new CodexConfigError(outcome.detail ?? "Codex settings verification failed.")
  }

  return { configPath: outcome.path, changed: outcome.status === "applied", skipped: outcome.status === "skipped" }
}

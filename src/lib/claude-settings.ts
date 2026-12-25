import { createHash } from "node:crypto"

import type { CatalogModel } from "~/codex/catalog"
import { readFileSnapshot } from "./atomic-file"
import { redactedMarker } from "./redact"
import { prepareFiles, staticSetup, type PreparedSetup } from "./setup-files"
import { printableCell } from "./terminal"

interface ClaudeConnection {
  baseUrl: string
  apiKey?: string
  models: CatalogModel[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const contextLabel = (tokens: number): string => {
  if (tokens >= 1_000_000) {
    return "1M"
  }

  return tokens % 1_000 === 0 ? `${tokens / 1_000}K` : tokens.toLocaleString("en-US")
}

interface SavedOption {
  model: string
  label?: string
  description?: string
  behavesAs?: string
}

const validOption = (option: unknown): option is SavedOption => isRecord(option) && typeof option.model === "string"
  && ["label", "description", "behavesAs"].every((key) => option[key] === undefined || typeof option[key] === "string")

// Presentation matches accept only casing and a trailing client selector, never aliases or labels.
const pickerId = (id: string): string => id.replace(/\[1m\]$/i, "").toLowerCase()
const provenance = "Via Copilot Relay"
const descriptionsKey = "COPILOT_RELAY_MANAGED_DESCRIPTIONS"

// Track only generated text, bound to its model so reordering or giving a different row the
// same description cannot transfer ownership. No extra fields go in the public picker options.
const descriptionStamp = (id: string, description: string): string =>
  createHash("sha256").update(JSON.stringify([id, description])).digest("hex")

const modelCost = (capabilities: CatalogModel["capabilities"]): string | undefined => {
  const { price, multiplier } = capabilities ?? {}
  if (price !== undefined) {
    return `$${price.input} input / $${price.output} output per 1M tokens`
  }

  return multiplier === undefined ? undefined : `${multiplier}× premium request multiplier`
}

const catalogDescription = (capabilities: CatalogModel["capabilities"]): string =>
  [provenance, modelCost(capabilities)].filter(Boolean).join(" · ")

// Titles and quick exploration need no strong model, so Claude Code gets the cheapest priced one for
// them: by output price, as `models` ranks cost, then by input price. Without prices, the first.
const cheapestIndex = (models: CatalogModel[]): number => {
  const [cheapest] = models
    .flatMap(({ capabilities }, index) => capabilities?.price ? [{ index, ...capabilities.price }] : [])
    .sort((a, b) => a.output - b.output || a.input - b.input)
  return cheapest?.index ?? 0
}

const catalogContextTag = /\s*(?:\(\d[\d,.]*(?:[KM](?: context)?| context)\)|\[1m\])/gi

const buildPicker = (models: CatalogModel[], saved: SavedOption[], previousStamps: string, plain: (value?: string) => string) => {
  const existing = new Map<string, SavedOption | undefined>()
  for (const row of saved) {
    const id = pickerId(row.model)
    existing.set(id, existing.has(id) ? undefined : row)
  }

  const previous = new Set(previousStamps.split(" "))
  const generated: string[] = []
  const options = models.map(({ id, capabilities }) => {
    const key = pickerId(id)
    const row = existing.get(key)
    let description = plain(row?.description)
    if (!description || previous.has(descriptionStamp(key, description))) {
      description = catalogDescription(capabilities)
      generated.push(descriptionStamp(key, description))
    }

    const window = capabilities?.limits?.max_context_window_tokens
    const name = plain(capabilities?.name).replace(catalogContextTag, "").trim() || id
    return {
      model: (window ?? 0) >= 1_000_000 ? `${id}[1m]` : id,
      label: window === undefined ? name : `${name} (${contextLabel(window)} context)`,
      description,
      ...(row?.behavesAs && plain(row.behavesAs) === row.behavesAs && { behavesAs: row.behavesAs }),
    }
  })
  return { options, stamps: generated.join(" ") }
}

const modelKeys = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]
// Claude Code reads this for background work and its haiku alias. The marker holds the value setup
// wrote, so a later run can tell its own choice from the user's.
const backgroundKey = "ANTHROPIC_DEFAULT_HAIKU_MODEL"
const backgroundMarker = "COPILOT_RELAY_MANAGED_BACKGROUND_MODEL"
const foreignCredentialKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS"]
const providerKeys = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]

export const planClaudeConfig = async ({ configPath, baseUrl, apiKey, models }: ClaudeConnection & { configPath: string }): Promise<PreparedSetup> => {
  const snapshot = await readFileSnapshot(configPath)
  const failed = (detail: string) => staticSetup({ path: configPath, status: "failed", detail })
  let parsed: unknown
  try {
    parsed = JSON.parse(snapshot.raw ?? "{}")
  } catch {
    return failed("Settings are not valid JSON; left unchanged.")
  }

  if (!isRecord(parsed) || (parsed.env !== undefined && !isRecord(parsed.env)) || (parsed.model !== undefined && typeof parsed.model !== "string") || (parsed.modelPicker !== undefined && !isRecord(parsed.modelPicker))) {
    return failed("Settings contain an unexpected value type; left unchanged.")
  }

  const env = parsed.env ?? {}
  const picker = parsed.modelPicker ?? {}
  const saved = picker.options === undefined ? [] : picker.options
  const managedEnv = [...modelKeys, descriptionsKey, backgroundMarker, "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_MAX_OUTPUT_TOKENS"]
  if (
    !Array.isArray(saved) || !saved.every(validOption)
    || (picker.replaceBuiltInOptions !== undefined && typeof picker.replaceBuiltInOptions !== "boolean")
    || managedEnv.some((key) => env[key] !== undefined && typeof env[key] !== "string")
  ) {
    return failed("Settings contain an invalid picker or environment override; left unchanged.")
  }

  const token = apiKey || "dummy"
  const conflicting = [
    ...(process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_BASE_URL !== baseUrl ? ["ANTHROPIC_BASE_URL"] : []),
    ...(process.env.ANTHROPIC_AUTH_TOKEN && process.env.ANTHROPIC_AUTH_TOKEN !== token ? ["ANTHROPIC_AUTH_TOKEN"] : []),
    ...[...foreignCredentialKeys, ...providerKeys].filter((key) => process.env[key]),
  ]
  if (conflicting.length) {
    return staticSetup({ path: configPath, status: "overridden", summary: "Your shell selects a different provider.", action: "Use --details to see which shell settings to clear, then run setup again.", detail: `Clear conflicting environment settings before setup: ${conflicting.join(", ")}. No files written.` })
  }

  if (parsed.apiKeyHelper || env.ANTHROPIC_API_KEY || env.ANTHROPIC_CUSTOM_HEADERS || providerKeys.some((key) => env[key])) {
    return staticSetup({ path: configPath, status: "manual", summary: "Claude Code already uses another provider or key.", action: "Remove the conflicting setting before running setup again.", detail: "Remove the other provider, API key, custom headers or key helper before changing the endpoint. No files written." })
  }

  const savedToken = env.ANTHROPIC_AUTH_TOKEN
  const prior = typeof savedToken === "string" && savedToken !== token && savedToken !== "dummy" ? savedToken.trim() : ""
  // Relay keys have at least 16 characters. Shorter foreign tokens can be ordinary words:
  // protect the whole field, but don't treat a substring of a model name as a credential.
  const secrets = [apiKey, prior.length >= 16 ? prior : undefined]
    .filter((key): key is string => typeof key === "string" && key !== "")
    .sort((a, b) => b.length - a.length)
  const plain = (value = "") => {
    const text = printableCell(value).trim()
    return prior && text === prior ? redactedMarker : secrets.reduce((out, key) => out.replaceAll(key, redactedMarker), text)
  }

  if (models.some(({ id }) => !id || plain(id) !== id)) {
    return failed("A selected model identifier is unsafe; left unchanged.")
  }

  if (!models.length) {
    return staticSetup({ path: configPath, status: "skipped", detail: "No eligible models selected." })
  }

  const { settings, overrides, backgroundNote } = mergeSettings(parsed, { baseUrl, apiKey, models }, plain)
  return prepareFiles(configPath, [{ snapshot, content: `${JSON.stringify(settings, null, 2)}\n`, ownerOnly: true }], overrides.length ? {
    status: "overridden", summary: `Other model settings can override your picks. ${backgroundNote}`.trim(), action: "Use --details to check those settings before restarting Claude Code.", detail: `Settings that may override this picker or its budgets: ${overrides.join(", ")}.`,
  } : { summary: backgroundNote })
}

/**
 * The whole settings for one session, for `claude --settings`. An empty value turns off what the
 * shell or the user's own settings file, which stays unread, would otherwise add: another
 * provider, its credentials, or a model the relay does not offer.
 */
export const sessionClaudeSettings = (connection: ClaudeConnection): Record<string, unknown> => {
  const cleared = [...providerKeys, ...foreignCredentialKeys, ...modelKeys.filter((key) => key !== backgroundKey)]
  const env = Object.fromEntries(cleared.map((key) => [key, ""]))
  return mergeSettings({ env }, connection, (value = "") => printableCell(value).trim()).settings
}

// Adds the relay connection and its models to validated settings. `plain` cleans text for a picker.
const mergeSettings = (parsed: Record<string, unknown>, { baseUrl, apiKey, models }: ClaudeConnection, plain: (value?: string) => string) => {
  const env = { ...(parsed.env as Record<string, unknown> | undefined) }
  const picker = { ...(parsed.modelPicker as { options?: SavedOption[] } | undefined) }
  const previousStamps = typeof env[descriptionsKey] === "string" ? env[descriptionsKey] : ""
  const { options, stamps } = buildPicker(models, picker.options ?? [], previousStamps, plain)
  if (stamps) {
    env[descriptionsKey] = stamps
  } else {
    delete env[descriptionsKey]
  }

  env.ANTHROPIC_BASE_URL = baseUrl
  env.ANTHROPIC_AUTH_TOKEN = apiKey || "dummy"
  env.CLAUDE_CODE_AUTO_MODE_SERVER ??= "0"
  const cheapest = cheapestIndex(models)
  const background = options[cheapest]!.model
  let backgroundNote = ""
  if (env[backgroundKey] === undefined || env[backgroundKey] === env[backgroundMarker]) {
    const { id, capabilities } = models[cheapest]!
    const cost = modelCost(capabilities)
    backgroundNote = `Background model: ${plain(capabilities?.name) || id}${cost ? ` (${cost})` : ""}.`
    env[backgroundKey] = background
    env[backgroundMarker] = background
  } else {
    delete env[backgroundMarker]
  }

  const overrides = modelKeys.filter((key) => {
    const written = key === backgroundKey && backgroundNote ? background : undefined
    return [env[key], process.env[key]].some((value) => value && value !== written)
  })
  if (parsed.availableModels !== undefined) {
    overrides.push("availableModels")
  }

  // Both limits are global in Claude Code; a maximum across models would overstate the smallest
  // one. Without every limit there is no verified common budget. Preserve explicit user limits.
  const limits = models.flatMap((model) => model.capabilities?.limits ?? [])
  // The documented env map can carry relay-owned metadata. Record only the numeric seeds, never
  // a key or another environment value, so a user edit is preserved but our old budget can move.
  const marker = "COPILOT_RELAY_MANAGED_LIMITS"
  const previous = typeof env[marker] === "string" ? env[marker].split(":") : []
  const managed: string[] = []
  for (const [key, field] of [["CLAUDE_CODE_MAX_CONTEXT_TOKENS", "max_context_window_tokens"], ["CLAUDE_CODE_MAX_OUTPUT_TOKENS", "max_output_tokens"]] as const) {
    const budget = limits.length === models.length ? String(Math.min(...limits.map((limit) => limit[field]))) : undefined
    const owned = env[key] !== undefined && env[key] === previous[managed.length]
    if (env[key] === undefined || owned) {
      if (budget === undefined) {
        delete env[key]
      } else {
        env[key] = budget
      }

      managed.push(budget ?? "")
    } else {
      managed.push("")
    }

    if (env[key] !== undefined && env[key] !== budget || process.env[key] !== undefined && process.env[key] !== budget) {
      overrides.push(key)
    }
  }

  if (managed.some(Boolean)) {
    env[marker] = managed.join(":")
  } else {
    delete env[marker]
  }

  const settings = { ...parsed, model: options[0]!.model, modelPicker: { ...picker, replaceBuiltInOptions: true, options }, env }
  return { settings, overrides, backgroundNote }
}

// Config-driven model routing and think-effort validation.
import type { CopilotModel } from "~/copilot/models"
import { getRuntimeState, routingGeneration } from "~/lib/state"
import { HTTPError } from "~/lib/error"

export const configurableReasoningEfforts = ["low", "medium", "high", "xhigh", "max"] as const
export type ConfiguredReasoningEffort = typeof configurableReasoningEfforts[number]
export type ReasoningEffort = "none" | ConfiguredReasoningEffort

export interface ModelRoutingConfig {
  gptModel: string
  opusModel: string
  geminiModel?: string
  grokModel?: string
}

export type ModelSlot = keyof ModelRoutingConfig

export interface ModelTokenLimits {
  max_context_window_tokens: number
  max_prompt_tokens: number
  max_output_tokens: number
  max_non_streaming_output_tokens?: number
}

export const defaultReasoningEffort: ConfiguredReasoningEffort = "max"

export const defaultModelRouting: ModelRoutingConfig = {
  gptModel: "gpt-6.2-astra",
  opusModel: "claude-opus-5.5",
}

export const isConfiguredReasoningEffort = (value: unknown): value is ConfiguredReasoningEffort =>
  configurableReasoningEfforts.some((effort) => effort === value)

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  value === "none" || isConfiguredReasoningEffort(value)

const invalidRequestEffort = (message: string): HTTPError =>
  new HTTPError(
    message,
    new Response(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    ),
    message,
  )

export function getRequestReasoningEffort(request: {
  output_config?: unknown
  reasoning_effort?: unknown
}): ReasoningEffort | undefined {
  let nativeEffort: unknown
  const outputConfig = request.output_config
  if (outputConfig !== undefined && outputConfig !== null) {
    if (typeof outputConfig !== "object" || Array.isArray(outputConfig)) {
      throw invalidRequestEffort("Invalid output_config: expected an object.")
    }

    if ("effort" in outputConfig) {
      nativeEffort = outputConfig.effort
    }
  }

  const requested = nativeEffort ?? request.reasoning_effort
  if (requested === undefined || requested === null) {
    return undefined
  }

  if (!isReasoningEffort(requested)) {
    const field = nativeEffort !== undefined && nativeEffort !== null ?
        "output_config.effort"
      : "reasoning_effort"
    throw invalidRequestEffort(
      `Invalid ${field}: expected none, low, medium, high, xhigh, or max.`,
    )
  }

  return requested
}

export const resolveReasoningEffort = (
  requested?: ReasoningEffort | null,
): ReasoningEffort =>
  requested ?? getRuntimeState().thinkEffort ?? defaultReasoningEffort

// A catalog fetched before a reload switched upstreams does not describe this one's models.
const currentCopilotCatalog = (): ReadonlyMap<string, CopilotModel> | undefined => {
  const state = getRuntimeState()
  return state.modelCatalog?.baseUrl === state.upstreamBaseUrl ? state.modelCatalog?.models : undefined
}

// The ID Copilot receives: every [1m] stripped, in the current catalog's casing.
export const normalizeCopilotModelId = (model: string): string => canonicalModelId(model, currentCopilotCatalog())

export const isClaudeModelId = (model: string): boolean => model.startsWith("claude-")

/**
 * The ID Claude Code sees. A model whose own known window is at least 1M is offered only as its 1M
 * version, `<id>[1m]`, Claude models included; a smaller known window shows the plain ID, and an
 * unknown window leaves the ID as given. [1m] overrides Claude Code's numeric context setting.
 */
export const normalizeClaudeModelId = (model: string, contextWindowTokens?: number, catalog = currentCopilotCatalog()): string => {
  const canonical = canonicalModelId(model, catalog)
  const contextWindow = contextWindowTokens ?? catalog?.get(canonical)?.limits?.max_context_window_tokens
  if (contextWindow === undefined) {
    return model
  }

  return contextWindow >= 1_000_000 ? `${canonical}[1m]` : canonical
}

const getConfiguredModelRouting = (): ModelRoutingConfig =>
  getRuntimeState().modelRouting ?? defaultModelRouting

interface PreparedSlots {
  wire: ModelRoutingConfig
  exact: Map<string, ModelSlot>
  // The slots' configured and wire spellings, with their [1m] forms, each mapped to its canonical ID.
  pins: Map<string, string>
}

interface GenerationSlots {
  byCatalog: WeakMap<ReadonlyMap<string, CopilotModel>, PreparedSlots>
  withoutCatalog?: PreparedSlots
}

// Prepared slots per routing generation and catalog. Every request routes on its own copy of the
// routing, and copies share their generation, so the slots are normalized once per reload and catalog
// rather than once per request. Both keys are weak: a generation's entry goes with its last request.
const preparedSlots = new WeakMap<object, GenerationSlots>()
let preparations = 0

// Test hook: how many times the slots have been normalized.
export const slotPreparations = (): number => preparations

const prepareSlots = (routing: ModelRoutingConfig, catalog: ReadonlyMap<string, CopilotModel> | undefined): PreparedSlots => {
  preparations++
  const pins = new Map<string, string>()
  const exact = new Map<string, ModelSlot>()
  const prepare = (key: ModelSlot, configured: string): string => {
    const id = pinSlotSpelling(pins, configured, catalog)
    const lower = id.toLowerCase()
    if (!exact.has(lower)) {
      exact.set(lower, key)
    }

    return id
  }

  const wire: ModelRoutingConfig = {
    opusModel: prepare("opusModel", routing.opusModel),
    gptModel: prepare("gptModel", routing.gptModel),
  }
  for (const key of ["geminiModel", "grokModel"] as const) {
    const id = routing[key]
    if (id) {
      wire[key] = prepare(key, id)
    }
  }

  return { wire, exact, pins }
}

// The prepared slots of the current routing generation for this catalog, when they exist; nothing is
// prepared here, so a lookup never creates work.
const preparedFor = (catalog: ReadonlyMap<string, CopilotModel> | undefined): PreparedSlots | undefined => {
  const slots = preparedSlots.get(routingGeneration(getConfiguredModelRouting()))
  return catalog === undefined ? slots?.withoutCatalog : slots?.byCatalog.get(catalog)
}

const getPreparedSlots = (): PreparedSlots => {
  const routing = getConfiguredModelRouting()
  const catalog = currentCopilotCatalog()
  const generation = routingGeneration(routing)
  let slots = preparedSlots.get(generation)
  if (slots === undefined) {
    slots = { byCatalog: new WeakMap() }
    preparedSlots.set(generation, slots)
  }

  if (catalog === undefined) {
    slots.withoutCatalog ??= prepareSlots(routing, undefined)
    return slots.withoutCatalog
  }

  let prepared = slots.byCatalog.get(catalog)
  if (prepared === undefined) {
    prepared = prepareSlots(routing, catalog)
    slots.byCatalog.set(catalog, prepared)
  }

  return prepared
}

export const getModelRouting = (): ModelRoutingConfig => {
  const slots = getPreparedSlots()
  return { ...slots.wire }
}

export const configuredSlots = (routing: ModelRoutingConfig): Array<[ModelSlot, string]> => {
  const slots: Array<[ModelSlot, string]> = [["gptModel", routing.gptModel], ["opusModel", routing.opusModel]]
  for (const key of ["geminiModel", "grokModel"] as const) {
    const id = routing[key]
    if (id) {
      slots.push([key, id])
    }
  }

  return slots
}

export const getSlotModelIds = (): Array<string> => {
  const seen = new Set<string>()
  return configuredSlots(getConfiguredModelRouting()).flatMap(([slot, configured]) => {
    const id = getPreparedSlots().wire[slot]!
    if (id.trim() === "" || seen.has(id)) {
      return []
    }

    seen.add(id)
    return [normalizeClaudeModelId(configured)]
  })
}

// Optional slots must not introduce startup probes or block startup.
export const getUpstreamModelIds = (): Array<string> => {
  const slots = getPreparedSlots()
  return [slots.wire.gptModel, slots.wire.opusModel]
}

// Explicit IDs keep their meaning even when they contain another slot's keyword.
export const routeModelSlot = (model: string): ModelSlot => {
  const slots = getPreparedSlots()
  const requested = model.trim().replace(/\[1m\]/gi, "").toLowerCase()
  const exact = slots.exact.get(requested)
  if (exact !== undefined) {
    return exact
  }

  if (requested.includes("opus")) {
    return "opusModel"
  }

  if (slots.wire.geminiModel !== undefined && requested.includes("gemini")) {
    return "geminiModel"
  }

  return slots.wire.grokModel !== undefined && requested.includes("grok") ? "grokModel" : "gptModel"
}

// A slot's ID in the current catalog's spelling. After discovery replaces the catalog it reads the
// same slot again, so a chosen slot keeps its route and takes the refreshed spelling.
export const slotModelId = (slot: ModelSlot): string => {
  const id = getPreparedSlots().wire[slot]!
  if ((slot === "geminiModel" || slot === "grokModel") && id.trim() === "") {
    const message = `${slot} has no upstream model ID after removing [1m].`
    throw new HTTPError(message, Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 }))
  }

  return id
}

export const routeModelId = (model: string): string => slotModelId(routeModelSlot(model))

// Each catalog's keys by their lowercase form, built on first use. A published catalog is never
// changed in place, so an index stays valid for as long as its catalog lives.
const catalogIndexes = new WeakMap<ReadonlyMap<string, CopilotModel>, Map<string, string>>()

const catalogIndex = (catalog: ReadonlyMap<string, CopilotModel>): Map<string, string> => {
  const known = catalogIndexes.get(catalog)
  if (known !== undefined) {
    return known
  }

  // Keys that differ only in case resolve to the first one in catalog order.
  const index = new Map<string, string>()
  for (const key of catalog.keys()) {
    const lower = key.toLowerCase()
    if (!index.has(lower)) {
      index.set(lower, key)
    }
  }

  catalogIndexes.set(catalog, index)
  return index
}

// The slots' spellings are pinned with the slots prepared for one routing generation and catalog, so
// the names every request uses are canonicalized once, and a retired slot's pins go with its
// generation. A pin is read only for the catalog it was prepared with: canonicalModelId depends only on
// its input and the catalog Map, and a published catalog is replaced rather than changed. Any other
// name is canonicalized each time and never kept: a client-supplied name must not outlive its request.
let normalizations = 0

// Test hook: how many IDs have been canonicalized without a pin.
export const modelNormalizations = (): number => normalizations

const computeCanonicalModelId = (id: string, catalog: ReadonlyMap<string, CopilotModel> | undefined): string => {
  normalizations++
  const lower = id.replace(/\[1m\]/gi, "").toLowerCase()
  return catalog === undefined ? lower : catalogIndex(catalog).get(lower) ?? lower
}

// Every [1m] is stripped, then the catalog key matching case-insensitively wins. Copilot catalog
// IDs are lowercase, so an ID the catalog does not list is lowercased.
export const canonicalModelId = (id: string, catalog: ReadonlyMap<string, CopilotModel> | undefined): string =>
  preparedFor(catalog)?.pins.get(id) ?? computeCanonicalModelId(id, catalog)

// Pins a slot's configured spelling, its wire spelling and their [1m] forms in this preparation's pins.
const pinSlotSpelling = (pins: Map<string, string>, configured: string, catalog: ReadonlyMap<string, CopilotModel> | undefined): string => {
  const canonical = pins.get(configured) ?? computeCanonicalModelId(configured, catalog)
  for (const spelling of [configured, canonical, `${configured}[1m]`, `${canonical}[1m]`]) {
    pins.set(spelling, canonical)
  }

  return canonical
}

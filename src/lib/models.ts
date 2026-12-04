// Config-driven model routing and think-effort validation.
import type { CopilotModel } from "~/copilot/models"
import { getRuntimeState, routingGeneration } from "~/lib/state"
import { HTTPError } from "~/lib/error"

export const configurableReasoningEfforts = ["low", "medium", "high", "xhigh", "max"] as const
export type ConfiguredReasoningEffort = typeof configurableReasoningEfforts[number]
export type ReasoningEffort = "none" | ConfiguredReasoningEffort

export interface ModelRoutingConfig {
  readonly models: readonly string[]
}

export interface ModelTokenLimits {
  max_context_window_tokens: number
  max_prompt_tokens: number
  max_output_tokens: number
  max_non_streaming_output_tokens?: number
}

export const defaultReasoningEffort: ConfiguredReasoningEffort = "max"

export const defaultModelRouting: ModelRoutingConfig = Object.freeze({
  models: Object.freeze(["gpt-6.2-astra", "claude-opus-5.5"]),
})

export const isConfiguredReasoningEffort = (value: unknown): value is ConfiguredReasoningEffort =>
  configurableReasoningEfforts.some((effort) => effort === value)

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  value === "none" || isConfiguredReasoningEffort(value)

const invalidRequest = (message: string): HTTPError =>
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
      throw invalidRequest("Invalid output_config: expected an object.")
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
    throw invalidRequest(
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

export const isClaudeModelId = (model: string): boolean => /^claude-/i.test(model)

/**
 * The ID Claude Code sees. A model whose own known window is at least 1M is offered only as its 1M
 * version, `<id>[1m]`, Claude models included; a smaller known window shows the plain ID, and an
 * unknown window leaves the ID as given. [1m] overrides Claude Code's numeric context setting.
 */
export const normalizeClaudeModelId = (model: string, contextWindowTokens?: number): string => {
  const catalog = currentCopilotCatalog()
  const canonical = canonicalModelId(model, catalog)
  const contextWindow = contextWindowTokens ?? catalog?.get(canonical)?.limits?.max_context_window_tokens
  if (contextWindow === undefined) {
    return model
  }

  return contextWindow >= 1_000_000 ? `${canonical}[1m]` : canonical
}

const generation = (): ModelRoutingConfig => routingGeneration(getRuntimeState().modelRouting ?? defaultModelRouting)

interface Selection {
  upstream: readonly string[]
  offered: readonly string[]
  pins: Map<string, string>
  byKey: Map<string, string>
  byFamily: Map<string, string>
  searchBackend?: string
}

type Catalog = ReadonlyMap<string, CopilotModel>
interface GenerationSelections {
  byCatalog: WeakMap<Catalog, Selection>
  withoutCatalog?: Selection
}

const selections = new WeakMap<ModelRoutingConfig, GenerationSelections>()
let preparations = 0
export const routingPreparations = (): number => preparations

// A picker alias names the family itself or a dashed Claude model, never a substring of another ID.
const claudeFamily = (key: string): string | undefined =>
  /^(?:claude-(?:\d+(?:[.-]\d+)*-)?)?(opus|sonnet|haiku|fable|mythos)(?:-|$)/.exec(key)?.[1]

const prepareSelection = (routing: ModelRoutingConfig, catalog?: Catalog): Selection => {
  preparations++
  const pins = new Map<string, string>()
  const byKey = new Map<string, string>()
  const byFamily = new Map<string, string>()
  const offered: string[] = []
  let searchBackend: string | undefined
  for (const configured of routing.models) {
    const id = pins.get(configured) ?? computeCanonicalModelId(configured, catalog)
    for (const spelling of [configured, id, `${configured}[1m]`, `${id}[1m]`]) {
      pins.set(spelling, id)
    }

    const key = id.toLowerCase()
    if (byKey.has(key)) {
      continue
    }

    byKey.set(key, id)
    const entry = catalog?.get(id)
    const window = entry?.limits?.max_context_window_tokens
    const knownWindowId = window !== undefined && window >= 1_000_000 ? `${id}[1m]` : id
    const visibleId = window === undefined ? configured : knownWindowId
    offered.push(visibleId)
    const family = isClaudeModelId(id) ? claudeFamily(key) : undefined
    if (family && !byFamily.has(family)) {
      byFamily.set(family, id)
    }

    // A catalog can verify retrieval only when it advertises Responses. With no catalog at all,
    // direct embedders retain their non-Claude Responses fallback.
    const servesResponses = catalog === undefined ? !isClaudeModelId(id) : entry?.supportedEndpoints?.includes("/responses")
    if (searchBackend === undefined && servesResponses && (entry?.type === undefined || entry.type === "chat")) {
      searchBackend = id
    }
  }

  return { pins, byKey, byFamily, upstream: Object.freeze([...byKey.values()]), offered: Object.freeze(offered), searchBackend }
}

const preparedSelection = (catalog: Catalog | undefined): Selection => {
  const routing = generation()
  let prepared = selections.get(routing)
  if (!prepared) {
    prepared = { byCatalog: new WeakMap() }
    selections.set(routing, prepared)
  }

  if (catalog === undefined) {
    prepared.withoutCatalog ??= prepareSelection(routing)
    return prepared.withoutCatalog
  }

  let selection = prepared.byCatalog.get(catalog)
  if (!selection) {
    selection = prepareSelection(routing, catalog)
    prepared.byCatalog.set(catalog, selection)
  }

  return selection
}

export const getSelectedModelIds = (): readonly string[] => preparedSelection(currentCopilotCatalog()).offered
export const getUpstreamModelIds = (): readonly string[] => preparedSelection(currentCopilotCatalog()).upstream
export const selectedSearchBackend = (catalog: Catalog | undefined): string | undefined => preparedSelection(catalog).searchBackend

export const staleDesktopMessage = "This desktop model route is no longer available. Run copilot-relay setup again and select a current model."
export const isRetiredDesktopRoute = (id: string): boolean => /^claude-(?:opus|sonnet|haiku)-relay$/i.test(id)

// A concrete match is an exact selected/catalog ID or a selected member of the requested
// family. With no match, each API applies its own fallback and unsupported-model contract.
export const matchModelId = (model: string, catalog: Catalog | undefined): string | undefined => {
  const selection = preparedSelection(catalog)
  const key = model.trim().replace(/\[1m\]/gi, "").toLowerCase()
  const exact = selection.byKey.get(key) ?? (catalog && catalogIndex(catalog).get(key))
  if (exact !== undefined) {
    return exact
  }

  const family = claudeFamily(key)
  return family && selection.byFamily.get(family)
}

export const routeModelId = (model: string): string => {
  const catalog = currentCopilotCatalog()
  if (isRetiredDesktopRoute(model.trim().replace(/\[1m\]/gi, ""))) {
    throw invalidRequest(staleDesktopMessage)
  }

  return matchModelId(model, catalog) ?? preparedSelection(catalog).upstream[0]
}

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

// Only configured and wire spellings are pinned. A client-supplied unknown ID never outlives
// its request, and the generation and catalog keys are weak so old selections can be collected.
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
export const canonicalModelId = (id: string, catalog: Catalog | undefined): string => {
  const prepared = selections.get(generation())
  const selection = catalog === undefined ? prepared?.withoutCatalog : prepared?.byCatalog.get(catalog)
  return selection?.pins.get(id) ?? computeCanonicalModelId(id, catalog)
}

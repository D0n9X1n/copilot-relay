// Process-local mutable state for values that can change after config hot reload.
import { AsyncLocalStorage } from "node:async_hooks"
import type { ConfiguredReasoningEffort } from "~/lib/models"
import type { ModelRoutingConfig } from "~/lib/models"
import type { CopilotModelCatalog } from "~/copilot/models"

export interface RuntimeState {
  debug?: boolean
  modelRouting?: ModelRoutingConfig
  modelCatalog?: CopilotModelCatalog
  thinkEffort?: ConfiguredReasoningEffort
  upstreamBaseUrl?: string
}

// Hot reload assigns fields on this object. The server runs each request on a snapshot taken when it
// arrives, so a reload that lands mid-request cannot change that request's settings halfway through.
export const runtimeState: RuntimeState = {}
const requestState = new AsyncLocalStorage<RuntimeState>()
export const getRuntimeState = (): RuntimeState => requestState.getStore() ?? runtimeState

// A request uses its publication's immutable snapshot. The weak identity lookup is O(1) even
// for a long list. Only a new publication compares IDs, and only the latest roster is retained.
const routingSnapshots = new WeakMap<ModelRoutingConfig, ModelRoutingConfig>()
let latestRouting: ModelRoutingConfig | undefined

const sameModelOrder = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

export const routingGeneration = (routing: ModelRoutingConfig): ModelRoutingConfig => {
  const known = routingSnapshots.get(routing)
  if (known !== undefined) {
    return known
  }

  // A reload can change unrelated settings without changing model routing. Keep that roster's
  // prepared indexes, but never share a mutable caller array or treat a reorder as equivalent.
  const models = routing.models
  if (latestRouting === undefined || !sameModelOrder(models, latestRouting.models)) {
    latestRouting = Object.freeze({ models: Object.freeze([...models]) })
    routingSnapshots.set(latestRouting, latestRouting)
  }

  routingSnapshots.set(routing, latestRouting)
  return latestRouting
}

export const snapshotRuntimeState = (): RuntimeState => {
  const state = getRuntimeState()
  return state.modelRouting ? { ...state, modelRouting: routingGeneration(state.modelRouting) } : { ...state }
}

export const withRuntimeState = <T>(state: RuntimeState, run: () => T): T => requestState.run(state, run)

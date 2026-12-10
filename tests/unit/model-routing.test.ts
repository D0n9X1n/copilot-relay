import test from "node:test"
import assert from "node:assert/strict"

import {
  configurableReasoningEfforts,
  defaultModelRouting,
  defaultReasoningEffort,
  getSelectedModelIds,
  getUpstreamModelIds,
  isReasoningEffort,
  isConfiguredReasoningEffort,
  matchModelId,
  normalizeClaudeModelId,
  normalizeCopilotModelId,
  modelNormalizations,
  routeModelId,
  routingPreparations,
} from "../../src/lib/models"
import { runtimeState, snapshotRuntimeState, withRuntimeState } from "../../src/lib/state"

test.afterEach(() => {
  delete runtimeState.modelRouting
  delete runtimeState.modelCatalog
  delete runtimeState.upstreamBaseUrl
})

// A runtime catalog for the current upstream; an undefined window leaves the model without limits.
const useCatalog = (entries: Array<[string, number | undefined]>) => {
  runtimeState.upstreamBaseUrl = "https://fixture.invalid"
  runtimeState.modelCatalog = {
    baseUrl: "https://fixture.invalid",
    models: new Map(entries.map(([id, window]) => [
      id,
      window === undefined ? {} : { limits: { max_context_window_tokens: window, max_prompt_tokens: 1000, max_output_tokens: 1000 } },
    ])),
  }
}

test("client admission rejects every unselected or malformed model without aliases or fallback", () => {
  runtimeState.modelRouting = { models: ["gpt-selected", "claude-opus-5.5"] }
  useCatalog([["GPT-Selected", undefined], ["catalog-only", undefined]])

  for (const model of ["unknown", "catalog-only", "opus", "sonnet", "haiku", "claude-opus-4.8", "default", "codex-auto-review", undefined, null, 42, {}, [], "", "  ", "[1m]"]) {
    assert.equal(matchModelId(model, runtimeState.modelCatalog?.models), undefined)
    assert.throws(() => routeModelId(model), (error: unknown) => {
      assert.ok(error instanceof Error && "response" in error)
      assert.equal((error.response as Response).status, 400)
      assert.equal(error.message, "The requested model is not allowed. Use an exact ID from the configured models list.")
      return true
    })
  }

  assert.equal(routeModelId("  GPT-SELECTED[1M][1m]  "), "GPT-Selected")
  assert.equal(routeModelId("CLAUDE-OPUS-5.5[1m]"), "claude-opus-5.5")
})

test("ordered selections accept only their exact IDs and preserve catalog wire casing", () => {
  runtimeState.modelRouting = { models: ["fallback", "other-opus", "claude-opus-5.5", "claude-opus-4.8", "claude-sonnet-5", "claude-opus-exact"] }
  useCatalog([["Claude-Opus-EXACT", undefined]])

  assert.equal(routeModelId("ClAuDe-OpUs-ExAcT[1m]"), "Claude-Opus-EXACT")
  assert.equal(routeModelId("claude-opus-4.8"), "claude-opus-4.8")
  for (const id of ["opus", "CLAUDE-SONNET-4-20260101[1M]", "accidental-opus-lab", "haiku"]) {
    assert.throws(() => routeModelId(id))
  }
})

test("request snapshots share one immutable selection per publication", () => {
  const source = Array.from({ length: 1024 }, (_, index) => `model-${index}`)
  runtimeState.modelRouting = { models: source }
  const first = snapshotRuntimeState()
  const second = snapshotRuntimeState()
  source.reverse()

  assert.equal(first.modelRouting, second.modelRouting)
  assert.ok(Object.isFrozen(first.modelRouting?.models))
  withRuntimeState(first, () => {
    assert.equal(routeModelId("model-0"), "model-0")
    assert.equal(getUpstreamModelIds(), getUpstreamModelIds())
    assert.equal(getSelectedModelIds(), getSelectedModelIds())
  })
})

test("configured effort choices exclude none without removing request-level support", () => {
  assert.deepEqual([...configurableReasoningEfforts], ["low", "medium", "high", "xhigh", "max"])
  for (const effort of configurableReasoningEfforts) {
    assert.equal(isConfiguredReasoningEffort(effort), true)
    assert.equal(isReasoningEffort(effort), true)
  }

  assert.equal(isConfiguredReasoningEffort("none"), false)
  assert.equal(isReasoningEffort("none"), true)
})

// Why: a model whose own catalog window reaches 1M is offered only as its 1M version, Claude
// models included; Copilot always receives the plain catalog ID.
test("offers a model with a known 1M window only as its [1m] version", () => {
  useCatalog([
    ["gpt-6.2-astra", 1_050_000],
    ["grok-4.7", 500_000],
    ["mai-code-2", undefined],
    ["claude-opus-5.5", 1_000_000],
    ["claude-haiku-4.5", 200_000],
  ])

  assert.equal(normalizeClaudeModelId("GPT-6.2-ASTRA[1M][1m]"), "gpt-6.2-astra[1m]")
  assert.equal(normalizeClaudeModelId("grok-4.7[1m]"), "grok-4.7")
  assert.equal(normalizeClaudeModelId("mai-code-2"), "mai-code-2")
  assert.equal(normalizeClaudeModelId("not-listed[1m]"), "not-listed[1m]")
  assert.equal(normalizeClaudeModelId("claude-opus-5.5"), "claude-opus-5.5[1m]")
  assert.equal(normalizeClaudeModelId("claude-haiku-4.5[1m]"), "claude-haiku-4.5")
  assert.equal(normalizeCopilotModelId("GROK-4.7[1M][1m]"), "grok-4.7")
  assert.equal(normalizeCopilotModelId("gpt-6-astra[2m]"), "gpt-6-astra[2m]")

  for (const model of ["GPT-6.2-ASTRA[1M][1m]", "grok-4.7[1m]", "mai-code-2", "not-listed[1m]", "claude-opus-5.5"]) {
    assert.equal(normalizeClaudeModelId(normalizeClaudeModelId(model)), normalizeClaudeModelId(model))
  }
})

// Why: Copilot catalog IDs are lowercase, so a Copilot ID is stripped of every [1m] and takes
// the catalog's casing, or is lowercased when no catalog lists it.
test("canonicalizes Copilot IDs with and without a catalog", () => {
  assert.equal(normalizeCopilotModelId("GPT-5.6-SOL[1M][1m]"), "gpt-5.6-sol")
  assert.equal(normalizeCopilotModelId("GROK-4.7[1m]"), "grok-4.7")

  useCatalog([["gpt-5.6-sol", 1_050_000]])
  assert.equal(normalizeCopilotModelId("GPT-5.6-SOL[1M][1m]"), "gpt-5.6-sol")
  assert.equal(normalizeCopilotModelId("GROK-4.7[1m]"), "grok-4.7")
})

test("keeps the verified Opus 5.5 upstream ID without context aliases", () => {
  assert.throws(() => routeModelId("opus"))
  assert.equal(routeModelId("claude-opus-5.5"), "claude-opus-5.5")
  assert.equal(normalizeCopilotModelId("claude-opus-5.5"), "claude-opus-5.5")
  assert.equal(normalizeClaudeModelId("claude-opus-5.5"), "claude-opus-5.5")
})

test("defaults to GPT-6.2 Astra followed by Claude Opus", () => {
  assert.deepEqual(defaultModelRouting, {
    models: ["gpt-6.2-astra", "claude-opus-5.5"],
  })
  assert.deepEqual(getSelectedModelIds(), ["gpt-6.2-astra", "claude-opus-5.5"])
  assert.deepEqual(getUpstreamModelIds(), ["gpt-6.2-astra", "claude-opus-5.5"])

  useCatalog([["gpt-6.2-astra", 1_050_000], ["claude-opus-5.5", 1_000_000]])
  assert.deepEqual(getSelectedModelIds(), ["gpt-6.2-astra[1m]", "claude-opus-5.5[1m]"])
})

// Why: a configured [1m] is the user's statement about the window, so it survives while the
// catalog does not know the window; a known window below 1M still removes it.
test("keeps a configured [1m] until the catalog reports the window", () => {
  runtimeState.modelRouting = {
    models: ["gpt-6-astra[1m]", "claude-opus-5.5"],
  }

  assert.deepEqual(getSelectedModelIds(), ["gpt-6-astra[1m]", "claude-opus-5.5"])
  assert.deepEqual(getUpstreamModelIds(), ["gpt-6-astra", "claude-opus-5.5"])

  useCatalog([["gpt-6-astra", 500_000], ["claude-opus-5.5", 1_000_000]])
  assert.deepEqual(getSelectedModelIds(), ["gpt-6-astra", "claude-opus-5.5[1m]"])
})

// Why: model discovery is consumed by Claude Code while availability checks are
// sent to Copilot. The two lists must expose and canonicalize the GPT ID at one
// shared model boundary rather than relying on endpoint-specific fixes.
test("splits Claude-facing and upstream configured model ids", () => {
  runtimeState.modelRouting = {
    models: ["GPT-5.6-SOL[1M][1m]", "claude-opus-4.8"],
  }
  useCatalog([["gpt-5.6-sol", 1_000_000], ["claude-opus-4.8", 200_000]])

  assert.deepEqual(getSelectedModelIds(), [
    "gpt-5.6-sol[1m]",
    "claude-opus-4.8",
  ])
  assert.deepEqual(getUpstreamModelIds(), [
    "gpt-5.6-sol",
    "claude-opus-4.8",
  ])
  assert.equal(routeModelId("gpt-5.6-sol[1m]"), "gpt-5.6-sol")
  assert.throws(() => routeModelId("default"))
})

test("unselected concrete versions and bare family aliases never remap", () => {
  runtimeState.modelRouting = { models: ["gpt-test", "claude-opus-test"] }
  for (const model of ["opus", "opus[1m]", "claude-opus-4.8", "  Claude-OPUS-4.8  ", "anything else", "default", "haiku", "claude-haiku-4.5", "sonnet", "sonnet[1m]", "claude-sonnet-5", "fable"]) {
    assert.throws(() => routeModelId(model))
  }

  assert.deepEqual(getSelectedModelIds(), ["gpt-test", "claude-opus-test"])
})

test("catalog membership alone does not admit a client model", () => {
  runtimeState.modelRouting = { models: ["gpt-6-astra", "claude-opus-5.5"] }
  useCatalog([["gpt-6-astra", 1_050_000], ["claude-opus-5.5", 1_000_000], ["grok-4.7", 500_000], ["claude-sonnet-5", 200_000]])
  for (const model of ["grok-4.7", "GROK-4.7[1M][1m]", "claude-sonnet-5", "opus[1m]", "claude-opus-4-5-20251101", "sonnet", "haiku", "claude-haiku-4-5-20251001", "codex-auto-review"]) {
    assert.throws(() => routeModelId(model))
  }

  assert.deepEqual(getSelectedModelIds(), ["gpt-6-astra[1m]", "claude-opus-5.5[1m]"])
  assert.deepEqual(getUpstreamModelIds(), ["gpt-6-astra", "claude-opus-5.5"])
})

test("a literal selected ID is accepted even when it spells a bare family or internal name", () => {
  runtimeState.modelRouting = { models: ["opus", "codex-auto-review", "gpt-opus-lab", "claude-sonnet-5"] }
  for (const model of ["opus", "codex-auto-review", "gpt-opus-lab", "claude-sonnet-5"]) {
    assert.equal(routeModelId(`${model.toUpperCase()}[1m]`), model)
  }

  assert.throws(() => routeModelId("haiku"))
})

test("offers one entry when two selections name the same model", () => {
  runtimeState.modelRouting = {
    models: ["claude-opus-5.5", "CLAUDE-OPUS-5.5[1m]"],
  }

  assert.deepEqual(getSelectedModelIds(), ["claude-opus-5.5"])
})

// Request snapshots share immutable routing, so IDs are normalized only once per generation and catalog.
test("prepares selected IDs once per routing generation and catalog", () => {
  runtimeState.modelRouting = { models: ["gpt-6-astra", "claude-opus-5.5"] }
  const before = routingPreparations()

  for (let index = 0; index < 100; index++) {
    withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  }

  assert.equal(routingPreparations() - before, 1)

  useCatalog([["gpt-6-astra", 1_050_000], ["claude-opus-5.5", 1_000_000]])
  for (let index = 0; index < 100; index++) {
    withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  }

  assert.equal(routingPreparations() - before, 2)
})

test("republishing identical ordered IDs reuses the preparation without retaining mutable inputs", () => {
  const first = ["republish-a", "republish-b", "republish-c"]
  useCatalog(first.map((id) => [id, 200_000]))
  runtimeState.modelRouting = { models: [...first] }
  const admitted = snapshotRuntimeState()
  const before = routingPreparations()
  assert.deepEqual(withRuntimeState(admitted, getUpstreamModelIds), first)

  const republished = [...first]
  runtimeState.modelRouting = { models: republished }
  const equivalent = snapshotRuntimeState()
  republished.reverse()
  assert.deepEqual(withRuntimeState(equivalent, getUpstreamModelIds), first)
  assert.equal(routingPreparations() - before, 1)

  runtimeState.modelRouting = { models: republished }
  assert.equal(routeModelId("republish-c"), "republish-c")
  assert.deepEqual(getUpstreamModelIds(), republished)
  assert.equal(routingPreparations() - before, 2)

  // An equal list on a new catalog must see its casing and window; admitted requests keep theirs.
  useCatalog([["Republish-C", 1_000_000]])
  runtimeState.modelRouting = { models: [...republished] }
  assert.deepEqual(getSelectedModelIds(), ["Republish-C[1m]", "republish-b", "republish-a"])
  assert.deepEqual(withRuntimeState(admitted, getSelectedModelIds), first)
  assert.equal(routingPreparations() - before, 3)
})

test("three live routing generations each prepare once", () => {
  useCatalog([["gpt-a", 1_000], ["gpt-b", 1_000], ["gpt-c", 1_000], ["claude-opus-5.5", 1_000]])
  const snapshots = ["gpt-a", "gpt-b", "gpt-c"].map((defaultId) => {
    runtimeState.modelRouting = { models: [defaultId, "claude-opus-5.5"] }
    return snapshotRuntimeState()
  })
  const before = routingPreparations()

  for (let index = 0; index < 100; index++) {
    const snapshot = snapshots[index % 3]
    withRuntimeState({ ...snapshot }, () => routeModelId("claude-opus-5.5"))
  }

  assert.equal(routingPreparations() - before, 3)
  assert.equal(withRuntimeState(snapshots[1], () => routeModelId("gpt-b")), "gpt-b")
})

test("a cold routing source snapshotted many times prepares once", () => {
  runtimeState.modelRouting = { models: ["gpt-cold", "claude-opus-5.5"] }
  const before = routingPreparations()

  for (let index = 0; index < 100; index++) {
    withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  }

  assert.equal(routingPreparations() - before, 1)
})

test("a selection the warm catalog omits is normalized once per generation and catalog", () => {
  runtimeState.modelRouting = { models: ["GPT-NOT-LISTED[1m]", "claude-opus-5.5"] }
  useCatalog([["claude-opus-5.5", 1_000_000]])
  withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  const before = modelNormalizations()

  for (let index = 0; index < 100; index++) {
    assert.equal(withRuntimeState(snapshotRuntimeState(), () => routeModelId("gpt-not-listed")), "gpt-not-listed")
  }

  assert.equal(modelNormalizations() - before, 0)

  // Without a catalog, the same: the selection is computed once for this generation, then never again.
  delete runtimeState.modelCatalog
  runtimeState.modelRouting = { models: ["GPT-NO-CATALOG[1m]", "claude-opus-5.5"] }
  withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  const beforeWithout = modelNormalizations()
  for (let index = 0; index < 100; index++) {
    assert.equal(withRuntimeState(snapshotRuntimeState(), () => routeModelId("gpt-no-catalog")), "gpt-no-catalog")
  }

  assert.equal(modelNormalizations() - beforeWithout, 0)
})

test("selected IDs are canonicalized once per catalog and other names every time", () => {
  runtimeState.modelRouting = { models: ["GPT-6-ASTRA[1m]", "claude-opus-5.5"] }
  useCatalog([["gpt-6-astra", 1_050_000], ["claude-opus-5.5", 1_000_000]])
  withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  const before = modelNormalizations()

  for (const spelling of ["GPT-6-ASTRA[1m]", "gpt-6-astra", "gpt-6-astra[1m]", "claude-opus-5.5"]) {
    assert.equal(normalizeCopilotModelId(spelling), spelling.startsWith("claude") ? "claude-opus-5.5" : "gpt-6-astra")
  }

  assert.equal(modelNormalizations() - before, 0)

  assert.equal(normalizeCopilotModelId("Unknown-Model[1m]"), "unknown-model")
  assert.equal(normalizeCopilotModelId("Unknown-Model[1m]"), "unknown-model")
  assert.equal(modelNormalizations() - before, 2)

  // A refreshed catalog is a new map, so its spelling is computed afresh.
  useCatalog([["GPT-6-Astra", 1_050_000]])
  assert.equal(normalizeCopilotModelId("gpt-6-astra"), "GPT-6-Astra")
})

// Why: a selection's pins belong to its routing generation. After a reload replaces a selection, the retired
// spelling is an ordinary name again, while a request still running on the old routing keeps its pin.
test("a retired selection loses its pin when routing is reloaded, with and without a catalog", () => {
  for (const withCatalog of [true, false]) {
    if (withCatalog) {
      useCatalog([["retired-slot", 1_000_000], ["replacement-slot", 1_000_000], ["claude-opus-5.5", 1_000_000]])
    } else {
      delete runtimeState.modelCatalog
    }

    runtimeState.modelRouting = { models: ["retired-slot", "claude-opus-5.5"] }
    const oldSnapshot = snapshotRuntimeState()
    withRuntimeState(oldSnapshot, () => routeModelId("claude-opus-5.5"))

    runtimeState.modelRouting = { models: ["replacement-slot", "claude-opus-5.5"] }
    withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))

    assert.throws(() => routeModelId("retired-slot"))
    assert.equal(withRuntimeState(oldSnapshot, () => routeModelId("retired-slot")), "retired-slot")
    const before = modelNormalizations()
    withRuntimeState(snapshotRuntimeState(), () => {
      normalizeCopilotModelId("retired-slot")
      normalizeCopilotModelId("retired-slot")
    })
    assert.equal(modelNormalizations() - before, 2, `retired selection, catalog ${withCatalog}`)

    // A request still running on the old routing keeps the pin its generation prepared.
    const oldBefore = modelNormalizations()
    withRuntimeState(oldSnapshot, () => normalizeCopilotModelId("retired-slot"))
    assert.equal(modelNormalizations() - oldBefore, 0, `in-flight old routing, catalog ${withCatalog}`)
  }
})

// Why: pins live only with a routing generation's preparation, so many reloads with distinct selections
// leave nothing behind once their routing objects are gone.
test("distinct selections across many reloads do not keep earlier selections' pins", () => {
  useCatalog([["claude-opus-5.5", 1_000_000]])
  for (let index = 0; index < 50; index++) {
    runtimeState.modelRouting = { models: [`reload-slot-${index}`, "claude-opus-5.5"] }
    withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))
  }

  const before = modelNormalizations()
  for (let index = 0; index < 49; index++) {
    normalizeCopilotModelId(`reload-slot-${index}`)
  }

  assert.equal(modelNormalizations() - before, 49)
})

// Why: no cache is keyed by client-supplied names, so an oversized model name is canonicalized each
// time it is looked up and kept by nothing once its request settles.
test("an oversized model name is canonicalized each time and not cached", () => {
  useCatalog([["gpt-6-astra", 1_050_000]])
  const name = `${"x".repeat(1024 * 1024)}-model`
  const before = modelNormalizations()

  normalizeCopilotModelId(name)
  normalizeCopilotModelId(name)

  assert.equal(modelNormalizations() - before, 2)
})

test("a snapshot serializes only the ordered selection", () => {
  runtimeState.modelRouting = { models: ["gpt-6-astra", "claude-opus-5.5"] }
  withRuntimeState(snapshotRuntimeState(), () => routeModelId("claude-opus-5.5"))

  assert.deepEqual(Object.keys(snapshotRuntimeState().modelRouting ?? {}), ["models"])
  assert.deepEqual(JSON.parse(JSON.stringify(snapshotRuntimeState().modelRouting)), {
    models: ["gpt-6-astra", "claude-opus-5.5"],
  })
})

// Why: /v1/models is a user-visible Claude Code discovery endpoint. This
// scenario verifies the list reflects hot-loaded routing config, not stale
// hardcoded defaults.
test("exposes configured model ids in stable order", () => {
  runtimeState.modelRouting = {
    models: ["gpt-test", "claude-opus-test"],
  }

  assert.deepEqual(getSelectedModelIds(), ["gpt-test", "claude-opus-test"])
})

// Why: startup and tests often call model helpers before config hot reload has
// populated runtime state. This scenario guarantees safe defaults are always
// available.
test("falls back to default routing when runtime config is unset", () => {
  assert.deepEqual(getSelectedModelIds(), [
    normalizeClaudeModelId(defaultModelRouting.models[0]),
    defaultModelRouting.models[1],
  ])
  assert.deepEqual(getUpstreamModelIds(), [
    defaultModelRouting.models[0],
    defaultModelRouting.models[1],
  ])
})

// Request-level none remains valid for models that support it, even though the
// configured fallback has a narrower set of choices.
test("accepts every valid reasoning effort tier and rejects the rest", () => {
  for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(isReasoningEffort(effort), true)
  }

  for (const value of ["", "ultra", "maximum", "MAX", 5, null, undefined, {}]) {
    assert.equal(isReasoningEffort(value), false)
  }
})

// Why: the shipped default reasoning effort is a user-facing contract. Pin it so
// a change to the default is a deliberate, reviewed edit rather than an accident.
test("defaults reasoning effort to max", () => {
  assert.equal(defaultReasoningEffort, "max")
  assert.equal(isReasoningEffort(defaultReasoningEffort), true)
})

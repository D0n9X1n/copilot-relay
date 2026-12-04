import { createHash } from "node:crypto"

import type { CatalogModel } from "~/codex/catalog"
import { readFileSnapshot } from "./atomic-file"
import { checkClientProfile, prepareFiles, staticSetup, type PreparedSetup } from "./setup-files"

export interface ProviderModels {
  responses: CatalogModel[]
  messages: CatalogModel[]
}

export const planCopilotApp = (baseUrl: string, models: ProviderModels): PreparedSetup => {
  const settings: string[] = []
  if (models.responses.length) {
    settings.push(`Type: OpenAI-compatible (wire API: Responses), base URL: ${baseUrl}/v1`)
  }

  if (models.messages.length) {
    settings.push(`Type: Anthropic, base URL: ${baseUrl}`)
  }

  const action = [
    "If the relay is already connected, refresh that provider. App versions with discovery list models automatically.",
    "Otherwise use Settings > Model providers > Add provider.",
    ...settings,
    "Enter your relay API key (a placeholder if unset), then save and refresh.",
  ].join(" ")
  return staticSetup({ path: "", status: "manual", summary: "Finish in the app.", action })
}

type JsonRecord = Record<string, unknown>
const record = (value: unknown): value is JsonRecord => typeof value === "object" && value !== null && !Array.isArray(value)
// Copilot also uses this name as part of a slash-command argument. Spaces and parentheses
// work in the picker but invalidate its completion catalog. Friendly text belongs on the model.
const providerNames = { responses: "copilot-relay-responses", messages: "copilot-relay-anthropic" }
const marker = "x-copilot-relay"

interface CopilotCliInput {
  configPath: string
  baseUrl: string
  apiKey: string
  force: boolean
  models: Array<CatalogModel & { responses?: string }>
}

export const planCopilotCli = async (input: CopilotCliInput): Promise<PreparedSetup> => {
  const { configPath, models } = input
  const unavailable = await checkClientProfile("Copilot CLI", configPath, input.force)
  if (unavailable) {
    return unavailable
  }

  if (!process.env.COPILOT_PROVIDERS_CONFIG && process.env.COPILOT_PROVIDER_BASE_URL) {
    return staticSetup({ path: configPath, status: "overridden", summary: "Another provider is selected in your shell.", detail: "COPILOT_PROVIDER_BASE_URL takes precedence. Unset it or explicitly set COPILOT_PROVIDERS_CONFIG, then retry. No files written." })
  }

  const failed = (detail: string) => staticSetup({ path: configPath, status: "failed", detail })
  const snapshot = await readFileSnapshot(configPath)
  let parsed: unknown
  try {
    parsed = JSON.parse(snapshot.raw ?? "{}")
  } catch {
    return failed("providers.json is not valid JSON; left unchanged.")
  }

  if (!record(parsed)) {
    return failed("Expected a providers.json object; left unchanged.")
  }

  const providers: unknown = parsed.providers === undefined ? [] : parsed.providers
  const rows: unknown = parsed.models === undefined ? [] : parsed.models
  if (!Array.isArray(providers) || !providers.every((entry): entry is JsonRecord => record(entry) && typeof entry.name === "string") || !Array.isArray(rows) || !rows.every((entry): entry is JsonRecord => record(entry) && typeof entry.provider === "string" && typeof entry.id === "string")) {
    return failed("Unexpected providers or models in providers.json; left unchanged.")
  }

  const reserved = (name: unknown) => Object.values(providerNames).includes(String(name))
  // The marker is top-level extension metadata, separate from the public provider/model records.
  // A reserved name alone is not ownership. Clients that strip extensions cause a safe refusal.
  const fingerprint = (providers: JsonRecord[], models: JsonRecord[]) => createHash("sha256")
    .update(JSON.stringify([providers.filter((entry) => reserved(entry.name)), models.filter((entry) => reserved(entry.provider))]))
    .digest("hex")
  const ownership = parsed[marker]
  const claimsReservedNames = providers.some((entry) => reserved(entry.name)) || rows.some((entry) => reserved(entry.provider))
  if ((claimsReservedNames || ownership !== undefined) && ownership !== fingerprint(providers, rows)) {
    return failed("A reserved provider name or ownership marker belongs to another configuration. No files written.")
  }

  const nextProviders = providers.filter((entry) => !reserved(entry.name))
  const nextModels = rows.filter((entry) => !reserved(entry.provider))
  for (const model of models) {
    const responses = !model.responses
    const name = responses ? providerNames.responses : providerNames.messages
    if (!nextProviders.some((entry) => entry.name === name)) {
      nextProviders.push({ name, type: responses ? "openai" : "anthropic", baseUrl: responses ? `${input.baseUrl}/v1` : input.baseUrl, ...(responses && { wireApi: "responses" }), apiKey: input.apiKey || "dummy" })
    }

    nextModels.push({ provider: name, id: model.id, name: model.capabilities?.name?.trim() || model.id })
  }

  const content = `${JSON.stringify({ ...parsed, providers: nextProviders, models: nextModels, [marker]: fingerprint(nextProviders, nextModels) }, null, 2)}\n`
  return prepareFiles(configPath, [{ snapshot, content, ownerOnly: true }], process.env.COPILOT_MODEL ? {
    status: "overridden", summary: "Your shell selects the starting model.", action: "Use /model in Copilot CLI to choose a saved model.", detail: "COPILOT_MODEL selects the session model. Use /model to choose a saved relay model.",
  } : undefined)
}

import type { CatalogModel } from "~/codex/catalog"
import { readFileSnapshot } from "./atomic-file"
import { prepareFiles, staticSetup, type PreparedSetup } from "./setup-files"

interface ClaudeSettingsInput {
  configPath: string
  baseUrl: string
  apiKey?: string
  models: CatalogModel[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const modelKeys = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]
const providerKeys = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]

export const planClaudeConfig = async ({ configPath, baseUrl, apiKey, models }: ClaudeSettingsInput): Promise<PreparedSetup> => {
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

  const env = { ...(parsed.env as Record<string, unknown> | undefined) }
  const picker = { ...(parsed.modelPicker as Record<string, unknown> | undefined) }
  const invalidOption = (option: unknown) => !isRecord(option) || typeof option.model !== "string"
    || (option.label !== undefined && typeof option.label !== "string")
  const managedEnv = [...modelKeys, "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_MAX_OUTPUT_TOKENS"]
  if (
    (picker.options !== undefined && (!Array.isArray(picker.options) || picker.options.some(invalidOption)))
    || (picker.replaceBuiltInOptions !== undefined && typeof picker.replaceBuiltInOptions !== "boolean")
    || managedEnv.some((key) => env[key] !== undefined && typeof env[key] !== "string")
  ) {
    return failed("Settings contain an invalid picker or environment override; left unchanged.")
  }

  const token = apiKey || "dummy"
  const conflicting = [
    ...(process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_BASE_URL !== baseUrl ? ["ANTHROPIC_BASE_URL"] : []),
    ...(process.env.ANTHROPIC_AUTH_TOKEN && process.env.ANTHROPIC_AUTH_TOKEN !== token ? ["ANTHROPIC_AUTH_TOKEN"] : []),
    ...["ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", ...providerKeys].filter((key) => process.env[key]),
  ]
  if (conflicting.length) {
    return staticSetup({ path: configPath, status: "overridden", detail: `Clear conflicting environment settings before setup: ${conflicting.join(", ")}. No files written.` })
  }

  if (parsed.apiKeyHelper || env.ANTHROPIC_API_KEY || env.ANTHROPIC_CUSTOM_HEADERS || providerKeys.some((key) => env[key])) {
    return staticSetup({ path: configPath, status: "manual", detail: "Remove the other provider, API key, custom headers or key helper before changing the endpoint. No files written." })
  }

  const options = models.map(({ id, capabilities }) => ({
    model: (capabilities?.limits?.max_context_window_tokens ?? 0) >= 1_000_000 ? `${id}[1m]` : id,
    label: capabilities?.name?.trim() || id,
  }))
  if (!options.length) {
    return staticSetup({ path: configPath, status: "skipped", detail: "No eligible models selected." })
  }

  env.ANTHROPIC_BASE_URL = baseUrl
  env.ANTHROPIC_AUTH_TOKEN = token
  env.CLAUDE_CODE_AUTO_MODE_SERVER ??= "0"
  const overrides = modelKeys.filter((key) => env[key] || process.env[key])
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

  const next = { ...parsed, model: options[0]!.model, modelPicker: { ...picker, replaceBuiltInOptions: true, options }, env }
  return prepareFiles(configPath, [{ snapshot, content: `${JSON.stringify(next, null, 2)}\n`, ownerOnly: true }], overrides.length ? {
    status: "overridden", detail: `Settings that may override this picker or its budgets: ${overrides.join(", ")}.`,
  } : undefined)
}

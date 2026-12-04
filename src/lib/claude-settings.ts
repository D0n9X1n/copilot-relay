// Optional writer for Claude Code settings so it points at the local proxy.
import { readFileSnapshot, writeFileSnapshot } from "~/lib/atomic-file"
import { normalizeClaudeModelId, normalizeCopilotModelId, type ModelTokenLimits } from "~/lib/models"

interface ApplyClaudeConfigInput {
  // The relay's inbound apiKey. Empty or absent keeps an existing token and writes the dummy
  // only when there is none.
  apiKey?: string
  baseUrl: string
  configPath: string
  gptModel: string
  gptLimits?: ModelTokenLimits
  optionalModels?: string[]
  // A model's catalog window; unknown leaves its ID as written.
  contextWindowOf?: (model: string) => number | undefined
  maxOutputTokens?: number
}

interface ApplyClaudeResult {
  configPath: string
  changed: boolean
  created: boolean
  previousBaseUrl?: string
  // Why the file was left as it is, when it could not be read safely.
  skippedReason?: string
}

const knownModelEnvKeys = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const hasMalformedModelOverride = (
  parsed: Record<string, unknown>,
): boolean => {
  if (parsed.model !== undefined && typeof parsed.model !== "string") {
    return true
  }

  const env = parsed.env
  if (!isRecord(env)) {
    return false
  }

  return knownModelEnvKeys.some(
    (key) => env[key] !== undefined && typeof env[key] !== "string",
  )
}

const hasPrimaryModelOverride = (
  parsed: Record<string, unknown>,
  env: Record<string, unknown>,
): boolean =>
  typeof parsed.model === "string"
  || typeof env.ANTHROPIC_MODEL === "string"

/**
 * Update `~/.claude/settings.json` so its env block points Claude Code at the
 * running proxy. Preserves unrelated keys and model choices while normalizing
 * managed one-million-context GPT overrides. Sets the auth token to the relay's
 * apiKey when one is configured and then publishes the file owner-only;
 * otherwise keeps an existing token and writes a dummy value only if none is set.
 */
export async function applyClaudeConfig(
  input: ApplyClaudeConfigInput,
): Promise<ApplyClaudeResult> {
  const { configPath, baseUrl, gptModel } = input

  const snapshot = await readFileSnapshot(configPath)
  const raw = snapshot.raw ?? ""
  const created = snapshot.raw === null

  let parsed: Record<string, unknown> = {}

  // Only a missing file is created. An existing blank one is treated like a malformed file and left
  // as it is.
  if (!created && raw.trim().length === 0) {
    return { configPath, changed: false, created: false, skippedReason: "the file is empty" }
  }

  if (raw.trim().length > 0) {
    try {
      const value = JSON.parse(raw) as unknown
      if (
        !isRecord(value)
        || (value.env !== undefined && !isRecord(value.env))
        || hasMalformedModelOverride(value)
      ) {
        return { configPath, changed: false, created: false, skippedReason: "it holds a setting of an unexpected type" }
      }

      parsed = value
    } catch {
      // Refuse to overwrite a malformed file; bail without changes.
      return { configPath, changed: false, created: false, skippedReason: "it is not valid JSON" }
    }
  }

  const env: Record<string, unknown> = isRecord(parsed.env) ? { ...parsed.env } : {}

  const previousBaseUrl =
    typeof env.ANTHROPIC_BASE_URL === "string"
      ? (env.ANTHROPIC_BASE_URL as string)
      : undefined

  const optionalModels = input.optionalModels ?? []
  if (optionalModels.length > 0) {
    const picker = parsed.modelPicker === undefined ? {} : parsed.modelPicker
    if (!isRecord(picker) || (picker.options !== undefined && !Array.isArray(picker.options))) {
      return { configPath, changed: false, created, skippedReason: "the model picker has an unexpected type" }
    }

    const options: unknown[] = picker.options ?? []
    const keyOf = (id: string) => normalizeCopilotModelId(id.trim()).toLowerCase()
    const seen = new Set(options.flatMap((row) => isRecord(row) && typeof row.model === "string" ? [keyOf(row.model)] : []))
    for (const model of optionalModels) {
      const key = keyOf(model)
      if (key.trim() !== "" && !seen.has(key)) {
        options.push({ model })
        seen.add(key)
      }
    }

    parsed.modelPicker = { ...picker, options }
  }

  const hadPrimaryModelOverride = hasPrimaryModelOverride(parsed, env)
  const contextWindow = input.gptLimits?.max_context_window_tokens
  const windowOf = (model: string): number | undefined => input.contextWindowOf?.(normalizeCopilotModelId(model))
  const claudeGptModel = normalizeClaudeModelId(gptModel, windowOf(gptModel) ?? contextWindow)
  const shouldSeedTopLevelModel = !hadPrimaryModelOverride
  // Adding picker rows must not edit a saved default or redirect an alias or subagent.
  if (optionalModels.length === 0) {
    if (typeof parsed.model === "string") {
      parsed.model = normalizeClaudeModelId(parsed.model, windowOf(parsed.model))
    }

    for (const key of knownModelEnvKeys) {
      if (typeof env[key] === "string") {
        env[key] = normalizeClaudeModelId(env[key], windowOf(env[key]))
      }
    }
  }

  env.ANTHROPIC_BASE_URL = baseUrl

  // With an apiKey set, the relay requires that key on every request, so the token
  // is replaced, whether it was the dummy value or an older key. Without one, an
  // existing token is kept, even a key an earlier apiKey wrote, and only a missing,
  // empty or non-string token becomes the dummy: Claude Code only requires a
  // syntactically present auth token here; real upstream authentication is handled
  // by copilot-relay's Copilot token.
  if (input.apiKey) {
    env.ANTHROPIC_AUTH_TOKEN = input.apiKey
  } else if (typeof env.ANTHROPIC_AUTH_TOKEN !== "string" || !env.ANTHROPIC_AUTH_TOKEN) {
    env.ANTHROPIC_AUTH_TOKEN = "dummy"
  }

  if (contextWindow !== undefined && env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === undefined) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextWindow)
  }

  if (input.maxOutputTokens !== undefined && env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === undefined) {
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(input.maxOutputTokens)
  }

  // In auto mode Claude Code asks the server to check actions. Those checks do not reach
  // it through the relay, so it makes its own classifier requests and prints a notice asking the
  // gateway to support them. "0" skips the server check and the notice; the classifier requests
  // stay as they were. Seeded only when absent, so a value the user set is kept.
  if (env.CLAUDE_CODE_AUTO_MODE_SERVER === undefined) {
    env.CLAUDE_CODE_AUTO_MODE_SERVER = "0"
  }

  const next: Record<string, unknown> = {
    ...parsed,
    ...(shouldSeedTopLevelModel && { model: claudeGptModel }),
    env,
  }
  const serialized = `${JSON.stringify(next, null, 2)}\n`
  const writesKey = Boolean(input.apiKey)
  // The apiKey is a credential, so a file holding it is published owner-only, and published again
  // when its mode lets other local users read it, even if its content is current. Windows has no
  // POSIX mode bits.
  const keyExposed = writesKey && process.platform !== "win32" && (snapshot.mode & 0o077) !== 0

  if (serialized === raw && !keyExposed) {
    return { configPath, changed: false, created: false, previousBaseUrl }
  }

  await writeFileSnapshot(snapshot, serialized, { ownerOnly: writesKey })
  return { configPath, changed: true, created, previousBaseUrl }
}
